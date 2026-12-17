import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { CFG } from './config';

/**
 * B12 · Trampoline caps: after every physics step, a body that was falling (≥ `minFall` m/s) and just got stopped
 * (its vertical speed jumped up) with a cap collider under it (a W04 giant collider with restitution ≥ 0.85, normal
 * y > 0.7) is thrown back up at min(60, 1.12 × incoming + 4) m/s, tangential speed kept: car hops gain height cap
 * after cap. Raycast-wheel cars bounce on their suspension too (no restitution there): this is what makes them fly.
 * Tracks the player's car and the player's plane. ≤ 2 rays per step only on a landing.
 */

const _v = new THREE.Vector3();
const _t = new THREE.Vector3();
const ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
const QUERY = groups(G.ALL, G.WORLD);

interface Track {
  handle: number;
  prevVy: number;
  cool: number;
}

export class CapBounce {
  private car: Track = { handle: -1, prevVy: 0, cool: 0 };
  private plane: Track = { handle: -1, prevVy: 0, cool: 0 };
  bounces = 0;
  best = 0;
  lastSpeed = 0;
  /** Called with the LOCAL contact point and rebound speed (fx / sound / counter). */
  onBounce: ((x: number, y: number, z: number, speed: number, plane: boolean) => void) | null = null;

  constructor(private ctx: GameContext) {}

  postStep(dt: number): void {
    if (!CFG.bounce.on) return;
    const ctx = this.ctx;
    const ch = ctx.vehicle.chassis;
    this.track(this.car, ctx.game.mode === 'car' && ch && ch.isDynamic() ? ch : null, dt, false);
    const pb = CFG.bounce.planes && ctx.game.mode === 'plane' ? ctx.planes.currentTracked?.body ?? null : null;
    this.track(this.plane, pb && pb.isDynamic() ? pb : null, dt, true);
  }

  private track(t: Track, body: RAPIER.RigidBody | null, dt: number, plane: boolean): void {
    if (!body) {
      t.handle = -1;
      return;
    }
    const v = body.linvel(_v);
    if (t.handle !== body.handle) {
      t.handle = body.handle;
      t.prevVy = v.y;
      t.cool = 0;
      return;
    }
    t.cool -= dt;
    const prev = t.prevVy;
    t.prevVy = v.y;
    const B = CFG.bounce;
    if (t.cool > 0 || prev > -B.minFall || v.y - prev < B.minFall * 0.6) return;
    // something stopped the fall: is it a cap top?
    const p = body.translation(_t);
    ray.origin.x = p.x;
    ray.origin.y = p.y + 0.5;
    ray.origin.z = p.z;
    const hit = this.ctx.physics.world.castRayAndGetNormal(ray, B.probe + (plane ? 6 : 0), true, undefined, QUERY, undefined, body);
    if (!hit || hit.normal.y < B.minNy) return;
    const col = hit.collider;
    if (col.restitution() < B.capRestitution) return;
    const tag = this.ctx.physics.tagOf(col.handle);
    if (!tag || !(tag.data as { giant?: unknown } | undefined)?.giant) return;
    const up = Math.min(B.max, B.gain * -prev + B.add);
    // keep the horizontal speed, cap the total at max
    const h2 = v.x * v.x + v.z * v.z;
    const sc = h2 + up * up > B.max * B.max ? Math.sqrt(Math.max(0, B.max * B.max - up * up) / Math.max(1e-6, h2)) : 1;
    _v.set(v.x * Math.min(1, sc), up, v.z * Math.min(1, sc));
    body.setLinvel(_v, true);
    t.prevVy = up;
    t.cool = B.cooldown;
    this.bounces++;
    this.lastSpeed = up;
    if (up > this.best) this.best = up;
    this.onBounce?.(p.x, p.y - hit.timeOfImpact + 0.5, p.z, up, plane);
  }
}
