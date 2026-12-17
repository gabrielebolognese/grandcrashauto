import { CONFIG } from '../../config';
import type { CorridorSegment } from '../../core/genTypes';
import { Rng, hash32, hashString } from '../../core/rng';
import { insideAirportPad } from '../../features/airports/gen';
import { len2 } from '../../core/math';
import { edgesNearRect, getNode, isMinor, type EdgeRef } from './lattice';
import { H, checkSeed, lakeAt, onSeedChange, seaDist } from './terrainSample';
import { knotTopo } from './knot';
import { K_ROAD, halfPavedAt, type EdgeRoute } from './route';

/**
 * T5-N06 · Viaduct Works (PURE, worker-safe, ABSOLUTE coordinates): new elevated highways under construction beside
 * the old ones. For every long lattice highway edge (route > `minLen`, no water, not a mega / sky / causeway edge),
 * `hash(seed, edge key, 'works') < chance` gives a works site: a viaduct axis offset `offset` m to the side with the
 * lower mean terrain, inside the middle of the edge (clear of the knots at its ends), spans `span` m long.
 *
 * The deck starts ON the old road's outer shoulder (the access ramp: a concrete ramp on low piers that peels off the
 * carriageway of that side and climbs at `grade` to the sky deck, ~30–70 m over the ground) and the axis runs in the
 * travel direction of that carriageway (pier 0 = the ramp foot). Patterns (seeded):
 *  - A (45 %): one finished stretch from the ramp, then pier caps, lone piers, rebar cages;
 *  - B (35 %): two finished stretches from both ends (a ramp at each) with a gap of 1–3 missing spans: the jump;
 *  - C (20 %): a long finished deck, then a tail of lone piers into the fields.
 * The Launcher (feature `works`) lays spans at the front of stretch 0 for the session: `pierKind(site, k, built)`
 * moves the construction front (caps → piers → rebar) with it.
 * chunkBuild opens the old road's guardrail where the ramp leaves it (`worksRailGap`).
 */

export const WORKS = {
  on: true as boolean,
  chance: 0.17,
  /** route length (m) an edge needs */
  minLen: 2200,
  /** axis offset from the route centreline (m) */
  offset: 45,
  span: 40,
  /** access ramp grade */
  grade: 0.065,
  /** m over which the ramp swings from the shoulder out to the full offset */
  swing: 320,
  /** clear zone at an end with a knot / a city exit / a plain junction (m from the node) */
  knotClear: 1150,
  exitClear: 450,
  nodeClear: 320,
  /** deck height over the highest ground of the span, max pier height */
  deckAbove: 30,
  maxPier: 70,
  /** max deck grade on the sky part */
  skyGrade: 0.035,
  width: 13,
  /** box girder depth (deck top → soffit) */
  thick: 2.6,
  parapet: 1.1,
  /** piers shorter than this (clear under the girder) are not built: the deck rests on the ground (bearing) */
  minClear: 2.5,
  /** guardrail gap around the ramp foot (m before / after) */
  railBefore: 40,
  railAfter: 170,
};

export type WorksPattern = 'A' | 'B' | 'C';

export interface WorksSite {
  id: string;
  /** route (edge) key */
  key: string;
  name: string;
  pattern: WorksPattern;
  /** +1 = right of +s, −1 = left (the axis runs with that carriageway's traffic) */
  side: number;
  /** travel direction along the route: +1 = increasing s */
  dir: number;
  /** pier count = spans + 1 */
  n: number;
  /** per pier: ABSOLUTE x/z, deck TOP y, natural ground g, route station s, lateral l, unit axis direction */
  x: Float64Array;
  z: Float64Array;
  y: Float64Array;
  g: Float64Array;
  s: Float64Array;
  l: Float64Array;
  dx: Float32Array;
  dz: Float32Array;
  /** spans finished at session start: [0, f0) from the near end, [n − 1 − f1, n − 1) from the far end (B) */
  f0: number;
  f1: number;
  /** construction front widths (piers) ahead of the deck front: caps, lone columns, rebar cages */
  cA: number;
  pA: number;
  rA: number;
  /** pier index where the ramp reaches the sky deck (from end 0 / from end 1, B) */
  r0: number;
  r1: number;
  /** B: the gap between the two stretches (pier indices k0 … k1, metres) */
  gap: { k0: number; k1: number; len: number } | null;
  /** girder yard (4 spare girders) beside the ramp foot, on the ground: centre + yaw */
  yard: { x: number; z: number; y: number; yaw: number };
  /** tower cranes at these pier indices (ahead of the front) */
  cranes: number[];
  /** ABSOLUTE bounds */
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  /** ramp-foot stations on the route (end 0, end 1 or NaN) for the guardrail gaps */
  foot0: number;
  foot1: number;
}

