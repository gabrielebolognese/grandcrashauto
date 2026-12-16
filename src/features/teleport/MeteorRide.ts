import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { TP } from './config';

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();

/**
 * G02 · ☄ meteor arrival, the camera: you ride the re-entry fireball (F04 rock) down a 50° dive. A chase lens behind
 * and above the rock on a critically damped spring (smooths the rock's 60 Hz steps), FOV opening as the ground rushes
 * up, braking ~0.2 s before the hit so the rock slams in ahead of you, then a slow rise over the crater while the
 * blast plays in slow motion; then the rig blends home to you, standing in the crater. Times are REAL seconds.
 */
export class MeteorRide implements CameraOverride {
  readonly owner = 'teleport.meteor';
  blendIn = 0;
  blendOut = 0.9;
  shake = true;
  cancellable = false;
  /** F04 meteor id (0 = none). */
  id = 0;
  /** Impact point (LOCAL). */
  readonly target = new THREE.Vector3();
  hit = false;
  /** Real seconds since the hit. */
  after = 0;
  /** Real seconds since the start. */
  age = 0;
  private cam = new THREE.Vector3();
  private vel = new THREE.Vector3();
  private aim = new THREE.Vector3();
  private look = new THREE.Vector3();
  private rock = new THREE.Vector3();
  private speed = 0;
  private braking = false;
  private fov = 68;
  private live = false;

  constructor(private ctx: GameContext) {}

  get active(): boolean {
    return this.live;
  }

  /** Start riding meteor `id` toward the LOCAL impact point. */
  start(id: number, target: THREE.Vector3, eta: number): boolean {
    const p = this.ctx.features.meteors?.positionOf(id);
    if (!p) return false;
    this.id = id;
    this.target.copy(target);
    this.rock.copy(p);
    this.hit = false;
    this.after = 0;
    this.age = 0;
    this.braking = false;
    this.fov = 70;
    this.place(this.aim);
    this.cam.copy(this.aim);
    // start at the rock's speed (chord / eta), so the lens does not fall behind on the first frames
    const d = target.distanceTo(p);
    this.speed = d / Math.max(0.5, eta);
    this.vel.subVectors(target, p).setLength(this.speed);
    this.look.copy(target);
    this.live = true;
    return true;
  }

  /** The rock landed (meteorImpact for our id, or it vanished). */
  impact(): void {
    if (this.hit) return;
    this.hit = true;
    this.after = 0;
  }

  stop(): void {
    this.live = false;
    this.id = 0;
  }

  shift(dx: number, dz: number): void {
    for (const v of [this.target, this.cam, this.aim, this.look, this.rock]) {
      v.x -= dx;
      v.z -= dz;
    }
  }

  /** Where the lens wants to be: behind and above the rock, along its path. */
  private place(out: THREE.Vector3): void {
    const dir = _a.subVectors(this.target, this.rock);
    const d = dir.length();
    if (d < 1e-3) dir.set(0, -1, 0);
    else dir.multiplyScalar(1 / d);
    out.copy(this.rock).addScaledVector(dir, -24).addScaledVector(UP, 8);
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    if (!this.live) return false;
    this.age += dt;
    const ts = Math.max(0.05, this.ctx.engine.timeScale);
    if (!this.hit) {
      const p = this.ctx.features.meteors?.positionOf(this.id);
      if (p) {
        const moved = this.rock.distanceTo(p);
        const gdt = dt * ts;
        if (gdt > 1e-4 && moved > 0) this.speed += (moved / gdt - this.speed) * Math.min(1, dt * 6);
        this.rock.copy(p);
      } else this.impact();
      const dist = this.rock.distanceTo(this.target);
      const eta = this.speed > 1 ? dist / this.speed : 9;
      if (!this.braking && eta < 0.22) this.braking = true;
      if (!this.braking) this.place(this.aim);
      // look ahead of the rock toward the impact point (the ground swells up in the lower frame)
      _b.copy(this.rock).lerp(this.target, this.braking ? 1 : 0.18 + 0.5 * Math.max(0, 1 - eta / 3));
      this.look.lerp(_b, 1 - Math.exp(-dt * 10));
      this.fov += (70 + 22 * Math.max(0, Math.min(1, 1 - eta / 4)) - this.fov) * Math.min(1, dt * 4);
    } else {
      this.after += dt;
      // the lens survives: it eases back and up while the blast blooms in slow motion
      this.aim.addScaledVector(UP, dt * 5);
      _b.copy(this.target).addScaledVector(UP, 6);
      this.look.lerp(_b, 1 - Math.exp(-dt * 3));
      this.fov += (52 - this.fov) * Math.min(1, dt * 1.6);
    }
    // critically damped spring toward the aim point (ω = 30 rad/s: ~2v/ω behind the rock; sub-stepped at 120 Hz)
    const w = this.braking || this.hit ? 7 : 30;
    let left = Math.min(0.1, dt);
    while (left > 1e-5) {
      const h = Math.min(1 / 120, left);
      left -= h;
      _a.subVectors(this.aim, this.cam).multiplyScalar(w * w).addScaledVector(this.vel, -2 * w);
      this.vel.addScaledVector(_a, h);
      this.cam.addScaledVector(this.vel, h);
    }
    out.pos.copy(this.cam);
    _m.lookAt(this.cam, this.look, UP);
    out.quat.setFromRotationMatrix(_m);
    out.fov = this.fov;
    if (this.hit && this.after >= TP.meteorAfter) {
      this.live = false;
      return false;
    }
    return true;
  }
}
