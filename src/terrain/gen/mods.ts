/**
 * W06 Slice C · runtime terrain modifiers (PURE, worker-safe, ABSOLUTE metres). The ground can be wounded: craters,
 * trenches and mounds cut into the heightfield at runtime (W04 giant landings, `crater` command; D04 craters, E01
 * calderas, E05 landslides, E09 moonfall can call `terrain.addModifier`). Applied at the very end of `sampleTerrain`
 * (outside the city / airport flat zones), so tiles, collider chunks, giants and every main-thread query agree.
 *
 * Profiles (h = the natural height there, u = d / r):
 *  - crater  : h − depth·(1 − u²) inside r, + rim·e^(−((d − r) / 0.3r)²) around it (dirt thrown out);
 *  - trench  : the crater cross-section around a segment (ax, az) → (ax, az) + dir·len (a capsule);
 *  - mound   : h + depth·(1 − u²)² (landslide / debris deposit);
 *  - caldera : a flat floor `depth` down to 0.7 r, steep walls to r, a broad rim (default 0.3·depth) (E01);
 *  - flatten : eases the ground to `level` (m) inside 0.8 r, blended out by 1.4 r (pads, E09 impact plains);
 *  - slab    : a cliff wedge removed: from 0.3 r behind the centre along `dir` (toward the face) the ground drops by
 *              `depth` across a half-width r (W01 cliff collapse: the edge retreats, add a mound below for the debris).
 *
 * The main thread owns the list (`addMod`, `clearMods`); every change bumps the version and is broadcast to the
 * terrain workers (`setMods`). Results carry the version they were built with; `modsTouch` tells a tile / chunk
 * built with an older version whether a newer (or removed) modifier reaches it (→ regenerate). Cap: MAX_MODS (the
 * oldest goes first). Bins (512 m) keep a sample with no modifier near at ~2 compares.
 */

import { len2 } from '../../core/math';
export type TerrainModKind = 'crater' | 'trench' | 'mound' | 'caldera' | 'flatten' | 'slab';

export interface TerrainMod {
  kind: TerrainModKind;
  /** ABSOLUTE centre (trench: its start). */
  ax: number;
  az: number;
  /** Radius (trench: half-width), m. */
  r: number;
  /** Depth (mound: height), m. */
  depth: number;
  /** Rim height (m, default 0.15·depth for craters / trenches). */
  rim?: number;
  /** Trench: horizontal direction (normalised here) and length (m). */
  dirX?: number;
  dirZ?: number;
  len?: number;
  /** Shading hint for later (W06 nukes: a glassy floor). */
  glass?: boolean;
  /** flatten: target ground level (m; Terrain.addModifier fills the current ground at the centre when missing). */
  level?: number;
  /** T4 hook (E01): mounds only: 0..1 volcanic shading of the footprint (dark basalt / ash, see `modShade`). */
  shade?: number;
  /** T4 hook (E05): mounds only: avalanche / landslide deposit look (1 = packed snow, 2 = brown rubble), see `modSlide`. */
  slide?: number;
  /** Who cut it ('giant', 'command', 'D04'…), for the `terrain mods` listing. */
  source?: string;
}

interface ModRT {
  m: TerrainMod;
  /** Version that added it. */
  v: number;
  kind: number;
  ax: number;
  az: number;
  r: number;
  depth: number;
  rim: number;
  dx: number;
  dz: number;
  len: number;
  level: number;
  /** Influence AABB (ABSOLUTE). */
  x0: number;
  z0: number;
  x1: number;
  z1: number;
}

export const MAX_MODS = 96;
const BIN = 512;
const K_CRATER = 0;
const K_TRENCH = 1;
const K_MOUND = 2;
const K_CALDERA = 3;
const K_FLATTEN = 4;
const K_SLAB = 5;
/** Influence reach beyond r (rim falloff). */
const REACH = 1.9;

let MODS: ModRT[] = [];
let VERSION = 0;
/** Removed modifiers (cleared / over the cap): records older than their removal still show them. */
let TOMB: { x0: number; z0: number; x1: number; z1: number; v: number }[] = [];
/** Records built before this version need regenerating everywhere (tombstone overflow). */
let REGEN_ALL = 0;
const BINS = new Map<number, ModRT[]>();
let GX0 = Infinity;
let GZ0 = Infinity;
let GX1 = -Infinity;
let GZ1 = -Infinity;

