import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { BodyInterpolator, G, RAPIER, groups } from '../../core/Physics';
import { len2, len3 } from '../../core/math';
import type { FireHandle, GameContext, TrailHandle } from '../../game/contracts';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import '../damage/types';
import { HELI_CFG, HELI_SPECS } from './config';
import { soot } from './models';
import { HeliVisual } from './visual';
import { PART, PART_NAMES, type HeliPart, type HeliSpec, type HeliTypeId } from './types';

/**
 * P05 · one helicopter: ONE Rapier dynamic body (cuboid colliders per part, mass + inertia set explicitly) driven by an
 * arcade model every fixed step: lift along body-up = m·|g|·(0.15 + 1.7·c)·rpm (+ ground effect, translational lift),
 * cyclic → target attitude tracked by a PD torque, pedals → yaw rate, drag tuned to the top speed, an arcade push along
 * the stick. Assist (default): hover hold (altitude + drift cancel), landing flare. Damage per part (HP table):
 * tail rotor / boom → spin-out, engine → autorotation, main rotor → shed blades, cabin → explosion. Blade strike: rays
 * from each hub across the disc every step. Crash: hard touchdown / impact → explosion + debris + burning wreck.
 */

export interface HeliInput {
  /** −1..1: + = right (bank right), + = forward (nose down) */
  cyclicX: number;
  cyclicY: number;
  /** 0..1 collective up / down (assist: climb / descend rate) */
  up: number;
  down: number;
  /** −1..1 pedals, + = nose right */
  yaw: number;
  /** dash request (consumed by the next fixed step) */
  dash: boolean;
  /** raw collective lever 0..1 (agent `collective v s`), −1 = none */
  collective: number;
}

export type HeliPilot = 'player' | 'hover' | 'none';

/** Services a heli needs from its system (blades pool, fx, sound…). */
export interface HeliHost {
  readonly ctx: GameContext;
  onShed(h: Heli, at: THREE.Vector3 | null): void;
  onCrash(h: Heli): void;
  onPartLost(h: Heli, part: HeliPart): void;
}

const DEG = Math.PI / 180;
const _t = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _up = new THREE.Vector3();
const _fw = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _qd = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _imp = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _gt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _gv: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _ga: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _gr: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };
const RO = { x: 0, y: 0, z: 0 };
const RD = { x: 0, y: -1, z: 0 };
let RAY: RAPIER_T.Ray | null = null;
const ray = (): RAPIER_T.Ray => (RAY ??= new RAPIER.Ray(RO, RD));
/** rotor strike rays: anything solid but people / debris / sensors */
const STRIKE_GROUPS = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.PLANE | G.PLAYER);
const GROUND_GROUPS = groups(G.ALL, G.WORLD | G.PARKED | G.PLANE);
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const wrap = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

export class Heli {
  private static nextId = 1;
  readonly id = Heli.nextId++;
  readonly spec: HeliSpec;
  readonly visual: HeliVisual;
  body: RAPIER_T.RigidBody | null = null;
  readonly colliders: number[] = [];
  private readonly colliderPart = new Map<number, number>();
  private readonly interp = new BodyInterpolator();
  readonly input: HeliInput = { cyclicX: 0, cyclicY: 0, up: 0, down: 0, yaw: 0, dash: false, collective: -1 };
  pilot: HeliPilot = 'none';
  /** assist on (player setting); pilotless helis always assist */
  assist = true;
  // ── flight state ──
  rpm = 0;
  c = 0;
  holdAlt = 0;
  holdT = 10;
  dashT = 0;
  dashCool = 0;
  spinT = -1;
  engineOn = true;
  mainAngle = 0;
  tailAngle = 0;
  agl = 99;
  grounded = false;
  onWater = false;
  surfaceY = 0;
  private groundStep = 0;
  /** last fixed-step state (LOCAL) */
  readonly pos = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  readonly quat = new THREE.Quaternion();
  private readonly vPrev = new THREE.Vector3();
  heading = 0;
  speed = 0;
  /** body yaw rate (rad/s, about +Y) of the last step */
  yawRate = 0;
  // ── damage ──
  readonly hp = new Float32Array(PART_NAMES.length);
  readonly hpMax = new Float32Array(PART_NAMES.length);
  lostBlades = false;
  lostTail = false;
  lostBoom = false;
  crashed = false;
  crashT = 0;
  /** game seconds the wreck has burned */
  wreckT = 0;
  dmg: DestructibleHandle | null = null;
  trail: TrailHandle | null = null;
  fire: FireHandle | null = null;
  /** turret / searchlight / camera ball aim (rad, root frame) */
  aimYaw = 0;
  aimPitch = -0.3;
  rampTarget = 0;
  rampK = 0;
  lights = true;
  /** time since creation (s) */
  age = 0;
  /** parked on a helipad (not counted in the pilotless cap) */
  pad = false;
  /** last part hit (agent log) */
  lastHit = '';
  /** blade strike gate (≥ 1 step after spawn) */
  private strikeArmed = 0;
  disposed = false;

