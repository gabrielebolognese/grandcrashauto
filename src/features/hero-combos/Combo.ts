import * as THREE from 'three';
import RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { len2, len3 } from '../../npc/nogc';
import { phrase } from '../hero/agent';
import { HIP, worldGravity } from '../hero/Controller';
import type { FoeHit, FoeHitKind } from '../hero/foes';
import { STRIKE_RATE } from '../hero/HeroBody';
import { onCraterGround } from '../hero/HeroFx';
import { HeroSystem } from '../hero/HeroSystem';
import { breakAt, nearestPart, skyPlaneById } from '../hero/planeHit';
import type { HeroActionId, HeroPower } from '../hero/types';
import type { HeroActionKind } from '../hero-planes/types';
import { realShip, shipDims, shipsOf } from '../hero-planes/shipLink';
import type { ShipHold } from '../ships/types';
import { waterWall } from '../../fx/WorldFx';
import { kitOf } from '../hero-beams/kifx';
import { HC } from './config';
import { ComboHud, rankOf } from './ComboHud';
import { GHOSTS, GhostFists } from './GhostFists';
import { ImpactRings } from './ImpactRings';
import { ComboTarget, acquire, acquireWords, volcanoAt } from './targets';
import type { HeroCombosApi } from './types';

const UP = new THREE.Vector3(0, 1, 0);
const DOWN = new THREE.Vector3(0, -1, 0);
const WHITE: readonly number[] = [1, 1, 1];
const TAU = Math.PI * 2;
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _f = new THREE.Vector3();
const _g = new THREE.Vector3();
const _h = new THREE.Vector3();
const _n = new THREE.Vector3();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
/** crater() only (callers pass _p / _b as the centre). */
const _cr = new THREE.Vector3();
/** command paths only. */
const _cmd = new THREE.Vector3();
/** Rapier vector arguments (read at once by setLinvel / applyImpulse / setAngvel). */
const _o = { x: 0, y: 0, z: 0 };
const _o2 = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();
const _t = { x: 0, y: 0, z: 0 };
const _t2 = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
/** Straight down (stepDrive only: its direction never changes). */
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
/** Any direction (clearestDir). */
const _ray2 = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
const rr = (a: number, b: number) => a + Math.random() * (b - a);

type Move = 'jabL' | 'jabR' | 'hook' | 'uppercut' | 'hammer';
const CHAIN: readonly Move[] = ['jabL', 'jabR', 'hook', 'uppercut'];
/** Fallback CONTACT clip seconds (a bad live value in ?debug). */
const CONTACT0: Record<Move, number> = { jabL: 0.095, jabR: 0.095, hook: 0.205, uppercut: 0.265, hammer: 0.215 };
/** Game seconds from the swing to the contact: HC.contact (clip s, the fists' extension frames) / the strike rate. */
function contactS(move: Move): number {
  const c = (HC.contact as Record<string, number> | undefined)?.[move];
  return (typeof c === 'number' && c >= 0 && c < 1 ? c : CONTACT0[move]) / STRIKE_RATE;
}

const enum St {
  Idle = 0,
  Fight = 1,
  Launched = 2,
  Follow = 3,
  Watch = 4,
  Rush = 5,
}
const ST_NAME = ['idle', 'fight', 'launched', 'follow', 'watch', 'rush'];

/** What a finished lunge does: 1 hit · 2 hammer-fist · 3 Storm Rush. */
const enum Arrive {
  None = 0,
  Hit = 1,
  Hammer = 2,
  Rush = 3,
}

/** R04 traffic: flatten a physical traffic car like V05's `FleetVehicle.crush()` (asked of T5). */
interface TrafficCrush {
  crush?(colliderHandle: number): boolean;
}
/** V05 fleet vehicles are D01 destructibles owned by their FleetVehicle, which can be crushed flat. */
interface Crushable {
  crush(): void;
  readonly alive?: boolean;
}

/**
 * H03 · RUSH COMBOS (owner T8): a HeroPower of Kestrel (priority 5: after H05's holds, before H02's blasts) that claims
 * FIRE whenever there is something to fight. Tap FIRE near a target: he lunges to it (an external, eased dash) and
 * chains jab, jab, hook, uppercut (a launch); V within 1.2 s blinks him above-behind it (slow-mo), FIRE again = the
 * hammer-fist that drives it into the street at 80 m/s (crater, D01 r 8, cars hop). Hold FIRE 0.6 s = the Storm Rush
 * (30 hits in 1.5 s, ghost fists, then a 4× punch along the camera). Works on people (C03), cars / trucks (impulses +
 * D01), sky planes (planeHit.breakAt), ships (ships.damage / split / grab), buildings (D01: the 4th hit punches through)
 * and volcanoes (a hammer-fist / rush wakes them, E01). The surprise: the uppercut's shock juggles everything within 6 m.
 * Hit-stop via `holdTimeScale` (released on real time), white impact frames (1 draw call), ghost fists (1 draw call).
 * All logic runs in the FEATURE fixedUpdate (after the hero's step: `setPose` lands in the same step), LOCAL coords.
 */
export class ComboSystem implements FeatureSystem, HeroCombosApi {
  readonly name = 'heroCombos';
  private hud: ComboHud | null = null;
  private rings: ImpactRings | null = null;
  private ghosts: GhostFists | null = null;
  private removePower: (() => void) | null = null;
  private offs: (() => void)[] = [];
  // ── chain state ──
  private st: St = St.Idle;
  readonly target = new ComboTarget();
  /** The hammered target falling into the street / the rush-punched target flying (world watchers). */
  private readonly drive = new ComboTarget();
  private readonly fly = new ComboTarget();
  private n = 0;
  private mi = 0;
  /** The strike swinging now (contact at pendingAt, game time), '' = none. */
  private pending: Move | '' = '';
  private pendingAt = 0;
  /** V pressed while the uppercut swings: blink as soon as it launches. */
  private blinkQ = false;
  private queued = 0;
  private queuedUpper = false;
  /** Real-time clock (rhythm, hit-stop) and game-time clock (lunges, launches, the auto chain). */
  private rclock = 0;
  private clock = 0;
  private lastHitT = -9;
  private nextHitAt = 0;
  private windowEnd = 0;
  private fightT = 0;
  // ── hero movement (external) ──
  private holdOn = false;
  private poseOn = false;
  private moving = false;
  private arrive: Arrive = Arrive.None;
  private moveT = 0;
  private moveDur = 0.3;
  private readonly moveFrom = new THREE.Vector3();
  /** The side of the target he fights from (unit, LOCAL): kept from the lunge so he does not orbit. */
  private readonly standDir = new THREE.Vector3(0, 0, -1);
  private standFlat = true;
  private readonly hoverAt = new THREE.Vector3();
  private readonly followOff = new THREE.Vector3();
  // ── launch / blink / hammer ──
  private launchT = -9;
  private followT = 0;
  private hammerAt = -1;
  /** The hammer dive: offsets from the target (LOCAL) he glides between over the wind-up, from game time hamT0. */
  private hamT0 = 0;
  private readonly hamFrom = new THREE.Vector3();
  private readonly hamTo = new THREE.Vector3();
  private watchT = 0;
  private driveAge = 0;
  /** Form scales at the hammer-fist (the impact lands later, maybe after a form change / Become). */
  private driveD = 1;
  private driveE = 1;
  private readonly impactAt = new THREE.Vector3();
  private impactT = -9;
  // ── storm rush ──
  private rushT = 0;
  private rushN = 0;
  private flyAge = 0;
  private flyPrevSpeed = 0;
  /** Form scales at the final punch (the explosion where it lands). */
  private flyD = 1;
  private flyE = 1;
  /** Scripted rush: the final punch goes down the clearest street (rushDir), he fights from the other side. */
  private rushAim = false;
  private keepSide = false;
  private readonly rushDir = new THREE.Vector3(0, 0, 1);
  private readonly flyFrom = new THREE.Vector3();
  lastRushDistance = 0;
  // ── small-ship toss (uppercut lift / hammer drive) ──
  private toss: ShipHold | null = null;
  private readonly tossP = new THREE.Vector3();
  private readonly tossV = new THREE.Vector3();
  private readonly tossQ = new THREE.Quaternion();
  private tossY0 = 0;
  private tossDown = false;
  private tossAge = 0;
  // ── time holds (real seconds left) ──
  private stopT = 0;
  private blinkSlowT = 0;
  private juggleT = 0;
  private impactSlowT = 0;
  // ── input ──
  private pressHandled = false;
  private pressT = -9;
  private lookHold = 0;
  /** `hero combo …` scripted chain: actions run in order on game time. */
  private autoQ: string[] = [];
  private autoNext = 0;
  private autoCmd = false;
  private craterAt = -9;
  // ── body queries ──
  private ball: RAPIER_T.Ball | null = null;
  private qMode = 0;
  private qExclude = -1;
  private qUp = 0;
  private qR = 1;
  private readonly qC = new THREE.Vector3();
  private readonly qDir = new THREE.Vector3();
  private qCount = 0;
  private readonly qFn = (col: RAPIER_T.Collider): boolean => this.onBody(col);
  readonly stats = { chains: 0, hits: 0, best: 0, hammers: 0, rushes: 0, launches: 0 };

  private readonly power: HeroPower = {
    id: 'heroCombos',
    priority: 5,
    onAction: (a, ph) => this.onAction(a, ph),
    update: (dt) => this.heroFrame(dt),
    onReset: () => this.reset(),
    command: (args, raw) => this.command(args, raw),
    status: (out) => this.status(out),
  };

  constructor(private ctx: GameContext) {}

  // ───────────────────────────── HeroCombosApi ─────────────────────────────
  get state(): string {
    return ST_NAME[this.st];
  }
  get hits(): number {
    return this.n;
  }
  get rank(): string {
    return rankOf(this.n);
  }
  get targetLabel(): string {
    return this.target.on ? this.target.label : '';
  }

  private sys(): HeroSystem | null {
    const h = this.ctx.hero;
    return h instanceof HeroSystem ? h : null;
  }

  /** H04 damage scale of the form now (base 1 · gold 1.6 · blue 2.5 · violet 4): D01 amounts / energies. Velocities use √. */
  private dmgScale(sys: HeroSystem): number {
    const d = sys.damageScale();
    return d > 0 && Number.isFinite(d) ? d : 1;
  }

