import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { WaterInfo } from '../../terrain/gen/water';
import type { EruptionSystem } from '../eruption/Eruption';
import { LAVA } from './config';
import { CanopyDrops } from './CanopyDrops';
import { ACROSS, LavaMesh, RS } from './LavaMesh';
import { LavaShimmer } from './LavaShimmer';

/**
 * E07 · Lava meets the sea (T4). Sources pour lava fronts ("lobes") down the steepest descent of the live terrain
 * (v = k·√sin θ·rate, wide on flats, narrow in valleys, ridges split a lobe), drawn as one ribbon mesh (LavaMesh)
 * that crusts over and cools to black basalt. Along the front: D01 'lava' (buildings / cars / props burn and break,
 * D05 catches it from the base), trees knocked flat, fires lit at the edges, your car caught in it burns and bursts.
 * Where a front meets water it becomes an ENTRY POINT: littoral steam explosions every 0.5–2 s (a white plume up to
 * 300 m, black spatter, glowing bombs from E01's pool, D01 blast, cars / boats on the shore launched), the sea glows
 * (O01 hot spots) and boils, and a black delta grows seaward 1 m/s (W06 mounds with the volcanic shade: drivable
 * land). Planes inside a plume are thrown up and jolted, with a whiteout.
 *
 * Coordinates: sources, lobes and entries are ABSOLUTE (no origin bookkeeping); the ribbon is a top-level scene child
 * moved by core; the steam puffs are E01's AshPuffs (LOCAL, E01 shifts them).
 *
 * E07-b: contact. The hot rows are PUBLISHED to B09's lava contact through `ctx.features.volcanoes.addLavaSurface?
 * (provider, owner)` as soon as B09 offers it (looked up every second, duck-typed: B09 had not landed when this was
 * written); from then on B09's rules apply everywhere and the local contact below stops. Without B09 the same numbers
 * are applied here. Cooled rows merge into static basalt chunks (LavaChunks), heat shimmer sprites rise off fresh
 * lava (LavaShimmer), steam plumes and shore blasts bead your canopy / windscreen with droplets (CanopyDrops).
 */

/** B09's lava contact (duck-typed). provider(ax, az) → lava surface y at an ABSOLUTE point, or null. */
type LavaSurfaceProvider = (ax: number, az: number) => number | null;
interface B09LavaLike {
  addLavaSurface?: (provider: LavaSurfaceProvider, owner?: string) => unknown;
  removeLavaSurface?: (provider: LavaSurfaceProvider) => void;
}

export interface LavaSource {
  on: boolean;
  /** Still emitting. */
  emitting: boolean;
  slot: number;
  gen: number;
  id: number;
  ax: number;
  az: number;
  rate: number;
  seconds: number;
  t: number;
  frontM: number;
  lobes: number;
  /** Shader fed level 0..1 (cools after the source stops). */
  fed: number;
  from: string;
}

interface Lobe {
  on: boolean;
  uid: number;
  src: LavaSource;
  ax: number;
  az: number;
  y: number;
  dx: number;
  dz: number;
  v: number;
  w: number;
  run: number;
  /** 0 flowing · 1 in the water (an entry) · 2 stopped. */
  state: number;
  tail: number;
  prevRow: number;
  headRow: number;
  rowAx: number;
  rowAz: number;
  dmgT: number;
  fireT: number;
  splitT: number;
  pondT: number;
  fallT: number;
  legacyT: number;
  entry: Entry | null;
}

interface Entry {
  on: boolean;
  lobe: Lobe;
  /** Shore point (ABSOLUTE) and seaward direction. */
  ax: number;
  az: number;
  dx: number;
  dz: number;
  level: number;
  deltaLen: number;
  blastT: number;
  steamT: number;
  bubbleT: number;
  hotT: number;
  modAx: number;
  modAz: number;
  mods: number;
  /** Plume height now (m) and its decay. */
  plume: number;
  /** Seconds since the lobe stopped feeding it (fades out). */
  idle: number;
  w: number;
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const _lv = new THREE.Vector3();
const _bv = { x: 0, y: 0, z: 0 };
const _wi: WaterInfo = { level: NaN, depth: 0, kind: 'none', flowX: 0, flowZ: 0, bodyId: '', ground: 0 };
const _ys = new Float64Array(ACROSS);
/** writeHead: ground under each vertex, and the lift a bump next to it asks for. */
const _gs = new Float64Array(ACROSS);
const _up = new Float64Array(ACROSS);
const _w = new THREE.Vector3();
const rr = (a: number, b: number): number => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);

declare module '../../core/events' {
  interface GameEvents {
    /** E07: a lava front changed state (position LOCAL, REUSED). */
    lavaFront: { position: THREE.Vector3; state: 'flowing' | 'water' | 'stopped' };
    /** E07: a littoral steam explosion where lava meets water (position LOCAL, REUSED; size = plume height m). */
    steamBlast: { position: THREE.Vector3; size: number };
  }
}

export interface LavaStatus {
  sources: number;
  lobes: number;
  frontKm: number;
  steamBlasts: number;
  newLandM2: number;
  entries: number;
  rows: number;
  /** E07-b: rows merged into static basalt chunks (one per source) and the chunk count. */
  basaltRows: number;
  chunks: number;
  /** E07-b: the hot rows are published to B09's lava contact (true) or the local contact runs (false). */
  b09Contact: boolean;
}

export class LavaSystem implements FeatureSystem {
  readonly name = 'lava';
  mesh: LavaMesh | null = null;
  readonly sources: LavaSource[] = [];
  private lobes: Lobe[] = [];
  private entries: Entry[] = [];
  private uid = 1;
  private srcId = 1;
  private gens = [0, 0, 0, 0];
  private acc = 0;
  private time = 0;
  private mods = 0;
  readonly stats = { steamBlasts: 0, newLandM2: 0, frontM: 0, damage: 0 };
  private carHeat = 0;
  private carFireT = 0;
  private planeBurnt: object | null = null;
  private plumeT = 0;
  private white: HTMLDivElement | null = null;
  private whiteT = 0;
  private offs: (() => void)[] = [];
  private perfId = -1;
  shimmer: LavaShimmer | null = null;
  private readonly drops = new CanopyDrops();
  /** B09 publication: the remover (null = not published) and the volcanoes object it went to. */
  private unpublish: (() => void) | null = null;
  private pubTarget: unknown = null;
  private b09T = 0;
  private mergeT = 0;
  private shimT = 0;
  private nearT = 0;
  private nNear = 0;
  private readonly near = new Int32Array(96);
  /** The provider B09 calls: hot lava surface y (LOCAL y = absolute y) at an ABSOLUTE point, or null. */
  readonly surfaceAt: LavaSurfaceProvider = (ax, az) => {
    const M = this.mesh;
    if (!M) return null;
    const y = M.hotAt(ax, az, LAVA.hotAge, LAVA.rowSpacing, this.fedAge);
    return y === y ? y : null;
  };

