import { CONFIG } from '../../config';
import type { CorridorSegment } from '../../core/genTypes';
import { hash32, hashString } from '../../core/rng';
import { insideAirportPad } from '../../features/airports/gen';
import { edgesNearRect, isMinor, nearHome, type EdgeRef } from './lattice';
import { H, checkSeed, lakeAt, onSeedChange, seaDist } from './terrainSample';
import { knotTopo } from './knot';
import { worksRoll } from './works';
import { K_ROAD, halfPavedAt, laneStart, laneWOf, outerOf, type EdgeRoute } from './route';
import { TOLL_HOOK, type TollCut } from './tollHook';

/**
 * T5-N08 · Gridlock Gate (PURE, worker-safe, ABSOLUTE coordinates): mega toll plazas on long straight highway edges.
 *
 * Placement (`tollOf(route)`, memo per route): a lattice HIGHWAY edge (no mega / sky / causeway / works edge) of
 * route length ≥ `minLen` that rolls `hash(seed, edge key, 'toll') < chance` (or is a guarantee edge: the east trunk's
 * 3rd lattice edge and the north trunk's 2nd) gets one plaza on its best `straight` m window of plain road (no bridge /
 * tunnel / water, |grade| < maxGrade, curvature radius > minRadius, clear of knots / exits / junctions, rest stops,
 * jumps, kickers and gantries, away from the sea, lakes, airports and home). Among the valid windows the one farthest
 * along the OUTBOUND carriageway wins (the longest holiday jam behind it).
 *
 * Cross-section per side σ (σ = +1: right of +s, traffic travels +s): the K carriageway lanes keep their lines and get
 * slim ETC booths on 1.2 m islands on their lane lines; beyond the carriageway the pavement fans out to (booths − K)
 * cash / ETC booth lanes of `pitch` m on 2 m islands. Stations (σ = +1): taper out [s0, b0] (tapOut m), booth zone
 * [b0, b1], taper in [b1, b1 + tapIn], then plain road to s1; σ = −1 mirrors it (its taper out is [b1, s1]).
 * The route is split at s0 / s1 (TOLL_HOOK cuts → knotCutsOf): the feature adds one R04 booth road per fan booth.
 * chunkBuild opens the guardrails over [s0, s1] (`tollRailGap`); corridorsInRect levels the pad (`tollCorridorSegments`).
 */

export const TOLL = {
  on: true as boolean,
  chance: 0.22,
  /** route length an edge needs (m) */
  minLen: 2600,
  /** stretch of plain road the plaza sits in the middle of (m); guarantee edges accept `straightMin`. Everything
   *  follows the route by station / lateral, so a gentle curve is fine: R ≥ minRadius keeps the inner side of a
   *  143 m-wide fan sane (probe: ~60 % of the highway edges near home have such a run, ~0 % a 1.4 km 2 % straight). */
  straight: 680,
  straightMin: 640,
  maxGrade: 0.06,
  minRadius: 450,
  /** stations: taper out, booth zone, taper in (m) */
  tapOut: 260,
  booth: 120,
  tapIn: 170,
  /** booth lanes per side (carriageway lanes included) */
  booths: 24,
  /** fan booth lane pitch (m) and island widths */
  pitch: 6,
  islandCw: 1.2,
  islandFan: 2,
  /** paved apron beyond the last island (m) */
  apron: 4,
  /** clear zones at the edge ends (m from the node) */
  knotClear: 1250,
  nodeClear: 600,
  exitClear: 700,
  /** relief allowed between the road and the pad corners (m) */
  relief: 40,
  /** holiday jam length behind the plaza (m, clamped to the route) */
  jam: 4000,
  /** tower beyond the outer apron (m) */
  towerOff: 34,
};

