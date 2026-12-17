/**
 * B09 · Volcanic lands (ring 1): the live module of the volcanic biome (def src/terrain/biomes/defs/b09-volcanic.ts,
 * land in src/terrain/gen/volcano.ts). Feature name `volcanoes` → `ctx.features.volcanoes` is THE volcano API that
 * E01 (eruptions, blow-apart), E02 (crater dives) and E07 (lava flows) read:
 *  - registry (volcanoes.ts): `near / get / setState / sectors / ventPoints / fallLines / blowApart` (ABSOLUTE records);
 *  - lava (lava.ts): `lavaSurfaceAt`, `addLavaSurface / removeLavaSurface` (E07 publishes its flows), the generic contact
 *    (cars ignite, sink, explode after 3 s; planes burn; things melt), `claim / release` (E02's staged bodies);
 *  - `craterEnter` once per entry when you cross below a rim inside a crater (E02's show starts there);
 *  - ash plumes over the 2 nearest volcanoes (plumes.ts, 1 draw call).
 * Commands: volcanoes, volcano [go|blow|state|info] · places: Crater rim / Above the crater / Volcano foot / Lava river
 * · Codex B09.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import '../../terrain/api';
import { noiseFor } from '../../terrain/gen/noise';
import { riverNearSteps, type RiverHit } from '../../terrain/gen/river';
import { fissureAt, type VolcanoPhase } from '../../terrain/gen/volcano';
import { CarGlow } from './carglow';
import { LavaEmbers } from './embers';
import { FarCaps } from './farcap';
import { FissureCurtains } from './fissures';
import { Fumaroles } from './fumaroles';
import { GeothermalPlant } from './geothermal';
import { LavaContact, type LavaProvider, type LavaStats } from './lava';
import { AshPlumes } from './plumes';
import { RimObservatory } from './rim';
import { SummitSlabs } from './summit';
import { VolcanoRegistry, volcanicAt, type VolcanoRecord } from './volcanoes';

const NAME = 'volcanoes';

declare module '../../core/events' {
  interface GameEvents {
    /**
     * B09's crater entry (TODO(B09): B09 emits it for every body; until it lands E02 emits it for your plane / car /
     * hero). Fired once per entry when a body crosses below the rim inside craterR. position LOCAL.
     */
    craterEnter: { volcanoId: string; kind: 'plane' | 'car' | 'hero' | 'other'; speed: number; position: THREE.Vector3 };
    /** B09: a summit was blown apart (the caldera is cut; position LOCAL, the old crater centre at the rim height). */
    'volcanoes.blown': { id: string; position: THREE.Vector3 };
  }
}

/** One summit sector (wedge) of a big volcano: ABSOLUTE pivot / centre, mass (kg), bearing span (rad). */
export interface VolcanoSector {
  index: number;
  /** ABSOLUTE centre of mass */
  x: number;
  y: number;
  z: number;
  /** ABSOLUTE pivot on the outer foot of the wedge (it topples / slides about it) */
  px: number;
  py: number;
  pz: number;
  mass: number;
  a0: number;
  a1: number;
  state: 'standing' | 'sliding' | 'fixed';
}

/** ctx.features.volcanoes (E01 `B09Like`, E02, E07-b). Records ABSOLUTE. */
export interface VolcanoesApi {
  near(ax: number, az: number, r: number): VolcanoRecord[];
  get(id: string): VolcanoRecord | null;
  setState(id: string, s: VolcanoPhase): void;
  sectors(id: string): VolcanoSector[];
  ventPoints(id: string): number[];
  fallLines(id: string): number[][];
  blowApart(id: string, dir?: { x: number; z: number }): boolean;
  lavaSurfaceAt(ax: number, az: number): number | null;
  addLavaSurface(provider: LavaProvider, owner?: string): () => void;
  removeLavaSurface(provider: LavaProvider): void;
  claim(bodyHandle: number): void;
  release(bodyHandle: number): void;
}

declare module '../../game/features' {
  interface FeatureMap {
    volcanoes: VolcanoesApi;
  }
}

const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
const headingTo = (fx: number, fz: number, tx: number, tz: number) => Math.round(((Math.atan2(tx - fx, -(tz - fz)) * 180) / Math.PI + 360) % 360);
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();

type Kind = 'plane' | 'car' | 'hero' | 'other';
/** What craterEnter needs of a crater (B09 records and E01's VolcanoRec both fit). ABSOLUTE. */
interface CraterLike {
  id: string;
  ax: number;
  az: number;
  craterR: number;
  rimY: number;
  lavaY: number;
}

export class Volcanoes implements FeatureSystem, VolcanoesApi {
  readonly name = NAME;
  readonly registry = new VolcanoRegistry();
  readonly lava: LavaContact;
  plumes: AshPlumes | null = null;
  readonly summit: SummitSlabs;
  fissures: FissureCurtains | null = null;
  readonly geo: GeothermalPlant;
  readonly rim: RimObservatory;
  /** B09-b: far summit silhouettes, lava embers + heat haze, the glowing car, breathing fumaroles */
  readonly farCaps: FarCaps;
  embers: LavaEmbers | null = null;
  carGlow: CarGlow | null = null;
  readonly fumaroles: Fumaroles;
  private carEmberAcc = 0;
  private carHazeT = 0;
  private carWasIn = false;
  private carLastCook = 0;
  private steamT = 0;
  private boltT = 6;
  bolts = 0;
  /** a fissure to tear open after a teleport (s left, length) */
  private pendingFissure: { t: number; len: number } | null = null;
  /** registered volcanoes within 15 km of the focus (2 Hz) */
  nearList: VolcanoRecord[] = [];
  /** every crater craterEnter watches: E01's merged list (B09 + O02 islands + raised cones) when E01 is loaded */
  private craters: CraterLike[] = [];
  biomeNear = false;
  private nearT = 0;
  private biomeT = 0;
  private lastFx = NaN;
  private lastFz = NaN;
  /** craterEnter: the volcano you are below the rim of (once per entry) */
  private belowId = '';
  private enters = 0;
  /** the volcano the places / `volcano go` aim at (ABSOLUTE), refreshed when the anchor moves */
  private focusRec: VolcanoRecord | null = null;
  private focusFrom = { x: NaN, z: NaN };
  /** cached spots near the focus volcano (ABSOLUTE) */
  river: { x: number; z: number; heading: number; forId: string } | null = null;
  private riverJob = '';
  fissure: { x: number; z: number; heading: number; forId: string } | null = null;
  private unsubs: (() => void)[] = [];

