import { CONFIG } from '../../config';
import { biomeIndexOf } from '../biomes/registry';
import { shadeAt } from './biome';
import { CorridorSet } from './carve';
import { CARVE } from './codes';
import { beginGenRect, endGenRect, genRectBiome, lakesInRect, newInfo, sampleTerrain, type Lake } from './height';
import type { TileMesh } from './tile';

/**
 * B22 · the voxel mesher (terrain workers; `buildTile` calls it for tiles whose whole rect is uniformly Voxel lands).
 * Tiles of level ≤ `CONFIG.terrain.voxelMaxLevel` (default 2; the live module sets 1 on low quality) become blocks:
 * columns of 4 m (L0), 8 m (L1), 16 m (L2) sampled at a 4 m column centre (gen/voxel.ts: walls at ABSOLUTE s·k − 1), so
 * every height is a quantised block top. Geometry: greedy-merged top rectangles (same height, colour within a few
 * levels), vertical side quads wherever a neighbour is lower (one per shared edge for the whole drop, merged along
 * runs of equal walls), skirts on the tile edges for LOD seams. Road-corridor columns tilt their tops to the carved
 * corners (smooth ramps through the blocks). The tile must fit TileManager's fixed BatchedMesh slot (the smooth grid's
 * vertex / index counts): over budget → retried with columns twice as wide, then null (the smooth mesher renders the
 * quantised heights). Bevel look: sides 18 % darker with a vertex gradient down the wall (grass side → soil / stone);
 * per-block tone, seams and top-edge bevels come from the ground shader's `voxel` style (ABSOLUTE positions).
 */

const INFO = newInfo();
let VIX = -2;

/** Biome index of Voxel lands (−1 when absent). */
export function voxelBiomeIndex(): number {
  if (VIX === -2) VIX = biomeIndexOf('voxel');
  return VIX;
}

// per-column scratch (grown on demand; workers are single-threaded)
let colH = new Float64Array(0); // 4 corner heights per column: [x0z0, x1z0, x1z1, x0z1]
let colTop = new Float32Array(0); // top rgb
let colWall = new Float32Array(0); // wall rgb
let colSt = new Uint8Array(0); // style, styleW, snow byte
let colOn = new Uint8Array(0);
let colFlat = new Uint8Array(0); // all 4 corners equal
let colUsed = new Uint8Array(0);
let lakeSeen = false;

// output scratch (sized to the slot budget + one quad of slack)
let oPos = new Float32Array(0);
let oCol = new Uint8Array(0);
let oNor = new Int8Array(0);
let oSnow = new Uint8Array(0);
let oSt = new Uint8Array(0);
let oIdx = new Uint16Array(0);
let nv = 0;
let ic = 0;
let maxV = 0;
let maxI = 0;
let over = false;
let minY = 1e9;
let maxY = -1e9;
let cxT = 0;
let czT = 0;

export function buildVoxelTile(level: number, tx: number, tz: number, seed: number): TileMesh | null {
  const maxL = (CONFIG.terrain as { voxelMaxLevel?: number }).voxelMaxLevel ?? 2;
  if (level > maxL) return null;
  if (voxelBiomeIndex() < 0) return null;
  const N = CONFIG.terrain.tileCells;
  const cell = 2 << level;
  const size = N * cell;
  const x0 = tx * size;
  const z0 = tz * size;
  // the slot budget (TileManager reserves the smooth grid's counts per tile)
  const Vg = N + 1;
  maxV = Vg * Vg + 4 * Vg;
  maxI = N * N * 6 + 4 * N * 6;
  if (oPos.length < (maxV + 4) * 3) {
    oPos = new Float32Array((maxV + 4) * 3);
    oCol = new Uint8Array((maxV + 4) * 3);
    oNor = new Int8Array((maxV + 4) * 3);
    oSnow = new Uint8Array((maxV + 4) * 2);
    oSt = new Uint8Array((maxV + 4) * 3);
    oIdx = new Uint16Array(maxI + 6);
  }
  let s = Math.max(4, cell * 2);
  for (let attempt = 0; attempt < 2; attempt++, s *= 2) {
    if (size % s !== 0) return null;
    if (!sampleColumns(level, x0, z0, size, s, seed)) return null;
    if (emit(x0, z0, size, s, cell, N)) {
      const lakes: TileMesh['lakes'] = [];
      if (lakeSeen) {
        const found: Lake[] = [];
        lakesInRect(x0, z0, x0 + size, z0 + size, seed, found);
        for (const L of found) lakes.push({ key: L.key, x: L.x, z: L.z, R: L.R, W: L.W, level: L.level });
      }
      const any = nv > 0;
      return {
        level, tx, tz, cx: cxT, cz: czT, size,
        positions: oPos.slice(0, nv * 3),
        colors: oCol.slice(0, nv * 3),
        normals: oNor.slice(0, nv * 3),
        snow: oSnow.slice(0, nv * 2),
        style: oSt.slice(0, nv * 3),
        index: oIdx.slice(0, ic),
        indexCount: ic,
        minY: any ? minY : 0,
        maxY: any ? maxY : 0,
        lakes,
      };
    }
  }
  return null;
}

