import {
  HEAD_Q,
  HINGES,
  INV_MASS,
  MASS,
  MIN_I,
  MIN_J,
  MIN_L,
  NMIN,
  NP,
  NSTICK,
  P,
  RADIUS,
  STICK_I,
  STICK_J,
  STICK_L,
  TORSO,
  TORSO_MASS,
  TORSO_Q,
} from './body';

/** Contact kinds per particle in the current step. */
export const C_NONE = 0;
export const C_GROUND = 1;
export const C_PLANE = 2;

/**
 * C03 · position-Verlet solver for pooled 13-particle bodies. Structure of arrays over every slot, static constraint
 * tables (body.ts), no allocations in step code. Coordinates are LOCAL (the system shifts them on 'originShift').
 *  - integrate(): Verlet + gravity + quadratic air drag (+ water buoyancy / drag) + an optional pose drive (flail).
 *  - solve(): N iterations of rigid torso (shape matching) · neck spring · limb sticks · min-distance limits ·
 *    knee / elbow hinge projections · ground plane + contact plane (Rapier sweep result) projections.
 *  - post(): contact velocities (restitution above bounceMin, Coulomb friction, dynamic carriers' point velocity).
 */
export class Solver {
  readonly cap: number;
  /** Particle positions, previous positions (Verlet), render-previous (interpolation). cap × 13 × 3. */
  readonly p: Float32Array;
  readonly o: Float32Array;
  readonly r: Float32Array;
  /** Per-particle contact kind of the current step (cap × 13). */
  readonly cf: Uint8Array;
  // ── per slot ──
  readonly used: Uint8Array;
  readonly scale: Float32Array;
  /** Ground plane h = ga + gb·x + gc·z, unit normal (gnx, gny, gnz), friction; water level (NaN = none). */
  readonly ga: Float32Array;
  readonly gb: Float32Array;
  readonly gc: Float32Array;
  readonly gnx: Float32Array;
  readonly gny: Float32Array;
  readonly gnz: Float32Array;
  readonly gmu: Float32Array;
  readonly water: Float32Array;
  /** Contact / support plane from the world sweep: point, unit normal, carrier velocity, friction, steps left. */
  readonly cT: Int16Array;
  readonly cx: Float32Array;
  readonly cy: Float32Array;
  readonly cz: Float32Array;
  readonly cnx: Float32Array;
  readonly cny: Float32Array;
  readonly cnz: Float32Array;
  readonly cvx: Float32Array;
  readonly cvy: Float32Array;
  readonly cvz: Float32Array;
  readonly cmu: Float32Array;
  /** Impulse the contact plane received this step (kg·m/s, for the carrier's reaction). */
  readonly jx: Float32Array;
  readonly jy: Float32Array;
  readonly jz: Float32Array;
  /** Largest approach speed of this step's contacts (m/s) and on which plane (C_GROUND / C_PLANE). */
  readonly hitV: Float32Array;
  readonly hitK: Uint8Array;
  readonly hitP: Uint8Array;
  // scratch: predicted velocities of the body being solved (13 × 3)
  private vp = new Float32Array(NP * 3);
  /** Torso frame of the last solve (X left, Y up, Z forward as columns) + torso centroid. */
  readonly fr = new Float32Array(9);
  readonly fc = new Float32Array(3);

  constructor(cap: number) {
    this.cap = cap;
    const n = cap * NP * 3;
    this.p = new Float32Array(n);
    this.o = new Float32Array(n);
    this.r = new Float32Array(n);
    this.cf = new Uint8Array(cap * NP);
    const f = () => new Float32Array(cap);
    this.used = new Uint8Array(cap);
    this.scale = f();
    this.ga = f();
    this.gb = f();
    this.gc = f();
    this.gnx = f();
    this.gny = f();
    this.gnz = f();
    this.gmu = f();
    this.water = f();
    this.cT = new Int16Array(cap);
    this.cx = f();
    this.cy = f();
    this.cz = f();
    this.cnx = f();
    this.cny = f();
    this.cnz = f();
    this.cvx = f();
    this.cvy = f();
    this.cvz = f();
    this.cmu = f();
    this.jx = f();
    this.jy = f();
    this.jz = f();
    this.hitV = f();
    this.hitK = new Uint8Array(cap);
    this.hitP = new Uint8Array(cap);
  }

