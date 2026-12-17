import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { sharedStandard } from '../../core/materials';
import type { DestructibleHandle } from '../damage/types';
import { GL, SG } from './geo';
import { GRADE, LAKE, ROUND } from './layout';
import { STRIP } from './config';
import type { Strip, StripPart } from './Strip';

/**
 * T5-N04 · The roulette roundabout: a 70 m turntable (kinematic, spinning on the graded deck: cars on it ride along),
 * a ring of 24 fence segments (D01 hp 400; a fast car through one breaks it) and a 9 m chrome ball (one dynamic Rapier
 * sphere, 180 t, CCD) kept rolling round the rim by a guide force while the fence holds. Released (a broken segment,
 * the 🎱 button, `strip release`), it speeds round to the gap, shoots out, rolls DOWN the 1.5 % grade (plus a roll
 * boost: cinema over physics) crushing traffic (R04 `crush`), hitting pylons / podiums (D01), and stops in the lake
 * (water drag) where it sets off the fountain show.
 */

const UP = new THREE.Vector3(0, 1, 0);
const XAX = new THREE.Vector3(1, 0, 0);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _one = new THREE.Vector3(1, 1, 1);
const _f = { x: 0, y: 0, z: 0 };
const _t = { x: 0, y: 0, z: 0 };

type BallState = 'held' | 'escaping' | 'free' | 'lake';

export class Roulette implements StripPart {
  private s!: Strip;
  private disc: RAPIER_T.RigidBody | null = null;
  private ball: RAPIER_T.RigidBody | null = null;
  private ballCol: RAPIER_T.Collider | null = null;
  private mesh: THREE.Mesh | null = null;
  private discId = -1;
  private fenceIds: number[] = [];
  private fenceCols: number[] = [];
  private fenceDmg: (DestructibleHandle | null)[] = [];
  private fenceUp: boolean[] = [];
  private theta = 0;
  phase: BallState = 'held';
  private gapAngle = Math.PI / 2;
  private hitT = 0;
  private lakeT = 0;
  private splashed = false;
  speed = 0;
  private readonly discGeo: number;
  private readonly fenceGeo: number;

  constructor(s: Strip) {
    this.discGeo = s.extraGeos.push(() => discGeometry()) - 1;
    this.fenceGeo = s.extraGeos.push(() => fenceGeometry()) - 1;
  }

