import * as THREE from 'three';
import { QB, ROW_FLOATS, type Rig } from './clips';
import { len3 } from '../../core/math';

/**
 * C05 · quadruped verlet ragdolls (TODO(C03): replace with `ctx.ragdolls.launch({ template: 'quad', render: 'owner',
 * onPose })` when C03 grows a quad template). 14 particles: hips, shoulders, head, tail root, knee + hoof × 4. Sticks
 * keep the torso rigid, the neck floppy (range sticks), knees bendable within limits. Ground = a plane re-sampled
 * every few steps under the body; the player's car box pushes particles out (cows roll over the bonnet). The animal
 * system draws the body from its own live rows (`writeRow`: the 14 bone skin matrices from the particles).
 * Coordinates LOCAL; `shift` on origin shifts.
 */
export const NP = 14;
export const QP = { hipL: 0, hipR: 1, shL: 2, shR: 3, head: 4, tail: 5, kRL: 6, fRL: 7, kRR: 8, fRR: 9, kFL: 10, fFL: 11, kFR: 12, fFR: 13 } as const;
/** Particle → the bone whose skin matrix carries its bind position into the pose (launch from a clip frame). */
export const P_BONE = Int8Array.of(QB.pelvis, QB.pelvis, QB.chest, QB.chest, QB.head, QB.tail, QB.lRL, QB.lRL, QB.lRR, QB.lRR, QB.lFL, QB.lFL, QB.lFR, QB.lFR);
const MASS = Float32Array.of(0.17, 0.17, 0.17, 0.17, 0.07, 0.02, 0.04, 0.02, 0.04, 0.02, 0.04, 0.02, 0.04, 0.02);
const INV_M = Float32Array.from(MASS, (m) => 1 / m);
const RAD = Float32Array.of(0.18, 0.18, 0.18, 0.18, 0.12, 0.06, 0.06, 0.04, 0.06, 0.04, 0.06, 0.04, 0.06, 0.04);

/** Per-rig bind data: particle bind positions + constraint table (scale 1). */
export interface RagRig {
  rig: Rig;
  bind: Float32Array;
  ci: Uint8Array;
  cj: Uint8Array;
  cmin: Float32Array;
  cmax: Float32Array;
  /** Bind body size (radius scale for the particles). */
  size: number;
}