export interface TollGate {
  id: string;
  /** route (edge) key */
  key: string;
  name: string;
  guaranteed: boolean;
  /** σ of the outbound (holiday jam) side: +1 = right of +s (travels +s) */
  out: number;
  /** cut stations (window ends) */
  s0: number;
  s1: number;
  /** booth zone */
  b0: number;
  b1: number;
  bc: number;
  /** carriageway lanes per direction */
  K: number;
  /** |l| of each booth lane's centre / its island's centre / island width (index 0 = innermost) */
  lat: Float64Array;
  isl: Float64Array;
  islW: Float64Array;
  /** |l| of the carriageway's paved edge and of the plaza's outer apron edge at the booths */
  a2: number;
  half: number;
  /** ABSOLUTE centre on the centreline at bc, road height, unit tangent (+s) */
  cx: number;
  cy: number;
  cz: number;
  tx: number;
  tz: number;
  /** booth kind per side and lane: 0 ETC (green arrow, rolls), 1 cash (stop), 2 closed (red X); [σ+ lanes…, σ− lanes…] */
  kind: Uint8Array;
  /** toll tower (σ side, |l|, station) */
  towerSide: number;
  towerL: number;
  towerS: number;
  /** jam on the out side: stations [jamA, jamB] (jamB = the taper start for the outbound traffic) */
  jamA: number;
  jamB: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

/** Rejection counters (debug / tuning, per thread). */
export const tollStats = { built: 0, short: 0, clear: 0, window: 0, pad: 0, ok: 0, bad: { kind: 0, grade: 0, curve: 0, busy: 0, cand: 0 } };

const memo = new WeakMap<EdgeRoute, TollGate | null>();
const byKey = new Map<string, TollGate>();
onSeedChange(() => byKey.clear());

/** Guarantee edges: the east trunk (row 0) and the north trunk (column 0), lattice cells 2 … 5 out (≥ ~8 km from
 *  home): every one tries for a plaza (no hash roll, relaxed window rules), so the trunks get one or more. */
export const TOLL_GUARANTEE = ['2,0>3,0', '3,0>4,0', '4,0>5,0', '5,0>6,0', '0,2>0,3', '0,3>0,4', '0,4>0,5', '0,5>0,6'];

/** Seeded toll roll of a lattice highway edge (cheap: no route needed). */
export function tollRoll(e: EdgeRef): boolean {
  if (!TOLL.on || isMinor(e.cls) || e.mega || e.sky || e.causeway || e.vista || e.pass || e.water > 200) return false;
  if (TOLL_GUARANTEE.includes(e.key)) return true;
  if (worksRoll(e)) return false; // a viaduct works site owns this edge
  return hash32(CONFIG.game.seed, hashString(e.key), 0x70114) / 4294967296 < TOLL.chance;
}

/** Edges near (ax, az) (ABSOLUTE) that roll a toll plaza (the route may still reject it). */
export function tollEdgesNear(ax: number, az: number, r: number): EdgeRef[] {
  checkSeed();
  const out: EdgeRef[] = [];
  for (const e of edgesNearRect(ax - r, az - r, ax + r, az + r, 0)) if (tollRoll(e)) out.push(e);
  return out;
}

/** The toll plaza of a routed highway edge (memoized per route; null = none). */
export function tollOf(r: EdgeRoute): TollGate | null {
  const m = memo.get(r);
  if (m !== undefined) return m;
  let g: TollGate | null = null;
  try {
    g = build(r);
  } catch {
    g = null;
  }
  memo.set(r, g);
  if (g) byKey.set(g.key, g);
  return g;
}

/** Last plaza computed for an edge key (main thread: lookups by id / key). */
export function tollByKey(key: string): TollGate | null {
  return byKey.get(key) ?? null;
}

/** Outer pavement |l| of side σ at station s (the carriageway edge a2 outside the window). */
export function tollHalfAt(g: TollGate, s: number, side: number): number {
  return g.a2 + (g.half - g.a2) * tollFan(g, s, side);
}

/** Fan factor 0..1 of side σ at station s (smooth cubic tapers). */
export function tollFan(g: TollGate, s: number, side: number): number {
  const T = TOLL;
  if (s >= g.b0 && s <= g.b1) return 1;
  if (side > 0) {
    if (s < g.b0) return smooth01((s - g.s0) / T.tapOut);
    return smooth01(1 - (s - g.b1) / T.tapIn);
  }
  if (s > g.b1) return smooth01((g.s1 - s) / T.tapOut);
  return smooth01(1 - (g.b0 - s) / T.tapIn);
}

/** Booth kind of side σ lane q (0 ETC, 1 cash, 2 closed). */
export function tollKind(g: TollGate, side: number, q: number): number {
  return g.kind[(side > 0 ? 0 : TOLL.booths) + q];
}

/** chunkBuild: no guardrails / reflectors over the plaza window (both sides). */
export function tollRailGap(r: EdgeRoute, s: number): boolean {
  if (!TOLL.on || isMinor(r.cls)) return false;
  const g = tollOf(r);
  return !!g && s > g.s0 - 8 && s < g.s1 + 8;
}

function tollCuts(r: EdgeRoute): TollCut[] {
  const g = tollOf(r);
  if (!g) return [];
  return [
    { s: g.s0, key: `toll:${g.id}:a`, node: `toll:${g.id}`, arm: -1, k: 0 },
    { s: g.s1, key: `toll:${g.id}:b`, node: `toll:${g.id}`, arm: -1, k: 1 },
  ];
}
TOLL_HOOK.cuts = tollCuts;
TOLL_HOOK.window = (r) => {
  if (!TOLL.on || isMinor(r.cls) || !tollRoll(r.desc.ref)) return null;
  const g = tollOf(r);
  return g ? [g.s0, g.s1] : null;
};

// ───────────────────────────── route sampling ─────────────────────────────
export interface TollPt {
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
  bank: number;
}

/**
 * Route point at station s (interpolated), lateral l (+ right of +s): ABSOLUTE x / z, surface y, unit tangent. The
 * surface is the banked carriageway out to its paved edge, then blends back to the centreline height within 30 m (the
 * plaza pad is levelled at the centreline: a superelevated plane 143 m wide would float / sink metres).
 */
export function tollPointAt(r: EdgeRoute, s: number, l: number, out: TollPt): TollPt {
  const f = Math.max(0, Math.min(r.n - 1e-6, s / r.ds));
  const i = Math.floor(f), u = f - i;
  let tx = r.tx[i] + (r.tx[i + 1] - r.tx[i]) * u, tz = r.tz[i] + (r.tz[i + 1] - r.tz[i]) * u;
  const tl = Math.sqrt(tx * tx + tz * tz) || 1;
  tx /= tl;
  tz /= tl;
  const bank = r.bank[i] + (r.bank[i + 1] - r.bank[i]) * u;
  out.tx = tx;
  out.tz = tz;
  out.bank = bank;
  out.x = r.x[i] + (r.x[i + 1] - r.x[i]) * u - tz * l;
  out.z = r.z[i] + (r.z[i + 1] - r.z[i]) * u + tx * l;
  const e = halfPavedAt(r, s);
  const al = Math.abs(l);
  const lb = al <= e ? l : Math.sign(l) * e * Math.max(0, 1 - (al - e) / 30);
  out.y = r.y[i] + (r.y[i + 1] - r.y[i]) * u - bank * lb;
  return out;
}

function smooth01(t: number): number {
  const u = t < 0 ? 0 : t > 1 ? 1 : t;
  return u * u * (3 - 2 * u);
}

function clearAt(r: EdgeRoute, atA: boolean): number {
  if (atA ? r.exitA : r.exitB) return TOLL.exitClear;
  const node = atA ? r.desc.a.key : r.desc.b.key;
  return knotTopo(node) ? TOLL.knotClear : TOLL.nodeClear;
}

const NAMES = ['Gridlock Gate', 'Gridlock Gate', 'Gridlock Gate', 'Holiday Gate', 'Toll Gate'];
const _p: TollPt = { x: 0, y: 0, z: 0, tx: 0, tz: 1, bank: 0 };

function build(r: EdgeRoute): TollGate | null {
  checkSeed();
  const e = r.desc.ref;
  if (!tollRoll(e)) return null;
  const guaranteed = TOLL_GUARANTEE.includes(e.key);
  tollStats.built++;
  if (r.L < (guaranteed ? 2200 : TOLL.minLen) || r.lanes < 2) {
    tollStats.short++;
    return null;
  }
  const T = TOLL;
  const Ls = guaranteed ? T.straightMin : T.straight;
  const win = T.tapOut * 2 + T.booth; // s0 .. s1
  const sA = Math.max(clearAt(r, true), 200), sB = r.L - Math.max(clearAt(r, false), 200);
  if (sB - sA < Math.max(Ls, win + 20)) {
    tollStats.clear++;
    return null;
  }
  const n = r.n, ds = r.ds;
  // per-sample ok flags: plain dry road, flat, gently curved
  const bad = new Uint8Array(n + 1);
  const maxK = 1 / (guaranteed ? T.minRadius * 0.8 : T.minRadius);
  const look = Math.max(1, Math.round(30 / ds));
  for (let i = 0; i <= n; i++) {
    if (r.kind[i] !== K_ROAD || r.wl[i] === r.wl[i]) {
      bad[i] = 1;
      tollStats.bad.kind++;
    } else if (i < n && Math.abs(r.y[i + 1] - r.y[i]) / ds > T.maxGrade * (guaranteed ? 1.3 : 1)) {
      bad[i] = 1;
      tollStats.bad.grade++;
    }
    else if (i >= look && i + look <= n) {
      const a0 = Math.atan2(r.tx[i - look], r.tz[i - look]), a1 = Math.atan2(r.tx[i + look], r.tz[i + look]);
      let da = a1 - a0;
      while (da > Math.PI) da -= 2 * Math.PI;
      while (da < -Math.PI) da += 2 * Math.PI;
      if (Math.abs(da) / (2 * look * ds) > maxK) {
        bad[i] = 1;
        tollStats.bad.curve++;
      }
    }
  }
  // features on the route (rest stops, jumps, kickers, gantries) keep their own stretch
  const busy: number[] = [];
  const F = r.features;
  for (const x of F.rest) busy.push(x.s0 - 30, x.s1 + 30);
  for (const x of F.megas) busy.push(Math.min(x.sA, x.sEnd) - 100, Math.max(x.sA, x.sEnd) + 100);
  // (a kicker may launch you INTO the plaza: only the ramp itself keeps clear; sign gantries are dropped over the
  // plaza window by chunkBuild instead)
  for (const x of F.kickers) busy.push(Math.min(x.s, x.s + x.side * x.len) - 30, Math.max(x.s, x.s + x.side * x.len) + 30);
  // prefix sums of bad samples
  const pre = new Int32Array(n + 2);
  for (let i = 0; i <= n; i++) pre[i + 1] = pre[i] + bad[i];
  // outbound side: travels away from home (the node farther from the start city is the destination)
  const A = r.desc.a, B = r.desc.b;
  const out = B.x * B.x + B.z * B.z >= A.x * A.x + A.z * A.z ? 1 : -1;
  let best = NaN, bestScore = -Infinity;
  for (let c = sA + Ls / 2; c <= sB - Ls / 2; c += 20) {
    tollStats.bad.cand++;
    const i0 = Math.floor((c - Ls / 2) / ds), i1 = Math.min(n, Math.ceil((c + Ls / 2) / ds));
    if (pre[i1 + 1] - pre[i0] > 0) continue;
    let clash = false;
    for (let q = 0; q < busy.length; q += 2) if (busy[q] < c + Ls / 2 && busy[q + 1] > c - Ls / 2) clash = true;
    if (clash) {
      tollStats.bad.busy++;
      continue;
    }
    // the jam side's run-up (the longest jam behind the gate), mild preference for the middle
    const runUp = out > 0 ? c : r.L - c;
    const score = runUp - Math.abs(c - r.L / 2) * 0.15;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  if (best !== best) {
    tollStats.window++;
    return null;
  }
  const bc = best;
  const b0 = bc - T.booth / 2, b1 = bc + T.booth / 2;
  const s0 = b0 - T.tapOut, s1 = b1 + T.tapOut;
  // cross-section
  const K = r.lanes;
  const laneW = laneWOf(r.cls), a0 = laneStart(r.cls);
  const a2 = a0 + K * laneW + outerOf(r.cls);
  const NB = T.booths;
  const lat = new Float64Array(NB), isl = new Float64Array(NB), islW = new Float64Array(NB);
  for (let q = 0; q < NB; q++) {
    if (q < K) {
      lat[q] = a0 + (q + 0.5) * laneW;
      isl[q] = a0 + (q + 1) * laneW;
      islW[q] = T.islandCw;
    } else {
      const m = q - K + 1;
      lat[q] = a0 + K * laneW + (m - 0.5) * T.pitch;
      isl[q] = a0 + K * laneW + m * T.pitch;
      islW[q] = T.islandFan;
    }
  }
  const half = isl[NB - 1] + islW[NB - 1] / 2 + T.apron;
  // the pad: dry land, not too steep around it, clear of airports / home / water
  tollPointAt(r, bc, 0, _p);
  const cx = _p.x, cy = _p.y, cz = _p.z, tx = _p.tx, tz = _p.tz;
  const relief = guaranteed ? T.relief * 1.6 : T.relief;
  const towerSide = -out; // the tower stands on the inbound (empty) side
  const towerL = half + T.towerOff;
  for (const s of [s0, bc, s1]) {
    for (const l of [-(half + 20), 0, half + 20, towerSide * (towerL + 20)]) {
      tollPointAt(r, s, l, _p);
      const x = _p.x, z = _p.z;
      if (seaDist(x, z) < 160 || lakeAt(x, z) === lakeAt(x, z) || insideAirportPad(x, z, 120) || nearHome(x, z, 700) || Math.abs(H(x, z) - _p.y) > relief) {
        tollStats.pad++;
        return null;
      }
    }
  }
  // booth kinds (seeded): carriageway lanes ETC; fan lanes outbound mostly cash, inbound mostly ETC, a few closed
  const kh = hashString(r.key);
  const seed = CONFIG.game.seed;
  const kind = new Uint8Array(NB * 2);
  for (let sd = 0; sd < 2; sd++) {
    const side = sd === 0 ? 1 : -1;
    const outb = side === out;
    for (let q = 0; q < NB; q++) {
      if (q < K) {
        kind[sd * NB + q] = 0;
        continue;
      }
      const u = hash32(seed, kh, sd * 64 + q, 0x70115) / 4294967296;
      kind[sd * NB + q] = u < 0.12 ? 2 : u < (outb ? 0.8 : 0.45) ? 1 : 0;
    }
    // the outermost booth is always open (the truck / tanker lane runs to it)
    kind[sd * NB + NB - 1] = 1;
  }
  // the jam: outbound lanes behind the taper start
  const jamB = out > 0 ? s0 : s1;
  const jamA = out > 0 ? Math.max(150, jamB - T.jam) : Math.min(r.L - 150, jamB + T.jam);
  // bounds (plaza + tower + the jam's run)
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  const grow = (s: number, l: number) => {
    tollPointAt(r, s, l, _p);
    if (_p.x < minX) minX = _p.x;
    if (_p.x > maxX) maxX = _p.x;
    if (_p.z < minZ) minZ = _p.z;
    if (_p.z > maxZ) maxZ = _p.z;
  };
  for (const s of [s0, bc, s1]) for (const l of [-(half + 10), half + 10, towerSide * (towerL + 30)]) grow(s, l);
  tollStats.ok++;
  const id = `t${(kh >>> 0).toString(36)}`;
  const dest = out > 0 ? B : A;
  const nm = `${NAMES[hash32(seed, kh, 9) % NAMES.length]} · ${(dest.name || 'Highway').replace(/ Junction$/, '')}`;
  return {
    id, key: r.key, name: nm, guaranteed, out, s0, s1, b0, b1, bc, K, lat, isl, islW, a2, half, cx, cy, cz, tx, tz, kind,
    towerSide, towerL, towerS: bc, jamA, jamB, minX, minZ, maxX, maxZ,
  };
}

// ───────────────────────────── terrain corridors ─────────────────────────────
/**
 * Corridor strips of a toll plaza for corridorsInRect (PURE, ABSOLUTE, worker-safe): the whole window as level 'road'
 * strips at the road height, as wide as the widest side + a margin (cut / fill to the road: no trees, no scatter), plus
 * the tower + staff car park pad.
 */
export function tollCorridorSegments(r: EdgeRoute, minX: number, minZ: number, maxX: number, maxZ: number, out: CorridorSegment[]): void {
  if (!TOLL.on || isMinor(r.cls) || !tollRoll(r.desc.ref)) return;
  const g = tollOf(r);
  if (!g || g.maxX + 200 < minX || g.minX - 200 > maxX || g.maxZ + 200 < minZ || g.minZ - 200 > maxZ) return;
  const step = 30;
  const a = { ...(_p as TollPt) }, b = { ...(_p as TollPt) };
  for (let s = g.s0 - 60; s < g.s1 + 60; s += step) {
    const s2 = Math.min(g.s1 + 60, s + step);
    const hw = Math.max(tollHalfAt(g, s, 1), tollHalfAt(g, s, -1), tollHalfAt(g, s2, 1), tollHalfAt(g, s2, -1)) + 10;
    tollPointAt(r, s, 0, a);
    tollPointAt(r, s2, 0, b);
    if (Math.max(a.x, b.x) + hw < minX || Math.min(a.x, b.x) - hw > maxX || Math.max(a.z, b.z) + hw < minZ || Math.min(a.z, b.z) - hw > maxZ) continue;
    out.push({ ax: a.x, az: a.z, bx: b.x, bz: b.z, ya: a.y, yb: b.y, halfWidth: hw, kind: 'road' });
  }
  // tower + car park: a strip across from the plaza edge outward
  const sd = g.towerSide;
  tollPointAt(r, g.towerS, sd * (g.half + 4), a);
  tollPointAt(r, g.towerS, sd * (g.towerL + 34), b);
  const y = g.cy;
  if (!(Math.max(a.x, b.x) + 60 < minX || Math.min(a.x, b.x) - 60 > maxX || Math.max(a.z, b.z) + 60 < minZ || Math.min(a.z, b.z) - 60 > maxZ))
    out.push({ ax: a.x, az: a.z, bx: b.x, bz: b.z, ya: y, yb: y, halfWidth: 58, kind: 'road' });
}
