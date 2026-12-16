import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { SC, type SlideKind } from './config';
import { hAbs, wetAbs } from './slope';

/**
 * E05 · one slide (pooled, reused forever: every array is allocated once). Everything is ABSOLUTE (no floating-origin
 * bookkeeping; the renderer subtracts the offset).
 *
 * - Crown: NC points across the slope at the release line (the crack decal runs along it).
 * - Front: NF points across the slide; each follows the fall line blended with its own heading,
 *   a = g(sinθ − μcosθ) − drag·v² along its motion, at SC.stepHz. Speeds stay coherent (neighbour blend), points keep
 *   a minimum spacing (valleys still channel the front). A point stops on flat ground (< stopSlope and slow), in water,
 *   or when friction holds it.
 * - Path: the front is recorded every DT_SNAP s (relative to the crown centre, Float32). The slab itself is SEEDED
 *   as synthetic snapshots before t = 0 (crown → toe at seedSpeed), so every block is just (lateral u, lag τ): its
 *   position is the recorded path at flow time t − τ. The slab moves as one, stretches as the front accelerates and
 *   piles up on the deposit lobe once it stops (sample time clamped to stopT − (τ / τmax)·depositS). No per-block
 *   ground queries: the path already follows the terrain.
 */

export const NF = 16;
export const NC = 33;
export const NS = 800;
export const DT_SNAP = 0.25;
export const MAXB = 200;
const SEED_ROWS = 12;

export type SlideState = 'idle' | 'crack' | 'flow' | 'stopped';

const rr = (a: number, b: number): number => a + Math.random() * (b - a);
const _rows = new Float32Array(SEED_ROWS * NF);
const _vt = new Float32Array(NF);

export interface SlideBegin {
  /** ABSOLUTE crown centre, downhill unit direction. */
  ax: number;
  az: number;
  dx: number;
  dz: number;
  kind: SlideKind;
  W: number;
  /** Across fraction (−0.5 … 0.5) where the crack starts (the blast). */
  u0: number;
  blocks: number;
  face: boolean;
  source: string;
}

export class Slide {
  id = 0;
  state: SlideState = 'idle';
  kind: SlideKind = 'rock';
  face = false;
  source = '';
  /** Seconds since start (crack), flow time since release, flow time of the stop, seconds since the stop. */
  t = 0;
  crackS = 1;
  flowT = 0;
  stopT = Infinity;
  sinceStop = 0;
  /** ABSOLUTE crown centre, downhill (d) and across (q) unit vectors. */
  ox = 0;
  oz = 0;
  dx = 0;
  dz = 1;
  qx = 1;
  qz = 0;
  W = 200;
  L = 300;
  depth = 4;
  u0 = 0;
  seedSpan = 10;
  // front (ABSOLUTE)
  readonly fx = new Float64Array(NF);
  readonly fz = new Float64Array(NF);
  readonly fy = new Float32Array(NF);
  readonly fdx = new Float32Array(NF);
  readonly fdz = new Float32Array(NF);
  readonly fv = new Float32Array(NF);
  /** 0 moving, 1 stopped, 2 in the water. */
  readonly fst = new Uint8Array(NF);
  // crown (ABSOLUTE)
  readonly cx = new Float64Array(NC);
  readonly cz = new Float64Array(NC);
  readonly cy = new Float32Array(NC);
  // path snapshots (x, y, z relative to ox / 0 / oz)
  readonly snap = new Float32Array(NS * NF * 3);
  nSnap = 0;
  seedN = 2;
  stepAcc = 0;
  /** Mean front speed (m/s), run-out of the front centre (m), top speed. */
  speed = 0;
  run = 0;
  maxSpeed = 0;
  moving = 0;
  // blocks
  nb = 0;
  tauMax = 1;
  readonly bu = new Float32Array(MAXB);
  readonly btau = new Float32Array(MAXB);
  readonly br = new Float32Array(MAXB);
  readonly bsx = new Float32Array(MAXB);
  readonly bsy = new Float32Array(MAXB);
  readonly bsz = new Float32Array(MAXB);
  readonly bhop = new Float32Array(MAXB);
  readonly bph = new Float32Array(MAXB);
  readonly bang = new Float32Array(MAXB);
  readonly bax = new Float32Array(MAXB);
  readonly bay = new Float32Array(MAXB);
  readonly baz = new Float32Array(MAXB);
  readonly bcol = new Float32Array(MAXB * 3);
  /** Last ABSOLUTE pose + horizontal velocity (render + physical promotion). */
  readonly bx = new Float64Array(MAXB);
  readonly by = new Float32Array(MAXB);
  readonly bz = new Float64Array(MAXB);
  readonly bvx = new Float32Array(MAXB);
  readonly bvz = new Float32Array(MAXB);
  /** -1 = drawn from the path, ≥ 0 = a physical boulder slot, -2 = gone (its body was removed). */
  readonly bphys = new Int16Array(MAXB);
  /** Height the deposit adds under the block's resting place (m), set at the stop. */
  readonly blift = new Float32Array(MAXB);
  // timers / flags
  dmgT = 0;
  roarT = 0;
  puffAcc = 0;
  shakeT = 0;
  wetDone = false;
  deposited = false;
  flameDone = false;
  /** ABSOLUTE toe centre at the stop. */
  toeX = 0;
  toeZ = 0;
  /** Director subject (LOCAL, rewritten every frame). */
  readonly proxy = new THREE.Object3D();
  /** Water entry (ABSOLUTE) for the owner (splash + wave), set once. */
  wetX = NaN;
  wetZ = NaN;
  wetV = 0;

