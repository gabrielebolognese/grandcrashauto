import * as THREE from 'three';
import { RAPIER, G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';

/**
 * B15-b · pooled physical debris of the isles: chain links thrown off a snapping chain (≤ 20 bodies) and rock chunks
 * knocked off isles grinding into each other (≤ 16 bodies). Every slot owns ONE dynamic body created on first use
 * and parked disabled afterwards (re-used, never removed until dispose); one InstancedMesh per kind, matrices from
 * the bodies each frame (bodies shift with the floating origin on their own). A piece expires after `life` s or once
 * it has fallen through the cloud sea.
 */
export interface DebrisKind {
  name: string;
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  cap: number;
  life: number;
  /** Collider for slot i (its render scale goes into scale[i]). */
  collider(i: number, scale: THREE.Vector3): RAPIER.ColliderDesc;
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _r = { x: 0, y: 0, z: 0, w: 1 };
const HIDE = new THREE.Matrix4().makeScale(0, 0, 0);

export class DebrisPool {
  readonly mesh: THREE.InstancedMesh;
  private bodies: (RAPIER.RigidBody | null)[];
  private age: Float32Array;
  private scale: THREE.Vector3[];
  private next = 0;
  alive = 0;

  constructor(private ctx: GameContext, private kind: DebrisKind, owner: string) {
    this.mesh = new THREE.InstancedMesh(kind.geometry, kind.material, kind.cap);
    this.mesh.name = `${owner}.${kind.name}`;
    this.mesh.userData.owner = owner;
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = true;
    this.mesh.count = 0;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.bodies = new Array(kind.cap).fill(null);
    this.age = new Float32Array(kind.cap).fill(-1);
    this.scale = [];
    for (let i = 0; i < kind.cap; i++) this.scale.push(new THREE.Vector3(1, 1, 1));
  }

  /** Throw a piece from a LOCAL point with a velocity (m/s) and a spin (rad/s); recycles the oldest when full. */
  spawn(p: THREE.Vector3, vx: number, vy: number, vz: number, spin: number): void {
    const i = this.next;
    this.next = (this.next + 1) % this.kind.cap;
    const ph = this.ctx.physics;
    let b = this.bodies[i];
    // a random orientation
    _q.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize();
    _r.x = _q.x;
    _r.y = _q.y;
    _r.z = _q.z;
    _r.w = _q.w;
    if (!b) {
      b = ph.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(p.x, p.y, p.z).setRotation(_r).setLinearDamping(0.05).setAngularDamping(0.2).setCcdEnabled(true));
      const col = ph.world.createCollider(this.kind.collider(i, this.scale[i]).setCollisionGroups(groups(G.DEBRIS, G.ALL & ~G.DEBRIS)), b);
      ph.tag(col, { kind: 'debris', material: this.kind.name === 'links' ? 'metal' : 'concrete', data: { isles: this.kind.name } });
      this.ctx.physicsBudget?.track(b, { owner: 'isles', priority: 1 });
      this.bodies[i] = b;
    } else {
      b.setEnabled(true);
      b.setTranslation(p, true);
      b.setRotation(_r, true);
    }
    if (this.age[i] < 0) this.alive++;
    this.age[i] = 0;
    _p.set(vx, vy, vz);
    b.setLinvel(_p, true);
    _p.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize().multiplyScalar(spin);
    b.setAngvel(_p, true);
    b.wakeUp();
  }

  /** Expire old / sunk pieces and write the instance matrices. */
  update(dt: number, killY: number): void {
    if (this.alive === 0) {
      if (this.mesh.count) this.mesh.count = 0;
      return;
    }
    const life = this.kind.life;
    let top = 0;
    for (let i = 0; i < this.kind.cap; i++) {
      if (this.age[i] < 0) {
        this.mesh.setMatrixAt(i, HIDE);
        continue;
      }
      const b = this.bodies[i];
      if (!b) {
        this.age[i] = -1;
        this.alive--;
        this.mesh.setMatrixAt(i, HIDE);
        continue;
      }
      this.age[i] += dt;
      b.translation(_p);
      if (this.age[i] > life || _p.y < killY) {
        this.park(i);
        this.mesh.setMatrixAt(i, HIDE);
        continue;
      }
      const r = b.rotation(_r);
      _q.set(r.x, r.y, r.z, r.w);
      // shrink away over the last second
      const k = Math.min(1, (life - this.age[i]) / 1);
      _m.compose(_p, _q, this.scale[i]);
      if (k < 1) _m.scale(_p.setScalar(Math.max(0.01, k)));
      this.mesh.setMatrixAt(i, _m);
      top = i + 1;
    }
    this.mesh.count = top;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  private park(i: number): void {
    const b = this.bodies[i];
    if (b) {
      b.setLinvel({ x: 0, y: 0, z: 0 }, false);
      b.setAngvel({ x: 0, y: 0, z: 0 }, false);
      b.setEnabled(false);
    }
    if (this.age[i] >= 0) this.alive--;
    this.age[i] = -1;
  }

  clear(): void {
    for (let i = 0; i < this.kind.cap; i++) if (this.age[i] >= 0) this.park(i);
    this.alive = 0;
    this.mesh.count = 0;
  }

  dispose(): void {
    const ph = this.ctx.physics;
    for (let i = 0; i < this.bodies.length; i++) {
      const b = this.bodies[i];
      if (b) {
        try {
          ph.removeBody(b);
        } catch {
          /* gone */
        }
      }
      this.bodies[i] = null;
    }
    this.mesh.removeFromParent();
    this.mesh.dispose();
  }
}

/** A low-poly boulder (radius 1, vertex colours: rock top, dark underside). */
export function rockGeometry(rock: number, under: number): THREE.BufferGeometry {
  const g = new THREE.DodecahedronGeometry(1, 0).toNonIndexed();
  g.deleteAttribute('uv');
  const p = g.getAttribute('position');
  const col = new Float32Array(p.count * 3);
  const a = new THREE.Color(rock);
  const b = new THREE.Color(under);
  const c = new THREE.Color();
  for (let i = 0; i < p.count; i++) {
    // squash a little, jagged
    p.setXYZ(i, p.getX(i) * 1.15, p.getY(i) * 0.8, p.getZ(i) * 0.95);
    c.copy(b).lerp(a, Math.min(1, Math.max(0, p.getY(i) * 0.7 + 0.5)));
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.computeVertexNormals();
  return g;
}
