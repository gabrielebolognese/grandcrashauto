import { CONFIG } from '../../config';
import { hash32 } from '../../core/rng';
import { insideAirportPad } from '../../features/airports/gen';
import { H, checkSeed, dryLand, onSeedChange } from './terrainSample';
import {
  chordWater, edgesNearRect, edgesNearRectWhere, getNode, latticeRange, nearHome, nodeFrame, nodeY, otherEnd, parseIJ,
  type EdgeDesc, type EdgeEnd, type EdgeRef, type MNode,
} from './lattice';
import { len2 } from '../../core/math';
import { TABLE_CLEAR, nearTableObstacle } from './tableObstacles';
import { stripKeepOut, stripKeepOutSeg } from '../../features/strip/site';

/**
 * R01 · Country roads (PURE, worker-safe, ABSOLUTE coordinates, order-independent).
 *
 * A second, denser lattice of junctions (`CONFIG.highway.country.cell` = 1.6 km, offset by half a cell, jittered, at
 * local low points) between the 4 km highway junctions: two-lane roads that wind through farmland, forest and canyon.
 *  - nodes `c<i>,<j>` need dry land, stay clear of the city, airports and the highway junctions / chords;
 *  - edges join 4-neighbours with `edgeChance` (+ the rescue rule: every node keeps ≥ 2 edges), never through a
 *    highway junction, never across more than ~260 m of open water (rivers and inlets are bridged);
 *  - T-links: every highway junction links to the best country junction on each side of the highway (simple
 *    T-junctions, no ramps); a country road crossing a highway elsewhere bridges over it (route.ts).
 * Highway junction frames are NOT affected by country roads (the highway geometry is independent of this lattice).
 */

export const ccfg = () => CONFIG.highway.country;
const h01 = (...v: number[]) => hash32(...v) / 4294967296;

/** Country junction keys start with 'c' ("c3,-2"). */
export const isCountryNode = (key: string): boolean => key.charCodeAt(0) === 99;
const ck = (i: number, j: number) => `c${i},${j}`;

const HAMLETS = [
  'Ashby Cross', 'Barley Green', 'Bramble End', 'Cobb Corner', 'Dovecote', 'Elm Hollow', 'Fernley', 'Gorse Hill',
  'Hayward Mill', 'Hob Lane', 'Ivy Bridge', 'Kettle Ford', 'Linden Row', 'Maple Cross', 'Mossbank', 'Nutfield',
  'Oxlip', 'Pike Corner', 'Quarry End', 'Rush Common', 'Sedge Farm', 'Sloe Hill', 'Tansy Ford', 'Thatcher Green',
  'Upton Mill', 'Vetch Lane', 'Wheatley', 'Willow Cross', 'Yew Corner', 'Acre End', 'Bell Ford', 'Cider Mill',
];

// ───────────────────────────── caches ─────────────────────────────
const cNodes = new Map<string, MNode | null>();
const cIncident = new Map<string, EdgeRef[]>();
const cRescue = new Map<string, Set<string>>();
const cPresent = new Map<string, EdgeRef[]>();
const cY = new Map<string, number>();
const cFrames = new Map<string, Map<string, EdgeEnd>>();
const cDescs = new Map<string, EdgeDesc>();
const tees = new Map<string, EdgeRef[]>();
const ALL = [cNodes, cIncident, cRescue, cPresent, cY, cFrames, cDescs, tees] as Map<string, unknown>[];
onSeedChange(() => {
  for (const m of ALL) m.clear();
});
function trimCaches(): void {
  const lim = 1500; // (ASK-T1 Z08-e/f leak: was 12000, then 5000; the country scan needs a few hundred around the focus)
  for (const m of ALL) {
    if (m.size <= lim) continue;
    let n = m.size - lim * 0.75;
    for (const k of m.keys()) {
      m.delete(k);
      if (--n <= 0) break;
    }
  }
}

// ───────────────────────────── highway proximity ─────────────────────────────
interface Chord {
  ax: number;
  az: number;
  bx: number;
  bz: number;
}

