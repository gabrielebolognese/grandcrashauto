import { CONFIG } from '../../config';
import { isMinor } from './lattice';
import { K_BRIDGE, type EdgeRoute } from './route';

/**
 * S08 · breakable bridges: the PURE decomposition of a route's bridges (chunkBuild and the `bridges` feature both read
 * it, so the geometry tags, the colliders and the D03 segments always agree). For every K_BRIDGE run (rows a … b, land
 * abutments at both ends):
 *  - piers: the rows that get a pier (the R01 rule: every 48 m, ≥ 20 m from the abutments, never inside `noPier`),
 *  - supports in order: abutment a, piers, cable-stayed pylon anchors (R01-b sky crossings), abutment b,
 *  - deck pieces (breakable runs only): rows [p0, p1) cut at every support AND every chunk boundary (a piece always lives
 *    in one chunk), ≤ CONFIG.highway.bridgePieceLen m each.
 * Geometry / colliders of piece k carry tag k, those of pier j carry PIER_TAG + j (−1 = static road).
 */

export const SUP_ABUT = 0;
export const SUP_PIER = 1;
export const SUP_ANCHOR = 2;
/** Tag of pier j = PIER_TAG + j (deck piece k = k). */
export const PIER_TAG = 1 << 20;
/** S08-b: tag of the suspension main cable + hangers hung from pylon pier j = CABLE_TAG + j. */
export const CABLE_TAG = 1 << 22;

export interface BridgeRun {
  /** first / last row of the K_BRIDGE run (land abutments) */
  a: number;
  b: number;
  breakable: boolean;
  /** support rows a … b in order + their kinds (SUP_*) + pier ids (−1 for abutments / anchors) */
  supRow: number[];
  supKind: number[];
  supPier: number[];
}

export interface BridgePlan {
  runs: BridgeRun[];
  /** rows per streamed chunk (= Highways' split) */
  per: number;
  /** pier id → row, run index (every run, breakable or not) */
  pierRow: number[];
  pierRun: number[];
  /** row → pier id (−1 = none), rows 0 … n (drawn piers only: pylons are not in it) */
  rowPier: Int32Array;
  /** S08-b: pier id → index into r.pylons when that "pier" is a breakable cable-stayed pylon (−1 = a plain pier);
   *  pylon k → its pier id (−1 = an unbreakable anchor) */
  pierPylon: number[];
  pylonPier: number[];
  /** deck pieces of the breakable runs: rows [p0, p1), run index, span = index of the support on its left in run.supRow */
  p0: number[];
  p1: number[];
  pRun: number[];
  pSpan: number[];
  /** row → piece id (−1 = static) for the quad row i … i+1, rows 0 … n−1 */
  rowPiece: Int32Array;
  /** any breakable piece at all */
  any: boolean;
}

/** Rows per streamed chunk of a route (Highways.register uses this: chunk boundaries = piece boundaries). */
export function chunkRowsOf(r: EdgeRoute): number {
  return Math.max(8, Math.round((isMinor(r.cls) ? 2 : 1) * CONFIG.highway.chunkLen / r.ds));
}

const memo = new WeakMap<EdgeRoute, BridgePlan>();

export function bridgePlanOf(r: EdgeRoute): BridgePlan {
  let p = memo.get(r);
  if (!p) {
    p = build(r);
    memo.set(r, p);
  }
  return p;
}

