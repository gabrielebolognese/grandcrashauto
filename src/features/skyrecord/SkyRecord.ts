import * as THREE from 'three';
import { CONFIG } from '../../config';
import { approach, clamp, dampAngle, len2, len3, wrapAngle } from '../../core/math';
import { Rng } from '../../core/rng';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import type { FeatureSystem } from '../../game/features';
import { lookAppearance, type Appearance } from '../../npc/appearance';
import { CLIP } from '../../npc/clips';
import { npcExtraW } from '../../npc/material';
import { EXT, PART, STYLE } from '../../npc/model';
import { acquireNpcSkin, releaseNpcSkin } from '../../npc/skin';
import { sharedBasic, sharedMaterial } from '../../core/materials';
import { bodyMatrix, canopyPose, HIP } from '../skydive/pose';
import { CanopyField } from './Canopies';
import { JumperBodies, LOOK_N } from './Jumpers';
import { SkyPhoto } from './Photo';
import { JumpShips, type Ship } from './Ships';
import { buildLinks, secondShape, shapeSlots, SHAPES, type LinkGraph, type ShapeId } from './shapes';
import { SR } from './config';
import { Trails } from './Trails';
import type { SkyRecordApi } from './index';

const enum S {
  Off,
  Aboard,
  Free,
  Docked,
  Tumble,
  Ragdoll,
  Track,
  Canopy,
  Wrapped,
  Landed,
  Gone,
}

export type RecordPhase = 'off' | 'inbound' | 'exit' | 'build' | 'complete' | 'second' | 'breakoff' | 'canopy' | 'done';

export interface RecordOptions {
  n?: number;
  shape?: ShapeId;
  word?: string;
  night?: boolean;
  /** LOCAL ground point under the formation (default: ahead of the player). */
  at?: THREE.Vector3;
  join?: boolean;
}

/** Suit palette per stream (one shared colour per jump ship), canopy stripes. */
const SUITS = [0xff7a6b, 0x5cc8d6, 0xffe39a, 0xb8a6e8, 0x9ee0c8, 0xf4a6c0, 0xffb38a, 0x8fd0ec];
const CANOPIES = [0xff7a6b, 0x5cc8d6, 0xffe39a, 0xb8a6e8, 0x9ee0c8, 0xf4a6c0, 0xffb38a, 0x8fd0ec, 0xd9534f, 0x2a9d8f, 0xe0a83a, 0x46628f];
const LOOSE = 32;
const RIPPLE_CAP = 4096;
const GRID = 1024;
const MAX_HITTERS = 12;
const GRAV = 9.81;

const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _c = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _cam = new THREE.Vector3();
const _down = new THREE.Vector3(0, -1, 0);
const _ho: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
const _e = new THREE.Euler();
const _rt = { x: 0, y: 0, z: 0 };

/**
 * T8-N09 · THOUSAND-WAY. Six jump ships, 400 jumpers in SoA (LOCAL feet positions), one formation centre that falls
 * like a belly-flyer and turns 4°/s, slots from shapes.ts, links as a CSR graph. Bodies: JumperBodies (≤ 3 draws),
 * smoke: Trails (1 + flares 1), canopies: CanopyField (2), ships: sky traffic, photo overlay. No physics bodies except
 * the C03 ragdolls of jumpers knocked out of the picture.
 */
export class SkyRecord implements FeatureSystem, SkyRecordApi {
  readonly name = 'skyrecord';
  phase: RecordPhase = 'off';
  readonly cap: number;
  n = 0;
  shape: ShapeId = 'snowflake';
  word = 'GCA';
  night = false;
  // ── jumpers SoA ──
  private st: Uint8Array;
  private px: Float32Array;
  private py: Float32Array;
  private pz: Float32Array;
  private vx: Float32Array;
  private vy: Float32Array;
  private vz: Float32Array;
  private yaw: Float32Array;
  private pitch: Float32Array;
  private roll: Float32Array;
  private wx: Float32Array;
  private wz: Float32Array;
  private tS: Float32Array;
  private ship: Uint8Array;
  /** Slot (relative to the centre, unrotated) of the current shape / the first / the second. */
  private sx: Float32Array;
  private sz: Float32Array;
  private ax: Float32Array;
  private az: Float32Array;
  private bx: Float32Array;
  private bz: Float32Array;
  private broken: Uint8Array;
  private visit: Uint32Array;
  /** Docked wobble (spring offset + velocity). */
  private jx: Float32Array;
  private jy: Float32Array;
  private jz: Float32Array;
  private jvx: Float32Array;
  private jvy: Float32Array;
  private jvz: Float32Array;
  private deployAt: Float32Array;
  private deploy: Float32Array;
  private heading: Float32Array;
  private bank: Float32Array;
  private turnSeed: Float32Array;
  private wrapWith: Int16Array;
  private reserve: Uint8Array;
  private gy: Float32Array;
  private roofDone: Uint8Array;
  private water: Uint8Array;
  private rideH: Float64Array;
  private rox: Float32Array;
  private roz: Float32Array;
  private clipA: Uint8Array;
  private tA: Float32Array;
  private clipB: Uint8Array;
  private tB: Float32Array;
  private wB: Float32Array;
  private dist: Float32Array;
  private trailT: Float32Array;
  private look: Float32Array;
  private canopyCol: Uint32Array;
  private rag: Int32Array;
  // ships: per-ship jumper range [start, end) and next to exit
  private shipStart = new Int32Array(9);
  private shipNext = new Int32Array(9);
  private shipAcc = new Float32Array(9);
  private links: LinkGraph | null = null;
  private linkDead: Uint8Array | null = null;
  // ── formation ──
  private cx = 0;
  private cy = 0;
  private cz = 0;
  private cvy = 0;
  private y0 = 0;
  private t0 = -1;
  private ang = 0;
  private om = 0;
  private radius = 60;
  private groundY = 0;
  private readonly target = new THREE.Vector3();
  private dirX = 1;
  private dirZ = 0;
  private time = 0;
  private phaseT = 0;
  private completeT = -1;
  private secondDone = false;
  private brokenT = -1;
  private hits = 0;
  private ragUsed = 0;
  private docked = 0;
  private alive = 0;
  private landedN = 0;
  private canopyN = 0;
  private frame = 0;
  private stamp = 1;
  private castsLeft = 0;
  private slowT = -99;
  private wakeT = -99;
  private damageT = 0;
  private lastHitCount = 0;
  private hitToastT = -1;
  // ripple queue
  private rpJ = new Int16Array(RIPPLE_CAP);
  private rpT = new Float32Array(RIPPLE_CAP);
  private rpS = new Float32Array(RIPPLE_CAP);
  private rpH = new Uint8Array(RIPPLE_CAP);
  private rpDx = new Float32Array(RIPPLE_CAP);
  private rpDz = new Float32Array(RIPPLE_CAP);
  private rpHead = 0;
  private rpTail = 0;
  // canopy grid
  private gHead = new Int32Array(GRID);
  private gNext: Int32Array;
  // hitters (this frame): segment end, velocity, radius, kind (0 player, 1 sky plane), sky id
  private hN = 0;
  private hX = new Float32Array(MAX_HITTERS);
  private hY = new Float32Array(MAX_HITTERS);
  private hZ = new Float32Array(MAX_HITTERS);
  private hVX = new Float32Array(MAX_HITTERS);
  private hVY = new Float32Array(MAX_HITTERS);
  private hVZ = new Float32Array(MAX_HITTERS);
  private hR = new Float32Array(MAX_HITTERS);
  private hId = new Float64Array(MAX_HITTERS);
  // loose canopies (cut-aways, torn off wings): instance cap + i
  private lX = new Float32Array(LOOSE);
  private lY = new Float32Array(LOOSE);
  private lZ = new Float32Array(LOOSE);
  private lVX = new Float32Array(LOOSE);
  private lVY = new Float32Array(LOOSE);
  private lVZ = new Float32Array(LOOSE);
  private lT = new Float32Array(LOOSE);
  private lFollow = new Float64Array(LOOSE);
  private lOX = new Float32Array(LOOSE);
  private lOY = new Float32Array(LOOSE);
  private lOZ = new Float32Array(LOOSE);
  private lOn = new Uint8Array(LOOSE);
  private lCol = new Uint32Array(LOOSE);
  private lNext = 0;
  // ── render + parts ──
  private bodies: JumperBodies | null = null;
  private trails: Trails | null = null;
  private canopies: CanopyField | null = null;
  private skinHeld = false;
  private readonly ships: JumpShips;
  readonly photoFx: SkyPhoto;
  private marker: THREE.Mesh | null = null;
  private slotGlow: THREE.Mesh | null = null;
  private crowdId = -1;
  private offs: (() => void)[] = [];
  // ── player join ──
  /** -1 none; the reserved jumper index whose slot is the player's. */
  pj = -1;
  joinSt: 'off' | 'door' | 'free' | 'docked' = 'off';
  private joinT = 0;
  private readonly dockPose = { pos: new THREE.Vector3(), vel: new THREE.Vector3(), yaw: 0 };
  private chipLabel = '';
  chip: { setLabel(t: string): void; flash(): void } | null = null;

  constructor(private ctx: GameContext) {
    const phone = ctx.quality.isMobile;
    this.cap = phone ? Math.max(SR.count.phone, 100) : Math.max(SR.count.high, 400);
    const N = this.cap;
    const f = () => new Float32Array(N);
    this.st = new Uint8Array(N);
    this.px = f();
    this.py = f();
    this.pz = f();
    this.vx = f();
    this.vy = f();
    this.vz = f();
    this.yaw = f();
    this.pitch = f();
    this.roll = f();
    this.wx = f();
    this.wz = f();
    this.tS = f();
    this.ship = new Uint8Array(N);
    this.sx = f();
    this.sz = f();
    this.ax = f();
    this.az = f();
    this.bx = f();
    this.bz = f();
    this.broken = new Uint8Array(N);
    this.visit = new Uint32Array(N);
    this.jx = f();
    this.jy = f();
    this.jz = f();
    this.jvx = f();
    this.jvy = f();
    this.jvz = f();
    this.deployAt = f();
    this.deploy = f();
    this.heading = f();
    this.bank = f();
    this.turnSeed = f();
    this.wrapWith = new Int16Array(N);
    this.reserve = new Uint8Array(N);
    this.gy = f();
    this.roofDone = new Uint8Array(N);
    this.water = new Uint8Array(N);
    this.rideH = new Float64Array(N);
    this.rox = f();
    this.roz = f();
    this.clipA = new Uint8Array(N);
    this.tA = f();
    this.clipB = new Uint8Array(N);
    this.tB = f();
    this.wB = f();
    this.dist = f();
    this.trailT = f();
    this.look = new Float32Array(N * LOOK_N);
    this.canopyCol = new Uint32Array(N);
    this.rag = new Int32Array(N);
    this.gNext = new Int32Array(N);
    this.ships = new JumpShips(ctx);
    this.photoFx = new SkyPhoto(ctx);
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const { ctx } = this;
    const C = SR.canopy;
    try {
      const skin = acquireNpcSkin(ctx.quality.isMobile);
      this.skinHeld = true;
      this.bodies = new JumperBodies(ctx, skin, this.cap, SR.render.heroCap);
    } catch {
      this.bodies = null;
    }
    this.trails = new Trails(ctx, this.cap, SR.trail.points);
    this.canopies = new CanopyField(ctx, this.cap + LOOSE, C.span, C.chord, C.lineLen, C.lines);
    this.offs.push(
      ctx.events.on('originShift', (e) => this.shift(e.delta.x, e.delta.z)),
      ctx.events.on('damage.hit', (e) => this.onDamage(e.input)),
      ctx.events.on('physicsBudget.cleanup', () => {
        if (this.phase === 'done') this.end();
      }),
      ctx.events.on('qualityChanged', () => this.bodies?.setShadows(!!ctx.quality.current.shadows)),
    );
    const sky = ctx.features.skydive;
    if (sky) sky.dockHook = () => this.tryDock();
  }

