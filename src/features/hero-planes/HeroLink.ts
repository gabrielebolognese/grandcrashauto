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
import { floorOf } from './crash';
import { nearestOnBoxes, topAt } from './geo';
import { Ride, type RideEnd } from './Ride';
import type { PuppetSystem } from './Puppet';
import { SHIP_STRINGS, type PuppetStrings } from './Strings';
import { TapPick } from './TapPick';
import type { PuppetTargetSpec } from './types';
import { ShipLift, type ShipAimKind, type ShipEnd } from './ShipLift';
import { type ShipInfoLike, nearestOnShip, realShip, shipDims, shipOfCollider, shipsOf } from './shipLink';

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

/** Which of T7's ship hooks this build has (status / the video maker). */
function shipsApi(ctx: GameContext): string {
  const s = shipsOf(ctx);
  if (!s) return 'none';
  return ['list', s.grab ? 'grab' : '', s.split ? 'split' : '', s.damage ? 'damage' : '', s.ram ? 'ram' : ''].filter(Boolean).join(' ');
}

export class HeroLink {
  readonly carry: Carry;
  readonly ride: Ride;
  /** Slice D: ships (T7's SH01–SH03) lifted, carried, snapped, thrown. */
  readonly ships: ShipLift;
  /** Phone: tap a plane / ship on screen, then the target. */
  readonly tap: TapPick;
  /** The ship he dashes to (E on a crosshair ship), '' = none; the hull's sweeps stay ignored for shipIgnoreT s. */
  private dashShip = '';
  private shipIgnoreT = 0;
  /** `hero grab nearest ship` on a far (data) ship: he blinked next to it; grab it as soon as it is real (s left). */
  private pendShip = '';
  private pendT = 0;
  hero: IHero | null = null;
  private removePower: (() => void) | null = null;
  /** The plane he dashes to (E on a crosshair plane), and for how long. */
  private dashId = -1;
  private dashT = 0;
  /** G picked this puppet (holding its course on the strings), waiting for a target. */
  pickedId = -1;
  /** Slice D: G picked this ship (it sails on, on the strings), waiting for the coast it rams; '' = none. */
  pickedShip = '';
  /** Ship puppets: the strings from his hand (picked: ≤ 60 s, ramming: shown 25 s while it steams at the coast). */
  private readonly shipPups = Array.from({ length: SHIP_STRINGS }, () => ({ id: '', name: '', t: 0, ram: false, flash: 0 }));
  private readonly sHand = new THREE.Vector3();
  private readonly sEnd = new THREE.Vector3();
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
  private camKind: '' | 'carry' | 'ride' | 'throw' | 'ship' | 'shipThrow' = '';
  /** Ship throw cam: the thrown slot (−1 = none), real seconds left. */
  private shipThrowI = -1;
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
  /** The sky plane / ship the crosshair ray skips (the one he holds). */
  private skipSky = -1;
  private skipShip = '';
  private readonly raySkip = (col: RAPIER_T.Collider): boolean => {
    const t = this.ctx.physics.tagOf(col.handle);
    if (!t) return true;
    if (t.kind === 'water' || t.kind === 'debris') return false;
    if (this.skipShip && shipOfCollider(this.ctx, col.handle) === this.skipShip) return false;
    return !(t.kind === 'plane' && this.skipSky >= 0 && (t.data as { sky?: number } | undefined)?.sky === this.skipSky);
  };
  private hintShip = 0;
  stats = { picks: 0, sends: 0, dashes: 0, ships: 0 };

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
    this.ships = new ShipLift(ctx, (why, name) => this.shipEnded(why, name), (pos, water, slot) => this.shipImpacted(pos, water, slot));
    this.tap = new TapPick(ctx);
    // phone: SEND while a picked puppet waits for its target (the crosshair's), above the puppet cam button
    this.sendBtn = ctx.ui.addButton({
      id: 'heroPlanes.send', slot: 'context', label: 'SEND', icon: '🪄', modes: ['hero'], priority: 40,
      visible: () => this.pickedId >= 0 || !!this.pickedShip,
      onPress: () => this.toast(this.pickedId < 0 && this.pickedShip && this.hero ? this.sendShip(this.hero) : this.send()),
    });
  }

  /** Feature init: plug into the hero (when the hero feature is on). */
  attach(): void {
    const h = this.ctx.hero;
    if (!h || this.hero) return;
    this.hero = h;
    this.removePower = h.addPower(this.power);
    this.tap.attach();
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
    this.ships.clear();
    this.tap.dispose();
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

  /**
   * H06: out of the cabin through the popped window, the hero grabs the root of sky plane `id`'s `side` wing and tears
   * the whole wing off: he rides the falling wing (H05 ride on the wreck piece: Space / E jumps off), the plane rolls.
   */
  ripWing(id: number, side: 'L' | 'R'): string {
    const ctx = this.ctx;
    const hero = this.hero;
    if (!hero?.active) return 'error: the hero is not active';
    const p = ctx.skyTraffic?.pin(id, 120) ?? null;
    if (!p || p.gone || !bodyOf(ctx, p)) return 'error: that plane could not be reached';
    const vis = p.visual;
    const part = `wing${side}1`;
    const info = vis.partByName[part];
    if (!info || info.object.parent !== vis.root) return 'error: that wing is gone already';
    if (this.carry.active) this.carry.drop();
    if (this.ride.active) this.ride.leave(hero, 'teleport', false);
    // the wing root: just outboard of the fuselage side, on the wing's top
    const fus = vis.partByName.fuselageCenter;
    const sx = Math.sign(info.boxCenter.x) || (side === 'L' ? 1 : -1);
    const x = fus ? sx * Math.min(Math.abs(info.boxCenter.x), fus.halfExtents.x + 1.4) : info.boxCenter.x * 0.5;
    const top = topAt(info, x, info.boxCenter.z, 0.5);
    _a.set(x, top === top ? top : info.boxCenter.y + info.halfExtents.y, info.boxCenter.z);
    _b.set(_a.x, _a.y + HIP, _a.z).applyQuaternion(vis.root.quaternion).add(vis.root.position);
    hero.teleport(_b, p.vel);
    this.ride.enter(hero, p, _a, part);
    this.ride.place(hero);
    return this.ride.punchNamed(hero, side === 'L' ? 'wing left' : 'wing right', 0);
  }

  // ─────────────────────────────── feature hooks ───────────────────────────────
  /** Feature fixed step (the hero may be gone: thrown planes still need their impact). */
  fixedUpdate(dt: number): void {
    this.carry.stepThrown(dt);
    this.ships.stepThrown(dt);
  }

  /** Feature postStep: the rider's pose from the body the plane's interpolator just captured. */
  postStep(): void {
    const h = this.hero;
    if (h && this.ride.active) this.ride.place(h);
  }

  /** Feature update (every frame while the world simulates): beats, the picked puppet's validity. */
  frame(realDt: number, dt = realDt): void {
    this.ships.frame(dt, realDt);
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
    this.ships.shift(dx, dz);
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
    if (this.shipIgnoreT > 0) {
      this.shipIgnoreT -= dt;
      if (this.shipIgnoreT <= 0 && !this.ships.active) hero.ignoreShip?.('');
    }
    if (this.ships.active) {
      const st = this.ctx.input.state;
      this.ships.dive = this.cmdDive || (this.ctx.input.enabled !== false && st.down > 0.5);
      if (this.cmdDive) this.steerDrag(hero);
      this.ships.step(hero, dt);
      return;
    }
    if (this.dashShip) this.stepDashShip(hero, dt);
    if (this.pendShip) {
      this.pendT -= dt;
      const info = realShip(this.ctx, this.pendShip);
      if (info) {
        this.pendShip = '';
        this.toast(this.grabShipNow(hero, info));
      } else if (this.pendT <= 0) {
        this.pendShip = '';
        this.toast('error: the ship did not come close enough to lift');
      }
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
      if (this.carry.active || this.ships.active) hero.grabLabel?.('THROW', '🫴');
      else if (this.ride.active) hero.grabLabel?.('LIFT', '✊');
      else if (this.planeInReach(hero, false) || this.crosshairPlane(hero, HP.grab.dashRange) >= 0) hero.grabLabel?.('GRAB', '✊');
      else if (shipsOf(this.ctx)?.grab && (this.shipInReach(hero, 1.5) || this.crosshairShip(hero, HP.ships.dashRange))) hero.grabLabel?.('GRAB', '⚓');
      else hero.grabLabel?.(null);
    }
    // both arms up under the keel while he holds a ship
    if (this.ships.active && this.ships.gripPoint(_a)) hero.aimArms?.(_a);
    // arms toward the grip while holding
    if (this.carry.active && this.carry.plane) {
      const p = this.carry.plane;
      _a.copy(this.carry.anchor).applyQuaternion(p.visual.root.quaternion).add(p.visual.root.position);
      hero.aimArms?.(_a);
    }
    if (this.ride.active) this.streaks(realDt);
    if (this.smokeT > 0) this.handSmoke(hero, realDt);
    if (this.tap.poll(realDt)) this.toast(this.onTap(hero));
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
        if (phase !== 'press') return this.carry.active || this.ride.active || this.ships.active;
        if (this.ships.active) {
          if (this.swallowT <= 0) {
            this.toast(this.throwShipAim(hero));
            this.swallowT = 0.35;
          }
          return true;
        }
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
        if (this.pickedShip) {
          this.toast(this.sendShip(hero));
          this.swallowT = 0.35;
          return true;
        }
        if (this.armT > 0) {
          // pad flow: FIRE picks the plane (else the ship) in the sights
          const id = this.pickCone(hero);
          if (id >= 0) {
            this.armT = 0;
            this.toast(this.pick(hero, id));
            this.swallowT = 0.35;
            return true;
          }
          const sid = shipsOf(this.ctx)?.ram ? this.pickShipCone(hero) : '';
          if (sid) {
            this.armT = 0;
            this.toast(this.pickShip(hero, sid));
            this.swallowT = 0.35;
            return true;
          }
        }
        return false;
      case 'alt':
        if (this.ships.active) {
          if (phase === 'press') this.ships.snapT = 0;
          else this.ships.snapT = -1;
          return true;
        }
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
    // the held ship falls; thrown ones fly on to their impact (the feature step flies them)
    if (this.ships.active) this.ships.drop(hero ?? undefined);
    this.dashShip = '';
    this.shipThrowI = -1;
    hero?.ignoreShip?.('');
    hero?.pose?.(null);
    if (this.carry.active) this.carry.drop();
    if (hero && this.ride.active) this.ride.leave(hero, 'reset', false);
    this.dashId = -1;
    this.cmdDive = false;
    hero?.flyTo?.(null);
    // a picked puppet keeps its last command (it holds its course) and flies on
    this.pickedId = -1;
    this.pickedShip = '';
    this.tap.off();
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
    if (this.ships.active) {
      this.toast(this.throwShipAim(hero));
      return true;
    }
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
    // a ship's hull within reach (T7's ships, once they can be held): lift it
    const canLift = !!shipsOf(this.ctx)?.grab;
    const ship = canLift ? this.shipInReach(hero, 1) : null;
    if (ship) {
      this.toast(this.grabShip(hero, ship));
      return true;
    }
    const id = this.crosshairPlane(hero, HP.grab.dashRange);
    if (id < 0 && canLift) {
      const sid = this.crosshairShip(hero, HP.ships.dashRange);
      if (sid) {
        const info = realShip(this.ctx, sid);
        if (info) {
          const heavy = this.ships.tooHeavy(hero, info);
          if (heavy) {
            this.toast(heavy);
            return true;
          }
        }
        this.dashShip = sid;
        this.dashId = -1;
        this.dashT = HP.grab.dashS + 4;
        this.stats.dashes++;
        hero.fovPunch?.(8);
        hero.shake?.(0.3);
        this.ctx.events.emit('heroAction', { kind: 'dash', position: hero.state.position, power: 1 });
        return true;
      }
    }
    if (id >= 0) {
      // a far flight may still be data: real now
      try {
        this.ctx.skyTraffic?.pin(id, 30);
      } catch {
        /* sky gone */
      }
      this.dashId = id;
      this.dashShip = '';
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

  // ─────────────────────────────── ships (slice D) ───────────────────────────────
  /** The nearest real ship whose hull comes within reach × k of the hero (SH01's REUSED info: use it at once). */
  private shipInReach(hero: IHero, k: number): ShipInfoLike | null {
    const ships = shipsOf(this.ctx);
    if (!ships) return null;
    let list: readonly ShipInfoLike[];
    try {
      list = ships.list();
    } catch {
      return null;
    }
    const hp = hero.state.position;
    const reach = HP.ships.reach * k;
    let best: ShipInfoLike | null = null;
    let bd = reach;
    for (let i = 0; i < list.length; i++) {
      const sh = list[i];
      const vis = sh.visual;
      if (!vis || !sh.body) continue;
      const root = vis.root;
      const d = shipDims(vis);
      const R = Math.max(d.L, d.B, d.H) * 0.6 + reach;
      if (root.position.distanceToSquared(hp) > R * R) continue;
      _a.subVectors(hp, root.position).applyQuaternion(_qi.copy(root.quaternion).invert());
      const dist = nearestOnShip(vis, _a, _b);
      if (dist < bd) {
        bd = dist;
        best = sh;
      }
    }
    return best;
  }

  /** The ship under the crosshair (its collider on the hero's ray, else the real ship nearest the view within 3° + its
   *  size) within range: its id, '' = none. */
  private crosshairShip(hero: IHero, range: number): string {
    const ctx = this.ctx;
    const ships = shipsOf(ctx);
    if (!ships) return '';
    const t = hero.target;
    if (t && typeof t.ref === 'number' && t.kind !== 'plane' && t.distance <= range) {
      const id = shipOfCollider(ctx, t.ref);
      if (id) return id;
    }
    let list: readonly ShipInfoLike[];
    try {
      list = ships.list();
    } catch {
      return '';
    }
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_f);
    let best = '';
    let bc = -1;
    for (let i = 0; i < list.length; i++) {
      const sh = list[i];
      const vis = sh.visual;
      if (!vis || !sh.body) continue;
      _a.subVectors(vis.root.position, cam.position);
      const d = _a.length();
      if (d < 1 || d > range + 150) continue;
      const c = _a.dot(_f) / d;
      const cosMax = Math.cos(Math.min(0.5, 3 * DEG + Math.atan((shipDims(vis).L * 0.5) / d) * 0.6));
      if (c > cosMax && c > bc) {
        bc = c;
        best = sh.id;
      }
    }
    return best;
  }

  /** The nearest ship of any tier (ABSOLUTE positions) within range m of the hero, else null (REUSED info). */
  private nearestShip(hero: IHero, range: number): ShipInfoLike | null {
    const ships = shipsOf(this.ctx);
    if (!ships) return null;
    let list: readonly ShipInfoLike[];
    try {
      list = ships.list();
    } catch {
      return null;
    }
    const off = this.ctx.origin.offset;
    const hx = hero.state.position.x + off.x, hz = hero.state.position.z + off.z;
    let best: ShipInfoLike | null = null;
    let bd = range * range;
    for (let i = 0; i < list.length; i++) {
      const sh = list[i];
      const d = (sh.ax - hx) * (sh.ax - hx) + (sh.az - hz) * (sh.az - hz);
      if (d < bd) {
        bd = d;
        best = sh;
      }
    }
    return best;
  }

  private grabShip(hero: IHero, info: ShipInfoLike): string {
    const r = this.ships.grab(hero, info);
    if (r.startsWith('error')) return r;
    (hero.state as HeroState).grabbing = true;
    this.dashShip = '';
    this.dashId = -1;
    this.shipIgnoreT = 0;
    hero.flyTo?.(null);
    hero.fovPunch?.(9);
    hero.shake?.(0.8);
    hero.pose?.('raiseOrb', false);
    this.beat(0.3, 0.35);
    const d = this.ships.dims;
    // the plunge: he dives in beside the hull, the lift starts under the keel
    if (this.ships.phase === 'lift') {
      const wy = this.ships.waterY;
      _c.copy(hero.state.position);
      if (wy === wy) _c.y = wy;
      try {
        this.ctx.fx.splash?.({ position: _c, velocity: _v.set(0, -30, 0), size: 4 });
      } catch {
        /* fx gone */
      }
    }
    this.ctx.events.emit('heroAction', { kind: 'shipGrab', position: hero.state.position, size: d?.L, power: Math.min(1, (d?.massT ?? 1000) / 150000) });
    this.startCam(hero, 'ship');
    if (this.hintShip++ < 2) {
      const dev = this.ctx.input.lastDevice;
      this.ctx.events.emit('toast', {
        text: dev === 'touch' ? '⚓ Holding a ship · THROW throws it where you aim · DOWN slams it in · hold ⚡ snaps it in two'
          : dev === 'gamepad' ? '⚓ Holding a ship · BRAKE / FIRE throws it where you aim · DOWN slams it in · hold ALT snaps it'
            : '⚓ Holding a ship · E / click throws it where you aim · Ctrl slams it in · hold right mouse: snap it in two',
        ms: 4200,
      });
    }
    return r;
  }

  /** Dash to a crosshair ship: fly at its hull (the point nearest him), grab when it is in reach. */
  private stepDashShip(hero: IHero, dt: number): void {
    this.dashT -= dt;
    const info = realShip(this.ctx, this.dashShip);
    if (!info || this.dashT <= 0) {
      this.dashShip = '';
      hero.flyTo?.(null);
      if (this.dashT <= 0) this.toast('error: could not reach the ship');
      return;
    }
    const near = this.shipInReach(hero, 1);
    if (near && near.id === this.dashShip) {
      this.toast(this.grabShip(hero, near));
      return;
    }
    const vis = info.visual!;
    const root = vis.root;
    _a.subVectors(hero.state.position, root.position).applyQuaternion(_qi.copy(root.quaternion).invert());
    nearestOnShip(vis, _a, _b);
    _b.applyQuaternion(root.quaternion).add(root.position);
    hero.flyTo?.(_b, HP.grab.dashSpeed * Math.sqrt(hero.powerScale()), 6, null);
  }

  /** Throw the held ship at the crosshair: its hit within 3 km bends the arc onto it. */
  private throwShipAim(hero: IHero): string {
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_f);
    let target: THREE.Vector3 | null = null;
    let kind: ShipAimKind = 'ground';
    this.skipShip = this.ships.id;
    const k = this.aimRay(-1, HP.ships.assist, _b);
    this.skipShip = '';
    if (k) {
      target = _b;
      kind = k === 'building' ? 'building' : 'ground';
    }
    return this.doShipThrow(hero, _f, target, target ? 1 : 0, kind);
  }

  private doShipThrow(hero: IHero, aim: THREE.Vector3, target: THREE.Vector3 | null, k: number, kind: ShipAimKind, force = false): string {
    const d = this.ships.dims;
    hero.handPosition(_c);
    const r = this.ships.throw(hero, aim, target, k, kind, force);
    if (r.startsWith('error')) return r;
    hero.strike?.('uppercut');
    hero.fovPunch?.(12);
    hero.shake?.(0.9);
    this.beat(0.35, 0.45);
    this.ctx.events.emit('heroAction', { kind: 'shipThrow', position: _c, size: d?.L, power: 1 });
    this.shipThrowI = this.ships.lastThrown;
    this.throwT = 4.5;
    this.startCam(hero, 'shipThrow');
    return r;
  }

  private shipEnded(why: ShipEnd, name: string): void {
    const hero = this.hero;
    const at = this.ships.tearAt;
    if (why === 'snap') {
      // the tear: a slow-motion beat, a bang, steel and steam from midships (whether or not it came apart)
      this.beat(0.25, 1.1);
      hero?.shake?.(1);
      hero?.fovPunch?.(14);
      this.ctx.events.emit('heroAction', { kind: 'shipSnap', position: at, size: this.ships.dims?.L, power: 1 });
      try {
        const k = kitOf(this.ctx);
        _v.set(0, 0, 0);
        this.ctx.fx.debrisBurst?.({ position: at, velocity: _v, count: 60, size: 1.4, kind: 'metal' });
        this.ctx.fx.debrisBurst?.({ position: at, velocity: _v, count: 30, size: 1.1, kind: 'panel' });
        this.ctx.fx.steam?.(at, 8);
        this.ctx.fx.mist?.(at, _v, 14);
        k?.flash(at.x, at.y, at.z, 3200, 6, 420, 0, 1, 0.8, 0.6);
      } catch (err) {
        reportError('[heroPlanes] ship snap fx failed', err);
      }
      // the fallback (no split): he still holds what is left
      if (this.ships.active) {
        this.toast(shipsOf(this.ctx)?.split ? '💥 It held: the hull cracked' : '💥 Hull cracked (ships split in two once T7\'s sinking lands)');
        return;
      }
      this.toast(`💥 ${name} snapped in two`);
    }
    if (!hero) return;
    (hero.state as HeroState).grabbing = false;
    hero.aimArms?.(null);
    hero.pose?.(null);
    this.shipIgnoreT = 1.5;
    this.cmdDive = false;
    hero.flyTo?.(null);
    if (this.camKind === 'ship') this.stopCam(hero);
    if (why === 'slam') {
      hero.shake?.(0.7);
      hero.fovPunch?.(10);
      this.ctx.events.emit('heroAction', { kind: 'drag', position: hero.state.position, size: this.ships.dims?.L, power: 1 });
      this.shipThrowI = this.ships.lastThrown;
      this.throwT = 3.5;
      this.startCam(hero, 'shipThrow');
    } else if (why === 'lost') this.toast(`⚓ ${name} came apart in your hands`);
  }

  private shipImpacted(pos: THREE.Vector3, water: boolean, slot: number): void {
    if (this.camKind === 'shipThrow' && slot >= 0 && slot === this.shipThrowI) {
      this.beat(0.3, 1.3);
      this.throwT = Math.max(this.throwT, 3);
    }
    const hero = this.hero;
    if (hero?.active) {
      const d = hero.state.position.distanceTo(pos);
      hero.shake?.(Math.min(1, 300 / Math.max(60, d)));
    }
    this.ctx.events.emit('heroAction', { kind: 'shipSmash', position: pos, size: water ? 1 : 0, power: 1 });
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

  /** The camera ray (≤ max m; along `dir` = a tap, else the view) skipping sky plane `skip`: its hit point → out and
   *  what it hit ('' = nothing). */
  private aimRay(skip: number, max: number, out: THREE.Vector3, dir?: THREE.Vector3): string {
    const world = this.ctx.physics.world;
    if (!world) return '';
    const cam = this.ctx.engine.camera;
    if (dir) _v.copy(dir);
    else cam.getWorldDirection(_v);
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
    if (this.pickedShip) return this.sendShip(hero);
    // the crosshair right on a hull: that ship (once T7's helm can steer it)
    const canRam = !!shipsOf(this.ctx)?.ram;
    const t = hero.target;
    const direct = canRam && t && typeof t.ref === 'number' && t.kind !== 'plane' ? shipOfCollider(this.ctx, t.ref) : '';
    if (direct) return this.pickShip(hero, direct);
    const touch = this.ctx.input.lastDevice === 'touch';
    const id = this.pickCone(hero);
    if (id >= 0) {
      const r = this.pick(hero, id);
      if (touch && !r.startsWith('error')) this.tap.arm('target', 15);
      return r;
    }
    const sid = canRam ? this.pickShipCone(hero) : '';
    if (sid) {
      const r = this.pickShip(hero, sid);
      if (touch && !r.startsWith('error')) this.tap.arm('target', 15);
      return r;
    }
    // a phone: tap the plane / ship on screen (a second POWER: the map)
    if (touch && this.tap.mode !== 'source') {
      this.tap.arm('source', 10);
      return `🪄 Puppet: tap a plane${canRam ? ' or a ship' : ''} on screen (POWER again: the map)`;
    }
    this.tap.off();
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

  /** A tap on the 3D view while the phone pick is armed (TapPick): pick the plane / ship there, then the target. */
  private onTap(hero: IHero): string {
    const tp = this.tap;
    if (tp.mode === 'source') {
      const id = tp.planeAt(48, this.carry.id);
      if (id >= 0) {
        const r = this.pick(hero, id);
        if (!r.startsWith('error')) {
          tp.arm('target', 15);
          return '🪄 On the strings · now tap what it crashes into';
        }
        return r;
      }
      const sid = shipsOf(this.ctx)?.ram ? tp.shipAt(48) : '';
      if (sid) {
        const r = this.pickShip(hero, sid);
        if (!r.startsWith('error')) {
          tp.arm('target', 15);
          return '🪄 On the strings · now tap the coast it rams';
        }
        return r;
      }
      return 'error: nothing there · tap right on a plane (POWER again: the map)';
    }
    // target
    tp.off();
    const t = this.tapTarget(hero);
    if (!t) return 'error: tap the ground, a building or a coast';
    if (this.pickedId >= 0) {
      const id = this.pickedId;
      this.pickedId = -1;
      this.stats.sends++;
      return this.sys.puppet(id, t, { cam: true });
    }
    if (this.pickedShip) {
      const sid = this.pickedShip;
      this.pickedShip = '';
      return this.rammingShip(sid, t.ax, t.az, t.name);
    }
    return 'error: nothing on the strings';
  }

  /** What the last tap points at: a plane near the finger (a mid-air, planes only), a building / the ground, else the
   *  natural terrain along the tap ray (≤ 10 km). */
  private tapTarget(hero: IHero): PuppetTargetSpec | null {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    if (this.pickedId >= 0) {
      const pid = this.tap.planeAt(36, this.pickedId);
      const sp = pid >= 0 ? ctx.missiles?.sky.find((x) => x.id === pid) : undefined;
      if (sp) return { kind: 'plane', ax: sp.ax, az: sp.az, ay: sp.alt, name: `the ${sp.name.split(' · ')[0]} #${sp.id}`, id: String(sp.id) };
    }
    const k = this.aimRay(this.pickedId, HP.puppet.targetRange, _b, this.tap.dir);
    if (k) {
      const ax = _b.x + off.x, az = _b.z + off.z;
      return k === 'building' ? { kind: 'place', ax, az, hitY: _b.y, name: 'that building' } : { kind: 'ground', ax, az, ay: _b.y, name: 'that spot' };
    }
    void hero;
    return this.marchTarget(ctx.engine.camera.position, this.tap.dir);
  }

  // ─────────────────────────────── PUPPET ships (slice D: T7's helm rams them into a coast) ───────────────────────────────
  /** The ship (any tier) nearest the crosshair inside the pick cone (6° + its size) within 10 km; '' = none. */
  private pickShipCone(hero: IHero): string {
    const ctx = this.ctx;
    const ships = shipsOf(ctx);
    if (!ships) return '';
    let list: readonly ShipInfoLike[];
    try {
      list = ships.list();
    } catch {
      return '';
    }
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_f);
    const off = ctx.origin.offset;
    let best = '';
    let bc = -1;
    for (let i = 0; i < list.length; i++) {
      const sh = list[i];
      if (sh.visual) _a.copy(sh.visual.root.position);
      else {
        _a.set(sh.ax - off.x, 0, sh.az - off.z);
        _a.y = skySurface(ctx, _a.x, _a.z) + 10;
      }
      _a.sub(cam.position);
      const d = _a.length();
      if (d < 5 || d > HP.puppet.pickRange) continue;
      const half = sh.visual ? shipDims(sh.visual).L * 0.5 : 60;
      const c = _a.dot(_f) / d;
      if (c > Math.cos(Math.min(0.6, HP.puppet.pickCone * DEG + Math.atan(half / d))) && c > bc) {
        bc = c;
        best = sh.id;
      }
    }
    void hero;
    return best;
  }

  private shipName(id: string): string {
    try {
      return shipsOf(this.ctx)?.get(id)?.name || `ship ${id}`;
    } catch {
      return `ship ${id}`;
    }
  }

  /** A free ship-string slot (the oldest when all are taken). */
  private shipSlot(id: string): (typeof this.shipPups)[number] {
    let k = 0;
    for (let i = 0; i < this.shipPups.length; i++) {
      const p = this.shipPups[i];
      if (p.id === id) return p;
      if (!p.id) k = i;
      else if (this.shipPups[k].id && p.t > this.shipPups[k].t) k = i;
    }
    return this.shipPups[k];
  }

  /** G on a ship: the strings take it (it sails on); G / FIRE / 🪄 SEND sends it ramming the crosshair's coast. */
  private pickShip(hero: IHero, id: string): string {
    const name = this.shipName(id);
    if (!shipsOf(this.ctx)?.ram) return `error: ${name} on the strings needs T7's ship helm (coming): throw it instead (E on it)`;
    if (this.pickedShip && this.pickedShip !== id) {
      for (const p of this.shipPups) if (p.id === this.pickedShip && !p.ram) p.id = '';
    }
    this.pickedShip = id;
    const sl = this.shipSlot(id);
    sl.id = id;
    sl.name = name;
    sl.t = 0;
    sl.ram = false;
    sl.flash = 1;
    hero.fovPunch?.(5);
    this.ctx.events.emit('heroAction', { kind: 'puppet', position: hero.state.position, power: 0.8 });
    const dev = this.ctx.input.lastDevice;
    return `🪄 ${name} on the strings · aim at a coast (a beach, the harbour, a town), ${dev === 'touch' ? 'tap 🪄 SEND' : dev === 'gamepad' ? 'FIRE / L3 sends it' : 'G / click sends it'} ramming`;
  }

  /** Send the picked ship at the crosshair's coast / place (T7's helm at flank speed, beaching on arrival). */
  sendShip(hero: IHero): string {
    const id = this.pickedShip;
    if (!id) return 'error: no ship on the strings (G on a ship first)';
    const t = this.crosshairTarget(hero, -1);
    if (!t) return 'error: aim at a coast or a place for it to ram';
    this.pickedShip = '';
    return this.rammingShip(id, t.ax, t.az, t.name);
  }

  /** Any mode (map card, `puppet ship …`): ship `id` rams the ABSOLUTE point (ax, az). Report text. */
  rammingShip(id: string, ax: number, az: number, where: string): string {
    const ships = shipsOf(this.ctx);
    const name = this.shipName(id);
    if (!ships) return 'error: no ships in this world yet';
    // T7's helm (`ships.ram`, v324); a build without it answers here
    if (!ships.ram) return `error: ramming needs T7's ship helm (coming with SH02): ${name} sails on`;
    let ok = false;
    try {
      ok = ships.ram(id, ax, az);
    } catch (err) {
      reportError('[heroPlanes] ships.ram failed', err);
    }
    if (!ok) return `error: ${name} will not answer the helm`;
    const sl = this.shipSlot(id);
    sl.id = id;
    sl.name = name;
    sl.t = 0;
    sl.ram = true;
    sl.flash = 1;
    this.stats.ships++;
    this.ctx.events.emit('heroAction', { kind: 'puppet', position: this.hero?.state.position ?? this.ctx.control.handoff().position, power: 1 });
    return `🪄 ${name} rams ${where} at flank speed`;
  }

  /** The map flow for a ship: pick the place / spot it rams. */
  pickShipTargetFor(id: string, name: string): boolean {
    const M = this.ctx.features.map;
    if (!M) return false;
    return M.pickTarget(
      ['place', 'ground'],
      (t) => {
        if (t) this.toast(this.rammingShip(id, t.ax, t.az, t.name));
      },
      { title: `Pick where ${name} rams`, icon: '🪄', hint: this.ctx.input.lastDevice === 'touch' ? 'Tap a coast, a beach, a town' : undefined },
    );
  }

  /** PuppetSystem.update, before the strings are written: one violet string per puppeted ship from his hand. */
  shipStringsFrame(strings: PuppetStrings, realDt: number): void {
    const hero = this.hero;
    const handOk = !!hero?.active;
    if (handOk) hero!.handPosition(this.sHand);
    for (let k = 0; k < this.shipPups.length; k++) {
      const sp = this.shipPups[k];
      if (!sp.id) {
        strings.shipString(k, null, null, 0);
        continue;
      }
      sp.t += realDt;
      sp.flash = Math.max(0, sp.flash - realDt / 0.6);
      const life = sp.ram ? 25 : 60;
      if (sp.t > life || !this.shipEnd(sp.id, this.sEnd)) {
        if (this.pickedShip === sp.id) this.pickedShip = '';
        sp.id = '';
        strings.shipString(k, null, null, 0);
        continue;
      }
      if (!handOk) {
        strings.shipString(k, null, null, 0);
        continue;
      }
      strings.shipString(k, this.sHand, this.sEnd, Math.min(1, (life - sp.t) / 2.5), sp.flash);
    }
  }

  /** Where a ship string ends: the real hull's deck centre (rendered), else its far position on the water. */
  private shipEnd(id: string, out: THREE.Vector3): boolean {
    const ships = shipsOf(this.ctx);
    if (!ships) return false;
    let info: ShipInfoLike | null = null;
    try {
      info = ships.get(id);
    } catch {
      info = null;
    }
    if (!info) return false;
    if (info.visual) {
      const d = shipDims(info.visual);
      out.set(0, d.y1 * 0.6, 0).applyQuaternion(info.visual.root.quaternion).add(info.visual.root.position);
      return true;
    }
    const off = this.ctx.origin.offset;
    out.set(info.ax - off.x, 0, info.az - off.z);
    out.y = skySurface(this.ctx, out.x, out.z) + 12;
    return true;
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
    return this.marchTarget(cam.position, _f);
  }

  /** March from o along unit d over the natural terrain / sea (≤ targetRange): the first spot below it, else null. */
  private marchTarget(o: THREE.Vector3, dir: THREE.Vector3): PuppetTargetSpec | null {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    if (dir !== _f) _f.copy(dir);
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
  private startCam(hero: IHero, kind: 'carry' | 'ride' | 'throw' | 'ship' | 'shipThrow'): void {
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
      if (this.camKind === 'ship') return this.shipCam(hero, dt, out);
      if (this.camKind === 'shipThrow') return this.shipThrowCam(hero, dt, out);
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

  /** Holding a ship: far enough back that the whole hull and the hero under it fit; looks along his aim. */
  private shipCam(hero: IHero, dt: number, out: { position: THREE.Vector3; quaternion: THREE.Quaternion; fov: number }): boolean {
    const sl = this.ships;
    const hold = sl.hold;
    if (!sl.active || !hold || !sl.dims) {
      this.camKind = '';
      return false;
    }
    const d = sl.dims;
    const s = hero.state;
    const L = Math.max(12, d.L, d.B * 1.5);
    hero.centerOf?.(_c) ?? hero.handPosition(_c);
    _a.lerpVectors(_c, hold.visual.root.position, 0.45);
    const cp = Math.cos(s.pitch);
    _f.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
    _v.copy(_f).multiplyScalar(-(L * 0.62 + 30));
    _v.y += L * 0.1 + 8;
    if (!this.camInit) {
      this.camRel.copy(_v);
      this.camInit = true;
    } else this.camRel.lerp(_v, 1 - Math.exp(-dt * 3));
    out.position.copy(_a).add(this.camRel);
    this.floorClamp(out.position, 2.5);
    _e.set(s.pitch - 0.1, s.yaw + Math.PI, 0, 'YXZ');
    out.quaternion.setFromEuler(_e);
    out.fov = 62 + Math.min(12, s.speed / 15);
    return true;
  }

  /** A thrown ship: from behind him toward it, held through the impact (slow motion when it lands). */
  private shipThrowCam(hero: IHero, dt: number, out: { position: THREE.Vector3; quaternion: THREE.Quaternion; fov: number }): boolean {
    const i = this.shipThrowI;
    this.throwT -= dt;
    const inp = this.ctx.input.state;
    if (i < 0 || this.throwT <= 0 || Math.abs(inp.lookX) + Math.abs(inp.lookY) > 6) {
      this.camKind = '';
      this.shipThrowI = -1;
      return false;
    }
    const th = this.ships.thrown[i];
    const at = th.pos;
    const L = th.dims?.L ?? 60;
    hero.centerOf?.(_c) ?? hero.handPosition(_c);
    _f.subVectors(at, _c);
    const dd = _f.length();
    if (dd < 1) return true;
    _f.multiplyScalar(1 / dd);
    _v.copy(_f).multiplyScalar(-(18 + L * 0.25));
    _v.y += 6 + L * 0.06;
    if (!this.camInit) {
      this.camPos.copy(_c).add(_v);
      this.camInit = true;
    } else this.camPos.lerp(_a.copy(_c).add(_v), 1 - Math.exp(-dt * 4));
    out.position.copy(this.camPos);
    this.floorClamp(out.position, 2);
    _a.lerpVectors(_c, at, 0.75);
    _m.lookAt(out.position, _a, UP);
    out.quaternion.setFromRotationMatrix(_m);
    out.fov = 56;
    return true;
  }

  /** Above the ground AND the sea (the ship cams sit low over the water). */
  private floorClamp(p: THREE.Vector3, m: number): void {
    const f = floorOf(this.ctx, p.x, p.z);
    if (p.y < f.y + m) p.y = f.y + m;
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
        if (what.includes('ship')) return this.grabShipCommand(hero, what);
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
        if (this.ships.active) {
          const sw = args[1] === 'at' ? phrase(args, 2) : phrase(args, 1);
          if (!sw.length) return this.throwShipAim(hero);
          const sname = hero.lookWords?.(sw, _b) ?? null;
          if (!sname) return `error: nothing called "${sw.join(' ')}" to throw it at`;
          _f.subVectors(_b, hero.state.position).normalize();
          const st = hero.aimNow?.();
          // a named target always connects (any range: a lob of at most 14 s)
          return `${this.doShipThrow(hero, _f, _b, 1, st?.kind === 'building' ? 'building' : 'ground', true)} → ${sname}`;
        }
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
      case 'drag':
      case 'slam': {
        if (sub === 'slam' && !this.ships.active) return null; // H01's slam
        if (!this.carry.active && !this.ships.active) return 'error: holding nothing (hero grab nearest plane)';
        this.cmdDive = true;
        return this.ships.active ? '⬇ slamming it into the ground' : '⬇ dragging it into the ground';
      }
      case 'snap': {
        if (this.ships.active) {
          if (this.ships.phase === 'lift') return 'error: still lifting it out of the sea (wait a moment)';
          this.ships.snap(hero);
          return this.ships.active ? '💥 cracked it (it held together)' : '💥 snapped in two';
        }
        if (!this.carry.active) return 'error: holding nothing (hero grab nearest plane)';
        this.carry.snap(hero);
        return '💥 snapped in half';
      }
      case 'lift':
        return this.ride.active ? this.lift(hero) : 'error: not riding a plane (hero ride wing left)';
      case 'release':
      case 'drop': {
        if (this.ships.active) {
          this.ships.drop(hero);
          return 'let go: it falls';
        }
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

  /** `hero grab nearest ship` / `hero grab ship <id>`: blink beside its hull at the waterline and lift it (the command
   *  powers up to Violet when it is too heavy: one line for the video maker). */
  private grabShipCommand(hero: IHero, what: string): string {
    const ctx = this.ctx;
    const ships = shipsOf(ctx);
    if (!ships) return 'error: no ships in this world yet (T7\'s fleet, SH01)';
    // T7's grab hook (v324); a build without it answers here
    if (!ships.grab) return 'error: lifting ships needs the ship physics hook (T7, coming): "hero status" → ships.api lists what this build has';
    const m = /ship\s+#?(\S+)/.exec(what);
    const want = m && m[1] !== 'nearest' ? m[1] : '';
    let info: ShipInfoLike | null = null;
    try {
      info = want ? ships.get(want) : this.nearestShip(hero, 30000);
    } catch {
      info = null;
    }
    if (!info) return want ? `error: no ship ${want} ("ships" lists them)` : 'error: no ship within 30 km ("ships" lists them, "ship spawn tanker" makes one)';
    const off = ctx.origin.offset;
    if (!info.visual || !info.body) {
      // still far (data): blink next to it; the fleet makes it real near the camera, then he grabs it
      _a.set(info.ax - off.x - 160, 40, info.az - off.z);
      const f = floorOf(ctx, _a.x, _a.z);
      _a.y = f.y + 40;
      hero.teleport(_a);
      _b.set(info.ax - off.x, f.y + 10, info.az - off.z);
      hero.look?.(_b);
      this.pendShip = info.id;
      this.pendT = 6;
      return `⚓ blinked beside ${info.name}: lifting it as soon as it is close`;
    }
    return this.grabShipNow(hero, info);
  }

  /** The command's grab of a real ship: power up if it is too heavy, blink beside its hull at the waterline, lift. */
  private grabShipNow(hero: IHero, ship: ShipInfoLike): string {
    const ctx = this.ctx;
    let info: ShipInfoLike | null = ship;
    const id = info.id;
    if (this.ships.tooHeavy(hero, info)) {
      hero.command(['form', 'violet'], 'hero form violet');
      info = realShip(ctx, id);
      if (!info) return 'error: the ship is gone';
      const heavy = this.ships.tooHeavy(hero, info);
      if (heavy) return heavy;
    }
    if (this.carry.active) this.carry.drop();
    if (this.ride.active) this.ride.leave(hero, 'teleport', false);
    // beside the hull at the waterline, abeam the centre of mass
    const vis = info.visual!;
    const d = shipDims(vis);
    const root = vis.root;
    _a.set(d.x1 + 3, vis.waterlineY + 1, 0).applyQuaternion(root.quaternion).add(root.position);
    hero.teleport(_a, _v.set(0, 0, 0));
    hero.look?.(root.position);
    return this.grabShip(hero, info);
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
    out.shipPick = this.pickedShip || null;
    out.shipPuppets = this.shipPups.filter((p) => !!p.id).map((p) => ({ id: p.id, name: p.name, ramming: p.ram, age: Math.round(p.t) }));
    out.planes = { ...c.stats, ...r.stats, ...this.stats };
    const sl = this.ships;
    out.ship = sl.active ? { id: sl.id, name: sl.name, type: sl.type, phase: sl.phase, tonnes: Math.round(sl.dims?.massT ?? 0), speed: Math.round(sl.vel.length()), snapping: sl.snapT >= 0 } : null;
    out.ships = { ...sl.stats, thrown: sl.thrown.filter((t) => !!t.hold).length, api: shipsApi(this.ctx) };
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
