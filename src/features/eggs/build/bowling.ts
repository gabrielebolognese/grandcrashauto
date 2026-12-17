import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { RAPIER as R, G, groups } from '../../../core/Physics';
import type { DestructibleHandle } from '../../damage/types';
import { Egg } from '../egg';
import { EGGS_CFG } from '../config';
import { BOWL } from '../gen';
import { paintBall, paintLane, paintPin, pinSpots, wedges } from '../models';
import { Painter, type PartGeo } from '../paint';

const PIN_MASS = 60000;
const BALL_MASS = 400000;
const _t = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _up = new THREE.Vector3();
const _bt = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _br = { x: 0, y: 0, z: 0, w: 1 } as RAPIER.Rotation;
const _lv = { x: 0, y: 0, z: 0 } as RAPIER.Vector;

/** Ball rest centre (egg frame): on the 6° cradle, just past the crest. */
function ballRest(out: THREE.Vector3): THREE.Vector3 {
  const B = BOWL;
  const z = B.rampZ1 + 24;
  const slope = Math.atan2(B.rampH, B.rampZ2 - B.rampZ1);
  const surf = 3 + B.rampH - (z - B.rampZ1) * Math.tan(slope);
  return out.set(0, surf + B.ballR / Math.cos(slope) + 0.05, z);
}

/**
 * O03 · Bowling Island: a 600 m lane (terrain strip + boards), a hump of two wedges (drive up, ram the ball), a 30 m
 * 400 t ball held on a 6° cradle (fixed until a car rams it or a blast hits it: then launched toward the pins), ten
 * 50 m pins (cylinder + sphere compounds, 60 t, asleep until hit) that scatter into the sea. STRIKE when all ten fall.
 */
export class BowlingEgg extends Egg {
  private ball: RAPIER.RigidBody | null = null;
  private pins: RAPIER.RigidBody[] = [];
  private loose = false;
  private launchQueued = 0;
  private dmg: DestructibleHandle | null = null;
  /** Seconds since the first pin moved (−1 = none yet); the verdict comes 5 s later. */
  private pinT = -1;
  private verdict = false;
  private down = 0;

  *build(): Generator<void, void, void> {
    const parts: PartGeo[] = [];
    const lane = new Painter();
    paintLane(lane, false);
    parts.push({ matte: lane.build() });
    yield;
    const bp = new Painter();
    paintBall(bp, false);
    parts.push({ matte: bp.build() });
    for (const [x, z] of pinSpots()) {
      const pp = new Painter();
      paintPin(pp, 0, 0, false);
      parts.push({ matte: pp.build() });
      void x;
      void z;
    }
    yield;
    this.makeBatch(parts);
    yield;
    // static colliders: gutters + the two wedges
    for (const s of [-1, 1]) this.fixedBox(s * (BOWL.laneHX - 3), 5, 0, 3, 2, BOWL.laneHZ - 8, 'wood');
    // the lane deck itself (terrain colliders only exist around the player: the ball and pins need ground anywhere)
    this.fixedBox(0, 2, 0, BOWL.laneHX, 1, BOWL.laneHZ - 8, 'wood');
    for (const w of wedges()) this.fixedHull(w);
    yield;
    this.spawnBodies();
    this.writeParts();
    const dmg = this.ctx.damage;
    if (dmg) {
      ballRest(_v);
      this.dmg = dmg.register({
        kind: 'misc', material: 'stone', center: this.toLocal(_v.x, _v.y, _v.z, _t), radius: BOWL.ballR, hp: Infinity, owner: this,
        onHit: (_h, hit) => {
          if (hit.amount > 50) this.launchQueued = Math.max(this.launchQueued, 0.6 + hit.falloff);
        },
      });
    }
  }

  private fixedHull(pts: number[]): void {
    const f = new Float32Array(pts.length);
    for (let i = 0; i < pts.length; i += 3) {
      this.toLocal(pts[i], pts[i + 1], pts[i + 2], _t);
      f[i] = _t.x;
      f[i + 1] = _t.y;
      f[i + 2] = _t.z;
    }
    const desc = R.ColliderDesc.convexHull(f);
    if (!desc) return;
    desc.setCollisionGroups(groups(G.WORLD)).setFriction(0.9);
    const col = this.ctx.physics.world.createCollider(desc);
    this.ctx.physics.tag(col, { kind: 'road', material: 'wood' });
    this.colliders.push(col);
  }

