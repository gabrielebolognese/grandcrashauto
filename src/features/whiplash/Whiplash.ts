import * as THREE from 'three';
import type { RAPIER } from '../../core/Physics';
import { len3 } from '../../core/math';
import type { GameContext, HudButtonHandle, PlayerMode } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { PlayerVehicle } from '../../vehicle/PlayerVehicle';
import type { DestructibleHandle } from '../damage/types';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { FleetVehicleHandle } from '../fleet/types';
import type { BlastOpts } from '../../fx/blast/types';
import { Cable, type PoseLike } from './Cable';
import { anchorWorld, Chain, LINKED, type Head, type Link } from './Chain';
import { WHIP } from './config';
import { WhipSound } from './sound';
import { CLING } from '../clingtread/config';

export const OWNER = 'whiplash';

export interface WhipStats {
  on: boolean;
  links: number;
  lengthM: number;
  tipSpeed: number;
  tipKmh: number;
  bestTipKmh: number;
  cracks: number;
  softCracks: number;
  coupled: number;
  cuts: number;
  snakes: number;
  snakeLinks: number;
  reel: boolean;
  growing: number;
  /** N14-b: links gripping walls (Clingtread on), fuel fires lit this session, tanker bursts. */
  cling: boolean;
  fires: number;
  tankers: number;
}

/** N14-b `whiplash tune <key> <value>`: short key → CONFIG.features.whiplash field, sane range (saved). */
export const TUNE: Record<string, { field: keyof typeof WHIP; min: number; max: number; what: string }> = {
  assist: { field: 'whipAssist', min: 0, max: 120, what: 'whip assist (m/s² at the tip)' },
  tip: { field: 'crackAssist', min: 0.5, max: 4, what: 'last 3 links × assist' },
  yaw: { field: 'whipYawMax', min: 0.6, max: 5, what: 'assist cap × for hard yaw' },
  head: { field: 'torquePer10', min: 0, max: 2, what: 'head pull + per 10 links' },
  headcap: { field: 'torqueCap', min: 0, max: 4, what: 'head pull cap' },
  drive: { field: 'linkDrive', min: 0, max: 20, what: 'link drive (m/s²)' },
  brake: { field: 'linkBrake', min: 0, max: 20, what: 'link brake (m/s²)' },
  match: { field: 'matchGain', min: 0, max: 8, what: 'speed-match gain' },
  side: { field: 'linkSideGrip', min: 0.05, max: 1.5, what: 'link side grip × (towing)' },
  whipside: { field: 'linkSideGripWhip', min: 0.02, max: 1.5, what: 'link side grip × (flick)' },
  mass: { field: 'massScale', min: 0.1, max: 1.5, what: 'link mass ×' },
  ratio: { field: 'massRatioMax', min: 0.5, max: 12, what: 'max link mass / head mass' },
  cable: { field: 'cable', min: 0.8, max: 8, what: 'cable length (m, new links)' },
  ignite: { field: 'fuelIgnite', min: 5, max: 200, what: 'fuel ignite Δv (m/s)' },
  tanker: { field: 'tankerIgnite', min: 5, max: 200, what: 'tanker ignite Δv (m/s)' },
};

/** God menu "Chain feel" presets (tune keys). */
export const FEEL: Record<string, Record<string, number>> = {
  stable: { side: 0.95, whipside: 0.4, assist: 12, tip: 1.2, match: 3 },
  whip: { side: 0.7, whipside: 0.22, assist: 22, tip: 1.5, match: 2.2 },
  wild: { side: 0.35, whipside: 0.1, assist: 40, tip: 2.2, match: 1.4 },
};

interface WhipSave {
  tune?: Record<string, number>;
}

export interface IWhiplash {
  readonly on: boolean;
  setOn(on: boolean): string;
  readonly links: number;
  cut(): string;
  reel(on: boolean | null): string;
  grow(n: number): string;
  snakes(n?: number): string;
  readonly tipSpeed: number;
  readonly stats: WhipStats;
  command(args: string[]): string;
}

declare module '../../core/events' {
  interface GameEvents {
    'whiplash.couple': { count: number };
    'whiplash.cut': { count: number; speed: number };
    'whiplash.crack': { position: THREE.Vector3 };
    'whiplash.ignite': { position: THREE.Vector3; tanker: boolean };
  }
}

export const WHIP_DOC =
  'whiplash on|off|toggle · whiplash grow <n> (n random traffic cars coupled behind you, laid along the road you came from) · whiplash cut · whiplash reel on|off|auto · whiplash snakes [n] (every cruising AI car near you grows a 4–8 car tail; 0 = clear) · whiplash crack <m/s> (the tip speed that cracks, default 340) · whiplash tune [<key> <value>|reset] (live feel, saved: assist tip yaw head headcap drive brake match side whipside mass ratio cable ignite tanker) · whiplash feel stable|whip|wild · whiplash ignite [i] (set link i on fire, default the middle one) · whiplash status';

const MODES: readonly PlayerMode[] = ['car', 'bike', 'machine'] as PlayerMode[];

/** R04 traffic kind → fleet def. */
const KIND_DEF: Record<string, string> = {
  hatch: 'hatch', coupe: 'coupe2', muscle: 'muscle2', suv: 'suv2', taxi: 'taxi', van: 'van', bus: 'bus', limo: 'limo',
  partybus: 'bus', box: 'van', sedan: 'sedan', sports: 'sports', pickup: 'pickup', police: 'police',
};
/** `grow`: a rush-hour mix (a bus every so often, an ambulance, a school bus, an ice-cream van). */
const GROW_DEFS = [
  'sedan', 'hatch', 'taxi', 'wagon', 'van', 'sports', 'pickup', 'minivan', 'bus', 'cabrio', 'suv2', 'coupe2', 'police', 'muscle2',
  'sedan', 'taxi', 'schoolbus', 'hatch', 'limo', 'van', 'ambulance', 'rally', 'sedan', 'camper', 'icecream', 'wagon', 'decker', 'firetruck',
  'boxtruck', 'sedan', 'hatch', 'tow',
];

interface TrafficSimLike {
  queryNear(ax: number, az: number, r: number, out: number[]): number;
  kindId(i: number): string;
  remove(i: number): void;
  x: Float64Array;
  z: Float64Array;
  y: Float32Array;
  yaw: Float32Array;
  v?: Float32Array;
}

interface Snake {
  fv: FleetVehicle;
  head: Head;
  chain: Chain;
  /** Links still to spawn. */
  pending: number;
  age: number;
}

const TRAIL = 512;
const TRAIL_STEP = 1.5;
const _near: FleetVehicleHandle[] = [];
const _near2: FleetVehicleHandle[] = [];
const _ids: number[] = [];
const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _u = new THREE.Vector3();
const _w = new THREE.Vector3();
const _tail = new THREE.Vector3();
const _hc = new THREE.Vector3();
const _sp = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _lv = { x: 0, y: 0, z: 0 };
const _av = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const UP = new THREE.Vector3(0, 1, 0);
/** Touch samples round the head's box: (sx, sz) × half extents. */
const SAMPLES = [1, 1, -1, 1, 1, -1, -1, -1, 0, 1, 0, -1, 1, 0, -1, 0];