  constructor(private ctx: GameContext) {
    this.lava = new LavaContact(ctx);
    this.summit = new SummitSlabs(ctx);
    this.geo = new GeothermalPlant(ctx, this.registry);
    this.rim = new RimObservatory(ctx);
    this.farCaps = new FarCaps(ctx, this.registry);
    this.fumaroles = new Fumaroles(ctx);
  }

  init(): void {
    const ctx = this.ctx;
    this.plumes = new AshPlumes(ctx, (ax, az, r) => this.registry.near(ax, az, r));
    this.fissures = new FissureCurtains(ctx, this.lava);
    this.summit.warm();
    this.geo.warm();
    this.rim.warm();
    this.embers = new LavaEmbers(ctx, this.lava);
    this.carGlow = new CarGlow(ctx);
    this.fumaroles.init();
    this.unsubs.push(
      ctx.events.on('damage.restored', (e) => {
        if (e.near) return;
        this.restore();
      }),
      // a big blast on a glowing fissure tears it open into a lava curtain
      ctx.events.on('damage.hit', (e) => {
        const I = e.input;
        if (!this.biomeNear || !this.fissures || I.radius < 20) return;
        if (I.kind !== 'explosion' && I.kind !== 'beam' && I.kind !== 'impact') return;
        if (typeof I.source === 'string' && I.source.startsWith('volcanoes')) return;
        const off = ctx.origin.offset;
        try {
          this.fissures.open(I.position.x + off.x, I.position.z + off.z, 300 + (I.radius - 20) * 12, Math.max(40, I.radius));
        } catch (err) {
          reportError('[volcanoes] fissure open failed', err);
        }
      }),
    );
  }

  // ─────────────────────────────── API (ctx.features.volcanoes) ───────────────────────────────

  near(ax: number, az: number, r: number): VolcanoRecord[] {
    return this.registry.near(ax, az, r);
  }

  get(id: string): VolcanoRecord | null {
    return this.registry.get(id);
  }

  setState(id: string, s: VolcanoPhase): void {
    this.registry.setState(id, s);
  }

  sectors(id: string): VolcanoSector[] {
    const r = this.registry.get(id);
    if (!r) return [];
    if (r.blown) {
      return this.summit.sectorsOf(id).map((s) => ({ index: s.k, x: s.x, y: s.y, z: s.z, px: s.x, py: s.y, pz: s.z, mass: 0, a0: 0, a1: 0, state: s.done ? 'fixed' : 'sliding' }));
    }
    const out: VolcanoSector[] = [];
    const cr = r.craterR;
    const outer = cr * 2.5;
    const thick = 600;
    // a wedge: 45° of the summit ring between the crater and 2.5 craterR, ~600 m thick (basalt ~2,600 kg/m³)
    const area = (Math.PI * (outer * outer - cr * cr)) / 8;
    const mass = area * thick * 0.5 * 2600;
    for (let k = 0; k < 8; k++) {
      const a0 = (k / 8) * Math.PI * 2;
      const a1 = ((k + 1) / 8) * Math.PI * 2;
      const am = (a0 + a1) / 2;
      const rc = (cr + outer) / 2;
      const ro = outer;
      out.push({
        index: k,
        x: r.ax + Math.cos(am) * rc,
        y: r.rimY - thick * 0.35,
        z: r.az + Math.sin(am) * rc,
        px: r.ax + Math.cos(am) * ro,
        py: r.rimY - thick,
        pz: r.az + Math.sin(am) * ro,
        mass,
        a0,
        a1,
        state: 'standing',
      });
    }
    return out;
  }

  ventPoints(id: string): number[] {
    return this.registry.ventPoints(id);
  }

  fallLines(id: string): number[][] {
    return this.registry.fallLines(id);
  }

  /** The summit goes: a W06 caldera (3 × the crater, 700 m deep) is cut where it stood; the record turns into it. */
  blowApart(id: string, dir?: { x: number; z: number }): boolean {
    const ctx = this.ctx;
    const r = this.registry.get(id);
    if (!r || r.blown) return false;
    const T = ctx.terrain;
    if (!T?.addModifier) return false;
    const e = this.registry.entry(id);
    const cr0 = e ? e.site.craterR : r.craterR;
    const rim0 = r.rimY;
    T.addModifier({ kind: 'caldera', ax: r.ax, az: r.az, r: 3 * cr0, depth: 700, rim: 90, source: `B09:${id}` });
    // the 8 summit sectors break off along the gullies and slide down the flanks (the blast side hardest)
    if (e) {
      try {
        const h = this.hereAbs();
        this.summit.start(id, e.site, dir?.x ?? h.x - r.ax, dir?.z ?? h.z - r.az);
      } catch (err) {
        reportError('[volcanoes] summit sectors failed', err);
      }
    }
    this.registry.markBlown(id);
    this.farCaps.invalidate();
    const off = ctx.origin.offset;
    _p.set(r.ax - off.x, rim0, r.az - off.z);
    ctx.events.emit('volcanoes.blown', { id, position: _p });
    // the hole the summit left: blast what stood on it, scatter and props included
    try {
      ctx.damage?.apply({ position: _p, radius: 3 * cr0, impulse: 400, kind: 'explosion', source: 'volcanoes.blow', legacyEvent: false });
    } catch (err) {
      reportError('[volcanoes] blow damage failed', err);
    }
    this.nearT = 0;
    return true;
  }