function build(r: EdgeRoute): BridgePlan {
  const n = r.n, ds = r.ds, kind = r.kind;
  const per = chunkRowsOf(r);
  const rowPier = new Int32Array(n + 1).fill(-1);
  const rowPiece = new Int32Array(Math.max(1, n)).fill(-1);
  const plan: BridgePlan = { runs: [], per, pierRow: [], pierRun: [], rowPier, pierPylon: [], pylonPier: r.pylons.map(() => -1), p0: [], p1: [], pRun: [], pSpan: [], rowPiece, any: false };
  const spans = r.spans.filter((sp) => sp.kind === K_BRIDGE);
  if (!spans.length) return plan;
  const B = CONFIG.highway.bridges;
  const breakOn = B.breakable !== false;
  const minLen = B.minLen;
  const pieceLen = Math.max(8, B.pieceLen);
  const f = r.features;
  for (const sp of spans) {
    const a = Math.round(sp.s0 / ds), b = Math.round(sp.s1 / ds);
    if (b <= a) continue;
    const run: BridgeRun = { a, b, breakable: false, supRow: [a], supKind: [SUP_ABUT], supPier: [-1] };
    const ri = plan.runs.length;
    // piers: exactly the R01 rule chunkBuild always used (rows i with a 48 m boundary inside the quad i … i+1)
    for (let i = a; i < b; i++) {
      if (kind[i] !== K_BRIDGE || kind[i + 1] !== K_BRIDGE) continue;
      const s0 = i * ds, s1 = (i + 1) * ds;
      if (Math.floor(s1 / 48) === Math.floor(s0 / 48)) continue;
      let clear = true;
      for (let q = 0; q + 1 < r.noPier.length; q += 2) if (s1 > r.noPier[q] && s0 < r.noPier[q + 1]) clear = false;
      if (!clear || s0 - sp.s0 <= 20 || sp.s1 - s1 <= 20) continue;
      const id = plan.pierRow.length;
      plan.pierRow.push(i);
      plan.pierRun.push(ri);
      plan.pierPylon.push(-1);
      rowPier[i] = id;
      run.supRow.push(i);
      run.supKind.push(SUP_PIER);
      run.supPier.push(id);
    }
    // cable-stayed pylons (R01-b Narrows / Halcyon): the deck hangs there. S08-b: a pylon is a breakable support
    // (a pier id that chunkBuild.skyPylons tags its legs / stays / beams with; never in rowPier: no plain pier drawn)
    for (let pk = 0; pk < r.pylons.length; pk++) {
      const i = Math.round(r.pylons[pk] / ds);
      if (i <= a || i >= b || rowPier[i] >= 0 || run.supRow.includes(i)) continue;
      run.supRow.push(i);
      if (B.pylonsBreak !== false) {
        const id = plan.pierRow.length;
        plan.pierRow.push(i);
        plan.pierRun.push(ri);
        plan.pierPylon.push(pk);
        plan.pylonPier[pk] = id;
        run.supKind.push(SUP_PIER);
        run.supPier.push(id);
      } else {
        run.supKind.push(SUP_ANCHOR);
        run.supPier.push(-1);
      }
    }
    run.supRow.push(b);
    run.supKind.push(SUP_ABUT);
    run.supPier.push(-1);
    // keep the support arrays sorted by row (anchors were appended)
    const ord = run.supRow.map((_, k) => k).sort((x, y) => run.supRow[x] - run.supRow[y]);
    run.supRow = ord.map((k) => run.supRow[k]);
    run.supKind = ord.map((k) => run.supKind[k]);
    run.supPier = ord.map((k) => run.supPier[k]);
    // breakable: long enough, nothing built on the deck that would float (kickers, mega jumps, rest stops)
    const sA = a * ds - 30, sB = b * ds + 30;
    let clear = breakOn && (b - a) * ds >= minLen;
    for (const k of f.kickers) if (clear && k.s + k.len + 30 > sA && k.s - k.len - 30 < sB) clear = false;
    for (const m of f.megas) if (clear && Math.max(m.sA, m.sEnd) > sA && Math.min(m.sA, m.sEnd) < sB) clear = false;
    for (const rs of f.rest) if (clear && rs.s1 > sA && rs.s0 < sB) clear = false;
    run.breakable = clear;
    plan.runs.push(run);
    if (!clear) continue;
    // deck pieces: cut at supports + chunk boundaries, then ≤ pieceLen
    const cuts: number[] = [];
    for (const s of run.supRow) cuts.push(s);
    for (let c = Math.ceil((a + 1) / per) * per; c < b; c += per) cuts.push(c);
    cuts.sort((x, y) => x - y);
    let span = 0;
    for (let c = 0; c + 1 < cuts.length; c++) {
      const c0 = cuts[c], c1 = cuts[c + 1];
      if (c1 <= c0) continue;
      while (span + 1 < run.supRow.length - 1 && run.supRow[span + 1] <= c0) span++;
      const m = Math.max(1, Math.ceil(((c1 - c0) * ds) / pieceLen));
      let prev = c0;
      for (let q = 1; q <= m; q++) {
        const e = q === m ? c1 : Math.max(prev + 1, Math.min(c1 - (m - q), c0 + Math.round(((c1 - c0) * q) / m)));
        if (e <= prev) continue;
        const id = plan.p0.length;
        plan.p0.push(prev);
        plan.p1.push(e);
        plan.pRun.push(ri);
        plan.pSpan.push(span);
        for (let i = prev; i < e; i++) rowPiece[i] = id;
        prev = e;
      }
    }
    plan.any = plan.any || plan.p0.length > 0;
  }
  return plan;
}

/** Is the chunk [i0, i1] touching breakable rows? */
export function chunkHasPieces(p: BridgePlan, i0: number, i1: number): boolean {
  if (!p.any) return false;
  for (let i = i0; i < i1 && i < p.rowPiece.length; i++) if (p.rowPiece[i] >= 0) return true;
  return false;
}
