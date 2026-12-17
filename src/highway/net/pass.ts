import { CONFIG } from '../../config';
import { Rng, hash32, hashString } from '../../core/rng';
import { len2 } from '../../core/math';
import { insideAirportPad } from '../../features/airports/gen';
import { H, checkSeed, onSeedChange, roadStyleAt } from './terrainSample';
import { edgesNearRect, getNode, isMinor, nearHome, type EdgeDesc, type EdgeEnd, type EdgeRef, type MNode } from './lattice';
import { registerSpurSource, type SpurGate, type SpurSource } from './spurs';
import { K_BRIDGE, K_ROAD, K_TUNNEL, buildSegments, halfPavedMax, peekRoute, routeGen, storeRoute, type EdgeRoute, type Span } from './route';
import { PASS_HOOK } from './passHook';

/**
 * T5-N09 · Switchback Passes (PURE, worker-safe, ABSOLUTE coordinates).
 *
 * The highways tunnel through the mountains; the old road goes over them. A lattice highway edge that rolls a pass
 * (seeded `probability`, its chord crossing a ridge ≥ minRidge m over its ends, ≥ spacing m from the next roll) and
 * whose route really has a tunnel ≥ minTunnel m gets a narrow two-lane road over the ridge: from a foot gate 250 m
 * outside each portal it climbs the face in a LADDER of legs along the contour, joined by 180° hairpins (radius 9–14 m,
 * 1.5 % flattening), every leg ~21 m above the last (the legs are placed where the averaged terrain reaches their
 * height, so steep faces stack them 18–30 m apart: from a bend you look straight down onto the next five), crosses the
 * col (lowest point of the ridge within ±1.5 km of the tunnel axis) and drops the other side the same way.
 *
 * Output (`Pass`): the dense polyline (x, z, y, natural ground, per-sample kind + leg id), legs, numbered hairpins,
 * galleries, rockfall nets, snow slabs, summit car park / hut / mast / col kicker poses, runaway ramps, echo faces.
 * Network: pass edge `g:pass.<id>.a>g:pass.<id>.b` (class country, forced, `EdgeRef.pass`), both feet are spur gates
 * (spurs.ts joins each to the nearest junction in front: nav + traffic). route.ts takes the polyline as is (PASS_HOOK).
 * Main thread: the network worker computes pass cells (`passCellCompute`), `primePassCell` stores them; `known`
 * queries never compute. The feature (src/features/pass) can compute a cell sliced (`passCellGen`) for `pass go`.
 */

export const PASS_CELL = 4096;
/** m: every pass point lies within this of its highway edge's chord midpoint (cell queries pad by it). */
const REACH = 5200;

/** per-sample kinds (Pass.kind) */
export const PK_CUT = 0;
export const PK_LEDGE = 1;
export const PK_GALLERY = 2;
export const PK_HAIRPIN = 3;
export const PK_SUMMIT = 4;
export const PK_APPROACH = 5;

export interface PassLeg {
  /** order along the route (0 = first leg from foot A) */
  id: number;
  s0: number;
  s1: number;
  /** road height at the leg's middle */
  y: number;
  /** unit direction of increasing s */
  dx: number;
  dz: number;
  /** unit horizontal toward the valley (downhill) side */
  vx: number;
  vz: number;
  /** 0 = face A, 1 = face B */
  face: number;
}
export interface PassBend {
  /** 1..n along the route from foot A */
  num: number;
  s: number;
  x: number;
  z: number;
  y: number;
  r: number;
  /** unit outward (away from the turn centre) */
  ox: number;
  oz: number;
  face: number;
}
export interface PassNet {
  x: number;
  z: number;
  y: number;
  /** unit along the net (contour) and its downhill normal */
  ax: number;
  az: number;
  nx: number;
  nz: number;
  w: number;
  h: number;
  rocks: number;
  face: number;
}
export interface PassGallery {
  s0: number;
  s1: number;
  leg: number;
  face: number;
}
export interface PassSlab {
  x: number;
  z: number;
  y: number;
  nx: number;
  nz: number;
  w: number;
  gallery: number;
}
export interface PassPose {
  x: number;
  z: number;
  y: number;
  /** THREE yaw: local +Z faces (sin yaw, cos yaw) */
  yaw: number;
}
export interface PassRamp {
  /** route station where the ramp leaves the road */
  s: number;
  x: number;
  z: number;
  y: number;
  /** unit direction up the ramp */
  dx: number;
  dz: number;
  len: number;
  rise: number;
  face: number;
}
export interface PassFace {
  x: number;
  z: number;
  y: number;
  nx: number;
  nz: number;
}
export interface PassGate {
  x: number;
  z: number;
  y: number;
  /** out of the pass (toward the spur) */
  dx: number;
  dz: number;
}