  private spawnBodies(): void {
    const w = this.ctx.physics.world;
    const pb = this.ctx.physicsBudget;
    // ball: fixed on the cradle until knocked loose
    ballRest(_v);
    this.toLocal(_v.x, _v.y, _v.z, _t);
    const bd = R.RigidBodyDesc.fixed().setTranslation(_t.x, _t.y, _t.z).setRotation({ x: this.rot.x, y: this.rot.y, z: this.rot.z, w: this.rot.w });
    const ball = w.createRigidBody(bd);
    const bc = R.ColliderDesc.ball(BOWL.ballR).setMass(BALL_MASS).setFriction(0.6).setRestitution(0.15).setCollisionGroups(groups(G.PROP));
    this.ctx.physics.tag(w.createCollider(bc, ball), { kind: 'prop', material: 'rock' });
    this.ball = ball;
    this.bodies.push(ball);
    // pins
    for (const [x, z] of pinSpots()) {
      this.toLocal(x, 3.02, z, _t);
      const d = R.RigidBodyDesc.dynamic().setTranslation(_t.x, _t.y, _t.z).setRotation({ x: this.rot.x, y: this.rot.y, z: this.rot.z, w: this.rot.w }).setSleeping(true).setAngularDamping(0.15);
      const b = w.createRigidBody(d);
      const body = R.ColliderDesc.cylinder(13, 8.6).setTranslation(0, 15, 0).setMass(PIN_MASS * 0.8).setFriction(0.5).setRestitution(0.3).setCollisionGroups(groups(G.PROP));
      const neck = R.ColliderDesc.cylinder(5, 4.6).setTranslation(0, 33, 0).setMass(PIN_MASS * 0.06).setCollisionGroups(groups(G.PROP));
      const head = R.ColliderDesc.ball(6).setTranslation(0, 43, 0).setMass(PIN_MASS * 0.14).setRestitution(0.3).setCollisionGroups(groups(G.PROP));
      for (const c of [body, neck, head]) this.ctx.physics.tag(w.createCollider(c, b), { kind: 'prop', material: 'wood' });
      pb?.track(b, { owner: 'eggs', priority: 4, onFreeze: () => false });
      this.pins.push(b);
      this.bodies.push(b);
    }
  }

  private writeParts(): void {
    const ball = this.ball;
    if (ball) this.writeBody(1, ball);
    for (let i = 0; i < this.pins.length; i++) this.writeBody(2 + i, this.pins[i]);
  }

  private writeBody(part: number, b: RAPIER.RigidBody): void {
    const t = b.translation(_bt);
    const r = b.rotation(_br);
    _t.set(t.x, t.y, t.z);
    _q.set(r.x, r.y, r.z, r.w);
    this.setPartWorld(part, _t, _q);
  }

  /** Knock the ball loose: dynamic, launched down the lane (toward +z'). */
  private launch(extra: number): void {
    const b = this.ball;
    if (!b || this.loose) return;
    this.loose = true;
    this.wrecked = true;
    b.setBodyType(R.RigidBodyType.Dynamic, true);
    this.ctx.physicsBudget?.track(b, { owner: 'eggs', priority: 6, onFreeze: () => false });
    const sp = EGGS_CFG.ballLaunch * extra;
    _v.set(0, 0, sp).applyQuaternion(this.rot);
    b.setLinvel({ x: _v.x, y: -2, z: _v.z }, true);
    // roll (ω = v / r about the axis across the lane)
    _up.set(sp / BOWL.ballR, 0, 0).applyQuaternion(this.rot);
    b.setAngvel({ x: _up.x, y: 0, z: _up.z }, true);
    this.host.sfx('clack', b.translation(_bt) as unknown as THREE.Vector3, 1.6, 0.4);
    this.ctx.events.emit('toast', { text: '🎳 Rolling…' });
  }

