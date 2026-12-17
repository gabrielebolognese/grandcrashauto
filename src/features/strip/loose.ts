import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { sharedStandard } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { stripMaterial } from './geo';
import { ROUND, SIGNS, type SignDef } from './layout';
import { signFrame, signTubes, tubeGeometry, tubeLocal, tubeMaterial, type Tube } from './signs';
import { STRIP } from './config';

/**
 * T5-N04 · Spawnables outside a strip: "Neon sign" (one 40 m random sign: pylon, panel, tubes, D01 hp 600; hit it and
 * it keels over away from the hit with the tube short-out wave, crushing traffic where it lands) and "Roulette ball"
 * (a free 9 m, 180 t chrome ball dropped from 30 m: rolls, crushes traffic, hits whatever it touches). Each is its own
 * top-level group (core shifts it), parentless colliders / one dynamic body (core shifts them).
 */

const UP = new THREE.Vector3(0, 1, 0);
const ZAX = new THREE.Vector3(0, 0, 1);
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _one = new THREE.Vector3(1, 1, 1);
const _t = { x: 0, y: 0, z: 0 };
const OFF = new THREE.Color(0.035, 0.03, 0.04);
const _c = new THREE.Color();

export interface Loose {
  alive: boolean;
  readonly position: THREE.Vector3 | null;
  fixed(dt: number): void;
  update(dt: number): void;
  dispose(): void;
}

export class LooseSign implements Loose {
  alive = true;
  private root = new THREE.Group();
  private frame: THREE.Mesh;
  private tubes: THREE.InstancedMesh;
  private tl: Tube[];
  private local: THREE.Matrix4[];
  private cols: number[] = [];
  private dmg: DestructibleHandle | null = null;
  private state = 0;
  private ang = 0;
  private vel = 0;
  private dir = 1;
  private wave = 0;
  private from = 0;
  private off: Uint8Array;
  private readonly d: SignDef;

  constructor(private ctx: GameContext, at: THREE.Vector3, private yaw: number) {
    const pool = SIGNS.filter((s) => s.shape !== 'welcome');
    const base = pool[Math.floor(Math.random() * pool.length)];
    const k = 40 / (base.h + 2 * base.ph);
    this.d = { ...base, x: 0, z: 0, h: base.h * k, w: base.w * k, ph: base.ph * k };
    const root = this.root;
    root.name = 'strip-loose-sign';
    root.userData.owner = 'strip';
    root.position.copy(at);
    root.rotation.y = yaw;
    this.frame = new THREE.Mesh(signFrame(this.d), stripMaterial());
    this.frame.castShadow = true;
    root.add(this.frame);
    this.tl = signTubes(this.d);
    this.local = this.tl.map((t) => tubeLocal(t, 0.32 * k, new THREE.Matrix4()));
    this.off = new Uint8Array(this.tl.length);
    this.tubes = new THREE.InstancedMesh(tubeGeometry(6), tubeMaterial(), Math.max(1, this.tl.length));
    this.tubes.frustumCulled = false;
    this.tubes.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    root.add(this.tubes);
    for (let i = 0; i < this.tl.length; i++) this.tubes.setColorAt(i, _c.setHex(this.tl[i].c ? this.d.c2 : this.d.c1));
    this.pose();
    ctx.engine.scene.add(root);
    this.collide(true);
    if (ctx.damage) {
      try {
        const H = this.d.h + 2 * this.d.ph;
        this.dmg = ctx.damage.register({
          kind: 'structure', material: 'neon', center: _p.copy(at).add(_v.set(0, H / 2, 0)).clone(), half: new THREE.Vector3(this.d.w, H / 2, 1.2), yaw, hp: STRIP.signHp, owner: this, height: H,
          onHit: () => undefined,
          onDestroyed: (_h, hit) => this.topple(hit),
        });
        for (const h of this.cols) this.dmg.bindCollider(h);
      } catch (err) {
        reportError('[strip] loose sign D01 failed', err);
      }
    }
  }

  get position(): THREE.Vector3 | null {
    return this.alive ? this.root.position : null;
  }