  alloc(): number {
    for (let s = 0; s < this.cap; s++) {
      if (this.used[s]) continue;
      this.used[s] = 1;
      this.cT[s] = 0;
      this.water[s] = NaN;
      this.gny[s] = 1;
      this.gnx[s] = 0;
      this.gnz[s] = 0;
      this.ga[s] = -1e6;
      this.gb[s] = 0;
      this.gc[s] = 0;
      this.gmu[s] = 0.55;
      return s;
    }
    return -1;
  }

  free(s: number): void {
    this.used[s] = 0;
  }

  /** Mass-weighted centroid of a slot → out[0..2]. */
  centroid(s: number, out: Float32Array | number[], src: Float32Array = this.p): void {
    const b = s * NP * 3;
    let x = 0, y = 0, z = 0;
    for (let i = 0; i < NP; i++) {
      const m = MASS[i];
      x += src[b + i * 3] * m;
      y += src[b + i * 3 + 1] * m;
      z += src[b + i * 3 + 2] * m;
    }
    const k = 1 / 71;
    out[0] = x * k;
    out[1] = y * k;
    out[2] = z * k;
  }

  /** Largest particle speed (m/s) of the last step. */
  maxSpeed(s: number, dt: number): number {
    const b = s * NP * 3;
    let m = 0;
    for (let i = 0; i < NP * 3; i += 3) {
      const dx = this.p[b + i] - this.o[b + i], dy = this.p[b + i + 1] - this.o[b + i + 1], dz = this.p[b + i + 2] - this.o[b + i + 2];
      const v = dx * dx + dy * dy + dz * dz;
      if (v > m) m = v;
    }
    return Math.sqrt(m) / dt;
  }

  /** Mass-weighted velocity (m/s) → out. */
  velocity(s: number, dt: number, out: Float32Array | number[]): void {
    const b = s * NP * 3;
    let x = 0, y = 0, z = 0;
    for (let i = 0; i < NP; i++) {
      const m = MASS[i], k = b + i * 3;
      x += (this.p[k] - this.o[k]) * m;
      y += (this.p[k + 1] - this.o[k + 1]) * m;
      z += (this.p[k + 2] - this.o[k + 2]) * m;
    }
    const f = 1 / (71 * dt);
    out[0] = x * f;
    out[1] = y * f;
    out[2] = z * f;
  }

  /**
   * Verlet step: gravity, air drag, water, then an optional pose drive (`drive` = 13 × xyz targets relative to the
   * torso centroid in the torso frame at scale 1, pulled with stiffness k; elbows / hands / knees / feet / head only).
   */
  integrate(s: number, dt: number, g: number, drag: number, drive: Float32Array | null, driveOff: number, k: number): void {
    const b = s * NP * 3;
    const p = this.p, o = this.o, r = this.r, vp = this.vp;
    const g2 = g * dt * dt;
    const wl = this.water[s];
    const wet = wl === wl;
    for (let i = 0; i < NP; i++) {
      const q = b + i * 3;
      r[q] = p[q];
      r[q + 1] = p[q + 1];
      r[q + 2] = p[q + 2];
      let vx = p[q] - o[q], vy = p[q + 1] - o[q + 1], vz = p[q + 2] - o[q + 2];
      const sp = Math.sqrt(vx * vx + vy * vy + vz * vz);
      let f = 1 - drag * sp;
      let ay = g2;
      if (wet && p[q + 1] < wl) {
        // buoyancy (limbs hang, torso floats) + 4× drag + viscous damping
        const depth = Math.min(1, (wl - p[q + 1]) / 0.35);
        const lift = i === P.hipL || i === P.hipR || i === P.shL || i === P.shR ? 1.35 : i === P.head ? 0.85 : 0.75;
        ay -= g2 * lift * depth;
        f = 1 - 4 * drag * sp - 0.06;
      }
      if (f < 0.5) f = 0.5;
      vx *= f;
      vy *= f;
      vz *= f;
      o[q] = p[q];
      o[q + 1] = p[q + 1];
      o[q + 2] = p[q + 2];
      p[q] += vx;
      p[q + 1] += vy + ay;
      p[q + 2] += vz;
      vp[i * 3] = vx;
      vp[i * 3 + 1] = vy + ay;
      vp[i * 3 + 2] = vz;
    }
    if (drive && k > 0) this.drive(s, drive, driveOff, k);
  }

