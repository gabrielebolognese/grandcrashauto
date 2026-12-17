import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { PlaceDef } from '../../game/registry';
import type { Weapons } from '../weapons/Weapons';
import { solveApex, solveArc, type ArcPlan } from './Ballistics';
import { Cannon, FRONT, REAR, BORE_R } from './Cannon';
import { CannonCam } from './CannonCam';
import { CC } from './config';
import { CannonHud } from './Hud';
import { CannonSound } from './Sound';
import { Shots, type Ammo } from './Shot';

/**
 * Y01 · THE SKYSHOT CANNON system (feature 'carcannon', slot postVehicle). Two fixed cannons (city park, airport
 * apron edge) + up to 3 spawned ones. Drive up the ramp into the breech (or F / LOAD near one, or walk in): the door
 * slams, the map opens for a target (Esc = aim by hand: A/D swing, W/S range, ladder on screen). The barrel swings and
 * lifts (25°/s, 12°/s, hydraulic groan); FIRE → klaxon 3-2-1 → BOOM (muzzle blast, smoke ring, shake, recoil) and the
 * ammo flies the analytic arc (Shot.ts) under CANNON CAM. Hold FIRE through the countdown = CAR RAIN: 6 random cars
 * 0.6 s apart onto a 60 m circle round the target. ALT = flat / high arc, [ ] / WHEEL / WEAPON chip = ammo.
 * While you operate it the X01 weapon controls are LENT to the cannon (Weapons.lend): FIRE / ALT / WEAPON keep their
 * keys, pad buttons and phone buttons. Your car is held in the breech (ammo me) or on the operator pad (other ammo).
 */

type Phase = 'pick' | 'manual' | 'aim' | 'ready' | 'count' | 'salvo' | 'flight';
const AMMO: readonly Ammo[] = ['me', 'car', 'bus', 'cow', 'tanker'];
const AMMO_LABEL: Record<Ammo, [string, string]> = {
  me: ['Me', '🫵'],
  car: ['Random car', '🚗'],
  bus: ['Bus', '🚌'],
  cow: ['Cow', '🐄'],
  tanker: ['Fuel tanker', '⛽'],
};
const DEG = Math.PI / 180;

interface Op {
  c: Cannon;
  ammo: Ammo;
  high: boolean;
  absurd: boolean;
  phase: Phase;
  t: number;
  /** ABSOLUTE target, its name. */
  tx: number;
  ty: number;
  tz: number;
  name: string;
  hasTarget: boolean;
  plan: ArcPlan;
  planYaw: number;
  planPitch: number;
  queued: boolean;
  /** Agent: fire by itself once aimed (+ salvo). */
  auto: boolean;
  salvo: boolean;
  salvoLeft: number;
  salvoT: number;
  manualYaw: number;
  manualRange: number;
  /** The shot left (ammo me): the op ends once it has landed. */
  meFired: boolean;
  afterT: number;
  count: number;
  error: string;
}

const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _Z = new THREE.Vector3(0, 0, 1);
const _xz = { x: 0, z: 0 };
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const ZERO = { x: 0, y: 0, z: 0 };

export class CarCannon implements FeatureSystem {
  readonly name = 'carcannon';
  readonly cannons: Cannon[] = [];
  private spawned: Cannon[] = [];
  private fixedBuilt = false;
  op: Op | null = null;
  readonly shots: Shots;
  readonly cam: CannonCam;
  private sound: CannonSound;
  private hud = new CannonHud();
  camOn = true;
  private hudT = 0;
  private unloadCool = 0;
  private gs0 = 1;
  private pinned = false;
  private focusV = new THREE.Vector3();
  private focusOn = false;
  private directorAsked = -1;
  private prepLog = '';
  private btnLoad: HudButtonHandle | null = null;
  private btnLbl = 'LOAD CANNON';
  private near: Cannon | null = null;
  private nearD = Infinity;
  private plan0: ArcPlan = { theta: 0, vh: 0, vy: 0, T: 0 };
  private offs: (() => void)[] = [];
  private save: { data: { cam: boolean }; update(fn: (d: { cam: boolean }) => void): void } | null = null;

  constructor(private ctx: GameContext) {
    this.shots = new Shots(ctx);
    this.cam = new CannonCam(ctx, this.shots);
    this.sound = new CannonSound(ctx);
    this.btnLoad = ctx.ui.addButton({
      id: 'carcannon.load', slot: 'context', label: 'LOAD CANNON', icon: '💥', modes: ['car', 'foot'], priority: 6,
      visible: () => !!this.op || (!!this.near && this.nearD < CC.interactReach && !this.shotsBusy()),
      onPress: () => (this.op ? this.unload('button') : this.near && this.load(this.near, 'button')),
    });
    ctx.ui.addButton({
      id: 'carcannon.pick', slot: 'chip', label: 'Target', icon: '🎯', modes: ['car', 'foot'], priority: 5,
      visible: () => !!this.op && !this.op.meFired && this.op.phase !== 'count' && this.op.phase !== 'salvo',
      onPress: () => this.openPick(),
    });
    ctx.ui.addButton({
      id: 'carcannon.cam', slot: 'chip', label: 'CANNON CAM', icon: '🎥', modes: ['car', 'foot'], priority: 4,
      visible: () => !!this.op || this.shots.flying > 0,
      active: () => this.camOn,
      onPress: () => this.setCam(!this.camOn),
    });
  }