  private collide(on: boolean): void {
    const w = this.ctx.physics.world;
    if (!on) {
      for (const h of this.cols) {
        try {
          const c = w.getCollider(h);
          if (c) w.removeCollider(c, false);
        } catch {
          /* gone */
        }
      }
      this.cols.length = 0;
      return;
    }
    const d = this.d;
    _q.setFromAxisAngle(UP, this.yaw);
    for (const [y, hx, hy, hz] of [[d.h / 2, 1.8, d.h / 2, 0.6], [d.h + d.ph, d.w, d.ph, 0.45]]) {
      try {
        const p = _p.set(0, y, 0).applyQuaternion(_q).add(this.root.position);
        const c = w.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(p.x, p.y, p.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(groups(G.WORLD, G.ALL)));
        this.ctx.physics.tag(c, { kind: 'staticProp', material: 'metal' });
        this.cols.push(c.handle);
      } catch (err) {
        reportError('[strip] loose sign collider failed', err);
      }
    }
  }

  private pose(): void {
    this.frame.quaternion.setFromAxisAngle(ZAX, this.ang);
    _q.setFromAxisAngle(ZAX, this.ang);
    _m.compose(_p.set(0, 0, 0), _q, _one);
    for (let i = 0; i < this.tl.length; i++) {
      _m2.multiplyMatrices(_m, this.local[i]);
      this.tubes.setMatrixAt(i, _m2);
    }
    this.tubes.instanceMatrix.needsUpdate = true;
  }

  private topple(hit: DamageHit | null): void {
    if (this.state !== 0) return;
    this.state = 1;
    // fall away from the hit (sign frame x)
    let sx = 1;
    if (hit) {
      _v.copy(hit.dir).applyAxisAngle(UP, -this.yaw);
      sx = _v.x >= 0 ? 1 : -1;
    }
    this.dir = -sx; // a positive hinge angle tips +Y toward −X
    this.ang = 0.03 * this.dir;
    this.vel = 0.25 * this.dir;
    this.from = Math.floor(Math.random() * this.tl.length);
    this.ctx.events.emit('strip.signFall', { strip: 'loose', sign: this.d.shape });
    // colliders go (the panel lands as a crush, not a wall)
    this.collide(false);
  }

  fixed(): void {
    /* analytic */
  }

  update(dt: number): void {
    if (!this.alive || this.state === 0) return;
    const n = this.tl.length;
    if (this.wave < n) {
      const prev = Math.floor(this.wave);
      this.wave = Math.min(n, this.wave + dt * STRIP.tubeWave);
      for (let q = prev; q < Math.floor(this.wave); q++) {
        const k = (((this.from + (q & 1 ? (q + 1) >> 1 : -(q >> 1))) % n) + n) % n;
        if (this.off[k]) continue;
        this.off[k] = 1;
        this.tubes.setColorAt(k, OFF);
        if (this.tubes.instanceColor) this.tubes.instanceColor.needsUpdate = true;
        if ((q & 3) === 0) {
          _m.multiplyMatrices(this.frame.matrixWorld, this.local[k]);
          _p.setFromMatrixPosition(_m);
          try {
            this.ctx.fx.sparks(_p, _v.set(0, 1, 0), 0.8);
          } catch {
            /* fx */
          }
        }
      }
    }
    if (this.state === 1) {
      const L = this.d.h + 2 * this.d.ph;
      this.vel += ((3 * 9.81) / (2 * L)) * Math.sin(this.ang) * dt;
      this.ang += this.vel * dt;
      const lim = this.dir * 1.535;
      if ((this.dir > 0 && this.ang >= lim) || (this.dir < 0 && this.ang <= lim)) {
        this.ang = lim;
        this.state = 2;
        this.land(Math.abs(this.vel) * L);
      }
      this.pose();
    }
  }

  private land(speed: number): void {
    const ctx = this.ctx;
    const d = this.d;
    const along = -this.dir * (d.h + d.ph);
    _q.setFromAxisAngle(UP, this.yaw);
    const c = _p.set(along, 1, 0).applyQuaternion(_q).add(this.root.position).clone();
    try {
      ctx.fx.dust(c, 2.4, 0xd8c8ae);
      ctx.glass?.shardBurst(c, 4, d.c1);
      ctx.damage?.apply({ position: c, radius: d.w + 4, impulse: 8, kind: 'crush', source: 'strip.sign', sourceRef: this, damage: 400 });
      ctx.cameraRig.shake(Math.min(0.6, speed / 60), 0.6);
      const tr = ctx.features.traffic;
      if (tr) ctx.physics.world.intersectionsWithShape(c, _q, new RAPIER.Cuboid(d.ph + 1, 2.5, d.w + 1), (col) => (tr.crush(col.handle), true));
    } catch {
      /* fx */
    }
  }

