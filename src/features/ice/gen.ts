import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { hash32, Rng } from '../../core/rng';
import { BIOMES } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome, weightOf } from '../../terrain/gen/field';
import { coastDistance, newInfo, sampleTerrain } from '../../terrain/gen/height';
import { ICECFG, range } from './config';

/**
 * E06 · pure glacier-front generation (ABSOLUTE coordinates, same seed → same fronts, same cracks).
 *
 * B08 has not landed `iceCliffsInRect()` yet, so E06 finds its own fronts: one candidate per `cell` (4 km) lattice cell,
 * Newton-walked onto the sea shore (W01's signed sea distance), kept where the arctic biome dominates and the sea is
 * open. `raiseAt()` puts a front on the nearest shore of ANY point (god mode: a glacier on the city beach).
 * TODO(E06/B08): when B08 exports `iceCliffsInRect`, read its polylines here instead of the lattice.
 *
 * Front frame (three's Ry(yaw), the D01 part convention): local +x = u along the front, +z = v SEAWARD, y up.
 *   abs = (ax + u·cos yaw + v·sin yaw, az − u·sin yaw + v·cos yaw)
 */

export type EggKind = 'ufo' | 'skeleton' | 'bomber';
export const EGG_KINDS: readonly EggKind[] = ['ufo', 'skeleton', 'bomber'];
export const EGG_NAMES: Record<EggKind, string> = { ufo: 'the frozen saucer', skeleton: 'the frozen colossus', bomber: 'the lost bomber' };

export interface SeracDef {
  /** 0..2 serac rows (0 = the sea face), 3 = the sloping tongue (never calves) */
  row: number;
  col: number;
  u: number;
  w: number;
  /** landward / seaward face (m along the frame's +z) */
  v0: number;
  v1: number;
  y0: number;
  y1: number;
  /** tongue only: top height at the landward face */
  yBack: number;
  seed: number;
}

export interface ShelfDef {
  u0: number;
  u1: number;
  v0: number;
  v1: number;
  y0: number;
  y1: number;
}

export interface FrontDef {
  id: string;
  name: string;
  natural: boolean;
  hash: number;
  ax: number;
  az: number;
  yaw: number;
  level: number;
  H: number;
  L: number;
  cols: number;
  seracs: SeracDef[];
  shelf: ShelfDef | null;
  egg: EggKind | null;
}

export interface CellDef {
  /** polygon (u, v pairs) in the front frame, CCW seen from above or not: consumers don't care */
  poly: number[];
  /** edge k (poly[k] → poly[k+1]) neighbour: cell index, -1 = open sea / side, -2 = the landward edge */
  lab: number[];
  cu: number;
  cv: number;
  area: number;
}

const SEA_LEVEL = (): number => CONFIG.world.waterLevel;
const INFO = newInfo();
const MIX = newBiomeMix();
const cd = (x: number, z: number, seed: number): number => coastDistance(x, z, seed);
export const groundAbs = (x: number, z: number, seed: number): number => sampleTerrain(x, z, INFO, seed);

let ARCTIC = -2;
function arcticIdx(): number {
  if (ARCTIC === -2) {
    ARCTIC = -1;
    for (let k = 0; k < BIOMES.length; k++) if (BIOMES[k].key === 'arctic') ARCTIC = k;
  }
  return ARCTIC;
}
export function arcticWeight(ax: number, az: number, seed = CONFIG.game.seed): number {
  const i = arcticIdx();
  return i < 0 ? 0 : weightOf(sampleBiome(ax, az, seed, MIX), i);
}

export interface ShorePoint {
  x: number;
  z: number;
  /** unit normal out to sea */
  nx: number;
  nz: number;
}

/** Newton walk onto the nearest shore line (seaSigned c = 0). null when the field is flat (no sea in reach). */
export function toShore(x: number, z: number, seed: number, maxStep = 1500, iters = 24, out: ShorePoint = { x: 0, z: 0, nx: 0, nz: 1 }): ShorePoint | null {
  const e = 30;
  for (let k = 0; k < iters; k++) {
    const c = cd(x, z, seed);
    let gx = (cd(x + e, z, seed) - cd(x - e, z, seed)) / (2 * e);
    let gz = (cd(x, z + e, seed) - cd(x, z - e, seed)) / (2 * e);
    const gl = len2(gx, gz);
    if (!(gl > 1e-3)) return null;
    gx /= gl;
    gz /= gl;
    if (Math.abs(c) < 2) {
      out.x = x;
      out.z = z;
      out.nx = -gx;
      out.nz = -gz;
      return out;
    }
    let s = c / gl;
    s = s > maxStep ? maxStep : s < -maxStep ? -maxStep : s;
    x -= gx * s;
    z -= gz * s;
  }
  return null;
}