  init(): void {
    const { ctx } = this;
    this.save = ctx.save.feature('carcannon', { cam: true });
    this.camOn = this.save.data.cam !== false;
    // T6/T5 hook chain: F in car mode near a cannon loads it (falls through to whoever claimed F before)
    const prev = ctx.carInteract;
    ctx.carInteract = () => this.interact() || (prev ? prev() : false);
    this.offs.push(
      ctx.events.on('originShift', (e) => this.shots.onShift(e.delta.x, e.delta.z)),
      ctx.events.on('carReset', () => this.onReset()),
      ctx.events.on('modeChanged', () => {
        if (this.op && !this.op.meFired) this.unload('mode');
      }),
    );
    this.buildFixed();
  }

  // ───────────────────────────── placement ─────────────────────────────
  private buildFixed(): void {
    if (this.fixedBuilt) return;
    const d = this.ctx.world.data;
    if (!d) return;
    this.fixedBuilt = true;
    const W = this.ctx.world;
    // city park: the biggest park, its centre; the barrel rests pointing at the beach concert (else south)
    let best: { x: number; z: number; a: number } | null = null;
    for (const w of d.wanderAreas ?? []) {
      if (w.kind !== 'park') continue;
      const a = (w.maxX - w.minX) * (w.maxZ - w.minZ);
      if (!best || a > best.a) best = { x: (w.minX + w.maxX) / 2, z: (w.minZ + w.maxZ) / 2, a };
    }
    if (!best && d.spawn) best = { x: d.spawn.position.x + 70, z: d.spawn.position.z - 40, a: 0 };
    if (best) {
      const c = d.concert;
      const yaw = c ? Math.atan2(c.stage.x - best.x, c.stage.z - best.z) : 0;
      this.addCannon('park', 'Skyshot Cannon — Park', _p.set(best.x, W.groundHeightAt(best.x, best.z), best.z), yaw, true);
    }
    // airport: beside the main runway's middle, on the side away from the terminal, aimed along the runway
    const ap = d.airport;
    const rw = ap?.runways?.[0];
    if (ap && rw) {
      const mx = (rw.a.x + rw.b.x) / 2, mz = (rw.a.z + rw.b.z) / 2;
      let ux = rw.b.x - rw.a.x, uz = rw.b.z - rw.a.z;
      const L = Math.sqrt(ux * ux + uz * uz) || 1;
      ux /= L;
      uz /= L;
      let nx = -uz, nz = ux;
      if ((ap.terminal.x - mx) * nx + (ap.terminal.z - mz) * nz > 0) {
        nx = -nx;
        nz = -nz;
      }
      const off = rw.width / 2 + 95;
      let x = mx + nx * off, z = mz + nz * off;
      const b = ap.bounds;
      x = THREE.MathUtils.clamp(x, b.minX + 30, b.maxX - 30);
      z = THREE.MathUtils.clamp(z, b.minZ + 30, b.maxZ - 30);
      this.addCannon('airport', 'Skyshot Cannon — Airport', _p.set(x, W.groundHeightAt(x, z), z), Math.atan2(ux, uz), true);
    }
  }

  private addCannon(id: string, name: string, pos: THREE.Vector3, yaw: number, fixed: boolean): Cannon {
    const c = new Cannon(this.ctx, id, name, pos, yaw, fixed);
    c.pitch = CC.restPitch * DEG;
    c.pose(0);
    this.cannons.push(c);
    return c;
  }

