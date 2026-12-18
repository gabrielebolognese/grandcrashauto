import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { TrackedPlane } from '../../plane/types';
import { BoltPool, POOL_SLOTS, type BoltKind } from './BoltPool';
import { SS } from './config';
import { Outcomes, TOOK } from './Outcomes';
import { PlaneStrike, type PlaneTarget } from './PlaneStrike';
import { Targeting, newTarget, type StrikeKind, type StrikeTarget } from './Targeting';
import type { FeatureSystem } from '../../game/features';

declare module '../../game/features' {
  interface FeatureMap {
    stormstrike: StormStrikeApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /**
     * A lightning bolt connected (E03 strike core; F05 outcomes, B25, audio/fx listen). `deferPeople`: F05 x-rays the
     * people first and knocks them itself a moment later (NpcSystem skips its immediate knock). `source`: who asked
     * ('storm', 'magnet', 'around', 'chain', 'command', 'spawn', 'crosshair', …).
     */
    strike: { position: THREE.Vector3; target: StrikeKind; part?: string; superbolt: boolean; deferPeople?: boolean; source?: string };
    /** St. Elmo's fire started on a plane: a bolt follows in `seconds` (F11: rising hum). */
    strikeWarning: { position: THREE.Vector3; seconds: number; player: boolean };
    /** T0 hook (Z13): a bolt made a plane part fail (`what` = "right wing tip off", "tail blown off", "fuselage split"…). */
    'stormstrike.failure': { plane: import('../../plane/types').TrackedPlane; part: string; what: string; player: boolean; position: THREE.Vector3 };
  }
}

/** W07 env members (stormEffective = max(world storm, sky-preset storm floor) / addFlash / suppressAmbientLightning). */
interface EnvExt {
  stormEffective?: number;
  addFlash?(peak: number, decayS?: number, color?: THREE.ColorRepresentation): void;
  suppressAmbientLightning?: boolean;
  /** F17 cumulonimbus: is this point inside a storm cell? */
  insideStormCell?(p: THREE.Vector3): boolean;
}

export interface StrikeOptions {
  /** Bolt origin (default: the cloud base above the target). */
  from?: THREE.Vector3;
  /** Strike point (LOCAL). For plane strikes the part's attach point is used instead. */
  to: THREE.Vector3;
  /** Hint for the outcome (default: whatever is at `to`). */
  target?: StrikeKind;
  superbolt?: boolean;
  /** The player's plane (its TrackedPlane), or a sky-traffic plane by id. */
  plane?: TrackedPlane;
  skyPlaneId?: number;
  /** Plane part to hit (default: exposure-weighted random). */
  part?: string;
  /** St. Elmo's warning before a plane strike (default true). */
  warn?: boolean;
  /** Also crawl a spider bolt along the cloud base. */
  crawler?: boolean;
  /** Who asked (status / B25 / F05). */
  source?: string;
  /** F05: strike exactly this target (kind, sub, position, ref) instead of scanning around `to`. */
  exact?: StrikeTarget;
}

/**
 * F05's outcome layer: runs on every ground-level impact BEFORE E03's own outcomes and returns what it took over
 * (TOOK bit mask from Outcomes.ts: people / car / trees / hero), so E03 skips those parts.
 */
export type StrikeLayer = (t: StrikeTarget, superbolt: boolean, source: string) => number;

export interface StormStrikeStatus {
  rate: number;
  magnet: boolean;
  storm: number;
  alive: number;
  strikes: number;
  avgInterval: number | null;
  lastTarget: string | null;
  lastPart: string | null;
  pendingWarnings: number;
  plane: Record<string, number> | null;
  planeTotal: number;
  failures: string[];
  ground: string;
}

/** Public API on ctx.features.stormstrike (Z00 FeatureMap) — used by F05, E01, E08, B25. */
export interface StormStrikeApi {
  strike(o: StrikeOptions): boolean;
  readonly pool: BoltPool;
  readonly targeting: Targeting;
  readonly planes: PlaneStrike;
  magnet: boolean;
  /** Strike-rate multiplier 0.2..5. */
  rate: number;
  status(): StormStrikeStatus;
  /** Strike at the player (plane / car / on foot). */
  strikePlayer(superbolt?: boolean, part?: string): boolean;
  /** Strike where the camera looks (crosshair until X01's crosshair exists). */
  strikeCrosshair(superbolt?: boolean): boolean;
  /** F05 outcome layer (null = E03 outcomes only). */
  layer: StrikeLayer | null;
  /** A short electric arc between two points (zaps): one bolt slot, no flash / thunder / impact. False if no slot. */
  arc(from: THREE.Vector3, to: THREE.Vector3, width?: number, life?: number): boolean;
  /** Where the player is (plane, on foot, car, playable focus, else the camera), LOCAL. */
  playerPos(out: THREE.Vector3): THREE.Vector3;
  /**
   * E01 volcanic lightning: a violet-white bolt inside an ash column (cloud-to-cloud crawler) or down onto a flank
   * (`ground`: flash, shake and thunder like a bolt, no target outcomes). Leaves one slot for storms; false if none.
   */
  ashBolt(from: THREE.Vector3, to: THREE.Vector3, ground?: boolean, width?: number): boolean;
}