const binKey = (i: number, j: number) => (i + 1048576) * 2097152 + (j + 1048576);

// ── the settled bake: modifiers pushed out over MAX_MODS are rasterized here instead of healing ──
/** Bake grid step (m) and nodes per bin edge (BIN / BAKE_STEP + 1). */
const BAKE_STEP = 8;
const BAKE_N = BIN / BAKE_STEP + 1;
/** Max baked bins (≈ 17 KB each); beyond, the oldest bins heal. */
const BAKE_MAX = 320;
const BAKE = new Map<number, Float32Array>();
/** Bumped on every bake change (the pool re-sends the bake only then). */
let BAKE_V = 0;
let BX0 = Infinity;
let BZ0 = Infinity;
let BX1 = -Infinity;
let BZ1 = -Infinity;

function bakeBounds(): void {
  BAKE_V++;
  BX0 = BZ0 = Infinity;
  BX1 = BZ1 = -Infinity;
  for (const k of BAKE.keys()) {
    const i = Math.floor(k / 2097152) - 1048576;
    const j = (k % 2097152) - 1048576;
    BX0 = Math.min(BX0, i * BIN);
    BZ0 = Math.min(BZ0, j * BIN);
    BX1 = Math.max(BX1, (i + 1) * BIN);
    BZ1 = Math.max(BZ1, (j + 1) * BIN);
  }
}

/** Bilinear sample of the bake (m) at an ABSOLUTE point. */
function bakeAt(ax: number, az: number): number {
  if (ax < BX0 || ax > BX1 || az < BZ0 || az > BZ1) return 0;
  const bi = Math.floor(ax / BIN);
  const bj = Math.floor(az / BIN);
  const g = BAKE.get(binKey(bi, bj));
  if (!g) return 0;
  const fx = (ax - bi * BIN) / BAKE_STEP;
  const fz = (az - bj * BIN) / BAKE_STEP;
  let i = Math.floor(fx);
  let j = Math.floor(fz);
  if (i > BAKE_N - 2) i = BAKE_N - 2;
  if (j > BAKE_N - 2) j = BAKE_N - 2;
  const tx = fx - i;
  const tz = fz - j;
  const o = j * BAKE_N + i;
  const a = g[o] + (g[o + 1] - g[o]) * tx;
  const b = g[o + BAKE_N] + (g[o + BAKE_N + 1] - g[o + BAKE_N]) * tx;
  return a + (b - a) * tz;
}

/** Rasterize a modifier into the bake (its delta on flat ground; flatten can't be baked and heals). */
function bake(R: ModRT): void {
  if (R.kind === K_FLATTEN) return;
  const i0 = Math.floor(R.x0 / BIN);
  const i1 = Math.floor(R.x1 / BIN);
  const j0 = Math.floor(R.z0 / BIN);
  const j1 = Math.floor(R.z1 / BIN);
  for (let bj = j0; bj <= j1; bj++) {
    for (let bi = i0; bi <= i1; bi++) {
      const k = binKey(bi, bj);
      let g = BAKE.get(k);
      if (!g) {
        if (BAKE.size >= BAKE_MAX) {
          const first = BAKE.keys().next().value as number; // the oldest bin heals
          BAKE.delete(first);
        }
        g = new Float32Array(BAKE_N * BAKE_N);
        BAKE.set(k, g);
      }
      const ox = bi * BIN;
      const oz = bj * BIN;
      const n0 = Math.max(0, Math.floor((R.x0 - ox) / BAKE_STEP));
      const n1 = Math.min(BAKE_N - 1, Math.ceil((R.x1 - ox) / BAKE_STEP));
      const m0 = Math.max(0, Math.floor((R.z0 - oz) / BAKE_STEP));
      const m1 = Math.min(BAKE_N - 1, Math.ceil((R.z1 - oz) / BAKE_STEP));
      for (let m = m0; m <= m1; m++) for (let n = n0; n <= n1; n++) g[m * BAKE_N + n] += delta(R, ox + n * BAKE_STEP, oz + m * BAKE_STEP, 0);
    }
  }
  bakeBounds();
}

/** The bake as pairs (workers get a copy with a 'mods' message whenever `modsBakeVersion()` changed). */
export function modsBake(): [number, Float32Array][] {
  return [...BAKE.entries()];
}

