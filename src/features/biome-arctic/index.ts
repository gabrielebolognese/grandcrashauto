/**
 * B08 · Arctic tundra & glaciers (ring 1): the live module of the arctic biome (def src/terrain/biomes/defs/b08-arctic.ts,
 * land in src/terrain/gen/arctic.ts).
 *  - SEA ICE: every sea (and the active lake) of the arctic is a frozen white plain you can drive and land on. The
 *    ocean draws it (Ocean.ts ice style: src/world/env/seaIce.ts), this module gives it physics: the CRACK MASK
 *    (crackMask.ts, 2 m texels around you: leads, blast holes, crack lines) and the ICE TILES (iceSheet.ts, fixed
 *    cuboid rows within 200 m cut at the mask's open water). Intact ice is ground for the car, the water timeline,
 *    buoyancy and the tyre grip (0.25: it slides).
 *  - THE ICE QUAKE: any blast on the ice opens a hole (0.6 R), floes tilt and bob in it, 6–12 cracks race out at
 *    300 m/s (3–8 R, branching; torn open near the hole), a pressure ridge heaves up in a ring, the fresh cracks
 *    glow cold-blue. Things inside the hole go for a swim (O01's float → sink timeline).
 *  - THIN ICE: anything over 40 t standing or slower than 20 m/s on the ice (a jumbo, a tanker) groans, cracks, and
 *    breaks through within ~3 s: a hole under it, it sinks tail first (O01 `waterEntry`).
 * Station / aurora storm: station.ts. Commands: arctic, icequake, jumboice · places: Frozen Sea, Ice Cap · Codex B08.
 */
