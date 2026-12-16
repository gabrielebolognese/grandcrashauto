import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { MIL_FENCE, SITE_SIZE } from '../../world/gen/airportSite';
import type { Kit } from './kit';
import type { BaseLayout } from './gen';
import { FENCE_SPAN } from './models';

/**
 * S09-b · the base's breakable perimeter fence (it replaces the S02 military airport's drawn fence: airportSite.ts
 * leaves the military perimeter out). Panels of ~5 m along the 5 straight runs of the perimeter (site frame inset
 * `MIL_FENCE.inset`, the gate gap at x' = gateX on the +z' side), instances of the kit's `fence` pool (2 LOD bands,
 * 1 draw each for every base). No colliders (a fence is soft): the thing you control crossing a run at ≥ `sweepSpeed`
 * flattens the panels it hits (they lie down in your travel direction, screen and all), blasts blow panels away
 * (debris + dust), both stay until `bases reset` / a D01 restore. The gate has a red / white boom that snaps up and
 * off when rammed. All indexing is analytic: a run is a line, a hit is a projection (O(5) per frame, no panel loops).
 */

interface Run {
  /** ABSOLUTE start, unit direction, length, panels, first panel index. */
  ax: number;
  az: number;
  ux: number;
  uz: number;
  len: number;
  n: number;
  first: number;
  /** Panel length (len / n). */
  pl: number;
}

const _m = new THREE.Matrix4();
const _r = new THREE.Matrix4();
const _s = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _c = new THREE.Vector3();
const ZERO = new THREE.Matrix4().set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);

const SWEEP_SPEED = 6;
/** Panel states. */
const UP = 0, FLAT_L = 1, FLAT_R = 2, GONE = 3;

export class BaseFence {
  private runs: Run[] = [];
  private state: Uint8Array;
  private slot: Int32Array;
  private total = 0;
  private lx = NaN;
  private lz = NaN;
  private ly = 0;
  broken = 0;
  /** The gate boom: slot, ABSOLUTE pivot, yaw, length, state (0 down, 1 snapped). */
  private boom = { slot: -1, ax: 0, az: 0, yaw: 0, len: 0, snapped: 0, t: 0, vx: 0, vy: 0, vz: 0, y: 0, spin: 0 };

  constructor(private ctx: GameContext, private kit: Kit, private L: BaseLayout) {
    const S = SITE_SIZE.military;
    const F = MIL_FENCE;
    const x0 = -S.hl + F.inset, x1 = S.hl - F.inset, z0 = -S.hw + F.inset, z1 = S.hw - F.inset;
    const c = Math.cos(L.th), s = Math.sin(L.th);
    const X = (x: number, z: number) => L.ax + x * c + z * s;
    const Z = (x: number, z: number) => L.az - x * s + z * c;
    const segs: [number, number, number, number][] = [
      [x0, z0, x1, z0],
      [x0, z0, x0, z1],
      [x1, z0, x1, z1],
      [x0, z1, F.gateX - F.gap, z1],
      [F.gateX + F.gap, z1, x1, z1],
    ];
    for (const [a, b, e, f] of segs) {
      const ax = X(a, b), az = Z(a, b), bx = X(e, f), bz = Z(e, f);
      const len = Math.sqrt((bx - ax) ** 2 + (bz - az) ** 2);
      const n = Math.max(1, Math.round(len / FENCE_SPAN));
      this.runs.push({ ax, az, ux: (bx - ax) / len, uz: (bz - az) / len, len, n, first: this.total, pl: len / n });
      this.total += n;
    }
    this.state = new Uint8Array(this.total);
    this.slot = new Int32Array(this.total).fill(-1);
    // the boom spans the gate gap from its +x' post
    const bx = F.gateX + F.gap, bz = z1;
    this.boom.ax = X(bx, bz);
    this.boom.az = Z(bx, bz);
    this.boom.yaw = L.th + Math.PI; // local +x of the boom → toward −x' (across the gap)
    this.boom.len = F.gap * 2 - 0.6;
  }

  get panels(): number {
    return this.total;
  }

  /** Add every panel (call once; cheap: ~1 600 pool adds). */
  build(): void {
    for (let r = 0; r < this.runs.length; r++) {
      const R = this.runs[r];
      for (let k = 0; k < R.n; k++) this.slot[R.first + k] = this.kit.fence.add(this.panelMatrix(R, k, UP, _m));
    }
    this.boom.slot = this.kit.boom.add(this.boomMatrix(_m));
  }