const ragRigs = new Map<Rig, RagRig>();
export function ragRigOf(rig: Rig): RagRig {
  let r = ragRigs.get(rig);
  if (r) return r;
  const b = new Float32Array(NP * 3);
  const put = (i: number, x: number, y: number, z: number) => b.set([x, y, z], i * 3);
  const { legX, legY, zR, zF, kneeF, kneeR, hockZ } = rig;
  put(QP.hipL, legX, legY, zR);
  put(QP.hipR, -legX, legY, zR);
  put(QP.shL, legX, legY, zF);
  put(QP.shR, -legX, legY, zF);
  put(QP.head, rig.headC.x, rig.headC.y, rig.headC.z);
  put(QP.tail, rig.tailPiv.x, rig.tailPiv.y, rig.tailPiv.z);
  put(QP.kRL, legX, kneeR, zR + hockZ);
  put(QP.fRL, legX, 0.03, zR);
  put(QP.kRR, -legX, kneeR, zR + hockZ);
  put(QP.fRR, -legX, 0.03, zR);
  put(QP.kFL, legX, kneeF, zF + 0.02);
  put(QP.fFL, legX, 0.03, zF);
  put(QP.kFR, -legX, kneeF, zF + 0.02);
  put(QP.fFR, -legX, 0.03, zF);
  const pairs: [number, number, number, number][] = [];
  const d = (i: number, j: number) => len3(b[i * 3] - b[j * 3], b[i * 3 + 1] - b[j * 3 + 1], b[i * 3 + 2] - b[j * 3 + 2]);
  const rigid = (i: number, j: number) => pairs.push([i, j, d(i, j), d(i, j)]);
  const range = (i: number, j: number, lo: number, hi: number) => pairs.push([i, j, d(i, j) * lo, d(i, j) * hi]);
  rigid(QP.hipL, QP.hipR);
  rigid(QP.shL, QP.shR);
  rigid(QP.hipL, QP.shL);
  rigid(QP.hipR, QP.shR);
  rigid(QP.hipL, QP.shR);
  rigid(QP.hipR, QP.shL);
  rigid(QP.head, QP.shL);
  rigid(QP.head, QP.shR);
  range(QP.head, QP.hipL, 0.82, 1.06);
  range(QP.head, QP.hipR, 0.82, 1.06);
  rigid(QP.tail, QP.hipL);
  rigid(QP.tail, QP.hipR);
  range(QP.tail, QP.shL, 0.96, 1.04);
  range(QP.tail, QP.shR, 0.96, 1.04);
  const legs: [number, number, number, number][] = [
    [QP.hipL, QP.kRL, QP.fRL, QP.hipR],
    [QP.hipR, QP.kRR, QP.fRR, QP.hipL],
    [QP.shL, QP.kFL, QP.fFL, QP.shR],
    [QP.shR, QP.kFR, QP.fFR, QP.shL],
  ];
  for (const [h, k, f, o] of legs) {
    rigid(h, k);
    rigid(k, f);
    range(h, f, 0.5, 1.0);
    range(k, o, 0.8, 1.3);
  }
  r = {
    rig, bind: b,
    ci: Uint8Array.from(pairs, (p) => p[0]),
    cj: Uint8Array.from(pairs, (p) => p[1]),
    cmin: Float32Array.from(pairs, (p) => p[2]),
    cmax: Float32Array.from(pairs, (p) => p[3]),
    size: rig.sp.H / 1.45,
  };
  ragRigs.set(rig, r);
  return r;
}

export class QBody {
  active = false;
  settled = false;
  animal = -1;
  rr: RagRig | null = null;
  s = 1;
  readonly p = new Float64Array(NP * 3);
  readonly q = new Float64Array(NP * 3);
  /** Render anchor (LOCAL): the instance translation the live rows are relative to. */
  ax = 0;
  ay = 0;
  az = 0;
  gA = 0;
  gBx = 0;
  gBz = 0;
  gcx = 0;
  gcz = 0;
  gStep = 99;
  calmT = 0;
  t = 0;
  airT = 0;
  lieT = 0;
  flail = 0;
  /** Highest point reached and take-off spot (records, cartwheel distance). */
  peak = 0;
  x0 = 0;
  z0 = 0;
  ground = false;
  landed = false;
  /** Tail lift (rad) follows the speed. */
  tailLift = 0;
}

/** The player's car as a box (LOCAL): centre, inverse rotation, half extents, velocity (m/s). */
export interface CarBox {
  on: boolean;
  c: THREE.Vector3;
  q: THREE.Quaternion;
  qi: THREE.Quaternion;
  h: THREE.Vector3;
  v: THREE.Vector3;
}

const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _r = new THREE.Matrix4();
const _rt = new THREE.Matrix4();
const _rti = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _left = new THREE.Vector3();
const _up = new THREE.Vector3();
const _hipM = new THREE.Vector3();
const _shM = new THREE.Vector3();
const _piv = new THREE.Vector3();
const _frame = new THREE.Matrix4();
const _sc = new THREE.Matrix4();
const _tx = new THREE.Matrix4();

const DT = 1 / 60;
const G = -9.81;

export class QuadRags {
  readonly bodies: QBody[];
  /** Live rows data (cap rows × 14 bones × 12 floats, laid out like the baked texture: width 42 texels RGBA). */
  constructor(readonly cap: number, private readonly data: Float32Array) {
    this.bodies = Array.from({ length: cap }, () => new QBody());
  }

  free(): number {
    for (let i = 0; i < this.cap; i++) if (!this.bodies[i].active) return i;
    return -1;
  }

  get activeCount(): number {
    let n = 0;
    for (const b of this.bodies) if (b.active) n++;
    return n;
  }

