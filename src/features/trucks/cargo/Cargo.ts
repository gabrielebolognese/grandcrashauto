import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import type { TrailerRig } from '../TrailerRig';
import { len3 } from '../../../core/math';

/**
 * V03 · What a trailer carries (cars, logs, a container…): drawn locked to the trailer, with cargo colliders on the
 * trailer body while loaded; it spills when the trailer rolls / tips, takes a hard jolt, a blast, enough damage, or on
 * V (the trailer function). R reloads it (what spilled stays in the world).
 */
export interface Cargo {
  /** Pieces still on board. */
  readonly loaded: number;
  /** V (fleet.special): the trailer's function. Returns a short report. */
  fn(): string;
  fixedUpdate(dt: number): void;
  update(dt: number, alpha: number): void;
  /** R: load it again. */
  reload(): void;
  /** The trailer was destroyed: everything goes. */
  onDeath(): void;
  dispose(): void;
  /**
   * V05-b: the trailer buckled at model z `zCut`: keep only what is in front of it on the trailer body (the rear half
   * now rides its own body, see Buckle.ts), or (V05-c: logs, steel coils) let everything go, flung out of the fold.
   * Called before the trailer's boxes are cut; `carry` = the velocity a crash just took from the trailer (a loose load
   * keeps it). false = nothing to split.
   */
  splitAt?(zCut: number, carry?: THREE.Vector3 | null): boolean;
}

const _up = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };

/** Trailer state shared by the cargo kinds: jolts (Δv per step at speed) and the roll / tip angle. */
export class TrailerSense {
  /** |Δv| of the last fixed step (m/s) and the speed before it. */
  jolt = 0;
  preSpeed = 0;
  /** Degrees between the trailer's up and the world up. */
  tilt = 0;
  /** Velocity the trailer lost in the last jolt (pre − post): loose cargo keeps it (flies on over the cab). */
  readonly lost = new THREE.Vector3();
  private vx = 0;
  private vy = 0;
  private vz = 0;
  private primed = false;

  constructor(private rig: TrailerRig) {}

  step(): void {
    const b = this.rig.fv.body;
    if (!b || this.rig.fv.frozen) {
      this.primed = false;
      this.jolt = 0;
      return;
    }
    const v = b.linvel(_rv);
    if (this.primed) {
      this.jolt = len3(v.x - this.vx, v.y - this.vy, v.z - this.vz);
      this.preSpeed = len3(this.vx, this.vy, this.vz);
      if (this.jolt > 4) this.lost.set(this.vx - v.x, this.vy - v.y, this.vz - v.z);
    }
    this.vx = v.x;
    this.vy = v.y;
    this.vz = v.z;
    this.primed = true;
    const r = b.rotation(_rq);
    _up.set(0, 1, 0).applyQuaternion(_q.set(r.x, r.y, r.z, r.w));
    this.tilt = Math.acos(Math.max(-1, Math.min(1, _up.y))) * (180 / Math.PI);
  }

  reset(): void {
    this.primed = false;
    this.jolt = 0;
    this.lost.set(0, 0, 0);
  }
}

/** The trailer's interpolated model matrix (scale included) into `out`. */
export function trailerMatrix(rig: TrailerRig, out: THREE.Matrix4): THREE.Matrix4 {
  const fv = rig.fv;
  return out.compose(fv.position, fv.quaternion, _s.set(fv.scale, fv.scale, fv.scale));
}

export type CargoFactory = (ctx: GameContext, rig: TrailerRig) => Cargo;
