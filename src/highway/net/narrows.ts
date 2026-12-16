import { CONFIG } from '../../config';
import { hash32 } from '../../core/rng';
import { straitsInRect, type NarrowsSite } from '../../terrain/gen/coastSites';
import { insideAirportPad } from '../../features/airports/gen';
import { H, checkSeed, dryLand, onSeedChange } from './terrainSample';
import { chordWater, nearHome, type EdgeDesc, type EdgeEnd, type EdgeRef, type MNode } from './lattice';
import { registerSpurSource, type SpurGate, type SpurSource } from './spurs';
import { len2 } from '../../core/math';

/**
 * R01-b · The Narrows always get a sky-high crossing (PURE, worker-safe, ABSOLUTE coordinates).
 *
 * Every W01 strait (`straitsInRect`: a water channel ≤ 600 m wide between two land masses whose ends open up) gets a
 * straight two-lane bridge along the strait's axis between two bridgeheads on dry land, set far enough back that the
 * deck climbs to `skyDeck` (55 m over the water) above the channel: ramps on viaducts, a cable-stayed main span between
 * two pylons (chunkBuild), ships under it. The bridgeheads are spur gates `g:nw.<id>.a|b` of class country, so
 * spurs.ts joins each to the nearest junction in front of it: the crossing is part of the network (map, directions,
 * traffic). Isthmuses (land necks) need no bridge and are left alone.
 *
 * Main thread: W01's cell search costs up to ~40 ms on a shore cell, so the streamer asks its worker
 * (src/highway/netWorker.ts) for whole cells (sites + crossings) and primes them here; `known` queries never compute.
 */

/** W01's narrows cell (m). */
export const NARROWS_CELL = 4096;
/** m: a bridgehead lies at most this far from its strait's centre (cell queries pad by it). */
const REACH = 1900;

export interface NarrowsCrossing {
  /** "nw_<i>_<j>_<k>" (W01 site id, key-safe) */
  id: string;
  name: string;
  /** channel centre (ABSOLUTE) and width (W01) */
  cx: number;
  cz: number;
  width: number;
  /** bridgeheads A / B (ABSOLUTE, road height) and the unit direction A → B */
  ax: number;
  az: number;
  ay: number;
  bx: number;
  bz: number;
  by: number;
  dx: number;
  dz: number;
  /** half length of the flat sky-high top (m) and of the cable-stayed main span (pylon to centre) */
  half: number;
  mainHalf: number;
  /** m of water along the chord */
  water: number;
}

const NAMES = [
  'Gull', 'Raven', 'Saltspray', 'Kittiwake', 'Heron', 'Tern', 'Cormorant', 'Petrel', 'Osprey', 'Plover', 'Curlew',
  'Gannet', 'Skua', 'Puffin', 'Shearwater', 'Merlin', 'Sandpiper', 'Albatross', 'Grebe', 'Fulmar',
];

// ───────────────────────────── caches (per narrows cell) ─────────────────────────────
const cells = new Map<number, NarrowsCrossing[]>();
const byId = new Map<string, NarrowsCrossing>();
onSeedChange(() => {
  cells.clear();
  byId.clear();
});
const ck = (i: number, j: number) => i * 100003 + j;

function remember(i: number, j: number, list: NarrowsCrossing[]): NarrowsCrossing[] {
  cells.set(ck(i, j), list);
  for (const c of list) byId.set(c.id, c);
  if (cells.size > 2500) {
    let n = cells.size - 1800;
    for (const k of cells.keys()) {
      cells.delete(k);
      if (--n <= 0) break;
    }
  }
  if (byId.size > 4000) {
    let n = byId.size - 3000;
    for (const k of byId.keys()) {
      byId.delete(k);
      if (--n <= 0) break;
    }
  }
  return list;
}