  constructor() {
    this.proxy.name = 'slides.proxy';
    this.proxy.userData.noOriginShift = true;
  }

  /** Lay out the crown, the seeded slab and its blocks. Heights: NC + SEED_ROWS·NF samples. */
  begin(ctx: GameContext, o: SlideBegin): void {
    this.kind = o.kind;
    this.face = o.face;
    this.source = o.source;
    this.state = 'crack';
    this.t = 0;
    this.flowT = 0;
    this.stopT = Infinity;
    this.sinceStop = 0;
    this.stepAcc = 0;
    this.speed = this.run = this.maxSpeed = 0;
    this.moving = NF;
    this.dmgT = this.roarT = this.puffAcc = this.shakeT = 0;
    this.wetDone = this.deposited = this.flameDone = false;
    this.wetX = this.wetZ = NaN;
    this.ox = o.ax;
    this.oz = o.az;
    const dl = Math.sqrt(o.dx * o.dx + o.dz * o.dz) || 1;
    this.dx = o.dx / dl;
    this.dz = o.dz / dl;
    this.qx = -this.dz;
    this.qz = this.dx;
    const W = (this.W = o.W);
    const L = (this.L = SC.lengthK * W);
    const wk = Math.min(1, Math.max(0, (W - SC.width[0]) / Math.max(1, SC.width[1] - SC.width[0])));
    this.depth = SC.depth[0] + (SC.depth[1] - SC.depth[0]) * wk;
    this.u0 = Math.max(-0.5, Math.min(0.5, o.u0));
    this.crackS = o.kind === 'snow' ? Math.max(SC.crackS[0], Math.min(SC.crackS[1], (W * (0.5 + Math.abs(this.u0))) / SC.crackSpeed)) : SC.rockDelay;
    // crown line
    for (let k = 0; k < NC; k++) {
      const u = k / (NC - 1) - 0.5;
      const x = this.ox + this.qx * u * W, z = this.oz + this.qz * u * W;
      this.cx[k] = x;
      this.cz[k] = z;
      this.cy[k] = hAbs(ctx, x, z);
    }
    // the slab: SEED_ROWS sampled rows crown → toe, synthetic snapshots before t = 0
    this.seedSpan = Math.max(DT_SNAP * 2, L / SC.seedSpeed[o.kind]);
    this.seedN = Math.min(NS >> 2, Math.max(2, Math.ceil(this.seedSpan / DT_SNAP) + 1));
    this.seedSpan = (this.seedN - 1) * DT_SNAP;
    for (let r = 0; r < SEED_ROWS; r++) {
      const a = r / (SEED_ROWS - 1);
      for (let i = 0; i < NF; i++) {
        const u = i / (NF - 1) - 0.5;
        _rows[r * NF + i] = hAbs(ctx, this.ox + this.qx * u * W + this.dx * L * a, this.oz + this.qz * u * W + this.dz * L * a);
      }
    }
    const S = this.snap;
    for (let k = 0; k < this.seedN; k++) {
      const a = k / (this.seedN - 1);
      const fr = a * (SEED_ROWS - 1);
      const r0 = Math.min(SEED_ROWS - 2, Math.floor(fr));
      const ft = fr - r0;
      for (let i = 0; i < NF; i++) {
        const u = i / (NF - 1) - 0.5;
        const o3 = (k * NF + i) * 3;
        S[o3] = this.qx * u * W + this.dx * L * a;
        S[o3 + 1] = _rows[r0 * NF + i] * (1 - ft) + _rows[(r0 + 1) * NF + i] * ft;
        S[o3 + 2] = this.qz * u * W + this.dz * L * a;
      }
    }
    this.nSnap = this.seedN;
    // the front = the toe of the slab
    const last = (this.seedN - 1) * NF * 3;
    const v0 = SC.v0[o.kind];
    for (let i = 0; i < NF; i++) {
      this.fx[i] = this.ox + S[last + i * 3];
      this.fy[i] = S[last + i * 3 + 1];
      this.fz[i] = this.oz + S[last + i * 3 + 2];
      this.fdx[i] = this.dx;
      this.fdz[i] = this.dz;
      this.fv[i] = v0;
      this.fst[i] = 0;
    }
    this.toeX = this.fx[NF >> 1];
    this.toeZ = this.fz[NF >> 1];
    // blocks spread over the slab (uniform in lateral u and lag τ)
    const nb = (this.nb = Math.max(0, Math.min(MAXB, o.blocks | 0)));
    this.tauMax = this.seedSpan;
    const R = o.kind === 'snow' ? SC.blockR.snow : SC.blockR.rock;
    for (let b = 0; b < nb; b++) {
      this.bu[b] = Math.random() * (NF - 1);
      this.btau[b] = Math.random() * this.seedSpan;
      // boulders: mostly small, a few the size of a van
      const k = o.kind === 'rock' ? Math.pow(Math.random(), 2.2) : Math.random();
      const r = R[0] + (R[1] - R[0]) * k;
      this.br[b] = r;
      this.bsx[b] = r * rr(0.8, 1.25);
      this.bsy[b] = r * rr(o.kind === 'snow' ? 0.55 : 0.7, 0.95);
      this.bsz[b] = r * rr(0.85, 1.3);
      this.bhop[b] = o.kind === 'rock' ? rr(2, 9) * Math.min(1.5, 0.6 + r / 3) : rr(0.4, 2.2);
      this.bph[b] = Math.random() * Math.PI;
      this.bang[b] = Math.random() * Math.PI * 2;
      let ax = rr(-1, 1), ay = rr(-0.4, 0.4), az = rr(-1, 1);
      const al = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
      ax /= al;
      ay /= al;
      az /= al;
      this.bax[b] = ax;
      this.bay[b] = ay;
      this.baz[b] = az;
      const c = b * 3;
      if (o.kind === 'snow') {
        const w = rr(0.86, 0.97);
        this.bcol[c] = w * 0.97;
        this.bcol[c + 1] = w * 0.99;
        this.bcol[c + 2] = w * 1.02;
      } else {
        const P = ROCKS[(Math.random() * ROCKS.length) | 0];
        const j = rr(0.85, 1.12);
        this.bcol[c] = P[0] * j;
        this.bcol[c + 1] = P[1] * j;
        this.bcol[c + 2] = P[2] * j;
      }
      this.bphys[b] = -1;
      this.blift[b] = 0;
      this.bvx[b] = this.bvz[b] = 0;
      this.pathAt(-this.btau[b], this.bu[b], _pa);
      this.bx[b] = _pa.x;
      this.by[b] = _pa.y + this.bsy[b] * 0.8;
      this.bz[b] = _pa.z;
    }
  }