export interface Pass {
  /** key-safe highway edge key */
  id: string;
  hwKey: string;
  name: string;
  /** summit (col) road height */
  alt: number;
  /** total climb from foot A to the col */
  climb: number;
  n: number;
  ds: number;
  L: number;
  x: Float64Array;
  z: Float64Array;
  y: Float64Array;
  g: Float32Array;
  kind: Uint8Array;
  /** leg id per sample (−1: approach / summit) */
  leg: Int16Array;
  legs: PassLeg[];
  bends: PassBend[];
  galleries: PassGallery[];
  slabs: PassSlab[];
  nets: PassNet[];
  faces: PassFace[];
  ramps: PassRamp[];
  /** station of the col */
  summitS: number;
  park: PassPose;
  hut: PassPose;
  mast: PassPose;
  kicker: PassPose;
  gateA: PassGate;
  gateB: PassGate;
  /** tunnel portals (ABSOLUTE, highway road height) */
  portalA: { x: number; z: number; y: number };
  portalB: { x: number; z: number; y: number };
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

const P = () => CONFIG.highway.pass;
/** Placement counters (debug / tuning; per thread). */
export const passStats = { cand: 0, win: 0, noTunnel: 0, ridge: 0, col: 0, feet: 0, faceA: 0, faceB: 0, water: 0, clear: 0, ok: 0 };

// ───────────────────────────── names ─────────────────────────────
const SYL_A = ['Ver', 'Aub', 'Mal', 'Tor', 'Gri', 'Bel', 'Cas', 'Mor', 'Ser', 'Lan', 'Fen', 'Val', 'Rin', 'Sol', 'Bra', 'Ost', 'Cal', 'Dun', 'Ise', 'Par'];
const SYL_B = ['ne', 'eta', 'ard', 'oz', 'ire', 'enc', 'alp', 'iso', 'ova', 'ent', 'oux', 'ega', 'olt', 'ain', 'esc', 'ula'];
const FORMS = ['COL DE LA {N}', 'PASSO {N}', '{N} PASS', 'COL DU {N}', 'PASO DEL {N}', '{N} SADDLE'];

function passName(seed: number, key: string): string {
  const r = Rng.from(seed, hashString(key), 0x4e414d45);
  const n = (r.pick(SYL_A) + r.pick(SYL_B)).toUpperCase();
  return r.pick(FORMS).replace('{N}', n);
}

// ───────────────────────────── candidates (cheap, memoized) ─────────────────────────────
const candMemo = new Map<string, number>();
const cells = new Map<number, Pass[]>();
const byId = new Map<string, Pass>();
onSeedChange(() => {
  candMemo.clear();
  cells.clear();
  byId.clear();
});
const ck = (i: number, j: number) => i * 100003 + j;

function trim<K, V>(m: Map<K, V>, lim: number): void {
  if (m.size <= lim) return;
  let n = m.size - Math.floor(lim * 0.75);
  for (const k of m.keys()) {
    m.delete(k);
    if (--n <= 0) break;
  }
}

/** Key-safe id of a highway edge key ("3,-2>4,-2" → "3_-2~4_-2"). */
export const passIdOf = (hwKey: string): string => hwKey.replace(/,/g, '_').replace(/>/g, '~').replace(/\./g, 'd');

/** Seeded roll + ridge pre-check of a highway edge (no route): the roll value in [0, 1), or −1 when not a candidate. */
function candidate(e: EdgeRef): number {
  const c = candMemo.get(e.key);
  if (c !== undefined) return c;
  let u = -1;
  const C = P();
  if (C.on && !isMinor(e.cls) && !e.mega && !e.sky && !e.causeway && e.water <= 0) {
    const v = hash32(CONFIG.game.seed, hashString(e.key), 0x70617373) / 4294967296;
    const A = getNode(e.a), B = getNode(e.b);
    if (v < C.probability && A && B) {
      const L = len2(B.x - A.x, B.z - A.z);
      if (L > C.minTunnel + 800 && !nearHome((A.x + B.x) / 2, (A.z + B.z) / 2, 2500)) {
        let top = -Infinity;
        for (let k = 1; k < 24; k++) {
          const t = k / 24;
          const h = H(A.x + (B.x - A.x) * t, A.z + (B.z - A.z) * t);
          if (h > top) top = h;
        }
        if (top - Math.max(A.baseY, B.baseY) >= C.minRidge) {
          u = v;
          passStats.cand++;
        }
      }
    }
  }
  candMemo.set(e.key, u);
  trim(candMemo, 6000);
  return u;
}

const realMemo = new Map<string, boolean>();
onSeedChange(() => realMemo.clear());

/** A candidate whose route really has a long tunnel (routes it: sliced). */
function* realCandidate(e: EdgeRef): Generator<void, boolean> {
  const c = realMemo.get(e.key);
  if (c !== undefined) return c;
  let ok = false;
  if (candidate(e) >= 0) {
    let r = peekRoute(e.key);
    if (r === undefined) {
      r = yield* routeGen(e.key);
      storeRoute(e.key, r);
    }
    if (r) for (const sp of r.spans) if (sp.kind === K_TUNNEL && sp.s1 - sp.s0 >= P().minTunnel && sp.s0 >= 200 && sp.s1 <= r.L - 200) ok = true;
  }
  realMemo.set(e.key, ok);
  trim(realMemo, 4000);
  return ok;
}

/** True when the edge has a long tunnel and no stronger such edge lies within `spacing` m. Sliced (routes). */
function* winner(e: EdgeRef): Generator<void, boolean> {
  const u = candidate(e);
  if (u < 0) return false;
  if (!(yield* realCandidate(e))) return false;
  const A = getNode(e.a), B = getNode(e.b);
  if (!A || !B) return false;
  const mx = (A.x + B.x) / 2, mz = (A.z + B.z) / 2;
  const S = P().spacing;
  for (const o of edgesNearRect(mx - S, mz - S, mx + S, mz + S, 0)) {
    if (o.key === e.key) continue;
    const uo = candidate(o);
    if (uo < 0) continue;
    const a = getNode(o.a), b = getNode(o.b);
    if (!a || !b) continue;
    if (len2((a.x + b.x) / 2 - mx, (a.z + b.z) / 2 - mz) >= S) continue;
    if ((uo < u || (uo === u && o.key < e.key)) && (yield* realCandidate(o))) return false;
  }
  return true;
}

// ───────────────────────────── geometry helpers ─────────────────────────────
interface Corner {
  x: number;
  z: number;
  r: number;
  /** 0 plain bend, 1 hairpin (first 90°), 3 hairpin (second 90°), 2 summit */
  tag: number;
  /** hairpin: index of the leg BEFORE it along the path; else −1 */
  leg: number;
  face: number;
}
interface Dense {
  x: number[];
  z: number[];
  s: number[];
  w: number[];
  /** 1 on a hairpin arc */
  hp: number[];
  /** leg id (−1 elsewhere) */
  leg: number[];
  /** hairpins: [corner index → s at arc mid, centre] */
  arcs: { s: number; cx: number; cz: number; r: number; tag: number; leg: number; face: number }[];
  /** leg straights: id → [s0, s1] */
  legRanges: Map<number, [number, number]>;
}

/**
 * Fillet a corner polyline (straights + circular arcs, radii clamped so every tangent fits) into dense points every
 * ~1 m. `segLeg[i]` = leg id of the straight P[i] → P[i+1] (−1 for none). The first `linA` m and last `linB` m stay
 * straight.
 */
function fillet(Pc: Corner[], segLeg: number[], linA: number, linB: number): Dense {
  const m = Pc.length;
  const dx = new Float64Array(m - 1), dz = new Float64Array(m - 1), sl = new Float64Array(m - 1);
  for (let i = 0; i < m - 1; i++) {
    const ex = Pc[i + 1].x - Pc[i].x, ez = Pc[i + 1].z - Pc[i].z;
    const l = len2(ex, ez) || 1e-6;
    dx[i] = ex / l;
    dz[i] = ez / l;
    sl[i] = l;
  }
  const T = new Float64Array(m), th = new Float64Array(m);
  for (let i = 1; i < m - 1; i++) {
    const c = Math.max(-1, Math.min(1, dx[i - 1] * dx[i] + dz[i - 1] * dz[i]));
    th[i] = Math.acos(c);
    T[i] = th[i] < 1e-3 ? 0 : Pc[i].r * Math.tan(Math.min(th[i], 3.0) / 2);
  }
  for (let i = 0; i < m - 1; i++) {
    const avail = sl[i] - (i === 0 ? linA : 0) - (i === m - 2 ? linB : 0);
    const need = (i >= 1 ? T[i] : 0) + (i + 1 <= m - 2 ? T[i + 1] : 0);
    if (need > avail && need > 0) {
      const k = Math.max(0, avail) / need;
      if (i >= 1) T[i] *= k;
      if (i + 1 <= m - 2) T[i + 1] *= k;
    }
  }
  const out: Dense = { x: [], z: [], s: [], w: [], hp: [], leg: [], arcs: [], legRanges: new Map() };
  let s = 0;
  let px = Pc[0].x, pz = Pc[0].z;
  const push = (x: number, z: number, w: number, hp: number, leg: number) => {
    s += len2(x - px, z - pz);
    px = x;
    pz = z;
    out.x.push(x);
    out.z.push(z);
    out.s.push(s);
    out.w.push(w);
    out.hp.push(hp);
    out.leg.push(leg);
  };
  out.x.push(px);
  out.z.push(pz);
  out.s.push(0);
  out.w.push(1);
  out.hp.push(0);
  out.leg.push(-1);
  const line = (bx: number, bz: number, leg: number) => {
    const l = len2(bx - px, bz - pz);
    const n = Math.max(1, Math.ceil(l));
    const ax = px, az = pz;
    const s0 = s;
    for (let k = 1; k <= n; k++) push(ax + ((bx - ax) * k) / n, az + ((bz - az) * k) / n, 1, 0, leg);
    if (leg >= 0) out.legRanges.set(leg, [s0, s]);
  };
  for (let i = 1; i < m - 1; i++) {
    const c = Pc[i];
    const Ax = c.x - dx[i - 1] * T[i], Az = c.z - dz[i - 1] * T[i];
    line(Ax, Az, segLeg[i - 1]);
    if (T[i] < 1e-3) continue;
    const R = T[i] / Math.tan(Math.min(th[i], 3.0) / 2);
    let nx = -dz[i - 1], nz = dx[i - 1];
    if (nx * dx[i] + nz * dz[i] < 0) {
      nx = -nx;
      nz = -nz;
    }
    const cx = Ax + nx * R, cz = Az + nz * R;
    const Bx = c.x + dx[i] * T[i], Bz = c.z + dz[i] * T[i];
    const a0 = Math.atan2(Az - cz, Ax - cx);
    const cr = (Ax - cx) * (Bz - cz) - (Az - cz) * (Bx - cx);
    const sg = cr >= 0 ? 1 : -1;
    const sweep = th[i];
    const n = Math.max(2, Math.ceil(R * sweep));
    const hpin = c.tag === 1 || c.tag === 3;
    const hp = hpin ? 1 : 0;
    const w = hpin ? 0.3 : c.tag === 2 ? 0.25 : 1;
    const sMid = s + (R * sweep) / 2;
    for (let k = 1; k <= n; k++) {
      const a = a0 + (sg * sweep * k) / n;
      push(cx + Math.cos(a) * R, cz + Math.sin(a) * R, w, hp, hpin ? c.leg : -1);
    }
    out.arcs.push({ s: sMid, cx, cz, r: R, tag: c.tag, leg: c.leg, face: c.face });
  }
  line(Pc[m - 1].x, Pc[m - 1].z, segLeg[m - 2]);
  return out;
}

/** Highway route point + unit tangent at station s. */
function hwAt(r: EdgeRoute, s: number): { x: number; z: number; y: number; tx: number; tz: number; k: number } {
  const f = Math.max(0, Math.min(r.n, s / r.ds));
  const i = Math.min(r.n - 1, Math.floor(f)), u = f - i;
  const tx = r.tx[i] + (r.tx[i + 1] - r.tx[i]) * u, tz = r.tz[i] + (r.tz[i + 1] - r.tz[i]) * u;
  const tl = len2(tx, tz) || 1;
  return { x: r.x[i] + (r.x[i + 1] - r.x[i]) * u, z: r.z[i] + (r.z[i + 1] - r.z[i]) * u, y: r.y[i] + (r.y[i + 1] - r.y[i]) * u, tx: tx / tl, tz: tz / tl, k: r.kind[Math.round(f)] };
}

// ───────────────────────────── one face (ladder) ─────────────────────────────
interface FacePlan {
  corners: Corner[];
  segLeg: number[];
  /** height controls: [corner-anchored kind, value] resolved after the fillet */
  legY: number[];
  yK0: number;
  nLegs: number;
  /** frame */
  ox: number;
  oz: number;
  fx: number;
  fz: number;
  cx: number;
  cz: number;
  D: number;
  Ll: number;
  /** t of each leg */
  t: number[];
  /** ramp: start corner (the leg-0 / approach corner) and the descending direction of leg 0 */
  k0x: number;
  k0z: number;
  rampDx: number;
  rampDz: number;
}

/**
 * Plan the ladder of one face: from the foot gate G (height yG) along the highway past the portal, then up the face
 * toward the col C. `legBase` = id of this face's first leg (route order is resolved by the caller).
 */
function* planFace(
  rng: Rng, G: PassGate, inX: number, inZ: number, O: { x: number; z: number }, Cx: number, Cz: number, yC: number, awayX: number, awayZ: number, face: number,
): Generator<void, FacePlan | null> {
  const C = P();
  const g = C.grade;
  let fx = Cx - O.x, fz = Cz - O.z;
  const D = len2(fx, fz);
  if (D < 220) return null;
  fx /= D;
  fz /= D;
  // contour direction; σ0 = the first leg heads AWAY from the highway (the start corner is on the far side)
  const cx = -fz, cz = fx;
  const sAway = cx * awayX + cz * awayZ >= 0 ? 1 : -1;
  const sigma0 = -sAway; // leg 0 runs back toward the highway side; its start corner sits on the away side
  const rAvg = 11.5;
  const lead = 60;
  const appLen = len2(O.x - G.x, O.z - G.z) + lead;
  const yK0 = G.y + 0.08 * appLen;
  const climb = yC - yK0;
  if (climb < 60) return null;
  let Ll = rng.range(150, 240);
  // leg k's middle at yK0 + V (k + ½); the last (half) leg ends ~(Ll/4 + 40) m of road below the col at the grade
  const top = (l: number) => g * (l / 4 + 40);
  let N = Math.min(C.maxLegs, Math.max(5, Math.round((climb - top(Ll)) / (g * (Ll + Math.PI * rAvg)) + 0.5)));
  const solve = (): number => {
    let v = (climb - top(Ll)) / (N - 0.5);
    for (let it = 0; it < 3; it++) {
      Ll = Math.max(80, Math.min(440, v / g - Math.PI * rAvg));
      v = (climb - top(Ll)) / (N - 0.5);
    }
    return v;
  };
  let V = solve();
  if (V / (Ll + Math.PI * rAvg) > 0.12) return null; // too tall a face for one ladder (legs would pass 440 m)
  const pt = (t: number, c: number, o: { x: number; z: number }) => {
    o.x = O.x + fx * t + cx * c;
    o.z = O.z + fz * t + cz * c;
  };
  const tmp = { x: 0, z: 0 };
  // averaged face profile (5 points across the ladder width) → running max
  const STEP = 10;
  const nT = Math.floor(D / STEP);
  const M = new Float64Array(nT + 1);
  for (let k = 0; k <= nT; k++) {
    let sum = 0;
    for (let q = -2; q <= 2; q++) {
      pt(k * STEP, (q * Ll) / 4, tmp);
      sum += H(tmp.x, tmp.z);
    }
    M[k] = Math.max(k ? M[k - 1] : -Infinity, sum / 5);
    if (k % 40 === 39) yield;
  }
  for (let attempt = 0; attempt < 6; attempt++) {
    const t: number[] = [];
    const rr: number[] = [];
    for (let k = 0; k < N; k++) rr.push(rng.range(9, 14));
    const yk: number[] = [];
    for (let k = 0; k < N; k++) yk.push(yK0 + V * (k + 0.5));
    let kk = 0;
    for (let k = 0; k < N; k++) {
      while (kk < nT && M[kk] < yk[k]) kk++;
      t.push(kk * STEP);
    }
    // spacing ≥ 2 r (the hairpin), first leg ≥ 34 m out, last leg ≥ 50 m short of the col
    t[0] = Math.max(t[0], 34);
    for (let k = 1; k < N; k++) t[k] = Math.max(t[k], t[k - 1] + 2 * rr[k - 1] + 0.5);
    const tMax = D - 50;
    if (t[N - 1] > tMax) {
      t[N - 1] = tMax;
      for (let k = N - 2; k >= 0; k--) t[k] = Math.min(t[k], t[k + 1] - 2 * rr[k] - 0.5);
    }
    if (t[0] < 30) {
      // too many legs for this face: fewer, taller, longer legs
      N = Math.max(4, N - 2);
      V = solve();
      if (attempt === 5 || N <= 4 || V / (Ll + Math.PI * rAvg) > 0.12) return null;
      continue;
    }
    // corners: G, G + lead, O' (below the start corner), K0 (leg 0 start), hairpins, top corner T, then (caller) C
    const corners: Corner[] = [];
    const segLeg: number[] = [];
    const add = (x: number, z: number, r: number, tag: number, leg: number, sl: number) => {
      corners.push({ x, z, r, tag, leg, face });
      segLeg.push(sl);
    };
    add(G.x, G.z, 0, 0, -1, -1);
    add(G.x + inX * lead, G.z + inZ * lead, 30, 0, -1, -1);
    const cS: number[] = [];
    for (let k = 0; k < N - 1; k++) {
      const sig = k % 2 === 0 ? sigma0 : -sigma0;
      cS.push(sig * (Ll / 2 + rr[k]) + rng.range(-7, 7));
    }
    const cStart = -sigma0 * (Ll / 2);
    pt(0, cStart, tmp);
    add(tmp.x, tmp.z, 25, 0, -1, -1);
    pt(t[0], cStart, tmp);
    const k0x = tmp.x, k0z = tmp.z;
    add(tmp.x, tmp.z, 14, 0, -1, 0); // the segment after K0 is leg 0
    for (let k = 0; k < N - 1; k++) {
      pt(t[k], cS[k], tmp);
      add(tmp.x, tmp.z, rr[k], 1, k, -1); // hairpin corner 1; segment to corner 2 = the turn
      pt(t[k + 1], cS[k], tmp);
      add(tmp.x, tmp.z, rr[k], 3, k, k + 1); // hairpin corner 2; the next segment = leg k + 1
    }
    pt(t[N - 1], 0, tmp);
    add(tmp.x, tmp.z, 16, 0, -1, -1); // top corner → straight to the col
    const legY: number[] = [];
    for (let k = 0; k < N; k++) legY.push(yK0 + V * (k + 0.5));
    return {
      corners, segLeg, legY, yK0, nLegs: N, ox: O.x, oz: O.z, fx, fz, cx, cz, D, Ll, t, k0x, k0z,
      rampDx: cx * sigma0 * -1, rampDz: cz * sigma0 * -1,
    };
  }
  return null;
}

// ───────────────────────────── one pass ─────────────────────────────
/** Build the pass over highway edge e (route hr), or null when the edge has no suitable tunnel / face. Sliced. */
export function* buildPassGen(e: EdgeRef, hr: EdgeRoute): Generator<void, Pass | null> {
  const C = P();
  const seed = CONFIG.game.seed;
  const rng = Rng.from(seed, hashString(e.key), 0x50415353);
  // the longest tunnel
  let tun: Span | null = null;
  for (const sp of hr.spans) if (sp.kind === K_TUNNEL && sp.s1 - sp.s0 >= C.minTunnel && (!tun || sp.s1 - sp.s0 > tun.s1 - tun.s0)) tun = sp;
  if (!tun || tun.s0 < 200 || tun.s1 > hr.L - 200) {
    passStats.noTunnel++;
    return null;
  }
  const P0 = hwAt(hr, tun.s0), P1 = hwAt(hr, tun.s1);
  let ux = P1.x - P0.x, uz = P1.z - P0.z;
  const Lt = len2(ux, uz) || 1;
  ux /= Lt;
  uz /= Lt;
  const vx = -uz, vz = ux;
  const yPort = Math.max(P0.y, P1.y);
  // ridge over the axis and the col (lowest ridge point within ±1.5 km, a little preference for the axis)
  let bestScore = Infinity, colX = 0, colZ = 0, colY = 0, colL = 0, ridge0 = 0;
  const nAlong = Math.max(8, Math.ceil(Lt / 60));
  for (let li = -12; li <= 12; li++) {
    const l = li * 125;
    let top = -Infinity, tx = 0, tz = 0;
    for (let k = 1; k < nAlong; k++) {
      const t = (k / nAlong) * Lt;
      const x = P0.x + ux * t + vx * l, z = P0.z + uz * t + vz * l;
      const h = H(x, z);
      if (h > top) {
        top = h;
        tx = x;
        tz = z;
      }
    }
    if (li === 0) ridge0 = top;
    if (top < yPort + 160) continue;
    const score = top + 0.06 * Math.abs(l);
    if (score < bestScore) {
      bestScore = score;
      colX = tx;
      colZ = tz;
      colY = top;
      colL = l;
    }
    if ((li & 3) === 3) yield;
  }
  if (ridge0 - yPort < C.minRidge || bestScore === Infinity) {
    passStats.ridge++;
    return null;
  }
  if (insideAirportPad(colX, colZ, 300) || nearHome(colX, colZ, 2000)) {
    passStats.col++;
    return null;
  }
  const side = Math.abs(colL) >= 150 ? Math.sign(colL) : rng.chance(0.5) ? 1 : -1;
  const hwHalf = halfPavedMax(hr.lanes, hr.cls);
  // feet: gates 250 m outside each portal, beside the highway on the col's side
  const foot = (s: number, dirSign: number): PassGate | null => {
    const q = hwAt(hr, s);
    if (q.k === K_TUNNEL) return null;
    const nx = -q.tz, nz = q.tx;
    const x = q.x + nx * side * (hwHalf + 42), z = q.z + nz * side * (hwHalf + 42);
    const h = H(x, z);
    if (h < 1.5 || insideAirportPad(x, z, 200)) return null;
    return { x, z, y: Math.max(h, q.y - 2), dx: -q.tx * dirSign, dz: -q.tz * dirSign };
  };
  // 250 m outside each portal (else the nearest offset that is open road on dry land)
  const footAt = (s0: number, sg: number): PassGate | null => {
    for (const d of [250, 190, 320, 140, 400]) {
      const s = s0 - sg * d;
      if (s < 40 || s > hr.L - 40) continue;
      const g0 = foot(s, sg);
      if (g0) return g0;
    }
    return null;
  };
  const GA = footAt(tun.s0, 1), GB = footAt(tun.s1, -1);
  if (!GA || !GB) {
    passStats.feet++;
    return null;
  }
  yield;
  // ladder origins just inside the portals (over the tube), beside the axis on the col's side
  // (pushed further in when the legs run along the axis: a leg must never hang back over the open portal)
  const origin = (Pp: { x: number; z: number }, dir: number) => {
    const o = { x: Pp.x + ux * dir * 70 + vx * side * 30, z: Pp.z + uz * dir * 70 + vz * side * 30 };
    let fx = colX - o.x, fz = colZ - o.z;
    const fl = len2(fx, fz) || 1;
    fx /= fl;
    fz /= fl;
    const along = Math.abs(-fz * ux + fx * uz); // |c · u|
    o.x += ux * dir * 140 * along;
    o.z += uz * dir * 140 * along;
    return o;
  };
  const OA = origin(P0, 1), OB = origin(P1, -1);
  // the face planner's "away from the highway" = away from the axis line toward the col side
  const fA = yield* planFace(rng, GA, -GA.dx, -GA.dz, OA, colX, colZ, colY, vx * side, vz * side, 0);
  if (!fA) {
    passStats.faceA++;
    return null;
  }
  const fB = yield* planFace(rng, GB, -GB.dx, -GB.dz, OB, colX, colZ, colY, vx * side, vz * side, 1);
  if (!fB) {
    passStats.faceB++;
    return null;
  }
  // ── full corner list: face A up, the col, face B down (reversed) ──
  const corners: Corner[] = [];
  const segLeg: number[] = [];
  const nA = fA.nLegs, nB = fB.nLegs;
  // leg ids in route order: A legs 0..nA−1, then B legs (top first) nA..nA+nB−1
  for (let i = 0; i < fA.corners.length; i++) {
    corners.push(fA.corners[i]);
    segLeg.push(fA.segLeg[i]);
  }
  corners.push({ x: colX, z: colZ, r: 45, tag: 2, leg: -1, face: -1 });
  segLeg.push(-1);
  // face B reversed: its corner i (going up) becomes going down; segment between reversed corners keeps the leg of
  // the original segment (original seg j = corner j → j + 1)
  const mB = fB.corners.length;
  const mapB = (legB: number) => (legB < 0 ? -1 : nA + (nB - 1 - legB));
  for (let i = mB - 1; i >= 0; i--) {
    const c = fB.corners[i];
    // a hairpin's "leg before it" along the reversed path is the higher leg of the pair: original leg k + 1
    corners.push({ ...c, leg: c.tag === 1 || c.tag === 3 ? mapB(c.leg + 1) : -1 });
    segLeg.push(i > 0 ? mapB(fB.segLeg[i - 1]) : -1);
  }
  // hairpin arcs of face A: "leg before" = k (already)
  const dense = fillet(corners, segLeg, 30, 30);
  yield;
  // ── heights: weighted interpolation between controls (foot gates, ladder starts, leg middles, the col) ──
  const ctrl: [number, number][] = [];
  const legMid = (id: number) => {
    const r = dense.legRanges.get(id);
    return r ? (r[0] + r[1]) / 2 : NaN;
  };
  ctrl.push([0, GA.y]);
  for (let k = 0; k < nA; k++) {
    const s = legMid(k);
    if (s === s) ctrl.push([s, fA.legY[k]]);
  }
  const sC = dense.arcs.find((a) => a.tag === 2)?.s ?? dense.s[dense.s.length - 1] / 2;
  ctrl.push([sC - 25, colY], [sC + 25, colY]);
  for (let k = nB - 1; k >= 0; k--) {
    const s = legMid(mapB(k));
    if (s === s) ctrl.push([s, fB.legY[k]]);
  }
  const Ld = dense.s[dense.s.length - 1];
  ctrl.push([Ld, GB.y]);
  ctrl.sort((a, b) => a[0] - b[0]);
  const nd = dense.x.length;
  const W = new Float64Array(nd);
  for (let j = 1; j < nd; j++) W[j] = W[j - 1] + (dense.s[j] - dense.s[j - 1]) * dense.w[j];
  const yd = new Float64Array(nd);
  {
    let c = 0;
    const Wat = (s: number) => {
      // W at station s (dense.s is monotone)
      let lo = 0, hi = nd - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (dense.s[mid] <= s) lo = mid;
        else hi = mid;
      }
      const u = (s - dense.s[lo]) / Math.max(1e-6, dense.s[hi] - dense.s[lo]);
      return W[lo] + (W[hi] - W[lo]) * Math.max(0, Math.min(1, u));
    };
    const cw = ctrl.map((q) => Wat(q[0]));
    for (let j = 0; j < nd; j++) {
      const s = dense.s[j];
      while (c < ctrl.length - 2 && s > ctrl[c + 1][0]) c++;
      const w0 = cw[c], w1 = cw[c + 1];
      const u = w1 > w0 ? Math.max(0, Math.min(1, (W[j] - w0) / (w1 - w0))) : 0;
      yd[j] = ctrl[c][1] + (ctrl[c + 1][1] - ctrl[c][1]) * u;
    }
  }
  // ── uniform resample (~3 m) ──
  const n = Math.max(8, Math.round(Ld / 3));
  const ds = Ld / n;
  const x = new Float64Array(n + 1), z = new Float64Array(n + 1), y = new Float64Array(n + 1);
  const g = new Float32Array(n + 1);
  const kind = new Uint8Array(n + 1);
  const leg = new Int16Array(n + 1);
  {
    let j = 0;
    for (let i = 0; i <= n; i++) {
      const s = i * ds;
      while (j < nd - 2 && dense.s[j + 1] < s) j++;
      const u = Math.max(0, Math.min(1, (s - dense.s[j]) / Math.max(1e-6, dense.s[j + 1] - dense.s[j])));
      x[i] = dense.x[j] + (dense.x[j + 1] - dense.x[j]) * u;
      z[i] = dense.z[j] + (dense.z[j + 1] - dense.z[j]) * u;
      y[i] = yd[j] + (yd[j + 1] - yd[j]) * u;
      const jj = u < 0.5 ? j : j + 1;
      leg[i] = dense.leg[jj];
      kind[i] = dense.hp[jj] ? PK_HAIRPIN : dense.leg[jj] >= 0 ? PK_CUT : PK_APPROACH;
    }
  }
  // natural ground (every 2nd sample)
  for (let i = 0; i <= n; i += 2) {
    g[i] = H(x[i], z[i]);
    if (i % 200 === 0) yield;
  }
  for (let i = 1; i <= n; i += 2) g[i] = i + 1 <= n ? (g[i - 1] + g[i + 1]) / 2 : H(x[i], z[i]);
  for (let i = 0; i <= n; i++) {
    if (g[i] < 0.8) {
      passStats.water++;
      return null; // the line wanders into water
    }
    if (Math.abs(i * ds - sC) < 30) kind[i] = PK_SUMMIT;
    else if (y[i] - g[i] > 8 && kind[i] !== PK_HAIRPIN) kind[i] = PK_LEDGE;
  }
  // ── clearance from the open highway (never across / onto its carriageway outside the tunnel) ──
  {
    const clr = hwHalf + 14;
    for (let i = 0; i <= hr.n; i += 2) {
      if (hr.kind[i] === K_TUNNEL) continue;
      const hx = hr.x[i], hz = hr.z[i];
      for (let k = 14; k <= n - 14; k += 2) {
        const ddx = x[k] - hx, ddz = z[k] - hz;
        if (ddx * ddx + ddz * ddz < clr * clr && Math.abs(y[k] - hr.y[i]) < 16) {
          passStats.clear++;
          return null;
        }
      }
      if (i % 400 === 0) yield;
    }
  }
  // ── legs, bends ──
  const legs: PassLeg[] = [];
  const nL = nA + nB;
  for (let id = 0; id < nL; id++) {
    const r = dense.legRanges.get(id);
    if (!r) continue;
    const i0 = Math.max(0, Math.min(n, Math.round(r[0] / ds))), i1 = Math.max(0, Math.min(n, Math.round(r[1] / ds)));
    let ddx = x[i1] - x[i0], ddz = z[i1] - z[i0];
    const dl = len2(ddx, ddz) || 1;
    ddx /= dl;
    ddz /= dl;
    const face = id < nA ? 0 : 1;
    const F = face === 0 ? fA : fB;
    legs.push({ id, s0: r[0], s1: r[1], y: y[Math.round((i0 + i1) / 2)], dx: ddx, dz: ddz, vx: -F.fx, vz: -F.fz, face });
  }
  const bends: PassBend[] = [];
  {
    const A = dense.arcs;
    for (let q = 0; q + 1 < A.length; q++) {
      const a = A[q], b = A[q + 1];
      if ((a.tag !== 1 && a.tag !== 3) || (b.tag !== 1 && b.tag !== 3) || a.leg !== b.leg) continue;
      // the U's apex: halfway between the two quarter turns, outward from their centres
      const s = (a.s + b.s) / 2;
      const i = Math.max(0, Math.min(n, Math.round(s / ds)));
      let ox = x[i] - (a.cx + b.cx) / 2, oz = z[i] - (a.cz + b.cz) / 2;
      const ol = len2(ox, oz) || 1;
      ox /= ol;
      oz /= ol;
      bends.push({ num: bends.length + 1, s, x: x[i], z: z[i], y: y[i], r: (a.r + b.r) / 2, ox, oz, face: s < sC ? 0 : 1 });
      q++;
    }
  }
  yield;
  // ── galleries (top two legs of each face) + snow slabs above them ──
  const galleries: PassGallery[] = [];
  const slabs: PassSlab[] = [];
  const pickGal = (ids: number[], face: number) => {
    for (const id of ids) {
      const L0 = legs.find((l) => l.id === id);
      if (!L0 || L0.s1 - L0.s0 < 90 || !rng.chance(0.75)) continue;
      const len = Math.min(L0.s1 - L0.s0 - 30, rng.range(70, 130));
      const mid = (L0.s0 + L0.s1) / 2 + rng.range(-0.15, 0.15) * (L0.s1 - L0.s0 - len);
      const gs0 = mid - len / 2, gs1 = mid + len / 2;
      galleries.push({ s0: gs0, s1: gs1, leg: id, face });
      for (let k = Math.max(0, Math.floor(gs0 / ds)); k <= Math.min(n, Math.ceil(gs1 / ds)); k++) if (kind[k] !== PK_HAIRPIN) kind[k] = PK_GALLERY;
      const im = Math.round(mid / ds);
      const sx = x[im] - L0.vx * 46, sz = z[im] - L0.vz * 46;
      slabs.push({ x: sx, z: sz, y: H(sx, sz), nx: L0.vx, nz: L0.vz, w: len * 0.9, gallery: galleries.length - 1 });
    }
  };
  pickGal([nA - 1, nA - 2], 0);
  pickGal([nA, nA + 1], 1);
  // ── rockfall nets: 2–5 per face, on the slope above a leg (between it and the next one up) ──
  const nets: PassNet[] = [];
  const netsOf = (F: FacePlan, face: number) => {
    const cnt = Math.min(F.nLegs - 1, rng.int(2, 5));
    for (let q = 0; q < cnt; q++) {
      const k = Math.min(F.nLegs - 1, Math.floor(F.nLegs * (0.35 + (0.6 * (q + 0.5)) / cnt)));
      const tN = k < F.nLegs - 1 ? (F.t[k] + F.t[k + 1]) / 2 : (F.t[k] + F.D) / 2;
      const c = rng.range(-0.35, 0.35) * F.Ll;
      const nx0 = F.ox + F.fx * tN + F.cx * c, nz0 = F.oz + F.fz * tN + F.cz * c;
      // keep the posts off the roads (a leg is 2r..30 m away): step uphill when too close
      nets.push({ x: nx0, z: nz0, y: H(nx0, nz0), ax: F.cx, az: F.cz, nx: -F.fx, nz: -F.fz, w: rng.range(30, 52), h: rng.range(4, 6), rocks: rng.int(40, 80), face });
    }
  };
  netsOf(fA, 0);
  netsOf(fB, 1);
  // ── summit: car park beside the col, hut, mast up the ridge, kicker at the car park's valley end (face A side) ──
  const iC = Math.max(1, Math.min(n - 1, Math.round(sC / ds)));
  let ttx = x[iC + 1] - x[iC - 1], ttz = z[iC + 1] - z[iC - 1];
  const tl = len2(ttx, ttz) || 1;
  ttx /= tl;
  ttz /= tl;
  let px = -ttz, pz = ttx;
  // park on the side away from the steeper ridge rise
  if (H(x[iC] + px * 40, z[iC] + pz * 40) > H(x[iC] - px * 40, z[iC] - pz * 40)) {
    px = -px;
    pz = -pz;
  }
  const yawOf = (dx: number, dz: number) => Math.atan2(dx, dz);
  const parkX = x[iC] + px * 24, parkZ = z[iC] + pz * 24;
  const park: PassPose = { x: parkX, z: parkZ, y: y[iC], yaw: yawOf(ttx, ttz) };
  const hut: PassPose = { x: parkX + px * 16 + ttx * 14, z: parkZ + pz * 16 + ttz * 14, y: y[iC], yaw: yawOf(-px, -pz) };
  const mx = x[iC] - px * 70, mz = z[iC] - pz * 70;
  const mast: PassPose = { x: mx, z: mz, y: H(mx, mz), yaw: 0 };
  // kicker: at the car park's end toward face A, pointing down the face (−f_A)
  const kx = parkX - ttx * 26, kz = parkZ - ttz * 26;
  const kicker: PassPose = { x: kx, z: kz, y: y[iC], yaw: yawOf(-fA.fx, -fA.fz) };
  // ── runaway ramps: straight on from the bottom leg where the road turns onto the approach ──
  const ramps: PassRamp[] = [];
  const rampOf = (legId: number, face: number) => {
    const r = dense.legRanges.get(legId);
    const lg = legs.find((l) => l.id === legId);
    if (!r || !lg) return;
    // face A: the descending traffic leaves leg 0 at its START (s0); face B: the last leg at its END (s1)
    const sR = face === 0 ? r[0] : r[1];
    const i = Math.max(0, Math.min(n, Math.round(sR / ds)));
    const sg = face === 0 ? -1 : 1;
    const len = 150;
    ramps.push({ s: sR, x: x[i], z: z[i], y: y[i], dx: lg.dx * sg, dz: lg.dz * sg, len, rise: len * 0.12, face });
  };
  rampOf(0, 0);
  rampOf(nL - 1, 1);
  // ── echo faces: the two ladder faces + the valley walls 700 m out along the axis ──
  const faces: PassFace[] = [];
  for (const F of [fA, fB]) {
    const t = F.D * 0.5;
    const fx0 = F.ox + F.fx * t, fz0 = F.oz + F.fz * t;
    faces.push({ x: fx0, z: fz0, y: H(fx0, fz0), nx: -F.fx, nz: -F.fz });
  }
  for (const sg of [-1, 1]) {
    const wx = colX + vx * sg * 900, wz = colZ + vz * sg * 900;
    faces.push({ x: wx, z: wz, y: H(wx, wz), nx: -vx * sg, nz: -vz * sg });
  }
  // bbox
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let i = 0; i <= n; i++) {
    if (x[i] < minX) minX = x[i];
    if (x[i] > maxX) maxX = x[i];
    if (z[i] < minZ) minZ = z[i];
    if (z[i] > maxZ) maxZ = z[i];
  }
  for (const q of [mast, hut, kicker, ...nets, ...slabs]) {
    minX = Math.min(minX, q.x - 60);
    maxX = Math.max(maxX, q.x + 60);
    minZ = Math.min(minZ, q.z - 60);
    maxZ = Math.max(maxZ, q.z + 60);
  }
  for (const r of ramps) {
    minX = Math.min(minX, r.x + r.dx * r.len - 20);
    maxX = Math.max(maxX, r.x + r.dx * r.len + 20);
    minZ = Math.min(minZ, r.z + r.dz * r.len - 20);
    maxZ = Math.max(maxZ, r.z + r.dz * r.len + 20);
  }
  const id = passIdOf(e.key);
  return {
    id, hwKey: e.key, name: passName(seed, e.key), alt: colY, climb: colY - GA.y,
    n, ds, L: Ld, x, z, y, g, kind, leg, legs, bends, galleries, slabs, nets, faces, ramps, summitS: sC,
    park, hut, mast, kicker, gateA: GA, gateB: GB,
    portalA: { x: P0.x, z: P0.z, y: P0.y }, portalB: { x: P1.x, z: P1.z, y: P1.y },
    minX, minZ, maxX, maxZ,
  };
}

