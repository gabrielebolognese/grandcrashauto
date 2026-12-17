import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { len2, len3 } from '../../core/math';
import { G, RAPIER, groups } from '../../core/Physics';
import { Rng } from '../../core/rng';
import { warmMaterials } from '../../core/warm';
import { CONFIG } from '../../config';
import type { FxKit } from '../../fx/kit';
import { CELL, RAMP } from '../../fx/textures';
import type { GameContext } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import { skySurface } from '../../missiles/ground';
import { playerStockLook, type Appearance } from '../../npc/appearance';
import { KI_HAIR_BIT } from '../../npc/material';
import type { CharacterHandle } from '../characters/types';
import { heroLook } from '../hero/HeroBody';
import { breakAt, nearestPart, skyPlaneById } from '../hero/planeHit';
import { BodyPush } from '../hero-beams/push';
import type { DestructibleHandle } from '../damage/types';
import type { RagdollReturn } from '../ragdolls/types';
import { BlastGate, makeBeamSlots, Targets, T_BUILD, T_CAR, T_CREATURE, T_PERSON, T_PLANE, type BeamSlot } from './Attacks';
import { CLONES } from './config';
import { Trails } from './Trails';

export type ArmyKind = 'hero' | 'me';
export type Behaviour = 'attack' | 'guard';
export type ArmyPhase = 'off' | 'go' | 'finale' | 'pile' | 'dismiss';

export interface ArmyStart {
  kind: ArmyKind;
  count: number;
  behaviour: Behaviour;
  /** LOCAL target (null = the crosshair). */
  target: THREE.Vector3 | null;
  name?: string;
}

const MAX = 100;
const TAU = Math.PI * 2;
const HIP = 1.03;
// clone states
const S_NONE = 0;
const S_WAIT = 1;
const S_GO = 2;
const S_TUMBLE = 3;
const S_RAG = 4;
const S_FALL = 5;
const S_LIE = 6;
const S_GETUP = 7;
const S_FIN = 8;
const S_SALUTE = 9;
const S_OUT = 10;
// hero actions
const A_NONE = 0;
const A_STATION = 1;
const A_VOLLEY = 2;
const A_DIVE = 3;
const A_PASS = 4;
const A_UPPER = 5;
const A_BEAM = 6;
const A_RECOVER = 7;

const CLIPS = ['idle', 'hover', 'flyFwd', 'jabL', 'jabR', 'uppercut', 'hammer', 'charge', 'fireBeam', 'raiseOrb', 'run', 'flail', 'dive', 'fallBack', 'lieBack', 'lieFront', 'getUpBack', 'getUpFront', 'wave', 'powerUp', 'cheer', 'armsCrossed', 'kick', 'hook', 'roundhouse', 'powerBurst', 'heroLand', 'skydive', 'jump'] as const;
type ClipName = (typeof CLIPS)[number];
const CI: Record<string, number> = {};
CLIPS.forEach((c, i) => (CI[c] = i));
/** Player poses the clones copy (the mirror wave). */
const MIRROR = new Set(['jabL', 'jabR', 'hook', 'uppercut', 'kick', 'roundhouse', 'hammer', 'powerUp', 'powerBurst', 'wave', 'cheer', 'heroLand', 'charge', 'raiseOrb', 'fireBeam']);
/** Ki colours per H04 form (H02's table). */
const KI_COL: Record<string, readonly number[]> = {
  base: [1.0, 0.86, 0.5],
  gold: [1.0, 0.76, 0.26],
  blue: [0.42, 0.72, 1.0],
  violet: [0.8, 0.48, 1.0],
};
const ME_COL = [1.0, 0.55, 0.45];

const rr = (a: number, b: number) => a + Math.random() * (b - a);
const smooth = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _m = new THREE.Matrix4();
const _t = new THREE.Matrix4();
const _one = new THREE.Vector3(1, 1, 1);
const _ev = new THREE.Vector3();
const _bt = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
const DOWN = new THREE.Vector3(0, -1, 0);

/** Duck-typed T8 hooks (Y12): H02's blast pool, H07's orb. */
interface BlastPool {
  fireFrom?(from: THREE.Vector3, to: THREE.Vector3, col?: readonly number[]): boolean;
}
interface OrbHook {
  extHold?(center: THREE.Vector3, r: number): boolean;
  extLaunch?(center: THREE.Vector3, r: number, dir: THREE.Vector3): boolean;
}

/**
 * Y12 · the clone army. SoA records for ≤ 100 clones (LOCAL feet positions), rendered through ONE C01 character pool
 * (baked clips only, no live poses). Hero clones fly (20 Hz steering: separation / slot seek in a loose V over long
 * distances / attack stations) and pseudo-attack what is around the target (ki blasts through H02's pool under a
 * global cap, dive punches through towers, car uppercuts, ≤ 2 Nova Beams). Character clones charge on foot as a horde,
 * throw themselves at cars and people (C03 ragdolls, lowest priority; canned falls when C03 is full) and get up up
 * to 3 times. Finale: the hero swarm spirals into one Sky Orb (H07) / the horde leaps into a pile. Dismiss: a salute
 * and a blink-out cascade. Mirror: the player's poses in the first seconds ripple round the ring.
 */
export class Army {
  phase: ArmyPhase = 'off';
  kind: ArmyKind = 'hero';
  behaviour: Behaviour = 'attack';
  targetName = '';
  readonly target = new THREE.Vector3();
  /** Bumps on start / end (god menu cards). */
  version = 0;
  readonly stats = { armies: 0, spawned: 0, punches: 0, uppercuts: 0, beams: 0, ragdolls: 0, orbs: 0, peopleHit: 0, carsHit: 0 };

  private n = 0;
  private readonly px = new Float64Array(MAX);
  private readonly py = new Float64Array(MAX);
  private readonly pz = new Float64Array(MAX);
  private readonly vx = new Float32Array(MAX);
  private readonly vy = new Float32Array(MAX);
  private readonly vz = new Float32Array(MAX);
  private readonly dvx = new Float32Array(MAX);
  private readonly dvy = new Float32Array(MAX);
  private readonly dvz = new Float32Array(MAX);
  private readonly yaw = new Float32Array(MAX);
  private readonly climb = new Float32Array(MAX);
  private readonly roll = new Float32Array(MAX);
  private readonly st = new Uint8Array(MAX);
  private readonly act = new Uint8Array(MAX);
  private readonly t = new Float32Array(MAX);
  private readonly at = new Float32Array(MAX);
  private readonly pickT = new Float32Array(MAX);
  private readonly tgi = new Int16Array(MAX);
  private readonly tgk = new Uint8Array(MAX);
  private readonly tgx = new Float64Array(MAX);
  private readonly tgy = new Float64Array(MAX);
  private readonly tgz = new Float64Array(MAX);
  private readonly sx = new Float64Array(MAX);
  private readonly sy = new Float64Array(MAX);
  private readonly sz = new Float64Array(MAX);
  private readonly shots = new Uint8Array(MAX);
  private readonly floor = new Float32Array(MAX);
  private readonly knocks = new Uint8Array(MAX);
  /** Stays down (the last knock, the pile). */
  private readonly stay = new Uint8Array(MAX);
  private readonly rag = new Int32Array(MAX);
  private readonly gen = new Uint32Array(MAX);
  private readonly clip = new Int8Array(MAX);
  private readonly hand = new Uint8Array(MAX);
  /** Ring angle (rad) → the mirror / dismiss cascade order 0..1. */
  private readonly ang = new Float32Array(MAX);
  private readonly ord = new Float32Array(MAX);
  private readonly mirT = new Float32Array(MAX);
  private readonly mirC = new Int8Array(MAX);
  private readonly mirHold = new Float32Array(MAX);
  private readonly mirForm = new Uint8Array(MAX);
  private readonly fin = new Float32Array(MAX * 4); // finale: r0, y0, theta, absorbed
  private readonly handles: (CharacterHandle | null)[] = new Array(MAX).fill(null);

  private look: Appearance | null = null;
  private col: readonly number[] = KI_COL.base;
  private flags = 0;
  private clock = 0;
  private spawnEnd = 0;
  private takeoff = 0;
  private mirrorUntil = 0;
  private lastHeroClip = '';
  private lastForm = 'base';
  private tickAcc = 0;
  private tickN = 0;
  private scanT = 0;
  private finT = 0;
  private finStage = 0;
  private finR = 0;
  private readonly finC = new THREE.Vector3();
  private pileSlow = -1;
  private disT = 0;
  private muting = false;
  private blinkSnd = 0;
  private readonly cen = new THREE.Vector3();
  private far = false;
  private leader = -1;
  private followed = false;
  private readonly followProxy = new THREE.Object3D();
  private readonly h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  private readonly targets = new Targets();
  private readonly gate = new BlastGate();
  private beams: BeamSlot[] = [];
  private trails: Trails | null = null;
  private push: BodyPush;
  private readonly rayGroups = groups(G.PLAYER, G.WORLD | G.PARKED | G.PROP);

  constructor(private readonly ctx: GameContext) {
    this.push = new BodyPush(ctx);
    this.tgi.fill(-1);
    this.rag.fill(-1);
    this.mirT.fill(-1);
  }

  init(): void {
    const ctx = this.ctx;
    this.trails = new Trails(MAX);
    ctx.engine.scene.add(this.trails.mesh);
    this.beams = makeBeamSlots(ctx, 2);
    try {
      warmMaterials(ctx, [{ material: this.trails.material, geometry: this.trails.geometry }]);
    } catch (err) {
      reportError('[clones] warm-up failed', err);
    }
  }

  dispose(): void {
    this.clearAll();
    this.trails?.dispose();
    this.trails = null;
    for (const b of this.beams) b.mesh.dispose();
    this.beams = [];
  }

  // ─────────────────────────────── queries ───────────────────────────────
  get count(): number {
    let c = 0;
    for (let i = 0; i < this.n; i++) if (this.st[i] !== S_NONE && this.st[i] !== S_OUT) c++;
    return c;
  }

  get attacking(): number {
    let c = 0;
    for (let i = 0; i < this.n; i++) if (this.st[i] === S_GO && (this.act[i] !== A_NONE || this.kind === 'me')) c++;
    return c;
  }

  get down(): number {
    let c = 0;
    for (let i = 0; i < this.n; i++) {
      const s = this.st[i];
      if (s === S_RAG || s === S_FALL || s === S_LIE) c++;
    }
    return c;
  }

  get beamsOn(): number {
    let c = 0;
    for (const b of this.beams) if (b.phase) c++;
    return c;
  }

