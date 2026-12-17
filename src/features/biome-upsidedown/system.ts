import * as THREE from 'three';
import { len2 } from '../../core/math';
import { compileBeforeShow, warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { platesInRect, springsInRect, type CeilPeak, type CeilPlate, type CeilSpring } from '../../terrain/gen/ceiling';
import { PRECIP_UNIFORMS } from '../../world/env/Precip';
import { WonderDust } from '../wonders/Dust';
import { Ceiling, NAME } from './ceiling';
import { Cities } from './cities';
import { UC } from './config';
import { SpikeDrops } from './drop';
import { UPSIDE_UNIFORMS } from './material';
import { Shade } from './shade';
import { Upfalls } from './upfalls';

/**
 * B24 · the Upside-down lands live module (feature `upsidedown` = `ctx.features.upsidedown`): the ceiling (plates,
 * hanging peaks, hanging forest, cloud fringe, colliders, root handles), the inverted cities (falling city), the
 * stalactite drops, the up-falls (+ the lift), the shade (sun dim under the plates, light shafts). Active while
 * `biomeWeightNear('upsidedown', UC.activeRange) > 0` (or while something still falls).
 */
export class UpsideSystem implements FeatureSystem {
  readonly name = NAME;
  readonly ceil: Ceiling;
  readonly cities: Cities;
  readonly drops: SpikeDrops;
  readonly ups: Upfalls;
  readonly shade: Shade;
  readonly dust: WonderDust;
  near = false;
  active = false;
  private nearT = 0;
  private cityT = 0;
  private time = 0;
  private compiled = false;
  private offs: (() => void)[] = [];
  /** Delayed sounds (the crack's echoes off the ceiling), game time. */
  private echoes: { t: number; kind: 'crack' | 'groan' | 'land'; p: THREE.Vector3; size: number }[] = [];
  private toastT = 0;
  private hitT = 0;
  readonly proxy = new THREE.Object3D();
  private readonly f = new THREE.Vector3();
  /** A drop asked for from far away: runs once the ceiling is up around the player (≤ 25 s). */
  private queued: { kind: 'spike' | 'city'; words: string[]; t: number } | null = null;
  private activeT = 0;

  constructor(readonly ctx: GameContext) {
    this.ceil = new Ceiling(ctx);
    this.cities = new Cities(ctx, this.ceil);
    this.drops = new SpikeDrops(ctx, this.ceil);
    this.ups = new Upfalls(ctx, this.ceil);
    this.shade = new Shade(ctx, this.ceil);
    this.dust = new WonderDust(ctx, { cap: 320, color: 0xb8b08a, name: 'upsidedown.dust' });
    this.proxy.name = 'upsidedown.proxy';
    this.proxy.userData.owner = NAME;
    this.wire();
  }

  private sfx(kind: 'crack' | 'groan' | 'land', p: THREE.Vector3, size: number, delay = 0): void {
    if (delay <= 0) this.ctx.events.emit('wonders.sfx', { kind, position: p.clone(), size });
    else this.echoes.push({ t: delay, kind, p: p.clone(), size });
  }

  private toast(text: string, gap = 6): void {
    if (this.toastT > 0) return;
    this.toastT = gap;
    this.ctx.events.emit('toast', { text });
  }

  private wire(): void {
    const ctx = this.ctx;
    const C = this.ceil;
    C.onRescan = () => this.cities.markDirty();
    C.onRootBroken = (pk) => this.drops.start(pk);
    C.onRootHit = (pk, at, amount) => {
      if (this.hitT > 0) return;
      this.hitT = 0.15;
      ctx.fx.dust(at, 1.5 + Math.min(3, amount / 200), 0x8a7a6a);
      const left = C.rootHp(pk.key);
      if (left < 0.5) {
        this.sfx('crack', at, pk.len * 0.3);
        this.toast(`🙃 The spike's root is cracking (${Math.round(left * 100)} % left)`, 3);
      }
    };
    const D = this.drops;
    D.onCrack = (at, size) => {
      this.sfx('crack', at, size);
      // the crack echoes off the ceiling, twice
      this.sfx('crack', at, size * 0.7, 0.8);
      this.sfx('crack', at, size * 0.45, 1.9);
      this.sfx('groan', at, size, 0.3);
      ctx.cameraRig.shake(0.25, 1.2);
      ctx.events.emit('bigMoment', { position: at.clone(), score: 2.4, kind: 'upsidedown.spike', subject: this.proxy, radius: size * 0.5 });
      this.toast('🙃 A hanging peak broke loose: it is falling!', 2);
    };
    D.onImpact = (at, pk, close) => {
      this.sfx('land', at, pk.len);
      this.ring(at, pk.rootR * 0.8, 28, 70 + pk.len * 0.02, 26);
      ctx.cameraRig.shake(close ? 1 : 0.4, close ? 3 : 1.5);
      if (close) ctx.game.slowMo(0.35, 1.6);
      ctx.events.emit('vibrate', { pattern: [80, 40, 200, 60, 120] });
      ctx.events.emit('bigMoment', { position: at.clone(), score: 3.2, kind: 'upsidedown.impale', subject: this.proxy, radius: pk.len * 0.4 });
      this.proxy.position.copy(at);
    };
    D.onGroan = (at, size) => this.sfx('groan', at, size * 0.6);
    D.onSlam = (a, b, pk) => {
      this.sfx('land', a.clone().lerp(b, 0.5), pk.len);
      for (let k = 0; k <= 12; k++) {
        const p = a.clone().lerp(b, k / 12);
        this.dust.puff(p.x, p.y + 10, p.z, (Math.random() - 0.5) * 14, 6 + Math.random() * 10, (Math.random() - 0.5) * 14, 50 + pk.rootR * 0.12, 6, 10 + Math.random() * 6, 0.65, 0.15, 0.3, 0.6);
      }
      try {
        ctx.features.shockwave?.spawn({ position: a.clone().lerp(b, 0.55), tier: 'huge', strength: 0.9, source: 'upsidedown.spike' });
      } catch {
        /* F02 off */
      }
      ctx.cameraRig.shake(0.7, 2.2);
      ctx.events.emit('bigMoment', { position: a.clone().lerp(b, 0.5), score: 2.8, kind: 'upsidedown.slam', subject: this.proxy, radius: pk.len * 0.5 });
    };
    const Ci = this.cities;
    Ci.onPylon = (at) => {
      this.sfx('crack', at, 60);
      ctx.fx.dust(at, 3, 0xb8b0c8);
      try {
        ctx.fx.blast?.({ position: at.clone(), tier: 'small', damage: false, legacy: false, chunks: false, fires: false, camera: false, source: 'upsidedown.pylon' });
      } catch {
        /* fx off */
      }
    };
    Ci.onFall = (at, size) => this.sfx('groan', at, size);
    Ci.onLand = (at, size, water, first) => {
      try {
        ctx.fx.blast?.({ position: at.clone(), tier: size > 110 ? 'huge' : 'medium', radius: 18 + size * 0.25, shock: first, chunks: first, fires: false, source: 'upsidedown.city' });
      } catch {
        /* fx off */
      }
      if (water) ctx.fx.splash?.({ position: at.clone(), velocity: new THREE.Vector3(0, -60, 0), size: 10 + size * 0.15 });
      this.ring(at, 20 + size * 0.15, 12, 26 + size * 0.15, 16);
      this.sfx('land', at, size);
      if (first) {
        const cam = ctx.engine.camera.position;
        if (len2(cam.x - at.x, cam.z - at.z) < 2500) ctx.cameraRig.shake(0.6, 1.5);
        ctx.events.emit('bigMoment', { position: at.clone(), score: 2.6, kind: 'upsidedown.cityfall', subject: this.proxy, radius: 200 });
        this.proxy.position.copy(at);
      }
    };
    const U = this.ups;
    U.onEnter = (at, player) => {
      ctx.fx.splash?.({ position: at.clone(), velocity: new THREE.Vector3(0, 12, 0), size: 5 });
      if (player) this.toast('💦 The up-fall grabs you: up the water you go!', 4);
    };
    U.onRelease = (_at, player) => {
      if (player) this.toast('🙃 …and the water lets go.', 4);
    };
  }

  /** A dust ring racing out from a point (LOCAL). */
  private ring(at: THREE.Vector3, r0: number, n: number, size: number, speed: number): void {
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2 + Math.random() * 0.2;
      const c = Math.cos(a);
      const s = Math.sin(a);
      this.dust.puff(at.x + c * r0, at.y + 4, at.z + s * r0, c * speed, 3 + Math.random() * 5, s * speed, size, size * 0.12, 9 + Math.random() * 5, 0.7, 0.1, 0.22, 0.5);
    }
  }

  init(): void {
    const ctx = this.ctx;
    this.ceil.init();
    this.cities.init();
    this.ups.init();
    this.shade.init();
    this.dust.init();
    warmMaterials(ctx, [{ material: this.ups.mesh.material as THREE.Material, geometry: this.ups.mesh.geometry }, { material: this.shade.shafts.material as THREE.Material, geometry: this.shade.shafts.geometry }]);
    const lights = () => {
      UPSIDE_UNIFORMS.uULights.value = ctx.quality.level === 'low' ? 0 : 1;
    };
    lights();
    this.offs.push(
      ctx.events.on('damage.restored', (e) => {
        if (e?.near) return;
        this.restore();
      }),
      ctx.events.on('qualityChanged', lights),
    );
  }

  /** World restore: spikes hang again, cities hang again, fallen pieces go. */
  restore(): void {
    this.ceil.restore();
    this.cities.restore();
    this.drops.clear();
  }

  fixedUpdate(dt: number): void {
    if (this.active) this.ups.fixedUpdate(dt);
  }

  private setActive(on: boolean): void {
    if (on === this.active) return;
    this.active = on;
    this.ceil.setActive(on);
    this.cities.setActive(on);
    this.ups.setActive(on);
    this.shade.setActive(on);
    if (on && !this.compiled) {
      this.compiled = true;
      compileBeforeShow(this.ctx, [this.ceil.farMesh, this.ceil.peakNear, this.cities.towers]);
    }
  }

  /** Activation now (commands right after a teleport): scans around the ABSOLUTE point. */
  prime(ax: number, az: number): void {
    this.setActive(true);
    this.near = true;
    this.nearT = 3;
    this.ceil.ensureAround(ax, az);
    this.ceil.update(0);
    this.cities.refresh(ax, az);
    this.ups.ensureAround(ax, az);
  }

  queueSpike(words: string[]): void {
    this.queued = { kind: 'spike', words: words.filter((x) => x !== 'drop'), t: 25 };
  }

  queueCity(): void {
    this.queued = { kind: 'city', words: [], t: 25 };
  }

  /** Break a peak's root now (commands): the drop starts. */
  dropPeak(pk: CeilPeak): void {
    this.ceil.dropPeak(pk);
  }

  private runQueued(realDt: number): void {
    const q = this.queued;
    if (!q) return;
    if ((q.t -= realDt) <= 0) {
      this.queued = null;
      return;
    }
    if (!this.active || this.activeT < 1.5) return;
    if (q.kind === 'spike' && !this.ceil.peaks.length) return;
    if (q.kind === 'city' && !this.cities.cities.size) return;
    this.queued = null;
    const rep = this.ctx.commands.exec(q.kind === 'spike' ? `spike drop ${q.words.join(' ')}`.trim() : 'invcity drop');
    this.ctx.events.emit('toast', { text: rep.startsWith('error: ') ? rep.slice(7) : rep });
  }

  /** `?upsidetest`: after autostart, fly under the ceiling (the one smoke run's shot). */
  private testT = typeof location !== 'undefined' && /[?&]upsidetest\b/.test(location.search) ? 4 : -1;

  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt ?? dt;
    if (this.testT > 0 && (this.testT -= realDt) <= 0) {
      this.testT = -1;
      console.log('[upsidedown] upsidetest:', ctx.commands.exec('day'), '·', ctx.commands.exec('biome go upsidedown agl 1200'));
    }
    this.activeT = this.active ? this.activeT + realDt : 0;
    this.runQueued(realDt);
    this.time = (this.time + dt) % 1000;
    UPSIDE_UNIFORMS.uUTime.value = this.time;
    this.toastT -= realDt;
    this.hitT -= realDt;
    if ((this.nearT -= realDt) <= 0) {
      this.nearT = 1;
      let w = 0;
      try {
        const T = ctx.terrain;
        w = T?.forcedBiome === 'upsidedown' ? 1 : T?.biomeWeightNear?.(NAME, UC.activeRange) ?? 0;
      } catch {
        w = 0;
      }
      const suspended = !!(ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
      this.near = w > 0 && !suspended;
      // rain falls UP where the camera stands in the upside-down lands
      let up = 0;
      try {
        const h = ctx.terrain?.biomeHere?.();
        if (h) up = h.key === NAME ? h.weight : h.keyB === NAME ? h.weightB : 0;
      } catch {
        up = 0;
      }
      PRECIP_UNIFORMS.uRainUp.value = this.near ? Math.min(1, up * 1.4) : 0;
      this.setActive(this.near || this.drops.stats.live > 0 || this.cities.anyFalling);
    }
    for (let i = this.echoes.length - 1; i >= 0; i--) {
      const e = this.echoes[i];
      if ((e.t -= dt) > 0) continue;
      this.echoes.splice(i, 1);
      this.ctx.events.emit('wonders.sfx', { kind: e.kind, position: e.p, size: e.size });
    }
    this.dust.update(dt);
    this.drops.update(dt);
    if (!this.active) return;
    const f = this.ceil.focusAbs(this.f);
    this.ceil.update(realDt);
    if ((this.cityT -= realDt) <= 0) {
      this.cityT = 0.5;
      this.cities.refresh(f.x, f.z);
      this.ups.refresh(f.x, f.z);
      this.drops.cull(f.x, f.z);
    }
    this.cities.update(dt);
    this.ups.update(dt);
    this.shade.update(realDt, f.x, f.y, f.z);
  }

  // ─────────────────────────────── queries for commands ───────────────────────────────

  /** The focus (ABSOLUTE). */
  focus(): THREE.Vector3 {
    return this.ceil.focusAbs(new THREE.Vector3());
  }

  /**
   * Plates of the upside-down lands around the focus, else around the nearest site of the biome (commands from far
   * away): accepted ones, nearest first.
   */
  platesNearby(): CeilPlate[] {
    const f = this.focus();
    if (this.active && this.ceil.plates.size) {
      const l = this.ceil.platesByDistance(f.x, f.z);
      if (l.length) return l;
    }
    const s = this.ctx.terrain?.findBiome?.('upsidedown', f.x, f.z);
    if (!s) return [];
    const list = platesInRect(this.ceil.seed, s.ax - 12000, s.az - 12000, s.ax + 12000, s.az + 12000, []);
    const ok = list.filter((P) => this.ceil.accept(P));
    ok.sort((a, b) => len2(a.ax - s.ax, a.az - s.az) - len2(b.ax - s.ax, b.az - s.az));
    return ok;
  }

  /** The best peak for a filter: nearest to the focus among the nearby plates. */
  findPeak(filter: (pk: CeilPeak) => boolean): CeilPeak | null {
    const f = this.focus();
    let best: CeilPeak | null = null;
    let bd = Infinity;
    for (const P of this.platesNearby()) {
      for (const pk of P.peaks) {
        if (pk.kind === 3 || this.ceil.dropped.has(pk.key) || !filter(pk)) continue;
        const d = len2(pk.ax - f.x, pk.az - f.z);
        if (d < bd) {
          bd = d;
          best = pk;
        }
      }
    }
    return best;
  }

  /** The nearest spring (up-fall foot) of the nearby plates. */
  findSpring(): CeilSpring | null {
    const f = this.focus();
    const plates = this.platesNearby().slice(0, 4);
    let best: CeilSpring | null = null;
    let bd = Infinity;
    for (const P of plates) {
      for (const sp of springsInRect(this.ceil.seed, P.ax - P.rMax, P.az - P.rMax, P.ax + P.rMax, P.az + P.rMax, [])) {
        if (sp.plate !== P.key) continue;
        const d = len2(sp.ax - f.x, sp.az - f.z);
        if (d < bd) {
          bd = d;
          best = sp;
        }
      }
    }
    return best;
  }

  findCity(): CeilPlate | null {
    const f = this.focus();
    let best: CeilPlate | null = null;
    let bd = Infinity;
    for (const P of this.platesNearby()) {
      if (!P.city) continue;
      const d = len2(P.city.ax - f.x, P.city.az - f.z);
      if (d < bd) {
        bd = d;
        best = P;
      }
    }
    return best;
  }

  status(): Record<string, unknown> {
    const s = this.ceil.stats;
    return {
      near: this.near,
      active: this.active,
      plates: s.accepted,
      nearPlates: s.near,
      farPlates: s.far,
      peaks: s.peaks,
      dropped: this.ceil.dropped.size,
      trees: s.trees,
      puffs: s.puffs,
      colliders: s.colliders + this.cities.stats.colliders,
      handles: s.handles + this.cities.stats.handles,
      cities: this.cities.stats.cities,
      towers: this.cities.stats.towers,
      falling: this.cities.stats.falling,
      drops: this.drops.stats.dropped,
      dropLive: this.drops.stats.live,
      upfalls: this.ups.stats.ribbons,
      riders: this.ups.stats.riders,
      under: this.shade.stats.under,
      shafts: this.shade.stats.shafts,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.drops.dispose();
    this.cities.dispose();
    this.ups.dispose();
    this.shade.dispose();
    this.ceil.dispose();
    this.dust.dispose();
  }
}