  /** Pull limb particles toward a pose given in the torso frame (relative to the torso centroid, scale 1). */
  private drive(s: number, d: Float32Array, off: number, k: number): void {
    this.torsoFrame(s);
    const b = s * NP * 3;
    const p = this.p, R = this.fr, c = this.fc;
    const sc = this.scale[s];
    for (let i = 4; i < NP; i++) {
      const q = b + i * 3;
      const lx = d[off + i * 3] * sc, ly = d[off + i * 3 + 1] * sc, lz = d[off + i * 3 + 2] * sc;
      const tx = c[0] + R[0] * lx + R[3] * ly + R[6] * lz;
      const ty = c[1] + R[1] * lx + R[4] * ly + R[7] * lz;
      const tz = c[2] + R[2] * lx + R[5] * ly + R[8] * lz;
      p[q] += (tx - p[q]) * k;
      p[q + 1] += (ty - p[q + 1]) * k;
      p[q + 2] += (tz - p[q + 2]) * k;
    }
  }

  /** Torso frame (columns X left, Y up, Z forward) and mass-weighted torso centroid of a slot → this.fr / this.fc. */
  torsoFrame(s: number): void {
    const b = s * NP * 3;
    const p = this.p;
    const hl = b + P.hipL * 3, hr = b + P.hipR * 3, sl = b + P.shL * 3, sr = b + P.shR * 3;
    let ux = (p[sl] + p[sr] - p[hl] - p[hr]) * 0.5;
    let uy = (p[sl + 1] + p[sr + 1] - p[hl + 1] - p[hr + 1]) * 0.5;
    let uz = (p[sl + 2] + p[sr + 2] - p[hl + 2] - p[hr + 2]) * 0.5;
    let l = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
    ux /= l;
    uy /= l;
    uz /= l;
    let lx = p[sl] - p[sr] + p[hl] - p[hr];
    let ly = p[sl + 1] - p[sr + 1] + p[hl + 1] - p[hr + 1];
    let lz = p[sl + 2] - p[sr + 2] + p[hl + 2] - p[hr + 2];
    const d = lx * ux + ly * uy + lz * uz;
    lx -= ux * d;
    ly -= uy * d;
    lz -= uz * d;
    l = Math.sqrt(lx * lx + ly * ly + lz * lz);
    if (l < 1e-5) {
      // degenerate (crushed flat): any axis perpendicular to up
      if (Math.abs(ux) < 0.9) {
        lx = 0;
        ly = -uz;
        lz = uy;
      } else {
        lx = -uy;
        ly = ux;
        lz = 0;
      }
      l = Math.sqrt(lx * lx + ly * ly + lz * lz) || 1;
    }
    lx /= l;
    ly /= l;
    lz /= l;
    const R = this.fr;
    R[0] = lx;
    R[1] = ly;
    R[2] = lz;
    R[3] = ux;
    R[4] = uy;
    R[5] = uz;
    // forward = left × up
    R[6] = ly * uz - lz * uy;
    R[7] = lz * ux - lx * uz;
    R[8] = lx * uy - ly * ux;
    const m0 = MASS[P.hipL], m2 = MASS[P.shL];
    const k = 1 / TORSO_MASS;
    this.fc[0] = ((p[hl] + p[hr]) * m0 + (p[sl] + p[sr]) * m2) * k;
    this.fc[1] = ((p[hl + 1] + p[hr + 1]) * m0 + (p[sl + 1] + p[sr + 1]) * m2) * k;
    this.fc[2] = ((p[hl + 2] + p[hr + 2]) * m0 + (p[sl + 2] + p[sr + 2]) * m2) * k;
  }