  dispose(): void {
    this.end();
    for (const o of this.offs) o();
    this.offs = [];
    const sky = this.ctx.features.skydive;
    if (sky && sky.dockHook) sky.dockHook = null;
    this.bodies?.dispose();
    this.trails?.dispose();
    this.canopies?.dispose();
    this.photoFx.dispose();
    this.ships.dispose();
    if (this.skinHeld) releaseNpcSkin();
    this.skinHeld = false;
    this.marker?.geometry.dispose();
    this.slotGlow?.geometry.dispose();
  }

  get live(): boolean {
    return this.phase !== 'off';
  }

  // public API (ctx.features.skyrecord is this system)
  join(): string {
    return this.joinRecord();
  }
  dock(): boolean {
    return this.tryDock();
  }
  photo(): string {
    return this.takePhoto();
  }

  // ───────────────────────────── start / end ─────────────────────────────
  /** Report text. */
  start(o: RecordOptions = {}): string {
    const { ctx } = this;
    if (!this.trails || !this.canopies) return 'error: skyrecord renderers are not ready';
    this.end();
    const q = ctx.quality;
    const tierN = q.isMobile ? SR.count.phone : q.level === 'low' ? SR.count.low : q.level === 'medium' ? SR.count.medium : SR.count.high;
    const n = clamp(Math.round(o.n ?? tierN), 12, Math.min(this.cap, q.isMobile ? SR.count.phone : this.cap));
    this.n = n;
    this.shape = o.shape ?? 'snowflake';
    this.word = (o.word ?? this.defaultWord()).toUpperCase().slice(0, 8) || 'GCA';
    this.night = !!o.night;
    // where: ahead of the player (or the given point)
    const T = this.target;
    if (o.at) T.copy(o.at);
    else {
      ctx.control.handoff(_ho);
      T.set(_ho.position.x + Math.sin(_ho.yaw) * 350, 0, _ho.position.z + Math.cos(_ho.yaw) * 350);
    }
    this.groundY = this.groundAt(T.x, T.z);
    T.y = this.groundY;
    // the ships come from upwind
    const W = GLOBAL_UNIFORMS.uWind.value;
    const wl = len2(W.x, W.z);
    if (wl > 0.5) {
      this.dirX = W.x / wl;
      this.dirZ = W.z / wl;
    } else {
      this.dirX = Math.sin(_ho.yaw + Math.PI / 2);
      this.dirZ = Math.cos(_ho.yaw + Math.PI / 2);
    }
    const nShips = clamp(q.isMobile ? SR.ships.phone : SR.ships.desktop, 1, Math.min(8, Math.ceil(n / 12)));
    this.layout(n, nShips);
    // per jumper init
    const rng = Rng.from(CONFIG.game.seed, 0x5e3c0d, (this.time * 1000) | 0);
    for (let j = 0; j < this.cap; j++) {
      this.st[j] = S.Off;
      this.rag[j] = -1;
      this.wrapWith[j] = -1;
      this.rideH[j] = -1;
    }
    for (let j = 0; j < n; j++) {
      this.st[j] = S.Aboard;
      this.broken[j] = 0;
      this.visit[j] = 0;
      this.reserve[j] = 0;
      this.jx[j] = this.jy[j] = this.jz[j] = this.jvx[j] = this.jvy[j] = this.jvz[j] = 0;
      this.deploy[j] = 0;
      this.deployAt[j] = 1e9;
      this.roofDone[j] = 0;
      this.water[j] = 0;
      this.turnSeed[j] = rng.range(-1, 1);
      this.pitch[j] = this.roll[j] = 0;
      this.clipA[j] = this.clipB[j] = CLIP.skydive;
      this.tA[j] = rng.range(0, 3);
      this.tB[j] = 0;
      this.wB[j] = 0;
      const suit = SUITS[this.ship[j] % SUITS.length];
      this.makeLook(j, suit, rng);
      this.canopyCol[j] = CANOPIES[(j * 7 + this.ship[j] * 3) % CANOPIES.length];
      this.trails.setColor(j, suit, 1);
    }
    this.trails.reset();
    this.canopies.clear();
    const S0 = SR.ship;
    const alt = this.groundY + S0.agl;
    this.ships.spawn(nShips, T, this.dirX, this.dirZ, alt, S0.approach, S0.spacing, S0.speed, S0.type);
    this.cx = T.x;
    this.cz = T.z;
    this.cy = alt;
    this.cvy = 0;
    this.t0 = -1;
    this.ang = 0;
    this.om = (SR.formation.spin * Math.PI) / 180;
    this.phase = 'inbound';
    this.phaseT = 0;
    this.completeT = -1;
    this.secondDone = false;
    this.brokenT = -1;
    this.hits = this.ragUsed = this.landedN = this.canopyN = 0;
    this.lastHitCount = 0;
    this.hitToastT = -1;
    this.rpHead = this.rpTail = 0;
    this.lOn.fill(0);
    this.showMarker(true);
    this.addCrowd();
    this.pj = -1;
    this.joinSt = 'off';
    if (o.join) this.joinRecord();
    const eta = Math.max(1, (S0.approach - S0.exitLead) / S0.speed);
    ctx.events.emit('perf.prewarm', { key: 'skyrecord' });
    ctx.events.emit('skyrecord.start', { position: T, n, shape: this.shape });
    try {
      ctx.features.director?.request({ position: _v.set(T.x, alt - 400, T.z), kind: 'skyrecord.exit', predictedAt: eta, radius: 200, duration: 6, score: 4 });
    } catch {
      /* director */
    }
    return `🪂 Thousand-Way: ${nShips} jump ships, ${n} jumpers, a ${this.shape === 'word' ? `"${this.word}"` : this.shape} at ${Math.round(S0.agl)} m over this spot; green light in ~${Math.round(eta)} s${this.night ? ' (night look: LED suits + flares)' : ''}`;
  }

  private defaultWord(): string {
    try {
      const a = this.ctx.characters?.defaultLook?.('player') ?? this.ctx.characters?.defaultLook?.('hero');
      if (a?.name) return a.name.replace(/[^A-Za-z0-9 ]/g, '').trim() || 'GCA';
    } catch {
      /* customizer */
    }
    return 'GCA';
  }

  /** Slots of both shapes, ship sectors (each stream builds its own arm), exit order by radius, links. */
  private layout(n: number, nShips: number): void {
    const F = SR.formation;
    const ptsA = shapeSlots(this.shape, n, F.spacing, F.size, this.word);
    const ptsB = shapeSlots(secondShape(this.shape), n, F.spacing, F.size, this.word);
    const sec: number[][] = [];
    for (let s = 0; s < nShips; s++) sec.push([]);
    let rmax = 1;
    for (let i = 0; i < n; i++) {
      const x = ptsA[i * 2], z = ptsA[i * 2 + 1];
      const a = Math.atan2(z, x) + Math.PI;
      sec[Math.min(nShips - 1, Math.floor((a / (Math.PI * 2)) * nShips))].push(i);
      rmax = Math.max(rmax, len2(x, z));
    }
    this.radius = rmax;
    // balance: very uneven sectors (words) give their surplus to the next ship
    const per = Math.ceil(n / nShips);
    for (let s = 0; s < nShips - 1; s++) while (sec[s].length > per * 1.6) sec[s + 1].push(sec[s].pop()!);
    let j = 0;
    const order: number[] = [];
    for (let s = 0; s < nShips; s++) {
      sec[s].sort((a, b) => len2(ptsA[a * 2], ptsA[a * 2 + 1]) - len2(ptsA[b * 2], ptsA[b * 2 + 1]));
      this.shipStart[s] = j;
      for (const i of sec[s]) {
        this.ax[j] = this.sx[j] = ptsA[i * 2];
        this.az[j] = this.sz[j] = ptsA[i * 2 + 1];
        this.ship[j] = s;
        order.push(j);
        j++;
      }
      this.shipNext[s] = this.shipStart[s];
      this.shipAcc[s] = 0;
    }
    this.shipStart[nShips] = j;
    for (let s = nShips + 1; s < this.shipStart.length; s++) this.shipStart[s] = j;
    // second point: rank by radius both ways
    const ja = order.slice().sort((a, b) => len2(this.ax[a], this.az[a]) - len2(this.ax[b], this.az[b]));
    const ib = Array.from({ length: n }, (_, i) => i).sort((a, b) => len2(ptsB[a * 2], ptsB[a * 2 + 1]) - len2(ptsB[b * 2], ptsB[b * 2 + 1]));
    for (let k = 0; k < n; k++) {
      this.bx[ja[k]] = ptsB[ib[k] * 2];
      this.bz[ja[k]] = ptsB[ib[k] * 2 + 1];
    }
    const flat = new Float32Array(n * 2);
    for (let k = 0; k < n; k++) {
      flat[k * 2] = this.ax[k];
      flat[k * 2 + 1] = this.az[k];
    }
    this.links = buildLinks(flat, n, F.spacing * 1.55);
    this.linkDead = new Uint8Array(this.links.a.length);
  }

  private makeLook(j: number, suit: number, rng: Rng): void {
    const a = lookAppearance('heroic', rng);
    const bit = (i: number) => 2 ** i;
    let flags = a.flags & ~(bit(PART.cap) | bit(PART.sunHat) | bit(PART.bag) | bit(PART.backpack) | bit(PART.phone) | bit(PART.jacket) | bit(PART.skirt) | bit(PART.longSkirt));
    flags &= ~(bit(STYLE.skirtLegs) | bit(STYLE.dress) | bit(STYLE.sleeves));
    flags |= bit(STYLE.longSleeves) | bit(STYLE.trousers) | bit(PART.glasses);
    const L = this.look;
    const o = j * LOOK_N;
    L[o] = a.skin;
    L[o + 1] = suit;
    L[o + 2] = suit;
    L[o + 3] = 0x26262e;
    L[o + 4] = a.hair;
    L[o + 5] = 0xf4f2ee;
    L[o + 6] = 0xf4f2ee;
    L[o + 7] = flags;
    L[o + 8] = a.shape;
    L[o + 9] = npcExtraW(0, 0, 1 << EXT.helmet);
    L[o + 10] = a.scale;
  }

  private appearanceOf(j: number): Appearance {
    const L = this.look;
    const o = j * LOOK_N;
    return {
      skin: L[o], top: L[o + 1], bottom: L[o + 2], shoes: L[o + 3], hair: L[o + 4], acc: L[o + 5], inner: L[o + 6],
      flags: L[o + 7], shape: L[o + 8], scale: L[o + 10], pace: 1, reflex: 0.6, ext: 1 << EXT.helmet,
    };
  }

