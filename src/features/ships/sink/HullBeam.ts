import { SHIPS_CFG } from '../config';
import type { ShipTemplate } from '../models/template';
import type { ShipFloat } from '../ShipFloat';

/**
 * SH03 · the hull girder of one intact ship (every `beamEvery` s). Station loads q = buoyancy − (structure + flood
 * water) g, balanced with the rigid-body inertia (d'Alembert: the body's heave / pitch acceleration is taken out, so
 * both sides of a joint give the same moment), bending moment at each hull-section joint
 *   M(j) = Σ_bow-side (q − m (a + α (z − z_cm))) (z − z_j) [+ the LCB arm of the buoyancy] × cos(trim),
 * minus the design still-water moment (the hull is built for that). Strength per joint = hullStrength (GN·m,
 * CONFIG.features.ships.types.<id>) × taper (1 midships → 0.3 at the ends) × weakening (× 0.6 while a section beside
 * it burns, × 0.2 for good after an explosion within 0.25 B). ratio > groanAt → groans, > 1 held breakHold → snaps.
 * Allocation free; ~20 stations × ≤ 7 joints.
 */
export class HullBeam {
  readonly nj: number;
  /** root z of each joint, its share of the length (0 stern … 1 bow), template joint id, the parts either side */
  readonly zj: Float32Array;
  readonly u: Float32Array;
  readonly ids: string[];
  readonly partA: Int16Array;
  readonly partB: Int16Array;
  /** permanent strength factor (explosions) */
  readonly weak: Float32Array;
  /** last |M − M0| (N·m), its share of the strength, seconds above 1 */
  readonly M: Float32Array;
  readonly ratio: Float32Array;
  readonly over: Float32Array;
  /** the most loaded joint (−1 = none) and its ratio */
  worst = -1;
  worstRatio = 0;
  private readonly M0: Float32Array;
  private readonly q: Float64Array;
  private readonly m: Float64Array;
  private readonly bz: Float64Array;
  private readonly L: number;
  private readonly cur: Float32Array;

  /**
   * `pieceK` (SH03-b): the girder of a broken piece holds × this (cracks run on from the tear): a broken tanker's long
   * halves bend again and snap into 3.
   */
  constructor(f: ShipFloat, readonly tpl: ShipTemplate, parts: readonly number[], pieceK = 1) {
    const hulls = parts.filter((k) => !!tpl.parts[k] && (tpl.parts[k].kind === 'hull' || tpl.parts[k].kind === 'cargo')).sort((a, b) => tpl.parts[a].z0 - tpl.parts[b].z0);
    const nj = Math.max(0, hulls.length - 1);
    this.nj = nj;
    this.zj = new Float32Array(nj);
    this.u = new Float32Array(nj);
    this.ids = [];
    this.partA = new Int16Array(nj);
    this.partB = new Int16Array(nj);
    this.weak = new Float32Array(nj).fill(Math.max(0.05, Math.min(1, pieceK)));
    this.M = new Float32Array(nj);
    this.ratio = new Float32Array(nj);
    this.over = new Float32Array(nj);
    this.M0 = new Float32Array(nj);
    this.cur = new Float32Array(nj);
    this.L = Math.max(1, tpl.bowZ - tpl.sternZ);
    for (let j = 0; j < nj; j++) {
      const a = tpl.parts[hulls[j]];
      const b = tpl.parts[hulls[j + 1]];
      this.zj[j] = (a.z1 + b.z0) / 2;
      this.u[j] = (this.zj[j] - tpl.sternZ) / this.L;
      this.ids.push(`${a.name}|${b.name}`);
      this.partA[j] = a.index;
      this.partB[j] = b.index;
    }
    this.q = new Float64Array(f.n);
    this.m = new Float64Array(f.n);
    this.bz = new Float64Array(f.n);
    // the design still-water moment (upright, at her marks, dry)
    this.moments(f, true, this.M0);
  }

  /** Midships strength (N·m) × taper at joint j (before weakening). */
  strength(j: number): number {
    const gn = SHIPS_CFG.types?.[this.tpl.type]?.hullStrength ?? 1;
    const u = this.u[j];
    return gn * 1e9 * (0.3 + 0.7 * (1 - Math.abs(2 * u - 1)));
  }

  /** An explosion at a root z (within 0.25 B of a joint: × weakBlast for good). */
  blast(z: number, B: number): void {
    for (let j = 0; j < this.nj; j++) if (Math.abs(this.zj[j] - z) <= Math.max(0.25 * B, 6)) this.weak[j] = Math.min(this.weak[j], SHIPS_CFG.weakBlast);
  }