import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { len2, len3 } from '../../core/math';
import { G, RAPIER as R, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { newSeaInfo, seaSigned } from '../../terrain/gen/geo';
import { nearestIceCap } from '../../terrain/gen/arctic';
import { SEA_ICE, SEA_ICE_UNIFORMS } from '../../world/env/seaIce';
import '../../terrain/api';
import '../../world/env/api';
import type { DamageInput } from '../damage/types';
import { ICE_HOOK } from '../thinice/hook';
import { boomSound, breakSound, pingSound, ridgeSound, throughSound } from '../thinice/sound';
import { CFG } from './config';
import { CRACK, CrackMask, OPEN } from './crackMask';
import { Floes, Ridges, iceSlabGeometry } from './floes';
import { IceTiles } from './iceSheet';
import { Bergs } from './bergs';
import { IceRoads, type IceRoadLine } from './iceRoad';
import { registry } from '../../game/registry';
import { Station, nearestStation, stationWarmList, type StationSite } from './station';
import { hash2 } from '../../terrain/gen/noise';
import type { Spectacle } from '../../world/env/spectacle/Spectacle';

const NAME = 'arctic';
const MIX = newBiomeMix();
const SEA = newSeaInfo();
const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _t = { x: 0, y: 0, z: 0 };
const _v = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const LOAD_FILTER = groups(G.ALL, G.PLAYER | G.PARKED | G.NPC | G.DEBRIS | G.PLANE | G.PROP);
const MAX_LOADS = 48;

let arcticIdx = -2;
/** The arctic dominates at an ABSOLUTE point. */
function arcticAt(ax: number, az: number, slack = 0.3): boolean {
  if (arcticIdx === -2) arcticIdx = biomeIndexOf('arctic');
  if (arcticIdx < 0) return false;
  const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
  return m.a === arcticIdx && m.t + m.u < slack;
}

const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
const headingOf = (dx: number, dz: number) => Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

interface Tip {
  x: number;
  z: number;
  dx: number;
  dz: number;
  left: number;
  dist: number;
  R: number;
  depth: number;
  seg: number;
  open: number;
}

interface SeaSpot {
  x: number;
  z: number;
  heading: number;
}

export class Arctic implements FeatureSystem {
  readonly name = NAME;
  near = false;
  private nearT = 0;
  readonly mask: CrackMask;
  /** coarse 16 m mask (~4 km): the crack network seen from the air */
  readonly farMask: CrackMask;
  readonly tiles: IceTiles;
  readonly floes: Floes;
  readonly ridges: Ridges;
  readonly bergs: Bergs;
  readonly roads: IceRoads;
  private quakeRoad: IceRoadLine | null = null;
  private stationRoad: IceRoadLine | null = null;
  private stationRoadKey = '';
  /** the blast of a staged quake (ABSOLUTE): the trucks settle first */
  private blastAt: { t: number; ax: number; az: number; R: number } | null = null;
  private slabGeo: THREE.BufferGeometry;
  private tips: Tip[] = [];
  private glow = 0;
  private pingT = 0;
  private levelT = 0;
  private level = CONFIG.world.waterLevel;
  private ambT = 8;
  private creakT = 2;
  private loadT = 0;
  private loadTimers = new Map<number, number>();
  private loadWarned = new Set<number>();
  private loadH: number[] = [];
  private shape: RAPIER.Cuboid | null = null;
  private shapeR = 0;
  quakes = 0;
  throughs = 0;
  lastQuake: { ax: number; az: number; R: number } | null = null;
  /** A quake scheduled after a teleport onto the ice (s left, radius, metres ahead). */
  private pending: { t: number; R: number; ahead: number } | null = null;
  private prevGrip: typeof ICE_HOOK.gripAt = null;
  private readonly gripFn = (x: number, y: number, z: number, mass: number): number => {
    const p = this.prevGrip;
    const g = p ? p(x, y, z, mass) : 0;
    if (g > 0) return g;
    const T = this.tiles;
    if (!T.active || y > T.top + 0.9 || y < T.top - 2) return 0;
    const o = this.ctx.origin.offset;
    return T.solidAtAbs(x + o.x, z + o.z) ? (mass > 6000 ? CFG.ice.gripHeavy : CFG.ice.grip) : 0;
  };
  private readonly solidFn = (x: number, z: number): boolean => {
    const o = this.ctx.origin.offset;
    return this.tiles.solidAtAbs(x + o.x, z + o.z);
  };
  /** LOCAL: the ice top where the arctic sea is frozen (teleport / spawn arrivals, far from the tiles too), else null. */
  private readonly groundFn = (x: number, z: number): number | null => {
    const o = this.ctx.origin.offset;
    const ax = x + o.x;
    const az = z + o.z;
    const T = this.tiles;
    if (T.active && len2(ax - T.cx, az - T.cz) < T.radius - 10) return T.solidAtAbs(ax, az) ? T.top : null;
    if (seaSigned(ax, az, CONFIG.game.seed, SEA).c > -4) return null;
    if (!arcticAt(ax, az, 0.5)) return null;
    if (this.mask.valueAt(ax, az) >= OPEN) return null;
    return CONFIG.world.waterLevel + SEA_ICE.top;
  };
  private readonly visit = (c: RAPIER.Collider): boolean => {
    const b = c.parent();
    if (!b) return true;
    const h = b.handle;
    for (let i = 0; i < this.loadH.length; i++) if (this.loadH[i] === h) return true;
    this.loadH.push(h);
    return this.loadH.length < MAX_LOADS;
  };
  private unsubs: (() => void)[] = [];
  /** the research station near you (built within 3 km, dropped beyond 4.5 km) */
  station: Station | null = null;
  private stationT = 0;
  // aurora storms: 1 clear night in 3 (a night counter, hashed)
  private nightIdx = 0;
  private wasNight = false;
  private auroraT = 0;
  private stormSet = false;
  private stormT = 0;
  private stormFired = false;
  stormActive = false;
  /** cached frozen-sea spot for places / commands (ABSOLUTE) */
  private spot: SeaSpot | null = null;
  private spotFrom = { x: NaN, z: NaN };

  constructor(private ctx: GameContext) {
    const res = ctx.quality.level === 'low' ? CFG.mask.lowRes : CFG.mask.res;
    this.mask = new CrackMask(res);
    this.farMask = new CrackMask(ctx.quality.level === 'low' ? 128 : 256, true, 16);
    this.tiles = new IceTiles(ctx, this.mask);
    this.slabGeo = iceSlabGeometry();
    this.floes = new Floes(ctx, this.slabGeo);
    this.ridges = new Ridges(ctx, this.slabGeo);
    this.bergs = new Bergs(ctx);
    this.roads = new IceRoads(ctx);
  }

  init(): void {
    const ctx = this.ctx;
    ctx.engine.scene.add(this.floes.mesh, this.ridges.mesh, ...this.bergs.meshes, this.roads.flags, this.roads.banks);
    SEA_ICE.live = true;
    SEA_ICE.solidAt = this.solidFn;
    SEA_ICE.groundAt = this.groundFn;
    this.tiles.setSheets(() => ctx.features.thinice?.sheets() ?? []);
    warmMaterials(ctx, [{ material: libMaterial('vc.flat', ctx), instanced: true, geometry: this.slabGeo }, ...stationWarmList(ctx)]);
    this.unsubs.push(
      ctx.events.on('damage.hit', (e) => this.onHit(e.input, e.surface)),
      ctx.events.on('originShift', () => this.ridges.write()),
      ctx.events.on('physicsBudget.cleanup', () => this.clear()),
    );
  }

  // ─────────────────────────────── helpers ───────────────────────────────
  /** Focus (LOCAL, REUSED). */
  private focus(): THREE.Vector3 {
    return this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
  }

  private visible(): boolean {
    return SEA_ICE_UNIFORMS.uIce.value.x >= CFG.ice.minVisible;
  }

  /** Is the focus standing / driving on intact sea ice? */
  onIce(): boolean {
    const f = this.focus();
    return this.tiles.active && f.y < this.tiles.top + 4 && this.solidFn(f.x, f.z);
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    this.nearT -= dt;
    if (this.nearT <= 0) {
      this.nearT = 1;
      this.near = (ctx.terrain?.biomeWeightNear?.(NAME, CFG.reach) ?? 0) > 0;
    }
    // re-chain the tyre grip hook (T6's thin ice sets / clears it on its own init / dispose)
    if (ICE_HOOK.gripAt !== this.gripFn) {
      this.prevGrip = ICE_HOOK.gripAt;
      ICE_HOOK.gripAt = this.gripFn;
    }
    this.placeIce();
    this.mask.step(CFG.mask.budgetMs);
    this.stepTips(dt);
    this.floes.update();
    this.ridges.update(dt);
    // fresh cracks glow cold-blue, fading
    if (this.glow > 0) this.glow = Math.max(0, this.glow - dt / CFG.quake.glowS);
    SEA_ICE_UNIFORMS.uIce.value.z = this.glow * this.glow * 1.6;
    const o = ctx.origin.offset;
    this.mask.sync(o.x, o.z, this.tiles.active || this.visible());
    // the far mask follows you whenever the ice shows (flying high over a quake's crack network)
    const FM = this.farMask;
    if (SEA_ICE_UNIFORMS.uIce.value.x > 0.05) {
      const h = this.hereAbs();
      const fcx = (FM.i0 + FM.N / 2) * FM.T;
      const fcz = (FM.j0 + FM.N / 2) * FM.T;
      if (!FM.placed || len2(h.x - fcx, h.z - fcz) > 512) FM.place(h.x, h.z);
      FM.step(0.5);
    }
    FM.sync(o.x, o.z, SEA_ICE_UNIFORMS.uIce.value.x > 0.05);
    if (this.blastAt) {
      this.blastAt.t -= dt;
      if (this.blastAt.t <= 0) {
        const b = this.blastAt;
        this.blastAt = null;
        this.blast(b.ax, b.az, b.R);
      }
    }
    if (this.pending) {
      this.pending.t -= dt;
      if (this.pending.t <= 0) {
        const p = this.pending;
        this.pending = null;
        this.quakeAhead(p.R, p.ahead);
      }
    }
    this.sounds(dt);
    this.stationTick(dt);
    this.auroraTick(dt);
    const h = this.hereAbs();
    this.bergs.update(h.x, h.z, this.near && SEA_ICE_UNIFORMS.uIce.value.x > 0.2);
  }

  // ─────────────────────────────── station + aurora storms ───────────────────────────────
  private stationTick(dt: number): void {
    this.stationT -= dt;
    if (this.stationT <= 0) {
      this.stationT = 2;
      const h = this.hereAbs();
      const S = this.station;
      if (S) {
        const d = len2(S.site.ax - h.x, S.site.az - h.z);
        if (d > 4500 || !this.near) {
          S.dispose();
          this.station = null;
        }
      }
      if (!this.station && this.near) {
        const site = nearestStation(h.x, h.z, 1);
        if (site && len2(site.ax - h.x, site.az - h.z) < 3000) this.buildStation(site);
      }
      // the station's ice road (along the coast, offshore): shown within 6 km
      const ss = this.near ? nearestStation(h.x, h.z, 1) : null;
      const want = ss && ss.runway > 0 && len2(ss.ax - h.x, ss.az - h.z) < 6000 ? ss.key : '';
      if (want !== this.stationRoadKey) {
        this.stationRoadKey = want;
        this.stationRoad = ss && want ? IceRoads.forStation(ss.key, ss.ax, ss.az, ss.sx, ss.sz, ss.shore) : null;
        this.syncRoads();
      }
      if (this.quakeRoad && len2((this.quakeRoad.ax0 + this.quakeRoad.ax1) / 2 - h.x, (this.quakeRoad.az0 + this.quakeRoad.az1) / 2 - h.z) > 8000) {
        this.quakeRoad = null;
        this.syncRoads();
      }
    }
    const S = this.station;
    if (!S) return;
    S.update(dt);
    if (S.wantsRebuild) {
      const site = S.site;
      S.dispose();
      this.station = null;
      this.buildStation(site);
    }
  }

  private buildStation(site: StationSite): void {
    const S = new Station(this.ctx, site);
    S.build();
    this.station = S;
  }

  private spectacle(): Spectacle | null {
    return (this.ctx.env as unknown as { spectacle?: Spectacle | null }).spectacle ?? null;
  }

  /** 1 clear arctic night in 3 is an aurora storm (F16 'storm'): the snow glows green, the station's dish overloads. */
  private auroraTick(dt: number): void {
    this.auroraT -= dt;
    if (this.auroraT > 0) return;
    this.auroraT = 2;
    const ctx = this.ctx;
    const S = this.spectacle();
    if (!S) return;
    const nf = ctx.env.nightFactor;
    if (nf > 0.6 && !this.wasNight) {
      this.wasNight = true;
      this.nightIdx++;
    } else if (nf < 0.3) this.wasNight = false;
    const k = ctx.env.weather?.kind;
    const clear = k === 'clear' || k === 'fewClouds';
    const want = this.near && nf > 0.6 && clear && hash2(CONFIG.game.seed, this.nightIdx, 7, 8960) < 1 / 3;
    if (want && S.aurora === 'auto') {
      S.aurora = 'storm';
      this.stormSet = true;
      ctx.events.emit('toast', { text: '🌌 Aurora storm — the sky ignites, compasses spin' });
    } else if (this.stormSet && !want) {
      if (S.aurora === 'storm') S.aurora = 'auto';
      this.stormSet = false;
    }
    this.stormActive = S.aurora === 'storm' && nf > 0.5;
    const st = this.station;
    if (this.stormActive && st) {
      const h = this.hereAbs();
      if (len2(st.site.ax - h.x, st.site.az - h.z) < 2500) {
        this.stormT += 2;
        if (this.stormT > 14 && !this.stormFired) {
          this.stormFired = true;
          st.overload(6);
        }
      }
    } else {
      this.stormT = 0;
      this.stormFired = false;
    }
  }

  /** Teleport to the research station (in front of it on the shore side, facing it). */
  goStation(): string {
    const a = this.anchor();
    if (!a) return 'error: no arctic found';
    const s = nearestStation(a.x, a.z, 2);
    if (!s) return 'error: no research station near the arctic';
    const r = this.ctx.commands.exec('teleport arctic.station');
    return r.startsWith('error') ? r : `${s.name} (domes, radar, a 40 m mast, fuel tanks${s.runway ? ', a 1.6 km ice runway' : ''}) · ${r}`;
  }

  stationSite(): StationSite | null {
    const a = this.anchor();
    return a ? nearestStation(a.x, a.z, 2) : null;
  }

  /** Window placement + on/off (ice shown ↔ physics; not while you fly high above it). */
  private placeIce(): void {
    const ctx = this.ctx;
    const f = this.focus();
    // the ice level = the water body under the focus (a lake's level, else the sea's), re-read 4× a second
    this.levelT -= ctx.engine.realDt;
    if (this.levelT <= 0) {
      this.levelT = 0.25;
      const I = ctx.terrain?.waterInfo?.(f.x, f.z);
      if (I && (I.kind === 'sea' || I.kind === 'lake')) this.level = I.level;
      else if (I && I.kind === 'none' && Math.abs(this.level - CONFIG.world.waterLevel) > 0.01 && ctx.env.activeWater?.kind !== 'lake') this.level = CONFIG.world.waterLevel;
    }
    const on = this.visible() && ctx.game.state !== 'garage' && f.y < this.level + CFG.ice.maxAgl;
    this.tiles.setActive(on, this.level);
    if (!on) return;
    const o = ctx.origin.offset;
    const fx = f.x + o.x;
    const fz = f.z + o.z;
    const M = this.mask;
    const cx = (M.i0 + M.N / 2) * M.T;
    const cz = (M.j0 + M.N / 2) * M.T;
    if (!M.placed || len2(fx - cx, fz - cz) > CFG.mask.recentre) M.place(fx, fz);
    this.tiles.place(fx, fz);
  }

  fixedUpdate(dt: number): void {
    if (this.tiles.active) {
      const f = this.focus();
      const o = this.ctx.origin.offset;
      this.tiles.place(f.x + o.x, f.z + o.z);
    }
    this.tiles.step();
    this.floes.fixedUpdate(dt);
    this.loads(dt);
  }

  // ─────────────────────────────── the ice quake ───────────────────────────────
  private onHit(I: Readonly<DamageInput>, surface: string): void {
    const T = this.tiles;
    if (!T.active) return;
    if (I.source === 'arctic.icequake') return; // quakeAhead already cracked the ice
    if (I.kind !== 'explosion' && I.kind !== 'impact' && I.kind !== 'crush' && I.kind !== 'shake') return;
    const r = I.radius;
    if (!(r >= 3)) return;
    const p = I.position;
    if (p.y > T.top + Math.max(6, r * 0.8) || p.y < T.level - 12) return;
    const o = this.ctx.origin.offset;
    const ax = p.x + o.x;
    const az = p.z + o.z;
    if (len2(ax - T.cx, az - T.cz) > T.radius + 60) return;
    if (!T.solidAtAbs(ax, az) && surface !== 'water') return;
    if (this.mask.valueAt(ax, az) >= OPEN && !T.solidAtAbs(ax, az)) return; // already open water
    const blast = I.kind === 'explosion';
    this.quake(ax, az, Math.min(600, blast ? r : r * 0.6), blast);
  }

  /** The ice quake at ABSOLUTE (ax, az), blast radius R. */
  quake(ax: number, az: number, R: number, hole = true): void {
    const C = CFG.quake;
    const ctx = this.ctx;
    const T = this.tiles;
    const o = ctx.origin.offset;
    const top = T.top;
    const holeR = hole && R >= C.minR ? R * C.holeK : 0;
    if (holeR > 0) {
      this.mask.addHole(ax, az, holeR);
      this.farMask.addHole(ax, az, holeR);
      T.invalidate(az - holeR * 1.3 - 8, az + holeR * 1.3 + 8, true);
    }
    // the cracks race out
    const k = Math.min(1, Math.max(0, (R - 5) / 60));
    const arms = Math.round(C.arms[0] + (C.arms[1] - C.arms[0]) * k + Math.random());
    const a0 = Math.random() * Math.PI * 2;
    for (let i = 0; i < arms; i++) {
      const a = a0 + (i / arms) * Math.PI * 2 + rnd(-0.25, 0.25);
      const len = Math.min(2500, R * rnd(C.length[0], C.length[1]));
      const st = Math.max(holeR * 0.9, 1);
      this.addTip(ax + Math.cos(a) * st, az + Math.sin(a) * st, Math.cos(a), Math.sin(a), len, st, R, 0, hole ? 1 : 0.35);
    }
    // floes heave in the hole
    if (holeR > 3) {
      const n = Math.min(this.ctx.quality.level === 'low' ? CFG.floes.maxLow : CFG.floes.max, Math.max(2, Math.round((holeR * holeR) / 55)));
      const sz = Math.min(CFG.floes.size[1], Math.max(CFG.floes.size[0], holeR * 0.45));
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2;
        const rr = Math.sqrt(Math.random()) * holeR * 0.75;
        this.floes.spawn(ax + Math.cos(a) * rr - o.x, top, az + Math.sin(a) * rr - o.z, sz * rnd(0.6, 1.1), 0.35, rnd(1.5, 4) * Math.min(2, R / 25));
      }
    }
    // the pressure ridge ring
    if (R >= 10) this.ridges.ring(ax, az, R * C.ridgeK, top);
    // show + sound
    this.glow = 1;
    this.quakes++;
    this.lastQuake = { ax, az, R };
    _p.set(ax - o.x, top, az - o.z);
    if (holeR > 0) {
      _v3.set(0, 8 + R * 0.3, 0);
      ctx.fx.splash?.({ position: _p, velocity: _v3, size: Math.min(24, 2 + R * 0.35) });
      breakSound(ctx, _p, Math.min(2, R / 20));
    }
    const ring = Math.min(16, 4 + Math.round(R / 6));
    for (let i = 0; i < ring; i++) {
      const a = (i / ring) * Math.PI * 2;
      const rr = Math.max(4, holeR) * rnd(0.9, 1.4);
      _v3.set(_p.x + Math.cos(a) * rr, top + 0.3, _p.z + Math.sin(a) * rr);
      ctx.fx.dust(_v3, Math.min(2.5, 0.6 + R / 30), 0xeef6ff);
    }
    boomSound(ctx, _p, Math.min(1.6, 0.5 + R / 40));
    if (R >= 10) ridgeSound(ctx, _p, R * C.ridgeK, Math.min(1.5, R / 30));
    const cam = ctx.engine.camera.position;
    const d = len3(cam.x - _p.x, cam.y - _p.y, cam.z - _p.z);
    ctx.cameraRig.shake(Math.min(1.2, (R / 25) * Math.max(0.15, 1 - d / 900)), 0.9);
    if (R >= C.slowmoR && d < 600) ctx.game.slowMo(0.35, 1.4);
    ctx.events.emit('arctic.icequake', { ax, az, radius: R });
  }

  private addTip(x: number, z: number, dx: number, dz: number, left: number, dist: number, R: number, depth: number, open: number): void {
    if (this.tips.length >= 180) return;
    this.tips.push({ x, z, dx, dz, left, dist, R, depth, open, seg: Math.min(24, Math.max(3, R / 6)) });
  }

  /** Crack tips advance at 300 m/s (game time: slow-mo slows them), stamping segments into the mask. */
  private stepTips(dt: number): void {
    if (!this.tips.length) return;
    const C = CFG.quake;
    const M = this.mask;
    const T = this.tiles;
    for (let i = this.tips.length - 1; i >= 0; i--) {
      const tp = this.tips[i];
      let adv = Math.min(tp.left, C.speed * dt);
      while (adv > 0.01) {
        const L = Math.min(tp.seg, adv);
        // wander
        const turn = (Math.random() - 0.5) * 0.42;
        const c = Math.cos(turn);
        const s = Math.sin(turn);
        const ndx = tp.dx * c - tp.dz * s;
        const ndz = tp.dx * s + tp.dz * c;
        tp.dx = ndx;
        tp.dz = ndz;
        const x1 = tp.x + ndx * L;
        const z1 = tp.z + ndz * L;
        const openZone = 1.6 * tp.R;
        if (tp.depth === 0 && tp.open > 0 && tp.dist < openZone) {
          const w = Math.max(1.6, C.openWidth * Math.min(3, Math.max(0.5, tp.R / 20)) * tp.open * (1 - tp.dist / openZone));
          M.addSegment(tp.x, tp.z, x1, z1, w, OPEN);
          this.farMask.addSegment(tp.x, tp.z, x1, z1, w, CrackMask.farValue(w, OPEN));
          if (Math.abs(tp.z - T.cz) < T.radius + 12) T.invalidate(Math.min(tp.z, z1) - w, Math.max(tp.z, z1) + w, false);
        } else {
          const cw = tp.depth === 0 ? 1.6 : 1.1;
          M.addSegment(tp.x, tp.z, x1, z1, cw, CRACK);
          this.farMask.addSegment(tp.x, tp.z, x1, z1, tp.depth === 0 ? 2.6 : 1.4, CrackMask.farValue(tp.depth === 0 ? 2.6 : 1.4, CRACK));
        }
        tp.x = x1;
        tp.z = z1;
        tp.dist += L;
        tp.left -= L;
        adv -= L;
        // branch
        if (tp.depth < 3 && tp.left > 20 && Math.random() < C.branch * (tp.depth < 2 ? 1 : 0.35)) {
          const sgn = Math.random() < 0.5 ? -1 : 1;
          const ba = sgn * rnd(0.45, 0.95);
          const bc = Math.cos(ba);
          const bs = Math.sin(ba);
          this.addTip(tp.x, tp.z, tp.dx * bc - tp.dz * bs, tp.dx * bs + tp.dz * bc, tp.left * rnd(0.35, 0.6), tp.dist, tp.R, tp.depth + 1, tp.open);
        }
      }
      if (tp.left <= 0.01) this.tips.splice(i, 1);
    }
    // the crack tips ping as they run
    this.pingT -= dt;
    if (this.pingT <= 0 && this.tips.length) {
      this.pingT = 0.12;
      const tp = this.tips[(Math.random() * this.tips.length) | 0];
      const o = this.ctx.origin.offset;
      _p.set(tp.x - o.x, this.tiles.top, tp.z - o.z);
      const cam = this.ctx.engine.camera.position;
      if (len2(cam.x - _p.x, cam.z - _p.z) < 700) pingSound(this.ctx, _p);
    }
  }

  /** A quake `ahead` m in front of the focus (on the ice). */
  quakeAhead(R: number, ahead: number, trucks = true): string {
    const ctx = this.ctx;
    const f = this.focus();
    const yaw = ctx.control?.active ? ctx.control.handoff().yaw : 0;
    const o = ctx.origin.offset;
    const x = f.x + Math.sin(yaw) * ahead;
    const z = f.z + Math.cos(yaw) * ahead;
    const ax = x + o.x;
    const az = z + o.z;
    // an ice road crossing in front of you, through the blast (orange flags, snowbanks)
    const ux = Math.cos(yaw);
    const uz = -Math.sin(yaw);
    this.quakeRoad = { key: `quake${this.quakes}_${Math.round(ax)}_${Math.round(az)}`, ax0: ax - ux * 380, az0: az - uz * 380, ax1: ax + ux * 380, az1: az + uz * 380 };
    this.syncRoads();
    if (trucks && this.spawnTrucks(ax, az, ux, uz, R)) {
      this.blastAt = { t: 1.3, ax, az, R };
      return `two trucks parked on the ice road ${Math.round(ahead)} m ahead · ice quake (R ${Math.round(R)} m) in 1.3 s: hole ${Math.round(R * CFG.quake.holeK)} m, cracks racing out to ~${km(R * 5.5)}`;
    }
    this.blast(ax, az, R);
    return `ice quake (R ${Math.round(R)} m) ${Math.round(ahead)} m ahead: hole ${Math.round(R * CFG.quake.holeK)} m, cracks racing out to ~${km(R * 5.5)}`;
  }

  /** The quake + the blast itself (D01: pushes, breaks, the legacy explosion → fx / audio / camera). */
  private blast(ax: number, az: number, R: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    this.quake(ax, az, R, true);
    _p.set(ax - o.x, this.tiles.top + 0.5, az - o.z);
    if (ctx.damage) ctx.damage.apply({ position: _p, radius: R, impulse: R * 260, kind: 'explosion', source: 'arctic.icequake', legacyEvent: true });
    else ctx.fx.explosion(_p, Math.max(1, R / 8));
  }

  /** Two box trucks parked on the ice road at the rim of the coming hole (they go into the black water). */
  private spawnTrucks(ax: number, az: number, ux: number, uz: number, R: number): boolean {
    const all = registry.spawnables();
    const def = all.find((d) => d.id === 'fleet.boxtruck') ?? all.find((d) => d.id === 'fleet.van') ?? all.find((d) => d.id.startsWith('fleet.'));
    if (!def) return false;
    const o = this.ctx.origin.offset;
    const r = Math.max(6, R * CFG.quake.holeK * 0.72);
    let n = 0;
    for (const side of [-1, 1]) {
      const pos = new THREE.Vector3(ax + ux * r * side - o.x, this.tiles.top + 0.6, az + uz * r * side - o.z);
      try {
        if (def.spawn({ position: pos, yaw: Math.atan2(ux * side, uz * side), how: 'command' }, this.ctx)) n++;
      } catch {
        /* spawn refused */
      }
    }
    return n > 0;
  }

  private syncRoads(): void {
    const L: IceRoadLine[] = [];
    if (this.stationRoad) L.push(this.stationRoad);
    if (this.quakeRoad) L.push(this.quakeRoad);
    this.roads.set(L);
  }

  // ─────────────────────────────── thin ice (loads) ───────────────────────────────
  private loads(dt: number): void {
    const T = this.tiles;
    if (!T.active) return;
    this.loadT -= dt;
    if (this.loadT > 0) return;
    const every = CFG.load.every;
    this.loadT = every;
    const w = this.ctx.physics.world;
    const r = T.radius;
    if (!this.shape || this.shapeR !== r) {
      this.shape = new R.Cuboid(r, 12, r);
      this.shapeR = r;
    }
    const f = this.focus();
    _p.set(f.x, T.top + 10, f.z);
    this.loadH.length = 0;
    w.intersectionsWithShape(_p, _rot, this.shape, this.visit, undefined, LOAD_FILTER);
    const o = this.ctx.origin.offset;
    for (let i = 0; i < this.loadH.length; i++) {
      const h = this.loadH[i];
      const b = w.getRigidBody(h);
      if (!b || !b.isDynamic() || b.isSleeping()) continue;
      const mass = b.mass();
      if (mass < CFG.load.mass) continue;
      const t = b.translation(_t as RAPIER.Vector);
      if (t.y - T.top > 14 || t.y < T.level - 2) continue;
      if (!T.solidAtAbs(t.x + o.x, t.z + o.z)) continue;
      const v = b.linvel(_v as RAPIER.Vector);
      const sp = len3(v.x, v.y, v.z);
      let k = this.loadTimers.get(h) ?? 0;
      k = sp < CFG.load.speed ? k + every : Math.max(0, k - every * 2);
      this.loadTimers.set(h, k);
      if (k > CFG.load.seconds * 0.4 && !this.loadWarned.has(h)) {
        // the warning: a groan and a star of cracks spreading under it
        this.loadWarned.add(h);
        _p.set(t.x, T.top, t.z);
        boomSound(this.ctx, _p, 0.8);
        this.ctx.cameraRig.shake(0.2, 0.6);
        const n = 7;
        for (let a = 0; a < n; a++) {
          const ang = (a / n) * Math.PI * 2 + Math.random() * 0.4;
          this.addTip(t.x + o.x, t.z + o.z, Math.cos(ang), Math.sin(ang), rnd(30, 70) * Math.min(2, mass / 80000), 0, 20, 1, 0);
        }
        this.glow = Math.max(this.glow, 0.6);
      }
      if (k >= CFG.load.seconds) {
        this.loadTimers.delete(h);
        this.loadWarned.delete(h);
        this.breakThrough(b, mass, t.x, t.y, t.z, v.x, v.y, v.z);
      }
    }
    if (this.loadTimers.size > 64) {
      this.loadTimers.clear();
      this.loadWarned.clear();
    }
  }

  /** The ice gives way under a heavy body (LOCAL position / velocity). */
  private breakThrough(b: RAPIER.RigidBody, mass: number, x: number, y: number, z: number, vx: number, vy: number, vz: number): void {
    const ctx = this.ctx;
    const T = this.tiles;
    const o = ctx.origin.offset;
    const ax = x + o.x;
    const az = z + o.z;
    const r = Math.min(40, Math.max(10, 6 + mass / 6000));
    this.mask.addHole(ax, az, r);
    this.farMask.addHole(ax, az, r);
    T.invalidate(az - r * 1.3 - 8, az + r * 1.3 + 8, true);
    const arms = 7;
    for (let i = 0; i < arms; i++) {
      const a = (i / arms) * Math.PI * 2 + Math.random() * 0.5;
      this.addTip(ax + Math.cos(a) * r * 0.9, az + Math.sin(a) * r * 0.9, Math.cos(a), Math.sin(a), r * rnd(2.5, 4.5), r, r, 0, 0.7);
    }
    for (let i = 0; i < 5; i++) {
      const a = Math.random() * Math.PI * 2;
      const rr = r * rnd(0.55, 0.85);
      this.floes.spawn(x + Math.cos(a) * rr, T.top, z + Math.sin(a) * rr, rnd(6, 11), 0.5, rnd(1, 2.5));
    }
    // it sinks tail first: a plane pitches nose-up as the ice gives way under its belly
    const tag = b.numColliders() > 0 ? ctx.physics.tagOf(b.collider(0).handle) : null;
    if (tag && (tag.kind === 'plane' || tag.kind === 'wreck')) {
      const rq = b.rotation(_rot as RAPIER.Rotation);
      _q.set(rq.x, rq.y, rq.z, rq.w);
      _v3.set(1, 0, 0).applyQuaternion(_q);
      const av = b.angvel(_v as RAPIER.Vector);
      b.setAngvel({ x: av.x - _v3.x * 0.32, y: av.y - _v3.y * 0.32, z: av.z - _v3.z * 0.32 }, true);
    }
    _p.set(x, T.level, z);
    const position = new THREE.Vector3(x, T.level, z);
    const velocity = new THREE.Vector3(vx, Math.min(vy, -2), vz);
    ctx.events.emit('waterEntry', { position, velocity, mass, depth: 20, kind: 'sea' });
    ctx.events.emit('arctic.through', { position: position.clone(), mass, radius: r });
    ctx.fx.splash?.({ position: _p, velocity: _v3.set(0, -6, 0), size: Math.min(14, Math.cbrt(mass) * 0.35) });
    throughSound(ctx, _p, mass);
    breakSound(ctx, _p, 1.6);
    this.glow = 1;
    this.throughs++;
    const cam = ctx.engine.camera.position;
    const d = len3(cam.x - x, cam.y - y, cam.z - z);
    ctx.cameraRig.shake(Math.min(1, 0.4 + mass / 400000), 1.2);
    if (d < 400) ctx.game.slowMo(0.4, 1.6);
    ctx.events.emit('toast', { text: `🧊 The ice gives way under ${Math.round(mass / 1000)} t` });
  }

  // ─────────────────────────────── sound ───────────────────────────────
  /** On the ice: creaks and pops under you, distant crack booms rolling across the sheet. */
  private sounds(dt: number): void {
    if (!this.tiles.active || this.ctx.game.state !== 'driving') return;
    const on = this.onIce();
    const f = this.focus();
    this.creakT -= dt;
    if (on && this.creakT <= 0) {
      const v = this.ctx.vehicle?.active ? Math.abs(this.ctx.vehicle.state.speed) : 0;
      this.creakT = rnd(1.4, 4.5) / (1 + v / 25);
      _p.set(f.x + rnd(-15, 15), this.tiles.top, f.z + rnd(-15, 15));
      pingSound(this.ctx, _p);
    }
    this.ambT -= dt;
    if (this.ambT <= 0) {
      this.ambT = rnd(12, 35);
      const a = Math.random() * Math.PI * 2;
      const r = rnd(250, 900);
      _p.set(f.x + Math.cos(a) * r, this.tiles.top, f.z + Math.sin(a) * r);
      boomSound(this.ctx, _p, rnd(0.3, 0.7));
    }
  }

  // ─────────────────────────────── places / search ───────────────────────────────
  private readonly hereOut = { x: 0, z: 0 };
  /** Focus ABSOLUTE (REUSED object: read it at once). */
  hereAbs(): { x: number; z: number } {
    const f = this.focus();
    const o = this.ctx.origin.offset;
    this.hereOut.x = f.x + o.x;
    this.hereOut.z = f.z + o.z;
    return this.hereOut;
  }

  /** The nearest arctic point (focus if in it, else W02's findBiome). */
  anchor(): { x: number; z: number } | null {
    const h = this.hereAbs();
    if (arcticAt(h.x, h.z, 0.45)) return { x: h.x, z: h.z };
    const s = this.ctx.terrain?.findBiome?.(NAME, h.x, h.z);
    return s ? { x: s.ax, z: s.az } : null;
  }

  /** A frozen-sea spot ≥ 300 m offshore in the arctic near the anchor (cached until 4 km of travel). */
  seaSpot(): SeaSpot | null {
    const a = this.anchor();
    if (!a) return null;
    if (this.spot && len2(a.x - this.spotFrom.x, a.z - this.spotFrom.z) < 4000) return this.spot;
    this.spotFrom.x = a.x;
    this.spotFrom.z = a.z;
    this.spot = null;
    const seed = CONFIG.game.seed;
    const here = seaSigned(a.x, a.z, seed, SEA).c;
    if (here < -300 && arcticAt(a.x, a.z)) {
      this.spot = { x: a.x, z: a.z, heading: 0 };
      return this.spot;
    }
    for (let r = 600; r <= 30000; r += r < 4000 ? 400 : 1000) {
      const n = Math.max(12, Math.round(r / 250));
      for (let i = 0; i < n; i++) {
        const ang = (i / n) * Math.PI * 2;
        const x = a.x + Math.cos(ang) * r;
        const z = a.z + Math.sin(ang) * r;
        const c = seaSigned(x, z, seed, SEA).c;
        if (c > -350 || c < -6000) continue;
        if (!arcticAt(x, z)) continue;
        this.spot = { x, z, heading: headingOf(Math.cos(ang), Math.sin(ang)) };
        return this.spot;
      }
    }
    return null;
  }

  /** Teleport onto the frozen sea (core teleport through our place, ay = the ice top). */
  goSea(extra = ''): string {
    const s = this.seaSpot();
    if (!s) return 'error: no frozen sea found near the arctic';
    const r = this.ctx.commands.exec(`teleport arctic.sea${extra ? ' ' + extra : ''}`);
    return r.startsWith('error') ? r : `the frozen sea · ${r}`;
  }

  // ─────────────────────────────── state ───────────────────────────────
  clear(): void {
    this.tips.length = 0;
    this.floes.clear();
    this.ridges.clear();
    this.mask.clear();
    this.farMask.clear();
    this.tiles.invalidate(-1e12, 1e12, false);
    this.glow = 0;
  }

  status(): Record<string, unknown> {
    const T = this.tiles.stats();
    return {
      near: this.near,
      ice: { shown: Math.round(SEA_ICE_UNIFORMS.uIce.value.x * 100) / 100, active: this.tiles.active, level: this.tiles.level, onIce: this.onIce(), ...T },
      mask: { valid: this.mask.valid, segments: this.mask.segments, holes: this.mask.holeCount },
      tips: this.tips.length,
      floes: this.floes.count,
      ridges: this.ridges.count,
      quakes: this.quakes,
      throughs: this.throughs,
      bergs: this.bergs.count,
      iceRoads: this.roads.count,
      bergsShattered: this.bergs.shattered,
      station: this.station ? this.station.stats() : null,
      auroraStorm: this.stormActive,
    };
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
    if (ICE_HOOK.gripAt === this.gripFn) ICE_HOOK.gripAt = this.prevGrip;
    SEA_ICE.live = false;
    if (SEA_ICE.solidAt === this.solidFn) SEA_ICE.solidAt = null;
    if (SEA_ICE.groundAt === this.groundFn) SEA_ICE.groundAt = null;
    this.station?.dispose();
    this.station = null;
    if (this.stormSet) {
      const S = this.spectacle();
      if (S && S.aurora === 'storm') S.aurora = 'auto';
    }
    this.bergs.dispose();
    this.roads.dispose();
    this.tiles.dispose();
    this.floes.dispose();
    this.ridges.dispose();
    this.mask.dispose();
    this.farMask.dispose();
    this.slabGeo.dispose();
  }

  /** Schedule a quake after a teleport onto the ice (the tiles need a moment). */
  schedule(R: number, ahead: number, s = 1.8): void {
    this.pending = { t: s, R, ahead };
  }

  /** The thin-ice show: a jumbo (or another plane type) rolling on the ice at `speed` m/s. */
  jumbo(type: string, speed: number): string {
    const s = this.seaSpot();
    if (!s) return 'error: no frozen sea found near the arctic';
    const ctx = this.ctx;
    const b = ctx.commands.exec(`become plane.${type}`);
    if (b.startsWith('error')) return b;
    jumboSpeed = speed;
    const r = ctx.commands.exec('teleport arctic.thinice');
    return r.startsWith('error') ? r : `a ${type} on the sea ice at ${speed} m/s: over 40 t and under 20 m/s the ice gives way within ~3 s · ${r}`;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    arctic: Arctic;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** B08: an ice quake (ABSOLUTE centre, blast radius m). */
    'arctic.icequake': { ax: number; az: number; radius: number };
    /** B08: something heavy broke through the sea ice (LOCAL). */
    'arctic.through': { position: THREE.Vector3; mass: number; radius: number };
  }
}