  constructor(private host: HeliHost, readonly type: HeliTypeId, pos: THREE.Vector3, yaw: number, vel: THREE.Vector3, opts: { pilot: HeliPilot; airborne: boolean }) {
    this.spec = HELI_SPECS[type];
    this.visual = new HeliVisual(type);
    const S = this.spec;
    this.hpMax[PART.mainRotor] = S.hp.mainRotor;
    this.hpMax[PART.tailRotor] = S.hp.tailRotor;
    this.hpMax[PART.tailBoom] = S.hp.tailBoom;
    this.hpMax[PART.cabin] = S.hp.cabin;
    this.hpMax[PART.engine] = S.hp.engine;
    this.hpMax[PART.stubL] = S.hp.stub;
    this.hpMax[PART.stubR] = S.hp.stub;
    this.hpMax[PART.gear] = 1e9;
    this.hpMax[PART.ramp] = 1e9;
    this.hpMax[PART.turret] = 1e9;
    this.hp.set(this.hpMax);
    this.pilot = opts.pilot;
    this.rpm = opts.airborne ? 1 : opts.pilot === 'none' ? 0 : 0.15;
    this.c = opts.airborne ? 0.5 : 0;
    this.build(pos, yaw, vel);
    this.holdAlt = pos.y;
    this.holdT = 10;
    this.host.ctx.engine.scene.add(this.visual.root);
    this.registerDamage();
  }

  get model() {
    return this.visual.model;
  }

  private build(pos: THREE.Vector3, yaw: number, vel: THREE.Vector3): void {
    const ctx = this.host.ctx;
    const world = ctx.physics.world;
    const M = this.model;
    _q.setFromAxisAngle(_up.set(0, 1, 0), yaw);
    const I = M.inertia;
    const desc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(pos.x, pos.y, pos.z)
      .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
      .setLinvel(vel.x, vel.y, vel.z)
      .setCanSleep(false)
      .setCcdEnabled(true)
      .setLinearDamping(0.02)
      .setAngularDamping(0.4)
      .setAdditionalMassProperties(this.spec.mass, { x: 0, y: 0, z: 0 }, { x: I.x, y: I.y, z: I.z }, { x: 0, y: 0, z: 0, w: 1 });
    const body = world.createRigidBody(desc);
    this.body = body;
    for (const c of M.colliders) {
      const cd = RAPIER.ColliderDesc.cuboid(c.h.x, c.h.y, c.h.z)
        .setTranslation(c.c.x, c.c.y, c.c.z)
        .setDensity(0)
        .setFriction(c.friction ?? 0.5)
        .setRestitution(0.05)
        .setCollisionGroups(this.groups());
      const col = world.createCollider(cd, body);
      ctx.physics.tag(col, { kind: 'misc', material: 'metal', data: { heli: this.id, part: PART_NAMES[c.part] } });
      this.colliders.push(col.handle);
      this.colliderPart.set(col.handle, c.part);
    }
    this.interp.reset(body);
    this.pos.copy(pos);
    this.vel.copy(vel);
    this.quat.copy(_q);
    this.heading = yaw;
    this.visual.root.position.copy(pos);
    this.visual.root.quaternion.copy(_q);
  }

  private groups(): number {
    return this.pilot === 'player' ? groups(G.PLAYER, G.ALL) : groups(G.PLANE, G.ALL);
  }

  /** Re-tag membership when the pilot changes (player ↔ pilotless). */
  setPilot(p: HeliPilot): void {
    this.pilot = p;
    if (p !== 'none') this.freeze(false);
    const w = this.host.ctx.physics.world;
    const g = this.groups();
    for (const h of this.colliders) w.getCollider(h)?.setCollisionGroups(g);
    if (p !== 'none') this.holdT = 10;
  }

  // ─────────────────────────────── D01 ───────────────────────────────

  private registerDamage(): void {
    const d = this.host.ctx.damage;
    if (!d) return;
    const M = this.model;
    const half = new THREE.Vector3(M.halfW, (M.topY - M.bottomY) / 2, (M.noseZ - M.tailZ) / 2);
    this.dmg = d.register({
      kind: 'vehicle', material: 'metal', center: this.pos, half, yaw: this.heading, hp: Infinity, colliders: this.colliders,
      owner: this, height: M.topY - M.bottomY, resist: { bullet: 1, explosion: 1 },
      onHit: (_h, hit) => this.onHit(hit),
    });
  }

  private onHit(hit: DamageHit): void {
    if (this.disposed) return;
    let part: number = PART.cabin;
    const col = hit.input.collider;
    if (col !== undefined && this.colliderPart.has(col)) part = this.colliderPart.get(col)!;
    else part = this.partNear(hit.point);
    const k = hit.input.kind;
    let amt = hit.amount;
    if (k === 'explosion' && hit.input.sourceRef === this) return;
    // blasts spread: the rotor and tail are fragile, the cabin takes the rest
    if (k === 'explosion' || k === 'electric' || k === 'beam') {
      this.damage(part, amt * 0.7, hit.input.source ?? k);
      if (part !== PART.mainRotor) this.damage(PART.mainRotor, amt * 0.25, hit.input.source ?? k);
      if (part !== PART.tailRotor && hit.falloff > 0.4) this.damage(PART.tailRotor, amt * 0.2, hit.input.source ?? k);
      return;
    }
    if (k === 'impact' && amt > 40) amt *= 0.6; // our own scrapes are handled by the crash rule
    this.damage(part, amt, hit.input.source ?? k);
  }