/** Signed position of the shore along the line base + n·v, v ∈ [−R, R] (bisection). null = no crossing. */
function shoreV(bx: number, bz: number, nx: number, nz: number, seed: number, R = 320): number | null {
  let lo = -R;
  let hi = R;
  const cl = cd(bx + nx * lo, bz + nz * lo, seed);
  const ch = cd(bx + nx * hi, bz + nz * hi, seed);
  if (!(cl > 0 && ch < 0)) return null;
  for (let k = 0; k < 11; k++) {
    const m = (lo + hi) * 0.5;
    if (cd(bx + nx * m, bz + nz * m, seed) > 0) lo = m;
    else hi = m;
  }
  return (lo + hi) * 0.5;
}

const NAME_A = ['Skarn', 'Hvit', 'Frost', 'Kald', 'Nord', 'Bjorn', 'Ulv', 'Tind', 'Storm', 'Vinter', 'Gl\u00e6r', 'Isfal', 'Brim', 'Saga', 'Rime', 'Hel'];
const NAME_B = ['breen', 'jokul', 'fonna', 'skjold', 'vegg', 'kam', 'tunge', 'falk'];
export function frontName(hash: number): string {
  const a = NAME_A[hash % NAME_A.length];
  const b = NAME_B[(hash >>> 8) % NAME_B.length];
  return `${a}${b} Glacier`;
}

export const toAbs = (f: FrontDef, u: number, v: number, out: { x: number; z: number }): { x: number; z: number } => {
  const c = Math.cos(f.yaw);
  const s = Math.sin(f.yaw);
  out.x = f.ax + u * c + v * s;
  out.z = f.az - u * s + v * c;
  return out;
};

// ─────────────────────────────── natural lattice ───────────────────────────────

interface CellSeed {
  i: number;
  j: number;
  x: number;
  z: number;
  nx: number;
  nz: number;
  hash: number;
}
const cellMemo = new Map<number, CellSeed | null>();
let memoSeed = NaN;

/** One lattice cell's front seed (memoized): a shore point in the arctic, or null. ~8–40 sea-field probes cold. */
export function cellSeed(i: number, j: number, seed = CONFIG.game.seed): CellSeed | null {
  if (memoSeed !== seed || cellMemo.size > 4000) {
    cellMemo.clear();
    memoSeed = seed;
  }
  const key = i * 100003 + j;
  const hit = cellMemo.get(key);
  if (hit !== undefined) return hit;
  let res: CellSeed | null = null;
  const C = ICECFG.cell;
  const rng = Rng.from(seed, i, j, 6060);
  const roll = rng.next();
  const cx = (i + 0.2 + 0.6 * rng.next()) * C;
  const cz = (j + 0.2 + 0.6 * rng.next()) * C;
  const B = CONFIG.world;
  const nearHome = Math.abs(cx) < B.airportBounds.maxX - B.airportBounds.minX + 6000 && Math.abs(cz) < 6000;
  if (roll < ICECFG.chance && !nearHome && arcticWeight(cx, cz, seed) >= ICECFG.arcticMin * 0.6) {
    const c0 = cd(cx, cz, seed);
    if (Math.abs(c0) < C * 0.7) {
      const s = toShore(cx, cz, seed, 900, 14);
      if (s && Math.floor(s.x / C) === i && Math.floor(s.z / C) === j && arcticWeight(s.x, s.z, seed) >= ICECFG.arcticMin) {
        // open sea ahead (not a puddle inlet), land behind
        if (cd(s.x + s.nx * 300, s.z + s.nz * 300, seed) < -150 && cd(s.x - s.nx * 200, s.z - s.nz * 200, seed) > 60) {
          res = { i, j, x: s.x, z: s.z, nx: s.nx, nz: s.nz, hash: hash32(seed, i, j, 606) };
        }
      }
    }
  }
  cellMemo.set(key, res);
  return res;
}

export function naturalId(i: number, j: number): string {
  return `gf:${i}:${j}`;
}

// ─────────────────────────────── layout ───────────────────────────────

export interface LayoutOpts {
  id: string;
  natural: boolean;
  x: number;
  z: number;
  nx: number;
  nz: number;
  hash: number;
  seed: number;
  /** raised fronts: force a shelf (true) / none (false) / seeded (undefined) */
  shelf?: boolean;
  egg?: EggKind | null;
}

