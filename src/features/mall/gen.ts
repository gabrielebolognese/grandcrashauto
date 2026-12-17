import * as L from '../../world/gen/layout';
import { hash32 } from '../../core/rng';

/**
 * T5-N05 · Galleria: PURE mall layouts (no three.js, worker-safe). Everything is in MALL-LOCAL metres: origin = the
 * centre of the building at the ground-floor top, +Z = the long axis (the main doors at ±hz), +X across; the mall
 * stands at ABSOLUTE (ax, ay, az) rotated by three's rotY(yaw): local (x, z) → world (x cos + z sin, −x sin + z cos).
 *
 * Structure: an atrium |x| < aw, |z| < al open through every floor under a glass barrel vault; mezzanine walkways
 * aw ≤ |x| < aw + walk (D03 sections centred on the atrium columns, x = ±aw); shops from aw + walk to the outer wall
 * hx; L1 reaches further into the atrium at both ends (the platform the escalators land on); glass bridges across.
 */

export type MallKind = 'flagship' | 'highway';

export interface Shop {
  f: number;
  /** front centre (on the front line), outward normal of the front (toward the walkway / atrium) */
  cx: number;
  cz: number;
  nx: number;
  nz: number;
  w: number;
  depth: number;
  name: string;
  color: number;
}

/** An entrance (shutter + maybe automatic doors): centre on the wall line, outward normal, width, height. */
export interface Door {
  f: number;
  cx: number;
  cz: number;
  nx: number;
  nz: number;
  w: number;
  h: number;
  kind: 'main' | 'side' | 'ramp';
  /** sliding glass doors (main + side entrances on the ground floor) */
  glass: boolean;
}

/** Escalator pair: foot at (x0..x1, z0) on floor f, rising toward dir·z to floor f + 1. */
export interface Escalator {
  f: number;
  x0: number;
  x1: number;
  z0: number;
  dir: 1 | -1;
}

/** Exterior service ramp along a long wall: x range, profile points (z, y) pairs. */
export interface Ramp {
  side: 1 | -1;
  x0: number;
  x1: number;
  pts: number[];
}

export interface MallLayout {
  id: string;
  name: string;
  kind: MallKind;
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  seed: number;
  floors: number;
  FH: number;
  slab: number;
  hx: number;
  hz: number;
  aw: number;
  al: number;
  walk: number;
  /** L1's atrium hole half length (< al: the escalator platform) */
  hole1: number;
  /** column z positions (both rows, x = ±aw) */
  cols: number[];
  bridges: { f: number; z: number }[];
  bridgeW: number;
  esc: Escalator[];
  ramps: Ramp[];
  shops: Shop[];
  doors: Door[];
  fountain: { z: number; r: number };
  tree: { x: number; z: number } | null;
  carousel: { z: number; r: number } | null;
  /** ground-floor ends: food court (+z end), anchor store (−z end, flagship) */
  foodCourt: boolean;
  anchor: boolean;
  /** barrel vault: crown height above the roof, bays along z */
  vaultH: number;
  bays: number;
  /** lot half extents (mall-local) for the cart corrals */
  lotHX: number;
  lotHZ: number;
  /** Highway malls: the paved lot (mall-local rect, 10 cm under the floor) with its parked cars. */
  lot: { x0: number; x1: number; z0: number; z1: number } | null;
  lotCars: number;
  /** A rect of the lot kept free of parked cars (the parking deck), mall-local centre + half extents. */
  lotHole: { x: number; z: number; hx: number; hz: number } | null;
}

export const ESC_RUN = 6 / Math.tan((30 * Math.PI) / 180); // 10.39 m for one floor at 30°
export const ESC_SLOPE = Math.tan((30 * Math.PI) / 180);

// ─────────────────────────────── names ───────────────────────────────
const SYL_A = ['Lu', 'Ve', 'No', 'Ka', 'Zi', 'Mo', 'Ri', 'Sa', 'Fe', 'Pa', 'Del', 'Or', 'Mi', 'Tes', 'Bo', 'Qui', 'Ama', 'Cel', 'Dor', 'El'];
const SYL_B = ['ra', 'lo', 'mi', 'xa', 'na', 'vo', 'te', 'ssa', 'ri', 'do', 'ne', 'ka', 'lia', 'no', 'ro'];
const SUFFIX = ['', '', '', ' & Co', ' Home', ' Kids', ' Sport', ' Beauty', ' Toys', ' Shoes', ' Tech', ' Café', ' Books', ' Style', ' Gifts', ' Optics'];
const SHOP_COLORS = [0xff7a6b, 0xffb38a, 0x9ee0c8, 0x5cc8d6, 0xb8a6e8, 0xffe39a, 0xf28fb0, 0x7fb6ff, 0xc9e27a, 0xff9f5a];

