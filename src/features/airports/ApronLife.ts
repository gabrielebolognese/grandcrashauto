import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { RAPIER, G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { AirportModel } from '../../world/gen/airport';
import { makePropMaterial, sharedPropMaterial } from '../../world/props/materials';
import { baggageCart, fuelTruck, windsock } from '../../world/props/models';
import type { DestructibleHandle } from '../damage/types';
import { warmMaterials } from '../../core/warm';

/**
 * S02 · Apron life of a NEAR airport: the fuel-farm tanks and the apron vehicles (fuel trucks, baggage carts,
 * windsocks), instanced (one draw call per kind), with colliders on the site body and D01 destructibles: tanks and
 * fuel trucks EXPLODE (D01 runs the chain: a crash on the apron sets off the farm, the blasts reach the parked planes,
 * which cook off one after another — see AirportSystem.registerStatic). Restored by D01 (reset / far away).
 * Instance matrices are relative to `group`, a top-level scene child placed at the site centre (origin-shift safe).
 */

type ItemKind = 'tank' | 'fuelTruck' | 'baggageCart' | 'windsock';

interface Item {
  kind: ItemKind;
  mesh: THREE.InstancedMesh;
  index: number;
  matrix: THREE.Matrix4;
  /** Site-local (relative to the pad centre) base position + yaw, size. */
  lx: number;
  ly: number;
  lz: number;
  yaw: number;
  r: number;
  h: number;
  collider: RAPIER_T.Collider | null;
  handle: DestructibleHandle | null;
  dead: boolean;
}

interface Shared {
  tankGeo: THREE.BufferGeometry;
  tankMat: THREE.MeshStandardMaterial;
  propMat: THREE.MeshStandardMaterial;
  sockMat: THREE.MeshStandardMaterial;
  geo: Record<'fuelTruck' | 'baggageCart' | 'windsock', THREE.BufferGeometry>;
}
let shared: Shared | null = null;

function getShared(): Shared {
  if (shared) return shared;
  const tankGeo = new THREE.CylinderGeometry(1, 1, 1, 20, 1, false).translate(0, 0.5, 0);
  // a dome cap + a darker ring so the tanks read at a distance
  const tankMat = new THREE.MeshStandardMaterial({ color: 0xf2f1ec, roughness: 0.45, metalness: 0.35 });
  shared = {
    tankGeo, tankMat,
    propMat: sharedPropMaterial(),
    sockMat: makePropMaterial(true),
    geo: { fuelTruck: fuelTruck(), baggageCart: baggageCart(), windsock: windsock() },
  };
  return shared;
}

const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _c = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

export class ApronLife {
  /** S02 perf · boot: the shared apron geometries / materials exist and their programs (+ shadow depth) compile
   * behind the loading bar, not when the first airport comes within 3 km. */
  static warm(ctx: GameContext): void {
    const S = getShared();
    warmMaterials(ctx, [
      { material: S.tankMat, instanced: true, shadow: true },
      { material: S.propMat, instanced: true, shadow: true },
      { material: S.sockMat, instanced: true, shadow: true },
    ]);
  }

  readonly group = new THREE.Group();
  private items: Item[] = [];
  private meshes: THREE.InstancedMesh[] = [];
  private finaleT = -1e9;

  constructor(
    private ctx: GameContext,
    model: AirportModel,
    private body: RAPIER_T.RigidBody,
    private ox: number,
    private oz: number,
    private siteName: string,
    /** A tank / fuel truck went up (ABSOLUTE x/z): the live map mark of the burning airport. */
    private onBurn?: (what: 'tank' | 'vehicle', ax: number, az: number) => void,
  ) {
    const S = getShared();
    this.group.name = 'airport-apron';
    const tanks = model.tanks ?? [];
    const veh = model.vehicles ?? [];
    const byKind: Record<'fuelTruck' | 'baggageCart' | 'windsock', typeof veh> = { fuelTruck: [], baggageCart: [], windsock: [] };
    for (const v of veh) byKind[v.kind].push(v);
    if (tanks.length) {
      const mesh = new THREE.InstancedMesh(S.tankGeo, S.tankMat, tanks.length);
      tanks.forEach((t, i) => this.add('tank', mesh, i, t.x - ox, t.y, t.z - oz, 0, t.r, t.h));
      this.meshes.push(mesh);
    }
    for (const k of ['fuelTruck', 'baggageCart', 'windsock'] as const) {
      const list = byKind[k];
      if (!list.length) continue;
      const geo = S.geo[k].clone();
      const tint = new THREE.InstancedBufferAttribute(new Float32Array(list.length * 3).fill(1), 3);
      const inst = new THREE.InstancedBufferAttribute(new Float32Array(list.length * 4), 4);
      for (let i = 0; i < list.length; i++) inst.setXYZW(i, (i * 0.37) % 1, 0, 1, 0); // blink phase, lit
      geo.setAttribute('aTint', tint);
      geo.setAttribute('aInst', inst);
      const mesh = new THREE.InstancedMesh(geo, k === 'windsock' ? S.sockMat : S.propMat, list.length);
      list.forEach((v, i) => this.add(k, mesh, i, v.x - ox, v.y, v.z - oz, v.yaw, k === 'fuelTruck' ? 4.1 : k === 'baggageCart' ? 1.5 : 0.3, k === 'fuelTruck' ? 3 : k === 'baggageCart' ? 1.9 : 5.8));
      this.meshes.push(mesh);
    }
    for (const m of this.meshes) {
      m.castShadow = true;
      m.receiveShadow = true;
      m.frustumCulled = false;
      m.instanceMatrix.needsUpdate = true;
      this.group.add(m);
    }
    const off = ctx.origin.offset;
    this.group.position.set(ox - off.x, 0, oz - off.z);
    ctx.engine.scene.add(this.group);
    for (const it of this.items) this.arm(it);
  }

  private add(kind: ItemKind, mesh: THREE.InstancedMesh, index: number, lx: number, ly: number, lz: number, yaw: number, r: number, h: number): void {
    _p.set(lx, ly, lz);
    _q.setFromAxisAngle(UP, yaw);
    if (kind === 'tank') _s.set(r, h, r);
    else _s.set(1, 1, 1);
    const matrix = new THREE.Matrix4().compose(_p, _q, _s);
    mesh.setMatrixAt(index, matrix);
    this.items.push({ kind, mesh, index, matrix, lx, ly, lz, yaw, r, h, collider: null, handle: null, dead: false });
  }

  private colliderDesc(it: Item): RAPIER.ColliderDesc {
    let desc: RAPIER.ColliderDesc;
    if (it.kind === 'tank') desc = RAPIER.ColliderDesc.cylinder(it.h / 2, it.r).setTranslation(it.lx, it.ly + it.h / 2, it.lz);
    else if (it.kind === 'fuelTruck') desc = RAPIER.ColliderDesc.cuboid(1.25, 1.4, 4.0).setTranslation(it.lx, it.ly + 1.45, it.lz);
    else if (it.kind === 'baggageCart') desc = RAPIER.ColliderDesc.cuboid(0.78, 0.62, 1.4).setTranslation(it.lx, it.ly + 0.9, it.lz);
    else desc = RAPIER.ColliderDesc.cylinder(2.8, 0.09).setTranslation(it.lx, it.ly + 2.8, it.lz);
    if (it.kind !== 'tank') desc.setRotation({ x: 0, y: Math.sin(it.yaw / 2), z: 0, w: Math.cos(it.yaw / 2) });
    return desc.setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.8);
  }

  private addCollider(it: Item): void {
    const { physics } = this.ctx;
    if (!physics.world.bodies.contains(this.body.handle)) return;
    it.collider = physics.tag(physics.world.createCollider(this.colliderDesc(it), this.body), { kind: 'staticProp', material: 'metal', data: { airportItem: it.kind } });
  }

  /** Collider on the site body + D01 destructible (tanks, fuel trucks and carts can die; windsocks only bend). */
  private arm(it: Item): void {
    this.addCollider(it);
    const dmg = this.ctx.damage;
    if (!dmg || it.kind === 'windsock') return;
    const off = this.ctx.origin.offset;
    _c.set(it.lx + this.ox - off.x, it.ly + it.h / 2, it.lz + this.oz - off.z);
    const tank = it.kind === 'tank', truck = it.kind === 'fuelTruck';
    it.handle = dmg.register({
      kind: tank ? 'structure' : 'vehicle', material: 'metal', center: _c,
      ...(tank ? { radius: it.r + 0.5 } : { half: new THREE.Vector3(truck ? 1.3 : 0.8, it.h / 2, truck ? 4.1 : 1.4), yaw: it.yaw }),
      hp: tank ? 70 : truck ? 26 : 12,
      colliders: it.collider ? [it.collider.handle] : undefined,
      explodes: tank ? { radius: 85, impulse: 48, delay: [0.2, 0.75] } : truck ? { radius: 26, impulse: 20, delay: [0.15, 0.6] } : undefined,
      owner: this,
      onHit: () => {},
      onDestroyed: () => this.kill(it),
      onRestore: () => this.revive(it),
    });
  }

  private kill(it: Item): void {
    if (it.dead) return;
    it.dead = true;
    it.mesh.setMatrixAt(it.index, ZERO);
    it.mesh.instanceMatrix.needsUpdate = true;
    this.ctx.physics.removeCollider(it.collider);
    it.collider = null;
    const off = this.ctx.origin.offset;
    _c.set(it.lx + this.ox - off.x, it.ly + 0.5, it.lz + this.oz - off.z);
    if (it.kind === 'tank') {
      this.ctx.fx.fuelFire?.({ position: _c, size: it.r * 1.6, duration: 120, onWater: false });
      // the finale beat: the first tank of a farm going up slows the world down for a moment
      const now = performance.now();
      if (now - this.finaleT > 45000) {
        this.finaleT = now;
        this.ctx.game.slowMo(0.3, 1.8);
        this.ctx.events.emit('toast', { text: `⛽ FUEL FARM — ${this.siteName} is going up!`, ms: 2600 });
      }
    } else if (it.kind === 'fuelTruck') {
      this.ctx.fx.fuelFire?.({ position: _c, size: 5, duration: 60, onWater: false });
    }
    if (it.kind === 'tank' || it.kind === 'fuelTruck') this.onBurn?.(it.kind === 'tank' ? 'tank' : 'vehicle', it.lx + this.ox, it.lz + this.oz);
  }

  private revive(it: Item): void {
    if (!it.dead) return;
    it.dead = false;
    it.mesh.setMatrixAt(it.index, it.matrix);
    it.mesh.instanceMatrix.needsUpdate = true;
    this.addCollider(it); // the D01 handle stays registered (restored)
    if (it.handle && it.collider) it.handle.bindCollider(it.collider.handle);
  }

  /** LOCAL position of the first intact tank (or fuel truck), or null. */
  ignitionPoint(out: THREE.Vector3): THREE.Vector3 | null {
    const off = this.ctx.origin.offset;
    const it = this.items.find((q) => q.kind === 'tank' && !q.dead) ?? this.items.find((q) => q.kind === 'fuelTruck' && !q.dead);
    if (!it) return null;
    return out.set(it.lx + this.ox - off.x, it.ly + it.h * 0.5, it.lz + this.oz - off.z);
  }

  /** Remove everything (the site body is removed by the owner). */
  dispose(): void {
    for (const it of this.items) {
      it.handle?.unregister();
      it.handle = null;
      it.collider = null;
    }
    this.items.length = 0;
    for (const m of this.meshes) {
      m.removeFromParent();
      if (m.geometry !== shared?.tankGeo) m.geometry.dispose();
      m.dispose();
    }
    this.meshes.length = 0;
    this.group.removeFromParent();
  }
}