// ─────────────────────────────── columns ───────────────────────────────

let C = 0;
let k0x = 0;
let k0z = 0;
let S = 4;
let X0 = 0;
let Z0 = 0;
let SIZE = 0;
const xl = (i: number) => Math.max(X0, S * (k0x + i) - 1);
const xr = (i: number) => Math.min(X0 + SIZE, S * (k0x + i) + S - 1);
const zl = (j: number) => Math.max(Z0, S * (k0z + j) - 1);
const zr = (j: number) => Math.min(Z0 + SIZE, S * (k0z + j) + S - 1);

/** Samples every column (one sampleTerrain at its 4 m column centre). False: the rect isn't uniformly voxel. */
function sampleColumns(level: number, x0: number, z0: number, size: number, s: number, seed: number): boolean {
  beginGenRect(x0 - s - 2, z0 - s - 2, x0 + size + s + 2, z0 + size + s + 2, seed);
  if (genRectBiome() !== VIX) {
    endGenRect();
    return false;
  }
  S = s;
  X0 = x0;
  Z0 = z0;
  SIZE = size;
  cxT = x0 + size / 2;
  czT = z0 + size / 2;
  C = size / s + 1;
  k0x = x0 / s;
  k0z = z0 / s;
  const nC = C * C;
  if (colH.length < nC * 4) {
    colH = new Float64Array(nC * 4);
    colTop = new Float32Array(nC * 3);
    colWall = new Float32Array(nC * 3);
    colSt = new Uint8Array(nC * 3);
    colOn = new Uint8Array(nC);
    colFlat = new Uint8Array(nC);
    colUsed = new Uint8Array(nC);
  }
  const corr = level <= CONFIG.terrain.carveMaxLevel ? CorridorSet.forRect(x0 - 2, z0 - 2, x0 + size + 2, z0 + size + 2) : null;
  lakeSeen = false;
  for (let j = 0; j < C; j++) {
    for (let i = 0; i < C; i++) {
      const c = j * C + i;
      const ax = s * (k0x + i) + 1;
      const az = s * (k0z + j) + 1;
      const h = sampleTerrain(ax, az, INFO, seed);
      let ck: number = CARVE.none;
      const hb = c * 4;
      colH[hb] = colH[hb + 1] = colH[hb + 2] = colH[hb + 3] = h;
      colFlat[c] = 1;
      if (corr && !corr.empty && INFO.flat >= 0) {
        const xa = xl(i);
        const xb = xr(i);
        const za = zl(j);
        const zb = zr(j);
        let any = false;
        const h0 = corr.carve(h, xa, za);
        any ||= corr.kind !== CARVE.none;
        const h1 = corr.carve(h, xb, za);
        any ||= corr.kind !== CARVE.none;
        const h2 = corr.carve(h, xb, zb);
        any ||= corr.kind !== CARVE.none;
        const h3 = corr.carve(h, xa, zb);
        any ||= corr.kind !== CARVE.none;
        corr.carve(h, ax, az);
        if (corr.kind !== CARVE.none) ck = corr.kind;
        if (any || ck !== CARVE.none) {
          colH[hb] = h0;
          colH[hb + 1] = h1;
          colH[hb + 2] = h2;
          colH[hb + 3] = h3;
          colFlat[c] = 0;
          if (ck === CARVE.none) ck = CARVE.fill;
        }
      }
      colOn[c] = INFO.flat >= 0 && Math.max(colH[hb], colH[hb + 1], colH[hb + 2], colH[hb + 3]) > -3.2 ? 1 : 0;
      if (INFO.lake === INFO.lake) lakeSeen = true;
      INFO.h = h;
      const top = shadeAt(ax, az, INFO, 1, ck, s, 0.5, seed);
      colTop[c * 3] = top.r;
      colTop[c * 3 + 1] = top.g;
      colTop[c * 3 + 2] = top.b;
      colSt[c * 3] = top.style;
      colSt[c * 3 + 1] = Math.round(top.styleW * 255);
      colSt[c * 3 + 2] = top.snow;
      const wall = shadeAt(ax, az, INFO, 0.25, ck, s, 0.5, seed);
      colWall[c * 3] = wall.r;
      colWall[c * 3 + 1] = wall.g;
      colWall[c * 3 + 2] = wall.b;
    }
  }
  endGenRect();
  return true;
}