let sys: Arctic | null = null;
/** The `arctic.thinice` place's arrival speed (jumboice sets it). */
let jumboSpeed = 15;

registerFeature({
  name: NAME,
  ids: ['B08'],
  slot: 'postVehicle',
  create: (ctx) => (sys = new Arctic(ctx)),
});

// ─────────────────────────────── commands ───────────────────────────────

function arcticCmd(args: string[], _raw: string, ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: arctic is off';
  const sub = args[0] ?? 'status';
  if (sub === 'status') return JSON.stringify(S.status());
  if (sub === 'go') return ctx.commands.exec(`biome go arctic ${args.slice(1).join(' ')}`.trim());
  if (sub === 'sea' || sub === 'ice') return S.goSea();
  if (sub === 'icecap' || sub === 'cap') {
    const a = S.anchor();
    if (!a) return 'error: no arctic found';
    const c = nearestIceCap(a.x, a.z, CONFIG.game.seed);
    if (!c) return 'error: no ice cap near the arctic';
    const r = ctx.commands.exec(`teleport at ${Math.round(c.x)} ${Math.round(c.z)} agl ${Number(args[1]) || 3}`);
    return r.startsWith('error') ? r : `the ice cap summit (~${Math.round(c.top)} m, ${km(c.R)} radius) · ${r}`;
  }
  if (sub === 'clear') {
    S.clear();
    return 'sea ice healed: cracks, holes, floes and ridges cleared';
  }
  return 'error: arctic [status] | go [car|jet…] | sea | icecap [agl] | clear';
}

