import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { AST, type Herds } from '../animals/Herds';
import { NP } from '../animals/QuadRag';
import { len3 } from '../../core/math';

/**
 * X07-b · the gravity gun on C05 animals. C05 has no pick / pin API, so this adapter reads the herd SoA (public
 * fields) and steers the animal's Verlet ragdoll particles itself (T7 hook in Herds: `launchOne`, the private launch).
 *  - pick: ray vs a sphere per animal (≤ CAP animals, 10 Hz while seeking: a few µs).
 *  - lift: `launchOne(i, 0, hop, 0)` → the animal turns into its ragdoll (14 particles) or, without a free row /
 *    chickens, a rigid tumble.
 *  - pin: every step the particles' common velocity is pulled toward (target − centroid)·rate (+ the host's own
 *    velocity), gravity cancelled, legs keep flailing (the ragdoll's airborne kick runs by itself), spin = ω × r.
 *  - fling: the common velocity set to v (+ a tumble spin).
 * Identity = slot index + herd id (a freed slot reused by another herd reads as "lost").
 */

const DT = 1 / 60;
const G = 9.81;
const _c = new THREE.Vector3();
const _v = new THREE.Vector3();

export interface AnimalPick {
  i: number;
  dist: number;
  readonly point: THREE.Vector3;
}

export class AnimalGrip {
  constructor(private ctx: GameContext) {}

  herds(): Herds | null {
    const a = this.ctx.features.animals as unknown as { herdsSys?: Herds | null } | undefined;
    return a?.herdsSys ?? null;
  }

  /** The herd id that owns slot i (-1 = free). */
  herdOf(i: number): number {
    const H = this.herds();
    return H && i >= 0 && H.used[i] ? H.hd[i] : -1;
  }

  /** First animal whose body sphere the ray (LOCAL, unit dir) passes within `pad` m of, before maxD. */
  ray(o: THREE.Vector3, dir: THREE.Vector3, maxD: number, pad: number, out: AnimalPick): boolean {
    const H = this.herds();
    out.i = -1;
    if (!H || !H.total) return false;
    let best = maxD;
    const ex = o.x + dir.x * maxD, ez = o.z + dir.z * maxD;
    const x0 = Math.min(o.x, ex), x1 = Math.max(o.x, ex), z0 = Math.min(o.z, ez), z1 = Math.max(o.z, ez);
    for (const h of H.herds) {
      const m = 4 + h.sp.H;
      if (h.maxX < x0 - m || h.minX > x1 + m || h.maxZ < z0 - m || h.minZ > z1 + m) continue;
      for (const i of h.members) {
        const s = H.scl[i];
        const r = Math.max(h.sp.W, h.sp.H) * 0.55 * s + pad;
        const cx = H.x[i] - o.x, cy = H.y[i] + h.sp.H * 0.5 * s - o.y, cz = H.z[i] - o.z;
        const t = cx * dir.x + cy * dir.y + cz * dir.z;
        if (t < 0 || t > best + r) continue;
        const d2 = cx * cx + cy * cy + cz * cz - t * t;
        if (d2 > r * r) continue;
        const tt = Math.max(0, t - Math.sqrt(r * r - d2));
        if (tt >= best) continue;
        best = tt;
        out.i = i;
        out.dist = tt;
        out.point.set(H.x[i], H.y[i] + h.sp.H * 0.5 * s, H.z[i]);
      }
    }
    return out.i >= 0;
  }

  /** Nearest animal (species filter optional) within r of a LOCAL point → slot or -1. */
  nearest(p: THREE.Vector3, r: number, species: string | null): number {
    const H = this.herds();
    if (!H) return -1;
    let best = r * r, bi = -1;
    for (const h of H.herds) {
      if (species && h.species !== species && h.sp.name.toLowerCase() !== species) continue;
      if (h.maxX < p.x - r || h.minX > p.x + r || h.maxZ < p.z - r || h.minZ > p.z + r) continue;
      for (const i of h.members) {
        const dx = H.x[i] - p.x, dy = H.y[i] - p.y, dz = H.z[i] - p.z;
        const d2 = dx * dx + dy * dy * 0.25 + dz * dz;
        if (d2 < best) {
          best = d2;
          bi = i;
        }
      }
    }
    return bi;
  }