  get blastsPerSecond(): number {
    return this.gate.perSecond;
  }

  get alive(): boolean {
    return this.phase !== 'off';
  }

  /** T2-N18 war table: the army's mean position (LOCAL) into out; false = no army. */
  centreOf(out: THREE.Vector3): boolean {
    const n = this.n;
    if (!n || this.phase === 'off') return false;
    let x = 0, y = 0, z = 0;
    for (let i = 0; i < n; i++) (x += this.px[i]), (y += this.py[i]), (z += this.pz[i]);
    out.set(x / n, y / n, z / n);
    return true;
  }

  maxCount(): number {
    const q = this.ctx.quality;
    return q.isMobile || q.level === 'low' ? CLONES.maxPhone : CLONES.max;
  }

  // ─────────────────────────────── start ───────────────────────────────
  start(o: ArmyStart): string {
    const ctx = this.ctx;
    const chars = ctx.characters;
    if (!chars) return 'error: the characters feature (C01) is off';
    if (!this.trails) return 'error: not ready yet';
    this.clearAll();
    const n = Math.max(1, Math.min(this.maxCount(), Math.round(o.count || 40)));
    this.kind = o.kind;
    this.behaviour = o.behaviour;
    ctx.control.handoff(this.h);
    const P = this.h.position;
    if (o.target) this.target.copy(o.target);
    else this.crosshair(this.target);
    this.targetName = o.name ?? '';
    // the look: the hero (+ the current form's ki hair and colour) or your on-foot character
    const hero = ctx.hero;
    const form = hero?.state.form ?? 'base';
    if (o.kind === 'hero') {
      this.look = hero?.character?.appearance ?? heroLook(ctx);
      this.flags = form !== 'base' ? KI_HAIR_BIT : 0;
      this.col = KI_COL[form] ?? KI_COL.base;
    } else {
      this.look = chars.defaultLook?.('player') ?? playerStockLook(Rng.from(CONFIG.game.seed, 0x504c4159));
      this.flags = 0;
      this.col = ME_COL;
    }
    this.lastForm = form;
    this.lastHeroClip = hero?.active ? hero.character?.clip ?? '' : '';
    this.trails.setColor(this.col);
    // the ring: golden-angle spiral between ringMin and ringMax around you
    const base = this.h.yaw;
    const feetY = P.y - 1;
    const air = !this.h.grounded && this.h.agl > 3;
    for (let i = 0; i < n; i++) {
      const a = base + i * 2.39996;
      const r = CLONES.ringMin + (CLONES.ringMax - CLONES.ringMin) * Math.sqrt((i + 0.5) / n);
      const x = P.x + Math.sin(a) * r;
      const z = P.z + Math.cos(a) * r;
      const g = skySurface(ctx, x, z);
      this.px[i] = x;
      this.pz[i] = z;
      this.py[i] = air && o.kind === 'hero' ? feetY - 1 + rr(-4, 4) : g;
      this.floor[i] = g;
      this.vx[i] = this.vy[i] = this.vz[i] = 0;
      this.dvx[i] = this.dvy[i] = this.dvz[i] = 0;
      this.yaw[i] = Math.atan2(this.target.x - x, this.target.z - z);
      this.climb[i] = this.roll[i] = 0;
      this.st[i] = S_WAIT;
      this.act[i] = A_NONE;
      this.t[i] = i * CLONES.blinkEvery;
      this.at[i] = 0;
      this.pickT[i] = 0;
      this.tgi[i] = -1;
      this.knocks[i] = 0;
      this.stay[i] = 0;
      this.rag[i] = -1;
      this.clip[i] = -1;
      this.mirT[i] = -1;
      this.mirHold[i] = 0;
      this.mirForm[i] = 0;
      let an = Math.atan2(x - P.x, z - P.z) - base;
      an = ((an % TAU) + TAU) % TAU;
      this.ang[i] = an;
      this.ord[i] = an / TAU;
      const hd = chars.create({ look: this.look, shadow: o.kind === 'me', rubberneck: false, clip: o.kind === 'hero' ? 'hover' : 'idle' });
      hd.visible = false;
      if (this.flags) hd.setFlagBits?.(this.flags);
      this.handles[i] = hd;
    }
    this.n = n;
    this.clock = 0;
    this.spawnEnd = n * CLONES.blinkEvery;
    this.takeoff = this.spawnEnd + 1.2;
    this.mirrorUntil = Math.max(this.takeoff, CLONES.mirrorS) + 0.5;
    this.phase = 'go';
    this.scanT = 0;
    this.tickAcc = 0;
    this.finStage = 0;
    this.followed = false;
    this.gate.reset();
    this.stats.armies++;
    this.stats.spawned += n;
    this.version++;
    const d = len2(this.target.x - P.x, this.target.z - P.z);
    return `${n} ${o.kind === 'hero' ? 'hero' : 'character'} clones blinking in (${this.behaviour === 'guard' ? 'guarding you' : `target ${this.targetName || 'crosshair'} ${Math.round(d)} m away`})`;
  }