registerAgentCommand(
  'arctic',
  arcticCmd,
  'arctic [status] · {near, ice {shown, active, level, onIce, rows, colliders}, mask, tips, floes, ridges, quakes, throughs} · arctic go [car|jet…] (biome go arctic) · arctic sea (teleport onto the frozen sea) · arctic icecap [agl] (the ice cap summit) · arctic clear (heal the cracks)',
  { feature: NAME },
);

registerAgentCommand(
  'icequake',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: arctic is off';
    const R = Math.min(400, Math.max(5, Number(args[0]) || 40));
    const ahead = Number(args[1]) || Math.max(45, R * 1.6);
    if (S.onIce()) return S.quakeAhead(R, ahead);
    const r = S.goSea();
    if (r.startsWith('error')) return r;
    S.schedule(R, ahead);
    void ctx;
    return `${r} · ice quake (R ${R} m) ${Math.round(ahead)} m ahead in 1.8 s`;
  },
  'icequake [r = 40] [ahead m] · a blast on the sea ice in front of you (teleports you onto the frozen sea first when you are not on it): a hole (0.6 r), floes heaving in it, 6–12 cracks racing out at 300 m/s to 3–8 r, a pressure ridge ring, cracks glowing cold-blue',
  { feature: NAME, aliases: ['seaquake'] },
);

