import * as THREE from 'three';
import RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { skyGround, skySurface } from '../../missiles/ground';
import { len3 } from '../../npc/nogc';
import { phrase } from '../hero/agent';
import { beamClash, foeById, foeOnSegment, heroFoes, heroShotHandler, segSphere, type FoeHit } from '../hero/foes';
import { rotateToward } from '../hero/Controller';
import { onCraterGround } from '../hero/HeroFx';
import { breakAt, nearestPart, planeOfCollider, skyPlaneById, skyPlaneOnSegment, skyPlanes } from '../hero/planeHit';
import type { HeroActionId, HeroPower, IHero } from '../hero/types';
import type { HeroActionKind } from '../hero-planes/types';
import { shipOfCollider, shipOnSegment, shipsOf } from '../hero-planes/shipLink';
import { addBeamCaster, type BeamCaster } from '../hero-struggle/registry';
import { BEAMS } from './config';
import * as K from './kifx';
import { BodyPush } from './push';
import { Trench } from './trench';
import type { HeroBeamsApi } from './types';
import { BeamMesh, FL, FlareMesh, OrbMesh } from './visuals';

const MAXB = 72; // H09: the hero's 48 + a rival's 24 (owner caps in fireFrom)
const DEG = Math.PI / 180;
const HIP_GUESS = 1.03;
/** Ki colours per form (H04 replaces): the base ki is warm white-gold. */
const KI_COL: Record<string, readonly number[]> = {
  base: [1.0, 0.86, 0.5],
  gold: [1.0, 0.76, 0.26],
  blue: [0.42, 0.72, 1.0],
  violet: [0.8, 0.48, 1.0],
};
/** Coarse ground-march stations along the beam (m), then bisection. */
const MARCH = [0, 6, 15, 30, 55, 90, 140, 210, 300, 420, 580, 780, 1020, 1300, 1620, 2000, 2450, 3000];

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _e = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _sh = new THREE.Vector3();
const _hl = new THREE.Vector3();
const _hr = new THREE.Vector3();
const _ev = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _qq = new THREE.Quaternion();
const _half = new THREE.Vector3();
const _bt = { x: 0, y: 0, z: 0 };
const _ft = { t: 0 };
/** H09: blast owners (index 0 = the hero; foes add their ids). */
const OWNERS: string[] = ['hero'];
function ownerIndex(name: string): number {
  let i = OWNERS.indexOf(name);
  if (i < 0) {
    if (OWNERS.length >= 250) return 0;
    i = OWNERS.push(name) - 1;
  }
  return i;
}
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
const Z = new THREE.Vector3(0, 0, 1);

type TrackKind = 0 | 1 | 2 | 3; // none · body (collider handle) · sky plane (id) · point

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function hitKind(k: string | undefined): string {
  switch (k) {
    case 'parkedCar':
    case 'player':
      return 'car';
    case 'building':
      return 'building';
    case 'plane':
    case 'wreck':
      return 'plane';
    case 'prop':
    case 'staticProp':
      return 'prop';
    case 'npc':
      return 'person';
    case 'water':
      return 'water';
    default:
      return 'ground';
  }
}

/** F01's heat haze (one screen distortion pass, Medium+), when the fx kit has it. */
interface HazeLike {
  add(x: number, y: number, z: number, r: number, t0: number, life: number, strength: number, rise: number): void;
  punch(amount: number, seconds: number): void;
}
function hazeOf(ctx: GameContext): HazeLike | null {
  return (ctx.fx as unknown as { blastKit?: { haze?: HazeLike } | null }).blastKit?.haze ?? null;
}

function numAfter(args: readonly string[], key: string): number {
  const i = args.indexOf(key);
  if (i < 0 || i + 1 >= args.length) return NaN;
  return Number(args[i + 1]);
}

/**
 * H02 · KI BLASTS & NOVA BEAM (feature 'heroBeams', a HeroPower of H01). FIRE with nothing to punch = ki blasts (one
 * instanced comet per orb, CPU flight + one ray per orb per step, 8 per second held, homing on a soft-locked plane or
 * car); ALT held = the Nova Beam charges (stance, ball of light at the hip, motes, dust vortex, lifting pebbles), on
 * release it fires for 1.2–3 s: a 1.5–6 m beam, 3 km long, steerable at ≤ 45°/s, carving with D01 'beam' capsules
 * every 0.1 s (piercing buildings to the terrain above 70 % charge), throwing people and cars along it, breaking sky
 * planes (planeHit.ts), biting the ground with blasts every 0.25 s and, at full power, glassing a molten trench.
 * Q / SLAM = the ground pound (a shock ring flips every car within 25 m); in the air a dive slam (radius + agl / 10).
 */
export class BeamsSystem implements FeatureSystem, HeroBeamsApi {
  readonly name = 'heroBeams';
  // ── HeroBeamsApi ──
  charging = false;
  chargeT = 0;
  charge = 0;
  beamOn = false;
  beamCharge = 0;
  beamRadius = 0;
  /** T8-N01 Atlas form: the Nova Beam's width multiplier (×6 at 80 m tall). */
  widthK = 1;
  readonly beamOrigin = new THREE.Vector3();
  readonly beamEnd = new THREE.Vector3();
  beamT = 0;
  beamDur = 0;
  beamBiting = false;
  lastHit = '';
  readonly stats = { blasts: 0, hits: 0, beams: 0, pounds: 0, planes: 0, trench: 0, ships: 0 };
  /** The ship the beam is on (T7's fleet), seconds on it; the last hull it cut and when (no double cuts). */
  private shipId = '';
  private shipT = 0;
  private cutId = '';
  private cutAt = -99;

  private hero: IHero | null = null;
  private removePower: (() => void) | null = null;
  private orbs: OrbMesh | null = null;
  private beamMesh: BeamMesh | null = null;
  private flares: FlareMesh | null = null;
  private readonly push: BodyPush;
  private readonly trench: Trench;
  private offs: (() => void)[] = [];
  private clock = 0;

  // ── blasts (SoA, live in [0, bn)) ──
  private bn = 0;
  private readonly bp = new Float64Array(MAXB * 3);
  private readonly bq = new Float64Array(MAXB * 3);
  private readonly bv = new Float32Array(MAXB * 3);
  private readonly bd = new Float32Array(MAXB);
  private readonly bc = new Float32Array(MAXB * 3);
  private readonly btk = new Uint8Array(MAXB);
  private readonly btr = new Float64Array(MAXB);
  private readonly btp = new Float64Array(MAXB * 3);
  /** H05 engine sniping: the engine (1-based) a sky-plane blast homes on, 0 = the plane's centre. */
  private readonly bte = new Uint8Array(MAXB);
  /** H09: who fired blast i (OWNERS index: 0 = the hero). */
  private readonly bo = new Uint8Array(MAXB);
  private trailT = 0;
  private handLeft = false;
  private lightT = 0;
  private muzzleT = 0;
  private readonly muzzleAt = new THREE.Vector3();
  private readonly muzzleCol = [1, 1, 1];
  private impact2T = 0;
  private readonly impact2At = new THREE.Vector3();
  private readonly impact2Col = [1, 1, 1];
  private readonly trailCol = [1, 1, 1];
  /** A plane hit outranks the ground the beam bites behind it for a few seconds (status `lastHit`). */
  private planeHitAt = -99;
  private readonly blastGroups = groups(G.PLAYER, G.WORLD | G.PARKED | G.PLANE | G.PROP | G.NPC);
  private readonly blastSkip = (col: RAPIER_T.Collider): boolean => {
    const k = this.ctx.physics.tagOf(col.handle)?.kind;
    return k !== 'debris';
  };

  // ── the beam ──
  private readonly dir = new THREE.Vector3(0, 0, 1);
  private readonly fo = new THREE.Vector3();
  private readonly fe = new THREE.Vector3();
  private readonly endN = new THREE.Vector3(0, 1, 0);
  private hitDist = 0;
  /** H09: the beam ends on a foe / at a beam clash this step (no bite there). */
  private beamFoe = false;
  private endCol = -1;
  private endKind = '';
  private endWater = false;
  private tickT = 0;
  private biteT = 0;
  private legacyT = 0;
  private flashT = 0;
  private sparkT = 0;
  private cloudT = 0;
  private cloudN = 0;
  private fade = 0;
  private fadeR = 0;
  private endedAt = -9;
  private shakeEst = 0;
  private readonly planeCd = new Map<number, number>();
  private marchN = 0;
  private hazeT = 0;
  private scorchT = 0;
  private groundHit = false;
  private groundDist = 0;
  private readonly beamGroups = groups(G.PLAYER, G.WORLD | G.PARKED | G.PLANE);
  private readonly solidOnly = (col: RAPIER_T.Collider): boolean => {
    // lamp posts / benches never stop a beam (the capsule shreds them anyway)
    const k = this.ctx.physics.tagOf(col.handle)?.kind;
    return k !== 'debris' && k !== 'npc' && k !== 'prop' && k !== 'staticProp';
  };
  private readonly terrainOnly = (col: RAPIER_T.Collider): boolean => {
    const k = this.ctx.physics.tagOf(col.handle)?.kind;
    return k === 'ground' || k === 'road' || k === 'water';
  };
  // charge fx pacing
  private gatherT = 0;
  private vortexT = 0;
  private pebbleT = 0;
  private ballLightT = 0;
  private readonly ball = new THREE.Vector3();

  // ── tracking (commands, soft-locked planes) ──
  private trackKind: TrackKind = 0;
  private trackRef = 0;
  private readonly trackP = new THREE.Vector3();
  // ── commands ──
  private cmdCharge = -1;
  private cmdSweep = 0;
  private cmdSweepRate = 0;
  private cmdBlasts = 0;
  private cmdBlastT = 0;
  // ── pound / dive slam ──
  private slamPending = false;
  private slamAgl = 0;
  private slamT = 0;
  private poundPoseT = 0;
  private lastPoundCars = 0;
  /** `hero slam from N`: placed this step, the dive starts next step (the controller measures agl in its step). */
  private diveNext = false;
  private readonly poundAt = new THREE.Vector3();