  /** ABSOLUTE point of the recorded path at flow time s, lateral u ∈ [0, NF − 1]. */
  pathAt(s: number, u: number, out: { x: number; y: number; z: number }): void {
    const S = this.snap;
    const maxF = this.nSnap - 1;
    let f = s / DT_SNAP + this.seedN - 1;
    if (f < 0) f = 0;
    let i0 = Math.floor(u);
    if (i0 < 0) i0 = 0;
    if (i0 > NF - 2) i0 = NF - 2;
    let fu = u - i0;
    if (fu < 0) fu = 0;
    if (fu > 1) fu = 1;
    if (f >= maxF) {
      // newer than the last snapshot: blend toward the live front (smooth head)
      const o3 = (maxF * NF + i0) * 3;
      let x = S[o3] * (1 - fu) + S[o3 + 3] * fu;
      let y = S[o3 + 1] * (1 - fu) + S[o3 + 4] * fu;
      let z = S[o3 + 2] * (1 - fu) + S[o3 + 5] * fu;
      const lastT = (maxF - this.seedN + 1) * DT_SNAP;
      const span = this.flowT - lastT;
      if (this.state === 'flow' && span > 1e-3) {
        const k = Math.min(1, (s - lastT) / span);
        const lx = this.fx[i0] * (1 - fu) + this.fx[i0 + 1] * fu - this.ox;
        const ly = this.fy[i0] * (1 - fu) + this.fy[i0 + 1] * fu;
        const lz = this.fz[i0] * (1 - fu) + this.fz[i0 + 1] * fu - this.oz;
        x += (lx - x) * k;
        y += (ly - y) * k;
        z += (lz - z) * k;
      }
      out.x = this.ox + x;
      out.y = y;
      out.z = this.oz + z;
      return;
    }
    const k0 = Math.floor(f);
    const ft = f - k0;
    const a = (k0 * NF + i0) * 3;
    const b = a + NF * 3;
    const w00 = (1 - ft) * (1 - fu), w01 = (1 - ft) * fu, w10 = ft * (1 - fu), w11 = ft * fu;
    out.x = this.ox + S[a] * w00 + S[a + 3] * w01 + S[b] * w10 + S[b + 3] * w11;
    out.y = S[a + 1] * w00 + S[a + 4] * w01 + S[b + 1] * w10 + S[b + 4] * w11;
    out.z = this.oz + S[a + 2] * w00 + S[a + 5] * w01 + S[b + 2] * w10 + S[b + 5] * w11;
  }

