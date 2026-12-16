import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome, weightOf } from '../../terrain/gen/field';
import type { StormStrikeApi } from '../stormstrike/StormStrike';
import { newTarget, type StrikeTarget, type TargetOffer } from '../stormstrike/Targeting';
import { BS } from './config';

/**
 * B25 · the realm core: where the storm is (W02 weight of the storm biome + a core ramp inside its border) and the
 * realm strike scheduler that feeds E03 (lead decision, SPEC-PART4 §8: B25 schedules strikes inside the realm, E03
 * everywhere else; E03's storm scheduler and W07's extra sky bolts both defer while `realmWeight` > 0.5). Every bolt
 * goes through `stormstrike.strike()` (one strike core: targeting, plane damage, outcomes, thunder). Without E03 the
 * realm stays silent here and env's own storm lightning plays on.
 */

let IDX = -2;
function stormIdx(): number {
  if (IDX === -2) IDX = biomeIndexOf('storm');
  return IDX;
}
const MIX = newBiomeMix();

/** W02 weight (0..1) of the storm realm at an ABSOLUTE point. */
export function realmWeightAt(ax: number, az: number): number {
  const i = stormIdx();
  if (i < 0) return 0;
  return weightOf(sampleBiome(ax, az, CONFIG.game.seed, MIX), i);
}

/**
 * Realm-core weight 0..1 at an ABSOLUTE point (pure function of the seed + position): 0 outside, a low ramp through
 * the border band (weight 0.5 → 1), 0.4 where the pure realm starts, 1 beyond `coreDist` (2 km) inside it. E03's
 * strike rate inside the realm scales with it.
 */
export function stormCoreAt(ax: number, az: number): number {
  const i = stormIdx();
  if (i < 0) return 0;
  const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
  const w = weightOf(m, i);
  if (w <= 0.5) return 0;
  if (w < 0.999 || m.a !== i) return (w - 0.5) * 0.8;
  const k = Math.max(0, m.margin) / Math.max(1, BS.coreDist);
  return k >= 1 ? 1 : 0.4 + 0.6 * k;
}

const rr = (a: number, b: number) => a + Math.random() * (b - a);
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _f = new THREE.Vector3();
const _to = new THREE.Vector3();
const _from = new THREE.Vector3();

/** A thing B25 offers E03 as a lightning target (LOCAL strike point, height above its ground). */
export interface RealmTarget {
  /** LOCAL strike point (kept current by its owner). */
  x: number;
  y: number;
  z: number;
  height: number;
  mul: number;
  /** Floating things (anvils): the bolt comes from above this point. */
  floating?: boolean;
  /** Who it is ('tesla' | 'tree' | 'anvil' | …) and the owner's record. */
  kind: string;
  rec: unknown;
}

/**
 * Realm tracking + the scheduler + the target sources. Owned by the feature system (index.ts), updated every frame
 * in the fx slot (after E03 / F05).
 */
export class RealmCore {
  /** W02 weight of the realm at the player (E03 + W07 read `ctx.features.biomeStorm.realmWeight`). */
  realmWeight = 0;
  /** Core weight at the player. */
  core = 0;
  /** Realm weight within ~12 km (the live module draws its things while > 0). */
  nearWeight = 0;
  /** Bolts this module scheduled. */
  bolts = 0;
  superbolts = 0;
  planeBolts = 0;
  /** Strike sources: lists of realm targets the owners refresh (tesla tops, tree crowns, anvils). */
  readonly sources: (() => readonly RealmTarget[])[] = [];
  /** Dedicated timer for the nearest lightning tree (struck at least every 4 s while you are near it). */
  treeTarget: (() => RealmTarget | null) | null = null;
  /** A road rod ahead of you (the walking strikes along storm roads). */
  roadTarget: (() => RealmTarget | null) | null = null;

