import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { StormStrikeApi } from '../stormstrike/StormStrike';
import type { StrikeTarget } from '../stormstrike/Targeting';
import { AroundMe } from './AroundMe';
import { BallLightning } from './BallLightning';
import { LC } from './config';
import './events';
import { LightningOutcomes } from './Outcomes';
import { XRay } from './XRay';
import { lowQ, nearestCar, rr } from './util';
import { len2 } from '../../core/math';

declare module '../../game/features' {
  interface FeatureMap {
    lightning: LightningApi;
  }
}

/** Public API on ctx.features.lightning (F06 chaos director, E08, the god menu, agent commands). */
export interface LightningApi {
  /** "Lightning around me" (any weather). */
  around: boolean;
  /** Around-me strikes per minute (2–30). */
  aroundRate: number;
  /** F06: strikes per minute added on top (Lively 1 … Apocalypse 12). */
  chaosRate: number;
  /** B25: ball-lightning odds multiplier (4 inside the storm realm, else 1). */
  ballRate: number;
  /** n strikes around the player within `seconds` (F06's `lightning.burst`). */
  burst(n?: number, seconds?: number): void;
  /** Ball lightning at a LOCAL point, rolling along `dir` (XZ) or toward the player. False on low quality. */
  ball(at: THREE.Vector3, dir?: THREE.Vector3 | null): boolean;
  readonly orbs: number;
  /** A bolt into the nearest crowd / a tree ahead / a car near you: '' on success, else 'error: …'. */
  strikeCrowd(superbolt?: boolean): string;
  strikeTree(superbolt?: boolean): string;
  strikeOtherCar(superbolt?: boolean): string;
  state(): Record<string, unknown>;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _t: StrikeTarget = { kind: 'ground', sub: 'ground', position: new THREE.Vector3(), height: 0, score: 0, ref: null };
/** `lightning strike tree` search circles: (distance ahead, radius) pairs, nearest first (m). */
const TREE_PROBES = [80, 60, 190, 130, 0, 320];

/**
 * F05 · Lightning strikes (T4). On top of E03's strike core (ctx.features.stormstrike): the "around me" scheduler,
 * the ground-level outcomes that make clips (x-rayed crowds flung limp, fried cars, burning trees, the hero charging
 * up, glowing Lichtenberg burns), chains between tall things, the lightning rod and ball lightning.
 */
export class Lightning implements FeatureSystem, LightningApi {
  readonly name = 'lightning';
  readonly xray = new XRay();
  ballRate = 1;
  am!: AroundMe;
  outcomes!: LightningOutcomes;
  balls!: BallLightning;
  private S: StormStrikeApi | null = null;
  private offs: (() => void)[] = [];
  private time = 0;
  private slowT = -1e9;
  private last: { target: string; source: string; t: number; x: number; z: number } | null = null;
  private strikesSeen = 0;

  constructor(readonly ctx: GameContext) {}

  // ───────────────────────────── API ─────────────────────────────
  get around(): boolean {
    return !!this.am?.on;
  }

  set around(v: boolean) {
    if (this.am) this.am.on = !!v;
  }

  get orbs(): number {
    return this.balls?.count ?? 0;
  }

  get aroundRate(): number {
    return LC.aroundRate;
  }

  set aroundRate(v: number) {
    if (Number.isFinite(v)) LC.aroundRate = THREE.MathUtils.clamp(Math.round(v), LC.rateMin, LC.rateMax);
  }

  get chaosRate(): number {
    return this.am?.chaosRate ?? 0;
  }

  set chaosRate(v: number) {
    if (this.am) this.am.chaosRate = Math.max(0, Number(v) || 0);
  }

  burst(n = 5, seconds = 10): void {
    this.am?.burst(n, seconds);
  }

  ball(at: THREE.Vector3, dir: THREE.Vector3 | null = null): boolean {
    return !!this.balls?.spawn(at, dir);
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const { ctx } = this;
    const S = ctx.features.stormstrike ?? null;
    if (!S) {
      reportError('[lightning] F05 needs E03 (stormstrike): not created');
      return;
    }
    this.S = S;
    this.am = new AroundMe(ctx, S);
    this.outcomes = new LightningOutcomes(ctx, S, this.xray);
    this.balls = new BallLightning(ctx, S, this.outcomes);
    ctx.engine.scene.add(this.xray.mesh);
    S.layer = (t, sup, source) => this.onImpact(t, sup, source);
    const ev = ctx.events;
    this.offs.push(
      ev.on('strike', (e) => {
        this.strikesSeen++;
        this.last = { target: e.target, source: e.source ?? '', t: Math.round(this.time * 10) / 10, x: e.position.x, z: e.position.z };
      }),
      ev.on('originShift', ({ delta }) => {
        this.am.shift(delta.x, delta.z);
        this.balls.shift(delta.x, delta.z);
        this.outcomes.shift(delta.x, delta.z);
      }),
      ev.on('carReset', (e) => (e.keepScene ? this.outcomes?.resetCar() : this.reset())),
      ev.on('planeSpawned', () => this.reset()),
      ev.on('qualityChanged', () => {
        if (lowQ(ctx)) this.balls.clear();
      }),
    );
  }