  lavaSurfaceAt(ax: number, az: number): number | null {
    return this.lava.surfaceAt(ax, az, true);
  }

  addLavaSurface(provider: LavaProvider, owner?: string): () => void {
    return this.lava.add(provider, owner);
  }

  removeLavaSurface(provider: LavaProvider): void {
    this.lava.remove(provider);
  }

  claim(bodyHandle: number): void {
    this.lava.claim(bodyHandle);
  }

  release(bodyHandle: number): void {
    this.lava.release(bodyHandle);
  }

  // ─────────────────────────────── frame ───────────────────────────────

  private focusPos(out: THREE.Vector3): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    return out.copy(f);
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const f = this.focusPos(_q);
    const fx = f.x + off.x;
    const fz = f.z + off.z;
    // the volcanoes near you (2 Hz, or at once after a jump)
    const jumped = !(Math.abs(fx - this.lastFx) < 800 && Math.abs(fz - this.lastFz) < 800);
    this.nearT -= dt;
    if (this.nearT <= 0 || jumped) {
      this.nearT = 0.5;
      this.lastFx = fx;
      this.lastFz = fz;
      this.nearList = this.registry.near(fx, fz, 15000);
      this.lava.lakes = this.nearList;
      // E02 stops emitting craterEnter once B09 exists: watch E01's raised cones and O02 islands here too
      let list: CraterLike[] = this.nearList;
      try {
        const E = ctx.features.eruption;
        if (E?.volcanoes) list = E.volcanoes(fx, fz, 15000);
      } catch {
        /* E01 off */
      }
      this.craters = list;
    }
    this.biomeT -= dt;
    if (this.biomeT <= 0 || jumped) {
      this.biomeT = 1;
      this.biomeNear = (ctx.terrain?.biomeWeightNear?.('volcanic', 3000) ?? 0) > 0;
      this.lava.biomeNear = this.biomeNear;
    }
    this.craterEnter();
    this.lava.update(dt);
    this.plumes?.update(dt);
    this.summit.update(dt);
    this.fissures?.update(dt);
    try {
      const n0 = this.nearList[0] ?? null;
      this.geo.update(dt, n0, fx, fz);
      this.rim.update(dt, n0, n0 ? (this.registry.entry(n0.id)?.site.breach ?? 0) : 0, fx, fz);
      this.ambient(dt, fx, fz);
    } catch (err) {
      reportError('[volcanoes] structures failed', err);
    }
    try {
      this.polish(dt);
    } catch (err) {
      reportError('[volcanoes] polish failed', err);
    }
    if (this.pendingFissure && (this.pendingFissure.t -= ctx.engine.realDt) <= 0) {
      const len = this.pendingFissure.len;
      this.pendingFissure = null;
      ctx.events.emit('toast', { text: this.openFissure(len), ms: 2400 });
    }
  }

  /**
   * Life in the land: steam hissing out of the fissures around you (2 Hz, 3 probes), and the DIRTY THUNDERSTORM: at
   * night (or in storm weather) violet-white bolts crawl through the ash plume of a smoking volcano within 25 km, now
   * and then one strikes down onto its flank (E03 `ashBolt`: flash, shake, thunder).
   */
  private ambient(dt: number, fx: number, fz: number): void {
    const ctx = this.ctx;
    if (dt <= 0) return;
    this.steamT -= dt;
    if (this.biomeNear && this.steamT <= 0 && ctx.fx.steam) {
      this.steamT = 0.5;
      const n = noiseFor(CONFIG.game.seed);
      const off = ctx.origin.offset;
      for (let k = 0; k < 3; k++) {
        const a = Math.random() * Math.PI * 2;
        const r = 30 + Math.random() * 260;
        const x = fx + Math.cos(a) * r;
        const z = fz + Math.sin(a) * r;
        const F = fissureAt(n, x, z);
        if (F.w < 0.4 || F.d > 12) continue;
        const g = ctx.world.groundHeightAt(x - off.x, z - off.z);
        if (!Number.isFinite(g)) continue;
        _p.set(x - off.x, g + 1.5, z - off.z);
        ctx.fx.steam(_p, 2.5 + Math.random() * 2);
      }
    }
    // the dirty thunderstorm
    const P = this.plumes;
    const S = ctx.features.stormstrike;
    const v = this.nearList[0];
    if (!P || !S?.ashBolt || !v) return;
    const night = GLOBAL_UNIFORMS.uNight.value;
    const storm = ctx.env.weather?.storm ?? 0;
    const busy = v.state === 'rumbling' || v.state === 'erupting' ? 2.5 : 1;
    if (night < 0.45 && storm < 0.3 && busy < 2) return;
    this.boltT -= dt * busy;
    if (this.boltT > 0) return;
    this.boltT = 7 + Math.random() * 14;
    const h = this.hereAbs();
    if ((v.ax - h.x) ** 2 + (v.az - h.z) ** 2 > 25000 * 25000) return;
    if (!P.randomPuff(_p, 300) || !P.randomPuff(_q, 150)) return;
    let ground = false;
    if (Math.random() < 0.22) {
      // down onto the flank below the column
      const off = ctx.origin.offset;
      const a = Math.random() * Math.PI * 2;
      const d = v.craterR * (1.6 + Math.random() * 3);
      const x = v.ax + Math.cos(a) * d;
      const z = v.az + Math.sin(a) * d;
      _q.set(x - off.x, ctx.world.groundHeightAt(x - off.x, z - off.z), z - off.z);
      ground = true;
    }
    if (S.ashBolt(_p, _q, ground, ground ? 1.4 : 0.9)) this.bolts++;
  }

  /**
   * B09-b: the far summit silhouettes (camera-relative), embers + heat haze over the lava, the car glowing as it
   * sinks (embers boiling off it, the air around it shimmering, a lava fountain when it blows), breathing fumaroles.
   */
  private polish(dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    // the volcanic lands are ring 1+ (40 km out): no far-cap scan (≈ 400 hash sites the first time) around home
    const cax = cam.x + off.x;
    const caz = cam.z + off.z;
    this.farCaps.update(dt, cax, caz, cax * cax + caz * caz > 25000 * 25000);
    const E = this.embers;
    E?.update(dt, this.lava.hasSource);
    this.fumaroles.update(dt, this.biomeNear);
    const L = this.lava;
    const inLava = L.carInLava && ctx.game.mode === 'car';
    this.carGlow?.update(dt, inLava, L.carCook, L.carLevel);
    const v = ctx.vehicle;
    if (inLava && v && E) {
      const p = v.state.position;
      this.carEmberAcc += dt * (18 + 50 * L.carCook);
      const n = this.carEmberAcc | 0;
      if (n > 0) {
        this.carEmberAcc -= n;
        _p.set(p.x, Math.max(L.carLevel, p.y - 0.4), p.z);
        E.fountain(_p, n, 3 + 3 * L.carCook, 0.6, 2.2);
      }
      this.carHazeT -= dt;
      if (this.carHazeT <= 0) {
        this.carHazeT = 0.5;
        _p.set(p.x, p.y + 1.2, p.z);
        E.hazeAt(_p, 5 + 2 * L.carCook, 0.6 + 0.5 * L.carCook);
      }
    }
    // the car cooked through and blew in the lava: a fountain of molten spatter
    if (this.carWasIn && !inLava && (v?.state.exploded || this.carLastCook > 0.93) && v && E) {
      const p = v.state.position;
      _p.set(p.x, L.carLevel + 0.3, p.z);
      E.fountain(_p, 160, 9, 7, 2.5);
      E.hazeAt(_p, 14, 1);
      ctx.fire?.ignite(_p, 10, 1);
    }
    this.carWasIn = inLava;
    this.carLastCook = inLava ? L.carCook : 0;
  }

  /** Tear the nearest fissure (≤ 1.5 km from you) open. */
  openFissure(len = 600): string {
    const F = this.fissures;
    if (!F) return 'error: fissures are off';
    const h = this.hereAbs();
    const p = F.nearest(h.x, h.z, 1500);
    if (!p) return 'error: no fissure within 1.5 km';
    return F.open(p.x, p.z, len, 80);
  }

  /** `fissure`: open the nearest one, or go to one first and open it 3 s after the arrival. */
  fissureCmd(len: number): string {
    const h = this.hereAbs();
    if (this.fissures?.nearest(h.x, h.z, 1500)) return this.openFissure(len);
    const r = goVolcano(this, this.ctx, 'fissure', []);
    if (r.startsWith('error')) return r;
    this.pendingFissure = { t: 3.5, len };
    return `${r} · the fissure tears open 3.5 s after you arrive`;
  }

  /** The subject you play (LOCAL position into out) and its kind, or null. */
  private subject(out: THREE.Vector3): Kind | null {
    const ctx = this.ctx;
    const mode = ctx.game.mode as string;
    if (mode === 'plane') {
      if (!ctx.planes?.active) return null;
      out.copy(ctx.planes.state.position);
      return 'plane';
    }
    if (mode === 'car') {
      const s = ctx.vehicle?.state;
      if (!s) return null;
      out.copy(s.position);
      return 'car';
    }
    const f = ctx.control?.active?.focus;
    if (!f) return null;
    out.copy(f);
    return mode === 'hero' ? 'hero' : 'other';
  }

  /** `craterEnter` once per entry: below the rim inside craterR (re-armed above rim + 40 m or outside 1.15 craterR). */
  private craterEnter(): void {
    const ctx = this.ctx;
    if (!this.craters.length) {
      this.belowId = '';
      return;
    }
    const kind = this.subject(_p);
    if (!kind) return;
    const off = ctx.origin.offset;
    const ax = _p.x + off.x;
    const az = _p.z + off.z;
    if (this.belowId) {
      const r = this.craters.find((c) => c.id === this.belowId) ?? this.registry.get(this.belowId);
      if (!r) {
        this.belowId = '';
        return;
      }
      const d2 = (ax - r.ax) ** 2 + (az - r.az) ** 2;
      if (d2 > (r.craterR * 1.15) ** 2 || _p.y > r.rimY + 40) this.belowId = '';
      return;
    }
    for (const r of this.craters) {
      const d2 = (ax - r.ax) ** 2 + (az - r.az) ** 2;
      if (d2 >= r.craterR * r.craterR || _p.y >= r.rimY) continue;
      // only a real entry from above / over the rim (not spawning inside a blown caldera floor)
      if (_p.y < r.lavaY - 60) continue;
      this.belowId = r.id;
      this.enters++;
      const speed = kind === 'plane' ? ctx.planes.state.airspeed : kind === 'car' ? Math.abs(ctx.vehicle.state.speed) : 0;
      ctx.events.emit('craterEnter', { volcanoId: r.id, kind, speed, position: _p.clone() });
      // without E02 the crater still answers: a big lava splash + fire where you went in
      if (!(ctx.features as unknown as { eruption?: unknown }).eruption) this.splashFallback(r);
      break;
    }
  }

  private splashFallback(r: CraterLike): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    _q.set(r.ax - off.x, r.lavaY + 4, r.az - off.z);
    ctx.fx.explosionEx?.({ position: _q, radius: Math.min(120, r.craterR * 0.25), kind: 'impact', nearSurface: 'ground', light: true });
    ctx.fire?.ignite(_q, 30, 1);
  }

  // ─────────────────────────────── places / spots ───────────────────────────────

  /** ABSOLUTE focus point. */
  hereAbs(): { x: number; z: number } {
    const f = this.focusPos(_q);
    const off = this.ctx.origin.offset;
    return { x: f.x + off.x, z: f.z + off.z };
  }

  /** The volcano the places / `volcano go` use: the nearest registered one to you or to the nearest volcanic land. */
  focusVolcano(): VolcanoRecord | null {
    const h = this.hereAbs();
    if (this.focusRec && Math.abs(h.x - this.focusFrom.x) < 3000 && Math.abs(h.z - this.focusFrom.z) < 3000) return this.focusRec;
    this.focusFrom.x = h.x;
    this.focusFrom.z = h.z;
    let rec = this.registry.near(h.x, h.z, 40000)[0] ?? null;
    if (!rec) {
      const s = volcanicAt(h.x, h.z, 0.5) ? null : (this.ctx.terrain?.findBiome?.('volcanic', h.x, h.z) ?? null);
      if (s) rec = this.registry.near(s.ax, s.az, 60000)[0] ?? null;
    }
    this.focusRec = rec;
    if (rec) this.spots(rec);
    return rec;
  }

  /** Lava river / fissure spots near a volcano, searched in ctx.tasks steps (cached per volcano). */
  private spots(rec: VolcanoRecord): void {
    const ctx = this.ctx;
    if ((!this.river || this.river.forId !== rec.id) && this.riverJob !== rec.id) {
      this.riverJob = rec.id;
      const it = riverNearSteps(rec.ax + rec.coneR * 0.9, rec.az, 16000, CONFIG.game.seed);
      ctx.tasks.enqueue(NAME, () => {
        try {
          const r = it.next();
          if (!r.done) return false;
          const hit = r.value as RiverHit | null;
          if (hit) this.river = { x: hit.x, z: hit.z, heading: headingTo(0, 0, hit.info.flowX, hit.info.flowZ), forId: rec.id };
        } catch (err) {
          reportError('[volcanoes] lava river search failed', err);
        }
        this.riverJob = '';
        return true;
      });
    }
    if (!this.fissure || this.fissure.forId !== rec.id) {
      // fissures: a 250 m lattice around the volcano's lower flanks and plains (pure noise, ~1–2 ms)
      const n = noiseFor(CONFIG.game.seed);
      let best: { x: number; z: number; heading: number; forId: string } | null = null;
      let bd = Infinity;
      const R0 = rec.coneR * 0.65;
      for (let ring = 0; ring < 14 && !best; ring++) {
        const R = R0 + ring * 450;
        const steps = Math.ceil((Math.PI * 2 * R) / 250);
        for (let s = 0; s < steps; s++) {
          const a = (s / steps) * Math.PI * 2;
          const x = rec.ax + Math.cos(a) * R;
          const z = rec.az + Math.sin(a) * R;
          const F = fissureAt(n, x, z);
          if (F.w < 0.6 || F.d > 120) continue;
          if (F.d < bd) {
            bd = F.d;
            // project onto the crack, face along it
            const px = x - F.gx * F.s;
            const pz = z - F.gz * F.s;
            best = { x: px, z: pz, heading: headingTo(0, 0, -F.gz, F.gx), forId: rec.id };
          }
        }
      }
      this.fissure = best;
    }
  }

  places(): PlaceDef[] {
    const rec = this.focusVolcano();
    if (!rec) return [];
    const out: PlaceDef[] = [];
    const e = this.registry.entry(rec.id);
    const br = e ? e.site.breach : 0;
    // the rim: on the low breach side, facing into the crater
    const rr = rec.craterR + 70;
    const rx = rec.ax + Math.cos(br) * rr;
    const rz = rec.az + Math.sin(br) * rr;
    out.push({ id: 'volcano.rim', name: `Crater rim · ${rec.name}`, icon: '🌋', category: 'biome', feature: NAME, ax: rx, az: rz, ring: 1, blurb: `the lip of a ${Math.round(rec.peakY)} m volcano, the lava lake 250 m below`, arrive: { agl: 0.5, heading: headingTo(rx, rz, rec.ax, rec.az) } });
    // above the flank, facing the crater (the crater-dive start)
    const ad = 2600;
    const axx = rec.ax + Math.cos(br + Math.PI) * ad;
    const azz = rec.az + Math.sin(br + Math.PI) * ad;
    out.push({ id: 'volcano.air', name: `Above the crater · ${rec.name}`, icon: '✈️', category: 'biome', feature: NAME, ax: axx, az: azz, ring: 1, blurb: 'facing the crater, 900 m above the flank: dive in', arrive: { agl: 900, heading: headingTo(axx, azz, rec.ax, rec.az) } });
    // the foot of the cone
    const bd = rec.coneR * 1.02;
    const bx = rec.ax + Math.cos(br) * bd;
    const bz = rec.az + Math.sin(br) * bd;
    out.push({ id: 'volcano.base', name: `Volcano foot · ${rec.name}`, icon: '⛰️', category: 'biome', feature: NAME, ax: bx, az: bz, ring: 1, blurb: 'the black plains under the cone, facing the summit', arrive: { agl: 0.5, heading: headingTo(bx, bz, rec.ax, rec.az) } });
    if (this.river && this.river.forId === rec.id) out.push({ id: 'volcano.river', name: 'Lava river', icon: '🔥', category: 'biome', feature: NAME, ax: this.river.x, az: this.river.z, ring: 1, blurb: 'molten rock winding to the sea: push a car in', arrive: { agl: 2, heading: this.river.heading } });
    const plant = this.geo.siteOf(rec);
    if (plant) out.push({ id: 'volcano.geothermal', name: plant.name, icon: '🏭', category: 'biome', feature: NAME, ax: plant.ax + Math.cos(plant.yaw) * 160, az: plant.az - Math.sin(plant.yaw) * 160, ring: 1, blurb: 'cooling towers, a turbine hall and 2 km of steam pipe: burst it', arrive: { agl: 1, heading: headingTo(plant.ax + Math.cos(plant.yaw) * 160, plant.az - Math.sin(plant.yaw) * 160, plant.ax, plant.az) } });
    if (this.fissure && this.fissure.forId === rec.id) out.push({ id: 'volcano.fissure', name: 'Glowing fissure', icon: '🌋', category: 'biome', feature: NAME, ax: this.fissure.x, az: this.fissure.z, ring: 1, blurb: 'a crack full of lava: a big bomb tears it open', arrive: { agl: 1, heading: this.fissure.heading } });
    return out;
  }

  // ─────────────────────────────── commands ───────────────────────────────

  /** A record by id / 'nearest' (the focus volcano). */
  pick(id?: string): VolcanoRecord | null {
    if (!id || id === 'nearest' || id === 'near') return this.nearList[0] ?? this.focusVolcano();
    return this.registry.get(id);
  }

  describe(r: VolcanoRecord): string {
    const h = this.hereAbs();
    const d = Math.sqrt((r.ax - h.x) ** 2 + (r.az - h.z) ** 2);
    return `${r.id} · ${r.name} · ${r.state}${r.blown ? ' (caldera)' : ''} · ${km(d)} · peak ${Math.round(r.peakY)} m · crater ${Math.round(r.craterR)} m · rim ${Math.round(r.rimY)} · lava ${Math.round(r.lavaY)} · at ${Math.round(r.ax)} ${Math.round(r.az)}`;
  }

  restore(): void {
    this.registry.restoreAll();
    this.summit.clear();
    this.fissures?.clear();
    this.geo.restore();
    this.rim.restore();
    this.lava.clear();
    this.embers?.clear();
    this.fumaroles.clear();
    this.carGlow?.detach();
    this.farCaps.invalidate();
    this.belowId = '';
    this.nearT = 0;
    this.plumes?.clear();
  }

  status(): Record<string, unknown> {
    const n = this.nearList[0];
    const h = this.hereAbs();
    return {
      biomeNear: this.biomeNear,
      near: this.nearList.length,
      nearest: n ? { id: n.id, name: n.name, state: n.state, blown: n.blown, km: Math.round(Math.sqrt((n.ax - h.x) ** 2 + (n.az - h.z) ** 2) / 100) / 10, peakY: Math.round(n.peakY), rimY: Math.round(n.rimY), lavaY: Math.round(n.lavaY) } : null,
      craterEnters: this.enters,
      below: this.belowId || null,
      lava: this.lava.stats() as LavaStats,
      plumes: this.plumes?.info2() ?? null,
      fissures: { open: this.fissures?.curtains.length ?? 0, opened: this.fissures?.opened ?? 0 },
      geothermal: this.geo.stats(),
      observatory: this.rim.stats(),
      ashBolts: this.bolts,
      farCaps: this.farCaps.drawn,
      embers: { live: this.embers?.live ?? 0, spots: this.embers?.spotCount ?? 0, bursts: this.embers?.bursts ?? 0 },
      carGlow: { twins: this.carGlow?.attached ?? 0, heat: Math.round((this.carGlow?.heat ?? 0) * 100) / 100 },
      fumaroles: { near: this.fumaroles.nearCount, puffs: this.fumaroles.puffs, geysers: this.fumaroles.geysersOn, blown: this.fumaroles.blown },
      summit: this.summit.runs.map((r) => ({ id: r.id, t: Math.round(r.t), sliding: r.slabs.filter((s) => !s.done).length })),
    };
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
    this.ctx.tasks.cancel(NAME);
    this.plumes?.dispose();
    this.plumes = null;
    this.summit.dispose();
    this.fissures?.dispose();
    this.fissures = null;
    this.geo.drop();
    this.rim.drop();
    this.farCaps.dispose();
    this.embers?.dispose();
    this.embers = null;
    this.carGlow?.dispose();
    this.carGlow = null;
    this.fumaroles.dispose();
  }
}