  /**
   * Where a hull past the trim failsafe lets go: its most loaded joint when that one is near its limit, else the joint
   * nearest midships (a long stern half keeps air enough to stand up and hang before it goes). `uMid` = the middle of
   * a piece (SH03-b: a broken half snaps near ITS middle).
   */
  snapJoint(uMid = 0.5): number {
    if (this.worst >= 0 && this.worstRatio > 0.9) return this.worst;
    let best = -1;
    let bd = Infinity;
    for (let j = 0; j < this.nj; j++) {
      const d = Math.abs(this.u[j] - uMid);
      if (d < bd) {
        bd = d;
        best = j;
      }
    }
    return best;
  }

  /** The joint nearest a root z (−1 = none). */
  nearest(z: number): number {
    let best = -1;
    let bd = Infinity;
    for (let j = 0; j < this.nj; j++) {
      const d = Math.abs(this.zj[j] - z);
      if (d < bd) {
        bd = d;
        best = j;
      }
    }
    return best;
  }

  /** Station loads → balanced bending moment at every joint (out, N·m, signed: + = hogging at the joint). */
  private moments(f: ShipFloat, design: boolean, out: Float32Array): void {
    const n = f.n;
    const K = f.K;
    const g = SHIPS_CFG.gravity;
    const fl = f.fl;
    const q = this.q;
    const m = this.m;
    const bz = this.bz;
    let Q = 0;
    let Mt = 0;
    let mz = 0;
    for (let b = 0; b < n; b++) {
      const B = K * (design ? f.vol0[b] : f.imm[b] * f.vol[b]);
      let F = 0;
      if (!design) {
        const p = fl.binP[b];
        const s = fl.binS[b];
        if (p >= 0) F += K * fl.water[p] * fl.vshare[b];
        if (s >= 0) F += K * fl.water[s] * fl.vshare[b];
      }
      const W = f.wm[b] * g + F;
      q[b] = B - W;
      m[b] = f.wm[b] + F / g;
      bz[b] = B;
      Q += q[b];
      Mt += m[b];
      mz += m[b] * f.z[b];
    }
    if (Mt <= 0) {
      out.fill(0);
      return;
    }
    const zcm = mz / Mt;
    const dz = f.dz;
    let Mc = 0;
    let I = 0;
    for (let b = 0; b < n; b++) {
      const r = f.z[b] - zcm;
      Mc += q[b] * r + bz[b] * dz;
      I += m[b] * r * r;
    }
    const a = Q / Mt;
    const al = I > 0 ? Mc / I : 0;
    const ct = design ? 1 : Math.cos(f.pitch);
    for (let j = 0; j < this.nj; j++) {
      const zj = this.zj[j];
      let M = 0;
      for (let b = 0; b < n; b++) {
        const z = f.z[b];
        if (z <= zj) continue;
        M += (q[b] - m[b] * (a + al * (z - zcm))) * (z - zj) + bz[b] * dz;
      }
      // a hog (both ends hanging, the middle carried) bends the bow side down: M < 0 → report hog as +
      out[j] = -M * ct;
    }
  }

  /**
   * Evaluate now (dt = time since the last call). `burn[part]` > 0 = a section on fire. Returns the joint to break
   * (ratio held above 1 for breakHold s), else −1. `worst` / `worstRatio` = the most loaded joint.
   */
  evaluate(f: ShipFloat, dt: number, burn: Float32Array | null): number {
    const nj = this.nj;
    if (!nj) return -1;
    const cur = this.cur;
    this.moments(f, false, cur);
    const C = SHIPS_CFG;
    let worst = -1;
    let wr = 0;
    let brk = -1;
    for (let j = 0; j < nj; j++) {
      const M = Math.abs(cur[j] - this.M0[j]);
      const fire = burn && (burn[this.partA[j]] > 0 || burn[this.partB[j]] > 0) ? C.weakFire : 1;
      const r = M / Math.max(1, this.strength(j) * this.weak[j] * fire);
      this.M[j] = M;
      this.ratio[j] = r;
      if (r > wr) {
        wr = r;
        worst = j;
      }
      if (r > 1) {
        this.over[j] += dt;
        if (this.over[j] >= C.breakHold && (brk < 0 || r > this.ratio[brk])) brk = j;
      } else this.over[j] = 0;
    }
    this.worst = worst;
    this.worstRatio = wr;
    return brk;
  }
}
