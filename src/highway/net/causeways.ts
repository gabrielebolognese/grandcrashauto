import { CONFIG } from '../../config';
import { hash32 } from '../../core/rng';
import { len2 } from '../../core/math';
import { seaC } from '../../terrain/gen/geo';
import { islandAtCell, type Island } from '../../terrain/gen/islands';
import { insideAirportPad } from '../../features/airports/gen';
import { H, checkSeed, dryLand, onSeedChange } from './terrainSample';
import { chordWater, nearHome, type EdgeDesc, type EdgeEnd, type EdgeRef, type MNode } from './lattice';
import { registerSpurSource, type SpurGate, type SpurSource } from './spurs';

/**
 * ASK-T3 (O02 × R01 × S08) · Island causeways (PURE, worker-safe, ABSOLUTE coordinates).
 *
 * An O02 island whose land lies within `CONFIG.highway.causeway.maxGap` (1.5 km) of the mainland shore rolls
 * `chance` (0.3, seeded per island): when it wins, a straight two-lane causeway crosses the gap. Shore point: march
 * from the island centre (archipelago: the islet nearest the mainland) along W01's signed sea distance (`seaC`)
 * until it turns to land; the mainland bridgehead M sits behind it on dry land, the island end I a little inland of
 * the island's own shore (natural terrain `H`, islands included). The deck runs LOW (`deck` m over the water on a
 * trestle of piers, route.ts) with a raised humpback navigation arch over the middle (`hump` m, boats pass under it).
 *  - Edge `g:cw.<island key>.i>g:cw.<island key>.m` (class spur, forced, `EdgeRef.causeway`, `vista` = island
 *    centre): the island end is a turning circle with telescopes and a "VIEWPOINT · <island>" board (chunkBuild).
 *  - The mainland end M is a SPUR GATE (registerSpurSource): spurs.ts joins it to the nearest junction in front.
 *  - S08 makes every bridge row breakable (bridgePlan): blow the trestle and the island is cut off again.
 * Main thread: the streamer asks its network worker for island cells (`kind 'causeways'`, src/highway/netWorker.ts)
 * and primes them here; `known` queries never compute.
 */

export interface Causeway {
  /** island cell key '<ci>_<cj>' */
  id: string;
  name: string;
  island: string;
  /** island centre (ABSOLUTE) */
  cx: number;
  cz: number;
  /** island end I and mainland end M (ABSOLUTE, road height), unit direction I → M */
  ix: number;
  iz: number;
  iy: number;
  mx: number;
  mz: number;
  my: number;
  dx: number;
  dz: number;
  /** m of open water between the island shore and the mainland shore */
  gap: number;
  /** m of sea along the chord (W01: island land counts as sea there) */
  water: number;
  type: string;
}

/** O02's island cell (m): one causeway at most per island cell. */
export const causewayCellSize = (): number => CONFIG.terrain.islands.cell;

// ───────────────────────────── caches (per island cell) ─────────────────────────────
const cells = new Map<number, Causeway | null>();
const byId = new Map<string, Causeway>();
onSeedChange(() => {
  cells.clear();
  byId.clear();
});
const ck = (i: number, j: number) => i * 100003 + j;

function remember(i: number, j: number, c: Causeway | null): Causeway | null {
  cells.set(ck(i, j), c);
  if (c) byId.set(c.id, c);
  if (cells.size > 4000) {
    let n = cells.size - 3000;
    for (const k of cells.keys()) {
      cells.delete(k);
      if (--n <= 0) break;
    }
  }
  if (byId.size > 2000) {
    let n = byId.size - 1500;
    for (const k of byId.keys()) {
      byId.delete(k);
      if (--n <= 0) break;
    }
  }
  return c;
}

const cfg = () => CONFIG.highway.causeway;

/** Unit direction of increasing `seaC` (toward the mainland) at (x, z), or null on a flat field. */
function landward(x: number, z: number): { x: number; z: number } | null {
  const h = 60;
  const gx = seaC(x + h, z) - seaC(x - h, z), gz = seaC(x, z + h) - seaC(x, z - h);
  const l = len2(gx, gz);
  return l > 1e-6 ? { x: gx / l, z: gz / l } : null;
}

