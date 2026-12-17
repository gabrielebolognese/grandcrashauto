import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { RAPIER as R, G, groups } from '../../../core/Physics';
import type { DestructibleHandle } from '../../damage/types';
import { Egg } from '../egg';
import { EGGS_CFG } from '../config';
import { DOMINO, dominoLayout } from '../gen';
import { dominoGeometry } from '../models';

const ST_UP = 0;
const ST_FALL = 1;
const ST_DOWN = 2;
/** Tilt (rad) that counts as toppled, that hands the push on, the scripted rest lean. */
const TOPPLED = 0.42;
const HANDOFF = 0.33;
const LEAN = 1.13;
const PALETTE = [0xffffff, 0xffe39a, 0x9ee0c8, 0xffb38a, 0xb8a6e8, 0x8fd0ec, 0xff7a6b];

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _c = new THREE.Color();
const _bt = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _br = { x: 0, y: 0, z: 0, w: 1 } as RAPIER.Rotation;
const X = new THREE.Vector3(1, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);

/**
 * O03 · Domino Island: 300 dominoes (150 on low) 14 × 7 × 2 m, 25 t, in an Archimedean spiral (outer end first). ONE
 * InstancedMesh. Within `dominoBodies` (1.5 km) of the focus every domino is a sleeping Rapier body (created 40 per
 * frame) and the chain topples by physics, nudged so it keeps ~7 per second (each falling domino kicks the next one
 * once it passes 19°); farther away a scripted wave (pivot about the front edge) keeps the chain going. Blasts (D01:
 * one destructible for the island) knock over every domino in their reach.
 */
export class DominoEgg extends Egg {
  private n = 0;
  private L: Float64Array = new Float64Array(0);
  private mesh: THREE.InstancedMesh | null = null;
  private st = new Uint8Array(0);
  private tilt = new Float32Array(0);
  private ang = new Float32Array(0);
  private angv = new Float32Array(0);
  private bodies2: (RAPIER.RigidBody | null)[] = [];
  /** Rest pose per domino (root frame: LOCAL minus the root), 16 floats. */
  private rest = new Float32Array(0);
  private physical = false;
  /** Bodies being created (next index) / torn down. */
  private makeAt = -1;
  private dmg: DestructibleHandle | null = null;
  private toppledN = 0;
  private firstT = -1;
  private clock = 0;
  private announced = false;
  private dirty = false;

  get toppled(): number {
    return this.toppledN;
  }
  get count(): number {
    return this.n;
  }

  *build(): Generator<void, void, void> {
    const N = this.host.tier === 0 ? DOMINO.lowCount : DOMINO.count;
    this.n = N;
    this.L = dominoLayout(N);
    this.st = new Uint8Array(N);
    this.tilt = new Float32Array(N);
    this.ang = new Float32Array(N);
    this.angv = new Float32Array(N);
    this.rest = new Float32Array(N * 16);
    this.bodies2 = new Array(N).fill(null);
    const geo = dominoGeometry();
    yield;
    const mesh = new THREE.InstancedMesh(geo, this.host.mats.matte, N);
    mesh.name = 'eggs.dominoes';
    mesh.userData.owner = 'eggs';
    mesh.castShadow = this.host.shadows;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.position.set(this.anchor.x, 0, this.anchor.z);
    for (let i = 0; i < N; i++) {
      this.restMatrix(i, _m);
      _m.toArray(this.rest, i * 16);
      mesh.setMatrixAt(i, _m);
      mesh.setColorAt(i, _c.setHex(PALETTE[i % PALETTE.length]).convertSRGBToLinear());
    }
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.updateMatrixWorld(true);
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    yield;
    // the spiral's floor (terrain colliders only exist around the player: far dominoes need ground too)
    const rMax = Math.sqrt(this.L[0] * this.L[0] + this.L[1] * this.L[1]) + 20;
    {
      const desc = R.ColliderDesc.cylinder(1, rMax).setTranslation(this.anchor.x, 2, this.anchor.z).setCollisionGroups(groups(G.WORLD)).setFriction(0.7);
      const col = this.ctx.physics.world.createCollider(desc);
      this.ctx.physics.tag(col, { kind: 'ground', material: 'grass' });
      this.colliders.push(col);
    }
    const dmg = this.ctx.damage;
    if (dmg) {
      this.dmg = dmg.register({
        kind: 'misc', material: 'wood', center: this.toLocal(0, 8, 0, _p), radius: 175, hp: Infinity, owner: this,
        onHit: (_h, hit) => this.blastAt(hit.input.position, hit.input.radius),
      });
    }
  }

  /** Domino i's rest matrix in the root frame. */
  private restMatrix(i: number, out: THREE.Matrix4): THREE.Matrix4 {
    const L = this.L;
    _p.set(L[i * 3], 3, L[i * 3 + 1]).applyQuaternion(this.rot);
    _q.setFromAxisAngle(Y, L[i * 3 + 2]).premultiply(this.rot);
    return out.compose(_p, _q, _s);
  }

