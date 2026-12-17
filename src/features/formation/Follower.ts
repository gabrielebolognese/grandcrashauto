import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { kinematicStep, type SkyPlane } from '../../missiles/AirTraffic';
import type { SkyCtrl } from '../../missiles/skyTraffic';
import type { Slot } from './shapes';

/**
 * Shared formation module · FOLLOWER: a `skyTraffic.control` callback that holds a sky plane in its slot of a
 * formation. Kinematic and cheap: every fixed step the slot point is the leader's pose ⊕ the slot offset (rotated by the
 * leader's FULL attitude: the formation banks and dives as one rigid body), plus a slow ± `bob` m bob and ≤ 1.5° bank
 * jitter so it looks flown, not glued. The body's velocity = the leader's + a spring onto the slot (≤ 80 m/s of
 * correction), its attitude = the leader's (+ jitter). Slot offsets: r right, u up, b back (shapes.ts).
 *
 * `LeaderPose` is LOCAL (scene) coordinates, read at use time; `PoseHistory` gives a lagged leader (YOUR plane, 0.6 s
 * behind: the wingmen react to your moves instead of copying them in the same frame). No allocation per step.
 */

export interface LeaderPose {
  readonly pos: THREE.Vector3;
  readonly quat: THREE.Quaternion;
  readonly vel: THREE.Vector3;
}

export interface FollowOpts {
  /** Bob amplitude (m), default 2. */
  bob?: number;
  /** Spring gain onto the slot (1/s), default 1.4. */
  gain?: number;
  /** Bank jitter amplitude (rad), default 1.5°. */
  jitter?: number;
}

export interface Follower {
  readonly fn: SkyCtrl;
  /** The slot (mutable: re-shape a formation on the fly). */
  readonly slot: Slot;
  /** Lowest absolute y the slot point may take (the owner refreshes it: a terrain floor). −∞ = none. */
  floorY: number;
  /** Distance to the slot point after the last step (m). */
  err: number;
}

const _t: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _z: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _c = new THREE.Vector3();
const _f = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _j = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _ax = new THREE.Vector3(0, 0, 1);

/** A follower ctrl for `skyTraffic.control(id, f.fn)`. `leader` returns null when there is none (it flies on level). */
export function followCtrl(leader: () => LeaderPose | null, slot: Slot, o: FollowOpts = {}): Follower {
  const bob = o.bob ?? 2;
  const gain = o.gain ?? 1.4;
  const jit = o.jitter ?? (1.5 * Math.PI) / 180;
  // per-follower phases (deterministic from the slot)
  const ph = ((slot.r * 0.013 + slot.b * 0.007 + slot.u * 0.019) % 1) * Math.PI * 2;
  let t = 0;
  const self: Follower = {
    slot,
    floorY: -Infinity,
    err: 0,
    fn: (p: SkyPlane, b: RAPIER_T.RigidBody, dt: number) => {
      t += dt;
      const L = leader();
      if (!L) {
        const tr = b.translation(_t);
        kinematicStep(p, b, 0, tr.y, Math.max(60, p.speed), dt, 8, 0);
        return;
      }
      // slot point: body frame x = LEFT wing, z = nose → right r = −x, back b = −z
      _s.set(-slot.r, slot.u + Math.sin(t * 0.37 + ph) * bob, -slot.b).applyQuaternion(L.quat).add(L.pos);
      if (_s.y < self.floorY) _s.y = self.floorY;
      const tr = b.translation(_t);
      _c.set(_s.x - tr.x, _s.y - tr.y, _s.z - tr.z);
      self.err = _c.length();
      _c.multiplyScalar(gain);
      if (_c.lengthSq() > 6400) _c.setLength(80);
      _v.copy(L.vel).add(_c);
      b.setLinvel(_v, true);
      // attitude: the leader's, a slow bank wobble on top
      _j.setFromAxisAngle(_ax, Math.sin(t * 0.29 + ph * 1.7) * jit);
      _q.copy(L.quat).multiply(_j);
      b.setRotation(_q, true);
      b.setAngvel(_z, true);
      // SkyPlane bookkeeping (impostors, cameras, missiles read these)
      _f.set(0, 0, 1).applyQuaternion(_q);
      p.yaw = Math.atan2(_f.x, _f.z);
      _e.setFromQuaternion(_q, 'YXZ');
      p.bank = _e.z;
      p.turn = 0;
      p.vel.copy(_v);
      p.speed = _v.length();
    },
  };
  return self;
}

/**
 * A short history of a leader's pose (ABSOLUTE positions inside: survives origin shifts) for lagged followers. Push
 * once per fixed step, `sample(lag)` interpolates the pose `lag` s ago into a reused LOCAL LeaderPose.
 */
export class PoseHistory {
  private static readonly N = 96;
  private readonly x = new Float64Array(PoseHistory.N);
  private readonly y = new Float64Array(PoseHistory.N);
  private readonly z = new Float64Array(PoseHistory.N);
  private readonly t = new Float64Array(PoseHistory.N);
  private readonly q: THREE.Quaternion[] = [];
  private readonly v: THREE.Vector3[] = [];
  private head = -1;
  private count = 0;
  private clock = 0;
  readonly out = { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), vel: new THREE.Vector3() };

  constructor(private ctx: GameContext) {
    for (let i = 0; i < PoseHistory.N; i++) {
      this.q.push(new THREE.Quaternion());
      this.v.push(new THREE.Vector3());
    }
  }

  clear(): void {
    this.head = -1;
    this.count = 0;
  }

  get empty(): boolean {
    return this.count === 0;
  }

  /** LOCAL pose now (converted to absolute inside). */
  push(dt: number, pos: THREE.Vector3, quat: THREE.Quaternion, vel: THREE.Vector3): void {
    const off = this.ctx.origin.offset;
    this.clock += dt;
    const i = (this.head + 1) % PoseHistory.N;
    this.head = i;
    this.count = Math.min(PoseHistory.N, this.count + 1);
    this.x[i] = pos.x + off.x;
    this.y[i] = pos.y;
    this.z[i] = pos.z + off.z;
    this.t[i] = this.clock;
    this.q[i].copy(quat);
    this.v[i].copy(vel);
  }

  /** The pose `lag` s ago (the oldest kept if the history is shorter), LOCAL. Null when empty. */
  sample(lag: number): { pos: THREE.Vector3; quat: THREE.Quaternion; vel: THREE.Vector3 } | null {
    if (this.count === 0) return null;
    const N = PoseHistory.N;
    const want = this.clock - lag;
    let i = this.head;
    let k = 0;
    // walk back to the first entry at or before `want`
    while (k < this.count - 1 && this.t[i] > want) {
      i = (i - 1 + N) % N;
      k++;
    }
    const j = k === 0 ? i : (i + 1) % N;
    const t0 = this.t[i], t1 = this.t[j];
    const f = t1 > t0 ? THREE.MathUtils.clamp((want - t0) / (t1 - t0), 0, 1) : 0;
    const off = this.ctx.origin.offset;
    const o = this.out;
    o.pos.set(this.x[i] + (this.x[j] - this.x[i]) * f - off.x, this.y[i] + (this.y[j] - this.y[i]) * f, this.z[i] + (this.z[j] - this.z[i]) * f - off.z);
    o.quat.copy(this.q[i]).slerp(this.q[j], f);
    o.vel.copy(this.v[i]).lerp(this.v[j], f);
    return o;
  }
}