/** Present highway chords near (x, z); `test` (ASK-T1 Z09-d): only chords passing it (checked before the edge's
 * presence: lattice.edgesNearRectWhere, same chords as filtering afterwards), `first`: stop at the first. */
function hwChords(x: number, z: number, R: number, test?: (a: MNode, b: MNode) => boolean, first = false): Chord[] {
  const out: Chord[] = [];
  for (const e of test ? edgesNearRectWhere(x - R, z - R, x + R, z + R, 0, test, first) : edgesNearRect(x - R, z - R, x + R, z + R, 0)) {
    const A = getNode(e.a), B = getNode(e.b);
    if (A && B) out.push({ ax: A.x, az: A.z, bx: B.x, bz: B.z });
  }
  return out;
}

function segDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax, dz = bz - az;
  const l2 = dx * dx + dz * dz || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2));
  return len2(ax + dx * t - px, az + dz * t - pz);
}

// ───────────────────────────── nodes ─────────────────────────────
export function getCNode(key: string): MNode | null {
  const seed = checkSeed();
  const c = cNodes.get(key);
  if (c !== undefined) return c;
  const n = buildCNode(key, seed);
  cNodes.set(key, n);
  trimCaches();
  return n;
}

/** Any network node: country junction or highway node. */
export function nodeAny(key: string): MNode | null {
  return isCountryNode(key) ? getCNode(key) : getNode(key);
}

function buildCNode(key: string, seed: number): MNode | null {
  const p = parseIJ(key.slice(1));
  if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) return null;
  const [i, j] = p;
  const C = ccfg(), cell = C.cell;
  const x0 = (i + 0.5) * cell + (h01(seed, 0xc0a1, i, j) * 2 - 1) * C.jitter * cell;
  const z0 = (j + 0.5) * cell + (h01(seed, 0xc0a2, i, j) * 2 - 1) * C.jitter * cell;
  if (nearHome(x0, z0, 600)) return null;
  const clr = C.hwClear, R = C.lowSearch, minSea = CONFIG.highway.nodeMinSea;
  // only chords within clr of a candidate point can reject it (candidates lie within R·√2 of x0, z0)
  const reachHw = clr + R * Math.SQRT2 + 1;
  const hw = hwChords(x0, z0, 2600, (A, B) => segDist(x0, z0, A.x, A.z, B.x, B.z) < reachHw);
  let best = Infinity, bx = 0, bz = 0, by = 0;
  for (let a = -2; a <= 2; a++) {
    for (let b = -2; b <= 2; b++) {
      const px = x0 + (a * R) / 2, pz = z0 + (b * R) / 2;
      const h = H(px, pz);
      const v = h + 0.05 * len2(a, b) * (R / 2);
      if (v >= best || h < 2 || nearHome(px, pz, 800)) continue;
      let ok = true;
      for (const s of hw) {
        if (len2(px - s.ax, pz - s.az) < clr || len2(px - s.bx, pz - s.bz) < clr || segDist(px, pz, s.ax, s.az, s.bx, s.bz) < clr * 0.55) {
          ok = false;
          break;
        }
      }
      if (!ok || !dryLand(px, pz, minSea) || insideAirportPad(px, pz, 260)) continue;
      if (nearTableObstacle(px, pz, TABLE_CLEAR + 160)) continue; // ASK-T4 (B21): keep junctions off the table furniture
      if (stripKeepOut(px, pz, 350)) continue; // T5-N04: country junctions keep off the Jackpot Strips
      best = v;
      bx = px;
      bz = pz;
      by = h;
    }
  }
  if (best === Infinity) return null;
  return { key, x: bx, z: bz, baseY: by, kind: 'country', name: HAMLETS[hash32(seed, 0xc0a3, i, j) % HAMLETS.length], i, j, fixedDir: null, fixedY: null };
}

// ───────────────────────────── edges ─────────────────────────────
const MAX_WATER = 260;