  /** Scripted pose: rest × pivot about the front-bottom edge by θ. */
  private scriptMatrix(i: number, th: number, out: THREE.Matrix4): THREE.Matrix4 {
    out.fromArray(this.rest, i * 16);
    const t = DOMINO.t / 2;
    _m2.makeTranslation(0, 0, t);
    out.multiply(_m2);
    _m2.makeRotationX(th);
    out.multiply(_m2);
    _m2.makeTranslation(0, 0, -t);
    return out.multiply(_m2);
  }

  /** Knock over everything within r of a LOCAL point (D01 blasts / impacts). */
  private blastAt(pos: THREE.Vector3, r: number): void {
    const reach = r + 8;
    for (let i = 0; i < this.n; i++) {
      if (this.st[i] !== ST_UP) continue;
      this.toLocal(this.L[i * 3], 7, this.L[i * 3 + 1], _v);
      const dx = _v.x - pos.x;
      const dz = _v.z - pos.z;
      if (dx * dx + dz * dz > reach * reach) continue;
      this.start(i, 1.6);
    }
  }

  /** Start domino i falling (kick ω rad/s along its fall direction). */
  private start(i: number, w: number): void {
    if (i < 0 || i >= this.n || this.st[i] !== ST_UP) return;
    this.st[i] = ST_FALL;
    if (this.firstT < 0) this.firstT = this.clock;
    const b = this.bodies2[i];
    if (b && w > 0) {
      // rotate about the front-bottom edge: v = ω × (centre − pivot)
      _m.fromArray(this.rest, i * 16);
      _q.setFromRotationMatrix(_m);
      _ax.copy(X).applyQuaternion(_q).multiplyScalar(w);
      _v.set(0, DOMINO.h / 2, -DOMINO.t / 2).applyQuaternion(_q);
      _w.crossVectors(_ax, _v);
      b.setLinvel({ x: _w.x, y: _w.y, z: _w.z }, true);
      b.setAngvel({ x: _ax.x, y: _ax.y, z: _ax.z }, true);
    } else if (!b) {
      this.ang[i] = Math.max(this.ang[i], 0.02);
      this.angv[i] = w;
    }
    if (i % 3 === 0) this.host.sfx('clack', this.toLocal(this.L[i * 3], 7, this.L[i * 3 + 1], _p), 0.8, 0.9 + Math.random() * 0.3);
  }

  override update(dt: number): void {
    const mesh = this.mesh;
    if (!mesh) return;
    this.clock += dt;
    const C = EGGS_CFG;
    const dist = this.host.focusDist(this);
    // bodies near the focus, scripted beyond
    if (!this.physical && dist < C.dominoBodies) {
      this.physical = true;
      this.makeAt = 0;
    } else if (this.physical && dist > C.dominoBodies + 200) this.goScripted();
    if (this.physical && this.makeAt >= 0) this.makeBodies(40);
    const kick = C.dominoRate * 0.2;
    let toppled = 0;
    for (let i = 0; i < this.n; i++) {
      const b = this.bodies2[i];
      if (b) {
        if (b.isSleeping()) {
          if (this.tilt[i] > TOPPLED) toppled++;
          continue;
        }
        const t = b.translation(_bt);
        const r = b.rotation(_br);
        _q.set(r.x, r.y, r.z, r.w);
        _v.copy(Y).applyQuaternion(_q);
        const tl = Math.acos(Math.max(-1, Math.min(1, _v.y)));
        this.tilt[i] = tl;
        // geometry origin = bottom face centre: centre − up × h/2
        _p.set(t.x - mesh.position.x - _v.x * DOMINO.h * 0.5, t.y - _v.y * DOMINO.h * 0.5, t.z - mesh.position.z - _v.z * DOMINO.h * 0.5);
        _m.compose(_p, _q, _s);
        mesh.setMatrixAt(i, _m);
        this.dirty = true;
        if (this.st[i] === ST_UP && tl > 0.1) this.start(i, 0);
        if (tl > HANDOFF && i + 1 < this.n && this.st[i + 1] === ST_UP) this.start(i + 1, kick);
        if (tl > TOPPLED) {
          this.st[i] = ST_DOWN;
          toppled++;
        }
      } else if (this.st[i] === ST_FALL) {
        // scripted fall about the front edge (gravity-ish: faster as it leans)
        const lean = i === this.n - 1 ? Math.PI / 2 - 0.02 : LEAN;
        this.angv[i] += (1.2 + 9 * Math.sin(this.ang[i])) * dt;
        this.ang[i] = Math.min(lean, this.ang[i] + this.angv[i] * dt);
        this.tilt[i] = this.ang[i];
        mesh.setMatrixAt(i, this.scriptMatrix(i, this.ang[i], _m));
        this.dirty = true;
        if (this.ang[i] > HANDOFF && i + 1 < this.n && this.st[i + 1] === ST_UP) this.start(i + 1, kick);
        if (this.ang[i] >= lean) this.st[i] = ST_DOWN;
        if (this.ang[i] > TOPPLED) toppled++;
      } else if (this.tilt[i] > TOPPLED) toppled++;
    }
    this.toppledN = toppled;
    if (toppled > 0) this.wrecked = true;
    if (!this.announced && toppled >= this.n - 2) {
      this.announced = true;
      const s = this.firstT >= 0 ? this.clock - this.firstT : 0;
      this.host.toast(`🁫 ${toppled} dominoes down in ${s.toFixed(0)} s`);
    }
    if (this.dirty) {
      mesh.instanceMatrix.needsUpdate = true;
      this.dirty = false;
    }
  }