  /** End now (a new record ends the last: everything vanishes). */
  end(): string {
    if (this.phase === 'off') return 'no record in the sky';
    const ctx = this.ctx;
    this.ships.clear();
    for (let j = 0; j < this.n; j++) {
      if (this.rag[j] >= 0) {
        try {
          ctx.ragdolls?.disown(this.rag[j]);
        } catch {
          /* ragdolls */
        }
      }
      this.st[j] = S.Off;
    }
    this.undockPlayer();
    this.joinSt = 'off';
    this.pj = -1;
    this.trails?.reset();
    this.trails?.update(this.time, 0, 1, 0, false, false);
    this.canopies?.clear();
    this.bodies?.begin(_cam, 1, 1);
    this.bodies?.end();
    this.showMarker(false);
    this.removeCrowd();
    this.phase = 'off';
    ctx.events.emit('skyrecord.end', {});
    return '🪂 the record is over (jumpers gone)';
  }

  // ───────────────────────────── player ─────────────────────────────
  /** Join: you ride the last ship's ramp and exit with its stream; your slot glows. Report text. */
  joinRecord(): string {
    const { ctx } = this;
    if (this.phase === 'off') return this.start({ join: true });
    const sky = ctx.features.skydive;
    if (!sky?.ejectTo) return 'error: the skydive feature (C07) is not loaded';
    if (this.joinSt !== 'off') return 'you are already in the record';
    // the outermost jumper still aboard the last ship with jumpers, else any free one
    let pick = -1;
    for (let s = this.ships.list.length - 1; s >= 0 && pick < 0; s--)
      for (let j = this.shipStart[s + 1] - 1; j >= this.shipNext[s] && j >= this.shipStart[s]; j--)
        if (this.st[j] === S.Aboard) {
          pick = j;
          break;
        }
    let inDoor = pick >= 0;
    if (pick < 0) {
      for (let j = this.n - 1; j >= 0; j--)
        if (this.st[j] === S.Free) {
          pick = j;
          break;
        }
    }
    if (pick < 0) return 'error: too late: the formation is breaking off (start a new one: skyrecord join)';
    this.pj = pick;
    this.reserve[pick] = 1;
    this.joinT = this.time;
    const shipI = this.ship[pick];
    const s = this.ships.list[shipI];
    if (inDoor && s && !s.down) {
      this.ships.rampOf(s, _v);
      if (!sky.ejectTo(_v, s.vel, s.yaw)) return 'error: could not leave your vehicle';
      this.joinSt = 'door';
      this.dockPose.pos.copy(_v);
      this.dockPose.vel.copy(s.vel);
      this.dockPose.yaw = s.yaw;
      sky.docked = this.dockPose;
      ctx.events.emit('toast', { text: '🪂 In the door of jump ship ' + (shipI + 1) + ' · you go with its stream · then fly to the GLOWING slot, F = DOCK', ms: 4200 });
    } else {
      // already out: drop in 70 m above your slot, falling with the formation
      inDoor = false;
      this.st[pick] = S.Gone;
      this.slotWorld(pick, _w);
      _v.set(_w.x - this.dirX * 25, _w.y + 70, _w.z - this.dirZ * 25);
      _c.set(0, this.cvy, 0);
      if (!sky.ejectTo(_v, _c, Math.atan2(this.dirX, this.dirZ))) return 'error: could not leave your vehicle';
      this.joinSt = 'free';
      ctx.events.emit('toast', { text: '🪂 You are in! Fly into the GLOWING slot below you · F / INTERACT = DOCK', ms: 3800 });
    }
    return `🪂 you join the ${this.n}-way (slot ${pick}${inDoor ? `, exit with ship ${shipI + 1}` : ''})`;
  }

  /** The player's slot is within reach (freefall, ≤ 6 m). */
  canDock(): boolean {
    if (this.joinSt !== 'free' || this.pj < 0) return false;
    const sky = this.ctx.features.skydive;
    if (!sky || sky.phase !== 'freefall') return false;
    const w = this.ctx.walker as unknown as { worldPosition?: THREE.Vector3 } | undefined;
    const p = w?.worldPosition;
    if (!p) return false;
    this.slotWorld(this.pj, _w);
    return len3(p.x - _w.x, p.y - _w.y, p.z - _w.z) <= 6;
  }

  /** F / INTERACT / DOCK button (skydive.interact asks this first). */
  tryDock(): boolean {
    if (!this.canDock()) return false;
    const sky = this.ctx.features.skydive!;
    this.joinSt = 'docked';
    sky.docked = this.dockPose;
    this.updateDock();
    this.ctx.events.emit('toast', { text: '🤝 DOCKED! Hands gripped: you are part of the record', ms: 2600 });
    this.ctx.audio.cineSkyRecord?.whoop(this.dockPose.pos, 0.6);
    this.chip?.flash();
    return true;
  }

  private updateDock(): void {
    const j = this.pj;
    this.slotWorld(j, this.dockPose.pos);
    const ca = Math.cos(this.ang), sa = Math.sin(this.ang);
    const rx = this.sx[j] * ca - this.sz[j] * sa;
    const rz = this.sx[j] * sa + this.sz[j] * ca;
    this.dockPose.vel.set(-rz * this.om, this.cvy, rx * this.om);
    this.dockPose.yaw = Math.atan2(-rx, -rz);
  }

  private undockPlayer(): void {
    const sky = this.ctx.features.skydive;
    if (sky && sky.docked === this.dockPose) sky.docked = null;
  }

  private playerUpdate(): void {
    if (this.joinSt === 'off') return;
    const sky = this.ctx.features.skydive;
    if (this.time - this.joinT < 0.8) {
      if (this.joinSt === 'door' && sky) sky.docked = this.dockPose;
      if (this.joinSt === 'door') {
        const s = this.ships.list[this.ship[this.pj]];
        if (s) {
          this.ships.rampOf(s, this.dockPose.pos);
          this.dockPose.vel.copy(s.vel);
        }
      }
      return;
    }
    if (!sky || sky.phase === 'off' || (this.joinSt !== 'door' && sky.phase !== 'freefall')) {
      // pulled, landed, became a plane: out of the record
      this.undockPlayer();
      this.joinSt = 'off';
      return;
    }
    if (this.joinSt === 'door') {
      const s = this.ships.list[this.ship[this.pj]];
      if (!s) return;
      this.ships.rampOf(s, this.dockPose.pos);
      this.dockPose.vel.copy(s.vel);
      this.dockPose.yaw = s.yaw;
      sky.docked = this.dockPose;
    } else if (this.joinSt === 'docked') {
      if (this.phase === 'breakoff' || this.phase === 'canopy' || this.phase === 'done') {
        this.undockPlayer();
        this.joinSt = 'off';
        this.ctx.events.emit('toast', { text: '🪂 BREAKOFF! Track away (W, Shift) and pull (G / CHUTE)', ms: 3000 });
        return;
      }
      this.updateDock();
      sky.docked = this.dockPose;
    }
  }

  // ───────────────────────────── update ─────────────────────────────
  update(dt: number): void {
    this.photoFx.update();
    if (this.phase === 'off' || !this.trails || !this.canopies) return;
    const { ctx } = this;
    this.time += dt;
    this.phaseT += dt;
    this.frame++;
    this.castsLeft = 4;
    const cam = ctx.engine.camera;
    _cam.setFromMatrixPosition(cam.matrixWorld);
    this.ships.update(dt);
    this.exits(dt);
    this.centre(dt);
    this.collectHitters(dt);
    this.ripples();
    this.jumpers(dt);
    this.canopyContacts(dt);
    this.loose(dt);
    this.playerUpdate();
    this.phases();
    this.render(dt);
    this.sounds();
    this.label();
  }

  /** Doors open before the green light, then each ramp pours its stream (4–8 / s). */
  private exits(dt: number): void {
    const SH = SR.ship;
    const list = this.ships.list;
    let anyAboard = false;
    for (let s = 0; s < list.length; s++) {
      const ship = list[s];
      const along = (ship.pos.x - this.target.x) * this.dirX + (ship.pos.z - this.target.z) * this.dirZ;
      const green = along >= -SH.exitLead || ship.down;
      ship.doorOpen = approach(ship.doorOpen, along >= -SH.exitLead - SH.speed * 3 || ship.down ? 1 : 0, dt * 0.6);
      const end = this.shipStart[s + 1];
      if (this.shipNext[s] >= end) {
        if (!ship.released && this.phaseT > 1 && this.phase !== 'inbound') this.ships.release(ship);
        continue;
      }
      anyAboard = true;
      if (!green) continue;
      // panic: a ship going down throws everyone out at once
      this.shipAcc[s] += ship.down ? 400 : dt * SH.exitRate;
      while (this.shipAcc[s] >= 1 && this.shipNext[s] < end) {
        this.shipAcc[s] -= 1;
        const j = this.shipNext[s]++;
        if (j === this.pj && this.joinSt === 'door') {
          // your turn: GO
          this.undockPlayer();
          this.joinSt = 'free';
          this.st[j] = S.Gone;
          this.ctx.events.emit('toast', { text: '🪂 GREEN LIGHT! GO! Fly to the GLOWING slot · F / INTERACT = DOCK', ms: 3600 });
          continue;
        }
        if (this.st[j] !== S.Aboard) continue;
        this.exitJumper(j, ship);
      }
    }
    if (this.phase === 'inbound' && this.t0 >= 0) this.setPhase('exit');
    if (this.phase === 'exit' && !anyAboard) this.setPhase('build');
  }

  private exitJumper(j: number, ship: Ship): void {
    this.ships.rampOf(ship, _v);
    const r = Math.random;
    this.px[j] = _v.x + (r() - 0.5) * 2;
    this.py[j] = _v.y - r() * 1.5;
    this.pz[j] = _v.z + (r() - 0.5) * 2;
    this.vx[j] = ship.vel.x * (0.9 + r() * 0.1) + (r() - 0.5) * 2;
    this.vy[j] = ship.vel.y - 1 - r() * 2;
    this.vz[j] = ship.vel.z * (0.9 + r() * 0.1) + (r() - 0.5) * 2;
    this.yaw[j] = ship.yaw + Math.PI;
    this.pitch[j] = 0.3;
    this.st[j] = S.Free;
    this.tS[j] = 0;
    this.trailT[j] = 0;
    this.gy[j] = this.groundY;
    if (ship.down) {
      this.wx[j] = (r() - 0.5) * 6;
      this.wz[j] = (r() - 0.5) * 6;
      this.st[j] = S.Tumble;
      this.vx[j] += (r() - 0.5) * 20;
      this.vz[j] += (r() - 0.5) * 20;
    }
    if (this.t0 < 0) {
      this.t0 = this.time;
      this.y0 = _v.y;
      this.ctx.audio.cineSkyRecord?.whoop(_v, 1);
      this.ctx.events.emit('toast', { text: `🟢 GREEN LIGHT · ${this.n} jumpers pour out in coloured smoke`, ms: 2600 });
    }
  }