  private panelMatrix(R: Run, k: number, st: number, out: THREE.Matrix4): THREE.Matrix4 {
    const o = this.ctx.origin.offset;
    const s = k * R.pl;
    out.makeRotationY(Math.atan2(-R.uz, R.ux));
    if (st === FLAT_L || st === FLAT_R) out.multiply(_r.makeRotationX(st === FLAT_L ? 1.47 : -1.47));
    out.multiply(_s.makeScale(R.pl / FENCE_SPAN, 1, 1));
    out.elements[12] = R.ax + R.ux * s - o.x;
    out.elements[13] = this.L.E + (st === UP ? -0.05 : 0.06);
    out.elements[14] = R.az + R.uz * s - o.z;
    return out;
  }

  private boomMatrix(out: THREE.Matrix4): THREE.Matrix4 {
    const o = this.ctx.origin.offset;
    const B = this.boom;
    out.makeRotationY(B.yaw);
    if (B.snapped) out.multiply(_r.makeRotationZ(B.spin));
    out.multiply(_s.makeScale(B.len, 0.16, 0.16));
    out.elements[12] = B.ax - o.x + (B.snapped ? B.vx * B.t : 0);
    out.elements[13] = B.snapped ? B.y : this.L.E + 1.05;
    out.elements[14] = B.az - o.z + (B.snapped ? B.vz * B.t : 0);
    return out;
  }

  /** Knock panel i flat (side by `side`: the travel direction) or blow it away. */
  private hit(i: number, how: number, fx: boolean, vx: number, vz: number): void {
    const st = this.state[i];
    if (st === GONE || st === how || (st !== UP && how !== GONE)) return;
    this.state[i] = how;
    if (st === UP) this.broken++;
    const slot = this.slot[i];
    let R = this.runs[0];
    for (const r of this.runs) if (i >= r.first && i < r.first + r.n) R = r;
    const k = i - R.first;
    if (slot >= 0) this.kit.fence.set(slot, how === GONE ? ZERO : this.panelMatrix(R, k, how, _m));
    if (!fx) return;
    const o = this.ctx.origin.offset;
    const s = (k + 0.5) * R.pl;
    _c.set(R.ax + R.ux * s - o.x, this.L.E + 1.2, R.az + R.uz * s - o.z);
    _v.set(vx, how === GONE ? 7 : 2.5, vz);
    try {
      this.ctx.damage?.debris.burst(_c, { count: how === GONE ? 3 : 2, size: 0.8, look: 'metal', color: 0x3f4c36, velocity: _v, speed: 4 });
      this.ctx.events.emit('propHit', { position: _c, kind: 'fence', speed: Math.sqrt(vx * vx + vz * vz) });
    } catch {
      /* damage / audio not ready */
    }
  }

  /** Blow away every panel within r of a LOCAL point (≤ 6 debris bursts). Returns how many went. */
  blast(p: THREE.Vector3, r: number): number {
    const o = this.ctx.origin.offset;
    const px = p.x + o.x, pz = p.z + o.z;
    if (p.y > this.L.E + r + 3) return 0;
    let n = 0;
    for (const R of this.runs) {
      const dx = px - R.ax, dz = pz - R.az;
      const along = dx * R.ux + dz * R.uz;
      const perp = Math.abs(-dx * R.uz + dz * R.ux);
      if (perp >= r || along < -r || along > R.len + r) continue;
      const half = Math.sqrt(r * r - perp * perp);
      const k0 = Math.max(0, Math.floor((along - half) / R.pl)), k1 = Math.min(R.n - 1, Math.floor((along + half) / R.pl));
      for (let k = k0; k <= k1; k++) {
        const s = (k + 0.5) * R.pl;
        const ex = R.ax + R.ux * s - px, ez = R.az + R.uz * s - pz;
        const d = Math.sqrt(ex * ex + ez * ez) || 1;
        this.hit(R.first + k, GONE, n < 6, (ex / d) * 12, (ez / d) * 12);
        n++;
      }
    }
    this.blastBoom(px, pz, r);
    return n;
  }