  // ─────────────────────────────── build ───────────────────────────────
  *build(s: Strip): Generator<void, void, void> {
    this.s = s;
    const ctx = s.ctx;
    const b = s.batch;
    if (!b) return;
    this.discId = s.extraIds[this.discGeo];
    // the fence: 24 instances of one geometry (the batch's fence instance is the first; add 23 more)
    const firstFence = s.extraIds[this.fenceGeo];
    const fenceGid = b.getGeometryIdAt(firstFence);
    this.fenceIds.push(firstFence);
    for (let k = 1; k < ROUND.fenceN; k++) this.fenceIds.push(b.addInstance(fenceGid));
    this.poseDisc();
    for (let k = 0; k < ROUND.fenceN; k++) {
      this.fenceUp.push(true);
      b.setMatrixAt(this.fenceIds[k], this.fenceMatrix(k, _m));
    }
    yield;
    // turntable body (kinematic, thin cylinder on the deck plane)
    try {
      const w = ctx.physics.world;
      const c = s.local(0, s.dy(ROUND.z) + 0.02, ROUND.z, _p);
      this.discQuat(0, _q);
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(c.x, c.y, c.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
      const col = w.createCollider(RAPIER.ColliderDesc.cylinder(0.1, ROUND.r - 0.4).setTranslation(0, 0.1, 0).setFriction(1.1).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
      ctx.physics.tag(col, { kind: 'road', material: 'metal' });
      this.disc = body;
    } catch (err) {
      reportError('[strip] turntable failed', err);
    }
    // fence colliders + D01
    for (let k = 0; k < ROUND.fenceN; k++) {
      const a = this.fenceAngle(k);
      const x = Math.cos(a) * ROUND.fence, z = ROUND.z + Math.sin(a) * ROUND.fence;
      const h = s.boxCollider(x, s.dy(z) + ROUND.fenceH / 2, z, 0.35, ROUND.fenceH / 2, (Math.PI * ROUND.fence) / ROUND.fenceN, 0, -a, 'staticProp', 'metal');
      this.fenceCols.push(h);
      let d: DestructibleHandle | null = null;
      if (ctx.damage) {
        try {
          d = ctx.damage.register({
            kind: 'prop', material: 'metal', center: s.local(x, s.dy(z) + ROUND.fenceH / 2, z, new THREE.Vector3()), half: new THREE.Vector3(0.5, ROUND.fenceH / 2, 4.8), yaw: s.f.yaw - a, hp: 400, owner: this,
            onHit: () => undefined,
            onDestroyed: () => this.breakFence(k),
            onRestore: () => this.raiseFence(k),
          });
          if (h >= 0) d.bindCollider(h);
        } catch (err) {
          reportError('[strip] fence D01 failed', err);
        }
      }
      this.fenceDmg.push(d);
    }
    yield;
    // the ball: a chrome sphere
    const g = new THREE.SphereGeometry(ROUND.ballR, 40, 24);
    const mat = sharedStandard({ color: 0xffffff, metalness: 1, roughness: 0.07 });
    const mesh = new THREE.Mesh(g, mat);
    mesh.name = 'strip-ball';
    mesh.userData.owner = 'strip';
    mesh.castShadow = true;
    mesh.visible = false;
    s.root.add(mesh);
    s.nearObjects.push(mesh);
    this.mesh = mesh;
    this.makeBall();
  }

  private makeBall(): void {
    const s = this.s;
    const ctx = s.ctx;
    try {
      const w = ctx.physics.world;
      const a = Math.PI * 0.75;
      const x = Math.cos(a) * ROUND.guide, z = ROUND.z + Math.sin(a) * ROUND.guide;
      const p = s.local(x, s.dy(z) + 0.2 + ROUND.ballR + 0.05, z, _p);
      const body = w.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(p.x, p.y, p.z).setCcdEnabled(true).setAngularDamping(0.02).setLinearDamping(0.01).setCanSleep(false),
      );
      const vol = (4 / 3) * Math.PI * ROUND.ballR ** 3;
      const col = w.createCollider(
        RAPIER.ColliderDesc.ball(ROUND.ballR).setDensity(STRIP.ballMass / vol).setFriction(0.9).setRestitution(0.15).setCollisionGroups(groups(G.PROP, G.ALL)).setActiveEvents(RAPIER.ActiveEvents.NONE),
        body,
      );
      ctx.physics.tag(col, { kind: 'prop', material: 'metal' });
      this.ball = body;
      this.ballCol = col;
      this.phase = 'held';
    } catch (err) {
      reportError('[strip] ball failed', err);
    }
  }

  // ─────────────────────────────── poses ───────────────────────────────
  private fenceAngle(k: number): number {
    return ((k + 0.5) / ROUND.fenceN) * Math.PI * 2;
  }

  /** Turntable rotation (LOCAL): strip yaw × grade pitch × spin θ. */
  private discQuat(theta: number, out: THREE.Quaternion): THREE.Quaternion {
    out.setFromAxisAngle(UP, this.s.f.yaw);
    out.multiply(_q2.setFromAxisAngle(XAX, Math.atan(GRADE)));
    return out.multiply(_q2.setFromAxisAngle(UP, theta));
  }

  private poseDisc(): void {
    const s = this.s;
    const b = s.batch;
    if (!b || this.discId < 0) return;
    s.rel(0, s.dy(ROUND.z) + 0.02, ROUND.z, _p);
    this.discQuat(this.theta, _q);
    b.setMatrixAt(this.discId, _m.compose(_p, _q, _one));
  }

  private fenceMatrix(k: number, out: THREE.Matrix4): THREE.Matrix4 {
    const s = this.s;
    const a = this.fenceAngle(k);
    const x = Math.cos(a) * ROUND.fence, z = ROUND.z + Math.sin(a) * ROUND.fence;
    s.rel(x, s.dy(z), z, _p);
    _q.setFromAxisAngle(UP, s.f.yaw - a);
    return out.compose(_p, _q, _one);
  }

  // ─────────────────────────────── fence ───────────────────────────────
  private breakFence(k: number): void {
    if (!this.fenceUp[k]) return;
    const s = this.s;
    const ctx = s.ctx;
    this.fenceUp[k] = false;
    s.batch?.setVisibleAt(this.fenceIds[k], false);
    s.setCollider(this.fenceCols[k], false);
    const a = this.fenceAngle(k);
    const x = Math.cos(a) * ROUND.fence, z = ROUND.z + Math.sin(a) * ROUND.fence;
    const p = s.local(x, s.dy(z) + 1.6, z, new THREE.Vector3());
    try {
      ctx.fx.sparks(p, _v.set(0, 1, 0), 1);
      ctx.damage?.debris.burst(p, { count: 6, size: 0.8, look: 'metal', color: 0xd9dee4, speed: 6 });
    } catch {
      /* fx */
    }
    if (this.phase === 'held') {
      this.gapAngle = a;
      this.phase = 'escaping';
      ctx.events.emit('toast', { text: '🎱 The roulette ball is loose!' });
    }
  }

  private raiseFence(k: number): void {
    this.fenceUp[k] = true;
    this.s.batch?.setVisibleAt(this.fenceIds[k], true);
    this.s.setCollider(this.fenceCols[k], true);
  }

  // ─────────────────────────────── API ───────────────────────────────
  release(): string {
    if (!this.ball) return 'error: the ball is not built yet';
    if (this.phase !== 'held') return `the ball is already ${this.phase === 'lake' ? 'in the lake (strip reset ball)' : 'rolling'}`;
    // break the fence on the downhill side (+Z): the ball races round to it and out
    const k = Math.round((Math.PI / 2 / (Math.PI * 2)) * ROUND.fenceN - 0.5);
    const d = this.fenceDmg[k];
    if (d && !d.dead) d.kill();
    else this.breakFence(k);
    return '🎱 The fence is down: the 9 m, 180 t roulette ball races round the rim, shoots out and rolls down the strip into the lake (≈ 20 s)';
  }

  resetBall(fade: boolean): string {
    const s = this.s;
    const go = (): void => {
      for (let k = 0; k < ROUND.fenceN; k++) {
        const d = this.fenceDmg[k];
        if (d?.dead) d.restore();
        else if (!this.fenceUp[k]) this.raiseFence(k);
      }
      if (this.ball) {
        try {
          s.ctx.physics.world.removeRigidBody(this.ball);
        } catch {
          /* gone */
        }
      }
      this.ball = null;
      this.ballCol = null;
      this.makeBall();
      this.splashed = false;
      s.ctx.events.emit('strip.ball', { strip: s.key, state: 'reset' });
    };
    if (fade && s.ctx.ui.fade) s.ctx.ui.fade(go);
    else go();
    return '🎱 The ball is back on the rim, the fence rebuilt';
  }

  /** ABSOLUTE x / z of the ball (null: not built). */
  ballAbs(): { x: number; z: number } | null {
    if (!this.ball || !this.s) return null;
    try {
      this.ball.translation(_t as unknown as THREE.Vector3);
    } catch {
      return null;
    }
    const o = this.s.ctx.origin.offset;
    return { x: _t.x + o.x, z: _t.z + o.z };
  }

  state(): { free: boolean; phase: string; speed: number } {
    return { free: this.phase !== 'held', phase: this.phase, speed: Math.round(this.speed * 10) / 10 };
  }

  reset(): void {
    if (this.phase !== 'held' || this.fenceUp.some((u) => !u)) this.resetBall(false);
  }

  // ─────────────────────────────── sim ───────────────────────────────
  fixed(dt: number): void {
    const s = this.s;
    if (!s) return;
    // turntable spin
    this.theta += STRIP.spin * dt;
    if (this.disc) {
      try {
        this.disc.setNextKinematicRotation(this.discQuat(this.theta, _q));
      } catch {
        /* gone */
      }
    }
    const b = this.ball;
    if (!b) return;
    let pos: RAPIER_T.Vector, vel: RAPIER_T.Vector;
    try {
      pos = b.translation(_f as unknown as RAPIER_T.Vector);
      vel = b.linvel(_t as unknown as RAPIER_T.Vector);
    } catch {
      this.ball = null;
      return;
    }
    const m = b.mass();
    s.toStrip(_p.set(pos.x, pos.y, pos.z), _w);
    // strip-frame velocity
    const cs = s.f.cs, sn = s.f.sn;
    const vx = vel.x * cs - vel.z * sn, vz = vel.x * sn + vel.z * cs;
    this.speed = Math.sqrt(vel.x * vel.x + vel.y * vel.y + vel.z * vel.z);
    let fx = 0, fz = 0;
    if (this.phase === 'held' || this.phase === 'escaping') {
      const rx = _w.x, rz = _w.z - ROUND.z;
      const r = Math.sqrt(rx * rx + rz * rz) || 1;
      const ux = rx / r, uz = rz / r; // radial
      const tx = -uz, tz = ux; // tangential (+angle)
      const vr = vx * ux + vz * uz, vt = vx * tx + vz * tz;
      const k = STRIP.guide;
      let target = STRIP.ballSpin * ROUND.guide;
      if (this.phase === 'escaping') {
        // race round toward the gap, then out
        const ang = Math.atan2(rz, rx);
        let d = this.gapAngle - ang;
        d = Math.atan2(Math.sin(d), Math.cos(d));
        target = Math.sign(d || 1) * 11;
        if (Math.abs(d) < 0.16) {
          this.phase = 'free';
          // strip-frame velocity (radial out 9 m/s + 6 m/s downhill) → LOCAL
          const ox = ux * 9, oz = uz * 9 + 6;
          b.setLinvel({ x: ox * cs + oz * sn, y: 1, z: -ox * sn + oz * cs }, true);
          s.ctx.events.emit('strip.ball', { strip: s.key, state: 'free' });
          s.ctx.events.emit('bigMoment', { position: new THREE.Vector3(pos.x, pos.y, pos.z), score: 1.5, kind: 'strip.ball', subject: this.mesh, radius: 30 });
          s.ctx.cameraRig.shake(0.35, 0.8);
          return;
        }
      }
      const fr = (-k * (r - ROUND.guide) - 2.5 * vr) * m;
      const ft = (target - vt) * 1.6 * m;
      fx = ux * fr + tx * ft;
      fz = uz * fr + tz * ft;
    } else if (this.phase === 'free') {
      // roll boost down the strip, a gentle pull back to the boulevard axis
      const onStrip = Math.abs(_w.x) < 440 && _w.z < LAKE.z + LAKE.hz && _w.z > -1800;
      if (onStrip && this.speed < STRIP.ballMax) fz += STRIP.rollBoost * m;
      // drift into the southbound lanes (x −11.4): it runs the traffic down from behind
      if (onStrip && Math.abs(_w.x) < 60 && _w.z < LAKE.z - LAKE.hz - 120) fx += (-0.012 * (_w.x + 11.4) - 0.05 * vx) * m;
      else if (onStrip && Math.abs(_w.x) < 60) fx += (-0.02 * _w.x - 0.08 * vx) * m;
      this.hits(dt, pos);
      // the lake
      if (Math.abs(_w.x - LAKE.x) < LAKE.hx && Math.abs(_w.z - LAKE.z) < LAKE.hz && _w.y < s.lakeLevel + ROUND.ballR) {
        if (!this.splashed) this.splash(pos);
        const drag = 1.6;
        fx -= vx * drag * m;
        fz -= vz * drag * m;
        if (this.speed < 1.2) {
          this.phase = 'lake';
          this.lakeT = 0;
          s.ctx.events.emit('strip.ball', { strip: s.key, state: 'lake' });
          s.fountain?.start(40);
        }
      }
      if (_w.y < -120 || Math.abs(_w.z) > 4000 || Math.abs(_w.x) > 3000) this.resetBall(false);
    } else if (this.phase === 'lake') {
      this.lakeT += dt;
      fx -= vx * 2 * m;
      fz -= vz * 2 * m;
    }
    if (fx || fz) {
      try {
        b.addForce({ x: fx * cs + fz * sn, y: 0, z: -fx * sn + fz * cs }, true);
      } catch {
        /* gone */
      }
    }
  }

  /** Crush traffic it touches, hit pylons / dice / podiums (D01, energy scaled). */
  private hits(dt: number, pos: RAPIER_T.Vector): void {
    const s = this.s;
    const ctx = s.ctx;
    if (this.speed < 3 || !this.ballCol) return;
    const tr = ctx.features.traffic;
    if (tr) {
      try {
        ctx.physics.world.contactPairsWith(this.ballCol, (other) => {
          if (tr.crush(other.handle)) ctx.cameraRig.shake(0.2, 0.3);
        });
      } catch {
        /* physics */
      }
    }
    this.hitT -= dt;
    if (this.hitT > 0) return;
    this.hitT = 0.2;
    try {
      _p.set(pos.x, pos.y, pos.z);
      const e = 0.5 * STRIP.ballMass * this.speed * this.speed; // J
      ctx.damage?.apply({ position: _p.clone(), radius: ROUND.ballR + 2.5, impulse: Math.min(14, this.speed * 0.6), kind: 'crush', source: 'strip.ball', sourceRef: this, damage: Math.min(4000, e / 2500) });
      // R04 crush (kinematic traffic has no contacts with a dynamic body far away: a box query too)
      s.crushBox(_w.x, _w.y, _w.z, ROUND.ballR + 0.6, ROUND.ballR, ROUND.ballR + 0.6);
    } catch {
      /* damage off */
    }
  }

  private splash(pos: RAPIER_T.Vector): void {
    const ctx = this.s.ctx;
    this.splashed = true;
    try {
      _p.set(pos.x, this.s.root.position.y + this.s.lakeLevel, pos.z);
      ctx.fx.splash?.({ position: _p, velocity: _v.set(0, 18, 0), size: 40 });
      ctx.fx.splash?.({ position: _p.clone().add(_v.set(4, 0, 3)), velocity: _v.set(0, 12, 0), size: 26 });
      ctx.fx.mist?.(_p, _v.set(0, 6, 0), 30);
      ctx.cameraRig.shake(0.5, 1.2);
    } catch {
      /* fx */
    }
  }

  update(): void {
    const s = this.s;
    if (!s) return;
    this.poseDisc();
    const m = this.mesh;
    if (!m || !this.ball) return;
    try {
      const t = this.ball.translation(_f as unknown as RAPIER_T.Vector);
      const r = this.ball.rotation(_q as unknown as RAPIER_T.Rotation);
      m.position.set(t.x - s.root.position.x, t.y - s.root.position.y, t.z - s.root.position.z);
      m.quaternion.set(r.x, r.y, r.z, r.w);
    } catch {
      /* gone */
    }
    // a fast car through the fence breaks the segment it hits
    const ctx = s.ctx;
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active) return;
    const st = ctx.vehicle.state;
    if (Math.abs(st.speed) < STRIP.fenceSpeed) return;
    s.toStrip(st.position, _w);
    const rx = _w.x, rz = _w.z - ROUND.z;
    const r = Math.sqrt(rx * rx + rz * rz);
    if (Math.abs(r - ROUND.fence) > 3.2) return;
    let a = Math.atan2(rz, rx);
    if (a < 0) a += Math.PI * 2;
    const k = Math.min(ROUND.fenceN - 1, Math.floor((a / (Math.PI * 2)) * ROUND.fenceN));
    if (!this.fenceUp[k]) return;
    const d = this.fenceDmg[k];
    if (d && !d.dead) d.kill();
    else this.breakFence(k);
    ctx.cameraRig.shake(0.4, 0.4);
  }

