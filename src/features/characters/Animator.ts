import * as THREE from 'three';
import { ARM_A, ARM_B, evalClip, fkPose, Pose, solveTwoBone } from '../../npc/clips';
import { BONE, NUM_BONES } from '../../npc/rig';

const D2R = Math.PI / 180;
const TAU = Math.PI * 2;
const NR = NUM_BONES * 3;

/** Clip playback state shared by the baked (GPU) and live (CPU) paths: A = current, B = previous (crossfade). */
export interface ClipState {
  clipA: number;
  tA: number;
  clipB: number;
  tB: number;
  /** Weight of the previous clip B (1 → 0 during a crossfade). */
  wB: number;
}

/**
 * Procedural layers on top of the clips, evaluated on the CPU for characters near the camera (C01 live pose path).
 * All setters are persistent until changed (call them every frame for moving targets); `clear()` resets everything.
 * Angles in degrees, positions in the character's MODEL space (feet origin, +Z forward, +X = its left, scale 1).
 */
export interface Animator {
  /** Whole-body lean about the pelvis: pitch > 0 = forward, roll > 0 = to the character's right (flight banking). */
  lean(pitchDeg: number, rollDeg: number): Animator;
  /** Two-bone arm IK (elbow down) toward a MODEL-space point; null releases (eases back over 0.15 s). */
  aimArm(side: 'L' | 'R' | 0 | 1, targetModel: THREE.Vector3 | null): Animator;
  /** Same, toward a LOCAL world point (converted with the character's current matrix). */
  aimArmAt(side: 'L' | 'R' | 0 | 1, worldPoint: THREE.Vector3 | null): Animator;
  /** Head yaw (+ = its left) / pitch (+ = down) on top of the clip; 30 % of the yaw goes into the chest. */
  headLook(yawDeg: number, pitchDeg: number): Animator;
  /** Struck: a 6 Hz damped wobble of spine / chest / head away from the push (dir in model space, amount ~0..1). */
  hitSpring(dirModel: THREE.Vector3, amount: number): Animator;
  /** Breathing amplitude (1 = chest 0.6° at 0.25 Hz; 0 = off). */
  breathe(k: number): Animator;
  /** Custom pose hook: runs after the clips and angle layers, before FK (degrees, see clips.ts conventions). */
  custom: ((pose: Pose, dt: number) => void) | null;
  clear(): Animator;
}

/** World → model conversion for aimArmAt (implemented by the owning handle). */
export interface AnimatorHost {
  worldToModel(world: THREE.Vector3, out: THREE.Vector3): THREE.Vector3;
}

interface ArmAim {
  has: boolean;
  w: number;
  readonly target: THREE.Vector3;
}

const _poseB = new Pose();
const _rootRot = new THREE.Matrix4();
const _euler = new THREE.Euler();
const _s = new THREE.Vector3();
const _e = new THREE.Vector3();
const _f = new THREE.Vector3();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _d = new THREE.Vector3();
const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _scl = new THREE.Vector3(1, 1, 1);
const _pos = new THREE.Vector3();
const _tmp = new THREE.Vector3();

export class AnimatorImpl implements Animator {
  readonly pose = new Pose();
  readonly world: THREE.Matrix4[] = Array.from({ length: NUM_BONES }, () => new THREE.Matrix4());
  custom: ((pose: Pose, dt: number) => void) | null = null;
  private leanP = 0;
  private leanR = 0;
  private leanPs = 0;
  private leanRs = 0;
  private headY = 0;
  private headP = 0;
  private headYs = 0;
  private headPs = 0;
  private arms: [ArmAim, ArmAim] = [
    { has: false, w: 0, target: new THREE.Vector3() },
    { has: false, w: 0, target: new THREE.Vector3() },
  ];
  // hit spring (degrees): x = pitch (forward +), z = roll (to the right +)
  private sx = 0;
  private sz = 0;
  private vx = 0;
  private vz = 0;
  private breatheK = 1;
  private t = Math.random() * 10;