registerAgentCommand(
  'jumboice',
  (args) => {
    const S = sys;
    if (!S) return 'error: arctic is off';
    const type = args[0] && !/^\d/.test(args[0]) ? args[0] : 'jumbo';
    const sp = Number(args.find((a) => /^\d/.test(a))) || 15;
    return S.jumbo(type, sp);
  },
  'jumboice [plane type = jumbo] [speed m/s = 15] · the thin-ice shot: become a jumbo rolling slowly on the arctic sea ice (anything over 40 t under 20 m/s): it groans, cracks spread under it and within ~3 s it breaks through and sinks tail first (O01 waterEntry)',
  { feature: NAME, aliases: ['breakice'] },
);

registerAgentCommand(
  'station',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: arctic is off';
    const sub = args[0] ?? 'go';
    if (sub === 'go') return S.goStation();
    const st = S.station;
    if (sub === 'info' || sub === 'status') {
      const s = S.stationSite();
      return s ? JSON.stringify({ name: s.name, ax: Math.round(s.ax), az: Math.round(s.az), runway: s.runway, built: st ? st.stats() : null }) : 'no research station near the arctic';
    }
    if (!st) return 'error: no station built near you (station go first)';
    if (sub === 'overload') return st.overload(Number(args[1]) || 6);
    if (sub === 'blast') {
      const p = st.aimPoint(new THREE.Vector3());
      if (!ctx.damage) return 'error: no damage system';
      ctx.damage.apply({ position: p, radius: 40, impulse: 9000, kind: 'explosion', source: 'arctic.station', legacyEvent: true });
      return `${st.site.name}: blast in the middle (fuel tanks chain)`;
    }
    return 'error: station [go] | info | overload [s] | blast';
  },
  'station [go] · teleport to the arctic research station (5 red / yellow domes, 2 huts, a 12 m radar dome, a 40 m mast, 3 fuel tanks that chain, a 1.6 km ice runway on the sea ice) · station info · station overload [s] (the aurora overload: the dish arcs, then the transformer blows, lights out) · station blast',
  { feature: NAME },
);

