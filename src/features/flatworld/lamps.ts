import type * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { FLAT } from './config';

/** Lamps within ±RANGE cells of you are solid (5 × 5 = 25 colliders). */
const RANGE = 2;

/**
 * G07 · night asphalt: the lamp posts near you are solid (one fixed body, ≤ 25 thin cylinders, re-cut when you move
 * into another lamp cell). Lamps sit at pattern (40 i, 60 j), the same grid the ground shader lights and ground.ts draws.
 */
export class LampColliders {
  private body: RAPIER.RigidBody | null = null;
  private cols: RAPIER.Collider[] = [];
  private cx = NaN;
  private cz = NaN;

  constructor(private ctx: GameContext) {}

  /** Per frame: on = night asphalt is up; focus LOCAL; off = pattern offset (origin.offset − the flat centre). */
  update(on: boolean, focus: THREE.Vector3, off: THREE.Vector2): void {
    if (!on) {
      this.clear();
      return;
    }
    const step = FLAT.lampStep;
    const cx = Math.round((focus.x + off.x) / 40);
    const cz = Math.round((focus.z + off.y) / step);
    if (cx === this.cx && cz === this.cz && this.body) return;
    this.cx = cx;
    this.cz = cz;
    const world = this.ctx.physics.world;
    if (!this.body) this.body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const b = this.body;
    b.setTranslation({ x: 0, y: 0, z: 0 }, false);
    for (const c of this.cols) world.removeCollider(c, false);
    this.cols.length = 0;
    for (let i = -RANGE; i <= RANGE; i++)
      for (let j = -RANGE; j <= RANGE; j++) {
        const x = (cx + i) * 40 - off.x;
        const z = (cz + j) * step - off.y;
        const d = RAPIER.ColliderDesc.cylinder(4, 0.16).setTranslation(x, 4, z).setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.6);
        const c = world.createCollider(d, b);
        this.ctx.physics.tag(c, { kind: 'staticProp', material: 'metal' });
        this.cols.push(c);
      }
  }

  clear(): void {
    if (!this.body) return;
    this.ctx.physics.removeBody(this.body);
    this.body = null;
    this.cols.length = 0;
    this.cx = NaN;
    this.cz = NaN;
  }
}