let sys: Volcanoes | null = null;
let CTX: GameContext | null = null;
registerFeature({
  name: NAME,
  ids: ['B09'],
  slot: 'postVehicle',
  create: (ctx) => {
    CTX = ctx;
    return (sys = new Volcanoes(ctx));
  },
});

// ─────────────────────────────── commands ───────────────────────────────

function volcanoesCmd(args: string[]): string {
  const S = sys;
  if (!S) return 'error: volcanoes are off';
  const h = S.hereAbs();
  const r = Math.min(90, Math.max(1, Number(args[0]) || 60)) * 1000;
  let list = S.registry.near(h.x, h.z, r);
  if (!list.length) {
    const site = S.focusVolcano();
    if (site) list = S.registry.near(site.ax, site.az, 30000);
  }
  if (!list.length) return 'no volcano found (biome go volcanic, then volcanoes)';
  return list.slice(0, 12).map((v) => S.describe(v)).join('\n');
}

function goVolcano(S: Volcanoes, ctx: GameContext, kind: string, rest: string[]): string {
  const rec = S.focusVolcano();
  if (!rec) return 'error: no volcano found';
  const id = kind === 'air' ? 'volcano.air' : kind === 'base' || kind === 'foot' ? 'volcano.base' : kind === 'river' || kind === 'lava' ? 'volcano.river' : kind === 'fissure' ? 'volcano.fissure' : kind === 'geothermal' || kind === 'plant' ? 'volcano.geothermal' : 'volcano.rim';
  if (id === 'volcano.geothermal' && !S.geo.siteOf(rec)) return 'error: no geothermal plant at ' + rec.name;
  if (id === 'volcano.river' && (!S.river || S.river.forId !== rec.id)) return 'error: still looking for a lava river near ' + rec.name + ' (try again in a second)';
  if (id === 'volcano.fissure' && (!S.fissure || S.fissure.forId !== rec.id)) return 'error: no fissure found near ' + rec.name;
  const r = ctx.commands.exec(`teleport ${id}${rest.length ? ' ' + rest.join(' ') : ''}`);
  return r.startsWith('error') ? r : `${rec.name} (${rec.id}, peak ${Math.round(rec.peakY)} m, crater ${Math.round(rec.craterR)} m) · ${r}`;
}