const memo = new WeakMap<EdgeRoute, WorksSite | null>();
const byKey = new Map<string, WorksSite>();
onSeedChange(() => byKey.clear());

/** Seeded works roll of a lattice highway edge (cheap: no route needed). */
export function worksRoll(e: EdgeRef): boolean {
  if (!WORKS.on || isMinor(e.cls) || e.mega || e.sky || e.causeway || e.vista || e.water > 0) return false;
  const u = hash32(CONFIG.game.seed, hashString(e.key), 0x574b5) / 4294967296;
  if (u >= WORKS.chance) return false;
  const A = getNode(e.a), B = getNode(e.b);
  if (!A || !B) return false;
  return len2(B.x - A.x, B.z - A.z) > WORKS.minLen * 0.92;
}

/** Edges near (ax, az) (ABSOLUTE) that roll a works site (the route may still reject it). */
export function worksEdgesNear(ax: number, az: number, r: number): EdgeRef[] {
  checkSeed();
  const out: EdgeRef[] = [];
  for (const e of edgesNearRect(ax - r, az - r, ax + r, az + r, 0)) if (worksRoll(e)) out.push(e);
  return out;
}

/** The works site of a routed highway edge (memoized per route; null = none). */
export function worksSiteOf(r: EdgeRoute): WorksSite | null {
  const m = memo.get(r);
  if (m !== undefined) return m;
  let site: WorksSite | null = null;
  try {
    site = build(r);
  } catch {
    site = null;
  }
  memo.set(r, site);
  if (site) byKey.set(site.key, site);
  return site;
}

/** Last site computed for an edge key (main thread: the feature's lookups by id). */
export function worksSiteByKey(key: string): WorksSite | null {
  return byKey.get(key) ?? null;
}

/** chunkBuild: the old road's guardrail opens where an access ramp peels off (that side only). */
export function worksRailGap(r: EdgeRoute, s: number, side: number): boolean {
  if (!WORKS.on || isMinor(r.cls)) return false;
  const w = worksSiteOf(r);
  if (!w || side !== w.side) return false;
  // travel direction dir: "before" the foot = against travel
  const near = (foot: number, d: number) => {
    if (foot !== foot) return false;
    const u = (s - foot) * d;
    return u > -WORKS.railBefore && u < WORKS.railAfter;
  };
  return near(w.foot0, w.dir) || near(w.foot1, -w.dir);
}

/**
 * Pier kind at pier k when the Launcher has laid `built` spans this session: 0 nothing, 1 rebar cage, 2 lone column,
 * 3 column + hammerhead cap (a span can be laid onto it), 4 = finished-deck pier (under a laid span).
 */
export function pierKind(w: WorksSite, k: number, built: number): number {
  const front = frontOf(w, built);
  const N = w.n - 1;
  if (w.pattern === 'B') {
    if (k <= front || k >= N - w.f1) return 4;
    return 3;
  }
  if (k <= front) return 4;
  const d = k - front;
  if (d <= w.cA) return 3;
  if (d <= w.cA + w.pA) return 2;
  if (d <= w.cA + w.pA + w.rA) return 1;
  return 0;
}

/** Deck front pier index (end of stretch 0) after `built` launched spans. */
export function frontOf(w: WorksSite, built: number): number {
  const N = w.n - 1;
  if (w.pattern === 'B') return Math.min(N - w.f1, w.f0 + built);
  return Math.min(N, w.f0 + built);
}

/** Span k (pier k → k+1) is finished deck. */
export function spanBuilt(w: WorksSite, k: number, built: number): boolean {
  const N = w.n - 1;
  if (k < 0 || k >= N) return false;
  if (k < frontOf(w, built)) return true;
  return w.pattern === 'B' && k >= N - w.f1;
}

/** How many more spans the Launcher may lay (the caps ahead / the gap). */
export function spansLeft(w: WorksSite, built: number): number {
  const N = w.n - 1;
  const front = frontOf(w, built);
  if (w.pattern === 'B') return Math.max(0, N - w.f1 - front);
  return Math.max(0, Math.min(N, front + w.cA) - front);
}

// ───────────────────────────── generation ─────────────────────────────
const NAMES = ['Skyway', 'Sky Link', 'High Line', 'Overway', 'Viaduct', 'Flyover', 'Elevated', 'Cloud Road'];

function smooth01(t: number): number {
  const u = Math.max(0, Math.min(1, t));
  return u * u * (3 - 2 * u);
}