  /** The collider box nearest a LOCAL world point → its part. */
  private partNear(p: THREE.Vector3): number {
    _qi.copy(this.quat).invert();
    _a.copy(p).sub(this.pos).applyQuaternion(_qi);
    let best: number = PART.cabin;
    let bd = Infinity;
    for (const c of this.model.colliders) {
      const dx = Math.max(0, Math.abs(_a.x - c.c.x) - c.h.x);
      const dy = Math.max(0, Math.abs(_a.y - c.c.y) - c.h.y);
      const dz = Math.max(0, Math.abs(_a.z - c.c.z) - c.h.z);
      const d = dx * dx + dy * dy + dz * dz;
      if (d < bd) {
        bd = d;
        best = c.part;
      }
    }
    // the rotor disc itself (above the hub plane)
    const r0 = this.model.rotors[0];
    if (_a.y > r0.hub.y - 0.3 && len2(_a.x - r0.hub.x, _a.z - r0.hub.z) < r0.r) best = PART.mainRotor;
    return best;
  }

  /** Damage a part (HP). Thresholds trigger the part's failure. */
  damage(part: number, amount: number, source = ''): void {
    if (this.disposed || !(amount > 0)) return;
    const max = this.hpMax[part];
    if (!(max > 0) || max >= 1e8) return;
    const before = this.hp[part];
    if (before <= 0) {
      if (part === PART.cabin && !this.crashed) this.explode();
      return;
    }
    const now = Math.max(0, before - amount);
    this.hp[part] = now;
    this.lastHit = `${PART_NAMES[part]} −${Math.round(amount)} (${source})`;
    this.visual.setChar(part, Math.max(this.visual.charOf(part), (1 - now / max) * 0.85));
    if (now > 0) {
      // smoke once the airframe is half gone
      if (!this.trail && (part === PART.engine || part === PART.cabin) && now < max * 0.5) this.startTrail(0.2, 0.7);
      return;
    }
    const name = PART_NAMES[part];
    switch (part) {
      case PART.mainRotor:
        this.shed(null);
        break;
      case PART.tailRotor:
        this.loseTail(false);
        break;
      case PART.tailBoom:
        this.loseTail(true);
        break;
      case PART.engine:
        this.killEngine();
        break;
      case PART.cabin:
        this.explode();
        break;
      default:
        this.host.onPartLost(this, name);
    }
  }

  repairAll(): void {
    this.hp.set(this.hpMax);
    this.lostBlades = this.lostTail = this.lostBoom = false;
    this.engineOn = true;
    this.spinT = -1;
    this.visual.restore();
    this.trail?.stop();
    this.trail = null;
  }

  // ─────────────────────────────── failures ───────────────────────────────

  /** Blades shear off (strike or rotor HP): they fly, lift is gone. */
  shed(at: THREE.Vector3 | null): void {
    if (this.lostBlades || this.disposed) return;
    this.lostBlades = true;
    this.hp[PART.mainRotor] = 0;
    this.visual.setLost(true, this.lostTail, this.lostBoom);
    this.host.onShed(this, at);
    this.host.ctx.events.emit('heli.bladeStrike', { id: this.id, type: this.type, position: at ?? this.pos, player: this.pilot === 'player' });
    this.host.onPartLost(this, 'mainRotor');
  }

  /** Tail rotor (or the whole boom) gone: the spin-out starts. */
  loseTail(boom: boolean): void {
    if (this.disposed) return;
    const first = !this.lostTail && !this.lostBoom;
    if (boom) {
      if (this.lostBoom) return;
      this.lostBoom = true;
      this.hp[PART.tailBoom] = 0;
      this.dropBoom();
      this.host.onPartLost(this, 'tailBoom');
    } else {
      if (this.lostTail) return;
      this.host.onPartLost(this, 'tailRotor');
    }
    this.lostTail = true;
    this.hp[PART.tailRotor] = 0;
    this.visual.setLost(this.lostBlades, true, this.lostBoom);
    if (first) {
      this.spinT = 0;
      this.startTrail(0.6, 1);
      this.host.ctx.events.emit('heli.spinOut', { id: this.id, type: this.type, player: this.pilot === 'player' });
    }
  }

  killEngine(): void {
    if (!this.engineOn) return;
    this.engineOn = false;
    this.hp[PART.engine] = 0;
    this.startTrail(0.35, 1);
    this.host.onPartLost(this, 'engine');
  }

  private startTrail(fire: number, smoke: number): void {
    const fx = this.host.ctx.fx;
    const M = this.model;
    if (this.trail) {
      this.trail.setIntensity(Math.max(fire, 0.3), smoke, Math.max(1, M.halfW * 0.8));
      return;
    }
    if (!fx.attachTrail) return;
    // engine deck (Atlas: the aft pylon)
    _a.set(0, M.topY - 0.9, M.type === 'atlas' ? -5.5 : -1.2);
    this.trail = fx.attachTrail(this.visual.root, _a.clone(), { fire, smoke, size: M.type === 'atlas' ? 2 : M.type === 'mantis' ? 1.3 : 0.9 });
  }

