import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { setUpdateRange } from '../../core/nogc';
import type { SplatBuffer, SplatKind } from '../../fx/paint/PaintLayer';
import { F_ALIVE, F_PHYS, F_WRECK, type TrafficSim } from '../traffic/TrafficSim';
import type { TrafficPhysics } from '../traffic/TrafficPhysics';
import { KINDS } from '../traffic/kinds';

/**
 * T8-N05-b · paint on R04 traffic cars: a small attached splat buffer (desktop 96 / phone 32, one draw) whose splats
 * ride the cars. Each splat keeps (car slot, car seed, car-space point / normal / tangent); every frame the car pose
 * (the same interpolation as TrafficRender: lane cars = yaw / pitch / roll, physical cars = the slerped body
 * quaternion, × the size-ray scale) puts it in LOCAL space. A car that despawns / respawns (seed changes) drops its
 * splats. Reads the traffic SoA read-only (T5's module): TODO(T8-N05): replace with a traffic paint seam if R04 adds one.
 */

interface TrafficInternals {
  sim?: TrafficSim;
  phys?: TrafficPhysics;
}

const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();

export class TrafficPaint {
  private buf: SplatBuffer | null = null;
  private cap = 0;
  /** Per slot: car index (-1 = free) + the car's seed at paint time. */
  private car = new Int32Array(0);
  private seed = new Float32Array(0);
  /** Per slot: car-space point (3), normal (3), tangent (3). */
  private loc = new Float32Array(0);
  private live = 0;
  private near: number[] = [];
  painted = 0;

  constructor(private ctx: GameContext) {}

  private traffic(): TrafficInternals | null {
    const t = this.ctx.features.traffic as unknown as TrafficInternals | undefined;
    return t && t.sim ? t : null;
  }

  private ensure(): SplatBuffer | null {
    if (this.buf) return this.buf;
    const L = this.ctx.fx.paint;
    if (!L) return null;
    this.cap = this.ctx.quality.isMobile || this.ctx.quality.level === 'low' ? 32 : 96;
    this.buf = L.attachedBuffer(this.cap, 'fx-paint-traffic');
    this.car = new Int32Array(this.cap).fill(-1);
    this.seed = new Float32Array(this.cap);
    this.loc = new Float32Array(this.cap * 9);
    return this.buf;
  }

  /** Paint the traffic cars within r of (x, y, z) LOCAL (≤ 10 cars, 1–3 splats each). Returns how many cars. */
  paint(x: number, y: number, z: number, r: number, color: number, style = 0, kind: SplatKind = 'ground', perCar = 0): number {
    const t = this.traffic();
    if (!t || !t.sim) return 0;
    const sim = t.sim;
    const o = this.ctx.origin.offset;
    const near = this.near;
    near.length = 0;
    const r2 = r * r;
    for (let i = 0; i < sim.cap && near.length < 10; i++) {
      if (!(sim.flags[i] & F_ALIVE) || sim.crushed[i]) continue;
      const dx = sim.x[i] - o.x - x, dz = sim.z[i] - o.z - z, dy = sim.y[i] - y;
      if (dx * dx + dz * dz > r2 || Math.abs(dy) > r + 3) continue;
      near.push(i);
    }
    if (!near.length || !this.ensure()) return 0;
    for (const i of near) {
      const n = perCar > 0 ? perCar : r > 10 ? 3 : r > 4 ? 2 : 1;
      for (let k = 0; k < n; k++) this.splatOnCar(sim, i, x, z, color, style, kind);
    }
    this.painted += near.length;
    return near.length;
  }