/** Sliced layout (yields every couple of columns: each is ~25 sea-field probes). */
export function* layoutJob(o: LayoutOpts): Generator<void, FrontDef | null> {
  const cfg = ICECFG;
  const seed = o.seed;
  const rng = Rng.from(seed, o.hash, 6);
  const shelfRoll = rng.next();
  const yaw = Math.atan2(o.nx, o.nz);
  const tx = o.nz;
  const tz = -o.nx;
  const level = SEA_LEVEL();
  const L = range(cfg.length, rng.next());
  const H = range(cfg.height, rng.next());
  const depths = [range(cfg.rowDepth, rng.next()), range(cfg.rowDepth, rng.next()), range(cfg.rowDepth, rng.next())];
  const f: FrontDef = {
    id: o.id, name: frontName(o.hash), natural: o.natural, hash: o.hash, ax: o.x, az: o.z, yaw, level, H, L, cols: 0, seracs: [], shelf: null, egg: null,
  };
  const P = { x: 0, z: 0 };
  const gnd = (u: number, v: number): number => {
    toAbs(f, u, v, P);
    return groundAbs(P.x, P.z, seed);
  };
  let u = -L / 2;
  let col = 0;
  let maxFace = -Infinity;
  while (u < L / 2 - 8) {
    const w = Math.min(range(cfg.colW, rng.next()), L / 2 - u);
    const uc = u + w / 2;
    u += w;
    const vs = shoreV(o.x + tx * uc, o.z + tz * uc, o.nx, o.nz, seed);
    if ((col & 1) === 1) yield;
    if (vs === null || Math.abs(vs) > 240 || w < 10) continue;
    const Hc = H * (0.86 + 0.22 * rng.next());
    let v1 = vs + 5;
    maxFace = Math.max(maxFace, v1);
    let top = 0;
    for (let row = 0; row < 3; row++) {
      const v0 = v1 - depths[row] * (0.9 + 0.2 * rng.next());
      top = level + Hc + row * 3.5 + rng.next() * 4;
      const g = Math.min(gnd(uc, v0), gnd(uc, v1));
      const y0 = Math.min(level - 6, Math.max(level - 42, g - 4));
      f.seracs.push({ row, col, u: uc, w, v0, v1, y0, y1: top, yBack: top, seed: hash32(o.hash, col, row) });
      v1 = v0;
    }
    const Lt = range(cfg.tongue, rng.next());
    const v0 = v1 - Lt;
    const gb = gnd(uc, v0);
    const topF = top + 2;
    const topB = Math.min(topF, Math.max(gb + 1.5, level + 2));
    const y0 = Math.min(level - 6, Math.min(gb, gnd(uc, v1)) - 6);
    f.seracs.push({ row: 3, col, u: uc, w, v0, v1, y0, y1: topF, yBack: topB, seed: hash32(o.hash, col, 3) });
    col++;
  }
  f.cols = col;
  if (col < 4) return null;
  // ── the floating shelf in front (1 in 3, or forced) ──
  const wantShelf = o.shelf ?? shelfRoll < cfg.shelfChance;
  if (wantShelf) {
    const u0 = -0.45 * L;
    const u1 = 0.45 * L;
    const v0 = maxFace + 2;
    const want = range(cfg.shelfLength, rng.next());
    let len = 0;
    for (let d = 100; d <= want; d += 100) {
      let ok = true;
      for (const uu of [u0, 0, u1]) {
        toAbs(f, uu, v0 + d, P);
        if (cd(P.x, P.z, seed) > -40) ok = false;
      }
      if (!ok) break;
      len = d;
      if (((d / 100) | 0) % 6 === 0) yield;
    }
    if (len >= 400 || (o.shelf === true && len >= 200)) {
      const y1 = level + cfg.shelfFreeboard;
      f.shelf = { u0, u1, v0, v1: v0 + len, y0: y1 - cfg.shelfThick, y1 };
      const er = Rng.from(seed, o.hash, 8);
      const roll = er.next();
      const k = er.int(0, EGG_KINDS.length - 1);
      f.egg = o.egg !== undefined ? o.egg : roll < cfg.eggChance ? EGG_KINDS[k] : null;
    }
  }
  return f;
}