  /** The formation centre falls like a belly-flyer exited at t0 (v = B tanh(g t / B)) and turns 4°/s. */
  private centre(dt: number): void {
    const B = SR.fall.belly;
    if (this.t0 >= 0) {
      const tau = this.time - this.t0;
      const k = (GRAV * tau) / B;
      this.cvy = -B * Math.tanh(k);
      this.cy = this.y0 - 25 - ((B * B) / GRAV) * Math.log(Math.cosh(Math.min(k, 40)));
    } else {
      this.cy = this.ships.list[0]?.pos.y ?? this.cy;
    }
    this.om = (SR.formation.spin * Math.PI) / 180;
    this.ang += this.om * dt;
  }

  private slotWorld(j: number, out: THREE.Vector3): THREE.Vector3 {
    const ca = Math.cos(this.ang), sa = Math.sin(this.ang);
    return out.set(this.cx + this.sx[j] * ca - this.sz[j] * sa, this.cy, this.cz + this.sx[j] * sa + this.sz[j] * ca);
  }

  private agl(): number {
    return this.cy - this.groundY;
  }

  private jumpers(dt: number): void {
    const F = SR.fall;
    const ca = Math.cos(this.ang), sa = Math.sin(this.ang);
    const om = this.om;
    let docked = 0, alive = 0, landed = 0, canopy = 0;
    const W = GLOBAL_UNIFORMS.uWind.value;
    const stagger = this.frame % 12;
    for (let j = 0; j < this.n; j++) {
      const st = this.st[j];
      if (st === S.Off || st === S.Aboard || st === S.Gone) continue;
      this.tS[j] += dt;
      this.tA[j] += dt;
      this.tB[j] += dt;
      if (this.wB[j] > 0) this.wB[j] = Math.max(0, this.wB[j] - dt * 3);
      if (st === S.Ragdoll) {
        if (this.rag[j] >= 0 && !this.ctx.ragdolls?.alive(this.rag[j])) this.st[j] = S.Gone;
        continue;
      }
      if (st === S.Free || st === S.Docked) {
        alive++;
        const rx = this.sx[j] * ca - this.sz[j] * sa;
        const rz = this.sx[j] * sa + this.sz[j] * ca;
        const tx = this.cx + rx, ty = this.cy, tz = this.cz + rz;
        const fvx = -rz * om, fvz = rx * om, fvy = this.cvy;
        if (st === S.Docked) {
          docked++;
          // wobble spring (ripples), else locked to the slot
          const k = 18, c = 5;
          this.jvx[j] += (-k * this.jx[j] - c * this.jvx[j]) * dt;
          this.jvy[j] += (-k * this.jy[j] - c * this.jvy[j]) * dt;
          this.jvz[j] += (-k * this.jz[j] - c * this.jvz[j]) * dt;
          this.jx[j] += this.jvx[j] * dt;
          this.jy[j] += this.jvy[j] * dt;
          this.jz[j] += this.jvz[j] * dt;
          const b = Math.min(1, dt * 6);
          this.px[j] += (tx + this.jx[j] - this.px[j]) * b;
          this.py[j] += (ty + this.jy[j] + Math.sin(this.time * 1.3 + j) * 0.12 - this.py[j]) * b;
          this.pz[j] += (tz + this.jz[j] - this.pz[j]) * b;
          this.vx[j] = fvx;
          this.vy[j] = fvy;
          this.vz[j] = fvz;
          this.yaw[j] = dampAngle(this.yaw[j], Math.atan2(-rx, -rz), 4, dt);
          this.pitch[j] = approach(this.pitch[j], 0, dt);
          this.roll[j] = approach(this.roll[j], 0, dt);
          this.trailPoint(j);
          continue;
        }
        // approach: horizontal critically damped toward the slot, vertical rate matching by body pose
        const ex = tx - this.px[j], ey = ty - this.py[j], ez = tz - this.pz[j];
        let dvx = fvx + ex * F.stiff, dvz = fvz + ez * F.stiff;
        const rl = len2(dvx - fvx, dvz - fvz);
        if (rl > F.track) {
          dvx = fvx + ((dvx - fvx) * F.track) / rl;
          dvz = fvz + ((dvz - fvz) * F.track) / rl;
        }
        let rvx = dvx - this.vx[j], rvz = dvz - this.vz[j];
        const rm = len2(rvx, rvz);
        if (rm > 1e-4) {
          const a = Math.max(F.accel, rm / F.exitTau) * dt;
          const s = Math.min(1, a / rm);
          rvx *= s;
          rvz *= s;
          this.vx[j] += rvx;
          this.vz[j] += rvz;
        }
        const dvy = fvy + clamp(ey * 0.5, -(F.dive - F.belly), F.match);
        this.vy[j] += clamp(dvy - this.vy[j], -GRAV * dt, GRAV * 1.2 * dt);
        this.px[j] += this.vx[j] * dt;
        this.py[j] += this.vy[j] * dt;
        this.pz[j] += this.vz[j] * dt;
        // body: head down when diving, toward the slot
        const hs = len2(this.vx[j] - fvx, this.vz[j] - fvz);
        const want = hs > 3 ? Math.atan2(this.vx[j] - fvx, this.vz[j] - fvz) : Math.atan2(-rx, -rz);
        this.yaw[j] = dampAngle(this.yaw[j], want, 2.5, dt);
        const diveK = clamp((fvy - this.vy[j] - 4) / 22, 0, 1);
        this.pitch[j] = approach(this.pitch[j], diveK * 1.15 + (hs > 10 ? 0.25 : 0), dt * 1.5);
        this.roll[j] = approach(this.roll[j], 0, dt);
        const d = len3(ex, ey, ez);
        const rv = len3(this.vx[j] - fvx, this.vy[j] - fvy, this.vz[j] - fvz);
        if ((d < F.dockR * 1.6 && rv < F.dockV * 2.5) || (d < 4 && this.tS[j] > 50)) {
          this.st[j] = S.Docked;
          this.tS[j] = 0;
          this.jx[j] = this.px[j] - tx;
          this.jy[j] = this.py[j] - ty;
          this.jz[j] = this.pz[j] - tz;
          this.jvx[j] = this.jvy[j] = this.jvz[j] = 0;
        }
        this.trailPoint(j);
        continue;
      }
      if (st === S.Tumble || st === S.Track) {
        alive++;
        // ballistic with belly drag (terminal ≈ 52 m/s)
        this.vy[j] -= GRAV * dt;
        const sp = len3(this.vx[j], this.vy[j], this.vz[j]);
        const k = 1 / (1 + 0.0036 * sp * dt);
        if (st === S.Track) {
          // track out radially from the centre
          let ox = this.px[j] - this.cx, oz = this.pz[j] - this.cz;
          const ol = len2(ox, oz) || 1;
          ox /= ol;
          oz /= ol;
          const along = this.vx[j] * ox + this.vz[j] * oz;
          if (along < 20) {
            this.vx[j] += ox * 7 * dt;
            this.vz[j] += oz * 7 * dt;
          }
          this.yaw[j] = dampAngle(this.yaw[j], Math.atan2(ox, oz), 3, dt);
          this.pitch[j] = approach(this.pitch[j], 0.35, dt);
          this.roll[j] = approach(this.roll[j], 0, dt * 2);
          this.setClip(j, CLIP.skydive);
        } else {
          this.yaw[j] += this.wx[j] * dt;
          this.pitch[j] += this.wz[j] * dt;
          this.roll[j] += this.wx[j] * 0.7 * dt;
          if (this.tS[j] > 3.5) {
            this.st[j] = S.Track;
            this.tS[j] = 0;
            if (this.deployAt[j] > 1e8) this.deployAt[j] = this.time + 2 + Math.random() * 3;
          }
        }
        this.vx[j] *= k;
        this.vy[j] *= k;
        this.vz[j] *= k;
        this.px[j] += this.vx[j] * dt;
        this.py[j] += this.vy[j] * dt;
        this.pz[j] += this.vz[j] * dt;
        if ((j % 12) === stagger) this.gy[j] = this.groundAt(this.px[j], this.pz[j]);
        const a = this.py[j] - this.gy[j];
        if (this.time >= this.deployAt[j] || a < 700) this.open(j);
        else if (a < 1) this.splat(j);
        this.trailPoint(j);
        continue;
      }
      if (st === S.Canopy || st === S.Wrapped) {
        canopy++;
        alive++;
        this.flyCanopy(j, dt, W, stagger);
        continue;
      }
      if (st === S.Landed) {
        landed++;
        this.landed(j, dt);
      }
    }
    this.docked = docked + (this.joinSt === 'docked' ? 1 : 0);
    this.alive = alive + (this.joinSt === 'docked' || this.joinSt === 'free' ? 1 : 0);
    this.landedN = landed;
    this.canopyN = canopy;
  }

  private trailPoint(j: number): void {
    if (this.tS[j] < this.trailT[j]) return;
    this.trailT[j] = this.tS[j] + SR.trail.step;
    this.trails!.push(j, this.px[j], this.py[j] + HIP, this.pz[j], this.time);
  }

  private setClip(j: number, c: number): void {
    if (this.clipA[j] === c) return;
    this.clipB[j] = this.clipA[j];
    this.tB[j] = this.tA[j];
    this.wB[j] = 1;
    this.clipA[j] = c;
    this.tA[j] = 0;
  }

  /** Canopy out: bloom (deploy 0 → 1 over 1.4 s), smoke stops. */
  private open(j: number): void {
    this.st[j] = S.Canopy;
    this.tS[j] = 0;
    this.deploy[j] = 0;
    const hs = len2(this.vx[j], this.vz[j]);
    this.heading[j] = hs > 2 ? Math.atan2(this.vx[j], this.vz[j]) : this.yaw[j];
    this.bank[j] = 0;
    this.trails!.stop(j);
    this.setClip(j, CLIP.hover);
    _v.set(this.px[j], this.py[j] + 7, this.pz[j]);
    if (this.dist[j] < 2500) this.ctx.audio.cineSkyRecord?.snap(_v, 0.8);
  }