  private splatOnCar(sim: TrafficSim, i: number, bx: number, bz: number, color: number, style: number, kind: SplatKind): void {
    const L = this.ctx.fx.paint;
    const buf = this.buf;
    if (!L || !buf) return;
    const K = KINDS[sim.kind[i]];
    const scl = sim.scale[i] || 1;
    const len = (K?.len ?? 4.3) * scl, wid = (K?.wid ?? 1.8) * scl, hgt = (K?.hgt ?? 1.4) * scl;
    // the blast seen from the car (car space: +Z forward, +X left)
    const o = this.ctx.origin.offset;
    const yaw = sim.yaw[i];
    const dx = bx - (sim.x[i] - o.x), dz = bz - (sim.z[i] - o.z);
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    // world → car: x' = dx·cos − dz·sin (left = +X when yaw 0 faces +Z), z' = dx·sin + dz·cos
    const lx = dx * cy - dz * sy, lz = dx * sy + dz * cy;
    const roll = Math.random();
    let px: number, py: number, pz: number, nx = 0, ny = 0, nz = 0;
    const rr = (0.35 + Math.random() * 0.45) * Math.min(1.6, Math.max(0.8, scl));
    if (roll < 0.45) {
      // roof / hood / boot
      px = (Math.random() - 0.5) * wid * 0.6;
      pz = (Math.random() - 0.5) * len * 0.7;
      const onHood = Math.abs(pz) > len * 0.2 && !K?.heavy;
      py = onHood ? hgt * 0.66 : hgt;
      ny = 1;
    } else if (roll < 0.85 || Math.abs(lx) > Math.abs(lz)) {
      // the side facing the blast
      const s = lx >= 0 ? 1 : -1;
      px = s * wid * 0.5;
      py = hgt * (0.3 + Math.random() * 0.3);
      pz = (Math.random() - 0.5) * len * 0.8;
      nx = s;
    } else {
      const s = lz >= 0 ? 1 : -1;
      px = (Math.random() - 0.5) * wid * 0.7;
      py = hgt * (0.3 + Math.random() * 0.25);
      pz = s * len * 0.5;
      nz = s;
    }
    const sp = L.opts(0, 0, 0, rr, color, style);
    sp.nx = nx; sp.ny = ny; sp.nz = nz;
    sp.kind = ny > 0.5 ? kind : kind === 'ground' ? 'wall' : kind;
    const slot = L.writeAttached(buf, sp);
    this.live++;
    this.car[slot] = i;
    this.seed[slot] = sim.seed[i];
    const j = slot * 9;
    const Lc = this.loc;
    Lc[j] = px; Lc[j + 1] = py; Lc[j + 2] = pz;
    Lc[j + 3] = nx; Lc[j + 4] = ny; Lc[j + 5] = nz;
    // tangent: sides → horizontal along the body so the disc's "down" is down (drips); roof → the shader-written one
    const T = buf.arr[1];
    if (ny > 0.5) {
      Lc[j + 6] = T[slot * 4]; Lc[j + 7] = T[slot * 4 + 1]; Lc[j + 8] = T[slot * 4 + 2];
    } else {
      Lc[j + 6] = nz; Lc[j + 7] = 0; Lc[j + 8] = -nx;
    }
  }