  /** H04 effect size (1 · 1.3 · 1.7 · 2.2): rings, craters. */
  private fxScale(sys: HeroSystem | null): number {
    const e = sys ? sys.effectScale() : 1;
    return e > 0 && Number.isFinite(e) ? e : 1;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const ctx = this.ctx;
    this.hud = new ComboHud(ctx);
    this.rings = new ImpactRings();
    this.ghosts = new GhostFists();
    ctx.engine.scene.add(this.rings.mesh, this.ghosts.mesh);
    try {
      warmMaterials(ctx, [
        { material: this.rings.material, geometry: this.rings.geometry },
        { material: this.ghosts.material, geometry: this.ghosts.geometry },
      ]);
    } catch (err) {
      reportError('[heroCombos] warm-up failed', err);
    }
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ctx.events.on('stateChanged', ({ to }) => {
        if (to === 'menu' || to === 'title') this.reset();
      }),
    );
    const h = ctx.hero;
    if (h) this.removePower = h.addPower(this.power);
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    this.reset();
    this.releaseTime();
    const rp = this.removePower;
    this.removePower = null;
    if (rp) rp();
    this.hud?.dispose();
    this.rings?.dispose();
    this.ghosts?.dispose();
    this.hud = null;
    this.rings = null;
    this.ghosts = null;
  }

  private shift(dx: number, dz: number): void {
    this.target.shift(dx, dz);
    this.drive.shift(dx, dz);
    this.fly.shift(dx, dz);
    for (const v of [this.moveFrom, this.hoverAt, this.impactAt, this.flyFrom, this.tossP]) {
      v.x -= dx;
      v.z -= dz;
    }
    this.rings?.shift(dx, dz);
  }

  /** R / Become away / menus: the chain ends, the hero is his own again, time runs at 1. */
  private reset(): void {
    this.endFight();
    this.autoQ.length = 0;
    this.n = 0;
    this.target.clear();
    this.ghosts?.hide();
    this.pressHandled = false;
    if (this.toss) {
      try {
        this.toss.release({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });
      } catch {
        /* the hold ended */
      }
      this.toss = null;
    }
    this.releaseTime();
  }

  private releaseTime(): void {
    const g = this.ctx.game;
    g.holdTimeScale('heroCombos.hitstop', null);
    g.holdTimeScale('heroCombos.blink', null);
    g.holdTimeScale('heroCombos.juggle', null);
    g.holdTimeScale('heroCombos.impact', null);
    this.stopT = this.blinkSlowT = this.juggleT = this.impactSlowT = 0;
  }

  // ───────────────────────────── input (HeroPower) ─────────────────────────────
  private onAction(a: HeroActionId, ph: 'press' | 'release'): boolean {
    const sys = this.sys();
    if (!sys?.active) return false;
    if (a === 'fire') {
      if (ph === 'release') {
        this.pressHandled = false;
        return false;
      }
      // the Nova Beam owns FIRE while it charges / fires (H02 swallows it after us)
      if (sys.ctl.state.charging) return false;
      const fresh = !this.pressHandled;
      if (fresh) {
        this.pressHandled = true;
        this.pressT = this.rclock;
      }
      if (this.st === St.Rush) return true;
      if (fresh) return this.tap(sys, false);
      // FIRE held: 0.6 s on an engaged target = the Storm Rush
      if (this.st === St.Fight && this.target.on && this.rclock - this.pressT >= HC.rushHold) {
        this.rushOrLunge(sys);
        return true;
      }
      return this.st !== St.Idle && this.st !== St.Watch;
    }
    if (a === 'blink' && ph === 'press') {
      switch (this.st) {
        case St.Launched:
          if (this.clock - this.launchT > HC.blinkWindow) break;
          this.blinkBehind(sys);
          return true;
        case St.Follow:
        case St.Rush:
          return true;
        case St.Fight:
          // V while the uppercut swings: blink the moment it launches
          if (this.pending === 'uppercut' || this.queuedUpper) {
            this.blinkQ = true;
            return true;
          }
          break;
        default:
          break;
      }
      // a normal blink (to the crosshair) ends the fight first
      if (this.st !== St.Idle) this.endFight();
      return false;
    }
    return false;
  }

  /** A FIRE tap (or an auto step): start / continue the chain, finish a launch. False = nothing to fight. */
  private tap(sys: HeroSystem, upper: boolean): boolean {
    const ctx = this.ctx;
    if (!this.autoCmd && ctx.input.state.boost) upper = true; // Shift / BOOST + FIRE = uppercut at once
    switch (this.st) {
      case St.Rush:
        return true;
      case St.Launched:
      case St.Follow:
        this.hammer(sys);
        return true;
      default:
        break;
    }
    if (this.st === St.Idle || this.st === St.Watch) {
      const touch = ctx.input.lastDevice === 'touch';
      if (!acquire(ctx, sys, this.target, HC.reach, touch ? HC.touchConeDeg : HC.coneDeg)) return false;
      this.begin(sys);
    }
    if (this.moving || this.pending) {
      if (this.queued < 2) this.queued++;
      if (upper) this.queuedUpper = true;
      return true;
    }
    if (this.rclock < this.nextHitAt) {
      this.queued = 1;
      if (upper) this.queuedUpper = true;
      return true;
    }
    if (this.n > 0 && this.rclock > this.windowEnd) this.resetChain();
    if (this.needLunge(sys)) {
      this.startLunge(sys, Arrive.Hit);
      this.queuedUpper = upper;
      return true;
    }
    this.hit(sys, upper);
    return true;
  }

  private resetChain(): void {
    this.n = 0;
    this.mi = 0;
  }

  /** Engage the current target: the hero is ours (external), squared up in a guard. */
  private begin(sys: HeroSystem): void {
    this.st = St.Fight;
    this.resetChain();
    this.queued = 0;
    this.queuedUpper = false;
    this.fightT = 0;
    this.nextHitAt = 0;
    this.windowEnd = this.rclock + 1.5;
    this.stats.chains++;
    this.pickSide(sys);
    this.holdHero(sys, true);
  }

  /** The side he fights from: the facade / hull normal for walls, his own side for everything else. */
  private pickSide(sys: HeroSystem): void {
    if (this.keepSide) return;
    const t = this.target;
    const s = sys.ctl.state;
    const n = t.normal;
    if ((t.kind === 'building' || t.kind === 'volcano' || t.kind === 'ship' || t.kind === 'prop') && Math.abs(n.y) < 0.8 && t.mass === Infinity) {
      this.standDir.set(n.x, 0, n.z).normalize();
      this.standFlat = true;
      return;
    }
    if (t.kind === 'ship') {
      this.standDir.set(n.x, 0, n.z);
      if (this.standDir.lengthSq() < 1e-3) this.standDir.set(s.position.x - t.pos.x, 0, s.position.z - t.pos.z);
      this.standDir.normalize();
      this.standFlat = true;
      return;
    }
    _d.subVectors(s.position, t.pos);
    const airborne = t.kind === 'plane' || t.pos.y - sys.floorAt(t.pos.x, t.pos.z, t.pos.y) > 3;
    this.standFlat = !airborne;
    if (this.standFlat) _d.y = 0;
    if (_d.lengthSq() < 1e-3) _d.set(-Math.sin(s.yaw), 0, -Math.cos(s.yaw));
    this.standDir.copy(_d).normalize();
  }

  private holdHero(sys: HeroSystem, on: boolean): void {
    if (on === this.holdOn) return;
    this.holdOn = on;
    try {
      sys.external('heroCombos', on);
      if (on) {
        sys.pose('guard', true);
        this.poseOn = true;
        this.hoverAt.copy(sys.ctl.state.position);
      } else {
        if (this.poseOn) sys.pose(null);
        this.poseOn = false;
        sys.settle(1.8);
      }
    } catch (err) {
      reportError('[heroCombos] hero hold failed', err);
    }
  }

  /** The chain is over (window missed, target gone, reset): the hero flies / walks on his own again. */
  private endFight(): void {
    const sys = this.sys();
    if (sys && this.holdOn) this.holdHero(sys, false);
    this.holdOn = false;
    this.poseOn = false;
    this.moving = false;
    this.arrive = Arrive.None;
    this.queued = 0;
    this.queuedUpper = false;
    this.hammerAt = -1;
    this.pending = '';
    this.blinkQ = false;
    this.st = St.Idle;
    this.autoCmd = false;
    this.keepSide = false;
    this.rushAim = false;
    this.ghosts?.hide();
  }

  private surfDist(p: THREE.Vector3): number {
    const t = this.target;
    const dx = p.x - t.pos.x, dz = p.z - t.pos.z;
    const h = len2(dx, dz);
    const rad = h > 0.05 ? t.radiusAlong(this.ctx, dx / h, dz / h) : t.radius;
    return Math.max(0, p.distanceTo(t.pos) - rad);
  }

  private needLunge(sys: HeroSystem): boolean {
    return this.surfDist(sys.ctl.state.position) > HC.stopDist + 0.9;
  }

  /** Where he stands to hit the target now (LOCAL → out). */
  private standoff(sys: HeroSystem, out: THREE.Vector3): THREE.Vector3 {
    const t = this.target;
    const rad = t.radiusAlong(this.ctx, this.standDir.x, this.standDir.z);
    out.copy(t.pos).addScaledVector(this.standDir, rad + HC.stopDist);
    const floor = sys.floorAt(out.x, out.z, out.y);
    if (this.standFlat) {
      const tFloor = sys.floorAt(t.pos.x, t.pos.z, t.pos.y);
      // a target on the ground: feet on the floor; higher up (a facade, a hull): level with the fist point
      if (t.pos.y - tFloor < 2.6) out.y = floor + HIP;
      else out.y = t.pos.y - 0.25;
    }
    if (out.y < floor + HIP) out.y = floor + HIP;
    return out;
  }

  private startLunge(sys: HeroSystem, then: Arrive): void {
    const s = sys.ctl.state;
    this.pickSide(sys);
    this.standoff(sys, _g);
    const dist = s.position.distanceTo(_g);
    const sp = HC.lungeSpeed * Math.max(1, sys.powerScale());
    // commands close any distance in ≤ 0.7 s (a lunge from 300 m reads as a blur, not a commute)
    const fast = this.autoCmd ? Math.max(sp, dist / 0.7) : sp;
    this.moveDur = THREE.MathUtils.clamp(dist / fast, 0.08, this.autoCmd ? 0.7 : 0.6);
    this.moveT = 0;
    this.moveFrom.copy(s.position);
    this.moving = true;
    this.arrive = then;
    if (dist > 7) sys.pose(null);
    this.emit('comboLunge', s.position, Math.min(1, dist / 30));
    if (dist > 4) sys.fxs.flare(s.position, 0.25, sys.kiColor);
  }

  // ───────────────────────────── hits ─────────────────────────────
  /**
   * Toward the target (flat for ground fights) → _d, the fist on its near surface → _f: at his chest height (the jab /
   * hook keys are shoulder-high) inside the target's height (a sedan's window, a bus's flank), people at their chest,
   * hulls / facades / skins at the point itself; the uppercut a little lower (it rises into it).
   */
  private aimAt(sys: HeroSystem, move: Move | '' = ''): number {
    const t = this.target;
    const s = sys.ctl.state;
    _d.subVectors(t.pos, s.position);
    if (this.standFlat) _d.y = 0;
    if (_d.lengthSq() < 1e-4) _d.copy(this.standDir).multiplyScalar(-1);
    _d.normalize();
    _f.copy(t.pos).addScaledVector(_d, -t.radiusAlong(this.ctx, -_d.x, -_d.z));
    let y = t.pos.y;
    if (t.kind === 'person' || t.kind === 'foe') y = t.pos.y + 0.3;
    else if (t.kind === 'car' || t.kind === 'piece' || t.kind === 'prop') y = Math.max(t.pos.y - 0.2, Math.min(s.position.y + 0.3, t.pos.y + t.top() - 0.15));
    if (move === 'uppercut') y -= 0.25;
    _f.y = THREE.MathUtils.clamp(y, s.position.y - 0.8, s.position.y + 1);
    return Math.atan2(_d.x, _d.z);
  }

  /**
   * A chain strike: the clip starts now (the fist IK reaches for the target), the contact lands on the clip's
   * extension frame (CONTACT s of game time later) and THEN the world freezes: the punch visibly connects.
   */
  private hit(sys: HeroSystem, upper: boolean): void {
    const t = this.target;
    if (!t.on || this.pending) return;
    const move: Move = upper ? 'uppercut' : CHAIN[this.mi % 4];
    this.mi = upper ? 0 : this.mi + 1;
    const faceYaw = this.aimAt(sys, move);
    sys.strike(move, faceYaw, _f);
    this.pending = move;
    this.pendingAt = this.clock + contactS(move);
    const now = this.rclock;
    this.lastHitT = now;
    this.nextHitAt = now + HC.minGap + (move === 'uppercut' ? 0.12 : move === 'hook' ? 0.05 : 0);
    this.windowEnd = this.nextHitAt + HC.window;
  }

  /** The pending strike connects: damage / impulses / launch, the white frame, sparks, hit-stop, the camera kick. */
  private contact(sys: HeroSystem): void {
    const move = this.pending;
    this.pending = '';
    const t = this.target;
    if (!move || !t.on) return;
    this.n++;
    this.stats.hits++;
    if (this.n > this.stats.best) this.stats.best = this.n;
    const faceYaw = this.aimAt(sys, move);
    // H04 forms: D01 amounts × the damage scale, velocities × its square root, rings × √ effect size
    const D = this.dmgScale(sys);
    const k = Math.sqrt(D);
    const fx = Math.sqrt(this.fxScale(sys));
    const mult = move === 'hook' ? HC.hook : move === 'uppercut' ? HC.upper : HC.jab;
    // hit direction: jabs straight in, the hook sideways (a right hook throws it to his left), the uppercut up
    if (move === 'hook') {
      _h.set(Math.cos(faceYaw), 0, -Math.sin(faceYaw)).multiplyScalar(0.85).addScaledVector(_d, 0.5).normalize();
    } else if (move === 'uppercut') _h.copy(_d).multiplyScalar(0.25).add(UP).normalize();
    else _h.copy(_d);
    let launched = false;
    try {
      launched = this.applyHit(sys, move, mult, _f, _h, k, D);
    } catch (err) {
      reportError(`[heroCombos] ${move} failed`, err);
    }
    const big = move === 'uppercut';
    const sz = fx * (t.kind === 'plane' || t.kind === 'ship' ? 2.2 : 1) * (big ? 4.6 : move === 'hook' ? 3.4 : 2.6);
    this.rings?.spawn(_f, sz, big ? 0.24 : 0.17, WHITE, big ? 1.4 : 1);
    sys.fxs.punch(_f, _d, big ? 1 : 0.55, sys.kiColor);
    this.hitStop(big ? HC.hitStop4 : HC.hitStop);
    sys.shake(HC.shake * (big ? 2 : move === 'hook' ? 1.4 : 1));
    sys.fovPunch(HC.fov * (big ? 2.5 : 1));
    this.emit(big ? 'uppercut' : 'combo', _f, Math.min(1, 0.45 + 0.15 * mult), this.n);
    // the rhythm window runs from the impact the player sees
    this.windowEnd = Math.max(this.windowEnd, this.rclock + HC.window);
    if (big) {
      this.juggle(sys, t.pos);
      if (!launched) this.blinkQ = false;
      if (launched) {
        this.toLaunched(sys);
        // scripted chains: a beat to watch it climb before the blink
        this.autoNext = Math.max(this.autoNext, this.clock + 0.3);
      }
    }
  }

  /**
   * Apply one hit to the target (D01 + impulses / launches / plane breaks / ship holes). mult = the move's multiplier,
   * k = √ the form's damage scale (velocities), D = the damage scale (D01 amounts, energies). Returns true when an
   * uppercut launched it (it flies: the chain goes to LAUNCHED).
   */
  private applyHit(sys: HeroSystem, move: Move, mult: number, fist: THREE.Vector3, dir: THREE.Vector3, k: number, D: number): boolean {
    const ctx = this.ctx;
    const t = this.target;
    const upper = move === 'uppercut';
    const mv = mult * k;
    const md = mult * D;
    switch (t.kind) {
      case 'foe':
        // H09: the rival takes it (his own damage table × D, his own knock-back / launch)
        return this.foeBlow(upper ? 'uppercut' : move === 'hook' ? 'hook' : 'punch', D, mult, fist, dir);
      case 'person': {
        const sp = HC.baseDv * mv;
        const vy = upper ? HC.launchPerson * k : 2.5 + 1.5 * mv;
        const vx = upper ? dir.x * 3 : dir.x * sp;
        const vz = upper ? dir.z * 3 : dir.z * sp;
        ctx.npcs.ragdollHit?.(t.pos.x, t.pos.y, t.pos.z, 1.1, vx, vy, vz);
        ctx.ragdolls?.throwAt(t.pos, 1.3, vx, vy, vz);
        return upper;
      }
      case 'car':
      case 'piece':
      case 'prop': {
        if (t.kind === 'car') ctx.features.traffic?.wake(t.col);
        // cars: explicit dp (dents, survives to the finisher); pieces / props by the impulse
        ctx.damage?.apply({ position: fist, radius: HC.hitRadius, impulse: HC.hitImpulse * md, kind: 'impact', source: 'hero.combo', sourceRef: sys, dir, collider: t.col, push: false, damage: t.kind === 'car' ? HC.vehicleDp * md : undefined });
        const b = t.body(ctx);
        if (!b || !b.isDynamic()) return false;
        b.wakeUp();
        const m = b.mass();
        if (m > 1) t.mass = m;
        if (upper) {
          const lv = b.linvel(_t);
          const up = this.launchSpeed(t) * k;
          b.setLinvel({ x: lv.x * 0.2 + dir.x * 2.5, y: up, z: lv.z * 0.2 + dir.z * 2.5 }, true);
          const w = b.angvel(_t2);
          b.setAngvel({ x: w.x * 0.3 - dir.z * 2.2, y: w.y * 0.3 + rr(-1, 1), z: w.z * 0.3 + dir.x * 2.2 }, true);
          this.stats.launches++;
          return true;
        }
        const dv = HC.baseDv * mv;
        b.applyImpulse({ x: dir.x * dv * m, y: 0.14 * dv * m, z: dir.z * dv * m }, true);
        const w = b.angvel(_t2);
        const spin = move === 'hook' ? 3.2 : 0.8;
        b.setAngvel({ x: w.x + dir.z * spin * 0.4, y: w.y + (move === 'hook' ? spin : rr(-0.4, 0.4)), z: w.z - dir.x * spin * 0.4 }, true);
        return false;
      }
      case 'plane': {
        const p = skyPlaneById(ctx, t.sky);
        if (!p) return false;
        const part = nearestPart(p.visual, fist);
        breakAt(ctx, { tracked: p.tracked, sky: p }, fist, part, move === 'jabL' || move === 'jabR' ? 3 : HC.planeR, 1.5e6 * md);
        // the uppercut pitches an intact plane's nose up 25°/s (it stalls into its fall)
        const b = p.tracked.body;
        if (upper && b && b.isDynamic()) {
          _a.set(1, 0, 0).applyQuaternion(p.visual.root.quaternion);
          const w = b.angvel(_t2);
          const r = 25 * (Math.PI / 180);
          b.setAngvel({ x: w.x - _a.x * r, y: w.y - _a.y * r, z: w.z - _a.z * r }, true);
        }
        return false;
      }
      case 'ship': {
        const ships = shipsOf(ctx);
        ships?.damage?.(t.ship, { point: fist, area: 0.8 * mv, energy: 2.5e6 * md });
        ctx.damage?.apply({ position: fist, radius: HC.hitRadius, impulse: HC.hitImpulse * md, kind: 'impact', source: 'hero.combo', sourceRef: sys, dir });
        if (upper && t.launchable) return this.startToss(t.ship, HC.launchShip * k, dir);
        return false;
      }
      case 'building': {
        // the 4th hit punches clean through the facade (D02 crumbles the floors around the hole)
        ctx.damage?.apply({
          position: fist, radius: upper ? 4 : HC.hitRadius, impulse: HC.hitImpulse * md * (upper ? 2.2 : 1), kind: 'impact', source: 'hero.combo', sourceRef: sys,
          dir, normal: t.normal, collider: t.col >= 0 ? t.col : undefined, damage: upper ? HC.facadeDmg * D : undefined,
        });
        if (upper) {
          sys.fxs.smash(fist, t.normal, 260);
          ctx.damage?.debris.burst(fist, { count: 8, size: 0.6, look: 'concrete', speed: 11, velocity: _v.copy(dir).multiplyScalar(14) });
        }
        return false;
      }
      default: {
        // a volcano flank / a static prop: a dent (the hammer-fist and the rush wake volcanoes)
        ctx.damage?.apply({ position: fist, radius: HC.hitRadius + 0.5, impulse: HC.hitImpulse * md, kind: 'impact', source: 'hero.combo', sourceRef: sys, dir, normal: t.normal });
        return false;
      }
    }
  }

  /** H09: one blow on a foe (the rival): kind, the form's damage scale, an extra multiplier, LOCAL point, direction. */
  private readonly fh: FoeHit = { kind: 'punch', D: 1, k: 1, at: new THREE.Vector3(), dir: new THREE.Vector3() };
  private foeBlow(kind: FoeHitKind, D: number, k: number, at: THREE.Vector3, dir: THREE.Vector3): boolean {
    const f = this.target.foe;
    if (!f) return false;
    const h = this.fh;
    h.kind = kind;
    h.D = D;
    h.k = k;
    h.at.copy(at);
    h.dir.copy(dir);
    return f.hit(h);
  }

  private launchSpeed(t: ComboTarget): number {
    if (t.kind === 'person') return HC.launchPerson;
    const m = t.mass;
    if (m <= 2500) return HC.launchCar;
    if (m >= 9000) return HC.launchTruck;
    return HC.launchCar + (HC.launchTruck - HC.launchCar) * ((m - 2500) / 6500);
  }

  private hitStop(sec: number): void {
    this.ctx.game.holdTimeScale('heroCombos.hitstop', HC.hitStopScale);
    this.stopT = Math.max(this.stopT, sec);
  }

  private slow(owner: 'blink' | 'juggle' | 'impact', scale: number, sec: number): void {
    this.ctx.game.holdTimeScale(`heroCombos.${owner}`, scale);
    if (owner === 'blink') this.blinkSlowT = Math.max(this.blinkSlowT, sec);
    else if (owner === 'juggle') this.juggleT = Math.max(this.juggleT, sec);
    else this.impactSlowT = Math.max(this.impactSlowT, sec);
  }

  /** One reused payload (listeners copy what they keep: the event's contract). */
  private readonly evt: { kind: HeroActionKind; position: THREE.Vector3; power: number; n: number } = { kind: 'combo', position: new THREE.Vector3(), power: 0, n: 0 };
  private emit(kind: HeroActionKind, at: THREE.Vector3, power: number, n = 0): void {
    const e = this.evt;
    e.kind = kind;
    e.position.copy(at);
    e.power = power;
    e.n = n;
    this.ctx.events.emit('heroAction', e);
  }

  // ───────────────────────────── launch, blink, hammer ─────────────────────────────
  private toLaunched(sys: HeroSystem): void {
    this.st = St.Launched;
    this.launchT = this.clock;
    this.moving = false;
    this.queued = 0;
    this.hoverAt.copy(sys.ctl.state.position);
  }

  /**
   * V within 1.2 s of a launch: vanish, reappear 3 m above-behind the climbing target (beyond it, seen from where he
   * stood), slow-mo 0.35 for 0.5 s. Through the hero's one blink path (`blinkTo`: streak, flares, camera cut, sound;
   * H08's afterimages land there too), carrying the target's velocity so he hangs with it.
   */
  private blinkBehind(sys: HeroSystem): void {
    const t = this.target;
    if (!t.on) return;
    const s = sys.ctl.state;
    _a.set(t.pos.x - s.position.x, 0, t.pos.z - s.position.z);
    if (_a.lengthSq() < 1e-3) _a.set(Math.sin(s.yaw), 0, Math.cos(s.yaw));
    _a.normalize();
    this.followOff.copy(_a).multiplyScalar(HC.blinkBack + t.radius * 0.5);
    this.followOff.y = HC.blinkUp + t.radius * 0.6;
    _g.copy(t.pos).add(this.followOff);
    sys.blinkTo(_g, { vel: t.vel, punch: 9 });
    // look back down at it (and the street it is about to meet)
    s.yaw = Math.atan2(-_a.x, -_a.z);
    s.pitch = -0.62;
    this.lookHold = 0.35;
    sys.pose('guard', true);
    this.poseOn = true;
    this.st = St.Follow;
    this.followT = 0;
    this.slow('blink', HC.blinkSlow, HC.blinkSlowS);
  }

  /** FIRE after a launch: blinked above it = the hammer-fist now; still below = a ki dash above it, then the hammer. */
  private hammer(sys: HeroSystem): void {
    const t = this.target;
    if (!t.on) return;
    if (this.hammerAt >= 0) return;
    if (this.st === St.Launched) {
      const s = sys.ctl.state;
      _a.set(t.pos.x - s.position.x, 0, t.pos.z - s.position.z);
      if (_a.lengthSq() < 1e-3) _a.set(Math.sin(s.yaw), 0, Math.cos(s.yaw));
      _a.normalize();
      this.followOff.copy(_a).multiplyScalar(HC.blinkBack * 0.6 + t.radius * 0.5);
      this.followOff.y = HC.blinkUp * 0.8 + t.radius * 0.6;
      this.moveFrom.copy(s.position);
      this.moveT = 0;
      _g.copy(t.pos).add(this.followOff);
      this.moveDur = THREE.MathUtils.clamp(s.position.distanceTo(_g) / 160, 0.08, 0.32);
      this.moving = true;
      this.arrive = Arrive.Hammer;
      sys.fxs.streak(s.position, _g, sys.kiColor);
      this.emit('comboLunge', s.position, 1);
      return;
    }
    this.hammerNow(sys);
  }

  /**
   * The two-handed hammer-fist: the wind-up clip starts now and he DIVES onto it during the wind-up (from his follow
   * spot to just behind / above its top: the clip's fists land 0.56 m ahead of him), so both fists smash its top on
   * the contact frame (`contact.hammer` clip s later), then the world freezes.
   */
  private hammerNow(sys: HeroSystem): void {
    const t = this.target;
    const s = sys.ctl.state;
    this.st = St.Follow;
    _d.set(t.pos.x - s.position.x, 0, t.pos.z - s.position.z);
    if (_d.lengthSq() < 1e-4) _d.set(-this.followOff.x, 0, -this.followOff.z);
    if (_d.lengthSq() < 1e-4) _d.set(Math.sin(s.yaw), 0, Math.cos(s.yaw));
    _d.normalize();
    const faceYaw = Math.atan2(_d.x, _d.z);
    this.hamFrom.subVectors(s.position, t.pos);
    this.hamTo.copy(_d).multiplyScalar(-HC.hammerFwd);
    this.hamTo.y = t.top() + HC.hammerDown;
    this.hamT0 = this.clock;
    _f.copy(t.pos);
    _f.y += t.top();
    sys.strike('hammer', faceYaw, _f);
    this.hammerAt = this.clock + contactS('hammer');
    this.emit('hammer', s.position, 1);
  }

  private hammerContact(sys: HeroSystem): void {
    const ctx = this.ctx;
    const t = this.target;
    this.hammerAt = -1;
    this.n++;
    this.stats.hits++;
    this.stats.hammers++;
    if (this.n > this.stats.best) this.stats.best = this.n;
    const D = this.dmgScale(sys);
    const E = this.fxScale(sys);
    _f.copy(t.pos);
    _f.y += t.top();
    this.rings?.spawn(_f, 6.5 * Math.sqrt(E), 0.28, WHITE, 1.5);
    sys.fxs.punch(_f, DOWN, 1, sys.kiColor);
    this.hitStop(HC.hitStopHammer);
    sys.shake(0.6);
    sys.fovPunch(6);
    this.emit('combo', _f, 1, this.n);
    const v = HC.hammerSpeed;
    let watch = false;
    try {
      switch (t.kind) {
        case 'foe':
          // H09: the rival is driven into the street (he makes his own crater where he lands)
          this.foeBlow('hammer', D, 1, _f, DOWN);
          break;
        case 'person':
          ctx.npcs.ragdollHit?.(t.pos.x, t.pos.y, t.pos.z, 1.1, 0, -v, 0);
          ctx.ragdolls?.throwAt(t.pos, 1.4, 0, -v, 0);
          watch = true;
          break;
        case 'car':
        case 'piece':
        case 'prop': {
          const b = t.body(ctx);
          if (b && b.isDynamic()) {
            const lv = b.linvel(_t);
            b.setLinvel({ x: lv.x * 0.1, y: -v, z: lv.z * 0.1 }, true);
            b.setAngvel({ x: rr(-1.5, 1.5), y: rr(-1, 1), z: rr(-1.5, 1.5) }, true);
            watch = true;
          }
          // cars: a dent on the roof, still alive for the fold when it meets the street
          ctx.damage?.apply({ position: _f, radius: 3, impulse: 18 * D, kind: 'crush', source: 'hero.hammer', sourceRef: sys, dir: DOWN, collider: t.col >= 0 ? t.col : undefined, push: false, damage: t.kind === 'car' ? HC.vehicleDp * D : undefined });
          break;
        }
        case 'plane': {
          const p = skyPlaneById(ctx, t.sky);
          if (p) {
            breakAt(ctx, { tracked: p.tracked, sky: p }, _f, nearestPart(p.visual, _f), HC.planeR + 2, 4e6 * D, { middle: true });
            // the front section (and everything torn loose near the fist) is driven down
            this.bodiesNear(_f, Math.min(45, Math.max(10, t.length * 0.45)), 1, -1, -60, DOWN);
          }
          break;
        }
        case 'ship':
          this.hammerShip(t, _f, D);
          break;
        default:
          // a wall / a volcano flank: the impact is right here
          this.hammerImpact(sys, t.pos, t.normal.y > 0.5 ? t.normal : UP, v, t.kind === 'volcano' ? t.volcano : '', D, E, 0);
          break;
      }
    } catch (err) {
      reportError('[heroCombos] hammer failed', err);
    }
    if (watch) {
      this.drive.copyFrom(t);
      this.driveAge = 0;
      this.driveD = D;
      this.driveE = E;
    }
    // the chain is done: he hovers and watches it land (the camera looks down at it)
    this.st = St.Watch;
    this.watchT = 0;
    this.hoverAt.copy(sys.ctl.state.position);
    this.target.on = false;
  }

  /** D = the form's damage scale. */
  private hammerShip(t: ComboTarget, at: THREE.Vector3, D: number): void {
    const ctx = this.ctx;
    const ships = shipsOf(ctx);
    if (!ships) return;
    if (this.toss && this.toss.id === t.ship && this.toss.active) {
      // a lifted boat: driven back into the water at 80 m/s, it snaps on the surface
      this.tossV.set(this.tossV.x * 0.1, -HC.hammerSpeed, this.tossV.z * 0.1);
      this.tossDown = true;
      return;
    }
    ships.damage?.(t.ship, { point: at, area: 6 * Math.sqrt(D), energy: 3e7 * D });
    ctx.damage?.apply({ position: at, radius: HC.hammerDmgR, impulse: 30 * D, kind: 'impact', source: 'hero.hammer', dir: DOWN });
    if (t.length > 0 && t.length < HC.shipSnapLen) {
      const s = realShip(ctx, t.ship);
      const frac = s?.visual ? THREE.MathUtils.clamp((t.local.z - shipDims(s.visual).z0) / Math.max(1, shipDims(s.visual).L), 0.15, 0.85) : 0.5;
      try {
        ships.split?.(t.ship, frac);
      } catch (err) {
        reportError('[heroCombos] ship split failed', err);
      }
    }
    _p.set(at.x, at.y - 2, at.z);
    ctx.fx.splash?.({ position: _p, velocity: _v.set(0, -40, 0), size: Math.min(16, 4 + t.length * 0.12) });
    this.emit('hammerHit', at, 1);
  }

  /**
   * The hammered target met the ground (or a wall / volcano was hammered): crater (D04; molten from Violet), D01 r 8,
   * dust ring, cars hop. D / E = the form's damage / effect scales at the hammer-fist; spare = the hammered body's
   * radius (m): the landing kit's pushes skip it, so it stays down in its crater instead of being blown back out.
   */
  private hammerImpact(sys: HeroSystem | null, at: THREE.Vector3, n: THREE.Vector3, speed: number, volcano: string, D = 1, E = 1, spare = 0): void {
    const ctx = this.ctx;
    const k = THREE.MathUtils.clamp(speed / HC.hammerSpeed, 0.4, 1.6);
    const e = Math.sqrt(E);
    try {
      ctx.damage?.apply({ position: at, radius: HC.hammerDmgR * Math.sqrt(k) * e, impulse: 26 * k * D, kind: 'impact', source: 'hero.hammer', normal: n });
    } catch (err) {
      reportError('[heroCombos] hammer damage failed', err);
    }
    const d04 = this.crater(at, HC.craterR * Math.sqrt(k) * Math.pow(E, 0.6), HC.craterDepth * k * e, D);
    // H01's landing kit without its D01: scorch (unless D04 drew the crater), dust wall + column, ground ring, flash,
    // chips, the ring push (cars hop out to ~R), people bowled over, an F02 pure wave
    if (sys) {
      try {
        sys.fxs.landing(at, n, (60 + 50 * k) * e, sys, { damage: false, source: 'hero.hammer', spare, decal: !d04, crater: false });
      } catch (err) {
        reportError('[heroCombos] hammer fx failed', err);
      }
      if (sys.active) {
        sys.shake(0.9);
        sys.fovPunch(10);
      }
    }
    _p.copy(at).addScaledVector(n, 0.6);
    this.rings?.spawn(_p, 11 * e, 0.36, WHITE, 1.5);
    this.slow('impact', 0.3, 0.3);
    this.impactAt.copy(at);
    this.impactT = this.clock;
    this.emit('hammerHit', at, k);
    // a volcano under it groans awake (E01)
    const vid = volcano || volcanoAt(ctx, at)?.id || '';
    if (vid) this.wakeVolcano(vid);
  }

  private wakeVolcano(id: string): void {
    const er = this.ctx.features.eruption;
    if (!er) return;
    try {
      const r = er.erupt(id, 'eruption', 0.8);
      if (!r.startsWith('error')) this.ctx.events.emit('toast', { text: '🌋 The mountain groans… it erupts!', ms: 2600 });
    } catch (err) {
      reportError('[heroCombos] eruption failed', err);
    }
  }

  /**
   * A crater: D04 (`ctx.craters.add`: a bowl + a drivable rim on streets, a real terrain bowl when big; from Violet
   * (damage scale ≥ moltenDmg) a molten floor with glowing cracks). True = D04 drew it (the landing kit skips its
   * scorch). No D04: a real bowl outside the city (W06 modifier), else the street caves in (rubble).
   */
  private crater(at: THREE.Vector3, r: number, depth: number, D = 1): boolean {
    const ctx = this.ctx;
    const cr = ctx.craters;
    // a roof / ship deck under the impact: D04 would dig the street below (the fallback heaps rubble up there)
    if (cr && onCraterGround(ctx, at)) {
      try {
        const molten = D >= HC.moltenDmg;
        // −1 = water / craters switched off: nothing to fall back to
        return cr.add({ position: at, radius: r, depth, kind: molten ? 'molten' : 'crater', rim: r * 0.18, fire: false, heat: molten ? 0.8 : undefined, source: 'hero.hammer' }) >= 0;
      } catch (err) {
        reportError('[heroCombos] craters.add failed', err);
      }
    }
    const off = ctx.origin.offset;
    const ax = at.x + off.x, az = at.z + off.z;
    const cb = CONFIG.world.cityBounds;
    const inCity = ax > cb.minX && ax < cb.maxX && az > cb.minZ && az < cb.maxZ;
    let ground = at.y;
    try {
      ground = ctx.world.groundHeightAt(at.x, at.z);
    } catch {
      /* keep */
    }
    const terr = ctx.terrain;
    if (!inCity && terr.addModifier && this.rclock - this.craterAt > 2.5 && Math.abs(at.y - ground) < 3) {
      this.craterAt = this.rclock;
      try {
        terr.addModifier({ kind: 'crater', ax, az, r, depth, rim: depth * 0.35, source: 'hero.hammer' });
      } catch (err) {
        reportError('[heroCombos] terrain crater failed', err);
      }
      return false;
    }
    // the street caves in: a ring of broken slabs heaped round the hole, chunks of asphalt thrown up
    const dmg = ctx.damage;
    if (!dmg) return false;
    try {
      const piles = 5;
      const a0 = Math.random() * TAU;
      for (let i = 0; i < piles; i++) {
        const a = a0 + (i / piles) * TAU + rr(-0.25, 0.25);
        _cr.set(at.x + Math.cos(a) * r * 0.95, 0, at.z + Math.sin(a) * r * 0.95);
        _cr.y = Math.abs(at.y - ground) < 3 ? ctx.world.groundHeightAt(_cr.x, _cr.z) : at.y;
        dmg.rubble.addPile({ center: _cr, halfX: r * 0.32, halfZ: r * 0.16, height: Math.min(1.2, 0.35 + depth * 0.4), yaw: -a + Math.PI / 2, look: 'concrete', smoke: i === 0 ? 6 : 0 });
      }
      _cr.set(0, 9, 0);
      dmg.debris.burst(at, { count: 10, size: 0.55, look: 'concrete', speed: 10, velocity: _cr });
    } catch (err) {
      reportError('[heroCombos] rubble failed', err);
    }
    return false;
  }

  // ───────────────────────────── collateral juggle (the surprise) ─────────────────────────────
  /** The uppercut's shock lifts everything within 6 m of the target a few metres into the air, in slow-mo. */
  private juggle(sys: HeroSystem, c: THREE.Vector3): void {
    const ctx = this.ctx;
    const up = HC.juggleUp;
    const R = HC.juggleR;
    try {
      ctx.npcs.ragdollHit?.(c.x, c.y, c.z, R, 0, up, 0);
      ctx.ragdolls?.throwAt(c, R, 0, up * 0.9, 0);
      const ex = this.target.kind === 'car' || this.target.kind === 'piece' || this.target.kind === 'prop' ? this.target.body(ctx)?.handle ?? -1 : -1;
      const n = this.bodiesNear(c, R, 0, ex, up, UP);
      if (n > 0 || this.target.kind !== 'building') this.slow('juggle', HC.juggleSlow, HC.juggleSlowS);
    } catch (err) {
      reportError('[heroCombos] juggle failed', err);
    }
    void sys;
  }

  /**
   * Dynamic bodies (props, debris, parked / woken traffic, plane pieces) within r of c. mode 0 = juggle (Δv up `v`,
   * spin), mode 1 = drive (linvel along `dir` at least |v|: hammered plane sections). exclude = a body handle.
   */
  private bodiesNear(c: THREE.Vector3, r: number, mode: number, exclude: number, v: number, dir: THREE.Vector3): number {
    const world = this.ctx.physics.world;
    if (!world) return 0;
    if (!this.ball) this.ball = new RAPIER.Ball(r);
    else this.ball.radius = r;
    this.qMode = mode;
    this.qExclude = exclude;
    this.qUp = v;
    this.qR = r;
    this.qC.copy(c);
    this.qDir.copy(dir);
    this.qCount = 0;
    _t.x = c.x;
    _t.y = c.y;
    _t.z = c.z;
    try {
      world.intersectionsWithShape(_t, _rot, this.ball, this.qFn, undefined, groups(G.ALL, G.PROP | G.PARKED | G.DEBRIS | G.PLANE));
    } catch (err) {
      reportError('[heroCombos] body query failed', err);
    }
    return this.qCount;
  }

  private onBody(col: RAPIER_T.Collider): boolean {
    if (this.qCount >= 24) return false;
    let b = col.parent();
    if (!b || b.handle === this.qExclude) return true;
    if (!b.isDynamic()) {
      // parked / passing traffic in the juggle bubble becomes physical first (the bus stop's cars hop too)
      if (this.qMode !== 0 || this.ctx.physics.tagOf(col.handle)?.kind !== 'parkedCar' || !this.ctx.features.traffic?.wake(col.handle)) return true;
      b = col.parent();
      if (!b || !b.isDynamic() || b.handle === this.qExclude) return true;
    }
    const p = b.translation(_t2);
    const d = len3(p.x - this.qC.x, p.y - this.qC.y, p.z - this.qC.z);
    const fall = Math.max(0.25, 1 - d / Math.max(0.5, this.qR));
    const lv = b.linvel(_t2);
    if (this.qMode === 0) {
      const up = this.qUp * (0.55 + 0.45 * fall) * rr(0.8, 1.1);
      if (lv.y > up) return true;
      b.setLinvel({ x: lv.x * 0.6 + rr(-1, 1), y: up, z: lv.z * 0.6 + rr(-1, 1) }, true);
      const w = b.angvel(_t2);
      b.setAngvel({ x: w.x + rr(-3, 3), y: w.y + rr(-2, 2), z: w.z + rr(-3, 3) }, true);
    } else {
      const dv = this.qDir;
      const along = lv.x * dv.x + lv.y * dv.y + lv.z * dv.z;
      const want = Math.abs(this.qUp) * fall;
      if (along < want) b.setLinvel({ x: lv.x + dv.x * (want - along), y: lv.y + dv.y * (want - along), z: lv.z + dv.z * (want - along) }, true);
    }
    b.wakeUp();
    this.qCount++;
    return true;
  }

  // ───────────────────────────── small ships: lift + drive ─────────────────────────────
  private startToss(id: string, up: number, dir: THREE.Vector3): boolean {
    const ships = shipsOf(this.ctx);
    if (!ships?.grab) return false;
    let h: ShipHold | null = null;
    try {
      h = ships.grab(id);
    } catch (err) {
      reportError('[heroCombos] ship grab failed', err);
    }
    if (!h) return false;
    const b = h.body;
    const t = b.translation(_t);
    const q = b.rotation(_rot);
    this.toss = h;
    this.tossP.set(t.x, t.y, t.z);
    this.tossQ.set(q.x, q.y, q.z, q.w);
    this.tossV.set(dir.x * 2, up, dir.z * 2);
    this.tossY0 = t.y;
    this.tossDown = false;
    this.tossAge = 0;
    this.stats.launches++;
    return true;
  }

  private stepToss(dt: number): void {
    const h = this.toss;
    if (!h) return;
    if (!h.active) {
      this.toss = null;
      return;
    }
    this.tossAge += dt;
    const g = worldGravity();
    this.tossV.y -= g * dt;
    this.tossP.addScaledVector(this.tossV, dt);
    // a slow nose-up tumble while it hangs in the air
    _q.setFromAxisAngle(_a.set(1, 0, 0).applyQuaternion(this.tossQ), (this.tossDown ? 0.6 : -0.25) * dt);
    this.tossQ.premultiply(_q).normalize();
    try {
      h.body.setNextKinematicTranslation({ x: this.tossP.x, y: this.tossP.y, z: this.tossP.z });
      h.body.setNextKinematicRotation({ x: this.tossQ.x, y: this.tossQ.y, z: this.tossQ.z, w: this.tossQ.w });
    } catch {
      this.toss = null;
      return;
    }
    if ((this.tossV.y < 0 && this.tossP.y <= this.tossY0) || this.tossAge > 8) {
      const ctx = this.ctx;
      const id = h.id;
      const v = this.tossV;
      this.toss = null;
      try {
        h.release({ x: v.x, y: Math.max(v.y, -6), z: v.z }, { x: 0, y: 0, z: 0 });
      } catch {
        /* the hold ended */
      }
      _p.copy(this.tossP);
      ctx.fx.splash?.({ position: _p, velocity: _v.copy(v), size: Math.min(18, 4 + Math.abs(v.y) * 0.18) });
      if (this.tossDown) {
        const ships = shipsOf(ctx);
        try {
          ships?.damage?.(id, { point: _p, area: 10, energy: 4e7 });
          ships?.split?.(id, 0.5);
        } catch (err) {
          reportError('[heroCombos] ship snap failed', err);
        }
        this.emit('hammerHit', _p, 1.2);
        this.rings?.spawn(_p, 12, 0.4, WHITE, 1.3);
        this.slow('impact', 0.3, 0.3);
        this.sys()?.shake(0.8);
      }
    }
  }

  // ───────────────────────────── Storm Rush ─────────────────────────────
  private rushOrLunge(sys: HeroSystem): void {
    if (this.st !== St.Fight || !this.target.on) return;
    if (this.moving) {
      this.arrive = Arrive.Rush;
      return;
    }
    if (this.needLunge(sys)) this.startLunge(sys, Arrive.Rush);
    else this.startRush(sys);
  }

  private startRush(sys: HeroSystem): void {
    this.st = St.Rush;
    this.rushT = 0;
    this.rushN = 0;
    this.queued = 0;
    this.pending = '';
    this.blinkQ = false;
    this.stats.rushes++;
    this.ghosts?.color(sys.kiColor);
    sys.fxs.flare(sys.ctl.state.position, 0.8, sys.kiColor);
    sys.fovPunch(5);
    this.emit('rush', sys.ctl.state.position, 1);
  }

  private rushHit(sys: HeroSystem, i: number): void {
    const ctx = this.ctx;
    const t = this.target;
    this.n++;
    this.stats.hits++;
    if (this.n > this.stats.best) this.stats.best = this.n;
    const s = sys.ctl.state;
    _d.subVectors(t.pos, s.position);
    if (this.standFlat) _d.y = 0;
    if (_d.lengthSq() < 1e-4) _d.copy(this.standDir).multiplyScalar(-1);
    _d.normalize();
    // fists land all over the near side
    const sp = Math.min(2.5, 0.5 + t.radius);
    _f.copy(t.pos).addScaledVector(_d, -t.radiusAlong(this.ctx, -_d.x, -_d.z));
    _f.x += rr(-sp, sp) * 0.5;
    _f.y += rr(-0.4, 0.8) * Math.min(1.6, 0.6 + t.radius * 0.5);
    _f.z += rr(-sp, sp) * 0.5;
    const D = this.dmgScale(sys);
    try {
      // D01 every 3rd blow (3 × 0.3×: the same total, a third of the queries), × the form's damage scale
      if (i % 3 === 2) {
        const m = 3 * HC.rushDmg * D;
        if (t.kind === 'foe') this.foeBlow('rush', D, 1, _f, _d);
        else if (t.kind === 'plane') {
          const p = skyPlaneById(ctx, t.sky);
          if (p && i % 6 === 5) breakAt(ctx, { tracked: p.tracked, sky: p }, _f, nearestPart(p.visual, _f), 2.5, 8e5 * m, { trail: false });
        } else if (t.kind === 'ship') {
          if (i % 9 === 8) shipsOf(ctx)?.damage?.(t.ship, { point: _f, area: 0.6, energy: 1e6 });
          ctx.damage?.apply({ position: _f, radius: 2, impulse: HC.hitImpulse * m, kind: 'impact', source: 'hero.rush', sourceRef: sys, dir: _d });
        } else if (t.kind !== 'person') {
          // a car shudders and dents but holds together for the final punch (it explodes where it lands)
          ctx.damage?.apply({ position: _f, radius: 2, impulse: HC.hitImpulse * m, kind: 'impact', source: 'hero.rush', sourceRef: sys, dir: _d, collider: t.col >= 0 ? t.col : undefined, push: false, normal: t.mass === Infinity ? t.normal : undefined, damage: t.kind === 'car' ? HC.vehicleDp * 0.5 * D : undefined });
        }
      }
      // the target shudders in place
      if (t.kind === 'person') ctx.ragdolls?.throwAt(t.pos, 1.3, _d.x * 1.5 + rr(-1.2, 1.2), 2.6 + rr(0, 1.2), _d.z * 1.5 + rr(-1.2, 1.2));
      else if (t.kind === 'car' || t.kind === 'piece' || t.kind === 'prop') {
        if (i === 0 && t.kind === 'car') ctx.features.traffic?.wake(t.col);
        const b = t.body(ctx);
        if (b && b.isDynamic()) {
          const lv = b.linvel(_t);
          _o.x = lv.x * 0.3 + _d.x * 0.6 + rr(-0.9, 0.9);
          _o.y = Math.max(lv.y * 0.3, 0) + rr(0.4, 1.6);
          _o.z = lv.z * 0.3 + _d.z * 0.6 + rr(-0.9, 0.9);
          b.setLinvel(_o, true);
          _o2.x = rr(-1.4, 1.4);
          _o2.y = rr(-0.9, 0.9);
          _o2.z = rr(-1.4, 1.4);
          b.setAngvel(_o2, true);
        }
      }
    } catch (err) {
      reportError('[heroCombos] rush hit failed', err);
    }
    if (i % 2 === 0) this.rings?.spawn(_f, rr(1.4, 2.4) * (t.kind === 'plane' || t.kind === 'ship' ? 1.8 : 1) * Math.sqrt(this.fxScale(sys)), 0.12, WHITE, 0.8);
    if (i % 2 === 1) sys.fxs.punch(_f, _d, 0.35, sys.kiColor);
    if (i % 3 === 0) sys.strike(i % 2 === 0 ? 'jabL' : 'jabR', Math.atan2(_d.x, _d.z));
    sys.shake(0.05);
    this.emit('rushHit', _f, 0.5, this.n);
  }

  /** The 4× punch: it flies along the camera direction (cars 90 m/s, people 60), then explodes where it stops. */
  private rushFinal(sys: HeroSystem): void {
    const ctx = this.ctx;
    const t = this.target;
    this.n++;
    this.stats.hits++;
    if (this.n > this.stats.best) this.stats.best = this.n;
    // H04 forms: D01 / energies × the damage scale, flight speeds × its square root
    const D = this.dmgScale(sys);
    const k = Math.sqrt(D);
    if (this.rushAim) _v.copy(this.rushDir);
    else ctx.engine.camera.getWorldDirection(_v);
    this.rushAim = false;
    const lift = Math.sin(HC.rushLift * (Math.PI / 180));
    if (_v.y < lift) {
      const h = len2(_v.x, _v.z) || 1;
      const c = Math.sqrt(1 - lift * lift);
      _v.set((_v.x / h) * c, lift, (_v.z / h) * c);
    }
    _d.subVectors(t.pos, sys.ctl.state.position).normalize();
    _f.copy(t.pos).addScaledVector(_d, -t.radiusAlong(this.ctx, -_d.x, -_d.z));
    let flies = false;
    try {
      switch (t.kind) {
        case 'foe':
          // H09: the rival flies along the camera (his controller smashes through what is in the way)
          this.foeBlow('rushFinal', D, 1, _f, _v);
          break;
        case 'person': {
          const sp = HC.rushPerson * k;
          ctx.npcs.ragdollHit?.(t.pos.x, t.pos.y, t.pos.z, 1.1, _v.x * sp, _v.y * sp, _v.z * sp);
          ctx.ragdolls?.throwAt(t.pos, 1.4, _v.x * sp, _v.y * sp, _v.z * sp);
          flies = true;
          break;
        }
        case 'car':
        case 'piece':
        case 'prop': {
          ctx.damage?.apply({ position: _f, radius: 3, impulse: HC.hitImpulse * HC.rushFinal * D, kind: 'impact', source: 'hero.rush', sourceRef: sys, dir: _v, collider: t.col >= 0 ? t.col : undefined, push: false, damage: t.kind === 'car' ? HC.vehicleDp * 2 * D : undefined });
          const b = t.body(ctx);
          if (b && b.isDynamic()) {
            const sp = (t.kind === 'car' ? HC.rushCar : HC.rushCar * 0.8) * k;
            b.wakeUp();
            b.setLinvel({ x: _v.x * sp, y: _v.y * sp, z: _v.z * sp }, true);
            b.setAngvel({ x: -_v.z * 3 + rr(-1, 1), y: rr(-2, 2), z: _v.x * 3 + rr(-1, 1) }, true);
            flies = true;
          }
          break;
        }
        case 'plane': {
          const p = skyPlaneById(ctx, t.sky);
          if (p) {
            breakAt(ctx, { tracked: p.tracked, sky: p }, _f, nearestPart(p.visual, _f), HC.planeR + 3, 5e6 * D, { middle: true });
            this.bodiesNear(_f, Math.min(45, Math.max(10, t.length * 0.5)), 1, -1, 45, _v);
          }
          break;
        }
        case 'ship':
          shipsOf(ctx)?.damage?.(t.ship, { point: _f, area: 5 * k, energy: 2e7 * D });
          ctx.damage?.apply({ position: _f, radius: 6, impulse: 30 * D, kind: 'impact', source: 'hero.rush', sourceRef: sys, dir: _v });
          break;
        case 'building':
          ctx.damage?.apply({ position: _f, radius: 6, impulse: 40 * D, kind: 'impact', source: 'hero.rush', sourceRef: sys, dir: _d, normal: t.normal, collider: t.col >= 0 ? t.col : undefined, damage: HC.facadeDmg * 2.5 * D });
          sys.fxs.smash(_f, t.normal, 400);
          break;
        default:
          ctx.damage?.apply({ position: _f, radius: 5, impulse: 30 * D, kind: 'impact', source: 'hero.rush', sourceRef: sys, dir: _d, normal: t.normal });
          if (t.kind === 'volcano' && t.volcano) this.wakeVolcano(t.volcano);
          break;
      }
    } catch (err) {
      reportError('[heroCombos] rush final failed', err);
    }
    sys.strike('uppercut', Math.atan2(_d.x, _d.z));
    this.rings?.spawn(_f, 7.5 * Math.sqrt(this.fxScale(sys)), 0.3, WHITE, 1.6);
    sys.fxs.punch(_f, _v, 1, sys.kiColor);
    sys.fxs.flare(_f, 0.7, sys.kiColor);
    this.hitStop(HC.hitStopHammer);
    sys.shake(0.7);
    sys.fovPunch(9);
    this.emit('rushEnd', _f, 1, this.n);
    if (flies) {
      this.fly.copyFrom(t);
      this.flyFrom.copy(t.pos);
      this.flyAge = 0;
      this.flyPrevSpeed = 0;
      this.lastRushDistance = 0;
      this.flyD = D;
      this.flyE = this.fxScale(sys);
    }
    this.ghosts?.hide();
    this.endFight();
    this.lastHitT = this.rclock;
  }

  // ───────────────────────────── per step ─────────────────────────────
  fixedUpdate(dt: number): void {
    if (this.ctx.game.state !== 'driving') return;
    this.clock += dt;
    this.stepToss(dt);
    this.stepDrive(dt);
    this.stepFly(dt);
    const sys = this.sys();
    if (!sys) return;
    if (!sys.active || (this.ctx.game.mode as string) !== 'hero') {
      if (this.st !== St.Idle) this.endFight();
      return;
    }
    this.stepAuto(sys);
    if (this.st === St.Idle) return;
    const t = this.target;
    if (this.st !== St.Watch && !t.refresh(this.ctx, dt)) {
      this.endFight();
      return;
    }
    this.fightT += dt;
    switch (this.st) {
      case St.Fight:
        this.stepFight(sys, dt);
        break;
      case St.Launched:
        this.stepLaunched(sys, dt);
        break;
      case St.Follow:
        this.stepFollow(sys, dt);
        break;
      case St.Watch:
        this.watchT += dt;
        this.setHero(sys, this.hoverAt, dt);
        if (this.watchT > (this.drive.on ? 1.6 : 0.7)) this.endFight();
        break;
      case St.Rush:
        this.stepRush(sys, dt);
        break;
      default:
        break;
    }
  }

  private stepFight(sys: HeroSystem, dt: number): void {
    if (this.moving) {
      this.stepMove(sys, dt);
      return;
    }
    // glued at the standoff (a knocked car drags him along), the stick escapes the window
    this.standoff(sys, _g);
    this.glue(sys, _g, dt, 16);
    if (this.pending) {
      if (this.clock >= this.pendingAt) this.contact(sys);
      else {
        // the swinging fist keeps reaching for the (knocked, sliding) target
        this.aimAt(sys, this.pending);
        sys.strikeAim(_f);
      }
      return;
    }
    if (this.st !== St.Fight) return;
    const inp = this.ctx.input.state;
    if (!this.autoCmd && (Math.abs(inp.moveY) > 0.6 || inp.up > 0.5 || inp.down > 0.5) && this.queued === 0) {
      this.endFight();
      return;
    }
    if (this.queued > 0 && this.rclock >= this.nextHitAt) {
      this.queued--;
      const up = this.queuedUpper;
      this.queuedUpper = false;
      if (this.rclock > this.windowEnd + 0.25) this.resetChain();
      if (this.needLunge(sys)) this.startLunge(sys, Arrive.Hit);
      else this.hit(sys, up);
      return;
    }
    // the rhythm window ran out
    if (this.queued === 0 && this.rclock > this.windowEnd && this.autoQ.length === 0) this.endFight();
  }

  private stepMove(sys: HeroSystem, dt: number): void {
    this.moveT += dt;
    const u = Math.min(1, this.moveT / Math.max(1e-3, this.moveDur));
    const e = 1 - Math.pow(1 - u, 2.2);
    if (this.arrive === Arrive.Hammer) _g.copy(this.target.pos).add(this.followOff);
    else this.standoff(sys, _g);
    _p.lerpVectors(this.moveFrom, _g, e);
    this.setHero(sys, _p, dt);
    if (u < 1) return;
    this.moving = false;
    const a = this.arrive;
    this.arrive = Arrive.None;
    sys.pose('guard', true);
    this.poseOn = true;
    if (a === Arrive.Hit) this.hit(sys, this.queuedUpper);
    else if (a === Arrive.Hammer) {
      this.st = St.Follow;
      this.followT = 0;
      this.hammerNow(sys);
    } else if (a === Arrive.Rush) this.startRush(sys);
    this.queuedUpper = false;
  }

  private stepLaunched(sys: HeroSystem, dt: number): void {
    const t = this.target;
    if (this.moving) {
      this.stepMove(sys, dt);
      return;
    }
    this.setHero(sys, this.hoverAt, dt);
    const age = this.clock - this.launchT;
    if (this.blinkQ && age > 0.12) {
      this.blinkQ = false;
      this.blinkBehind(sys);
      return;
    }
    // it came back down without a finisher (or flew off): the chain ends
    const floor = sys.floorAt(t.pos.x, t.pos.z, t.pos.y);
    if (age > HC.launchS || (age > 0.4 && t.vel.y <= 0 && t.pos.y - floor < 1.6)) this.endFight();
  }

  private stepFollow(sys: HeroSystem, dt: number): void {
    const t = this.target;
    this.followT += dt;
    if (this.hammerAt >= 0) {
      // the hammer dive: off his spot slowly, onto its top fast (u²), arriving on the contact frame
      const u = Math.min(1, (this.clock - this.hamT0) / Math.max(0.02, this.hammerAt - this.hamT0));
      _p.lerpVectors(this.hamFrom, this.hamTo, u * u);
      _g.copy(t.pos).add(_p);
      this.setHero(sys, _g, dt);
      _f.copy(t.pos);
      _f.y += t.top();
      sys.strikeAim(_f);
      if (this.clock >= this.hammerAt) this.hammerContact(sys);
      return;
    }
    _g.copy(t.pos).add(this.followOff);
    this.setHero(sys, _g, dt);
    if (this.followT > HC.followS) this.endFight();
  }

  private stepRush(sys: HeroSystem, dt: number): void {
    if (this.moving) {
      this.stepMove(sys, dt);
      return;
    }
    this.standoff(sys, _g);
    this.glue(sys, _g, dt, 20);
    this.rushT += dt;
    const step = HC.rushS / Math.max(1, HC.rushHits);
    while (this.rushN < HC.rushHits && this.rushT >= (this.rushN + 1) * step) this.rushHit(sys, this.rushN++);
    if (this.rushN >= HC.rushHits && this.rushT >= HC.rushS + 0.06) this.rushFinal(sys);
  }

  /**
   * Move the hero toward a point and write his pose: carried along with the target (a knocked car, a falling jumbo at
   * 200 m/s), then a critically damped correction (≤ 90 m/s relative) onto the goal.
   */
  private glue(sys: HeroSystem, goal: THREE.Vector3, dt: number, rate: number): void {
    const s = sys.ctl.state;
    _b.copy(s.position).addScaledVector(this.target.vel, dt);
    _p.copy(goal).addScaledVector(this.target.vel, dt).sub(_b).multiplyScalar(1 - Math.exp(-dt * rate));
    const max = 90 * dt;
    const l = _p.length();
    if (l > max) _p.multiplyScalar(max / l);
    _p.add(_b);
    this.setHero(sys, _p, dt);
  }

  private setHero(sys: HeroSystem, p: THREE.Vector3, dt: number): void {
    const s = sys.ctl.state;
    _w.subVectors(p, s.position).multiplyScalar(1 / Math.max(1e-3, dt));
    const floor = sys.floorAt(p.x, p.z, p.y);
    _a.copy(p);
    if (_a.y < floor + HIP) _a.y = floor + HIP;
    sys.setPose(_a, _w, Math.max(0, _a.y - HIP - floor));
  }

  /** The hammered target falling: contact with the street / a roof → the impact. */
  private stepDrive(dt: number): void {
    const d = this.drive;
    if (!d.on) return;
    this.driveAge += dt;
    if (!d.refresh(this.ctx, dt) || this.driveAge > 3.5) {
      d.on = false;
      return;
    }
    const clear = d.kind === 'person' ? 0.9 : Math.max(0.8, d.radius);
    const vy = d.vel.y;
    let hit = false;
    let floor = d.pos.y - 100;
    try {
      floor = this.ctx.world.groundHeightAt(d.pos.x, d.pos.z);
    } catch {
      /* keep */
    }
    // a lake / the sea under it: it meets the surface (a water column, no crater)
    let water = false;
    try {
      const w = this.ctx.terrain?.waterAt?.(d.pos.x, d.pos.z);
      if (typeof w === 'number' && Number.isFinite(w) && w > floor) {
        floor = w;
        water = true;
      }
    } catch {
      /* no water source */
    }
    const reach = Math.max(0, -vy * dt) + clear + 0.4;
    _n.set(0, 1, 0);
    _b.set(d.pos.x, floor, d.pos.z);
    if (d.pos.y - reach <= floor) hit = true;
    else {
      const world = this.ctx.physics.world;
      if (world) {
        _ray.origin.x = d.pos.x;
        _ray.origin.y = d.pos.y;
        _ray.origin.z = d.pos.z;
        try {
          const h = world.castRayAndGetNormal(_ray, reach, true, undefined, groups(G.DEBRIS, G.WORLD), undefined, d.kind === 'person' ? undefined : (d.body(this.ctx) ?? undefined));
          if (h) {
            hit = true;
            _b.set(d.pos.x, d.pos.y - h.timeOfImpact, d.pos.z);
            _n.set(h.normal.x, h.normal.y, h.normal.z);
            if (_n.y < 0.3) _n.set(0, 1, 0);
          }
        } catch {
          /* world rebuilt */
        }
      }
    }
    // it stopped falling on something (bounced off a roof edge, the car under it)
    if (!hit && this.driveAge > 0.3 && vy > -6) {
      hit = true;
      _b.set(d.pos.x, d.pos.y - clear, d.pos.z);
    }
    if (!hit) return;
    d.on = false;
    const speed = Math.max(20, -vy);
    const ctx = this.ctx;
    const sys = this.sys();
    const vehicle = d.kind === 'car' || d.kind === 'piece' || d.kind === 'prop';
    if (water && _b.y <= floor + 0.5) {
      // into the water: a column and a ring wall of water (no crater); the water brakes it (no 80 m/s into the bed)
      if (vehicle) {
        const b = d.body(ctx);
        if (b && b.isDynamic()) {
          const lv = b.linvel(_t);
          b.setLinvel({ x: lv.x * 0.3, y: Math.max(lv.y, -7), z: lv.z * 0.3 }, true);
        }
      }
      this.hammerSplash(sys, _b, speed);
      return;
    }
    if (vehicle) {
      const b = d.body(ctx);
      if (b && b.isDynamic()) {
        b.setTranslation({ x: d.pos.x, y: _b.y + clear + 0.05, z: d.pos.z }, true);
        const lv = b.linvel(_t);
        b.setLinvel({ x: lv.x * 0.15, y: 3.2, z: lv.z * 0.15 }, true);
        b.setAngvel({ x: rr(-1.2, 1.2), y: rr(-0.6, 0.6), z: rr(-1.2, 1.2) }, true);
      }
      // folded: V05 crushes a fast-hammered car flat; slower ones take D01 crush damage (dents, a split car)
      _p.set(d.pos.x, _b.y + clear, d.pos.z);
      const folded = d.kind === 'car' && speed >= HC.foldSpeed && this.fold(d.col, _p);
      try {
        ctx.damage?.apply({ position: _p, radius: 3.2, impulse: 30 * this.driveD, kind: 'crush', source: 'hero.hammer', dir: DOWN, collider: !folded && d.col >= 0 ? d.col : undefined, push: false, damage: 900 * (speed / HC.hammerSpeed) * this.driveD });
      } catch (err) {
        reportError('[heroCombos] car crush failed', err);
      }
    }
    // the landing kit's pushes spare the body it drove in (else they blow it straight back out of its crater)
    const spare = d.kind === 'person' ? 1.6 : vehicle ? Math.max(1.4, Math.max(d.hw, d.radius) + 0.6) : 0;
    this.hammerImpact(sys, _b, _n, speed, '', this.driveD, this.driveE, spare);
  }

  /**
   * V05 fold: a hammered car meeting the street flat out is crushed flat (body at ~35 % height, glass out, tyres flat;
   * dead and silent). Fleet vehicles (D01 destructibles owned by their FleetVehicle) fold now; R04 traffic once it has
   * `crush` (asked of T5); anything else just bursts its glass. True = folded by its owner (D01 hits skip it).
   */
  private fold(col: number, at: THREE.Vector3): boolean {
    const ctx = this.ctx;
    let done = false;
    try {
      const h = col >= 0 ? ctx.damage?.byCollider(col) : null;
      const o = h && !h.dead && h.spec.kind === 'vehicle' ? (h.spec.owner as Partial<Crushable> | undefined) : undefined;
      if (o && typeof o.crush === 'function' && o.alive !== false) {
        o.crush();
        done = true;
      }
      // TODO(R04): drop the cast once T5's TrafficApi has crush(colliderHandle)
      if (!done && col >= 0) done = !!(ctx.features.traffic as TrafficCrush | undefined)?.crush?.(col);
    } catch (err) {
      reportError('[heroCombos] car fold failed', err);
    }
    if (!done) {
      // no crush API for it: the windows still go
      try {
        ctx.fx.glassShards(at, 14);
        ctx.events.emit('glassBreak', { position: at, shattered: true });
      } catch {
        /* fx not ready */
      }
    }
    return done;
  }

  /** The hammered target met water: a column, a ring wall (F09's curtain), D01 on the surface (E04 waves), no crater. */
  private hammerSplash(sys: HeroSystem | null, at: THREE.Vector3, speed: number): void {
    const ctx = this.ctx;
    const k = THREE.MathUtils.clamp(speed / HC.hammerSpeed, 0.4, 1.6);
    const e = Math.sqrt(this.driveE);
    try {
      ctx.damage?.apply({ position: at, radius: HC.hammerDmgR * e, impulse: 20 * k * this.driveD, kind: 'impact', source: 'hero.hammer' });
    } catch (err) {
      reportError('[heroCombos] hammer splash damage failed', err);
    }
    _v.set(0, -speed, 0);
    ctx.fx.splash?.({ position: at, velocity: _v, size: Math.min(30, (10 + 8 * k) * e) });
    const kit = kitOf(ctx);
    if (kit) {
      try {
        _v.set(0, 6 + 10 * k, 0);
        waterWall(kit, at, UP, 0, (5 + 4 * k) * e, _v, Math.min(60, (14 + 20 * k) * e), at.y);
      } catch (err) {
        reportError('[heroCombos] hammer water wall failed', err);
      }
    }
    if (sys?.active) {
      sys.shake(0.7);
      sys.fovPunch(8);
    }
    _p.copy(at);
    _p.y += 0.6;
    this.rings?.spawn(_p, 11 * e, 0.36, WHITE, 1.5);
    this.slow('impact', 0.3, 0.3);
    this.impactAt.copy(at);
    this.impactT = this.clock;
    this.emit('hammerHit', at, k);
  }

  /** The rush-punched target in flight: distance (lastRushDistance), then it explodes where it stops / hits hard. */
  private stepFly(dt: number): void {
    const f = this.fly;
    if (!f.on) return;
    this.flyAge += dt;
    if (!f.refresh(this.ctx, dt)) {
      f.on = false;
      return;
    }
    const d = len2(f.pos.x - this.flyFrom.x, f.pos.z - this.flyFrom.z);
    if (d > this.lastRushDistance) this.lastRushDistance = d;
    const sp = f.vel.length();
    const hard = this.flyAge > 0.25 && this.flyPrevSpeed - sp > 35;
    this.flyPrevSpeed = sp;
    if (!(hard || (this.flyAge > 0.7 && sp < 5) || this.flyAge > 9)) return;
    f.on = false;
    if (f.kind !== 'car') return;
    // and it explodes where it ends up
    const ctx = this.ctx;
    try {
      const r = 9 * Math.sqrt(this.flyE);
      if (ctx.fx.blast) ctx.fx.blast({ position: f.pos, radius: r, source: 'hero.rush', collider: f.col >= 0 ? f.col : undefined, dp: 4000 * this.flyD, impulse: 13 * Math.sqrt(this.flyD) });
      else ctx.damage?.apply({ position: f.pos, radius: r, impulse: 13 * Math.sqrt(this.flyD), kind: 'explosion', source: 'hero.rush', legacyEvent: true });
    } catch (err) {
      reportError('[heroCombos] rush explosion failed', err);
    }
  }

  /** `hero combo …` scripted chains (one action per beat, game time). */
  private stepAuto(sys: HeroSystem): void {
    if (!this.autoQ.length || this.clock < this.autoNext || this.moving || this.hammerAt >= 0 || this.pending) return;
    if (this.st === St.Rush) return;
    const a = this.autoQ.shift() ?? '';
    this.autoCmd = true;
    let gap = 0.22;
    switch (a) {
      case 'tap':
        if (this.st === St.Idle || this.st === St.Watch) {
          this.autoQ.length = 0;
          break;
        }
        if (!this.tap(sys, false)) this.autoQ.length = 0;
        break;
      case 'upper':
        if (this.st === St.Fight) this.tap(sys, true);
        gap = 0.4;
        break;
      case 'blink':
        if (this.st === St.Launched) this.blinkBehind(sys);
        else if (this.st !== St.Follow) this.autoQ.length = 0;
        gap = 0.32;
        break;
      case 'hammer':
        if (this.st === St.Launched || this.st === St.Follow) this.hammer(sys);
        this.autoQ.length = 0;
        break;
      case 'rush':
        this.rushOrLunge(sys);
        this.autoQ.length = 0;
        break;
      default:
        this.autoQ.length = 0;
        break;
    }
    this.autoNext = this.clock + gap;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(_dt: number, _alpha: number): void {
    const t = this.target;
    const g = this.ghosts;
    if (!g) return;
    if (this.st !== St.Rush || !t.on) {
      if (g.mesh.visible) g.hide();
      return;
    }
    // 8 afterimage arms in a fan on his side of the target, each thrusting in on its own beat (6 per second)
    const sys = this.sys();
    const sc = t.kind === 'person' ? 1 : t.kind === 'plane' || t.kind === 'ship' || t.mass === Infinity ? 2.6 : 1.5;
    const arm = 0.62 * sc;
    const fadeIn = Math.min(1, this.rushT / 0.15);
    const base = Math.atan2(this.standDir.x, this.standDir.z);
    for (let i = 0; i < GHOSTS; i++) {
      const ph = (this.rushT * 6 + i * 0.37) % 1;
      const thrust = Math.sin(Math.PI * ph) ** 2;
      const a = base + (i - 3.5) * 0.24;
      const vy = (i % 3) - 1;
      _a.set(Math.sin(a), 0, Math.cos(a));
      const r0 = t.radius + 0.05 + (1 - thrust) * 0.9 * sc;
      _b.copy(t.pos).addScaledVector(_a, r0);
      _b.y += vy * 0.35 * sc + 0.15;
      _f.copy(_b).addScaledVector(_a, arm);
      _f.y += 0.08 * sc;
      g.set(i, _f, _b, 0.6 * (0.35 + 0.65 * thrust) * fadeIn, sc);
    }
    g.commit();
    void sys;
  }

  /** Hero frame (inside HeroSystem.update): the look eases toward the fight unless the player looks around. */
  private heroFrame(_dt: number): void {
    const sys = this.sys();
    if (!sys || this.st === St.Idle) return;
    const realDt = this.ctx.engine.realDt;
    const inp = this.ctx.input.state;
    if (Math.abs(inp.lookX) + Math.abs(inp.lookY) > 0.5) this.lookHold = 0.7;
    if (this.lookHold > 0) {
      this.lookHold -= realDt;
      return;
    }
    const s = sys.ctl.state;
    let P: THREE.Vector3;
    let rate = 6;
    let pMin = -1.2;
    let pMax = 1.2;
    if (this.st === St.Watch) {
      P = this.drive.on ? this.drive.pos : this.impactAt;
      rate = 3.5;
    } else {
      P = this.target.pos;
      if (this.st === St.Fight || this.st === St.Rush) {
        pMin = -0.45;
        pMax = 0.55;
      } else if (this.st === St.Launched) rate = 4;
      else rate = 2.5;
    }
    sys.centerOf(_a);
    const dx = P.x - _a.x, dy = P.y - _a.y, dz = P.z - _a.z;
    const h = len2(dx, dz);
    if (h < 0.3 && Math.abs(dy) < 0.3) return;
    const k = 1 - Math.exp(-realDt * rate);
    let dyaw = Math.atan2(dx, dz) - s.yaw;
    while (dyaw > Math.PI) dyaw -= TAU;
    while (dyaw < -Math.PI) dyaw += TAU;
    if (h > 0.6) s.yaw += dyaw * k;
    const want = THREE.MathUtils.clamp(Math.atan2(dy - 0.4, Math.max(0.5, h)), pMin, pMax);
    s.pitch += (want - s.pitch) * k;
  }

  uiUpdate(realDt: number): void {
    this.rclock += realDt;
    const g = this.ctx.game;
    if (this.stopT > 0) {
      this.stopT -= realDt;
      if (this.stopT <= 0) g.holdTimeScale('heroCombos.hitstop', null);
    }
    if (this.blinkSlowT > 0) {
      this.blinkSlowT -= realDt;
      if (this.blinkSlowT <= 0) g.holdTimeScale('heroCombos.blink', null);
    }
    if (this.juggleT > 0) {
      this.juggleT -= realDt;
      if (this.juggleT <= 0) g.holdTimeScale('heroCombos.juggle', null);
    }
    if (this.impactSlowT > 0) {
      this.impactSlowT -= realDt;
      if (this.impactSlowT <= 0) g.holdTimeScale('heroCombos.impact', null);
    }
    this.rings?.tick(realDt);
    // FIRE still held after the press that started the chain: the Storm Rush at 0.6 s (exact, not at X01's 8 Hz)
    const sys = this.sys();
    const fireHeld = this.ctx.input.held('weapon.fire');
    if (this.pressHandled && this.st === St.Fight && this.target.on && sys?.active && fireHeld && this.rclock - this.pressT >= HC.rushHold && this.ctx.weapons?.current?.id === 'ki') {
      this.rushOrLunge(sys);
    }
    // a release another power swallowed: the next press is fresh anyway
    if (this.pressHandled && !fireHeld && this.rclock - this.pressT > 0.05) this.pressHandled = false;
    const live = this.st !== St.Idle || this.rclock - this.lastHitT < 1.4;
    const win = this.st === St.Fight && !this.moving && this.n > 0 ? (this.windowEnd - this.rclock) / Math.max(0.05, this.windowEnd - this.lastHitT) : -1;
    this.hud?.update(realDt, live && !!sys?.active, this.n, win);
  }

  // ───────────────────────────── agent ─────────────────────────────
  private command(args: string[], raw: string): string | null {
    void raw;
    const sub = args[0];
    if (sub !== 'combo' && sub !== 'uppercut' && sub !== 'rush' && sub !== 'hammer') return null;
    const sys = this.sys();
    if (!sys?.active) return 'error: the hero is not active';
    if (sub === 'hammer') {
      if (this.st === St.Launched || this.st === St.Follow) {
        this.autoCmd = true;
        this.hammer(sys);
        return 'hammer-fist';
      }
      // nothing in the air: launch what is in reach first (uppercut → blink → hammer), else smash the street
      this.reset();
      if (acquire(this.ctx, sys, this.target, 12, 180)) return this.engage(sys, ['upper', 'blink', 'hammer'], 'hammer-fist');
      const s = sys.ctl.state;
      _cmd.set(s.position.x, sys.floorAt(s.position.x, s.position.z, s.position.y - HIP), s.position.z);
      sys.strike('hammer', s.yaw);
      this.hammerImpact(sys, _cmd, UP, HC.hammerSpeed, '');
      return 'hammer-fist into the street';
    }
    const words = phrase(args, 1);
    this.reset();
    const name = acquireWords(this.ctx, sys, this.target, words);
    if (!name) return `error: no ${(words.join(' ') || 'car').replace('nearest ', '')} to fight`;
    // far targets (a plane 2 km out, a ship): blink next to it first, the lunge does the last metres
    const s = sys.ctl.state;
    const far = this.target.pos.distanceTo(s.position);
    if (far > 120) {
      _d.subVectors(s.position, this.target.pos).normalize();
      _p.copy(this.target.pos).addScaledVector(_d, this.target.radius + 14);
      const fl = sys.floorAt(_p.x, _p.z, _p.y);
      if (_p.y < fl + HIP + 0.5) _p.y = fl + HIP + 0.5;
      sys.blinkTo(_p, { vel: this.target.vel });
    }
    if (sub === 'uppercut') return this.engage(sys, ['upper'], `uppercut on ${name}`);
    if (sub === 'rush') {
      // filmable: the final punch goes down the longest clear line from the target, he fights from the other side
      const t = this.target;
      if (t.kind === 'car' || t.kind === 'person' || t.kind === 'piece' || t.kind === 'prop') {
        this.ctx.engine.camera.getWorldDirection(_v);
        this.clearestDir(t.pos, _v, this.rushDir, t.kind === 'person' ? -1 : t.body(this.ctx)?.handle ?? -1);
        this.rushAim = true;
        this.keepSide = true;
        this.standFlat = true;
        this.standDir.copy(this.rushDir).multiplyScalar(-1);
      }
      return this.engage(sys, ['rush'], `Storm Rush on ${name}`);
    }
    const launch = this.target.launchable;
    return this.engage(sys, launch ? ['tap', 'tap', 'tap', 'tap', 'blink', 'hammer'] : ['tap', 'tap', 'tap', 'tap', 'tap', 'tap', 'tap', 'tap'], `combo on ${name}${launch ? ' (to the hammer-fist)' : ''}`);
  }

  /** The horizontal direction from p with the longest clear run (≤ 320 m) → out (unit), ahead of `prefer` breaks ties. */
  private clearestDir(p: THREE.Vector3, prefer: THREE.Vector3, out: THREE.Vector3, excludeBody: number): void {
    const world = this.ctx.physics.world;
    out.set(prefer.x, 0, prefer.z);
    if (out.lengthSq() < 1e-4) out.set(0, 0, 1);
    out.normalize();
    if (!world) return;
    let ex = null;
    try {
      ex = excludeBody >= 0 ? world.getRigidBody(excludeBody) : null;
    } catch {
      ex = null;
    }
    const ox = out.x, oz = out.z;
    let best = -Infinity;
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * TAU;
      const dx = Math.sin(a), dz = Math.cos(a);
      _ray2.origin.x = p.x;
      _ray2.origin.y = p.y + 1.2;
      _ray2.origin.z = p.z;
      _ray2.dir.x = dx;
      _ray2.dir.y = 0.04;
      _ray2.dir.z = dz;
      let d = 320;
      try {
        const h = world.castRay(_ray2, 320, true, undefined, groups(G.DEBRIS, G.WORLD | G.PARKED), undefined, ex ?? undefined);
        if (h) d = h.timeOfImpact;
      } catch {
        /* world rebuilt */
      }
      const score = d + 30 * (dx * ox + dz * oz);
      if (score > best) {
        best = score;
        out.set(dx, 0, dz);
      }
    }
  }

  /** Commands: fight the acquired target with a scripted chain. */
  private engage(sys: HeroSystem, steps: string[], msg: string): string {
    this.autoCmd = true;
    this.begin(sys);
    this.autoCmd = true;
    this.autoQ = steps.slice();
    // the first step rides the lunge: it lands on arrival
    const first = this.autoQ[0];
    if (this.needLunge(sys)) {
      if (first === 'rush') {
        this.autoQ.shift();
        this.startLunge(sys, Arrive.Rush);
      } else if (first === 'tap' || first === 'upper') {
        this.autoQ.shift();
        this.queuedUpper = first === 'upper';
        this.startLunge(sys, Arrive.Hit);
      }
    }
    this.autoNext = this.clock + 0.05;
    return msg;
  }

  private status(out: Record<string, unknown>): void {
    out.combo = this.n;
    out.rank = rankOf(this.n);
    out.comboState = ST_NAME[this.st];
    out.comboTarget = this.target.on ? this.target.label : '';
    out.comboBest = this.stats.best;
    out.hammers = this.stats.hammers;
    out.rushes = this.stats.rushes;
    out.lastRushDistance = Math.round(this.lastRushDistance);
  }

  agentState(): Record<string, unknown> {
    return {
      state: ST_NAME[this.st],
      chain: this.n,
      rank: rankOf(this.n),
      target: this.target.on ? this.target.label : '',
      lastRushDistance: Math.round(this.lastRushDistance),
      timeHolds: this.stopT > 0 || this.blinkSlowT > 0 || this.juggleT > 0 || this.impactSlowT > 0,
      ...this.stats,
    };
  }
}