interface Pending {
  active: boolean;
  player: boolean;
  skyId: number;
  tracked: TrackedPlane | null;
  part: string | null;
  superbolt: boolean;
  t: number;
  dur: number;
  p0: THREE.Vector3;
  v0: THREE.Vector3;
  from: THREE.Vector3;
  hasFrom: boolean;
  coronaT: number;
}

interface Impact {
  active: boolean;
  plane: PlaneTarget | null;
  wreck: boolean;
  parts: [string | null, string | null];
  target: StrikeTarget;
  superbolt: boolean;
  dist: number;
  source: string;
}

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _e = new THREE.Vector3();
const _f = new THREE.Vector3();
const _col = new THREE.Color();
const COL_BOLT = new THREE.Color(4.6, 5.3, 8.4);
const COL_SUPER = new THREE.Color(6.5, 3.6, 11);
const COL_CRAWL = new THREE.Color(4.2, 4.6, 8.8);
const COL_SPRITE = new THREE.Color(9, 1.1, 1.4);
const COL_ASH = new THREE.Color(6.2, 4.1, 10.5); // E01: violet-white volcanic lightning
const rr = (a: number, b: number) => a + Math.random() * (b - a);

export class StormStrike implements FeatureSystem, StormStrikeApi {
  readonly name = 'stormstrike';
  readonly pool = new BoltPool();
  readonly targeting: Targeting;
  readonly planes: PlaneStrike;
  readonly outcomes: Outcomes;
  magnet = false;
  /** Magnet auto-off time (s of game time left), Infinity = stays on. */
  magnetLeft = Infinity;
  layer: StrikeLayer | null = null;

  private nextStorm = 4;
  private nextMagnet = 1.5;
  private nextSprite = 0;
  private pend: Pending[] = [];
  private impacts: Impact[] = [];
  private strikeTimes = new Float32Array(16);
  private strikeHead = 0;
  private strikes = 0;
  private time = 0;
  private lastTarget: string | null = null;
  private tmpT = newTarget();
  private coronaPts: THREE.Vector3[] = [];
  private coronaDirs: THREE.Vector3[] = [];
  private coronaNames: string[] = [];
  private offs: (() => void)[] = [];
  private lowQ = false;

  constructor(private ctx: GameContext) {
    this.targeting = new Targeting(ctx);
    this.planes = new PlaneStrike(ctx);
    this.outcomes = new Outcomes(ctx);
    for (let i = 0; i < 3; i++) {
      this.pend.push({ active: false, player: false, skyId: -1, tracked: null, part: null, superbolt: false, t: 0, dur: 1, p0: new THREE.Vector3(), v0: new THREE.Vector3(), from: new THREE.Vector3(), hasFrom: false, coronaT: 0 });
    }
    for (let i = 0; i < POOL_SLOTS; i++) {
      this.impacts.push({ active: false, plane: null, wreck: false, parts: [null, null], target: newTarget(), superbolt: false, dist: 0, source: '' });
    }
    for (let i = 0; i < 8; i++) {
      this.coronaPts.push(new THREE.Vector3());
      this.coronaDirs.push(new THREE.Vector3());
    }
    this.strikeTimes.fill(-1);
  }

  get rate(): number {
    return SS.rate;
  }

  set rate(v: number) {
    SS.rate = THREE.MathUtils.clamp(v, 0.2, 5);
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const { ctx } = this;
    ctx.engine.scene.add(this.pool.mesh);
    this.pool.onStroke = (slot, k, end, energy) => this.onStroke(slot, k, end, energy);
    this.applyQuality();
    const env = ctx.env as unknown as EnvExt;
    env.suppressAmbientLightning = true; // one scheduler: E03 owns storm lightning
    const ev = ctx.events;
    this.offs.push(
      ev.on('qualityChanged', () => this.applyQuality()),
      ev.on('originShift', ({ delta }) => this.onShift(delta.x, delta.z)),
      ev.on('planeSpawned', () => {
        this.planes.resetFor(ctx.planes.currentTracked);
        this.cancelPending(true);
      }),
      ev.on('carReset', () => this.outcomes.resetCar()),
    );
  }

  warmup(): void {
    // the bolt material compiles with the scene warm-up (mesh.userData.warmup); nothing else to prepare
  }

  private applyQuality(): void {
    const lvl = this.ctx.quality.level;
    const idx = lvl === 'low' ? 0 : lvl === 'medium' ? 1 : 2;
    this.lowQ = idx === 0;
    this.pool.setQuality(!this.lowQ, SS.maxBolts[idx] ?? 4);
  }