export function modsBakeVersion(): number {
  return BAKE_V;
}

function runtime(m: TerrainMod, v: number): ModRT {
  const kind = m.kind === 'trench' ? K_TRENCH : m.kind === 'mound' ? K_MOUND : m.kind === 'caldera' ? K_CALDERA : m.kind === 'flatten' ? K_FLATTEN : m.kind === 'slab' ? K_SLAB : K_CRATER;
  const r = Math.max(0.5, Math.abs(m.r) || 1);
  const depth = Number.isFinite(m.depth) ? m.depth : 0;
  const rim = kind === K_MOUND || kind === K_FLATTEN || kind === K_SLAB ? 0 : Math.max(0, m.rim ?? depth * (kind === K_CALDERA ? 0.3 : 0.15));
  let dx = m.dirX ?? 0;
  let dz = m.dirZ ?? 0;
  const l = len2(dx, dz);
  if (l > 1e-9) {
    dx /= l;
    dz /= l;
  } else {
    dx = 0;
    dz = 1;
  }
  const len = kind === K_TRENCH ? Math.max(0, m.len ?? 0) : 0;
  // slab: the wedge runs `len` (default r) along dir from 0.3 r behind the centre
  const sl = kind === K_SLAB ? Math.max(r * 0.5, m.len ?? r) : 0;
  const reach = kind === K_SLAB ? r * 1.4 + sl : r * REACH;
  const ex = m.ax + dx * len;
  const ez = m.az + dz * len;
  return {
    m, v, kind, ax: m.ax, az: m.az, r, depth, rim, dx, dz, len: kind === K_SLAB ? sl : len, level: Number.isFinite(m.level) ? (m.level as number) : 0,
    x0: Math.min(m.ax, ex) - reach, z0: Math.min(m.az, ez) - reach, x1: Math.max(m.ax, ex) + reach, z1: Math.max(m.az, ez) + reach,
  };
}

function rebuildBins(): void {
  BINS.clear();
  SHADED = 0; // T4 hook (E01)
  for (const R of MODS) if (R.kind === K_MOUND && (R.m.shade ?? 0) > 0) SHADED++;
  SLID = 0; // T4 hook (E05)
  for (const R of MODS) if (R.kind === K_MOUND && (R.m.slide ?? 0) > 0) SLID++;
  GLASSED = 0; // T4 hook (B25)
  for (const R of MODS) if (R.kind === K_CRATER && R.m.glass) GLASSED++;
  GX0 = GZ0 = Infinity;
  GX1 = GZ1 = -Infinity;
  for (const R of MODS) {
    GX0 = Math.min(GX0, R.x0);
    GZ0 = Math.min(GZ0, R.z0);
    GX1 = Math.max(GX1, R.x1);
    GZ1 = Math.max(GZ1, R.z1);
    const i0 = Math.floor(R.x0 / BIN);
    const i1 = Math.floor(R.x1 / BIN);
    const j0 = Math.floor(R.z0 / BIN);
    const j1 = Math.floor(R.z1 / BIN);
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        // a long diagonal trench: only the cells its capsule can reach
        if (R.kind === K_TRENCH && segRectDist(R, i * BIN, j * BIN, (i + 1) * BIN, (j + 1) * BIN) > R.r * REACH) continue;
        const k = binKey(i, j);
        let list = BINS.get(k);
        if (!list) BINS.set(k, (list = []));
        list.push(R);
      }
    }
  }
}

/** Conservative distance from a trench's segment to a rectangle (0 if it crosses it). */
function segRectDist(R: ModRT, x0: number, z0: number, x1: number, z1: number): number {
  const cx = (x0 + x1) / 2;
  const cz = (z0 + z1) / 2;
  const hx = (x1 - x0) / 2;
  const hz = (z1 - z0) / 2;
  // distance from the rect centre to the segment, minus the rect's half diagonal
  let t = (cx - R.ax) * R.dx + (cz - R.az) * R.dz;
  t = t < 0 ? 0 : t > R.len ? R.len : t;
  const px = R.ax + R.dx * t - cx;
  const pz = R.az + R.dz * t - cz;
  return Math.max(0, Math.sqrt(px * px + pz * pz) - Math.sqrt(hx * hx + hz * hz));
}