export function shopName(seed: number, i: number): string {
  const h = hash32(seed, 0x5a09, i);
  const a = SYL_A[h % SYL_A.length];
  const b = SYL_B[(h >>> 8) % SYL_B.length];
  const c = (h >>> 16) % 3 === 0 ? SYL_B[(h >>> 20) % SYL_B.length] : '';
  return a + b + c + SUFFIX[(h >>> 24) % SUFFIX.length];
}

// ─────────────────────────────── builders ───────────────────────────────
interface Dims {
  floors: number;
  hx: number;
  hz: number;
  aw: number;
  al: number;
  walk: number;
  cols: number;
  bays: number;
  ends: boolean;
}

function build(id: string, name: string, kind: MallKind, ax: number, ay: number, az: number, yaw: number, seed: number, d: Dims): MallLayout {
  const FH = 6;
  const { floors, hx, hz, aw, al, walk } = d;
  const front = aw + walk;
  const cols: number[] = [];
  for (let k = 0; k < d.cols; k++) cols.push(-al + (2 * al * k) / (d.cols - 1));
  const shops: Shop[] = [];
  let n = 0;
  const shopW = (al - 4) / 4;
  for (let f = 0; f < floors; f++)
    for (const s of [-1, 1])
      for (const h of [-1, 1])
        for (let i = 0; i < 4; i++) {
          const z = h * (4 + (i + 0.5) * shopW);
          const hh = hash32(seed, 0x5b0b, n);
          shops.push({ f, cx: s * front, cz: z, nx: -s, nz: 0, w: shopW, depth: hx - front, name: shopName(seed, n), color: SHOP_COLORS[hh % SHOP_COLORS.length] });
          n++;
        }
  if (d.ends)
    for (let f = 1; f < floors; f++)
      for (const h of [-1, 1])
        for (let i = 0; i < 4; i++) {
          const x = -32 + 8 + i * 16;
          const hh = hash32(seed, 0x5b0b, n);
          shops.push({ f, cx: x, cz: h * (al + 20), nx: 0, nz: -h, w: 16, depth: hz - (al + 20), name: shopName(seed, n), color: SHOP_COLORS[hh % SHOP_COLORS.length] });
          n++;
        }
  const doors: Door[] = [];
  const bayN = Math.max(2, Math.round((2 * aw) / 6));
  const bw = (2 * aw) / bayN;
  for (const h of [-1, 1])
    for (let i = 0; i < bayN; i++) doors.push({ f: 0, cx: -aw + bw * (i + 0.5), cz: h * hz, nx: 0, nz: h, w: bw, h: 4.6, kind: 'main', glass: true });
  for (const s of [-1, 1]) doors.push({ f: 0, cx: s * hx, cz: 0, nx: s, nz: 0, w: 8, h: 4.6, kind: 'side', glass: true });
  const ramps: Ramp[] = [];
  if (kind === 'flagship') {
    // east (+x) climbs northward (−z), west (−x) climbs southward: L1 at the middle (|z| < 5), L2 at the far corner
    ramps.push({ side: 1, x0: hx, x1: hx + 6.5, pts: [hz - 2, 0, 5, FH, -5, FH, -(hz - 10), 2 * FH, -(hz + 0.5), 2 * FH] });
    ramps.push({ side: -1, x0: -hx - 6.5, x1: -hx, pts: [-(hz - 2), 0, -5, FH, 5, FH, hz - 10, 2 * FH, hz + 0.5, 2 * FH] });
    doors.push({ f: 1, cx: hx, cz: 0, nx: 1, nz: 0, w: 8, h: 5, kind: 'ramp', glass: false });
    doors.push({ f: 1, cx: -hx, cz: 0, nx: -1, nz: 0, w: 8, h: 5, kind: 'ramp', glass: false });
    doors.push({ f: 2, cx: hx, cz: -(hz - 5), nx: 1, nz: 0, w: 8.5, h: 5, kind: 'ramp', glass: false });
    doors.push({ f: 2, cx: -hx, cz: hz - 5, nx: -1, nz: 0, w: 8.5, h: 5, kind: 'ramp', glass: false });
  } else {
    ramps.push({ side: 1, x0: hx, x1: hx + 6.5, pts: [hz + 14, 0, 5, FH, -5, FH] });
    doors.push({ f: 1, cx: hx, cz: 0, nx: 1, nz: 0, w: 8, h: 5, kind: 'ramp', glass: false });
  }
  const hole1 = al - 10;
  const esc: Escalator[] = [];
  const ends = kind === 'flagship' ? [1, -1] : [1];
  for (const h of ends) {
    esc.push({ f: 0, x0: 0.6, x1: 5.4, z0: h * (hole1 - ESC_RUN), dir: h as 1 | -1 });
    if (floors > 2) esc.push({ f: 1, x0: -5.4, x1: -0.6, z0: h * hole1, dir: h as 1 | -1 });
  }
  const bridges = kind === 'flagship' ? [{ f: 1, z: -30 }, { f: 2, z: 30 }] : [{ f: 1, z: -28 }];
  return {
    id, name, kind, ax, ay, az, yaw, seed, floors, FH, slab: 0.5, hx, hz, aw, al, walk, hole1, cols, bridges, bridgeW: 6,
    esc, ramps, shops, doors,
    fountain: { z: 0, r: kind === 'flagship' ? 7 : 5.5 },
    tree: { x: 0, z: -16 },
    carousel: kind === 'flagship' ? { z: 19, r: 6 } : null,
    foodCourt: true, anchor: kind === 'flagship',
    vaultH: kind === 'flagship' ? 10 : 7.5,
    bays: d.bays,
    lotHX: hx + 19, lotHZ: hz + 8,
    lot: null, lotCars: 0, lotHole: null,
  };
}