interface RP {
  x: number;
  z: number;
  y: number;
  tx: number;
  tz: number;
  bank: number;
  kind: number;
  wet: boolean;
}
const _rp: RP = { x: 0, z: 0, y: 0, tx: 0, tz: 1, bank: 0, kind: 0, wet: false };

function at(r: EdgeRoute, s: number, out: RP): RP {
  const f = Math.max(0, Math.min(r.n - 1e-6, s / r.ds));
  const i = Math.floor(f), u = f - i;
  out.x = r.x[i] + (r.x[i + 1] - r.x[i]) * u;
  out.z = r.z[i] + (r.z[i + 1] - r.z[i]) * u;
  out.y = r.y[i] + (r.y[i + 1] - r.y[i]) * u;
  let tx = r.tx[i] + (r.tx[i + 1] - r.tx[i]) * u, tz = r.tz[i] + (r.tz[i + 1] - r.tz[i]) * u;
  const tl = Math.sqrt(tx * tx + tz * tz) || 1;
  tx /= tl;
  tz /= tl;
  out.tx = tx;
  out.tz = tz;
  out.bank = r.bank[i] + (r.bank[i + 1] - r.bank[i]) * u;
  out.kind = Math.max(r.kind[i], r.kind[i + 1]);
  out.wet = r.wl[i] === r.wl[i] || r.wl[i + 1] === r.wl[i + 1];
  return out;
}

function clearAt(nodeKey: string, exit: boolean): number {
  if (exit) return WORKS.exitClear;
  return knotTopo(nodeKey) ? WORKS.knotClear : WORKS.nodeClear;
}

