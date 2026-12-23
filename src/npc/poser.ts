import * as THREE from 'three';
import { evalClip, fkPose, Pose } from './clips';
import { NUM_BONES } from './rig';

/** Writes a whole-body pose (degrees, see clips.ts) for this frame. */
export type PoseFn = (out: Pose) => void;

const FADE = 0.18;
const _c = new Pose();

/**
 * FR-0004 · a scripted body (climbing a ladder, opening a door, getting into a seat): a function poses the avatar on the
 * CPU into its live skin row instead of a baked clip; it fades in from the clip and out to it. Allocation-free.
 */
export class PoseLayer {
  private fn: PoseFn | null = null;
  private w = 0;
  private readonly pose = new Pose();
  private readonly world: THREE.Matrix4[] = Array.from({ length: NUM_BONES }, () => new THREE.Matrix4());

  get active(): boolean {
    return this.fn !== null || this.w > 0;
  }

  set(fn: PoseFn | null): void {
    this.fn = fn;
  }

  /** At once back to the clips. */
  clear(): void {
    this.fn = null;
    this.w = 0;
  }

  evaluate(clip: number, t: number, dt: number): readonly THREE.Matrix4[] {
    this.w = this.fn ? Math.min(1, this.w + dt / FADE) : Math.max(0, this.w - dt / FADE);
    if (this.fn) {
      this.pose.reset();
      this.fn(this.pose);
    }
    if (this.w >= 1) return fkPose(this.pose, this.world);
    const k = this.w * this.w * (3 - 2 * this.w), p = this.pose;
    evalClip(clip, t, _c);
    for (let i = 0; i < _c.r.length; i++) {
      const d = p.r[i] - _c.r[i];
      _c.r[i] += (d - 360 * Math.round(d / 360)) * k;
    }
    for (let i = 0; i < 3; i++) _c.root[i] += (p.root[i] - _c.root[i]) * k;
    return fkPose(_c, this.world);
  }
}