  /** H10: a beam struggle holds the beam on this LOCAL point (aim + end) and keeps it firing; null = free. */
  private lockAt: THREE.Vector3 | null = null;
  private readonly lockP = new THREE.Vector3();
  private removeCaster: (() => void) | null = null;
  /** H10: the hero's beam in the struggle registry (src/features/hero-struggle/registry.ts). */
  private readonly caster: BeamCaster = {
    id: 'hero',
    kind: 'hero',
    label: 'Kestrel',
    body: new THREE.Vector3(),
    origin: this.fo,
    dir: this.dir,
    firing: () => this.beamOn && !!this.hero?.active,
    radius: () => this.beamRadius,
    power: () => this.beamCharge,
    length: () => this.hitDist,
    alive: () => !!this.hero?.active,
    lock: (p, linger) => this.clashLock(p, linger),
  };

  private readonly power: HeroPower = {
    id: 'heroBeams',
    fixedUpdate: (dt) => this.heroStep(dt),
    update: (dt) => this.heroFrame(dt),
    onAction: (a, ph) => this.onAction(a, ph),
    onReset: () => this.reset(),
    command: (args, raw) => this.command(args, raw),
    status: (out) => this.status(out),
  };

  constructor(private ctx: GameContext) {
    this.push = new BodyPush(ctx);
    this.trench = new Trench(ctx);
  }