/** The flagship Galleria on the merged city cells MALL_CELLS (beside Vertigo, its main doors facing the hub). */
export function flagshipLayout(seed: number): MallLayout {
  const c = L.MALL_CELLS;
  const minX = L.X_LINES[c.i0] + L.halfW(L.X_PROF[c.i0]), maxX = L.X_LINES[c.i1 + 1] - L.halfW(L.X_PROF[c.i1 + 1]);
  const minZ = L.Z_LINES[c.j0] + L.halfW(L.Z_PROF[c.j0]), maxZ = L.Z_LINES[c.j1 + 1] - L.halfW(L.Z_PROF[c.j1 + 1]);
  const m = build('galleria', 'Galleria', 'flagship', (minX + maxX) / 2, L.ISLAND_TOP + 0.1, (minZ + maxZ) / 2, 0, hash32(seed, 0x6a11), {
    floors: 3, hx: 42, hz: 90, aw: 12, al: 60, walk: 8, cols: 9, bays: 8, ends: true,
  });
  m.lotHX = (maxX - minX) / 2 - 4;
  m.lotHZ = (maxZ - minZ) / 2 - 4;
  return m;
}

/** A highway mall (two floors, one atrium) at an ABSOLUTE spot. */
export function highwayLayout(id: string, name: string, ax: number, ay: number, az: number, yaw: number, seed: number, tree: boolean, lot: { x0: number; x1: number; z0: number; z1: number }, lotCars: number): MallLayout {
  const m = build(id, name, 'highway', ax, ay, az, yaw, seed, { floors: 2, hx: 34, hz: 64, aw: 9, al: 50, walk: 7, cols: 7, bays: 7, ends: false });
  if (!tree) m.tree = null;
  m.lot = lot;
  m.lotCars = lotCars;
  m.lotHX = Math.max(m.hx + 14, Math.min(-lot.x0, lot.x1) - 3);
  m.lotHZ = Math.max(m.hz + 8, Math.min(-lot.z0, lot.z1) - 3);
  return m;
}

// ─────────────────────────────── queries (mall-local) ───────────────────────────────
/** Half length of the atrium hole on floor f (1..floors; the roof has the vault over |z| < al). */
export function holeHalf(m: MallLayout, f: number): number {
  return f === 1 && m.floors > 2 ? m.hole1 : f === 1 && m.floors === 2 ? m.hole1 : m.al;
}

export function inBuilding(m: MallLayout, x: number, z: number): boolean {
  return Math.abs(x) <= m.hx && Math.abs(z) <= m.hz;
}

/** Walkway zone (D03 sections): column index of the section, or −1. */
export function walkSection(m: MallLayout, x: number, z: number): number {
  const ax = Math.abs(x);
  if (ax < m.aw || ax >= m.aw + m.walk || Math.abs(z) >= m.al) return -1;
  const step = (2 * m.al) / (m.cols.length - 1);
  return Math.max(0, Math.min(m.cols.length - 1, Math.round((z + m.al) / step)));
}

/** z range of walkway section k. */
export function sectionRange(m: MallLayout, k: number): [number, number] {
  const step = (2 * m.al) / (m.cols.length - 1);
  const c = m.cols[k];
  return [Math.max(-m.al, c - step / 2), Math.min(m.al, c + step / 2)];
}

/**
 * Does floor f (1..floors, floors = roof) have a deck at (x, z)? `walkAlive(f, side, k)` = the walkway section is up.
 * Ground (f = 0) is everywhere.
 */
