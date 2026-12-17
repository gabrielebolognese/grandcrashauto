import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { G_COLOSSUS } from '../colossus/Machine';
import { emitDustRing, emitPuff } from '../heavy/fxkit';
import { rumble } from '../heavy/sfx';
import { FLAT } from './config';
import type { CrushLine, CrushResult, CrushSource } from './CrushLine';
import type { Roller } from './Machine';
import type { Strip } from './Strip';

const UP = new THREE.Vector3(0, 1, 0);
const XAX = new THREE.Vector3(1, 0, 0);
const ZAX = new THREE.Vector3(0, 0, 1);
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };
const _q2 = new THREE.Quaternion();
let drumKeys = 100000;

/**
 * T6-N10 · The runaway drum: the Flattener's drum off its yoke, a dynamic 1 800 t cylinder (CCD, almost no angular
 * damping) rolling on gravity alone. The same crush line runs along its contact (so it climbs what it flattens: the
 * thing is gone before it becomes a wall), buildings it meets are pressed from the base and it rides through the pile.
 * Never slept by the physics budget while it rolls. Re-couple = a short glide (at rest within 40 m) or the 3 s steam
 * winch cutscene back onto the yoke.
 */
export class RunawayDrum {
  body: RAPIER.RigidBody | null;
  state: 'rolling' | 'rest' | 'winch' = 'rolling';
  speed = 0;
  readonly key = drumKeys++;
  private restT = 0;
  private crushT = 0;
  private age = 0;
  private slowAt = -99;
  private cineAt = -99;
  private readonly src: CrushSource;
  private readonly res: CrushResult = { cars: 0, buildings: 0, props: 0, blocked: false, building: null };
  // interpolation
  private readonly pP = new THREE.Vector3();
  private readonly pQ = new THREE.Quaternion();
  private readonly cP = new THREE.Vector3();
  private readonly cQ = new THREE.Quaternion();
  // winch
  private wT = 0;
  private wDur = 3;
  private readonly wP0 = new THREE.Vector3();
  private readonly wQ0 = new THREE.Quaternion();
  private wSpin = 0;
  crushed = 0;
  onDone: (() => void) | null = null;
  private col: RAPIER.Collider | null = null;
  private pass = false;

  constructor(private ctx: GameContext, readonly machine: Roller) {
    const D = machine.D;
    const C = FLAT.runaway;
    machine.mount(_p, _q);
    const world = ctx.physics.world;
    const b = (this.body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(_p.x, _p.y + 0.15, _p.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setCcdEnabled(true).setLinearDamping(0.01).setAngularDamping(C.angDamp),
    ));
    const vol = Math.PI * D.R * D.R * D.W;
    const rq = new THREE.Quaternion().setFromAxisAngle(ZAX, Math.PI / 2);
    const col = world.createCollider(
      RAPIER.ColliderDesc.cylinder(D.W / 2, D.R).setRotation({ x: rq.x, y: rq.y, z: rq.z, w: rq.w }).setDensity((C.massT * 1000) / vol)
        .setFriction(C.friction).setRestitution(0.04).setCollisionGroups(groups(G_COLOSSUS | G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.PLANE | G.DEBRIS)),
      b,
    );
    ctx.physics.tag(col, { kind: 'misc', material: 'metal', data: { flattener: 'drum' } });
    this.col = col;
    // it keeps the machine's speed plus a shove off the yoke, already rolling
    const f = _v.set(Math.sin(machine.yaw), 0, Math.cos(machine.yaw));
    const v0 = Math.max(0, machine.speed) + C.kick;
    b.setLinvel({ x: f.x * v0, y: 0, z: f.z * v0 }, true);
    const ax = XAX.clone().applyQuaternion(machine.rootQ);
    const w = v0 / D.R;
    b.setAngvel({ x: ax.x * w, y: ax.y * w, z: ax.z * w }, true);
    ctx.physicsBudget.track(b, { owner: 'flattener', priority: Infinity });
    this.cP.copy(_p);
    this.cQ.copy(_q);
    this.pP.copy(_p);
    this.pQ.copy(_q);
    this.src = { c: new THREE.Vector3(), fx: 0, fz: 1, up: UP.clone(), halfW: D.W / 2, back: 1.5, front: 6, speed: 0, R: D.R, mega: true, buildings: true, key: this.key };
  }

  /** A pancaked player car: the drum rolls over it (no contact) instead of squashing it into the ground. */
  letPlayerPass(on: boolean): void {
    if (on === this.pass || !this.col || !this.body) return;
    this.pass = on;
    const f = G.WORLD | G.PROP | G.PARKED | G.NPC | G.PLANE | G.DEBRIS | (on ? 0 : G.PLAYER);
    this.col.setCollisionGroups(groups(G_COLOSSUS | G.DEBRIS, f));
  }

  get position(): THREE.Vector3 {
    return this.cP;
  }