/** Height change (m) one modifier makes at a point whose height is h so far (0 outside its reach). */
function delta(R: ModRT, ax: number, az: number, h: number): number {
  if (R.kind === K_FLATTEN) {
    const px = ax - R.ax;
    const pz = az - R.az;
    const u = Math.sqrt(px * px + pz * pz) / R.r;
    if (u >= 1.4) return 0;
    const w = u <= 0.8 ? 1 : 1 - (u - 0.8) / 0.6;
    return (R.level - h) * w * w * (3 - 2 * w);
  }
  if (R.kind === K_SLAB) {
    const px = ax - R.ax;
    const pz = az - R.az;
    const s = px * R.dx + pz * R.dz; // toward the face
    const t = Math.abs(-px * R.dz + pz * R.dx);
    if (t >= R.r || s < -0.45 * R.r || s > R.len + 0.4 * R.r) return 0;
    const a = Math.min(1, Math.max(0, (s + 0.45 * R.r) / (0.3 * R.r)));
    const b = 1 - Math.min(1, Math.max(0, (t - 0.65 * R.r) / (0.35 * R.r)));
    const c = 1 - Math.min(1, Math.max(0, (s - R.len) / (0.4 * R.r)));
    return -R.depth * a * a * (3 - 2 * a) * b * b * (3 - 2 * b) * c * c * (3 - 2 * c);
  }
  let d: number;
  if (R.kind === K_TRENCH) {
    let t = (ax - R.ax) * R.dx + (az - R.az) * R.dz;
    t = t < 0 ? 0 : t > R.len ? R.len : t;
    const px = ax - (R.ax + R.dx * t);
    const pz = az - (R.az + R.dz * t);
    d = Math.sqrt(px * px + pz * pz);
  } else {
    const px = ax - R.ax;
    const pz = az - R.az;
    d = Math.sqrt(px * px + pz * pz);
  }
  const r = R.r;
  if (d >= r * REACH) return 0;
  const u = d / r;
  if (R.kind === K_MOUND) {
    if (u >= 1) return 0;
    const w = 1 - u * u;
    return R.depth * w * w;
  }
  let out = 0;
  if (R.kind === K_CALDERA) {
    // flat floor to 0.7 r, steep walls to r, a broad rim
    if (u < 1) out -= R.depth * (u < 0.7 ? 1 : 1 - ((u - 0.7) / 0.3) * ((u - 0.7) / 0.3) * (3 - 2 * ((u - 0.7) / 0.3)));
    if (R.rim > 0) {
      const e = (d - r) / (0.45 * r);
      out += R.rim * Math.exp(-e * e);
    }
    return out;
  }
  if (u < 1) out -= R.depth * (1 - u * u);
  if (R.rim > 0) {
    const e = (d - r) / (0.3 * r);
    out += R.rim * Math.exp(-e * e);
  }
  return out;
}

/** The natural height h at ABSOLUTE (ax, az) with every modifier applied (a no-op when none is near). */
export function applyMods(h: number, ax: number, az: number): number {
  if (BAKE.size) h += bakeAt(ax, az);
  if (MODS.length === 0 || ax < GX0 || ax > GX1 || az < GZ0 || az > GZ1) return h;
  const list = BINS.get(binKey(Math.floor(ax / BIN), Math.floor(az / BIN)));
  if (!list) return h;
  for (let k = 0; k < list.length; k++) {
    const R = list[k];
    if (ax < R.x0 || ax > R.x1 || az < R.z0 || az > R.z1) continue;
    h += delta(R, ax, az, h);
  }
  return h;
}

/** W06: 0..~1 freshly disturbed earth at a point (dug or thrown up by craters / trenches / calderas / slabs). */
export function modScar(ax: number, az: number): number {
  if (MODS.length === 0 || ax < GX0 || ax > GX1 || az < GZ0 || az > GZ1) return 0;
  const list = BINS.get(binKey(Math.floor(ax / BIN), Math.floor(az / BIN)));
  if (!list) return 0;
  let s = 0;
  for (let k = 0; k < list.length; k++) {
    const R = list[k];
    if (R.kind === K_FLATTEN || (R.kind === K_MOUND && ((R.m.shade ?? 0) > 0 || (R.m.slide ?? 0) > 0))) continue; // cones / slides have their own look
    if (ax < R.x0 || ax > R.x1 || az < R.z0 || az > R.z1) continue;
    const dl = delta(R, ax, az, 0);
    const a = dl < 0 ? -dl : dl;
    const v = a / (0.6 + 0.08 * R.depth);
    if (v > s) s = v;
  }
  return s > 1 ? 1 : s;
}