// ───────────────────────────── cells ─────────────────────────────
const isEdgeMidIn = (e: EdgeRef, x0: number, z0: number): boolean => {
  const A = getNode(e.a), B = getNode(e.b);
  if (!A || !B) return false;
  const mx = (A.x + B.x) / 2, mz = (A.z + B.z) / 2;
  return mx >= x0 && mx < x0 + PASS_CELL && mz >= z0 && mz < z0 + PASS_CELL;
};

function remember(i: number, j: number, list: Pass[]): Pass[] {
  cells.set(ck(i, j), list);
  for (const p of list) byId.set(p.id, p);
  trim(cells, 600);
  trim(byId, 400);
  return list;
}

/** One pass cell (the passes whose highway edge's chord midpoint lies in it), time-sliced (routes highways). */
export function* passCellGen(i: number, j: number): Generator<void, Pass[]> {
  checkSeed();
  const hit = cells.get(ck(i, j));
  if (hit) return hit;
  const out: Pass[] = [];
  const x0 = i * PASS_CELL, z0 = j * PASS_CELL;
  if (P().on) {
    for (const e of edgesNearRect(x0, z0, x0 + PASS_CELL, z0 + PASS_CELL, 0)) {
      yield;
      if (!isEdgeMidIn(e, x0, z0) || !(yield* winner(e))) continue;
      yield;
      let r = peekRoute(e.key);
      if (r === undefined) {
        r = yield* routeGen(e.key);
        storeRoute(e.key, r);
      }
      if (!r) continue;
      passStats.win++;
      const p = yield* buildPassGen(e, r);
      if (p) {
        passStats.ok++;
        out.push(p);
      }
    }
  }
  out.sort((a, b) => (a.id < b.id ? -1 : 1));
  return remember(i, j, out);
}