function volcanoCmd(args: string[], _raw: string, ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: volcanoes are off';
  const sub = args[0] ?? 'info';
  switch (sub) {
    case 'info':
    case 'status': {
      const rec = S.pick(args[1]);
      return rec ? S.describe(rec) : 'no volcano near (volcano go)';
    }
    case 'list':
      return volcanoesCmd(args.slice(1));
    case 'go':
    case 'goto': {
      const kinds = ['rim', 'air', 'base', 'foot', 'river', 'lava', 'fissure', 'geothermal', 'plant'];
      const kind = args[1] && kinds.includes(args[1]) ? args[1] : 'rim';
      const rest = args.slice(args[1] && kinds.includes(args[1]) ? 2 : 1);
      return goVolcano(S, ctx, kind, rest);
    }
    case 'blow':
    case 'boom':
    case 'paroxysm': {
      const rec = S.pick(args[1]);
      if (!rec) return 'error: no volcano near (volcano go air first)';
      if (rec.blown) return `error: ${rec.name} is already a caldera (restore the world to rebuild it)`;
      const E = ctx.features.eruption;
      if (E?.erupt) {
        const r = E.erupt(rec.id, 'paroxysm');
        if (!r.startsWith('error')) return `${rec.name}: paroxysm (the summit will blow apart in a few seconds)`;
      }
      const h = S.hereAbs();
      const ok = S.blowApart(rec.id, { x: h.x - rec.ax, z: h.z - rec.az });
      return ok ? `${rec.name}: the summit is gone, a caldera ${Math.round(rec.craterR * 2)} m wide glows where it stood` : 'error: could not blow it apart';
    }
    case 'erupt': {
      const rec = S.pick(args[1]);
      if (!rec) return 'error: no volcano near';
      const E = ctx.features.eruption;
      if (!E?.erupt) return 'error: eruptions (E01) are off';
      const scale = (args[2] === 'puff' || args[2] === 'paroxysm' ? args[2] : 'eruption') as 'puff' | 'eruption' | 'paroxysm';
      return E.erupt(rec.id, scale) || `${rec.name}: ${scale}`;
    }
    case 'far': {
      const n = S.farCaps.drawn;
      const h = S.hereAbs();
      const far = S.registry.near(h.x, h.z, 90000).filter((r) => !r.blown && (r.ax - h.x) ** 2 + (r.az - h.z) ** 2 > 11500 * 11500);
      return `${n} far summit silhouette(s) on the horizon (11.5–45/70/90 km by quality)${far.length ? ': ' + far.slice(0, 8).map((r) => `${r.name} ${km(Math.sqrt((r.ax - h.x) ** 2 + (r.az - h.z) ** 2))} at ${headingTo(h.x, h.z, r.ax, r.az)}°`).join(' · ') : ''}`;
    }
    case 'sink':
    case 'melt': {
      const r = goVolcano(S, ctx, 'river', args.slice(1));
      return r.startsWith('error') ? r : `${r} · you land IN the lava river: the car glows from the lava line up, embers boil off it, it explodes after 4 s`;
    }
    case 'state': {
      const s = args[1] as VolcanoPhase;
      if (!['dormant', 'rumbling', 'erupting'].includes(s)) return 'error: volcano state dormant|rumbling|erupting [id]';
      const rec = S.pick(args[2]);
      if (!rec) return 'error: no volcano near';
      S.setState(rec.id, s);
      return `${rec.name}: ${rec.state}`;
    }
    default: {
      const rec = S.registry.get(sub);
      return rec ? S.describe(rec) : `error: unknown volcano sub-command "${sub}"`;
    }
  }
}