  get liveBlasts(): number {
    return this.bn;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const ctx = this.ctx;
    const scene = ctx.engine.scene;
    this.orbs = new OrbMesh(MAXB);
    this.beamMesh = new BeamMesh();
    this.flares = new FlareMesh();
    scene.add(this.orbs.mesh, this.beamMesh.mesh, this.flares.mesh);
    try {
      warmMaterials(ctx, [
        { material: this.orbs.material, geometry: this.orbs.geometry },
        { material: this.beamMesh.material, geometry: this.beamMesh.geometry },
        { material: this.flares.material, geometry: this.flares.geometry },
      ]);
    } catch (err) {
      reportError('[heroBeams] warm-up failed', err);
    }
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ev.on('heroLand', (e) => this.onLand(e.position, e.speed)),
    );
    const h = ctx.hero;
    if (h) {
      this.hero = h;
      this.removePower = h.addPower(this.power);
      this.removeCaster = addBeamCaster(this.caster);
    }
  }

  /** H10: hold the beam on a clash point (every step while locked) / let it go (it fires on ≥ linger s more). */
  clashLock(p: THREE.Vector3 | null, linger = 0.4): void {
    if (p) {
      this.lockAt = this.lockP.copy(p);
      if (this.beamOn) this.beamDur = Math.max(this.beamDur, this.beamT + 0.5);
    } else if (this.lockAt) {
      this.lockAt = null;
      if (this.beamOn) this.beamDur = Math.min(this.beamDur, this.beamT + Math.max(0.05, linger));
    }
  }

  /** H10: stop charging / firing at once (a finisher takes over the hands). */
  cancel(): void {
    this.lockAt = null;
    if (this.charging || this.beamOn) this.reset();
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    this.removeCaster?.();
    this.removeCaster = null;
    const rp = this.removePower;
    this.removePower = null;
    if (rp) rp();
    this.orbs?.dispose();
    this.beamMesh?.dispose();
    this.flares?.dispose();
    this.orbs = null;
    this.beamMesh = null;
    this.flares = null;
    this.bn = 0;
  }

  private shift(dx: number, dz: number): void {
    for (let i = 0; i < this.bn; i++) {
      const o = i * 3;
      this.bp[o] -= dx;
      this.bp[o + 2] -= dz;
      this.bq[o] -= dx;
      this.bq[o + 2] -= dz;
      this.btp[o] -= dx;
      this.btp[o + 2] -= dz;
    }
    for (const v of [this.beamOrigin, this.beamEnd, this.fo, this.fe, this.ball, this.muzzleAt, this.impact2At, this.trackP, this.lockP, this.caster.body]) {
      v.x -= dx;
      v.z -= dz;
    }
    this.trench.shift(dx, dz);
  }

  // ───────────────────────────── per step (feature: blasts fly on without the hero) ─────────────────────────────
  fixedUpdate(dt: number): void {
    if (this.ctx.game.state !== 'driving') return;
    this.clock += dt;
    this.stepBlasts(dt);
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(_dt: number, alpha: number): void {
    const orbs = this.orbs;
    const fl = this.flares;
    if (!orbs || !fl) return;
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    // orbs (interpolated between the last two steps) + their glowing wake at 30 Hz
    const n = this.bn;
    const a = Math.min(1, Math.max(0, alpha));
    const R = BEAMS.blast.radius;
    let trail = false;
    if (n) {
      this.trailT -= realDt;
      if (this.trailT <= 0) {
        this.trailT = ctx.quality.level === 'low' ? 1 / 15 : 1 / 30;
        trail = true;
      }
    }
    const k = trail ? K.kitOf(ctx) : null;
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      const x = this.bq[o] + (this.bp[o] - this.bq[o]) * a;
      const y = this.bq[o + 1] + (this.bp[o + 1] - this.bq[o + 1]) * a;
      const z = this.bq[o + 2] + (this.bp[o + 2] - this.bq[o + 2]) * a;
      const vx = this.bv[o], vy = this.bv[o + 1], vz = this.bv[o + 2];
      const sp = len3(vx, vy, vz) || 1;
      const fadeIn = Math.min(1, 0.4 + this.bd[i] / 6);
      orbs.set(i, x, y, z, vx / sp, vy / sp, vz / sp, R, this.bc[o], this.bc[o + 1], this.bc[o + 2], fadeIn);
      if (k) {
        this.copyCol(this.trailCol, o);
        K.orbTrail(k, x - (vx / sp) * 0.6, y - (vy / sp) * 0.6, z - (vz / sp) * 0.6, vx, vy, vz, this.trailCol);
      }
    }
    orbs.commit(n);
    // blast muzzle + last impact star (short)
    if (this.muzzleT > 0) {
      this.muzzleT -= realDt;
      if (!this.beamOn) fl.set(FL.MUZZLE, this.muzzleAt, 1.3, this.muzzleCol, Math.max(0, this.muzzleT / 0.08) * 1.4, 0.8, this.clock * 3, false);
    } else if (!this.beamOn && this.fade <= 0) fl.off(FL.MUZZLE);
    if (this.impact2T > 0) {
      this.impact2T -= realDt;
      fl.set(FL.IMPACT2, this.impact2At, 7, this.impact2Col, Math.max(0, this.impact2T / 0.14) * 2, 0.9, this.clock * 2, false);
    } else fl.off(FL.IMPACT2);
    if (!this.hero?.active) {
      if (!this.charging) fl.off(FL.BALL);
      if (!this.beamOn && this.fade <= 0) {
        fl.off(FL.IMPACT);
        this.beamMesh?.hide();
      }
    }
    fl.commit();
  }

  // ───────────────────────────── the power: actions ─────────────────────────────
  private onAction(a: HeroActionId, phase: 'press' | 'release'): boolean {
    switch (a) {
      case 'fire':
        // the beam owns FIRE while it charges / fires (and X01's own charge release lands here)
        return this.charging || this.beamOn || this.clock - this.endedAt < 0.3;
      case 'blast':
        if (phase !== 'press') return false;
        this.fireBlast();
        return true;
      case 'alt':
        if (phase === 'press') this.startCharge();
        else if (this.cmdCharge < 0) this.releaseCharge();
        return true;
      case 'slam':
        if (phase !== 'press') return false;
        this.slam();
        return true;
      default:
        return false;
    }
  }

  private color(): readonly number[] {
    return KI_COL[this.hero?.state.form ?? 'base'] ?? KI_COL.base;
  }

  // ───────────────────────────── ki blasts ─────────────────────────────
  /** One orb from the next palm toward the crosshair (homing on a soft-locked plane / a car in the crosshair). */
  fireBlast(): void {
    const hero = this.hero;
    if (!hero?.active || this.charging || this.beamOn) return;
    const ctx = this.ctx;
    const B = BEAMS.blast;
    const cap = Math.min(MAXB, B.pool[ctx.quality.level] ?? 40);
    if (this.bn >= cap) this.removeBlast(0);
    this.handLeft = !this.handLeft;
    hero.handPosition(_hr, this.handLeft);
    const s = hero.state;
    const t = this.cmdBlasts > 0 ? (hero.aimNow?.() ?? hero.target) : hero.target;
    let tk: TrackKind = 0;
    let tref = 0;
    let eng = 0;
    if (t && t.distance < B.range && t.distance > 1) {
      _p.copy(t.point);
      if (t.kind === 'plane' && t.locked && typeof t.ref === 'number') {
        tk = 2;
        tref = t.ref;
        if (t.part && t.part.startsWith('engine')) eng = parseInt(t.part.slice(6), 10) || 0;
      } else if (t.kind === 'car' && typeof t.ref === 'number') {
        tk = 1;
        tref = t.ref;
      } else tk = 3;
    } else {
      const cp = Math.cos(s.pitch);
      _d.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
      _p.copy(ctx.engine.camera.position).addScaledVector(_d, B.range);
    }
    // H09: a rival near the crosshair (≤ 7°, nearer than what it points at) = aim at where he will be
    if (tk !== 2) {
      const cp = Math.cos(s.pitch);
      _q.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
      if (this.foeAssist(_q, 7, B.speed, _p)) tk = 3;
    }
    _d.subVectors(_p, _hr);
    const l = _d.length();
    if (l < 1e-3) return;
    _d.multiplyScalar(1 / l);
    const i = this.bn++;
    const o = i * 3;
    const hv = s.velocity;
    this.bp[o] = this.bq[o] = _hr.x;
    this.bp[o + 1] = this.bq[o + 1] = _hr.y;
    this.bp[o + 2] = this.bq[o + 2] = _hr.z;
    this.bv[o] = _d.x * B.speed + hv.x;
    this.bv[o + 1] = _d.y * B.speed + hv.y;
    this.bv[o + 2] = _d.z * B.speed + hv.z;
    this.bd[i] = 0;
    const col = this.color();
    this.bc[o] = col[0];
    this.bc[o + 1] = col[1];
    this.bc[o + 2] = col[2];
    this.btk[i] = tk;
    this.btr[i] = tref;
    this.bte[i] = eng;
    this.bo[i] = 0;
    this.btp[o] = _p.x;
    this.btp[o + 1] = _p.y;
    this.btp[o + 2] = _p.z;
    // the palm thrust, a small kick of the camera, a star at the hand
    hero.strike?.(this.handLeft ? 'jabL' : 'jabR');
    hero.shake?.(B.shake);
    hero.fovPunch?.(1.2);
    this.muzzleAt.copy(_hr);
    this.muzzleCol[0] = col[0];
    this.muzzleCol[1] = col[1];
    this.muzzleCol[2] = col[2];
    this.muzzleT = 0.08;
    this.emit('blast', _hr, 0.5);
    this.stats.blasts++;
  }

  // T2 hook (Y12): a ki blast from anywhere (the clone army): `from` toward the LOCAL point `to` in the ki colour
  // `col` (default: the hero's form). It flies and bursts like his own. False = the pool is full.
  // H09: `owner` = a foe's id (src/features/hero/foes.ts): its blasts never hit it, they can hit the hero, and the
  // pool grows by `extra` for it (the rival's own 24 / 12 on phones); `speed` overrides the flight speed.
  fireFrom(from: THREE.Vector3, to: THREE.Vector3, col?: readonly number[], owner = 'hero', extra = 0, speed = 0): boolean {
    const cap = Math.min(MAXB, (BEAMS.blast.pool[this.ctx.quality.level] ?? 40) + extra);
    if (this.bn >= cap) return false;
    _e.subVectors(to, from);
    const l = _e.length();
    if (l < 1e-3) return false;
    _e.multiplyScalar((speed > 0 ? speed : BEAMS.blast.speed) / l);
    const c = col ?? this.color();
    const i = this.bn++;
    const o = i * 3;
    this.bp[o] = this.bq[o] = from.x;
    this.bp[o + 1] = this.bq[o + 1] = from.y;
    this.bp[o + 2] = this.bq[o + 2] = from.z;
    this.bv[o] = _e.x;
    this.bv[o + 1] = _e.y;
    this.bv[o + 2] = _e.z;
    this.bd[i] = 0;
    this.bc[o] = c[0];
    this.bc[o + 1] = c[1];
    this.bc[o + 2] = c[2];
    this.btk[i] = 3;
    this.btr[i] = 0;
    this.bte[i] = 0;
    this.bo[i] = ownerIndex(owner);
    this.btp[o] = to.x;
    this.btp[o + 1] = to.y;
    this.btp[o + 2] = to.z;
    this.stats.blasts++;
    return true;
  }

  private removeBlast(i: number): void {
    const last = --this.bn;
    if (i === last || last < 0) return;
    const o = i * 3, l = last * 3;
    for (let k = 0; k < 3; k++) {
      this.bp[o + k] = this.bp[l + k];
      this.bq[o + k] = this.bq[l + k];
      this.bv[o + k] = this.bv[l + k];
      this.bc[o + k] = this.bc[l + k];
      this.btp[o + k] = this.btp[l + k];
    }
    this.bd[i] = this.bd[last];
    this.bo[i] = this.bo[last];
    this.btk[i] = this.btk[last];
    this.btr[i] = this.btr[last];
    this.bte[i] = this.bte[last];
  }

  /** Live position of blast i's homing target → out (false = gone). */
  private targetPos(i: number, out: THREE.Vector3): boolean {
    const tk = this.btk[i];
    if (tk === 3) {
      const o = i * 3;
      out.set(this.btp[o], this.btp[o + 1], this.btp[o + 2]);
      return true;
    }
    if (tk === 2) {
      const p = skyPlaneById(this.ctx, this.btr[i]);
      if (!p || p.gone) return false;
      out.copy(p.pos);
      // H05 engine sniping: home on the locked engine while it hangs on the wing
      const ei = this.bte[i];
      if (ei) {
        const list = p.visual.engines;
        for (let k = 0; k < list.length; k++) {
          const e = list[k];
          if (e.index !== ei) continue;
          const info = p.visual.partByName[e.part];
          if (info && info.object.parent === p.visual.root) out.copy(e.thrustPoint).applyQuaternion(p.visual.root.quaternion).add(p.visual.root.position);
          break;
        }
      }
      return true;
    }
    if (tk === 1) {
      try {
        const col = this.ctx.physics.world.getCollider(this.btr[i]);
        const b = col?.parent();
        if (!b) return false;
        const t = b.translation(_bt);
        out.set(t.x, t.y + 0.4, t.z);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  private stepBlasts(dt: number): void {
    if (!this.bn) return;
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const B = BEAMS.blast;
    const cosCone = Math.cos(B.homeCone * DEG);
    const turn = B.homeRate * DEG * dt;
    for (let i = 0; i < this.bn; i++) {
      const o = i * 3;
      const px = this.bp[o], py = this.bp[o + 1], pz = this.bp[o + 2];
      this.bq[o] = px;
      this.bq[o + 1] = py;
      this.bq[o + 2] = pz;
      let vx = this.bv[o], vy = this.bv[o + 1], vz = this.bv[o + 2];
      const sp = len3(vx, vy, vz) || 1;
      // homing: a slow turn toward the target while it stays inside the cone (proximity fuse on planes)
      if (this.btk[i] && this.btk[i] !== 3) {
        if (this.targetPos(i, _p)) {
          _a.set(_p.x - px, _p.y - py, _p.z - pz);
          const dl = _a.length();
          if (this.btk[i] === 2) {
            const plane = skyPlaneById(ctx, this.btr[i]);
            const prox = plane ? (this.bte[i] ? 7 : 4 + Math.max(plane.visual.dims.span, plane.visual.dims.length) * 0.35) : 6;
            if (dl < prox && plane) {
              _q.set(px, py, pz);
              this.blastPlane(plane.id, _q);
              this.removeBlast(i--);
              continue;
            }
          }
          if (dl > 1) {
            _a.multiplyScalar(1 / dl);
            _b.set(vx / sp, vy / sp, vz / sp);
            if (_a.dot(_b) > cosCone) {
              rotateToward(_b, _a, turn);
              vx = _b.x * sp;
              vy = _b.y * sp;
              vz = _b.z * sp;
            }
          }
        } else this.btk[i] = 0;
      }
      const step = sp * dt;
      // H09: fighters along this step (foes for every blast but their own; the hero for foes' blasts)
      if (this.foeStep(i, px, py, pz, vx / sp, vy / sp, vz / sp, step + B.radius)) {
        this.removeBlast(i--);
        continue;
      }
      // one ray along this step
      if (world) {
        _ray.origin.x = px;
        _ray.origin.y = py;
        _ray.origin.z = pz;
        _ray.dir.x = vx / sp;
        _ray.dir.y = vy / sp;
        _ray.dir.z = vz / sp;
        let hit: RAPIER_T.RayColliderIntersection | null = null;
        try {
          hit = world.castRayAndGetNormal(_ray, step + B.radius, true, undefined, this.blastGroups, undefined, undefined, this.blastSkip);
        } catch {
          hit = null;
        }
        if (hit) {
          const t = Math.max(0, hit.timeOfImpact - 0.05);
          _p.set(px + _ray.dir.x * t, py + _ray.dir.y * t, pz + _ray.dir.z * t);
          _q.set(hit.normal.x, hit.normal.y, hit.normal.z);
          _d.set(_ray.dir.x, _ray.dir.y, _ray.dir.z);
          this.blastImpact(i, _p, _q, _d, hit.collider.handle);
          this.removeBlast(i--);
          continue;
        }
      }
      const nx = px + vx * dt, ny = py + vy * dt, nz = pz + vz * dt;
      // the ground / water (far terrain has no colliders)
      const g = skySurface(ctx, nx, nz);
      if (ny <= g + 0.1) {
        _p.set(nx, g + 0.1, nz);
        _q.set(0, 1, 0);
        _d.set(vx / sp, vy / sp, vz / sp);
        this.blastImpact(i, _p, _q, _d, -1);
        this.removeBlast(i--);
        continue;
      }
      this.bp[o] = nx;
      this.bp[o + 1] = ny;
      this.bp[o + 2] = nz;
      this.bv[o] = vx;
      this.bv[o + 1] = vy;
      this.bv[o + 2] = vz;
      this.bd[i] += step;
      if (this.bd[i] > B.range) {
        // fizzles out: a last little star
        this.impact2At.set(nx, ny, nz);
        this.copyCol(this.impact2Col, o);
        this.impact2T = 0.1;
        this.removeBlast(i--);
      }
    }
  }

  private copyCol(out: number[], o: number): void {
    out[0] = this.bc[o];
    out[1] = this.bc[o + 1];
    out[2] = this.bc[o + 2];
  }

  /** A ki blast bursts at p (normal n, flight dir d) on collider col (-1 = ground / water). */
  private blastImpact(i: number, p: THREE.Vector3, n: THREE.Vector3, d: THREE.Vector3, col: number): void {
    const ctx = this.ctx;
    const B = BEAMS.blast;
    const tag = col >= 0 ? ctx.physics.tagOf(col) : null;
    let kind = tag ? hitKind(tag.kind) : 'ground';
    if (col < 0) {
      const w = ctx.terrain?.waterAt?.(p.x, p.z);
      if (w !== null && w !== undefined && w >= p.y - 0.5) kind = 'water';
    }
    this.copyCol(this.impact2Col, i * 3);
    this.impact2At.copy(p);
    this.impact2T = 0.14;
    _ev.copy(p);
    // Audio: the hit's crack (it also stamps the legacy boom below as this blast)
    this.emit('blastHit', _ev, 0.5);
    const light = this.clock - this.lightT > 0.15;
    if (light) this.lightT = this.clock;
    try {
      if (kind === 'water') {
        ctx.fx.splash?.({ position: p, velocity: _vel.copy(d).multiplyScalar(60), size: 2.5 });
        ctx.fx.steam?.(p, 2);
      } else ctx.fx.explosionEx?.({ position: p, radius: B.fireball, kind: 'impact', light });
      ctx.damage?.apply({ position: p, radius: B.damageR, impulse: B.impulse, kind: 'explosion', source: 'hero.blast', sourceRef: this.hero ?? undefined, collider: col >= 0 ? col : undefined, dir: d, normal: n, legacyEvent: true });
      ctx.ragdolls?.impulseAt(p, B.ragR, B.ragSpeed, 0.6);
      // cars flip (the legacy event pushes props; parked / traffic cars get a real throw)
      this.push.radial(p, B.damageR + 1.5, B.carDv, 5, 4, 12);
      if (kind === 'plane' && col >= 0) {
        const pl = planeOfCollider(ctx, col);
        if (pl) {
          breakAt(ctx, pl.ref, p, pl.part, 4, 900);
          this.stats.planes++;
        }
      }
      // T7's ships: a hole where it burst (SH03 floods it; the hull also took the D01 hit above)
      const sid = col >= 0 ? shipOfCollider(ctx, col) : '';
      if (sid) {
        kind = 'ship';
        shipsOf(ctx)?.damage?.(sid, { point: p, area: B.shipHole, energy: 4e7 });
      }
    } catch (err) {
      reportError('[heroBeams] blast impact failed', err);
    }
    this.setHit(kind);
    this.stats.hits++;
    // H09: a foe's blast landed in the world (its collateral counter)
    const ow = this.bo[i];
    if (ow) foeById(OWNERS[ow] ?? '')?.shotLanded?.(kind, p);
  }

  /**
   * H09: blast i (at p, unit dir d) against the fighters within `len`: a foe it meets takes the hit (not its own
   * blast), the hero takes a foe's blast (stagger, through the rival's handler). True = it burst on one.
   */
  private foeStep(i: number, px: number, py: number, pz: number, dx: number, dy: number, dz: number, len: number): boolean {
    const foes = heroFoes();
    const ow = this.bo[i];
    if (!foes.length && !ow) return false;
    _a.set(px, py, pz);
    _b.set(dx, dy, dz);
    const owner = OWNERS[ow] ?? 'hero';
    const f = foes.length ? foeOnSegment(_a, _b, len, BEAMS.blast.radius, owner, _ft) : null;
    let hitT = f ? _ft.t : Infinity;
    let hero = false;
    if (ow) {
      const h = this.hero;
      const fn = heroShotHandler();
      if (h?.active && fn) {
        h.centerOf?.(_p) ?? _p.copy(h.state.position);
        const t = segSphere(_a, _b, len, _p, 1.1 + BEAMS.blast.radius);
        if (t >= 0 && t < hitT) {
          hitT = t;
          hero = true;
        }
      }
    }
    if (!Number.isFinite(hitT)) return false;
    _p.copy(_a).addScaledVector(_b, hitT);
    this.copyCol(this.impact2Col, i * 3);
    this.impact2At.copy(_p);
    this.impact2T = 0.14;
    _ev.copy(_p);
    this.emit('blastHit', _ev, 0.45);
    try {
      this.ctx.fx.explosionEx?.({ position: _p, radius: BEAMS.blast.fireball * 0.6, kind: 'impact', light: this.clock - this.lightT > 0.15 });
      if (hero) heroShotHandler()?.('blast', _p, _b, owner, 1);
      else if (f) {
        const hit = this.foeHit;
        hit.kind = 'blast';
        hit.D = ow ? 1 : (this.hero?.damageScale?.() ?? 1);
        hit.k = 1;
        hit.at.copy(_p);
        hit.dir.copy(_b);
        f.hit(hit);
      }
    } catch (err) {
      reportError('[heroBeams] blast on a fighter failed', err);
    }
    return true;
  }

  private readonly foeHit: FoeHit = { kind: 'blast', D: 1, k: 1, at: new THREE.Vector3(), dir: new THREE.Vector3() };

  /**
   * H09 aim assist: the nearest foe within `deg` of the look `look` (unit) from the camera, ≤ 2 km → out = his point
   * (led by his velocity over the flight at `speed`, 0 = no lead). The rival has no collider the crosshair could hit.
   */
  private foeAssist(look: THREE.Vector3, deg: number, speed: number, out: THREE.Vector3): boolean {
    const foes = heroFoes();
    if (!foes.length) return false;
    const cam = this.ctx.engine.camera.position;
    const cosMin = Math.cos(deg * DEG);
    let best = -1;
    let bd = 2000;
    for (let i = 0; i < foes.length; i++) {
      const f = foes[i];
      if (!f.hittable()) continue;
      const dx = f.center.x - cam.x, dy = f.center.y - cam.y, dz = f.center.z - cam.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d < 3 || d > bd) continue;
      if ((dx * look.x + dy * look.y + dz * look.z) / d < cosMin) continue;
      bd = d;
      best = i;
    }
    if (best < 0) return false;
    const f = foes[best];
    out.copy(f.center);
    if (speed > 0) out.addScaledVector(f.velocity, Math.min(3, bd / speed));
    return true;
  }

  /** Proximity burst on a sky plane (homing blast): the part nearest to the burst breaks. */
  private blastPlane(id: number, at: THREE.Vector3): void {
    const ctx = this.ctx;
    const p = skyPlaneById(ctx, id);
    if (!p) return;
    const part = nearestPart(p.visual, at);
    _ev.copy(at);
    this.emit('blastHit', _ev, 0.6);
    try {
      ctx.fx.explosionEx?.({ position: at, velocity: p.vel, radius: BEAMS.blast.fireball * 1.5, kind: 'impact', light: true });
      ctx.damage?.apply({ position: at, radius: BEAMS.blast.damageR, impulse: BEAMS.blast.impulse, kind: 'explosion', source: 'hero.blast', sourceRef: this.hero ?? undefined, legacyEvent: false });
      breakAt(ctx, { tracked: p.tracked, sky: p }, at, part, 4, 900);
    } catch (err) {
      reportError('[heroBeams] blast plane failed', err);
    }
    this.setHit('plane');
    this.stats.planes++;
    this.stats.hits++;
  }

  // ───────────────────────────── the Nova Beam ─────────────────────────────
  private startCharge(): void {
    const hero = this.hero;
    if (!hero?.active || this.charging || this.beamOn) return;
    this.charging = true;
    this.chargeT = 0;
    this.charge = 0;
    this.gatherT = this.vortexT = this.pebbleT = this.ballLightT = 0;
    this.shakeEst = 0;
    hero.hold?.('heroBeams', true);
    hero.pose?.('charge', true);
    _ev.copy(hero.state.position);
    this.emit('charge', _ev, 0);
  }

  /** ALT released (or the command's charge time reached): fire, or cancel a tap. */
  private releaseCharge(): void {
    const hero = this.hero;
    if (!this.charging) return;
    this.charging = false;
    this.cmdCharge = -1;
    this.flares?.off(FL.BALL);
    if (!hero?.active || this.chargeT < BEAMS.beam.minHold) {
      // a tap: nothing fires (X01's own charge release a step later is swallowed by the endedAt window)
      hero?.pose?.(null);
      hero?.hold?.('heroBeams', false);
      this.trackKind = 0;
      this.endedAt = this.clock;
      return;
    }
    this.fire(this.charge);
  }

  private fire(c: number): void {
    const hero = this.hero!;
    const ctx = this.ctx;
    const B = BEAMS.beam;
    const s = hero.state;
    this.beamOn = true;
    this.beamT = 0;
    this.beamCharge = c;
    this.beamRadius = (B.r0 + (B.r1 - B.r0) * c) * this.widthK;
    this.beamDur = B.dur0 + (B.dur1 - B.dur0) * c;
    this.tickT = 0;
    this.biteT = 0;
    this.legacyT = 0;
    this.flashT = 0;
    this.cloudT = 0;
    this.cloudN = 0;
    this.fade = 0;
    this.planeCd.clear();
    this.trench.reset();
    // first direction: straight at the aim (a commanded sweep starts from the look and follows it)
    this.wantDir(_d);
    this.dir.copy(_d);
    if (this.cmdSweep !== 0) this.trackKind = 0;
    this.marchN = 0;
    this.groundHit = false;
    hero.pose?.('fireBeam', true);
    hero.hold?.('heroBeams', true);
    hero.fovPunch?.(B.punch);
    hero.shake?.(B.shake * (0.5 + 0.5 * c));
    this.shakeEst = B.shake * (0.5 + 0.5 * c);
    this.stats.beams++;
    _ev.set(s.position.x, s.position.y + 0.3, s.position.z);
    this.emit('beam', _ev, c);
    // a full-power release: the air around him blows out (F02 ring at the feet when low) + a beat of slow-mo
    if (c > 0.6) {
      try {
        _p.set(s.position.x, s.position.y - HIP_GUESS - Math.min(s.agl, 30), s.position.z);
        ctx.features.shockwave?.spawn({ position: s.agl < 30 ? _p : _ev, tier: 'small', strength: 0.5 + 0.6 * c, source: 'hero.beam', pure: true, damage: false, airOnly: s.agl > 30 });
      } catch (err) {
        reportError('[heroBeams] release ring failed', err);
      }
    }
    if (c >= 0.98) ctx.game.slowMo(0.35, 0.45);
    // the lens takes the release: a chromatic split (F01 haze punch)
    if (c > 0.3) hazeOf(ctx)?.punch(0.3 + 0.8 * c, 0.25 + 0.25 * c);
    this.hazeT = 0;
    this.scorchT = 0;
  }

  private endBeam(): void {
    const hero = this.hero;
    this.beamOn = false;
    this.fade = 1;
    this.fadeR = this.beamRadius;
    this.endedAt = this.clock;
    this.trackKind = 0;
    this.cmdSweep = 0;
    this.planeCd.clear();
    hero?.pose?.(null);
    hero?.aimArms?.(null);
    hero?.drift?.(null);
    hero?.hold?.('heroBeams', false);
    _ev.copy(this.beamEnd);
    this.emit('beamEnd', _ev, this.beamCharge);
  }

  /** Unit direction from the palms to what the beam should aim at now → out. */
  private wantDir(out: THREE.Vector3): THREE.Vector3 {
    const hero = this.hero!;
    const s = hero.state;
    const L = BEAMS.beam.length;
    _a.set(s.position.x, s.position.y + 0.3, s.position.z);
    if (this.lockAt) _p.copy(this.lockAt);
    else if (!(this.trackKind && this.trackPoint(_p))) {
      const t = hero.target;
      const cp = Math.cos(s.pitch);
      _d.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
      if (t && t.distance > 4 && t.distance < L) _p.copy(t.point);
      else _p.copy(this.ctx.engine.camera.position).addScaledVector(_d, L);
      // H09: a rival near the crosshair (≤ 6°) draws the beam onto him
      this.foeAssist(_d, 6, 0, _p);
    }
    out.subVectors(_p, _a);
    const l = out.length();
    if (l < 1e-3) out.set(Math.sin(s.yaw), 0, Math.cos(s.yaw));
    else out.multiplyScalar(1 / l);
    return out;
  }

  /** Live LOCAL point of the tracked target (false = gone). */
  private trackPoint(out: THREE.Vector3): boolean {
    switch (this.trackKind) {
      case 2: {
        const p = skyPlaneById(this.ctx, this.trackRef);
        if (!p || p.gone) {
          this.trackKind = 0;
          return false;
        }
        out.copy(p.pos);
        return true;
      }
      case 1: {
        try {
          const b = this.ctx.physics.world.getCollider(this.trackRef)?.parent();
          if (!b) {
            this.trackKind = 0;
            return false;
          }
          const t = b.translation(_bt);
          out.set(t.x, t.y + 0.5, t.z);
          return true;
        } catch {
          this.trackKind = 0;
          return false;
        }
      }
      case 3:
        out.copy(this.trackP);
        return true;
      default:
        return false;
    }
  }

  /** Per fixed step while the hero is active: charge time, command queues, the beam's aim / reach / damage. */
  private heroStep(dt: number): void {
    const hero = this.hero;
    if (!hero) return;
    const B = BEAMS.beam;
    if (this.charging) {
      this.chargeT += dt;
      this.charge = clamp01((this.chargeT - B.chargeFrom) / Math.max(0.05, B.chargeTo - B.chargeFrom));
      if (this.cmdCharge >= 0 && this.chargeT >= this.cmdCharge) this.releaseCharge();
    }
    if (this.diveNext) {
      this.diveNext = false;
      if (hero.dive?.()) {
        _ev.copy(hero.state.position);
        this.emit('slam', _ev, 1);
      } else this.slamPending = false;
    }
    if (this.slamPending && (this.slamT += dt) > 10) this.slamPending = false;
    if (this.cmdBlasts > 0 && !this.charging && !this.beamOn) {
      this.cmdBlastT -= dt;
      if (this.cmdBlastT <= 0) {
        this.cmdBlastT += 1 / 8;
        this.fireBlast();
        this.cmdBlasts--;
      }
    }
    if (!this.beamOn) return;
    this.beamT += dt;
    const s = hero.state;
    // steer toward the aim at ≤ 45°/s (H10: a struggle holds it on the clash point)
    this.wantDir(_d);
    if (this.lockAt) {
      this.dir.copy(_d);
      this.beamDur = Math.max(this.beamDur, this.beamT + 0.5);
    } else rotateToward(this.dir, _d, B.sweep * DEG * dt);
    this.caster.body.copy(s.position);
    const o = this.fo.set(s.position.x, s.position.y + 0.3, s.position.z).addScaledVector(this.dir, 0.75);
    this.castBeam(o);
    this.fe.copy(o).addScaledVector(this.dir, this.hitDist);
    // recoil drift in the air
    if (s.mode !== 'ground') hero.drift?.(_e.copy(this.dir).multiplyScalar(-B.recoil * (0.4 + 0.6 * this.beamCharge)));
    else hero.drift?.(null);
    this.tickT -= dt;
    if (this.tickT <= 0) {
      this.tickT += B.tick;
      this.damageTick(o);
    }
    this.legacyT -= dt;
    this.biteT -= dt;
    if (this.beamBiting && this.biteT <= 0) {
      this.biteT = B.blastEvery;
      this.bite();
    }
    // glassing: a full beam drags a molten trench across the ground
    const groundish = this.endKind === 'ground' || this.endKind === 'road';
    if (this.beamBiting && this.beamCharge >= B.pierce && !this.endWater && groundish && this.endN.y > 0.4) {
      this.trench.feed(K.kitOf(this.ctx), this.fe, this.beamRadius);
      this.stats.trench = Math.round(this.trench.metres);
    } else this.trench.lift();
    if (this.beamT >= this.beamDur) this.endBeam();
  }

  /** The beam's reach this step: the first solid collider (below pierce) or the terrain (above), then the analytic ground. */
  private castBeam(o: THREE.Vector3): void {
    const ctx = this.ctx;
    let L = BEAMS.beam.length;
    // a tracked sky plane a little beyond 3 km is still reached (the video maker's "beam the nearest plane")
    if (this.trackKind === 2 && this.trackPoint(_p)) L = Math.min(6000, Math.max(L, _p.distanceTo(o) + 200));
    const pierce = this.beamCharge >= BEAMS.beam.pierce;
    let dist = L;
    this.endCol = -1;
    this.endKind = '';
    this.endN.set(0, 1, 0);
    const world = ctx.physics.world;
    if (world) {
      _ray.origin.x = o.x;
      _ray.origin.y = o.y;
      _ray.origin.z = o.z;
      _ray.dir.x = this.dir.x;
      _ray.dir.y = this.dir.y;
      _ray.dir.z = this.dir.z;
      try {
        const hit = world.castRayAndGetNormal(_ray, L, true, undefined, this.beamGroups, undefined, undefined, pierce ? this.terrainOnly : this.solidOnly);
        if (hit) {
          dist = hit.timeOfImpact;
          this.endCol = hit.collider.handle;
          this.endKind = ctx.physics.tagOf(this.endCol)?.kind ?? 'ground';
          this.endN.set(hit.normal.x, hit.normal.y, hit.normal.z);
        }
      } catch {
        /* world rebuilt */
      }
    }
    // the analytic ground every other step (≤ 24 samples): far terrain heights cost; the beam turns ≤ 0.75° a step
    let g = dist;
    if ((this.marchN++ & 1) === 0) {
      g = this.march(o, this.dir, dist);
      this.groundHit = g < dist - 0.5;
      this.groundDist = g;
    } else if (this.groundHit) g = this.groundDist;
    if (g < dist - 0.5) {
      dist = g;
      this.endCol = -1;
      this.endKind = 'ground';
      // surface normal from two more samples
      const x = o.x + this.dir.x * dist, z = o.z + this.dir.z * dist;
      const h0 = skyGround(ctx, x, z), hx = skyGround(ctx, x + 2, z), hz = skyGround(ctx, x, z + 2);
      this.endN.set(-(hx - h0) / 2, 1, -(hz - h0) / 2).normalize();
    }
    // H09: a foe in the way stops a beam that does not pierce; a beam clash holds it at the clash point
    this.beamFoe = false;
    if (heroFoes().length) {
      const f = foeOnSegment(o, this.dir, dist, this.beamRadius * 0.5, 'hero', _ft);
      if (f && !pierce && _ft.t < dist) {
        dist = Math.max(1, _ft.t);
        this.endCol = -1;
        this.endKind = 'foe';
        this.endN.copy(this.dir).multiplyScalar(-1);
        this.beamFoe = true;
      }
    }
    const cp = this.lockAt ?? (beamClash.on ? beamClash.point : null);
    if (cp) {
      const t = (cp.x - o.x) * this.dir.x + (cp.y - o.y) * this.dir.y + (cp.z - o.z) * this.dir.z;
      if (t > 1 && (this.lockAt !== null || t < dist + 50)) {
        dist = t;
        this.endCol = -1;
        this.endKind = 'clash';
        this.endN.copy(this.dir).multiplyScalar(-1);
        this.beamFoe = true;
      }
    }
    this.hitDist = Math.max(1, dist);
    this.beamBiting = dist < L - 1 && !this.beamFoe;
    this.endWater = false;
    if (this.beamBiting) {
      const x = o.x + this.dir.x * dist, y = o.y + this.dir.y * dist, z = o.z + this.dir.z * dist;
      if (this.endKind === 'water') this.endWater = true;
      else if (this.endKind === 'ground') {
        const w = ctx.terrain?.waterAt?.(x, z);
        if (w !== null && w !== undefined && w >= y - 0.6) this.endWater = true;
      }
    }
  }

  /** Distance (m) along o + d·t where the ground / water surface is first met, up to max. ≤ 30 samples. */
  private march(o: THREE.Vector3, d: THREE.Vector3, max: number): number {
    const ctx = this.ctx;
    let prevT = 0;
    for (let i = 1; i < MARCH.length; i++) {
      const t = Math.min(MARCH[i], max);
      const x = o.x + d.x * t, y = o.y + d.y * t, z = o.z + d.z * t;
      if (y <= skySurface(ctx, x, z)) {
        let lo = prevT, hi = t;
        for (let k = 0; k < 6; k++) {
          const m = (lo + hi) * 0.5;
          if (o.y + d.y * m <= skySurface(ctx, o.x + d.x * m, o.z + d.z * m)) hi = m;
          else lo = m;
        }
        return hi;
      }
      prevT = t;
      if (t >= max) break;
    }
    return max;
  }

  /** Every 0.1 s: the D01 capsule along the beam, people / ragdolls / cars along it, sky planes it passes through. */
  private damageTick(o: THREE.Vector3): void {
    const ctx = this.ctx;
    const B = BEAMS.beam;
    const hero = this.hero;
    const c = this.beamCharge;
    const R = this.beamRadius;
    const len = this.hitDist;
    try {
      ctx.damage?.apply({ position: o, dir: this.dir, length: len, radius: R * 1.5, impulse: B.impulse, kind: 'beam', damage: B.dp0 + (B.dp1 - B.dp0) * c, source: 'hero.beam', sourceRef: hero ?? undefined });
      // H09: a foe in the beam (25/s × (0.4 + charge) × the form's damage scale, through the foe's own table)
      if (heroFoes().length && this.endKind !== 'clash') {
        const f = foeOnSegment(o, this.dir, len + 2, R, 'hero', _ft);
        if (f) {
          const hit = this.foeHit;
          hit.kind = 'beam';
          hit.D = hero?.damageScale?.() ?? 1;
          hit.k = B.tick * (0.4 + c);
          hit.at.copy(o).addScaledVector(this.dir, _ft.t);
          hit.dir.copy(this.dir);
          f.hit(hit);
        }
      }
      _e.copy(o).addScaledVector(this.dir, len);
      const people = ctx.npcs.ragdollBeam?.(o.x, o.y, o.z, _e.x, _e.y, _e.z, R * 1.3, B.personSpeed) ?? 0;
      ctx.ragdolls?.alongSegment?.(o, this.dir, len, R * 1.3, B.personSpeed);
      this.push.along(o, this.dir, len, R * 1.3, B.carDv, B.carUp, 3, 40, 30);
      if (people > 0 && !this.beamBiting) this.setHit('person');
      // sky planes the beam passes through (analytic: a 6 m beam never slips between a jumbo's colliders)
      const p = skyPlaneOnSegment(ctx, o, this.dir, len, R, _q);
      if (p) this.beamPlane(p.id, _q);
      // T7's ships along the beam: holes every tick, and a beam that stays on one hull for shipCut s cuts it in two
      const sh = shipOnSegment(ctx, o, this.dir, len, R, _sh);
      if (sh) this.beamShip(sh.id, sh.at, _sh);
      else this.shipT = 0;
      // the ray's own end on a plane (your parked / tracked plane, a sky plane's collider)
      if (this.endCol >= 0 && this.endKind === 'plane') {
        const pl = planeOfCollider(ctx, this.endCol);
        if (pl) this.beamPlaneRef(pl.ref, this.fe, pl.part, pl.ref.sky?.id ?? -1);
      }
      // trees where it bites (and the last stretch before it)
      if (this.beamBiting && !this.endWater) {
        const tr = ctx.terrain;
        if (tr?.hitTrees) {
          const seg = Math.min(len, 120);
          _p.copy(this.fe).addScaledVector(this.dir, -seg / 2);
          _qq.setFromUnitVectors(Z, this.dir);
          _half.set(R * 1.4, R * 1.4, seg / 2);
          tr.hitTrees(_p, _qq, _half, _vel.copy(this.dir).multiplyScalar(30));
        }
      }
    } catch (err) {
      reportError('[heroBeams] beam tick failed', err);
    }
  }

  /** The beam through a ship's hull (every damage tick, 0.1 s): SH03 holes; held on it long enough = split there. */
  private beamShip(id: string, at: number, point: THREE.Vector3): void {
    const ctx = this.ctx;
    const ships = shipsOf(ctx);
    if (!ships) return;
    const B = BEAMS.beam;
    const c = this.beamCharge;
    if (id !== this.shipId) {
      this.shipId = id;
      this.shipT = 0;
    }
    this.shipT += 0.1;
    try {
      ships.damage?.(id, { point, area: B.shipHole0 + (B.shipHole1 - B.shipHole0) * c, energy: 2e7 + 3e8 * c });
      if (ships.split && c >= B.shipCutCharge && this.shipT >= B.shipCut && !(this.cutId === id && this.clock - this.cutAt < 6)) {
        const pieces = ships.split(id, at);
        if (pieces?.length) {
          this.cutId = id;
          this.cutAt = this.clock;
          this.shipT = 0;
          ctx.fx.explosionEx?.({ position: point, radius: 12 + 14 * c, kind: 'impact', light: true });
          ctx.fx.debrisBurst?.({ position: point, velocity: _vel.set(0, 6, 0), count: 50, size: 1.4, kind: 'metal' });
          ctx.fx.steam?.(point, 10);
          ctx.events.emit('planeExplosion', { position: _ev.copy(point), velocity: _vel.set(0, 0, 0), radius: 14 + 12 * c, kind: 'secondary' });
          this.stats.ships++;
        }
      }
    } catch (err) {
      reportError('[heroBeams] beam ship failed', err);
    }
    if (this.beamBiting) this.setHit('ship');
  }

  private beamPlane(id: number, foot: THREE.Vector3): void {
    const p = skyPlaneById(this.ctx, id);
    if (!p) return;
    this.beamPlaneRef({ tracked: p.tracked, sky: p }, foot, nearestPart(p.visual, foot), id);
  }

  /** The beam through a plane: joints around the part break (full power through the fuselage = split in half). */
  private beamPlaneRef(ref: { tracked: import('../../plane/types').TrackedPlane; sky: import('../../missiles/AirTraffic').SkyPlane | null }, at: THREE.Vector3, part: string, key: number): void {
    const last = this.planeCd.get(key) ?? -9;
    if (this.clock - last < 0.35) return;
    this.planeCd.set(key, this.clock);
    const ctx = this.ctx;
    const c = this.beamCharge;
    const middle = c >= 0.95 && part.startsWith('fuselage');
    const vel = ref.sky ? ref.sky.vel : _vel.set(0, 0, 0);
    try {
      breakAt(ctx, ref, at, part, this.beamRadius * 1.6 + 2, 900 + 2600 * c, { middle });
      ctx.fx.explosionEx?.({ position: at, velocity: vel, radius: 6 + 10 * c, kind: 'impact', light: true });
      ctx.events.emit('planeExplosion', { position: _ev.copy(at), velocity: vel, radius: 8 + 10 * c, kind: 'secondary' });
    } catch (err) {
      reportError('[heroBeams] beam plane failed', err);
    }
    this.setHit('plane');
    this.stats.planes++;
  }

  /** Every 0.25 s where the beam bites: a blast at the end point (fireball / steam), people + cars thrown, trees, light. */
  private bite(): void {
    const ctx = this.ctx;
    const hero = this.hero;
    const e = this.fe;
    const c = this.beamCharge;
    const R = this.beamRadius;
    _ev.copy(e);
    this.emit('beamHit', _ev, c);
    const legacy = this.legacyT <= 0;
    if (legacy) this.legacyT = 0.5;
    try {
      if (this.endWater) {
        ctx.fx.steam?.(e, R * 2);
        ctx.fx.splash?.({ position: e, velocity: _vel.copy(this.dir).multiplyScalar(50), size: R * 1.2 });
      } else ctx.fx.explosionEx?.({ position: e, radius: Math.min(9, Math.max(2.5, R * 1.3)), kind: 'impact', light: false });
      // volcano craters (E01) read D01 damage above an energy threshold: the end blast carries the charge
      ctx.damage?.apply({ position: e, radius: R * 2, impulse: 8 + 8 * c, kind: 'explosion', damage: 150 + 1650 * c, legacyEvent: legacy, source: 'hero.beam', sourceRef: hero ?? undefined, collider: this.endCol >= 0 ? this.endCol : undefined, dir: this.dir, normal: this.endN });
      ctx.ragdolls?.impulseAt(e, R * 2.5, 16, 0.6);
      this.push.radial(e, R * 2.2, 10, 7, 5, 16);
      if (!this.endWater) (ctx.terrain as { blastTrees?: (c: THREE.Vector3, r: number) => number } | undefined)?.blastTrees?.(e, R * 2.5);
      const col = this.color();
      K.kitOf(ctx)?.flash(e.x, e.y + 1.2, e.z, 1500 + 4500 * c, 5, 40 + R * 8, 0, col[0] * 0.5 + 0.5, col[1] * 0.5 + 0.45, col[2] * 0.4 + 0.3);
      // the air over the bite shimmers; facades keep a scorched hole
      const now = ctx.fx.clock ?? 0;
      if (now - this.hazeT > 0.5) {
        this.hazeT = now;
        hazeOf(ctx)?.add(e.x, e.y + R, e.z, R * 3, now, 1.4, 1, 4);
      }
      if (this.endKind === 'building' && Math.abs(this.endN.y) < 0.5 && now - this.scorchT > 0.75) {
        this.scorchT = now;
        ctx.fx.scorch?.(e, this.endN, R * 1.6);
      }
    } catch (err) {
      reportError('[heroBeams] beam bite failed', err);
    }
    this.setHit(this.endWater ? 'water' : hitKind(this.endKind === 'ground' ? undefined : this.endKind));
    this.stats.hits++;
  }

  // ───────────────────────────── per frame (hero active) ─────────────────────────────
  private heroFrame(dt: number): void {
    const hero = this.hero;
    const fl = this.flares;
    const bm = this.beamMesh;
    if (!hero || !fl || !bm) return;
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    const s = hero.state;
    // commands: keep the look on the tracked target, or sweep it
    if ((this.charging || this.beamOn) && this.trackKind && this.cmdSweep === 0 && this.trackPoint(_p)) hero.look?.(_p);
    if (this.beamOn && this.cmdSweep !== 0) {
      const stepDeg = Math.sign(this.cmdSweep) * Math.min(Math.abs(this.cmdSweep), this.cmdSweepRate * dt);
      this.cmdSweep -= stepDeg;
      if (Math.abs(this.cmdSweep) < 1e-3) this.cmdSweep = 0;
      const yaw = s.yaw - stepDeg * DEG; // right = −yaw
      const cp = Math.cos(s.pitch);
      _p.set(s.position.x + Math.sin(yaw) * cp * 100, s.position.y + Math.sin(s.pitch) * 100, s.position.z + Math.cos(yaw) * cp * 100);
      hero.look?.(_p);
    }
    const col = this.color();
    const k = K.kitOf(ctx);
    if (this.charging) this.chargeFrame(dt, realDt, k, col);
    else fl.off(FL.BALL);
    if (this.beamOn || this.fade > 0) this.beamFrame(dt, realDt, k, col);
    else {
      bm.hide();
      fl.off(FL.IMPACT);
    }
    if (this.poundPoseT > 0) {
      this.poundPoseT -= dt;
      if (this.poundPoseT <= 0 && !this.charging && !this.beamOn) hero.pose?.(null);
    }
  }

  /** The ball of light at his hip, motes spiralling in, the dust vortex and lifting pebbles, a rising light. */
  private chargeFrame(dt: number, realDt: number, k: ReturnType<typeof K.kitOf>, col: readonly number[]): void {
    const hero = this.hero!;
    const fl = this.flares!;
    const s = hero.state;
    const c = this.charge;
    const t = GLOBAL_UNIFORMS.uTime.value as number;
    hero.handPosition(_hr, false);
    const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
    const rx = -Math.cos(s.yaw), rz = Math.sin(s.yaw);
    this.ball.set(_hr.x - fx * 0.32 + rx * 0.05, _hr.y - 0.42, _hr.z - fz * 0.32 + rz * 0.05);
    const pulse = 1 + 0.08 * Math.sin(t * 30) + 0.06 * c * Math.sin(t * 71);
    fl.set(FL.BALL, this.ball, (0.3 + 1.35 * c) * pulse, col, 0.75 + 1.8 * c, 0.25 + 0.9 * c, t * 1.3, true);
    if (k) {
      this.gatherT -= dt;
      if (this.gatherT <= 0) {
        this.gatherT = 1 / 30;
        K.gather(k, this.ball, Math.round((2 + 5 * c) * Math.max(0.5, k.q)), 1.8, 3.4 + 2 * c, col, c);
      }
      if (s.agl < 4) {
        _p.set(s.position.x, s.position.y - HIP_GUESS - s.agl, s.position.z);
        this.vortexT -= dt;
        if (this.vortexT <= 0) {
          this.vortexT = 1 / 15;
          K.vortex(k, this.ctx, _p, c > 0.5 ? 3 : 2, c);
        }
        this.pebbleT -= dt;
        if (this.pebbleT <= 0) {
          this.pebbleT = 0.1;
          K.pebbles(k, this.ctx, _p, Math.round(1 + 3 * c), c);
        }
      }
    }
    this.ballLightT -= dt;
    if (this.ballLightT <= 0) {
      this.ballLightT = 0.2;
      K.kitOf(this.ctx)?.flash(this.ball.x, this.ball.y, this.ball.z, 60 + 600 * c, 7, 8 + 14 * c, 0, col[0], col[1], col[2]);
    }
    // the camera tightens as the ki builds
    this.holdShake(realDt, 0.08 + 0.32 * c);
  }

  /** Keep the hero camera's trauma near `level` (it decays 1.2/s; we only top it up). */
  private holdShake(realDt: number, level: number): void {
    this.shakeEst = Math.max(0, this.shakeEst - 1.2 * realDt);
    const add = level - this.shakeEst;
    if (add > 0.002) {
      this.hero?.shake?.(add);
      this.shakeEst += add;
    }
  }

  /** The beam mesh between the palms and the end, the muzzle / impact stars, sparks, the bite spray, camera, night sky. */
  private beamFrame(dt: number, realDt: number, k: ReturnType<typeof K.kitOf>, col: readonly number[]): void {
    const hero = this.hero!;
    const fl = this.flares!;
    const bm = this.beamMesh!;
    const B = BEAMS.beam;
    const t = GLOBAL_UNIFORMS.uTime.value as number;
    hero.handPosition(_hr, false);
    hero.handPosition(_hl, true);
    const o = this.beamOrigin.copy(_hr).add(_hl).multiplyScalar(0.5).addScaledVector(this.dir, 0.35);
    const e = this.beamEnd.copy(o).addScaledVector(this.dir, this.hitDist);
    let a: number;
    let R: number;
    if (this.beamOn) {
      a = Math.min(1, this.beamT / 0.06);
      const left = this.beamDur - this.beamT;
      if (left < 0.3) a *= Math.max(0, left / 0.3);
      R = this.beamRadius * (1 + 0.35 * Math.exp(-this.beamT * 8));
    } else {
      this.fade = Math.max(0, this.fade - realDt / 0.3);
      a = this.fade * 0.6;
      R = this.fadeR * (0.5 + 0.5 * this.fade);
    }
    R *= 1 + 0.045 * Math.sin(t * 47);
    bm.set(o, this.dir, this.hitDist, R, a, col, !this.beamBiting && !this.beamFoe, this.ctx.quality.level !== 'low', B.glow);
    if (this.beamOn) hero.aimArms?.(_e.copy(o).addScaledVector(this.dir, 6));
    // the star at the palms stays modest: the camera sits a few metres behind it (a big one would white out the screen)
    fl.set(FL.MUZZLE, o, Math.min(4, 1 + R * 0.55) * (1 + 0.08 * Math.sin(t * 61)), col, 1.1 * a, 1, t * 0.9, false);
    if ((this.beamBiting || this.beamFoe) && a > 0.01) fl.set(FL.IMPACT, e, Math.min(40, Math.max(5, R * 4.5)) * (1 + 0.1 * Math.sin(t * 37)), col, 2 * a, 0.8, t * 0.7, false);
    else fl.off(FL.IMPACT);
    if (!this.beamOn) {
      if (this.fade <= 0) {
        bm.hide();
        fl.off(FL.MUZZLE);
        fl.off(FL.IMPACT);
      }
      return;
    }
    if (k) {
      this.sparkT -= dt;
      if (this.sparkT <= 0) {
        this.sparkT = this.ctx.quality.level === 'low' ? 1 / 15 : 1 / 30;
        K.beamSparks(k, o, this.dir, Math.min(40, this.hitDist), R, 3, col);
        if (this.beamBiting && !this.endWater) K.bite(k, this.ctx, e, this.endN, this.dir, R, Math.round((5 + 8 * this.beamCharge) * Math.max(0.5, k.q)), col);
      }
    }
    // the light of the beam on the hero and the street around him
    this.flashT -= dt;
    if (this.flashT <= 0) {
      this.flashT = 0.25;
      K.kitOf(this.ctx)?.flash(o.x, o.y + 0.5, o.z, 400 + 1600 * this.beamCharge, 5, 20 + 25 * this.beamCharge, 0, col[0], col[1], col[2]);
    }
    // surprise: a beam fired straight up at night lights the clouds from below for 2 s
    if (this.dir.y > 0.75 && (GLOBAL_UNIFORMS.uNight.value as number) > 0.45 && this.cloudN < 8) {
      this.cloudT -= dt;
      if (this.cloudT <= 0) {
        this.cloudT = 0.25;
        this.cloudN++;
        const cloudY = Math.max(o.y + 300, 1400);
        const dist = (cloudY - o.y) / this.dir.y;
        _p.copy(o).addScaledVector(this.dir, Math.min(4000, dist));
        K.kitOf(this.ctx)?.flash(_p.x, _p.y, _p.z, 2e6 + 3e6 * this.beamCharge, 1.5, 3000, 0, col[0] * 0.6 + 0.4, col[1] * 0.6 + 0.4, col[2] * 0.6 + 0.4);
      }
    }
    this.holdShake(realDt, B.shake * (0.45 + 0.55 * this.beamCharge));
    hero.fovPunch?.(2.5 + 2 * this.beamCharge);
  }

  // ───────────────────────────── ground pound / dive slam ─────────────────────────────
  /** Q / SLAM: on the ground the pound; in the air a dive that pounds on landing (radius + agl / 10). */
  slam(): string {
    const hero = this.hero;
    if (!hero?.active) return 'error: not the hero';
    if (this.charging || this.beamOn) return 'error: the beam is busy';
    const s = hero.state;
    if (s.mode !== 'ground' && s.agl > 3) {
      const agl = s.agl;
      if (hero.dive?.()) {
        this.slamPending = true;
        this.slamAgl = agl;
        this.slamT = 0;
        _ev.copy(s.position);
        this.emit('slam', _ev, 1);
        const R = Math.min(BEAMS.pound.maxR, BEAMS.pound.radius + agl / 10);
        return `dive slam from ${Math.round(agl)} m (ring ${Math.round(R)} m)`;
      }
    }
    _p.set(s.position.x, s.position.y - HIP_GUESS - Math.max(0, s.agl), s.position.z);
    const n = this.pound(_p, BEAMS.pound.radius);
    const rc = this.poundCrater(_p);
    return `ground pound: ${n} car${n === 1 ? '' : 's'} thrown${rc > 0 ? `, a ${rc.toFixed(1)} m crater` : ''}`;
  }

  /**
   * The standing pound's fist-print: a D04 crater round his feet (rc 3.9 m, × form; Violet melts it). Pounding the same
   * spot again grows it (D04 merges, up to 2×). The dive slam's crater comes from H01's landing. Returns rc (0 = none).
   */
  private poundCrater(at: THREE.Vector3): number {
    const cr = this.ctx.craters;
    const hero = this.hero;
    if (!cr || !hero || !onCraterGround(this.ctx, at)) return 0;
    const rc = 3.4 + 0.5 * hero.powerScale();
    const molten = (hero.damageScale?.() ?? 1) >= 4;
    try {
      return cr.add({ position: at, radius: rc, kind: molten ? 'molten' : 'crater', heat: molten ? 0.7 : undefined, source: 'hero.pound' }) >= 0 ? rc : 0;
    } catch (err) {
      reportError('[heroBeams] pound crater failed', err);
      return 0;
    }
  }

  private onLand(at: THREE.Vector3, speed: number): void {
    if (!this.slamPending) return;
    this.slamPending = false;
    if (!this.hero?.active || speed < 5) return;
    const R = Math.min(BEAMS.pound.maxR, BEAMS.pound.radius + this.slamAgl / 10);
    _p.copy(at);
    this.pound(_p, R);
  }

  /** The pound at LOCAL feet point `at`: shock ring, every car within R flips, people thrown, props topple. Returns cars thrown. */
  pound(at0: THREE.Vector3, R0: number): number {
    const ctx = this.ctx;
    const at = this.poundAt.copy(at0);
    const hero = this.hero;
    // forms pound wider (gold ×1.15, blue ×1.35, violet ×1.65)
    const R = R0 * (1 + Math.max(0, (hero?.powerScale() ?? 1) - 1) * 0.25);
    const P = BEAMS.pound;
    const col = this.color();
    if (hero) {
      hero.pose?.('heroLand', false);
      this.poundPoseT = 0.75;
    }
    _ev.copy(at);
    this.emit('pound', _ev, Math.min(1, R / 70));
    const sw = ctx.features.shockwave;
    let cars = 0;
    try {
      if (sw) sw.spawn({ position: at, tier: R > 40 ? 'medium' : 'small', reach: R * 1.6, strength: 0.7 + R / 80, inner: R * 0.3, source: 'hero.pound', pure: true, damage: false });
      const k = K.kitOf(ctx);
      if (k) K.poundFx(k, ctx, at, R, col, !sw);
      _e.copy(at);
      _e.y += 0.6;
      this.push.radial(_e, R, P.carOut, P.carUp, P.spin, 48);
      cars = this.push.cars;
      ctx.npcs.ragdollBlast?.(at, R, P.personSpeed);
      ctx.ragdolls?.impulseAt(at, R, P.personSpeed, 0.5);
      ctx.damage?.apply({ position: at, radius: Math.max(6, R * P.damageK), impulse: P.impulse, kind: 'impact', legacyEvent: true, source: 'hero.pound', sourceRef: hero ?? undefined, normal: _q.set(0, 1, 0) });
      (ctx.terrain as { blastTrees?: (c: THREE.Vector3, r: number) => number } | undefined)?.blastTrees?.(at, R * 0.6);
    } catch (err) {
      reportError('[heroBeams] pound failed', err);
    }
    hero?.shake?.(0.85);
    hero?.fovPunch?.(8);
    if (R > 45) ctx.game.slowMo(0.35, 0.7);
    this.stats.pounds++;
    this.lastPoundCars = cars;
    this.setHit(cars > 0 ? 'car' : 'ground');
    return cars;
  }

  // ───────────────────────────── reset ─────────────────────────────
  private reset(): void {
    const hero = this.hero;
    this.lockAt = null;
    this.charging = false;
    this.chargeT = 0;
    this.charge = 0;
    if (this.beamOn) {
      this.beamOn = false;
      this.endedAt = this.clock;
    }
    this.fade = 0;
    this.trackKind = 0;
    this.cmdCharge = -1;
    this.cmdSweep = 0;
    this.cmdBlasts = 0;
    this.slamPending = false;
    this.diveNext = false;
    this.poundPoseT = 0;
    this.planeCd.clear();
    this.trench.lift();
    hero?.pose?.(null);
    hero?.aimArms?.(null);
    hero?.drift?.(null);
    hero?.hold?.('heroBeams', false);
    this.flares?.off(FL.BALL);
    this.flares?.off(FL.MUZZLE);
    this.flares?.off(FL.IMPACT);
    this.beamMesh?.hide();
  }

  /** What was hit last (status): a plane outranks what the beam bites behind it for 4 s. */
  private setHit(kind: string): void {
    if (kind === 'plane') this.planeHitAt = this.clock;
    else if (this.clock - this.planeHitAt < 4) return;
    this.lastHit = kind;
  }

  private emit(kind: HeroActionKind, at: THREE.Vector3, power: number): void {
    this.ctx.events.emit('heroAction', { kind, position: at, power });
  }

  // ───────────────────────────── video maker ─────────────────────────────
  /** Resolve `at …` words: look at it and track it (sky plane id, a car's collider, a point). Name or null. */
  private aimAt(words: string[]): string | null {
    const hero = this.hero!;
    const name = hero.lookWords?.(words, this.trackP) ?? null;
    if (!name) return null;
    const what = words.join(' ');
    this.trackKind = 3;
    if (what === 'nearest plane' || what === 'plane') {
      // the nearest REAL sky plane (pinned so it stays real) → tracked by id
      let best = -1;
      let bd = Infinity;
      const pos = hero.state.position;
      for (const p of skyPlanes(this.ctx)) {
        if (p.gone || p.hit) continue;
        const d = p.pos.distanceToSquared(pos);
        if (d < bd) {
          bd = d;
          best = p.id;
        }
      }
      if (best < 0) {
        // only data / impostor flights: pin the nearest one so it becomes real
        const sky = this.ctx.missiles?.sky;
        const off = this.ctx.origin.offset;
        if (sky)
          for (const sp of sky) {
            if (sp.hit) continue;
            _p.set(sp.ax - off.x, sp.alt, sp.az - off.z);
            const d = _p.distanceToSquared(pos);
            if (d < bd) {
              bd = d;
              best = sp.id;
            }
          }
        if (best >= 0) this.ctx.skyTraffic?.pin(best, 120);
      }
      if (best >= 0) {
        this.trackKind = 2;
        this.trackRef = best;
      }
    }
    return name;
  }

  private command(args: string[], _raw: string): string | null {
    const sub = args[0];
    const hero = this.hero;
    if (!hero) return null;
    switch (sub) {
      case 'blast': {
        if (!hero.active) return 'error: become the hero first';
        const n0 = Number(args[1]);
        const n = Number.isFinite(n0) && n0 > 0 ? Math.min(60, Math.round(n0)) : 1;
        const ai = args.indexOf('at');
        let name = 'the crosshair';
        if (ai >= 0) {
          const words = phrase(args, ai + 1);
          const nm = this.aimAt(words);
          if (!nm) return `error: nothing to aim at called "${words.join(' ')}"`;
          name = nm;
          this.trackKind = 0; // blasts home on what the crosshair locks at the first shot
        }
        this.cmdBlasts = n;
        this.cmdBlastT = 0.06;
        return `ki blast ×${n} at ${name} (8 per second)`;
      }
      case 'beam': {
        if (!hero.active) return 'error: become the hero first';
        if (this.charging || this.beamOn) return 'error: the Nova Beam is already charging / firing';
        const ch = numAfter(args, 'charge');
        const charge = Number.isFinite(ch) ? Math.min(4, Math.max(BEAMS.beam.minHold + 0.05, ch)) : BEAMS.beam.chargeTo;
        this.trackKind = 0;
        let name = '';
        const ai = args.indexOf('at');
        if (ai >= 0) {
          const words = phrase(args, ai + 1);
          const nm = this.aimAt(words);
          if (!nm) return `error: nothing to aim at called "${words.join(' ')}"`;
          name = ` at ${nm}`;
        } else {
          const t = hero.aimNow?.() ?? hero.target;
          if (t && t.kind === 'plane' && t.locked && typeof t.ref === 'number') {
            this.trackKind = 2;
            this.trackRef = t.ref;
            name = ` at ${t.label}`;
          } else {
            // `hero look nearest plane` this same frame: the camera has not turned yet, the look has
            const id = this.planeAlongLook(6);
            if (id >= 0) {
              this.trackKind = 2;
              this.trackRef = id;
              name = ` at ${skyPlaneById(this.ctx, id)?.name ?? 'the plane'}`;
            }
          }
        }
        const si = args.indexOf('sweep');
        let sweep = 0;
        if (si >= 0) {
          const side = args[si + 1];
          const deg = Number(args[si + 2]);
          const d = Number.isFinite(deg) ? Math.min(360, Math.abs(deg)) : 60;
          sweep = side === 'left' ? -d : d;
        }
        this.startCharge();
        if (!this.charging) return 'error: the Nova Beam cannot charge now';
        this.cmdCharge = charge;
        const c = clamp01((charge - BEAMS.beam.chargeFrom) / Math.max(0.05, BEAMS.beam.chargeTo - BEAMS.beam.chargeFrom));
        const dur = BEAMS.beam.dur0 + (BEAMS.beam.dur1 - BEAMS.beam.dur0) * c;
        this.cmdSweep = sweep;
        this.cmdSweepRate = Math.min(BEAMS.beam.sweep, Math.abs(sweep) / Math.max(0.5, dur * 0.9));
        return `Nova Beam${name}: charging ${charge.toFixed(1)} s (${Math.round(c * 100)} %), fires ${dur.toFixed(1)} s${sweep ? `, sweeping ${sweep > 0 ? 'right' : 'left'} ${Math.abs(sweep)}°` : ''}`;
      }
      case 'pound':
        if (!hero.active) return 'error: become the hero first';
        return this.slam();
      case 'slam': {
        if (!hero.active) return 'error: become the hero first';
        const from = numAfter(args, 'from');
        if (Number.isFinite(from) && from > 3) {
          const s = hero.state;
          const g = skyGround(this.ctx, s.position.x, s.position.z);
          _p.set(s.position.x, g + from + HIP_GUESS, s.position.z);
          hero.teleport(_p, _vel.set(0, 0, 0));
          return this.slamNext(from);
        }
        return this.slam();
      }
      default:
        return null;
    }
  }

  /** The real sky plane nearest to the hero's look direction within `deg` (-1 = none). */
  private planeAlongLook(deg: number): number {
    const hero = this.hero!;
    const s = hero.state;
    const cp = Math.cos(s.pitch);
    _d.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
    const cosMax = Math.cos(deg * DEG);
    let best = -1;
    let bestCos = cosMax;
    for (const p of skyPlanes(this.ctx)) {
      if (p.gone || p.down) continue;
      _a.subVectors(p.pos, s.position);
      const l = _a.length();
      if (l < 5 || l > 8000) continue;
      const c = _a.dot(_d) / l;
      if (c > bestCos) {
        bestCos = c;
        best = p.id;
      }
    }
    return best;
  }

  /** `hero slam from N`: placed N m up; the dive starts next step (once agl is measured), the pound on landing. */
  private slamNext(agl: number): string {
    this.slamPending = true;
    this.slamAgl = agl;
    this.slamT = 0;
    this.diveNext = true;
    const R = Math.min(BEAMS.pound.maxR, BEAMS.pound.radius + agl / 10);
    return `dive slam from ${Math.round(agl)} m: ring ${Math.round(R)} m on landing`;
  }

  private status(out: Record<string, unknown>): void {
    out.charging = this.charging;
    out.charge = Math.round(this.charge * 100) / 100;
    out.beamOn = this.beamOn;
    out.beamCharge = Math.round(this.beamCharge * 100) / 100;
    out.blastsLive = this.bn;
    out.lastHit = this.lastHit;
    out.kiBlasts = this.stats.blasts;
    out.beams = this.stats.beams;
    out.pounds = this.stats.pounds;
    out.lastPoundCars = this.lastPoundCars;
    out.planeHits = this.stats.planes;
    out.trench = this.stats.trench;
  }

  /** gca.json().features.heroBeams. */
  agentState(): Record<string, unknown> {
    const o: Record<string, unknown> = {};
    this.status(o);
    o.beamT = Math.round(this.beamT * 10) / 10;
    o.beamDur = Math.round(this.beamDur * 10) / 10;
    o.biting = this.beamBiting;
    o.hits = this.stats.hits;
    return o;
  }
}