/** Compute a cell synchronously (workers, the main thread's fallback without a worker). */
export function passCellCompute(i: number, j: number): Pass[] {
  const it = passCellGen(i, j);
  let r = it.next();
  while (!r.done) r = it.next();
  return r.value;
}

/** Main thread: a cell from the network worker (same pure code + seed + config → the terrain workers agree). */
export function primePassCell(i: number, j: number, list: Pass[], seed: number): void {
  if (seed !== CONFIG.game.seed) return;
  checkSeed();
  remember(i, j, list);
}

export function passCellKnown(i: number, j: number): boolean {
  return cells.has(ck(i, j));
}

export function passCellRange(minX: number, minZ: number, maxX: number, maxZ: number): { i0: number; i1: number; j0: number; j1: number } {
  return {
    i0: Math.floor((minX - REACH) / PASS_CELL),
    i1: Math.floor((maxX + REACH) / PASS_CELL),
    j0: Math.floor((minZ - REACH) / PASS_CELL),
    j1: Math.floor((maxZ + REACH) / PASS_CELL),
  };
}

function passCell(i: number, j: number, known: boolean): Pass[] | undefined {
  checkSeed();
  const hit = cells.get(ck(i, j));
  if (hit || known) return hit;
  return passCellCompute(i, j);
}

