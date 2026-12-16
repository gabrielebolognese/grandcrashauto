import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { len3 } from '../../npc/nogc';

/**
 * C03 · the player's car as a swept, inflated box between two fixed steps: frozen bodies and standing `char` people
 * test against it (cheap point-vs-OBB, no Rapier query). Active bodies collide through the Rapier sweep instead.
 */
export class VehicleSweep {
  active = false;
  speed = 0;
  readonly pos = new THREE.Vector3();
  readonly prev = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  private qi = new THREE.Quaternion();
  private hx = 1;
  private hy = 0.7;
  private hz = 2.3;
  private ox = 0;
  private oy = 0.55;
  private oz = 0;
  private has = false;
  private l = new THREE.Vector3();
  private rbT = { x: 0, y: 0, z: 0 };
  private rbQ = { x: 0, y: 0, z: 0, w: 1 };
  private rbL = { x: 0, y: 0, z: 0 };

  constructor(private ctx: GameContext) {}

  /** Once per fixed step (before the bodies test against it). */
  update(): void {
    const v = this.ctx.vehicle;
    const body = this.ctx.game.mode === 'car' && v.active && !v.state.exploded ? v.chassis : null;
    if (!body) {
      this.active = false;
      this.has = false;
      return;
    }
    // Rapier getters write into targets without allocating (without one they allocate a vector each call)
    const t = body.translation(this.rbT);
    const r = body.rotation(this.rbQ);
    const lv = body.linvel(this.rbL);
    if (!this.has) this.prev.set(t.x, t.y, t.z);
    else this.prev.copy(this.pos);
    this.pos.set(t.x, t.y, t.z);
    if (this.prev.distanceToSquared(this.pos) > 64) this.prev.copy(this.pos); // teleport / reset: no sweep
    this.has = true;
    this.vel.set(lv.x, lv.y, lv.z);
    this.speed = len3(lv.x, lv.y, lv.z);
    this.qi.set(r.x, r.y, r.z, r.w).invert();
    const dims = v.visual?.dims;
    this.hx = dims ? dims.halfExtents.x : 0.95;
    this.hy = dims ? dims.halfExtents.y : 0.7;
    this.hz = dims ? dims.halfExtents.z : 2.2;
    this.ox = dims ? dims.colliderOffset.x : 0;
    this.oy = dims ? dims.colliderOffset.y : 0.55;
    this.oz = dims ? dims.colliderOffset.z : 0;
    this.active = this.speed > 3;
  }

  /** Quick reject radius around the car (m). */
  reach(): number {
    return this.hz + 3 + this.pos.distanceTo(this.prev);
  }

  /** Does a body part at (x, y, z) with radius `pad` touch the car's box anywhere between the two steps? */
  test(x: number, y: number, z: number, pad: number): boolean {
    for (let k = 0; k < 3; k++) {
      const f = k / 2;
      const px = this.prev.x + (this.pos.x - this.prev.x) * f;
      const py = this.prev.y + (this.pos.y - this.prev.y) * f;
      const pz = this.prev.z + (this.pos.z - this.prev.z) * f;
      const l = this.l.set(x - px, y - py, z - pz).applyQuaternion(this.qi);
      if (Math.abs(l.x - this.ox) < this.hx + pad && Math.abs(l.y - this.oy) < this.hy + pad && Math.abs(l.z - this.oz) < this.hz + pad) return true;
    }
    return false;
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.prev.x -= dx;
    this.prev.z -= dz;
  }
}