/** One strait → its crossing (bridgeheads on dry land along the axis), or null when a side has no buildable land. */
function crossingOf(s: NarrowsSite): NarrowsCrossing | null {
  const C = CONFIG.highway;
  const G = C.country.designGrade;
  const w = s.width;
  const mainHalf = Math.max(110, Math.min(360, w / 2 + 30));
  const half = mainHalf + 60;
  // far enough back that the deck climbs from the bank to skyDeck at ~0.85 × the grade, + lead-in and smoothing room
  const D0 = half + ((C.skyDeck ?? 55) + 6) / (0.85 * G) + 170;
  const head = (sg: number): { x: number; z: number; y: number } | null => {
    for (let k = 0; k <= 4; k++) {
      const D = D0 + 150 * k;
      const x = s.x + s.ax * sg * D, z = s.z + s.az * sg * D;
      if (nearHome(x, z, 300) || !dryLand(x, z, 60)) continue;
      const h = H(x, z);
      if (h < 2 || insideAirportPad(x, z, 120)) continue;
      return { x, z, y: Math.max(3, h) };
    }
    return null;
  };
  const A = head(-1), B = head(1);
  if (!A || !B) return null;
  const id = s.id.replace(/[:>,.]/g, '_');
  const water = chordWater(`nw>${id}`, A, B);
  if (water > (C.maxWaterCrossing ?? 1200)) return null; // the chord wanders over a bay: not a clean crossing
  const L = len2(B.x - A.x, B.z - A.z) || 1;
  const name = `The ${NAMES[hash32(CONFIG.game.seed, 0x6e77, Math.round(s.x), Math.round(s.z)) % NAMES.length]} Narrows`;
  return {
    id, name, cx: s.x, cz: s.z, width: w, ax: A.x, az: A.z, ay: A.y, bx: B.x, bz: B.z, by: B.y,
    dx: (B.x - A.x) / L, dz: (B.z - A.z) / L, half, mainHalf, water,
  };
}

/** Compute one narrows cell (sites → crossings): workers, and the main thread's fallback without a worker. */
export function narrowsCellCompute(i: number, j: number): NarrowsCrossing[] {
  checkSeed();
  const hit = cells.get(ck(i, j));
  if (hit) return hit;
  const out: NarrowsCrossing[] = [];
  const x0 = i * NARROWS_CELL, z0 = j * NARROWS_CELL;
  for (const s of straitsInRect(x0, z0, x0 + NARROWS_CELL - 1e-6, z0 + NARROWS_CELL - 1e-6, CONFIG.game.seed, [])) {
    if (s.kind !== 'strait') continue;
    const c = crossingOf(s);
    if (c) out.push(c);
  }
  out.sort((a, b) => (a.id < b.id ? -1 : 1));
  return remember(i, j, out);
}

/** Main thread: results from the worker (same pure code + seed + config snapshot → the terrain workers agree). */
export function primeNarrowsCell(i: number, j: number, list: NarrowsCrossing[], seed: number): void {
  if (seed !== CONFIG.game.seed) return;
  checkSeed();
  remember(i, j, list);
}

/** Crossings of a cell: computed (or cached); `known` (main thread) → only cached, undefined when not primed yet. */
export function narrowsCell(i: number, j: number, known: boolean): NarrowsCrossing[] | undefined {
  checkSeed();
  const hit = cells.get(ck(i, j));
  if (hit || known) return hit;
  return narrowsCellCompute(i, j);
}

/** Narrows cells overlapping an ABSOLUTE rectangle grown by the bridgehead reach. */
export function narrowsCellRange(minX: number, minZ: number, maxX: number, maxZ: number): { i0: number; i1: number; j0: number; j1: number } {
  return {
    i0: Math.floor((minX - REACH) / NARROWS_CELL),
    i1: Math.floor((maxX + REACH) / NARROWS_CELL),
    j0: Math.floor((minZ - REACH) / NARROWS_CELL),
    j1: Math.floor((maxZ + REACH) / NARROWS_CELL),
  };
}

/** True when cell (i, j) is known on this thread (main: primed by the worker). */
export function narrowsCellKnown(i: number, j: number): boolean {
  return cells.has(ck(i, j));
}

/** Every known crossing near an ABSOLUTE point (main thread: primed cells only), nearest first. */
export function narrowsKnownNear(x: number, z: number, r: number): NarrowsCrossing[] {
  const g = narrowsCellRange(x - r, z - r, x + r, z + r);
  const out: NarrowsCrossing[] = [];
  for (let j = g.j0; j <= g.j1; j++)
    for (let i = g.i0; i <= g.i1; i++) for (const c of cells.get(ck(i, j)) ?? []) if (len2(c.cx - x, c.cz - z) <= r) out.push(c);
  out.sort((a, b) => len2(a.cx - x, a.cz - z) - len2(b.cx - x, b.cz - z));
  return out;
}

/** A crossing by id (cached on this thread). */
export function narrowsById(id: string): NarrowsCrossing | null {
  return byId.get(id) ?? null;
}

// ───────────────────────────── network ─────────────────────────────
const gateKey = (id: string, end: 'a' | 'b') => `g:nw.${id}.${end}`;

/** The bridge edge of a crossing (A → B, class country, forced, sky-high). */
export function narrowsBridgeRef(c: NarrowsCrossing): EdgeRef {
  const a = gateKey(c.id, 'a'), b = gateKey(c.id, 'b');
  return {
    key: `${a}>${b}`, a, b, cls: 'country', forced: true, coastal: null, sea: false, h: 0, water: c.water,
    sky: { x: c.cx, z: c.cz, half: c.half, main: c.mainHalf, name: c.name, id: c.id },
  };
}