  private onShift(dx: number, dz: number): void {
    this.pool.shift(dx, dz);
    for (const p of this.pend) {
      if (!p.active) continue;
      p.p0.x -= dx;
      p.p0.z -= dz;
      p.from.x -= dx;
      p.from.z -= dz;
    }
    for (const im of this.impacts) {
      if (!im.active) continue;
      im.target.position.x -= dx;
      im.target.position.z -= dz;
    }
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.planes.dispose();
    this.pool.dispose();
    const env = this.ctx.env as unknown as EnvExt;
    env.suppressAmbientLightning = false;
  }

  // ───────────────────────────── helpers ─────────────────────────────
  get stormEffective(): number {
    const env = this.ctx.env as unknown as EnvExt & { weather?: { storm: number } };
    return env.stormEffective ?? env.weather?.storm ?? 0;
  }

  playerPos(out: THREE.Vector3): THREE.Vector3 {
    const { ctx } = this;
    if (ctx.game.mode === 'plane' && ctx.planes.active) return out.copy(ctx.planes.state.position);
    if (ctx.walker?.focus) return out.copy(ctx.walker.focus);
    if (ctx.game.mode === 'car' && ctx.vehicle.active) return out.copy(ctx.vehicle.state.position);
    const f = ctx.control?.active?.focus;
    if (f) return out.copy(f);
    if (ctx.vehicle.active) return out.copy(ctx.vehicle.state.position);
    return out.copy(ctx.engine.camera.position);
  }

  private cloudBase(x: number, z: number, ground: number): number {
    return Math.max(CONFIG.env.clouds.altitudeMin + SS.cloudBaseAdd, ground + 450);
  }

  private width(to: THREE.Vector3, superbolt: boolean): number {
    const d = this.ctx.engine.camera.position.distanceTo(to);
    let w = THREE.MathUtils.clamp(d * SS.widthPerM, SS.widthNear, SS.widthMax);
    if (d > 1000) w = Math.max(w, SS.widthMin);
    return w * (superbolt ? SS.superWidth : 1);
  }

  private recordStrike(label: string): void {
    this.strikes++;
    this.lastTarget = label;
    this.strikeTimes[this.strikeHead] = this.time;
    this.strikeHead = (this.strikeHead + 1) % this.strikeTimes.length;
  }

  private avgInterval(): number | null {
    let n = 0;
    let min = Infinity;
    let max = -Infinity;
    for (const t of this.strikeTimes) {
      if (t < 0 || this.time - t > 60) continue;
      n++;
      min = Math.min(min, t);
      max = Math.max(max, t);
    }
    return n >= 2 ? (max - min) / (n - 1) : null;
  }

  // ───────────────────────────── the strike API ─────────────────────────────
  strike(o: StrikeOptions): boolean {
    try {
      return this.strikeInner(o);
    } catch (err) {
      reportError('[stormstrike] strike failed', err);
      return false;
    }
  }

  private strikeInner(o: StrikeOptions): boolean {
    const { ctx } = this;
    const superbolt = !!o.superbolt;
    // plane targets: St. Elmo's warning first (unless warn: false)
    const player = this.planes.player();
    const isPlayerPlane = !!player && (o.plane ? o.plane === player.tracked : o.target === 'plane' && o.skyPlaneId === undefined);
    if (isPlayerPlane || o.skyPlaneId !== undefined) {
      const pt = isPlayerPlane ? player : this.planes.sky(o.skyPlaneId!, true);
      if (pt) {
        if (o.warn !== false && pt.tracked.body) return this.startWarning(pt, o.part ?? null, superbolt, o.from ?? null);
        return this.boltToPlane(pt, o.part ?? null, superbolt, o.from ?? null, o.source ?? 'api');
      }
    }
    // F05: an exact target (around-me scan, chains, crowds, cars)
    if (o.exact) return this.boltToTarget(o.exact, superbolt, o.from ?? null, o.crawler ?? false, o.source ?? 'api');
    // a world point: what is there?
    const t = this.tmpT;
    if (o.target === 'tree' && this.targeting.treeAt(o.to.x, o.to.z, 30, t)) {
      // the tallest tree near the point takes it (crown hit)
    } else if (o.target) {
      const gy = this.targeting.ground(o.to.x, o.to.z);
      t.kind = o.target === 'tree' ? 'ground' : o.target;
      t.sub = o.target === 'car' ? 'car' : o.target === 'npc' ? 'crowd' : o.target === 'structure' ? 'roof' : o.target === 'water' ? 'water' : 'ground';
      t.position.copy(o.to);
      t.height = Math.max(0, o.to.y - gy);
      t.score = 0;
      t.ref = null;
      // the player car right there?
      const v = ctx.vehicle;
      if (o.target === 'car' && v.active && v.state.position.distanceTo(o.to) < 6) t.sub = 'playercar';
    } else {
      this.targeting.pick(o.to.x, o.to.z, t, { planes: false, radius: 18 });
      // explicit points keep their exact spot unless something tall is right there
      if (t.sub === 'ground' || t.sub === 'water') t.position.set(o.to.x, t.position.y, o.to.z);
    }
    return this.boltToTarget(t, superbolt, o.from ?? null, o.crawler ?? Math.random() < SS.crawlerChance, o.source ?? 'api');
  }

