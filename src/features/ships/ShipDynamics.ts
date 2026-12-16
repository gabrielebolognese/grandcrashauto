import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { newWaterInfo, waterInfoAbs } from '../../terrain/gen/water';
import { SHIP_DRIVE, SHIP_SPECS, SHIPS_CFG, type ShipDriveSpec } from './config';
import type { ShipTemplate } from './models/template';
import { addF, addQ, clampA, type FloatDrive, type FloatStep, type ShipFloat } from './ShipFloat';
import type { ShipTypeId } from './types';
import '../../terrain/api';
import '../../world/env/api';

/**
 * SH02 · a driven hull's hydrodynamics (player helm or ShipAutopilot, same path), plugged into ShipFloat as its drive:
 *  - engine: the shaft order n slews toward the telegraph / throttle at 1 / spool per second; thrust a0·n² (ahead) with
 *    a0 = atanh(0.9)·vTop / a, so 0 → 90 % top speed takes exactly `a` seconds against R(v) = Tmax (v / vTop)²
 *    (× a wave-making rise past vTop so OVERDRIVE ×4 thrust tops out at ×1.25 speed). Astern: the braking thrust while
 *    still going ahead is solved per type from the crash-stop distance (1-D sim + bisection, cached), astern-going
 *    thrust = asternShare × a0. Thrust only while the propeller is wet (jumping boats rev free);
 *  - hull resistance along the bow at the c.o.m.; lateral resistance at mid-draft (below the c.o.m.: big ships heel
 *    out in turns; planing boats at the c.o.m. + a lean-in torque: they bank into turns);
 *  - rudder: yaw from ½ρv²A·C_l(δ) ∝ v_flow² (prop wash included: ships turn while gathering way), applied as a side
 *    force at the rudder (kick + inward heel at first); yaw damping ∝ v, so the turning circle is speed independent
 *    and equals the spec's Ø (small fast boats: capped at latG, the circle widens with speed); bow thrusters < 3 m/s;
 *  - planing hulls: dynamic lift + a trim hump (the bow lifts, the hull climbs onto the plane);
 *  - anchor: a 2 s chain run, then a spring tether at the bow (rest = scope × depth): the ship pivots round it; the
 *    chain parts above anchorSnap.
 * All forces are accelerations × the physics mass (exact accelerations under the 40 kt cap). Allocation-free per step.
 */