/** One island target point → its causeway geometry (null when the gap is too wide or a bridgehead finds no ground). */
function tryTarget(I: Island, tx: number, tz: number): Causeway | null {
  const C = cfg();
  const c0 = seaC(tx, tz);
  if (c0 >= 0 || -c0 > C.maxGap + Math.min(2500, I.R * Math.max(1, I.elong)) + 600) return null; // (land) / far offshore
  // march toward the mainland: the gradient of the signed distance, re-aimed every 400 m
  let x = tx, z = tz;
  let u = landward(x, z);
  if (!u) return null;
  let S: { x: number; z: number } | null = null;
  for (let k = 0, t = 0; k < 120; k++) {
    if (k % 8 === 7) u = landward(x, z) ?? u;
    const c = seaC(x, z);
    if (c >= 0) {
      S = { x, z };
      break;
    }
    const step = Math.max(25, Math.min(200, -c * 0.6));
    x += u.x * step;
    z += u.z * step;
    t += step;
    if (t > C.maxGap + 4500) return null;
  }
  if (!S) return null;
  // island shore E: walk from S back toward the target until island land (natural height)
  const L = len2(tx - S.x, tz - S.z);
  if (L < 50) return null;
  const vx = (tx - S.x) / L, vz = (tz - S.z) / L; // mainland → island
  // (where the mainland ends along v, then ≥ 100 m of sea before island land counts: not the beach shelf)
  let s0 = 0;
  while (s0 < L && seaC(S.x + vx * s0, S.z + vz * s0) >= 0) s0 += 10;
  let e = -1;
  for (let s = s0 + 100; s <= L; s += 20) {
    if (H(S.x + vx * s, S.z + vz * s) >= 1.2) {
      e = s;
      break;
    }
  }
  if (e < 0) return null;
  const gap = e - s0;
  if (gap > C.maxGap || gap < 120) return null;
  // island end: a little inland (out of an airport pad, on ground)
  let Iend: { x: number; z: number; y: number } | null = null;
  for (const inl of [45, 30, 70, 20, 100]) {
    const s = Math.min(L, e + inl);
    const px = S.x + vx * s, pz = S.z + vz * s;
    const h = H(px, pz);
    if (h < 1 || insideAirportPad(px, pz, 40)) continue;
    Iend = { x: px, z: pz, y: Math.max(1.6, h) };
    break;
  }
  if (!Iend) return null;
  // mainland end: behind the shore on dry, buildable land
  let M: { x: number; z: number; y: number } | null = null;
  for (let k = 0; k < 8; k++) {
    const back = 70 + 70 * k;
    const px = S.x - vx * back, pz = S.z - vz * back;
    if (nearHome(px, pz, 300) || !dryLand(px, pz, 50)) continue;
    const h = H(px, pz);
    if (h < 2 || insideAirportPad(px, pz, 120)) continue;
    M = { x: px, z: pz, y: Math.max(3, h) };
    break;
  }
  if (!M) return null;
  const id = I.key;
  const water = chordWater(`cw>${id}`, Iend, M);
  if (water > C.maxGap + 450) return null; // the chord wanders over a bay
  const D = len2(M.x - Iend.x, M.z - Iend.z) || 1;
  return {
    id, name: `${I.name} Causeway`, island: I.name, cx: I.ax, cz: I.az, ix: Iend.x, iz: Iend.z, iy: Iend.y, mx: M.x, mz: M.z, my: M.y,
    dx: (M.x - Iend.x) / D, dz: (M.z - Iend.z) / D, gap, water, type: I.type,
  };
}