  /** Reset (R): pending strikes, orbs, x-rays and timed follow-ups cleared; the toggle stays. */
  private reset(): void {
    this.am?.clear();
    this.balls?.clear();
    this.outcomes?.clear();
    this.xray.clear();
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    if (this.S && this.S.layer) this.S.layer = null;
    this.outcomes?.clear();
    this.xray.dispose();
  }

  update(dt: number): void {
    if (!this.S) return;
    this.time += dt;
    this.am.update(dt);
    this.outcomes.tick(dt);
    this.balls.update(dt);
    this.xray.update(this.time);
  }

  // ───────────────────────────── every ground impact (E03 layer) ─────────────────────────────
  private onImpact(t: StrikeTarget, sup: boolean, source: string): number {
    const { ctx } = this;
    const took = this.outcomes.apply(t, sup, source);
    const p = t.position;
    const cam = ctx.engine.camera.position;
    const d = cam.distanceTo(p);
    // drivers flinch: brake, swerve, reverse around a bolt (T5 traffic)
    if (t.kind !== 'plane' && t.kind !== 'water') {
      try {
        ctx.features.traffic?.panic(p, sup ? 90 : 55);
      } catch (err) {
        reportError('[lightning] traffic.panic failed', err);
      }
    }
    // chains: a tower / pylon / tall structure struck while the sky is busy (around me ≥ 15/min) jumps to the next
    // tall thing within 60 m (roofs included), up to 3 hops. City roofs don't START chains (they are everywhere).
    // Trees carry a chain on (tower → treetop → treetop through a forest; the struck one is already down) but never
    // start one (forests are everywhere).
    const starts = t.sub === 'tower' || t.sub === 'destructible';
    if (source === 'chain') {
      if ((starts || t.sub === 'building' || t.sub === 'tree') && this.outcomes.chainLeft > 0) this.outcomes.chain(t, this.outcomes.chainLeft);
    } else if (starts && this.am.on && this.am.rate >= LC.chainMinRate) this.outcomes.chain(t, Math.round(LC.chainHops));
    // ball lightning: 1 in 30 ground-level strikes you can see (snapped to the ground: a tree's orb rolls from its foot)
    if ((t.kind === 'ground' || t.kind === 'npc' || t.kind === 'car' || t.kind === 'tree') && d < 600 && Math.random() < LC.ballChance * Math.max(0, this.ballRate)) {
      this.balls.spawn(_v.copy(p).setY(p.y), null);
    }
    // the big moments get slow-mo: people thrown, a car fried or a tree split close to the camera
    const big = (took & 1) !== 0 || t.sub === 'car' || t.sub === 'playercar' || (t.sub === 'tree' && d < LC.treeSlowMoRange);
    if (big && d < LC.slowMoRange && this.time - this.slowT > LC.slowMoCooldown && ctx.game.state === 'driving') {
      this.slowT = this.time;
      try {
        ctx.game.slowMo(LC.slowMoScale, LC.slowMoS);
      } catch (err) {
        reportError('[lightning] slowMo failed', err);
      }
    }
    return took;
  }

  // ───────────────────────────── scripted strikes ─────────────────────────────
  /** A bolt into the nearest crowd (within 1.5 km). */
  strikeCrowd(sup = false): string {
    const { ctx, S } = this;
    if (!S) return 'error: lightning not ready';
    let spots: readonly { x: number; z: number; count: number; concert: boolean }[] = [];
    try {
      spots = ctx.npcs.crowdSpots?.() ?? [];
    } catch {
      spots = [];
    }
    S.playerPos(_w);
    let best: { x: number; z: number; count: number; concert: boolean } | null = null;
    let bd = 1500;
    for (const s of spots) {
      const dd = len2(s.x - _w.x, s.z - _w.z) - (s.concert ? 150 : 0) - Math.min(40, s.count);
      if (dd < bd) {
        bd = dd;
        best = s;
      }
    }
    if (!best) return 'error: no crowd within 1.5 km (try: teleport concert)';
    const gy = S.targeting.ground(best.x, best.z);
    _t.kind = 'npc';
    _t.sub = 'crowd';
    _t.position.set(best.x + rr(-2, 2), gy + 1.7, best.z + rr(-2, 2));
    _t.height = 1.8;
    _t.score = 0;
    _t.ref = best;
    return S.strike({ to: _t.position, exact: _t, superbolt: sup, source: 'command' }) ? '' : 'error: no bolt slot free';
  }