  private next = 1.5;
  private nextTree = 2;
  private sampleT = 0;
  private nearT = 0;
  private t = newTarget();
  private rodBuf: number[] = [];
  private installed: StormStrikeApi | null = null;
  private readonly provider = (x: number, z: number, R: number, offer: TargetOffer): void => this.offer(x, z, R, offer);

  constructor(private ctx: GameContext) {}

  private S(): StormStrikeApi | null {
    return this.ctx.features.stormstrike ?? null;
  }

  /** Install / keep our target provider on E03's targeting (E03 may init after us). */
  private install(): void {
    const S = this.S();
    if (!S || this.installed === S) return;
    const list = S.targeting?.providers;
    if (!list) return;
    if (!list.includes(this.provider)) list.push(this.provider);
    this.installed = S;
  }

  dispose(): void {
    const list = this.installed?.targeting?.providers;
    if (list) {
      const i = list.indexOf(this.provider);
      if (i >= 0) list.splice(i, 1);
    }
    this.installed = null;
    this.realmWeight = 0;
  }

  /** The player's position (LOCAL) as E03 sees it. */
  player(out: THREE.Vector3): THREE.Vector3 {
    const S = this.S();
    if (S) return S.playerPos(out);
    return out.copy(this.ctx.engine.camera.position);
  }

  update(dt: number): void {
    const { ctx } = this;
    this.install();
    // realm weight at the player (4×/s; teleports are caught by the next sample)
    this.sampleT -= dt;
    if (this.sampleT <= 0) {
      this.sampleT = 0.25;
      this.player(_p);
      const o = ctx.origin.offset;
      this.realmWeight = realmWeightAt(_p.x + o.x, _p.z + o.z);
      this.core = this.realmWeight > 0.5 ? stormCoreAt(_p.x + o.x, _p.z + o.z) : 0;
      // F05: ball lightning 4× more often inside
      const L = ctx.features.lightning;
      if (L) L.ballRate = this.realmWeight > BS.ownWeight ? BS.ballMul : 1;
    }
    this.nearT -= dt;
    if (this.nearT <= 0) {
      this.nearT = 1;
      this.nearWeight = ctx.terrain?.biomeWeightNear?.('storm', 12000) ?? this.realmWeight;
    }
    if (ctx.game.state !== 'driving') return;
    const S = this.S();
    if (!S || this.realmWeight <= BS.ownWeight) {
      this.next = Math.min(this.next, rr(0.5, 1.5));
      return;
    }
    this.next -= dt;
    if (this.next <= 0) {
      const k = Math.max(0.35, this.core);
      const rate = Math.max(0.2, S.rate);
      this.next = Math.min(BS.maxInterval, rr(BS.intervalMin, BS.intervalMax) / k / rate);
      this.bolt(S);
    }
    // the lightning tree takes a bolt every 2–4 s while you are within its reach
    if (this.treeTarget) {
      this.nextTree -= dt;
      if (this.nextTree <= 0) {
        this.nextTree = rr(2, 3.8);
        const T = this.treeTarget();
        if (T) this.boltTo(S, T, Math.random() < BS.superChance * 0.5, 'realm.tree');
      }
    }
  }

  /** One realm bolt: your plane (sometimes), else the best target around a random point near you. */
  bolt(S: StormStrikeApi, superbolt = Math.random() < BS.superChance): boolean {
    const { ctx } = this;
    if (superbolt) this.superbolts++;
    this.bolts++;
    const tracked = ctx.game.mode === 'plane' && ctx.planes.active ? ctx.planes.currentTracked : null;
    if (tracked && tracked.body) {
      let p = BS.planeChance;
      if (ctx.planes.state.altitudeAgl > BS.highAgl) p *= BS.highMul;
      if (Math.random() < p) {
        this.planeBolts++;
        return S.strike({ to: _to.copy(ctx.planes.state.position), plane: tracked, superbolt, source: 'realm' });
      }
    }
    // on a storm road: the bolts walk along the shoulders beside you (a rod ahead)
    if (this.roadTarget && Math.random() < BS.roadShare) {
      const T = this.roadTarget();
      if (T) return this.boltTo(S, T, superbolt, 'realm.road');
    }
    const around = this.player(_p);
    const pt = S.targeting.randomPoint(around, BS.radius, _q);
    const t = S.targeting.pick(pt.x, pt.z, this.t, { planes: true });
    return this.boltAt(S, t, superbolt);
  }