  /** Flow time at which block b samples the path now (the deposit pile-up after the stop). */
  blockTime(b: number): number {
    const s = this.flowT - this.btau[b];
    return this.stopT !== Infinity ? Math.min(s, this.restTime(b)) : s;
  }

  /** Flow time of block b's resting place on the lobe (valid once stopped; depositS ≤ τmax: no jump back). */
  restTime(b: number): number {
    return this.stopT - (this.btau[b] / this.tauMax) * Math.min(SC.depositS, this.tauMax);
  }

  /**
   * One front step (ABSOLUTE, game dt). Returns true when the slide has stopped (all points still, max run-out,
   * max time or the path buffer is full).
   */
  step(ctx: GameContext, dt: number): boolean {
    const g = 9.81;
    const mu = SC.mu[this.kind];
    const vmax = SC.vmax[this.kind];
    const tanStop = Math.tan((SC.stopSlope * Math.PI) / 180);
    let moving = 0, vSum = 0;
    for (let i = 0; i < NF; i++) {
      if (this.fst[i]) continue;
      const x = this.fx[i], z = this.fz[i];
      const h0 = hAbs(ctx, x, z);
      const gx = (hAbs(ctx, x + 4, z) - h0) / 4;
      const gz = (hAbs(ctx, x, z + 4) - h0) / 4;
      const gl = Math.sqrt(gx * gx + gz * gz);
      this.fy[i] = h0;
      if (wetAbs(ctx, x, z, h0) !== null) {
        this.fst[i] = 2;
        if (Number.isNaN(this.wetX)) {
          this.wetX = x;
          this.wetZ = z;
          this.wetV = this.fv[i];
        }
        continue;
      }
      // turn toward the fall line (momentum keeps some of the heading: fronts overshoot bends, run up the far side)
      let hx = this.fdx[i], hz = this.fdz[i];
      if (gl > 0.02) {
        const k = Math.min(1, SC.turn * dt * (0.4 + gl));
        hx += (-gx / gl - hx) * k;
        hz += (-gz / gl - hz) * k;
        const hl = Math.sqrt(hx * hx + hz * hz) || 1;
        hx /= hl;
        hz /= hl;
      }
      this.fdx[i] = hx;
      this.fdz[i] = hz;
      const tanA = -(gx * hx + gz * hz); // > 0 = downhill along the motion
      const c = 1 / Math.sqrt(1 + tanA * tanA);
      const a = g * (tanA * c - mu * c) - SC.drag * this.fv[i] * this.fv[i];
      let v = this.fv[i] + a * dt;
      v = v < 0 ? 0 : v > vmax ? vmax : v;
      if ((v < SC.stopSpeed && gl < tanStop && a < 0.5) || v < 0.3) {
        this.fst[i] = 1;
        this.fv[i] = 0;
        continue;
      }
      this.fv[i] = v;
      this.fx[i] = x + hx * v * dt;
      this.fz[i] = z + hz * v * dt;
      moving++;
      vSum += v;
    }
    // coherence: neighbours share speed (the front stays a front), keep a minimum spacing
    for (let i = 0; i < NF; i++) _vt[i] = this.fv[i];
    for (let i = 1; i < NF - 1; i++) {
      if (this.fst[i]) continue;
      const nv = (this.fst[i - 1] ? _vt[i] : _vt[i - 1]) + (this.fst[i + 1] ? _vt[i] : _vt[i + 1]);
      this.fv[i] = _vt[i] * 0.7 + nv * 0.15;
    }
    const minSp = (this.W / (NF - 1)) * 0.22;
    for (let i = 0; i < NF - 1; i++) {
      const ddx = this.fx[i + 1] - this.fx[i], ddz = this.fz[i + 1] - this.fz[i];
      const d = Math.sqrt(ddx * ddx + ddz * ddz);
      if (d >= minSp || d < 1e-6) continue;
      const push = (minSp - d) * 0.5;
      const ux = ddx / d, uz = ddz / d;
      if (!this.fst[i]) {
        this.fx[i] -= ux * push;
        this.fz[i] -= uz * push;
      }
      if (!this.fst[i + 1]) {
        this.fx[i + 1] += ux * push;
        this.fz[i + 1] += uz * push;
      }
    }
    this.moving = moving;
    this.speed = moving ? vSum / moving : 0;
    if (this.speed > this.maxSpeed) this.maxSpeed = this.speed;
    this.run += this.speed * dt;
    this.flowT += dt;
    // record the path
    const S = this.snap;
    while (this.nSnap < NS && this.flowT >= (this.nSnap - this.seedN + 1) * DT_SNAP) {
      const o = this.nSnap * NF * 3;
      for (let i = 0; i < NF; i++) {
        S[o + i * 3] = this.fx[i] - this.ox;
        S[o + i * 3 + 1] = this.fy[i];
        S[o + i * 3 + 2] = this.fz[i] - this.oz;
      }
      this.nSnap++;
    }
    return moving === 0 || this.run >= SC.maxRun || this.flowT >= SC.maxTime || this.nSnap >= NS;
  }