  strikePlayer(superbolt = false, part?: string): boolean {
    const { ctx } = this;
    const player = this.planes.player();
    if (player) {
      if (player.tracked.body) return this.startWarning(player, part ?? null, superbolt, null);
      const piece = this.planes.wreckPiece();
      if (piece) {
        piece.object.getWorldPosition(_a);
        return this.boltToWreck(piece, _a, superbolt);
      }
    }
    const pos = this.playerPos(_a);
    if (ctx.game.mode === 'car' && ctx.vehicle.active && !ctx.vehicle.state.exploded) {
      return this.strike({ to: _b.copy(pos).setY(pos.y + 1.2), target: 'car', superbolt, source: 'magnet' });
    }
    return this.strike({ to: _b.set(pos.x + rr(-6, 6), this.targeting.ground(pos.x, pos.z), pos.z + rr(-6, 6)), superbolt, source: 'magnet' });
  }

  strikeCrosshair(superbolt = false): boolean {
    const { ctx } = this;
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_d);
    const o = _c.copy(cam.position);
    let hitDist = -1;
    try {
      const hit = ctx.physics.raycast(o, _d, 3000);
      if (hit) hitDist = hit.toi;
    } catch {
      hitDist = -1;
    }
    if (hitDist < 0) {
      // march the terrain height
      for (let s = 20; s < 3000; s += 20) {
        _e.copy(o).addScaledVector(_d, s);
        if (_e.y <= this.targeting.ground(_e.x, _e.z)) {
          hitDist = s;
          break;
        }
      }
    }
    if (hitDist < 0) hitDist = 600;
    _e.copy(o).addScaledVector(_d, hitDist);
    return this.strike({ to: _e, superbolt, source: 'crosshair' });
  }

  // ───────────────────────────── plane strikes ─────────────────────────────
  private startWarning(pt: PlaneTarget, part: string | null, superbolt: boolean, from: THREE.Vector3 | null): boolean {
    // already warned? (one pending per plane)
    for (const p of this.pend) if (p.active && p.tracked === pt.tracked) return true;
    const p = this.pend.find((x) => !x.active);
    if (!p) return this.boltToPlane(pt, part, superbolt, from, 'warnfull');
    p.active = true;
    p.player = pt.player;
    p.skyId = pt.sky ? pt.sky.id : -1;
    p.tracked = pt.tracked;
    p.part = part;
    p.superbolt = superbolt;
    p.t = 0;
    p.dur = rr(SS.warnMin, SS.warnMax);
    this.planes.planePos(pt, p.p0);
    this.planes.planeVel(pt, p.v0);
    p.hasFrom = !!from;
    if (from) p.from.copy(from);
    p.coronaT = 0;
    if (pt.player) this.ctx.events.emit('masterCaution', { text: "ST. ELMO'S FIRE", level: 'caution' });
    this.ctx.events.emit('strikeWarning', { position: p.p0, seconds: p.dur, player: pt.player });
    return true;
  }

  private cancelPending(all: boolean): void {
    for (const p of this.pend) if (p.active && (all || p.player)) p.active = false;
    this.pool.coronaClear();
  }

  private resolvePending(p: Pending): PlaneTarget | null {
    if (p.player) {
      const pl = this.planes.player();
      return pl && pl.tracked === p.tracked ? pl : null;
    }
    return this.planes.sky(p.skyId);
  }

  private updatePending(dt: number): void {
    const cam = this.ctx.engine.camera.position;
    let best: Pending | null = null;
    let bestD = Infinity;
    for (const p of this.pend) {
      if (!p.active) continue;
      const pt = this.resolvePending(p);
      if (!pt || !pt.tracked.body) {
        p.active = false;
        continue;
      }
      p.t += dt;
      this.planes.planePos(pt, _a);
      const d = _a.distanceTo(cam);
      if (d < bestD) {
        bestD = d;
        best = p;
      }
      if (p.t >= p.dur) {
        p.active = false;
        // dodge: far off the predicted path → the bolt misses and hits the ground under where it expected you
        _b.copy(p.p0).addScaledVector(p.v0, p.t);
        const off = _a.distanceTo(_b);
        if (off > SS.dodge) {
          if (p.player) this.ctx.events.emit('toast', { text: '⚡ Dodged the bolt!', ms: 1400 });
          const gy = this.targeting.ground(_b.x, _b.z);
          this.strike({ to: _c.set(_b.x, gy, _b.z), superbolt: p.superbolt, source: 'dodged' });
        } else this.boltToPlane(pt, p.part, p.superbolt, p.hasFrom ? p.from : null, p.player ? 'storm' : 'sky');
      }
    }
    // corona on the most visible warned plane
    if (best && best.active && bestD < 6000) {
      const pt = this.resolvePending(best);
      if (pt) {
        const k = Math.min(1, best.t / best.dur);
        best.coronaT -= dt;
        this.planes.planePos(pt, _a);
        if (best.coronaT <= 0) {
          best.coronaT = 0.04;
          const v = pt.visual;
          const n = this.planes.coronaParts(v, this.coronaNames);
          v.root.updateWorldMatrix(true, false);
          const m = v.root.matrixWorld;
          for (let i = 0; i < n && i < this.coronaPts.length; i++) {
            this.planes.partPoint(v, this.coronaNames[i], this.coronaPts[i]).applyMatrix4(m);
            this.planes.partNormal(v, this.coronaNames[i], this.coronaDirs[i]).transformDirection(m);
          }
          const scale = THREE.MathUtils.clamp(v.dims.span * 0.045, 0.7, 3.2);
          this.pool.coronaSet(this.coronaPts, this.coronaDirs, Math.min(n, this.coronaPts.length), k, scale, _a);
        } else this.pool.coronaFollow(_a, k);
      }
    } else this.pool.coronaClear();
  }

  /** The bolt connects with a plane part (or two for a superbolt). */
  private boltToPlane(pt: PlaneTarget, part: string | null, superbolt: boolean, from: THREE.Vector3 | null, source: string): boolean {
    const v = pt.visual;
    if (!pt.tracked.body) return false;
    const p1 = part && v.partByName[part] && this.planes.attached(v, part) ? part : this.planes.pickPart(pt);
    if (!p1) return false;
    const p2 = superbolt ? this.planes.pickPart(pt, p1) : null;
    v.root.updateWorldMatrix(true, false);
    const local = this.planes.partPoint(v, p1, new THREE.Vector3());
    const to = _a.copy(local).applyMatrix4(v.root.matrixWorld);
    const gy = this.targeting.ground(to.x, to.z);
    const base = this.cloudBase(to.x, to.z, gy);
    const fromP = _b;
    if (from) fromP.copy(from);
    else if (to.y > base - 120) fromP.set(to.x + rr(-160, 160), to.y + rr(SS.aboveCloudFrom[0], SS.aboveCloudFrom[1]), to.z + rr(-160, 160));
    else fromP.set(to.x + rr(-220, 220), Math.max(base, to.y + 260), to.z + rr(-220, 220));
    // the current leaves through the far extremity, down and behind the plane
    const exitName = p2 ?? this.planes.exitPart(v, p1);
    const exitFrom = this.planes.partPoint(v, exitName, _c).applyMatrix4(v.root.matrixWorld);
    this.planes.planeVel(pt, _d);
    const sp = _d.length();
    if (sp > 1) _d.multiplyScalar(1 / sp);
    const drop = Math.min(rr(380, 900), Math.max(60, exitFrom.y - gy));
    const exitTo = _e.copy(exitFrom).addScaledVector(_d, -rr(80, 220)).add(_f.set(rr(-140, 140), -drop, rr(-140, 140)));
    const slot = this.build('bolt', fromP, to, superbolt, { attach: v.root, local, exitFrom, exitTo });
    if (slot < 0) return false;
    const im = this.impacts[slot];
    im.active = true;
    im.plane = pt;
    im.wreck = false;
    im.parts[0] = p1;
    im.parts[1] = p2;
    im.superbolt = superbolt;
    im.target.kind = 'plane';
    im.target.sub = pt.player ? 'plane' : 'skyplane';
    im.target.position.copy(to);
    im.source = source;
    im.dist = this.ctx.engine.camera.position.distanceTo(to);
    this.recordStrike(`${pt.player ? 'your plane' : `sky plane #${pt.sky?.id}`} · ${p1}${p2 ? ` + ${p2}` : ''}`);
    return true;
  }

  private boltToWreck(piece: import('../../plane/types').WreckPiece, at: THREE.Vector3, superbolt: boolean): boolean {
    const gy = this.targeting.ground(at.x, at.z);
    const base = this.cloudBase(at.x, at.z, gy);
    _b.set(at.x + rr(-200, 200), Math.max(base, at.y + 300), at.z + rr(-200, 200));
    _c.copy(at);
    const slot = this.build('bolt', _b, _c, superbolt, { attach: piece.object, local: _d.set(0, 0, 0) });
    if (slot < 0) return false;
    const im = this.impacts[slot];
    im.active = true;
    im.plane = null;
    im.wreck = true;
    im.parts[0] = null;
    im.parts[1] = null;
    im.superbolt = superbolt;
    im.target.kind = 'plane';
    im.target.sub = 'wreck';
    im.target.position.copy(at);
    im.target.ref = piece;
    im.source = 'wreck';
    im.dist = this.ctx.engine.camera.position.distanceTo(at);
    this.recordStrike('wreck');
    return true;
  }

  // ───────────────────────────── ground strikes ─────────────────────────────
  private boltToTarget(t: StrikeTarget, superbolt: boolean, from: THREE.Vector3 | null, crawler: boolean, source: string): boolean {
    if (t.sub === 'skyplane' && typeof t.ref === 'number') {
      const pt = this.planes.sky(t.ref, true);
      if (pt) return this.startWarning(pt, null, superbolt, from);
    }
    // T8 hook (T8-N10): a bolt ending inside a ki dome ends on its shell (it crawls over the glass in veins)
    if (this.ctx.features.heroBulwark?.bolt(t.position)) {
      t.kind = 'ground';
      t.sub = 'ground';
      t.ref = null;
      t.height = 0;
    }
    const to = t.position;
    const gy = this.targeting.ground(to.x, to.z);
    const base = this.cloudBase(to.x, to.z, gy);
    if (from) _b.copy(from);
    else _b.set(to.x + rr(-260, 260), Math.max(base, to.y + 300), to.z + rr(-260, 260));
    const slot = this.build('bolt', _b, to, superbolt, null);
    if (slot < 0) return false;
    const im = this.impacts[slot];
    im.active = true;
    im.plane = null;
    im.wreck = false;
    im.parts[0] = null;
    im.parts[1] = null;
    im.superbolt = superbolt;
    const T = im.target;
    T.kind = t.kind;
    T.sub = t.sub;
    T.position.copy(to);
    T.height = t.height;
    T.score = t.score;
    T.ref = t.ref;
    im.source = source;
    im.dist = this.ctx.engine.camera.position.distanceTo(to);
    this.recordStrike(t.sub);
    // spider crawler along the cloud base (not on low quality)
    if (crawler && !this.lowQ && this.pool.freeSlot() > 0) {
      const ang = Math.random() * Math.PI * 2;
      const len = rr(1500, 4000);
      _c.set(_b.x + rr(-200, 200), _b.y + rr(-30, 60), _b.z + rr(-200, 200));
      _d.set(_c.x + Math.sin(ang) * len, _c.y + rr(-80, 120), _c.z + Math.cos(ang) * len);
      this.build('crawler', _c, _d, false, null);
    }
    return true;
  }

  private build(kind: BoltKind, from: THREE.Vector3, to: THREE.Vector3, superbolt: boolean, att: { attach: THREE.Object3D; local: THREE.Vector3; exitFrom?: THREE.Vector3; exitTo?: THREE.Vector3 } | null, width?: number, lifeS?: number, color?: THREE.Color): number {
    const arc = kind === 'arc';
    const w = width ?? (kind === 'sprite' ? rr(40, 90) : kind === 'crawler' ? this.width(to, false) * 0.55 : this.width(to, superbolt));
    _col.copy(color ?? (kind === 'sprite' ? COL_SPRITE : kind === 'crawler' ? COL_CRAWL : superbolt ? COL_SUPER : COL_BOLT));
    const slot = this.pool.build({
      from,
      to,
      width: w,
      color: _col,
      branches: arc ? rr(2, 5) : kind === 'crawler' ? rr(8, 14) : rr(SS.branchesMin, SS.branchesMax) * (this.lowQ ? 0.6 : 1),
      subMax: this.lowQ || arc ? 0 : SS.subBranchesMax,
      rough: kind === 'crawler' ? 0.3 : arc ? 0.5 : SS.roughness,
      kind,
      life: lifeS ?? (kind === 'sprite' ? rr(0.25, 0.4) : kind === 'crawler' ? rr(0.6, 1.0) : arc ? rr(0.16, 0.28) : rr(SS.lifeMin, SS.lifeMax)),
      strokes: kind === 'sprite' ? 1 : arc ? 2 : Math.round(rr(SS.strokesMin, SS.strokesMax + 0.99)),
      leader: kind === 'crawler' ? rr(0.3, 0.5) : arc ? 0.025 : rr(SS.leaderS[0], SS.leaderS[1]),
      energy: superbolt ? 1.5 : kind === 'crawler' ? 0.7 : 1,
      attach: att?.attach ?? null,
      attachLocal: att?.local ?? null,
      exitFrom: att?.exitFrom ?? null,
      exitTo: att?.exitTo ?? null,
    });
    if (slot >= 0) this.impacts[slot].active = false; // the caller fills it (crawlers / sprites carry no impact)
    return slot;
  }

  /** F05 zaps: a short arc between two points (no flash, thunder or impact). */
  arc(from: THREE.Vector3, to: THREE.Vector3, width = 0.16, life?: number): boolean {
    // always leave one slot for a real bolt
    if (this.pool.alive >= this.pool.maxBolts - 1) return false;
    try {
      return this.build('arc', from, to, false, null, width, life) >= 0;
    } catch (err) {
      reportError('[stormstrike] arc failed', err);
      return false;
    }
  }

  /** E01 volcanic lightning (see StormStrikeApi.ashBolt). */
  ashBolt(from: THREE.Vector3, to: THREE.Vector3, ground = false, width?: number): boolean {
    if (this.pool.alive >= this.pool.maxBolts - 1) return false;
    try {
      const w = width ?? (ground ? rr(2.6, 4.2) : rr(1.8, 3.2));
      return this.build(ground ? 'bolt' : 'crawler', from, to, false, null, w, ground ? rr(0.35, 0.6) : rr(0.28, 0.5), COL_ASH) >= 0;
    } catch (err) {
      reportError('[stormstrike] ashBolt failed', err);
      return false;
    }
  }

  /** A return stroke started in a slot: flash, shake, thunder, and on the first one the damage. */
  private onStroke(slot: number, k: number, end: THREE.Vector3, energy: number): void {
    const { ctx } = this;
    const kind = this.pool.slots[slot]?.kind ?? 'bolt';
    if (kind === 'arc') return;
    const cam = ctx.engine.camera.position;
    const d = cam.distanceTo(end);
    const env = ctx.env as unknown as EnvExt;
    const flash = Math.max(0, 1 - d / SS.flashRange) * Math.min(1.2, energy) * (kind === 'sprite' ? 0.25 : kind === 'crawler' ? 0.55 : 1);
    if (flash > 0.02) env.addFlash?.(Math.min(1, flash), k === 0 ? SS.flashDecay : SS.flashDecay * 0.6);
    if (kind !== 'bolt') return;
    if (k === 0) {
      if (d < SS.shakeRange) {
        try {
          ctx.cameraRig.shake(SS.shake * (1 - d / SS.shakeRange) * Math.min(1.5, energy), 0.5);
        } catch {
          /* camera */
        }
      }
      if (d < SS.fxFlashRange) {
        const f = ctx.fx.flash as ((x: number, y: number, z: number, peak: number, decay: number, distance: number, delay?: number, r?: number, g?: number, b?: number) => void) | undefined;
        f?.call(ctx.fx, end.x, end.y + 6, end.z, 5200 * Math.min(1.5, energy), 11, 260, 0, 0.72, 0.84, 1);
      }
      ctx.events.emit('lightning', { position: _f.copy(end), intensity: THREE.MathUtils.clamp(1 - d / 2600, 0.15, 1) + (energy > 1.2 ? 0.25 : 0) });
      this.applyImpact(slot, end);
    } else {
      // later strokes re-light the attach point
      const im = this.impacts[slot];
      if (im.plane && d < 1500) ctx.fx.sparks(end, _a.set(0, 1, 0), 0.7);
    }
  }

  private applyImpact(slot: number, end: THREE.Vector3): void {
    const im = this.impacts[slot];
    if (!im.active) return;
    im.active = false;
    const { ctx } = this;
    const sup = im.superbolt;
    if (im.plane) {
      const pt = im.plane;
      im.plane = null;
      if (!pt.tracked.body) return;
      // the attach point now (the plane moved during the leader)
      const v = pt.visual;
      v.root.updateWorldMatrix(true, false);
      for (const part of im.parts) {
        if (!part || !this.planes.attached(v, part)) continue;
        const at = this.planes.partPoint(v, part, _c).applyMatrix4(v.root.matrixWorld);
        this.planes.hit(pt, part, at, sup);
        if (!pt.tracked.body) break;
      }
      ctx.events.emit('strike', { position: _f.copy(end), target: 'plane', part: im.parts[0] ?? undefined, superbolt: sup, source: im.source });
      return;
    }
    if (im.wreck) {
      const piece = im.target.ref as import('../../plane/types').WreckPiece | null;
      if (piece) this.planes.hitWreck(piece, end);
      ctx.events.emit('strike', { position: _f.copy(end), target: 'plane', superbolt: sup, source: im.source });
      return;
    }
    // F05's layer first (people x-ray, car electrics, trees, the hero), then E03's outcomes minus what it took
    let took = 0;
    if (this.layer) {
      try {
        took = this.layer(im.target, sup, im.source) | 0;
      } catch (err) {
        reportError('[stormstrike] F05 layer failed', err);
      }
    }
    this.outcomes.apply(im.target, sup, took);
    ctx.events.emit('strike', { position: _f.copy(im.target.position), target: im.target.kind, superbolt: sup, deferPeople: (took & TOOK.PEOPLE) !== 0, source: im.source });
  }

  // ───────────────────────────── schedulers ─────────────────────────────
  private stormInterval(storm: number): number {
    return rr(SS.intervalMin, SS.intervalMax) / Math.max(0.05, storm) / Math.max(0.2, SS.rate);
  }

  private updateScheduler(dt: number): void {
    const { ctx } = this;
    if (ctx.game.state !== 'driving' || !SS.enabled) return;
    const storm = this.stormEffective;
    // B25's realm scheduler takes over inside the storm realm (it calls strike() itself)
    const realm = (ctx as unknown as { features?: { biomeStorm?: { realmWeight?: number } } }).features?.biomeStorm?.realmWeight ?? 0;
    if (storm >= SS.stormMin && realm <= 0.5) {
      this.nextStorm -= dt;
      if (this.nextStorm <= 0) {
        this.nextStorm = this.stormInterval(storm);
        this.stormStrike(storm);
      }
    } else this.nextStorm = Math.min(this.nextStorm, 2 + Math.random() * 3);
    // lightning magnet: the player is the target, any weather
    if (this.magnet) {
      this.magnetLeft -= dt;
      if (this.magnetLeft <= 0) {
        this.magnet = false;
        this.magnetLeft = Infinity;
        ctx.events.emit('toast', { text: '🧲 Lightning magnet off', ms: 1200 });
      } else {
        this.nextMagnet -= dt;
        if (this.nextMagnet <= 0) {
          this.nextMagnet = rr(SS.magnetMin, SS.magnetMax) / Math.max(0.2, SS.rate);
          this.strikePlayer(Math.random() < SS.superChance * 3);
        }
      }
    }
    // red sprites above the storm when you fly high (not on phones)
    if (storm >= SS.stormMin && !ctx.quality.isMobile && !this.lowQ && ctx.engine.camera.position.y > SS.spriteCamAlt) {
      this.nextSprite -= dt;
      if (this.nextSprite <= 0) {
        this.nextSprite = rr(3, 9) / Math.max(0.3, storm);
        if (Math.random() < SS.spriteChance * 2) this.sprite();
      }
    }
  }

  private stormStrike(storm: number): void {
    const { ctx } = this;
    const superbolt = Math.random() < SS.superChance;
    // the player's plane?
    const player = this.planes.player();
    if (player && player.tracked.body && storm > SS.planeStormMin) {
      let p = SS.planeChance;
      if (ctx.planes.state.altitudeAgl > SS.planeHighAgl) p *= SS.planeHighMul;
      const env = ctx.env as unknown as EnvExt;
      if (env.insideStormCell?.(ctx.planes.state.position)) p *= SS.cumulonimbusMul;
      if (Math.random() < p) {
        this.startWarning(player, null, superbolt, null);
        return;
      }
    }
    const around = this.playerPos(_a);
    const pt = this.targeting.randomPoint(around, SS.radius, _b);
    const t = this.targeting.pick(pt.x, pt.z, this.tmpT, { planes: true });
    this.boltToTarget(t, superbolt, null, Math.random() < SS.crawlerChance, 'storm');
  }

  /** A red sprite flickering high above the storm, somewhere ahead of the camera. */
  sprite(): boolean {
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_d);
    _d.y = 0;
    if (_d.lengthSq() < 1e-6) _d.set(0, 0, 1);
    _d.normalize();
    const ang = rr(-0.7, 0.7);
    const ca = Math.cos(ang), sa = Math.sin(ang);
    const dx = _d.x * ca - _d.z * sa, dz = _d.x * sa + _d.z * ca;
    const dist = rr(4000, 11000);
    const h = rr(1500, 3200);
    _a.set(cam.position.x + dx * dist, cam.position.y + rr(900, 2600) + h, cam.position.z + dz * dist);
    _b.set(_a.x, _a.y - h, _a.z);
    return this.build('sprite', _a, _b, false, null) >= 0;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    this.time += dt;
    const fog = ctx.engine.scene.fog as THREE.Fog | null;
    if (fog && (fog as THREE.Fog).isFog) this.pool.setFog(fog.near, fog.far);
    const cam = ctx.engine.camera;
    this.pool.viewRight.setFromMatrixColumn(cam.matrixWorld, 0).normalize();
    this.updateScheduler(dt);
    this.updatePending(dt);
    this.pool.update(dt);
    this.outcomes.tick(dt);
  }

  // ───────────────────────────── status ─────────────────────────────
  status(): StormStrikeStatus {
    const tracked = this.planes.player()?.tracked ?? null;
    let pending = 0;
    for (const p of this.pend) if (p.active) pending++;
    return {
      rate: SS.rate,
      magnet: this.magnet,
      storm: Math.round(this.stormEffective * 100) / 100,
      alive: this.pool.alive,
      strikes: this.strikes,
      avgInterval: this.avgInterval(),
      lastTarget: this.lastTarget,
      lastPart: this.planes.lastPart,
      pendingWarnings: pending,
      plane: tracked ? this.planes.charges(tracked) : null,
      planeTotal: Math.round(this.planes.totalCharge(tracked) * 100) / 100,
      failures: this.planes.failures.slice(-8),
      ground: this.outcomes.lastText,
    };
  }
}