export class WhiplashSystem implements FeatureSystem, IWhiplash {
  readonly name = OWNER;
  private _on = false;
  readonly chain: Chain;
  readonly snakeList: Snake[] = [];
  private cable: Cable | null = null;
  readonly sound: WhipSound;
  private readonly head: Head = { body: null as unknown as RAPIER.RigidBody, rear: new THREE.Vector3(), centre: new THREE.Vector3(), half: new THREE.Vector3(), fv: null };
  private headOk = false;
  private coupled = 0;
  private cuts = 0;
  private cracks = 0;
  private softCracks = 0;
  private bestTip = 0;
  private clock = 0;
  private coupleT = 0;
  private trafficT = 0;
  private sweepT = 0;
  private sweepTick = 0;
  // grow queue (player chain): links left to spawn, arc distance (m) of the next car's front behind the head
  private growLeft = 0;
  private growS = 0;
  private growK = 0;
  // the head's trail (LOCAL xyz every 1.5 m): grown chains are laid along the road you came from
  private readonly trail = new Float32Array(TRAIL * 3);
  private trailHead = 0;
  private trailN = 0;
  // controls
  private reelT = 0;
  private reelForced: boolean | null = null;
  private reeling = false;
  private chordWas = false;
  // moments
  private slowT = 0;
  private crackCd = 0;
  private softCd = 0;
  private activateCd = 0;
  private fullT = 0;
  private readonly bats = new Map<number, number>();
  private readonly lotCd = new Map<string, number>();
  private secSet = '';
  private secLot = -1;
  private secR = 0;
  /** forEachSection callback: the first section whose footprint (+ secR) really contains the sweep point. */
  private readonly onSection = (set: string, lotId: number, s: { cx: number; cz: number; y: number; w: number; h: number; d: number; yaw: number }) => {
    if (this.secLot >= 0) return;
    if (_p.y > s.y + s.h + 1 || _p.y < s.y - 3) return;
    const dx = _p.x - s.cx, dz = _p.z - s.cz;
    const c = Math.cos(s.yaw), sn = Math.sin(s.yaw);
    const lx = dx * c + dz * sn, lz = -dx * sn + dz * c;
    if (Math.abs(lx) > s.w / 2 + this.secR || Math.abs(lz) > s.d / 2 + this.secR) return;
    this.secSet = set;
    this.secLot = lotId;
  };
  private facadeN = 0;
  /** D01 sweep filter: never the chain's own links, never the head. */
  private readonly skip = (h: DestructibleHandle): boolean => LINKED.has(h.spec.owner as FleetVehicleHandle) || h.spec.owner === this.ctx.vehicle || (!!h.spec.pushBody && h.spec.pushBody === this.head.body);
  // camera
  private camK = 1;
  private camSide = 1;
  private lookWas = false;
  // HUD
  private chip: HudButtonHandle | null = null;
  private btn: HudButtonHandle | null = null;
  private hudT = 0;
  private hudKey = '';
  private fires = 0;
  private tankers = 0;
  private store: { data: WhipSave; update(fn: (d: WhipSave) => void): void } | null = null;
  private readonly tuneDefaults: Record<string, number> = {};

  constructor(private ctx: GameContext) {
    this.sound = new WhipSound(ctx);
    this.chain = new Chain(ctx, 'player', this.sound);
    ctx.input.registerAction('whiplash.toggle', { label: 'Whiplash on / off (cars you touch couple on behind you)', keys: ['Equal'], touch: 'chip', modes: [...MODES] });
    this.chip = ctx.ui.addButton({ id: 'whiplash.chip', slot: 'chip', label: 'WHIP', icon: '🔗', modes: [...MODES], action: 'whiplash.toggle', active: () => this._on, priority: 3, touchOnly: true });
    this.btn = ctx.ui.addButton({
      id: 'whiplash.whip', slot: 'r5', label: 'WHIP', icon: '⛓️', modes: [...MODES], priority: 4, touchOnly: true,
      visible: () => this._on,
      onPress: () => void this.toast(this.setOn(!this._on)),
      onLongPress: () => void this.toast(this.chain.count ? this.cut() : this.setOn(false)),
      longPressMs: 500,
    });
  }

  init(): void {
    const { ctx } = this;
    this.cable = new Cable(ctx);
    ctx.events.on('carReset', () => this.drop());
    ctx.events.on('carSpawned', () => this.drop());
    ctx.events.on('modeChanged', ({ mode }) => {
      if (!MODES.includes(mode)) this.drop();
    });
    ctx.events.on('physicsBudget.cleanup', () => {
      this.drop();
      this.clearSnakes();
    });
    // N14-b: Clingtread let go = the whole chain drops off the wall with you (a necklace falling down a tower)
    ctx.events.on('clingtread.letGo', () => this.chain.letGo(CLING.regrip));
    // N14-b: saved live tuning
    const W = WHIP as unknown as Record<string, number>;
    for (const k in TUNE) this.tuneDefaults[k] = W[TUNE[k].field as string];
    try {
      this.store = ctx.save.feature<WhipSave>('whiplash', {});
      const tune = this.store.data.tune;
      if (tune) for (const k in tune) if (TUNE[k] && Number.isFinite(tune[k])) W[TUNE[k].field as string] = tune[k];
    } catch {
      this.store = null;
    }
    ctx.events.on('originShift', ({ delta }) => {
      const t = this.trail;
      for (let i = 0; i < TRAIL; i++) {
        t[i * 3] -= delta.x;
        t[i * 3 + 2] -= delta.z;
      }
    });
  }

  // ─────────────────────────────── API ───────────────────────────────
  get on(): boolean {
    return this._on;
  }

  get links(): number {
    return this.chain.count;
  }

  get tipSpeed(): number {
    return this.chain.tipSpeed;
  }

  setOn(on: boolean): string {
    if (on === this._on) return on ? 'whiplash already on' : 'whiplash already off';
    this._on = on;
    this.sound.chirp(on);
    if (!on) {
      const n = this.chain.count;
      if (n) this.cut();
      this.growLeft = 0;
      return n ? `whiplash off (${n} cars cut loose)` : 'whiplash off';
    }
    return 'whiplash on: touch cars to couple them, turn hard to whip, Q+E (pad LB+RB) to CUT';
  }

  private toast(text: string): void {
    this.ctx.events.emit('toast', { text: text.replace(/^error: /, '⚠️ ').replace(/^whiplash /, '⛓️ Whiplash '), ms: 1600 });
  }

  /** Reset / Become / respawn: the chain lets go quietly. */
  private drop(): void {
    if (this.chain.count) this.chain.cutFrom(0, false);
    this.growLeft = 0;
    this.trailN = 0;
    this.reelT = 0;
  }

  cut(): string {
    const ch = this.chain;
    const n = ch.count;
    if (!n) return 'error: no chain to cut';
    let fast = 0;
    let top = 0;
    for (const l of ch.links) {
      if (l.speed >= WHIP.cutBigSpeed) fast++;
      if (l.speed > top) top = l.speed;
    }
    const at = _p.copy(ch.centroid);
    ch.cutFrom(0, true);
    this.growLeft = 0;
    this.cuts++;
    this.sound.cut(n);
    this.ctx.events.emit('whiplash.cut', { count: n, speed: top });
    this.ctx.events.emit('vibrate', { pattern: [30, 30, 60] });
    if (fast >= WHIP.cutBigLinks) {
      this.slowMo(WHIP.cutSlowmo, WHIP.cutSlowmoS);
      this.director(at, 'whiplash.cut', 3.2, 2.2, 30 + n);
      this.ctx.events.emit('bigMoment', { position: at.clone(), score: Math.min(3, 1.2 + fast / 15), kind: 'whiplash.cut', radius: 20 + n });
    }
    return `CUT: ${n} cars fly (${fast} faster than ${Math.round(WHIP.cutBigSpeed * 3.6)} km/h, top ${Math.round(top * 3.6)} km/h)`;
  }

  reel(on: boolean | null): string {
    this.reelForced = on;
    return on === null ? 'reel: hold the handbrake while stopped' : on ? 'reeling the chain in' : 'reel off';
  }

