import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { G, groups } from '../../core/Physics';
import type { DestructibleHandle } from '../damage/types';
import { clankSound, thudSound } from '../absurd/sound';
import { Ball, G_CRANE } from './Ball';
import type { Crane, CraneInput } from './Crane';
import type { CraneDraw } from './Draw';
import { CRANES } from './config';

const D2R = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _t = new THREE.Vector3();
const _d = new THREE.Vector3();
const _h = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _o = new THREE.Object3D();
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rt = { x: 0, y: 0, z: 0 };
/** Boom foot in the house frame. */
const FOOT_Y = 1.4, FOOT_Z = 1.8;
const CHAIN = 2.0;

export interface CrawlerGeos {
  base: THREE.BufferGeometry;
  house: THREE.BufferGeometry;
  boom: THREE.BufferGeometry;
  mat: THREE.Material;
}

/**
 * Y06 · crawler crane "Rook Pendulum": a kinematic tracked base (drives at 8 km/h in DRIVE), a kinematic slewing
 * house with the cab, a 40 m lattice boom (luff 30°–80°, its collider rides on the house body) and a 6 t wrecking
 * ball on a rope joint from a kinematic sheave at the tip (Ball). D01: hp 1,500 → the boom crashes down (crush along
 * its length), the ball drops free; restore = boom back up, a new ball. 4 bodies, 1 joint.
 */
export class CrawlerCrane implements Crane {
  readonly kind = 'crawler' as const;
  readonly position = new THREE.Vector3();
  yaw = 0;
  slew = 0;
  luff = 50 * D2R;
  dead = false;
  operated = false;
  sim = true;
  drive = false;
  private driveHold = 0;
  private driveIdle = 0;
  private luffVel = 0;
  private landed = false;
  // interpolation
  private readonly prevPos = new THREE.Vector3();
  private prevYaw = 0;
  private prevSlew = 0;
  private prevLuff = 0;
  readonly input: CraneInput = { slew: 0, luff: 0, cable: 0, pump: false, aim: new THREE.Vector3(0, 0, 1) };
  // agent servos
  private aimYaw: number | null = null;
  private luffTarget: number | null = null;
  private cableTarget: number | null = null;
  private pumpT = 0;
  private readonly aimPoint = new THREE.Vector3();
  private hasAim = false;
  // physics
  private base: RAPIER.RigidBody;
  private house: RAPIER.RigidBody;
  private sheave: RAPIER.RigidBody;
  private boomCol: RAPIER.Collider;
  private cols: RAPIER.Collider[] = [];
  ball: Ball | null = null;
  private handle: DestructibleHandle | null = null;
  // visuals
  private readonly baseMesh: THREE.Mesh;
  private readonly houseMesh: THREE.Mesh;
  private readonly boomMesh: THREE.Mesh;
  readonly tip = new THREE.Vector3();
  private readonly tipDraw = new THREE.Vector3();
  private moved = true;
  private crushT = 0;
  /** After a cut: a fresh ball hangs by itself after this many s (V hangs one at once). */
  private rehangT = 0;