/** One island → its causeway (seeded chance, nearest target to the mainland), or null. */
function causewayOf(I: Island): Causeway | null {
  const C = cfg();
  if (I.home) return null; // the home volcano stays a boat / plane trip (E01's showpiece)
  const roll = (hash32(CONFIG.game.seed, 0xca05e, Math.round(I.ax), Math.round(I.az)) >>> 0) / 4294967296;
  if (roll >= C.chance) return null;
  const targets: [number, number][] = [];
  if (I.islets && I.islets.length >= 4) {
    // archipelago: the islet nearest the mainland (largest signed distance = closest to shore) first
    const list: { x: number; z: number; c: number }[] = [];
    for (let k = 0; k + 3 < I.islets.length; k += 4) list.push({ x: I.islets[k], z: I.islets[k + 1], c: seaC(I.islets[k], I.islets[k + 1]) });
    list.sort((a, b) => b.c - a.c);
    for (const q of list.slice(0, 2)) targets.push([q.x, q.z]);
  } else targets.push([I.ax, I.az]);
  for (const [x, z] of targets) {
    const c = tryTarget(I, x, z);
    if (c) return c;
  }
  return null;
}

/** Compute one island cell (workers, and the main thread's fallback / commands). */
export function causewayCellCompute(i: number, j: number): Causeway | null {
  checkSeed();
  const k = ck(i, j);
  const hit = cells.get(k);
  if (hit !== undefined) return hit;
  if (!cfg()?.on || !CONFIG.terrain.islands.on) return remember(i, j, null);
  const I = islandAtCell(i, j, CONFIG.game.seed);
  return remember(i, j, I ? causewayOf(I) : null);
}

/** Main thread: a result from the network worker (same pure code + seed + config snapshot). */
export function primeCausewayCell(i: number, j: number, c: Causeway | null, seed: number): void {
  if (seed !== CONFIG.game.seed) return;
  checkSeed();
  remember(i, j, c);
}

/** Cell (i, j) known on this thread (main: primed by the worker). */
export function causewayCellKnown(i: number, j: number): boolean {
  return cells.has(ck(i, j));
}

/** Causeway of a cell: computed (or cached); `known` → only cached, undefined when not known yet. */
function causewayCell(i: number, j: number, known: boolean): Causeway | null | undefined {
  checkSeed();
  const hit = cells.get(ck(i, j));
  if (hit !== undefined || known) return hit;
  return causewayCellCompute(i, j);
}

/** Island cells whose causeway may touch an ABSOLUTE rectangle (an island centre lies ≤ ~4 km from its ends). */
function cellRange(minX: number, minZ: number, maxX: number, maxZ: number): { i0: number; i1: number; j0: number; j1: number } {
  const cell = causewayCellSize();
  const reach = cfg().maxGap + 3800; // centre → mainland end ≤ shore offset (≤ 2.5 km + 600) + gap + 560 m back
  return {
    i0: Math.floor((minX - reach) / cell),
    i1: Math.floor((maxX + reach) / cell),
    j0: Math.floor((minZ - reach) / cell),
    j1: Math.floor((maxZ + reach) / cell),
  };
}

/** Every causeway near an ABSOLUTE point (`compute`: also compute unknown cells — commands, behind a fade), nearest first. */
export function causewaysNear(x: number, z: number, r: number, compute = false): Causeway[] {
  const g = cellRange(x - r, z - r, x + r, z + r);
  const out: Causeway[] = [];
  for (let j = g.j0; j <= g.j1; j++)
    for (let i = g.i0; i <= g.i1; i++) {
      const c = causewayCell(i, j, !compute);
      if (c && len2(c.mx - x, c.mz - z) <= r) out.push(c);
    }
  out.sort((a, b) => len2(a.mx - x, a.mz - z) - len2(b.mx - x, b.mz - z));
  return out;
}

/** A causeway by island key (cached on this thread). */
export function causewayById(id: string): Causeway | null {
  return byId.get(id) ?? null;
}

// ───────────────────────────── network ─────────────────────────────
const nodeKey = (id: string, end: 'i' | 'm') => `g:cw.${id}.${end}`;

/** The causeway edge: island end I (a, the viewpoint turning circle) → mainland end M (b, a spur gate). */
export function causewayRef(c: Causeway): EdgeRef {
  const a = nodeKey(c.id, 'i'), b = nodeKey(c.id, 'm');
  return {
    key: `${a}>${b}`, a, b, cls: 'spur', forced: true, coastal: null, sea: false, h: 0, water: c.water,
    vista: { x: c.cx, z: c.cz }, causeway: { id: c.id, name: c.name, island: c.island, gap: c.gap },
  };
}

