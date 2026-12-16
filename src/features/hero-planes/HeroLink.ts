import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { SkyPlane } from '../../missiles/AirTraffic';
import { skySurface } from '../../missiles/ground';
import { kitOf } from '../hero-beams/kifx';
import { phrase } from '../hero/agent';
import { HIP } from '../hero/Controller';
import { skyPlanes } from '../hero/planeHit';
import type { HeroActionId, HeroCameraFn, HeroPower, HeroState, IHero } from '../hero/types';
import { CELL, RAMP } from '../../fx/textures';
import { Carry, bodyOf, type CarryEnd } from './Carry';
import { HP } from './config';
import { nearestOnBoxes } from './geo';
import { Ride, type RideEnd } from './Ride';
import type { PuppetSystem } from './Puppet';
import type { PuppetTargetSpec } from './types';

/**
 * H05 · the ki hero's side of HERO VS PLANES (owner T8): a HeroPower (priority 10: it sees FIRE / ALT / E before
 * H02's beam) that routes the hero's buttons to Carry (slice A) and Ride (slice B) and runs the hero's PUPPET flow:
 *  - E / BRAKE / GRAB: holding → throw where he aims · riding → lift the plane he stands on · a plane surface within
 *    30 m → grab it · the plane under the crosshair within 800 m → he dashes to it and grabs · else H01's slam.
 *  - FIRE: holding → throw · riding → punch what he faces · a picked puppet → send it.
 *  - ALT (hold): holding → snap it in half after 1 s. DOWN while holding: drag it down. Q while riding: stomp through.
 *  - G / L3 / POWER long-press: a picked puppet → send it to the crosshair (a building, the ground, another plane:
 *    up to 10 km, analytic beyond the streamed colliders) · a plane in the 6° cone within 10 km → pick it (the strings
 *    take it, it holds its course) · else the map flow. C during a puppet: plane cam ↔ hero cam.
 * Cameras: a pulled-back carry cam (the whole plane swinging behind him), a close ride cam (the horizon leans with
 * the bank, wind buffet), a 3 s throw cam on the thrown plane. Speed lines stream past on the wing. Phone: r3 reads
 * GRAB / THROW / LIFT, a 🪄 SEND context button while a puppet waits. `hero …` sub-commands for the video maker.
 */

const DEG = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const SLOW = 'heroPlanes.beat';

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _f = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });

export class HeroLink {
  readonly carry: Carry;
  readonly ride: Ride;
  hero: IHero | null = null;
  private removePower: (() => void) | null = null;
  /** The plane he dashes to (E on a crosshair plane), and for how long. */
  private dashId = -1;
  private dashT = 0;
  /** G picked this puppet (holding its course on the strings), waiting for a target. */
  pickedId = -1;
  /** Pad: L3 with nothing in the sights arms the pick (s left): FIRE picks the plane in the sights. */
  private armT = 0;
  /** Sky id the hero's sweeps keep ignoring after he let go / jumped off (s left); he cannot land back on it meanwhile. */
  private ignoreT = 0;
  private leftId = -1;
  /** FIRE presses swallowed right after a throw / a punch that ended the ride (FIRE auto-repeats at 8 / s). */
  private swallowT = 0;
  /** Slow-motion beat left (real s), −1 = none. */
  private slowT = -1;
  /** Throw cam: the plane, real seconds left. */
  private throwP: SkyPlane | null = null;
  private throwT = 0;
  private readonly camPos = new THREE.Vector3();
  private camInit = false;
  private readonly camRel = new THREE.Vector3();
  private camKind: '' | 'carry' | 'ride' | 'throw' = '';
  private labelT = 0;
  private streakT = 0;
  private hintRide = 0;
  private hintCarry = 0;
  private sendBtn: HudButtonHandle | null = null;
  private offs: (() => void)[] = [];
  /** The surprise: after a puppet hits, the string snaps home and his hand smokes for a second (s left). */
  private smokeT = 0;
  private smokeAcc = 0;
  private readonly tmpRes = { part: '' };
  /** Ride punches: one per 0.45 s (FIRE auto-repeats at 8 / s). */
  private punchT = 0;
  private readonly rayGroups = groups(G.PLAYER, G.WORLD | G.PARKED | G.PLANE | G.PROP | G.NPC);
  /** The sky plane the crosshair ray skips (the one he holds). */
  private skipSky = -1;
  private readonly raySkip = (col: RAPIER_T.Collider): boolean => {
    const t = this.ctx.physics.tagOf(col.handle);
    if (!t) return true;
    if (t.kind === 'water' || t.kind === 'debris') return false;
    return !(t.kind === 'plane' && this.skipSky >= 0 && (t.data as { sky?: number } | undefined)?.sky === this.skipSky);
  };
  stats = { picks: 0, sends: 0, dashes: 0 };

  private readonly power: HeroPower = {
    id: 'heroPlanes',
    priority: 10,
    fixedUpdate: (dt) => this.heroStep(dt),
    update: (dt) => this.heroFrame(dt),
    onAction: (a, ph) => this.onAction(a, ph),
    onReset: () => this.reset(),
    command: (args, raw) => this.command(args, raw),
    status: (out) => this.status(out),
  };

  constructor(
    private readonly ctx: GameContext,
    private readonly sys: PuppetSystem,
  ) {
    this.carry = new Carry(ctx, (why, p) => this.carryEnded(why, p));
    this.ride = new Ride(ctx, () => this.hero && this.onRideStart(this.hero), (why, id) => this.rideEnded(why, id), (scale, s) => this.beat(scale, s));
    // phone: SEND while a picked puppet waits for its target (the crosshair's), above the puppet cam button
    this.sendBtn = ctx.ui.addButton({
      id: 'heroPlanes.send', slot: 'context', label: 'SEND', icon: '🪄', modes: ['hero'], priority: 40,
      visible: () => this.pickedId >= 0, onPress: () => this.toast(this.send()),
    });
  }