registerTargetProvider((words) => {
  const S = sys;
  if (!S) return null;
  const w = words.join(' ');
  if (/\b(station|research station|radar|radome)\b/.test(w)) {
    const s = S.stationSite();
    return s ? { x: s.ax, z: s.az, name: s.name } : null;
  }
  if (/\b(sea ice|frozen sea|ice sheet|pack ice)\b/.test(w)) {
    const s = S.seaSpot();
    return s ? { x: s.x, z: s.z, name: 'the frozen sea' } : null;
  }
  if (/\b(ice ?cap)\b/.test(w)) {
    const a = S.anchor();
    const c = a ? nearestIceCap(a.x, a.z, CONFIG.game.seed) : null;
    return c ? { x: c.x, z: c.z, name: 'the ice cap' } : null;
  }
  return null;
});

registerAgentState(NAME, () => sys?.status() ?? { near: false });

// ─────────────────────────────── Teleport → places ───────────────────────────────

registerPlace(
  Object.assign(
    (_ctx: GameContext): PlaceDef[] => {
      const S = sys;
      if (!S) return [];
      const out: PlaceDef[] = [];
      const s = S.seaSpot();
      if (s) {
        out.push({ id: 'arctic.sea', name: 'Frozen Sea', icon: '🧊', category: 'biome', feature: NAME, ax: s.x, az: s.z, ring: 1, blurb: 'drive and land on the sea ice · icequake', arrive: { agl: 0.3, heading: s.heading } });
        out.push({ id: 'arctic.thinice', name: 'Thin Ice (rolling)', icon: '✈️', category: 'biome', feature: NAME, ax: s.x, az: s.z, ring: 1, blurb: 'on the sea ice at 15 m/s: heavy things break through (jumboice)', arrive: { agl: 0, heading: s.heading, speed: jumboSpeed } });
      }
      const a = S.anchor();
      const c = a ? nearestIceCap(a.x, a.z, CONFIG.game.seed) : null;
      const st = S.stationSite();
      if (st) {
        const back = 150;
        out.push({ id: 'arctic.station', name: 'Research Station', icon: '📡', category: 'biome', feature: NAME, ax: st.ax + st.sx * back, az: st.az + st.sz * back, ring: 1, blurb: `${st.name}: domes, radar, mast, fuel tanks${st.runway ? ', ice runway' : ''}`, arrive: { agl: 0.5, heading: headingOf(-st.sx, -st.sz) } });
      }
      if (c) out.push({ id: 'arctic.icecap', name: 'Ice Cap', icon: '🏔️', category: 'biome', feature: NAME, ax: c.x, az: c.z, ring: 1, blurb: `a ${Math.round(c.top)} m dome of ice`, arrive: { agl: 3 } });
      return out;
    },
    { feature: NAME },
  ),
);

