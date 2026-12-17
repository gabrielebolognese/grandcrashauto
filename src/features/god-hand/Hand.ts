import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { PALM_HALF, SEGS, type Skeleton } from './Poses';

/** What the hand's colliders touch (not the static world: kinematic vs fixed never collides anyway). */
const HIT = G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLAYER | G.PLANE;
/** Membership: the player bit (every body that collides with the player car sees it; ground rays filter G.WORLD). */
const MEMBER = G.PLAYER;

/**
 * T2-N04 · the hand's body: ONE kinematic position-based body, palm cuboid + 15 finger capsules (the forearm has no
 * collider), shapes resized in place when the size changes (no rebuild), collider offsets posed with the fingers.
 * Contacts can be switched off (while it holds something: the held body is the hand's weapon then).
 */
export class HandBody {
  body: RAPIER_T.RigidBody | null = null;
  private cols: RAPIER_T.Collider[] = [];
  private size = 0;
  private contacts = true;
  private readonly tv = { x: 0, y: 0, z: 0 };
  private readonly tq = { x: 0, y: 0, z: 0, w: 1 };

  constructor(private readonly ctx: GameContext) {}

  get handle(): number {
    return this.body ? this.body.handle : -1;
  }

  /** Build at (LOCAL) p. */
  build(p: THREE.Vector3, q: THREE.Quaternion, size: number): void {
    this.dispose();
    const { physics } = this.ctx;
    const world = physics.world;
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(p.x, p.y, p.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }));
    this.body = body;
    this.size = size;
    const grp = groups(MEMBER, HIT);
    const palm = world.createCollider(
      RAPIER.ColliderDesc.cuboid(PALM_HALF.x * size, PALM_HALF.y * size, PALM_HALF.z * size).setCollisionGroups(grp).setFriction(1.2).setRestitution(0.1).setDensity(0),
      body,
    );
    physics.tag(palm, { kind: 'misc', material: 'flesh', data: 'godhand' });
    this.cols.push(palm);
    for (let i = 1; i < SEGS - 1; i++) {
      const c = world.createCollider(RAPIER.ColliderDesc.capsule(0.05 * size, 0.04 * size).setCollisionGroups(grp).setFriction(1.2).setDensity(0), body);
      physics.tag(c, { kind: 'misc', material: 'flesh', data: 'godhand' });
      this.cols.push(c);
    }
    this.contacts = true;
    this.size = 0; // the first pose() sizes every shape
  }

  /** Pose the finger colliders (and resize every shape when the size moved > 1 %). */
  pose(sk: Skeleton, size: number): void {
    if (!this.body) return;
    const resize = Math.abs(size - this.size) > this.size * 0.01;
    if (resize) this.size = size;
    const S = this.size;
    if (resize) this.cols[0].setHalfExtents({ x: PALM_HALF.x * S, y: PALM_HALF.y * S, z: PALM_HALF.z * S });
    for (let i = 1; i < SEGS - 1; i++) {
      const c = this.cols[i];
      if (!c) continue;
      if (resize) {
        c.setHalfHeight(sk.half[i] * S);
        c.setRadius(sk.rad[i] * S);
      }
      const p = sk.pos[i];
      this.tv.x = p.x * S;
      this.tv.y = p.y * S;
      this.tv.z = p.z * S;
      c.setTranslationWrtParent(this.tv);
      const q = sk.quat[i];
      this.tq.x = q.x;
      this.tq.y = q.y;
      this.tq.z = q.z;
      this.tq.w = q.w;
      c.setRotationWrtParent(this.tq);
    }
  }

  /** Next kinematic pose (LOCAL). */
  drive(p: THREE.Vector3, q: THREE.Quaternion): void {
    const b = this.body;
    if (!b) return;
    this.tv.x = p.x;
    this.tv.y = p.y;
    this.tv.z = p.z;
    b.setNextKinematicTranslation(this.tv);
    this.tq.x = q.x;
    this.tq.y = q.y;
    this.tq.z = q.z;
    this.tq.w = q.w;
    b.setNextKinematicRotation(this.tq);
  }

  /** Snap (teleports, origin-safe re-place). */
  place(p: THREE.Vector3, q: THREE.Quaternion): void {
    const b = this.body;
    if (!b) return;
    b.setTranslation(p, true);
    b.setRotation(q, true);
    this.drive(p, q);
  }

  setContacts(on: boolean): void {
    if (on === this.contacts) return;
    this.contacts = on;
    const grp = groups(MEMBER, on ? HIT : 0);
    for (const c of this.cols) c.setCollisionGroups(grp);
  }

  dispose(): void {
    const b = this.body;
    this.body = null;
    this.cols.length = 0;
    if (b) this.ctx.physics.removeBody(b);
  }
}