  constructor(private ctx: GameContext, readonly id: number, readonly site: number, x: number, z: number, yaw: number, private onFreeBall: (b: Ball) => void, g: CrawlerGeos) {
    const C = CRANES.crawler;
    const world = ctx.physics.world;
    const y = this.groundAt(x, z);
    this.position.set(x, y, z);
    this.yaw = yaw;
    const kin = () => world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(x, y, z));
    this.base = kin();
    this.house = kin();
    this.sheave = kin();
    const grp = groups(G_CRANE, G.ALL);
    const mk = (desc: RAPIER.ColliderDesc, body: RAPIER.RigidBody) => {
      const c = world.createCollider(desc.setCollisionGroups(grp).setFriction(0.8), body);
      ctx.physics.tag(c, { kind: 'misc', material: 'metal', data: { cranes: id } });
      this.cols.push(c);
      return c;
    };
    mk(RAPIER.ColliderDesc.cuboid(3.4, 1.0, 4.2).setTranslation(0, 1.0, 0), this.base);
    mk(RAPIER.ColliderDesc.cuboid(2.3, 1.6, 3.9).setTranslation(0, 1.6, -1.6), this.house);
    this.boomCol = mk(RAPIER.ColliderDesc.cuboid(0.7, 0.7, C.boomLen / 2), this.house);
    // meshes
    const mesh = (geo: THREE.BufferGeometry, name: string) => {
      const m = new THREE.Mesh(geo, g.mat);
      m.name = name;
      m.userData.owner = 'cranes';
      m.castShadow = true;
      m.receiveShadow = true;
      ctx.engine.scene.add(m);
      return m;
    };
    this.baseMesh = mesh(g.base, 'cranes.crawlerBase');
    this.houseMesh = mesh(g.house, 'cranes.crawlerHouse');
    this.boomMesh = mesh(g.boom, 'cranes.crawlerBoom');
    this.poseBodies(true);
    this.hangBall();
    this.snapPrev();
    this.registerDamage();
  }

  get alive(): boolean {
    return !this.dead;
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private registerDamage(): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    this.handle = dmg.register({
      kind: 'misc', material: 'metal', center: _p.copy(this.position).setY(this.position.y + 3), half: new THREE.Vector3(3.5, 3.5, 5), yaw: this.yaw,
      hp: CRANES.crawler.hp, colliders: this.cols.map((c) => c.handle), explodes: { radius: 9, impulse: 35, delay: [0.2, 0.5] },
      resist: { impact: 0.5, bullet: 0.2 }, owner: this,
      onHit: () => undefined,
      onDestroyed: () => this.wreck(),
      onRestore: () => this.repair(),
    });
  }

  // ─────────────────────────────── geometry ───────────────────────────────
  get houseYaw(): number {
    return this.yaw + this.slew;
  }

  /** Tip of the boom for the given state (LOCAL). */
  private tipOf(px: number, py: number, pz: number, hy: number, luff: number, out: THREE.Vector3): THREE.Vector3 {
    const L = CRANES.crawler.boomLen;
    const fz = FOOT_Z + L * Math.cos(luff), fy = CRANES.crawler.pivotY + FOOT_Y + L * Math.sin(luff);
    return out.set(px + Math.sin(hy) * fz, py + fy, pz + Math.cos(hy) * fz);
  }

  private poseBodies(teleport: boolean): void {
    const C = CRANES.crawler;
    const p = this.position;
    _q.setFromAxisAngle(UP, this.yaw);
    const qb = { x: _q.x, y: _q.y, z: _q.z, w: _q.w };
    const hy = this.houseYaw;
    _q.setFromAxisAngle(UP, hy);
    const qh = { x: _q.x, y: _q.y, z: _q.z, w: _q.w };
    const hp = { x: p.x, y: p.y + C.pivotY, z: p.z };
    this.tipOf(p.x, p.y, p.z, hy, this.luff, this.tip);
    const tp = { x: this.tip.x, y: this.tip.y, z: this.tip.z };
    if (teleport) {
      this.base.setTranslation({ x: p.x, y: p.y, z: p.z }, true);
      this.base.setRotation(qb, true);
      this.house.setTranslation(hp, true);
      this.house.setRotation(qh, true);
      this.sheave.setTranslation(tp, true);
    } else {
      this.base.setNextKinematicTranslation({ x: p.x, y: p.y, z: p.z });
      this.base.setNextKinematicRotation(qb);
      this.house.setNextKinematicTranslation(hp);
      this.house.setNextKinematicRotation(qh);
      this.sheave.setNextKinematicTranslation(tp);
    }
    // the boom collider rides on the house body
    const L = C.boomLen;
    const half = L / 2;
    this.boomCol.setTranslationWrtParent({ x: 0, y: FOOT_Y + Math.sin(this.luff) * half, z: FOOT_Z + Math.cos(this.luff) * half });
    _q.setFromAxisAngle(_d.set(1, 0, 0), -this.luff);
    this.boomCol.setRotationWrtParent({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
  }

  private hangBall(): void {
    const B = CRANES.ball;
    if (this.ball && this.ball.attached) return;
    const cable = THREE.MathUtils.clamp(Math.min(20, this.tip.y - this.groundAt(this.tip.x, this.tip.z) - B.radius * 2 - 2), B.cableMin, B.cableMax);
    this.ball = new Ball(this.ctx, this.tip.x, this.tip.y - cable - B.radius, this.tip.z, this.sheave, cable);
  }

  private snapPrev(): void {
    this.prevPos.copy(this.position);
    this.prevYaw = this.yaw;
    this.prevSlew = this.slew;
    this.prevLuff = this.luff;
  }

  // ─────────────────────────────── simulation ───────────────────────────────
  fixedUpdate(dt: number): void {
    this.snapPrev();
    if (!this.sim) return;
    const C = CRANES.crawler;
    const inp = this.input;
    if (this.dead) this.fallBoom(dt);
    else {
      // W/S: luff, or drive (boom at its lowest, held 1 s)
      const atLowest = this.luff <= C.luffMin * D2R + 0.01;
      if (!this.drive) {
        if (atLowest && inp.luff < -0.5) {
          this.driveHold += dt;
          if (this.driveHold > C.driveHold) {
            this.drive = true;
            this.driveIdle = 0;
            this.ctx.events.emit('toast', { text: '🚜 DRIVE: W/S move the crawler, A/D steer · let go to work the boom again' });
          }
        } else this.driveHold = 0;
      }
      if (this.drive) {
        this.driveIdle = Math.abs(inp.luff) > 0.1 ? 0 : this.driveIdle + dt;
        if (this.driveIdle > 1.5) {
          this.drive = false;
          this.driveHold = 0;
        } else this.driveStep(dt, inp.luff, inp.slew);
      } else {
        if (Math.abs(inp.luff) > 0.05) this.luffTarget = null;
        if (this.luffTarget !== null) this.luff += THREE.MathUtils.clamp(this.luffTarget - this.luff, -C.luffDeg * D2R * dt, C.luffDeg * D2R * dt);
        else this.luff += inp.luff * C.luffDeg * D2R * dt;
        this.luff = THREE.MathUtils.clamp(this.luff, C.luffMin * D2R, C.luffMax * D2R);
        if (Math.abs(inp.slew) > 0.05) this.aimYaw = null;
        const rate = C.slewDeg * D2R;
        if (this.aimYaw !== null) {
          const err = wrap(this.aimYaw - this.houseYaw);
          this.slew += THREE.MathUtils.clamp(err, -rate * dt, rate * dt);
          if (Math.abs(err) < 0.002) this.aimYaw = null;
        } else this.slew -= inp.slew * rate * dt; // D (+1) = slew right = clockwise seen from above
        this.slew = wrap(this.slew);
      }
      this.poseBodies(false);
      // cable
      const ball = this.ball;
      if (ball && ball.attached) {
        const B = CRANES.ball;
        if (Math.abs(inp.cable) > 0.05) this.cableTarget = null;
        if (this.cableTarget !== null) ball.setCable(ball.cable + THREE.MathUtils.clamp(this.cableTarget - ball.cable, -B.cableRate * dt, B.cableRate * dt));
        else if (inp.cable !== 0) ball.setCable(ball.cable - inp.cable * B.cableRate * dt);
        // pump
        if (this.pumpT > 0) this.pumpT -= dt;
        if (inp.pump || this.pumpT > 0) ball.pump(this.pumpAim(), dt);
      }
    }
    const ball = this.ball;
    if (ball) {
      if (!ball.fixedUpdate(dt)) this.ball = null;
      else if (ball.attached && this.broken(ball)) {
        ball.remove();
        this.ball = null;
      }
    }
    if (!this.ball && !this.dead && (this.rehangT -= dt) <= 0) this.hangBall();
    if (this.moved && this.handle) {
      this.handle.setPose(_p.copy(this.position).setY(this.position.y + 3), this.yaw);
      this.moved = false;
    }
  }

  /** The pump direction: the camera's look while operated, else toward the agent's aim point, else along the boom. */
  private pumpAim(): THREE.Vector3 {
    if (this.operated) return this.input.aim;
    if (this.hasAim) {
      _d.set(this.aimPoint.x - this.tip.x, 0, this.aimPoint.z - this.tip.z);
      if (_d.lengthSq() > 1) return _d.normalize();
    }
    const hy = this.houseYaw;
    return _d.set(Math.sin(hy), 0, Math.cos(hy));
  }

  private broken(ball: Ball): boolean {
    const b = ball.body;
    if (!b) return true;
    const t = b.translation(_rt);
    const d2 = (t.x - this.tip.x) ** 2 + (t.y - this.tip.y) ** 2 + (t.z - this.tip.z) ** 2;
    const reach = (ball.cable + ball.R) * 2.5 + 4;
    return !(d2 <= reach * reach);
  }

  private driveStep(dt: number, fwd: number, turn: number): void {
    const C = CRANES.crawler;
    const v = (C.driveKmh / 3.6) * fwd;
    this.yaw = wrap(this.yaw - turn * 10 * D2R * dt * (fwd < 0 ? -1 : 1));
    const step = v * dt;
    if (Math.abs(step) < 1e-5) return;
    const fx = Math.sin(this.yaw) * Math.sign(step), fz = Math.cos(this.yaw) * Math.sign(step);
    // blocked by a building / wall ahead?
    for (const side of [-2.4, 0, 2.4]) {
      _p.set(this.position.x + Math.cos(this.yaw) * side, this.position.y + 1.4, this.position.z - Math.sin(this.yaw) * side);
      const hit = this.ctx.physics.raycast(_p, _d.set(fx, 0, fz), 4.6 + Math.abs(step), groups(G.ALL, G.WORLD));
      if (hit && hit.tag?.kind !== 'ground' && hit.tag?.kind !== 'road') return;
    }
    const nx = this.position.x + Math.sin(this.yaw) * step, nz = this.position.z + Math.cos(this.yaw) * step;
    const ny = this.groundAt(nx, nz);
    if (ny - this.position.y > 0.6) return; // a ledge
    this.position.set(nx, ny, nz);
    this.moved = true;
    // crush what is under the tracks (people, props, parked cars) 5× a second
    if ((this.crushT += dt) > 0.2) {
      this.crushT = 0;
      try {
        this.ctx.damage?.apply({ position: _p.copy(this.position).addScaledVector(_d.set(fx, 0, fz), 4.4), radius: 3.2, impulse: 25, kind: 'crush', source: 'cranes.tracks', sourceRef: this, skip: (h) => h === this.handle });
      } catch {
        /* damage optional */
      }
    }
  }

  private fallBoom(dt: number): void {
    if (this.landed) return;
    this.luffVel -= 1.6 * Math.cos(this.luff) * dt;
    this.luff += this.luffVel * dt;
    this.poseBodies(false);
    const g = this.groundAt(this.tip.x, this.tip.z);
    if (this.tip.y <= g + 0.8 || this.luff < -0.2) {
      this.landed = true;
      const ctx = this.ctx;
      const speed = Math.abs(this.luffVel) * CRANES.crawler.boomLen;
      // the boom slams down along its length
      const hy = this.houseYaw;
      for (let i = 1; i <= 9; i++) {
        const s = (i / 9) * CRANES.crawler.boomLen;
        _p.set(this.position.x + Math.sin(hy) * (FOOT_Z + s), 0, this.position.z + Math.cos(hy) * (FOOT_Z + s));
        _p.y = this.groundAt(_p.x, _p.z) + 0.8;
        try {
          ctx.damage?.apply({ position: _p, radius: 3.2, impulse: 30 + speed * 2, kind: 'crush', source: 'cranes.boom', sourceRef: this, skip: (h) => h === this.handle, noDedupe: true });
        } catch {
          /* damage optional */
        }
        if (i % 3 === 0) ctx.fx.dust(_p, 2.2, 0xd9d2c5);
      }
      thudSound(ctx, 1);
      ctx.cameraRig.shake(0.8, 0.6);
    }
  }

  postStep(): void {
    this.ball?.postStep();
  }

  update(_dt: number, alpha: number, draw: CraneDraw): void {
    const a = this.sim ? alpha : 1;
    const px = this.prevPos.x + (this.position.x - this.prevPos.x) * a;
    const py = this.prevPos.y + (this.position.y - this.prevPos.y) * a;
    const pz = this.prevPos.z + (this.position.z - this.prevPos.z) * a;
    const yaw = this.prevYaw + wrap(this.yaw - this.prevYaw) * a;
    const hy = yaw + this.prevSlew + wrap(this.slew - this.prevSlew) * a;
    const luff = this.prevLuff + (this.luff - this.prevLuff) * a;
    const C = CRANES.crawler;
    this.baseMesh.position.set(px, py, pz);
    this.baseMesh.rotation.set(0, yaw, 0);
    this.houseMesh.position.set(px, py + C.pivotY, pz);
    this.houseMesh.rotation.set(0, hy, 0);
    this.boomMesh.position.set(px + Math.sin(hy) * FOOT_Z, py + C.pivotY + FOOT_Y, pz + Math.cos(hy) * FOOT_Z);
    _e.set(-luff, hy, 0);
    this.boomMesh.quaternion.setFromEuler(_e);
    const tip = this.tipOf(px, py, pz, hy, luff, this.tipDraw);
    // pendant from the gantry top to the tip
    _p.set(px + Math.sin(hy) * -2.6, py + C.pivotY + 6.4, pz + Math.cos(hy) * -2.6);
    draw.cable(_p, tip, 0.06);
    const ball = this.ball;
    if (ball && ball.body) {
      ball.sync(alpha, _o);
      draw.ball(ball.pos, ball.quat, ball.R);
      if (ball.attached) drawHung(draw, tip, ball);
    }
  }

  camPivot(out: THREE.Vector3): THREE.Vector3 {
    const b = this.ball;
    const hy = this.houseMesh.rotation.y;
    out.set(this.houseMesh.position.x + Math.sin(hy) * 14, this.houseMesh.position.y + 10, this.houseMesh.position.z + Math.cos(hy) * 14);
    if (b && b.body) out.lerp(b.pos, 0.25);
    return out;
  }

  viewYaw(): number {
    return this.houseMesh.rotation.y;
  }

  camDist(): number {
    return CRANES.cam.dist;
  }

  primary(): string {
    const ctx = this.ctx;
    const b = this.ball;
    if (b && b.attached) {
      const speed = b.speed;
      if (!b.cut()) return 'error: nothing to cut';
      this.onFreeBall(b);
      this.ball = null;
      this.rehangT = 6;
      clankSound(ctx, 1.5);
      ctx.fx.sparks(_p.copy(this.tip), UP, 1.4);
      ctx.events.emit('cranes.cut', { position: this.tip.clone(), speed, kind: 'ball' });
      ctx.events.emit('bigMoment', { position: b.pos.clone(), score: 1.6, kind: 'wreckingBall', radius: 20 });
      return `cable cut at ${speed.toFixed(1)} m/s: the ball flies free`;
    }
    // no ball: hang a fresh one
    if (!this.dead) {
      this.ball = null;
      this.hangBall();
      clankSound(ctx, 0.7);
      return 'a fresh ball hangs from the boom';
    }
    return 'error: the crane is wrecked (damage restore)';
  }

  setSim(on: boolean): void {
    if (this.sim === on) return;
    this.sim = on;
    this.ball?.setEnabled(on);
    this.snapPrev();
  }

  originShift(dx: number, dz: number): void {
    this.position.x -= dx;
    this.position.z -= dz;
    this.prevPos.x -= dx;
    this.prevPos.z -= dz;
    this.tip.x -= dx;
    this.tip.z -= dz;
    this.aimPoint.x -= dx;
    this.aimPoint.z -= dz;
    this.ball?.originShift(dx, dz);
  }

  aimAt(x: number, y: number, z: number): void {
    const C = CRANES.crawler;
    const dx = x - this.position.x, dz = z - this.position.z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    this.aimYaw = Math.atan2(dx, dz);
    this.aimPoint.set(x, y, z);
    this.hasAim = true;
    // reach: the tip right over the facade (the ball hangs 1 m off it), so the ball meets the wall at the bottom of
    // its arc, at full speed, every forward swing
    const reach = THREE.MathUtils.clamp(dist - CRANES.ball.radius - 1 - FOOT_Z, C.boomLen * Math.cos(C.luffMax * D2R), C.boomLen * Math.cos(C.luffMin * D2R));
    this.luffTarget = Math.acos(reach / C.boomLen);
    const tipY = this.position.y + C.pivotY + FOOT_Y + C.boomLen * Math.sin(this.luffTarget);
    this.cableTarget = THREE.MathUtils.clamp(tipY - y - CRANES.ball.radius, CRANES.ball.cableMin, CRANES.ball.cableMax);
  }

  cableTo(len: number): void {
    this.cableTarget = len;
  }

  pumpFor(s: number): void {
    this.pumpT = s;
    this.ball?.markSwing();
  }

  /** Teleport the crane (keeps the ball hung, settled under the tip). */
  place(x: number, z: number, yaw: number): void {
    this.position.set(x, this.groundAt(x, z), z);
    this.yaw = yaw;
    this.slew = 0;
    this.poseBodies(true);
    if (this.ball && this.ball.attached) this.ball.settleUnder(this.tip.x, this.tip.y, this.tip.z);
    this.snapPrev();
    this.moved = true;
  }

  explode(): void {
    if (this.handle && !this.handle.dead) this.handle.kill();
    else this.wreck();
  }

  private wreck(): void {
    if (this.dead) return;
    this.dead = true;
    this.landed = false;
    this.luffVel = 0;
    this.drive = false;
    const b = this.ball;
    if (b && b.attached && b.cut()) {
      this.onFreeBall(b);
      this.ball = null;
    }
    this.ctx.events.emit('toast', { text: '💥 The crane is wrecked: the boom comes down' });
  }

  private repair(): void {
    this.dead = false;
    this.landed = false;
    this.luffVel = 0;
    this.luff = 50 * D2R;
    this.poseBodies(true);
    if (!this.ball) this.hangBall();
  }

  restore(): void {
    this.handle?.restore();
    this.repair();
    if (this.ball && this.ball.attached) this.ball.settleUnder(this.tip.x, this.tip.y, this.tip.z);
  }

  remove(): void {
    this.ball?.remove();
    this.ball = null;
    this.handle?.unregister();
    this.handle = null;
    for (const b of [this.base, this.house, this.sheave]) if (this.ctx.physics.world.getRigidBody(b.handle)) this.ctx.physics.removeBody(b);
    for (const m of [this.baseMesh, this.houseMesh, this.boomMesh]) m.removeFromParent();
  }

  stats(): Record<string, unknown> {
    const b = this.ball;
    return {
      kind: 'crawler', id: this.id, alive: !this.dead, drive: this.drive,
      slewDeg: Math.round(wrap(this.houseYaw) / D2R), boomDeg: Math.round(this.luff / D2R),
      cable: b ? +b.cable.toFixed(1) : 0, ball: b ? (b.attached ? 'hung' : 'free') : 'none',
      speed: b ? +b.speed.toFixed(1) : 0, swing: b ? +b.swing.toFixed(1) : 0, hits: b ? b.hits : 0,
    };
  }

  exitPoint(out: THREE.Vector3): number {
    const hy = this.yaw;
    out.set(this.position.x + Math.cos(hy) * 6.5, this.position.y, this.position.z - Math.sin(hy) * 6.5);
    return hy;
  }
}

/** Cable from the tip to the hook block, the hook, a short chain to the ball. */
export function drawHung(draw: CraneDraw, tip: THREE.Vector3, ball: Ball): void {
  _d.subVectors(ball.pos, tip);
  const len = _d.length();
  if (len < 1e-3) return;
  _d.multiplyScalar(1 / len);
  _t.copy(ball.pos).addScaledVector(_d, -ball.R); // top of the ball
  _h.copy(_t).addScaledVector(_d, -CHAIN); // bottom of the hook
  _p.copy(_h).addScaledVector(_d, -1.9); // top of the hook block
  draw.cable(tip, _p, 0.07);
  draw.hook(_p, _d);
  draw.chain(_h, _t, CRANES.ball.links >> 1 || 4, 1);
}

export function wrap(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}