function mk(a: string, b: string, forced: boolean, h: number, water: number): EdgeRef {
  return { key: `${a}>${b}`, a, b, cls: 'country', forced, coastal: null, sea: false, h, water };
}

function latticeEdgeC(i0: number, j0: number, i1: number, j1: number, seed: number): EdgeRef | null {
  const a = ck(i0, j0), b = ck(i1, j1);
  const A = getCNode(a), B = getCNode(b);
  if (!A || !B) return null;
  const key = `${a}>${b}`;
  const water = chordWater(key, A, B);
  if (water > MAX_WATER) return null;
  // never straight through a highway junction (the T-links serve those)
  const mx = (A.x + B.x) / 2, mz = (A.z + B.z) / 2;
  const half = len2(B.x - A.x, B.z - A.z) / 2;
  const near = (P: MNode, Q: MNode) => segDist(P.x, P.z, A.x, A.z, B.x, B.z) < 260 || segDist(Q.x, Q.z, A.x, A.z, B.x, B.z) < 260;
  if (hwChords(mx, mz, half + 600, near, true).length) return null;
  if (stripKeepOutSeg(A.x, A.z, B.x, B.z, 120)) return null; // T5-N04: no country road across a Jackpot Strip
  return mk(a, b, false, h01(seed, 0xc0e, i0, j0, i1, j1), water);
}

/** Unit tangent of the highway through junction hKey (its main pair), or null. */
export function hwJunctionTangent(hKey: string): { x: number; z: number } | null {
  return hwMainDir(hKey);
}
function hwMainDir(hKey: string): { x: number; z: number } | null {
  const fr = nodeFrame(hKey);
  let any: { x: number; z: number } | null = null;
  for (const e of fr.values()) {
    if (e.main) return e.dir;
    any = e.dir;
  }
  return any;
}

/**
 * Country T-links of a highway junction (memoized, PURE): the best country junction on each side of the highway
 * within `teeReach` (nearest, preferring ones square to the highway).
 */
export function teeLinks(hKey: string): EdgeRef[] {
  checkSeed();
  const c = tees.get(hKey);
  if (c) return c;
  const out: EdgeRef[] = [];
  const H0 = getNode(hKey);
  if (H0 && (H0.kind === 'lattice' || H0.kind === 'coast')) {
    const t = hwMainDir(hKey);
    if (t) {
      const C = ccfg(), cell = C.cell, R = C.teeReach;
      const i0 = Math.floor((H0.x - R) / cell) - 1, i1 = Math.ceil((H0.x + R) / cell);
      const j0 = Math.floor((H0.z - R) / cell) - 1, j1 = Math.ceil((H0.z + R) / cell);
      const best: ({ key: string; score: number; N: MNode } | null)[] = [null, null];
      for (let j = j0; j <= j1; j++)
        for (let i = i0; i <= i1; i++) {
          const key = ck(i, j);
          const N = getCNode(key);
          if (!N) continue;
          const dx = N.x - H0.x, dz = N.z - H0.z, d = len2(dx, dz);
          if (d > R || d < 380) continue;
          const sn = (dx * t.z - dz * t.x) / d;
          if (Math.abs(sn) < 0.5) continue; // too close to the highway's own line
          const side = sn > 0 ? 0 : 1;
          const score = d / (0.35 + Math.abs(sn));
          const b = best[side];
          if (!b || score < b.score || (score === b.score && key < b.key)) best[side] = { key, score, N };
        }
      for (const b of best) {
        if (!b) continue;
        const key = `${hKey}>${b.key}`;
        const water = chordWater(key, H0, b.N);
        if (water > MAX_WATER) continue;
        if (stripKeepOutSeg(H0.x, H0.z, b.N.x, b.N.z, 120)) continue; // T5-N04: no T-link across a Jackpot Strip
        out.push(mk(hKey, b.key, true, 0, water));
      }
    }
  }
  tees.set(hKey, out);
  trimCaches();
  return out;
}