  private blastBoom(px: number, pz: number, r: number): void {
    const B = this.boom;
    if (B.snapped || B.slot < 0) return;
    const dx = B.ax - px, dz = B.az - pz;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d > r + B.len) return;
    this.snapBoom((dx / (d || 1)) * 10, 12, (dz / (d || 1)) * 10);
  }

  private snapBoom(vx: number, vy: number, vz: number): void {
    const B = this.boom;
    if (B.snapped) return;
    B.snapped = 1;
    B.t = 0;
    B.vx = vx * 0.6;
    B.vz = vz * 0.6;
    B.vy = vy;
    B.y = this.L.E + 1.05;
    B.spin = 0;
    const o = this.ctx.origin.offset;
    _c.set(B.ax - o.x, this.L.E + 1.1, B.az - o.z);
    try {
      this.ctx.events.emit('propHit', { position: _c, kind: 'barrier', speed: Math.sqrt(vx * vx + vz * vz) });
      this.ctx.damage?.debris.burst(_c, { count: 2, size: 0.5, look: 'metal', color: 0xc8473b, velocity: _v.set(vx * 0.5, 4, vz * 0.5), speed: 3 });
    } catch {
      /* not ready */
    }
  }

  /**
   * Per frame: the controlled thing crossing a run fast and low flattens the panels it touches; the gate boom snaps.
   * fx / fy / fz = the focus (LOCAL).
   */
  update(dt: number, f: THREE.Vector3 | null): void {
    const B = this.boom;
    if (B.snapped === 1 && B.slot >= 0) {
      // the boom flies, spins, lands on the pad and stays there
      B.t += dt;
      B.vy -= 9.8 * dt;
      B.y += B.vy * dt;
      B.spin += dt * 5;
      if (B.y <= this.L.E + 0.1) {
        B.y = this.L.E + 0.1;
        B.snapped = 2;
        B.spin = Math.round(B.spin / Math.PI) * Math.PI;
      }
      this.kit.boom.set(B.slot, this.boomMatrix(_m));
    }
    if (!f || dt <= 0) return;
    const o = this.ctx.origin.offset;
    const ax = f.x + o.x, az = f.z + o.z;
    const px = this.lx, pz = this.lz, py = this.ly;
    this.lx = ax;
    this.lz = az;
    this.ly = f.y;
    if (!(px === px)) return;
    const mx = ax - px, mz = az - pz;
    const step = Math.sqrt(mx * mx + mz * mz);
    if (step > 60 || step / dt < SWEEP_SPEED) return;
    if (Math.min(f.y, py) > this.L.E + 4.2) return; // flying over
    const vx = mx / dt, vz = mz / dt;
    for (const R of this.runs) {
      const d0 = -(px - R.ax) * R.uz + (pz - R.az) * R.ux;
      const d1 = -(ax - R.ax) * R.uz + (az - R.az) * R.ux;
      // crossed the line, or within 1.6 m of it at the end of the step
      if (!((d0 > 0) !== (d1 > 0) || Math.abs(d1) < 1.6)) continue;
      const tt = (d0 > 0) !== (d1 > 0) ? d0 / (d0 - d1) : 1;
      const cx = px + mx * tt, cz = pz + mz * tt;
      const along = (cx - R.ax) * R.ux + (cz - R.az) * R.uz;
      if (along < -2 || along > R.len + 2) continue;
      const side = vx * -R.uz + vz * R.ux > 0 ? FLAT_L : FLAT_R;
      const k0 = Math.max(0, Math.floor((along - 2) / R.pl)), k1 = Math.min(R.n - 1, Math.floor((along + 2) / R.pl));
      for (let k = k0; k <= k1; k++) this.hit(R.first + k, side, true, vx * 0.5, vz * 0.5);
    }
    // the gate boom: within its span, low
    if (!B.snapped && B.slot >= 0) {
      const bux = Math.cos(B.yaw), buz = -Math.sin(B.yaw);
      const dx = ax - B.ax, dz = az - B.az;
      const along = dx * bux + dz * buz;
      const perp = Math.abs(-dx * buz + dz * bux);
      if (along > -1 && along < B.len + 1 && perp < 2.2 && f.y < this.L.E + 3.5) this.snapBoom(vx, 6 + step / dt * 0.15, vz);
    }
  }

  /** Every panel up again, the boom down (bases reset / D01 restore). */
  restore(): void {
    for (const R of this.runs) {
      for (let k = 0; k < R.n; k++) {
        const i = R.first + k;
        if (this.state[i] === UP) continue;
        this.state[i] = UP;
        const slot = this.slot[i];
        if (slot >= 0) this.kit.fence.set(slot, this.panelMatrix(R, k, UP, _m));
      }
    }
    this.broken = 0;
    const B = this.boom;
    B.snapped = 0;
    if (B.slot >= 0) this.kit.boom.set(B.slot, this.boomMatrix(_m));
  }

  /** LOCAL matrices are kept by the pools (origin-shift free); nothing to do here. */
  dispose(): void {
    for (let i = 0; i < this.total; i++) {
      if (this.slot[i] >= 0) this.kit.fence.remove(this.slot[i]);
      this.slot[i] = -1;
    }
    if (this.boom.slot >= 0) this.kit.boom.remove(this.boom.slot);
    this.boom.slot = -1;
  }
}
