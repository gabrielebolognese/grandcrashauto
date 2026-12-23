import * as THREE from 'three';
import { CLIP, clipDuration, evalClip, fkPose, gestureAim, Pose } from './clips';
import { BONE, NUM_BONES } from './rig';

/**
 * FR-0002 · gestures of the player on foot: look up, wave, shrug, flinch, point, facepalm. A gesture is a one-shot clip
 * layered on whatever the avatar plays, on the CPU, into one live skin row: standing it takes the whole body; walking /
 * running / seated the legs keep their clip and only the torso, head and the arms it needs join in.
 */
export type GestureName = 'lookup' | 'wave' | 'shrug' | 'flinch' | 'point' | 'facepalm';

export interface GestureDef {
  clip: number;
  /** Clip seconds that repeat back and forth when the gesture is held longer (`for S`). */
  hold: readonly [number, number];
  /** Both arms (false: the left arm keeps swinging while he walks). */
  both: boolean;
}

export const GESTURES: Readonly<Record<GestureName, GestureDef>> = {
  lookup: { clip: CLIP.lookUp, hold: [0.7, 1.4], both: false },
  wave: { clip: CLIP.waveHi, hold: [0.42, 1.3], both: false },
  shrug: { clip: CLIP.shrug, hold: [0.72, 0.9], both: true },
  flinch: { clip: CLIP.duckCover, hold: [0.25, 0.8], both: true },
  point: { clip: CLIP.point, hold: [0.72, 1.2], both: false },
  facepalm: { clip: CLIP.facepalm, hold: [0.6, 1.2], both: false },
};
export const GESTURE_NAMES = Object.keys(GESTURES) as GestureName[];

/** Seconds a gesture lasts (`seconds` stretches its hold; never shorter than the clip). */
export function gestureSeconds(name: GestureName, seconds = 0): number {
  return Math.max(clipDuration(GESTURES[name].clip), Math.min(20, seconds > 0 ? seconds : 0));
}

const FADE_IN = 0.12;
const FADE_OUT = 0.2;
const XFADE = 0.18;
const NR = NUM_BONES * 3;
const UPPER = new Uint8Array(NUM_BONES);
for (const b of [BONE.Spine, BONE.Chest, BONE.Head, BONE.UArmL, BONE.LArmL, BONE.UArmR, BONE.LArmR]) UPPER[b] = 1;

const _b = new Pose();
const _g = new Pose();
/** a → b by k along the shortest way round (degrees). */
const lerpDeg = (a: number, b: number, k: number): number => {
  const d = b - a;
  return a + (d - 360 * Math.round(d / 360)) * k;
};

export class GestureLayer {
  private def: GestureDef | null = null;
  private t = 0;
  private dur = 0;
  private w = 0;
  private still = 1;
  private ending = false;
  /** Crossfade from the last drawn pose when a gesture cuts into another one. */
  private xf = 0;
  private readonly from = new Pose();
  private readonly pose = new Pose();
  private readonly world: THREE.Matrix4[] = Array.from({ length: NUM_BONES }, () => new THREE.Matrix4());
  /** Aim relative to the body, degrees (yaw + = left, pitch + = up); NaN = the clip's default. */
  yaw = NaN;
  pitch = NaN;
  /** The yaw he shows (eased, a target crossing behind him never snaps the head / arm). */
  private yawS = NaN;

  get active(): boolean {
    return this.def !== null;
  }

  start(name: GestureName, seconds = 0): number {
    if (this.def) {
      this.from.copy(this.pose);
      this.xf = 1;
    } else this.xf = this.w = 0;
    this.def = GESTURES[name];
    this.dur = gestureSeconds(name, seconds);
    this.t = 0;
    this.ending = false;
    this.yaw = this.pitch = this.yawS = NaN;
    return this.dur;
  }

  /** Fade out from here (0.2 s); now = drop it at once. */
  stop(now = false): void {
    if (now) this.def = null;
    this.ending = true;
  }

  /** The clip time: the hold window plays back and forth until the extra seconds are used up. */
  private clipTime(d: GestureDef): number {
    const [a, b] = d.hold;
    const extra = this.dur - clipDuration(d.clip);
    if (extra <= 0.01 || this.t <= b) return this.t;
    if (this.t >= b + extra) return this.t - extra;
    // whole there-and-back trips, stretched to fit, so it leaves the hold at b
    const trips = Math.max(1, Math.round(extra / (2 * (b - a))));
    const u = ((this.t - b) / extra) * trips;
    const f = u - Math.floor(u);
    return b - (b - a) * (f < 0.5 ? 2 * f : 2 - 2 * f);
  }

  /**
   * Base clip (A, crossfaded with B by wB) + the gesture → model-space bone matrices for a live row; null = finished.
   * Allocation-free: ≤ 3 evalClip + 1 FK, only while a gesture plays.
   */
  evaluate(clipA: number, tA: number, clipB: number, tB: number, wB: number, dt: number): readonly THREE.Matrix4[] | null {
    const d = this.def;
    if (!d) return null;
    this.t += dt;
    if (this.t >= this.dur - FADE_OUT) this.ending = true;
    this.w = this.ending ? this.w - dt / FADE_OUT : Math.min(1, this.w + dt / FADE_IN);
    if (this.w <= 0 && this.ending) {
      this.def = null;
      return null;
    }
    this.still += ((clipA === CLIP.idle ? 1 : 0) - this.still) * Math.min(1, dt * 8);
    const p = this.pose;
    evalClip(clipA, tA, p);
    if (wB > 0.002) {
      evalClip(clipB, tB, _b);
      for (let i = 0; i < NR; i++) p.r[i] = lerpDeg(p.r[i], _b.r[i], wB);
      for (let i = 0; i < 3; i++) p.root[i] += (_b.root[i] - p.root[i]) * wB;
    }
    this.yawS = Number.isNaN(this.yawS) || Number.isNaN(this.yaw) ? this.yaw : this.yawS + (this.yaw - this.yawS) * Math.min(1, dt * 10);
    gestureAim.yaw = this.yawS;
    gestureAim.pitch = this.pitch;
    evalClip(d.clip, this.clipTime(d), _g);
    gestureAim.yaw = gestureAim.pitch = NaN;
    const w = this.w * this.w * (3 - 2 * this.w);
    const low = w * this.still;
    for (let b = 0; b < NUM_BONES; b++) {
      let k = UPPER[b] ? w : low;
      if (!d.both && (b === BONE.UArmL || b === BONE.LArmL)) k = low;
      else if (b === BONE.Spine || b === BONE.Chest) k = w * (0.75 + 0.25 * this.still); // a little of the gait's twist stays
      for (let i = b * 3; i < b * 3 + 3; i++) p.r[i] = lerpDeg(p.r[i], _g.r[i], k);
    }
    for (let i = 0; i < 3; i++) p.root[i] += (_g.root[i] - p.root[i]) * low;
    if (this.xf > 0) {
      const k = this.xf * this.xf * (3 - 2 * this.xf);
      for (let i = 0; i < NR; i++) p.r[i] = lerpDeg(p.r[i], this.from.r[i], k);
      for (let i = 0; i < 3; i++) p.root[i] += (this.from.root[i] - p.root[i]) * k;
      this.xf = Math.max(0, this.xf - dt / XFADE);
    }
    return fkPose(p, this.world);
  }
}