  /** Is the player within the release reach (context button)? */
  get inReach(): boolean {
    const s = this.s;
    if (!s || !this.ball || this.phase !== 'held') return false;
    const dx = s.fx, dz = s.fz - ROUND.z;
    return dx * dx + dz * dz < STRIP.releaseReach * STRIP.releaseReach;
  }

  shift(): void {
    /* bodies + parentless colliders move with core; the mesh is root-relative */
  }

  dispose(): void {
    const s = this.s;
    if (!s) return;
    const w = s.ctx.physics.world;
    for (const b of [this.ball, this.disc]) {
      if (!b) continue;
      try {
        w.removeRigidBody(b);
      } catch {
        /* gone */
      }
    }
    this.ball = null;
    this.disc = null;
    for (const d of this.fenceDmg) {
      try {
        d?.unregister();
      } catch {
        /* D01 gone */
      }
    }
    this.mesh?.geometry.dispose();
  }
}

/** Turntable: a roulette wheel (red / black / green pockets, gold frets, a gold cone in the middle). */
function discGeometry(): THREE.BufferGeometry {
  const g = new SG();
  const R = ROUND.r;
  const n = 37;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2, b = ((i + 1) / n) * Math.PI * 2;
    const P = (r: number, t: number, y: number): number[] => [Math.cos(t) * r, y, Math.sin(t) * r];
    const pocket = i === 0 ? 0x1f9a4a : i % 2 ? 0xd2202a : 0x1b1b22;
    g.quad(P(R * 0.62, a, 0.2), P(R * 0.62, b, 0.2), P(R - 0.4, b, 0.2), P(R - 0.4, a, 0.2), pocket, GL.plain);
    g.quad(P(R * 0.35, a, 0.22), P(R * 0.35, b, 0.22), P(R * 0.62, b, 0.22), P(R * 0.62, a, 0.22), 0x6b3f22, GL.plain);
    // gold frets + the outer rim
    g.strut(Math.cos(a) * R * 0.62, 0.3, Math.sin(a) * R * 0.62, Math.cos(a) * (R - 0.5), 0.3, Math.sin(a) * (R - 0.5), 0.35, 0xffc94a, GL.gold);
    g.quad(P(R - 0.4, a, 0.2), P(R - 0.4, b, 0.2), P(R, b, -0.1), P(R, a, -0.1), 0xffc94a, GL.gold);
  }
  g.cyl(0, 0.2, 0, R * 0.35, 2, 7, 16, 0xffc94a, GL.gold, true);
  g.cyl(0, 7, 0, 0.6, 0.6, 9, 8, 0xffc94a, GL.gold, true);
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2;
    g.strut(0, 8, 0, Math.cos(a) * 5, 9.5, Math.sin(a) * 5, 0.5, 0xffc94a, GL.gold);
    g.sphere(Math.cos(a) * 5, 9.5, Math.sin(a) * 5, 0.9, 8, 0xffe39a, GL.neon);
  }
  return g.build();
}

/** One fence segment (local: across = X, along the ring = Z, foot at y 0): chrome posts, rails, a neon top rail. */
function fenceGeometry(): THREE.BufferGeometry {
  const g = new SG();
  const half = (Math.PI * ROUND.fence) / ROUND.fenceN;
  const H = ROUND.fenceH;
  for (const z of [-half + 0.3, half - 0.3]) g.boxMM(-0.3, 0, z - 0.3, 0.3, H, z + 0.3, 0xd9dee4, GL.chrome);
  for (const y of [0.9, 1.9]) g.boxMM(-0.15, y, -half, 0.15, y + 0.25, half, 0xd9dee4, GL.chrome);
  g.boxMM(-0.2, H - 0.3, -half, 0.2, H, half, 0xff4fa3, GL.neon);
  return g.build();
}
