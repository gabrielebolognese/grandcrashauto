import * as THREE from 'three';
import { CONFIG } from '../config';
import { RAPIER, G, groups, BodyInterpolator, type SurfaceMaterial } from '../core/Physics';
import type { GameContext } from '../game/contracts';
import { sharedStandard } from '../core/materials';
import { leakWatch } from '../core/leakWatch';

/**
 * Physics debris for detached car parts (bumpers, hood, doors, wheels). Owner: src/vehicle.
 *  - Each piece = its existing mesh (no new geometry) + a cuboid rigid body fitted to its local bounds.
 *  - 'part' pieces came from CarVisual.detachPart() (we own them until the next reset decides whether repair() took them
 *    back); 'clone' pieces are clones sharing geometry/materials with the car (wheels) — nothing to dispose.
 *  - Fresh debris doesn't collide with the player car for a moment (it spawns overlapping the chassis).
 *  - Z05: every body is tracked by the physics budget (owner 'vehicle', parts priority 1, a split half 4). A piece that
 *    settles away from the player (the budget's freeze, > 60 m) is BURIED: a charred stand-in box of its collider
 *    (shared geometry + shared material: the car's own geometry / materials die with its visual) goes to the
 *    graveyard for the session, the body and mesh go. Over the budget's body cap / on 'Clean up world' the budget
 *    removes pieces itself (onRemove).
 */
export type DebrisKind = 'part' | 'clone';

interface DebrisItem {
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  obj: THREE.Object3D;
  kind: DebrisKind;
  interp: BodyInterpolator;
  age: number;
  playerCollides: boolean;
  /** Collider box (object frame, scaled): the graveyard stand-in. */
  hx: number;
  hy: number;
  hz: number;
  cx: number;
  cy: number;
  cz: number;
  /** Settled away from the player (budget freeze): buried on the next fixed step. */
  bury: boolean;
}

/** Graveyard stand-in for buried car parts: a unit box + one charred material, shared by every buried piece. */
let buryBox: THREE.BoxGeometry | null = null;
const buryRoot = new THREE.Group();
let buryMesh: THREE.Mesh | null = null;

const DEBRIS_FILTER = G.WORLD | G.PROP | G.PARKED | G.DEBRIS;

export class DebrisSystem {
  private items: DebrisItem[] = [];
  /** 'part' objects whose bodies were retired early (cap) — kept until the next clear() for the ownership check. */
  private retired: THREE.Object3D[] = [];
  private box = new THREE.Box3();
  private tmpBox = new THREE.Box3();
  private m4 = new THREE.Matrix4();
  private inv = new THREE.Matrix4();

  constructor(private ctx: GameContext) {}

  get count(): number {
    return this.items.length;
  }