registerAgentCommand('volcanoes', (a) => volcanoesCmd(a), 'volcanoes [km = 60] · the big volcanoes of the volcanic lands near you (or near the nearest volcanic land): id · name · state · distance · peak · crater · rim / lava heights · ABSOLUTE x z', { feature: NAME });
registerAgentCommand(
  'volcano',
  volcanoCmd,
  'volcano [info [id]] · volcano go [rim|air|base|river|fissure] [teleport options: as plane.jumbo, foot…] (the nearest big volcano: rim = on the crater lip facing the lava lake, air = 900 m above the flank facing the crater, the crater-dive start) · volcano blow [id] (E01 paroxysm → the summit blows apart into a caldera) · volcano erupt [id] [puff|eruption|paroxysm] · volcano state dormant|rumbling|erupting [id] · volcano list · volcano far (the far summit silhouettes on the horizon) · volcano sink (land your car IN the nearest lava river: it glows red-hot as it sinks and blows after 4 s)',
  { feature: NAME },
);

registerAgentCommand(
  'fissure',
  (args) => {
    const S = sys;
    if (!S) return 'error: volcanoes are off';
    if (args[0] === 'go') return goVolcano(S, CTX!, 'fissure', args.slice(1));
    const len = Math.max(300, Math.min(1000, Number(args.find((a) => /^\d/.test(a))) || 600));
    return S.fissureCmd(len);
  },
  'fissure [open] [length m = 600, 300–1000] · tears the nearest glowing fissure (≤ 1.5 km) open into a curtain of lava fountains 40–80 m high for 20 s, igniting everything within 30 m (no fissure near: teleports to one and opens it 3.5 s later) · fissure go (teleport to a fissure) · any blast ≥ 20 m on a fissure does it too',
  { feature: NAME },
);