// T4 hook (E01): raised volcano cones (mounds with `shade`) wear dark basalt / ash: biome.ts shadeAt blends toward it.
let SHADED = 0;
/** 0..1: how volcanic the ground looks at an ABSOLUTE point (max over shaded mounds; full inside 0.6 r). */
export function modShade(ax: number, az: number): number {
  if (SHADED === 0 || ax < GX0 || ax > GX1 || az < GZ0 || az > GZ1) return 0;
  const list = BINS.get(binKey(Math.floor(ax / BIN), Math.floor(az / BIN)));
  if (!list) return 0;
  let s = 0;
  for (let k = 0; k < list.length; k++) {
    const R = list[k];
    const sh = R.kind === K_MOUND ? (R.m.shade ?? 0) : 0;
    if (sh <= 0) continue;
    const dx = ax - R.ax, dz = az - R.az;
    const u2 = (dx * dx + dz * dz) / (R.r * R.r);
    if (u2 < 1) s = Math.max(s, sh * Math.min(1, (1 - u2) * 1.6));
  }
  return s;
}

// T4 hook (E05): avalanche / landslide deposits (mounds with `slide`): biome.ts blends toward snow / rubble.
let SLID = 0;
/** Signed 0..1 deposit weight at an ABSOLUTE point: > 0 packed snow, < 0 rubble, 0 none (full inside 0.7 r). */
export function modSlide(ax: number, az: number): number {
  if (SLID === 0 || ax < GX0 || ax > GX1 || az < GZ0 || az > GZ1) return 0;
  const list = BINS.get(binKey(Math.floor(ax / BIN), Math.floor(az / BIN)));
  if (!list) return 0;
  let s = 0;
  for (let k = 0; k < list.length; k++) {
    const R = list[k];
    const sl = R.kind === K_MOUND ? (R.m.slide ?? 0) : 0;
    if (sl <= 0) continue;
    const dx = ax - R.ax, dz = az - R.az;
    const u2 = (dx * dx + dz * dz) / (R.r * R.r);
    if (u2 >= 1) continue;
    const w = Math.min(1, (1 - u2) * 2.2);
    if (w > Math.abs(s)) s = sl === 1 ? w : -w;
  }
  return s;
}

// T4 hook (B25): superbolt glass craters (craters with `glass`): biome.ts fuses their bowl into blue glass.
let GLASSED = 0;
/** Normalised distance u = d / r to the nearest glass crater at an ABSOLUTE point (< 1.15 = glass), else 9. */
export function modGlass(ax: number, az: number): number {
  if (GLASSED === 0 || ax < GX0 || ax > GX1 || az < GZ0 || az > GZ1) return 9;
  const list = BINS.get(binKey(Math.floor(ax / BIN), Math.floor(az / BIN)));
  if (!list) return 9;
  let u = 9;
  for (let k = 0; k < list.length; k++) {
    const R = list[k];
    if (R.kind !== K_CRATER || !R.m.glass) continue;
    const dx = ax - R.ax, dz = az - R.az;
    const v = Math.sqrt(dx * dx + dz * dz) / R.r;
    if (v < u) u = v;
  }
  return u;
}

/** Total height change of the modifiers at a point (m; < 0 = dug). */
export function modDelta(ax: number, az: number): number {
  return applyMods(0, ax, az);
}

export function modsVersion(): number {
  return VERSION;
}

export function modsCount(): number {
  return MODS.length;
}

/** The live modifiers (copies of what was added), oldest first. */
export function modsList(): TerrainMod[] {
  return MODS.map((R) => ({ ...R.m }));
}

function tomb(R: ModRT, v: number): void {
  TOMB.push({ x0: R.x0, z0: R.z0, x1: R.x1, z1: R.z1, v });
  if (TOMB.length > 192) {
    // too many to track one by one: everything built before now regenerates once
    TOMB = [];
    REGEN_ALL = v;
  }
}

