import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import type { PlaneFailures } from '../../plane/types';
import { CELL, RAMP } from '../../fx/textures';
import { fxKit, groundAt } from '../meteors/util';
import { SC } from './config';
import type { Supercell } from './Storm';

/**
 * T4-N01 · The hailstone ride. Whatever you control is lifted out of the inflow band (car: the T6 chassis lock; plane:
 * P01 `rideFrom`; anything else: `control.place` every step), spirals up the updraft three times through the cloud
 * (the screen goes grey-white, lightning inside, frost creeping in from the edges), stops at 11 km while a 9 m ball of
 * layered ice grows round it, pops out above the anvil into the sun, and falls back (grey again through the core, the
 * ground rushing up below the base) into a crater with a frost blast, a shockwave, shards and a cracked shell: the car
 * is set down with zero velocity and repaired. Skip (Enter / pad INTERACT / touch SKIP) = drop from the top at once.
 * Path points are ABSOLUTE (origin shifts are free); camera, lock and meshes are LOCAL, rewritten every step.
 */

export type RidePhase = 'idle' | 'climb' | 'top' | 'pop' | 'fall' | 'impact';

const SHELL_GEO = (() => {
  const g = new THREE.IcosahedronGeometry(1, 2);
  return g;
})();
const PIECE_GEO = new THREE.IcosahedronGeometry(1, 0);
const PIECES = 6;

const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _look = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);
const ZERO = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector3;
const _h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: false };

const rnd = (a: number, b: number): number => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);
const smooth = (x: number): number => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};

type LockCar = {
  lockTo?(l: { p: THREE.Vector3; q: THREE.Quaternion; v: THREE.Vector3; cycle: number } | null): void;
  invincible?(s: number): void;
  wreckCommand?(sub: string, rest: string[]): string | null;
  state?: { position: THREE.Vector3; quaternion: THREE.Quaternion };
};
type PlaneRide = {
  rideFrom?(f: (dt: number, out: { pos: THREE.Vector3; yaw: number; pitch: number; vel: THREE.Vector3 }) => boolean): boolean;
  failures?: PlaneFailures | null;
};

export class Ride {
  phase: RidePhase = 'idle';
  private t = 0;
  private who: 'car' | 'plane' | 'other' = 'car';
  /** ABSOLUTE start, ground there, spiral axis (live), fall start, impact point. */
  private sAx = 0;
  private sAz = 0;
  private gy = 0;
  private axX = 0;
  private axZ = 0;
  private fAx = 0;
  private fAz = 0;
  private fY = 0;
  private iAx = 0;
  private iAz = 0;
  private iGy = 0;
  private topY = 0;
  /** Current pose (LOCAL) + velocity. */
  readonly pos = new THREE.Vector3();
  private vel = new THREE.Vector3();
  private quat = new THREE.Quaternion();
  private spin = new THREE.Vector3();
  private lock = { p: new THREE.Vector3(), q: new THREE.Quaternion(), v: new THREE.Vector3(), cycle: 0 };
  private planeRiding = false;
  private planeOut = false;
  /** Plane release pose (LOCAL velocity, yaw, pitch) once the shell lets go of it in the air. */
  private relVel = new THREE.Vector3();
  private relYaw = 0;
  private relPitch = 0;
  /** Engine flame-out: the failures object WE installed (null = none / Mayday's own), relight clock (s, −1 = off). */
  private flameOut: PlaneFailures | null = null;
  private relightT = -1;
  private stallBangs = 0;
  private stallT = 0;
  /** The pop punched its hole (anvil + F17 clouds); the fall punched the F17 deck. */
  private holed = false;
  private deckHoled = false;
  /** Engine fx running (bangs / relight), engines relit so far. */
  private engOn = false;
  private relit = 0;
  private grow = 0;
  // visuals
  private ball: THREE.Mesh;
  private pieces: THREE.InstancedMesh;
  private pPos = new Float32Array(PIECES * 3);
  private pVel = new Float32Array(PIECES * 3);
  private pT = -1;
  private dom: HTMLDivElement | null = null;
  private veil: HTMLDivElement | null = null;
  private frost: HTMLDivElement | null = null;
  private flashEl: HTMLDivElement | null = null;
  private flashK = 0;
  private flashT = 0;
  private cloudK = 0;
  private frostK = 0;
  private slowT = 0;
  private camOn = false;
  private camOrbit = 0;
  private camHold = new THREE.Vector3();
  private skipQ = false;
  private override: CameraOverride;