  /** The aft boom section flies off as a debris piece. */
  private dropBoom(): void {
    const ctx = this.host.ctx;
    const cut = this.model.boomCut;
    const deb = ctx.damage?.debris;
    if (!cut || !deb) return;
    _a.copy(cut.c).applyQuaternion(this.quat).add(this.pos);
    _b.copy(this.vel).multiplyScalar(0.8);
    _b.y += 3;
    deb.spawn({
      position: _a.clone(), quaternion: this.quat.clone(), half: cut.h.clone(), shape: 'box', look: 'paint', color: soot(this.model.paint, 0.3),
      velocity: _b.clone(), angular: new THREE.Vector3((Math.random() - 0.5) * 4, (Math.random() - 0.5) * 6, (Math.random() - 0.5) * 4),
      mass: this.spec.mass * 0.08, life: HELI_CFG.bladeLifeS, hot: 0.4, collide: 'full', settle: 'fade',
    });
    ctx.fx.sparks(_a, _up.set(0, 1, 0), 1.2);
    ctx.fx.explosionEx?.({ position: _a, velocity: this.vel, radius: 3, kind: 'secondary' });
  }

  /** Crash: explosion, debris, the cabin burns. */
  explode(): void {
    if (this.crashed || this.disposed) return;
    const ctx = this.host.ctx;
    this.crashed = true;
    this.crashT = 0;
    this.wreckT = 0;
    this.engineOn = false;
    this.hp[PART.cabin] = 0;
    const p = this.pos;
    const R = this.spec.blastR;
    const water = this.onWater && this.agl < 3;
    if (ctx.fx.blast) {
      ctx.fx.blast({ position: p.clone(), velocity: this.vel.clone(), radius: R, fireball: R * 0.55, tier: R >= 18 ? 'huge' : 'medium', source: 'heli.crash', sourceRef: this });
    } else {
      ctx.fx.explosionEx?.({ position: p, velocity: this.vel, radius: R * 0.55, kind: 'engine', nearSurface: this.agl < 30 ? (water ? 'water' : 'ground') : null, light: true });
      ctx.damage?.apply({ position: p.clone(), radius: R, impulse: 18, kind: 'explosion', source: 'heli.crash', sourceRef: this, legacyEvent: true });
    }
    if (water) ctx.fx.splash?.({ position: p, velocity: this.vel, size: R * 0.6 });
    // the airframe comes apart: rotor gone, boom gone, everything sooted
    if (!this.lostBlades) {
      this.lostBlades = true;
      this.host.onShed(this, null);
    }
    if (!this.lostBoom && this.model.boomCut) {
      this.lostBoom = true;
      this.dropBoom();
    }
    this.lostTail = true;
    this.visual.setLost(true, true, this.lostBoom);
    for (let i = 0; i < PART_NAMES.length; i++) this.visual.setChar(i, 1);
    this.debris();
    this.trail?.stop();
    this.trail = null;
    const M = this.model;
    this.fire = ctx.fx.attachFire(this.visual.root, new THREE.Vector3(0, 0.2, (M.noseZ + M.tailZ) * 0.25), M.type === 'atlas' ? 2.4 : M.type === 'mantis' ? 1.6 : 1.1);
    const body = this.body;
    if (body) {
      body.setLinearDamping(0.25);
      body.setAngularDamping(1.2);
      body.setLinvel({ x: this.vel.x * 0.5, y: Math.max(this.vel.y * 0.3, 2), z: this.vel.z * 0.5 }, true);
    }
    this.host.onCrash(this);
    ctx.events.emit('heli.crash', { id: this.id, type: this.type, position: p, player: this.pilot === 'player' });
  }