  constructor(private host: AnimatorHost) {}

  lean(pitchDeg: number, rollDeg: number): Animator {
    this.leanP = pitchDeg;
    this.leanR = rollDeg;
    return this;
  }
  aimArm(side: 'L' | 'R' | 0 | 1, targetModel: THREE.Vector3 | null): Animator {
    const a = this.arms[side === 'R' || side === 1 ? 1 : 0];
    if (!targetModel) a.has = false;
    else {
      a.has = true;
      a.target.copy(targetModel);
    }
    return this;
  }
  aimArmAt(side: 'L' | 'R' | 0 | 1, worldPoint: THREE.Vector3 | null): Animator {
    if (!worldPoint) return this.aimArm(side, null);
    return this.aimArm(side, this.host.worldToModel(worldPoint, _tmp));
  }
  headLook(yawDeg: number, pitchDeg: number): Animator {
    this.headY = Math.max(-85, Math.min(85, yawDeg));
    this.headP = Math.max(-60, Math.min(60, pitchDeg));
    return this;
  }
  hitSpring(dirModel: THREE.Vector3, amount: number): Animator {
    // the torso bends WITH the push: pushed backward (dir.z < 0) → bends back (pitch < 0)
    const k = 260 * Math.max(0, Math.min(2, amount));
    this.vx += dirModel.z * k;
    this.vz += -dirModel.x * k;
    return this;
  }
  breathe(k: number): Animator {
    this.breatheK = k;
    return this;
  }
  clear(): Animator {
    this.leanP = this.leanR = 0;
    this.headY = this.headP = 0;
    this.arms[0].has = this.arms[1].has = false;
    this.custom = null;
    this.breatheK = 1;
    return this;
  }
  /** Snap smoothed layers (no easing on the next evaluate): used when a character (re)gains its live row. */
  snap(): void {
    this.leanPs = this.leanP;
    this.leanRs = this.leanR;
    this.headYs = this.headY;
    this.headPs = this.headP;
    for (const a of this.arms) a.w = a.has ? 1 : 0;
  }