  constructor(readonly ctx: GameContext) {
    for (let i = 0; i < 16; i++) {
      this.lobes.push({
        on: false, uid: 0, src: null as unknown as LavaSource, ax: 0, az: 0, y: 0, dx: 0, dz: 1, v: 0, w: 20, run: 0, state: 2,
        tail: 0, prevRow: -1, headRow: -1, rowAx: 0, rowAz: 0, dmgT: 0, fireT: 0, splitT: 0, pondT: 0, fallT: 0, legacyT: 0, entry: null,
      });
    }
    for (let i = 0; i < 4; i++) {
      this.sources.push({ on: false, emitting: false, slot: i, gen: 0, id: 0, ax: 0, az: 0, rate: 1, seconds: 60, t: 0, frontM: 0, lobes: 0, fed: 0, from: '' });
    }
    for (let i = 0; i < 12; i++) {
      this.entries.push({
        on: false, lobe: this.lobes[0], ax: 0, az: 0, dx: 0, dz: 1, level: 0, deltaLen: 0, blastT: 0, steamT: 0, bubbleT: 0, hotT: 0,
        modAx: 0, modAz: 0, mods: 0, plume: 0, idle: 0, w: 30,
      });
    }
  }

  private get eruption(): EruptionSystem | null {
    return (this.ctx.features.eruption as unknown as EruptionSystem | undefined) ?? null;
  }

  init(): void {
    const ctx = this.ctx;
    const l = ctx.quality.level;
    const rows = ctx.quality.isMobile ? LAVA.rows.low : LAVA.rows[l === 'low' ? 'low' : l === 'medium' ? 'medium' : 'high'];
    this.mesh = new LavaMesh(ctx, rows);
    this.mesh.init();
    const sc = LAVA.shimmerCap;
    this.shimmer = new LavaShimmer(ctx, ctx.quality.isMobile || l === 'low' ? sc.low : l === 'medium' ? sc.medium : sc.high, this.mesh.uLavaT);
    this.shimmer.init();
    this.drops.init();
    this.perfId = ctx.perf?.id?.('lava.sim') ?? -1;
    const ev = ctx.events;
    this.offs.push(
      // God → World → Restore: the lava and the deltas go (W06 heals its modifiers on a full restore)
      ev.on('damage.restored', (e) => {
        if (!e.near) this.clearAll();
      }),
      // E01: the waning eruption leaks lava down the flanks
      ev.on('eruptionStage', (e) => {
        if (e.stage === 'waning') this.fromEruption(e.id, e.position);
      }),
    );
    if (typeof document !== 'undefined') {
      const el = document.createElement('div');
      el.className = 'lava-whiteout fade-cine';
      el.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:6;background:#f4f6f8;opacity:0;display:none';
      document.body.appendChild(el);
      this.white = el;
    }
  }

  // ─────────────────────────────── API ───────────────────────────────

  /** Start a source at an ABSOLUTE point. Returns the source or null (all 4 busy: the oldest is frozen first). */
  pour(ax: number, az: number, rate = LAVA.rate, seconds = LAVA.seconds, from = 'command'): LavaSource | null {
    if (!this.mesh) return null;
    let s = this.sources.find((q) => !q.on);
    if (!s) {
      // the oldest source freezes to basalt, its slot (and later its rows) are recycled
      s = this.sources.reduce((a, b) => (a.id < b.id ? a : b));
      this.endSource(s, true);
    }
    s.on = true;
    s.emitting = true;
    s.gen = ++this.gens[s.slot];
    s.id = this.srcId++;
    s.ax = ax;
    s.az = az;
    s.rate = clamp(rate, 0.3, 3);
    s.seconds = clamp(seconds, 10, 300);
    s.t = 0;
    s.frontM = 0;
    s.lobes = 0;
    s.fed = 1;
    s.from = from;
    this.mesh.fed[s.slot].set(1, s.gen);
    // first lobe: heads down the steepest descent from the vent
    const L = this.newLobe(s, ax, az, 0, 0);
    if (!L) return s;
    this.ctx.events.emit('toast', { text: '🌋 Lava! It flows downhill and burns everything in its way', ms: 2200 });
    return s;
  }

  /** Stop emitting (the fronts creep on for a while). all = every source; fast = freeze now. */
  stop(all = true, fast = false): number {
    let n = 0;
    const live = this.sources.filter((s) => s.on);
    if (!live.length) return 0;
    const list = all ? live : [live.reduce((a, b) => (a.id > b.id ? a : b))];
    for (const s of list) {
      this.endSource(s, fast);
      n++;
    }
    return n;
  }

  status(): LavaStatus {
    let lobes = 0, entries = 0, front = 0;
    for (const L of this.lobes) if (L.on) lobes++;
    for (const e of this.entries) if (e.on) entries++;
    for (const s of this.sources) if (s.on) front += s.frontM;
    return {
      sources: this.sources.filter((s) => s.on).length,
      lobes,
      frontKm: Math.round(front) / 1000,
      steamBlasts: this.stats.steamBlasts,
      newLandM2: Math.round(this.stats.newLandM2),
      entries,
      rows: this.mesh?.used ?? 0,
      basaltRows: this.mesh?.chunks.rows() ?? 0,
      chunks: this.mesh?.chunks.list.length ?? 0,
      b09Contact: !!this.unpublish,
    };
  }

  /** Fronts (ABSOLUTE) for the agent / director. */
  fronts(): { ax: number; az: number; y: number; state: string; v: number; w: number }[] {
    return this.lobes.filter((l) => l.on).map((l) => ({ ax: Math.round(l.ax), az: Math.round(l.az), y: Math.round(l.y), state: l.state === 0 ? 'flowing' : l.state === 1 ? 'water' : 'stopped', v: Math.round(l.v * 10) / 10, w: Math.round(l.w) }));
  }