  /** Every frame (alpha = the render interpolation): splats follow their cars. */
  update(alpha: number): void {
    const buf = this.buf;
    if (!buf || buf.filled === 0 || this.live <= 0) return;
    const t = this.traffic();
    const sim = t?.sim;
    const phys = t?.phys;
    const C = buf.arr[0], T = buf.arr[1], N = buf.arr[2];
    const o = this.ctx.origin.offset;
    const Lc = this.loc;
    let live = 0;
    for (let s = 0; s < buf.filled; s++) {
      const i = this.car[s];
      if (i < 0) continue;
      const j4 = s * 4;
      if (!sim || i >= sim.cap || !(sim.flags[i] & F_ALIVE) || sim.seed[i] !== this.seed[s] || sim.crushed[i] || C[j4 + 3] <= 0) {
        this.car[s] = -1;
        C[j4 + 3] = 0;
        continue;
      }
      live++;
      const f = sim.flags[i];
      const a = f & F_WRECK && !(f & F_PHYS) ? 1 : alpha;
      const x = sim.px[i] + (sim.x[i] - sim.px[i]) * a - o.x;
      const y = sim.py[i] + (sim.y[i] - sim.py[i]) * a;
      const z = sim.pz[i] + (sim.z[i] - sim.pz[i]) * a - o.z;
      let r0: number, r1: number, r2: number, r4: number, r5: number, r6: number, r8: number, r9: number, r10: number;
      if (f & F_PHYS && phys) {
        _q.set(phys.pqx[i], phys.pqy[i], phys.pqz[i], phys.pqw[i]);
        _q2.set(phys.qx[i], phys.qy[i], phys.qz[i], phys.qw[i]);
        _q.slerp(_q2, alpha);
        const qx = _q.x, qy = _q.y, qz = _q.z, qw = _q.w;
        const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
        const xx = qx * x2, xy = qx * y2, xz = qx * z2, yy = qy * y2, yz = qy * z2, zz = qz * z2;
        const wx = qw * x2, wy = qw * y2, wz = qw * z2;
        r0 = 1 - (yy + zz); r1 = xy + wz; r2 = xz - wy;
        r4 = xy - wz; r5 = 1 - (xx + zz); r6 = yz + wx;
        r8 = xz + wy; r9 = yz - wx; r10 = 1 - (xx + yy);
      } else {
        let dyaw = sim.yaw[i] - sim.pyaw[i];
        if (dyaw > Math.PI) dyaw -= 2 * Math.PI;
        else if (dyaw < -Math.PI) dyaw += 2 * Math.PI;
        const pa = sim.pitch[i], ya = sim.pyaw[i] + dyaw * a, ro = sim.roll[i];
        const ca = Math.cos(pa), sb = Math.sin(pa), cc = Math.cos(ya), sd = Math.sin(ya), ce0 = Math.cos(ro), sf = Math.sin(ro);
        const ce = cc * ce0, cf = cc * sf, de = sd * ce0, df = sd * sf;
        r0 = ce + df * sb; r4 = de * sb - cf; r8 = ca * sd;
        r1 = ca * sf; r5 = ca * ce0; r9 = -sb;
        r2 = cf * sb - de; r6 = df + ce * sb; r10 = ca * cc;
      }
      const j = s * 9;
      // the car-space point was measured with the scale already in it
      const px = Lc[j], py = Lc[j + 1], pz = Lc[j + 2];
      C[j4] = x + r0 * px + r4 * py + r8 * pz;
      C[j4 + 1] = y + r1 * px + r5 * py + r9 * pz;
      C[j4 + 2] = z + r2 * px + r6 * py + r10 * pz;
      const nx = Lc[j + 3], ny = Lc[j + 4], nz = Lc[j + 5];
      N[j4] = r0 * nx + r4 * ny + r8 * nz;
      N[j4 + 1] = r1 * nx + r5 * ny + r9 * nz;
      N[j4 + 2] = r2 * nx + r6 * ny + r10 * nz;
      const tx = Lc[j + 6], ty = Lc[j + 7], tz = Lc[j + 8];
      T[j4] = r0 * tx + r4 * ty + r8 * tz;
      T[j4 + 1] = r1 * tx + r5 * ty + r9 * tz;
      T[j4 + 2] = r2 * tx + r6 * ty + r10 * tz;
    }
    this.live = live;
    if (live === 0) {
      // the last one went: hide them all (radius 0) once
      buf.upload();
      setUpdateRange(buf.attrs[0], buf.filled * 4, 0);
      return;
    }
    const n = buf.filled * 4;
    // the new slots' other attributes (colour, life…) go up through the buffer's own dirty range
    buf.upload();
    for (let k = 0; k < 3; k++) setUpdateRange(buf.attrs[k], n, 0);
  }

  /** Wash / clear: the buffer itself was cleared by the paint layer. */
  reset(): void {
    this.car.fill(-1);
    this.live = 0;
  }

  get count(): number {
    return this.live;
  }

  dispose(): void {
    // the buffer is the paint layer's (disposed with it)
    this.buf = null;
    this.live = 0;
  }
}