const DEG = Math.PI / 180;
export const DMAX = 35 * DEG;
const ATANH09 = Math.atanh(0.9);
/** tiny linear hull drag (1/s): a drifting ship comes to rest */
const C1 = 0.002;
const WI = newWaterInfo();
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const smooth = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / Math.max(1e-6, b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/** Wave-making rise past top speed so that OVERDRIVE (thrust × T) tops out at × V: (V²(1 + k(V − 1)) = T). */
export function overdriveK(): number {
  const T = Math.max(1.01, SHIPS_CFG.overdriveThrust);
  const V = Math.max(1.01, SHIPS_CFG.overdriveTop);
  return Math.max(0, (T / (V * V) - 1) / (V - 1));
}

/** Hull resistance as an acceleration (m/s², signed with v). */
export function resistA(a0: number, vTop: number, v: number, odK: number): number {
  const x = v / vTop;
  const ax = Math.abs(x);
  return a0 * x * ax * (1 + odK * Math.max(0, ax - 1)) + C1 * v;
}

/** Crash stop from full ahead (shaft 1 → −1 at 1 / spool per s): distance (m) for a braking thrust aA. */
export function stopDistance(vTop: number, a0: number, spool: number, aA: number, aRev: number, odK: number): number {
  let v = vTop;
  let n = 1;
  let s = 0;
  const sp = Math.max(0.05, spool);
  const dt = clamp(sp / 15, 0.01, 0.25);
  const vb = 0.25 * vTop;
  for (let i = 0; i < 40000; i++) {
    n = Math.max(-1, n - dt / sp);
    const thr = n >= 0 ? a0 * n * n : -n * n * (aRev + (aA - aRev) * clamp(v / vb, 0, 1));
    const a = thr - resistA(a0, vTop, v, odK);
    if (a < 0 && v + a * dt <= 0) {
      s += (v * v) / (2 * -a);
      return s;
    }
    v += a * dt;
    s += v * dt;
  }
  return s;
}

const solved = new Map<string, number>();
/** The braking thrust (m/s²) that stops this hull from full speed in `stop` m (bisection, cached per numbers). */
export function solveAstern(vTop: number, a0: number, spool: number, stop: number, aRev: number, odK: number): number {
  const key = `${vTop.toFixed(3)}|${a0.toFixed(5)}|${spool}|${stop}|${aRev.toFixed(5)}|${odK.toFixed(3)}`;
  const c = solved.get(key);
  if (c !== undefined) return c;
  let lo = Math.log(Math.max(1e-4, aRev * 0.25));
  let hi = Math.log(400);
  let out: number;
  if (stopDistance(vTop, a0, spool, Math.exp(hi), aRev, odK) > stop) out = Math.exp(hi);
  else if (stopDistance(vTop, a0, spool, Math.exp(lo), aRev, odK) < stop) out = Math.exp(lo);
  else {
    for (let i = 0; i < 36; i++) {
      const mid = (lo + hi) / 2;
      if (stopDistance(vTop, a0, spool, Math.exp(mid), aRev, odK) > stop) lo = mid;
      else hi = mid;
    }
    out = Math.exp((lo + hi) / 2);
  }
  solved.set(key, out);
  return out;
}

export type AnchorState = 'up' | 'running' | 'holding';

export class ShipDynamics implements FloatDrive {
  readonly type: ShipTypeId;
  readonly d: ShipDriveSpec;
  readonly L: number;
  readonly vTop: number;
  readonly a0: number;
  readonly aA: number;
  readonly aRev: number;
  readonly odK: number;
  /** yaw: damping N' (1/m) and rudder gain K' (1/m²): steady r = K'/N' · v · δn → circle Ø at full rudder */
  readonly Np: number;
  readonly Kp: number;
  /** root-space points: prop, rudder, bow thruster, hawse (bow), and the lateral-resistance height */
  readonly prop = new THREE.Vector3();
  readonly propR: number;
  readonly rudder = new THREE.Vector3();
  readonly thruster: THREE.Vector3 | null;
  readonly hawse = new THREE.Vector3();
  readonly latY: number;
  readonly planing: boolean;
  // ── commands (helm / autopilot) ──
  /** shaft order −1 … 1.1 */
  nCmd = 0;
  /** −1 … 1, + = starboard */
  rudderCmd = 0;
  /** bow thruster −1 … 1, + = bow to starboard (follows the rudder below thrusterMaxV) */
  thrusterCmd = 0;
  overdrive = false;
  // ── state ──
  n = 0;
  /** rudder angle (rad, + = starboard) */
  delta = 0;
  anchor: AnchorState = 'up';
  anchorT = 0;
  /** LOCAL anchor point on the seabed + rest length (m) */
  readonly anchorP = new THREE.Vector3();
  anchorRest = 0;
  /** chain parted this step (the player reads + clears it) */
  chainParted = false;
  anchorBit = false;
  // ── outputs of the last step ──
  vl = 0;
  vt = 0;
  r = 0;
  propWet = 1;
  thrustA = 0;
  /** heave of planing lift (share of the weight) */
  lift = 0;
  /** the side she heels to when she runs aground straight (−1 port, 1 starboard) */
  readonly heelSide = Math.random() < 0.5 ? -1 : 1;

  constructor(private readonly ctx: GameContext, readonly tpl: ShipTemplate, readonly f: ShipFloat) {
    const type = tpl.type;
    this.type = type;
    const spec = SHIP_SPECS[type];
    this.d = SHIPS_CFG.types?.[type]?.drive ?? SHIP_DRIVE[type];
    const d = this.d;
    this.L = spec.L;
    this.vTop = spec.topSpeed / 3.6;
    this.a0 = (ATANH09 * this.vTop) / Math.max(0.5, d.a);
    this.odK = overdriveK();
    // astern-going thrust: big ships ≈ 60 % top speed astern, throttle boats back slowly (≈ 20 %)
    this.aRev = this.a0 * clamp(d.small ? SHIPS_CFG.asternShareSmall : SHIPS_CFG.asternShare, 0.01, 1);
    this.aA = solveAstern(this.vTop, this.a0, d.spool, Math.max(1, d.stop), this.aRev, this.odK);
    this.Np = 1 / (Math.max(0.2, SHIPS_CFG.yawT) * spec.L);
    this.Kp = this.Np / Math.max(1, spec.turnDia / 2);
    this.planing = d.planing > 0;
    const com = f.com;
    // the prop: the template's first propeller (else low at the stern)
    const pr = tpl.props[0];
    if (pr) this.prop.copy(pr.position);
    else this.prop.set(0, tpl.waterlineY - spec.T * 0.6, tpl.sternZ + spec.L * 0.04);
    this.propR = pr ? Math.max(0.15, pr.radius) : Math.max(0.15, spec.T * 0.3);
    const ru = tpl.rudders[0];
    if (ru) this.rudder.copy(ru);
    else this.rudder.set(0, tpl.waterlineY - spec.T * 0.5, tpl.sternZ + spec.L * 0.02);
    // a rudder at the c.o.m. would give no yaw: keep it aft
    if (this.rudder.z - com.z > -spec.L * 0.2) this.rudder.z = com.z - spec.L * 0.4;
    this.thruster = d.thruster ? (tpl.bowThruster ? tpl.bowThruster.clone() : new THREE.Vector3(0, tpl.waterlineY - spec.T * 0.5, tpl.bowZ - spec.L * 0.08)) : null;
    this.hawse.set(0, tpl.deckY, tpl.bowZ - spec.L * 0.03);
    // lateral resistance: mid-draft for displacement hulls (heel out), the c.o.m. height for planing boats
    this.latY = this.planing && d.small ? com.y : tpl.waterlineY - spec.T * 0.5;
  }

  /** Floating origin: the anchor point is LOCAL. */
  shift(dx: number, dz: number): void {
    this.anchorP.x -= dx;
    this.anchorP.z -= dz;
  }

  /** Engines stop, rudder amidships (exit / autopilot off). */
  idle(): void {
    this.nCmd = 0;
    this.rudderCmd = 0;
    this.thrusterCmd = 0;
    this.overdrive = false;
  }

  /** Drop the anchor at the bow (LOCAL bow point + still level known) → chain run → tether. */
  dropAnchor(bow: THREE.Vector3, level: number): boolean {
    if (this.anchor !== 'up') return false;
    const off = this.ctx.origin.offset;
    const terr = this.ctx.terrain;
    const I = terr?.waterInfo ? terr.waterInfo(bow.x, bow.z, WI) : waterInfoAbs(bow.x + off.x, bow.z + off.z, WI);
    const ground = Number.isFinite(I.ground) ? I.ground : level - 30;
    const lvl = I.kind === 'none' ? level : I.level;
    const depth = Math.max(2, lvl - ground);
    this.anchorP.set(bow.x, Math.min(ground, lvl - 2), bow.z);
    this.anchorRest = Math.max(this.L * 0.25, SHIPS_CFG.anchorScope * depth);
    const hs = Math.sqrt(this.f.vel.x * this.f.vel.x + this.f.vel.z * this.f.vel.z);
    this.anchor = hs > SHIPS_CFG.anchorRun ? 'running' : 'holding';
    this.anchorT = 0;
    this.anchorBit = false;
    return true;
  }

  raiseAnchor(): boolean {
    if (this.anchor === 'up') return false;
    this.anchor = 'up';
    this.anchorBit = false;
    return true;
  }

  apply(f: ShipFloat, S: FloatStep): void {
    const C = SHIPS_CFG;
    const R = S.R;
    const dt = S.dt;
    const M = S.M;
    const d = this.d;
    const px = R[0], py = R[3], pz = R[6]; // port (+X)
    const ux = R[1], uy = R[4], uz = R[7]; // up
    const fx = R[2], fy = R[5], fz = R[8]; // bow
    const vl = S.vx * fx + S.vy * fy + S.vz * fz;
    const vt = S.vx * px + S.vy * py + S.vz * pz;
    const r = S.wx * ux + S.wy * uy + S.wz * uz;
    this.vl = vl;
    this.vt = vt;
    this.r = r;
    const vTop = this.vTop;
    // ── engine + rudder slew ──
    const spool = Math.max(0.05, d.spool);
    const nT = clamp(this.nCmd, -1, 1.1);
    this.n += clamp(nT - this.n, -dt / spool, dt / spool);
    const dT = clamp(this.rudderCmd, -1, 1) * DMAX;
    const sl = Math.max(1, d.slew) * DEG * dt;
    this.delta += clamp(dT - this.delta, -sl, sl);
    // ── wet shares: hull (nearly airborne → no water forces), prop (out of the water → no thrust) ──
    const wetHull = clamp(f.submerged / 0.15, 0, 1);
    const pp = this.prop;
    const pwx = S.tx + R[0] * pp.x + R[1] * pp.y + R[2] * pp.z;
    const pwy = S.ty + R[3] * pp.x + R[4] * pp.y + R[5] * pp.z;
    const pwz = S.tz + R[6] * pp.x + R[7] * pp.y + R[8] * pp.z;
    const lvl = f.level();
    let propWet = 0;
    if (lvl === lvl) {
      const env = this.ctx.env;
      const surf = lvl + (env.waveHeightAt ? env.waveHeightAt(pwx, pwz, lvl) : 0);
      propWet = clamp((surf - pwy) / (this.propR * 2) + 0.5, 0, 1);
    }
    this.propWet = propWet;
    // ── thrust at the prop (below the c.o.m.: the bow lifts under power) ──
    const n = this.n;
    const od = this.overdrive ? Math.max(1, C.overdriveThrust) : 1;
    let aT = n >= 0 ? this.a0 * n * n * od : -n * n * (this.aRev + (this.aA - this.aRev) * clamp(vl / (0.25 * vTop), 0, 1)) * (this.overdrive ? 1.5 : 1);
    aT *= propWet;
    this.thrustA = aT;
    if (aT !== 0) addF(pwx, pwy, pwz, M * aT * fx, M * aT * fy, M * aT * fz);
    if (wetHull > 0) {
      // ── hull resistance (c.o.m.) ──
      const aR = clampA(-resistA(this.a0, vTop, vl, this.odK) * wetHull, vl, dt);
      addF(S.cx, S.cy, S.cz, M * aR * fx, M * aR * fy, M * aR * fz);
      // ── lateral resistance at mid-draft (planing boats: at the c.o.m.) ──
      const aL = clampA(-(C.latLin * vt + (C.latQuad / this.L) * vt * Math.abs(vt)) * wetHull, vt, dt);
      const ly = this.latY - f.com.y;
      addF(S.cx + ux * ly, S.cy + uy * ly, S.cz + uz * ly, M * aL * px, M * aL * py, M * aL * pz);
    }
    // ── rudder (side force at the rudder) + yaw damping ──
    const Iy = f.inertia.y;
    const vEff = Math.max(Math.abs(vl), 0.15 * vTop + 0.3);
    let dn = this.delta / DMAX;
    if (d.latG > 0 && vl > 1) {
      // small fast boats: steady lateral g capped (the circle widens with speed)
      const cap = (d.latG * 9.81 * (this.Np / this.Kp)) / (vl * vl);
      if (cap < 1) dn = clamp(dn, -cap, cap);
    }
    const vf2 = vl * Math.abs(vl) + C.wash * Math.max(0, n) * vTop * vTop;
    const rw = Math.min(wetHull, 0.3 + 0.7 * propWet);
    const aYaw = -this.Kp * vf2 * dn * rw;
    const ru = this.rudder;
    const lz = ru.z - f.com.z;
    if (aYaw !== 0 && lz < -0.5) {
      const Fp = (Iy * aYaw) / lz;
      const rwx = S.tx + R[0] * ru.x + R[1] * ru.y + R[2] * ru.z;
      const rwy = S.ty + R[3] * ru.x + R[4] * ru.y + R[5] * ru.z;
      const rwz = S.tz + R[6] * ru.x + R[7] * ru.y + R[8] * ru.z;
      addF(rwx, rwy, rwz, Fp * px, Fp * py, Fp * pz);
    }
    const aD = clampA(-this.Np * vEff * r * wetHull, r, dt);
    addQ(Iy * aD * ux, Iy * aD * uy, Iy * aD * uz);
    // ── bow thruster (slow): side force at the bow ──
    const th = this.thruster;
    if (th && this.thrusterCmd !== 0 && wetHull > 0) {
      const k = clamp(C.thrusterMaxV + 1 - Math.abs(vl), 0, 1);
      if (k > 0) {
        const Fp = -M * C.thrusterAcc * clamp(this.thrusterCmd, -1, 1) * k * wetHull;
        const twx = S.tx + R[0] * th.x + R[1] * th.y + R[2] * th.z;
        const twy = S.ty + R[3] * th.x + R[4] * th.y + R[5] * th.z;
        const twz = S.tz + R[6] * th.x + R[7] * th.y + R[8] * th.z;
        addF(twx, twy, twz, Fp * px, Fp * py, Fp * pz);
      }
    }
    // ── planing: lift, the trim hump (bow up), lean into turns ──
    this.lift = 0;
    if (this.planing && wetHull > 0) {
      const x = Math.max(0, vl) / vTop;
      const sh = d.planing * smooth(d.planeFrom, Math.min(1, d.planeFrom + 0.35), x);
      this.lift = sh;
      if (sh > 0) {
        const L = M * 9.81 * sh * wetHull;
        addF(S.cx, S.cy, S.cz, L * ux, L * uy, L * uz);
      }
      const trim = d.small ? (5 * Math.exp(-(((x - 0.3) / 0.14) ** 2)) + 2.5 * smooth(0.35, 0.8, x)) * DEG : 1.5 * smooth(0.6, 1, x) * DEG;
      const Qt = -f.kPitch * trim * wetHull;
      addQ(Qt * px, Qt * py, Qt * pz);
      if (d.small) {
        const lean = clamp((-r * Math.max(0, vl)) / 9.81 * 0.55, -C.leanDeg * DEG, C.leanDeg * DEG);
        const Ql = M * 9.81 * Math.max(0.05, f.GM) * Math.sin(lean) * S.wetC;
        addQ(Ql * fx, Ql * fy, Ql * fz);
      }
    }
    // ── aground at speed: the bilge digs in on one side and she heels over in the sand (toward her drift) ──
    if (f.grounded > 0.08) {
      const side = Math.abs(vt) > 0.3 ? (vt > 0 ? -1 : 1) : this.heelSide;
      const tgt = side * Math.min(C.beachHeelDeg * DEG, (C.beachHeelDeg * DEG * f.grounded) / 0.3);
      const Qh = M * 9.81 * Math.max(0.5, f.GM) * (Math.sin(tgt) - Math.sin(f.roll)) * Math.min(1, f.grounded * 3) * 0.8;
      addQ(Qh * fx, Qh * fy, Qh * fz);
    }
    // ── anchor ──
    this.chainParted = false;
    if (this.anchor === 'running') {
      this.anchorT += dt;
      if (this.anchorT >= 2) this.anchor = 'holding';
    }
    if (this.anchor === 'holding') {
      const hw = this.hawse;
      const hx = S.tx + R[0] * hw.x + R[1] * hw.y + R[2] * hw.z;
      const hy = S.ty + R[3] * hw.x + R[4] * hw.y + R[5] * hw.z;
      const hz = S.tz + R[6] * hw.x + R[7] * hw.y + R[8] * hw.z;
      const ax = this.anchorP.x - hx;
      const az = this.anchorP.z - hz;
      const dist = Math.sqrt(ax * ax + az * az);
      const stretch = dist - this.anchorRest;
      if (stretch > 0 && dist > 1e-3) {
        const hs = Math.sqrt(S.vx * S.vx + S.vz * S.vz);
        if (!this.anchorBit && hs > C.anchorSnap) {
          // it bites at a speed no chain survives
          this.anchor = 'up';
          this.chainParted = true;
        } else {
          this.anchorBit = true;
          const nx = ax / dist;
          const nz = az / dist;
          // hawse point velocity v + ω × r
          const rx = hx - S.cx, ry = hy - S.cy, rz = hz - S.cz;
          const hvx = S.vx + S.wy * rz - S.wz * ry;
          const hvz = S.vz + S.wx * ry - S.wy * rx;
          const vr = hvx * nx + hvz * nz; // + = toward the anchor
          const w0 = (2 * Math.PI) / 9;
          const a = Math.min(w0 * w0 * stretch - 2 * 0.35 * w0 * vr, 4.5);
          if (a > 0) addF(hx, hy, hz, M * a * nx, 0, M * a * nz);
        }
      }
    }
  }
}