  /**
   * Start body `i` from a pose: `skin(b)` gives bone b's skin matrix (model space), `inst` the instance matrix
   * (LOCAL), velocity + spin (rad/s about the centroid) + an optional struck point (its particles lead).
   */
  launch(i: number, rr: RagRig, s: number, skin: (b: number, out: THREE.Matrix4) => THREE.Matrix4, inst: THREE.Matrix4, vx: number, vy: number, vz: number, wx: number, wy: number, wz: number, hit: THREE.Vector3 | null): QBody {
    const B = this.bodies[i];
    B.active = true;
    B.settled = false;
    B.rr = rr;
    B.s = s;
    B.t = 0;
    B.calmT = 0;
    B.airT = 0;
    B.gStep = 99;
    B.flail = Math.random() * 10;
    B.ground = false;
    B.landed = false;
    B.tailLift = 0;
    let cx = 0, cy = 0, cz = 0;
    for (let k = 0; k < NP; k++) {
      _v.set(rr.bind[k * 3], rr.bind[k * 3 + 1], rr.bind[k * 3 + 2]);
      _v.applyMatrix4(skin(P_BONE[k], _m)).applyMatrix4(inst);
      B.p[k * 3] = _v.x;
      B.p[k * 3 + 1] = _v.y;
      B.p[k * 3 + 2] = _v.z;
      cx += _v.x;
      cy += _v.y;
      cz += _v.z;
    }
    cx /= NP;
    cy /= NP;
    cz /= NP;
    B.ax = Math.round(cx);
    B.ay = Math.round(cy);
    B.az = Math.round(cz);
    B.peak = cy;
    B.x0 = cx;
    B.z0 = cz;
    for (let k = 0; k < NP; k++) {
      const rx = B.p[k * 3] - cx, ry = B.p[k * 3 + 1] - cy, rz = B.p[k * 3 + 2] - cz;
      let ux = vx + (wy * rz - wz * ry), uy = vy + (wz * rx - wx * rz), uz = vz + (wx * ry - wy * rx);
      if (hit) {
        const d2 = (B.p[k * 3] - hit.x) ** 2 + (B.p[k * 3 + 1] - hit.y) ** 2 + (B.p[k * 3 + 2] - hit.z) ** 2;
        const lead = d2 < 0.5 ? 1.45 : d2 < 1.6 ? 1.2 : 1;
        ux *= lead;
        uz *= lead;
      }
      B.q[k * 3] = B.p[k * 3] - ux * DT;
      B.q[k * 3 + 1] = B.p[k * 3 + 1] - uy * DT;
      B.q[k * 3 + 2] = B.p[k * 3 + 2] - uz * DT;
    }
    return B;
  }

  /** Add a velocity kick to every particle (blasts / a second hit). */
  kick(B: QBody, vx: number, vy: number, vz: number): void {
    for (let k = 0; k < NP; k++) {
      B.q[k * 3] -= vx * DT;
      B.q[k * 3 + 1] -= vy * DT;
      B.q[k * 3 + 2] -= vz * DT;
    }
    B.settled = false;
    B.calmT = 0;
    B.landed = false;
  }

  centroid(B: QBody, out: THREE.Vector3): THREE.Vector3 {
    let x = 0, y = 0, z = 0;
    for (let k = 0; k < NP; k++) {
      x += B.p[k * 3];
      y += B.p[k * 3 + 1];
      z += B.p[k * 3 + 2];
    }
    return out.set(x / NP, y / NP, z / NP);
  }

  /** One fixed step for every active, unsettled body. `ground(x, z)` = LOCAL ground height. */
  step(ground: (x: number, z: number) => number, car: CarBox, onLand: (B: QBody, speed: number) => void): void {
    for (const B of this.bodies) {
      if (!B.active || B.settled || !B.rr) continue;
      this.stepBody(B, ground, car, onLand);
    }
  }