  /** Freeze the front where it is (recorded once more so the path ends exactly there). */
  stop(): void {
    this.state = 'stopped';
    this.stopT = this.flowT;
    this.sinceStop = 0;
    this.speed = 0;
    this.moving = 0;
    for (let i = 0; i < NF; i++) {
      if (!this.fst[i]) this.fst[i] = 1;
      this.fv[i] = 0;
    }
    if (this.nSnap < NS) {
      const o = this.nSnap * NF * 3;
      for (let i = 0; i < NF; i++) {
        this.snap[o + i * 3] = this.fx[i] - this.ox;
        this.snap[o + i * 3 + 1] = this.fy[i];
        this.snap[o + i * 3 + 2] = this.fz[i] - this.oz;
      }
      this.nSnap++;
      // the extra record belongs to time stopT: keep the clock consistent with the index
      this.stopT = (this.nSnap - this.seedN) * DT_SNAP;
      this.flowT = this.stopT;
    }
    let sx = 0, sz = 0;
    for (let i = 0; i < NF; i++) {
      sx += this.fx[i];
      sz += this.fz[i];
    }
    this.toeX = sx / NF;
    this.toeZ = sz / NF;
  }

  /** Front centre (ABSOLUTE) into out. */
  centre(out: { x: number; y: number; z: number }): void {
    let sx = 0, sy = 0, sz = 0;
    for (let i = 0; i < NF; i++) {
      sx += this.fx[i];
      sy += this.fy[i];
      sz += this.fz[i];
    }
    out.x = sx / NF;
    out.y = sy / NF;
    out.z = sz / NF;
  }

  /** Front width now (m): first to last point. */
  frontWidth(): number {
    const ddx = this.fx[NF - 1] - this.fx[0], ddz = this.fz[NF - 1] - this.fz[0];
    return Math.sqrt(ddx * ddx + ddz * ddz);
  }
}

/** Granite, slate, ochre, rusty scree, pale limestone (linear RGB). */
const ROCKS = [
  [0.2, 0.18, 0.16],
  [0.27, 0.25, 0.23],
  [0.36, 0.28, 0.2],
  [0.32, 0.2, 0.13],
  [0.48, 0.44, 0.38],
];

const _pa = { x: 0, y: 0, z: 0 };