function build(r: EdgeRoute): WorksSite | null {
  checkSeed();
  if (!worksRoll(r.desc.ref) || r.L < WORKS.minLen) return null;
  const seed = CONFIG.game.seed;
  const kh = hashString(r.key);
  const rng = Rng.from(seed, kh, 0x574b6);
  const sA = Math.max(0.12 * r.L, clearAt(r.desc.a.key, r.exitA));
  const sB = Math.min(0.88 * r.L, r.L - clearAt(r.desc.b.key, r.exitB));
  if (sB - sA < 1300) return null;
  // side with the lower mean terrain (taller piers, and away from the cut slopes)
  let hp = 0, hm = 0;
  for (let s = sA; s <= sB; s += 200) {
    at(r, s, _rp);
    const ox = -_rp.tz * WORKS.offset, oz = _rp.tx * WORKS.offset;
    hp += H(_rp.x + ox, _rp.z + oz);
    hm += H(_rp.x - ox, _rp.z - oz);
  }
  const side = hp <= hm ? 1 : -1;
  const dir = side; // right-hand traffic: the right carriageway runs +s, the left one −s
  const u = rng.next();
  const pattern: WorksPattern = u < 0.45 ? 'A' : u < 0.8 ? 'B' : 'C';
  const span = WORKS.span;
  let maxN = Math.floor((sB - sA) / span);
  if (maxN < 28) return null;
  // the axis along the whole window first (pier stations in travel order)
  const sStart = dir > 0 ? sA : sB;
  const n0 = maxN + 1;
  const PX = new Float64Array(n0), PZ = new Float64Array(n0), PS = new Float64Array(n0), PL = new Float64Array(n0), PG = new Float64Array(n0);
  const RY = new Float64Array(n0); // road surface at the ramp lateral (only meaningful near the feet)
  const swing = WORKS.swing;
  const offAt = (s: number, rampEnd0: boolean, sEnd: number, rampEnd1: boolean): number => {
    const half = halfPavedAt(r, s) + 4;
    let f = 1;
    if (rampEnd0) f = Math.min(f, smooth01(Math.abs(s - sStart) / swing));
    if (rampEnd1) f = Math.min(f, smooth01(Math.abs(sEnd - s) / swing));
    return side * (half + (WORKS.offset - half) * f);
  };
  // pattern lengths need the ramp length: estimate from the mean target height
  /** fills piers 0..N; returns how many leading piers are valid (dry plain road beside them) */
  const fill = (N: number, ramp1: boolean): number => {
    const sEnd = sStart + dir * span * N;
    for (let k = 0; k <= N; k++) {
      const s = sStart + dir * span * k;
      at(r, s, _rp);
      const l = offAt(s, true, sEnd, ramp1);
      PS[k] = s;
      PL[k] = l;
      PX[k] = _rp.x - _rp.tz * l;
      PZ[k] = _rp.z + _rp.tx * l;
      PG[k] = H(PX[k], PZ[k]);
      RY[k] = _rp.y - _rp.bank * l + 0.06;
      if (_rp.kind !== K_ROAD || _rp.wet || seaDist(PX[k], PZ[k]) < 60 || lakeAt(PX[k], PZ[k]) === lakeAt(PX[k], PZ[k]) || insideAirportPad(PX[k], PZ[k], 40)) return k;
    }
    return N + 1;
  };
  // the valid prefix of the window (a tunnel, a bridge, a lake or an airport ends the works there)
  const valid = fill(maxN, false);
  if (valid < 29) return null;
  maxN = valid - 1;
  // sky target: highest ground of the span + deckAbove, never more than maxPier over the pier's own ground
  const tgt = (k: number, N: number): number => {
    const a = Math.max(0, k - 1), b = Math.min(N, k + 1);
    let gm = PG[k];
    for (let q = a; q <= b; q++) gm = Math.max(gm, PG[q]);
    return Math.min(gm + WORKS.deckAbove, PG[k] + WORKS.maxPier);
  };
  const profile = (N: number, ramp1: boolean, Y: Float64Array): void => {
    for (let k = 0; k <= N; k++) Y[k] = tgt(k, N);
    // smooth, then limit the grade by raising lows
    for (let pass = 0; pass < 3; pass++) {
      let prev = Y[0];
      for (let k = 1; k < N; k++) {
        const c = Y[k];
        Y[k] = 0.25 * prev + 0.5 * c + 0.25 * Y[k + 1];
        prev = c;
      }
    }
    const dg = WORKS.skyGrade * span;
    for (let k = 1; k <= N; k++) Y[k] = Math.max(Y[k], Y[k - 1] - dg);
    for (let k = N - 1; k >= 0; k--) Y[k] = Math.max(Y[k], Y[k + 1] - dg);
    // the access ramps: from the road shoulder at `grade`
    const gr = WORKS.grade * span;
    for (let k = 0; k <= N; k++) Y[k] = Math.min(Y[k], RY[0] + gr * k);
    if (ramp1) for (let k = 0; k <= N; k++) Y[k] = Math.min(Y[k], RY[N] + gr * (N - k));
  };
  const Y = new Float64Array(n0);
  profile(maxN, false, Y);
  // where the ramp meets the sky deck
  let r0 = 1;
  while (r0 < maxN && RY[0] + WORKS.grade * span * r0 < tgt(r0, maxN) - 0.5) r0++;
  let N = 0, f0 = 0, f1 = 0, cA = 0, pA = 0, rA = 0, r1 = 0;
  if (pattern === 'A') {
    f0 = r0 + rng.int(4, 11);
    cA = rng.int(3, 6);
    pA = rng.int(4, 9);
    rA = rng.int(3, 6);
    N = f0 + cA + pA + rA + 8; // + room to grow
  } else if (pattern === 'C') {
    f0 = r0 + rng.int(14, 30);
    cA = 1;
    pA = rng.int(6, 14);
    rA = 2;
    N = f0 + cA + pA + rA + 4;
  } else {
    f0 = r0 + rng.int(2, 6);
    const gap = rng.int(1, 3);
    f1 = r0 + rng.int(2, 6); // the far ramp is about as long (re-measured below)
    N = f0 + gap + f1;
  }
  if (N > maxN) {
    if (pattern === 'B') return null;
    N = maxN;
    if (f0 + 3 > N) return null;
  }
  if (pattern === 'B') {
    if (fill(N, true) <= N) return null;
    profile(N, true, Y);
    r1 = 1;
    while (r1 < N && RY[N] + WORKS.grade * span * r1 < tgt(N - r1, N) - 0.5) r1++;
    if (N - f1 - f0 < 1 || f1 < r1 + 2) return null;
  } else {
    if (fill(N, false) <= N) return null;
    profile(N, false, Y);
  }
  const n = N + 1;
  const x = PX.slice(0, n), z = PZ.slice(0, n), g = PG.slice(0, n), s = PS.slice(0, n), l = PL.slice(0, n), y = Y.slice(0, n);
  const dx = new Float32Array(n), dz = new Float32Array(n);
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let k = 0; k < n; k++) {
    const a = Math.max(0, k - 1), b = Math.min(N, k + 1);
    const ddx = x[b] - x[a], ddz = z[b] - z[a];
    const dl = Math.sqrt(ddx * ddx + ddz * ddz) || 1;
    dx[k] = ddx / dl;
    dz[k] = ddz / dl;
    minX = Math.min(minX, x[k]);
    maxX = Math.max(maxX, x[k]);
    minZ = Math.min(minZ, z[k]);
    maxZ = Math.max(maxZ, z[k]);
  }
  // girder yard: on the ground outside the axis, around pier 3 (beside the ramp)
  const yk = Math.min(N, 4);
  // outward = the axis' right (the axis runs with the traffic of its side, offset to that side)
  const yx = x[yk] - dz[yk] * 28, yz = z[yk] + dx[yk] * 28;
  const yard = { x: yx, z: yz, y: H(yx, yz), yaw: Math.atan2(dx[yk], dz[yk]) };
  const cranes: number[] = [];
  if (pattern !== 'B') {
    const nc = rng.int(1, 3);
    for (let q = 0; q < nc; q++) cranes.push(Math.min(N, f0 + 2 + q * 4));
  } else cranes.push(f0 + 1);
  const ea = getNode(r.desc.a.key), eb = getNode(r.desc.b.key);
  const nm = (dir > 0 ? eb : ea)?.name ?? 'Highway';
  const site: WorksSite = {
    id: `w${(kh >>> 0).toString(36)}`, key: r.key, name: `${nm} ${NAMES[hash32(seed, kh, 5) % NAMES.length]} Works`, pattern, side, dir, n, x, z, y, g, s, l, dx, dz,
    f0, f1, cA, pA, rA, r0, r1, gap: pattern === 'B' ? { k0: f0, k1: N - f1, len: len2(x[N - f1] - x[f0], z[N - f1] - z[f0]) } : null,
    yard, cranes, minX: minX - 30, minZ: minZ - 30, maxX: maxX + 30, maxZ: maxZ + 30,
    foot0: s[0], foot1: pattern === 'B' ? s[N] : NaN,
  };
  return site;
}