// ─────────────────────────────── geometry ───────────────────────────────

function V(x: number, y: number, z: number, r: number, g: number, b: number, nx: number, ny: number, nz: number, flat: number, c: number): void {
  if (nv >= maxV) {
    over = true;
    return;
  }
  const o = nv * 3;
  oPos[o] = x - cxT;
  oPos[o + 1] = y;
  oPos[o + 2] = z - czT;
  oCol[o] = r < 0 ? 0 : r > 255 ? 255 : r;
  oCol[o + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
  oCol[o + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
  oNor[o] = nx;
  oNor[o + 1] = ny;
  oNor[o + 2] = nz;
  oSnow[nv * 2] = flat;
  oSnow[nv * 2 + 1] = (c * 37) & 255;
  oSt[o] = colSt[c * 3];
  oSt[o + 1] = colSt[c * 3 + 1];
  oSt[o + 2] = colSt[c * 3 + 2];
  if (y < minY) minY = y;
  if (y > maxY) maxY = y;
  nv++;
}
/** Closes the quad of the last 4 vertices (a b c d counter-clockwise seen from the front). */
function Q(): void {
  if (over || ic + 6 > maxI) {
    over = true;
    return;
  }
  const a = nv - 4;
  oIdx[ic++] = a;
  oIdx[ic++] = a + 1;
  oIdx[ic++] = a + 2;
  oIdx[ic++] = a;
  oIdx[ic++] = a + 2;
  oIdx[ic++] = a + 3;
}

/** Wall colours of a higher column `hc` (top edge: lerp(top, wall, .25) × 0.82; bottom down toward the wall colour). */
let wr0 = 0, wg0 = 0, wb0 = 0, wr1 = 0, wg1 = 0, wb1 = 0;
function wallCols(hc: number, drop: number): void {
  const o = hc * 3;
  const t = colTop;
  const w = colWall;
  wr0 = (t[o] + (w[o] - t[o]) * 0.25) * 0.82;
  wg0 = (t[o + 1] + (w[o + 1] - t[o + 1]) * 0.25) * 0.82;
  wb0 = (t[o + 2] + (w[o + 2] - t[o + 2]) * 0.25) * 0.82;
  const k = drop >= 8 ? 1 : drop / 8;
  wr1 = (t[o] + (w[o] - t[o]) * k) * 0.75;
  wg1 = (t[o + 1] + (w[o + 1] - t[o + 1]) * k) * 0.75;
  wb1 = (t[o + 2] + (w[o + 2] - t[o + 2]) * k) * 0.75;
}

const near = (a: number, b: number) => (a > b ? a - b : b - a) < 0.01;
/** Two flat columns can share a merged top. */
function sameTop(a: number, b: number): boolean {
  if (!colOn[b] || !colFlat[b] || colUsed[b]) return false;
  if (!near(colH[a * 4], colH[b * 4])) return false;
  const oa = a * 3;
  const ob = b * 3;
  if (colSt[oa] !== colSt[ob] || colSt[oa + 1] !== colSt[ob + 1]) return false;
  const d = 7;
  return Math.abs(colTop[oa] - colTop[ob]) < d && Math.abs(colTop[oa + 1] - colTop[ob + 1]) < d && Math.abs(colTop[oa + 2] - colTop[ob + 2]) < d;
}

// one wall segment (along a column edge) waiting to be merged with the next one on the same line
let pend = false;
let pAxis = 0; // 0: wall at x = const (runs along z), 1: wall at z = const (runs along x)
let pPos = 0;
let pA = 0; // start along the run
let pB = 0; // end along the run
let pHi = 0;
let pLo = 0;
let pFace = 0; // +1 / −1 along the wall's normal axis
let pCol = 0;
function flushWall(): void {
  if (!pend) return;
  pend = false;
  wallCols(pCol, pHi - pLo);
  quadWall(pAxis, pPos, pA, pB, pHi, pHi, pLo, pLo, pFace, pCol);
}
/** A vertical quad on the line `pos` from a to b along the run (heights per end), facing ±the normal axis. */
function quadWall(axis: number, pos: number, a: number, b: number, hiA: number, hiB: number, loA: number, loB: number, face: number, c: number): void {
  if (axis === 0) {
    // x = pos, from z = a to z = b
    if (face < 0) {
      V(pos, loA, a, wr1, wg1, wb1, -127, 0, 0, 0, c);
      V(pos, loB, b, wr1, wg1, wb1, -127, 0, 0, 0, c);
      V(pos, hiB, b, wr0, wg0, wb0, -127, 0, 0, 0, c);
      V(pos, hiA, a, wr0, wg0, wb0, -127, 0, 0, 0, c);
    } else {
      V(pos, loA, a, wr1, wg1, wb1, 127, 0, 0, 0, c);
      V(pos, hiA, a, wr0, wg0, wb0, 127, 0, 0, 0, c);
      V(pos, hiB, b, wr0, wg0, wb0, 127, 0, 0, 0, c);
      V(pos, loB, b, wr1, wg1, wb1, 127, 0, 0, 0, c);
    }
  } else {
    // z = pos, from x = a to x = b
    if (face < 0) {
      V(a, loA, pos, wr1, wg1, wb1, 0, 0, -127, 0, c);
      V(a, hiA, pos, wr0, wg0, wb0, 0, 0, -127, 0, c);
      V(b, hiB, pos, wr0, wg0, wb0, 0, 0, -127, 0, c);
      V(b, loB, pos, wr1, wg1, wb1, 0, 0, -127, 0, c);
    } else {
      V(a, loA, pos, wr1, wg1, wb1, 0, 0, 127, 0, c);
      V(b, loB, pos, wr1, wg1, wb1, 0, 0, 127, 0, c);
      V(b, hiB, pos, wr0, wg0, wb0, 0, 0, 127, 0, c);
      V(a, hiA, pos, wr0, wg0, wb0, 0, 0, 127, 0, c);
    }
  }
  Q();
}
/**
 * The wall between column `me` and its neighbour `nb` on the line `pos` (from a to b along the run): heights of my
 * edge (mA, mB) and the neighbour's (nA, nB); `faceIfMine` = the normal sign when I am the higher one. Flat walls are
 * merged with the pending one when they continue it exactly.
 */
function wall(axis: number, pos: number, a: number, b: number, me: number, nb: number, mA: number, mB: number, nA: number, nB: number, faceIfMine: number): void {
  if (near(mA, nA) && near(mB, nB)) {
    flushWall();
    return;
  }
  const mine = mA + mB >= nA + nB;
  const hc = mine ? me : nb;
  if (!colOn[hc]) {
    flushWall();
    return;
  }
  const face = mine ? faceIfMine : -faceIfMine;
  const hiA = Math.max(mA, nA);
  const loA = Math.min(mA, nA);
  const hiB = Math.max(mB, nB);
  const loB = Math.min(mB, nB);
  if (near(hiA, hiB) && near(loA, loB)) {
    // flat: extend the pending run when it continues
    if (pend && pAxis === axis && near(pPos, pos) && near(pB, a) && pFace === face && near(pHi, hiA) && near(pLo, loA) && Math.abs(colTop[pCol * 3 + 1] - colTop[hc * 3 + 1]) < 7) {
      pB = b;
      return;
    }
    flushWall();
    pend = true;
    pAxis = axis;
    pPos = pos;
    pA = a;
    pB = b;
    pHi = hiA;
    pLo = loA;
    pFace = face;
    pCol = hc;
    return;
  }
  flushWall();
  wallCols(hc, Math.max(hiA - loA, hiB - loB));
  quadWall(axis, pos, a, b, hiA, hiB, loA, loB, face, hc);
}

function emit(x0: number, z0: number, size: number, s: number, cell: number, N: number): boolean {
  nv = 0;
  ic = 0;
  over = false;
  minY = 1e9;
  maxY = -1e9;
  pend = false;
  const nC = C * C;
  colUsed.fill(0, 0, nC);

  // ── tops: greedy rectangles of equal flat columns; tilted road columns one by one ──
  for (let j = 0; j < C && !over; j++) {
    for (let i = 0; i < C; i++) {
      const c = j * C + i;
      if (colUsed[c] || !colOn[c]) continue;
      if (!colFlat[c]) {
        colUsed[c] = 1;
        const hb = c * 4;
        const r = colTop[c * 3];
        const g = colTop[c * 3 + 1];
        const b = colTop[c * 3 + 2];
        V(xl(i), colH[hb], zl(j), r, g, b, 0, 127, 0, 255, c);
        V(xl(i), colH[hb + 3], zr(j), r, g, b, 0, 127, 0, 255, c);
        V(xr(i), colH[hb + 2], zr(j), r, g, b, 0, 127, 0, 255, c);
        V(xr(i), colH[hb + 1], zl(j), r, g, b, 0, 127, 0, 255, c);
        Q();
        continue;
      }
      let w = 1;
      while (i + w < C && sameTop(c, c + w)) w++;
      let d = 1;
      grow: while (j + d < C) {
        const row = (j + d) * C + i;
        for (let k = 0; k < w; k++) if (!sameTop(c, row + k)) break grow;
        d++;
      }
      for (let dd = 0; dd < d; dd++) colUsed.fill(1, (j + dd) * C + i, (j + dd) * C + i + w);
      const h = colH[c * 4];
      const c1 = c + w - 1;
      const c2 = (j + d - 1) * C + i + w - 1;
      const c3 = (j + d - 1) * C + i;
      const xa = xl(i);
      const xb = xr(i + w - 1);
      const za = zl(j);
      const zb = zr(j + d - 1);
      V(xa, h, za, colTop[c * 3], colTop[c * 3 + 1], colTop[c * 3 + 2], 0, 127, 0, 255, c);
      V(xa, h, zb, colTop[c3 * 3], colTop[c3 * 3 + 1], colTop[c3 * 3 + 2], 0, 127, 0, 255, c);
      V(xb, h, zb, colTop[c2 * 3], colTop[c2 * 3 + 1], colTop[c2 * 3 + 2], 0, 127, 0, 255, c);
      V(xb, h, za, colTop[c1 * 3], colTop[c1 * 3 + 1], colTop[c1 * 3 + 2], 0, 127, 0, 255, c);
      Q();
    }
  }
  if (over) return false;

  // ── walls at x = xl(i) between column i − 1 and i, run along z (rows j) ──
  for (let i = 1; i < C && !over; i++) {
    const x = xl(i);
    for (let j = 0; j < C; j++) {
      const c = j * C + i;
      const n = c - 1;
      // mine: corners 0 (za) / 3 (zb); neighbour's: 1 / 2. I am the higher → face −x
      wall(0, x, zl(j), zr(j), c, n, colH[c * 4], colH[c * 4 + 3], colH[n * 4 + 1], colH[n * 4 + 2], -1);
    }
    flushWall();
  }
  // ── walls at z = zl(j) between row j − 1 and j, run along x ──
  for (let j = 1; j < C && !over; j++) {
    const z = zl(j);
    for (let i = 0; i < C; i++) {
      const c = j * C + i;
      const n = c - C;
      // mine: corners 0 (xa) / 1 (xb); neighbour's: 3 / 2. I am the higher → face −z
      wall(1, z, xl(i), xr(i), c, n, colH[c * 4], colH[c * 4 + 1], colH[n * 4 + 3], colH[n * 4 + 2], -1);
    }
    flushWall();
  }
  if (over) return false;

  // ── skirts on the tile edges (hide cracks against coarser / smooth neighbours) ──
  const span = maxY > minY ? maxY - minY : 0;
  const skirt = cell * 1.6 + 6 + (0.25 * span) / N;
  for (let k = 0; k < C && !over; k++) {
    let c = k * C; // west, x = x0, corners 0 / 3, faces −x
    if (colOn[c]) {
      wallCols(c, 8);
      quadWall(0, x0, zl(k), zr(k), colH[c * 4], colH[c * 4 + 3], colH[c * 4] - skirt, colH[c * 4 + 3] - skirt, -1, c);
    }
    c = k * C + C - 1; // east, x = x0 + size, corners 1 / 2, faces +x
    if (colOn[c]) {
      wallCols(c, 8);
      quadWall(0, x0 + size, zl(k), zr(k), colH[c * 4 + 1], colH[c * 4 + 2], colH[c * 4 + 1] - skirt, colH[c * 4 + 2] - skirt, 1, c);
    }
    c = k; // north, z = z0, corners 0 / 1, faces −z
    if (colOn[c]) {
      wallCols(c, 8);
      quadWall(1, z0, xl(k), xr(k), colH[c * 4], colH[c * 4 + 1], colH[c * 4] - skirt, colH[c * 4 + 1] - skirt, -1, c);
    }
    c = (C - 1) * C + k; // south, z = z0 + size, corners 3 / 2, faces +z
    if (colOn[c]) {
      wallCols(c, 8);
      quadWall(1, z0 + size, xl(k), xr(k), colH[c * 4 + 3], colH[c * 4 + 2], colH[c * 4 + 3] - skirt, colH[c * 4 + 2] - skirt, 1, c);
    }
  }
  void s;
  return !over;
}