/** Known passes whose bbox meets the ABSOLUTE rect (main thread: primed cells only). */
export function passesInRect(minX: number, minZ: number, maxX: number, maxZ: number, known = true): Pass[] {
  const out: Pass[] = [];
  if (!P().on) return out;
  const g = passCellRange(minX, minZ, maxX, maxZ);
  for (let j = g.j0; j <= g.j1; j++)
    for (let i = g.i0; i <= g.i1; i++) {
      const list = passCell(i, j, known);
      if (!list) continue;
      for (const p of list) if (!(p.maxX < minX || p.minX > maxX || p.maxZ < minZ || p.minZ > maxZ)) out.push(p);
    }
  return out;
}

/** Known passes near an ABSOLUTE point (nearest summit first). */
export function passesKnownNear(x: number, z: number, r: number): Pass[] {
  const L = passesInRect(x - r, z - r, x + r, z + r, true);
  const d = (p: Pass) => {
    const i = Math.round(p.summitS / p.ds);
    return len2(p.x[i] - x, p.z[i] - z);
  };
  L.sort((a, b) => d(a) - d(b));
  return L;
}

export const passById = (id: string): Pass | null => byId.get(id) ?? null;

// ───────────────────────────── network ─────────────────────────────
const gateKey = (id: string, end: 'a' | 'b') => `g:pass.${id}.${end}`;
export const passEdgeKey = (p: Pass): string => `${gateKey(p.id, 'a')}>${gateKey(p.id, 'b')}`;