  /** G04 spawnable: a cannon on flat ground (slope < maxSlopeDeg), max CC.maxSpawned (the oldest idle one goes). */
  spawnAt(pos: THREE.Vector3, yaw: number): Cannon | string {
    const W = this.ctx.world;
    const h0 = W.groundHeightAt(pos.x, pos.z);
    let maxD = 0;
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2;
      const h = W.groundHeightAt(pos.x + Math.sin(a) * 10, pos.z + Math.cos(a) * 10);
      maxD = Math.max(maxD, Math.abs(h - h0));
    }
    if (Math.atan2(maxD, 10) > CC.maxSlopeDeg * DEG) return 'too steep here (the Skyshot Cannon needs flat ground)';
    while (this.spawned.length >= CC.maxSpawned) {
      const old = this.spawned.find((c) => this.op?.c !== c);
      if (!old) return 'all spawned cannons are busy';
      this.removeCannon(old);
    }
    const n = this.spawned.length + 1;
    // the ramp points back at the player: the barrel rests facing away from where you stand
    const c = this.addCannon(`spawn${Date.now() % 100000}`, `Skyshot Cannon #${n}`, _p.set(pos.x, h0, pos.z), yaw, false);
    this.spawned.push(c);
    return c;
  }

  removeCannon(c: Cannon): void {
    if (this.op?.c === c) this.unload('removed');
    const i = this.cannons.indexOf(c);
    if (i >= 0) this.cannons.splice(i, 1);
    const j = this.spawned.indexOf(c);
    if (j >= 0) this.spawned.splice(j, 1);
    if (this.cam.cannon === c) this.cam.stop();
    c.dispose();
  }

  places(): PlaceDef[] {
    const o = this.ctx.origin.offset;
    const out: PlaceDef[] = [];
    for (const c of this.cannons) {
      if (!c.fixed) continue;
      c.rampFoot(_a, 10);
      out.push({
        id: `skyshot-${c.id}`, name: c.name, icon: '💥', category: 'site', feature: 'carcannon',
        ax: _a.x + o.x, az: _a.z + o.z, yaw: c.restYaw,
        blurb: 'A 40 m car cannon: drive up the ramp into the breech, pick any place on the map, become the cannonball.',
      });
    }
    return out;
  }

  byName(q: string): Cannon | null {
    if (!this.cannons.length) return null;
    if (q === 'park' || q === 'airport') return this.cannons.find((c) => c.id === q) ?? null;
    this.playerPos(_p);
    let best: Cannon | null = null, bd = Infinity;
    for (const c of this.cannons) {
      const d = c.dist(_p);
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    return best;
  }

  // ───────────────────────────── player ─────────────────────────────
  private playerPos(out: THREE.Vector3): THREE.Vector3 {
    const { ctx } = this;
    if (ctx.game.mode === 'car' && ctx.vehicle.active) return out.copy(ctx.vehicle.state.position);
    if (ctx.walker.focus) return out.copy(ctx.walker.focus);
    return out.copy(ctx.control.active.focus ?? ctx.engine.camera.position);
  }

  private canOperate(): boolean {
    const m = this.ctx.game.mode;
    if (m === 'car') return this.ctx.vehicle.active && !this.ctx.vehicle.state.exploded;
    return m === 'foot' && this.ctx.walker.active;
  }

  private shotsBusy(): boolean {
    return this.shots.flying > 0;
  }

  /** F in car mode: load the nearest cannon in reach / leave the one you're in. */
  private interact(): boolean {
    if (this.op) {
      if (this.op.meFired) return false;
      this.unload('interact');
      return true;
    }
    if (this.near && this.nearD < CC.interactReach && !this.shotsBusy()) return this.load(this.near, 'interact');
    return false;
  }

  load(c: Cannon, how: 'drive' | 'interact' | 'button' | 'command'): boolean {
    const { ctx } = this;
    if (this.op || !this.canOperate()) {
      if (!this.op && how !== 'drive') ctx.events.emit('toast', { text: '💥 Drive a car (or walk) to the Skyshot Cannon to use it' });
      return false;
    }
    this.op = {
      c, ammo: 'me', high: true, absurd: false, phase: 'pick', t: 0, tx: 0, ty: 0, tz: 0, name: '', hasTarget: false,
      plan: { theta: 0, vh: 0, vy: 0, T: 0 }, planYaw: c.yaw, planPitch: c.pitch, queued: false, auto: false, salvo: false,
      salvoLeft: 0, salvoT: 0, manualYaw: c.yaw, manualRange: 2500, meFired: false, afterT: 0, count: 0, error: '',
    };
    this.pinStart();
    c.doorWant = 0;
    setTimeout(() => this.sound.slam(1), 220);
    ctx.cameraRig.shake(0.25, 0.3);
    ctx.events.emit('vibrate', { pattern: [60, 30, 120] });
    (ctx.weapons as Weapons | undefined)?.lend?.({
      owner: 'carcannon', fire: 'FIRE', alt: 'HIGH ARC', altIcon: '⤴', weapon: AMMO_LABEL.me[0], weaponIcon: AMMO_LABEL.me[1],
      onCycle: (d) => this.cycleAmmo(d),
    });
    this.relabel();
    ctx.events.emit('carcannon.loaded', { cannon: c.id });
    if (how !== 'command') this.openPick();
    else this.op.phase = 'aim';
    return true;
  }

  unload(why: string): void {
    const { ctx } = this;
    const op = this.op;
    if (!op) return;
    this.op = null;
    this.hud.show(false);
    this.hud.countdown('');
    op.c.beaconOn = false;
    op.c.doorWant = 1;
    (ctx.weapons as Weapons | undefined)?.lend?.(null, 'carcannon');
    if (ctx.features.map?.picking) ctx.features.map.cancelPick();
    this.setFocus(false);
    this.sound.groaning(0, 0);
    if (!op.meFired) {
      this.pinEnd(why === 'interact' || why === 'button' ? op.c : null);
      this.cam.stop();
    }
    this.unloadCool = 3;
    // the barrel goes back to rest by itself (update)
    void why;
  }

  // ───────────────────────────── the pin (your car / you while operating) ─────────────────────────────
  private pinStart(): void {
    const ch = this.ctx.vehicle.chassis;
    if (this.ctx.game.mode === 'car' && ch && !this.pinned) {
      this.gs0 = ch.gravityScale();
      ch.setGravityScale(0, true);
    }
    this.pinned = true;
  }

  /** Release: at the ramp foot (when you leave by choice) or where you are. */
  private pinEnd(c: Cannon | null): void {
    const { ctx } = this;
    if (!this.pinned) return;
    this.pinned = false;
    const ch = ctx.vehicle.chassis;
    if (ctx.game.mode === 'car' && ch) {
      ch.setGravityScale(this.gs0, true);
      if (c) {
        c.rampFoot(_p, 4);
        _p.y = ctx.world.groundHeightAt(_p.x, _p.z) + 1.0;
        ch.setTranslation(_p, true);
        _q.setFromAxisAngle(_a.set(0, 1, 0), c.restYaw);
        _rq.x = _q.x;
        _rq.y = _q.y;
        _rq.z = _q.z;
        _rq.w = _q.w;
        ch.setRotation(_rq, true);
      }
      ch.setLinvel(ZERO, true);
      ch.setAngvel(ZERO, true);
    } else if (c && ctx.walker.active) {
      c.rampFoot(_p, 2);
      _p.y = ctx.world.groundHeightAt(_p.x, _p.z);
      (ctx.walker as unknown as { placeAt?(p: THREE.Vector3, yaw: number): void }).placeAt?.(_p, c.restYaw);
    }
  }

  /** Where the pinned player sits now: the breech (ammo me) or the operator pad. */
  private pinPose(op: Op, pos: THREE.Vector3, quat: THREE.Quaternion): void {
    const c = op.c;
    if (op.ammo === 'me') {
      c.breechSeat(2.4, pos);
      c.axis(_v);
      quat.setFromUnitVectors(_Z, _v);
    } else {
      c.operatorPad(pos);
      pos.y = this.ctx.world.groundHeightAt(pos.x, pos.z) + 0.75;
      quat.setFromAxisAngle(_a.set(0, 1, 0), c.restYaw);
    }
  }

  private pinStep(): void {
    const op = this.op;
    if (!op || op.meFired || !this.pinned) return;
    const { ctx } = this;
    const ch = ctx.vehicle.chassis;
    if (ctx.game.mode === 'car' && ch) {
      this.pinPose(op, _p, _q);
      ch.setTranslation(_p, true);
      _rq.x = _q.x;
      _rq.y = _q.y;
      _rq.z = _q.z;
      _rq.w = _q.w;
      ch.setRotation(_rq, true);
      ch.setLinvel(ZERO, true);
      ch.setAngvel(ZERO, true);
    }
  }

  private pinWalker(): void {
    const op = this.op;
    if (!op || op.meFired || !this.pinned || !this.ctx.walker.active) return;
    const W = this.ctx.walker as unknown as { placeAt?(p: THREE.Vector3, yaw: number): void };
    if (op.ammo === 'me') {
      op.c.boreAt(-REAR + 1.6, _p);
      _p.y -= BORE_R - 0.25;
    } else {
      op.c.operatorPad(_p);
      _p.y = this.ctx.world.groundHeightAt(_p.x, _p.z);
    }
    W.placeAt?.(_p, op.c.yaw);
  }

  // ───────────────────────────── targeting ─────────────────────────────
  openPick(): void {
    const op = this.op;
    const map = this.ctx.features.map;
    if (!op || op.meFired) return;
    const c = op.c.abs(_xz);
    const ok = map?.pickPoint(
      (p) => {
        if (this.op !== op) return;
        if (p) this.setTarget(p.ax, p.az, 'map point');
        else if (!op.hasTarget) {
          op.phase = 'manual';
          op.manualYaw = op.c.yaw;
        } else op.phase = 'aim';
      },
      { title: 'Skyshot Cannon: pick a target', icon: '🎯', hint: 'Tap / click anywhere up to 15 km away · Esc = aim by hand', at: { ax: c.x, az: c.z, ppm: 0.06 } },
    );
    op.phase = ok ? 'pick' : 'manual';
  }

  /** ABSOLUTE target; replans and starts the aim. Returns an error or ''. */
  setTarget(ax: number, az: number, name: string): string {
    const op = this.op;
    if (!op) return 'not loaded';
    const o = this.ctx.origin.offset;
    const c = op.c.abs(_xz);
    let dx = ax - c.x, dz = az - c.z;
    const R = Math.sqrt(dx * dx + dz * dz);
    const max = op.absurd ? CC.absurdMax : CC.maxRange;
    let note = '';
    if (R < CC.minRange || R > max) {
      const k = THREE.MathUtils.clamp(R, CC.minRange, max) / Math.max(1, R);
      if (R < 1) {
        dx = Math.sin(op.c.yaw);
        dz = Math.cos(op.c.yaw);
      }
      ax = c.x + dx * (R < 1 ? CC.minRange : k);
      az = c.z + dz * (R < 1 ? CC.minRange : k);
      note = R > max ? ` (out of range: clamped to ${Math.round(max / 1000)} km)` : ' (too close: moved to 200 m)';
    }
    op.tx = ax;
    op.tz = az;
    op.ty = this.ctx.world.groundHeightAt(ax - o.x, az - o.z);
    op.name = name;
    op.hasTarget = true;
    op.error = this.replan();
    if (op.phase !== 'count' && op.phase !== 'salvo' && op.phase !== 'flight') op.phase = 'aim';
    return op.error || note;
  }

  /** Solve the arc for the current target from the muzzle the barrel will have; sets planYaw / planPitch / plan. */
  private replan(): string {
    const op = this.op;
    if (!op || !op.hasTarget) return 'no target';
    const g = Math.abs(this.ctx.physics.world.gravity.y) || 14;
    const o = this.ctx.origin.offset;
    const c = op.c.abs(_xz);
    const yaw = Math.atan2(op.tx - c.x, op.tz - c.z);
    let pitch = (op.high ? CC.highDeg : CC.flatDeg) * DEG;
    for (let it = 0; it < 3; it++) {
      op.c.boreAt(FRONT + 2, _p, yaw, pitch);
      const mx = _p.x + o.x, mz = _p.z + o.z;
      const R = Math.sqrt((op.tx - mx) ** 2 + (op.tz - mz) ** 2);
      const h = op.ty - _p.y;
      const ok = op.absurd ? solveApex(g, R, h, CC.absurdApex, op.plan) : solveArc(g, R, h, op.high ? CC.highDeg : CC.flatDeg, CC.highDeg, op.plan);
      if (!ok) return 'no ballistic solution';
      if (Math.abs(op.plan.theta - pitch) < 1e-4) break;
      pitch = op.plan.theta;
    }
    op.planYaw = yaw;
    op.planPitch = op.plan.theta;
    return '';
  }

  cycleAmmo(d: number): void {
    const op = this.op;
    if (!op || op.meFired || op.phase === 'count' || op.phase === 'salvo') return;
    let i = AMMO.indexOf(op.ammo);
    for (let k = 0; k < AMMO.length; k++) {
      i = (i + (d >= 0 ? 1 : -1) + AMMO.length) % AMMO.length;
      if (this.ammoAvailable(AMMO[i])) break;
    }
    this.setAmmo(AMMO[i]);
  }

  ammoAvailable(a: Ammo): boolean {
    const { ctx } = this;
    if (a === 'me') return true;
    if (a === 'car' || a === 'bus') return !!ctx.fleet;
    if (a === 'cow') return !!ctx.features.animals?.spawnLoose;
    return !!ctx.trucks;
  }

  setAmmo(a: Ammo): void {
    const op = this.op;
    if (!op) return;
    op.ammo = a;
    this.relabel();
  }

  setArc(high: boolean): void {
    const op = this.op;
    if (!op) return;
    op.high = high;
    if (op.hasTarget) {
      op.error = this.replan();
      if (op.phase === 'ready') op.phase = 'aim';
    }
    this.relabel();
  }

  private relabel(): void {
    const op = this.op;
    if (!op) return;
    const [l, i] = AMMO_LABEL[op.ammo];
    (this.ctx.weapons as Weapons | undefined)?.lendLabels?.('FIRE', op.high ? 'FLAT ARC' : 'HIGH ARC', l, i);
  }

  setCam(on: boolean): void {
    this.camOn = on;
    this.save?.update((d) => (d.cam = on));
    if (!on) this.cam.stop();
    else if (this.op && (this.op.phase === 'count' || this.op.phase === 'salvo' || this.op.phase === 'flight')) this.cam.start(this.op.c);
    this.ctx.events.emit('toast', { text: on ? '🎥 CANNON CAM on' : '🎥 CANNON CAM off' });
  }

  // ───────────────────────────── firing ─────────────────────────────
  private startCount(): void {
    const op = this.op!;
    op.phase = 'count';
    op.t = 0;
    op.count = 0;
    op.c.beaconOn = true;
    if (this.camOn) this.cam.start(op.c);
    this.cam.rearm();
  }

  private fire(salvo: boolean): void {
    const op = this.op!;
    const c = op.c;
    this.hud.countdown('');
    c.beaconOn = false;
    if (salvo) {
      // the car rain: your car waits on the pad, the cannon reloads itself with random cars
      if (op.ammo === 'me') op.ammo = 'car';
      op.salvo = true;
      op.salvoLeft = CC.salvoShots;
      op.salvoT = 0;
      op.phase = 'salvo';
      this.relabel();
      this.fireOne(true);
      return;
    }
    this.fireOne(false);
    op.phase = 'flight';
    op.afterT = 0;
  }

  /** One shot out of the barrel (a salvo calls it 6×). */
  private fireOne(salvo: boolean): void {
    const { ctx } = this;
    const op = this.op!;
    const c = op.c;
    const o = ctx.origin.offset;
    let tx = op.tx, tz = op.tz;
    if (salvo) {
      const a = Math.random() * Math.PI * 2, r = CC.salvoJitter * Math.sqrt(Math.random());
      tx += Math.sin(a) * r;
      tz += Math.cos(a) * r;
    }
    const ty = ctx.world.groundHeightAt(tx - o.x, tz - o.z);
    // the arc from the barrel as it is (aimed at the centre; a jittered target gets its own speed and heading)
    const g = Math.abs(ctx.physics.world.gravity.y) || 14;
    const m = c.boreAt(FRONT + 2, _p);
    const mx = m.x + o.x, my = m.y, mz = m.z + o.z;
    let dx = tx - mx, dz = tz - mz;
    const R = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= R;
    dz /= R;
    const plan = op.absurd ? solveApex(g, R, ty - my, CC.absurdApex, this.plan0) : solveAngle0(g, R, ty - my, c.pitch, this.plan0) ?? solveArc(g, R, ty - my, CC.flatDeg, CC.highDeg, this.plan0);
    if (!plan) {
      op.error = 'no ballistic solution';
      return;
    }
    const meFlies = !salvo && op.ammo === 'me';
    if (meFlies) {
      // the player leaves the breech: unpin (the shot sets the chassis free) and hand the controls back
      op.meFired = true;
      this.pinned = false;
      (ctx.weapons as Weapons | undefined)?.lend?.(null, 'carcannon');
      this.hud.show(false);
    }
    const f = this.shots.launch({
      ammo: salvo ? 'car' : op.ammo, plan, ox: mx, oy: my, oz: mz, dx, dz, tx, ty, tz, salvo, absurd: op.absurd,
    });
    if (!f) {
      if (meFlies) {
        op.meFired = false;
        this.pinStart();
      }
      ctx.events.emit('toast', { text: `💥 The cannon jammed: no ${AMMO_LABEL[op.ammo][0].toLowerCase()} available` });
      if (!salvo) op.phase = 'ready';
      return;
    }
    if (meFlies && ctx.game.mode === 'car') {
      // the shot set the chassis free: restore the gravity it had before we pinned it
      ctx.vehicle.chassis?.setGravityScale(this.gs0, true);
    }
    // the blast at the muzzle
    c.axis(_v);
    c.boreAt(FRONT + 1, _a);
    ctx.fx.explosionEx?.({ position: _a, radius: CC.muzzleBlast, kind: 'secondary', velocity: _p.copy(_v).multiplyScalar(30) });
    const aero = ctx.features.aerofx;
    _p.copy(_v).multiplyScalar(420);
    if (aero) aero.boom({ position: _a, velocity: _p, mach: 1.3 });
    else ctx.events.emit('sonicBoom', { position: _a, velocity: _p });
    // the smoke ring: puffs round the muzzle
    _q.setFromUnitVectors(_Z, _v);
    for (let i = 0; i < 10; i++) {
      const an = (i / 10) * Math.PI * 2;
      _p.set(Math.cos(an) * 4.2, Math.sin(an) * 4.2, 1.5).applyQuaternion(_q).add(_a);
      ctx.fx.smoke(_p, 1.1);
    }
    ctx.fx.dust(_p.copy(c.group.position).setY(c.group.position.y + 0.5), 2.2, 0xcfc4ad);
    ctx.fx.flash?.(_a.x, _a.y, _a.z, 8, 6, 120);
    const camD = ctx.engine.camera.position.distanceTo(_a);
    ctx.cameraRig.shake(Math.min(0.9, 0.35 + 40 / (40 + camD)), 0.7);
    ctx.events.emit('vibrate', { pattern: [180, 40, 90] });
    this.sound.boom(this.sound.near(_a.x, _a.y, _a.z, 150));
    c.recoil = CC.recoil;
    c.doorWant = 1;
    ctx.events.emit('carcannon.fired', { cannon: c.id, ammo: f.ammo, speed: Math.sqrt(plan.vh * plan.vh + plan.vy * plan.vy), flightS: plan.T, salvo });
    // the landing: stream it in ahead of time (Z09), follow the projectile with the streaming focus
    const st = ctx.streaming;
    if (st && (!salvo || op.salvoLeft === CC.salvoShots)) {
      const t0 = performance.now();
      this.prepLog = 'preparing';
      st.prepare(tx, tz, { radius: 300, prefetch: true }).then(
        (r) => (this.prepLog = `prepared in ${Math.round(r.ms || performance.now() - t0)} ms${r.timedOut ? ' (timed out)' : ''}`),
        () => (this.prepLog = 'prepare failed'),
      );
    } else if (!st) this.prepLog = 'no Z09 streaming: analytic ground';
    if (this.camOn) this.cam.start(c);
    // the streaming focus rides the projectile (your car already carries it; a ragdoll / other ammo does not)
    if ((this.camOn && !meFlies) || (meFlies && ctx.game.mode !== 'car')) this.setFocus(true);
    this.directorAsked = -1;
  }

  private setFocus(on: boolean): void {
    if (on === this.focusOn) return;
    this.focusOn = on;
    this.ctx.game.setFocusOverride?.(on ? this.focusV : null);
  }

  /** Agent: aim + fire by itself. */
  autoFire(salvo: boolean): void {
    const op = this.op;
    if (!op) return;
    op.auto = true;
    op.salvo = salvo;
    op.queued = true;
  }

  private onReset(): void {
    // R after a shot: your car comes back drivable; the cannon is free again
    for (const f of this.shots.list) {
      if (f.state === 'fly' && (f.kind === 'player' || f.kind === 'rag' || f.kind === 'walker')) {
        f.state = 'done';
        f.how = 'reset';
        f.after = 10;
      }
    }
    if (this.op) {
      if (this.op.meFired) {
        const c = this.op.c;
        this.op = null;
        c.doorWant = 1;
        this.cam.stop();
      } else this.unload('reset');
    }
    this.setFocus(false);
    this.ctx.vehicle.chassis?.setGravityScale(1, true);
  }

  // ───────────────────────────── loop ─────────────────────────────
  fixedUpdate(dt: number): void {
    this.pinStep();
    this.shots.fixedUpdate(dt);
  }

  postStep(dt: number): void {
    this.shots.postStep(dt);
  }

  update(dt: number, alpha: number): void {
    const { ctx } = this;
    if (!this.fixedBuilt) this.buildFixed();
    const realDt = ctx.engine.realDt;
    if (this.unloadCool > 0) this.unloadCool -= realDt;
    // nearest cannon + the drive-in trigger
    this.playerPos(_p);
    this.near = null;
    this.nearD = Infinity;
    for (const c of this.cannons) {
      const d = c.dist(_p);
      if (d < this.nearD) {
        this.nearD = d;
        this.near = c;
      }
    }
    if (!this.op && this.near && this.nearD < 30 && this.unloadCool <= 0 && !this.shotsBusy() && this.canOperate()) {
      this.near.mouthAtRest(_a, CC.restPitch * DEG);
      if (_a.distanceTo(_p) < CC.loadReach) this.load(this.near, 'drive');
    }
    const op = this.op;
    if (op) this.updateOp(op, dt, realDt);
    const lbl = this.op ? 'EXIT CANNON' : 'LOAD CANNON';
    if (lbl !== this.btnLbl) {
      this.btnLbl = lbl;
      this.btnLoad?.setLabel(lbl);
    }
    // idle cannons drift back to rest; recoil eases out; door + beacon animate
    for (const c of this.cannons) {
      if (c.recoil > 0) c.recoil = Math.max(0, c.recoil - realDt * CC.recoil * 0.9);
      if (op?.c !== c || op.meFired) {
        const busy = op?.c === c && op.meFired;
        if (!busy) {
          c.yaw = approachAngle(c.yaw, c.restYaw, CC.yawRate * DEG * dt);
          c.pitch = approach(c.pitch, CC.restPitch * DEG, CC.pitchRate * DEG * dt);
        }
      }
      c.pose(realDt);
    }
    this.pinWalker();
    this.shots.update(dt, alpha);
    // streaming focus on the lead projectile while CANNON CAM rides it
    const lead = this.shots.lead();
    if (this.focusOn) {
      if (lead && (lead.state === 'fly' || lead.after < 4)) this.shots.pos(lead, this.focusV);
      else this.setFocus(false);
    }
    // the director gets the impact when CANNON CAM is off
    if (!this.camOn && lead && lead.state === 'fly' && this.directorAsked !== lead.id && lead.t > lead.T - 2.2) {
      this.directorAsked = lead.id;
      ctx.director?.request({ position: this.shots.target(lead, new THREE.Vector3()), kind: 'carcannon.impact', radius: 30, predictedAt: Math.max(0.2, lead.T - lead.t), score: 2.6, duration: 4 });
    }
    // incoming whistle in the last 2.5 s
    let inc = 0;
    for (const f of this.shots.list) if (f.state === 'fly' && f.t > f.T - 2.5) inc = Math.max(inc, (f.t - (f.T - 2.5)) / 2.5);
    this.sound.incoming(inc);
  }

  private updateOp(op: Op, dt: number, realDt: number): void {
    const { ctx } = this;
    const inp = ctx.input;
    const c = op.c;
    const mine = !op.meFired;
    // input (the lent weapon controls)
    if (mine && op.phase !== 'pick') {
      if (inp.pressed('weapon.alt')) this.setArc(!op.high);
      if (inp.pressed('weapon.next') || inp.pressed('weapon.wheel')) this.cycleAmmo(1);
      if (inp.pressed('weapon.prev')) this.cycleAmmo(-1);
      if (inp.pressed('weapon.fire')) {
        if (op.phase === 'ready') this.startCount();
        else if (op.phase === 'aim' || op.phase === 'manual') op.queued = true;
      }
    }
    // manual aim: A/D swing, W/S range
    if (op.phase === 'manual' && mine) {
      const s = inp.state;
      const steer = ctx.game.mode === 'car' ? s.steer : s.moveX;
      const fwd = ctx.game.mode === 'car' ? s.throttle - s.brake : s.moveY;
      op.manualYaw -= steer * CC.yawRate * DEG * realDt * 1.4;
      op.manualRange = THREE.MathUtils.clamp(op.manualRange * Math.exp(fwd * realDt * 0.9), CC.minRange, op.absurd ? CC.absurdMax : CC.maxRange);
      const a = c.abs(_xz);
      const ax = a.x + Math.sin(op.manualYaw) * op.manualRange, az = a.z + Math.cos(op.manualYaw) * op.manualRange;
      const o = ctx.origin.offset;
      op.tx = ax;
      op.tz = az;
      op.ty = ctx.world.groundHeightAt(ax - o.x, az - o.z);
      op.hasTarget = true;
      op.name = 'hand-aimed';
      op.error = this.replan();
    }
    // barrel motion toward the plan
    let motion = 0;
    if (mine && (op.phase === 'aim' || op.phase === 'manual' || op.phase === 'ready') && op.hasTarget && !op.error) {
      const y0 = c.yaw, p0 = c.pitch;
      c.yaw = approachAngle(c.yaw, op.planYaw, CC.yawRate * DEG * dt);
      c.pitch = approach(c.pitch, op.planPitch, CC.pitchRate * DEG * dt);
      motion = (Math.abs(c.yaw - y0) + Math.abs(c.pitch - p0)) / Math.max(1e-4, (CC.yawRate + CC.pitchRate) * DEG * dt);
      const aligned = Math.abs(angleDiff(c.yaw, op.planYaw)) < 0.002 && Math.abs(c.pitch - op.planPitch) < 0.002;
      if (aligned && op.phase === 'aim') {
        op.phase = 'ready';
        ctx.events.emit('carcannon.aimed', { cannon: c.id });
      }
      if (aligned && op.queued) {
        op.queued = false;
        this.startCount();
      }
    }
    this.sound.groaning(motion, mine ? 1 : 0);
    // countdown 3-2-1 (game time: slow-mo stretches it)
    if (op.phase === 'count') {
      op.t += dt;
      const step = CC.countdownS / 3;
      const n = Math.min(3, Math.floor(op.t / step) + 1);
      if (n > op.count) {
        op.count = n;
        this.sound.klaxon(4 - n, 1);
        this.hud.countdown(String(4 - n));
        ctx.cameraRig.shake(0.08, 0.2);
      }
      c.beaconOn = Math.floor(op.t * 8) % 2 === 0;
      if (op.t >= CC.countdownS) {
        const salvo = op.salvo || (!op.auto && inp.held('weapon.fire'));
        this.fire(salvo);
      }
    } else if (op.phase === 'salvo') {
      op.salvoT += dt;
      c.beaconOn = Math.floor(op.salvoT * 6) % 2 === 0;
      if (op.salvoT >= CC.salvoGap) {
        op.salvoT -= CC.salvoGap;
        op.salvoLeft--;
        if (op.salvoLeft > 0) this.fireOne(true);
        if (op.salvoLeft <= 1) {
          op.phase = 'flight';
          op.afterT = 0;
          op.salvo = false;
          c.beaconOn = false;
        }
      }
    } else if (op.phase === 'flight') {
      if (this.shots.flying === 0) {
        op.afterT += dt;
        if (op.afterT > 4) {
          this.setFocus(false);
          if (op.meFired) {
            // you were the cannonball: the cannon is free; R gives you a fresh car
            this.op = null;
            c.doorWant = 1;
            this.unloadCool = 3;
          } else {
            op.phase = 'ready';
            op.auto = false;
            c.doorWant = 0;
            this.sound.slam(this.sound.near(c.group.position.x, c.group.position.y, c.group.position.z));
          }
        }
      }
    }
    // HUD (~10 Hz)
    this.hudT -= realDt;
    if (mine && this.hudT <= 0) {
      this.hudT = 0.1;
      this.drawHud(op);
    }
  }

  private drawHud(op: Op): void {
    const show = op.phase !== 'pick' && !op.meFired;
    this.hud.show(show);
    if (!show) return;
    const [al, ai] = AMMO_LABEL[op.ammo];
    const g = Math.abs(this.ctx.physics.world.gravity.y) || 14;
    let tgt = 'none — 🎯 pick one';
    let fl = '';
    if (op.hasTarget) {
      const a = op.c.abs(_xz);
      const R = Math.sqrt((op.tx - a.x) ** 2 + (op.tz - a.z) ** 2);
      tgt = `${esc(op.name)} · ${R >= 1000 ? (R / 1000).toFixed(1) + ' km' : Math.round(R) + ' m'}`;
      fl = op.error ? `<span class="cc-hot">${op.error}</span>` : `${Math.round(op.plan.T)} s · ${Math.round(Math.sqrt(op.plan.vh ** 2 + op.plan.vy ** 2) * 3.6)} km/h · apex ${Math.round((op.plan.vy * op.plan.vy) / (2 * g))} m`;
    }
    const status =
      op.phase === 'aim' ? 'AIMING…' : op.phase === 'ready' ? '<span class="cc-hot">READY — FIRE!</span>' : op.phase === 'manual' ? 'HAND AIM' : op.phase === 'count' ? 'FIRING' : op.phase === 'salvo' ? '<span class="cc-hot">CAR RAIN</span>' : op.phase === 'flight' ? 'IN FLIGHT' : '';
    const rows =
      `<b>AMMO</b><span>${ai} ${al}</span>` +
      `<b>ARC</b><span>${op.absurd ? 'ABSURD (30 km up)' : op.high ? `HIGH ${CC.highDeg}°` : `FLAT ${CC.flatDeg}°`}</span>` +
      `<b>TARGET</b><span>${tgt}</span>` +
      (fl ? `<b>FLIGHT</b><span>${fl}</span>` : '') +
      `<b>STATUS</b><span>${status}</span>`;
    const pad = this.ctx.input.lastDevice === 'gamepad';
    const hint = pad
      ? 'FIRE fire (hold = car rain) · ALT arc · WHEEL ammo · INTERACT exit'
      : 'J / click fire (hold = car rain) · I / right-click arc · [ ] ammo · F exit · 🎯 re-pick' + (op.phase === 'manual' ? ' · A/D swing · W/S range' : '');
    this.hud.set(`💥 ${op.c.name}`, rows, hint);
    this.hud.ladderAt(op.phase === 'manual' ? op.manualRange : -1);
  }

  /** Agent / Codex numbers. */
  info(): Record<string, unknown> {
    const op = this.op;
    const s = this.shots.stats;
    return {
      cannons: this.cannons.map((c) => {
        const a = c.abs({ x: 0, z: 0 });
        return { id: c.id, x: Math.round(a.x), z: Math.round(a.z), yawDeg: Math.round((c.yaw / DEG) * 10) / 10, pitchDeg: Math.round((c.pitch / DEG) * 10) / 10 };
      }),
      loaded: op ? { cannon: op.c.id, phase: op.phase, ammo: op.ammo, arc: op.absurd ? 'absurd' : op.high ? 'high' : 'flat', target: op.hasTarget ? { x: Math.round(op.tx), z: Math.round(op.tz), name: op.name } : null, flightS: Math.round(op.plan.T * 10) / 10, error: op.error || undefined } : null,
      flying: this.shots.flying,
      cam: this.camOn,
      fired: s.fired,
      impacts: s.impacts,
      lastMiss: s.lastMiss,
      lastHow: s.lastHow,
      paths: { contact: s.contact, ground: s.ground, end: s.end },
      lastAmmo: s.lastAmmo,
      lastSpeed: s.lastSpeed,
      lastFlightS: s.lastFlightS,
      streaming: this.prepLog,
      misses: this.shots.list.filter((f) => f.state === 'done' && f.miss >= 0).map((f) => Math.round(f.miss)),
    };
  }

  dispose(): void {
    this.unload('dispose');
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.shots.dispose();
    this.cam.stop();
    for (const c of this.cannons) c.dispose();
    this.cannons.length = 0;
    this.spawned.length = 0;
    this.hud.dispose();
    this.sound.dispose();
    this.btnLoad?.remove();
  }
}

/** Fixed-angle solve without the fallback ladder (the barrel is already there). */
function solveAngle0(g: number, R: number, h: number, theta: number, out: ArcPlan): ArcPlan | null {
  const c = Math.cos(theta);
  const den = 2 * c * c * (R * Math.tan(theta) - h);
  if (den <= 1e-6) return null;
  const v = Math.sqrt((g * R * R) / den);
  out.theta = theta;
  out.vh = v * c;
  out.vy = v * Math.sin(theta);
  out.T = R / Math.max(1e-3, out.vh);
  return out;
}

function approach(a: number, b: number, step: number): number {
  return a < b ? Math.min(b, a + step) : Math.max(b, a - step);
}

function angleDiff(a: number, b: number): number {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function approachAngle(a: number, b: number, step: number): number {
  const d = angleDiff(a, b);
  return Math.abs(d) <= step ? b : a + Math.sign(d) * step;
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (ch) => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : '&quot;'));
}
