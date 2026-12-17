import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { leakWatch } from '../../core/leakWatch';
import { libMaterial, sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { Alarm } from './Alarm';
import { ParkCars } from './Cars';
import { PARKING } from './config';
import { Deck } from './Deck';
import { flatModel, vertigoLot, vertigoModel, type DeckModel } from './gen';
import { layoutCached, type TownLayout } from '../towns/gen';
import { pickTownDeck, type TownDeckClaim } from './towns';
import { ParkSound } from './sound';

/**
 * T5-N02 · The parking feature: Vertigo (built once the city exists), the town decks (TownSystem hook) and spawned
 * decks, the shared car pool, the alarm wave, the sounds and the shake triggers.
 */

const _p = new THREE.Vector3();

export class ParkingSystem implements FeatureSystem {
  readonly name = 'parking';
  readonly cars: ParkCars;
  readonly sound: ParkSound;
  readonly alarm: Alarm;
  readonly decks = new Map<string, Deck>();
  vertigo: Deck | null = null;
  time = 0;
  fires = 0;
  private timers: { t: number; fn: () => void }[] = [];
  private offs: (() => void)[] = [];
  private tried = false;
  private spawnN = 0;
  /** ParkingApi (assigned by index.ts). */
  dropDeck: (floor?: number) => string = () => 'error: not ready';
  alarmWave: () => string = () => 'error: not ready';
  get deckCount(): number {
    return this.decks.size;
  }

  constructor(readonly ctx: GameContext) {
    this.cars = new ParkCars(ctx);
    this.sound = new ParkSound(ctx);
    this.alarm = new Alarm(this);
  }

  init(): void {
    const ctx = this.ctx;
    this.cars.init();
    this.cars.onLand = (d, i, speed) => this.onCarLand(d, i, speed);
    try {
      warmMaterials(ctx, [
        { material: sharedStandard({ vertexColors: true, flatShading: true, roughness: 0.88, metalness: 0, side: THREE.DoubleSide }), instanced: true, shadow: true },
        { material: sharedStandard({ vertexColors: true, flatShading: true, roughness: 0.88, metalness: 0, side: THREE.DoubleSide }), shadow: true },
        { material: libMaterial('glass'), instanced: true },
        { material: libMaterial('glass') },
        { material: libMaterial('emissive.neon'), instanced: 'color' },
      ]);
    } catch (err) {
      reportError('[parking] warm-up failed', err);
    }
    const near = (p: THREE.Vector3, r: number, why: string): void => {
      if (this.decks.size) this.alarm.triggerNear(p, r, why);
    };
    this.offs.push(
      ctx.events.on('damage.hit', (e) => {
        const k = e.input.kind;
        if (k !== 'explosion' && k !== 'shake' && k !== 'impact' && k !== 'crush') return;
        if (k === 'impact' && e.input.impulse < 20) return;
        near(e.input.position, PARKING.alarm.radius, 'blast');
      }),
      ctx.events.on('shockwave.spawned', (e) => near(e.position, Math.max(PARKING.alarm.radius, e.reach), 'shock')),
      ctx.events.on('shockwave.alarm', (e) => near(e.position, 60, 'shock')),
      ctx.events.on('collapse.fall', (e) => near(e.position, PARKING.alarm.radius, 'collapse')),
      ctx.events.on('heavy.quake', (e) => near(e.position, Math.max(PARKING.alarm.radius, e.radius), 'quake')),
      ctx.events.on('impact', (e) => {
        const data = e.other?.data as { parking?: string; part?: string } | undefined;
        if (!data?.parking || e.speed < PARKING.alarm.crash) return;
        const d = this.decks.get(data.parking);
        if (d) this.alarm.trigger(d, data.part === 'col' ? 'column' : 'crash');
      }),
      ctx.events.on('physicsBudget.cleanup', () => this.cars.cleanup()),
      ctx.events.on('towns.loaded', ({ key }) => void ctx.tasks.enqueue('parking.towns', () => {
        this.townLoaded(key);
        return true;
      })),
      ctx.events.on('towns.unloaded', ({ key }) => this.townUnloaded(key)),
    );
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    for (const d of this.decks.values()) d.dispose();
    this.decks.clear();
    this.vertigo = null;
    this.cars.dispose();
  }

  later(s: number, fn: () => void): void {
    this.timers.push({ t: this.time + s, fn });
  }

  // ─────────────────────────────── decks ───────────────────────────────

  /** Vertigo: aimed at the tallest downtown building. */
  private buildVertigo(): void {
    const ctx = this.ctx;
    const data = ctx.world?.data;
    if (!data) return;
    this.tried = true;
    try {
      const o = ctx.origin.offset;
      const lot = vertigoLot();
      let best: { x: number; z: number; top: number } | null = null;
      for (const b of data.buildings) {
        if (b.district !== 'downtown') continue;
        const ax = b.x + o.x, az = b.z + o.z;
        const dd = (ax - lot.cx) ** 2 + (az - lot.cz) ** 2;
        if (dd < 60 * 60 || dd > 420 * 420) continue;
        const top = b.y + b.h;
        if (!best || top > best.top) best = { x: ax, z: az, top };
      }
      if (!best) best = { x: 0, z: -80, top: 60 };
      const m = vertigoModel(data.seed, PARKING.fillVertigo, best.x, best.z, Math.max(20, best.top - 6));
      this.vertigo = this.add(m);
    } catch (err) {
      reportError('[parking] Vertigo failed', err);
    }
  }

  add(m: DeckModel): Deck | null {
    if (this.decks.has(m.id)) return this.decks.get(m.id)!;
    const d = new Deck(this, m);
    try {
      d.build();
    } catch (err) {
      reportError(`[parking] deck ${m.id} failed`, err);
      try {
        d.dispose();
      } catch {
        /* half built */
      }
      return null;
    }
    this.decks.set(m.id, d);
    leakWatch.track(d, 'parking.deck');
    this.ctx.events.emit('parking.loaded', { deck: m.id, name: m.name, floors: m.floors });
    return d;
  }

  remove(id: string): void {
    const d = this.decks.get(id);
    if (!d) return;
    d.dispose();
    leakWatch.released(d);
    this.decks.delete(id);
    if (d === this.vertigo) this.vertigo = null;
  }

  nearest(): Deck | null {
    let best: Deck | null = null;
    for (const d of this.decks.values()) if (!best || d.dist < best.dist) best = d;
    return best;
  }

  // ─────────────────────────────── town decks (S05 hook) + spawned decks ───────────────────────────────

  private claims = new Map<string, TownDeckClaim | null>();

  private groundAbs = (ax: number, az: number): number | null => {
    const o = this.ctx.origin.offset;
    try {
      const g = this.ctx.world.groundHeightAt(ax - o.x, az - o.z);
      return Number.isFinite(g) ? g : null;
    } catch {
      return null;
    }
  };

  /** TownSystem.build (T5 hook): the lots under this town's deck (empty = none here). Memoised per town key. */
  claimTown(L: TownLayout, taken: readonly number[]): number[] {
    const key = L.site.key;
    let c = this.claims.get(key);
    if (c === undefined) {
      try {
        c = L.site.size === 'town' ? pickTownDeck(L, this.groundAbs, taken) : null;
      } catch (err) {
        reportError('[parking] town deck pick failed', err);
        c = null;
      }
      this.claims.set(key, c);
    }
    return c ? c.lots : [];
  }

  private townLoaded(key: string): void {
    const c = this.claims.get(key);
    if (!c || !layoutCached(key)) return;
    if (this.ctx.quality.level === 'low' && this.decks.size >= 2) return;
    this.add(c.model);
  }

  private townUnloaded(key: string): void {
    const c = this.claims.get(key);
    this.claims.delete(key);
    if (c) this.remove(c.model.id);
  }

  /** A 6-storey deck at a LOCAL point (Spawn ▸ Props ▸ Parking deck): cars included. */
  /** T5-N05: a town-style deck at an ABSOLUTE street-level point (highway malls); returns its id or null. */
  addDeckAbs(id: string, name: string, ax: number, az: number, y0: number, yaw: number, seed: number, floors: number): string | null {
    const m = flatModel(id, name, ax, az, y0, yaw, 28, 40, seed, 0.8, floors);
    return this.add(m) ? id : null;
  }

  spawnDeck(at: THREE.Vector3, yaw: number): Deck | null {
    const o = this.ctx.origin.offset;
    const id = `spawn${++this.spawnN}`;
    const g = this.ctx.world.groundHeightAt(at.x, at.z);
    const m = flatModel(id, `Deck ${this.spawnN}`, at.x + o.x, at.z + o.z, Number.isFinite(g) ? g + 0.02 : at.y, yaw + Math.PI / 2, 26, 34, 0x5a11 + this.spawnN * 977, 0.85, 6);
    return this.add(m);
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  fixedUpdate(dt: number): void {
    for (const d of this.decks.values()) d.fixedUpdate(dt);
  }

  update(dt: number): void {
    this.time += dt;
    if (!this.tried) this.buildVertigo();
    if (this.timers.length) {
      for (let i = this.timers.length - 1; i >= 0; i--) {
        const t = this.timers[i];
        if (t.t > this.time) continue;
        this.timers.splice(i, 1);
        try {
          t.fn();
        } catch (err) {
          reportError('[parking] timer failed', err);
        }
      }
    }
    for (const d of this.decks.values()) d.update(dt);
    this.cars.update(dt);
    this.alarm.update(dt);
  }

  private onCarLand(d: Deck, i: number, speed: number): void {
    if (speed < 5) return;
    this.cars.carPos(d, i, _p).add(d.root.position);
    const f = this.ctx.control?.active?.focus;
    const near = !f || (f.x - _p.x) ** 2 + (f.z - _p.z) ** 2 < 700 * 700;
    if (!near) return;
    this.sound.crunch(_p, Math.min(1, speed / 25));
    if (speed > 10) {
      this.ctx.fx.dust(_p, Math.min(1.6, speed / 18), 0xcfc6b8);
      if (this.cars.sparkleOk()) this.ctx.glass?.shardBurst(_p, 1.4, 0xbfe6f2);
    }
  }
}
