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
import { CELL, HOME_SITE, airportCellKnown, airportSiteAtCell, airportSiteById, externalSitesInRect, padDistance, type AirportSite } from './gen';
import { AIRPORTS } from './config';
import { ApronLife } from './ApronLife';
import { FarPlanes, STATIC_DMG } from './FarPlanes';
import { PlaceClient } from './placeClient';
import type { DestructibleHandle } from '../damage/types';
import { LiveMarks } from '../../world/liveMarks';
import type { AirportGeo } from '../../world/render/airportGeo';
import type { TaskHandle } from '../../core/Tasks';
import { len2 } from '../../core/math';
import { leaveFlatWorld } from '../../world/flat';
import { leakWatch } from '../../core/leakWatch';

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
  /** Map card "Take off here": the button label for a map POI id ('airport' = home, 'airport-<id>'), else null. */
  takeOffLabel(poiId: string): string | null;
  /** Fade, then line up on that airport's active runway (into the wind) in the take-off plane. Returns a report. */
  takeOff(ref: string, type?: string): string;
  /** The plane "Take off here" uses (the last one you flew; god menu World → Airports changes it). */
  takeOffType: string;
  /**
   * ASK-T1-mxr3fr1o: get airport cells placed OFF the main thread (flat (i, j) pairs, e.g. AirportCellsPending.cells).
   * True when they are all placed; else the unplaced ones go to the placement worker (≤ 2 in flight: call again next
   * frame). Without a worker: one cell per call on the main thread (bounded hitch).
   */
  prefetchCells(cells: readonly number[]): boolean;
  /** FR-0004 (T8): every intact plane standing at a loaded airport; take() flies it from its stand, no fade; ok() = still there. */
  forEachParked?(fn: (type: PlaneTypeId, visual: PlaneVisual, take: () => boolean, ok: () => boolean) => void): void;
}

interface StaticPlane {
  stand: StandData;
  /** Index in the site's stands (wrecked-stand memory) and the owning site. */
  idx: number;
  siteId: string;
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

interface SiteRt {
  site: AirportSite;
  model: AirportModel | null;
  renderer: AirportRenderer | null;
  body: RAPIER_T.RigidBody | null;
  statics: StaticPlane[];
  /** Fuel-farm tanks + apron vehicles (near only). */
  apron: ApronLife | null;
  near: boolean;
  /** Far build (model + renderer) then near build (physics + planes): one generator at a time. Yields WAIT while
   * the airport worker builds the site (the slice moves on to the next site). */
  job: Generator<symbol | void> | null;
  jobKind: 'far' | 'near' | null;
  rendered: boolean;
  dist: number;
  /** Stand indices whose plane is a wreck (far silhouettes and near statics share it; cleared on unload). */
  wrecked: Set<number>;
  /** S02 perf: mesh arrays built by the airport worker (with `model`), handed to the renderer. */
  geo: AirportGeo | null;
  /** Being finished synchronously (teleport / runway start / the player on the pad): no waiting on the worker. */
  sync: boolean;
}

/** A build job waiting on the airport worker: the slice moves on to the next site. */
const WAIT = Symbol('airports.wait');

/** A burning airport on the map's chaos layer: what went up, where (ABSOLUTE bounds), when (game seconds). */
interface Burn {
  name: string;
  tanks: number;
  vehicles: number;
  planes: number;
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  last: number;
  label: string;
}

/** Seconds (game) a burning airport reads as a live chain reaction after its last blast, then as burning. */
const CHAIN_S = 6;
const FIRE_S = 110;

const newRt = (site: AirportSite, dist: number): SiteRt => ({
  site, model: null, renderer: null, body: null, statics: [], apron: null, near: false, job: null, jobKind: null, rendered: false, dist, wrecked: new Set(),
  geo: null, sync: false,
});
const byDist = (a: SiteRt, b: SiteRt): number => a.dist - b.dist;

export const PLANE_LABEL: Record<string, string> = {
  prop: 'Prop', bizjet: 'Bizjet', airliner: 'Airliner', jumbo: 'Jumbo', viper: 'Viper', hammerhead: 'Hammerhead', wraith: 'Wraith',
};
/** Map card button labels (prebuilt: the card refreshes every frame while the map is open). */
const TAKEOFF_LABEL: Record<string, string> = Object.fromEntries(Object.entries(PLANE_LABEL).map(([k, v]) => [k, `🛫 Take off here · ${v}`]));

export const KIND_ICON: Record<AirportKind, string> = { hub: '✈️', regional: '🛩️', desert: '🏜️', altiport: '🏔️', island: '🏝️', branch: '🌳', military: '🛡️' };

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
  /** S02-b: instanced silhouettes on the stands of airports drawn beyond the near radius. */
  private far: FarPlanes;
  private offs: (() => void)[] = [];
  private save: { data: { takeOffType: string }; update(fn: (d: { takeOffType: string }) => void): void } | null = null;
  private lastFlownType = '';
  /** S02-b: lattice cells are placed in a worker (main-thread fallback in scanStep). */
  private placer: PlaceClient;
  /** U02 chaos layer: burning airports glow on the map ("Alder Intl · ⛽3 ✈️5"), chain → burning → gone. */
  private marks: LiveMarks;
  private burns = new Map<string, Burn>();
  private clock = 0;
  private burnSweepT = 0;
  /** S02 perf: loaded sites nearest first (re-sorted when sites come / go or the distances refresh, not per frame). */
  private order: SiteRt[] = [];
  private orderDirty = true;
  /** S02 perf: the build jobs run as ONE ctx.tasks slice per frame (Z02 budget, 6 ms behind the fade). */
  private task: TaskHandle | null = null;
  private pid = { scan: -1, plan: -1, build: -1, statics: -1, far: -1 };
  private readonly taskFn = (): boolean => {
    const P = this.ctx.perf;
    P.begin(this.pid.build);
    let more = false;
    try {
      more = this.pump(this.ctx.ui.fadeCovered ? AIRPORTS.budgetFadeMs : AIRPORTS.budgetMs);
    } finally {
      P.end(this.pid.build);
    }
    if (!more) this.task = null;
    return !more;
  };
  private readonly sweepBurn = (b: Burn, id: string): void => {
    const key = `airport:${id}`;
    const age = this.clock - b.last;
    if (age > FIRE_S) {
      this.burns.delete(id);
      this.marks.clear(key);
      return;
    }
    const r = Math.max(60, len2(b.x1 - b.x0, b.z1 - b.z0) * 0.5 + 45);
    this.marks.set(key, age < CHAIN_S ? 'chain' : 'fire', (b.x0 + b.x1) * 0.5, (b.z0 + b.z1) * 0.5, r, b.label);
  };