  /**
   * Turn an object that is already in the scene (world transform set on position/quaternion/scale) into debris.
   */
  spawn(
    obj: THREE.Object3D,
    kind: DebrisKind,
    material: SurfaceMaterial,
    linvel: THREE.Vector3,
    angvel: THREE.Vector3,
    massOverride?: number,
    /** V05: the collider box in the object's frame (a split half: its geometry spans the whole car). */
    box?: THREE.Box3,
  ): void {
    const { physics } = this.ctx;
    const X = CONFIG.vehicle.explosion;
    while (this.items.length >= X.maxDebris) this.retire(0);

    // Local-space bounds of the object's meshes.
    obj.updateMatrixWorld(true);
    this.inv.copy(obj.matrixWorld).invert();
    this.box.makeEmpty();
    if (box) this.box.copy(box);
    else
      obj.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh || !mesh.geometry) return;
        if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
        if (!mesh.geometry.boundingBox) return;
        this.m4.multiplyMatrices(this.inv, mesh.matrixWorld);
        this.tmpBox.copy(mesh.geometry.boundingBox).applyMatrix4(this.m4);
        this.box.union(this.tmpBox);
      });
    if (this.box.isEmpty()) this.box.setFromCenterAndSize(new THREE.Vector3(), new THREE.Vector3(0.4, 0.2, 0.4));
    const s = obj.scale;
    const size = this.box.getSize(new THREE.Vector3()).multiply(s);
    const center = this.box.getCenter(new THREE.Vector3()).multiply(s);
    const hx = Math.max(0.04, size.x * 0.5);
    const hy = Math.max(0.04, size.y * 0.5);
    const hz = Math.max(0.04, size.z * 0.5);
    const mass = massOverride ?? THREE.MathUtils.clamp(hx * hy * hz * 8 * 220, 4, 40);
    const big = mass > 100; // a split half: heavy, slides and tumbles like a car body

    const p = obj.position;
    const q = obj.quaternion;
    const body = physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(p.x, p.y, p.z)
        .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
        .setLinvel(linvel.x, linvel.y, linvel.z)
        .setAngvel({ x: angvel.x, y: angvel.y, z: angvel.z })
        .setLinearDamping(0.05)
        .setAngularDamping(big ? 0.25 : 0.4)
        .setCcdEnabled(big),
    );
    const collider = physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(hx, hy, hz)
        .setTranslation(center.x, center.y, center.z)
        .setMass(mass)
        .setFriction(big ? 0.55 : 0.7)
        .setRestitution(big ? 0.12 : 0.25)
        .setCollisionGroups(groups(G.DEBRIS, DEBRIS_FILTER)),
      body,
    );
    physics.tag(collider, { kind: 'debris', material });
    const interp = new BodyInterpolator();
    interp.reset(body);
    const it: DebrisItem = {
      body, collider, obj, kind, interp, age: 0, playerCollides: false,
      hx, hy, hz, cx: center.x, cy: center.y, cz: center.z, bury: false,
    };
    this.items.push(it);
    leakWatch.track(obj, `vehicle.debris.${kind}`); // detached from the scene = released (Z08)
    this.ctx.physicsBudget?.track(body, {
      owner: 'vehicle',
      priority: big ? 4 : 1,
      mesh: obj,
      // settled far from the player: bury a stand-in next step (never touch the world inside the budget's pass)
      onFreeze: () => {
        it.bury = true;
        return false;
      },
      // over the body cap / cleanup: the budget removes the body right after
      onRemove: () => {
        const i = this.items.indexOf(it);
        if (i >= 0) this.retire(i, false);
      },
    });
  }

  fixedUpdate(dt: number): void {
    const t = CONFIG.vehicle.explosion.debrisNoPlayerTime;
    for (let i = this.items.length - 1; i >= 0; i--) {
      if (!this.items[i].bury) continue;
      this.buryStandIn(this.items[i]);
      this.retire(i);
    }
    for (const it of this.items) {
      it.age += dt;
      if (!it.playerCollides && it.age > t) {
        it.playerCollides = true;
        it.collider.setCollisionGroups(groups(G.DEBRIS, DEBRIS_FILTER | G.PLAYER));
      }
    }
  }

  postStep(): void {
    for (const it of this.items) it.interp.capture(it.body);
  }

  update(alpha: number): void {
    for (const it of this.items) it.interp.apply(it.obj, alpha);
  }

  private retire(index: number, removeBody = true): void {
    const it = this.items[index];
    this.items.splice(index, 1);
    if (removeBody && this.ctx.physics.world.bodies.get(it.body.handle)) this.ctx.physics.removeBody(it.body);
    it.obj.removeFromParent();
    if (it.kind === 'part') this.retired.push(it.obj);
  }

  /** The graveyard keeps a charred box where the piece came to rest (static, one draw call for every car part). */
  private buryStandIn(it: DebrisItem): void {
    const budget = this.ctx.physicsBudget;
    if (!budget) return;
    if (!buryBox) buryBox = new THREE.BoxGeometry(1, 1, 1);
    if (!buryMesh) {
      buryMesh = new THREE.Mesh(buryBox, sharedStandard({ color: 0x3a3532, roughness: 0.8, metalness: 0.35 }));
      buryMesh.castShadow = true;
      buryMesh.receiveShadow = true;
      buryRoot.add(buryMesh);
    }
    const p = it.body.translation();
    const r = it.body.rotation();
    buryRoot.position.set(p.x, p.y, p.z);
    buryRoot.quaternion.set(r.x, r.y, r.z, r.w);
    buryMesh.position.set(it.cx, it.cy, it.cz);
    buryMesh.scale.set(it.hx * 2, it.hy * 2, it.hz * 2);
    try {
      budget.bury(buryRoot, { owner: 'vehicle' });
    } catch (err) {
      console.warn('[vehicle] debris bury failed', err);
    }
  }

  /**
   * T6 (ASK-T2 rewind): hand `obj` back to the car (a rewind un-detached it): its body goes, the object leaves the
   * scene, nothing is disposed. false = it isn't (or no longer) debris.
   */
  take(obj: THREE.Object3D): boolean {
    for (let i = 0; i < this.items.length; i++) {
      if (this.items[i].obj !== obj) continue;
      this.retire(i);
      const r = this.retired.indexOf(obj);
      if (r >= 0) this.retired.splice(r, 1);
      return true;
    }
    const r = this.retired.indexOf(obj);
    if (r < 0) return false;
    this.retired.splice(r, 1);
    obj.removeFromParent();
    return true;
  }

  /** Remove every debris body and mesh. Returns the 'part' objects (the caller decides whether they must be disposed). */
  clear(): THREE.Object3D[] {
    const parts = this.retired;
    this.retired = [];
    for (const it of this.items) {
      this.ctx.physics.removeBody(it.body);
      it.obj.removeFromParent();
      if (it.kind === 'part') parts.push(it.obj);
    }
    this.items.length = 0;
    return parts;
  }
}
