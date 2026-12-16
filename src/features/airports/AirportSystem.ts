import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { RAPIER, G, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext, IPlaneSystem } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { CAR_PARK, RUNWAYS, generateAirportSite, profileY } from '../../world/gen/airportSite';
import type { AirportModel } from '../../world/gen/airport';
import { AirportRenderer } from '../../world/render/AirportRenderer';
import type { AirportData, AirportKind, StandData } from '../../world/types';
import { planeCfg } from '../../plane/FlightModel';
import { PlaneGear } from '../../plane/PlaneGear';
import type { PlaneTypeId, PlaneVisual } from '../../plane/types';
import { CELL, HOME_SITE, airportSiteAtCell, airportSiteById, externalSitesInRect, padDistance, type AirportSite } from './gen';
import { AIRPORTS } from './config';
import { ApronLife } from './ApronLife';
import type { DestructibleHandle } from '../damage/types';

/**
 * S02 runtime: streams the airport sites around the focus (pure placement in gen.ts), builds the nearest ones
 * time-sliced (site model → renderer steps → physics → parked planes), keeps ≤ maxRendered drawn, gives the near ones
 * colliders and a static parked plane per stand (LOD, boardable with F like the home planes), runway starts
 * (`fly <type> at <airport>`), places, agent state. All site data is ABSOLUTE; scene groups / bodies are LOCAL and
 * shifted by core on 'originShift'.
 */

export interface RunwayPick {
  /** Threshold where the take-off roll starts (LOCAL), unit direction, compass heading, length, width, designator. */
  start: THREE.Vector3;
  dir: THREE.Vector3;
  heading: number;
  length: number;
  width: number;
  designator: string;
  runwayId: string;
}

export interface AirportInfo {
  id: string;
  kind: AirportKind;
  name: string;
  ax: number;
  az: number;
  elevation: number;
  distance: number;
  /** Compass bearing from the focus (deg). */
  bearing: number;
  loaded: boolean;
  /** Parked planes ready to board (types). */
  ready: string[];
}

export interface AirportsApi {
  /** Known airports around the focus, nearest first (home included). */
  list(maxKm?: number): AirportInfo[];
  /** Nearest airport (of a kind) to an ABSOLUTE point. */
  nearest(ax: number, az: number, kind?: AirportKind): AirportSite | null;
  /** The active runway of an airport for a wind vector (take off into the wind). */
  runwayFor(id: string, wind?: THREE.Vector3 | null): RunwayPick | null;
  /** Start on an airport's runway in a plane type (loads the airport first). Returns a report. */
  flyAt(type: string, ref: string, extra?: string[]): string;
  /** Resolve 'nearest', 'nearest hub', 'home', an id or a name fragment. */
  resolve(ref: string): AirportSite | null;
  /** Site data of a loaded airport (ABSOLUTE). */
  data(id: string): AirportData | null;
}

interface StaticPlane {
  stand: StandData;
  type: PlaneTypeId;
  visual: PlaneVisual | null;
  body: RAPIER_T.RigidBody | null;
  hidden: boolean;
  lod: number;
  length: number;
  /** D01 destructible (explodes: the fuel-farm chain cooks off the parked planes). */
  handle: DestructibleHandle | null;
  destroyed: boolean;
}

/** Parked-plane HP and secondary blast radius per type (blasts reach the next stand: the chain walks the line). */
const STATIC_DMG: Record<string, { hp: number; r: number }> = {
  prop: { hp: 40, r: 24 }, bizjet: { hp: 60, r: 36 }, airliner: { hp: 90, r: 62 }, jumbo: { hp: 120, r: 80 },
  viper: { hp: 55, r: 34 }, hammerhead: { hp: 60, r: 38 }, wraith: { hp: 55, r: 34 },
};

interface SiteRt {
  site: AirportSite;
  model: AirportModel | null;
  renderer: AirportRenderer | null;
  body: RAPIER_T.RigidBody | null;
  statics: StaticPlane[];
  /** Fuel-farm tanks + apron vehicles (near only). */
  apron: ApronLife | null;
  near: boolean;
  /** Far build (model + renderer) then near build (physics + planes): one generator at a time. */
  job: Generator<void> | null;
  jobKind: 'far' | 'near' | null;
  rendered: boolean;
  dist: number;
}

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();

const KNOWN_TYPES = (t: string): t is PlaneTypeId => !!(CONFIG.planes as unknown as Record<string, unknown>)[t] && typeof (CONFIG.planes as unknown as Record<string, { mass?: number }>)[t].mass === 'number';

export class AirportSystem implements FeatureSystem, AirportsApi {
  readonly name = 'airports';
  private sites = new Map<string, SiteRt>();
  /** Cells whose site is known (computed), by "i_j". */
  private known = new Map<string, AirportSite | null>();
  private scanT = 0;
  private scanCx = NaN;
  private scanCz = NaN;
  private scanQueue: [number, number][] = [];
  private scanFrame = 0;
  private extTmp: AirportSite[] = [];
  private focus = new THREE.Vector3();
  private focusAbs = { x: 0, z: 0 };
  private injected: StaticPlane | null = null;
  private flown: StaticPlane | null = null;
  private flownSite: SiteRt | null = null;
  /** Seconds a boarding may take to start (fade) before the static copy is shown again. */
  private flownWait = 0;
  private mats: { ground: THREE.Material; facade: THREE.Material; roof: THREE.Material } | null = null;
  private failed = new Set<string>();

  constructor(private ctx: GameContext) {}

  init(): void {
    const { ctx } = this;
    // Boarding a static plane: the HUD / Game read planes.boardCandidate, F calls planes.board() → ours first.
    const ps = ctx.planes as IPlaneSystem & { board: () => boolean };
    const orig = ps.board.bind(ps);
    ps.board = () => {
      const c = this.injected;
      const cand = ps.boardCandidate;
      if (c && cand && c.visual && cand.type === c.type && cand.name === c.visual.name && !c.hidden) return this.boardStatic(c, true);
      return orig();
    };
  }