export function passEdgeRef(p: Pass): EdgeRef {
  const a = gateKey(p.id, 'a'), b = gateKey(p.id, 'b');
  return {
    key: `${a}>${b}`, a, b, cls: 'country', forced: true, coastal: null, sea: false, h: 0, water: 0,
    pass: { id: p.id, name: p.name, alt: p.alt, minX: p.minX, minZ: p.minZ, maxX: p.maxX, maxZ: p.maxZ },
  };
}

/** Pass edges near an ABSOLUTE rect (`known`: main thread, primed cells only). */
export function passEdgesNearRect(minX: number, minZ: number, maxX: number, maxZ: number, known: boolean): EdgeRef[] {
  const out: EdgeRef[] = [];
  for (const p of passesInRect(minX - 300, minZ - 300, maxX + 300, maxZ + 300, known)) out.push(passEdgeRef(p));
  return out;
}

function parseGate(key: string): [string, 'a' | 'b'] | null {
  if (!key.startsWith('g:pass.')) return null;
  const end = key.charAt(key.length - 1);
  if (key.charAt(key.length - 2) !== '.' || (end !== 'a' && end !== 'b')) return null;
  return [key.slice(7, -2), end];
}

export const isPassKey = (key: string): boolean => key.startsWith('g:pass.') && key.indexOf('>g:pass.') > 0;