  /**
   * Constraint iterations + collisions. `cpOn` = the contact plane is active this step. Particles that end a
   * projection touching a plane are flagged in cf (C_GROUND / C_PLANE).
   */
  solve(s: number, iters: number, cpOn: boolean, neckK: number): void {
    const b = s * NP * 3;
    const p = this.p;
    const sc = this.scale[s];
    const cf = this.cf;
    const fb = s * NP;
    for (let i = 0; i < NP; i++) cf[fb + i] = C_NONE;
    const R = this.fr, c = this.fc;
    const ga = this.ga[s], gb = this.gb[s], gc = this.gc[s];
    const gnx = this.gnx[s], gny = this.gny[s], gnz = this.gnz[s];
    const cx = this.cx[s], cy = this.cy[s], cz = this.cz[s];
    const cnx = this.cnx[s], cny = this.cny[s], cnz = this.cnz[s];
    for (let it = 0; it < iters; it++) {
      // ── rigid torso: shape matching onto the Gram-Schmidt torso frame ──
      this.torsoFrame(s);
      for (let n = 0; n < 4; n++) {
        const q = b + TORSO[n] * 3;
        const lx = TORSO_Q[n * 3] * sc, ly = TORSO_Q[n * 3 + 1] * sc, lz = TORSO_Q[n * 3 + 2] * sc;
        p[q] = c[0] + R[0] * lx + R[3] * ly + R[6] * lz;
        p[q + 1] = c[1] + R[1] * lx + R[4] * ly + R[7] * lz;
        p[q + 2] = c[2] + R[2] * lx + R[5] * ly + R[8] * lz;
      }
      // ── neck: the head springs toward its rest place on the torso (reaction spread over the torso) ──
      {
        const q = b + P.head * 3;
        const lx = HEAD_Q[0] * sc, ly = HEAD_Q[1] * sc, lz = HEAD_Q[2] * sc;
        const tx = c[0] + R[0] * lx + R[3] * ly + R[6] * lz;
        const ty = c[1] + R[1] * lx + R[4] * ly + R[7] * lz;
        const tz = c[2] + R[2] * lx + R[5] * ly + R[8] * lz;
        const ex = (tx - p[q]) * neckK, ey = (ty - p[q + 1]) * neckK, ez = (tz - p[q + 2]) * neckK;
        const wh = TORSO_MASS / (TORSO_MASS + MASS[P.head]);
        const wt = 1 - wh;
        p[q] += ex * wh;
        p[q + 1] += ey * wh;
        p[q + 2] += ez * wh;
        for (let n = 0; n < 4; n++) {
          const t = b + TORSO[n] * 3;
          p[t] -= ex * wt;
          p[t + 1] -= ey * wt;
          p[t + 2] -= ez * wt;
        }
      }
      // ── limb + head sticks ──
      for (let k = 0; k < NSTICK; k++) {
        const i = STICK_I[k], j = STICK_J[k];
        const qi = b + i * 3, qj = b + j * 3;
        const dx = p[qj] - p[qi], dy = p[qj + 1] - p[qi + 1], dz = p[qj + 2] - p[qi + 2];
        const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (len < 1e-6) continue;
        const wi = INV_MASS[i], wj = INV_MASS[j];
        const diff = (len - STICK_L[k] * sc) / (len * (wi + wj));
        p[qi] += dx * diff * wi;
        p[qi + 1] += dy * diff * wi;
        p[qi + 2] += dz * diff * wi;
        p[qj] -= dx * diff * wj;
        p[qj + 1] -= dy * diff * wj;
        p[qj + 2] -= dz * diff * wj;
      }
      // ── min-distance joint limits ──
      for (let k = 0; k < NMIN; k++) {
        const i = MIN_I[k], j = MIN_J[k];
        const qi = b + i * 3, qj = b + j * 3;
        const dx = p[qj] - p[qi], dy = p[qj + 1] - p[qi + 1], dz = p[qj + 2] - p[qi + 2];
        const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const min = MIN_L[k] * sc;
        if (len >= min || len < 1e-6) continue;
        const wi = INV_MASS[i], wj = INV_MASS[j];
        const diff = (len - min) / (len * (wi + wj));
        p[qi] += dx * diff * wi;
        p[qi + 1] += dy * diff * wi;
        p[qi + 2] += dz * diff * wi;
        p[qj] -= dx * diff * wj;
        p[qj + 1] -= dy * diff * wj;
        p[qj + 2] -= dz * diff * wj;
      }
      // ── hinges: knees bend forward, elbows backward (torso frame); thighs don't swing far behind the hips ──
      this.hinges(s, b, sc);
      // ── collisions: ground plane, contact plane ──
      for (let i = 0; i < NP; i++) {
        const q = b + i * 3;
        const rad = RADIUS[i] * sc;
        const h = ga + gb * p[q] + gc * p[q + 2];
        const dg = (p[q + 1] - h) * gny - rad;
        if (dg < 0) {
          p[q] -= gnx * dg;
          p[q + 1] -= gny * dg;
          p[q + 2] -= gnz * dg;
          cf[fb + i] = C_GROUND;
        }
        if (cpOn) {
          const dc = (p[q] - cx) * cnx + (p[q + 1] - cy) * cny + (p[q + 2] - cz) * cnz - rad;
          if (dc < 0) {
            p[q] -= cnx * dc;
            p[q + 1] -= cny * dc;
            p[q + 2] -= cnz * dc;
            cf[fb + i] = C_PLANE;
          }
        }
      }
    }
    // keep the frame current for the skin / settle logic
    this.torsoFrame(s);
  }