  // ─────────────────────────────── loop ───────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    this.computeFocus();
    this.scanT -= ctx.engine.realDt || dt;
    if (this.scanT <= 0) {
      this.scanT = 0.5;
      this.rescan();
    }
    this.scanStep();
    this.pump();
    const vh = ctx.engine.size.height;
    for (const rt of this.sites.values()) if (rt.renderer?.ready) rt.renderer.update(this.focusAbs.x, this.focusAbs.z, vh);
    this.updateStatics(dt);
    this.updateFlown(this.ctx.engine.realDt || dt);
    this.updateBoard();
  }

  dispose(): void {
    for (const rt of this.sites.values()) this.unload(rt);
    this.sites.clear();
  }

  private computeFocus(): void {
    const { ctx } = this;
    const f = this.focus;
    if (ctx.game.mode === 'plane' && ctx.planes.active) f.copy(ctx.planes.state.position);
    else {
      const pf = ctx.control?.active?.focus;
      if (pf) f.copy(pf);
      else if (ctx.vehicle.active) f.copy(ctx.vehicle.state.position);
      else f.copy(ctx.engine.camera.position);
    }
    this.focusAbs.x = f.x + ctx.origin.offset.x;
    this.focusAbs.z = f.z + ctx.origin.offset.z;
  }

  // ─────────────────────────────── discovery ───────────────────────────────
  /** Queue the lattice cells within scanRadius (nearest first) whose site isn't known yet. */
  private rescan(): void {
    const { x, z } = this.focusAbs;
    if (Math.hypot(x - this.scanCx, z - this.scanCz) < 1500 && this.scanQueue.length === 0) {
      this.chooseLoaded();
      return;
    }
    this.scanCx = x;
    this.scanCz = z;
    const R = AIRPORTS.scanRadius;
    const i0 = Math.floor((x - R) / CELL), i1 = Math.floor((x + R) / CELL);
    const j0 = Math.floor((z - R) / CELL), j1 = Math.floor((z + R) / CELL);
    const q: [number, number, number][] = [];
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        if (this.known.has(`${i}_${j}`)) continue;
        const cx = (i + 0.5) * CELL, cz = (j + 0.5) * CELL;
        q.push([i, j, Math.hypot(cx - x, cz - z)]);
      }
    q.sort((a, b) => a[2] - b[2]);
    this.scanQueue = q.map(([i, j]) => [i, j]);
    this.chooseLoaded();
  }

  /** Place one unknown cell every 3rd fast frame (placement costs ~3–15 ms the first time; the cells are memoized). */
  private scanStep(): void {
    if (++this.scanFrame % 3 !== 0 || (this.ctx.engine.realDt || 0) > 0.03) return;
    const c = this.scanQueue.shift();
    if (!c) return;
    this.knowCell(c[0], c[1]);
  }

  private knowCell(i: number, j: number): AirportSite | null {
    const k = `${i}_${j}`;
    if (this.known.has(k)) return this.known.get(k)!;
    let s: AirportSite | null = null;
    try {
      s = airportSiteAtCell(i, j);
    } catch (err) {
      reportError('[airports] site placement threw', err);
    }
    this.known.set(k, s);
    if (this.known.size > 4000) {
      const first = this.known.keys().next().value;
      if (first !== undefined) this.known.delete(first);
    }
    return s;
  }

  /** Known sites (+ home) within r m of the focus, nearest first. Computes missing cells when `sync`. */
  private sitesNear(r: number, sync: boolean): { site: AirportSite; d: number }[] {
    const { x, z } = this.focusAbs;
    const out: { site: AirportSite; d: number }[] = [];
    const i0 = Math.floor((x - r) / CELL), i1 = Math.floor((x + r) / CELL);
    const j0 = Math.floor((z - r) / CELL), j1 = Math.floor((z + r) / CELL);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const k = `${i}_${j}`;
        const s = this.known.has(k) ? this.known.get(k)! : sync ? this.knowCell(i, j) : null;
        if (!s) continue;
        const d = Math.hypot(s.ax - x, s.az - z);
        if (d <= r) out.push({ site: s, d });
      }
    const dh = Math.hypot(HOME_SITE.ax - x, HOME_SITE.az - z);
    if (dh <= r) out.push({ site: HOME_SITE, d: dh });
    // O02 island runways / B16 branch strips (registered pure sources)
    for (const s of externalSitesInRect(x - r, z - r, x + r, z + r, this.extTmp)) {
      const d = Math.hypot(s.ax - x, s.az - z);
      if (d <= r) out.push({ site: s, d });
    }
    this.extTmp.length = 0;
    out.sort((a, b) => a.d - b.d);
    return out;
  }

  /** Keep the nearest ≤ maxRendered remote sites within renderRadius loaded; near ones get physics + planes. */
  private chooseLoaded(): void {
    const want = this.sitesNear(AIRPORTS.renderRadius, false).filter((e) => e.site.id !== 'home' && !this.failed.has(e.site.id)).slice(0, AIRPORTS.maxRendered);
    const keep = new Set(want.map((e) => e.site.id));
    for (const [id, rt] of this.sites) {
      const d = Math.hypot(rt.site.ax - this.focusAbs.x, rt.site.az - this.focusAbs.z);
      if (!keep.has(id) && d > AIRPORTS.renderRadius + 1500 && rt !== this.flownSite) {
        this.unload(rt);
        this.sites.delete(id);
      }
    }
    for (const { site, d } of want) {
      let rt = this.sites.get(site.id);
      if (!rt) {
        rt = { site, model: null, renderer: null, body: null, statics: [], apron: null, near: false, job: null, jobKind: null, rendered: false, dist: d };
        this.sites.set(site.id, rt);
      }
      rt.dist = d;
    }
  }

  // ─────────────────────────────── building (time-sliced) ───────────────────────────────
  private pump(): void {
    const t0 = performance.now();
    const budget = AIRPORTS.budgetMs;
    // nearest first
    const list = [...this.sites.values()].sort((a, b) => a.dist - b.dist);
    for (const rt of list) {
      const pd = padDistance(rt.site, this.focusAbs.x, this.focusAbs.z);
      const wantNear = pd < (rt.near ? AIRPORTS.nearRadius + 500 : AIRPORTS.nearRadius);
      if (!rt.job) {
        if (!rt.rendered) this.startJob(rt, 'far');
        else if (wantNear && !rt.near) this.startJob(rt, 'near');
        else if (!wantNear && rt.near && rt !== this.flownSite) this.dropNear(rt);
      }
      if (!rt.job) continue;
      // inside / at the pad: finish now (the player is standing on it)
      const urgent = pd < 60;
      while (rt.job) {
        let done = false;
        try {
          done = !!rt.job.next().done;
        } catch (err) {
          reportError(`[airports] building ${rt.site.id} failed`, err);
          this.failed.add(rt.site.id);
          this.unload(rt);
          this.sites.delete(rt.site.id);
          break;
        }
        if (done) {
          rt.job = null;
          rt.jobKind = null;
          break;
        }
        if (!urgent && performance.now() - t0 > budget) return;
      }
      if (performance.now() - t0 > budget) return;
    }
  }

  private startJob(rt: SiteRt, kind: 'far' | 'near'): void {
    rt.jobKind = kind;
    rt.job = kind === 'far' ? this.buildFar(rt) : this.buildNear(rt);
  }

  /** Synchronously finish building a site (teleports / runway starts). */
  ensureReady(rt: SiteRt): void {
    let guard = 0;
    while (guard++ < 400) {
      if (!rt.job) {
        if (!rt.rendered) this.startJob(rt, 'far');
        else if (!rt.near) this.startJob(rt, 'near');
        else return;
      }
      while (rt.job && guard++ < 400) {
        if (rt.job.next().done) {
          rt.job = null;
          rt.jobKind = null;
        }
      }
    }
  }

  private materials(): { ground: THREE.Material; facade: THREE.Material; roof: THREE.Material } {
    if (this.mats) return this.mats;
    const w = this.ctx.world as unknown as { sharedMaterials?: () => { ground: THREE.Material; facade: THREE.Material; roof: THREE.Material } };
    const m = w.sharedMaterials?.();
    if (!m) throw new Error('world has no shared materials');
    this.mats = m;
    return m;
  }

  private *buildFar(rt: SiteRt): Generator<void> {
    const s = rt.site;
    rt.model = generateAirportSite(s.kind, s.ax, s.az, s.yaw, s.elevation, s.seed, { id: s.id, name: s.name });
    yield;
    const m = this.materials();
    const r = new AirportRenderer(rt.model, m.ground, m.facade, m.roof, { origin: { x: s.ax, z: s.az }, deferred: true, detailDist: AIRPORTS.detailDist });
    rt.renderer = r;
    r.group.name = `airport-${s.id}`;
    while (!r.buildStep()) yield;
    // placed when it joins the scene (core shifts top-level children on originShift from then on)
    const off = this.ctx.origin.offset;
    r.group.position.set(s.ax - off.x, 0, s.az - off.z);
    this.ctx.engine.scene.add(r.group);
    rt.rendered = true;
    this.ctx.events.emit('airports.loaded', { id: s.id, kind: s.kind, data: rt.model.data });
  }

  private *buildNear(rt: SiteRt): Generator<void> {
    if (!rt.model) return;
    this.buildPhysics(rt);
    rt.near = true;
    yield;
    if (rt.body) rt.apron = new ApronLife(this.ctx, rt.model, rt.body, rt.site.ax, rt.site.az, rt.site.name);
    yield;
    for (const st of rt.model.data.stands) {
      if (!KNOWN_TYPES(st.type)) continue;
      const sp = this.createStatic(rt, st);
      if (sp) {
        rt.statics.push(sp);
        yield;
      }
    }
  }

  private dropNear(rt: SiteRt): void {
    for (const sp of rt.statics) this.disposeStatic(sp);
    rt.statics.length = 0;
    rt.apron?.dispose();
    rt.apron = null;
    this.ctx.physics.removeBody(rt.body);
    rt.body = null;
    rt.near = false;
    if (this.injected && !rt.statics.includes(this.injected)) this.injected = null;
  }

  private unload(rt: SiteRt): void {
    rt.job = null;
    this.dropNear(rt);
    if (rt.renderer) {
      rt.renderer.dispose();
      rt.renderer = null;
      this.ctx.events.emit('airports.unloaded', { id: rt.site.id });
    }
    rt.rendered = false;
    rt.model = null;
  }

  /** One fixed body at the pad centre: ground slab (top = elevation), buildings, solids, tanks. */
  private buildPhysics(rt: SiteRt): void {
    const { physics } = this.ctx;
    const m = rt.model!;
    const s = rt.site;
    const off = this.ctx.origin.offset;
    const body = physics.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(s.ax - off.x, 0, s.az - off.z));
    const grp = groups(G.WORLD, G.ALL);
    const yawQ = (yaw: number) => ({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) });
    const add = (desc: RAPIER.ColliderDesc, kind: 'ground' | 'building' | 'misc', material: 'asphalt' | 'concrete' | 'glass' | 'metal') => {
      desc.setCollisionGroups(grp).setFriction(0.9);
      physics.tag(physics.world.createCollider(desc, body), { kind, material });
    };
    const f = m.frame!;
    // slab: local z = runway direction (yaw), x across; sloped pads = flat low part + tilted ramp + flat top
    const sn = Math.sin(f.yaw), cs = Math.cos(f.yaw);
    const P = f.prof;
    const cuts = P ? [-f.hl, Math.max(-f.hl, Math.min(f.hl, P.uLo)), Math.max(-f.hl, Math.min(f.hl, P.uHi)), f.hl] : [-f.hl, f.hl];
    for (let c = 0; c + 1 < cuts.length; c++) {
      const u0 = cuts[c], u1 = cuts[c + 1];
      if (u1 - u0 < 0.5) continue;
      const y0 = profileY(f.elevation, P, u0), y1 = profileY(f.elevation, P, u1);
      const len = Math.hypot(u1 - u0, y1 - y0);
      const pitch = Math.atan2(y1 - y0, u1 - u0);
      const um = (u0 + u1) / 2, ym = (y0 + y1) / 2;
      // centre 1 m below the surface along the tilted normal
      _e.set(-pitch, f.yaw, 0, 'YXZ');
      _q.setFromEuler(_e);
      _v.set(0, -1, 0).applyQuaternion(_q);
      add(RAPIER.ColliderDesc.cuboid(f.hw, 1, len / 2).setTranslation(um * sn + _v.x, ym + _v.y, um * cs + _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }), 'ground', 'asphalt');
    }
    for (const b of m.lots ?? []) add(RAPIER.ColliderDesc.cuboid(b.w / 2, b.h / 2, b.d / 2).setTranslation(b.x - s.ax, b.y + b.h / 2, b.z - s.az).setRotation(yawQ(b.yaw)), 'building', b.glass ? 'glass' : 'concrete');
    for (const so of m.solids) {
      if (!so.collide) continue;
      add(RAPIER.ColliderDesc.cuboid(so.w / 2, so.h / 2, so.d / 2).setTranslation(so.cx - s.ax, so.cy + so.h / 2, so.cz - s.az).setRotation(yawQ(so.yaw)), so.mat === 8 ? 'misc' : 'building', so.mat === 8 ? 'metal' : 'concrete');
    }
    for (const c of m.cylinders) {
      if (!c.collide) continue;
      add(RAPIER.ColliderDesc.cylinder(c.h / 2, c.r).setTranslation(c.cx - s.ax, c.cy + c.h / 2, c.cz - s.az), 'misc', 'concrete');
    }
    rt.body = body;
  }

  // ─────────────────────────────── parked planes ───────────────────────────────
  private createStatic(rt: SiteRt, st: StandData): StaticPlane | null {
    const { ctx } = this;
    const type = st.type as PlaneTypeId;
    let visual: PlaneVisual;
    try {
      visual = ctx.planeModels.create(type);
    } catch {
      return null;
    }
    const sp: StaticPlane = { stand: st, type, visual, body: null, hidden: false, lod: -1, length: Math.max(8, visual.dims.length), handle: null, destroyed: false };
    visual.root.name = `airport-${rt.site.id}-${type}`;
    try {
      visual.setLights({ nav: false, strobe: false, beacon: false, landing: false });
    } catch {
      /* optional */
    }
    ctx.engine.scene.add(visual.root);
    this.placeStatic(sp);
    this.registerStatic(sp);
    return sp;
  }

  /** Root on the stand (gear at rest), fixed body with the part boxes (parked-plane group, like the home planes). */
  private placeStatic(sp: StaticPlane): void {
    const { ctx } = this;
    const visual = sp.visual;
    if (!visual) return;
    ctx.physics.removeBody(sp.body);
    sp.body = null;
    const off = ctx.origin.offset;
    const rest = PlaneGear.restHeight(visual, planeCfg(sp.type));
    const root = visual.root;
    root.position.set(sp.stand.p.x - off.x, sp.stand.p.y + rest, sp.stand.p.z - off.z);
    root.quaternion.setFromAxisAngle(UP, sp.stand.yaw);
    root.visible = true;
    for (const part of visual.parts) part.object.visible = true;
    try {
      visual.repair();
      visual.setControls({ aileron: 0, elevator: 0, rudder: 0, flaps: 0, gear: 1, propAngle: visual.engines.map(() => 0) });
    } catch {
      /* visual API */
    }
    const body = ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(root.position.x, root.position.y, root.position.z).setRotation(root.quaternion));
    for (const part of visual.parts) {
      const h = part.halfExtents;
      if (!(h.x > 0.01 && h.y > 0.01 && h.z > 0.01)) continue;
      const desc = RAPIER.ColliderDesc.cuboid(h.x, h.y, h.z).setTranslation(part.boxCenter.x, part.boxCenter.y, part.boxCenter.z).setCollisionGroups(groups(G.PARKED, G.ALL)).setFriction(0.5);
      ctx.physics.tag(ctx.physics.world.createCollider(desc, body), { kind: 'staticProp', material: 'metal', data: { parkedPlane: sp.type, part: part.name, airport: true } });
    }
    sp.body = body;
    sp.hidden = false;
    sp.lod = -1;
  }

  private hideStatic(sp: StaticPlane): void {
    this.unregisterStatic(sp);
    this.ctx.physics.removeBody(sp.body);
    sp.body = null;
    sp.hidden = true;
    if (sp.visual) sp.visual.root.visible = false;
  }

  private disposeStatic(sp: StaticPlane): void {
    this.unregisterStatic(sp);
    this.ctx.physics.removeBody(sp.body);
    sp.body = null;
    if (sp.visual) {
      sp.visual.root.removeFromParent();
      try {
        sp.visual.dispose();
      } catch {
        /* shared resources */
      }
      sp.visual = null;
    }
    if (this.flown === sp) this.flown = null;
    if (this.injected === sp) this.injected = null;
  }

  private updateStatics(dt: number): void {
    const cam = this.ctx.engine.camera.position;
    const lodCfg = CONFIG.planes.lod;
    for (const rt of this.sites.values()) {
      for (const sp of rt.statics) {
        const v = sp.visual;
        if (!v || sp.hidden) continue;
        const d = cam.distanceTo(v.root.position);
        const level: 0 | 1 | 2 = d < sp.length * lodCfg.high || d < 60 ? 0 : d < sp.length * lodCfg.medium ? 1 : 2;
        if (level !== sp.lod) {
          sp.lod = level;
          v.setLod(level);
        }
        if (level === 0) v.update(dt);
      }
    }
  }

  /** The static copy hides while its type is being flown from it; shown (repaired) again after the flight. */
  private updateFlown(realDt: number): void {
    const sp = this.flown;
    if (!sp) return;
    const ps = this.ctx.planes;
    const cur = ps.currentType ?? ps.state.type;
    if (ps.active && cur === sp.type) {
      this.flownWait = 0;
      return;
    }
    if (this.flownWait > 0) {
      this.flownWait -= realDt;
      return;
    }
    this.flown = null;
    this.flownSite = null;
    if (sp.visual) {
      sp.destroyed = false;
      this.placeStatic(sp);
      this.registerStatic(sp);
    }
  }

  // ─────────────────────────────── parked planes as destructibles (D01) ───────────────────────────────
  private registerStatic(sp: StaticPlane): void {
    const dmg = this.ctx.damage;
    const v = sp.visual;
    if (!dmg || !v || sp.handle) return;
    const T = STATIC_DMG[sp.type] ?? { hp: 70, r: 40 };
    sp.handle = dmg.register({
      kind: 'plane', material: 'metal', center: v.root.position, half: new THREE.Vector3(v.dims.span / 2, v.dims.height / 2, v.dims.length / 2), yaw: sp.stand.yaw,
      hp: T.hp, explodes: { radius: T.r, impulse: T.r * 0.55, delay: [0.35, 1.2] }, owner: sp,
      onHit: () => {},
      onDestroyed: () => this.wreckStatic(sp),
      onRestore: () => {
        if (sp.destroyed && sp.visual && !sp.hidden) {
          sp.destroyed = false;
          this.placeStatic(sp);
        }
      },
    });
  }

  private unregisterStatic(sp: StaticPlane): void {
    sp.handle?.unregister();
    sp.handle = null;
  }

  /** A parked plane cooked off: charred, torn (fin / a wingtip / an engine gone), slumped on its belly, burning. */
  private wreckStatic(sp: StaticPlane): void {
    const v = sp.visual;
    if (!v || sp.destroyed || sp.hidden) return;
    sp.destroyed = true;
    if (this.injected === sp) this.injected = null;
    const lose = ['fin', Math.random() < 0.5 ? 'wingL3' : 'wingR3', Math.random() < 0.5 ? 'engine1' : 'engine2', Math.random() < 0.4 ? 'tailplaneL' : 'tailplaneR'];
    const gone = new Set(lose.filter((n) => !!v.partByName[n]));
    try {
      for (const part of v.parts) {
        v.setCharred(part.name, 1);
        if (gone.has(part.name)) part.object.visible = false;
      }
      for (const j of v.joints) if (gone.has(j.a) || gone.has(j.b)) v.showBreak(j.id);
      v.setControls({ aileron: 0, elevator: 0, rudder: 0, flaps: 0, gear: 0, propAngle: v.engines.map(() => 0) });
    } catch {
      /* visual API */
    }
    // belly on the ground, a little twisted
    const root = v.root;
    root.position.y -= PlaneGear.restHeight(v, planeCfg(sp.type)) * 0.8;
    root.rotateZ((Math.random() - 0.5) * 0.14);
    root.rotateX(-0.03 - Math.random() * 0.04);
    // colliders follow the wreck (visible parts only)
    this.ctx.physics.removeBody(sp.body);
    const body = this.ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(root.position.x, root.position.y, root.position.z).setRotation(root.quaternion));
    for (const part of v.parts) {
      if (gone.has(part.name) || part.kind === 'gear') continue;
      const h = part.halfExtents;
      if (!(h.x > 0.01 && h.y > 0.01 && h.z > 0.01)) continue;
      const desc = RAPIER.ColliderDesc.cuboid(h.x, h.y, h.z).setTranslation(part.boxCenter.x, part.boxCenter.y, part.boxCenter.z).setCollisionGroups(groups(G.PARKED, G.ALL)).setFriction(0.6);
      this.ctx.physics.tag(this.ctx.physics.world.createCollider(desc, body), { kind: 'staticProp', material: 'metal', data: { parkedPlane: sp.type, part: part.name, airport: true, wreck: true } });
    }
    sp.body = body;
    _v.copy(root.position);
    _v.y += v.dims.height * 0.2;
    this.ctx.fx.fuelFire?.({ position: _v, size: Math.max(4, v.dims.span * 0.32), duration: 90, onWater: false });
  }

  private updateBoard(): void {
    const { ctx } = this;
    this.injected = null;
    if (ctx.game.mode !== 'car' || ctx.game.state !== 'driving') return;
    const ps = ctx.planes;
    if (ps.boardCandidate) return; // the home planes win
    const car = ctx.vehicle;
    if (!car.active || car.state.exploded || car.state.speedKmh > CONFIG.planes.boardMaxKmh) return;
    const cp = car.state.position;
    let best = Infinity;
    let cand: StaticPlane | null = null;
    for (const rt of this.sites.values()) {
      if (!rt.near) continue;
      for (const sp of rt.statics) {
        const v = sp.visual;
        if (!v || sp.hidden || sp.destroyed) continue;
        const root = v.root;
        if (Math.abs(root.position.x - cp.x) > 120 || Math.abs(root.position.z - cp.z) > 120) continue;
        const bp = v.boardPoint;
        const reach = Math.max(CONFIG.planes.boardRadius, v.dims.span * 0.22);
        for (let k = 0; k < 3; k++) {
          if (k === 0) _v.set(bp.x, bp.y, bp.z);
          else if (k === 1) _v.set(-bp.x, bp.y, bp.z);
          else _v.set(0, bp.y, v.dims.length * 0.5 + 5);
          _v.applyQuaternion(root.quaternion).add(root.position);
          const d = Math.hypot(_v.x - cp.x, _v.z - cp.z);
          if (d < reach && d < best) {
            best = d;
            cand = sp;
          }
        }
      }
    }
    if (!cand || !cand.visual) return;
    this.injected = cand;
    (ps as unknown as { boardCandidate: { type: PlaneTypeId; name: string } | null }).boardCandidate = { type: cand.type, name: cand.visual.name };
  }

  /** Fuel-farm finale on demand: blow the first tank of the nearest loaded airport's farm (D01 runs the chain). */
  ignite(): string {
    const dmg = this.ctx.damage;
    if (!dmg) return 'error: no destruction core (damage feature off)';
    let best: SiteRt | null = null;
    for (const rt of this.sites.values()) if (rt.apron && (!best || rt.dist < best.dist)) best = rt;
    if (!best?.apron) return 'error: no airport loaded near you (airport go nearest hub, then try again)';
    const at = best.apron.ignitionPoint(_v);
    if (!at) return `error: ${best.site.name} has nothing left to burn`;
    dmg.apply({ position: at, radius: 14, impulse: 80, kind: 'explosion', source: 'airports.ignite', legacyEvent: true });
    return `🔥 ${best.site.name}: the fuel farm is going up — watch the parked planes`;
  }

  /** Board the nearest visible parked plane of a type at a loaded airport (agent). */
  boardNearest(typeIn: string): string {
    const cam = this.focus;
    let best: StaticPlane | null = null;
    let bd = Infinity;
    for (const rt of this.sites.values())
      for (const sp of rt.statics) {
        if (sp.hidden || sp.destroyed || !sp.visual || (typeIn !== 'any' && sp.type !== typeIn)) continue;
        const d = sp.visual.root.position.distanceTo(cam);
        if (d < bd) {
          bd = d;
          best = sp;
        }
      }
    if (!best) return `error: no parked ${typeIn} at a loaded airport (go near one first: airport go nearest)`;
    if (this.ctx.game.state !== 'driving') this.ctx.game.play();
    return this.boardStatic(best, true) ? `boarding the parked ${best.visual?.name ?? best.type} (${Math.round(bd)} m away)` : 'error: the plane system is busy';
  }

  /** Board a static plane: the plane system's record of that type moves here and the flight starts on the stand. */
  boardStatic(sp: StaticPlane, fade: boolean): boolean {
    const off = this.ctx.origin.offset;
    const pose = { pos: new THREE.Vector3(sp.stand.p.x - off.x, sp.stand.p.y, sp.stand.p.z - off.z), yaw: sp.stand.yaw };
    const ok = this.startAt(sp.type, pose, fade, () => this.hideStatic(sp));
    if (!ok) return false;
    this.flown = sp;
    this.flownWait = 2.5;
    for (const rt of this.sites.values()) if (rt.statics.includes(sp)) this.flownSite = rt;
    this.injected = null;
    return true;
  }

  /**
   * Start a ground flight of `type` at a LOCAL pose. P01's IPlaneSystem.startAt when present, else a local adapter.
   * `before` runs right before the flight starts (hide the static copy so the flown plane doesn't hit it).
   */
  private startAt(type: PlaneTypeId, pose: { pos: THREE.Vector3; yaw: number }, fade: boolean, before?: () => void): boolean {
    const ps = this.ctx.planes as IPlaneSystem & { startAt?: (t: PlaneTypeId, p: { pos: THREE.Vector3; yaw: number }, where: 'ground') => void };
    if (typeof ps.startAt === 'function') {
      // T7 hook (P01): startAt boards through the fade (the static copy hides under the black); false = busy
      return ps.startAt(type, pose, 'ground', { fade, before });
    }
    // TODO(P01): replace with IPlaneSystem.startAt(type, pose, 'ground') — this adapter moves the plane system's parked
    // record of that type to the pose and starts it there (the 'parked' start reads rec.pos / rec.yaw).
    const any = ps as unknown as {
      parked?: Map<string, { pos: THREE.Vector3; yaw: number }>;
      startFlight?: (t: string, where: string) => void;
      fadeThen?: (cb: () => void) => void;
      busy?: boolean;
    };
    const rec = any.parked?.get(type);
    if (!rec || typeof any.startFlight !== 'function' || any.busy) return false;
    const go = () => {
      before?.();
      rec.pos.copy(pose.pos);
      rec.yaw = pose.yaw;
      any.startFlight!.call(ps, type, 'parked');
    };
    if (fade && typeof any.fadeThen === 'function') any.fadeThen.call(ps, go);
    else go();
    return true;
  }

  // ─────────────────────────────── API ───────────────────────────────
  list(maxKm = 30): AirportInfo[] {
    return this.info(this.sitesNear(maxKm * 1000, true));
  }

  /** Like list() but only the sites placed so far (no placement work: agent state, places). */
  listKnown(maxKm = 30): AirportInfo[] {
    return this.info(this.sitesNear(maxKm * 1000, false));
  }

  private info(near: { site: AirportSite; d: number }[]): AirportInfo[] {
    const fx = this.focusAbs.x, fz = this.focusAbs.z;
    return near.map(({ site, d }) => {
      const rt = this.sites.get(site.id);
      const ready = rt?.near ? rt.statics.filter((s) => !s.hidden && !s.destroyed).map((s) => s.type) : this.standTypes(site);
      return {
        id: site.id, kind: site.kind, name: site.name, ax: site.ax, az: site.az, elevation: site.elevation, distance: d,
        bearing: (Math.atan2(site.ax - fx, -(site.az - fz)) * 180 / Math.PI + 360) % 360,
        loaded: !!rt?.rendered || site.id === 'home', ready,
      };
    });
  }

  /** Plane types parked at a site (from its kind; available types only). */
  private standTypes(site: AirportSite): string[] {
    const rt = this.sites.get(site.id);
    if (rt?.model) return rt.model.data.stands.map((s) => s.type).filter((t) => KNOWN_TYPES(t));
    if (site.id === 'home') return ['prop', 'bizjet', 'airliner', 'jumbo', 'viper', 'hammerhead', 'wraith'].filter((t) => KNOWN_TYPES(t));
    const civil: Record<AirportKind, string[]> = {
      hub: ['jumbo', 'jumbo', 'airliner', 'airliner', 'airliner', 'bizjet'], regional: ['prop', 'bizjet', 'airliner'], desert: ['airliner'], altiport: ['prop', 'bizjet'],
      island: ['bizjet', 'airliner'], branch: ['prop', 'airliner'], military: ['viper', 'hammerhead', 'wraith', 'viper', 'airliner'],
    };
    return [...civil[site.kind], 'viper', 'hammerhead', 'wraith'].filter((t) => KNOWN_TYPES(t));
  }

  nearest(ax: number, az: number, kind?: AirportKind): AirportSite | null {
    let best: AirportSite | null = null;
    let bd = Infinity;
    for (let r = 1; r <= 4; r++) {
      const i0 = Math.floor(ax / CELL) - r, i1 = Math.floor(ax / CELL) + r;
      const j0 = Math.floor(az / CELL) - r, j1 = Math.floor(az / CELL) + r;
      for (let j = j0; j <= j1; j++)
        for (let i = i0; i <= i1; i++) {
          const s = this.knowCell(i, j);
          if (!s || (kind && s.kind !== kind)) continue;
          const d = Math.hypot(s.ax - ax, s.az - az);
          if (d < bd) {
            bd = d;
            best = s;
          }
        }
      if (!kind || kind === 'hub') {
        const dh = Math.hypot(HOME_SITE.ax - ax, HOME_SITE.az - az);
        if (dh < bd) {
          bd = dh;
          best = HOME_SITE;
        }
      }
      if (best && bd < r * CELL) break;
    }
    return best;
  }

  resolve(ref: string): AirportSite | null {
    const words = ref.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const kinds: AirportKind[] = ['hub', 'regional', 'desert', 'altiport', 'island', 'branch', 'military'];
    const kind = words.map((w) => (w === 'airbase' || w === 'base' ? 'military' : w === 'international' ? 'hub' : w)).find((w) => (kinds as string[]).includes(w)) as AirportKind | undefined;
    if (!words.length || words[0] === 'nearest' || words[0] === 'near' || (kind && words.length === 1)) return this.nearest(this.focusAbs.x, this.focusAbs.z, kind);
    let id = words[0].replace(/^airport-/, '').replace(/-rwy$/, '');
    if (id === 'home' || id === 'start') return HOME_SITE;
    const byId = airportSiteById(id);
    if (byId) return byId;
    // name fragment among the known sites
    const frag = words.join(' ');
    for (const s of this.known.values()) if (s && s.name.toLowerCase().includes(frag)) return s;
    id = frag;
    return HOME_SITE.name.toLowerCase().includes(id) ? HOME_SITE : null;
  }

  data(id: string): AirportData | null {
    if (id === 'home') return this.ctx.world.data?.airport ?? null;
    return this.sites.get(id)?.model?.data ?? null;
  }

  runwayFor(id: string, wind?: THREE.Vector3 | null): RunwayPick | null {
    const site = id === 'home' ? HOME_SITE : airportSiteById(id);
    if (!site) return null;
    const data = this.data(id) ?? (site.id !== 'home' ? generateAirportSite(site.kind, site.ax, site.az, site.yaw, site.elevation, site.seed, { id: site.id, name: site.name }).data : null);
    if (!data || !data.runways.length) return null;
    const off = this.ctx.origin.offset;
    const w = wind ?? this.ctx.env.wind ?? null;
    // longest runway; direction into the wind (A→B unless the wind blows along A→B)
    const rw = [...data.runways].sort((a, b) => Math.hypot(b.b.x - b.a.x, b.b.z - b.a.z) - Math.hypot(a.b.x - a.a.x, a.b.z - a.a.z))[0];
    const len = Math.hypot(rw.b.x - rw.a.x, rw.b.z - rw.a.z);
    let ax = rw.a.x, ay = rw.a.y, az = rw.a.z, dx = (rw.b.x - rw.a.x) / len, dz = (rw.b.z - rw.a.z) / len, des = rw.designatorA;
    if (site.kind === 'altiport') {
      // take off downhill toward the cliff end (A = low end)
      ax = rw.b.x;
      ay = rw.b.y;
      az = rw.b.z;
      dx = -dx;
      dz = -dz;
      des = rw.designatorB;
    } else if (w && w.x * dx + w.z * dz > 0.3) {
      ax = rw.b.x;
      ay = rw.b.y;
      az = rw.b.z;
      dx = -dx;
      dz = -dz;
      des = rw.designatorB;
    }
    return {
      start: new THREE.Vector3(ax - off.x, ay, az - off.z), dir: new THREE.Vector3(dx, 0, dz),
      heading: (Math.atan2(dx, -dz) * 180 / Math.PI + 360) % 360, length: len, width: rw.width, designator: des, runwayId: rw.id,
    };
  }

  flyAt(typeIn: string, ref: string, extra: string[] = []): string {
    const { ctx } = this;
    const ALIAS: Record<string, string> = {
      prop: 'prop', small: 'prop', cessna: 'prop', jet: 'bizjet', bizjet: 'bizjet', private: 'bizjet', airliner: 'airliner', liner: 'airliner', jumbo: 'jumbo', '747': 'jumbo',
      viper: 'viper', fighter: 'viper', hammerhead: 'hammerhead', striker: 'hammerhead', wraith: 'wraith', stealth: 'wraith',
    };
    let type = ALIAS[typeIn] ?? typeIn;
    let note = '';
    if (!KNOWN_TYPES(type)) {
      note = ` (${typeIn} isn't in the hangar yet: bizjet instead)`;
      type = 'bizjet';
    }
    const site = this.resolve(ref);
    if (!site) return `error: no airport "${ref}" (try: airports)`;
    if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.state !== 'driving') return 'error: cannot start a flight now';
    // load the airport now (colliders + parked planes) so the plane stands on it
    if (site.id !== 'home') {
      let rt = this.sites.get(site.id);
      if (!rt) {
        rt = { site, model: null, renderer: null, body: null, statics: [], apron: null, near: false, job: null, jobKind: null, rendered: false, dist: 0 };
        this.sites.set(site.id, rt);
      }
      try {
        this.ensureReady(rt);
      } catch (err) {
        reportError('[airports] fly-at build failed', err);
      }
      this.flownSite = rt;
    }
    const rw = this.runwayFor(site.id);
    if (!rw) return `error: ${site.name} has no runway`;
    const atStand = extra.includes('stand') || extra.includes('parked');
    const visualLen = type === 'jumbo' ? 70 : type === 'airliner' ? 40 : 20;
    if (atStand) {
      const rt = this.sites.get(site.id);
      const sp = rt?.statics.find((s) => s.type === type && !s.hidden && !s.destroyed);
      if (sp) {
        return this.boardStatic(sp, false) ? `boarding the ${sp.visual?.name ?? type} on its stand at ${site.name}${note}` : 'error: the plane system is busy';
      }
    }
    const pose = { pos: rw.start.clone().addScaledVector(rw.dir, visualLen * 0.5 + 30), yaw: Math.atan2(rw.dir.x, rw.dir.z) };
    pose.pos.y = Math.max(rw.start.y, ctx.world.groundHeightAt(pose.pos.x, pose.pos.z));
    const where = `runway ${rw.designator} (${Math.round(rw.length)} m, heading ${Math.round(rw.heading)}°)`;
    // the static copy of this type at that airport steps aside while you fly it
    const rt = this.sites.get(site.id);
    const sp = rt?.statics.find((s) => s.type === type && !s.hidden && !s.destroyed) ?? null;
    const ok = this.startAt(type as PlaneTypeId, pose, false, () => {
      if (sp) this.hideStatic(sp);
    });
    if (!ok) return 'error: the plane system is busy (try again in a second)';
    if (sp) {
      this.flown = sp;
      this.flownWait = 2.5;
    }
    return `${type} on ${site.name} ${where}${note} · throttle up to roll`;
  }

  // ─────────────────────────────── places / state ───────────────────────────────
  /** Teleport places: car park + runway of every known airport within 40 km (+ home). */
  places(): { id: string; name: string; kind: AirportKind; ax: number; az: number; ay: number; yaw: number; ring: number; rwy: { ax: number; az: number; ay: number; heading: number } | null }[] {
    const out: ReturnType<AirportSystem['places']> = [];
    for (const { site } of this.sitesNear(40000, false)) {
      const th = site.yaw - Math.PI / 2;
      if (site.id === 'home') {
        const d = this.ctx.world.data?.airport;
        const off = this.ctx.origin.offset;
        if (d) {
          const r = d.runways[0];
          out.push({
            id: 'home', name: site.name, kind: 'hub', ax: d.carPark.position.x + off.x, az: d.carPark.position.z + off.z, ay: d.carPark.position.y, yaw: d.carPark.yaw, ring: 0,
            rwy: { ax: r.a.x + off.x, az: r.a.z + off.z, ay: r.a.y, heading: (Math.atan2(r.b.x - r.a.x, -(r.b.z - r.a.z)) * 180 / Math.PI + 360) % 360 },
          });
        }
        continue;
      }
      // car park + runway A threshold from the kind's fixed layout (no model needed)
      const c = Math.cos(th), s = Math.sin(th);
      const cp = CAR_PARK[site.kind];
      const r0 = site.runways[0];
      const L = r0.length / 2;
      const rz = RUNWAYS[site.kind][0].z;
      const rx = RUNWAYS[site.kind][0].x ?? 0;
      out.push({
        id: site.id, name: site.name, kind: site.kind, ring: site.ring,
        ax: site.ax + cp[0] * c + cp[1] * s, az: site.az - cp[0] * s + cp[1] * c, ay: profileY(site.elevation, site.prof, cp[0]) + 0.02, yaw: site.yaw - Math.PI / 2 + Math.PI,
        rwy: site.kind === 'altiport'
          ? { ax: site.ax + (rx + L) * c + rz * s, az: site.az - (rx + L) * s + rz * c, ay: profileY(site.elevation, site.prof, rx + L) + 0.03, heading: (r0.headingDeg + 180) % 360 }
          : { ax: site.ax + (rx - L) * c + rz * s, az: site.az - (rx - L) * s + rz * c, ay: site.elevation + 0.03, heading: r0.headingDeg },
      });
    }
    return out;
  }

  state(): Record<string, unknown> {
    const list = this.listKnown(30);
    const types: Record<string, number> = {};
    for (const a of list) types[a.kind] = (types[a.kind] ?? 0) + 1;
    const n = list[0];
    return {
      nearest: n ? { id: n.id, type: n.kind, name: n.name, km: +(n.distance / 1000).toFixed(2), bearing: Math.round(n.bearing), stands: n.ready } : null,
      within30km: list.length,
      types,
      loaded: [...this.sites.values()].filter((r) => r.rendered).map((r) => ({ id: r.site.id, type: r.site.kind, near: r.near, parked: r.statics.filter((s) => !s.hidden).length })),
    };
  }
}