  /**
   * A bolt into the tallest tree ahead (terrain forests; the city has none): T3's `terrain.treesNear` over a circle
   * where the camera looks, then a wider one, then all around you. The tree splits, topples charred and burns.
   */
  strikeTree(sup = false): string {
    const { ctx, S } = this;
    if (!S) return 'error: lightning not ready';
    if (!ctx.terrain?.treesNear) return 'error: no trees in this world';
    S.playerPos(_w);
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_v);
    _v.y = 0;
    if (_v.lengthSq() < 1e-6) _v.set(0, 0, 1);
    _v.normalize();
    for (let i = 0; i + 1 < TREE_PROBES.length; i += 2) {
      const ahead = TREE_PROBES[i], r = TREE_PROBES[i + 1];
      const t = S.targeting.treeAt(_w.x + _v.x * ahead, _w.z + _v.z * ahead, r, _t, 0.3);
      if (!t) continue;
      const dist = Math.round(len2(t.position.x - _w.x, t.position.z - _w.z));
      return S.strike({ to: t.position, exact: t, superbolt: sup, source: 'command' }) ? `bolt into a ${Math.round(t.height)} m tree ${dist} m away` : 'error: no bolt slot free';
    }
    return 'error: no trees within 320 m (drive out of the city, into a forest)';
  }

  /** A bolt into the nearest parked / traffic car (not yours) within 300 m. */
  strikeOtherCar(sup = false): string {
    const { ctx, S } = this;
    if (!S) return 'error: lightning not ready';
    S.playerPos(_w);
    // nearest first (your own car's collider is tagged 'player', never 'parkedCar')
    let found = false;
    for (const R of [40, 120, 300]) {
      if (nearestCar(ctx, _w, R, _v) >= 0) {
        found = true;
        break;
      }
    }
    if (!found) return 'error: no parked or traffic car within 300 m';
    _t.kind = 'car';
    _t.sub = 'car';
    _t.position.set(_v.x, _v.y + 0.75, _v.z);
    _t.height = 1.6;
    _t.score = 0;
    _t.ref = null;
    const dist = Math.round(_v.distanceTo(_w));
    return S.strike({ to: _t.position, exact: _t, superbolt: sup, source: 'command' }) ? `bolt into a car ${dist} m away` : 'error: no bolt slot free';
  }

  /** A bolt into the hero (absorbed: ki charged). */
  strikeHero(sup = false): string {
    const { ctx, S } = this;
    if (!S) return 'error: lightning not ready';
    const f = ctx.control?.active?.focus;
    if (!f) return 'error: no hero';
    _t.kind = 'ground';
    _t.sub = 'ground';
    _t.position.copy(f);
    _t.height = 0;
    _t.score = 0;
    _t.ref = null;
    return S.strike({ to: f, exact: _t, superbolt: sup, source: 'command' }) ? 'bolt into the hero: ki charged' : 'error: no bolt slot free';
  }

  state(): Record<string, unknown> {
    const a = this.am;
    return {
      around: !!a?.on,
      aroundRate: LC.aroundRate,
      chaosRate: a?.chaosRate ?? 0,
      effectiveRate: a ? Math.round(a.rate * 10) / 10 : 0,
      aroundStrikes: a?.strikes ?? 0,
      aroundInCone: a?.coneStrikes ?? 0,
      rod: a?.rod ? Math.round(a.rod.height) : null,
      orbs: this.balls?.count ?? 0,
      orbList: this.balls?.positions() ?? [],
      ballsSpawned: this.balls?.spawned ?? 0,
      ballsDetonated: this.balls?.detonated ?? 0,
      people: this.outcomes?.people ?? 0,
      cars: this.outcomes?.cars ?? 0,
      trees: this.outcomes?.trees ?? 0,
      heroCharges: this.outcomes?.heroCharges ?? 0,
      outcome: this.outcomes?.lastText ?? '',
      last: this.last ? { target: this.last.target, source: this.last.source, t: this.last.t, x: Math.round(this.last.x + this.ctx.origin.offset.x), z: Math.round(this.last.z + this.ctx.origin.offset.z) } : null,
    };
  }
}