  info(i: number): { mass: number; name: string; icon: string; height: number; radius: number; species: string } | null {
    const H = this.herds();
    if (!H || i < 0 || !H.used[i]) return null;
    const h = H.byId(H.hd[i]);
    if (!h) return null;
    const s = H.scl[i];
    return { mass: h.sp.mass * s * s * s, name: h.sp.name, icon: h.sp.icon, height: h.sp.H * s, radius: Math.max(h.sp.W, h.sp.H) * 0.55 * s, species: h.species };
  }

  /** Pop the animal off its feet (ragdoll / tumble). false = gone or the herd feature is off. */
  lift(i: number, vx = 0, vy = 3.2, vz = 0): boolean {
    const H = this.herds();
    if (!H || i < 0 || !H.used[i]) return false;
    H.launchOne(i, vx, vy, vz);
    const h = H.byId(H.hd[i]);
    if (h) H.stampede(h, H.x[i], H.z[i], 1);
    return this.alive(i, H.hd[i]);
  }

  /** Still flying under our control (ragdoll body bound to it, or a tumble). */
  alive(i: number, herd: number): boolean {
    const H = this.herds();
    if (!H || i < 0 || !H.used[i] || H.hd[i] !== herd) return false;
    const st = H.st[i];
    if (st === AST.tumble) return true;
    if (st !== AST.rag || !H.rags) return false;
    const r = H.rag[i];
    const B = r >= 0 ? H.rags.bodies[r] : null;
    return !!B && B.active && B.animal === i;
  }

  /** Body centre (LOCAL). */
  pointOf(i: number, herd: number, out: THREE.Vector3): THREE.Vector3 | null {
    if (!this.alive(i, herd)) return null;
    const H = this.herds()!;
    if (H.st[i] === AST.tumble) {
      const h = H.byId(herd);
      return out.set(H.x[i], H.y[i] + (h ? h.sp.H * 0.5 * H.scl[i] : 0.6), H.z[i]);
    }
    return H.rags!.centroid(H.rags!.bodies[H.rag[i]], out);
  }

  /** Common velocity (m/s, LOCAL). */
  velocityOf(i: number, herd: number, out: THREE.Vector3): THREE.Vector3 | null {
    if (!this.alive(i, herd)) return null;
    const H = this.herds()!;
    if (H.st[i] === AST.tumble) return out.set(H.vx[i], H.vy[i], H.vz[i]);
    const B = H.rags!.bodies[H.rag[i]];
    let x = 0, y = 0, z = 0;
    for (let k = 0; k < NP; k++) {
      x += B.p[k * 3] - B.q[k * 3];
      y += B.p[k * 3 + 1] - B.q[k * 3 + 1];
      z += B.p[k * 3 + 2] - B.q[k * 3 + 2];
    }
    const f = 1 / (NP * DT);
    return out.set(x * f, y * f, z * f);
  }