  grow(n: number): string {
    const want = Math.max(0, Math.floor(n));
    if (!want) return 'error: whiplash grow <n>';
    if (!this.ctx.fleet) return 'error: no fleet';
    if (!this.headOk) this.headOk = this.resolveHead();
    if (!this.headOk) return 'error: drive a car (or a bike / machine) first';
    if (!this._on) this.setOn(true);
    const room = Math.max(0, this.maxLinks() - this.chain.count - this.growLeft);
    const add = Math.min(want, room);
    if (!add) return 'error: chain full';
    if (this.growLeft === 0) {
      // the next car's front: behind the current tail along the trail
      let s = this.head.half.z + WHIP.cable * 0.9;
      for (const l of this.chain.links) s += l.fv.half.z * 2 + WHIP.cable * 0.9;
      this.growS = s;
    }
    this.growLeft += add;
    return `growing ${add} cars behind you${add < want ? ` (capped at ${this.maxLinks()})` : ''}`;
  }

  snakes(n?: number): string {
    const fleet = this.ctx.fleet as unknown as { vehicles?: FleetVehicle[] } | undefined;
    if (!fleet?.vehicles) return 'error: no fleet';
    const count = Math.max(0, Math.min(6, Math.floor(n ?? WHIP.snakes)));
    if (count === 0) {
      const k = this.snakeList.length;
      this.clearSnakes();
      return `snakes cleared (${k})`;
    }
    if (this.ctx.quality.isMobile) return 'error: AI snakes are a desktop feature (physics budget)';
    const me = this.ctx.vehicle.state.position;
    const cands: FleetVehicle[] = [];
    const r2 = WHIP.snakeRange * WHIP.snakeRange;
    for (const fv of fleet.vehicles) {
      if (fv.ai !== 'cruise' || !Chain.eligible(fv, this.headOk ? this.head.body : null)) continue;
      if (fv.position.distanceToSquared(me) > r2) continue;
      cands.push(fv);
    }
    cands.sort((a, b) => a.position.distanceToSquared(me) - b.position.distanceToSquared(me));
    let made = 0;
    for (const fv of cands) {
      if (this.snakeList.length >= count) break;
      const head: Head = { body: fv.body!, rear: new THREE.Vector3(0, fv.colY, -fv.half.z + 0.05), centre: new THREE.Vector3(0, fv.colY, 0), half: fv.half.clone(), fv };
      const chain = new Chain(this.ctx, 'snake', this.sound);
      chain.head = head;
      LINKED.add(fv);
      fv.pinned = true;
      const lo = 4, hi = Math.max(lo, Math.floor(WHIP.snakeLinks));
      this.snakeList.push({ fv, head, chain, pending: lo + Math.floor(Math.random() * (hi - lo + 1)), age: 0 });
      made++;
    }
    if (!made && !this.snakeList.length) return 'error: no cruising AI cars within 300 m (try `traffic` / `fleet cruise`)';
    return `${this.snakeList.length} snakes (${made} new): their tails grow now`;
  }

  private clearSnakes(): void {
    for (const s of this.snakeList) this.endSnake(s, false);
    this.snakeList.length = 0;
  }

  private endSnake(s: Snake, fling: boolean): void {
    s.chain.cutFrom(0, fling);
    LINKED.delete(s.fv);
    s.fv.pinned = false;
    s.pending = 0;
  }

  private maxLinks(): number {
    const q = this.ctx.quality;
    const cap = q.isMobile ? WHIP.maxLinksPhone : WHIP.maxLinks;
    const budget = (this.ctx.physicsBudget?.maxActiveBodies ?? 999) - WHIP.budgetReserve;
    return Math.max(4, Math.min(cap, budget));
  }

  // ─────────────────────────────── head ───────────────────────────────
  private resolveHead(): boolean {
    const ctx = this.ctx;
    const mode = ctx.game.mode as string;
    const h = this.head;
    if (mode === 'car') {
      const v = ctx.vehicle as unknown as PlayerVehicle;
      const ch = v.chassis;
      const d = v.visual?.dims;
      if (!ch || !d || v.exploded || v.lock || !ch.isDynamic()) return false;
      const s = v.sizeScale || 1;
      h.body = ch;
      h.fv = null;
      h.half.copy(d.halfExtents).multiplyScalar(s);
      h.centre.copy(d.colliderOffset).multiplyScalar(s);
      h.rear.set(h.centre.x, h.centre.y, h.centre.z - h.half.z + 0.05);
      return true;
    }
    if (mode === 'bike' || mode === 'machine') {
      const f = ctx.features as Record<string, unknown>;
      const fv = mode === 'bike'
        ? (f.bikes as { ride?: { fv?: FleetVehicle } | null } | undefined)?.ride?.fv
        : (f.heavy as { machine?: { fv?: FleetVehicle } | null } | undefined)?.machine?.fv;
      if (!fv?.body || fv.dead || !fv.alive) return false;
      h.body = fv.body;
      h.fv = fv;
      h.half.copy(fv.half);
      h.centre.set(0, fv.colY, 0);
      h.rear.set(0, fv.colY, -fv.half.z + 0.05);
      return true;
    }
    return false;
  }

  /** The head's drawn pose (interpolated): the car's visual root or the ridden fleet vehicle. */
  private headPose(): PoseLike | null {
    if (!this.headOk) return null;
    if (this.head.fv) return this.head.fv;
    const o = this.ctx.vehicle.object;
    return o ? o : null;
  }

  private recordTrail(): void {
    const t = this.head.body.translation(_lv as RAPIER.Vector);
    if (this.trailN > 0) {
      const o = ((this.trailHead - 1 + TRAIL) % TRAIL) * 3;
      const dx = t.x - this.trail[o], dy = t.y - this.trail[o + 1], dz = t.z - this.trail[o + 2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < TRAIL_STEP * TRAIL_STEP) return;
      if (d2 > 60 * 60) this.trailN = 0; // a teleport: the trail starts again
    }
    const o = this.trailHead * 3;
    this.trail[o] = t.x;
    this.trail[o + 1] = t.y;
    this.trail[o + 2] = t.z;
    this.trailHead = (this.trailHead + 1) % TRAIL;
    if (this.trailN < TRAIL) this.trailN++;
  }

  /** The point `s` m behind the head along its trail (straight on past the trail's end), and the forward dir there. */
  private trailAt(s: number, out: THREE.Vector3, dir: THREE.Vector3): void {
    const b = this.head.body;
    const t = b.translation(_lv as RAPIER.Vector);
    const r = b.rotation(_r as RAPIER.Rotation);
    _q.set(r.x, r.y, r.z, r.w);
    // backward (flattened) = the default direction past the trail
    _u.set(0, 0, -1).applyQuaternion(_q).setY(0);
    if (_u.lengthSq() < 1e-4) _u.set(0, 0, -1);
    _u.normalize();
    let px = t.x, py = t.y, pz = t.z, acc = 0;
    for (let k = 0; k < this.trailN; k++) {
      const o = ((this.trailHead - 1 - k + TRAIL * 2) % TRAIL) * 3;
      const cx = this.trail[o], cy = this.trail[o + 1], cz = this.trail[o + 2];
      const sx = cx - px, sy = cy - py, sz = cz - pz;
      const seg = Math.sqrt(sx * sx + sy * sy + sz * sz);
      if (seg < 1e-3) continue;
      if (acc + seg >= s) {
        const f = (s - acc) / seg;
        out.set(px + sx * f, py + sy * f, pz + sz * f);
        dir.set(-sx, 0, -sz).normalize();
        return;
      }
      _u.set(sx, 0, sz);
      if (_u.lengthSq() > 1e-6) _u.normalize();
      acc += seg;
      px = cx;
      py = cy;
      pz = cz;
    }
    const rest = s - acc;
    out.set(px + _u.x * rest, py, pz + _u.z * rest);
    dir.set(-_u.x, 0, -_u.z);
  }

