import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { LOG, logGeometry } from '../../terrain/models/builders/logpile';
import { CFG } from './config';

/**
 * B03 · the logs of the logging camps:
 *  - STATIC logs (one InstancedMesh): the piles of the loaded camps (groups keyed by camp + pile, set by camps.ts) and
 *    the FROZEN logs of earlier timber slides (they stay where they stopped, with a capsule collider each on one shared
 *    fixed body, oldest first out beyond `logs.frozenMax`, all gone on a world restore).
 *  - LIVE logs (one InstancedMesh + a pool of ≤ 60 dynamic capsule bodies, ≤ 24 on low): a timber slide releases pile
 *    logs as real 2.6 t rolling trunks; they thunder down the skidway, bowl over cars, fences and trees (D01 impacts +
 *    the scatter's contact breaks), and freeze back into static instances once asleep or after `logs.freezeS` s.
 * Static transforms are ABSOLUTE (rebuilt LOCAL on origin shifts); bodies are LOCAL (core shifts them, we shift our
 * interpolation samples). Logs lie along their local X axis.
 */

/** Rapier capsules stand along Y: a quarter turn about Z lays them along X. */
const AXIS_Q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
const HALF = LOG.length / 2 - LOG.radius;

interface Live {
  body: RAPIER_T.RigidBody | null;
  active: boolean;
  t: number;
  still: number;
  prev: THREE.Vector3;
  curr: THREE.Vector3;
  prevQ: THREE.Quaternion;
  currQ: THREE.Quaternion;
  speed: number;
  crushT: number;
}

interface Req {
  x: number;
  y: number;
  z: number;
  q: THREE.Quaternion;
  vx: number;
  vz: number;
  spin: number;
}

/** A frozen log: ABSOLUTE pose + its collider on the frozen body. */
interface Frozen {
  x: number;
  y: number;
  z: number;
  q: THREE.Quaternion;
  col: RAPIER_T.Collider | null;
}

const _t = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _p = new THREE.Vector3();
const _v = { x: 0, y: 0, z: 0 };
const _w = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _d = new THREE.Vector3();
// Rapier getters with targets (no allocation per call)
const _bt = { x: 0, y: 0, z: 0 };
const _br = { x: 0, y: 0, z: 0, w: 1 };
const _bl = { x: 0, y: 0, z: 0 };

export class Logs {
  private geo: THREE.BufferGeometry | null = null;
  private staticMesh: THREE.InstancedMesh | null = null;
  private liveMesh: THREE.InstancedMesh | null = null;
  private live: Live[] = [];
  private reqs: Req[] = [];
  private nReq = 0;
  /** Pile groups: key → ABSOLUTE poses [x, y, z, qx, qy, qz, qw] × n. */
  private groups = new Map<string, Float64Array>();
  private frozen: Frozen[] = [];
  private frozenBody: RAPIER_T.RigidBody | null = null;
  private staticDirty = true;
  private staticCap = 0;
  readonly stats = { released: 0, live: 0, frozen: 0, slides: 0, piles: 0 };

  constructor(private ctx: GameContext, private mat: THREE.Material) {}

  /** Pool size (quality: ≤ 24 on low). Read once at build. */
  get max(): number {
    const q = this.ctx.quality.level === 'low' ? CFG.logs.lowMax : CFG.logs.max;
    return Math.max(1, Math.min(60, q | 0));
  }