  /** The crosshair's point: a ray from the camera (colliders, then the ground), else 600 m ahead. LOCAL. */
  crosshair(out: THREE.Vector3): THREE.Vector3 {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_d);
    const o = cam.position;
    const world = ctx.physics.world;
    let best = 3000;
    if (world) {
      _ray.origin.x = o.x;
      _ray.origin.y = o.y;
      _ray.origin.z = o.z;
      _ray.dir.x = _d.x;
      _ray.dir.y = _d.y;
      _ray.dir.z = _d.z;
      try {
        const hit = world.castRay(_ray, best, true, undefined, this.rayGroups);
        if (hit && hit.timeOfImpact > 4) best = hit.timeOfImpact;
      } catch {
        /* the march below */
      }
    }
    // the far ground (no colliders out there)
    let prev = 0;
    for (let s = 20; s < best; s *= 1.25) {
      const x = o.x + _d.x * s, y = o.y + _d.y * s, z = o.z + _d.z * s;
      if (y <= skySurface(ctx, x, z)) {
        let lo = prev, hi = s;
        for (let k = 0; k < 8; k++) {
          const m = (lo + hi) * 0.5;
          if (o.y + _d.y * m <= skySurface(ctx, o.x + _d.x * m, o.z + _d.z * m)) hi = m;
          else lo = m;
        }
        best = hi;
        break;
      }
      prev = s;
    }
    if (best >= 3000) best = 600;
    out.copy(o).addScaledVector(_d, best);
    const g = skySurface(ctx, out.x, out.z);
    if (out.y < g) out.y = g;
    return out;
  }

  /** New target / behaviour for a live army. */
  retarget(p: THREE.Vector3 | null, name: string, behaviour?: Behaviour): void {
    if (p) this.target.copy(p);
    this.targetName = name;
    if (behaviour) this.behaviour = behaviour;
    this.scanT = 0;
    for (let i = 0; i < this.n; i++) {
      this.tgi[i] = -1;
      if (this.act[i] !== A_BEAM) this.act[i] = A_NONE;
      this.pickT[i] = this.clock + rr(0, 0.6);
    }
    this.followed = false;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    if (this.phase === 'off') return;
    const ctx = this.ctx;
    if (ctx.game.state !== 'driving') return;
    this.clock += dt;
    this.gate.update(ctx, dt);
    if (this.behaviour === 'guard' && this.phase === 'go') {
      ctx.control.handoff(this.h);
      this.target.copy(this.h.position);
    }
    this.scanT -= dt;
    if (this.scanT <= 0 && (this.phase === 'go' || this.phase === 'pile')) {
      this.scanT = 1;
      try {
        this.targets.scan(ctx, this.target, this.behaviour === 'guard' ? CLONES.guardReach : CLONES.scanR, this.kind === 'hero');
      } catch (err) {
        reportError('[clones] scan failed', err);
      }
    }
    this.tickAcc += dt;
    const step = 1 / Math.max(5, CLONES.steerHz);
    if (this.tickAcc >= step) {
      this.tickAcc = Math.min(this.tickAcc - step, step);
      this.tickN++;
      if (this.kind === 'hero') this.tickHero();
      else this.tickMe();
    }
    this.mirror();
    if (this.phase === 'finale') this.finaleFrame(dt);
    else if (this.phase === 'dismiss') this.dismissFrame(dt);
    if (this.pileSlow >= 0) {
      this.pileSlow -= ctx.engine.realDt;
      if (this.pileSlow < 0) ctx.game.holdTimeScale('clones', null);
    }
    const hero = this.kind === 'hero';
    for (let i = 0; i < this.n; i++) {
      const s = this.st[i];
      if (s === S_NONE || s === S_OUT) continue;
      if (s === S_WAIT) {
        this.t[i] -= dt;
        if (this.t[i] <= 0) this.blinkIn(i);
        continue;
      }
      if (hero) this.heroFrame(i, dt);
      else this.meFrame(i, dt);
    }
    this.beamFrame(dt);
    const cam = ctx.engine.camera.position;
    this.trails?.update(dt, this.n, cam);
    // the director rides along on a long flight
    if (this.far && this.leader >= 0 && !this.followed && this.phase === 'go' && this.behaviour === 'attack') this.follow();
    if (this.phase === 'dismiss' || this.phase === 'finale') {
      let any = false;
      for (let i = 0; i < this.n; i++) if (this.st[i] !== S_OUT && this.st[i] !== S_NONE) any = true;
      if (!any && (this.phase === 'dismiss' || this.finStage >= 3)) this.clearAll();
    }
  }

  // ─────────────────────────────── blink in ───────────────────────────────
  private blinkIn(i: number): void {
    const ctx = this.ctx;
    const hd = this.handles[i];
    if (!hd) return;
    this.st[i] = S_GO;
    this.act[i] = A_NONE;
    this.t[i] = this.clock;
    hd.visible = true;
    this.pose(i, 0);
    this.play(i, this.kind === 'hero' ? 'powerUp' : 'armsCrossed', 0.05, 1, true);
    const x = this.px[i], y = this.py[i] + 1, z = this.pz[i];
    const k = kitOf(ctx);
    if (k) {
      const s = k.s;
      for (let j = 0; j < 4; j++) {
        s.reset();
        s.x = x;
        s.y = y;
        s.z = z;
        s.vx = rr(-3, 3);
        s.vy = rr(-1, 4);
        s.vz = rr(-3, 3);
        s.drag = 3;
        s.life = rr(0.25, 0.45);
        s.size0 = j === 0 ? 3.2 : rr(0.6, 1.2);
        s.size1 = 0.1;
        s.cell = CELL_GLOW;
        s.ramp = RAMP_SPARK;
        s.heat = 1.4;
        s.tint(this.col[0], this.col[1], this.col[2], 1);
        k.glow.emit(s, k.time);
      }
      if (i % 12 === 0) k.flash(x, y, z, 900, 8, 25, 0, this.col[0], this.col[1], this.col[2]);
    }
    if (this.clock - this.blinkSnd > 0.12) {
      this.blinkSnd = this.clock;
      _ev.set(x, y, z);
      ctx.events.emit('heroAction', { kind: 'blink', position: _ev, power: 0.4 });
    }
    if (this.kind === 'hero') this.trails?.start(i, x, y, z);
  }

  // ─────────────────────────────── hero clones ───────────────────────────────
  private tickHero(): void {
    const n = this.n;
    const T = this.target;
    const C = CLONES;
    // centroid + leader of the flyers
    let cx = 0, cy = 0, cz = 0, cn = 0;
    let lead = -1;
    for (let i = 0; i < n; i++) {
      if (this.st[i] !== S_GO) continue;
      cx += this.px[i];
      cy += this.py[i];
      cz += this.pz[i];
      cn++;
      if (lead < 0) lead = i;
    }
    if (cn) this.cen.set(cx / cn, cy / cn, cz / cn);
    this.leader = lead;
    const flying = this.clock >= this.takeoff;
    this.far = flying && this.phase === 'go' && this.behaviour === 'attack' && cn > 0 && len2(this.cen.x - T.x, this.cen.z - T.z) > C.arriveR + 120;
    // the leader's frame for the V
    let fx = 0, fz = 1;
    if (lead >= 0) {
      const dx = T.x - this.px[lead], dz = T.z - this.pz[lead];
      const l = len2(dx, dz) || 1;
      fx = dx / l;
      fz = dz / l;
    }
    const sep = C.separation;
    const sep2 = sep * sep;
    const cruise = C.cruise * (this.ctx.hero?.powerScale() ?? 1);
    let rank = 0;
    const floorK = this.tickN & 3;
    for (let i = 0; i < n; i++) {
      if (this.st[i] !== S_GO) continue;
      if ((i & 3) === floorK) this.floor[i] = skySurface(this.ctx, this.px[i], this.pz[i]);
      let wx = 0, wy = 0, wz = 0;
      if (!flying || this.phase !== 'go') {
        // waiting in the ring: hover in place, a metre up
        wy = (this.floor[i] + 1.2 - this.py[i]) * 2;
        if (this.py[i] > this.floor[i] + 3) wy = 0;
      } else if (this.behaviour === 'guard' && this.act[i] === A_NONE) {
        // orbit the player
        const R = C.guardMin + (C.guardMax - C.guardMin) * this.ord[i];
        const w = cruise * 0.45 / R;
        const a = this.ang[i] + this.clock * w;
        const ox = T.x + Math.sin(a) * R, oz = T.z + Math.cos(a) * R;
        const oy = T.y + 12 + (i % 7) * 4;
        wx = (ox - this.px[i]) * 1.5 + Math.cos(a) * cruise * 0.45;
        wy = (oy - this.py[i]) * 1.5;
        wz = (oz - this.pz[i]) * 1.5 - Math.sin(a) * cruise * 0.45;
        if (this.clock >= this.pickT[i]) this.pickGuard(i);
      } else if (this.far) {
        // the loose V: the leader seeks the sky over the target, the others their slot behind it
        if (i === lead) {
          wx = fx * cruise;
          wz = fz * cruise;
          wy = (T.y + C.cruiseAgl - this.py[i]) * 0.8;
        } else {
          rank++;
          const side = rank & 1 ? 1 : -1;
          const k = (rank + 1) >> 1;
          const wob = Math.sin(this.clock * 1.3 + i) * 1.5;
          const sx = this.px[lead] - fx * k * C.vBack + -fz * side * (k * C.vSide + wob);
          const sz = this.pz[lead] - fz * k * C.vBack + fx * side * (k * C.vSide + wob);
          const sy = this.py[lead] + k * 0.6 + Math.sin(this.clock * 0.9 + i * 0.7) * 1.2;
          wx = fx * cruise + (sx - this.px[i]) * 1.2;
          wy = (sy - this.py[i]) * 1.2;
          wz = fz * cruise + (sz - this.pz[i]) * 1.2;
        }
        this.act[i] = A_NONE;
      } else {
        // over the target: actions
        if (this.act[i] === A_NONE && this.clock >= this.pickT[i]) this.pickHero(i);
        switch (this.act[i]) {
          case A_STATION: {
            const dx = this.sx[i] - this.px[i], dy = this.sy[i] - this.py[i], dz = this.sz[i] - this.pz[i];
            const d = len3(dx, dy, dz);
            const sp = Math.min(cruise, d * 1.6 + 4);
            if (d > 0.01) {
              wx = (dx / d) * sp;
              wy = (dy / d) * sp;
              wz = (dz / d) * sp;
            }
            if (d < 10 || this.clock - this.at[i] > 5) this.arrive(i);
            break;
          }
          case A_DIVE:
          case A_UPPER: {
            if (this.tgi[i] >= 0 && this.targets.live(this.ctx, this.tgi[i], _p)) {
              if (this.act[i] === A_DIVE && this.tgk[i] === T_BUILD) _p.set(this.tgx[i], this.tgy[i], this.tgz[i]);
              else {
                this.tgx[i] = _p.x;
                this.tgy[i] = _p.y;
                this.tgz[i] = _p.z;
              }
            } else _p.set(this.tgx[i], this.tgy[i], this.tgz[i]);
            const dx = _p.x - this.px[i], dy = _p.y - (this.py[i] + HIP), dz = _p.z - this.pz[i];
            const d = len3(dx, dy, dz) || 1;
            wx = (dx / d) * C.dive;
            wy = (dy / d) * C.dive;
            wz = (dz / d) * C.dive;
            if (this.clock - this.at[i] > 6) this.endAct(i);
            break;
          }
          case A_PASS:
            wx = this.vx[i];
            wy = this.vy[i];
            wz = this.vz[i];
            break;
          case A_RECOVER:
            wy = 22;
            wx = this.vx[i] * 0.5;
            wz = this.vz[i] * 0.5;
            break;
          case A_VOLLEY:
          case A_BEAM:
            wx = wy = wz = 0;
            break;
          default: {
            // idle over the target: a loose wheel 60–140 m out, 40–110 m up
            const R = 60 + 80 * this.ord[i];
            const a = this.ang[i] + this.clock * (cruise * 0.25) / R;
            const ox = T.x + Math.sin(a) * R, oz = T.z + Math.cos(a) * R;
            const oy = T.y + 40 + 70 * ((i * 0.618) % 1);
            wx = (ox - this.px[i]) * 0.8;
            wy = (oy - this.py[i]) * 0.8;
            wz = (oz - this.pz[i]) * 0.8;
          }
        }
      }
      // separation (O(n²) at 20 Hz: 100 clones = 5k pairs)
      if (this.act[i] !== A_DIVE && this.act[i] !== A_UPPER) {
        for (let j = 0; j < n; j++) {
          if (j === i || this.st[j] !== S_GO) continue;
          const dx = this.px[i] - this.px[j], dy = this.py[i] - this.py[j], dz = this.pz[i] - this.pz[j];
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 > sep2 || d2 < 1e-6) continue;
          const d = Math.sqrt(d2);
          const k = ((sep - d) / sep) * 18;
          wx += (dx / d) * k;
          wy += (dy / d) * k;
          wz += (dz / d) * k;
        }
      }
      // never into the ground (except a dive)
      if (this.act[i] !== A_DIVE && this.act[i] !== A_UPPER && flying && this.py[i] < this.floor[i] + 8 && wy < 8) wy = 8;
      this.dvx[i] = wx;
      this.dvy[i] = wy;
      this.dvz[i] = wz;
    }
  }

  /** A new target and move for hero clone i (around the army's target). */
  private pickHero(i: number): void {
    const tg = this.targets;
    const C = CLONES;
    const r = Math.random();
    let kind = -1;
    let idx = -1;
    // what's on offer
    const nb = tg.counts[T_BUILD], nc = tg.counts[T_CAR], np = tg.counts[T_PLANE], nh = tg.counts[T_PERSON], nk = tg.counts[T_CREATURE];
    if (nk && r < 0.5) kind = T_CREATURE;
    else if (np && r < 0.18) kind = T_PLANE;
    else if (nc && r < 0.42) kind = T_CAR;
    else if (nh && r < 0.5) kind = T_PERSON;
    else if (nb) kind = T_BUILD;
    else if (nc) kind = T_CAR;
    else if (nh) kind = T_PERSON;
    else if (np) kind = T_PLANE;
    if (kind >= 0) idx = tg.random(kind);
    this.tgi[i] = idx;
    this.tgk[i] = idx >= 0 ? kind : 0;
    // the aim point
    if (idx >= 0 && tg.live(this.ctx, idx, _p)) {
      if (kind === T_BUILD) {
        // a point on the facade facing the clone, at a random floor
        const hh = tg.h[idx];
        _p.y += rr(-0.4, 0.75) * hh;
        this.facade(i, _p);
      }
      this.tgx[i] = _p.x;
      this.tgy[i] = _p.y;
      this.tgz[i] = _p.z;
    } else {
      // the ground near the target
      const a = Math.random() * TAU;
      const d = Math.random() * 90;
      const x = this.target.x + Math.sin(a) * d, z = this.target.z + Math.cos(a) * d;
      this.tgx[i] = x;
      this.tgy[i] = skySurface(this.ctx, x, z);
      this.tgz[i] = z;
    }
    this.at[i] = this.clock;
    this.pickT[i] = this.clock + rr(C.pickMin, C.pickMax);
    // the move
    const m = Math.random();
    const beamFree = this.freeBeam() >= 0;
    if (kind === T_CAR && m < 0.55) this.act[i] = A_UPPER;
    else if ((kind === T_BUILD || kind === T_CREATURE) && m < 0.3) this.act[i] = A_DIVE;
    else if (kind === T_PLANE && m < 0.35) this.act[i] = A_DIVE;
    else if (kind === T_PERSON && m < 0.45) this.act[i] = A_DIVE;
    else {
      this.act[i] = A_STATION;
      this.shots[i] = Math.round(rr(C.volleyMin, C.volleyMax + 0.99));
      // a Nova Beam (≤ 2 at once): from further out and higher
      const beam = beamFree && (kind === T_BUILD || kind === T_CREATURE || kind === -1) && Math.random() < 0.22;
      this.station(i, beam ? rr(90, 150) : rr(40, 90), beam ? rr(50, 90) : rr(15, 45));
      if (beam) {
        const b = this.freeBeam();
        if (b >= 0) {
          this.beams[b].clone = i;
          this.beams[b].phase = 0;
          this.shots[i] = 255; // marks "a beam waits at the station"
        }
      }
    }
    if (this.act[i] === A_DIVE || this.act[i] === A_UPPER) this.play(i, 'flyFwd', 0.15, 1.6);
  }

  /** Guard me: the nearest threat within reach (sky planes, creatures, fast cars) → a volley or a dive. */
  private pickGuard(i: number): void {
    this.pickT[i] = this.clock + rr(CLONES.pickMin, CLONES.pickMax);
    const tg = this.targets;
    const T = this.target;
    let idx = tg.nearest(T_CREATURE, T.x, T.z, CLONES.guardReach);
    if (idx < 0) idx = tg.nearest(T_PLANE, T.x, T.z, CLONES.guardReach);
    if (idx < 0) return;
    if (!tg.live(this.ctx, idx, _p)) return;
    this.tgi[i] = idx;
    this.tgk[i] = tg.k[idx];
    this.tgx[i] = _p.x;
    this.tgy[i] = _p.y;
    this.tgz[i] = _p.z;
    this.at[i] = this.clock;
    if (Math.random() < 0.3) {
      this.act[i] = A_DIVE;
      this.play(i, 'flyFwd', 0.15, 1.6);
    } else {
      this.act[i] = A_STATION;
      this.shots[i] = Math.round(rr(CLONES.volleyMin, CLONES.volleyMax + 0.99));
      this.station(i, rr(40, 80), rr(10, 30));
    }
  }

  /** Station for a volley / beam: `out` m from the aim toward the clone, `up` m above it. */
  private station(i: number, out: number, up: number): void {
    let dx = this.px[i] - this.tgx[i], dz = this.pz[i] - this.tgz[i];
    const l = len2(dx, dz);
    if (l < 1) {
      dx = Math.sin(this.ang[i]);
      dz = Math.cos(this.ang[i]);
    } else {
      dx /= l;
      dz /= l;
    }
    const sx = this.tgx[i] + dx * out, sz = this.tgz[i] + dz * out;
    this.sx[i] = sx;
    this.sz[i] = sz;
    this.sy[i] = Math.max(this.tgy[i] + up, skySurface(this.ctx, sx, sz) + 6);
    this.at[i] = this.clock;
  }

  /** Arrived at the station: start the volley or the beam charge. */
  private arrive(i: number): void {
    if (this.shots[i] === 255) {
      const b = this.beamOf(i);
      if (b) {
        this.act[i] = A_BEAM;
        b.phase = 1;
        b.t = 0;
        this.play(i, 'charge', 0.15, 1, true);
        _ev.set(this.px[i], this.py[i] + HIP, this.pz[i]);
        this.ctx.events.emit('heroAction', { kind: 'charge', position: _ev, power: 0.6 });
        return;
      }
      this.shots[i] = 4;
    }
    this.act[i] = A_VOLLEY;
    this.at[i] = 0.15;
  }

  private endAct(i: number): void {
    const b = this.beamOf(i);
    if (b) this.endBeam(b);
    this.act[i] = A_NONE;
    this.tgi[i] = -1;
    if (this.pickT[i] < this.clock + 0.3) this.pickT[i] = this.clock + rr(0.3, 1);
  }

  /** The facade point of a building toward clone i (a ray from the clone at the aim): in place. */
  private facade(i: number, p: THREE.Vector3): void {
    const world = this.ctx.physics.world;
    if (!world) return;
    const ox = this.px[i], oy = this.py[i] + HIP, oz = this.pz[i];
    const dx = p.x - ox, dy = p.y - oy, dz = p.z - oz;
    const d = len3(dx, dy, dz);
    if (d < 1) return;
    _ray.origin.x = ox;
    _ray.origin.y = oy;
    _ray.origin.z = oz;
    _ray.dir.x = dx / d;
    _ray.dir.y = dy / d;
    _ray.dir.z = dz / d;
    try {
      const hit = world.castRay(_ray, d + 20, true, undefined, this.rayGroups);
      if (hit) p.set(ox + _ray.dir.x * hit.timeOfImpact, oy + _ray.dir.y * hit.timeOfImpact, oz + _ray.dir.z * hit.timeOfImpact);
    } catch {
      /* the centre then */
    }
  }

  private heroFrame(i: number, dt: number): void {
    const s = this.st[i];
    if (s === S_GO) {
      const fast = this.act[i] === A_DIVE || this.act[i] === A_UPPER;
      const k = 1 - Math.exp(-dt * (fast ? 4.5 : this.far ? 2.2 : 1.8));
      this.vx[i] += (this.dvx[i] - this.vx[i]) * k;
      this.vy[i] += (this.dvy[i] - this.vy[i]) * k;
      this.vz[i] += (this.dvz[i] - this.vz[i]) * k;
      // the take-off: everyone at once, a jump of speed up and toward the target
      if (this.clock >= this.takeoff && this.clock - dt < this.takeoff && this.phase === 'go') {
        this.vy[i] += 22 + Math.random() * 8;
        if (i === 0) {
          _ev.set(this.px[i], this.py[i], this.pz[i]);
          this.ctx.events.emit('heroAction', { kind: 'takeoff', position: _ev, power: 1 });
        }
      }
    } else if (s === S_TUMBLE) {
      this.t[i] += dt;
      const dr = Math.exp(-dt * 0.9);
      this.vx[i] *= dr;
      this.vz[i] *= dr;
      this.vy[i] = this.vy[i] * dr - 7 * dt;
      if (this.t[i] > 1.4) {
        this.st[i] = S_GO;
        this.act[i] = A_RECOVER;
        this.at[i] = this.clock;
        this.pickT[i] = this.clock + 0.8;
      }
    } else if (s === S_SALUTE || s === S_FIN) {
      // moved by the finale / dismiss
      this.pose(i, dt);
      this.trailHead(i);
      return;
    }
    this.px[i] += this.vx[i] * dt;
    this.py[i] += this.vy[i] * dt;
    this.pz[i] += this.vz[i] * dt;
    const fl = this.floor[i];
    const a = this.act[i];
    if (this.py[i] < fl) {
      if (a === A_DIVE || a === A_UPPER) {
        // dived into the ground short of the aim: the hit lands here
        this.tgx[i] = this.px[i];
        this.tgy[i] = fl + HIP;
        this.tgz[i] = this.pz[i];
        this.tgi[i] = -1;
        if (this.tgk[i] === T_CAR || this.tgk[i] === T_PLANE) this.tgk[i] = 0;
      }
      this.py[i] = fl;
      if (this.vy[i] < 0) this.vy[i] = 0;
    }
    if (s === S_GO) {
      if (a === A_RECOVER && this.clock - this.at[i] > 0.9) this.act[i] = A_NONE;
      else if (a === A_PASS && this.clock - this.at[i] > 0.75) {
        this.act[i] = A_RECOVER;
        this.at[i] = this.clock;
      } else if (a === A_VOLLEY) this.volley(i, dt);
      else if (a === A_DIVE || a === A_UPPER) this.diveCheck(i);
    }
    this.pose(i, dt);
    this.trailHead(i);
    // clip by speed / action (the mirror wave holds its clip)
    if (this.clock < this.mirHold[i]) return;
    if (s === S_TUMBLE) this.play(i, 'flail', 0.12);
    else if (a === A_VOLLEY) {
      /* jabs set per shot */
    } else if (a === A_BEAM) {
      /* charge / fireBeam set by the beam */
    } else if (a === A_PASS) this.play(i, 'hammer', 0.1);
    else if (a === A_RECOVER && this.clock - this.at[i] < 0.5) this.play(i, 'uppercut', 0.08);
    else if (this.clock < this.takeoff) this.play(i, this.clock - this.t[i] < 1 ? 'powerUp' : 'hover', 0.3);
    else {
      const sp = len3(this.vx[i], this.vy[i], this.vz[i]);
      if (sp > 16) this.play(i, 'flyFwd', 0.32, Math.min(2.4, 0.8 + sp / 200));
      else this.play(i, 'hover', 0.25);
    }
  }

  /** Volley: one ki blast per gate token, alternating palms, facing the aim. */
  private volley(i: number, dt: number): void {
    this.at[i] -= dt;
    if (this.at[i] > 0) return;
    const live = this.tgi[i] >= 0 && this.targets.live(this.ctx, this.tgi[i], _p);
    if (live) {
      if (this.tgk[i] === T_PLANE) {
        // lead the plane
        const pl = skyPlaneById(this.ctx, this.targets.ref[this.tgi[i]]);
        if (pl) {
          const d = len3(_p.x - this.px[i], _p.y - this.py[i], _p.z - this.pz[i]);
          _p.addScaledVector(pl.vel, d / 220);
        }
      } else if (this.tgk[i] === T_BUILD) _p.set(this.tgx[i] + rr(-3, 3), this.tgy[i] + rr(-3, 3), this.tgz[i] + rr(-3, 3));
    } else _p.set(this.tgx[i] + rr(-4, 4), this.tgy[i], this.tgz[i] + rr(-4, 4));
    if (!this.gate.take()) {
      this.at[i] = 0.05;
      return;
    }
    this.hand[i] ^= 1;
    const left = this.hand[i] === 1;
    const y = this.yaw[i];
    const sgn = left ? 1 : -1;
    _a.set(this.px[i] + Math.sin(y) * 0.6 + Math.cos(y) * 0.3 * sgn, this.py[i] + HIP + 0.45, this.pz[i] + Math.cos(y) * 0.6 - Math.sin(y) * 0.3 * sgn);
    const pool = this.ctx.features.heroBeams as unknown as BlastPool | undefined;
    let ok = false;
    try {
      ok = !!pool?.fireFrom?.(_a, _p, this.col);
    } catch (err) {
      reportError('[clones] blast failed', err);
    }
    if (!ok) {
      // no H02 pool: the hit lands at once (a small burst at the aim)
      this.burst(_p, 4, 13, 'clones.blast', 'explosion');
    }
    this.play(i, left ? 'jabL' : 'jabR', 0.05, 1.25, true);
    if ((i & 3) === 0) {
      _ev.copy(_a);
      this.ctx.events.emit('heroAction', { kind: 'blast', position: _ev, power: 0.35 });
    }
    this.at[i] = rr(0.14, 0.26);
    if (--this.shots[i] <= 0) this.endAct(i);
  }

  /** A dive / uppercut reaching its target: the hit. */
  private diveCheck(i: number): void {
    const ax = this.tgx[i], ay = this.tgy[i], az = this.tgz[i];
    const x = this.px[i], y = this.py[i] + HIP, z = this.pz[i];
    const d = len3(ax - x, ay - y, az - z);
    const v = len3(this.vx[i], this.vy[i], this.vz[i]);
    if (d > CLONES.punchR + v * 0.034) return;
    const ctx = this.ctx;
    _p.set(ax, ay, az);
    _d.set(this.vx[i], this.vy[i], this.vz[i]).normalize();
    const k = this.tgk[i];
    const eff = ctx.hero?.effectScale?.() ?? 1;
    if (this.act[i] === A_UPPER && k === T_CAR) {
      // the uppercut: the car goes up
      const hd = this.tgi[i] >= 0 ? this.targets.hs[this.tgi[i]] : null;
      const b = hd?.spec.pushBody;
      if (b) {
        try {
          const lv = b.linvel(_lv);
          b.setLinvel({ x: lv.x * 0.3 + _d.x * 4, y: CLONES.uppercut * Math.sqrt(eff), z: lv.z * 0.3 + _d.z * 4 }, true);
          b.setAngvel({ x: rr(-3, 3), y: rr(-2, 2), z: rr(-3, 3) }, true);
        } catch {
          /* gone */
        }
      }
      this.burst(_p, 2.5, 10 * eff, 'clones.uppercut', 'impact', hd ?? undefined);
      this.stats.uppercuts++;
      this.stats.carsHit++;
      this.play(i, 'uppercut', 0.04, 1.25, true);
      this.vy[i] = 30;
      this.vx[i] *= 0.2;
      this.vz[i] *= 0.2;
      this.act[i] = A_RECOVER;
      this.at[i] = this.clock;
    } else if (k === T_PLANE) {
      const pl = this.tgi[i] >= 0 ? skyPlaneById(ctx, this.targets.ref[this.tgi[i]]) : null;
      if (pl && !pl.gone) {
        try {
          breakAt(ctx, { tracked: pl.tracked, sky: pl }, _p, nearestPart(pl.visual, _p), 6, 4e6);
        } catch (err) {
          reportError('[clones] plane punch failed', err);
        }
      }
      this.burst(_p, 4, 20, 'clones.punch', 'impact');
      this.act[i] = A_PASS;
      this.at[i] = this.clock;
    } else {
      // the dive punch: a hole where it lands; buildings are punched THROUGH (the pass carries on inside)
      this.burst(_p, CLONES.punchR * eff, CLONES.punchImpulse * eff, 'clones.punch', 'impact');
      if (k === T_PERSON || k === 0) {
        try {
          ctx.npcs.ragdollBlast?.(_p, 7, 16);
          ctx.ragdolls?.impulseAt(_p, 8, 16, 0.6);
          this.stats.peopleHit++;
        } catch {
          /* no people */
        }
        this.vy[i] = 26;
        this.act[i] = A_RECOVER;
      } else this.act[i] = A_PASS;
      this.at[i] = this.clock;
      this.play(i, 'hammer', 0.04, 1.3, true);
    }
    this.stats.punches++;
    _ev.copy(_p);
    ctx.events.emit('heroAction', { kind: 'smash', position: _ev, power: 0.7 });
  }

  /** A burst at p: D01 hit (+ the legacy event), an impact fireball, people and bodies thrown. Clones ignore it. */
  private burst(p: THREE.Vector3, r: number, impulse: number, source: string, kind: 'impact' | 'explosion', target?: DestructibleHandle): void {
    const ctx = this.ctx;
    this.muting = true;
    try {
      ctx.damage?.apply({ position: p, radius: r, impulse, kind, source, dir: _d, legacyEvent: true, target });
      ctx.fx.explosionEx?.({ position: p, radius: Math.max(2.5, r * 1.1), kind: 'impact', light: Math.random() < 0.3 });
      this.push.radial(p, r + 2, 9, 5, 4, 6);
    } catch (err) {
      reportError('[clones] hit failed', err);
    } finally {
      this.muting = false;
    }
  }

  // ─────────────────────────────── beams ───────────────────────────────
  private freeBeam(): number {
    const q = this.ctx.quality;
    const cap = Math.min(this.beams.length, q.isMobile || q.level === 'low' ? CLONES.beamsLow : CLONES.beams);
    for (let b = 0; b < cap; b++) if (this.beams[b].clone < 0) return b;
    return -1;
  }

  private beamOf(i: number): BeamSlot | null {
    for (const b of this.beams) if (b.clone === i) return b;
    return null;
  }

  private endBeam(b: BeamSlot): void {
    const i = b.clone;
    b.clone = -1;
    b.phase = 0;
    b.mesh.hide();
    if (i >= 0 && this.act[i] === A_BEAM) {
      this.act[i] = A_RECOVER;
      this.at[i] = this.clock;
      _ev.copy(b.o).addScaledVector(b.d, b.len);
      this.ctx.events.emit('heroAction', { kind: 'beamEnd', position: _ev, power: 0.7 });
    }
  }

  private beamFrame(dt: number): void {
    const ctx = this.ctx;
    const C = CLONES;
    for (const b of this.beams) {
      const i = b.clone;
      if (i < 0) {
        b.mesh.hide();
        continue;
      }
      if (this.st[i] !== S_GO || (this.act[i] !== A_BEAM && this.act[i] !== A_STATION)) {
        this.endBeam(b);
        continue;
      }
      if (this.act[i] !== A_BEAM) continue;
      b.t += dt;
      const y = this.yaw[i];
      b.o.set(this.px[i] + Math.sin(y) * 0.7, this.py[i] + HIP + 0.3, this.pz[i] + Math.cos(y) * 0.7);
      if (b.phase === 1) {
        // charging: a ball of light between the palms
        const k = kitOf(ctx);
        if (k && Math.random() < 0.5) {
          const s = k.s;
          s.reset();
          s.x = b.o.x;
          s.y = b.o.y;
          s.z = b.o.z;
          s.life = 0.12;
          s.size0 = 0.8 + 2.2 * (b.t / C.beamCharge);
          s.size1 = s.size0 * 0.7;
          s.cell = CELL_GLOW;
          s.ramp = RAMP_SPARK;
          s.heat = 1.6;
          s.tint(this.col[0], this.col[1], this.col[2], 1);
          k.glow.emit(s, k.time);
        }
        if (b.t >= C.beamCharge) {
          b.phase = 2;
          b.t = 0;
          b.tick = 0;
          b.bite = 0;
          b.sweep = (Math.random() < 0.5 ? -1 : 1) * rr(0.12, 0.25);
          this.play(i, 'fireBeam', 0.06, 1, true);
          this.stats.beams++;
          _ev.copy(b.o);
          ctx.events.emit('heroAction', { kind: 'beam', position: _ev, power: 0.8 });
        }
        continue;
      }
      // firing: sweep across the aim, carve with D01 capsules every 0.1 s
      const u = b.t / C.beamFire;
      if (u >= 1) {
        this.endBeam(b);
        continue;
      }
      const sweepA = b.sweep * (u * 2 - 1);
      const ax = this.tgx[i] - b.o.x, az = this.tgz[i] - b.o.z;
      const cs = Math.cos(sweepA), sn = Math.sin(sweepA);
      _d.set(ax * cs + az * sn, this.tgy[i] - b.o.y, -ax * sn + az * cs).normalize();
      b.d.copy(_d);
      this.yaw[i] = Math.atan2(_d.x, _d.z);
      b.len = this.beamLength(b.o, b.d, 900);
      const fade = Math.min(1, b.t / 0.12) * Math.min(1, (1 - u) / 0.15);
      b.mesh.set(b.o, b.d, b.len, C.beamR, fade, this.col, false, true, 1);
      b.tick -= dt;
      if (b.tick <= 0) {
        b.tick = 0.1;
        this.muting = true;
        try {
          ctx.damage?.apply({ position: b.o, dir: b.d, length: b.len, radius: C.beamR * 1.4, impulse: 14, kind: 'beam', damage: C.beamDamage, source: 'clones.beam' });
          ctx.npcs.ragdollBeam?.(b.o.x, b.o.y, b.o.z, b.o.x + b.d.x * b.len, b.o.y + b.d.y * b.len, b.o.z + b.d.z * b.len, C.beamR * 2, 35, 6);
          this.push.along(b.o, b.d, b.len, C.beamR * 2, 8, 5, 3, 20, 10);
        } catch (err) {
          reportError('[clones] beam tick failed', err);
        } finally {
          this.muting = false;
        }
      }
      b.bite -= dt;
      if (b.bite <= 0) {
        b.bite = 0.25;
        _p.copy(b.o).addScaledVector(b.d, b.len);
        this.muting = true;
        try {
          ctx.fx.explosionEx?.({ position: _p, radius: 6, kind: 'impact', light: true });
          ctx.damage?.apply({ position: _p, radius: 6, impulse: 18, kind: 'explosion', source: 'clones.beam', legacyEvent: true });
        } catch (err) {
          reportError('[clones] beam bite failed', err);
        } finally {
          this.muting = false;
        }
      }
    }
  }

  /** Where a beam from o along d stops: colliders, then the ground. */
  private beamLength(o: THREE.Vector3, d: THREE.Vector3, max: number): number {
    let best = max;
    const world = this.ctx.physics.world;
    if (world) {
      _ray.origin.x = o.x;
      _ray.origin.y = o.y;
      _ray.origin.z = o.z;
      _ray.dir.x = d.x;
      _ray.dir.y = d.y;
      _ray.dir.z = d.z;
      try {
        const hit = world.castRay(_ray, max, true, undefined, this.rayGroups);
        if (hit) best = hit.timeOfImpact;
      } catch {
        /* the ground */
      }
    }
    if (d.y < 0) {
      for (let s = 10; s < best; s += 15) {
        if (o.y + d.y * s <= skySurface(this.ctx, o.x + d.x * s, o.z + d.z * s)) {
          best = s;
          break;
        }
      }
    }
    return Math.max(1, best);
  }

  // ─────────────────────────────── character clones ───────────────────────────────
  private tickMe(): void {
    const n = this.n;
    const T = this.target;
    const C = CLONES;
    const go = this.clock >= this.takeoff && (this.phase === 'go' || this.phase === 'pile');
    const runV = this.phase === 'pile' ? C.run * 1.45 : C.run;
    const sep = 1.5;
    const probeK = this.tickN % 3;
    for (let i = 0; i < n; i++) {
      if (this.st[i] !== S_GO) continue;
      this.floor[i] = skySurface(this.ctx, this.px[i], this.pz[i]);
      if (!go) {
        this.dvx[i] = this.dvz[i] = 0;
        continue;
      }
      let ax: number, az: number;
      if (this.behaviour === 'guard' && this.phase === 'go') {
        const R = C.guardMin + (C.guardMax - C.guardMin) * this.ord[i];
        const a = this.ang[i] + this.clock * (runV / R);
        ax = T.x + Math.sin(a) * R;
        az = T.z + Math.cos(a) * R;
      } else {
        // a personal target near the army's (a car, a person), else the target with a little scatter
        if (this.phase === 'go' && (this.tgi[i] < 0 || this.clock >= this.pickT[i])) this.pickMe(i);
        if (this.tgi[i] >= 0 && this.targets.live(this.ctx, this.tgi[i], _p)) {
          ax = _p.x;
          az = _p.z;
        } else {
          const sc = this.phase === 'pile' ? 0 : 4 + 10 * this.ord[i];
          ax = T.x + Math.sin(this.ang[i] * 3) * sc;
          az = T.z + Math.cos(this.ang[i] * 3) * sc;
        }
      }
      const dx = ax - this.px[i], dz = az - this.pz[i];
      const d = len2(dx, dz);
      let wx = 0, wz = 0;
      if (d > 0.5) {
        const sp = Math.min(runV, d * 2 + 1);
        wx = (dx / d) * sp;
        wz = (dz / d) * sp;
      }
      for (let j = 0; j < n; j++) {
        if (j === i || this.st[j] !== S_GO) continue;
        const ex = this.px[i] - this.px[j], ez = this.pz[i] - this.pz[j];
        const e2 = ex * ex + ez * ez;
        if (e2 > sep * sep || e2 < 1e-6) continue;
        const e = Math.sqrt(e2);
        const k = ((sep - e) / sep) * 6;
        wx += (ex / e) * k;
        wz += (ez / e) * k;
      }
      this.dvx[i] = wx;
      this.dvz[i] = wz;
      // the pile: leap in at the centre
      if (this.phase === 'pile' && len2(T.x - this.px[i], T.z - this.pz[i]) < 5) {
        this.leap(i);
        continue;
      }
      // probes (a third of the clones per tick): people to dive at, cars to jump on, walls to run into
      if (i % 3 === probeK && this.phase === 'go') this.probe(i);
    }
  }

  private pickMe(i: number): void {
    this.pickT[i] = this.clock + rr(3, 5);
    const tg = this.targets;
    const x = this.px[i], z = this.pz[i];
    const r = Math.random();
    let idx = -1;
    if (r < 0.6) idx = tg.nearest(T_CAR, x, z, 90);
    if (idx < 0) idx = tg.nearest(T_PERSON, x, z, 90);
    if (idx < 0 && r >= 0.6) idx = tg.nearest(T_CAR, x, z, 90);
    // spread the horde: some go for a random car rather than the nearest
    if (idx >= 0 && Math.random() < 0.35) {
      const k = tg.random(tg.k[idx]);
      if (k >= 0) idx = k;
    }
    this.tgi[i] = idx;
  }

  /** One look ahead for clone i: a person within reach (dive), a car / wall in the way (jump / crash into it). */
  private probe(i: number): void {
    const ctx = this.ctx;
    const vx = this.vx[i], vz = this.vz[i];
    const sp = len2(vx, vz);
    if (sp < 2) return;
    const fx = vx / sp, fz = vz / sp;
    const x = this.px[i], y = this.py[i], z = this.pz[i];
    // people
    const near = ctx.npcs.nearestPerson;
    if (near) {
      try {
        const d = near.call(ctx.npcs, x, y, z, 3.2, fx, fz, 0.3, _p);
        if (d >= 0) {
          ctx.npcs.ragdollHit?.(_p.x, _p.y + 1, _p.z, 1.4, fx * 9, 3.5, fz * 9);
          this.stats.peopleHit++;
          this.knock(i, fx * 7, 3.2, fz * 7, 'dive');
          return;
        }
      } catch {
        /* no people */
      }
    }
    // cars / walls: a short ray at knee height
    const world = ctx.physics.world;
    if (!world) return;
    _ray.origin.x = x;
    _ray.origin.y = y + 0.6;
    _ray.origin.z = z;
    _ray.dir.x = fx;
    _ray.dir.y = 0;
    _ray.dir.z = fz;
    let hit: RAPIER_T.RayColliderIntersection | null = null;
    try {
      hit = world.castRayAndGetNormal(_ray, 1.2 + sp * 0.1, true, undefined, this.rayGroups);
    } catch {
      hit = null;
    }
    if (!hit) return;
    const tag = ctx.physics.tagOf(hit.collider.handle);
    const kind = tag?.kind;
    if (kind === 'ground' || kind === 'road' || kind === 'water') return;
    const body = hit.collider.parent();
    _p.set(x + fx * hit.timeOfImpact, y + 0.6, z + fz * hit.timeOfImpact);
    if (body && !body.isFixed()) {
      // a car (or anything that moves): jump at it and bounce off / over the top
      this.muting = true;
      try {
        ctx.damage?.apply({ position: _p, radius: 1.2, impulse: 5, kind: 'impact', source: 'clones.charge', collider: hit.collider.handle });
        if (body.isDynamic()) body.applyImpulseAtPoint({ x: fx * 600, y: 150, z: fz * 600 }, { x: _p.x, y: _p.y, z: _p.z }, true);
      } catch {
        /* gone */
      } finally {
        this.muting = false;
      }
      this.stats.carsHit++;
      this.knock(i, fx * rr(4, 7), rr(5.5, 8), fz * rr(4, 7), 'jump');
    } else if (sp > CLONES.knockSpeed) {
      // a wall at full tilt: splat
      this.knock(i, fx * sp * 0.8, 2, fz * sp * 0.8, 'run');
    } else {
      // too slow: sidestep
      this.vx[i] = -fz * 3;
      this.vz[i] = fx * 3;
    }
  }

  /** Throw character clone i (C03 when it has room; a canned fall otherwise). */
  private knock(i: number, vx: number, vy: number, vz: number, from: ClipName, stay = false): void {
    const ctx = this.ctx;
    const hd = this.handles[i];
    if (!hd) return;
    this.knocks[i]++;
    const last = stay || this.knocks[i] > CLONES.maxKnocks;
    this.stay[i] = last ? 1 : 0;
    const rag = ctx.ragdolls;
    this.trails?.stop(i);
    if (rag && this.look && rag.stats.active < rag.stats.cap - CLONES.ragSpare) {
      const g = ++this.gen[i];
      let id = -1;
      try {
        id = rag.launch({
          look: this.look,
          from: { matrix: hd.matrix, clip: from, t: 0 },
          velocity: { x: vx, y: vy, z: vz },
          spin: { x: rr(-2, 2), y: rr(-1, 1), z: rr(-2, 2) },
          owner: {
            kind: 'none',
            lieTime: last ? Infinity : rr(1.2, 2.6),
            onReturn: (r) => this.returned(i, g, r),
            onLost: () => this.lost(i, g),
          },
          source: 'other',
          conscious: true,
        });
      } catch {
        id = -1;
      }
      if (id >= 0) {
        hd.visible = false;
        this.st[i] = S_RAG;
        this.rag[i] = id;
        this.stats.ragdolls++;
        return;
      }
    }
    // canned: fall the way it was pushed, lie, get up
    const hs = len2(vx, vz);
    this.st[i] = S_FALL;
    this.t[i] = 0;
    this.vx[i] = vx * 0.5;
    this.vz[i] = vz * 0.5;
    this.vy[i] = 0;
    if (hs > 0.1) this.yaw[i] = Math.atan2(vx, vz);
    this.play(i, 'dive', 0.05, 1, true);
    this.stats.ragdolls++;
  }

  /** The pile finale: leap toward the centre and stay down. */
  private leap(i: number): void {
    const T = this.target;
    const dx = T.x - this.px[i], dz = T.z - this.pz[i];
    const d = len2(dx, dz) || 1;
    if (this.pileSlow < 0) {
      this.pileSlow = 4;
      this.ctx.game.holdTimeScale('clones', 0.3);
      this.ctx.director?.cut?.(T, { radius: 25, seconds: 6, kind: 'orbit' });
    }
    this.knock(i, (dx / d) * 4, rr(6, 9), (dz / d) * 4, 'jump', true);
    if (this.st[i] === S_FALL) {
      // canned pile: lie a little higher the more are already there
      this.py[i] += rr(0, 2.2);
    }
  }

  private returned(i: number, g: number, r: RagdollReturn): void {
    if (this.gen[i] !== g || this.st[i] !== S_RAG) return;
    const hd = this.handles[i];
    this.rag[i] = -1;
    if (!hd) return;
    this.px[i] = r.x;
    this.py[i] = r.y;
    this.pz[i] = r.z;
    this.yaw[i] = r.yaw;
    this.vx[i] = this.vy[i] = this.vz[i] = 0;
    hd.visible = true;
    if (r.standing) {
      this.st[i] = S_GO;
      hd.setPose(r.x, r.y, r.z, r.yaw);
      return;
    }
    hd.setPose(r.x, r.y, r.z, r.yaw);
    this.play(i, r.front ? 'getUpFront' : 'getUpBack', 0.02, 1, true);
    this.st[i] = S_GETUP;
    this.t[i] = 0;
  }

  private lost(i: number, g: number): void {
    if (this.gen[i] !== g) return;
    this.rag[i] = -1;
    this.st[i] = S_OUT;
    const hd = this.handles[i];
    if (hd) hd.visible = false;
  }

  private meFrame(i: number, dt: number): void {
    const s = this.st[i];
    if (s === S_RAG) return;
    this.pose(i, dt);
    if (s === S_GO) {
      const k = 1 - Math.exp(-dt * 5);
      this.vx[i] += (this.dvx[i] - this.vx[i]) * k;
      this.vz[i] += (this.dvz[i] - this.vz[i]) * k;
      this.px[i] += this.vx[i] * dt;
      this.pz[i] += this.vz[i] * dt;
      this.py[i] += (this.floor[i] - this.py[i]) * Math.min(1, dt * 12);
      const sp = len2(this.vx[i], this.vz[i]);
      if (sp > 0.6) this.yaw[i] = turn(this.yaw[i], Math.atan2(this.vx[i], this.vz[i]), dt * 10);
      else if (this.clock < this.takeoff) this.yaw[i] = turn(this.yaw[i], Math.atan2(this.target.x - this.px[i], this.target.z - this.pz[i]), dt * 4);
      if (this.clock >= this.mirHold[i]) {
        if (sp > 1.5) this.play(i, 'run', 0.2, Math.min(2.2, Math.max(0.9, sp / 6)));
        else if (this.clock < this.takeoff) this.play(i, 'armsCrossed', 0.3);
        else this.play(i, 'idle', 0.3);
      }
    } else if (s === S_FALL) {
      const dr = Math.exp(-dt * 2.5);
      this.vx[i] *= dr;
      this.vz[i] *= dr;
      this.px[i] += this.vx[i] * dt;
      this.pz[i] += this.vz[i] * dt;
      this.t[i] += dt;
      if (this.t[i] > 0.95) {
        this.st[i] = S_LIE;
        this.t[i] = 0;
        this.play(i, 'lieFront', 0.15);
      }
    } else if (s === S_LIE) {
      this.t[i] += dt;
      if (!this.stay[i] && this.phase !== 'dismiss' && this.t[i] > 1.6 + this.ord[i]) {
        this.st[i] = S_GETUP;
        this.t[i] = 0;
        this.play(i, 'getUpFront', 0.05, 1, true);
      }
    } else if (s === S_GETUP) {
      this.t[i] += dt;
      const hd = this.handles[i];
      if (this.t[i] > 2.1 || hd?.clipDone) {
        this.st[i] = S_GO;
        this.pickT[i] = this.clock;
      }
    }
    if (s === S_GO || s === S_FALL || s === S_LIE || s === S_GETUP || s === S_SALUTE) this.handles[i]?.setPose(this.px[i], this.py[i], this.pz[i], this.yaw[i]);
  }

  // ─────────────────────────────── blasts hit clones ───────────────────────────────
  onBlast(pos: THREE.Vector3, radius: number): void {
    if (this.muting || (this.phase !== 'go' && this.phase !== 'pile')) return;
    const R = Math.max(7, radius * 1.5);
    const R2 = R * R;
    let n = 0;
    for (let i = 0; i < this.n && n < 16; i++) {
      if (this.st[i] !== S_GO) continue;
      const dx = this.px[i] - pos.x, dy = this.py[i] + HIP - pos.y, dz = this.pz[i] - pos.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > R2) continue;
      const d = Math.sqrt(d2) || 1;
      const s = 1 - d / R;
      n++;
      if (this.kind === 'hero') {
        this.st[i] = S_TUMBLE;
        this.t[i] = 0;
        const b = this.beamOf(i);
        if (b) this.endBeam(b);
        this.act[i] = A_NONE;
        this.vx[i] += (dx / d) * (10 + 28 * s);
        this.vy[i] += (dy / d) * (10 + 28 * s) + 6;
        this.vz[i] += (dz / d) * (10 + 28 * s);
      } else this.knock(i, (dx / d) * (5 + 12 * s), 4 + 8 * s, (dz / d) * (5 + 12 * s), 'run');
    }
  }

  // ─────────────────────────────── mirror ───────────────────────────────
  private mirror(): void {
    const hero = this.ctx.hero;
    if (!hero?.active || this.clock > this.mirrorUntil) return;
    const c = hero.character?.clip ?? '';
    if (c !== this.lastHeroClip && MIRROR.has(c) && CI[c] !== undefined) this.mirrorWave(CI[c], false);
    this.lastHeroClip = c;
    const f = hero.state.form;
    if (f !== this.lastForm) {
      this.lastForm = f;
      if (this.kind === 'hero') {
        this.col = KI_COL[f] ?? KI_COL.base;
        this.trails?.setColor(this.col);
        this.flags = f !== 'base' ? KI_HAIR_BIT : 0;
        this.mirrorWave(CI.powerUp, true);
      }
    }
  }

  private mirrorWave(clip: number, form: boolean): void {
    for (let i = 0; i < this.n; i++) {
      this.mirT[i] = this.clock + 0.08 + this.ord[i] * 0.9;
      this.mirC[i] = clip;
      this.mirForm[i] = form ? 1 : 0;
    }
  }

  // ─────────────────────────────── shared per-clone pose ───────────────────────────────
  private pose(i: number, dt: number): void {
    const hd = this.handles[i];
    if (!hd) return;
    // the mirror wave reaches this clone
    if (this.mirT[i] >= 0 && this.clock >= this.mirT[i]) {
      this.mirT[i] = -1;
      if (this.st[i] === S_GO) {
        this.play(i, CLIPS[this.mirC[i]], 0.06, 1, true);
        this.mirHold[i] = this.clock + 1.1;
      }
      if (this.mirForm[i]) hd.setFlagBits?.(this.flags);
    }
    if (this.kind === 'me') return;
    const vx = this.vx[i], vy = this.vy[i], vz = this.vz[i];
    const sp = len3(vx, vy, vz);
    const a = this.act[i];
    let want = this.yaw[i];
    if (a === A_VOLLEY || a === A_BEAM) want = Math.atan2(this.tgx[i] - this.px[i], this.tgz[i] - this.pz[i]);
    else if (this.st[i] === S_SALUTE) want = this.yaw[i];
    else if (sp > 4 && this.st[i] !== S_TUMBLE) want = Math.atan2(vx, vz);
    else if (this.clock < this.takeoff) want = Math.atan2(this.target.x - this.px[i], this.target.z - this.pz[i]);
    const prev = this.yaw[i];
    if (dt > 0) this.yaw[i] = turn(prev, want, dt * 7);
    const flyK = smooth((sp - 12) / 14);
    const climbW = sp > 1 && this.st[i] !== S_TUMBLE ? Math.asin(Math.max(-1, Math.min(1, vy / sp))) * flyK : this.st[i] === S_TUMBLE ? this.climb[i] + dt * 6 : 0;
    const kk = 1 - Math.exp(-dt * 6);
    this.climb[i] += (climbW - this.climb[i]) * kk;
    let dh = this.yaw[i] - prev;
    if (dh > Math.PI) dh -= TAU;
    if (dh < -Math.PI) dh += TAU;
    const rollW = dt > 0 ? Math.max(-0.9, Math.min(0.9, (-dh / dt) * 0.35 * (0.3 + flyK))) : 0;
    this.roll[i] += (rollW - this.roll[i]) * (1 - Math.exp(-dt * 5));
    const lean = Math.min(1, len2(vx, vz) / 30) * 0.42 * (1 - flyK);
    _e.set(-this.climb[i] + lean, this.yaw[i], this.roll[i], 'YXZ');
    _q.setFromEuler(_e);
    _p.set(this.px[i], this.py[i] + HIP, this.pz[i]);
    _m.compose(_p, _q, _one);
    _t.makeTranslation(0, -HIP, 0);
    _m.multiply(_t);
    hd.setMatrix(_m);
  }

  private trailHead(i: number): void {
    const sp = len3(this.vx[i], this.vy[i], this.vz[i]);
    this.trails?.head(i, this.px[i], this.py[i] + HIP, this.pz[i], Math.min(1, sp / 40));
  }

  private play(i: number, name: ClipName, fade = 0.2, rate = 1, restart = false): void {
    const c = CI[name];
    const hd = this.handles[i];
    if (!hd) return;
    if (c === this.clip[i] && !restart) return;
    this.clip[i] = c;
    hd.play(name, fade, rate, restart);
  }

  // ─────────────────────────────── finale ───────────────────────────────
  finale(): string {
    if (this.phase === 'off') return 'error: no clones (spawn some first: clones 60 hero)';
    if (this.phase === 'finale' || this.phase === 'pile') return `the ${this.phase} is on already`;
    if (this.phase === 'dismiss') return 'error: they are leaving';
    const n = this.count;
    if (this.kind === 'me') {
      this.phase = 'pile';
      this.behaviour = 'attack';
      for (let i = 0; i < this.n; i++) {
        this.tgi[i] = -1;
        if (this.st[i] === S_WAIT) this.blinkIn(i);
      }
      this.takeoff = Math.min(this.takeoff, this.clock);
      this.version++;
      return `${n} clones sprint for the pile at ${this.targetName || 'the target'}`;
    }
    this.phase = 'finale';
    this.finT = 0;
    this.finStage = 0;
    this.finR = Math.min(CLONES.orbMax, CLONES.orbK * (n + 50));
    this.finC.copy(this.target);
    this.finC.y = skySurface(this.ctx, this.target.x, this.target.z) + CLONES.finaleUp;
    for (const b of this.beams) this.endBeam(b);
    for (let i = 0; i < this.n; i++) {
      if (this.st[i] === S_WAIT) this.blinkIn(i);
      const s = this.st[i];
      if (s === S_GO || s === S_TUMBLE) {
        this.st[i] = S_FIN;
        this.act[i] = A_NONE;
      }
    }
    this.version++;
    this.ctx.director?.cut?.(this.finC, { radius: this.finR * 2.2, seconds: 9, kind: 'wide' });
    return `${n} clones fly 300 m above ${this.targetName || 'the target'}: the Army Orb (${Math.round(this.finR)} m)`;
  }

  private finaleFrame(dt: number): void {
    const C = CLONES;
    const G0 = this.finC;
    this.finT += dt;
    if (this.finStage === 0) {
      // gather: everyone into a wide ring round the point, fast
      let ready = 0, total = 0;
      for (let i = 0; i < this.n; i++) {
        if (this.st[i] !== S_FIN) continue;
        total++;
        const R = this.finR * 0.6 + 30 + 40 * this.ord[i];
        const a = this.ang[i] + this.finT * 0.6;
        const ox = G0.x + Math.sin(a) * R, oz = G0.z + Math.cos(a) * R, oy = G0.y + (this.ord[i] - 0.5) * 60;
        const dx = ox - this.px[i], dy = oy - this.py[i], dz = oz - this.pz[i];
        const d = len3(dx, dy, dz);
        const sp = Math.min(C.dive * 1.4, d * 1.5 + 5);
        const k = 1 - Math.exp(-dt * 3);
        if (d > 0.01) {
          this.vx[i] += ((dx / d) * sp - this.vx[i]) * k;
          this.vy[i] += ((dy / d) * sp - this.vy[i]) * k;
          this.vz[i] += ((dz / d) * sp - this.vz[i]) * k;
        }
        this.px[i] += this.vx[i] * dt;
        this.py[i] += this.vy[i] * dt;
        this.pz[i] += this.vz[i] * dt;
        if (d < 40) ready++;
        this.play(i, len3(this.vx[i], this.vy[i], this.vz[i]) > 16 ? 'flyFwd' : 'raiseOrb', 0.3);
      }
      if (total === 0 || ready >= total * 0.85 || this.finT > 8) {
        this.finStage = 1;
        this.finT = 0;
        for (let i = 0; i < this.n; i++) {
          if (this.st[i] !== S_FIN) continue;
          const o = i * 4;
          this.fin[o] = len2(this.px[i] - G0.x, this.pz[i] - G0.z);
          this.fin[o + 1] = this.py[i];
          this.fin[o + 2] = Math.atan2(this.px[i] - G0.x, this.pz[i] - G0.z);
          this.fin[o + 3] = 0;
          this.play(i, 'raiseOrb', 0.3);
        }
        _ev.copy(G0);
        this.ctx.events.emit('heroAction', { kind: 'charge', position: _ev, power: 1 });
      }
      return;
    }
    if (this.finStage === 1) {
      // the spiral: radius → 0, spin ↑, the orb grows; each clone vanishes into it
      const u = Math.min(1, this.finT / Math.max(0.5, C.finaleSpiral));
      const e = smooth(u);
      const orbR = Math.max(2, this.finR * e);
      const hook = this.ctx.features.heroOrb as unknown as OrbHook | undefined;
      try {
        hook?.extHold?.(G0, orbR);
      } catch (err) {
        reportError('[clones] orb hold failed', err);
      }
      const w = 0.8 + 5 * e * e;
      for (let i = 0; i < this.n; i++) {
        if (this.st[i] !== S_FIN) continue;
        const o = i * 4;
        this.fin[o + 2] += w * dt;
        const r = this.fin[o] * (1 - e);
        const th = this.fin[o + 2];
        const nx = G0.x + Math.sin(th) * r, nz = G0.z + Math.cos(th) * r;
        const ny = G0.y + (this.fin[o + 1] - G0.y) * (1 - e);
        if (dt > 0) {
          this.vx[i] = (nx - this.px[i]) / dt;
          this.vy[i] = (ny - this.py[i]) / dt;
          this.vz[i] = (nz - this.pz[i]) / dt;
        }
        this.px[i] = nx;
        this.py[i] = ny;
        this.pz[i] = nz;
        if (r < orbR * 0.92 || u >= 1) this.absorb(i);
        else this.play(i, 'flyFwd', 0.3, 2);
      }
      if (u >= 1) {
        this.finStage = 2;
        this.finT = 0;
        let ok = false;
        try {
          ok = !!hook?.extLaunch?.(G0, this.finR, DOWN);
        } catch (err) {
          reportError('[clones] orb launch failed', err);
        }
        if (!ok) {
          // no H07: the light falls as a plain huge blast at the target
          _p.copy(this.target);
          this.muting = true;
          try {
            this.ctx.damage?.apply({ position: _p, radius: this.finR * 1.5, impulse: 60, kind: 'explosion', source: 'clones.orb', legacyEvent: true });
            this.ctx.fx.explosionEx?.({ position: _p, radius: Math.min(90, this.finR * 0.5), kind: 'secondary', light: true });
            this.ctx.npcs.ragdollBlast?.(_p, this.finR, 30);
          } catch (err) {
            reportError('[clones] orb fallback failed', err);
          } finally {
            this.muting = false;
          }
        }
        this.stats.orbs++;
        this.ctx.game.slowMo(0.4, 1.2);
        this.finStage = 3;
      }
    }
  }

  private absorb(i: number): void {
    const hd = this.handles[i];
    if (hd) hd.visible = false;
    this.st[i] = S_OUT;
    this.trails?.stop(i);
    const k = kitOf(this.ctx);
    if (k && (i & 1) === 0) {
      const s = k.s;
      s.reset();
      s.x = this.px[i];
      s.y = this.py[i] + HIP;
      s.z = this.pz[i];
      s.life = 0.35;
      s.size0 = 5;
      s.size1 = 0.5;
      s.cell = CELL_GLOW;
      s.ramp = RAMP_SPARK;
      s.heat = 1.5;
      s.tint(this.col[0], this.col[1], this.col[2], 1);
      k.glow.emit(s, k.time);
    }
  }

  // ─────────────────────────────── dismiss ───────────────────────────────
  dismiss(instant = false): string {
    if (this.phase === 'off') return 'no clones';
    const n = this.count;
    if (instant) {
      this.clearAll();
      return `${n} clones gone`;
    }
    if (this.phase === 'dismiss') return 'they are leaving already';
    if (this.phase === 'finale' && this.finStage >= 1) return 'error: too late, the orb is forming';
    this.phase = 'dismiss';
    this.disT = 0;
    for (const b of this.beams) this.endBeam(b);
    const cam = this.ctx.engine.camera.position;
    for (let i = 0; i < this.n; i++) {
      const s = this.st[i];
      if (s === S_WAIT) {
        this.st[i] = S_OUT;
        continue;
      }
      if (s === S_OUT || s === S_NONE) continue;
      if (s === S_RAG || s === S_FALL || s === S_LIE) {
        // they blink out where they lie
        if (s === S_FALL) this.st[i] = S_LIE;
        this.stay[i] = 1;
        continue;
      }
      this.st[i] = S_SALUTE;
      this.vx[i] *= 0.2;
      this.vy[i] = 0;
      this.vz[i] *= 0.2;
      this.yaw[i] = Math.atan2(cam.x - this.px[i], cam.z - this.pz[i]);
      this.mirHold[i] = 0;
      this.play(i, 'wave', 0.25, 1.2);
    }
    this.version++;
    return `${n} clones salute and blink out`;
  }

  private dismissFrame(dt: number): void {
    this.disT += dt;
    const total = Math.max(0.3, CLONES.dismissS);
    const rag = this.ctx.ragdolls;
    for (let i = 0; i < this.n; i++) {
      const s = this.st[i];
      if (s === S_OUT || s === S_NONE) continue;
      if (s === S_SALUTE) {
        this.vx[i] *= Math.exp(-dt * 3);
        this.vz[i] *= Math.exp(-dt * 3);
        this.px[i] += this.vx[i] * dt;
        this.pz[i] += this.vz[i] * dt;
      }
      if (this.disT < 0.6 + this.ord[i] * total) continue;
      // blink out: a star where they stood
      if (s === S_RAG && this.rag[i] >= 0 && rag) {
        if (rag.pelvisOf(this.rag[i], _p)) {
          this.px[i] = _p.x;
          this.py[i] = _p.y - HIP;
          this.pz[i] = _p.z;
        }
        try {
          rag.release(this.rag[i]);
        } catch {
          /* gone */
        }
        this.rag[i] = -1;
      }
      this.absorb(i);
      if (this.clock - this.blinkSnd > 0.12) {
        this.blinkSnd = this.clock;
        _ev.set(this.px[i], this.py[i] + 1, this.pz[i]);
        this.ctx.events.emit('heroAction', { kind: 'blink', position: _ev, power: 0.3 });
      }
    }
  }

  // ─────────────────────────────── director ───────────────────────────────
  private follow(): void {
    const dir = this.ctx.director;
    if (!dir?.follow) return;
    this.followed = true;
    const proxy = this.followProxy;
    const self = this;
    try {
      dir.follow({
        subject: proxy,
        size: 30,
        kind: 'swarm',
        maxSeconds: 40,
        predict(out) {
          const l = self.leader;
          if (l >= 0) proxy.position.set(self.px[l], self.py[l] + HIP, self.pz[l]);
          out.copy(self.target);
          const d = l >= 0 ? len3(self.target.x - self.px[l], self.target.y - self.py[l], self.target.z - self.pz[l]) : 0;
          return d / Math.max(10, CLONES.cruise);
        },
        alive() {
          const l = self.leader;
          if (l >= 0) proxy.position.set(self.px[l], self.py[l] + HIP, self.pz[l]);
          return self.phase === 'go' && self.far;
        },
        velocity(out) {
          const l = self.leader;
          return l >= 0 ? out.set(self.vx[l], self.vy[l], self.vz[l]) : null;
        },
      });
    } catch (err) {
      reportError('[clones] director follow failed', err);
    }
  }

  // ─────────────────────────────── housekeeping ───────────────────────────────
  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
      this.tgx[i] -= dx;
      this.tgz[i] -= dz;
      this.sx[i] -= dx;
      this.sz[i] -= dz;
    }
    this.target.x -= dx;
    this.target.z -= dz;
    this.finC.x -= dx;
    this.finC.z -= dz;
    this.cen.x -= dx;
    this.cen.z -= dz;
    this.targets.shift(dx, dz);
    this.trails?.shift(dx, dz);
    for (const b of this.beams) {
      b.o.x -= dx;
      b.o.z -= dz;
    }
  }

  /** Every clone gone at once, pools returned. */
  clearAll(): void {
    const rag = this.ctx.ragdolls;
    for (let i = 0; i < this.n; i++) {
      if (this.rag[i] >= 0 && rag) {
        try {
          rag.release(this.rag[i]);
        } catch {
          /* gone */
        }
      }
      this.rag[i] = -1;
      this.gen[i]++;
      const hd = this.handles[i];
      if (hd) {
        try {
          hd.dispose();
        } catch {
          /* already */
        }
      }
      this.handles[i] = null;
      this.st[i] = S_NONE;
      this.tgi[i] = -1;
      this.mirT[i] = -1;
    }
    for (const b of this.beams) {
      b.clone = -1;
      b.phase = 0;
      b.mesh.hide();
    }
    this.trails?.clear();
    this.targets.clear();
    if (this.pileSlow >= 0) this.ctx.game.holdTimeScale('clones', null);
    this.pileSlow = -1;
    const was = this.phase !== 'off';
    this.n = 0;
    this.phase = 'off';
    this.leader = -1;
    this.far = false;
    this.look = null;
    if (was) this.version++;
  }
}

// ── fx kit access (H02's helpers) ──
const CELL_GLOW = CELL.GLOW;
const RAMP_SPARK = RAMP.SPARK;
function kitOf(ctx: GameContext): FxKit | null {
  const k = (ctx.fx as unknown as { particleKit?: FxKit | null }).particleKit;
  return k && k.s && k.main && k.glow ? k : null;
}

function turn(a: number, b: number, max: number): number {
  let d = b - a;
  while (d > Math.PI) d -= TAU;
  while (d < -Math.PI) d += TAU;
  return a + Math.max(-max, Math.min(max, d));
}