  constructor(private ctx: GameContext) {
    this.marks = new LiveMarks(ctx, 2, 4);
    this.far = new FarPlanes(ctx, KNOWN_TYPES, (id, idx, wrecked, ax, az) => {
      const rt = this.sites.get(id);
      if (!rt) return;
      if (wrecked) rt.wrecked.add(idx);
      else rt.wrecked.delete(idx);
      if (wrecked) this.burn(id, 'plane', ax, az);
    });
    this.placer = new PlaceClient(
      (i, j, site) => {
        const k = `${i}_${j}`;
        if (!this.known.has(k)) this.remember(k, site);
      },
      // S02 perf: a worker-built airport (model + mesh arrays) for the far job waiting on it (else dropped)
      (id, model, geo) => {
        const rt = this.sites.get(id);
        if (!rt || !model || !geo || rt.model || rt.jobKind !== 'far') return;
        rt.model = model;
        rt.geo = geo;
      },
    );
    const P = ctx.perf;
    if (P) this.pid = { scan: P.id('airports.scan'), plan: P.id('airports.plan'), build: P.id('airports.build'), statics: P.id('airports.statics'), far: P.id('airports.far') };
  }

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
    try {
      this.save = ctx.save.feature('airports', { takeOffType: '' });
    } catch {
      this.save = null;
    }
    this.offs.push(ctx.events.on('qualityChanged', () => this.far.markDirty()));
    // D01 restore (reset / restoreAll): far wrecks and pre-wrecked near statics (no live handle) come back too
    const off = ctx.damage?.onRestore((o) => !o?.near && this.onDamageRestore()); // T1 hook (HEALTH-245): skip partial restores (one chain site)
    if (off) this.offs.push(off);
  }

  warmup(): void {
    this.far.warmup();
    try {
      ApronLife.warm(this.ctx);
    } catch (err) {
      reportError('[airports] apron warm-up failed', err);
    }
  }

  // ─────────────────────────────── loop ───────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    const P = ctx.perf, id = this.pid;
    // T2 hook (G07): flat worlds (Terrain suspended) unload every remote airport and stream none until Earth is back
    if ((ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended) {
      for (const [sid, rt] of this.sites) {
        if (rt === this.flownSite) continue;
        this.unload(rt);
        this.sites.delete(sid);
        this.orderDirty = true;
      }
      return;
    }
    this.computeFocus();
    this.scanT -= ctx.engine.realDt || dt;
    P.begin(id.scan);
    if (this.scanT <= 0) {
      this.scanT = 0.5;
      this.rescan();
    }
    this.scanStep();
    P.end(id.scan);
    P.begin(id.plan);
    this.plan();
    const vh = ctx.engine.size.height;
    for (let k = 0; k < this.order.length; k++) {
      const r = this.order[k].renderer;
      if (r?.ready) r.update(this.focusAbs.x, this.focusAbs.z, vh);
    }
    P.end(id.plan);
    P.begin(id.statics);
    this.updateStatics(dt);
    this.updateFlown(this.ctx.engine.realDt || dt);
    this.updateBoard();
    P.end(id.statics);
    P.begin(id.far);
    this.far.update(ctx.engine.realDt || dt);
    P.end(id.far);
    this.placer.update(ctx.engine.realDt || dt);
    // burning airports on the map: chain (red) while blasts keep coming, then burning (orange), then gone
    this.clock += dt;
    if (this.burns.size) {
      this.burnSweepT -= ctx.engine.realDt || dt;
      if (this.burnSweepT <= 0) {
        this.burnSweepT = 0.25;
        this.burns.forEach(this.sweepBurn);
      }
    }
    this.marks.update();
    // "Take off here" remembers the last plane you flew
    const ps = ctx.planes;
    const cur = ps.active ? (ps.currentType ?? ps.state.type ?? '') : '';
    if (cur && cur !== this.lastFlownType && KNOWN_TYPES(cur)) {
      this.lastFlownType = cur;
      this.takeOffType = cur;
    }
  }

  dispose(): void {
    this.task?.cancel();
    this.task = null;
    for (const rt of this.sites.values()) this.unload(rt);
    this.sites.clear();
    this.order.length = 0;
    this.far.dispose();
    this.placer.dispose();
    this.marks.clearAll();
    this.burns.clear();
    for (const off of this.offs) off();
    this.offs.length = 0;
  }

  get takeOffType(): string {
    const t = this.save?.data.takeOffType || AIRPORTS.takeOffDefault;
    return KNOWN_TYPES(t) ? t : 'airliner';
  }

  set takeOffType(t: string) {
    if (!KNOWN_TYPES(t) || !this.save || this.save.data.takeOffType === t) return;
    this.save.update((d) => {
      d.takeOffType = t;
    });
  }

  /** D01 restoreAll: the far silhouettes and the statics that were wrecked before they were built come back. */
  private onDamageRestore(): void {
    this.far.restoreAll();
    this.marks.clearAll();
    this.burns.clear();
    for (const rt of this.sites.values()) {
      for (const sp of rt.statics) {
        if (!sp.destroyed || sp.handle || sp.hidden || !sp.visual) continue;
        sp.destroyed = false;
        this.placeStatic(sp);
        this.registerStatic(sp);
      }
      rt.wrecked.clear();
    }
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
    if (len2(x - this.scanCx, z - this.scanCz) < 1500 && this.scanQueue.length === 0) {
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
        const k = `${i}_${j}`;
        if (this.known.has(k) || this.placer.isPending(k)) continue;
        const cx = (i + 0.5) * CELL, cz = (j + 0.5) * CELL;
        q.push([i, j, len2(cx - x, cz - z)]);
      }
    q.sort((a, b) => a[2] - b[2]);
    this.scanQueue = q.map(([i, j]) => [i, j]);
    this.chooseLoaded();
  }

  /**
   * S02-b: unknown cells go to the placement worker (≤ 2 in flight, nearest first). Without a worker: one cell every
   * 3rd fast frame on the main thread (placement costs ~3–15 ms the first time; the cells are memoized).
   */
  private scanStep(): void {
    if (this.placer.ok) {
      while (this.scanQueue.length && this.placer.inFlight < 2) {
        const [i, j] = this.scanQueue[0];
        const k = `${i}_${j}`;
        if (this.known.has(k) || this.placer.isPending(k)) {
          this.scanQueue.shift();
          continue;
        }
        if (!this.placer.request(i, j)) break;
        this.scanQueue.shift();
      }
      if (this.placer.ok) return;
    }
    if (++this.scanFrame % 3 !== 0 || (this.ctx.engine.realDt || 0) > 0.03) return;
    const c = this.scanQueue.shift();
    if (!c) return;
    this.knowCell(c[0], c[1]);
  }

  prefetchCells(cells: readonly number[]): boolean {
    let ready = true;
    let sync = false;
    for (let k = 0; k + 1 < cells.length; k += 2) {
      const i = cells[k], j = cells[k + 1];
      if (airportCellKnown(i, j)) continue;
      ready = false;
      if (this.placer.ok) {
        if (!this.placer.isPending(`${i}_${j}`) && !this.placer.request(i, j)) break; // 2 in flight: next frame
      } else if (!sync) {
        sync = true;
        this.knowCell(i, j);
      }
    }
    return ready;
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
    this.remember(k, s);
    return s;
  }

  private remember(k: string, s: AirportSite | null): void {
    this.known.set(k, s);
    if (this.known.size > 4000) {
      const first = this.known.keys().next().value;
      if (first !== undefined) this.known.delete(first);
    }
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
        const d = len2(s.ax - x, s.az - z);
        if (d <= r) out.push({ site: s, d });
      }
    const dh = len2(HOME_SITE.ax - x, HOME_SITE.az - z);
    if (dh <= r) out.push({ site: HOME_SITE, d: dh });
    // O02 island runways / B16 branch strips (registered pure sources)
    for (const s of externalSitesInRect(x - r, z - r, x + r, z + r, this.extTmp)) {
      const d = len2(s.ax - x, s.az - z);
      if (d <= r) out.push({ site: s, d });
    }
    this.extTmp.length = 0;
    out.sort((a, b) => a.d - b.d);
    return out;
  }

  /** Keep the nearest ≤ maxRendered remote sites within renderRadius loaded; near ones get physics + planes. */
  private chooseLoaded(): void {
    // ASK-T1 (Z07-b): phones draw fewer, closer airports (the far ones sit in the fog anyway)
    const mob = this.ctx.quality.isMobile;
    const R = mob ? Math.min(AIRPORTS.renderRadius, AIRPORTS.mobileRenderRadius) : AIRPORTS.renderRadius;
    const want = this.sitesNear(R, false).filter((e) => e.site.id !== 'home' && !this.failed.has(e.site.id)).slice(0, mob ? AIRPORTS.mobileMaxRendered : AIRPORTS.maxRendered);
    const keep = new Set(want.map((e) => e.site.id));
    for (const [id, rt] of this.sites) {
      const d = len2(rt.site.ax - this.focusAbs.x, rt.site.az - this.focusAbs.z);
      if (!keep.has(id) && (d > R + 1500 || (mob && this.sites.size > AIRPORTS.mobileMaxRendered + 1)) && rt !== this.flownSite) {
        this.unload(rt);
        this.sites.delete(id);
      }
    }
    for (const { site, d } of want) {
      let rt = this.sites.get(site.id);
      if (!rt) {
        rt = newRt(site, d);
        this.sites.set(site.id, rt);
      }
      rt.dist = d;
    }
    this.orderDirty = true;
  }

  // ─────────────────────────────── building (time-sliced) ───────────────────────────────
  /** Loaded sites nearest first, rebuilt only when marked dirty (no per-frame array / sort). */
  private refreshOrder(): void {
    if (!this.orderDirty) return;
    this.orderDirty = false;
    this.order.length = 0;
    for (const rt of this.sites.values()) this.order.push(rt);
    this.order.sort(byDist);
  }

  /**
   * Per frame, cheap: which site needs which build (far → near → drop near). The builds run as ctx.tasks slices
   * (pump); a site whose pad the player is standing on is finished right now.
   */
  private plan(): void {
    this.refreshOrder();
    const fx = this.focusAbs.x, fz = this.focusAbs.z;
    const mobFar = this.ctx.quality.isMobile ? AIRPORTS.mobileFarPlanesRadius : 0;
    let work = false;
    for (let k = 0; k < this.order.length; k++) {
      const rt = this.order[k];
      const pd = padDistance(rt.site, fx, fz);
      if (mobFar > 0 && rt.rendered && !rt.near && !rt.job) {
        // ASK-T1 (Z07-b): phones keep the far parked-plane silhouettes only for close airports (hysteresis 500 m)
        const shown = this.far.hasSite(rt.site.id);
        if (shown && pd > mobFar + 500) this.far.removeSite(rt.site.id);
        else if (!shown && pd < mobFar) this.showFar(rt);
      }
      if (!rt.job) {
        const wantNear = pd < (rt.near ? AIRPORTS.nearRadius + 500 : AIRPORTS.nearRadius);
        if (!rt.rendered) this.startJob(rt, 'far');
        else if (wantNear && !rt.near) this.startJob(rt, 'near');
        else if (!wantNear && rt.near && rt !== this.flownSite) this.dropNear(rt);
      }
      if (!rt.job) continue;
      if (pd < 60) {
        // inside / at the pad: finish now behind a fade (the player is standing on it); in view (a jet low over the
        // pad, a car driving in) urgent but sliced: Z02, a whole near build in one visible frame is a hitch
        const covered = this.ctx.ui.fadeCovered;
        rt.sync = !!covered;
        this.runJob(rt, performance.now(), covered ? Infinity : AIRPORTS.budgetFadeMs);
        rt.sync = false;
        if (!rt.job) continue;
      }
      work = true;
    }
    if (work) this.ensureTask();
  }

  private ensureTask(): void {
    if (this.task && !this.task.done && !this.task.cancelled) return;
    this.task = this.ctx.tasks.enqueue('airports', this.taskFn, 0);
  }

  /** The ctx.tasks slice: build jobs nearest site first until `budget` ms are spent. True while work remains. */
  private pump(budget: number): boolean {
    const t0 = performance.now();
    this.refreshOrder();
    let more = false;
    for (let k = 0; k < this.order.length; k++) {
      const rt = this.order[k];
      if (!rt.job) continue;
      if (!this.runJob(rt, t0, budget)) return true;
      if (rt.job) more = true; // waiting on the worker
    }
    return more;
  }

  /** Step a site's job until it ends, waits on the worker or the budget is spent (false = out of budget). */
  private runJob(rt: SiteRt, t0: number, budget: number): boolean {
    while (rt.job) {
      let r: IteratorResult<symbol | void>;
      try {
        r = rt.job.next();
      } catch (err) {
        reportError(`[airports] building ${rt.site.id} failed`, err);
        this.failed.add(rt.site.id);
        this.unload(rt);
        this.sites.delete(rt.site.id);
        this.orderDirty = true;
        return true;
      }
      if (r.done) {
        rt.job = null;
        rt.jobKind = null;
        return true;
      }
      if (r.value === WAIT) return true;
      if (performance.now() - t0 > budget) return false;
    }
    return true;
  }

  private startJob(rt: SiteRt, kind: 'far' | 'near'): void {
    rt.jobKind = kind;
    rt.job = kind === 'far' ? this.buildFar(rt) : this.buildNear(rt);
  }

  /** Synchronously finish building a site (teleports / runway starts: behind the fade; no waiting on the worker). */
  ensureReady(rt: SiteRt): void {
    rt.sync = true;
    try {
      let guard = 0;
      while (guard++ < 100000) {
        if (!rt.job) {
          if (!rt.rendered) this.startJob(rt, 'far');
          else if (!rt.near) this.startJob(rt, 'near');
          else return;
        }
        while (rt.job && guard++ < 100000) {
          if (rt.job.next().done) {
            rt.job = null;
            rt.jobKind = null;
          }
        }
      }
    } finally {
      rt.sync = false;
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

  private *buildFar(rt: SiteRt): Generator<symbol | void> {
    const s = rt.site;
    // S02 perf: the airport worker builds the model + meshes (25–60 ms per hub on a desktop); here we only wrap them
    let asked = false;
    while (!rt.model && !rt.sync && this.placer.ok) {
      if (this.placer.isBuilding(s.id)) asked = true;
      else if (asked) break; // answered without a result (error / timeout / other seed): built here instead
      else if (this.placer.requestBuild(s)) asked = true;
      yield WAIT;
    }
    if (!rt.model) {
      // main thread (no worker, or needed right now): the model in one step, the meshes sliced by the renderer
      rt.model = generateAirportSite(s.kind, s.ax, s.az, s.yaw, s.elevation, s.seed, { id: s.id, name: s.name });
      rt.geo = null;
      yield;
    }
    const m = this.materials();
    const r = new AirportRenderer(rt.model, m.ground, m.facade, m.roof, { origin: { x: s.ax, z: s.az }, deferred: true, detailDist: this.ctx.quality.isMobile ? AIRPORTS.mobileDetailDist : AIRPORTS.detailDist, geo: rt.geo, sliceMs: AIRPORTS.sliceMs });
    rt.geo = null;
    rt.renderer = r;
    r.group.name = `airport-${s.id}`;
    leakWatch.track(r, 'airports.site');
    leakWatch.track(r.group, 'airports.siteMesh'); // Z08: detached = released
    while (!r.buildStep()) yield;
    // placed when it joins the scene (core shifts top-level children on originShift from then on)
    const off = this.ctx.origin.offset;
    r.group.position.set(s.ax - off.x, 0, s.az - off.z);
    this.ctx.engine.scene.add(r.group);
    rt.rendered = true;
    if (!rt.near) this.showFar(rt);
    this.ctx.events.emit('airports.loaded', { id: s.id, kind: s.kind, data: rt.model.data });
  }

  /** Far: the stands get instanced silhouettes (FarPlanes). */
  private showFar(rt: SiteRt): void {
    if (!rt.model || !rt.rendered || rt.near) return;
    if (this.ctx.quality.isMobile && padDistance(rt.site, this.focusAbs.x, this.focusAbs.z) > AIRPORTS.mobileFarPlanesRadius) return; // ASK-T1 (Z07-b)
    this.far.addSite({ id: rt.site.id, name: rt.site.name, stands: rt.model.data.stands, wrecked: rt.wrecked });
  }

  private *buildNear(rt: SiteRt): Generator<symbol | void> {
    if (!rt.model) return;
    yield* this.buildPhysics(rt);
    rt.near = true;
    yield;
    const sid = rt.site.id;
    if (rt.body) rt.apron = new ApronLife(this.ctx, rt.model, rt.body, rt.site.ax, rt.site.az, rt.site.name, (what, ax, az) => this.burn(sid, what, ax, az));
    if (rt.apron) leakWatch.track(rt.apron, 'airports.apron');
    yield;
    // the silhouettes give way stand by stand: hidden once the first real plane is in (≤ 1 frame of overlap)
    let first = true;
    const stands = rt.model.data.stands;
    for (let idx = 0; idx < stands.length; idx++) {
      const st = stands[idx];
      if (!KNOWN_TYPES(st.type)) continue;
      const sp = this.createStatic(rt, st, idx);
      if (sp) {
        rt.statics.push(sp);
        if (first) {
          first = false;
          this.far.removeSite(rt.site.id);
        }
        yield;
      }
    }
    this.far.removeSite(rt.site.id);
  }

  private dropNear(rt: SiteRt): void {
    for (const sp of rt.statics) this.disposeStatic(sp);
    rt.statics.length = 0;
    rt.apron?.dispose();
    leakWatch.released(rt.apron);
    rt.apron = null;
    this.ctx.physics.removeBody(rt.body);
    rt.body = null;
    rt.near = false;
    if (this.injected && !rt.statics.includes(this.injected)) this.injected = null;
    this.showFar(rt);
  }

  private unload(rt: SiteRt): void {
    rt.job = null;
    rt.jobKind = null;
    rt.geo = null;
    if (this.burns.delete(rt.site.id)) this.marks.clear(`airport:${rt.site.id}`);
    this.far.removeSite(rt.site.id);
    rt.rendered = false;
    this.dropNear(rt);
    rt.wrecked.clear();
    if (rt.renderer) {
      rt.renderer.dispose();
      leakWatch.released(rt.renderer);
      rt.renderer = null;
      this.ctx.events.emit('airports.unloaded', { id: rt.site.id });
    }
    rt.rendered = false;
    rt.model = null;
  }

  // T4 hook (B16): a branch airstrip goes down with its titan limb (snapped / felled): unload it and keep it unloaded
  // until `undrop` (world restore). Called duck-typed from src/features/biome-titans (ctx.airports.drop?.(id)).
  drop(id: string): boolean {
    this.failed.add(id);
    const rt = this.sites.get(id);
    if (!rt) return false;
    this.unload(rt);
    this.sites.delete(id);
    return true;
  }

  undrop(id: string): boolean {
    return this.failed.delete(id);
  }

  /**
   * One fixed body at the pad centre: ground slab (top = elevation), buildings, solids, tanks. S02 perf: colliders
   * in batches of 24 (a hub has ~150: several ms in one frame on a phone); the slab comes first.
   */
  private *buildPhysics(rt: SiteRt): Generator<void> {
    const { physics } = this.ctx;
    const m = rt.model!;
    const s = rt.site;
    const off = this.ctx.origin.offset;
    const body = physics.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(s.ax - off.x, 0, s.az - off.z));
    rt.body = body; // owned from now on: dropNear / unload remove it even mid-build
    let n = 0;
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
      const len = len2(u1 - u0, y1 - y0);
      const pitch = Math.atan2(y1 - y0, u1 - u0);
      const um = (u0 + u1) / 2, ym = (y0 + y1) / 2;
      // centre 1 m below the surface along the tilted normal
      _e.set(-pitch, f.yaw, 0, 'YXZ');
      _q.setFromEuler(_e);
      _v.set(0, -1, 0).applyQuaternion(_q);
      add(RAPIER.ColliderDesc.cuboid(f.hw, 1, len / 2).setTranslation(um * sn + _v.x, ym + _v.y, um * cs + _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }), 'ground', 'asphalt');
    }
    yield;
    for (const b of m.lots ?? []) {
      if (rt.body !== body) return; // dropped meanwhile
      add(RAPIER.ColliderDesc.cuboid(b.w / 2, b.h / 2, b.d / 2).setTranslation(b.x - s.ax, b.y + b.h / 2, b.z - s.az).setRotation(yawQ(b.yaw)), 'building', b.glass ? 'glass' : 'concrete');
      if (++n % 24 === 0) yield;
    }
    for (const so of m.solids) {
      if (!so.collide) continue;
      if (rt.body !== body) return;
      add(RAPIER.ColliderDesc.cuboid(so.w / 2, so.h / 2, so.d / 2).setTranslation(so.cx - s.ax, so.cy + so.h / 2, so.cz - s.az).setRotation(yawQ(so.yaw)), so.mat === 8 ? 'misc' : 'building', so.mat === 8 ? 'metal' : 'concrete');
      if (++n % 24 === 0) yield;
    }
    for (const c of m.cylinders) {
      if (!c.collide) continue;
      if (rt.body !== body) return;
      add(RAPIER.ColliderDesc.cylinder(c.h / 2, c.r).setTranslation(c.cx - s.ax, c.cy + c.h / 2, c.cz - s.az), 'misc', 'concrete');
      if (++n % 24 === 0) yield;
    }
  }

  // ─────────────────────────────── parked planes ───────────────────────────────
  private createStatic(rt: SiteRt, st: StandData, idx: number): StaticPlane | null {
    const { ctx } = this;
    const type = st.type as PlaneTypeId;
    let visual: PlaneVisual;
    try {
      visual = ctx.planeModels.create(type);
    } catch {
      return null;
    }
    const sp: StaticPlane = { stand: st, idx, siteId: rt.site.id, type, visual, body: null, hidden: false, lod: -1, length: Math.max(8, visual.dims.length), handle: null, destroyed: false };
    visual.root.name = `airport-${rt.site.id}-${type}`;
    leakWatch.track(sp, 'airports.stand');
    leakWatch.track(visual.root, `airports.plane`); // Z08: detached = released
    try {
      visual.setLights({ nav: false, strobe: false, beacon: false, landing: false });
    } catch {
      /* optional */
    }
    ctx.engine.scene.add(visual.root);
    this.placeStatic(sp);
    // cooked off while it was a far silhouette: arrives as a wreck (its fire is still burning in fx), no live handle
    if (rt.wrecked.has(idx)) this.wreckStatic(sp, true);
    else this.registerStatic(sp);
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
    leakWatch.released(sp);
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
    const ps = this.ctx.planes;
    // the site you took off from stays loaded only while you are around it (then it streams like any other)
    const fs = this.flownSite;
    if (fs && ((!ps.active && !this.flown) || padDistance(fs.site, this.focusAbs.x, this.focusAbs.z) > AIRPORTS.nearRadius + 1000)) this.flownSite = null;
    const sp = this.flown;
    if (!sp) return;
    const cur = ps.currentType ?? ps.state.type;
    if (ps.active && cur === sp.type) {
      this.flownWait = 0;
      return;
    }
    if (this.flownWait > 0) {
      this.flownWait -= realDt;
      return;
    }
    this.releaseFlown();
  }

  /** The flown static copy comes back on its stand, repaired (flight over, or another plane taken). */
  private releaseFlown(): void {
    const sp = this.flown;
    this.flown = null;
    if (!sp?.visual) return;
    sp.destroyed = false;
    this.sites.get(sp.siteId)?.wrecked.delete(sp.idx);
    this.placeStatic(sp);
    this.registerStatic(sp);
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
          this.sites.get(sp.siteId)?.wrecked.delete(sp.idx);
        }
      },
    });
  }

  private unregisterStatic(sp: StaticPlane): void {
    sp.handle?.unregister();
    sp.handle = null;
  }

  /** A parked plane cooked off: charred, torn (fin / a wingtip / an engine gone), slumped on its belly, burning. */
  private wreckStatic(sp: StaticPlane, quiet = false): void {
    const v = sp.visual;
    if (!v || sp.destroyed || sp.hidden) return;
    sp.destroyed = true;
    this.sites.get(sp.siteId)?.wrecked.add(sp.idx);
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
    if (quiet) return;
    _v.copy(root.position);
    _v.y += v.dims.height * 0.2;
    this.ctx.fx.fuelFire?.({ position: _v, size: Math.max(4, v.dims.span * 0.32), duration: 90, onWater: false });
    const off = this.ctx.origin.offset;
    this.burn(sp.siteId, 'plane', root.position.x + off.x, root.position.z + off.z);
  }

  /** Something went up at an airport (ABSOLUTE x/z): its live map mark grows to cover the fire, the count ticks up. */
  private burn(siteId: string, what: 'tank' | 'vehicle' | 'plane', ax: number, az: number): void {
    const rt = this.sites.get(siteId);
    if (!rt || !Number.isFinite(ax) || !Number.isFinite(az)) return;
    let b = this.burns.get(siteId);
    if (!b) {
      b = { name: rt.site.name, tanks: 0, vehicles: 0, planes: 0, x0: ax, z0: az, x1: ax, z1: az, last: this.clock, label: '' };
      this.burns.set(siteId, b);
    }
    if (what === 'tank') b.tanks++;
    else if (what === 'plane') b.planes++;
    else b.vehicles++;
    b.x0 = Math.min(b.x0, ax);
    b.z0 = Math.min(b.z0, az);
    b.x1 = Math.max(b.x1, ax);
    b.z1 = Math.max(b.z1, az);
    b.last = this.clock;
    b.label = `${b.name} ·${b.tanks ? ` ⛽${b.tanks}` : ''}${b.planes ? ` ✈️${b.planes}` : ''}${b.vehicles ? ` 🚚${b.vehicles}` : ''}`;
    this.sweepBurn(b, siteId);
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
          const d = len2(_v.x - cp.x, _v.z - cp.z);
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

  // T8 hook (FR-0004): the character on foot climbs into a plane on its stand
  forEachParked(fn: (type: PlaneTypeId, visual: PlaneVisual, take: () => boolean, ok: () => boolean) => void): void {
    for (const rt of this.sites.values())
      for (const sp of rt.statics) {
        const v = sp.visual;
        if (v && !sp.hidden && !sp.destroyed) fn(sp.type, v, () => this.boardStatic(sp, false), () => sp.visual === v && !sp.hidden && !sp.destroyed);
      }
  }

  /** Board a static plane: the plane system's record of that type moves here and the flight starts on the stand. */
  boardStatic(sp: StaticPlane, fade: boolean): boolean {
    const pose = () => {
      // the site may have dropped during the fade (static disposed): nothing to board then
      if (!sp.visual || sp.destroyed) return null;
      const off = this.ctx.origin.offset;
      return { pos: new THREE.Vector3(sp.stand.p.x - off.x, sp.stand.p.y, sp.stand.p.z - off.z), yaw: sp.stand.yaw };
    };
    const ok = this.startAt(sp.type, pose, fade, () => this.hideStatic(sp));
    if (!ok) return false;
    if (this.flown && this.flown !== sp) this.releaseFlown();
    this.flown = sp;
    this.flownWait = 2.5;
    this.flownSite = this.sites.get(sp.siteId) ?? null;
    this.injected = null;
    return true;
  }

  /**
   * Start a ground flight of `type` at a LOCAL pose through P01's `IPlaneSystem.startAt` (the type's flyable record
   * moves there). `before` runs right before the flight starts (hide the static copy so the flown plane doesn't hit
   * it); `fade` wraps it in the UI fade (F-boarding, map take-off). False when the plane system can't start one now.
   */
  private startAt(type: PlaneTypeId, pose: () => { pos: THREE.Vector3; yaw: number } | null, fade: boolean, before?: () => void, after?: () => void): boolean {
    const ps = this.ctx.planes;
    if (typeof ps.startAt !== 'function' || !KNOWN_TYPES(type)) return false;
    let started = false;
    const go = () => {
      // G07: from a flat world, Earth comes back first (at full cover, before the site is built and the pose computed)
      leaveFlatWorld(this.ctx);
      // LOCAL pose computed at full black (an origin shift may have happened during the fade: a jet covers 2 km in 3 s)
      const p = pose();
      if (!p) return;
      // P01 (T7): `before` runs right before the plane appears; R / respawn return to this pose; false = busy (nothing ran)
      started = ps.startAt!(type, p, 'ground', { before }) !== false;
      if (started) after?.();
    };
    if (fade) this.fadeThen(go);
    else go();
    return fade || started;
  }

  /** Fade to black, run cb at full black, fade back (the 1.5 s timer runs it if the fade never calls back). */
  private fadeThen(cb: () => void): void {
    let done = false;
    const run = () => {
      if (done) return;
      done = true;
      try {
        cb();
      } catch (err) {
        reportError('[airports] start failed', err);
      }
    };
    try {
      this.ctx.ui.fade(run);
    } catch {
      run();
    }
    window.setTimeout(run, 1500);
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
          const d = len2(s.ax - ax, s.az - az);
          if (d < bd) {
            bd = d;
            best = s;
          }
        }
      if (!kind || kind === 'hub') {
        const dh = len2(HOME_SITE.ax - ax, HOME_SITE.az - az);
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

  /** S02 perf: site data of an airport that isn't loaded (runway starts, retries): generated once, then cached. */
  private dataCache = new Map<string, AirportData>();
  private unloadedData(site: AirportSite): AirportData {
    const key = site.id + ':' + site.seed; // ids are lattice cells: the world seed changes what stands there
    let d = this.dataCache.get(key);
    if (!d) {
      d = generateAirportSite(site.kind, site.ax, site.az, site.yaw, site.elevation, site.seed, { id: site.id, name: site.name }).data;
      this.dataCache.set(key, d);
      if (this.dataCache.size > 48) this.dataCache.delete(this.dataCache.keys().next().value!);
    }
    return d;
  }

  runwayFor(id: string, wind?: THREE.Vector3 | null): RunwayPick | null {
    const site = id === 'home' ? HOME_SITE : airportSiteById(id);
    if (!site) return null;
    const data = this.data(id) ?? (site.id !== 'home' ? this.unloadedData(site) : null);
    if (!data || !data.runways.length) return null;
    const off = this.ctx.origin.offset;
    const w = wind ?? this.ctx.env.wind ?? null;
    // longest runway; direction into the wind (A→B unless the wind blows along A→B)
    const rw = [...data.runways].sort((a, b) => len2(b.b.x - b.a.x, b.b.z - b.a.z) - len2(a.b.x - a.a.x, a.b.z - a.a.z))[0];
    const len = len2(rw.b.x - rw.a.x, rw.b.z - rw.a.z);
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

  flyAt(typeIn: string, ref: string, extra: string[] = [], fade = false): string {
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
    const ptype = type as PlaneTypeId;
    const site = this.resolve(ref);
    if (!site) return `error: no airport "${ref}" (try: airports)`;
    if (typeof ctx.planes.startAt !== 'function') return 'error: the plane system cannot start at airports (P01 startAt missing)';
    if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.state !== 'driving') return 'error: cannot start a flight now';
    // load the airport now (colliders + parked planes) so the plane stands on it (under the fade when there is one)
    const prepare = (): SiteRt | null => {
      if (site.id === 'home') return null;
      let rt = this.sites.get(site.id);
      if (!rt) {
        rt = newRt(site, 0);
        this.sites.set(site.id, rt);
        this.orderDirty = true;
      }
      try {
        this.ensureReady(rt);
      } catch (err) {
        reportError('[airports] fly-at build failed', err);
      }
      this.flownSite = rt;
      return rt;
    };
    const rw0 = this.runwayFor(site.id);
    if (!rw0) return `error: ${site.name} has no runway`;
    if (extra.includes('stand') || extra.includes('parked')) {
      const sp = prepare()?.statics.find((s) => s.type === type && !s.hidden && !s.destroyed);
      if (sp) return this.boardStatic(sp, fade) ? `boarding the ${sp.visual?.name ?? type} on its stand at ${site.name}${note}` : 'error: the plane system is busy';
    }
    const visualLen = type === 'jumbo' ? 70 : type === 'airliner' ? 40 : 20;
    // the static copy of this type at that airport steps aside while you fly it
    let sp: StaticPlane | null = null;
    const pose = () => {
      const rt = prepare();
      const rw = this.runwayFor(site.id) ?? rw0; // LOCAL now (after any origin shift during the fade)
      sp = rt?.statics.find((s) => s.type === type && !s.hidden && !s.destroyed) ?? null;
      const p = { pos: rw.start.clone().addScaledVector(rw.dir, visualLen * 0.5 + 30), yaw: Math.atan2(rw.dir.x, rw.dir.z) };
      p.pos.y = Math.max(rw.start.y, ctx.world.groundHeightAt(p.pos.x, p.pos.z));
      return p;
    };
    const ok = this.startAt(ptype, pose, fade, () => {
      if (this.flown && this.flown !== sp) this.releaseFlown();
      if (sp) this.hideStatic(sp);
    }, () => {
      if (sp) {
        this.flown = sp;
        this.flownWait = 2.5;
      }
    });
    if (!ok || (!fade && !(ctx.planes.active && (ctx.planes.currentType ?? ctx.planes.state.type) === type))) return 'error: the plane system is busy (try again in a second)';
    const w = ctx.env.wind;
    const wk = w ? len2(w.x, w.z) * 3.6 : 0;
    const wind = wk > 3 ? ` · wind ${Math.round(wk)} km/h on the nose` : '';
    return `${type} on ${site.name} runway ${rw0.designator} (${Math.round(rw0.length)} m, heading ${Math.round(rw0.heading)}°)${wind}${note} · throttle up to roll`;
  }

  // ─────────────────────────────── map: pins + "Take off here" ───────────────────────────────
  /** The airport behind a map POI / place id ('airport' = home pin, 'airport-<id>', 'airport-<id>-rwy'). */
  private poiSite(poiId: string): AirportSite | null {
    if (poiId === 'airport' || poiId === 'airport-home' || poiId === 'airport-home-rwy') return HOME_SITE;
    if (!poiId.startsWith('airport-')) return null;
    const id = poiId.slice(8).replace(/-rwy$/, '');
    return this.known.get(id) ?? airportSiteById(id);
  }

  takeOffLabel(poiId: string): string | null {
    if (poiId !== 'airport' && !poiId.startsWith('airport-')) return null;
    return TAKEOFF_LABEL[this.takeOffType] ?? TAKEOFF_LABEL.viper;
  }

  takeOff(ref: string, type?: string): string {
    const site = this.poiSite(ref) ?? this.resolve(ref || 'nearest');
    let r: string;
    if (!site) r = `error: no airport "${ref}" (try: airports)`;
    else {
      const t = type || this.takeOffType;
      r = this.flyAt(t, site.id, [], true);
      if (!r.startsWith('error')) r = `🛫 Cleared for take-off · ${r}`;
    }
    this.ctx.events.emit('toast', { text: r.startsWith('error: ') ? r.slice(7) : r, ms: 3200 });
    return r;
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
      loaded: [...this.sites.values()].filter((r) => r.rendered).map((r) => ({ id: r.site.id, type: r.site.kind, near: r.near, parked: r.statics.filter((s) => !s.hidden).length, wrecked: r.wrecked.size })),
      far: { ...this.far.stats },
      burning: [...this.burns.entries()].map(([id, b]) => ({ id, name: b.name, tanks: b.tanks, vehicles: b.vehicles, planes: b.planes, chain: this.clock - b.last < CHAIN_S })),
      takeOffType: this.takeOffType,
      placement: { worker: this.placer.ok, inFlight: this.placer.inFlight, queued: this.scanQueue.length, placed: this.placer.stats.placed, avgMs: +this.placer.stats.avgMs.toFixed(1), maxMs: +this.placer.stats.maxMs.toFixed(1) },
      // S02 perf: airports built in the worker (model + meshes) and the main-thread build slices still pending
      builds: { inFlight: this.placer.buildsInFlight, built: this.placer.stats.built, avgMs: +this.placer.stats.buildAvgMs.toFixed(1), maxMs: +this.placer.stats.buildMaxMs.toFixed(1), jobs: this.order.filter((r) => r.job).map((r) => `${r.site.id}:${r.jobKind}`) },
    };
  }
}