  /** Effective age of a row with tag `tag` and raw age `age` (mirrors the shader). */
  private fedAge = (tag: number, age: number): number => {
    const slot = Math.round(tag) & 3;
    const gen = Math.floor((tag + 0.5) / 4);
    const s = this.sources[slot];
    const fed = s.on && s.gen === gen ? s.fed : 0;
    return Math.max(0, age) * (1 - 0.88 * fed);
  };

  clearAll(): void {
    for (const s of this.sources) s.on = s.emitting = false;
    for (const L of this.lobes) L.on = false;
    for (const e of this.entries) e.on = false;
    for (let i = 0; i < 4; i++) this.mesh?.fed[i].set(0, -1);
    this.mesh?.clear();
    this.ctx.fire?.unbury?.();
    this.shimmer?.clear();
    this.drops.clear();
    this.nNear = 0;
    this.mods = 0;
    this.carHeat = 0;
    this.stats.steamBlasts = 0;
    this.stats.newLandM2 = 0;
  }

  private endSource(s: LavaSource, fast: boolean): void {
    s.emitting = false;
    if (fast) {
      s.on = false;
      s.fed = 0;
      this.mesh?.fed[s.slot].set(0, s.gen);
      for (const L of this.lobes) if (L.on && L.src === s) this.stopLobe(L);
    } else {
      s.t = Math.max(s.t, s.seconds);
    }
  }

  // ─────────────────────────────── lobes ───────────────────────────────