/** Causeway edges whose ends lie near an ABSOLUTE rectangle (`known`: main thread, primed cells only). */
export function causewayEdgesNearRect(minX: number, minZ: number, maxX: number, maxZ: number, known: boolean): EdgeRef[] {
  const out: EdgeRef[] = [];
  if (!cfg()?.on) return out;
  const g = cellRange(minX, minZ, maxX, maxZ);
  for (let j = g.j0; j <= g.j1; j++)
    for (let i = g.i0; i <= g.i1; i++) {
      const c = causewayCell(i, j, known);
      if (!c) continue;
      const p = 300;
      if (Math.max(c.ix, c.mx) + p < minX || Math.min(c.ix, c.mx) - p > maxX || Math.max(c.iz, c.mz) + p < minZ || Math.min(c.iz, c.mz) - p > maxZ) continue;
      out.push(causewayRef(c));
    }
  return out;
}

/** Parse "g:cw.<id>.i|m" → [id, end] (null for other keys). */
function parseNode(key: string): [string, 'i' | 'm'] | null {
  if (!key.startsWith('g:cw.')) return null;
  const end = key.charAt(key.length - 1);
  if (key.charAt(key.length - 2) !== '.' || (end !== 'i' && end !== 'm')) return null;
  return [key.slice(5, -2), end];
}

/** A causeway end node (fixed height; departure direction = into the causeway's continuation). */
export function causewayNode(key: string): MNode | null {
  const p = parseNode(key);
  const c = p ? byId.get(p[0]) : null;
  if (!p || !c) return null;
  const isle = p[1] === 'i';
  return {
    key, x: isle ? c.ix : c.mx, z: isle ? c.iz : c.mz, baseY: isle ? c.iy : c.my, kind: 'gate', name: isle ? c.island : c.name, i: NaN, j: NaN,
    fixedDir: isle ? { x: -c.dx, z: -c.dz } : { x: c.dx, z: c.dz }, fixedY: isle ? c.iy : c.my,
  };
}

/** True for a causeway edge key ("g:cw.<id>.i>g:cw.<id>.m"). */
export const isCausewayKey = (key: string): boolean => key.startsWith('g:cw.') && key.indexOf('>g:cw.') > 0;

/** Descriptor of a causeway edge (straight I → M, flat lead-ins at both ends). */
export function causewayEdgeDesc(key: string): EdgeDesc | null {
  checkSeed();
  const k = key.indexOf('>');
  const p = parseNode(key.slice(0, k));
  const c = p ? byId.get(p[0]) : null;
  if (!c) return null;
  const a = causewayNode(nodeKey(c.id, 'i')), b = causewayNode(nodeKey(c.id, 'm'));
  if (!a || !b) return null;
  const end = (x: number, z: number): EdgeEnd => ({ dir: { x, z }, grade: 0, lin: 30, main: true, fork: 0, lanes: 1, exit: false, trim: 0 });
  return { ref: causewayRef(c), a, b, ya: c.iy, yb: c.my, endA: end(c.dx, c.dz), endB: end(-c.dx, -c.dz), lanes: 1 };
}

// ───────────────────────────── mainland ends = spur gates ─────────────────────────────
const SOURCE: SpurSource = (minX, minZ, maxX, maxZ, out: SpurGate[], known) => {
  if (!cfg()?.on) return;
  const g = cellRange(minX, minZ, maxX, maxZ);
  for (let j = g.j0; j <= g.j1; j++)
    for (let i = g.i0; i <= g.i1; i++) {
      const c = causewayCell(i, j, known);
      if (c && c.mx >= minX && c.mx <= maxX && c.mz >= minZ && c.mz <= maxZ)
        out.push({ key: nodeKey(c.id, 'm'), x: c.mx, z: c.mz, y: c.my, dirX: c.dx, dirZ: c.dz, name: c.name });
    }
};
registerSpurSource(SOURCE);