/** A pass foot node (fixed height, departure direction out of the pass). */
export function passNode(key: string): MNode | null {
  const q = parseGate(key);
  const p = q ? byId.get(q[0]) : null;
  if (!q || !p) return null;
  const G = q[1] === 'a' ? p.gateA : p.gateB;
  return { key, x: G.x, z: G.z, baseY: G.y, kind: 'gate', name: p.name, i: NaN, j: NaN, fixedDir: { x: G.dx, z: G.dz }, fixedY: G.y };
}

export function passEdgeDesc(key: string): EdgeDesc | null {
  checkSeed();
  const k = key.indexOf('>');
  const q = parseGate(key.slice(0, k));
  const p = q ? byId.get(q[0]) : null;
  if (!p) return null;
  const a = passNode(gateKey(p.id, 'a')), b = passNode(gateKey(p.id, 'b'));
  if (!a || !b) return null;
  const end = (x: number, z: number): EdgeEnd => ({ dir: { x, z }, grade: 0, lin: 30, main: true, fork: 0, lanes: 1, exit: false, trim: 0 });
  return { ref: passEdgeRef(p), a, b, ya: p.gateA.y, yb: p.gateB.y, endA: end(-p.gateA.dx, -p.gateA.dz), endB: end(-p.gateB.dx, -p.gateB.dz), lanes: 1 };
}