/** Bridge edges of the crossings near an ABSOLUTE rectangle (`known`: main thread, primed cells only). */
export function narrowsEdgesNearRect(minX: number, minZ: number, maxX: number, maxZ: number, known: boolean): EdgeRef[] {
  const out: EdgeRef[] = [];
  if (!CONFIG.highway.narrows?.on) return out;
  const g = narrowsCellRange(minX, minZ, maxX, maxZ);
  for (let j = g.j0; j <= g.j1; j++)
    for (let i = g.i0; i <= g.i1; i++) {
      const list = narrowsCell(i, j, known);
      if (!list) continue;
      for (const c of list) {
        const p = 300;
        if (Math.max(c.ax, c.bx) + p < minX || Math.min(c.ax, c.bx) - p > maxX || Math.max(c.az, c.bz) + p < minZ || Math.min(c.az, c.bz) - p > maxZ) continue;
        out.push(narrowsBridgeRef(c));
      }
    }
  return out;
}

/** Parse "g:nw.<id>.a" → [id, 'a'] (null for other keys). */
function parseGate(key: string): [string, 'a' | 'b'] | null {
  if (!key.startsWith('g:nw.')) return null;
  const end = key.charAt(key.length - 1);
  if (key.charAt(key.length - 2) !== '.' || (end !== 'a' && end !== 'b')) return null;
  return [key.slice(5, -2), end];
}

/** A bridgehead node (fixed height, departure direction out of the crossing). */
export function narrowsNode(key: string): MNode | null {
  const p = parseGate(key);
  const c = p ? byId.get(p[0]) : null;
  if (!p || !c) return null;
  const A = p[1] === 'a';
  return {
    key, x: A ? c.ax : c.bx, z: A ? c.az : c.bz, baseY: A ? c.ay : c.by, kind: 'gate', name: c.name, i: NaN, j: NaN,
    fixedDir: A ? { x: -c.dx, z: -c.dz } : { x: c.dx, z: c.dz }, fixedY: A ? c.ay : c.by,
  };
}

/** True for a Narrows bridge edge key ("g:nw.<id>.a>g:nw.<id>.b"). */
export const isNarrowsBridgeKey = (key: string): boolean => key.startsWith('g:nw.') && key.indexOf('>g:nw.') > 0;

/** Descriptor of a Narrows bridge edge (straight A → B, flat lead-ins at the bridgeheads). */
export function narrowsEdgeDesc(key: string): EdgeDesc | null {
  checkSeed();
  const k = key.indexOf('>');
  const p = parseGate(key.slice(0, k));
  const c = p ? byId.get(p[0]) : null;
  if (!c) return null;
  const a = narrowsNode(gateKey(c.id, 'a')), b = narrowsNode(gateKey(c.id, 'b'));
  if (!a || !b) return null;
  const end = (x: number, z: number): EdgeEnd => ({ dir: { x, z }, grade: 0, lin: 30, main: true, fork: 0, lanes: 1, exit: false, trim: 0 });
  return { ref: narrowsBridgeRef(c), a, b, ya: c.ay, yb: c.by, endA: end(c.dx, c.dz), endB: end(-c.dx, -c.dz), lanes: 1 };
}

// ───────────────────────────── bridgeheads = spur gates ─────────────────────────────
const SOURCE: SpurSource = (minX, minZ, maxX, maxZ, out: SpurGate[], known) => {
  if (!CONFIG.highway.narrows?.on) return;
  const g = narrowsCellRange(minX, minZ, maxX, maxZ);
  for (let j = g.j0; j <= g.j1; j++)
    for (let i = g.i0; i <= g.i1; i++) {
      const list = narrowsCell(i, j, known);
      if (!list) continue;
      for (const c of list) {
        if (c.ax >= minX && c.ax <= maxX && c.az >= minZ && c.az <= maxZ) out.push({ key: gateKey(c.id, 'a'), x: c.ax, z: c.az, y: c.ay, dirX: -c.dx, dirZ: -c.dz, name: c.name, cls: 'country' });
        if (c.bx >= minX && c.bx <= maxX && c.bz >= minZ && c.bz <= maxZ) out.push({ key: gateKey(c.id, 'b'), x: c.bx, z: c.bz, y: c.by, dirX: c.dx, dirZ: c.dz, name: c.name, cls: 'country' });
      }
    }
};
registerSpurSource(SOURCE);
