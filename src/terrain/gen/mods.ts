/**
 * W06 Slice C · runtime terrain modifiers (PURE, worker-safe, ABSOLUTE metres). The ground can be wounded: craters,
 * trenches and mounds cut into the heightfield at runtime (W04 giant landings, `crater` command; D04 craters, E01
 * calderas, E05 landslides, E09 moonfall can call `terrain.addModifier`). Applied at the very end of `sampleTerrain`
 * (outside the city / airport flat zones), so tiles, collider chunks, giants and every main-thread query agree.
 *
 * Profiles (h = the natural height there, u = d / r):
 *  - crater  : h − depth·(1 − u²) inside r, + rim·e^(−((d − r) / 0.3r)²) around it (dirt thrown out);
 *  - trench  : the crater cross-section around a segment (ax, az) → (ax, az) + dir·len (a capsule);
 *  - mound   : h + depth·(1 − u²)² (landslide / debris deposit).
 *
 * The main thread owns the list (`addMod`, `clearMods`); every change bumps the version and is broadcast to the
 * terrain workers (`setMods`). Results carry the version they were built with; `modsTouch` tells a tile / chunk
 * built with an older version whether a newer (or removed) modifier reaches it (→ regenerate). Cap: MAX_MODS (the
 * oldest goes first). Bins (512 m) keep a sample with no modifier near at ~2 compares.
 */

import { len2 } from '../../core/math';
export type TerrainModKind = 'crater' | 'trench' | 'mound';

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

function runtime(m: TerrainMod, v: number): ModRT {
  const kind = m.kind === 'trench' ? K_TRENCH : m.kind === 'mound' ? K_MOUND : K_CRATER;
  const r = Math.max(0.5, Math.abs(m.r) || 1);
  const depth = Number.isFinite(m.depth) ? m.depth : 0;
  const rim = kind === K_MOUND ? 0 : Math.max(0, m.rim ?? depth * 0.15);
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
  const reach = r * REACH;
  const ex = m.ax + dx * len;
  const ez = m.az + dz * len;
  return {
    m, v, kind, ax: m.ax, az: m.az, r, depth, rim, dx, dz, len,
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

/** Height change (m) one modifier makes at a point (0 outside its reach). */
function delta(R: ModRT, ax: number, az: number): number {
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
  if (u < 1) out -= R.depth * (1 - u * u);
  if (R.rim > 0) {
    const e = (d - r) / (0.3 * r);
    out += R.rim * Math.exp(-e * e);
  }
  return out;
}

/** The natural height h at ABSOLUTE (ax, az) with every modifier applied (a no-op when none is near). */
export function applyMods(h: number, ax: number, az: number): number {
  if (MODS.length === 0 || ax < GX0 || ax > GX1 || az < GZ0 || az > GZ1) return h;
  const list = BINS.get(binKey(Math.floor(ax / BIN), Math.floor(az / BIN)));
  if (!list) return h;
  for (let k = 0; k < list.length; k++) {
    const R = list[k];
    if (ax < R.x0 || ax > R.x1 || az < R.z0 || az > R.z1) continue;
    h += delta(R, ax, az);
  }
  return h;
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
  while (MODS.length > MAX_MODS) tomb(MODS.shift()!, VERSION);
  rebuildBins();
  return VERSION;
}

/** Main thread: remove every modifier (world restore). Returns the new version. */
export function clearMods(): number {
  if (!MODS.length) return VERSION;
  VERSION++;
  for (const R of MODS) tomb(R, VERSION);
  MODS = [];
  rebuildBins();
  return VERSION;
}

/** Workers: replace the list with the main thread's (a 'mods' message). */
export function setMods(list: readonly TerrainMod[], version: number): void {
  VERSION = version;
  MODS = list.map((m, i) => runtime(m, version - list.length + 1 + i));
  rebuildBins();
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