  /**
   * One fixed step of the hold: the common velocity eases toward hv + (target − centre)·rate (≤ maxV), gravity
   * cancelled; spin (rad/s about `axis`) turns the body around its centre. false = lost.
   */
  pin(i: number, herd: number, target: THREE.Vector3, hv: THREE.Vector3, rate: number, maxV: number, axis: THREE.Vector3 | null, spin: number): boolean {
    if (!this.alive(i, herd)) return false;
    const H = this.herds()!;
    const c = this.pointOf(i, herd, _c)!;
    let wx = (target.x - c.x) * rate, wy = (target.y - c.y) * rate, wz = (target.z - c.z) * rate;
    const wl = len3(wx, wy, wz);
    if (wl > maxV) {
      const k = maxV / wl;
      wx *= k;
      wy *= k;
      wz *= k;
    }
    wx += hv.x;
    wy += hv.y;
    wz += hv.z;
    if (H.st[i] === AST.tumble) {
      // rigid tumble: its own integrator subtracts g·dt each frame
      H.vx[i] += (wx - H.vx[i]) * 0.3;
      H.vy[i] += (wy - H.vy[i]) * 0.3 + G * DT;
      H.vz[i] += (wz - H.vz[i]) * 0.3;
      if (axis && spin) {
        H.wx[i] = axis.x * spin;
        H.wy[i] = axis.y * spin;
        H.wz[i] = axis.z * spin;
      }
      H.stT[i] = 0;
      return true;
    }
    const B = H.rags!.bodies[H.rag[i]];
    const v = this.velocityOf(i, herd, _v)!;
    const k = 0.28;
    const dx = (wx - v.x) * k * DT, dy = ((wy - v.y) * k + G * DT) * DT, dz = (wz - v.z) * k * DT;
    const P = B.p, Q = B.q;
    for (let n = 0; n < NP; n++) {
      const o = n * 3;
      Q[o] -= dx;
      Q[o + 1] -= dy;
      Q[o + 2] -= dz;
      if (axis && spin) {
        // ω × r: a turn about the aim (legs swing around the beam)
        const rx = P[o] - c.x, ry = P[o + 1] - c.y, rz = P[o + 2] - c.z;
        const s = spin * DT * DT * 0.35;
        Q[o] -= (axis.y * rz - axis.z * ry) * s;
        Q[o + 1] -= (axis.z * rx - axis.x * rz) * s;
        Q[o + 2] -= (axis.x * ry - axis.y * rx) * s;
      }
    }
    B.settled = false;
    B.calmT = 0;
    if (B.t > 20) B.t = 5; // the ragdoll gives up after 25 s: not while it hangs in the beam
    return true;
  }

  /** Throw: the common velocity becomes v (+ a tumble). */
  fling(i: number, herd: number, vx: number, vy: number, vz: number, spin: number): boolean {
    if (!this.alive(i, herd)) return false;
    const H = this.herds()!;
    if (H.st[i] === AST.tumble) {
      H.vx[i] = vx;
      H.vy[i] = vy;
      H.vz[i] = vz;
      H.wx[i] = (Math.random() - 0.5) * spin;
      H.wz[i] = (Math.random() - 0.5) * spin;
      return true;
    }
    const B = H.rags!.bodies[H.rag[i]];
    const v = this.velocityOf(i, herd, _v)!;
    H.rags!.kick(B, vx - v.x, vy - v.y, vz - v.z);
    // a cartwheel about the travel's side axis: head and hind particles get opposite vertical kicks
    const c = H.rags!.centroid(B, _c);
    const hl = Math.sqrt(vx * vx + vz * vz) || 1;
    const sx = vx / hl, sz = vz / hl;
    const s = spin * 0.5 * DT;
    for (let n = 0; n < NP; n++) {
      const o = n * 3;
      const along = (B.p[o] - c.x) * sx + (B.p[o + 2] - c.z) * sz;
      B.q[o + 1] += along * s;
    }
    return true;
  }

  /** Bounce a flying animal off a wall: velocity → reflected about n × restitution (+ a hop). */
  bounce(i: number, herd: number, n: THREE.Vector3, rest: number): void {
    const v = this.velocityOf(i, herd, _v);
    if (!v) return;
    const vn = v.x * n.x + v.y * n.y + v.z * n.z;
    if (vn >= 0) return;
    const k = -(1 + rest) * vn;
    this.fling(i, herd, (v.x + n.x * k) * 0.5, (v.y + n.y * k) * 0.5 + 2, (v.z + n.z * k) * 0.5, 4);
  }

  /** Voice + thud at a point (the herd's own sounds). */
  thud(x: number, y: number, z: number, k: number): void {
    this.herds()?.voices?.thud(x, y, z, k);
  }

  /** Whether slot i is a rigid-tumble animal (chickens): no ragdoll particles. */
  tumbling(i: number): boolean {
    const H = this.herds();
    return !!H && i >= 0 && H.st[i] === AST.tumble;
  }

  /** Origin shift: our cached points live in the grip; nothing to shift here (Herds shifts its own state). */
  get ready(): boolean {
    return !!this.herds();
  }
}