/** S05-b: memo hit only (main-thread sign lookups never place a junction): T-links of a highway junction or null. */
export function teeLinksCached(hKey: string): EdgeRef[] | null {
  checkSeed();
  return tees.get(hKey) ?? null;
}

/** S05-b: memo hit only: present country edges at a country junction or null. */
export function presentIncidentCCached(key: string): EdgeRef[] | null {
  checkSeed();
  return cPresent.get(key) ?? null;
}

/** All potential country edges at a country junction (lattice neighbours + T-links from highway junctions). */
export function incidentC(key: string): EdgeRef[] {
  const seed = checkSeed();
  const c = cIncident.get(key);
  if (c) return c;
  const out: EdgeRef[] = [];
  const N = getCNode(key);
  const p = parseIJ(key.slice(1));
  if (N && p) {
    const [i, j] = p;
    for (const e of [latticeEdgeC(i, j, i + 1, j, seed), latticeEdgeC(i - 1, j, i, j, seed), latticeEdgeC(i, j, i, j + 1, seed), latticeEdgeC(i, j - 1, i, j, seed)]) if (e) out.push(e);
    const R = ccfg().teeReach;
    const r = latticeRange(N.x - R, N.z - R, N.x + R, N.z + R);
    for (let jj = r.j0; jj <= r.j1; jj++)
      for (let ii = r.i0; ii <= r.i1; ii++) {
        const hk = `${ii},${jj}`;
        const Hn = getNode(hk);
        if (!Hn || len2(Hn.x - N.x, Hn.z - N.z) > R) continue;
        for (const e of teeLinks(hk)) if (e.b === key) out.push(e);
      }
  }
  cIncident.set(key, out);
  trimCaches();
  return out;
}

function rescueSetC(key: string): Set<string> {
  const c = cRescue.get(key);
  if (c) return c;
  const chance = ccfg().edgeChance;
  let deg0 = 0;
  const absent: EdgeRef[] = [];
  for (const e of incidentC(key)) {
    if (e.forced || e.h < chance) deg0++;
    else absent.push(e);
  }
  const set = new Set<string>();
  if (deg0 < 2) {
    absent.sort((a, b) => a.h - b.h || (a.key < b.key ? -1 : 1));
    for (let k = 0; k < Math.min(2 - deg0, absent.length); k++) set.add(absent[k].key);
  }
  cRescue.set(key, set);
  trimCaches();
  return set;
}

function presentC(e: EdgeRef): boolean {
  if (e.forced || e.h < ccfg().edgeChance) return true;
  return (isCountryNode(e.a) && rescueSetC(e.a).has(e.key)) || rescueSetC(e.b).has(e.key);
}

/** Present country edges at a country junction. */
export function presentIncidentC(key: string): EdgeRef[] {
  checkSeed();
  const c = cPresent.get(key);
  if (c) return c;
  const out = incidentC(key).filter(presentC);
  cPresent.set(key, out);
  trimCaches();
  return out;
}

/** A present country edge (lattice or T-link) by key, else null. */
export function cEdgeByKey(key: string): EdgeRef | null {
  const k = key.indexOf('>');
  if (k < 0) return null;
  const a = key.slice(0, k), b = key.slice(k + 1);
  if (!isCountryNode(b)) return null;
  const list = isCountryNode(a) ? presentIncidentC(a) : teeLinks(a);
  for (const e of list) if (e.key === key) return e;
  return null;
}