// ───────────────────────────── terrain corridors (N06-b) ─────────────────────────────
/** clearance strip half width beyond the deck edge (m) and the girder-yard pad half sizes */
const RAMP_MARGIN = 2;
const YARD_HALF_L = 25;
const YARD_HALF_W = 13;

/**
 * T5-N06-b · corridor strips of a works site for corridorsInRect (PURE, ABSOLUTE, worker-safe; reserved like
 * `airportPadSegments`): the low access ramp(s) up to two piers past where they reach the sky deck as 'bridge'
 * strips (natural ground, never above the deck top: no hill pokes through the ramp, no trees under it) and the girder
 * yard as a level 'road' pad at its own height (gravel, no trees). The high viaduct keeps its trees and terrain.
 */
export function worksCorridorSegments(r: EdgeRoute, minX: number, minZ: number, maxX: number, maxZ: number, out: CorridorSegment[]): void {
  if (!WORKS.on || isMinor(r.cls) || !worksRoll(r.desc.ref)) return;
  const w = worksSiteOf(r);
  if (!w || w.maxX < minX || w.minX > maxX || w.maxZ < minZ || w.minZ > maxZ) return;
  const N = w.n - 1;
  const hw = WORKS.width / 2 + RAMP_MARGIN;
  // ya = deck top + 2.4: carve's bridge clamp keeps the ground ≤ deck − 0.1 (never touches the road formation at the foot)
  const strip = (k0: number, k1: number) => {
    for (let k = Math.max(0, k0); k < Math.min(N, k1); k++) {
      const ax = w.x[k], az = w.z[k], bx = w.x[k + 1], bz = w.z[k + 1];
      if (Math.max(ax, bx) + hw < minX || Math.min(ax, bx) - hw > maxX) continue;
      if (Math.max(az, bz) + hw < minZ || Math.min(az, bz) - hw > maxZ) continue;
      out.push({ ax, az, bx, bz, ya: w.y[k] + 2.4, yb: w.y[k + 1] + 2.4, halfWidth: hw, kind: 'bridge' });
    }
  };
  strip(0, w.r0 + 2);
  if (w.pattern === 'B') strip(N - w.r1 - 2, N);
  const y = w.yard;
  const fx = Math.sin(y.yaw) * YARD_HALF_L, fz = Math.cos(y.yaw) * YARD_HALF_L;
  if (y.x + YARD_HALF_L + YARD_HALF_W >= minX && y.x - YARD_HALF_L - YARD_HALF_W <= maxX && y.z + YARD_HALF_L + YARD_HALF_W >= minZ && y.z - YARD_HALF_L - YARD_HALF_W <= maxZ)
    out.push({ ax: y.x - fx, az: y.z - fz, bx: y.x + fx, bz: y.z + fz, ya: y.y, yb: y.y, halfWidth: YARD_HALF_W, kind: 'road' });
}