  /**
   * Evaluate the clips (crossfaded) + layers on the CPU → model-space bone matrices in `this.world` (scale 1).
   * Cost: up to 2 evalClip + 1 FK (+ 1 small IK per aiming arm). Allocation-free.
   */
  evaluate(st: ClipState, dt: number): THREE.Matrix4[] {
    const p = this.pose;
    this.t += dt;
    evalClip(st.clipA, st.tA, p);
    if (st.wB > 0.002) {
      evalClip(st.clipB, st.tB, _poseB);
      const w = st.wB;
      const ra = p.r;
      const rb = _poseB.r;
      for (let i = 0; i < NR; i++) {
        let d = rb[i] - ra[i];
        d -= 360 * Math.round(d / 360); // shortest way round (windmills, flips)
        ra[i] += d * w;
      }
      for (let i = 0; i < 3; i++) p.root[i] += (_poseB.root[i] - p.root[i]) * w;
    }
    // ease the layers (no pops when owners switch targets)
    const k = Math.min(1, dt * 10);
    this.leanPs += (this.leanP - this.leanPs) * k;
    this.leanRs += (this.leanR - this.leanRs) * k;
    this.headYs += (this.headY - this.headYs) * Math.min(1, dt * 12);
    this.headPs += (this.headP - this.headPs) * Math.min(1, dt * 12);
    // breathing
    if (this.breatheK !== 0) p.add(BONE.Chest, 0.6 * this.breatheK * Math.sin(TAU * 0.25 * this.t), 0, 0);
    // head look (30 % of the yaw in the chest)
    if (this.headYs !== 0 || this.headPs !== 0) {
      p.add(BONE.Head, this.headPs * 0.85, this.headYs * 0.7, 0);
      p.add(BONE.Chest, this.headPs * 0.15, this.headYs * 0.3, 0);
    }
    // hit spring: 6 Hz, damping ratio 0.22 (semi-implicit Euler, substepped)
    if (this.sx !== 0 || this.sz !== 0 || this.vx !== 0 || this.vz !== 0) {
      const om = TAU * 6;
      const z = 0.22;
      let left = Math.min(dt, 0.1);
      while (left > 1e-5) {
        const h = Math.min(left, 1 / 120);
        left -= h;
        this.vx += (-om * om * this.sx - 2 * z * om * this.vx) * h;
        this.vz += (-om * om * this.sz - 2 * z * om * this.vz) * h;
        this.sx += this.vx * h;
        this.sz += this.vz * h;
      }
      this.sx = Math.max(-35, Math.min(35, this.sx));
      this.sz = Math.max(-35, Math.min(35, this.sz));
      if (Math.abs(this.sx) + Math.abs(this.sz) + Math.abs(this.vx) * 0.01 + Math.abs(this.vz) * 0.01 < 0.02) this.sx = this.sz = this.vx = this.vz = 0;
      p.add(BONE.Spine, this.sx * 0.4, 0, this.sz * 0.4);
      p.add(BONE.Chest, this.sx * 0.35, 0, this.sz * 0.35);
      p.add(BONE.Head, this.sx * 0.5, 0, this.sz * 0.5);
    }
    this.custom?.(p, dt);
    // FK with the lean as an extra pelvis rotation
    let rr: THREE.Matrix4 | undefined;
    if (Math.abs(this.leanPs) > 0.01 || Math.abs(this.leanRs) > 0.01) {
      _euler.set(this.leanPs * D2R, 0, this.leanRs * D2R, 'ZXY');
      rr = _rootRot.makeRotationFromEuler(_euler);
    }
    fkPose(p, this.world, rr);
    // arm IK on top of FK
    for (let side = 0; side < 2; side++) {
      const a = this.arms[side];
      const tw = a.has ? 1 : 0;
      a.w += (tw - a.w) * Math.min(1, dt * 7);
      if (Math.abs(a.w - tw) < 0.01) a.w = tw;
      if (a.w > 0.001) this.armIK(side, a.target, a.w);
    }
    return this.world;
  }

  /** Replace the arm's FK matrices with a two-bone IK solution toward t (model space), blended by w. */
  private armIK(side: number, t: THREE.Vector3, w: number): void {
    const ub = side === 0 ? BONE.UArmL : BONE.UArmR;
    const lb = ub + 1;
    const wu = this.world[ub];
    const wl = this.world[lb];
    _s.setFromMatrixPosition(wu);
    // elbow down and a little out / back
    const px = side === 0 ? 0.35 : -0.35;
    const bend = solveTwoBone(_s.x, _s.y, _s.z, t.x, t.y, t.z, px, -1, -0.15, ARM_A, ARM_B, _e, _f);
    // upper arm frame: +Y back along the bone, +Z toward the forearm bend
    _y.copy(_e).negate();
    _z.copy(_f);
    _x.crossVectors(_y, _z);
    _m.makeBasis(_x, _y, _z);
    _qb.setFromRotationMatrix(_m);
    if (w < 0.999) {
      _qa.setFromRotationMatrix(wu);
      _qb.slerpQuaternions(_qa, _qb, w);
    }
    wu.compose(_s, _qb, _scl);
    // forearm: the upper frame rotated by -bend about its X
    const c = Math.cos(bend);
    const sn = Math.sin(bend);
    _d.copy(_e).multiplyScalar(c).addScaledVector(_f, sn); // forearm direction (elbow → fist)
    _y.copy(_d).negate();
    _z.crossVectors(_x, _y);
    _m.makeBasis(_x, _y, _z);
    _qa.setFromRotationMatrix(wl);
    const qIk = _qb.setFromRotationMatrix(_m);
    if (w < 0.999) qIk.slerpQuaternions(_qa, qIk, w);
    // elbow position follows the (blended) upper arm
    _pos.set(0, -ARM_A, 0).applyMatrix4(wu);
    wl.compose(_pos, qIk, _scl);
  }
}
