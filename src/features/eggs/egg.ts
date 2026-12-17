import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { RAPIER as R, G, groups, type SurfaceMaterial } from '../../core/Physics';
import type { EggSite } from '../../terrain/gen/islands';
import { EGG_INFO } from './gen';
import { EggBatch, type PartGeo } from './paint';

/** What every egg needs from the system. */
export interface EggHost {
  readonly ctx: GameContext;
  readonly mats: { matte: THREE.Material; gold: THREE.Material; glow: THREE.Material };
  /** Quality tier: 0 low, 1 medium, 2 high. */
  readonly tier: number;
  readonly shadows: boolean;
  /** Distance (m) from the focus to an egg's centre (updated every frame by the system). */
  focusDist(e: Egg): number;
  toast(text: string): void;
  sfx(kind: 'squeak' | 'strike' | 'hum' | 'humStop' | 'clack', at: THREE.Vector3, gain?: number, pitch?: number): void;
}

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _up = new THREE.Vector3(0, 1, 0);

/**
 * O03 · One live egg (near model). Lifecycle (EggsSystem): `build()` is a sliced generator (ctx.tasks), `update` per
 * frame while built, `reset()` rebuilds it intact, `dispose()` when it leaves the near range (state is forgotten:
 * eggs come back intact when revisited). `anchor` = the egg centre at sea level, LOCAL (kept across origin shifts).
 */
export abstract class Egg {
  readonly anchor = new THREE.Vector3();
  /** The egg frame's rotation (yaw about +Y). */
  readonly rot = new THREE.Quaternion();
  batch: EggBatch | null = null;
  built = false;
  /** Something broke (spec: `intact` / `wrecked`). */
  wrecked = false;
  protected colliders: RAPIER.Collider[] = [];
  protected bodies: RAPIER.RigidBody[] = [];

  constructor(
    readonly host: EggHost,
    readonly site: EggSite,
  ) {
    const off = host.ctx.origin.offset;
    this.anchor.set(site.ax - off.x, 0, site.az - off.z);
    this.rot.setFromAxisAngle(_up, site.yaw);
  }

  get ctx(): GameContext {
    return this.host.ctx;
  }
  get name(): string {
    return EGG_INFO[this.site.kind].name;
  }

  /** Sliced build: models, colliders, bodies, D01 / D03 registration. */
  abstract build(): Generator<void, void, void>;
  /** Per frame while built (game time). */
  update(_dt: number): void {}
  /** Fixed 60 Hz (buoyancy and other forces). */
  fixedUpdate(_dt: number): void {}
  /** Put it back intact (state lost). */
  abstract reset(): void;
  /** Its moment, on demand (`eggs hit`, god menu): bowl the ball, tip the first domino, wake the UFO… */
  abstract hit(): string;
  /** One-line state for `eggs` (e.g. "212/300 toppled"). */
  detail(): string {
    return '';
  }
  /** A moving egg's live LOCAL position (the duck), else null. */
  livePos(): THREE.Vector3 | null {
    return null;
  }
  /** Aim point in the egg frame (x', y, z'): `target` / lock-ons / the director. */
  abstract aim(out: THREE.Vector3): THREE.Vector3;

  dispose(): void {
    const ph = this.ctx.physics;
    for (const c of this.colliders) ph.removeCollider(c);
    this.colliders.length = 0;
    for (const b of this.bodies) ph.removeBody(b);
    this.bodies.length = 0;
    this.batch?.dispose();
    this.batch = null;
    this.built = false;
  }

  // ─────────────────────────────── frame helpers ───────────────────────────────

  /** Egg frame (x', y, z') → LOCAL world. */
  toLocal(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x, y, z).applyQuaternion(this.rot).add(this.anchor);
  }
  /** LOCAL world → egg frame. */
  toEgg(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const dx = p.x - this.anchor.x;
    const dz = p.z - this.anchor.z;
    const c = Math.cos(this.site.yaw);
    const s = Math.sin(this.site.yaw);
    return out.set(c * dx - s * dz, p.y, s * dx + c * dz);
  }

  /** Make the batch from per-part geometries (egg frame: each part's rest matrix = the yaw). */
  protected makeBatch(parts: PartGeo[]): EggBatch {
    const b = new EggBatch(`eggs.${this.site.id}`, parts, this.host.mats, this.host.shadows);
    b.addTo(this.ctx.engine.scene, this.anchor.x, 0, this.anchor.z);
    _m.compose(_v.set(0, 0, 0), this.rot, _s);
    for (let i = 0; i < b.parts; i++) b.setMatrix(i, _m);
    this.batch = b;
    return b;
  }

  /** Part matrix from a LOCAL world pose (subtracts the batch root). */
  protected setPartWorld(part: number, pos: THREE.Vector3, quat: THREE.Quaternion): void {
    const b = this.batch;
    if (!b) return;
    _v.copy(pos).sub(b.root);
    _m.compose(_v, quat, _s);
    b.setMatrix(part, _m);
  }

  /** Part matrix from an egg-frame offset + rotation applied about the egg origin (rest = identity). */
  protected setPartEgg(part: number, off: THREE.Vector3, q: THREE.Quaternion | null): void {
    const b = this.batch;
    if (!b) return;
    _q.copy(this.rot);
    if (q) _q.premultiply(q);
    _v.copy(off).applyQuaternion(this.rot);
    _m.compose(_v, _q, _s);
    b.setMatrix(part, _m);
  }

  /** A fixed cuboid collider (egg-frame centre / half extents / extra yaw). */
  protected fixedBox(x: number, y: number, z: number, hx: number, hy: number, hz: number, mat: SurfaceMaterial = 'concrete', yaw = 0, pitch = 0): RAPIER.Collider {
    this.toLocal(x, y, z, _v);
    _q.setFromAxisAngle(_up, this.site.yaw + yaw);
    if (pitch) {
      const qp = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), pitch);
      _q.multiply(qp);
    }
    const desc = R.ColliderDesc.cuboid(hx, hy, hz)
      .setTranslation(_v.x, _v.y, _v.z)
      .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
      .setCollisionGroups(groups(G.WORLD))
      .setFriction(0.8);
    const col = this.ctx.physics.world.createCollider(desc);
    this.ctx.physics.tag(col, { kind: 'building', material: mat });
    this.colliders.push(col);
    return col;
  }

  /** A fixed trimesh collider (egg-frame vertices, indexed). */
  protected fixedMesh(verts: Float32Array, idx: Uint32Array, mat: SurfaceMaterial = 'rock'): RAPIER.Collider | null {
    const desc = R.ColliderDesc.trimesh(verts, idx);
    if (!desc) return null;
    desc.setTranslation(this.anchor.x, 0, this.anchor.z).setRotation({ x: this.rot.x, y: this.rot.y, z: this.rot.z, w: this.rot.w }).setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
    const col = this.ctx.physics.world.createCollider(desc);
    this.ctx.physics.tag(col, { kind: 'building', material: mat });
    this.colliders.push(col);
    return col;
  }

  onShift(dx: number, dz: number): void {
    this.anchor.x -= dx;
    this.anchor.z -= dz;
  }
}