  /** Feature init: plug into the hero (when the hero feature is on). */
  attach(): void {
    const h = this.ctx.hero;
    if (!h || this.hero) return;
    this.hero = h;
    this.removePower = h.addPower(this.power);
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('heroAction', (e) => {
        if (e.kind === 'puppetHit' && this.hero?.active) this.smokeT = 1.1;
      }),
      // a thrown / dragged plane hits while the throw cam watches: slow motion and a longer look at the fireball
      ev.on('planeImpact', (e) => {
        const p = this.throwP;
        if (!p || e.replay || this.camKind !== 'throw' || (e.tracked !== undefined && e.tracked !== p.tracked)) return;
        if (e.position.distanceToSquared(p.pos) > 200 * 200) return;
        this.beat(0.3, 1.1);
        this.throwT = Math.max(this.throwT, 2.6);
      }),
    );
    // C while a puppet flies and its camera is off: ride along again (with the cam on, the rig's C ends it)
    h.camCycleHook?.(() => {
      if (this.sys.flying > 0 && !this.sys.camOn) {
        this.toast(this.sys.setCam(true));
        return true;
      }
      return false;
    });
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    this.hero?.camCycleHook?.(null);
    const rp = this.removePower;
    this.removePower = null;
    if (rp) rp();
    this.sendBtn?.remove();
    this.sendBtn = null;
    this.releaseSlow();
  }

  get holding(): number {
    return this.carry.active ? this.carry.id : -1;
  }

  get riding(): number {
    return this.ride.active ? this.ride.id : -1;
  }

  // ─────────────────────────────── feature hooks ───────────────────────────────
  /** Feature fixed step (the hero may be gone: thrown planes still need their impact). */
  fixedUpdate(dt: number): void {
    this.carry.stepThrown(dt);
  }

  /** Feature postStep: the rider's pose from the body the plane's interpolator just captured. */
  postStep(): void {
    const h = this.hero;
    if (h && this.ride.active) this.ride.place(h);
  }

  /** Feature update (every frame while the world simulates): beats, the picked puppet's validity. */
  frame(realDt: number): void {
    if (this.slowT >= 0) {
      this.slowT -= realDt;
      if (this.slowT < 0) this.releaseSlow();
    }
    if (this.pickedId >= 0) {
      let alive = false;
      for (const s of this.sys.slots) if (s.flying && s.id === this.pickedId) alive = true;
      if (!alive) this.pickedId = -1;
    }
  }

  shift(dx: number, dz: number): void {
    this.carry.shift(dx, dz);
    this.ride.shift(dx, dz);
    this.camPos.x -= dx;
    this.camPos.z -= dz;
  }

  // ─────────────────────────────── the power ───────────────────────────────
  private heroStep(dt: number): void {
    const hero = this.hero;
    if (!hero?.active) return;
    if (this.ignoreT > 0) {
      this.ignoreT -= dt;
      if (this.ignoreT <= 0 && !this.carry.active && !this.ride.active) hero.ignoreSky?.(-1);
    }
    if (this.carry.active) {
      const st = this.ctx.input.state;
      this.carry.setDive(this.cmdDive || (this.ctx.input.enabled !== false && st.down > 0.5));
      if (this.cmdDive) this.steerDrag(hero);
      this.carry.step(hero, dt);
      return;
    }
    this.cmdDive = false;
    if (this.ride.active) {
      this.ride.step(hero, dt);
      return;
    }
    if (this.dashId >= 0) this.stepDash(hero, dt);
    if (!this.carry.active && hero.state.mode !== 'ground') this.ride.tryLand(hero, dt, 0, this.ignoreT > 0 ? this.leftId : -1);
  }

  private heroFrame(dt: number): void {
    const hero = this.hero;
    if (!hero?.active) return;
    const realDt = this.ctx.engine.realDt;
    if (this.punchT > 0) this.punchT -= realDt;
    if (this.swallowT > 0) this.swallowT -= realDt;
    if (this.armT > 0) this.armT -= realDt;
    // the phone's r3 button says what E does now (5 Hz)
    this.labelT -= realDt;
    if (this.labelT <= 0) {
      this.labelT = 0.2;
      if (this.carry.active) hero.grabLabel?.('THROW', '🫴');
      else if (this.ride.active) hero.grabLabel?.('LIFT', '✊');
      else if (this.planeInReach(hero, false) || this.crosshairPlane(hero, HP.grab.dashRange) >= 0) hero.grabLabel?.('GRAB', '✊');
      else hero.grabLabel?.(null);
    }
    // arms toward the grip while holding
    if (this.carry.active && this.carry.plane) {
      const p = this.carry.plane;
      _a.copy(this.carry.anchor).applyQuaternion(p.visual.root.quaternion).add(p.visual.root.position);
      hero.aimArms?.(_a);
    }
    if (this.ride.active) this.streaks(realDt);
    if (this.smokeT > 0) this.handSmoke(hero, realDt);
    void dt;
  }

  /** The string snapped home: wisps of smoke curl off his open hand, a few violet motes in them. */
  private handSmoke(hero: IHero, realDt: number): void {
    this.smokeT -= realDt;
    const k = kitOf(this.ctx);
    if (!k) return;
    this.smokeAcc += realDt * 28 * Math.max(0.3, this.smokeT);
    let n = Math.min(4, Math.floor(this.smokeAcc));
    this.smokeAcc -= n;
    hero.handPosition(_c);
    const hv = hero.state.velocity;
    const s = k.s;
    while (n-- > 0) {
      s.reset();
      s.x = _c.x + (Math.random() - 0.5) * 0.12;
      s.y = _c.y + (Math.random() - 0.5) * 0.1;
      s.z = _c.z + (Math.random() - 0.5) * 0.12;
      s.vx = hv.x * 0.6 + (Math.random() - 0.5) * 0.4;
      s.vy = hv.y * 0.6 + 0.6 + Math.random() * 0.8;
      s.vz = hv.z * 0.6 + (Math.random() - 0.5) * 0.4;
      s.drag = 1.6;
      s.life = 0.9 + Math.random() * 0.6;
      s.size0 = 0.08;
      s.size1 = 0.45 + Math.random() * 0.3;
      s.rot = Math.random() * 6.28;
      s.spin = (Math.random() - 0.5) * 2;
      s.turb = 0.4;
      s.cell = CELL.SMOKE_A;
      s.ramp = RAMP.SMOKE_LIGHT;
      s.tint(0.92, 0.88, 1, 0.55);
      k.main.emit(s, k.time);
      if (Math.random() < 0.35) {
        s.reset();
        s.x = _c.x;
        s.y = _c.y;
        s.z = _c.z;
        s.vx = hv.x + (Math.random() - 0.5) * 1.5;
        s.vy = hv.y + 0.5 + Math.random();
        s.vz = hv.z + (Math.random() - 0.5) * 1.5;
        s.life = 0.5;
        s.size0 = 0.05;
        s.size1 = 0.01;
        s.cell = CELL.SPARK;
        s.ramp = RAMP.SPARK;
        s.heat = 1.2;
        s.tint(0.75, 0.45, 1, 1);
        k.glow.emit(s, k.time);
      }
    }
  }

  private onAction(a: HeroActionId, phase: 'press' | 'release'): boolean {
    const hero = this.hero;
    if (!hero?.active) return false;
    // any attack takes the camera back from a puppet (movement never does)
    if (phase === 'press' && this.sys.camOn && (a === 'fire' || a === 'blast' || a === 'alt' || a === 'slam' || a === 'grab')) this.sys.setCam(false);
    switch (a) {
      case 'grab':
        if (phase !== 'press') return false;
        return this.grabPress(hero);
      case 'fire':
        if (phase !== 'press') return this.carry.active || this.ride.active;
        if (this.carry.active) {
          this.toast(this.throwAim(hero));
          this.swallowT = 0.35;
          return true;
        }
        if (this.ride.active) {
          if (this.punchT <= 0) {
            this.punchT = 0.45;
            this.toast(this.ride.punch(hero));
            if (!this.ride.active) this.swallowT = 0.45;
          }
          return true;
        }
        if (this.swallowT > 0) return true;
        if (this.pickedId >= 0) {
          this.toast(this.send());
          this.swallowT = 0.35;
          return true;
        }
        if (this.armT > 0) {
          // pad flow: FIRE picks the plane in the sights
          const id = this.pickCone(hero);
          if (id >= 0) {
            this.armT = 0;
            this.toast(this.pick(hero, id));
            this.swallowT = 0.35;
            return true;
          }
        }
        return false;
      case 'alt':
        if (!this.carry.active) return false;
        if (phase === 'press') this.carry.snapT = 0;
        else this.carry.snapT = -1;
        return true;
      case 'slam':
        if (phase !== 'press' || !this.ride.active) return false;
        // Q on the roof: stomp straight through it
        this.toast(this.ride.punchNamed(hero, 'through', 0));
        return true;
      case 'puppet':
        if (phase !== 'press') return true;
        this.toast(this.puppetPress(hero));
        return true;
      case 'blink':
      case 'dash':
        // he cannot blink off a wing he stands on without leaving it first
        if (this.ride.active && phase === 'press') this.ride.leave(hero, 'jump');
        return false;
      default:
        return false;
    }
  }

  private reset(): void {
    const hero = this.hero;
    if (this.carry.active) this.carry.drop();
    if (hero && this.ride.active) this.ride.leave(hero, 'reset', false);
    this.dashId = -1;
    this.cmdDive = false;
    hero?.flyTo?.(null);
    // a picked puppet keeps its last command (it holds its course) and flies on
    this.pickedId = -1;
    this.throwP = null;
    if (hero) {
      hero.limit?.('heroPlanes.carry', null);
      hero.ignoreSky?.(-1);
      hero.aimArms?.(null);
      hero.grabLabel?.(null);
      if (this.camKind) hero.cameraOverride(null);
    }
    this.camKind = '';
    this.releaseSlow();
  }

  // ─────────────────────────────── E ───────────────────────────────
  private grabPress(hero: IHero): boolean {
    if (this.carry.active) {
      this.toast(this.throwAim(hero));
      return true;
    }
    if (this.ride.active) {
      this.toast(this.lift(hero));
      return true;
    }
    // hovering just above a plane at its speed: stand on it (E E = lift it)
    if (hero.state.mode !== 'ground' && this.ride.tryLand(hero, 0, HP.ride.eRange)) return true;
    const near = this.planeInReach(hero, true);
    if (near) {
      this.toast(this.grabPlane(hero, near));
      return true;
    }
    const id = this.crosshairPlane(hero, HP.grab.dashRange);
    if (id >= 0) {
      // a far flight may still be data: real now
      try {
        this.ctx.skyTraffic?.pin(id, 30);
      } catch {
        /* sky gone */
      }
      this.dashId = id;
      this.dashT = HP.grab.dashS;
      this.stats.dashes++;
      hero.fovPunch?.(8);
      hero.shake?.(0.3);
      this.ctx.events.emit('heroAction', { kind: 'dash', position: hero.state.position, power: 1 });
      return true;
    }
    return false;
  }

  /** The nearest sky plane whose part boxes come within reach of the hero (grab = true: E's 30 m). */
  private planeInReach(hero: IHero, grab: boolean): SkyPlane | null {
    const ctx = this.ctx;
    const hp = hero.state.position;
    const reach = grab ? HP.grab.reach : HP.grab.reach * 1.5;
    let best: SkyPlane | null = null;
    let bd = reach;
    const list = skyPlanes(ctx);
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (p.gone || p.down) continue;
      const body = bodyOf(ctx, p);
      if (!body) continue;
      const root = p.visual.root;
      const R = Math.max(p.visual.dims.span, p.visual.dims.length) * 0.6 + reach;
      if (root.position.distanceToSquared(hp) > R * R) continue;
      _a.subVectors(hp, root.position).applyQuaternion(_qi.copy(root.quaternion).invert());
      const d = nearestOnBoxes(p.visual, root, _a, _b, this.tmpRes);
      if (d < bd) {
        bd = d;
        best = p;
      }
    }
    return best;
  }

  /** The sky plane under the crosshair (soft lock) within range: its id, −1 = none. */
  private crosshairPlane(hero: IHero, range: number): number {
    const t = hero.target;
    if (!t || t.kind !== 'plane' || !t.locked || typeof t.ref !== 'number' || t.distance > range) return -1;
    return t.ref;
  }

  private grabPlane(hero: IHero, p: SkyPlane, at?: THREE.Vector3): string {
    // the anchor: the point of the plane nearest his hand
    if (at) _c.copy(at);
    else hero.handPosition(_c);
    if (hero.state.mode === 'ground') {
      // lift off with it (a parked plane on the apron)
      _a.copy(hero.state.position);
      _a.y += 1.2;
      hero.teleport(_a, hero.state.velocity);
    }
    const r = this.carry.grab(hero, p, _c);
    if (r.startsWith('error')) return r;
    (hero.state as HeroState).grabbing = true;
    this.dashId = -1;
    hero.flyTo?.(null);
    // the catch: a ki flash at the grip, a beat of hit-stop, the camera pulls back
    hero.fovPunch?.(7);
    hero.shake?.(0.55);
    hero.strike?.('hook');
    this.beat(0.25, 0.18);
    this.ctx.events.emit('heroAction', { kind: 'grab', position: _c, id: p.id, size: p.visual.dims.span, power: 1 });
    this.startCam(hero, 'carry');
    if (this.hintCarry++ < 2) {
      const touch = this.ctx.input.lastDevice === 'touch';
      this.ctx.events.emit('toast', {
        text: touch ? '✊ Holding it · THROW throws where you aim · DOWN drags it down · hold ⚡ snaps it' : '✊ Holding it · E / click throws where you aim · Ctrl drags it down · hold right mouse: snap it in half',
        ms: 3800,
      });
    }
    return r;
  }

  private stepDash(hero: IHero, dt: number): void {
    const ctx = this.ctx;
    this.dashT -= dt;
    const p = ctx.skyTraffic?.byId(this.dashId) ?? null;
    if (!p || p.gone || this.dashT <= 0) {
      this.dashId = -1;
      hero.flyTo?.(null);
      if (this.dashT <= 0) this.toast('error: it got away');
      return;
    }
    const near = this.planeInReach(hero, true);
    if (near === p) {
      this.toast(this.grabPlane(hero, p));
      return;
    }
    // lead the plane: aim where it will be
    const pp = p.visual.root.position;
    const d = pp.distanceTo(hero.state.position);
    const speed = Math.max(HP.grab.dashSpeed * Math.sqrt(hero.powerScale()), p.vel.length() * 1.6);
    const tgo = Math.min(3, d / Math.max(30, speed));
    _a.copy(pp).addScaledVector(p.vel, tgo);
    hero.flyTo?.(_a, speed, 4, null);
  }

  // ─────────────────────────────── carry → throw / lift ───────────────────────────────
  /** Throw at the crosshair: its target within 3 km bends the arc (a plane soft lock = a mid-air). */
  private throwAim(hero: IHero): string {
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_f);
    let target: THREE.Vector3 | null = null;
    let kind: 'building' | 'ground' | 'water' | 'plane' = 'ground';
    let id = -1;
    // a plane soft-locked by the crosshair (not the one in his hands): a mid-air
    const t = hero.aimNow?.() ?? hero.target;
    if (t && t.kind === 'plane' && t.locked && typeof t.ref === 'number' && t.ref !== this.carry.id && t.distance < HP.grab.assist) {
      target = _b.copy(t.point);
      kind = 'plane';
      id = t.ref;
    } else {
      // the camera ray, skipping the plane he holds (it trails between the camera and him)
      const k = this.aimRay(this.carry.id, HP.grab.assist, _b);
      if (k) {
        target = _b;
        kind = k === 'building' ? 'building' : 'ground';
      }
    }
    return this.doThrow(hero, _f, target, target ? 1 : 0, kind, id);
  }

  /** The camera ray (≤ max m) skipping sky plane `skip`: its hit point → out and what it hit ('' = nothing). */
  private aimRay(skip: number, max: number, out: THREE.Vector3): string {
    const world = this.ctx.physics.world;
    if (!world) return '';
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_v);
    _ray.origin.x = cam.position.x + _v.x * 1.5;
    _ray.origin.y = cam.position.y + _v.y * 1.5;
    _ray.origin.z = cam.position.z + _v.z * 1.5;
    _ray.dir.x = _v.x;
    _ray.dir.y = _v.y;
    _ray.dir.z = _v.z;
    this.skipSky = skip;
    try {
      const hit = world.castRay(_ray, max, true, undefined, this.rayGroups, undefined, undefined, this.raySkip);
      if (!hit) return '';
      const t = hit.timeOfImpact;
      out.set(_ray.origin.x + _v.x * t, _ray.origin.y + _v.y * t, _ray.origin.z + _v.z * t);
      const k = this.ctx.physics.tagOf(hit.collider.handle)?.kind;
      return k === 'building' ? 'building' : k ?? 'ground';
    } catch {
      return '';
    } finally {
      this.skipSky = -1;
    }
  }

  private doThrow(hero: IHero, aim: THREE.Vector3, target: THREE.Vector3 | null, k: number, kind: 'building' | 'ground' | 'water' | 'plane', id: number, force = false): string {
    const p = this.carry.plane;
    hero.handPosition(_c);
    const r = this.carry.throw(hero, aim, target, k, kind, id, force);
    if (r.startsWith('error')) return r;
    hero.strike?.('uppercut');
    hero.fovPunch?.(10);
    hero.shake?.(0.6);
    this.beat(0.4, 0.35);
    this.ctx.events.emit('heroAction', { kind: 'throw', position: _c, id: p?.id, size: p?.visual.dims.span, power: 1 });
    // the throw cam: watch it fly for a moment
    if (p) {
      this.throwP = p;
      this.throwT = 3.2;
      this.startCam(hero, 'throw');
    }
    return r;
  }

  /** E while riding: lift the plane he stands on with ki (it becomes a carry, anchored under his feet). */
  private lift(hero: IHero): string {
    const p = this.ride.plane;
    if (!p || this.ride.piece) return 'error: nothing to lift';
    _f.copy(this.ride.pelvis);
    _f.y -= HIP;
    this.ride.leave(hero, 'lift');
    return this.grabPlane(hero, p, _f);
  }

  private carryEnded(why: CarryEnd, p: SkyPlane | null): void {
    const hero = this.hero;
    if (!hero) return;
    hero.limit?.('heroPlanes.carry', null);
    hero.aimArms?.(null);
    (hero.state as HeroState).grabbing = false;
    this.ignoreT = 0.8;
    this.leftId = p?.id ?? -1;
    this.cmdDive = false;
    hero.flyTo?.(null);
    if (this.camKind === 'carry') this.stopCam(hero);
    const at = this.carry.grip;
    if (why === 'drag') {
      hero.shake?.(0.6);
      hero.fovPunch?.(8);
      this.ctx.events.emit('heroAction', { kind: 'drag', position: at, id: p?.id, size: p?.visual.dims.span, power: 1 });
      // watch it hit the ground
      if (p) {
        this.throwP = p;
        this.throwT = 3;
        this.startCam(hero, 'throw');
      }
    } else if (why === 'snap') {
      hero.shake?.(0.9);
      hero.fovPunch?.(12);
      this.beat(0.3, 0.9);
      this.ctx.events.emit('heroAction', { kind: 'snap', position: at, id: p?.id, size: p?.visual.dims.span, power: 1 });
      try {
        const k = kitOf(this.ctx);
        this.ctx.fx.debrisBurst?.({ position: at, velocity: p?.vel ?? _v.set(0, 0, 0), count: 40, size: 0.7, kind: 'panel' });
        this.ctx.fx.debrisBurst?.({ position: at, velocity: p?.vel ?? _v.set(0, 0, 0), count: 26, size: 0.5, kind: 'cushion' });
        this.ctx.fx.mist?.(at, p?.vel ?? _v.set(0, 0, 0), 10);
        k?.flash(at.x, at.y, at.z, 2600, 7, 260, 0, 0.85, 0.6, 1);
      } catch (err) {
        reportError('[heroPlanes] snap fx failed', err);
      }
    } else if (why === 'broke') this.toast('💥 It broke apart in your hands');
  }

  private rideEnded(why: RideEnd, id: number): void {
    const hero = this.hero;
    if (!hero) return;
    this.ignoreT = why === 'lift' ? 0 : 0.8;
    this.leftId = id;
    if (this.camKind === 'ride') this.stopCam(hero);
    if (why === 'jump') this.ctx.events.emit('heroAction', { kind: 'takeoff', position: this.ride.pelvis, power: 0.7 });
  }

  // ─────────────────────────────── PUPPET (G) ───────────────────────────────
  private puppetPress(hero: IHero): string {
    if (this.pickedId >= 0) return this.send();
    const id = this.pickCone(hero);
    if (id >= 0) return this.pick(hero, id);
    // a pad: arm the pick first (FIRE takes the plane in the sights); a second L3 opens the map
    if (this.ctx.input.lastDevice === 'gamepad' && this.armT <= 0) {
      this.armT = 6;
      return '🪄 Puppet: aim at a plane, FIRE takes it (L3 again: the map)';
    }
    this.armT = 0;
    return this.sys.pickPlane() ? '🪄 Pick a plane on the map' : 'error: no plane under the crosshair (aim at one, or open the map)';
  }

  /** The strings take plane `id`: it holds its course until it is sent. */
  private pick(hero: IHero, id: number): string {
    const p = this.ctx.missiles?.sky.find((s) => s.id === id);
    const r = this.sys.puppet(id, { kind: 'hold', ax: p?.ax ?? 0, az: p?.az ?? 0, name: 'holding: G sends it' }, { cam: false });
    if (r.startsWith('error')) return r;
    this.pickedId = id;
    this.stats.picks++;
    hero.fovPunch?.(5);
    const dev = this.ctx.input.lastDevice;
    return `🪄 ${p?.name.split(' · ')[0] ?? 'Plane'} on the strings · aim at what it crashes into, ${dev === 'touch' ? 'tap 🪄 SEND' : dev === 'gamepad' ? 'FIRE / L3 sends it' : 'G / click sends it'}`;
  }

  /** The plane nearest the crosshair inside the pick cone (6°) and range (10 km), any tier; −1 = none. */
  private pickCone(hero: IHero): number {
    const ctx = this.ctx;
    const sky = ctx.missiles?.sky;
    if (!sky?.length) return -1;
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_f);
    const off = ctx.origin.offset;
    const cosMax = Math.cos(HP.puppet.pickCone * DEG);
    let best = -1;
    let bc = cosMax;
    for (const sp of sky) {
      if (sp.hit || sp.id === this.carry.id || sp.id === this.ride.id) continue;
      _a.set(sp.ax - off.x - cam.position.x, sp.alt - cam.position.y, sp.az - off.z - cam.position.z);
      const d = _a.length();
      if (d < 5 || d > HP.puppet.pickRange) continue;
      const c = _a.dot(_f) / d;
      if (c > bc) {
        bc = c;
        best = sp.id;
      }
    }
    // the soft lock (4°) agrees most of the time; it wins when it has one
    const t = hero.target;
    if (t && t.kind === 'plane' && t.locked && typeof t.ref === 'number' && t.distance <= HP.puppet.pickRange && t.ref !== this.carry.id && t.ref !== this.ride.id) best = t.ref;
    return best;
  }

  /** Send the picked puppet into what the crosshair shows (G / FIRE / 🪄 SEND). Report text. */
  send(): string {
    const hero = this.hero;
    if (this.pickedId < 0) return 'error: no puppet picked (G on a plane first)';
    if (!hero?.active) return 'error: become the hero first';
    const target = this.crosshairTarget(hero, this.pickedId);
    if (!target) return 'error: aim at what it should crash into (a building, the ground, another plane)';
    const id = this.pickedId;
    this.pickedId = -1;
    this.stats.sends++;
    return this.sys.puppet(id, target, { cam: true });
  }

  /**
   * What the crosshair shows as a puppet target: a soft-locked plane (mid-air), a building (its tallest point near the
   * hit: towers at 60 %), the ground / a car (that spot); beyond the streamed colliders an analytic march along the
   * view to targetRange. null = open sky.
   */
  crosshairTarget(hero: IHero, exclude: number): PuppetTargetSpec | null {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const t = hero.aimNow?.() ?? hero.target;
    if (t && t.kind === 'plane' && t.locked && typeof t.ref === 'number' && t.ref !== exclude) {
      const sp = ctx.missiles?.sky.find((s) => s.id === t.ref);
      if (sp) return { kind: 'plane', ax: sp.ax, az: sp.az, ay: sp.alt, name: `the ${sp.name.split(' · ')[0]} #${sp.id}`, id: String(sp.id) };
    }
    if (t && t.kind !== 'plane' && t.distance < HP.puppet.targetRange) {
      const ax = t.point.x + off.x, az = t.point.z + off.z;
      if (t.kind === 'building') return { kind: 'place', ax, az, hitY: t.point.y, name: 'that building' };
      return { kind: 'ground', ax, az, ay: t.point.y, name: t.kind === 'car' ? 'that car' : t.kind === 'npc' ? 'those people' : 'that spot' };
    }
    // nothing streamed there: march the view over the natural terrain
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_f);
    const o = cam.position;
    let prev = 0;
    const max = HP.puppet.targetRange;
    for (let d = 60; d <= max; d += d < 1000 ? 60 : 160) {
      const x = o.x + _f.x * d, y = o.y + _f.y * d, z = o.z + _f.z * d;
      if (y > skySurface(ctx, x, z)) {
        prev = d;
        continue;
      }
      // bisect between prev and d
      let lo = prev, hi = d;
      for (let i = 0; i < 7; i++) {
        const m = (lo + hi) * 0.5;
        if (o.y + _f.y * m > skySurface(ctx, o.x + _f.x * m, o.z + _f.z * m)) lo = m;
        else hi = m;
      }
      const px = o.x + _f.x * hi, pz = o.z + _f.z * hi;
      return { kind: 'ground', ax: px + off.x, az: pz + off.z, ay: skySurface(ctx, px, pz), name: `the spot ${(hi / 1000).toFixed(1)} km out` };
    }
    return null;
  }

  // ─────────────────────────────── cameras ───────────────────────────────
  private startCam(hero: IHero, kind: 'carry' | 'ride' | 'throw'): void {
    this.camKind = kind;
    this.camInit = false;
    hero.cameraOverride(this.camFn);
  }

  private stopCam(hero: IHero): void {
    this.camKind = '';
    hero.cameraOverride(null);
  }

  private readonly camFn: HeroCameraFn = (dt, out) => {
    const hero = this.hero;
    if (!hero?.active) return false;
    try {
      if (this.camKind === 'carry') return this.carryCam(hero, dt, out);
      if (this.camKind === 'ride') return this.rideCam(hero, dt, out);
      if (this.camKind === 'throw') return this.throwCam(hero, dt, out);
    } catch (err) {
      reportError('[heroPlanes] camera failed', err);
    }
    this.camKind = '';
    return false;
  };

  /** Pulled back so the whole plane swings in frame behind him; looks along his aim (the crosshair stays true). */
  private carryCam(hero: IHero, dt: number, out: { position: THREE.Vector3; quaternion: THREE.Quaternion; fov: number }): boolean {
    const p = this.carry.plane;
    if (!this.carry.active || !p) {
      this.camKind = '';
      return false;
    }
    const s = hero.state;
    const L = Math.max(10, Math.max(p.visual.dims.length, p.visual.dims.span));
    hero.centerOf?.(_c) ?? hero.handPosition(_c);
    _a.lerpVectors(_c, p.visual.root.position, 0.3);
    const cp = Math.cos(s.pitch);
    _f.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
    _v.copy(_f).multiplyScalar(-(L * 0.85 + 12));
    _v.y += L * 0.28 + 4;
    if (!this.camInit) {
      this.camRel.copy(_v);
      this.camInit = true;
    } else this.camRel.lerp(_v, 1 - Math.exp(-dt * 4));
    out.position.copy(_a).add(this.camRel);
    this.groundClamp(out.position);
    _e.set(s.pitch - 0.12, s.yaw + Math.PI, 0, 'YXZ');
    out.quaternion.setFromEuler(_e);
    out.fov = 64 + Math.min(14, s.speed / 18);
    return true;
  }

  /** Close behind him in the plane's frame: the horizon leans with the bank, the wind buffets the lens. */
  private rideCam(hero: IHero, dt: number, out: { position: THREE.Vector3; quaternion: THREE.Quaternion; fov: number }): boolean {
    const p = this.ride.plane;
    if (!this.ride.active || !p) {
      this.camKind = '';
      return false;
    }
    const s = hero.state;
    const C = HP.ride;
    hero.centerOf?.(_c) ?? hero.handPosition(_c);
    // the frame's up from the rendered visual (smooth), a piece from the ride's frame
    if (this.ride.piece) _q.copy(this.ride.frameQ);
    else _q.copy(p.visual.root.quaternion);
    _b.copy(UP).applyQuaternion(_q);
    const cp = Math.cos(s.pitch);
    _f.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
    _v.copy(_f).multiplyScalar(-C.camBack).addScaledVector(_b, C.camUp);
    if (!this.camInit) {
      this.camRel.copy(_v);
      this.camInit = true;
    } else this.camRel.lerp(_v, 1 - Math.exp(-dt * 7));
    out.position.copy(_c).add(this.camRel);
    this.groundClamp(out.position);
    // look along the aim, the camera's up halfway to the wing's up
    _a.copy(out.position).addScaledVector(_f, 30);
    _b.lerp(UP, 0.45).normalize();
    _m.lookAt(out.position, _a, _b);
    out.quaternion.setFromRotationMatrix(_m);
    // wind buffet (real time): grows with the airspeed
    const sp = this.ride.vel.length();
    const k = Math.min(1, sp / 260) * (this.ride.crouch ? 0.5 : 1);
    const t = performance.now() * 0.001;
    _e.set(k * 0.006 * Math.sin(t * 31.7), k * 0.005 * Math.sin(t * 27.3 + 1.1), k * 0.008 * Math.sin(t * 19.9 + 2.3), 'YXZ');
    out.quaternion.multiply(_q.setFromEuler(_e));
    out.fov = C.camFov + Math.min(10, sp / 30);
    return true;
  }

  /** A few seconds behind him watching the thrown / dragged plane; any look input ends it. */
  private throwCam(hero: IHero, dt: number, out: { position: THREE.Vector3; quaternion: THREE.Quaternion; fov: number }): boolean {
    const p = this.throwP;
    this.throwT -= dt;
    const inp = this.ctx.input.state;
    if (!p || this.throwT <= 0 || Math.abs(inp.lookX) + Math.abs(inp.lookY) > 6) {
      this.camKind = '';
      this.throwP = null;
      return false;
    }
    hero.centerOf?.(_c) ?? hero.handPosition(_c);
    const at = p.gone ? null : p.pos;
    if (!at) {
      this.camKind = '';
      return false;
    }
    _f.subVectors(at, _c);
    const d = _f.length();
    if (d < 1) return true;
    _f.multiplyScalar(1 / d);
    _v.copy(_f).multiplyScalar(-14);
    _v.y += 5;
    if (!this.camInit) {
      this.camPos.copy(_c).add(_v);
      this.camInit = true;
    } else this.camPos.lerp(_a.copy(_c).add(_v), 1 - Math.exp(-dt * 5));
    out.position.copy(this.camPos);
    this.groundClamp(out.position);
    _a.lerpVectors(_c, at, 0.7);
    _m.lookAt(out.position, _a, UP);
    out.quaternion.setFromRotationMatrix(_m);
    out.fov = 58;
    return true;
  }

  private groundClamp(p: THREE.Vector3): void {
    try {
      const g = this.ctx.world.groundHeightAt(p.x, p.z);
      if (Number.isFinite(g) && p.y < g + 0.6) p.y = g + 0.6;
    } catch {
      /* no ground */
    }
  }

  // ─────────────────────────────── spectacle ───────────────────────────────
  /** Speed lines: thin bright streaks flowing past the rider (the fx glow pool, 0 extra draw calls). */
  private streaks(realDt: number): void {
    const k = kitOf(this.ctx);
    if (!k) return;
    const v = this.ride.vel;
    const sp = v.length();
    if (sp < 40) return;
    const rate = HP.ride.streaks * Math.min(1.6, sp / 250) * k.q;
    this.streakT += realDt * rate;
    let n = Math.min(8, Math.floor(this.streakT));
    this.streakT -= n;
    const c = this.ride.pelvis;
    const s = k.s;
    const iv = 1 / sp;
    // a frame around the flight direction
    _f.copy(v).multiplyScalar(iv);
    _b.copy(UP).cross(_f);
    if (_b.lengthSq() < 1e-4) _b.set(1, 0, 0);
    _b.normalize();
    _c.crossVectors(_f, _b);
    while (n-- > 0) {
      // long thin lines moving with the plane, a little slower: they drift back past him, drawn along the flight
      const a = Math.random() * Math.PI * 2;
      const r = 1.6 + Math.random() * 6;
      const ox = Math.cos(a) * r, oy = Math.sin(a) * r * 0.75;
      const ahead = -6 + Math.random() * 18;
      const keep = 0.86 + Math.random() * 0.08;
      s.reset();
      s.x = c.x + _b.x * ox + _c.x * oy + _f.x * ahead;
      s.y = c.y + _b.y * ox + _c.y * oy + _f.y * ahead;
      s.z = c.z + _b.z * ox + _c.z * oy + _f.z * ahead;
      s.vx = v.x * keep;
      s.vy = v.y * keep;
      s.vz = v.z * keep;
      s.life = 0.45;
      s.size0 = 0.035;
      s.size1 = 0.02;
      s.stretch = 0.016;
      s.cell = CELL.SPARK;
      s.ramp = RAMP.SPARK;
      s.heat = 0.4;
      s.tint(0.85, 0.9, 1, 0.4);
      k.glow.emit(s, k.time);
    }
  }

  /** A slow-motion beat (punches, the catch, the snap): scale for `seconds` (real). */
  private beat(scale: number, seconds: number): void {
    this.ctx.game.holdTimeScale(SLOW, scale);
    this.slowT = Math.max(this.slowT, seconds);
  }

  private releaseSlow(): void {
    this.slowT = -1;
    this.ctx.game.holdTimeScale(SLOW, null);
  }

  // ─────────────────────────────── video maker ───────────────────────────────
  /** Commands set this: DOWN held (drag it down) until he lets go. */
  private cmdDive = false;

  /** `hero drag down`: fly him at the ground ahead / below at the carry cap (the plane swings below and leads). */
  private steerDrag(hero: IHero): void {
    const s = hero.state;
    _a.copy(s.position);
    _a.x += s.velocity.x * 0.8;
    _a.z += s.velocity.z * 0.8;
    _a.y = skySurface(this.ctx, _a.x, _a.z) - 50;
    hero.flyTo?.(_a, 1e4, 1, null);
  }

  private command(args: string[], raw: string): string | null {
    const sub = args[0];
    const hero = this.hero;
    if (!hero) return null;
    const ctx = this.ctx;
    const rest = args.slice(1).join(' ');
    switch (sub) {
      case 'grab': {
        const what = rest || 'nearest plane';
        if (what.includes('ship')) return 'error: no ships to grab yet (SH01–SH05 pending) · hero grab nearest plane';
        const id = what === 'nearest plane' || what === 'plane' || what === 'nearest' ? this.nearestPlaneId(hero, 20000) : Number(what.replace(/^#/, ''));
        if (!Number.isFinite(id) || id < 0) return 'error: no plane in the sky within 20 km (traffic lists them)';
        const p = ctx.skyTraffic?.pin(id, 120) ?? null;
        if (!p || p.gone) return `error: no sky plane #${id} ("traffic" lists them)`;
        // blink beside it (a streak of ki), then catch it by the nearest point
        if (this.ride.active) this.ride.leave(hero, 'teleport', false);
        const vis = p.visual;
        _a.set(0, vis.dims.height * 0.5 + 6, -vis.dims.length * 0.15).applyQuaternion(vis.root.quaternion).add(vis.root.position);
        hero.teleport(_a, p.vel);
        hero.look?.(vis.root.position);
        return this.grabPlane(hero, p, _a);
      }
      case 'throw': {
        if (!this.carry.active) return 'error: holding nothing (hero grab nearest plane)';
        const words = args[1] === 'at' ? phrase(args, 2) : phrase(args, 1);
        if (!words.length) return this.throwAim(hero);
        const name = hero.lookWords?.(words, _b) ?? null;
        if (!name) return `error: nothing called "${words.join(' ')}" to throw at`;
        _f.subVectors(_b, hero.state.position).normalize();
        const t = hero.aimNow?.();
        const kind = t?.kind === 'building' ? 'building' : 'ground';
        // a named target always connects (any range: a lob of ≤ 14 s)
        return `${this.doThrow(hero, _f, _b, 1, kind, -1, true)} → ${name}`;
      }
      case 'drag': {
        if (!this.carry.active) return 'error: holding nothing (hero grab nearest plane)';
        this.cmdDive = true;
        return '⬇ dragging it into the ground';
      }
      case 'snap': {
        if (!this.carry.active) return 'error: holding nothing (hero grab nearest plane)';
        this.carry.snap(hero);
        return '💥 snapped in half';
      }
      case 'lift':
        return this.ride.active ? this.lift(hero) : 'error: not riding a plane (hero ride wing left)';
      case 'release':
      case 'drop': {
        if (this.carry.active) {
          this.carry.drop();
          return 'let go: it falls';
        }
        if (this.ride.active) {
          this.ride.leave(hero, 'jump');
          return 'jumped off';
        }
        return this.sys.release();
      }
      case 'ride': {
        const where = rest || 'top';
        const id = this.nearestPlaneId(hero, 20000);
        if (id < 0) return 'error: no plane in the sky within 20 km';
        const p = ctx.skyTraffic?.pin(id, 120) ?? null;
        if (!p || p.gone || !bodyOf(ctx, p)) return 'error: that plane could not be reached';
        if (this.carry.active) this.carry.drop();
        if (this.ride.active) this.ride.leave(hero, 'teleport', false);
        const vis = p.visual;
        let part = 'fuselageCenter';
        if (where.includes('left')) part = vis.partByName.wingL2 ? 'wingL2' : 'wingL1';
        else if (where.includes('right')) part = vis.partByName.wingR2 ? 'wingR2' : 'wingR1';
        else if (where.includes('tail')) part = vis.partByName.tailplaneL ? 'tailplaneL' : 'fuselageRear';
        const info = vis.partByName[part] ?? vis.partByName.fuselageCenter ?? vis.parts[0];
        if (!info) return 'error: no deck on that plane';
        // stand inboard of the box centre (engines hang under the inner wing: within punching reach)
        _a.set(info.boxCenter.x * (part.startsWith('wing') ? 0.75 : 1), info.boxCenter.y + info.halfExtents.y, info.boxCenter.z);
        _b.set(_a.x, _a.y + HIP, _a.z).applyQuaternion(vis.root.quaternion).add(vis.root.position);
        hero.teleport(_b, p.vel);
        this.ride.enter(hero, p, _a, info.name);
        return `🛩 riding the ${p.name.split(' · ')[0]} (${part})`;
      }
      case 'punch': {
        const w = args[1];
        if (w !== 'engine' && w !== 'wing' && w !== 'through' && w !== 'tail' && !(this.ride.active && !w)) return null; // H01's punch
        if (!this.ride.active) return 'error: not riding a plane (hero ride wing left)';
        if (!w) return this.ride.punch(hero);
        if (w === 'engine') return this.ride.punchNamed(hero, 'engine', Number(args[2] ?? 1) || 1);
        if (w === 'wing') return this.ride.punchNamed(hero, `wing ${args[2] === 'right' ? 'right' : 'left'}`, 0);
        return this.ride.punchNamed(hero, w, 0);
      }
      case 'puppet': {
        if (!args[1]) return this.puppetPress(hero);
        if (args[1] === 'send') return this.send();
        return ctx.commands.exec(`puppet ${args.slice(1).join(' ')}`);
      }
      default:
        void raw;
        return null;
    }
  }

  private nearestPlaneId(hero: IHero, range: number): number {
    const sky = this.ctx.missiles?.sky;
    if (!sky?.length) return -1;
    const off = this.ctx.origin.offset;
    const hp = hero.state.position;
    let best = -1;
    let bd = range;
    for (const p of sky) {
      if (p.hit || this.sys.slots.some((s) => s.flying && s.id === p.id)) continue;
      const d = Math.sqrt((p.ax - off.x - hp.x) ** 2 + (p.alt - hp.y) ** 2 + (p.az - off.z - hp.z) ** 2);
      if (d < bd) {
        bd = d;
        best = p.id;
      }
    }
    return best;
  }

  private status(out: Record<string, unknown>): void {
    const c = this.carry;
    const r = this.ride;
    out.holding = c.active && c.plane ? { id: c.id, type: c.plane.type, part: c.part, speed: Math.round(c.plane.speed), dive: c.dive } : null;
    out.riding = r.active && r.plane ? { id: r.id, part: r.part, piece: !!r.piece, crouch: r.crouch, speed: Math.round(r.vel.length()) } : null;
    out.puppets = this.sys.puppets();
    out.puppetPick = this.pickedId >= 0 ? this.pickedId : null;
    out.planes = { ...c.stats, ...r.stats, ...this.stats };
  }

  private toast(r: string): void {
    if (!r) return;
    const err = r.startsWith('error');
    this.ctx.events.emit('toast', { text: err ? `⚠ ${r.replace(/^error:?\s*/, '')}` : r, ms: err ? 2000 : 2400 });
  }

  /** Riding: show the hint the first times and start the ride cam (Ride.enter is also called by tryLand). */
  onRideStart(hero: IHero): void {
    this.dashId = -1;
    hero.flyTo?.(null);
    this.punchT = 0.3;
    this.startCam(hero, 'ride');
    hero.fovPunch?.(6);
    hero.shake?.(0.35);
    this.ctx.events.emit('heroAction', { kind: 'ride', position: hero.state.position, id: this.ride.id, power: 1 });
    if (this.hintRide++ < 2) {
      const touch = this.ctx.input.lastDevice === 'touch';
      this.ctx.events.emit('toast', {
        text: touch ? '🛩 On the wing · stick walks · DOWN crouch · FIRE punch engine / wing / roof · LIFT · UP jumps off' : '🛩 On the wing · WASD walk · Ctrl crouch · click: punch engine / wing / roof · E lifts it · Space jumps off',
        ms: 4200,
      });
    }
  }
}