  build(): void {
    const ctx = this.ctx;
    this.geo = logGeometry(1);
    this.staticCap = 3 * 40 * 6 + Math.max(60, CFG.logs.frozenMax | 0);
    const mk = (name: string, cap: number) => {
      const m = new THREE.InstancedMesh(this.geo!, this.mat, cap);
      m.name = name;
      m.count = 0;
      m.frustumCulled = false;
      m.castShadow = true;
      m.receiveShadow = true;
      m.userData.noOriginShift = true; // ABSOLUTE poses / LOCAL bodies: we write LOCAL matrices ourselves
      m.userData.perfOwner = 'forest';
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      ctx.engine.scene.add(m);
      return m;
    };
    this.staticMesh = mk('forest.logs.static', this.staticCap);
    this.liveMesh = mk('forest.logs.live', 60);
    const w = ctx.physics.world;
    this.frozenBody = w.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0, 0));
    const max = this.max;
    for (let i = 0; i < max; i++) {
      const body = w.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(0, -6000 - i * 10, 0).setLinearDamping(0.05).setAngularDamping(0.12).setCanSleep(true).setCcdEnabled(true).setEnabled(false),
      );
      const col = w.createCollider(
        RAPIER.ColliderDesc.capsule(HALF, LOG.radius)
          .setRotation({ x: AXIS_Q.x, y: AXIS_Q.y, z: AXIS_Q.z, w: AXIS_Q.w })
          .setMass(CFG.logs.mass)
          .setFriction(CFG.logs.friction)
          .setRestitution(CFG.logs.restitution)
          .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE)),
        body,
      );
      ctx.physics.tag(col, { kind: 'debris', material: 'wood' });
      this.live.push({ body, active: false, t: 0, still: 0, prev: new THREE.Vector3(), curr: new THREE.Vector3(), prevQ: new THREE.Quaternion(), currQ: new THREE.Quaternion(), speed: 0, crushT: 0 });
    }
    for (let i = 0; i < 64; i++) this.reqs.push({ x: 0, y: 0, z: 0, q: new THREE.Quaternion(), vx: 0, vz: 0, spin: 0 });
  }

  // ── static groups (piles) ──

  /** Set (or with null remove) a pile group: ABSOLUTE poses [x, y, z, qx, qy, qz, qw] per log. */
  setGroup(key: string, poses: Float64Array | null): void {
    if (poses && poses.length >= 7) this.groups.set(key, poses);
    else this.groups.delete(key);
    this.staticDirty = true;
  }

  /** Free live slots not promised to queued releases. */
  room(): number {
    let n = 0;
    for (const l of this.live) if (!l.active) n++;
    return n - this.nReq;
  }

  /**
   * Queue a log (pose ABSOLUTE; its axis = local X) to roll off with a horizontal velocity (vx, vz) m/s and a spin
   * about its own axis (rad/s, + rolls it toward +Z of the log frame). false = the pool is full.
   */
  queue(ax: number, ay: number, az: number, q: THREE.Quaternion, vx: number, vz: number, spin: number): boolean {
    if (!this.liveMesh || this.room() <= 0 || this.nReq >= this.reqs.length) return false;
    const off = this.ctx.origin.offset;
    const r = this.reqs[this.nReq++];
    r.x = ax - off.x;
    r.y = ay;
    r.z = az - off.z;
    r.q.copy(q);
    r.vx = vx;
    r.vz = vz;
    r.spin = spin;
    return true;
  }

  private spawn(r: Req): void {
    const l = this.live.find((s) => !s.active);
    const body = l?.body;
    if (!l || !body) return;
    body.setEnabled(true);
    _v.x = r.x;
    _v.y = r.y;
    _v.z = r.z;
    body.setTranslation(_v, true);
    _r.x = r.q.x;
    _r.y = r.q.y;
    _r.z = r.q.z;
    _r.w = r.q.w;
    body.setRotation(_r, true);
    _v.x = r.vx;
    _v.y = 0.5;
    _v.z = r.vz;
    body.setLinvel(_v, true);
    // spin about the log's own axis (world: q · X)
    _d.set(1, 0, 0).applyQuaternion(r.q).multiplyScalar(r.spin);
    _w.x = _d.x;
    _w.y = _d.y;
    _w.z = _d.z;
    body.setAngvel(_w, true);
    body.wakeUp();
    l.active = true;
    l.t = 0;
    l.still = 0;
    l.crushT = CFG.logs.crushEvery * Math.random();
    l.curr.set(r.x, r.y, r.z);
    l.prev.copy(l.curr);
    l.currQ.copy(r.q);
    l.prevQ.copy(r.q);
    l.speed = Math.sqrt(r.vx * r.vx + r.vz * r.vz);
    this.stats.released++;
  }

  private park(l: Live): void {
    l.active = false;
    const b = l.body;
    if (!b) return;
    _v.x = _v.y = _v.z = 0;
    b.setLinvel(_v, false);
    b.setAngvel(_v, false);
    _v.y = -6000;
    b.setTranslation(_v, false);
    b.setEnabled(false);
  }

  /** A live log comes to rest: a static instance + a capsule collider on the frozen body. */
  private freeze(l: Live): void {
    const off = this.ctx.origin.offset;
    const ctx = this.ctx;
    const fb = this.frozenBody;
    const maxF = Math.max(0, CFG.logs.frozenMax | 0);
    while (this.frozen.length >= maxF && this.frozen.length) {
      const old = this.frozen.shift()!;
      if (old.col) ctx.physics.removeCollider(old.col);
    }
    if (maxF > 0 && fb) {
      const ft = fb.translation(_bt); // the frozen body sits at the local origin (core shifts it): colliders are relative
      _q2.copy(l.currQ).multiply(AXIS_Q);
      const col = ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.capsule(HALF, LOG.radius)
          .setTranslation(l.curr.x - ft.x, l.curr.y - ft.y, l.curr.z - ft.z)
          .setRotation({ x: _q2.x, y: _q2.y, z: _q2.z, w: _q2.w })
          .setFriction(0.8)
          .setCollisionGroups(groups(G.WORLD, G.ALL)),
        fb,
      );
      ctx.physics.tag(col, { kind: 'staticProp', material: 'wood' });
      this.frozen.push({ x: l.curr.x + off.x, y: l.curr.y, z: l.curr.z + off.z, q: l.currQ.clone(), col });
    }
    this.park(l);
    this.staticDirty = true;
  }

  /** After the physics step: interpolation samples (Rapier getters with targets, no allocations). */
  postStep(): void {
    for (const l of this.live) {
      if (!l.active || !l.body) continue;
      l.prev.copy(l.curr);
      l.prevQ.copy(l.currQ);
      const tr = l.body.translation(_bt);
      const ro = l.body.rotation(_br);
      l.curr.set(tr.x, tr.y, tr.z);
      l.currQ.set(ro.x, ro.y, ro.z, ro.w);
      const lv = l.body.linvel(_bl);
      l.speed = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
    }
  }

  originShift(dx: number, dz: number): void {
    for (const l of this.live) {
      if (!l.active) continue;
      l.prev.x -= dx;
      l.prev.z -= dz;
      l.curr.x -= dx;
      l.curr.z -= dz;
    }
    for (let i = 0; i < this.nReq; i++) {
      this.reqs[i].x -= dx;
      this.reqs[i].z -= dz;
    }
    this.staticDirty = true;
  }

  update(dt: number, alpha: number): void {
    const mesh = this.liveMesh;
    if (!mesh) return;
    for (let i = 0; i < this.nReq; i++) this.spawn(this.reqs[i]);
    if (this.nReq) this.stats.slides++;
    this.nReq = 0;
    const C = CFG.logs;
    const ctx = this.ctx;
    let n = 0;
    for (const l of this.live) {
      if (!l.active) continue;
      l.t += dt;
      if (l.curr.y < -400) {
        this.park(l);
        continue;
      }
      const asleep = l.body?.isSleeping() ?? true;
      l.still = asleep || l.speed < 0.25 ? l.still + dt : 0;
      if (l.t > C.freezeS || (l.t > 2.5 && l.still > 0.6)) {
        this.freeze(l);
        continue;
      }
      _p.lerpVectors(l.prev, l.curr, alpha);
      _q.slerpQuaternions(l.prevQ, l.currQ, alpha);
      _m.compose(_p, _q, _s);
      mesh.setMatrixAt(n++, _m);
      // a fast log bowls over what it meets: fences, bushes, props (D01), the scatter in its path
      l.crushT -= dt;
      if (l.crushT <= 0 && l.speed > 5) {
        l.crushT = C.crushEvery;
        ctx.damage?.apply({ position: _p, radius: 3.2, impulse: Math.min(30, l.speed * 1.4), kind: 'impact', source: 'forest.logs', push: false });
        ctx.terrain?.breakAt?.(_p, 2.6, 'impact', l.speed * 2.2);
      }
    }
    this.stats.live = n;
    if (n || mesh.count) {
      mesh.count = n;
      mesh.instanceMatrix.needsUpdate = true;
    }
    if (this.staticDirty) this.rebuildStatic();
  }

  /** Piles + frozen logs → LOCAL instance matrices. */
  private rebuildStatic(): void {
    const mesh = this.staticMesh;
    if (!mesh) return;
    this.staticDirty = false;
    const off = this.ctx.origin.offset;
    let n = 0;
    let piles = 0;
    for (const P of this.groups.values()) {
      piles++;
      for (let i = 0; i + 6 < P.length && n < this.staticCap; i += 7) {
        _p.set(P[i] - off.x, P[i + 1], P[i + 2] - off.z);
        _q.set(P[i + 3], P[i + 4], P[i + 5], P[i + 6]);
        _m.compose(_p, _q, _s);
        mesh.setMatrixAt(n++, _m);
      }
    }
    for (const f of this.frozen) {
      if (n >= this.staticCap) break;
      _p.set(f.x - off.x, f.y, f.z - off.z);
      _m.compose(_p, f.q, _s);
      mesh.setMatrixAt(n++, _m);
    }
    mesh.count = n;
    mesh.instanceMatrix.needsUpdate = true;
    this.stats.frozen = this.frozen.length;
    this.stats.piles = piles;
  }

  /** World restore: every live log back to the pool, every frozen log (and its collider) gone. */
  clear(): void {
    for (const l of this.live) if (l.active) this.park(l);
    this.nReq = 0;
    for (const f of this.frozen) if (f.col) this.ctx.physics.removeCollider(f.col);
    this.frozen.length = 0;
    if (this.liveMesh) this.liveMesh.count = 0;
    this.staticDirty = true;
    this.stats.live = 0;
  }

  /** Live (rolling) log positions (LOCAL) for the camera / commands: up to `max` into out (x, y, z triples). */
  livePositions(out: number[], max = 60): number {
    out.length = 0;
    let n = 0;
    for (const l of this.live) {
      if (!l.active || n >= max) continue;
      out.push(l.curr.x, l.curr.y, l.curr.z);
      n++;
    }
    return n;
  }

  dispose(): void {
    this.clear();
    for (const l of this.live) {
      if (l.body) this.ctx.physics.removeBody(l.body);
      l.body = null;
    }
    this.live.length = 0;
    if (this.frozenBody) this.ctx.physics.removeBody(this.frozenBody);
    this.frozenBody = null;
    this.groups.clear();
    for (const m of [this.staticMesh, this.liveMesh]) {
      m?.removeFromParent();
      m?.dispose();
    }
    this.staticMesh = this.liveMesh = null;
    this.geo?.dispose();
    this.geo = null;
  }
}