  private boltAt(S: StormStrikeApi, t: StrikeTarget, superbolt: boolean): boolean {
    // a floating anvil: the bolt comes down onto its top from the cloud deck above it
    const rt = t.ref as RealmTarget | null;
    if (rt && typeof rt === 'object' && (rt as RealmTarget).floating) {
      _from.set(t.position.x + rr(-150, 150), t.position.y + rr(500, 900), t.position.z + rr(-150, 150));
      return S.strike({ to: t.position, exact: t, superbolt, from: _from, source: 'realm' });
    }
    return S.strike({ to: t.position, exact: t, superbolt, source: 'realm' });
  }

  /** A bolt straight into one realm target (the lightning tree timer, commands). */
  boltTo(S: StormStrikeApi, T: RealmTarget, superbolt: boolean, source = 'realm'): boolean {
    const t = this.t;
    t.kind = 'structure';
    t.sub = 'destructible';
    t.position.set(T.x, T.y, T.z);
    t.height = T.height;
    t.score = 0;
    t.ref = T;
    if (T.floating) {
      _from.set(T.x + rr(-150, 150), T.y + rr(500, 900), T.z + rr(-150, 150));
      return S.strike({ to: t.position, exact: t, superbolt, from: _from, source });
    }
    return S.strike({ to: t.position, exact: t, superbolt, source });
  }

  /** E03 target provider: our tall things near a pick point (LOCAL). */
  private offer(x: number, z: number, R: number, offer: TargetOffer): void {
    if (this.nearWeight <= 0) return;
    // the module's lists (tesla tops, tree crowns, anvils): they reach twice as far (lightning rods)
    const R2 = R * 2;
    for (const src of this.sources) {
      const list = src();
      for (let i = 0; i < list.length; i++) {
        const T = list[i];
        if (Math.abs(T.x - x) > R2 || Math.abs(T.z - z) > R2) continue;
        offer(T.x, T.y, T.z, T.height, T.mul, T);
      }
    }
    // scatter lightning rods + fulgurite sculptures right there (terrain scatter, loaded chunks only)
    const terrain = this.ctx.terrain;
    if (!terrain?.scatterNear) return;
    _f.set(x, 0, z);
    const buf = this.rodBuf;
    const nr = terrain.scatterNear('storm.rod', _f, Math.min(R, 260), buf, 12);
    for (let i = 0; i < nr; i++) {
      const o = i * 5;
      const s = buf[o + 4];
      offer(buf[o], buf[o + 1] + 15.4 * s, buf[o + 2], 15.4 * s, BS.rodMul, null);
    }
    const nf = terrain.scatterNear('storm.fulgurite', _f, Math.min(R, 160), buf, 12);
    for (let i = 0; i < nf; i++) {
      const o = i * 5;
      const s = buf[o + 4];
      offer(buf[o], buf[o + 1] + 8 * s, buf[o + 2], 8 * s, BS.fulguriteMul, null);
    }
  }

  status(): Record<string, unknown> {
    const S = this.S();
    return {
      realmWeight: Math.round(this.realmWeight * 100) / 100,
      core: Math.round(this.core * 100) / 100,
      owns: this.realmWeight > BS.ownWeight,
      bolts: this.bolts,
      superbolts: this.superbolts,
      planeBolts: this.planeBolts,
      e03: !!S,
      avgInterval: S ? S.status().avgInterval : null,
    };
  }

  /** Distance (m) helper for commands. */
  static dist(ax: number, az: number, bx: number, bz: number): number {
    return len2(ax - bx, az - bz);
  }
}