export function drain<T>(g: Generator<void, T>): T {
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

// ─────────────────────────────── Voronoi shelf cells ───────────────────────────────

interface V2 {
  x: number;
  z: number;
  lab: number;
}

function clipPoly(poly: V2[], mx: number, mz: number, dx: number, dz: number, lab: number): V2[] {
  // keep (p − m)·d ≤ 0
  const out: V2[] = [];
  const n = poly.length;
  for (let k = 0; k < n; k++) {
    const A = poly[k];
    const B = poly[(k + 1) % n];
    const dA = (A.x - mx) * dx + (A.z - mz) * dz;
    const dB = (B.x - mx) * dx + (B.z - mz) * dz;
    if (dA <= 0) {
      out.push(A);
      if (dB > 0) {
        const t = dA / (dA - dB);
        out.push({ x: A.x + (B.x - A.x) * t, z: A.z + (B.z - A.z) * t, lab });
      }
    } else if (dB <= 0) {
      const t = dA / (dA - dB);
      out.push({ x: A.x + (B.x - A.x) * t, z: A.z + (B.z - A.z) * t, lab: A.lab });
    }
  }
  return out;
}

/** The shelf's pre-fractured cells (deterministic for a seed + count). Sync: ≤ 60 cells × ~25 clips. */
export function shelfCells(f: FrontDef, count: number, seed = CONFIG.game.seed): CellDef[] {
  const s = f.shelf;
  if (!s) return [];
  const W = s.u1 - s.u0;
  const D = s.v1 - s.v0;
  const nu = Math.max(2, Math.round(Math.sqrt((count * W) / D)));
  const nv = Math.max(2, Math.round(count / nu));
  const cw = W / nu;
  const ch = D / nv;
  const rng = Rng.from(seed, f.hash, 7, count);
  const sx: number[] = [];
  const sz: number[] = [];
  for (let b = 0; b < nv; b++) {
    for (let a = 0; a < nu; a++) {
      sx.push(s.u0 + (a + 0.12 + 0.76 * rng.next()) * cw);
      sz.push(s.v0 + (b + 0.12 + 0.76 * rng.next()) * ch);
    }
  }
  const reach = 2.6 * Math.max(cw, ch);
  const rag = Rng.from(seed, f.hash, 9, count);
  const cells: CellDef[] = [];
  const cellSite: number[] = [];
  for (let i = 0; i < sx.length; i++) {
    let poly: V2[] = [
      { x: s.u0, z: s.v0, lab: -2 },
      { x: s.u1, z: s.v0, lab: -1 },
      { x: s.u1, z: s.v1, lab: -1 },
      { x: s.u0, z: s.v1, lab: -1 },
    ];
    for (let j = 0; j < sx.length && poly.length; j++) {
      if (j === i) continue;
      const dx = sx[j] - sx[i];
      const dz = sz[j] - sz[i];
      if (Math.abs(dx) > reach || Math.abs(dz) > reach) continue;
      poly = clipPoly(poly, (sx[i] + sx[j]) * 0.5, (sz[i] + sz[j]) * 0.5, dx, dz, j);
    }
    if (poly.length < 3) continue;
    // a ragged seaward outline: some boundary cells (never the landward row) have already broken away
    let outer = false;
    let back = false;
    for (const p of poly) {
      if (p.lab === -1) outer = true;
      if (p.lab === -2) back = true;
    }
    if (outer && !back && rag.next() < 0.38) continue;
    // centroid + area (shoelace)
    let A = 0;
    let cx = 0;
    let cz = 0;
    for (let k = 0; k < poly.length; k++) {
      const p = poly[k];
      const q = poly[(k + 1) % poly.length];
      const cr = p.x * q.z - q.x * p.z;
      A += cr;
      cx += (p.x + q.x) * cr;
      cz += (p.z + q.z) * cr;
    }
    A *= 0.5;
    if (Math.abs(A) < 50) continue;
    cx /= 6 * A;
    cz /= 6 * A;
    const flat: number[] = [];
    const lab: number[] = [];
    for (const p of poly) {
      flat.push(p.x, p.z);
      lab.push(p.lab);
    }
    cells.push({ poly: flat, lab, cu: cx, cv: cz, area: Math.abs(A) });
    cellSite.push(i);
  }
  // labels are site indices: remap to cell indices (sites whose cell vanished → -1)
  const siteToCell = new Map<number, number>();
  for (let k = 0; k < cellSite.length; k++) siteToCell.set(cellSite[k], k);
  for (const c of cells) for (let k = 0; k < c.lab.length; k++) if (c.lab[k] >= 0) c.lab[k] = siteToCell.get(c.lab[k]) ?? -1;
  return cells;
}