  /** Create up to `k` bodies from the current instance poses (sleeping unless mid-fall). */
  private makeBodies(k: number): void {
    const mesh = this.mesh!;
    const w = this.ctx.physics.world;
    const pb = this.ctx.physicsBudget;
    const end = Math.min(this.n, this.makeAt + k);
    for (let i = this.makeAt; i < end; i++) {
      if (this.bodies2[i]) continue;
      mesh.getMatrixAt(i, _m);
      _m.decompose(_p, _q, _v);
      _v.copy(Y).applyQuaternion(_q);
      // body centre = bottom centre + up × h/2 (+ the root)
      const cx = _p.x + mesh.position.x + _v.x * DOMINO.h * 0.5;
      const cy = _p.y + _v.y * DOMINO.h * 0.5 + 0.01;
      const cz = _p.z + mesh.position.z + _v.z * DOMINO.h * 0.5;
      const falling = this.st[i] === ST_FALL;
      const d = R.RigidBodyDesc.dynamic().setTranslation(cx, cy, cz).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setSleeping(!falling).setAngularDamping(0.05);
      const b = w.createRigidBody(d);
      const c = R.ColliderDesc.cuboid(DOMINO.w / 2, DOMINO.h / 2, DOMINO.t / 2).setMass(DOMINO.mass).setFriction(0.55).setRestitution(0.05).setCollisionGroups(groups(G.PROP));
      this.ctx.physics.tag(w.createCollider(c, b), { kind: 'prop', material: 'wood', id: i });
      pb?.track(b, { owner: 'eggs', priority: 3, onFreeze: () => false });
      this.bodies2[i] = b;
      if (falling) {
        // carry the scripted motion over (pivot about the front edge)
        this.st[i] = ST_UP;
        this.start(i, Math.max(0.6, this.angv[i]));
      }
    }
    this.makeAt = end >= this.n ? -1 : end;
  }

  private goScripted(): void {
    this.physical = false;
    this.makeAt = -1;
    const ph = this.ctx.physics;
    for (let i = 0; i < this.n; i++) {
      const b = this.bodies2[i];
      if (!b) continue;
      if (this.st[i] === ST_FALL) {
        this.ang[i] = Math.min(LEAN, this.tilt[i]);
        this.angv[i] = 1;
      }
      ph.removeBody(b);
      this.bodies2[i] = null;
    }
  }

  hit(): string {
    if (this.st[0] !== ST_UP) return 'the chain already started (eggs reset domino)';
    this.start(0, 1.4);
    return `first domino tipped: ${this.n} to go`;
  }

  reset(): void {
    const mesh = this.mesh;
    this.goScripted();
    this.st.fill(ST_UP);
    this.tilt.fill(0);
    this.ang.fill(0);
    this.angv.fill(0);
    this.toppledN = 0;
    this.firstT = -1;
    this.announced = false;
    this.wrecked = false;
    if (mesh) {
      for (let i = 0; i < this.n; i++) {
        _m.fromArray(this.rest, i * 16);
        mesh.setMatrixAt(i, _m);
      }
      mesh.instanceMatrix.needsUpdate = true;
    }
  }

  override detail(): string {
    const pct = this.n ? Math.round((this.toppledN / this.n) * 100) : 0;
    return `${this.toppledN}/${this.n} toppled (${pct} %)${this.physical ? '' : ' · scripted'}`;
  }

  /** `target domino` = the first domino (10 m up: a wingtip clips it). */
  aim(out: THREE.Vector3): THREE.Vector3 {
    const L = dominoLayout(this.n || DOMINO.count);
    return out.set(L[0], 12, L[1]);
  }

  override dispose(): void {
    this.goScripted();
    this.dmg?.unregister();
    this.dmg = null;
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
      this.mesh = null;
    }
    super.dispose();
  }
}