  override update(dt: number): void {
    if (!this.batch) return;
    // a car (or anything you drive) ramming the ball knocks it loose
    if (!this.loose && this.ball) {
      const vs = this.ctx.vehicle?.state;
      const bt = this.ball.translation(_bt);
      const f = this.ctx.control?.active?.focus;
      let hitBy = 0;
      if (vs && this.ctx.game.mode === 'car') {
        const dx = vs.position.x - bt.x;
        const dy = vs.position.y - bt.y;
        const dz = vs.position.z - bt.z;
        if (dx * dx + dy * dy + dz * dz < (BOWL.ballR + 4.5) ** 2 && vs.velocity.length() > EGGS_CFG.ballKnock) hitBy = 1 + Math.min(0.4, vs.velocity.length() / 120);
      } else if (f) {
        const dx = f.x - bt.x;
        const dy = f.y - bt.y;
        const dz = f.z - bt.z;
        if (dx * dx + dy * dy + dz * dz < (BOWL.ballR + 6) ** 2) hitBy = 1;
      }
      if (hitBy > 0) this.launchQueued = Math.max(this.launchQueued, hitBy);
    }
    if (this.launchQueued > 0) {
      this.launch(Math.min(1.5, this.launchQueued));
      this.launchQueued = 0;
    }
    const ball = this.ball;
    if (this.loose && ball) {
      this.writeBody(1, ball);
      const bt = ball.translation(_bt);
      this.dmg?.setPose(_t.set(bt.x, bt.y, bt.z));
      // pins far from the player would be frozen by the budget: keep them real when the ball comes
      this.toEgg(_t, _v);
      if (_v.z > BOWL.pinZ - 90 && _v.z < BOWL.pinZ + 140 && this.pinT < 0) this.ctx.physicsBudget?.thawNear(bt.x, bt.y, bt.z, 140);
      if (bt.y < -60) {
        // in the sea: let it rest there (no endless sinking)
        ball.setLinvel({ x: 0, y: 0, z: 0 }, false);
        ball.setBodyType(R.RigidBodyType.Fixed, false);
      }
    }
    // pins: draw awake ones, count the fallen
    let down = 0;
    let moving = false;
    for (let i = 0; i < this.pins.length; i++) {
      const b = this.pins[i];
      if (!b.isSleeping()) {
        moving = true;
        this.writeBody(2 + i, b);
      }
      const r = b.rotation(_br);
      _q.set(r.x, r.y, r.z, r.w);
      _up.set(0, 1, 0).applyQuaternion(_q);
      const t = b.translation(_bt);
      if (_up.dot(this.upLocal()) < 0.8 || t.y < 0) down++;
    }
    if (moving && this.pinT < 0) this.pinT = 0;
    if (this.pinT >= 0) {
      this.pinT += dt;
      if (!this.verdict && (this.pinT > 5 || down === 10)) {
        this.verdict = true;
        this.wrecked = true;
        this.say(down);
      }
    }
    // a big crash sound when the first pins go
    if (down > this.down && this.down === 0) {
      this.host.sfx('strike', this.toLocal(0, 20, BOWL.pinZ + 40, _t), 2);
    }
    this.down = down;
  }

  private upLocal(): THREE.Vector3 {
    return _v.set(0, 1, 0);
  }

  private say(down: number): void {
    const ctx = this.ctx;
    if (down >= 10) {
      ctx.events.emit('toast', { text: '🎳 STRIKE!', ms: 4000 });
      ctx.game.slowMo(0.35, 1.6);
      ctx.events.emit('vibrate', { pattern: [60, 40, 120] });
    } else if (down > 0) ctx.events.emit('toast', { text: `🎳 ${down} pin${down > 1 ? 's' : ''}` });
    else ctx.events.emit('toast', { text: '🎳 Gutter ball…' });
  }

  hit(): string {
    if (this.loose) return 'the ball is already rolling (eggs reset bowling)';
    this.launchQueued = 1.1;
    return 'ball launched at the pins';
  }

  reset(): void {
    const w = this.ctx.physics;
    for (const b of this.bodies) w.removeBody(b);
    this.bodies.length = 0;
    this.pins.length = 0;
    this.ball = null;
    this.loose = false;
    this.launchQueued = 0;
    this.pinT = -1;
    this.verdict = false;
    this.down = 0;
    this.wrecked = false;
    this.spawnBodies();
    this.writeParts();
    ballRest(_v);
    this.dmg?.setPose(this.toLocal(_v.x, _v.y, _v.z, _t));
  }

  override detail(): string {
    return this.verdict ? `${this.down}/10 pins down` : this.loose ? 'ball rolling' : 'ball on the ramp';
  }

  /** `target bowling` aims at the pins (25 m up). */
  aim(out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, 25, BOWL.pinZ + 40);
  }

  /** Pins down (for the state). */
  get pinsDown(): number {
    return this.down;
  }

  override dispose(): void {
    this.dmg?.unregister();
    this.dmg = null;
    this.ball = null;
    this.pins.length = 0;
    super.dispose();
  }
}