  /** 4–6 hot pieces from D01's debris pool (they leave in ≤ bladeLifeS). */
  private debris(): void {
    const deb = this.host.ctx.damage?.debris;
    if (!deb) return;
    const M = this.model;
    const n = M.type === 'atlas' ? 6 : M.type === 'mantis' ? 5 : 4;
    const L = (M.noseZ - M.tailZ) * 0.5;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + Math.random() * 0.5;
      _a.set(Math.cos(a) * M.halfW * 0.6, M.topY * 0.4, Math.sin(a) * L * 0.4).applyQuaternion(this.quat).add(this.pos);
      const sp = 8 + Math.random() * 8;
      const vx = this.vel.x * 0.5 + Math.cos(a) * sp;
      const vz = this.vel.z * 0.5 + Math.sin(a) * sp;
      const s = (0.35 + Math.random() * 0.5) * (M.type === 'atlas' ? 1.6 : M.type === 'mantis' ? 1.1 : 0.8);
      deb.spawn({
        position: _a.clone(), half: new THREE.Vector3(s, s * 0.45, s * 1.3), shape: i % 3 === 2 ? 'slab' : 'box',
        look: i % 2 ? 'metal' : 'paint', color: soot(M.paint, 0.25 + Math.random() * 0.5),
        velocity: new THREE.Vector3(vx, Math.max(0, this.vel.y) * 0.3 + 6 + Math.random() * 8, vz),
        angular: new THREE.Vector3((Math.random() - 0.5) * 10, (Math.random() - 0.5) * 10, (Math.random() - 0.5) * 10),
        mass: 80 + s * 120, life: HELI_CFG.bladeLifeS, hot: 0.9, collide: 'full', settle: 'fade',
      });
    }
  }

  // ─────────────────────────────── simulation ───────────────────────────────

  /** Fixed step BEFORE physics. */
  fixed(dt: number): void {
    const body = this.body;
    if (!body || this.disposed) return;
    const ctx = this.host.ctx;
    const cfg = HELI_CFG;
    const S = this.spec;
    const M = this.model;
    const t = body.translation(_gt);
    const lv = body.linvel(_gv);
    const r = body.rotation(_gr);
    const av = body.angvel(_ga);
    this.pos.set(t.x, t.y, t.z);
    this.vel.set(lv.x, lv.y, lv.z);
    this.vPrev.copy(this.vel);
    const q = this.quat.set(r.x, r.y, r.z, r.w);
    _up.set(0, 1, 0).applyQuaternion(q);
    _fw.set(0, 0, 1).applyQuaternion(q);
    if (Math.abs(_fw.y) < 0.97) this.heading = Math.atan2(_fw.x, _fw.z);
    const yaw = this.heading;
    const sy = Math.sin(yaw);
    const cy = Math.cos(yaw);
    // heading frame: forward (sy, 0, cy), right (−cy, 0, sy)
    const vF = lv.x * sy + lv.z * cy;
    const vR = -lv.x * cy + lv.z * sy;
    const vH = len2(lv.x, lv.z);
    this.speed = len3(lv.x, lv.y, lv.z);
    this.yawRate = av.y;
    this.age += dt;
    // ── ground under the skids (a ray every 2nd step: roofs, decks; water level) ──
    if (this.groundStep-- <= 0) {
      this.groundStep = 1;
      this.probeGround();
    }
    this.agl = t.y + M.bottomY * Math.max(0.3, _up.y) - this.surfaceY;
    this.grounded = this.agl < 0.4 && lv.y > -3;
    const g = Math.abs(CONFIG.physics.gravity);
    const m = S.mass;
    // ── rotor rpm ──
    if (this.lostBlades) this.rpm = Math.max(0, this.rpm - dt * 2);
    else if (this.engineOn) {
      const want = this.pilot === 'none' || this.crashed ? 0 : 1;
      this.rpm += clamp(want - this.rpm, -dt / 9, dt / Math.max(0.2, cfg.spoolS));
    } else {
      // autorotation: air flowing up through the disc keeps it turning; collective drains it
      const vUp = lv.x * _up.x + lv.y * _up.y + lv.z * _up.z;
      this.rpm += (-this.rpm * (0.25 + this.c)) / Math.max(0.5, cfg.engineOutTau) * dt + cfg.autorotK * Math.max(0, -vUp) * (1 - 0.6 * this.c) * dt;
      this.rpm = clamp(this.rpm, 0, 1.08);
    }
    const rpm = this.rpm;
    const hz = S.rotorHz * rpm;
    this.mainAngle = (this.mainAngle + hz * Math.PI * 2 * dt) % (Math.PI * 2 * 64);
    if (!this.lostTail) this.tailAngle = (this.tailAngle + hz * 4.6 * Math.PI * 2 * dt) % (Math.PI * 2 * 64);
    if (this.crashed) {
      this.crashT += dt;
      return;
    }
    // ── inputs ──
    const I = this.input;
    const spin = this.spinT >= 0;
    if (spin) this.spinT += dt;
    const ctl = spin ? cfg.spinControl : 1;
    const assist = this.assist || this.pilot !== 'player';
    let cx = clamp(I.cyclicX, -1, 1) * ctl;
    let cyc = clamp(I.cyclicY, -1, 1) * ctl;
    const yawIn = clamp(I.yaw, -1, 1);
    // dash
    if (I.dash) {
      I.dash = false;
      if (this.dashCool <= 0 && !this.grounded && rpm > 0.6 && !spin) {
        this.dashT = cfg.dashS;
        this.dashCool = cfg.dashS + cfg.dashCooldownS;
      }
    }
    if (this.dashCool > 0) this.dashCool -= dt;
    const dashing = this.dashT > 0;
    if (dashing) this.dashT -= dt;
    const vTop = S.topKmh / 3.6;
    const vDash = S.dashKmh / 3.6;
    const maxP = S.maxPitchDeg * DEG;
    const maxR = S.maxRollDeg * DEG;
    // ── target attitude ──
    let pitchT = cyc * maxP;
    let rollT = cx * maxR;
    const centred = Math.abs(cx) < 0.05 && Math.abs(cyc) < 0.05;
    if (assist && centred && !this.grounded) {
      const kF = Math.abs(vF) < cfg.driftSlow ? cfg.driftKSlow : cfg.driftK;
      const kR = Math.abs(vR) < cfg.driftSlow ? cfg.driftKSlow : cfg.driftK;
      pitchT = clamp(-vF * kF, -maxP * 0.7, maxP * 0.7);
      rollT = clamp(-vR * kR, -maxR * 0.7, maxR * 0.7);
    }
    if (dashing) {
      pitchT = Math.atan(Math.tan(maxP) * (vDash / vTop) * (vDash / vTop));
      cyc = 1;
      cx *= 0.5;
    }
    if (spin) {
      // the whirl wobbles the disc
      pitchT += Math.sin(this.spinT * 7.3) * 0.12;
      rollT += Math.cos(this.spinT * 5.1) * 0.14;
    }
    if (this.grounded && !(I.up > 0.05)) {
      pitchT *= 0.2;
      rollT *= 0.2;
    }
    // ── yaw command (rad/s about +Y; + = nose left) ──
    const yawRate = S.yawRateDeg * DEG;
    let yawCmd = -yawIn * yawRate * ctl;
    let yawGain = cfg.yawGain;
    if (Math.abs(yawIn) < 0.05 && !this.grounded && vH > cfg.yawFollowSpeed && vF > 0.3 * vH) {
      const d = wrap(Math.atan2(lv.x, lv.z) - yaw);
      const k = clamp((vH - cfg.yawFollowSpeed) / 7, 0, 1);
      yawCmd = clamp(d * cfg.yawFollowGain, -yawRate, yawRate) * k;
    }
    if (spin) {
      const ramp = clamp(this.spinT / Math.max(0.1, cfg.spinRampS), 0, 1);
      yawCmd = -this.model.rotors[0].dir * cfg.spinRate * ramp * Math.max(0.35, rpm) + yawCmd * 0.3;
      yawGain *= 2;
    }
    // ── lift (collective) ──
    const D = S.rotorD;
    const ge = cfg.groundEffect * clamp(1 - Math.max(0, this.agl) / D, 0, 1);
    const tl = cfg.translationalLift * clamp((vH - 10) / 5, 0, 1) * clamp((45 - vH) / 10, 0, 1);
    const liftMul = this.lostBlades ? 0 : rpm * (1 + ge + tl);
    if (I.collective >= 0) {
      this.c = clamp(I.collective, 0, 1);
      this.holdT = 0;
      this.holdAlt = t.y;
    } else if (assist) {
      const climbIn = clamp(I.up, 0, 1) - clamp(I.down, 0, 1);
      let vzT: number;
      if (Math.abs(climbIn) > 0.05) {
        vzT = climbIn > 0 ? climbIn * S.climb : climbIn * S.descend;
        this.holdT = 0;
        this.holdAlt = t.y;
      } else {
        this.holdT += dt;
        if (this.holdT < cfg.holdDelayS) {
          vzT = 0;
          this.holdAlt = t.y;
        } else vzT = clamp((this.holdAlt - t.y) * cfg.altGain, -6, 6);
      }
      if (!this.engineOn && !this.lostBlades) {
        // autorotation assist: keep the disc loaded, flare near the ground
        vzT = this.agl > 18 ? -11 : -(1.2 + this.agl * 0.45);
        this.holdAlt = t.y;
      }
      // landing flare: sink slower near the ground
      vzT = Math.max(vzT, -(1.2 + Math.max(0, this.agl) * 0.55));
      const aNeed = g + cfg.vzGain * (vzT - lv.y);
      const T = (m * aNeed) / Math.max(0.4, _up.y);
      let cWant = (T / (m * g * Math.max(0.05, liftMul)) - cfg.liftBase) / cfg.liftGain;
      if (this.grounded && climbIn < 0.05) cWant = Math.min(cWant, 0.2);
      if (this.pilot === 'none') cWant = 0;
      this.c += clamp(cWant - this.c, -2.5 * dt, 2.5 * dt);
      this.c = clamp(this.c, 0, 1);
    } else {
      this.c = clamp(this.c + (clamp(I.up, 0, 1) - clamp(I.down, 0, 1)) * 0.8 * dt, 0, 1);
    }
    const lift = m * g * (cfg.liftBase + cfg.liftGain * this.c) * liftMul;
    // ── forces: lift + arcade push + drag ──
    let fx = _up.x * lift;
    let fy = _up.y * lift;
    let fz = _up.z * lift;
    if (liftMul > 0.2) {
      const fade = (v: number, top: number, s: number) => (s === 0 ? 0 : clamp(1 - (v * Math.sign(s)) / top, 0, 1));
      const k = liftMul * (spin ? 0.3 : 1);
      let aF = cfg.cyclicAccel * cyc * fade(vF, dashing ? vDash : vTop, cyc) * k;
      let aR = cfg.cyclicAccel * cx * fade(vR, vTop * 0.8, cx) * k;
      if (dashing) aF += cfg.dashAccel * fade(vF, vDash, 1) * k;
      if (assist && centred && !this.grounded && !dashing) {
        aF = clamp(-vF * 0.3, -cfg.cyclicAccel * 0.6, cfg.cyclicAccel * 0.6) * k;
        aR = clamp(-vR * 0.3, -cfg.cyclicAccel * 0.6, cfg.cyclicAccel * 0.6) * k;
      }
      fx += m * (aF * sy - aR * cy);
      fz += m * (aF * cy + aR * sy);
    }
    const kFw = (m * g * Math.tan(maxP)) / (vTop * vTop);
    const kSd = kFw * cfg.dragSide;
    const kV = (m * g) / (cfg.fallTerminal * cfg.fallTerminal);
    const dF = -kFw * vF * Math.abs(vF);
    const dR = -kSd * vR * Math.abs(vR);
    fx += dF * sy - dR * cy;
    fz += dF * cy + dR * sy;
    fy += -kV * lv.y * Math.abs(lv.y);
    _imp.x = fx * dt;
    _imp.y = fy * dt;
    _imp.z = fz * dt;
    body.applyImpulse(_imp, true);
    // ── torques: attitude PD + yaw rate ──
    _e.set(pitchT, yaw, rollT, 'YXZ');
    _qd.setFromEuler(_e);
    _qi.copy(q).invert();
    _qd.multiply(_qi); // world-frame rotation current → desired
    if (_qd.w < 0) _qd.set(-_qd.x, -_qd.y, -_qd.z, -_qd.w);
    const s = Math.sqrt(Math.max(0, 1 - _qd.w * _qd.w));
    const ang = 2 * Math.acos(clamp(_qd.w, -1, 1));
    if (s > 1e-6) _a.set(_qd.x / s, _qd.y / s, _qd.z / s).multiplyScalar(ang);
    else _a.set(0, 0, 0);
    const wn = cfg.attOmega * (liftMul > 0.3 ? 1 : 0.25) * (this.grounded && this.c < 0.35 ? 0.35 : 1);
    const kp = wn * wn;
    const kd = 2 * cfg.attZeta * wn;
    _a.set(kp * _a.x - kd * av.x, yawGain * (yawCmd - av.y) * (this.grounded && Math.abs(yawIn) < 0.05 ? 0.5 : 1), kp * _a.z - kd * av.z);
    if (this.lostBlades) _a.set(-0.3 * av.x, spin ? _a.y * 0.5 : -0.3 * av.y, -0.3 * av.z);
    const al = _a.length();
    if (al > 14) _a.multiplyScalar(14 / al);
    // τ = q · (I ⊙ (q⁻¹ · α))
    _a.applyQuaternion(_qi);
    const In = M.inertia;
    _a.set(_a.x * In.x, _a.y * In.y, _a.z * In.z).applyQuaternion(q);
    _imp.x = _a.x * dt;
    _imp.y = _a.y * dt;
    _imp.z = _a.z * dt;
    body.applyTorqueImpulse(_imp, true);
    // ── blade strike ──
    if (this.strikeArmed < 24) this.strikeArmed++;
    else if (!this.lostBlades && rpm > 0.05) this.strikeCheck();
    void ctx;
  }

  /** Surface under the heli: a WORLD ray (roofs, decks, ground), else the world query; water level on top. */
  private probeGround(): void {
    const ctx = this.host.ctx;
    const body = this.body;
    const p = this.pos;
    let gy = -Infinity;
    try {
      RO.x = p.x;
      RO.y = p.y;
      RO.z = p.z;
      RD.x = 0;
      RD.y = -1;
      RD.z = 0;
      const R = ray();
      R.origin = RO;
      R.dir = RD;
      const hit = ctx.physics.world.castRay(R, 400, true, undefined, GROUND_GROUPS, undefined, body ?? undefined);
      if (hit) gy = p.y - hit.timeOfImpact;
    } catch {
      /* no ray */
    }
    if (gy === -Infinity) {
      try {
        const g = ctx.world.groundHeightAt(p.x, p.z);
        gy = Number.isFinite(g) ? g : 0;
      } catch {
        gy = 0;
      }
    }
    let w: number | null = null;
    try {
      w = ctx.terrain?.waterAt?.(p.x, p.z) ?? null;
    } catch {
      w = null;
    }
    this.onWater = w !== null && w !== undefined && w > gy;
    this.surfaceY = this.onWater ? (w as number) : gy;
  }

  /** Rays from each hub across the disc: anything solid inside the disc with rpm > strikeRpm shears the blades. */
  private strikeCheck(): void {
    const ctx = this.host.ctx;
    const body = this.body;
    if (!body) return;
    const n = Math.max(2, Math.round(HELI_CFG.strikeRays));
    const R = ray();
    for (const rot of this.model.rotors) {
      _b.copy(rot.hub).applyQuaternion(this.quat).add(this.pos);
      const r0 = Math.min(0.7, rot.r * 0.08);
      for (let k = 0; k < n; k++) {
        const a = this.mainAngle * rot.dir + (k / n) * Math.PI * 2;
        _w.set(Math.sin(a), 0, Math.cos(a)).applyQuaternion(this.quat);
        RO.x = _b.x + _w.x * r0;
        RO.y = _b.y + _w.y * r0;
        RO.z = _b.z + _w.z * r0;
        RD.x = _w.x;
        RD.y = _w.y;
        RD.z = _w.z;
        R.origin = RO;
        R.dir = RD;
        let hit: RAPIER_T.RayColliderHit | null = null;
        try {
          hit = ctx.physics.world.castRay(R, rot.r - r0, true, undefined, STRIKE_GROUPS, undefined, body);
        } catch {
          hit = null;
        }
        if (!hit) continue;
        if (this.rpm < HELI_CFG.strikeRpm) continue;
        _t.set(RO.x + RD.x * hit.timeOfImpact, RO.y + RD.y * hit.timeOfImpact, RO.z + RD.z * hit.timeOfImpact);
        // the strike itself breaks what it hit
        ctx.damage?.apply({ position: _t.clone(), radius: 1.2, impulse: 14, kind: 'impact', source: 'heli.rotor', sourceRef: this, collider: hit.collider.handle });
        ctx.fx.sparks(_t, _a.copy(_w).negate(), 2);
        this.shed(_t.clone());
        return;
      }
    }
  }

  /** After physics: capture for interpolation, crash rules. */
  post(): void {
    const body = this.body;
    if (!body || this.disposed) return;
    this.interp.capture(body);
    if (this.crashed) return;
    const lv = body.linvel(_gv);
    const dvx = lv.x - this.vPrev.x;
    const dvy = lv.y - this.vPrev.y;
    const dvz = lv.z - this.vPrev.z;
    const dv = len3(dvx, dvy, dvz);
    const cfg = HELI_CFG;
    // spawned / teleported into something: let the solver push it out first
    if (this.age < 0.6) return;
    const speedBefore = this.vPrev.length();
    // impact: a sudden stop (any surface), a hard touchdown on the skids, a dunk
    if (dv > cfg.crashImpact || (dv > cfg.crashImpact * 0.55 && speedBefore > cfg.crashImpact)) {
      this.explode();
      return;
    }
    if (this.agl < 0.6 && this.vPrev.y < -cfg.crashTouchdown && dvy > 2.5 && !this.onWater) {
      this.explode();
      return;
    }
    if (this.onWater && this.agl < -0.4) this.explode();
  }

  /** Per frame: interpolated pose → visual. */
  frame(dt: number, alpha: number): void {
    if (this.disposed) return;
    const root = this.visual.root;
    this.interp.apply(root, alpha);
    const blur = this.lostBlades ? 0 : clamp((this.rpm - 0.45) / 0.3, 0, 1);
    const tailBlur = this.lostTail ? 0 : clamp((this.rpm - 0.35) / 0.3, 0, 1);
    // ramp
    const rk = this.rampTarget - this.rampK;
    if (Math.abs(rk) > 1e-3) {
      this.rampK += clamp(rk, -dt * 0.45, dt * 0.45);
      this.visual.setRamp(this.rampK);
    }
    this.visual.update(dt, this.mainAngle, this.tailAngle, blur, tailBlur, this.lights && !this.crashed);
    if (this.dmg && !this.dmg.dead) this.dmg.setPose(root.position, this.heading);
  }

  /** Teleport (LOCAL), keeping or setting the velocity. */
  place(pos: THREE.Vector3, yaw: number, vel: THREE.Vector3): void {
    const body = this.body;
    if (!body) return;
    _q.setFromAxisAngle(_up.set(0, 1, 0), yaw);
    _rv.x = pos.x;
    _rv.y = pos.y;
    _rv.z = pos.z;
    body.setTranslation(_rv, true);
    _rq.x = _q.x;
    _rq.y = _q.y;
    _rq.z = _q.z;
    _rq.w = _q.w;
    body.setRotation(_rq, true);
    _rv.x = vel.x;
    _rv.y = vel.y;
    _rv.z = vel.z;
    body.setLinvel(_rv, true);
    _rv.x = _rv.y = _rv.z = 0;
    body.setAngvel(_rv, true);
    this.interp.reset(body);
    this.pos.copy(pos);
    this.vel.copy(vel);
    this.quat.copy(_q);
    this.heading = yaw;
    this.holdAlt = pos.y;
    this.holdT = 10;
    this.groundStep = 0;
    this.age = 0;
    this.strikeArmed = 0;
  }

  /** Parked far from you: a Fixed body (the ground under it may not have colliders yet). */
  frozen = false;

  freeze(on: boolean): void {
    const body = this.body;
    if (!body || on === this.frozen) return;
    this.frozen = on;
    body.setBodyType(on ? RAPIER.RigidBodyType.Fixed : RAPIER.RigidBodyType.Dynamic, true);
    if (!on) {
      _rv.x = _rv.y = _rv.z = 0;
      body.setLinvel(_rv, true);
      body.setAngvel(_rv, true);
      this.age = 0;
    }
  }

  /** Is there a solid collider within `reach` m under the skids? (wake check for a frozen parked heli) */
  hasGroundCollider(reach = 4): boolean {
    const ctx = this.host.ctx;
    const p = this.pos;
    RO.x = p.x;
    RO.y = p.y;
    RO.z = p.z;
    RD.x = 0;
    RD.y = -1;
    RD.z = 0;
    const R = ray();
    R.origin = RO;
    R.dir = RD;
    try {
      const hit = ctx.physics.world.castRay(R, -this.model.bottomY + reach, true, undefined, GROUND_GROUPS, undefined, this.body ?? undefined);
      return !!hit;
    } catch {
      return false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const ctx = this.host.ctx;
    this.trail?.stop();
    this.trail = null;
    this.fire?.stop();
    this.fire = null;
    this.dmg?.unregister();
    this.dmg = null;
    ctx.physics.removeBody(this.body);
    this.body = null;
    this.colliders.length = 0;
    this.visual.dispose();
  }
}