export function deckAt(m: MallLayout, f: number, x: number, z: number, walkAlive: (f: number, side: number, k: number) => boolean): boolean {
  if (f === 0) return true;
  if (!inBuilding(m, x, z)) return false;
  const ax = Math.abs(x), az = Math.abs(z);
  if (f < m.floors) {
    if (ax < m.aw && az < holeHalf(m, f)) {
      for (const b of m.bridges) if (b.f === f && Math.abs(z - b.z) <= m.bridgeW / 2) return true;
      return false;
    }
    const k = walkSection(m, x, z);
    if (k >= 0) return walkAlive(f, x > 0 ? 1 : 0, k);
    return true;
  }
  // roof: the vault over the atrium
  return !(ax < m.aw && az < m.al);
}

/** Surface height of escalator e at (x, z), or NaN. */
export function escalatorY(m: MallLayout, e: Escalator, x: number, z: number): number {
  if (x < e.x0 || x > e.x1) return NaN;
  const t = (z - e.z0) * e.dir;
  if (t < 0 || t > ESC_RUN) return NaN;
  return e.f * m.FH + t * ESC_SLOPE;
}

/** Ramp deck height at z (profile), NaN outside. */
export function rampY(r: Ramp, x: number, z: number): number {
  if (x < r.x0 || x > r.x1) return NaN;
  const p = r.pts;
  for (let i = 0; i + 3 < p.length; i += 2) {
    const z0 = p[i], y0 = p[i + 1], z1 = p[i + 2], y1 = p[i + 3];
    const lo = Math.min(z0, z1), hi = Math.max(z0, z1);
    if (z < lo || z > hi) continue;
    const t = z1 === z0 ? 0 : (z - z0) / (z1 - z0);
    return y0 + (y1 - y0) * t;
  }
  return NaN;
}

/**
 * The walkable surface top at (x, z) at or below y + step (mall-local): ground 0, floors, bridges, escalators, ramps.
 * Used by the analytic props, baubles and shards.
 */
export function surfaceBelow(m: MallLayout, x: number, z: number, y: number, walkAlive: (f: number, side: number, k: number) => boolean, step = 0.4): number {
  let best = inBuilding(m, x, z) ? 0 : -0.1;
  const lim = y + step;
  for (let f = m.floors; f >= 1; f--) {
    const fy = f * m.FH;
    if (fy > lim || fy <= best) continue;
    if (deckAt(m, f, x, z, walkAlive)) {
      best = fy;
      break;
    }
  }
  for (const e of m.esc) {
    const ey = escalatorY(m, e, x, z);
    if (ey === ey && ey <= lim && ey > best) best = ey;
  }
  for (const r of m.ramps) {
    const ry = rampY(r, x, z);
    if (ry === ry && ry <= lim && ry > best) best = ry;
  }
  return best;
}

/** Inside a floor slab (f ≥ 1) at (x, y, z)? (the toppling tree stops on it) */
export function inSlab(m: MallLayout, x: number, y: number, z: number, walkAlive: (f: number, side: number, k: number) => boolean, maxF = m.floors): boolean {
  for (let f = 1; f <= maxF; f++) {
    const top = f * m.FH;
    if (y > top + 0.4 || y < top - m.slab - 0.6) continue;
    if (deckAt(m, f, x, z, walkAlive)) return true;
  }
  return false;
}

/** Vault surface: y of the barrel at x (mall-local), NaN beyond the springing line. */
export function vaultY(m: MallLayout, x: number): number {
  const u = x / m.aw;
  if (u <= -1 || u >= 1) return NaN;
  return m.floors * m.FH + m.vaultH * Math.sqrt(1 - u * u);
}

/** The vault bay of z (0..bays−1), −1 outside. */
export function bayOf(m: MallLayout, z: number): number {
  if (Math.abs(z) >= m.al) return -1;
  return Math.min(m.bays - 1, Math.floor(((z + m.al) / (2 * m.al)) * m.bays));
}

/** World ↔ mall-local (ABSOLUTE or LOCAL alike: pass the matching centre). */
export function toMall(m: MallLayout, cx: number, cz: number, x: number, z: number, out: { x: number; z: number }): { x: number; z: number } {
  const dx = x - cx, dz = z - cz;
  const c = Math.cos(m.yaw), s = Math.sin(m.yaw);
  out.x = dx * c - dz * s;
  out.z = dx * s + dz * c;
  return out;
}
export function fromMall(m: MallLayout, cx: number, cz: number, x: number, z: number, out: { x: number; z: number }): { x: number; z: number } {
  const c = Math.cos(m.yaw), s = Math.sin(m.yaw);
  out.x = cx + x * c + z * s;
  out.z = cz - x * s + z * c;
  return out;
}