  dispose(): void {
    if (!this.alive) return;
    this.alive = false;
    this.collide(false);
    try {
      this.dmg?.unregister();
    } catch {
      /* D01 gone */
    }
    this.frame.geometry.dispose();
    this.tubes.geometry.dispose();
    this.tubes.dispose();
    this.root.removeFromParent();
  }
}

export class LooseBall implements Loose {
  alive = true;
  private mesh: THREE.Mesh;
  private body: RAPIER_T.RigidBody | null = null;
  private col: RAPIER_T.Collider | null = null;
  private hitT = 0;
  private readonly pos = new THREE.Vector3();

  constructor(private ctx: GameContext, at: THREE.Vector3, vel?: THREE.Vector3) {
    const g = new THREE.SphereGeometry(ROUND.ballR, 40, 24);
    this.mesh = new THREE.Mesh(g, sharedStandard({ color: 0xffffff, metalness: 1, roughness: 0.07 }));
    this.mesh.name = 'strip-loose-ball';
    this.mesh.userData.owner = 'strip';
    this.mesh.castShadow = true;
    this.mesh.position.copy(at);
    ctx.engine.scene.add(this.mesh);
    try {
      const w = ctx.physics.world;
      const b = w.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(at.x, at.y, at.z).setCcdEnabled(true).setAngularDamping(0.02).setLinearDamping(0.01));
      if (vel) b.setLinvel({ x: vel.x, y: vel.y, z: vel.z }, true);
      b.setAngvel({ x: Math.random() * 2 - 1, y: 0, z: Math.random() * 2 - 1 }, true);
      const vol = (4 / 3) * Math.PI * ROUND.ballR ** 3;
      const c = w.createCollider(RAPIER.ColliderDesc.ball(ROUND.ballR).setDensity(STRIP.ballMass / vol).setFriction(0.9).setRestitution(0.25).setCollisionGroups(groups(G.PROP, G.ALL)), b);
      ctx.physics.tag(c, { kind: 'prop', material: 'metal' });
      this.body = b;
      this.col = c;
    } catch (err) {
      reportError('[strip] loose ball failed', err);
    }
  }

  get position(): THREE.Vector3 | null {
    return this.alive ? this.mesh.position : null;
  }

  fixed(dt: number): void {
    const b = this.body;
    if (!b || !this.col) return;
    const ctx = this.ctx;
    let speed = 0;
    try {
      const v = b.linvel(_t as unknown as RAPIER_T.Vector);
      speed = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
      const p = b.translation(_t as unknown as RAPIER_T.Vector);
      this.pos.set(p.x, p.y, p.z);
    } catch {
      this.body = null;
      return;
    }
    if (speed < 3) return;
    const tr = ctx.features.traffic;
    if (tr) {
      try {
        ctx.physics.world.contactPairsWith(this.col, (o) => void tr.crush(o.handle));
      } catch {
        /* physics */
      }
    }
    this.hitT -= dt;
    if (this.hitT > 0) return;
    this.hitT = 0.2;
    try {
      const e = 0.5 * STRIP.ballMass * speed * speed;
      ctx.damage?.apply({ position: this.pos.clone(), radius: ROUND.ballR + 2.5, impulse: Math.min(14, speed * 0.6), kind: 'crush', source: 'strip.ball', sourceRef: this, damage: Math.min(4000, e / 2500) });
    } catch {
      /* damage off */
    }
  }

  update(): void {
    const b = this.body;
    if (!b) return;
    try {
      const p = b.translation(_t as unknown as RAPIER_T.Vector);
      this.mesh.position.set(p.x, p.y, p.z);
      const r = b.rotation(_q as unknown as RAPIER_T.Rotation);
      this.mesh.quaternion.set(r.x, r.y, r.z, r.w);
      if (p.y < -2000) this.dispose();
    } catch {
      /* gone */
    }
  }

  dispose(): void {
    if (!this.alive) return;
    this.alive = false;
    if (this.body) {
      try {
        this.ctx.physics.world.removeRigidBody(this.body);
      } catch {
        /* gone */
      }
    }
    this.body = null;
    this.mesh.geometry.dispose();
    this.mesh.removeFromParent();
  }
}