  private hinges(s: number, b: number, sc: number): void {
    const p = this.p, R = this.fr;
    const fx = R[6], fy = R[7], fz = R[8];
    for (let h = 0; h < 4; h++) {
      const H = HINGES[h];
      const qa = b + H[0] * 3, qm = b + H[1] * 3, qe = b + H[2] * 3;
      const sign = H[3];
      // line root → end
      let dx = p[qe] - p[qa], dy = p[qe + 1] - p[qa + 1], dz = p[qe + 2] - p[qa + 2];
      const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dl < 1e-4) continue;
      dx /= dl;
      dy /= dl;
      dz /= dl;
      // preferred bend direction, perpendicular to the line
      let bx = fx * sign, by = fy * sign, bz = fz * sign;
      const bd = bx * dx + by * dy + bz * dz;
      bx -= dx * bd;
      by -= dy * bd;
      bz -= dz * bd;
      const bl = Math.sqrt(bx * bx + by * by + bz * bz);
      if (bl < 0.3) continue; // limb along the bend axis: no preferred side
      bx /= bl;
      by /= bl;
      bz /= bl;
      // mid joint offset from the line, along the bend direction
      const mx = p[qm] - p[qa], my = p[qm + 1] - p[qa + 1], mz = p[qm + 2] - p[qa + 2];
      const side = mx * bx + my * by + mz * bz;
      if (side < 0) {
        // bent the wrong way: mirror half of it to the right side
        const k = -1.5 * side;
        p[qm] += bx * k;
        p[qm + 1] += by * k;
        p[qm + 2] += bz * k;
      }
      if (sign > 0) {
        // hip extension limit: the knee may not swing more than ~25° behind the hip (torso frame)
        const kz = mx * fx + my * fy + mz * fz;
        const lim = -0.18 * sc;
        if (kz < lim) {
          const k = lim - kz;
          p[qm] += fx * k;
          p[qm + 1] += fy * k;
          p[qm + 2] += fz * k;
        }
      }
    }
  }

  /**
   * Contact velocities after the iterations: restitution (only above bounceMin m/s), Coulomb friction and, for the
   * contact plane, the carrier's velocity (× carry along the normal). Accumulates the plane's impulse (jx/jy/jz) and
   * the largest approach speed (hitV / hitK / hitP).
   */
  post(s: number, dt: number, e: number, bounceMin: number, carry: number): void {
    const b = s * NP * 3;
    const p = this.p, o = this.o, vp = this.vp, cf = this.cf;
    const fb = s * NP;
    const idt = 1 / dt;
    let jx = 0, jy = 0, jz = 0;
    let hv = 0, hk = 0, hp = 0;
    for (let i = 0; i < NP; i++) {
      const kind = cf[fb + i];
      if (kind === C_NONE) continue;
      const q = b + i * 3;
      let nx: number, ny: number, nz: number, bx = 0, by = 0, bz = 0, mu: number;
      if (kind === C_GROUND) {
        nx = this.gnx[s];
        ny = this.gny[s];
        nz = this.gnz[s];
        mu = this.gmu[s];
      } else {
        nx = this.cnx[s];
        ny = this.cny[s];
        nz = this.cnz[s];
        bx = this.cvx[s];
        by = this.cvy[s];
        bz = this.cvz[s];
        mu = this.cmu[s];
      }
      // velocities (m/s): now (after projections) and predicted (before), relative to the surface
      const vx = (p[q] - o[q]) * idt - bx, vy = (p[q + 1] - o[q + 1]) * idt - by, vz = (p[q + 2] - o[q + 2]) * idt - bz;
      const ux = vp[i * 3] * idt - bx, uy = vp[i * 3 + 1] * idt - by, uz = vp[i * 3 + 2] * idt - bz;
      const vin = ux * nx + uy * ny + uz * nz; // < 0: approaching
      let vn = vx * nx + vy * ny + vz * nz;
      const tx = vx - nx * vn, ty = vy - ny * vn, tz = vz - nz * vn;
      // bounce only real impacts; resting / separating contacts keep their own normal speed (+ ≤ 2 m/s of push-out)
      if (vin < -bounceMin) vn = -e * vin;
      else vn = Math.min(Math.max(vn, 0), Math.max(vin, 0) + 2);
      const dvn = Math.max(0, vn - vin);
      const tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
      const tk = tl > 1e-6 ? Math.max(0, 1 - (mu * dvn) / tl) : 0;
      let wx = bx + nx * vn + tx * tk, wy = by + ny * vn + ty * tk, wz = bz + nz * vn + tz * tk;
      if (kind === C_PLANE && carry > 1) {
        const bn = bx * nx + by * ny + bz * nz;
        if (bn > 0) {
          wx += nx * bn * (carry - 1);
          wy += ny * bn * (carry - 1);
          wz += nz * bn * (carry - 1);
        }
      }
      o[q] = p[q] - wx * dt;
      o[q + 1] = p[q + 1] - wy * dt;
      o[q + 2] = p[q + 2] - wz * dt;
      if (kind === C_PLANE) {
        const m = MASS[i];
        jx += (wx - (ux + bx)) * m;
        jy += (wy - (uy + by)) * m;
        jz += (wz - (uz + bz)) * m;
      }
      if (-vin > hv) {
        hv = -vin;
        hk = kind;
        hp = i;
      }
    }
    this.jx[s] = jx;
    this.jy[s] = jy;
    this.jz[s] = jz;
    this.hitV[s] = hv;
    this.hitK[s] = hk;
    this.hitP[s] = hp;
  }

  /** Shift a slot's positions (floating origin). */
  shift(s: number, dx: number, dz: number): void {
    const b = s * NP * 3;
    for (let i = 0; i < NP * 3; i += 3) {
      this.p[b + i] -= dx;
      this.p[b + i + 2] -= dz;
      this.o[b + i] -= dx;
      this.o[b + i + 2] -= dz;
      this.r[b + i] -= dx;
      this.r[b + i + 2] -= dz;
    }
    this.ga[s] += this.gb[s] * dx + this.gc[s] * dz; // h(x) = ga + gb·x: x_old = x_new + dx
    this.cx[s] -= dx;
    this.cz[s] -= dz;
  }
}