/** Main thread: add one (ABSOLUTE). Returns the new version. The oldest goes when over MAX_MODS. */
export function addMod(m: TerrainMod): number {
  VERSION++;
  MODS.push(runtime({ ...m }, VERSION));
  while (MODS.length > MAX_MODS) {
    // the oldest settles into the bake (records regenerate once: the bake is an 8 m approximation)
    const old = MODS.shift()!;
    bake(old);
    tomb(old, VERSION);
  }
  rebuildBins();
  return VERSION;
}

/** Main thread: remove every modifier (world restore). Returns the new version. */
export function clearMods(): number {
  if (!MODS.length && !BAKE.size) return VERSION;
  VERSION++;
  for (const R of MODS) tomb(R, VERSION);
  for (const k of BAKE.keys()) {
    const i = Math.floor(k / 2097152) - 1048576;
    const j = (k % 2097152) - 1048576;
    TOMB.push({ x0: i * BIN, z0: j * BIN, x1: (i + 1) * BIN, z1: (j + 1) * BIN, v: VERSION });
  }
  BAKE.clear();
  bakeBounds();
  MODS = [];
  rebuildBins();
  return VERSION;
}

/** Workers: replace the list with the main thread's (a 'mods' message). */
export function setMods(list: readonly TerrainMod[], version: number, bakeBins?: readonly [number, Float32Array][]): void {
  VERSION = version;
  MODS = list.map((m, i) => runtime(m, version - list.length + 1 + i));
  rebuildBins();
  if (bakeBins) {
    BAKE.clear();
    for (const [k, g] of bakeBins) BAKE.set(k, g);
    bakeBounds();
  }
}

/** How many 512 m bins hold settled (baked) scars. */
export function modsBakedBins(): number {
  return BAKE.size;
}

/**
 * Does a record built with modifier version `builtV` (ABSOLUTE rect) need regenerating now? Yes when a modifier added
 * (or removed) after it reaches the rect. `nowV` = the current version (records equal to it are fresh).
 */
export function modsTouch(builtV: number, x0: number, z0: number, x1: number, z1: number): boolean {
  if (builtV >= VERSION) return false;
  if (builtV < REGEN_ALL) return true;
  for (let k = MODS.length - 1; k >= 0; k--) {
    const R = MODS[k];
    if (R.v <= builtV) break; // older ones were already in it (versions increase along the list)
    if (R.x1 < x0 || R.x0 > x1 || R.z1 < z0 || R.z0 > z1) continue;
    if (R.kind === K_TRENCH && segRectDist(R, x0, z0, x1, z1) > R.r * REACH) continue;
    return true;
  }
  for (const T of TOMB) if (T.v > builtV && !(T.x1 < x0 || T.x0 > x1 || T.z1 < z0 || T.z0 > z1)) return true;
  return false;
}

/**
 * T5 hook (FR-0010): does the horizon ring around (cx, cz), built with version `builtV`, miss a change you would see on
 * it: a modifier at least minR m wide and minH m high / deep (or the hole one left) that reaches beyond rIn (nearer land is
 * tiles) and inside rOut?
 */
export function modsTouchRing(builtV: number, cx: number, cz: number, rIn: number, rOut: number, minR: number, minH: number): boolean {
  if (builtV >= VERSION) return false;
  if (builtV < REGEN_ALL) return true;
  const hit = (x0: number, z0: number, x1: number, z1: number): boolean => {
    const nx = Math.max(x0 - cx, 0, cx - x1), nz = Math.max(z0 - cz, 0, cz - z1);
    if (nx * nx + nz * nz > rOut * rOut) return false;
    const fx = Math.max(Math.abs(x0 - cx), Math.abs(x1 - cx)), fz = Math.max(Math.abs(z0 - cz), Math.abs(z1 - cz));
    return fx * fx + fz * fz > rIn * rIn;
  };
  for (let k = MODS.length - 1; k >= 0; k--) {
    const R = MODS[k];
    if (R.v <= builtV) break;
    if (R.r >= minR && (R.kind === K_FLATTEN || Math.abs(R.depth) >= minH) && hit(R.x0, R.z0, R.x1, R.z1)) return true;
  }
  for (const T of TOMB) if (T.v > builtV && Math.min(T.x1 - T.x0, T.z1 - T.z0) >= 2 * minR && hit(T.x0, T.z0, T.x1, T.z1)) return true;
  return false;
}