registerAgentCommand(
  'geothermal',
  (args) => {
    const S = sys;
    if (!S) return 'error: volcanoes are off';
    const sub = args[0] ?? 'go';
    if (sub === 'go') return goVolcano(S, CTX!, 'geothermal', args.slice(1));
    if (sub === 'burst') {
      if (!S.geo.site) return 'error: no geothermal plant built near you (geothermal go first)';
      const h = S.hereAbs();
      return S.geo.burstNear(h.x, h.z) ? 'the steam pipeline bursts: the burst races along the pipe both ways until a valve holds' : 'error: every segment has already burst';
    }
    return JSON.stringify(S.geo.stats());
  },
  'geothermal [go] (teleport to the nearest volcano\'s geothermal plant: 3 cooling towers, turbine hall, 6 wells, 2 km of steam pipe) · geothermal burst (the pipe nearest to you bursts: a steam chain races along it) · geothermal status · everything there is destructible (towers sink in dust and steam, wells blow out as geysers, the hall squashes and burns)',
  { feature: NAME },
);

registerAgentCommand(
  'fumarole',
  (args) => {
    const S = sys;
    if (!S) return 'error: volcanoes are off';
    const sub = args[0] ?? 'info';
    if (sub === 'blow' || sub === 'break' || sub === 'geyser') return S.fumaroles.blowNearest();
    return `${S.fumaroles.nearCount} fumarole(s) breathing within 220 m · ${S.fumaroles.puffs} puffs · ${S.fumaroles.geysersOn} geyser(s) roaring · ${S.fumaroles.blown} blown out`;
  },
  'fumarole [info] · fumarole blow (the nearest sulfur fumarole within 220 m shatters and blows out: a roaring steam geyser 25–40 m high for 6 s that scalds what stands in it; smashing one with a car or a blast does the same)',
  { feature: NAME, aliases: ['fumaroles'] },
);