  private groundAt(x: number, z: number, near: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      if (Number.isFinite(g) && Math.abs(g - near) < 4) return g;
    } catch {
      /* world not ready */
    }
    return near;
  }

  // ─────────────────────────────── per step ───────────────────────────────
  fixedUpdate(dt: number): void {
    const ctx = this.ctx;
    this.clock += dt;
    this.headOk = this.resolveHead();
    const ch = this.chain;
    ch.head = this.headOk ? this.head : null;
    ch.cling = this.headOk && WHIP.cling && !!ctx.features.clingtread?.on;
    const driving = ctx.game.state === 'driving';
    if (this.headOk) {
      this.recordTrail();
      this.drive(dt);
    } else {
      ch.throttle = 0;
      ch.swing = 0;
      ch.reel = false;
    }
    ch.step(dt);
    if (this.headOk && driving && this._on) {
      if ((this.coupleT -= dt) <= 0) {
        this.coupleT = 0.05;
        this.couple();
      }
      if ((this.trafficT -= dt) <= 0) {
        this.trafficT = 0.1;
        this.promoteTraffic();
      }
      if (this.growLeft > 0) this.growOne();
    }
    this.stepSnakes(dt);
    if ((this.sweepT -= dt) <= 0) {
      this.sweepT = 0.05;
      this.sweepTick++;
      this.facadeN = 0;
      this.sweep(ch);
      for (const s of this.snakeList) this.sweep(s.chain);
      if (this.bats.size > 256) this.bats.clear();
    }
    this.activateCd -= dt;
    this.crackCheck(dt);
  }

  /** Throttle share, reel, whip assist, the head's tow bonus. */
  private drive(dt: number): void {
    const ctx = this.ctx;
    const ch = this.chain;
    const inp = ctx.input.state;
    const mode = ctx.game.mode as string;
    const b = this.head.body;
    const lv = b.linvel(_lv as RAPIER.Vector);
    const speed = Math.sqrt(lv.x * lv.x + lv.z * lv.z);
    const throttle = mode === 'car' ? inp.throttle : Math.max(0, inp.moveY, inp.up);
    // reel in: hold the handbrake while (nearly) stopped
    const hb = mode === 'car' ? inp.handbrake : inp.down > 0.5;
    if (hb && speed < 2) this.reelT += dt;
    else this.reelT = 0;
    this.reeling = this.reelForced ?? (this.reelT >= WHIP.reelHold);
    ch.reel = this.reeling && ch.count > 0;
    ch.throttle = ch.reel ? 0 : throttle;
    // the flick: handbrake + steer at speed, or a hard yaw → tangential push down the chain
    ch.swing = 0;
    if (ch.count >= 2 && speed > 10) {
      const wy = b.angvel(_av as RAPIER.Vector).y;
      const steer = mode === 'car' ? inp.steer : inp.moveX;
      if ((hb && Math.abs(steer) > 0.4) || Math.abs(wy) > 1.1) {
        const sign = Math.abs(wy) > 0.15 ? Math.sign(wy) : -Math.sign(steer) || 1;
        // N14-b: a harder flick (yaw rate) = a harder whip; the speed you carry into it counts too
        const yk = THREE.MathUtils.clamp(Math.abs(wy) / 1.1, 0.6, WHIP.whipYawMax);
        const sk = THREE.MathUtils.clamp(speed / 25, 0.6, 1.4);
        ch.swing = sign * WHIP.whipAssist * yk * sk;
      }
    }
    // the head pulls harder with a chain on (+torquePer10 per 10 links, capped)
    if (ch.count && throttle > 0.05 && !ch.reel) {
      const airborne = mode === 'car' ? ctx.vehicle.state.airborne : false;
      if (!airborne) {
        const k = Math.min(WHIP.torqueCap, (WHIP.torquePer10 * ch.count) / 10);
        const r = b.rotation(_r as RAPIER.Rotation);
        _q.set(r.x, r.y, r.z, r.w);
        _d.set(0, 0, 1).applyQuaternion(_q);
        const J = throttle * k * b.mass() * WHIP.headAccel * dt;
        _imp.x = _d.x * J;
        _imp.y = 0;
        _imp.z = _d.z * J;
        b.applyImpulse(_imp as RAPIER.Vector, true);
      }
    }
  }

  // ─────────────────────────────── coupling ───────────────────────────────
  /** Distance (m) from a LOCAL point to a fleet vehicle's body box (0 inside). */
  private boxDist(fv: FleetVehicle, p: THREE.Vector3): number {
    _w.subVectors(p, fv.position).applyQuaternion(_q.copy(fv.quaternion).invert());
    _w.y -= fv.colY;
    const ex = Math.max(0, Math.abs(_w.x) - fv.half.x);
    const ey = Math.max(0, Math.abs(_w.y) - fv.half.y);
    const ez = Math.max(0, Math.abs(_w.z) - fv.half.z);
    return Math.sqrt(ex * ex + ey * ey + ez * ez);
  }

  private full(): boolean {
    if (this.chain.count + this.growLeft < this.maxLinks()) return false;
    if (this.clock - this.fullT > 4) {
      this.fullT = this.clock;
      this.toast(`⛓️ Chain full (${this.maxLinks()})`);
      this.chip?.flash();
    }
    return true;
  }

  private couple(): void {
    const fleet = this.ctx.fleet;
    if (!fleet || this.full()) return;
    const ch = this.chain;
    const head = this.head;
    const tail = ch.last;
    const tBody = tail ? tail.body : head.body;
    anchorWorld(tBody, tail ? tail.rear : head.rear, _tail);
    const tv = tBody.linvel(_lv as RAPIER.Vector);
    const tvx = tv.x, tvy = tv.y, tvz = tv.z;
    // 1 · the tail's rear hitch zone
    fleet.near(_tail, 12, _near);
    for (const h of _near) {
      const fv = h as FleetVehicle;
      if (!Chain.eligible(fv, head.body)) continue;
      if (this.boxDist(fv, _tail) > WHIP.coupleDist) continue;
      if (len3(fv.preVel.x - tvx, fv.preVel.y - tvy, fv.preVel.z - tvz) > WHIP.coupleMaxClosing) continue;
      this.attach(fv, _tail);
      if (this.full()) return;
    }
    // 2 · anything touching your own car (nose, flanks): it couples on at the end of the chain
    anchorWorld(head.body, head.centre, _hc);
    const hv = head.body.linvel(_lv as RAPIER.Vector);
    const hvx = hv.x, hvy = hv.y, hvz = hv.z;
    fleet.near(_hc, head.half.z + 8, _near);
    for (const h of _near) {
      const fv = h as FleetVehicle;
      if (!Chain.eligible(fv, head.body)) continue;
      if (len3(fv.preVel.x - hvx, fv.preVel.y - hvy, fv.preVel.z - hvz) > WHIP.coupleMaxClosing) continue;
      for (let k = 0; k < SAMPLES.length; k += 2) {
        _sp.set(head.centre.x + SAMPLES[k] * head.half.x, head.centre.y, head.centre.z + SAMPLES[k + 1] * head.half.z);
        anchorWorld(head.body, _sp, _p2);
        if (this.boxDist(fv, _p2) <= WHIP.sideDist) {
          this.attach(fv, _p2);
          break;
        }
      }
      if (this.full()) return;
    }
  }

  private attach(fv: FleetVehicle, at: THREE.Vector3, spawned = false): boolean {
    if (!this.chain.add(fv, spawned)) return false;
    this.coupled++;
    const n = this.chain.count;
    this.sound.couple(n);
    this.chip?.flash();
    this.ctx.events.emit('whiplash.couple', { count: n });
    this.ctx.events.emit('vibrate', { pattern: [12] });
    try {
      this.ctx.fx.sparks(at, UP, 0.6);
    } catch {
      /* fx */
    }
    return true;
  }

  /** R04 traffic cars touching your tail / your car: swapped for real fleet cars in place (same pose + speed). */
  private promoteTraffic(): void {
    const ctx = this.ctx;
    const fleet = ctx.fleet;
    const sim = (ctx.features as { traffic?: { sim?: TrafficSimLike } }).traffic?.sim;
    if (!sim || !fleet || this.full()) return;
    const off = ctx.origin.offset;
    const head = this.head;
    const tail = this.chain.last;
    anchorWorld(tail ? tail.body : head.body, tail ? tail.rear : head.rear, _tail);
    anchorWorld(head.body, head.centre, _hc);
    let made = 0;
    for (let pass = 0; pass < 2 && made < 2; pass++) {
      const p = pass === 0 ? _tail : _hc;
      const reach = pass === 0 ? 2.4 + WHIP.coupleDist : head.half.z + 2.4 + WHIP.sideDist;
      sim.queryNear(p.x + off.x, p.z + off.z, reach + 2, _ids);
      for (const i of _ids) {
        if (made >= 2 || this.full()) break;
        const x = sim.x[i] - off.x, z = sim.z[i] - off.z;
        const dx = x - p.x, dz = z - p.z;
        if (dx * dx + dz * dz > reach * reach || Math.abs(sim.y[i] - p.y) > 3) continue;
        const def = KIND_DEF[sim.kindId(i)];
        if (!def || !fleet.def(def)) continue;
        const yaw = sim.yaw[i];
        const sp = sim.v?.[i] ?? 10;
        _p.set(x, sim.y[i], z);
        _v.set(Math.sin(yaw) * sp, 0, Math.cos(yaw) * sp);
        sim.remove(i);
        const fv = fleet.spawn(def, { position: _p.clone(), yaw }, { ai: 'none', physics: true, velocity: _v.clone() }) as FleetVehicle | null;
        if (fv && this.attach(fv, p, true)) made++;
      }
    }
  }

  /** `grow`: one car per step, laid on the trail behind the tail, moving with you. */
  private growOne(): void {
    const fleet = this.ctx.fleet;
    if (!fleet || this.chain.count >= this.maxLinks()) {
      this.growLeft = 0;
      return;
    }
    const id = GROW_DEFS[(this.growK++ * 7 + this.coupled) % GROW_DEFS.length];
    const def = fleet.def(id) ?? fleet.def('sedan');
    if (!def) {
      this.growLeft = 0;
      return;
    }
    const L = def.body.length;
    this.trailAt(this.growS + L / 2, _p, _d);
    _p.y = this.groundAt(_p.x, _p.z, _p.y) + 0.15;
    const yaw = Math.atan2(_d.x, _d.z);
    const hv = this.head.body.linvel(_lv as RAPIER.Vector);
    const sp = Math.sqrt(hv.x * hv.x + hv.z * hv.z);
    _v.copy(_d).multiplyScalar(sp);
    const fv = fleet.spawn(def.id, { position: _p.clone(), yaw }, { ai: 'none', physics: true, velocity: _v.clone() }) as FleetVehicle | null;
    this.growLeft--;
    this.growS += L + WHIP.cable * 0.9;
    if (fv) this.attach(fv, _p, true);
  }

  // ─────────────────────────────── snakes ───────────────────────────────
  private stepSnakes(dt: number): void {
    const list = this.snakeList;
    if (!list.length) return;
    const me = this.ctx.vehicle.state.position;
    let spawned = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      const s = list[i];
      const fv = s.fv;
      s.age += dt;
      if (!fv.alive || fv.dead || !fv.body || fv.body !== s.head.body || fv.position.distanceToSquared(me) > 900 * 900) {
        this.endSnake(s, true);
        list.splice(i, 1);
        continue;
      }
      const b = fv.body;
      const ch = s.chain;
      ch.head = s.head;
      const lv = b.linvel(_lv as RAPIER.Vector);
      const speed = Math.sqrt(lv.x * lv.x + lv.z * lv.z);
      const wy = b.angvel(_av as RAPIER.Vector).y;
      ch.swing = ch.count >= 2 && speed > 6 && Math.abs(wy) > 0.45 ? Math.sign(wy) * WHIP.whipAssist * 0.6 : 0;
      ch.throttle = fv.ai === 'cruise' ? 1 : 0; // N14-b: snake links speed-match their head too
      ch.step(dt);
      // the head still tows its tail at cruise speed
      if (ch.count && fv.ai === 'cruise') {
        _q.copy(fv.quaternion);
        _d.set(0, 0, 1).applyQuaternion(_q);
        const vF = lv.x * _d.x + lv.z * _d.z;
        if (vF < fv.speed) {
          const J = ch.mass * WHIP.snakeAssist * dt;
          _imp.x = _d.x * J;
          _imp.y = 0;
          _imp.z = _d.z * J;
          b.applyImpulse(_imp as RAPIER.Vector, true);
        }
      }
      // grow its tail: straight back from the current tail, one car per step for at most 2 snakes a step
      if (s.pending > 0 && spawned < 2) {
        spawned++;
        this.growSnake(s);
      }
      if (!ch.count && !s.pending && s.age > 4) {
        this.endSnake(s, false);
        list.splice(i, 1);
      }
    }
  }

  private growSnake(s: Snake): void {
    const fleet = this.ctx.fleet;
    s.pending--;
    if (!fleet) return;
    const ch = s.chain;
    const tail = ch.last;
    const tb = tail ? tail.body : s.head.body;
    anchorWorld(tb, tail ? tail.rear : s.head.rear, _tail);
    const r = tb.rotation(_r as RAPIER.Rotation);
    _q.set(r.x, r.y, r.z, r.w);
    _d.set(0, 0, 1).applyQuaternion(_q).setY(0);
    if (_d.lengthSq() < 1e-4) return;
    _d.normalize();
    const def = fleet.def(GROW_DEFS[(this.growK++ * 5) % GROW_DEFS.length]) ?? fleet.def('sedan');
    if (!def) return;
    const L = def.body.length;
    _p.copy(_tail).addScaledVector(_d, -(WHIP.cable * 0.9 + L / 2));
    _p.y = this.groundAt(_p.x, _p.z, _p.y - s.head.rear.y) + 0.15;
    const lv = tb.linvel(_lv as RAPIER.Vector);
    _v.set(lv.x, 0, lv.z);
    const fv = fleet.spawn(def.id, { position: _p.clone(), yaw: Math.atan2(_d.x, _d.z) }, { ai: 'none', physics: true, velocity: _v.clone() }) as FleetVehicle | null;
    if (fv) ch.add(fv, true);
  }

  // ─────────────────────────────── tail damage ───────────────────────────────
  private sweep(ch: Chain): void {
    const ctx = this.ctx;
    const dmg = ctx.damage;
    const n = ch.count;
    for (let i = 0; i < n; i++) {
      const l = ch.links[i];
      if (!l) break; // a blast this sweep broke the chain
      if (!l.fv.alive || l.fv.body !== l.body) continue;
      if (l.cook >= 0 && this.clock >= l.cook) this.ignite(ch, i, 0);
      // a hard hit (the velocity jumped since the last sweep): the link itself takes it, may blow (fuel)
      const dvx = l.vx - l.sx, dvy = l.vy - l.sy, dvz = l.vz - l.sz;
      l.sx = l.vx;
      l.sy = l.vy;
      l.sz = l.vz;
      const dv = Math.sqrt(dvx * dvx + dvy * dvy + dvz * dvz);
      const t = l.body.translation(_lv as RAPIER.Vector);
      _p.set(t.x, t.y + l.fv.colY * 0.5, t.z);
      if (dv > WHIP.hardHit && l.fv.destructible && dmg) {
        ch.hardHits++;
        try {
          dmg.apply({ position: _p, radius: 2, impulse: 0, damage: (dv - WHIP.hardHit * 0.5) * 4 * Math.sqrt(Math.max(0.5, l.massT)), kind: 'impact', source: 'whiplash.hit', target: l.fv.destructible as DestructibleHandle, push: false });
        } catch {
          /* damage off */
        }
        // N14-b: the tank ruptures and lights (tankers on lighter hits)
        if (!l.lit && dv > (l.tanker ? WHIP.tankerIgnite : WHIP.fuelIgnite)) this.ignite(ch, i, dv);
        if (ch.links[i] !== l) break;
      }
      const sp = l.speed;
      if (sp < WHIP.sweepSpeed || ((i + this.sweepTick) & 1) === 1) continue;
      _v.set(l.vx, l.vy, l.vz);
      _d.copy(_v).multiplyScalar(1 / sp);
      if (dmg) {
        try {
          dmg.apply({
            position: _p, radius: WHIP.sweepRadius + sp * 0.01, impulse: sp * Math.sqrt(Math.max(0.3, l.massT)) * 0.5, kind: 'impact',
            source: 'whiplash', sourceRef: l.fv, skip: this.skip, velocity: _v, dir: _d,
          });
        } catch {
          /* damage off */
        }
      }
      this.bat(l, sp);
      if (sp > WHIP.buildingSpeed) this.facade(l, sp, i);
    }
  }

  /**
   * N14-b · Fuel: link i's tank ruptures and burns (V05 leak: fuel trail + wreck fire, it blows when the trail's fire
   * reaches it). A tanker-class link bursts at once: fireball (F01 blast, damage on: neighbours get hit), a burning fuel
   * river downhill (V03), a shock ring, and the links next to it start cooking off (they light 0.5–1.3 s later, a
   * tanker cluster goes like a string of firecrackers).
   */
  ignite(ch: Chain, i: number, dv: number): boolean {
    const ctx = this.ctx;
    const l = ch.links[i];
    if (!l || l.lit || !l.fv.alive || l.fv.dead || !l.fv.body) return false;
    l.lit = true;
    l.cook = -1;
    this.fires++;
    const fv = l.fv;
    const pos = _p2.copy(fv.position);
    pos.y += fv.colY;
    _hc.set(l.vx, l.vy, l.vz);
    const fleet = ctx.fleet as unknown as { damage2?: { leak?(v: FleetVehicle, tanker?: boolean): void } } | undefined;
    try {
      fleet?.damage2?.leak?.(fv, true);
    } catch {
      /* fleet damage off */
    }
    try {
      ctx.fx.fuelFire?.({ position: pos, velocity: _hc, size: l.tanker ? 5 : 2.5, duration: l.tanker ? 9 : 5, onWater: false });
      _u.set(0, 1, 0);
      ctx.fx.sparks(pos, _u, Math.min(3, 1 + dv / 30));
    } catch {
      /* fx */
    }
    ctx.events.emit('whiplash.ignite', { position: pos.clone(), tanker: l.tanker });
    if (!l.tanker) return true;
    this.tankers++;
    // the tanker bursts: fireball + the burning river + its neighbours cook off
    _w.set(0, 0, 1).applyQuaternion(fv.quaternion).setY(0);
    if (_w.lengthSq() < 1e-4) _w.set(0, 0, 1);
    _w.normalize();
    for (let k = -2; k <= 2; k++) {
      if (!k) continue;
      const nb = ch.links[i + k];
      if (!nb || nb.lit || nb.cook >= 0) continue;
      const near = Math.abs(k) === 1;
      if (!nb.tanker && Math.random() > (near ? WHIP.spread : WHIP.spread * 0.35)) continue;
      nb.cook = this.clock + WHIP.cookMin + Math.random() * Math.max(0, WHIP.cookMax - WHIP.cookMin) * Math.abs(k);
    }
    const river = (ctx.trucks as unknown as { river?: { start(at: THREE.Vector3, dir: THREE.Vector3): number } } | undefined)?.river;
    try {
      river?.start(pos, _w);
    } catch {
      /* trucks off */
    }
    try {
      (ctx.fx as unknown as { blast?(o: BlastOpts): unknown }).blast?.({ position: pos, velocity: _hc, radius: 14, tier: 'medium', impulse: 14, source: 'whiplash.tanker', sourceRef: fv });
    } catch {
      /* fx */
    }
    ctx.cameraRig.shake(0.5, 0.4);
    if (this.tankers === 1 || ch.count >= 10) {
      ctx.events.emit('bigMoment', { position: pos.clone(), score: 2.2, kind: 'whiplash.tanker', radius: 30 });
      this.director(pos, 'whiplash.tanker', 2.6, 2, 30);
    }
    return true;
  }

  /** Cars in the way of a fast link are batted along its path and up. */
  private bat(l: Link, sp: number): void {
    const fleet = this.ctx.fleet;
    if (!fleet) return;
    fleet.near(_p, l.fv.half.z + 3, _near2);
    for (const h of _near2) {
      const fv = h as FleetVehicle;
      if (LINKED.has(fv) || !fv.body || fv.body === this.head.body || fv.held || fv.editor) continue;
      if (fv.position.distanceTo(_p) > fv.half.z + l.fv.half.z + 0.5) continue;
      const last = this.bats.get(fv.id);
      if (last !== undefined && this.clock - last < 0.6) continue;
      this.bats.set(fv.id, this.clock);
      if (fv.frozen) fv.unfreeze();
      if (fv.ai === 'cruise') fv.setAi('none');
      const ratio = Math.min(1.5, (l.massT * 1000) / Math.max(200, fv.mass));
      const dv = sp * WHIP.batShare * ratio;
      const up = sp * WHIP.batUp * (0.7 + 0.6 * Math.random()) * Math.min(1, ratio);
      const m = fv.mass;
      _imp.x = _d.x * dv * m;
      _imp.y = (Math.max(0, _d.y) * dv + up) * m;
      _imp.z = _d.z * dv * m;
      fv.body.wakeUp();
      fv.body.applyImpulse(_imp as RAPIER.Vector, true);
      _imp.x = (Math.random() - 0.5) * m * 3;
      _imp.y = (Math.random() - 0.5) * m * 2;
      _imp.z = (Math.random() - 0.5) * m * 3;
      fv.body.applyTorqueImpulse(_imp as RAPIER.Vector, true);
    }
  }

  /** A fast link sweeping a facade: glass pops along it, a building it really hits gets a ground-floor blowout. */
  private facade(l: Link, sp: number, i: number): void {
    const ctx = this.ctx;
    if (((i + this.sweepTick) & 3) === 0) {
      try {
        ctx.glass?.shatterAt(_p, 2.5 + sp * 0.02);
      } catch {
        /* glass off */
      }
    }
    const cd = ctx.cityDamage;
    if (!cd || this.activateCd > 0 || this.facadeN >= 6) return;
    this.facadeN++;
    this.secLot = -1;
    this.secR = Math.max(l.fv.half.x, 1) + 0.6;
    cd.forEachSection(_p, l.fv.half.z + 1.2, this.onSection);
    if (this.secLot < 0) return;
    const key = `${this.secSet}:${this.secLot}`;
    const last = this.lotCd.get(key);
    if (last !== undefined && this.clock - last < 4) return;
    if (this.lotCd.size > 64) this.lotCd.clear();
    this.lotCd.set(key, this.clock);
    this.activateCd = 0.3;
    try {
      cd.activate(this.secSet, this.secLot);
      ctx.damage?.apply({ position: _p, radius: 6, impulse: sp * Math.sqrt(Math.max(0.3, l.massT)) * 0.8, kind: 'impact', source: 'whiplash.lobby', skip: this.skip, velocity: _v, dir: _d });
      ctx.glass?.shatterSphere(_p, WHIP.glassRadius, { speed: 340 });
      ctx.fx.dust(_p, 1.6, 0xd9d2c5);
      ctx.cameraRig.shake(0.25, 0.3);
    } catch {
      /* city damage off */
    }
  }

  // ─────────────────────────────── the crack ───────────────────────────────
  private crackCheck(dt: number): void {
    this.crackCd -= dt;
    this.softCd -= dt;
    const ch = this.chain;
    const tip = ch.count >= 2 ? ch.tipSpeed : 0;
    if (tip > this.bestTip) this.bestTip = tip;
    if (tip <= 0) return;
    if (tip >= WHIP.crackSpeed && this.crackCd <= 0) this.crack();
    else if (tip >= WHIP.softCrackSpeed && this.softCd <= 0 && this.crackCd <= 0) this.softCrack();
  }

  private softCrack(): void {
    const ch = this.chain;
    this.softCd = 1.4;
    this.softCracks++;
    this.sound.snap();
    const p = ch.tipPos;
    try {
      this.ctx.glass?.shatterSphere(p, WHIP.softGlass, { speed: 340 });
      this.ctx.fx.mist?.(p, ch.tipVel, 2.5);
    } catch {
      /* glass off */
    }
  }

  private crack(): void {
    const ctx = this.ctx;
    const ch = this.chain;
    const tip = ch.last;
    if (!tip) return;
    this.crackCd = 2.5;
    this.softCd = 2.5;
    this.cracks++;
    const pos = _p.copy(ch.tipPos);
    const vel = _v.copy(ch.tipVel);
    const mach = ch.tipSpeed / 340;
    ctx.events.emit('whiplash.crack', { position: pos.clone() });
    this.sound.crack();
    // the tip car goes
    try {
      (ctx.fx as unknown as { blast?(o: BlastOpts): unknown }).blast?.({ position: pos, velocity: vel, radius: WHIP.crackRadius, tier: 'medium', impulse: 18, source: 'whiplash.crack', sourceRef: tip.fv });
    } catch {
      /* fx */
    }
    tip.fv.explode();
    // the supersonic crack: shock ring, vapour ring, a cone of glass, the N-wave (Audio voices aerofx.crack)
    try {
      ctx.features.shockwave?.spawn({ position: pos, tier: 'medium', source: 'whiplash.crack', strength: 1.4 });
    } catch {
      /* shockwave off */
    }
    this.vapourRing(pos, vel);
    try {
      ctx.glass?.shatterSphere(pos, WHIP.crackGlass, { speed: 340 });
    } catch {
      /* glass off */
    }
    ctx.events.emit('aerofx.crack', { position: pos.clone(), mach, overpressure: 1.3 });
    ctx.cameraRig.shake(0.8, 0.6);
    ctx.events.emit('vibrate', { pattern: [60, 30, 120] });
    this.slowMo(WHIP.crackSlowmo, WHIP.crackSlowmoS);
    this.director(pos, 'whiplash.crack', 3.5, 3, 40);
    ctx.events.emit('bigMoment', { position: pos.clone(), score: 3, kind: 'whiplash.crack', radius: 40 });
    this.toast(`💥 CRACK! The tip broke the sound barrier (Mach ${mach.toFixed(2)})`);
  }

  /** A white condensation ring round the tip, perpendicular to its flight. */
  private vapourRing(pos: THREE.Vector3, vel: THREE.Vector3): void {
    const mist = this.ctx.fx.mist;
    if (!mist) return;
    const sp = vel.length();
    if (sp > 1) _d.copy(vel).multiplyScalar(1 / sp);
    else _d.set(0, 0, 1);
    _u.crossVectors(_d, UP);
    if (_u.lengthSq() < 1e-4) _u.set(1, 0, 0);
    _u.normalize();
    _w.crossVectors(_d, _u).normalize();
    const N = 18;
    for (let k = 0; k < N; k++) {
      const a = (k / N) * Math.PI * 2;
      const c = Math.cos(a), s = Math.sin(a);
      _sp.set(_u.x * c + _w.x * s, _u.y * c + _w.y * s, _u.z * c + _w.z * s);
      _p2.copy(pos).addScaledVector(_sp, 3.5);
      _hc.copy(_sp).multiplyScalar(32).addScaledVector(_d, sp * 0.15);
      try {
        mist.call(this.ctx.fx, _p2, _hc, 3.2);
      } catch {
        return;
      }
    }
  }

  private slowMo(scale: number, seconds: number): void {
    this.slowT = Math.max(this.slowT, seconds);
    this.ctx.game.holdTimeScale(OWNER, scale);
  }

  private director(at: THREE.Vector3, kind: string, duration: number, score: number, radius: number): void {
    try {
      this.ctx.features.director?.request({ position: at.clone(), kind, prefer: 'side', subject: null, duration, score, radius });
    } catch {
      /* director off */
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(_dt: number): void {
    const ctx = this.ctx;
    if (ctx.game.state !== 'driving') return;
    if (ctx.input.pressed('whiplash.toggle')) this.toast(this.setOn(!this._on));
    // CUT = Q + E together (keyboard) / LB + RB together (pad); the pad chord also toggles while there is no chain
    const kb = ctx.input.isKeyDown('KeyQ') && ctx.input.isKeyDown('KeyE');
    const pad = ctx.input.padDown('FIRE') && ctx.input.padDown('ALT');
    const chord = kb || pad;
    if (chord && !this.chordWas && MODES.includes(ctx.game.mode as PlayerMode)) {
      if (this.chain.count) this.toast(this.cut());
      else if (pad) this.toast(this.setOn(!this._on));
    }
    this.chordWas = chord;
  }

  uiUpdate(realDt: number): void {
    const ctx = this.ctx;
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale(OWNER, null);
    }
    this.render(realDt);
    this.camera(realDt);
    // whistle rising with the tip speed
    const tip = this.chain.count >= 2 && ctx.game.state === 'driving' ? this.chain.tipSpeed : 0;
    this.sound.setWhistle((tip - 45) / 260);
    if ((this.hudT -= realDt) <= 0) {
      this.hudT = 0.25;
      this.hud();
    }
  }

  private render(realDt: number): void {
    const cab = this.cable;
    if (!cab) return;
    cab.begin(realDt);
    const pose = this.headPose();
    if (pose && this.headOk) {
      if (this.chain.count) cab.chain(this.chain, this.head, pose, realDt);
      if (this._on) cab.hitch(this.head, pose, this.chain.count);
    }
    for (const s of this.snakeList) if (s.chain.count && s.fv.alive) cab.chain(s.chain, s.head, s.fv, realDt);
    cab.end();
  }

  private hud(): void {
    const n = this.chain.count;
    const key = !this._on ? 'off' : n ? `${n}|${Math.round(this.chain.lengthM / 5)}|${Math.round(this.chain.tipSpeed * 3.6 / 10)}` : 'on';
    if (key === this.hudKey) return;
    this.hudKey = key;
    if (this.chip) {
      this.chip.setIcon(this._on ? '⛓️' : '🔗');
      this.chip.setLabel(!this._on ? 'WHIP' : n ? `CHAIN ${n} · ${Math.round(this.chain.lengthM)} m · TIP ${Math.round(this.chain.tipSpeed * 3.6)} km/h` : 'WHIP ON');
    }
    if (this.btn) {
      this.btn.setIcon(n ? '✂️' : '⛓️');
      this.btn.setLabel(n ? 'CUT' : 'WHIP');
    }
  }

  /** Long chains pull the chase camera back (up to camMaxK ×) toward the snake; B = the chain cam (side, high). */
  private camera(realDt: number): void {
    const ctx = this.ctx;
    const ch = this.chain;
    const n = ch.count;
    const rig = ctx.cameraRig as typeof ctx.cameraRig & { override?: unknown };
    const pose = this.headPose();
    const active = ctx.game.state === 'driving' && this.headOk && !!pose && n > 0 && !rig.override && rig.mode === 'chase';
    const cam = ctx.engine.camera;
    const look = active && n >= 2 && ctx.input.state.lookBack;
    if (look && pose) {
      // side, high, framing the whole snake
      _d.subVectors(ch.tipPos, pose.position).setY(0);
      if (_d.lengthSq() < 1) _d.set(0, 0, -1);
      _d.normalize();
      _u.set(-_d.z, 0, _d.x);
      if (!this.lookWas) {
        _w.subVectors(cam.position, ch.centroid);
        this.camSide = _w.dot(_u) >= 0 ? 1 : -1;
      }
      const L = Math.max(20, ch.lengthM);
      _p.copy(ch.centroid).addScaledVector(_u, this.camSide * (L * 0.55 + 22));
      _p.y = ch.centroid.y + L * 0.32 + 14;
      cam.position.copy(_p);
      cam.lookAt(ch.centroid);
      this.lookWas = true;
      return;
    }
    this.lookWas = false;
    let want = 1;
    if (active && WHIP.cam && n >= WHIP.camMinLinks) want = 1 + (WHIP.camMaxK - 1) * Math.min(1, (n - WHIP.camMinLinks + 4) / 30);
    this.camK += (want - this.camK) * (1 - Math.exp(-realDt * 1.2));
    if (!active || !pose || this.camK < 1.005) return;
    _hc.copy(pose.position);
    _hc.y += 1.2;
    cam.position.sub(_hc).multiplyScalar(this.camK).add(_hc);
    const t = (this.camK - 1) / Math.max(0.01, WHIP.camMaxK - 1);
    cam.position.x += (ch.centroid.x - _hc.x) * 0.22 * t;
    cam.position.z += (ch.centroid.z - _hc.z) * 0.22 * t;
    const g = this.groundAt(cam.position.x, cam.position.z, cam.position.y - 2);
    if (cam.position.y < g + 2) cam.position.y = g + 2;
  }

  // ─────────────────────────────── commands / state ───────────────────────────────
  get stats(): WhipStats {
    let sl = 0;
    for (const s of this.snakeList) sl += s.chain.count;
    return {
      on: this._on, links: this.chain.count, lengthM: Math.round(this.chain.lengthM), tipSpeed: Math.round(this.chain.tipSpeed),
      tipKmh: Math.round(this.chain.tipSpeed * 3.6), bestTipKmh: Math.round(this.bestTip * 3.6), cracks: this.cracks, softCracks: this.softCracks,
      coupled: this.coupled, cuts: this.cuts, snakes: this.snakeList.length, snakeLinks: sl, reel: this.reeling, growing: this.growLeft,
      cling: this.chain.cling, fires: this.fires, tankers: this.tankers,
    };
  }

  command(args: string[]): string {
    const a = args[0] ?? 'status';
    switch (a) {
      case 'on':
        return this.setOn(true);
      case 'off':
        return this.setOn(false);
      case 'toggle':
        return this.setOn(!this._on);
      case 'grow':
        return this.grow(Number(args[1] ?? 10) || 10);
      case 'cut':
        return this.cut();
      case 'reel':
        return this.reel(args[1] === 'off' ? false : args[1] === 'auto' ? null : true);
      case 'snakes':
      case 'snake':
        return this.snakes(args[1] !== undefined ? Number(args[1]) || 0 : undefined);
      case 'crack': {
        const v = Number(args[1]);
        if (!Number.isFinite(v) || v <= 0) return `crack speed ${WHIP.crackSpeed} m/s (${Math.round(WHIP.crackSpeed * 3.6)} km/h)`;
        WHIP.crackSpeed = Math.max(20, v);
        WHIP.softCrackSpeed = Math.min(WHIP.softCrackSpeed, WHIP.crackSpeed * 0.6);
        return `the tip cracks at ${WHIP.crackSpeed} m/s (${Math.round(WHIP.crackSpeed * 3.6)} km/h)`;
      }
      case 'tune':
        return this.tune(args[1], args[2]);
      case 'feel': {
        const p = FEEL[args[1] ?? ''];
        if (!p) return `error: whiplash feel ${Object.keys(FEEL).join('|')}`;
        for (const k in p) this.tuneSet(k, p[k]);
        return `chain feel: ${args[1]} (${Object.entries(p).map(([k, v]) => `${k} ${v}`).join(', ')})`;
      }
      case 'ignite':
      case 'fire': {
        const n = this.chain.count;
        if (!n) return 'error: no chain';
        const i = args[1] !== undefined ? Math.floor(Number(args[1])) : n >> 1;
        if (!(i >= 0 && i < n)) return `error: link 0..${n - 1}`;
        return this.ignite(this.chain, i, 0) ? `link ${i} (${this.chain.links[i]?.fv.def.id ?? '?'}) is burning` : `error: link ${i} already burning`;
      }
      case 'status':
        return JSON.stringify(this.stats);
      default:
        return `error: ${WHIP_DOC}`;
    }
  }

  /** Current value of a tune key (NaN = unknown). */
  tuneGet(key: string): number {
    const t = TUNE[key];
    return t ? (WHIP as unknown as Record<string, number>)[t.field as string] : NaN;
  }

  /** Set a tune key (clamped), live + saved. */
  tuneSet(key: string, v: number): number | null {
    const t = TUNE[key];
    if (!t || !Number.isFinite(v)) return null;
    const x = THREE.MathUtils.clamp(v, t.min, t.max);
    (WHIP as unknown as Record<string, number>)[t.field as string] = x;
    this.store?.update((d) => ((d.tune ??= {})[key] = x));
    return x;
  }

  private tune(key: string | undefined, val: string | undefined): string {
    if (!key) return Object.keys(TUNE).map((k) => `${k} ${+this.tuneGet(k).toFixed(3)} (${TUNE[k].what})`).join(' · ');
    if (key === 'reset') {
      const W = WHIP as unknown as Record<string, number>;
      for (const k in TUNE) if (Number.isFinite(this.tuneDefaults[k])) W[TUNE[k].field as string] = this.tuneDefaults[k];
      this.store?.update((d) => (d.tune = {}));
      return 'whiplash tuning back to defaults';
    }
    if (!TUNE[key]) return `error: tune keys: ${Object.keys(TUNE).join(' ')}`;
    if (val === undefined) return `${key} ${this.tuneGet(key)} (${TUNE[key].what}, ${TUNE[key].min}..${TUNE[key].max})`;
    const x = this.tuneSet(key, Number(val));
    return x === null ? `error: whiplash tune ${key} <number>` : `${key} = ${x} (${TUNE[key].what}, saved)`;
  }

  dispose(): void {
    this.drop();
    this.clearSnakes();
    if (this.slowT > 0) this.ctx.game.holdTimeScale(OWNER, null);
    this.cable?.dispose();
    this.cable = null;
    this.sound.dispose();
  }
}