  private ground(ax: number, az: number): number {
    const off = this.ctx.origin.offset;
    try {
      const g = this.ctx.world.groundHeightAt(ax - off.x, az - off.z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private water(ax: number, az: number): WaterInfo | null {
    const off = this.ctx.origin.offset;
    try {
      const w = this.ctx.terrain?.waterInfo?.(ax - off.x, az - off.z, _wi);
      return w && w.kind !== 'none' && w.depth > 0.6 ? w : null;
    } catch {
      return null;
    }
  }

  private newLobe(s: LavaSource, ax: number, az: number, dx: number, dz: number): Lobe | null {
    let live = 0;
    for (const l of this.lobes) if (l.on) live++;
    if (live >= LAVA.maxLobes || s.lobes >= LAVA.lobesPerSource) return null;
    const L = this.lobes.find((l) => !l.on);
    if (!L || !this.mesh) return null;
    L.on = true;
    L.uid = this.uid++;
    L.src = s;
    L.ax = ax;
    L.az = az;
    L.y = this.ground(ax, az);
    if (dx === 0 && dz === 0) {
      const g = this.gradient(ax, az, 14);
      dx = g.gl > 1e-4 ? -g.gx / g.gl : 1;
      dz = g.gl > 1e-4 ? -g.gz / g.gl : 0;
    }
    L.dx = dx;
    L.dz = dz;
    L.v = 1;
    L.w = LAVA.w0 * (0.7 + 0.3 * Math.min(2, s.rate));
    L.run = 0;
    L.state = 0;
    L.tail = LAVA.tailS * rr(0.8, 1.2);
    L.prevRow = -1;
    L.headRow = -1;
    L.rowAx = ax;
    L.rowAz = az;
    L.dmgT = rr(0, LAVA.damageEvery);
    L.fireT = rr(0, LAVA.fireEvery);
    L.splitT = 5;
    L.pondT = 0;
    L.fallT = 0;
    L.legacyT = 0;
    L.entry = null;
    s.lobes++;
    // the first row starts the strip
    L.headRow = this.mesh.alloc(L.uid);
    this.mesh.link(L.headRow, -1);
    this.writeHead(L);
    _p.set(ax - this.ctx.origin.offset.x, L.y, az - this.ctx.origin.offset.z);
    this.ctx.events.emit('lavaFront', { position: _p, state: 'flowing' });
    return L;
  }

  private readonly gr = { gx: 0, gz: 0, gl: 0, h: 0 };
  private gradient(ax: number, az: number, s: number): { gx: number; gz: number; gl: number; h: number } {
    const hx1 = this.ground(ax + s, az), hx0 = this.ground(ax - s, az);
    const hz1 = this.ground(ax, az + s), hz0 = this.ground(ax, az - s);
    const g = this.gr;
    g.gx = (hx1 - hx0) / (2 * s);
    g.gz = (hz1 - hz0) / (2 * s);
    g.gl = Math.sqrt(g.gx * g.gx + g.gz * g.gz);
    g.h = (hx1 + hx0 + hz1 + hz0) * 0.25;
    return g;
  }

  private stopLobe(L: Lobe): void {
    if (!L.on) return;
    L.state = 2;
    L.on = false;
    this.bury(L);
    if (L.entry) L.entry.idle = Math.max(L.entry.idle, 0.01);
    _p.set(L.ax - this.ctx.origin.offset.x, L.y, L.az - this.ctx.origin.offset.z);
    this.ctx.events.emit('lavaFront', { position: _p, state: 'stopped' });
  }

  /** One 10 Hz step of a lobe. */
  private step(L: Lobe, dt: number): void {
    const s = L.src;
    if (!s.on) {
      this.stopLobe(L);
      return;
    }
    if (!s.emitting) {
      L.tail -= dt;
      if (L.tail <= 0) {
        this.stopLobe(L);
        return;
      }
    }
    const feed = s.emitting ? 1 : clamp(L.tail / LAVA.tailS, 0, 1);
    if (L.state === 1) {
      // in the water: the front rides the delta tip
      const e = L.entry;
      if (e) {
        L.ax = e.ax + e.dx * e.deltaLen;
        L.az = e.az + e.dz * e.deltaLen;
        L.y = Math.max(this.ground(L.ax, L.az), e.level + 0.2);
        L.v = LAVA.deltaGrow * feed;
      }
    } else {
      const g = this.gradient(L.ax, L.az, 10);
      let tx = L.dx, tz = L.dz;
      if (g.gl > 0.015) {
        tx = -g.gx / g.gl;
        tz = -g.gz / g.gl;
      }
      // inertia (viscous lava doesn't snap to every dimple)
      let nx = L.dx * 0.55 + tx * 0.45, nz = L.dz * 0.55 + tz * 0.45;
      const nl = Math.sqrt(nx * nx + nz * nz) || 1;
      nx /= nl;
      nz /= nl;
      const h0 = this.ground(L.ax, L.az);
      const ahead = this.ground(L.ax + nx * 10, L.az + nz * 10);
      const sin = g.gl / Math.sqrt(1 + g.gl * g.gl);
      if (ahead > h0 + 2.5) {
        // a rise ahead: the lava ponds, spreads and overtops slowly
        L.pondT += dt;
        L.w = Math.min(LAVA.w1 * 1.2, L.w + dt * 4);
        L.v = LAVA.vFlat * 0.5 * feed;
        if (L.pondT > 20 + 10 * s.rate) {
          this.stopLobe(L);
          return;
        }
      } else {
        L.pondT = Math.max(0, L.pondT - dt);
        L.v = clamp(LAVA.k * Math.sqrt(sin) * s.rate, LAVA.vFlat, LAVA.vMax) * (0.25 + 0.75 * feed);
      }
      L.dx = nx;
      L.dz = nz;
      const move = L.v * dt;
      L.ax += nx * move;
      L.az += nz * move;
      L.run += move;
      s.frontM += move;
      this.stats.frontM += move;
      const y0 = L.y;
      L.y = this.ground(L.ax, L.az);
      // lavafall: the ground dropped a cliff under the front
      if (y0 - L.y > 4) L.fallT = 4;
      // width: wide on flats, narrow on steep ground / in valleys
      const flat = 1 - clamp((sin - 0.03) / 0.22, 0, 1);
      const wt = (LAVA.w0 + (LAVA.w1 - LAVA.w0) * flat) * (0.7 + 0.3 * Math.min(2, s.rate));
      L.w += (wt - L.w) * Math.min(1, dt * 0.35);
      // reached water: an entry point
      const w = this.water(L.ax, L.az);
      if (w) this.enterWater(L, w);
      // a ridge ahead (both flanks lower than straight on) splits the lobe
      L.splitT -= dt;
      if (L.state === 0 && L.splitT <= 0 && s.emitting) this.trySplit(L);
      if (s.frontM >= LAVA.maxFrontM) {
        this.stopLobe(L);
        return;
      }
    }
    this.advanceRows(L);
  }

  private trySplit(L: Lobe): void {
    L.splitT = 1.5;
    const d = 26;
    const c = Math.cos(0.75), sn = Math.sin(0.75);
    const lx = L.dx * c - L.dz * sn, lz = L.dx * sn + L.dz * c;
    const rx = L.dx * c + L.dz * sn, rz = -L.dx * sn + L.dz * c;
    const hA = this.ground(L.ax + L.dx * d, L.az + L.dz * d);
    const hL = this.ground(L.ax + lx * d, L.az + lz * d);
    const hR = this.ground(L.ax + rx * d, L.az + rz * d);
    const ridge = hL < hA - 1.2 && hR < hA - 1.2;
    const wideFlat = L.w > 95 && Math.random() < 0.08;
    if (!ridge && !wideFlat) return;
    const N = this.newLobe(L.src, L.ax + lx * L.w * 0.3, L.az + lz * L.w * 0.3, lx, lz);
    if (!N) return;
    N.w = L.w * 0.6;
    L.w *= 0.6;
    L.dx = rx;
    L.dz = rz;
    L.splitT = 10;
    N.splitT = 10;
  }

  private writeHead(L: Lobe): void {
    const M = this.mesh;
    if (!M || L.headRow < 0) return;
    const hw = L.w * 0.5;
    const px = -L.dz, pz = L.dx;
    const thick = LAVA.thick;
    const e = L.entry;
    const floor = e ? e.level + 0.25 : -Infinity;
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const cx = L.ax - off.x - cam.x, cz = L.az - off.z - cam.z;
    const fine = cx * cx + cz * cz < LAVA.drapeNear * LAVA.drapeNear;
    for (let j = 0; j < ACROSS; j++) {
      const s = (j / (ACROSS - 1)) * 2 - 1;
      _gs[j] = Math.max(floor, this.ground(L.ax + px * s * hw, L.az + pz * s * hw));
      _up[j] = 0;
    }
    // FR-0021: ground that bulges between two vertices (a road embankment) hid the lava but for a few sharp slivers
    if (fine) {
      for (let j = 0; j < ACROSS - 1; j++) {
        const s = ((j + 0.5) / (ACROSS - 1)) * 2 - 1;
        const sag = this.ground(L.ax + px * s * hw, L.az + pz * s * hw) - (_gs[j] + _gs[j + 1]) * 0.5;
        if (sag > _up[j]) _up[j] = sag;
        if (sag > _up[j + 1]) _up[j + 1] = sag;
      }
    }
    // …and between this row and the one behind it
    const back = fine && L.prevRow >= 0 && M.owner[L.prevRow] === L.uid ? L.prevRow : -1;
    for (let j = 0; j < ACROSS; j++) {
      const s = (j / (ACROSS - 1)) * 2 - 1;
      let y = _gs[j] + thick * (1 - s * s * 0.7) + 0.15 + Math.min(LAVA.drapeMax, _up[j]);
      if (back >= 0) {
        M.vertex(back, j, _w);
        const g = this.ground((L.ax + px * s * hw + _w.x + off.x) * 0.5, (L.az + pz * s * hw + _w.z + off.z) * 0.5);
        const need = 2 * (g + 0.25) - _w.y - y;
        if (need > 0) y += Math.min(LAVA.drapeMax, need);
      }
      _ys[j] = y;
    }
    const s = L.src;
    M.write(L.headRow, L.ax, L.az, L.dx, L.dz, hw, _ys, M.uLavaT.value, s.gen * 4 + s.slot);
  }

  private advanceRows(L: Lobe): void {
    const M = this.mesh;
    if (!M) return;
    // our head row was recycled by the ring: start a new strip
    if (L.headRow < 0 || M.owner[L.headRow] !== L.uid) {
      L.headRow = M.alloc(L.uid);
      M.link(L.headRow, -1);
      L.prevRow = -1;
    }
    this.writeHead(L);
    const dx = L.ax - L.rowAx, dz = L.az - L.rowAz;
    if (dx * dx + dz * dz >= LAVA.rowSpacing * LAVA.rowSpacing) {
      this.bury(L);
      L.prevRow = L.headRow;
      L.rowAx = L.ax;
      L.rowAz = L.az;
      L.headRow = M.alloc(L.uid);
      M.link(L.headRow, L.prevRow);
      this.writeHead(L);
    }
  }

  /** FR-0021: the burnt ground under the head row is under lava now: D05 draws no scar there (it covered the lava). */
  private bury(L: Lobe): void {
    const F = this.ctx.fire;
    if (!F?.bury) return;
    const hw = L.w * 0.5 * 0.85;
    const n = Math.max(1, Math.ceil(hw / 4));
    for (let i = -n; i <= n; i++) {
      const s = (i / n) * hw;
      F.bury(L.ax - L.dz * s, L.az + L.dx * s);
    }
  }

  // ─────────────────────────────── water ───────────────────────────────

  private enterWater(L: Lobe, w: WaterInfo): void {
    L.state = 1;
    const e = this.entries.find((q) => !q.on) ?? this.entries.reduce((a, b) => (a.idle > b.idle ? a : b));
    e.on = true;
    e.lobe = L;
    e.ax = L.ax;
    e.az = L.az;
    e.dx = L.dx;
    e.dz = L.dz;
    e.level = w.level;
    e.deltaLen = 0;
    e.blastT = 0.3;
    e.steamT = 0;
    e.bubbleT = 0;
    e.hotT = 0;
    e.modAx = L.ax - L.dx * 30;
    e.modAz = L.az - L.dz * 30;
    e.mods = 0;
    e.plume = 0;
    e.idle = 0;
    e.w = clamp(L.w, LAVA.deltaW[0], LAVA.deltaW[1]);
    L.entry = e;
    const off = this.ctx.origin.offset;
    _p.set(L.ax - off.x, w.level, L.az - off.z);
    this.ctx.events.emit('lavaFront', { position: _p, state: 'water' });
    const c = this.ctx.engine.camera.position;
    if ((c.x - _p.x) ** 2 + (c.z - _p.z) ** 2 < 4000 * 4000) this.ctx.events.emit('toast', { text: '♨️ The lava reached the water', ms: 2000 });
  }

  private stepEntry(e: Entry, dt: number): void {
    const L = e.lobe;
    const fed = L.on && L.entry === e;
    if (!fed) {
      e.idle += dt;
      if (e.idle > 30) {
        e.on = false;
        return;
      }
    }
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const k = fed ? L.src.rate : 0;
    // the delta grows seaward while the lobe feeds it
    if (fed && L.state === 1) {
      const feed = L.src.emitting ? 1 : clamp(L.tail / LAVA.tailS, 0, 1);
      e.deltaLen += LAVA.deltaGrow * Math.sqrt(Math.max(0.3, k)) * feed * dt;
      this.growDelta(e);
    }
    const tx = e.ax + e.dx * e.deltaLen, tz = e.az + e.dz * e.deltaLen;
    const lx = tx - off.x, lz = tz - off.z;
    const cam = ctx.engine.camera.position;
    const camD = Math.sqrt((cam.x - lx) ** 2 + (cam.z - lz) ** 2);
    const active = fed || e.idle < 10;
    // littoral explosions
    e.blastT -= dt;
    if (active && e.blastT <= 0) {
      const r = LAVA.blastEvery;
      e.blastT = rr(r[0], r[1]) / Math.max(0.5, Math.sqrt(Math.max(0.3, k || 0.5)));
      this.littoral(e, lx, lz, camD);
    }
    e.plume = Math.max(0, e.plume - dt * 12);
    // steady steam + glow + boiling water
    const puffs = this.eruption?.puffs;
    e.steamT -= dt;
    if (e.steamT <= 0 && camD < 12000) {
      e.steamT = (fed ? 0.18 : 0.5) * (ctx.quality.level === 'low' ? 2 : 1);
      const sz = rr(10, 22) * (fed ? 1 : 0.7);
      if (puffs) puffs.puff(lx + rr(-8, 8), e.level + 1, lz + rr(-8, 8), rr(-1, 1), rr(6, 12), rr(-1, 1), sz, 2.2, rr(12, 20), fed ? 0.65 : 0.4, 0.02, fed ? 0.35 : 0, 0.3, 2.4, 0.8);
      else if (ctx.fx.steam) ctx.fx.steam(_p.set(lx, e.level + 1, lz), sz * 0.3);
    }
    if (puffs && fed && camD < 9000) puffs.glow(lx, e.level + 4, lz, e.w * 0.9, 1.4, 0.9);
    e.bubbleT -= dt;
    if (e.bubbleT <= 0 && camD < 1500 && ctx.fx.bubbles) {
      e.bubbleT = 0.3;
      ctx.fx.bubbles(_p.set(lx + rr(-e.w, e.w) * 0.4, e.level, lz + rr(-e.w, e.w) * 0.4), rr(3, 7));
    }
    e.hotT -= dt;
    if (e.hotT <= 0 && active) {
      e.hotT = 12;
      try {
        ctx.env.addHotSpot?.(lx + e.dx * 25, lz + e.dz * 25, e.w * 1.6, 20);
      } catch {
        /* O01 absent */
      }
    }
  }

  /** One littoral steam explosion at the entry tip (LOCAL lx, lz). */
  private littoral(e: Entry, lx: number, lz: number, camD: number): void {
    const ctx = this.ctx;
    const q = ctx.quality.level === 'low' ? 0.5 : ctx.quality.level === 'medium' ? 0.75 : 1;
    const H = rr(LAVA.plumeH[0], LAVA.plumeH[1]) * (0.6 + 0.4 * Math.min(2, e.lobe.src?.rate ?? 1));
    e.plume = Math.max(e.plume, H);
    const y = e.level + 1;
    this.stats.steamBlasts++;
    _p.set(lx, y, lz);
    ctx.events.emit('steamBlast', { position: _p, size: H });
    if (camD > 14000) return;
    const puffs = this.eruption?.puffs;
    // the plume: a white rising cauliflower, orange-lit from below
    const n = Math.round((6 + H / 30) * q);
    for (let i = 0; i < n; i++) {
      const up = H * rr(0.12, 0.22);
      const sz = rr(12, 26) * (0.6 + H / 300);
      if (puffs) puffs.puff(lx + rr(-10, 10), y + rr(0, 6), lz + rr(-10, 10), rr(-4, 4) + e.dx * 3, up, rr(-4, 4) + e.dz * 3, sz, rr(3, 6), rr(14, 24), 0.85, 0.02, i < 3 ? 0.8 : 0.25, 0.22, 2.6, 0.25);
    }
    if (!puffs) ctx.fx.steam?.(_p, H * 0.15);
    // tephra jets: black spatter (falling puffs) + 1–3 glowing bombs from E01's pool
    if (puffs) {
      const jets = Math.round(rr(LAVA.jets[0], LAVA.jets[1]) * q);
      for (let j = 0; j < jets; j++) {
        const a = Math.random() * Math.PI * 2;
        const hs = rr(6, 18);
        puffs.puff(lx, y + 1, lz, Math.cos(a) * hs + e.dx * 6, rr(18, 38), Math.sin(a) * hs + e.dz * 6, rr(2.5, 5), 0.4, rr(3, 5), 0.95, 1, 0.9, 0.05, -9.8, 0.05);
      }
    }
    const er = this.eruption;
    if (er && camD < 6000) {
      const nb = Math.round(rr(LAVA.bombs[0], LAVA.bombs[1]));
      for (let b = 0; b < nb; b++) {
        const a = Math.random() * Math.PI * 2;
        const hs = rr(8, 22);
        _v.set(Math.cos(a) * hs + e.dx * 8, rr(22, 40), Math.sin(a) * hs + e.dz * 8);
        er.bomb(_p.set(lx, y + 2, lz), _v, rr(0.8, 1.8));
      }
    }
    // the blast: props, people, boats react (annulus = D04 skips it: no crater on the delta)
    _p.set(lx, y, lz);
    if (ctx.damage) {
      ctx.damage.apply({ position: _p, radius: LAVA.blastRadius, impulse: 12, kind: 'explosion', innerRadius: 0.01, source: 'lava.steam', legacyEvent: camD < 2500 });
    }
    if (camD < 2500) ctx.fx.flash?.(lx, y + 4, lz, 1.2, 4, 90);
    if (camD < 800) ctx.cameraRig.shake(clamp(0.5 - camD / 2000, 0.05, 0.45), 0.5);
    if (camD < LAVA.dropsNear) this.drops.splash(Math.round(8 + 10 * (1 - camD / LAVA.dropsNear)), 0.3);
    this.launchNear(lx, y, lz);
  }

  /** A steam explosion under your car on the shore launches it 20–40 m. */
  private launchNear(lx: number, y: number, lz: number): void {
    const ctx = this.ctx;
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active) return;
    const c = ctx.vehicle.state.position;
    const d2 = (c.x - lx) ** 2 + (c.z - lz) ** 2;
    if (d2 > LAVA.launchR * LAVA.launchR || c.y > y + 12) return;
    const b = ctx.vehicle.chassis;
    if (!b) return;
    const h = rr(LAVA.launch[0], LAVA.launch[1]);
    const dv = Math.sqrt(2 * 9.81 * h);
    const m = b.mass();
    const d = Math.sqrt(d2) || 1;
    b.applyImpulse({ x: ((c.x - lx) / d) * m * 6, y: m * dv, z: ((c.z - lz) / d) * m * 6 }, true);
    b.applyTorqueImpulse({ x: rr(-1, 1) * m * 1.5, y: rr(-1, 1) * m, z: rr(-1, 1) * m * 1.5 }, true);
    ctx.events.emit('toast', { text: '♨️ STEAM EXPLOSION!', ms: 1600 });
    this.drops.splash(18, 0.35);
    ctx.game.slowMo(0.35, 1.2);
  }

  /** New land: a W06 mound every half radius the delta tip moves (top at water + 2 m, black shade). */
  private growDelta(e: Entry): void {
    const T = this.ctx.terrain;
    if (!T?.addModifier || e.mods >= LAVA.deltaMounds || this.mods >= LAVA.maxMods) return;
    const r = clamp(e.w * 0.6, LAVA.deltaW[0] * 0.6, LAVA.deltaW[1] * 0.6);
    const cx = e.ax + e.dx * Math.max(0, e.deltaLen - r * 0.35), cz = e.az + e.dz * Math.max(0, e.deltaLen - r * 0.35);
    const dx = cx - e.modAx, dz = cz - e.modAz;
    if (dx * dx + dz * dz < r * 0.45 * (r * 0.45)) return;
    const top = e.level + LAVA.deltaTop;
    const depth = top - this.ground(cx, cz);
    e.modAx = cx;
    e.modAz = cz;
    if (depth < 0.4) return;
    try {
      T.addModifier({ kind: 'mound', ax: cx, az: cz, r, depth, shade: 1, source: 'E07 delta' });
      e.mods++;
      this.mods++;
      this.stats.newLandM2 += Math.sqrt(dx * dx + dz * dz) * r * 1.2;
    } catch (err) {
      reportError('[lava] delta failed', err);
    }
  }

  // ─────────────────────────────── front effects ───────────────────────────────

  private frontEffects(L: Lobe, dt: number): void {
    if (!L.on || L.state === 2) return;
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const lx = L.ax - off.x, lz = L.az - off.z;
    const cam = ctx.engine.camera.position;
    const camD = Math.sqrt((cam.x - lx) ** 2 + (cam.z - lz) ** 2);
    const hw = L.w * 0.5;
    L.dmgT -= dt;
    if (L.dmgT <= 0 && L.state === 0) {
      L.dmgT = LAVA.damageEvery;
      L.legacyT -= LAVA.damageEvery;
      const legacy = camD < 900 && L.legacyT <= 0;
      if (legacy) L.legacyT = 1.5;
      _p.set(lx, L.y + 1, lz);
      _lv.set(L.dx * L.v, 0, L.dz * L.v);
      if (ctx.damage) {
        // innerRadius > 0: D04 reads it as a front, not a blast (no molten crater every half second)
        ctx.damage.apply({ position: _p, radius: Math.max(6, Math.min(40, hw * 0.9)), impulse: 8, kind: 'lava', innerRadius: 0.01, source: 'lava.front', velocity: _lv, legacyEvent: legacy, noDedupe: true });
        this.stats.damage++;
      }
      ctx.terrain?.blastTrees?.(_p, Math.max(8, Math.min(30, hw)));
    }
    L.fireT -= dt;
    if (L.fireT <= 0 && L.state === 0) {
      L.fireT = LAVA.fireEvery;
      const side = Math.random() < 0.5 ? -1 : 1;
      _p.set(lx - L.dz * side * hw * 1.05, L.y, lz + L.dx * side * hw * 1.05);
      _p.y = this.ground(_p.x + off.x, _p.z + off.z);
      if (ctx.fire) ctx.fire.ignite(_p, 12, 0.7);
      else if (camD < 2000) ctx.fx.fuelFire?.({ position: _p, size: 3, duration: 12, onWater: false });
    }
    // near the camera: heat glow over fresh lava, smoke wisps off the front
    const puffs = this.eruption?.puffs;
    if (puffs && camD < 6000) {
      puffs.glow(lx, L.y + 3, lz, Math.max(18, L.w * 0.7), 1.1, 0.75);
      if (Math.random() < dt * 3) puffs.puff(lx + rr(-hw, hw) * 0.6, L.y + 3, lz + rr(-hw, hw) * 0.6, 0, rr(2, 4), 0, rr(6, 12), 1.2, rr(8, 14), 0.35, 0.55, 0.5, 0.3, 1.2, 1);
    }
    // lavafall: glowing spray at the lip and the foot
    if (L.fallT > 0) {
      L.fallT -= dt;
      if (puffs && camD < 8000) {
        puffs.glow(lx, L.y + 6, lz, L.w * 0.9, 1.8, 0.9);
        if (Math.random() < dt * 8) puffs.puff(lx, L.y + 2, lz, L.dx * 4 + rr(-3, 3), rr(4, 10), L.dz * 4 + rr(-3, 3), rr(1.5, 3), 0.2, rr(1.5, 2.5), 0.95, 0.85, 1.2, 0.05, -9.8, 0.05);
      }
    }
  }

  // ─────────────── contact (local: only while the rows are NOT published to B09, see publish()) ───────────────

  private contact(dt: number): void {
    const ctx = this.ctx;
    const M = this.mesh;
    if (!M || M.used === 0) {
      this.carHeat = Math.max(0, this.carHeat - dt);
      return;
    }
    const off = ctx.origin.offset;
    const mode = ctx.game.mode;
    if (mode === 'car' && ctx.vehicle.active && !ctx.vehicle.state.exploded) {
      const c = ctx.vehicle.state.position;
      const y = M.hotAt(c.x + off.x, c.z + off.z, LAVA.hotAge, LAVA.rowSpacing, this.fedAge);
      if (y === y && c.y < y + 2.2) {
        this.carHeat += dt;
        const b = ctx.vehicle.chassis;
        if (b) {
          // thick lava: horizontal drag ×carDrag, the car settles into it
          const lv = b.linvel(_bv as never);
          const k = Math.min(1, dt * 0.25 * LAVA.carDrag);
          const m = b.mass();
          b.applyImpulse({ x: -lv.x * k * m, y: -m * 0.4 * dt * 3, z: -lv.z * k * m }, true);
        }
        this.carFireT -= dt;
        if (this.carFireT <= 0) {
          this.carFireT = 0.4;
          _p.set(c.x, c.y + 0.6, c.z);
          ctx.fx.fuelFire?.({ position: _p, size: 1.6 + this.carHeat, duration: 3, onWater: false });
          if (this.carHeat < 0.5) ctx.events.emit('toast', { text: '🔥 Your tyres are melting!', ms: 1400 });
        }
        if (this.carHeat >= LAVA.carExplodeS) {
          this.carHeat = 0;
          ctx.game.explodeOrReset();
        }
      } else this.carHeat = Math.max(0, this.carHeat - dt * 0.5);
    } else if (mode === 'plane' && ctx.planes && !ctx.planes.crashed) {
      const s = ctx.planes.state;
      const y = M.hotAt(s.position.x + off.x, s.position.z + off.z, LAVA.hotAge, LAVA.rowSpacing, this.fedAge);
      const vis = ctx.planes.visual as object | null;
      if (y === y && s.position.y < y + 6 && vis && vis !== this.planeBurnt) {
        this.planeBurnt = vis;
        try {
          ctx.planes.explodeEngine(0);
          ctx.planes.explodeEngine(1);
        } catch {
          /* fewer engines */
        }
        ctx.events.emit('toast', { text: '🔥 Wheels down in LAVA', ms: 1800 });
      }
    }
  }

  /** Planes inside a steam plume are thrown up and jolted (F17's storm-cell model), with a whiteout. */
  private plumes(dt: number): void {
    const ctx = this.ctx;
    if (ctx.game.mode !== 'plane' || !ctx.planes || ctx.planes.crashed) return;
    const body = ctx.planes.currentTracked?.body;
    if (!body) return;
    const off = ctx.origin.offset;
    const p = ctx.planes.state.position;
    const ax = p.x + off.x, az = p.z + off.z;
    let inside: Entry | null = null;
    for (const e of this.entries) {
      if (!e.on || e.plume < 20) continue;
      const tx = e.ax + e.dx * e.deltaLen, tz = e.az + e.dz * e.deltaLen;
      const R = 0.3 * e.plume + 15;
      if ((ax - tx) ** 2 + (az - tz) ** 2 > R * R) continue;
      if (p.y < e.level || p.y > e.level + e.plume * 1.3) continue;
      inside = e;
      break;
    }
    if (!inside) return;
    const m = body.mass();
    const lv = body.linvel(_bv as never);
    const gust = rr(LAVA.gust[0], LAVA.gust[1]);
    if (lv.y < gust) body.applyImpulse({ x: 0, y: m * Math.min(gust - lv.y, 30 * dt), z: 0 }, true);
    this.plumeT -= dt;
    if (this.plumeT <= 0) {
      this.plumeT = rr(0.2, 0.5);
      const I = m * 40; // ~ m·r² for a 6 m radius of gyration
      body.applyTorqueImpulse({ x: rr(-1, 1) * I * LAVA.jolt, y: 0, z: rr(-1, 1) * I * LAVA.jolt }, true);
      ctx.cameraRig.shake(0.25, 0.3);
    }
    if (this.whiteT <= 0) {
      ctx.events.emit('toast', { text: '♨️ Steam plume!', ms: 1000 });
      this.drops.splash(12, 0.8);
    }
    this.whiteT = LAVA.whiteout;
    // the canopy beads up and the airflow streaks it off (faster planes, faster streaks)
    const sp = Math.sqrt(lv.x * lv.x + lv.z * lv.z);
    this.drops.rain(dt, LAVA.dropsRate, clamp(sp / 120, 0.2, 1));
  }

  // ─────────────────────────────── E01 ───────────────────────────────

  private fromEruption(id: string, pos: THREE.Vector3): void {
    const er = this.eruption;
    if (!er) return;
    const cam = this.ctx.engine.camera.position;
    if ((cam.x - pos.x) ** 2 + (cam.z - pos.z) ** 2 > LAVA.eruptionReach * LAVA.eruptionReach) return;
    const rec = er.getVolcano(id);
    if (!rec) return;
    const n = Math.round(rr(LAVA.eruptionSources[0], LAVA.eruptionSources[1]));
    const a0 = Math.random() * Math.PI * 2;
    for (let i = 0; i < n; i++) {
      const a = a0 + (i / n) * Math.PI * 2 + rr(-0.4, 0.4);
      const d = rec.craterR + (rec.coneR - rec.craterR) * rr(0.15, 0.35);
      this.pour(rec.ax + Math.sin(a) * d, rec.az + Math.cos(a) * d, rr(1.2, 2), rr(80, 140), 'eruption');
    }
  }

  // ─────────────────────────────── frame ───────────────────────────────

  update(dt: number): void {
    const M = this.mesh;
    if (!M) return;
    const perf = this.ctx.perf;
    if (this.perfId >= 0) perf?.begin?.(this.perfId);
    try {
      if (dt > 0) {
        this.time += dt;
        M.uLavaT.value += dt;
      }
      // sources: emit, then cool
      for (const s of this.sources) {
        if (!s.on) continue;
        s.t += dt;
        if (s.emitting && s.t >= s.seconds) s.emitting = false;
        if (!s.emitting) {
          s.fed = Math.max(0, s.fed - dt / LAVA.coolS);
          let any = false;
          for (const L of this.lobes) if (L.on && L.src === s) any = true;
          for (const e of this.entries) if (e.on && e.lobe.src === s && e.idle < 30) any = true;
          if (!any && s.fed <= 0) s.on = false;
        }
        M.fed[s.slot].set(s.fed, s.gen);
      }
      this.acc += dt;
      const T = LAVA.tick;
      let steps = 0;
      while (this.acc >= T && steps < 3) {
        this.acc -= T;
        steps++;
        for (const L of this.lobes) if (L.on) this.step(L, T);
      }
      if (steps === 3) this.acc = 0;
      for (const L of this.lobes) if (L.on) this.frontEffects(L, dt);
      for (const e of this.entries) if (e.on) this.stepEntry(e, dt);
      this.publish(dt);
      // B09 owns the contact rules once our rows are published (TODO(E07/B09) done: drop-in when B09 lands)
      if (!this.unpublish) this.contact(dt);
      this.plumes(dt);
      this.mergeT -= dt;
      if (this.mergeT <= 0) {
        this.mergeT = LAVA.mergeEvery;
        M.mergeCooled(LAVA.mergeAge, this.fedAge);
      }
      this.shimmerStep(dt);
    } catch (err) {
      reportError('[lava] update failed', err);
    }
    if (this.perfId >= 0) perf?.end?.(this.perfId);
  }

  // ─────────────────────────────── E07-b ───────────────────────────────

  /** Publish the hot rows to B09's lava contact once it exists (checked every second; re-done if B09 reloads). */
  private publish(dt: number): void {
    this.b09T -= dt;
    if (this.b09T > 0) return;
    this.b09T = 1;
    const v = (this.ctx.features as unknown as { volcanoes?: B09LavaLike }).volcanoes ?? null;
    if (this.unpublish) {
      if (v === this.pubTarget) return;
      this.unpublish = null; // B09 went away (or was replaced): local contact until it is back
      this.pubTarget = null;
    }
    if (!v || typeof v.addLavaSurface !== 'function') return;
    try {
      const r = v.addLavaSurface(this.surfaceAt, 'lava');
      this.unpublish = typeof r === 'function' ? (r as () => void) : () => v.removeLavaSurface?.(this.surfaceAt);
      this.pubTarget = v;
      this.carHeat = 0;
    } catch (err) {
      reportError('[lava] volcanoes.addLavaSurface threw', err);
    }
  }

  /** Heat shimmer: sprites rise off the fresh lava near the camera. */
  private shimmerStep(dt: number): void {
    const S = this.shimmer, M = this.mesh;
    if (!S || !M) return;
    S.update();
    if (dt <= 0) return;
    const cam = this.ctx.engine.camera.position;
    this.nearT -= dt;
    if (this.nearT <= 0) {
      this.nearT = 0.5;
      this.nNear = M.hotNear(cam.x, cam.z, LAVA.shimmerRange, LAVA.shimmerAge, this.fedAge, this.near);
    }
    if (this.nNear === 0) return;
    this.shimT -= dt;
    if (this.shimT > 0) return;
    const lowQ = this.ctx.quality.isMobile || this.ctx.quality.level === 'low';
    this.shimT = LAVA.shimmerEvery * (lowQ ? 2 : 1);
    const n = this.ctx.quality.level === 'high' && !this.ctx.quality.isMobile ? 2 : 1;
    const R = M.rec;
    for (let i = 0; i < n; i++) {
      const r = this.near[(Math.random() * this.nNear) | 0];
      if (M.owner[r] <= 0) continue;
      const k = r * RS;
      const hw = R[k + 4];
      const s = rr(-0.65, 0.65);
      const ax = R[k] - R[k + 3] * s * hw + rr(-3, 3), az = R[k + 1] + R[k + 2] * s * hw + rr(-3, 3);
      const sz = clamp(hw / 30, 0.6, 1.6);
      S.spawn(ax, R[k + 7] - 0.4, az, rr(5, 11) * sz, rr(10, 22) * sz, rr(1.6, 3));
    }
  }

  uiUpdate(realDt: number): void {
    const el = this.white;
    if (!el) return;
    if (this.whiteT > 0) {
      this.whiteT -= realDt;
      el.style.display = 'block';
      el.style.opacity = (0.85 * Math.min(1, this.whiteT / LAVA.whiteout + 0.3)).toFixed(2);
    } else if (el.style.display !== 'none') {
      el.style.display = 'none';
    }
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    try {
      this.unpublish?.();
    } catch {
      /* B09 gone */
    }
    this.unpublish = null;
    this.shimmer?.dispose();
    this.shimmer = null;
    this.drops.dispose();
    this.mesh?.dispose();
    this.mesh = null;
    this.white?.remove();
    this.white = null;
  }
}