// ───────────────────────────── heights ─────────────────────────────
/** Road height at a country junction (relaxed so neighbours stay within the country grade); highway nodes: nodeY. */
export function cNodeY(key: string, round = 3): number {
  if (!isCountryNode(key)) return nodeY(key);
  checkSeed();
  const k = key + '#' + round;
  const c = cY.get(k);
  if (c !== undefined) return c;
  const n = getCNode(key)!;
  let y: number;
  if (round === 0) y = Math.max(n.baseY, 2.5);
  else {
    const y0 = cNodeY(key, round - 1);
    let lo = -Infinity, hi = Infinity;
    const G = ccfg().designGrade * 0.8;
    for (const e of presentIncidentC(key)) {
      const ok = otherEnd(e, key);
      const o = nodeAny(ok);
      if (!o) continue;
      const d = Math.max(120, len2(o.x - n.x, o.z - n.z) * 1.02 - 160);
      const yo = isCountryNode(ok) ? cNodeY(ok, round - 1) : nodeY(ok);
      lo = Math.max(lo, yo - G * d);
      hi = Math.min(hi, yo + G * d);
    }
    y = Math.min(y0, hi);
    if (lo <= hi && y < lo) y = lo;
  }
  cY.set(k, y);
  trimCaches();
  return y;
}

// ───────────────────────────── frames ─────────────────────────────
/** Half paved width of a country road (lane + shoulder). */
export const countryHalf = (): number => ccfg().lanes * ccfg().laneW + ccfg().shoulder;

const LIN = 30;

/**
 * How each country edge leaves a country junction: the straightest pair runs through (collinear, smooth), side roads
 * leave along their own chord (pushed ≥ 45° off the through road) after a `trim` that the through road covers.
 */
export function cNodeFrame(key: string): Map<string, EdgeEnd> {
  checkSeed();
  const c = cFrames.get(key);
  if (c) return c;
  const n = getCNode(key)!;
  const out = new Map<string, EdgeEnd>();
  const u: { e: EdgeRef; ok: string; x: number; z: number; d: number }[] = [];
  for (const e of presentIncidentC(key)) {
    const ok = otherEnd(e, key);
    const o = nodeAny(ok);
    if (!o) continue;
    const dx = o.x - n.x, dz = o.z - n.z, l = len2(dx, dz) || 1;
    u.push({ e, ok, x: dx / l, z: dz / l, d: l });
  }
  const end = (x: number, z: number, grade: number, trim = 0): EdgeEnd => ({ dir: { x, z }, grade, lin: LIN + trim, main: true, fork: 0, lanes: 1, exit: false, trim });
  if (u.length === 1) out.set(u[0].e.key, end(u[0].x, u[0].z, 0));
  else if (u.length >= 2) {
    let bp = 0, bq = 1, best = Infinity;
    for (let a = 0; a < u.length; a++)
      for (let b = a + 1; b < u.length; b++) {
        const dot = u[a].x * u[b].x + u[a].z * u[b].z;
        if (dot < best) {
          best = dot;
          bp = a;
          bq = b;
        }
      }
    const p = u[bp], q = u[bq];
    let tx = q.x - p.x, tz = q.z - p.z;
    let tl = len2(tx, tz);
    if (tl < 1e-3) {
      tx = -p.z;
      tz = p.x;
      tl = 1;
    }
    tx /= tl;
    tz /= tl;
    let g = 0;
    if (u.length === 2) {
      const yp = cNodeY(p.ok), yq = cNodeY(q.ok);
      g = Math.max(-0.05, Math.min(0.05, (yq - yp) / (p.d + q.d)));
    }
    out.set(q.e.key, end(tx, tz, g));
    out.set(p.e.key, end(-tx, -tz, -g));
    const trim = countryHalf() + 0.8;
    for (let k = 0; k < u.length; k++) {
      if (k === bp || k === bq) continue;
      let { x, z } = u[k];
      // keep side roads ≥ 45° off the through road (no sliver overlaps)
      const along = x * tx + z * tz;
      if (Math.abs(along) > Math.SQRT1_2) {
        const s = Math.sign(along);
        let px = -tz, pz = tx;
        if (px * x + pz * z < 0) {
          px = -px;
          pz = -pz;
        }
        x = (tx * s + px) * Math.SQRT1_2;
        z = (tz * s + pz) * Math.SQRT1_2;
      }
      out.set(u[k].e.key, end(x, z, 0, trim));
    }
  }
  cFrames.set(key, out);
  trimCaches();
  return out;
}