  private flyCanopy(j: number, dt: number, W: THREE.Vector3, stagger: number): void {
    const C = SR.canopy;
    const ctx = this.ctx;
    if (this.deploy[j] < 1) this.deploy[j] = Math.min(1, this.deploy[j] + dt / 1.4);
    if ((j % 12) === stagger && !this.roofDone[j]) this.gy[j] = this.groundAt(this.px[j], this.pz[j]);
    const agl = this.py[j] - this.gy[j];
    if (this.st[j] === S.Wrapped) {
      // tangled pair: spiral down fast around the pair's middle, cut away at cutAgl
      const k = this.wrapWith[j];
      const mx = k >= 0 ? (this.px[j] + this.px[k]) * 0.5 : this.px[j];
      const mz = k >= 0 ? (this.pz[j] + this.pz[k]) * 0.5 : this.pz[j];
      this.heading[j] += 2.4 * dt;
      const r = 3;
      const side = k > j ? 1 : -1;
      const tx = mx + Math.sin(this.heading[j]) * r * side, tz = mz + Math.cos(this.heading[j]) * r * side;
      this.vx[j] = (tx - this.px[j]) * 3;
      this.vz[j] = (tz - this.pz[j]) * 3;
      this.vy[j] = approach(this.vy[j], -C.wrapSink, dt * 12);
      this.bank[j] = 0.9 * side;
      if (agl < C.cutAgl) this.cutAway(j);
    } else {
      // seeded turns + spiral toward the drop zone
      const dx = this.target.x - this.px[j], dz = this.target.z - this.pz[j];
      const dd = len2(dx, dz);
      let want = Math.atan2(dx, dz);
      if (dd < 140) want += 1.25 * (this.turnSeed[j] > 0 ? 1 : -1); // circle the zone
      const err = wrapAngle(want - this.heading[j]);
      const turn = clamp(err * C.homing, -0.55, 0.55) + C.turn * this.turnSeed[j] * Math.sin(this.time * 0.37 + j);
      this.heading[j] += turn * dt;
      this.bank[j] = approach(this.bank[j], turn * 0.8, dt * 2);
      let fwd = C.fwd, sink = C.sink + Math.abs(turn) * 2.2;
      if (agl < 7) {
        // flare
        fwd *= 0.35;
        sink = 1.4;
      }
      const tx = Math.sin(this.heading[j]) * fwd + W.x, tz = Math.cos(this.heading[j]) * fwd + W.z;
      const snatch = this.deploy[j] < 1 ? 30 : 8;
      this.vx[j] = approach(this.vx[j], tx, dt * snatch);
      this.vz[j] = approach(this.vz[j], tz, dt * snatch);
      this.vy[j] = approach(this.vy[j], -sink, dt * snatch * 1.6);
    }
    this.px[j] += this.vx[j] * dt;
    this.py[j] += this.vy[j] * dt;
    this.pz[j] += this.vz[j] * dt;
    // roofs / cars: one ray when low (≤ 4 per frame)
    if (!this.roofDone[j] && agl < 90 && this.castsLeft > 0) {
      this.castsLeft--;
      this.roofDone[j] = 1;
      this.water[j] = this.isWater(this.px[j], this.pz[j]) ? 1 : 0;
      try {
        _v.set(this.px[j], this.py[j], this.pz[j]);
        const hit = ctx.physics.raycast(_v, _down, agl + 2, groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC));
        if (hit) {
          const y = this.py[j] - hit.toi;
          if (y > this.gy[j] + 0.3) {
            this.gy[j] = y;
            const body = hit.collider.parent();
            if (body && body.isDynamic()) {
              this.rideH[j] = body.handle;
              const t = body.translation(_rt);
              this.rox[j] = this.px[j] - t.x;
              this.roz[j] = this.pz[j] - t.z;
            }
          }
        }
      } catch {
        /* physics */
      }
    }
    if (this.py[j] <= this.gy[j] + (this.water[j] ? -0.6 : 0)) this.touchDown(j);
  }

  private cutAway(j: number): void {
    // the tangled main flutters off, the reserve (cream) opens
    this.releaseLoose(j, -2);
    const k = this.wrapWith[j];
    this.wrapWith[j] = -1;
    if (k >= 0 && this.wrapWith[k] === j) this.wrapWith[k] = -1;
    this.st[j] = S.Canopy;
    this.deploy[j] = 0;
    this.canopyCol[j] = 0xfff4e0;
    _v.set(this.px[j], this.py[j] + 5, this.pz[j]);
    this.ctx.audio.cineSkyRecord?.flutter(_v, 0.8);
    this.ctx.audio.cineSkyRecord?.snap(_v, 0.7);
  }

  /** A loose canopy (cut-away / torn off a wing) from jumper j's current canopy pose. follow: -2 none, -1 player, ≥ 0 sky id. */
  private releaseLoose(j: number, follow: number, ox = 0, oy = 0, oz = 0): void {
    const i = this.lNext;
    this.lNext = (i + 1) % LOOSE;
    this.lX[i] = this.px[j];
    this.lY[i] = this.py[j] + SR.canopy.lineLen + 1.4;
    this.lZ[i] = this.pz[j];
    this.lVX[i] = this.vx[j];
    this.lVY[i] = this.vy[j] * 0.5;
    this.lVZ[i] = this.vz[j];
    this.lT[i] = 0;
    this.lFollow[i] = follow;
    this.lOX[i] = ox;
    this.lOY[i] = oy;
    this.lOZ[i] = oz;
    this.lOn[i] = 1;
    this.lCol[i] = this.canopyCol[j];
  }

  private touchDown(j: number): void {
    const ctx = this.ctx;
    this.st[j] = S.Landed;
    this.tS[j] = 0;
    this.py[j] = this.gy[j] - (this.water[j] ? 1.2 : 0);
    this.vx[j] = this.vy[j] = this.vz[j] = 0;
    this.yaw[j] = this.heading[j];
    _v.set(this.px[j], this.py[j] + 1, this.pz[j]);
    if (this.water[j]) {
      this.setClip(j, CLIP.flail);
      try {
        ctx.fx.splash?.({ position: _v, velocity: _w.set(0, -5, 0), size: 0.6 });
      } catch {
        /* fx */
      }
    } else {
      this.setClip(j, CLIP.run);
      if (len2(this.px[j] - this.target.x, this.pz[j] - this.target.z) < 160) ctx.audio.cineSkyRecord?.cheer(_v, 0.6);
    }
    if (len2(this.px[j] - this.target.x, this.pz[j] - this.target.z) < 200 && Math.random() < 0.08) {
      try {
        ctx.npcs.cheerAway?.(_v, 0, 3, 220);
      } catch {
        /* crowds */
      }
    }
  }

  private landed(j: number, dt: number): void {
    const t = this.tS[j];
    // riding a car roof
    if (this.rideH[j] >= 0) {
      const b = this.ctx.physics.world.getRigidBody(this.rideH[j]);
      if (b && t < 25) {
        const p = b.translation(_rt);
        this.px[j] = p.x + this.rox[j];
        this.pz[j] = p.z + this.roz[j];
      } else this.rideH[j] = -1;
    }
    if (this.water[j]) {
      if (t > 3 && this.clipA[j] !== CLIP.wave) this.setClip(j, CLIP.wave);
    } else if (t < 1.1) {
      // the two-step run-out
      this.px[j] += Math.sin(this.yaw[j]) * 2.4 * dt;
      this.pz[j] += Math.cos(this.yaw[j]) * 2.4 * dt;
    } else if (this.clipA[j] === CLIP.run) this.setClip(j, j % 3 === 0 ? CLIP.cheer : CLIP.wave);
    if (t > SR.land.stayS) this.st[j] = S.Gone;
  }

  private splat(j: number): void {
    this.st[j] = S.Gone;
    _v.set(this.px[j], this.gy[j] + 0.3, this.pz[j]);
    try {
      this.ctx.fx.dust(_v, 1.2);
    } catch {
      /* fx */
    }
  }

  private isWater(x: number, z: number): boolean {
    try {
      return this.ctx.world.isDeepWater(x, z);
    } catch {
      return false;
    }
  }

  private groundAt(x: number, z: number): number {
    try {
      const y = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(y) ? y : 0;
    } catch {
      return 0;
    }
  }

  // ───────────────────────────── breaking it ─────────────────────────────
  /** Whoever moves through the sky near the record: the player (any mode) + real sky planes (not our ships). */
  private collectHitters(dt: number): void {
    this.hN = 0;
    const ctx = this.ctx;
    if (this.phase === 'inbound') return;
    const reach = this.radius + 40;
    const fieldR = this.radius * 3 + 400;
    const yTop = this.cy + 60;
    // the player
    if (this.joinSt !== 'docked' && this.joinSt !== 'door') {
      ctx.control.handoff(_ho);
      const p = _ho.position, v = _ho.velocity;
      const rel = len3(v.x, v.y - this.cvy, v.z);
      if (rel > 14 && p.y < yTop && len2(p.x - this.cx, p.z - this.cz) < fieldR) {
        const mode = ctx.game.mode as string;
        this.addHitter(p.x, p.y, p.z, v.x, v.y, v.z, mode === 'plane' ? 7.5 : mode === 'foot' ? 1.6 : 3.2, -1);
      }
    }
    // sky traffic (wrecks of our own ships too)
    const sky = ctx.skyTraffic;
    if (sky) {
      const all = sky.all();
      for (let i = 0; i < all.length && this.hN < MAX_HITTERS; i++) {
        const pl = all[i];
        let ours = false;
        for (const s of this.ships.list) if (s.id === pl.id && !s.down) ours = true;
        if (ours) continue;
        const p = pl.visual.root.position;
        if (p.y > yTop || len2(p.x - this.cx, p.z - this.cz) > fieldR) continue;
        this.addHitter(p.x, p.y, p.z, pl.vel.x, pl.vel.y, pl.vel.z, Math.max(3, pl.visual.dims.span * 0.45), pl.id);
      }
    }
    // wake + slow-mo for a fast pass through the picture
    for (let h = 0; h < this.hN; h++) {
      const sp = len3(this.hVX[h], this.hVY[h], this.hVZ[h]);
      if (sp < 60) continue;
      const d = this.segDist(h, this.cx, this.cy, this.cz, dt);
      if (d > reach) continue;
      if (this.time - this.wakeT > 1.2) {
        this.wakeT = this.time;
        const ux = this.hVX[h] / sp, uy = this.hVY[h] / sp, uz = this.hVZ[h] / sp;
        const x = this.hX[h], y = this.hY[h] + HIP, z = this.hZ[h];
        this.trails!.wake(x - ux * 260, y - uy * 260, z - uz * 260, x + ux * 120, y + uy * 120, z + uz * 120, 1);
        _v.set(x, y, z);
        ctx.audio.cineSkyRecord?.rip(_v, 1);
      }
      if (this.time - this.slowT > 8 && (this.phase === 'build' || this.phase === 'complete' || this.phase === 'second' || this.phase === 'exit')) {
        this.slowT = this.time;
        ctx.game.slowMo(0.25, 2.4);
        this.hitToastT = this.time + 1.2;
        this.lastHitCount = this.hits;
        try {
          ctx.features.director?.request({ position: _v.set(this.cx, this.cy, this.cz), kind: 'skyrecord.hole', radius: this.radius, duration: 4, score: 6 });
        } catch {
          /* director */
        }
      }
    }
  }

  private addHitter(x: number, y: number, z: number, vx: number, vy: number, vz: number, r: number, id: number): void {
    if (this.hN >= MAX_HITTERS) return;
    const h = this.hN++;
    this.hX[h] = x;
    this.hY[h] = y;
    this.hZ[h] = z;
    this.hVX[h] = vx;
    this.hVY[h] = vy;
    this.hVZ[h] = vz;
    this.hR[h] = r;
    this.hId[h] = id;
  }

  /** Distance from a point to hitter h's path this frame (end − v·dt → end). */
  private segDist(h: number, x: number, y: number, z: number, dt: number): number {
    const bx = this.hX[h], by = this.hY[h], bz = this.hZ[h];
    const ex = this.hVX[h] * dt * 1.2, ey = this.hVY[h] * dt * 1.2, ez = this.hVZ[h] * dt * 1.2;
    const ax = bx - ex, ay = by - ey, az = bz - ez;
    const L2 = ex * ex + ey * ey + ez * ez;
    let u = L2 > 1e-6 ? ((x - ax) * ex + (y - ay) * ey + (z - az) * ez) / L2 : 1;
    u = clamp(u, 0, 1);
    return len3(x - (ax + ex * u), y - (ay + ey * u), z - (az + ez * u));
  }

  /** Per jumper vs the hitters (bodies in freefall at the body, canopies at the canopy). */
  private hitTest(j: number, dt: number): void {
    if (this.hN === 0) return;
    const st = this.st[j];
    const canopy = st === S.Canopy || st === S.Wrapped;
    const x = this.px[j], z = this.pz[j];
    const y = canopy ? this.py[j] + SR.canopy.lineLen + 1 : this.py[j] + HIP;
    for (let h = 0; h < this.hN; h++) {
      const r = canopy ? Math.max(this.hR[h], SR.canopy.span * SR.canopy.planeR) : Math.max(this.hR[h], SR.hit.r);
      if (Math.abs(this.hY[h] - y) > r + Math.abs(this.hVY[h] * dt) + 30) continue;
      if (this.segDist(h, x, y, z, dt) > r) continue;
      if (canopy) this.canopyHit(j, h);
      else this.knock(j, this.hVX[h], this.hVY[h], this.hVZ[h], 1);
      return;
    }
  }

  /** Jumper j knocked out of the picture at the hitter's velocity: a C03 ragdoll (cap) or a flail on the instance. */
  knock(j: number, vx: number, vy: number, vz: number, hop: number): void {
    const st = this.st[j];
    if (st !== S.Free && st !== S.Docked && st !== S.Track && st !== S.Tumble) return;
    if (st === S.Tumble && this.tS[j] < 0.5) return; // just hit: still in the jet's path this frame
    const ctx = this.ctx;
    this.hits++;
    const r = Math.random;
    const sp = len3(vx, vy, vz);
    const k = Math.min(1, 70 / Math.max(1, sp)); // C03-friendly speeds, the rest is spin
    const nvx = this.vx[j] + vx * 0.6 * k + (r() - 0.5) * 8;
    const nvy = this.vy[j] + vy * 0.6 * k + (r() - 0.2) * 8;
    const nvz = this.vz[j] + vz * 0.6 * k + (r() - 0.5) * 8;
    this.breakLinks(j, vx, vz, sp);
    if (this.trails) this.trails.push(j, this.px[j], this.py[j] + HIP, this.pz[j], this.time);
    let rid = -1;
    if (ctx.ragdolls && this.ragUsed < SR.hit.ragdolls && this.dist[j] < 900) {
      try {
        bodyMatrix(_w.set(this.px[j], this.py[j], this.pz[j]), this.yaw[j], this.pitch[j], this.roll[j], _m);
        rid = ctx.ragdolls.launch({
          look: this.appearanceOf(j),
          from: { matrix: _m, clip: 'skydive', t: this.tA[j] },
          velocity: { x: nvx, y: nvy, z: nvz },
          spin: { x: (r() - 0.5) * 14, y: (r() - 0.5) * 10, z: (r() - 0.5) * 14 },
          source: 'plane',
          owner: { kind: 'none', lieTime: 12 },
        });
      } catch {
        rid = -1;
      }
    }
    if (rid >= 0) {
      this.ragUsed++;
      this.rag[j] = rid;
      this.st[j] = S.Ragdoll;
      this.trails?.stop(j);
    } else {
      this.st[j] = S.Tumble;
      this.tS[j] = 0;
      this.vx[j] = nvx;
      this.vy[j] = nvy;
      this.vz[j] = nvz;
      this.wx[j] = (r() - 0.5) * 12;
      this.wz[j] = (r() - 0.5) * 12;
      this.setClip(j, CLIP.flail);
    }
    if (this.brokenT < 0 && this.hits > Math.max(6, this.n * 0.06)) this.brokenT = this.time;
    // D01 impact at the jumper (rate-limited: a jet through 60 people is 60 thumps, not 60 applies)
    if (hop <= 1 && this.time - this.damageT > 0.08) {
      this.damageT = this.time;
      _v.set(this.px[j], this.py[j] + HIP, this.pz[j]);
      try {
        ctx.damage?.apply({ position: _v, radius: 1.5, impulse: 600, kind: 'impact', source: 'skyrecord' });
      } catch {
        /* damage */
      }
    }
  }

  /** Break j's links; neighbours get the ripple (0.12 s per hop, decaying jolt). */
  private breakLinks(j: number, vx: number, vz: number, sp: number): void {
    const L = this.links, dead = this.linkDead;
    if (!L || !dead || j >= L.start.length - 1) return;
    const H = SR.hit;
    const stamp = ++this.stamp;
    this.visit[j] = stamp;
    const hs = len2(vx, vz) || 1;
    const dx = sp > 1 ? vx / hs : 0, dz = sp > 1 ? vz / hs : 0;
    for (let e = L.start[j]; e < L.start[j + 1]; e++) {
      const li = L.edge[e];
      if (dead[li]) continue;
      dead[li] = 1;
      const o = L.adj[e];
      this.broken[o]++;
      this.broken[j]++;
      if (this.visit[o] !== stamp) {
        this.visit[o] = stamp;
        this.queueRipple(o, this.time + H.hop, H.jolt, 1, dx, dz);
      }
    }
  }

  private queueRipple(j: number, t: number, s: number, hop: number, dx: number, dz: number): void {
    const i = this.rpTail;
    const next = (i + 1) % RIPPLE_CAP;
    if (next === this.rpHead) return; // full: drop
    this.rpJ[i] = j;
    this.rpT[i] = t;
    this.rpS[i] = s;
    this.rpH[i] = hop;
    this.rpDx[i] = dx;
    this.rpDz[i] = dz;
    this.rpTail = next;
  }

  private ripples(): void {
    const H = SR.hit;
    const L = this.links;
    let guard = 0;
    while (this.rpHead !== this.rpTail && guard++ < 600) {
      const i = this.rpHead;
      if (this.rpT[i] > this.time) break; // FIFO with non-decreasing due times: the rest waits too
      this.rpHead = (i + 1) % RIPPLE_CAP;
      const j = this.rpJ[i];
      const s = this.rpS[i];
      const hop = this.rpH[i];
      const st = this.st[j];
      if (st === S.Docked || st === S.Free) {
        const r = Math.random;
        this.jvx[j] += this.rpDx[i] * s + (r() - 0.5) * s;
        this.jvy[j] += (r() - 0.3) * s * 0.8;
        this.jvz[j] += this.rpDz[i] * s + (r() - 0.5) * s;
        this.roll[j] += (r() - 0.5) * 0.6;
        if (this.broken[j] >= 2) {
          // lost two grips: track away and pull early
          this.st[j] = S.Track;
          this.tS[j] = 0;
          this.vx[j] += this.jvx[j];
          this.vz[j] += this.jvz[j];
          this.deployAt[j] = this.time + 2.5 + r() * 2.5;
        }
      }
      if (L && hop < H.hops && j < L.start.length - 1) {
        const stamp = this.stamp;
        for (let e = L.start[j]; e < L.start[j + 1]; e++) {
          const o = L.adj[e];
          if (this.visit[o] === stamp) continue;
          this.visit[o] = stamp;
          this.queueRipple(o, this.time + H.hop, s * 0.6, hop + 1, this.rpDx[i], this.rpDz[i]);
        }
      }
    }
  }

  /** A plane through a canopy: it wraps the wing (follows it 3 s), the jumper goes flying. */
  private canopyHit(j: number, h: number): void {
    const id = this.hId[h];
    const fx = this.px[j] - this.hX[h], fy = this.py[j] + SR.canopy.lineLen + 1 - this.hY[h], fz = this.pz[j] - this.hZ[h];
    this.releaseLoose(j, id, fx * 0.5, fy * 0.5, fz * 0.5);
    this.st[j] = S.Track;
    this.knock(j, this.hVX[h] * 0.5, this.hVY[h] * 0.5, this.hVZ[h] * 0.5, 1);
    if (this.st[j] === S.Tumble) this.deployAt[j] = this.time + 1e9; // no second canopy: reserve below
    _v.set(this.hX[h], this.hY[h], this.hZ[h]);
    this.ctx.audio.cineSkyRecord?.flutter(_v, 1);
    if (id >= 0) {
      try {
        this.ctx.skyTraffic?.damage(id, 'wingL', 4, 'impact');
      } catch {
        /* sky */
      }
    }
  }

  /** Canopy ↔ canopy wraps (grid 12 m, ≤ 2 checks per canopy per frame) + hitter tests for everyone. */
  private canopyContacts(dt: number): void {
    const C = SR.canopy;
    const head = this.gHead;
    head.fill(-1);
    const g = C.grid;
    for (let j = 0; j < this.n; j++) {
      const st = this.st[j];
      if (st === S.Free || st === S.Docked || st === S.Track || st === S.Tumble || st === S.Canopy || st === S.Wrapped) this.hitTest(j, dt);
      if (this.st[j] !== S.Canopy || this.deploy[j] < 1) continue;
      const key = (((Math.floor(this.px[j] / g) * 73856093) ^ (Math.floor(this.py[j] / g) * 19349663) ^ (Math.floor(this.pz[j] / g) * 83492791)) >>> 0) & (GRID - 1);
      let o = head[key];
      let checks = 0;
      while (o >= 0 && checks < 2) {
        checks++;
        if (this.st[o] === S.Canopy && len3(this.px[o] - this.px[j], this.py[o] - this.py[j], this.pz[o] - this.pz[j]) < C.wrapR) {
          if (this.py[j] - this.gy[j] > C.cutAgl + 80) {
            this.st[j] = this.st[o] = S.Wrapped;
            this.wrapWith[j] = o;
            this.wrapWith[o] = j;
            _v.set(this.px[j], this.py[j] + 7, this.pz[j]);
            this.ctx.audio.cineSkyRecord?.flutter(_v, 0.9);
          }
          break;
        }
        o = this.gNext[o];
      }
      this.gNext[j] = head[key];
      head[key] = j;
    }
  }

  /** Loose canopies: follow a wing for a while, then flutter down. */
  private loose(dt: number): void {
    const C = SR.canopy;
    for (let i = 0; i < LOOSE; i++) {
      if (!this.lOn[i]) continue;
      this.lT[i] += dt;
      const f = this.lFollow[i];
      if (f > -2 && this.lT[i] < C.wingWrapS) {
        let ok = false;
        if (f === -1) {
          this.ctx.control.handoff(_ho);
          _v.copy(_ho.position);
          _w.copy(_ho.velocity);
          ok = true;
        } else {
          const p = this.ctx.skyTraffic?.byId(f);
          if (p) {
            _v.copy(p.visual.root.position);
            _w.copy(p.vel);
            ok = true;
          }
        }
        if (ok) {
          this.lX[i] = _v.x + this.lOX[i];
          this.lY[i] = _v.y + this.lOY[i];
          this.lZ[i] = _v.z + this.lOZ[i];
          this.lVX[i] = _w.x;
          this.lVY[i] = _w.y;
          this.lVZ[i] = _w.z;
          continue;
        }
        this.lFollow[i] = -2;
      }
      // flutter: heavy drag, sink 6–9 m/s, swing
      const k = Math.min(1, dt * 0.9);
      this.lVX[i] += (GLOBAL_UNIFORMS.uWind.value.x - this.lVX[i]) * k;
      this.lVZ[i] += (GLOBAL_UNIFORMS.uWind.value.z - this.lVZ[i]) * k;
      this.lVY[i] = approach(this.lVY[i], -7, dt * 12);
      this.lX[i] += this.lVX[i] * dt;
      this.lY[i] += this.lVY[i] * dt;
      this.lZ[i] += this.lVZ[i] * dt;
      if (this.lT[i] > 40 || this.lY[i] < this.groundY - 50) this.lOn[i] = 0;
    }
  }

  /** D01: blasts scatter the picture radially; impacts / bullets knock the nearest. */
  private onDamage(inp: { position: THREE.Vector3; radius: number; kind: string; source?: string }): void {
    if (this.phase === 'off' || inp.source === 'skyrecord') return;
    const p = inp.position;
    const H = SR.hit;
    if (inp.kind === 'explosion') {
      const R = Math.max(8, inp.radius * H.blastScale);
      for (let j = 0; j < this.n; j++) {
        const st = this.st[j];
        if (st === S.Off || st === S.Aboard || st === S.Gone || st === S.Ragdoll || st === S.Landed) continue;
        const dx = this.px[j] - p.x, dy = this.py[j] + HIP - p.y, dz = this.pz[j] - p.z;
        const d = len3(dx, dy, dz);
        if (d > R) continue;
        const s = (H.blastV * (1 - d / R)) / Math.max(1, d);
        if (st === S.Canopy || st === S.Wrapped) {
          this.releaseLoose(j, -2);
          this.st[j] = S.Track;
        }
        this.knock(j, dx * s, dy * s + 6, dz * s, 1);
      }
    } else if (inp.kind === 'impact' || inp.kind === 'bullet' || inp.kind === 'beam') {
      const r = inp.kind === 'bullet' ? 1.2 : Math.max(2, inp.radius);
      for (let j = 0; j < this.n; j++) {
        const st = this.st[j];
        if (st !== S.Free && st !== S.Docked && st !== S.Track) continue;
        if (len3(this.px[j] - p.x, this.py[j] + HIP - p.y, this.pz[j] - p.z) < r) this.knock(j, 0, -5, 0, 1);
      }
    }
  }

  // ───────────────────────────── phases ─────────────────────────────
  private setPhase(p: RecordPhase): void {
    this.phase = p;
    this.phaseT = 0;
    this.ctx.events.emit('skyrecord.phase', { phase: p, docked: this.docked, n: this.n });
  }

  private phases(): void {
    const F = SR.formation;
    const ctx = this.ctx;
    const agl = this.agl();
    if (this.phase === 'build' || this.phase === 'exit') {
      const expect = Math.max(1, this.n - this.hits);
      if (this.phase === 'build' && (this.docked >= expect * F.complete || (agl < F.completeAgl && this.docked > expect * 0.5))) {
        this.setPhase('complete');
        this.completeT = this.time;
        this.complete();
      }
    } else if (this.phase === 'complete' && this.time - this.completeT > F.transitionS && this.brokenT < 0 && agl > F.breakAgl + 500) {
      // second point: half the links let go, everyone re-slots into the second picture
      this.setPhase('second');
      for (let j = 0; j < this.n; j++) {
        this.sx[j] = this.bx[j];
        this.sz[j] = this.bz[j];
        if (this.st[j] === S.Docked && (j & 1) === 0) {
          this.st[j] = S.Free;
          this.tS[j] = 0;
        }
      }
      // the other half follows a beat later (a breathing transition)
      this.secondT = this.time + 1.2;
      ctx.events.emit('toast', { text: `🔄 Second point: ${this.shape} → ${secondShape(this.shape)}`, ms: 2200 });
    }
    if (this.phase === 'second' && this.secondT > 0 && this.time >= this.secondT) {
      this.secondT = -1;
      for (let j = 0; j < this.n; j++)
        if (this.st[j] === S.Docked) {
          this.st[j] = S.Free;
          this.tS[j] = 0;
        }
    }
    if (this.phase === 'second' && !this.secondDone && this.secondT < 0 && this.docked >= Math.max(1, this.n - this.hits) * F.complete) {
      this.secondDone = true;
      ctx.events.emit('toast', { text: `✨ Second point complete · ${this.docked}-way ${secondShape(this.shape)}`, ms: 2400 });
      this.chip?.flash();
    }
    const live = this.phase === 'build' || this.phase === 'complete' || this.phase === 'second' || this.phase === 'exit';
    if (live && this.t0 >= 0 && (agl <= F.breakAgl || (this.brokenT >= 0 && this.time - this.brokenT > F.brokenBreakS))) this.breakoff();
    if (this.phase === 'breakoff' && this.phaseT > F.trackS + F.rippleS + 2) this.setPhase('canopy');
    if (this.phase === 'canopy' || this.phase === 'done') {
      let any = false;
      for (let j = 0; j < this.n; j++) {
        const st = this.st[j];
        if (st !== S.Gone && st !== S.Off && st !== S.Ragdoll) {
          any = true;
          break;
        }
      }
      if (this.phase === 'canopy' && this.canopyN === 0 && this.phaseT > 5) this.setPhase('done');
      if (!any && this.phaseT > 3) this.end();
    }
    // hits report after the slow-mo
    if (this.hitToastT > 0 && this.time >= this.hitToastT) {
      this.hitToastT = -1;
      const n = this.hits - this.lastHitCount;
      if (n > 0) ctx.events.emit('toast', { text: `💥 ${n} jumpers knocked out of the record · the picture tears`, ms: 2600 });
    }
  }
  private secondT = -1;

  /** The record stands: photo, sound, chip, camera. */
  private complete(): void {
    const ctx = this.ctx;
    const n = this.docked;
    ctx.events.emit('skyrecord.complete', { position: _v.set(this.cx, this.cy, this.cz), docked: n, n: this.n });
    ctx.events.emit('toast', { text: `🏆 WORLD RECORD · ${n}-WAY ${this.shape === 'word' ? `"${this.word}"` : this.shape.toUpperCase()} at ${Math.round(this.agl())} m`, ms: 3200 });
    this.chip?.flash();
    if (SR.photo.enabled && len3(_cam.x - this.cx, _cam.y - this.cy, _cam.z - this.cz) < 9000) this.takePhoto();
    else ctx.audio.cineSkyRecord?.whoop(_v.set(this.cx, this.cy, this.cz), 1);
    try {
      ctx.features.director?.request({ position: _v.set(this.cx, this.cy, this.cz), kind: 'skyrecord.complete', radius: this.radius * 1.4, duration: 5, score: 5 });
    } catch {
      /* director */
    }
  }

  takePhoto(): string {
    if (this.phase === 'off') return 'error: no record in the sky';
    const d = new Date();
    const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    const title = `WORLD RECORD · ${Math.max(this.docked, 1)}-WAY`;
    const line = `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()} · ${Math.round(this.agl())} m · ${this.shape === 'word' ? `"${this.word}"` : this.shape}`;
    if (!this.photoFx.take(title, line, SR.photo.holdS)) return 'error: a photo is already showing';
    this.ctx.audio.cineSkyRecord?.shutter(_cam);
    return `📸 ${title}`;
  }

  /** Breakoff: everyone tracks out in a starburst, canopies bloom in a ripple from the outside in. */
  breakoff(): string {
    if (this.phase === 'off') return 'error: no record in the sky';
    if (this.phase === 'breakoff' || this.phase === 'canopy' || this.phase === 'done') return 'already broken off';
    const F = SR.formation;
    this.setPhase('breakoff');
    let rmax = 1;
    for (let j = 0; j < this.n; j++) rmax = Math.max(rmax, len2(this.px[j] - this.cx, this.pz[j] - this.cz));
    for (let j = 0; j < this.n; j++) {
      const st = this.st[j];
      if (st === S.Aboard) {
        // never made it out: the ship flies on with them (they ride home)
        this.st[j] = S.Gone;
        continue;
      }
      if (st !== S.Free && st !== S.Docked && st !== S.Tumble && st !== S.Track) continue;
      const r = len2(this.px[j] - this.cx, this.pz[j] - this.cz) / rmax;
      const at = this.time + F.trackS + F.rippleS * (1 - r) + Math.random() * 0.4;
      if (st !== S.Tumble) {
        this.st[j] = S.Track;
        this.tS[j] = 0;
      }
      this.deployAt[j] = Math.min(this.deployAt[j], at);
    }
    for (let s = 0; s < this.ships.list.length; s++) this.shipNext[s] = this.shipStart[s + 1];
    this.ctx.events.emit('toast', { text: '💫 BREAKOFF · a starburst of smoke · canopies in 5 s', ms: 2400 });
    this.ctx.audio.cineSkyRecord?.whoop(_v.set(this.cx, this.cy, this.cz), 0.7);
    try {
      this.ctx.features.director?.request({ position: _v.set(this.cx, this.cy - 200, this.cz), kind: 'skyrecord.bloom', predictedAt: F.trackS, radius: this.radius * 3, duration: 6, score: 5 });
    } catch {
      /* director */
    }
    return '💫 breakoff: tracking out, the canopies bloom in a ripple from the outside in';
  }

  // ───────────────────────────── render ─────────────────────────────
  private render(dt: number): void {
    const T = SR.trail;
    const R = SR.render;
    const C = SR.canopy;
    const bodies = this.bodies;
    const tr = this.trails!;
    const cn = this.canopies!;
    const night = this.night || GLOBAL_UNIFORMS.uNight.value > 0.5;
    bodies?.begin(_cam, R.lod0, R.lod1);
    cn.begin();
    // the nearest canopies get lines: a distance threshold from last frame's spread
    let lineD = 0;
    {
      let nearCount = 0;
      lineD = 140;
      for (let j = 0; j < this.n && nearCount <= C.lines; j++) if ((this.st[j] === S.Canopy || this.st[j] === S.Wrapped) && this.dist[j] < 140) nearCount++;
      if (nearCount > C.lines) lineD = 70;
    }
    for (let j = 0; j < this.n; j++) {
      const st = this.st[j];
      if (st === S.Off || st === S.Aboard || st === S.Gone || st === S.Ragdoll) {
        tr.head(j, 0, -1e5, 0, 0);
        continue;
      }
      const x = this.px[j], y = this.py[j], z = this.pz[j];
      const d = len3(x - _cam.x, y + 1 - _cam.y, z - _cam.z);
      this.dist[j] = d;
      _w.set(x, y, z);
      if (st === S.Canopy || st === S.Wrapped || (st === S.Landed && this.deploy[j] > 0)) {
        let deploy = this.deploy[j];
        if (st === S.Landed) {
          // collapse on the ground / water: flat, drifting forward
          const k = Math.min(1, this.tS[j] / 1.6);
          deploy = 1;
          canopyPose(_w, this.heading[j], 0, deploy, this.time, C.lineLen, _c, _q, _s, _m);
          _c.y = approach(_c.y, this.gy[j] + 0.25, (C.lineLen + 2) * k);
          _c.x += Math.sin(this.heading[j]) * 4 * k;
          _c.z += Math.cos(this.heading[j]) * 4 * k;
          _e.set(0, this.heading[j], 0, 'YZX');
          _q.setFromEuler(_e);
          _s.set(1 + 0.2 * k, 1 - 0.9 * k, 1 + 0.3 * k);
          cn.set(_c, _q, _s, this.canopyCol[j], d, false);
          bodyMatrix(_w, this.yaw[j], 0, 0, _m, true);
        } else {
          if (st === S.Wrapped) {
            canopyPose(_w, this.heading[j] * 1.7, this.bank[j], 1, this.time, C.lineLen * 0.6, _c, _q, _s, _m, 0.9);
            _s.set(0.55, 0.7, 0.6 + 0.15 * Math.sin(this.time * 19 + j));
          } else canopyPose(_w, this.heading[j], this.bank[j], deploy, this.tS[j], C.lineLen, _c, _q, _s, _m);
          cn.set(_c, _q, _s, this.canopyCol[j], d, d < lineD);
        }
        bodies?.add(_m, this.look, j * LOOK_N, this.clipA[j], this.tA[j], this.clipB[j], this.tB[j], this.wB[j], d);
        tr.head(j, x, y + HIP, z, night && st !== S.Landed ? 2 : 0);
        continue;
      }
      if (st === S.Landed) {
        bodyMatrix(_w, this.yaw[j], 0, 0, _m, true);
        bodies?.add(_m, this.look, j * LOOK_N, this.clipA[j], this.tA[j], this.clipB[j], this.tB[j], this.wB[j], d);
        tr.head(j, x, y, z, 0);
        continue;
      }
      // freefall bodies (lying clips pivot about the hip)
      if (st !== S.Tumble) this.setClip(j, CLIP.skydive);
      bodyMatrix(_w, this.yaw[j], this.pitch[j], this.roll[j], _m);
      bodies?.add(_m, this.look, j * LOOK_N, this.clipA[j], this.tA[j], this.clipB[j], this.tB[j], this.wB[j], d);
      tr.head(j, x, y + HIP, z, 1);
    }
    // loose canopies
    for (let i = 0; i < LOOSE; i++) {
      if (!this.lOn[i]) continue;
      _c.set(this.lX[i], this.lY[i], this.lZ[i]);
      _e.set(0.6 + Math.sin(this.lT[i] * 3 + i) * 0.5, this.lT[i] * 1.3 + i, Math.sin(this.lT[i] * 2.3) * 0.8, 'YZX');
      _q.setFromEuler(_e);
      const fl = Math.sin(this.lT[i] * 17 + i) * 0.12;
      _s.set(0.5 + fl, 0.4, 0.55 - fl);
      cn.set(_c, _q, _s, this.lCol[i], len3(_c.x - _cam.x, _c.y - _cam.y, _c.z - _cam.z), false);
    }
    bodies?.end();
    cn.sync();
    const camFar = this.ctx.engine.camera.far;
    tr.look(T.points * T.step, T.width, T.grow, T.alpha, T.wind, this.ctx.quality.isMobile ? 420 : 620);
    tr.update(this.time, dt, camFar, night ? SR.night.led : 0, night && SR.night.flare > 0, true);
    // the free slot glow
    if (this.slotGlow) {
      const on = this.joinSt === 'free' && this.pj >= 0;
      this.slotGlow.visible = on;
      if (on) {
        this.slotWorld(this.pj, this.slotGlow.position);
        this.slotGlow.position.y += HIP;
        const s = 2.2 + Math.sin(this.time * 6) * 0.4;
        this.slotGlow.scale.set(s, s, s);
        this.slotGlow.quaternion.copy(this.ctx.engine.camera.quaternion);
      }
    }
  }

  private sounds(): void {
    const A = this.ctx.audio.cineSkyRecord;
    if (!A) return;
    // nearest ship drone
    let best: Ship | null = null;
    let bd = Infinity;
    for (const s of this.ships.list) {
      if (s.down) continue;
      const d = s.pos.distanceToSquared(_cam);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    if (best && !best.released) A.ships(best.pos, 1);
    // the wind bed: everyone falling, louder near
    const falling = this.phase === 'exit' || this.phase === 'build' || this.phase === 'complete' || this.phase === 'second' || this.phase === 'breakoff';
    if (falling) {
      const d = len3(_cam.x - this.cx, _cam.y - this.cy, _cam.z - this.cz);
      _v.set(this.cx, this.cy, this.cz);
      A.windBed(_v, clamp(1 - d / 3000, 0, 1) * clamp(this.alive / 50, 0.2, 1));
    }
  }

  private labelT = 0;
  private label(): void {
    if (!this.chip) return;
    // 4 Hz: the text is a fresh string
    if (this.time < this.labelT) return;
    this.labelT = this.time + 0.25;
    const a = Math.max(0, Math.round(this.agl()));
    const alt = a >= 1000 ? `${Math.floor(a / 1000)} ${String(a % 1000).padStart(3, '0')}` : `${a}`;
    let s: string;
    switch (this.phase) {
      case 'inbound':
        s = `${this.n}-WAY · ships inbound`;
        break;
      case 'exit':
      case 'build':
        s = `${this.n}-WAY ${this.docked}/${this.n} · ${alt} m`;
        break;
      case 'complete':
      case 'second':
        s = `${this.docked}-WAY ✓ ${alt} m`;
        break;
      case 'breakoff':
        s = `BREAKOFF ${alt} m`;
        break;
      default:
        s = `${this.canopyN} canopies · ${this.landedN} down`;
    }
    if (this.joinSt === 'free' && this.pj >= 0) {
      const w = this.ctx.walker as unknown as { worldPosition?: THREE.Vector3 } | undefined;
      const p = w?.worldPosition;
      if (p) {
        this.slotWorld(this.pj, _w);
        s = `YOUR SLOT ${Math.round(len3(p.x - _w.x, p.y - _w.y, p.z - _w.z))} m · ${s}`;
      }
    }
    if (s !== this.chipLabel) {
      this.chipLabel = s;
      this.chip.setLabel(s);
    }
  }

  // ───────────────────────────── world bits ─────────────────────────────
  private showMarker(on: boolean): void {
    const ctx = this.ctx;
    if (on && !this.marker) {
      // the drop zone: a 100 m pastel ring + cross, one merged mesh
      const R = SR.land.dropZoneR;
      const pos: number[] = [];
      const col: number[] = [];
      const ring = (r0: number, r1: number, c: THREE.Color) => {
        const seg = 64;
        for (let i = 0; i < seg; i++) {
          const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
          const p = [Math.cos(a0) * r0, Math.sin(a0) * r0, Math.cos(a0) * r1, Math.sin(a0) * r1, Math.cos(a1) * r1, Math.sin(a1) * r1, Math.cos(a1) * r0, Math.sin(a1) * r0];
          for (const k of [0, 1, 2, 0, 2, 3]) {
            pos.push(p[k * 2], 0, p[k * 2 + 1]);
            col.push(c.r, c.g, c.b);
          }
        }
      };
      const bar = (w: number, l: number, yaw: number, c: THREE.Color) => {
        const cs = Math.cos(yaw), sn = Math.sin(yaw);
        const q = [[-w, -l], [w, -l], [w, l], [-w, l]].map(([x, z]) => [x * cs - z * sn, x * sn + z * cs]);
        for (const k of [0, 2, 1, 0, 3, 2]) {
          pos.push(q[k][0], 0.02, q[k][1]);
          col.push(c.r, c.g, c.b);
        }
      };
      const coral = new THREE.Color(0xff7a6b), cream = new THREE.Color(0xfff4e0), aqua = new THREE.Color(0x5cc8d6);
      ring(R - 3, R, coral);
      ring(R * 0.55 - 2, R * 0.55, aqua);
      bar(3, R * 0.8, 0, cream);
      bar(3, R * 0.8, Math.PI / 2, cream);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.computeBoundingSphere();
      const m = new THREE.Mesh(g, sharedMaterial('skyrecord.dropzone', () => new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.85, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 })));
      m.renderOrder = 1;
      m.userData.owner = 'skyrecord';
      m.name = 'skyrecord-dropzone';
      this.marker = m;
      // the free-slot glow (additive disc, camera-facing)
      const gg = new THREE.CircleGeometry(1, 24);
      const gm = new THREE.Mesh(gg, sharedBasic({ color: 0xfff1a8, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false }));
      gm.userData.owner = 'skyrecord';
      gm.name = 'skyrecord-slot';
      gm.visible = false;
      gm.renderOrder = 4;
      this.slotGlow = gm;
    }
    if (!this.marker || !this.slotGlow) return;
    if (on) {
      this.marker.position.set(this.target.x, this.groundY + 0.25, this.target.z);
      ctx.engine.scene.add(this.marker, this.slotGlow);
    } else {
      this.marker.removeFromParent();
      this.slotGlow.removeFromParent();
    }
  }

  private addCrowd(): void {
    this.removeCrowd();
    try {
      const id = this.ctx.npcs.addCrowdArea?.({
        shape: { kind: 'rect', x: this.target.x, z: this.target.z + SR.land.dropZoneR + 18, hw: 40, hd: 10 },
        density: this.ctx.quality.isMobile ? 0.25 : 0.45,
        kind: 'plaza',
        facing: { x: this.target.x, z: this.target.z },
        festive: true,
      });
      this.crowdId = typeof id === 'number' ? id : -1;
    } catch {
      this.crowdId = -1;
    }
  }

  private removeCrowd(): void {
    if (this.crowdId < 0) return;
    try {
      this.ctx.npcs.removeCrowdArea?.(this.crowdId);
    } catch {
      /* crowds */
    }
    this.crowdId = -1;
  }

  private shift(dx: number, dz: number): void {
    for (let j = 0; j < this.n; j++) {
      this.px[j] -= dx;
      this.pz[j] -= dz;
    }
    for (let i = 0; i < LOOSE; i++) {
      this.lX[i] -= dx;
      this.lZ[i] -= dz;
    }
    this.cx -= dx;
    this.cz -= dz;
    this.target.x -= dx;
    this.target.z -= dz;
    this.ships.shift(dx, dz);
    this.trails?.shift(dx, dz);
    this.dockPose.pos.x -= dx;
    this.dockPose.pos.z -= dz;
  }

  // ───────────────────────────── info ─────────────────────────────
  centreOf(out: THREE.Vector3): THREE.Vector3 | null {
    if (this.phase === 'off') return null;
    return out.set(this.cx, this.cy, this.cz);
  }

  stats(): Record<string, unknown> {
    let free = 0, aboard = 0, ragdolls = 0, tumbling = 0, wrapped = 0, loose = 0;
    for (let j = 0; j < this.n; j++) {
      const st = this.st[j];
      if (st === S.Free) free++;
      else if (st === S.Aboard) aboard++;
      else if (st === S.Ragdoll) ragdolls++;
      else if (st === S.Tumble || st === S.Track) tumbling++;
      else if (st === S.Wrapped) wrapped++;
    }
    for (let i = 0; i < LOOSE; i++) loose += this.lOn[i];
    const r = (v: number) => Math.round(v);
    return {
      phase: this.phase, n: this.n, shape: this.shape, word: this.shape === 'word' ? this.word : undefined, night: this.night,
      agl: r(this.agl()), docked: this.docked, free, aboard, hits: this.hits, ragdolls, tracking: tumbling, canopies: this.canopyN,
      wrapped, loose, landed: this.landedN, ships: this.ships.list.length, shipsDown: this.ships.list.filter((s) => s.down).length,
      join: this.joinSt, photos: this.photoFx.taken, radius: r(this.radius),
    };
  }
}