// ───────────────────────────── the forced route (route.ts via PASS_HOOK) ─────────────────────────────
/** Pass-specific corridor strips appended to the route's own: car park pad, runaway ramps (rising gravel beds). */
function passExtraSegs(p: Pass, segs: number[]): void {
  const pk = p.park;
  const fx = Math.sin(pk.yaw), fz = Math.cos(pk.yaw);
  segs.push(pk.x - fx * 26, pk.z - fz * 26, pk.x + fx * 26, pk.z + fz * 26, pk.y - 0.05, pk.y - 0.05, 15, K_ROAD);
  for (const r of p.ramps) {
    const steps = 6;
    for (let k = 0; k < steps; k++) {
      const a = (r.len * k) / steps, b = (r.len * (k + 1)) / steps;
      segs.push(r.x + r.dx * a, r.z + r.dz * a, r.x + r.dx * b, r.z + r.dz * b, r.y + (r.rise * a) / r.len - 0.1, r.y + (r.rise * b) / r.len - 0.1, 6.5, K_ROAD);
    }
  }
}

function* passRouteGen(key: string, d: EdgeDesc): Generator<void, EdgeRoute | null> {
  const id = d.ref.pass?.id;
  const p = id ? byId.get(id) : null;
  if (!p) return null;
  const n = p.n;
  const tx = new Float32Array(n + 1), tz = new Float32Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const a = Math.max(0, i - 1), b = Math.min(n, i + 1);
    const ex = p.x[b] - p.x[a], ez = p.z[b] - p.z[a];
    const l = len2(ex, ez) || 1;
    tx[i] = ex / l;
    tz[i] = ez / l;
  }
  const kind = new Uint8Array(n + 1);
  for (let i = 0; i <= n; i++) kind[i] = p.kind[i] === PK_LEDGE ? K_BRIDGE : K_ROAD;
  // bridges (ledges) shorter than 30 m stay road (a fill)
  {
    let a = -1;
    for (let i = 0; i <= n + 1; i++) {
      const on = i <= n && kind[i] === K_BRIDGE;
      if (on && a < 0) a = i;
      if (!on && a >= 0) {
        if ((i - a) * p.ds < 30) for (let k = a; k < i; k++) kind[k] = K_ROAD;
        a = -1;
      }
    }
  }
  const spans: Span[] = [];
  {
    let s0 = 0;
    for (let i = 1; i <= n + 1; i++) {
      if (i > n || kind[i] !== kind[s0]) {
        spans.push({ s0: s0 * p.ds, s1: (i - 1) * p.ds, kind: kind[s0], side: 0 });
        s0 = i;
      }
    }
  }
  let maxGrade = 0;
  for (let i = 0; i < n; i++) maxGrade = Math.max(maxGrade, Math.abs(p.y[i + 1] - p.y[i]) / p.ds);
  yield;
  const route: EdgeRoute = {
    key, desc: d, n, ds: p.ds, L: p.L, x: p.x, z: p.z, tx, tz, y: p.y, g: p.g, wl: new Float32Array(n + 1).fill(NaN),
    bank: new Float32Array(n + 1), kind, spans, forkA: 0, forkB: 0, exitA: false, exitB: false, lanes: 1,
    features: { rest: [], kickers: [], megas: [], gantries: [], laybys: [], lightsA: false, lightsB: false },
    minX: 0, minZ: 0, maxX: 0, maxZ: 0, segs: new Float64Array(0), nSegs: 0,
    stats: { minRadius: 9, maxGrade, samples: 0, ms: 0, windows: 0 },
    cls: 'country', net: 'country', trimA: 0, trimB: 0, noPier: [], style: roadStyleAt(p.x[n >> 1], p.z[n >> 1]), crossings: [],
    styleA: roadStyleAt(p.x[0], p.z[0]), styleB: roadStyleAt(p.x[n], p.z[n]), pylons: [],
  };
  buildSegments(route);
  const extra: number[] = Array.from(route.segs);
  passExtraSegs(p, extra);
  route.segs = Float64Array.from(extra);
  route.nSegs = extra.length / 8;
  route.minX = Math.min(route.minX, p.minX);
  route.minZ = Math.min(route.minZ, p.minZ);
  route.maxX = Math.max(route.maxX, p.maxX);
  route.maxZ = Math.max(route.maxZ, p.maxZ);
  return route;
}
PASS_HOOK.route = passRouteGen;

/** The pass of a routed pass edge (null for every other route). */
export function passOfRoute(r: EdgeRoute): Pass | null {
  const id = r.desc.ref.pass?.id;
  return id ? byId.get(id) ?? null : null;
}

// ───────────────────────────── feet = spur gates ─────────────────────────────
const SOURCE: SpurSource = (minX, minZ, maxX, maxZ, out: SpurGate[], known) => {
  if (!P().on) return;
  for (const p of passesInRect(minX, minZ, maxX, maxZ, known)) {
    for (const [G, end] of [[p.gateA, 'a'], [p.gateB, 'b']] as const) {
      if (G.x < minX || G.x > maxX || G.z < minZ || G.z > maxZ) continue;
      out.push({ key: gateKey(p.id, end), x: G.x, z: G.z, y: G.y, dirX: G.dx, dirZ: G.dz, name: p.name, cls: 'country' });
    }
  }
};
registerSpurSource(SOURCE);

/** Station → sample helpers for the feature. */
export function passPointAt(p: Pass, s: number, out: { x: number; y: number; z: number; tx: number; tz: number }): void {
  const f = Math.max(0, Math.min(p.n, s / p.ds));
  const i = Math.min(p.n - 1, Math.floor(f)), u = f - i;
  out.x = p.x[i] + (p.x[i + 1] - p.x[i]) * u;
  out.z = p.z[i] + (p.z[i + 1] - p.z[i]) * u;
  out.y = p.y[i] + (p.y[i + 1] - p.y[i]) * u;
  let tx = p.x[i + 1] - p.x[i], tz = p.z[i + 1] - p.z[i];
  const l = len2(tx, tz) || 1;
  tx /= l;
  tz /= l;
  out.tx = tx;
  out.tz = tz;
}