/** The highway-junction end of a T-link: square off the highway toward the country junction, after the highway's width. */
function teeEnd(hKey: string, other: MNode): EdgeEnd | null {
  const n = getNode(hKey);
  const t = hwMainDir(hKey);
  if (!n || !t) return null;
  let px = -t.z, pz = t.x;
  if (px * (other.x - n.x) + pz * (other.z - n.z) < 0) {
    px = -px;
    pz = -pz;
  }
  const C = CONFIG.highway;
  const trim = C.medianHalf + C.innerShoulder + C.lanes * C.laneW + C.outerShoulder + 1.2;
  return { dir: { x: px, z: pz }, grade: 0, lin: trim + 25, main: true, fork: 0, lanes: 1, exit: false, trim };
}

/** Sides (+1 = lateral +l of the given highway edge end) where T-links join highway junction hKey, with their dirs. */
export function teeDirsAt(hKey: string): { x: number; z: number }[] {
  const out: { x: number; z: number }[] = [];
  for (const e of teeLinks(hKey)) {
    const d = countryEdgeDesc(e.key);
    if (d) out.push(d.endA.dir);
  }
  return out;
}

// ───────────────────────────── descriptors ─────────────────────────────
export function countryEdgeDesc(key: string): EdgeDesc | null {
  checkSeed();
  const c = cDescs.get(key);
  if (c) return c;
  const ref = cEdgeByKey(key);
  if (!ref) return null;
  const a = nodeAny(ref.a), b = getCNode(ref.b);
  if (!a || !b) return null;
  const endA = isCountryNode(a.key) ? cNodeFrame(a.key).get(key) : teeEnd(a.key, b);
  const endB = cNodeFrame(b.key).get(key);
  if (!endA || !endB) return null;
  const d: EdgeDesc = { ref, a, b, ya: cNodeY(a.key), yb: cNodeY(b.key), endA, endB, lanes: 1 };
  cDescs.set(key, d);
  trimCaches();
  return d;
}

/** Present country edges (incl. T-links) whose endpoints lie near the ABSOLUTE rectangle. */
export function countryEdgesNearRect(minX: number, minZ: number, maxX: number, maxZ: number, reach: number): EdgeRef[] {
  checkSeed();
  const cell = ccfg().cell;
  const pad = reach + ccfg().teeReach;
  const i0 = Math.floor((minX - pad) / cell), i1 = Math.floor((maxX + pad) / cell);
  const j0 = Math.floor((minZ - pad) / cell), j1 = Math.floor((maxZ + pad) / cell);
  const seen = new Map<string, EdgeRef>();
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++) {
      const key = ck(i, j);
      if (!getCNode(key)) continue;
      for (const e of presentIncidentC(key)) if (!seen.has(e.key)) seen.set(e.key, e);
    }
  const out: EdgeRef[] = [];
  for (const e of seen.values()) {
    const a = nodeAny(e.a), b = nodeAny(e.b);
    if (!a || !b) continue;
    const len = len2(b.x - a.x, b.z - a.z);
    const p = reach + 0.35 * len + 450;
    if (Math.max(a.x, b.x) + p < minX || Math.min(a.x, b.x) - p > maxX) continue;
    if (Math.max(a.z, b.z) + p < minZ || Math.min(a.z, b.z) - p > maxZ) continue;
    out.push(e);
  }
  return out;
}

/** Keys of the country cells whose junction could lie in the ABSOLUTE rectangle (jitter + low-point search). */
export function countryCellKeys(minX: number, minZ: number, maxX: number, maxZ: number, out: string[] = []): string[] {
  const C = ccfg(), cell = C.cell;
  const m = C.jitter * cell + C.lowSearch;
  const i0 = Math.floor((minX - m) / cell - 0.5), i1 = Math.ceil((maxX + m) / cell - 0.5);
  const j0 = Math.floor((minZ - m) / cell - 0.5), j1 = Math.ceil((maxZ + m) / cell - 0.5);
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) out.push(ck(i, j));
  return out;
}