  fixedUpdate(dt: number, crush: CrushLine, strip: Strip): void {
    const b = this.body;
    if (!b) return;
    this.pP.copy(this.cP);
    this.pQ.copy(this.cQ);
    this.age += dt;
    if (this.state === 'winch') {
      this.winchStep(dt);
      return;
    }
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    this.cP.set(t.x, t.y, t.z);
    this.cQ.set(r.x, r.y, r.z, r.w);
    const lv = b.linvel(_rv);
    this.speed = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
    const C = FLAT.runaway;
    if (this.speed < C.restV) {
      if ((this.restT += dt) > C.restS && this.state === 'rolling') {
        this.state = 'rest';
        emitDustRing(this.ctx, _p.set(t.x, t.y - this.machine.D.R + 0.5, t.z), 14, 12, 3, 0.72, 4);
        this.ctx.events.emit('toast', { text: '🛢️ The drum comes to rest · G / DRUM = winch it back', ms: 2200 });
      }
    } else {
      this.restT = 0;
      if (this.state === 'rest') this.state = 'rolling';
    }
    const hs = Math.sqrt(lv.x * lv.x + lv.z * lv.z);
    if (hs < 1 || (this.crushT -= dt) > 0) return;
    this.crushT = 1 / FLAT.crush.hz;
    const R = this.machine.D.R;
    const s = this.src;
    s.c.set(t.x, t.y - R, t.z);
    s.fx = lv.x / hs;
    s.fz = lv.z / hs;
    s.speed = hs;
    s.front = Math.sqrt(R * R - (R - 2.4) * (R - 2.4)) + hs * 0.08;
    // the axle across the travel line? (a drum rolling sideways is rare; the box uses its own width anyway)
    crush.sweep(s, this.res);
    this.crushed += this.res.cars + this.res.buildings + this.res.props;
    const ctx = this.ctx;
    if (this.res.building) {
      ctx.events.emit('flattener.runawayHit', { position: this.res.building, speed: hs });
      rumble(ctx, this.res.building, 1);
      if (hs > 12 && this.age - this.slowAt > C.slowEvery) {
        this.slowAt = this.age;
        ctx.game.slowMo(0.3, 1.4);
      }
    }
    // the ironed strip behind it, dust off the rim
    strip.lay(this.key, s.c.x, s.c.y, s.c.z, Math.atan2(s.fx, s.fz), Math.min(this.machine.D.W / 2, 24), FLAT.strip.stepMega);
    if (Math.random() < 0.35) emitPuff(ctx, _p.set(s.c.x - s.fx * R * 0.8, s.c.y + 0.8, s.c.z - s.fz * R * 0.8), UP, 2 + hs * 0.1, 0.74, 3 + hs * 0.05, 3);
    // the director's runaway shots
    if (hs * 3.6 > C.cineKmh && this.age - this.cineAt > 12) {
      this.cineAt = this.age;
      ctx.events.emit('bigMoment', { position: this.cP.clone(), score: 2.2, kind: 'runaway', subject: this.machine.drumG, radius: 40 });
    }
  }

  /** Per frame: the drum mesh at the interpolated body pose. */
  render(alpha: number): void {
    const g = this.machine.drumG;
    g.position.lerpVectors(this.pP, this.cP, alpha);
    g.quaternion.slerpQuaternions(this.pQ, this.cQ, alpha);
  }

  /** Back onto the yoke: a short glide when near and at rest, else the 3 s steam winch. */
  startWinch(): void {
    const b = this.body;
    if (!b || this.state === 'winch') return;
    const m = this.machine;
    m.mount(_p, _q);
    const near = this.cP.distanceTo(_p) < FLAT.runaway.coupleR && this.speed < 2;
    this.wDur = near ? 0.9 : FLAT.runaway.winchS;
    this.wT = 0;
    this.wP0.copy(this.cP);
    this.wQ0.copy(this.cQ);
    this.wSpin = 0;
    this.state = 'winch';
    b.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    if (!near) this.ctx.ui.setCinematic?.('flattener', true);
  }

  /** Enter: finish the winch now. */
  skip(): void {
    if (this.state === 'winch') this.wT = this.wDur;
  }

  private winchStep(dt: number): void {
    const b = this.body;
    if (!b) return;
    this.wT = Math.min(this.wDur, this.wT + dt);
    const k = this.wT / this.wDur;
    const e = k * k * (3 - 2 * k);
    const m = this.machine;
    m.mount(_p, _q);
    const R = m.D.R;
    this.cP.lerpVectors(this.wP0, _p, e);
    this.cP.y += Math.sin(Math.PI * k) * R * 0.25;
    // it rolls back toward the yoke as the cable reels in
    this.wSpin -= (this.cP.distanceTo(this.pP) / R) * 1.0;
    this.cQ.slerpQuaternions(this.wQ0, _q, e);
    _v.set(1, 0, 0).applyQuaternion(this.cQ);
    this.cQ.premultiply(_q2.setFromAxisAngle(_v, this.wSpin * (1 - e)));
    _rt.x = this.cP.x;
    _rt.y = this.cP.y;
    _rt.z = this.cP.z;
    _rq.x = this.cQ.x;
    _rq.y = this.cQ.y;
    _rq.z = this.cQ.z;
    _rq.w = this.cQ.w;
    b.setNextKinematicTranslation(_rt);
    b.setNextKinematicRotation(_rq);
    if (Math.random() < 0.4) emitPuff(this.ctx, _v.copy(this.cP).addScaledVector(UP, R * 0.6), UP, 3, 0.92, 2.4, 2);
    if (k >= 1) this.finish();
  }

  private finish(): void {
    this.ctx.ui.setCinematic?.('flattener', false);
    const m = this.machine;
    m.coupled = true;
    emitDustRing(this.ctx, _p.copy(m.pos), m.D.W * 0.4, 14, 4, 0.8, 4);
    this.remove();
    this.onDone?.();
  }

  originShift(dx: number, dz: number): void {
    this.cP.x -= dx;
    this.cP.z -= dz;
    this.pP.x -= dx;
    this.pP.z -= dz;
    this.wP0.x -= dx;
    this.wP0.z -= dz;
  }

  remove(): void {
    const b = this.body;
    this.body = null;
    if (this.state === 'winch') this.ctx.ui.setCinematic?.('flattener', false);
    if (!b) return;
    this.ctx.physicsBudget.untrack(b);
    if (this.ctx.physics.world.getRigidBody(b.handle)) this.ctx.physics.removeBody(b);
  }
}