// ─────────────────────────────── God menu + Codex ───────────────────────────────

const run = (cmd: string) => () => {
  const ctx = sys ? (sys as unknown as { ctx: GameContext }).ctx : null;
  if (!ctx) return;
  const r = ctx.commands.run(cmd);
  if (typeof r === 'string' && r.startsWith('error')) ctx.events.emit('toast', { text: r.slice(7), ms: 2600 });
};
registerGodItem({ id: 'arctic.quake', tab: 'world', section: 'Arctic', label: 'Ice quake ahead', icon: '💥', feature: NAME, kind: 'button', onPress: run('icequake 40'), command: 'icequake 40' });
registerGodItem({ id: 'arctic.jumbo', tab: 'world', section: 'Arctic', label: 'Jumbo on thin ice', icon: '✈️', feature: NAME, kind: 'button', onPress: run('jumboice'), command: 'jumboice' });
registerGodItem({ id: 'arctic.sea', tab: 'world', section: 'Arctic', label: 'Go to the frozen sea', icon: '🧊', feature: NAME, kind: 'button', onPress: run('arctic sea'), command: 'arctic sea' });
registerGodItem({ id: 'arctic.station', tab: 'world', section: 'Arctic', label: 'Research station', icon: '📡', feature: NAME, kind: 'button', onPress: run('station go'), command: 'station go' });
registerGodItem({ id: 'arctic.overload', tab: 'world', section: 'Arctic', label: 'Aurora overload (station)', icon: '⚡', feature: NAME, kind: 'button', onPress: run('aurora storm; station overload'), command: 'aurora storm; station overload' });
registerGodItem({ id: 'arctic.cap', tab: 'world', section: 'Arctic', label: 'Ice cap summit', icon: '🏔️', feature: NAME, kind: 'button', onPress: run('arctic icecap'), command: 'arctic icecap' });

registerCodex({
  id: 'B08',
  title: 'Arctic tundra & glaciers',
  pitch: 'A frozen sea that cracks under bombs and swallows planes.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Arctic, or Places → Frozen Sea / Ice Cap. Tab → World → Arctic: ice quake, jumbo on thin ice. Any bomb on the sea ice cracks it.',
    pad: 'GOD → Teleport → Places → Frozen Sea. GOD → World → Arctic.',
    phone: '☰ GOD → Teleport → Places → Frozen Sea. ☰ GOD → World → Arctic.',
  },
  tryIt: 'time 23:00; biome go arctic car; icequake 40',
});