  constructor(private readonly ctx: GameContext, private readonly sc: Supercell) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0xcdeeff, roughness: 0.06, metalness: 0.1, transparent: true, opacity: 0.42, flatShading: true, emissive: 0x0d2030, depthWrite: false,
    });
    // three nested shells: the layers of a hailstone
    const shells = [1, 0.86, 0.72].map((s, i) => {
      const g = SHELL_GEO.clone();
      g.scale(s, s * (1 - i * 0.03), s);
      g.rotateY(i * 0.7);
      return g;
    });
    this.ball = new THREE.Mesh(mergeAll(shells), mat);
    for (const g of shells) g.dispose();
    this.ball.renderOrder = 5;
    this.pieces = new THREE.InstancedMesh(PIECE_GEO, new THREE.MeshStandardMaterial({ color: 0xdff6ff, roughness: 0.1, metalness: 0.05, flatShading: true, emissive: 0x0b1820 }), PIECES);
    this.pieces.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (const m of [this.ball, this.pieces]) {
      m.frustumCulled = false;
      m.visible = false;
      m.userData.noOriginShift = true;
      m.userData.owner = 'supercell';
    }
    this.override = {
      owner: 'supercell',
      blendIn: 0.8,
      blendOut: 1.2,
      shake: true,
      cancellable: false,
      pose: (dt, out) => this.camPose(dt, out),
      onEnd: () => {
        this.camOn = false;
      },
    };
  }

  init(): void {
    this.ctx.engine.scene.add(this.ball, this.pieces);
  }

  warmList(): { material: THREE.Material; instanced?: true }[] {
    return [{ material: this.ball.material as THREE.Material }, { material: this.pieces.material as THREE.Material, instanced: true }];
  }

  get busy(): boolean {
    return this.phase !== 'idle';
  }

  /** Skip (Enter / pad INTERACT / touch). */
  skip(): void {
    if (this.busy) this.skipQ = true;
  }

  /** A short slow-mo dip (real seconds). */
  slowmo(seconds: number): void {
    this.slowT = Math.max(this.slowT, seconds);
    this.ctx.game.holdTimeScale('supercell', 0.25);
  }

  /** Before the lift: pulled sideways toward the updraft, dust whipping round you (k 0..1 of the buffet). */
  buffet(dt: number, k: number): void {
    const { ctx } = this;
    this.sc.updraft(_a);
    const h = ctx.control.handoff(_h);
    const dx = _a.x - h.position.x, dz = _a.z - h.position.z;
    const d = Math.sqrt(dx * dx + dz * dz) || 1;
    if (ctx.game.mode === 'car') {
      const ch = ctx.vehicle.chassis;
      if (ch) {
        const m = ch.mass();
        ch.applyImpulse({ x: (dx / d) * 6 * m * dt * k, y: 4 * m * dt * k, z: (dz / d) * 6 * m * dt * k }, true);
      }
    }
    ctx.cameraRig.shake(0.08 + 0.2 * k, 0.15);
    const kit = fxKit(ctx);
    if (!kit) return;
    const n = Math.ceil(40 * kit.q * dt);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, r = rnd(6, 40);
      const sp = kit.s.reset();
      sp.x = h.position.x + Math.sin(a) * r;
      sp.y = h.position.y - h.agl + rnd(0.5, 4);
      sp.z = h.position.z + Math.cos(a) * r;
      sp.vx = (dx / d) * 14 + Math.cos(a) * 8;
      sp.vy = rnd(4, 12);
      sp.vz = (dz / d) * 14 - Math.sin(a) * 8;
      sp.drag = 0.3;
      sp.life = rnd(1.2, 2.2);
      sp.size0 = rnd(2, 4);
      sp.size1 = rnd(8, 14);
      sp.cell = CELL.SMOKE_A;
      sp.ramp = RAMP.DUST;
      sp.tint(0.55, 0.5, 0.44, 0.6);
      sp.turb = 0.6;
      kit.main.emit(sp, kit.time);
    }
  }

  // ─────────────────────────────── start / end ───────────────────────────────
  start(): string {
    const { ctx } = this;
    if (this.busy) return 'error: already riding the updraft';
    this.relVel.set(0, 0, 0);
    this.relPitch = 0;
    if (ctx.game.state !== 'driving') return 'error: start driving first';
    const off = ctx.origin.offset;
    const h = ctx.control.handoff(_h);
    this.who = ctx.game.mode === 'car' && ctx.vehicle.chassis ? 'car' : ctx.game.mode === 'plane' && ctx.planes.active ? 'plane' : 'other';
    this.pos.copy(h.position);
    this.sAx = h.position.x + off.x;
    this.sAz = h.position.z + off.z;
    this.gy = groundAt(ctx, h.position.x, h.position.z);
    this.topY = this.gy + SC.rideTop;
    this.vel.set(0, 0, 0);
    this.quat.setFromEuler(_e.set(0, h.yaw, 0));
    this.spin.set(rnd(-0.6, 0.6), rnd(0.8, 1.6), rnd(-0.6, 0.6));
    this.t = 0;
    this.grow = 0;
    this.skipQ = false;
    this.planeOut = false;
    this.holed = false;
    this.deckHoled = false;
    this.phase = 'climb';
    if (this.who === 'car') {
      const v = ctx.vehicle as unknown as LockCar;
      v.invincible?.(SC.climbS + SC.iceS + SC.popS + SC.fallS + 6);
      this.lock.p.copy(this.pos);
      this.lock.q.copy(this.quat);
      this.lock.v.set(0, 0, 0);
      v.lockTo?.(this.lock);
    } else if (this.who === 'plane') {
      const P = ctx.planes as unknown as PlaneRide;
      this.planeRiding = !!P.rideFrom?.((dt, out) => this.planeFollow(dt, out));
      if (!this.planeRiding) this.who = 'other';
      else this.flameOutStart(P);
      ctx.events.emit('toast', { text: '✈️ Engines flame out in the ice: you are a hailstone now', ms: 2400 });
    }
    ctx.cameraRig.setOverride?.(this.override);
    this.camOn = true;
    this.camOrbit = Math.atan2(h.velocity.x, h.velocity.z) + Math.PI;
    this.buildDom();
    this.sc.sound.rideStart();
    ctx.events.emit('toast', { text: '🌪️ The updraft has you: up into the storm', ms: 2200 });
    return 'lifted into the updraft: up through the storm to 11 km, iced into a 9 m hailstone, then the fall (skip: Enter / SKIP)';
  }

  private release(): void {
    const { ctx } = this;
    if (this.who === 'car') {
      const v = ctx.vehicle as unknown as LockCar;
      v.lockTo?.(null);
      const ch = ctx.vehicle.chassis;
      if (ch) {
        _p.copy(this.pos);
        ch.setTranslation(_p, true);
        ch.setRotation(this.carUpright(), true);
        ch.setLinvel(ZERO, true);
        ch.setAngvel(ZERO, true);
      }
      try {
        v.wreckCommand?.('fix', []);
        this.sc.hail.fixLamps();
      } catch (err) {
        reportError('[supercell] repair after the ride failed', err);
      }
    } else if (this.who === 'plane') {
      this.relVel.set(0, 0, 0);
      this.relYaw = this.carUpright() && Number.isFinite(_v.x) ? Math.atan2(_v.x, _v.z) : 0;
      this.relPitch = 0;
      this.planeOut = true;
      this.relightStart();
    } else {
      this.place(0);
    }
  }

  private carUpright(): THREE.Quaternion {
    // keep the heading, lose the tumble
    _v.set(0, 0, 1).applyQuaternion(this.quat);
    const yaw = Math.atan2(_v.x, _v.z);
    return _q.setFromEuler(_e.set(0, Number.isFinite(yaw) ? yaw : 0, 0));
  }

  private finish(): void {
    this.phase = 'idle';
    this.ball.visible = false;
    if (this.camOn) this.ctx.cameraRig.setOverride?.(null, 1.4);
    this.camOn = false;
    this.cloudK = this.frostK = 0;
    this.setDom();
    this.sc.sound.rideEnd();
  }

  // ─────────────────────────────── the timeline (fixed step) ───────────────────────────────
  fixedUpdate(dt: number): void {
    if (this.phase === 'idle') return;
    try {
      this.step(dt);
    } catch (err) {
      reportError('[supercell] ride failed', err);
      this.abort();
    }
  }

  /** Let go now (reset / teleport / error): no impact. */
  abort(): void {
    if (this.who === 'car') (this.ctx.vehicle as unknown as LockCar).lockTo?.(null);
    this.relVel.copy(this.vel).clampLength(0, 120);
    _v.set(0, 0, 1).applyQuaternion(this.quat);
    this.relYaw = Number.isFinite(_v.x) ? Math.atan2(_v.x, _v.z) : 0;
    this.relPitch = 0;
    this.planeOut = true;
    if (this.who === 'plane') this.relightStart();
    this.finish();
  }

  private step(dt: number): void {
    const { ctx } = this;
    const off = ctx.origin.offset;
    this.t += dt;
    const px = this.pos.x, py = this.pos.y, pz = this.pos.z;
    if (this.skipQ) {
      this.skipQ = false;
      if (this.phase === 'climb' || this.phase === 'top' || this.phase === 'pop') {
        this.sc.updraft(_a);
        this.toFall(_a.x + off.x, _a.z + off.z, Math.max(this.topY, this.gy + SC.rideTop));
        this.grow = 1;
      } else if (this.phase === 'fall') this.t = SC.fallS;
    }
    if (this.phase === 'climb') {
      const u = clamp(this.t / SC.climbS, 0, 1);
      if (this.sc.active) {
        this.sc.updraft(_a);
        this.axX = _a.x + off.x;
        this.axZ = _a.z + off.z;
      } else if (this.t < dt * 1.5) {
        this.axX = this.sAx + 300;
        this.axZ = this.sAz;
      }
      const e = smooth(u);
      const ox = this.sAx - this.axX, oz = this.sAz - this.axZ;
      const r0 = Math.sqrt(ox * ox + oz * oz) || 1;
      const rad = Math.max(150 / r0, 1 - e);
      const th = e * Math.PI * 2 * 3;
      const c = Math.cos(th), s = Math.sin(th);
      const x = this.axX + (ox * c - oz * s) * rad - off.x;
      const z = this.axZ + (ox * s + oz * c) * rad - off.z;
      const y = this.gy + 1.5 + (this.topY - this.gy) * Math.pow(u, 2.1);
      this.pos.set(x, y, z);
      this.cloudK = smooth((y - this.gy - SC.base * 0.85) / 500);
      this.frostK = smooth((u - 0.45) / 0.5) * 0.7;
      if (u >= 1) {
        this.phase = 'top';
        this.t = 0;
        this.sc.sound.creak();
      }
    } else if (this.phase === 'top') {
      const u = clamp(this.t / SC.iceS, 0, 1);
      this.grow = smooth(u / 0.8);
      this.pos.y = this.topY + Math.sin(this.t * 2) * 6;
      this.cloudK = 1;
      this.frostK = 0.7 + 0.3 * u;
      if (Math.random() < dt * 1.2) this.flash();
      if (u >= 1) {
        this.phase = 'pop';
        this.t = 0;
        this.fY = this.pos.y;
      }
    } else if (this.phase === 'pop') {
      const u = clamp(this.t / SC.popS, 0, 1);
      const anvilTop = this.sc.active ? this.sc.groundY + this.sc.cfg().top + 900 : this.topY + 1500;
      this.pos.y = this.fY + (Math.max(anvilTop, this.fY + 1200) - this.fY) * smooth(u);
      this.cloudK = 1 - smooth((u - 0.4) / 0.4);
      this.frostK = 1 - u * 0.4;
      if (!this.holed && u >= 0.42) this.punchOut();
      if (u >= 1) this.toFall(this.pos.x + off.x, this.pos.z + off.z, this.pos.y);
    } else if (this.phase === 'fall') {
      const T = SC.fallS;
      const tail = 2.4;
      const u = clamp(this.t / T, 0, 1);
      const h1 = this.iGy + 1300;
      let y: number;
      if (this.t < T - tail) {
        const a = this.t / (T - tail);
        y = this.fY - (this.fY - h1) * (a * a * (0.4 + 0.6 * a));
      } else {
        const b = (this.t - (T - tail)) / tail;
        y = h1 - (h1 - this.iGy - SC.ball / 2) * b;
      }
      const e = smooth(u);
      const x = this.fAx + (this.iAx - this.fAx) * e - off.x;
      const z = this.fAz + (this.iAz - this.fAz) * e - off.z;
      this.pos.set(x, y, z);
      const ag = y - this.iGy;
      if (!this.deckHoled && ag < SC.base + 200) this.punchDeck();
      if (this.who === 'plane' && !this.planeOut && this.t > 1 && ag < SC.planeDropAgl && ag > 300) {
        this.planeDrop();
        return;
      }
      this.cloudK = ag > SC.base && ag < (this.sc.active ? this.sc.cfg().top : 12000) * 0.92 ? 0.85 : Math.max(0, this.cloudK - dt * 2);
      this.frostK = 0.55;
      if (this.cloudK > 0.5 && Math.random() < dt * 1.5) this.flash();
      if (u >= 1) this.impact();
    } else if (this.phase === 'impact') {
      this.cloudK = 0;
      this.frostK = Math.max(0, this.frostK - dt * 0.5);
      if (this.t > 3) this.finish();
    }
    // velocity (for the lock / interpolation / plane) + tumble
    if (dt > 0 && this.phase !== 'impact') {
      this.vel.set((this.pos.x - px) / dt, (this.pos.y - py) / dt, (this.pos.z - pz) / dt);
      if (this.vel.lengthSq() > 1500 * 1500) this.vel.setLength(1500);
      const k = this.phase === 'climb' ? 0.6 + this.t * 0.08 : this.phase === 'fall' ? 1.2 : 0.4;
      _e.set(this.spin.x * k * dt, this.spin.y * k * dt, this.spin.z * k * dt);
      this.quat.multiply(_q.setFromEuler(_e)).normalize();
    }
    if (this.phase === 'impact') return;
    if (this.who === 'car') {
      this.lock.p.copy(this.pos);
      this.lock.q.copy(this.quat);
      this.lock.v.copy(this.vel);
    } else if (this.who === 'other') this.place(1);
  }

  private toFall(ax: number, az: number, y: number): void {
    this.phase = 'fall';
    this.t = 0;
    this.fAx = ax;
    this.fAz = az;
    this.fY = y;
    // it comes down near where you were lifted (the ground there is streamed and solid)
    const hx = this.sc.active ? this.sc.hx : 0, hz = this.sc.active ? this.sc.hz : 1;
    this.iAx = this.sAx + hx * 250;
    this.iAz = this.sAz + hz * 250;
    const off = this.ctx.origin.offset;
    this.iGy = groundAt(this.ctx, this.iAx - off.x, this.iAz - off.z);
    this.grow = 1;
    this.ctx.events.emit('toast', { text: '🧊 The biggest hailstone ever recorded: 9 m of ice, falling 11 km', ms: 2600 });
    this.sc.sound.fallStart();
  }

  private impact(): void {
    const { ctx } = this;
    const off = ctx.origin.offset;
    this.phase = 'impact';
    this.t = 0;
    const R = SC.ball / 2;
    _p.set(this.iAx - off.x, this.iGy + 0.5, this.iAz - off.z);
    this.camHold.copy(_p);
    try {
      ctx.fx.blast?.({ position: _p, tier: 'huge', style: 'crystal', radius: 34, fireball: 14, source: 'supercell.hailstone', velocity: new THREE.Vector3(0, -20, 0) });
      ctx.damage?.apply({ position: _p, radius: 30, impulse: 40, kind: 'crush', damage: 2400, source: 'supercell.hailstone' });
      ctx.features.shockwave?.spawn({ position: _p, tier: 'huge', strength: 0.8, inner: 30, source: 'supercell.hailstone' });
      ctx.craters?.add({ position: _p, radius: SC.crater, kind: 'crater', source: 'supercell.hailstone', rim: 2.2 });
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        _a.set(_p.x + Math.sin(a) * 6, _p.y + 2, _p.z + Math.cos(a) * 6);
        ctx.glass?.shardBurst(_a, 6, 0xd8f2ff, _v.set(Math.sin(a) * 18, 14, Math.cos(a) * 18));
      }
      const kit = fxKit(ctx);
      if (kit) {
        const n = Math.round(260 * kit.q);
        for (let i = 0; i < n; i++) {
          const a = Math.random() * Math.PI * 2, sp0 = rnd(8, 45);
          const sp = kit.s.reset();
          sp.x = _p.x + Math.sin(a) * rnd(2, 8);
          sp.y = _p.y + rnd(0.5, 4);
          sp.z = _p.z + Math.cos(a) * rnd(2, 8);
          sp.vx = Math.sin(a) * sp0;
          sp.vy = rnd(6, 30);
          sp.vz = Math.cos(a) * sp0;
          sp.ay = -9.8;
          sp.drag = 0.05;
          sp.life = rnd(1.5, 3.2);
          sp.size0 = rnd(0.25, 0.6);
          sp.size1 = 0.15;
          sp.rot = Math.random() * 6.28;
          sp.spin = rnd(-6, 6);
          sp.cell = CELL.WISP;
          sp.ramp = RAMP.VAPOR;
          sp.tint(0.88, 0.96, 1, 0.95);
          sp.floor = this.iGy;
          kit.main.emit(sp, kit.time);
        }
      }
    } catch (err) {
      reportError('[supercell] hailstone impact failed', err);
    }
    // the shell cracks: 6 pieces fly, the car sits in the crater, running
    this.ball.visible = false;
    for (let i = 0; i < PIECES; i++) {
      const a = (i / PIECES) * Math.PI * 2 + rnd(-0.3, 0.3);
      this.pPos[i * 3] = _p.x + Math.sin(a) * R * 0.6;
      this.pPos[i * 3 + 1] = _p.y + R * 0.8;
      this.pPos[i * 3 + 2] = _p.z + Math.cos(a) * R * 0.6;
      this.pVel[i * 3] = Math.sin(a) * rnd(10, 22);
      this.pVel[i * 3 + 1] = rnd(10, 20);
      this.pVel[i * 3 + 2] = Math.cos(a) * rnd(10, 22);
    }
    this.pT = 0;
    this.pos.set(_p.x, this.iGy + 1.2, _p.z);
    this.release();
    ctx.cameraRig.shake(1.2, 1.2);
    this.slowmo(1.1);
    this.sc.sound.impact(_p);
    this.flash();
    ctx.events.emit('bigMoment', { kind: 'hailstone', position: _p, score: 0.95, radius: 40 });
  }

  private planeFollow(_dt: number, out: { pos: THREE.Vector3; yaw: number; pitch: number; vel: THREE.Vector3 }): boolean {
    if (this.planeOut || this.phase === 'idle') {
      out.pos.copy(this.pos);
      out.vel.copy(this.relVel);
      out.yaw = this.relYaw;
      out.pitch = this.relPitch;
      this.planeRiding = false;
      return false;
    }
    out.pos.copy(this.pos);
    _v.set(0, 0, 1).applyQuaternion(this.quat);
    out.yaw = Math.atan2(_v.x, _v.z);
    out.pitch = Math.asin(clamp(_v.y, -1, 1));
    out.vel.copy(this.vel);
    return true;
  }

  private place(vScale: number): void {
    const h = _h;
    h.position.copy(this.pos);
    h.velocity.copy(this.vel).multiplyScalar(vScale);
    _v.set(0, 0, 1).applyQuaternion(this.quat);
    h.yaw = Math.atan2(_v.x, _v.z);
    h.pitch = 0;
    h.agl = Math.max(0, this.pos.y - this.gy);
    h.grounded = vScale === 0;
    try {
      this.ctx.control.place(h);
    } catch (err) {
      reportError('[supercell] ride place failed', err);
    }
  }

  // ─────────────────────────────── T4-N01-b: holes, plane flame-out / relight ───────────────────────────────
  /** The hailstone bursts out of the anvil top: a ragged hole in the tower (Cloud uHole) + the F17 cumulus layer. */
  private punchOut(): void {
    const { ctx } = this;
    this.holed = true;
    const off = ctx.origin.offset;
    const ax = this.pos.x + off.x, az = this.pos.z + off.z;
    this.sc.cloud.hole(ax, az, SC.popHole, SC.popHeal);
    try {
      ctx.env.cloudHole?.(ax, az, SC.popHole * 0.8, SC.popHeal);
    } catch (err) {
      reportError('[supercell] cloud hole failed', err);
    }
    const kit = fxKit(ctx);
    if (kit) {
      // a crown of sunlit cloud torn up and out round the ball
      const n = Math.round(40 * kit.q);
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2 + rnd(-0.1, 0.1), sp0 = rnd(40, 95);
        const sp = kit.s.reset();
        sp.x = this.pos.x + Math.sin(a) * rnd(10, 40);
        sp.y = this.pos.y - rnd(40, 160);
        sp.z = this.pos.z + Math.cos(a) * rnd(10, 40);
        sp.vx = Math.sin(a) * sp0;
        sp.vy = rnd(15, 45);
        sp.vz = Math.cos(a) * sp0;
        sp.drag = 0.55;
        sp.life = rnd(3, 5);
        sp.size0 = rnd(30, 50);
        sp.size1 = rnd(150, 260);
        sp.rot = Math.random() * 6.28;
        sp.spin = rnd(-0.3, 0.3);
        sp.turb = 0.4;
        sp.cell = CELL.BILLOW;
        sp.ramp = RAMP.VAPOR;
        sp.tint(1, 0.98, 0.94, 0.85);
        kit.main.emit(sp, kit.time);
      }
    }
    ctx.cameraRig.shake(0.5, 0.6);
    this.sc.sound.creak();
  }

  /** Falling through the F17 sea of clouds: the stone punches a hole in the deck. */
  private punchDeck(): void {
    this.deckHoled = true;
    const deck = (this.ctx.env as unknown as { cloudDeck?: { near(p: THREE.Vector3, r: number): boolean; addHole(p: THREE.Vector3, r: number, heal: number): void } | null }).cloudDeck;
    try {
      if (deck?.near(this.pos, 400)) deck.addHole(this.pos, 220, SC.popHeal * 0.8);
    } catch (err) {
      reportError('[supercell] deck hole failed', err);
    }
  }

  /** Plane ride start: thrust to 0 (a PlaneFailures object of our own unless Mayday has one), compressor-stall bangs. */
  private flameOutStart(P: PlaneRide): void {
    if (!P.failures) {
      this.flameOut = { ctl: 1, lag: 0, yaw: 1, slip: 0, thrust: 0, gearFreeFall: false, gearS: 5, drag: 0 };
      P.failures = this.flameOut;
    } else this.flameOut = null;
    this.engOn = true;
    this.relightT = -1;
    this.relit = 0;
    this.stallBangs = this.ctx.planes.visual?.engines.length ?? 0;
    this.stallT = 0.35;
  }

  /** Let go of the plane ~2 km up: the shell bursts, a nose-down glide at 1.45 × stall speed, engines relight. */
  private planeDrop(): void {
    const { ctx } = this;
    const vs = Math.max(75, ((ctx.planes.state.stallSpeedKmh || 200) / 3.6) * 1.45);
    _v.set(0, 0, 1).applyQuaternion(this.quat);
    const yaw = Math.atan2(_v.x, _v.z);
    this.relYaw = Number.isFinite(yaw) ? yaw : 0;
    this.relPitch = -0.3;
    const c = Math.cos(0.3);
    this.relVel.set(Math.sin(this.relYaw) * c * vs, -Math.sin(0.3) * vs, Math.cos(this.relYaw) * c * vs);
    this.planeOut = true;
    // the shell bursts round the plane
    const R = SC.ball / 2;
    _p.copy(this.pos);
    for (let i = 0; i < PIECES; i++) {
      const a = (i / PIECES) * Math.PI * 2 + rnd(-0.3, 0.3);
      this.pPos[i * 3] = _p.x + Math.sin(a) * R * 0.6;
      this.pPos[i * 3 + 1] = _p.y + rnd(-R, R) * 0.5;
      this.pPos[i * 3 + 2] = _p.z + Math.cos(a) * R * 0.6;
      this.pVel[i * 3] = Math.sin(a) * rnd(12, 24) + this.relVel.x * 0.5;
      this.pVel[i * 3 + 1] = rnd(-10, 10);
      this.pVel[i * 3 + 2] = Math.cos(a) * rnd(12, 24) + this.relVel.z * 0.5;
    }
    this.pT = 0;
    try {
      ctx.glass?.shardBurst(_p, 8, 0xd8f2ff, _a.copy(this.relVel).multiplyScalar(0.5));
      const kit = fxKit(ctx);
      if (kit) {
        const n = Math.round(120 * kit.q);
        for (let i = 0; i < n; i++) {
          const a = Math.random() * Math.PI * 2, e = rnd(-1, 1), sp0 = rnd(10, 40);
          const sp = kit.s.reset();
          sp.x = _p.x;
          sp.y = _p.y;
          sp.z = _p.z;
          sp.vx = Math.sin(a) * sp0 * Math.sqrt(1 - e * e) + this.relVel.x * 0.6;
          sp.vy = e * sp0;
          sp.vz = Math.cos(a) * sp0 * Math.sqrt(1 - e * e) + this.relVel.z * 0.6;
          sp.ay = -9.8;
          sp.drag = 0.1;
          sp.life = rnd(1.5, 3);
          sp.size0 = rnd(0.3, 0.7);
          sp.size1 = 0.2;
          sp.cell = CELL.WISP;
          sp.ramp = RAMP.VAPOR;
          sp.tint(0.88, 0.96, 1, 0.95);
          kit.main.emit(sp, kit.time);
        }
      }
    } catch (err) {
      reportError('[supercell] shell burst failed', err);
    }
    ctx.cameraRig.shake(0.8, 0.8);
    this.sc.sound.thump(_p, 4, 20);
    this.flash();
    this.relightStart();
    ctx.events.emit('toast', { text: '🧊 The shell cracks off at 2 km: nose down, engines relighting… PULL UP', ms: 2800 });
    this.finish();
  }

  private relightStart(): void {
    if (!this.engOn || this.relightT >= 0) return;
    this.relightT = 0;
    this.relit = 0;
    this.stallBangs = 0;
  }

  /** Per frame: compressor-stall bangs at the start, then the staggered relight (thrust ramps back through failures). */
  private engineTick(dt: number): void {
    const { ctx } = this;
    const P = ctx.planes as unknown as PlaneRide;
    const vis = ctx.planes.visual;
    if (!ctx.planes.active || !vis || ctx.game.mode !== 'plane') {
      this.engineDone(P);
      return;
    }
    const n = vis.engines.length;
    if (this.stallBangs > 0) {
      this.stallT -= dt;
      if (this.stallT <= 0) {
        this.stallT = rnd(0.25, 0.6);
        this.engineFx(n - this.stallBangs, false);
        this.stallBangs--;
      }
    }
    if (this.relightT < 0) {
      if (this.flameOut) this.flameOut.thrust = 0;
      return;
    }
    this.relightT += dt;
    const S = Math.max(0.5, SC.relightS);
    while (this.relit < n && this.relightT >= ((this.relit + 0.5) / n) * S * 0.7) this.engineFx(this.relit++, true);
    const k = clamp(this.relightT / S, 0, 1);
    if (this.flameOut) this.flameOut.thrust = k * k * (3 - 2 * k);
    if (k >= 1) {
      ctx.events.emit('toast', { text: n > 1 ? `🔥 All ${n} engines relit` : '🔥 Engine relit', ms: 1600 });
      this.engineDone(P);
    }
  }

  private engineDone(P: PlaneRide): void {
    if (this.flameOut && P.failures === this.flameOut) P.failures = null;
    this.flameOut = null;
    this.engOn = false;
    this.relightT = -1;
    this.stallBangs = 0;
  }

  /** One engine: a compressor-stall bang (flame out the front, black smoke) or a relight (flame tongue aft, soot). */
  private engineFx(i: number, relight: boolean): void {
    const { ctx } = this;
    const vis = ctx.planes.visual;
    const st = ctx.planes.state.engines[i];
    if (!vis || !vis.engines[i] || (st && st.status !== 'ok')) return;
    vis.root.updateMatrixWorld();
    vis.root.localToWorld(_p.copy(vis.engines[i].thrustPoint));
    _v.set(0, 0, 1).transformDirection(vis.root.matrixWorld);
    const kit = fxKit(ctx);
    if (kit) {
      const pv = this.planeOut ? this.relVel : this.vel;
      const dir = relight ? -1 : 1;
      const nf = Math.round((relight ? 18 : 12) * kit.q);
      for (let k = 0; k < nf; k++) {
        const sp = kit.s.reset();
        const s0 = rnd(8, 26);
        sp.x = _p.x;
        sp.y = _p.y;
        sp.z = _p.z;
        sp.vx = pv.x * 0.9 + _v.x * dir * s0 + rnd(-3, 3);
        sp.vy = pv.y * 0.9 + _v.y * dir * s0 + rnd(-3, 3);
        sp.vz = pv.z * 0.9 + _v.z * dir * s0 + rnd(-3, 3);
        sp.drag = 0.4;
        sp.life = rnd(0.25, 0.6);
        sp.size0 = rnd(0.8, 1.6);
        sp.size1 = rnd(2.5, 4.5);
        sp.cell = Math.random() < 0.5 ? CELL.FLAME_A : CELL.FLAME_B;
        sp.ramp = RAMP.FLAME;
        sp.tint(1, 0.85, 0.6, 1);
        kit.main.emit(sp, kit.time);
      }
      const ns = Math.round(8 * kit.q);
      for (let k = 0; k < ns; k++) {
        const sp = kit.s.reset();
        sp.x = _p.x;
        sp.y = _p.y;
        sp.z = _p.z;
        sp.vx = pv.x * 0.7 + rnd(-4, 4);
        sp.vy = pv.y * 0.7 + rnd(-2, 4);
        sp.vz = pv.z * 0.7 + rnd(-4, 4);
        sp.drag = 0.8;
        sp.life = rnd(1.2, 2.2);
        sp.size0 = rnd(1.5, 3);
        sp.size1 = rnd(8, 14);
        sp.turb = 0.5;
        sp.cell = CELL.SMOKE_A;
        sp.ramp = RAMP.SMOKE_DARK;
        sp.tint(0.25, 0.24, 0.23, relight ? 0.6 : 0.8);
        kit.main.emit(sp, kit.time);
      }
    }
    ctx.events.emit('lightning.sfx', { kind: 'pop', position: _p, radius: relight ? 4 : 7 });
    ctx.cameraRig.shake(relight ? 0.18 : 0.25, 0.25);
  }

  private flash(): void {
    this.flashK = 1;
    this.flashT = 0;
    this.ctx.env.addFlash?.(0.5, 0.25);
    this.sc.cloud.flash(Math.random(), 0.8, 0.1, 1.5);
  }

  // ─────────────────────────────── per frame: visuals, camera, DOM ───────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    const realDt = ctx.engine.realDt;
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('supercell', null);
    }
    if (this.pT >= 0) this.piecesUpdate(dt);
    if (this.engOn) this.engineTick(dt);
    if (this.phase === 'idle') return;
    if (ctx.input.consume('skip') || ctx.input.pressed('supercell.skip')) this.skip();
    // the ice ball round the car
    const show = this.grow > 0.01 && this.phase !== 'impact';
    this.ball.visible = show;
    if (show) {
      const s = (SC.ball / 2) * this.grow;
      this.ball.position.copy(this.pos);
      this.ball.quaternion.copy(this.quat);
      this.ball.scale.set(s, s, s);
    }
    this.flashT += realDt;
    this.flashK = Math.max(0, this.flashK - realDt * 5);
    this.setDom();
    this.sc.sound.ride(this.phase, this.vel.length(), dt);
  }

  private camPose(dt: number, out: CameraOverridePose): boolean {
    if (this.phase === 'idle') return false;
    this.camOrbit += dt * (this.phase === 'top' ? 0.35 : this.phase === 'climb' ? 0.5 : 0.1);
    const p = this.pos;
    const R = (SC.ball / 2) * this.grow;
    if (this.phase === 'climb' || this.phase === 'top') {
      const dist = this.phase === 'top' ? 16 + R * 3.2 : 18;
      out.pos.set(p.x + Math.sin(this.camOrbit) * dist, p.y + (this.phase === 'top' ? R * 0.8 + 4 : 6), p.z + Math.cos(this.camOrbit) * dist);
      out.fov = this.phase === 'climb' ? 78 : 62;
      lookAt(out, p);
    } else if (this.phase === 'pop') {
      // below and to the side: the ball bursts out of the anvil into the sun
      out.pos.set(p.x + Math.sin(this.camOrbit) * 120, Math.max(this.fY + 60, p.y - 260), p.z + Math.cos(this.camOrbit) * 120);
      out.fov = 55;
      lookAt(out, p);
    } else if (this.phase === 'fall') {
      const left = SC.fallS - this.t;
      if (left > 1.6) {
        // the falling cam: above and behind the ball, looking down past it at the ground
        out.pos.set(p.x + Math.sin(this.camOrbit) * 26, p.y + 34, p.z + Math.cos(this.camOrbit) * 26);
        out.fov = 70;
        _a.set(p.x, p.y - 60, p.z);
        lookAt(out, _a);
      } else {
        // the last seconds: a ground camera watches it hit
        const off = this.ctx.origin.offset;
        const ix = this.iAx - off.x, iz = this.iAz - off.z;
        _a.set(ix + Math.sin(this.camOrbit) * 95, this.iGy + 22, iz + Math.cos(this.camOrbit) * 95);
        const gy = groundAt(this.ctx, _a.x, _a.z);
        if (_a.y < gy + 6) _a.y = gy + 6;
        out.pos.copy(_a);
        out.fov = 64;
        _a.set(ix, this.iGy + 8, iz);
        lookAt(out, this.t > SC.fallS - 1.2 ? _a : p);
      }
    } else {
      // impact: hold on the crater, slowly closing in
      const k = clamp(this.t / 3, 0, 1);
      const c = this.camHold;
      _a.set(c.x + Math.sin(this.camOrbit) * (95 - 45 * k), c.y + 22 - 8 * k, c.z + Math.cos(this.camOrbit) * (95 - 45 * k));
      const gy = groundAt(this.ctx, _a.x, _a.z);
      if (_a.y < gy + 5) _a.y = gy + 5;
      out.pos.copy(_a);
      out.fov = 62;
      lookAt(out, c);
    }
    return true;
  }

  private piecesUpdate(dt: number): void {
    this.pT += dt;
    if (this.pT > 4) {
      this.pT = -1;
      this.pieces.visible = false;
      return;
    }
    const s = (SC.ball / 2) * 0.55 * (this.pT > 3 ? 4 - this.pT : 1);
    for (let i = 0; i < PIECES; i++) {
      const o = i * 3;
      this.pVel[o + 1] -= 9.81 * dt;
      this.pPos[o] += this.pVel[o] * dt;
      this.pPos[o + 1] += this.pVel[o + 1] * dt;
      this.pPos[o + 2] += this.pVel[o + 2] * dt;
      const floor = this.iGy + 0.8;
      if (this.pPos[o + 1] < floor) {
        this.pPos[o + 1] = floor;
        this.pVel[o + 1] = Math.abs(this.pVel[o + 1]) * 0.25;
        this.pVel[o] *= 0.6;
        this.pVel[o + 2] *= 0.6;
      }
      _e.set(this.pT * (1 + i * 0.3), i, this.pT * 0.7);
      _q.setFromEuler(_e);
      _m.compose(_p.set(this.pPos[o], this.pPos[o + 1], this.pPos[o + 2]), _q, _s.set(s, s * 0.45, s * 0.8));
      this.pieces.setMatrixAt(i, _m);
    }
    this.pieces.count = PIECES;
    this.pieces.visible = true;
    this.pieces.instanceMatrix.needsUpdate = true;
  }

  /** Floating origin: the shell pieces live in LOCAL arrays. */
  shift(dx: number, dz: number): void {
    for (let i = 0; i < PIECES; i++) {
      this.pPos[i * 3] -= dx;
      this.pPos[i * 3 + 2] -= dz;
    }
    this.camHold.x -= dx;
    this.camHold.z -= dz;
    // pos is rewritten from ABSOLUTE path points every step; shift it too so the velocity stays continuous
    this.pos.x -= dx;
    this.pos.z -= dz;
  }

  // ─────────────────────────────── DOM: the cloud veil, frost edges, inner flashes ───────────────────────────────
  private buildDom(): void {
    if (this.dom || typeof document === 'undefined') return;
    const d = document.createElement('div');
    d.className = 'keep';
    d.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:40;';
    const veil = document.createElement('div');
    veil.style.cssText = 'position:absolute;inset:0;background:radial-gradient(ellipse at 50% 45%, rgba(214,222,226,0.55) 0%, rgba(176,188,194,0.92) 70%, rgba(150,162,170,0.97) 100%);opacity:0;';
    const frost = document.createElement('div');
    frost.style.cssText =
      'position:absolute;inset:0;opacity:0;background:radial-gradient(ellipse at 50% 50%, rgba(255,255,255,0) 52%, rgba(214,240,255,0.55) 74%, rgba(240,250,255,0.95) 100%),repeating-linear-gradient(115deg, rgba(255,255,255,0) 0 22px, rgba(255,255,255,0.08) 22px 24px),repeating-linear-gradient(35deg, rgba(255,255,255,0) 0 31px, rgba(220,245,255,0.07) 31px 33px);';
    const flash = document.createElement('div');
    flash.style.cssText = 'position:absolute;inset:0;background:rgba(235,240,255,1);opacity:0;';
    d.append(veil, frost, flash);
    document.body.appendChild(d);
    this.dom = d;
    this.veil = veil;
    this.frost = frost;
    this.flashEl = flash;
  }

  private setDom(): void {
    if (!this.dom) return;
    const on = this.phase !== 'idle';
    if (this.veil) this.veil.style.opacity = on ? this.cloudK.toFixed(3) : '0';
    if (this.frost) this.frost.style.opacity = on ? this.frostK.toFixed(3) : '0';
    if (this.flashEl) this.flashEl.style.opacity = on ? (this.flashK * (0.25 + 0.45 * this.cloudK)).toFixed(3) : '0';
    if (!on) {
      this.dom.remove();
      this.dom = this.veil = this.frost = this.flashEl = null;
    }
  }

  dispose(): void {
    if (this.busy) this.abort();
    if (this.slowT > 0) this.ctx.game.holdTimeScale('supercell', null);
    this.dom?.remove();
    this.dom = null;
    this.ball.removeFromParent();
    this.pieces.removeFromParent();
    this.ball.geometry.dispose();
    (this.ball.material as THREE.Material).dispose();
    this.pieces.dispose();
    (this.pieces.material as THREE.Material).dispose();
  }
}

function lookAt(out: CameraOverridePose, target: THREE.Vector3): void {
  _look.lookAt(out.pos, target, UP);
  out.quat.setFromRotationMatrix(_look);
}

function mergeAll(gs: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let n = 0;
  for (const g of gs) n += g.getAttribute('position').count;
  const pos = new Float32Array(n * 3);
  const nrm = new Float32Array(n * 3);
  let o = 0;
  for (const g of gs) {
    const ng = g.index ? g.toNonIndexed() : g;
    const p = ng.getAttribute('position');
    ng.computeVertexNormals();
    const nn = ng.getAttribute('normal');
    if (o + p.count > n) break;
    pos.set(p.array as Float32Array, o * 3);
    nrm.set(nn.array as Float32Array, o * 3);
    o += p.count;
    if (ng !== g) ng.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos.subarray(0, o * 3), 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nrm.subarray(0, o * 3), 3));
  return out;
}