registerAgentState(NAME, () => sys?.status() ?? { on: false });

// `fly … target crater` / `target crater`: the nearest crater; homing aims at its lava lake
registerTargetProvider((words) => {
  const S = sys;
  if (!S) return null;
  const w = words.join(' ');
  if (/\b(lava river)\b/.test(w)) {
    const rec = S.focusVolcano();
    return rec && S.river && S.river.forId === rec.id ? { x: S.river.x, z: S.river.z, name: 'the lava river' } : null;
  }
  if (!/\b(crater|volcano|caldera|summit|lava lake)\b/.test(w)) return null;
  const h = S.hereAbs();
  const rec = S.registry.near(h.x, h.z, 40000)[0] ?? S.focusVolcano();
  return rec ? { x: rec.ax, z: rec.az, name: `the crater of ${rec.name}` } : null;
}, NAME);

registerAimProvider((ax, az) => {
  const S = sys;
  if (!S) return null;
  for (const r of S.nearList) {
    if ((ax - r.ax) ** 2 + (az - r.az) ** 2 < (r.craterR * 0.7) ** 2) return r.lavaY + 3;
  }
  return null;
}, NAME);

// ─────────────────────────────── Teleport → places ───────────────────────────────

registerPlace(
  Object.assign((_ctx: GameContext): PlaceDef[] => sys?.places() ?? [], { feature: NAME }),
);

const run = (cmd: string) => () => {
  CTX?.commands.run(cmd);
};
registerGodItem({ id: 'volcanoes.dive', tab: 'world', section: 'Volcanic', label: 'Above the crater (dive in)', icon: '🌋', feature: NAME, kind: 'button', onPress: run('volcano go air'), command: 'volcano go air' });
registerGodItem({ id: 'volcanoes.rim', tab: 'world', section: 'Volcanic', label: 'Crater rim', icon: '⛰️', feature: NAME, kind: 'button', onPress: run('volcano go rim'), command: 'volcano go rim' });
registerGodItem({ id: 'volcanoes.blow', tab: 'world', section: 'Volcanic', label: 'Blow the summit apart', icon: '💥', feature: NAME, kind: 'button', hold: 0.6, onPress: run('volcano blow'), command: 'volcano blow' });
registerGodItem({ id: 'volcanoes.river', tab: 'world', section: 'Volcanic', label: 'Lava river', icon: '🔥', feature: NAME, kind: 'button', onPress: run('volcano go river'), command: 'volcano go river' });
registerGodItem({ id: 'volcanoes.geothermal', tab: 'world', section: 'Volcanic', label: 'Geothermal plant', icon: '🏭', feature: NAME, kind: 'button', onPress: run('geothermal go'), command: 'geothermal go' });
registerGodItem({ id: 'volcanoes.sink', tab: 'world', section: 'Volcanic', label: 'Sink the car in lava', icon: '🚗', feature: NAME, kind: 'button', onPress: run('volcano sink'), command: 'volcano sink' });
registerGodItem({ id: 'volcanoes.fumarole', tab: 'world', section: 'Volcanic', label: 'Blow a fumarole (steam geyser)', icon: '♨️', feature: NAME, kind: 'button', onPress: run('fumarole blow'), command: 'fumarole blow' });
registerGodItem({ id: 'volcanoes.fissure', tab: 'world', section: 'Volcanic', label: 'Tear a fissure open', icon: '🌋', feature: NAME, kind: 'button', onPress: run('fissure'), command: 'fissure' });

registerCodex({
  id: 'B09',
  title: 'Volcanic lands',
  pitch: 'Black rock, lava rivers and volcanoes you can dive into or blow apart.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Volcanic, or Places → Crater rim / Above the crater / Lava river. Tab → World → Volcanic: dive, rim, blow the summit. Tab → Chaos → Volcano → Erupt (E01). Fly any plane into a crater; push a car into a lava river.',
    pad: 'GOD → Teleport → Places → Crater rim / Above the crater. GOD → World → Volcanic.',
    phone: '☰ GOD → Teleport → Places → Crater rim / Above the crater. ☰ GOD → World → Volcanic.',
  },
  tryIt: 'time 21:00; volcano go air; fly jumbo agl 900 speed 200 target crater in 12 · at night: volcano sink (the car glows as it sinks in a lava river, embers boil off it)',
});

