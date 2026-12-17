import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { G, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import { reportError } from '../../core/debugOverlay';
import type { DestructibleHandle } from '../damage/types';
import type { Extras } from './Extras';

/**
 * T8-N05 · a powder balloon: a 12 m sphere bobbing on a tether 10 m up (one shared InstancedMesh for every balloon +
 * their tethers in a second one). D01 'soft' target with a fixed ball collider (bullets, missiles, planes, the hero
 * all hit it): any hit bursts it into a 60 m powder cloud, a ring of ground blots and people knocked over.
 */

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _c = new THREE.Color();
const MAX = 8;
const R = 6;

interface Balloon {
  live: boolean;
  base: THREE.Vector3;
  color: number;
  t: number;
  handle: DestructibleHandle | null;
  collider: RAPIER.Collider | null;
}

export class PowderBalloons {
  private mesh: THREE.InstancedMesh | null = null;
  private tethers: THREE.InstancedMesh | null = null;
  private list: Balloon[] = [];
  private time = 0;
  popped = 0;

  constructor(private ctx: GameContext, private extras: Extras) {}

  private ensure(): void {
    if (this.mesh) return;
    const geo = new THREE.SphereGeometry(R, 24, 16);
    this.mesh = new THREE.InstancedMesh(geo, libMaterial('ic.glossy', this.ctx), MAX);
    this.mesh.count = 0;
    this.mesh.castShadow = true;
    this.mesh.userData.owner = 'technicolor';
    this.mesh.frustumCulled = false;
    this.mesh.userData.noOriginShift = true; // instance matrices are LOCAL (shift() moves the bases)
    const tg = new THREE.CylinderGeometry(0.05, 0.05, 1, 4, 1).translate(0, 0.5, 0);
    this.tethers = new THREE.InstancedMesh(tg, libMaterial('ic.flat', this.ctx), MAX);
    this.tethers.count = 0;
    this.tethers.userData.owner = 'technicolor';
    this.tethers.frustumCulled = false;
    this.tethers.userData.noOriginShift = true;
    this.ctx.engine.scene.add(this.mesh, this.tethers);
  }

  get count(): number {
    let n = 0;
    for (const b of this.list) if (b.live) n++;
    return n;
  }

  spawn(at: THREE.Vector3): boolean {
    this.ensure();
    let b = this.list.find((x) => !x.live);
    if (!b) {
      if (this.list.length >= MAX) {
        // the oldest bursts to make room
        const old = this.list.reduce((a, x) => (x.t > a.t ? x : a), this.list[0]);
        this.burst(old);
        b = old;
      } else {
        b = { live: false, base: new THREE.Vector3(), color: 0, t: 0, handle: null, collider: null };
        this.list.push(b);
      }
    }
    b.live = true;
    b.t = 0;
    b.base.copy(at);
    b.color = this.extras.pick();
    const D = this.ctx.damage;
    _v.set(at.x, at.y + 10 + R, at.z);
    try {
      const desc = RAPIER.ColliderDesc.ball(R).setTranslation(_v.x, _v.y, _v.z).setCollisionGroups(groups(G.WORLD, G.ALL));
      b.collider = this.ctx.physics.world.createCollider(desc);
      this.ctx.physics.tag(b.collider, { kind: 'misc', material: 'plastic' });
    } catch (err) {
      reportError('[technicolor] balloon collider failed', err);
      b.collider = null;
    }
    if (D) {
      const bb = b;
      b.handle = D.register({
        kind: 'misc', material: 'soft', center: _v, radius: R, hp: 1, owner: this,
        colliders: b.collider ? [b.collider.handle] : undefined,
        onHit: () => {},
        onDestroyed: () => this.burst(bb),
      });
    }
    this.write();
    return true;
  }

  /** Pop one: 60 m powder cloud + a ring of ground blots + people over. */
  burst(b: Balloon): void {
    if (!b.live) return;
    b.live = false;
    this.popped++;
    const h = b.handle;
    b.handle = null;
    h?.unregister();
    if (b.collider) {
      try {
        this.ctx.physics.world.removeCollider(b.collider, false);
      } catch {
        /* gone */
      }
      b.collider = null;
    }
    _v.set(b.base.x, b.base.y + 10 + R, b.base.z);
    this.ctx.audio.cineParade?.fx('bigpop', _v, 1);
    this.extras.powderCloud(_v, 7, 60);
    const L = this.ctx.fx.paint;
    if (L) {
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        L.ground(b.base.x + Math.cos(a) * 26, b.base.y + 8, b.base.z + Math.sin(a) * 26, 9, k % 2 ? b.color : this.extras.pick(), this.extras.style(), 'powder', true);
      }
      L.ground(b.base.x, b.base.y + 8, b.base.z, 14, b.color, this.extras.style(), 'powder', true);
    }
    this.ctx.cameraRig.shake(0.2, 0.4);
    this.write();
  }

  /** Burst every balloon (command / wash). */
  clear(): void {
    for (const b of this.list) if (b.live) this.burst(b);
  }

  private write(): void {
    if (!this.mesh || !this.tethers) return;
    let n = 0;
    for (const b of this.list) {
      if (!b.live) continue;
      const bob = Math.sin(this.time * 0.9 + b.base.x * 0.1) * 0.6;
      const sway = Math.sin(this.time * 0.6 + b.base.z * 0.1) * 0.05;
      _q.setFromAxisAngle(_v.set(1, 0, 0), sway);
      _v.set(b.base.x, b.base.y + 10 + R + bob, b.base.z);
      _m.compose(_v, _q, _s.set(1, 1.06, 1));
      this.mesh.setMatrixAt(n, _m);
      this.mesh.setColorAt(n, _c.setHex(b.color));
      _m.compose(b.base, _q.identity(), _s.set(1, 10 + bob, 1));
      this.tethers.setMatrixAt(n, _m);
      this.tethers.setColorAt(n, _c.setHex(0xf6f4ee));
      if (b.collider) b.collider.setTranslation({ x: b.base.x, y: b.base.y + 10 + R + bob, z: b.base.z });
      n++;
    }
    this.mesh.count = n;
    this.tethers.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    this.tethers.instanceMatrix.needsUpdate = true;
    if (this.tethers.instanceColor) this.tethers.instanceColor.needsUpdate = true;
  }

  update(dt: number): void {
    this.time += dt;
    let any = false;
    for (const b of this.list) {
      if (!b.live) continue;
      b.t += dt;
      any = true;
    }
    if (any) this.write();
  }

  shift(dx: number, dz: number): void {
    for (const b of this.list) {
      b.base.x -= dx;
      b.base.z -= dz;
    }
  }

  dispose(): void {
    for (const b of this.list) {
      b.handle?.unregister();
      if (b.collider) {
        try {
          this.ctx.physics.world.removeCollider(b.collider, false);
        } catch {
          /* gone */
        }
      }
    }
    this.list.length = 0;
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    if (this.tethers) {
      this.tethers.removeFromParent();
      this.tethers.geometry.dispose();
      this.tethers.dispose();
    }
  }
}