  private stepBody(B: QBody, ground: (x: number, z: number) => number, car: CarBox, onLand: (B: QBody, speed: number) => void): void {
    const rr = B.rr!;
    const P = B.p, Q = B.q;
    B.t += DT;
    // ground plane under the body (every 6 steps)
    if (++B.gStep >= 6) {
      B.gStep = 0;
      let cx = 0, cz = 0;
      for (let k = 0; k < 4; k++) {
        cx += P[k * 3];
        cz += P[k * 3 + 2];
      }
      cx /= 4;
      cz /= 4;
      const g0 = ground(cx, cz);
      if (Number.isFinite(g0)) {
        const gx = ground(cx + 2, cz);
        const gz = ground(cx, cz + 2);
        B.gcx = cx;
        B.gcz = cz;
        B.gA = g0;
        B.gBx = Number.isFinite(gx) ? (gx - g0) / 2 : 0;
        B.gBz = Number.isFinite(gz) ? (gz - g0) / 2 : 0;
      }
    }
    // integrate (+ flailing hooves while airborne: the torso frame from the particles)
    const air = !B.ground;
    if (air) B.airT += DT;
    else B.airT = 0;
    let fx = 0, fy = 0, fz = 0, ux = 0, uy = 1, uz = 0;
    if (air && B.airT > 0.05) {
      fx = (P[3 * 2] + P[3 * 3]) / 2 - (P[0] + P[3]) / 2;
      fy = (P[3 * 2 + 1] + P[3 * 3 + 1]) / 2 - (P[1] + P[4]) / 2;
      fz = (P[3 * 2 + 2] + P[3 * 3 + 2]) / 2 - (P[2] + P[5]) / 2;
      const fl = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1;
      fx /= fl;
      fy /= fl;
      fz /= fl;
      const lx = P[0] - P[3], ly = P[1] - P[4], lz = P[2] - P[5];
      ux = fy * lz - fz * ly;
      uy = fz * lx - fx * lz;
      uz = fx * ly - fy * lx;
      const ul = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
      ux /= ul;
      uy /= ul;
      uz /= ul;
    }
    const damp = 0.9985;
    const gdt = G * DT * DT;
    for (let k = 0; k < NP; k++) {
      const o = k * 3;
      let vx = (P[o] - Q[o]) * damp, vy = (P[o + 1] - Q[o + 1]) * damp, vz = (P[o + 2] - Q[o + 2]) * damp;
      if (air && B.airT > 0.05 && k >= 6 && (k & 1) === 1) {
        // hooves kick: a running motion around the torso (legs flailing all the way)
        const ph = B.flail + B.t * 13 + k * 1.7;
        const a = 26 * DT * DT;
        vx += (fx * Math.sin(ph) + ux * Math.cos(ph)) * a;
        vy += (fy * Math.sin(ph) + uy * Math.cos(ph)) * a;
        vz += (fz * Math.sin(ph) + uz * Math.cos(ph)) * a;
      }
      Q[o] = P[o];
      Q[o + 1] = P[o + 1];
      Q[o + 2] = P[o + 2];
      P[o] += vx;
      P[o + 1] += vy + gdt;
      P[o + 2] += vz;
    }
    // constraints
    const s = B.s;
    const n = rr.ci.length;
    for (let it = 0; it < 4; it++) {
      for (let c = 0; c < n; c++) {
        const i = rr.ci[c] * 3, j = rr.cj[c] * 3;
        const dx = P[j] - P[i], dy = P[j + 1] - P[i + 1], dz = P[j + 2] - P[i + 2];
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d < 1e-6) continue;
        const lo = rr.cmin[c] * s, hi = rr.cmax[c] * s;
        let t = 0;
        if (d < lo) t = lo;
        else if (d > hi) t = hi;
        else continue;
        const wi = INV_M[rr.ci[c]], wj = INV_M[rr.cj[c]];
        const k = ((d - t) / d) / (wi + wj);
        P[i] += dx * k * wi;
        P[i + 1] += dy * k * wi;
        P[i + 2] += dz * k * wi;
        P[j] -= dx * k * wj;
        P[j + 1] -= dy * k * wj;
        P[j + 2] -= dz * k * wj;
      }
    }
    // the player's car pushes particles out of its box (relative normal velocity reflected)
    if (car.on) {
      const dx = P[0] - car.c.x, dz = P[2] - car.c.z;
      const reach = car.h.z + 4;
      if (dx * dx + dz * dz < reach * reach) this.carPush(B, car);
    }
    // ground: plane + bounce + friction
    let touch = false;
    let landV = 0;
    const sz = rr.size * s;
    for (let k = 0; k < NP; k++) {
      const o = k * 3;
      const gy = B.gA + B.gBx * (P[o] - B.gcx) + B.gBz * (P[o + 2] - B.gcz);
      const r = RAD[k] * sz;
      if (P[o + 1] < gy + r) {
        const vy = P[o + 1] - Q[o + 1];
        if (-vy / DT > landV) landV = -vy / DT;
        P[o + 1] = gy + r;
        Q[o + 1] = P[o + 1] + vy * 0.28;
        const mu = k < 4 || k === 4 ? 0.3 : 0.45;
        Q[o] = P[o] - (P[o] - Q[o]) * (1 - mu);
        Q[o + 2] = P[o + 2] - (P[o + 2] - Q[o + 2]) * (1 - mu);
        touch = true;
      }
    }
    if (touch && !B.ground && landV > 3) onLand(B, landV);
    B.ground = touch;
    if (touch) B.landed = true;
    // settle: everything slow on the ground for 0.7 s
    let maxV2 = 0, cy = 0;
    for (let k = 0; k < NP; k++) {
      const o = k * 3;
      const vx = P[o] - Q[o], vy = P[o + 1] - Q[o + 1], vz = P[o + 2] - Q[o + 2];
      const v2 = vx * vx + vy * vy + vz * vz;
      if (v2 > maxV2) maxV2 = v2;
      cy += P[o + 1];
    }
    cy /= NP;
    if (cy > B.peak) B.peak = cy;
    const sp = Math.sqrt(maxV2) / DT;
    B.tailLift += (Math.min(1.3, sp * 0.08) - B.tailLift) * 0.1;
    if (touch && sp < 0.45) {
      B.calmT += DT;
      if (B.calmT > 0.7) B.settled = true;
    } else B.calmT = 0;
    if (B.t > 25) B.settled = true;
  }

  private carPush(B: QBody, car: CarBox): void {
    const P = B.p, Q = B.q;
    for (let k = 0; k < NP; k++) {
      const o = k * 3;
      _v.set(P[o] - car.c.x, P[o + 1] - car.c.y, P[o + 2] - car.c.z).applyQuaternion(car.qi);
      const r = RAD[k] * 0.8;
      const ex = car.h.x + r - Math.abs(_v.x), ey = car.h.y + r - Math.abs(_v.y), ez = car.h.z + r - Math.abs(_v.z);
      if (ex <= 0 || ey <= 0 || ez <= 0) continue;
      // push out through the nearest face (the roof preferred: bodies roll over the bonnet)
      const eyy = _v.y > 0 ? ey * 0.6 : ey * 1.5;
      if (eyy <= ex && eyy <= ez) {
        _n.set(0, Math.sign(_v.y) || 1, 0);
        _v.y += _n.y * ey;
      } else if (ex <= ez) {
        _n.set(Math.sign(_v.x) || 1, 0, 0);
        _v.x += _n.x * ex;
      } else {
        _n.set(0, 0, Math.sign(_v.z) || 1);
        _v.z += _n.z * ez;
      }
      _n.applyQuaternion(car.q);
      _v.applyQuaternion(car.q);
      P[o] = car.c.x + _v.x;
      P[o + 1] = car.c.y + _v.y;
      P[o + 2] = car.c.z + _v.z;
      // relative velocity along the normal: reflect (a little bounce)
      const rvx = (P[o] - Q[o]) / DT - car.v.x, rvy = (P[o + 1] - Q[o + 1]) / DT - car.v.y, rvz = (P[o + 2] - Q[o + 2]) / DT - car.v.z;
      const vn = rvx * _n.x + rvy * _n.y + rvz * _n.z;
      if (vn < 0) {
        const j = -vn * 1.15 * DT;
        Q[o] -= _n.x * j;
        Q[o + 1] -= _n.y * j;
        Q[o + 2] -= _n.z * j;
      }
      B.settled = false;
      B.calmT = 0;
    }
  }

  /** Torso frame of a body: fwd (+Z), left (+X), up (+Y), hip / shoulder midpoints. Returns the yaw of fwd. */
  frame(B: QBody): number {
    const P = B.p;
    _hipM.set((P[0] + P[3]) / 2, (P[1] + P[4]) / 2, (P[2] + P[5]) / 2);
    _shM.set((P[6] + P[9]) / 2, (P[7] + P[10]) / 2, (P[8] + P[11]) / 2);
    _fwd.subVectors(_shM, _hipM).normalize();
    _left.set(P[0] - P[3] + P[6] - P[9], P[1] - P[4] + P[7] - P[10], P[2] - P[5] + P[8] - P[11]);
    _left.addScaledVector(_fwd, -_left.dot(_fwd)).normalize();
    _up.crossVectors(_fwd, _left);
    return Math.atan2(_fwd.x, _fwd.z);
  }

  /** Torso up vector (after frame()). */
  upY(): number {
    return _up.y;
  }

  /**
   * Bone skin matrices of body B into live row `row`, expressed in the frame F (null = translation by the anchor):
   * row bone = F⁻¹ × T(posed pivot) × R × S(s) × T(−bind pivot).
   */
  writeRow(B: QBody, row: number, F: THREE.Matrix4 | null): void {
    const rr = B.rr!;
    const rig = rr.rig;
    const pv = rig.piv;
    const P = B.p;
    const s = B.s;
    this.frame(B);
    if (F) _frame.copy(F).invert();
    else _frame.makeTranslation(-B.ax, -B.ay, -B.az);
    _rt.makeBasis(_left, _up, _fwd);
    _rti.copy(_rt).transpose();
    _sc.makeScale(s, s, s);
    const put = (b: number, px: number, py: number, pz: number, R: THREE.Matrix4) => {
      // M = T(p) × R × S × T(-pivot)
      _tx.makeTranslation(-pv[b * 3], -pv[b * 3 + 1], -pv[b * 3 + 2]);
      _m.multiplyMatrices(_sc, _tx);
      _m.premultiply(R);
      _m.elements[12] += px;
      _m.elements[13] += py;
      _m.elements[14] += pz;
      _m.premultiply(_frame);
      const e = _m.elements;
      const o = row * ROW_FLOATS + b * 12;
      const d = this.data;
      d[o] = e[0];
      d[o + 1] = e[4];
      d[o + 2] = e[8];
      d[o + 3] = e[12];
      d[o + 4] = e[1];
      d[o + 5] = e[5];
      d[o + 6] = e[9];
      d[o + 7] = e[13];
      d[o + 8] = e[2];
      d[o + 9] = e[6];
      d[o + 10] = e[10];
      d[o + 11] = e[14];
    };
    // posed pivot of a torso-attached bone: anchor point + R_t × s × (pivot − anchor bind)
    const torsoPiv = (b: number, mid: THREE.Vector3, bz: number) => {
      _piv.set(pv[b * 3], pv[b * 3 + 1] - rig.legY, pv[b * 3 + 2] - bz).multiplyScalar(s).applyMatrix4(_rt).add(mid);
      return _piv;
    };
    let p = torsoPiv(QB.pelvis, _hipM, rig.zR);
    put(QB.pelvis, p.x, p.y, p.z, _rt);
    p = torsoPiv(QB.spine, _hipM, rig.zR);
    put(QB.spine, p.x, p.y, p.z, _rt);
    p = torsoPiv(QB.chest, _shM, rig.zF);
    put(QB.chest, p.x, p.y, p.z, _rt);
    // neck: base on the torso, aimed at the head particle
    const nb = torsoPiv(QB.neck, _shM, rig.zF);
    const nbx = nb.x, nby = nb.y, nbz = nb.z;
    _a.set(rig.headC.x - pv[QB.neck * 3], rig.headC.y - pv[QB.neck * 3 + 1], rig.headC.z - pv[QB.neck * 3 + 2]).normalize();
    _b.set(P[QP.head * 3] - nbx, P[QP.head * 3 + 1] - nby, P[QP.head * 3 + 2] - nbz).normalize().applyMatrix4(_rti);
    _q.setFromUnitVectors(_a, _b);
    _r.makeRotationFromQuaternion(_q).premultiply(_rt);
    put(QB.neck, nbx, nby, nbz, _r);
    _c.set(pv[QB.head * 3] - pv[QB.neck * 3], pv[QB.head * 3 + 1] - pv[QB.neck * 3 + 1], pv[QB.head * 3 + 2] - pv[QB.neck * 3 + 2]).multiplyScalar(s).applyMatrix4(_r);
    put(QB.head, nbx + _c.x, nby + _c.y, nbz + _c.z, _r);
    // tail: lifted back with the speed
    _q.setFromAxisAngle(_c.set(1, 0, 0), B.tailLift);
    _r.makeRotationFromQuaternion(_q).premultiply(_rt);
    put(QB.tail, P[QP.tail * 3], P[QP.tail * 3 + 1], P[QP.tail * 3 + 2], _r);
    // legs: upper aims hip → knee, lower knee → hoof
    const leg = (ub: number, hipP: number, kneeP: number, hoofP: number) => {
      const lb = ub + 1;
      _a.set(pv[lb * 3] - pv[ub * 3], pv[lb * 3 + 1] - pv[ub * 3 + 1], pv[lb * 3 + 2] - pv[ub * 3 + 2]).normalize();
      _b.set(P[kneeP * 3] - P[hipP * 3], P[kneeP * 3 + 1] - P[hipP * 3 + 1], P[kneeP * 3 + 2] - P[hipP * 3 + 2]).normalize().applyMatrix4(_rti);
      _q.setFromUnitVectors(_a, _b);
      _r.makeRotationFromQuaternion(_q).premultiply(_rt);
      put(ub, P[hipP * 3], P[hipP * 3 + 1], P[hipP * 3 + 2], _r);
      _a.set(rr.bind[(kneeP + 1) * 3] - rr.bind[kneeP * 3], rr.bind[(kneeP + 1) * 3 + 1] - rr.bind[kneeP * 3 + 1], rr.bind[(kneeP + 1) * 3 + 2] - rr.bind[kneeP * 3 + 2]).normalize();
      _b.set(P[hoofP * 3] - P[kneeP * 3], P[hoofP * 3 + 1] - P[kneeP * 3 + 1], P[hoofP * 3 + 2] - P[kneeP * 3 + 2]).normalize().applyMatrix4(_rti);
      _q.setFromUnitVectors(_a, _b);
      _r.makeRotationFromQuaternion(_q).premultiply(_rt);
      put(lb, P[kneeP * 3], P[kneeP * 3 + 1], P[kneeP * 3 + 2], _r);
    };
    leg(QB.uRL, QP.hipL, QP.kRL, QP.fRL);
    leg(QB.uRR, QP.hipR, QP.kRR, QP.fRR);
    leg(QB.uFL, QP.shL, QP.kFL, QP.fFL);
    leg(QB.uFR, QP.shR, QP.kFR, QP.fFR);
  }

  shift(dx: number, dz: number): void {
    for (const B of this.bodies) {
      if (!B.active) continue;
      for (let k = 0; k < NP; k++) {
        B.p[k * 3] -= dx;
        B.p[k * 3 + 2] -= dz;
        B.q[k * 3] -= dx;
        B.q[k * 3 + 2] -= dz;
      }
      B.ax -= dx;
      B.az -= dz;
      B.gcx -= dx;
      B.gcz -= dz;
      B.x0 -= dx;
      B.z0 -= dz;
    }
  }
}

