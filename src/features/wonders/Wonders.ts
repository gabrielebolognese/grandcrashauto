import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { CommandTarget, ICommands } from '../../game/commands';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { PlaceDef } from '../../game/registry';
import type { DamageHit } from '../damage/types';
import { siteByKey, sitesInRect } from '../structures/lattice';
import { registerStructureBuilder, type StructureInstance } from '../structures/Streamer';
import type { StructureSite } from '../structures/types';
import { WONDERS } from './config';
import { WonderDust } from './Dust';
import { aimOf, KIND_ICON, KIND_LABEL, kindOf, WONDER_KINDS, type WonderKind } from './gen';
import { applyHaze, createWonderMaterial, WONDER_UNIFORMS } from './material';
import type { GroundFn, ModelJob } from './model';
import { buildArch } from './models/arch';
import { buildMonoliths } from './models/monoliths';
import { buildPyramid } from './models/pyramid';
import { buildRingWall } from './models/ringwall';
import { buildTether } from './models/tether';
import { buildSentinels } from './models/sentinel';
import { installPlan } from './plans';
import { Wonder, type Sec, type WonderHost } from './Wonder';
import { len2 } from '../../core/math';

/**
 * S01 · Megastructures: the system. Registers a structure builder per wonder kind (the `structures` streamer
 * builds them within view), owns the shared material + the kilometre dust, plays the landing show of every falling
 * section (dust walls, D01 crush, flattened forest, shake that arrives with the boom, sound), lists places (gates
 * facing each wonder) and resolves `target arch` / aim heights for the agent and the director.
 */

declare module '../../core/events' {
  interface GameEvents {
    /** S01 sounds (Audio T4 hook): groan = the structure creaks, crack = a section breaks, land = a piece hits the ground. */
    'wonders.sfx': { kind: 'groan' | 'crack' | 'land'; position: THREE.Vector3; size: number };
    /** A wonder starts coming down (first broken section). position = its aim point (LOCAL). */
    'wonders.collapse': { key: string; kind: string; name: string; position: THREE.Vector3 };
  }
}

/** The model generator per kind (slices add the rest). */
const MODELS: Partial<Record<WonderKind, (site: StructureSite, ground: GroundFn) => ModelJob>> = {
  arch: (site) => buildArch(site),
  pyramid: (site) => buildPyramid(site),
  sentinel: (site, ground) => buildSentinels(site, ground),
  monoliths: (site, ground) => buildMonoliths(site, ground),
  tether: (site) => buildTether(site),
  ringwall: (site, ground) => buildRingWall(site, ground),
};

export function registerWonderModel(kind: WonderKind, fn: (site: StructureSite, ground: GroundFn) => ModelJob): void {
  MODELS[kind] = fn;
}

export const hasModel = (kind: WonderKind) => !!MODELS[kind];

const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
export const compassOf = (dx: number, dz: number) => COMPASS[Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) / 45) % 8];
export const bearingOf = (dx: number, dz: number) => Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);

/** Words → a kind ('statue' → sentinel). */
export const KIND_WORDS: Record<string, WonderKind> = {
  arch: 'arch', arches: 'arch', 'stone arch': 'arch',
  pyramid: 'pyramid', pyramids: 'pyramid',
  sentinel: 'sentinel', sentinels: 'sentinel', statue: 'sentinel', statues: 'sentinel', colossus: 'sentinel',
  tether: 'tether', skyhook: 'tether', elevator: 'tether', 'space elevator': 'tether',
  ringwall: 'ringwall', 'ring wall': 'ringwall',
  monolith: 'monoliths', monoliths: 'monoliths', slabs: 'monoliths',
};

export class WondersSystem implements FeatureSystem, WonderHost {
  readonly name = 'wonders';
  material!: THREE.MeshStandardMaterial;
  readonly dust: WonderDust;
  /** Built wonders by site key. */
  readonly live = new Map<string, Wonder>();
  private shakes: { t: number; a: number; d: number }[] = [];
  private sites: StructureSite[] = [];
  private placeCache: { t: number; x: number; z: number; list: PlaceDef[] } = { t: -1e9, x: 0, z: 0, list: [] };
  private offs: (() => void)[] = [];
  private wrapped = false;

  constructor(readonly ctx: GameContext) {
    this.dust = new WonderDust(ctx);
    for (const kind of WONDER_KINDS) {
      registerStructureBuilder(`wonder.${kind}`, {
        viewDistance: () => this.viewOf(kind),
        build: (site) => this.build(site),
      });
    }
  }

  init(): void {
    this.material = createWonderMaterial(this.ctx);
    this.dust.init();
    // warm the lattice around the start (first scan + places stay off the first frames)
    try {
      const f = this.focusAbs();
      const r = Math.max(...WONDER_KINDS.map((k) => WONDERS.view[k])) + 8000;
      sitesInRect(f.x - r, f.z - r, f.x + r, f.z + r, CONFIG.game.seed, this.sites);
    } catch {
      /* terrain gen not ready */
    }
    const restore = this.ctx.damage?.onRestore?.((o) => {
      for (const w of this.live.values()) {
        if (!o?.near || !w.mesh || w.mesh.position.distanceTo(o.near) < (o.radius ?? Infinity) + w.model.radius) w.restore();
      }
    });
    if (restore) this.offs.push(restore);
    this.offs.push(this.ctx.events.on('qualityChanged', () => this.ctx.features.structures?.poke()));
  }

  /**
   * Warm-up: the shared material exists in the scene before the title (shader pre-compilation). ASK-T1-mxr54ybz (Z09-h:
   * 'wonders.solid' compiled mid-game, 1.3 s): core/warm.ts has no BatchedMesh variant, so a hidden one-instance batch
   * (degenerate triangle with the wonder attribute set, batching colour, shadow caster) is drawn in the boot warm frames.
   */
  warmup(): void {
    applyHaze();
    if (!this.material || this.warmObj) return;
    try {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(9), 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 1, 1, 1], 3));
      g.setAttribute('aMat', new THREE.Float32BufferAttribute(new Float32Array(6), 2));
      const b = new THREE.BatchedMesh(1, 3, 0, this.material);
      const id = b.addInstance(b.addGeometry(g));
      g.dispose(); // the batch holds the copy
      b.setColorAt(id, new THREE.Color(1, 1, 1));
      b.sortObjects = false;
      b.perObjectFrustumCulled = false;
      b.frustumCulled = false;
      b.castShadow = true;
      b.receiveShadow = true;
      b.visible = false;
      b.userData.warmup = true;
      b.userData.noOriginShift = true;
      b.userData.owner = 'wonders';
      b.name = 'wonders-warmup';
      this.ctx.engine.scene.add(b);
      this.warmObj = b;
    } catch (err) {
      console.warn('[wonders] warm-up batch failed', err);
    }
  }

  private warmObj: THREE.BatchedMesh | null = null;

  viewOf(kind: WonderKind): number {
    const V = WONDERS.view;
    const low = this.ctx.quality.level === 'low';
    return (V[kind] ?? 30000) * (low ? V.lowMul : 1);
  }

  focusAbs(): { x: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    return { x: f.x + this.ctx.origin.offset.x, z: f.z + this.ctx.origin.offset.z };
  }

  /** Structure builder: model (sliced) → Wonder (sliced) → live. */
  private *build(site: StructureSite): Generator<void, StructureInstance | null, void> {
    const kind = kindOf(site.type);
    const make = MODELS[kind];
    if (!make || !this.material) return null;
    const ctx = this.ctx;
    const ground: GroundFn = (ax, az) => {
      const o = ctx.origin.offset;
      const g = ctx.terrain.heightAt(ax - o.x, az - o.z);
      return Number.isFinite(g) ? g : 0;
    };
    let w: Wonder | null = null;
    let done = false;
    try {
      const model = yield* make(site, ground);
      w = new Wonder(this, model);
      yield* w.create();
      installPlan(w);
      this.live.set(site.key, w);
      const wonder = w;
      const dispose = w.dispose.bind(w);
      w.dispose = () => {
        if (this.live.get(site.key) === wonder) this.live.delete(site.key);
        dispose();
      };
      done = true;
      return w;
    } finally {
      // abandoned half-way (the streamer return()ed the job: the site left the range) or threw: no ghost mesh /
      // D01 handle stays behind
      if (!done && w) w.dispose();
    }
  }

  update(dt: number): void {
    // ribbon pixel floor: ~1.5 px wide at any distance (half-width per metre of distance)
    const cam = this.ctx.engine.camera;
    const hPx = Math.max(240, this.ctx.engine.renderer.domElement.height || 720);
    WONDER_UNIFORMS.uPxK.value = (Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2) * 2 * 0.75) / hPx;
    this.clock += dt;
    for (const w of this.live.values()) w.update(dt);
    this.dust.update(dt);
    for (let k = this.shakes.length - 1; k >= 0; k--) {
      const s = this.shakes[k];
      s.t -= dt;
      if (s.t > 0) continue;
      this.shakes.splice(k, 1);
      this.ctx.cameraRig.shake(s.a, s.d);
    }
    if (!this.wrapped) this.wrapAgent();
    // ?wondertest (the S01 smoke run): fly in at 3 km facing the nearest arch, then break its keystone
    if (this.testState === 0 && this.ctx.game.state === 'driving' && typeof location !== 'undefined' && /[?&]wondertest/.test(location.search)) {
      this.testState = 1;
      this.ctx.commands.run('wait 2; wonders go arch 3000; wait 7; wonders hit arch; wait 12; wonders hit sentinel');
    }
  }

  private testState = 0;

  // ─────────────────────────────── the show ───────────────────────────────
  private readonly _land = new THREE.Vector3();
  private readonly _roll = new THREE.Vector3();

  landShow(w: Wonder, s: Sec, pos0: THREE.Vector3, size: number, k: number): void {
    const { ctx } = this;
    const pos = this._land.copy(pos0); // the caller's scratch vector may be reused by a nested D01 hit
    const L = WONDERS.land;
    const ps = ctx.quality.current.particleScale ?? 1;
    this.dust.impact(pos.x, pos.y, pos.z, size, k, L.puffs * Math.max(0.35, ps) * (0.45 + 0.55 * k));
    const cam = ctx.engine.camera.position;
    const d = cam.distanceTo(pos);
    try {
      ctx.damage?.apply({
        position: pos.clone(), radius: Math.max(20, size * L.crush * 0.5), impulse: 18 + 60 * k, kind: 'crush',
        source: 'wonders.fall', sourceRef: w, legacyEvent: d < 2500, falloff: 'smooth',
      });
    } catch {
      /* D01 off */
    }
    ctx.terrain.blastTrees?.(pos, size * L.trees * (0.5 + 0.5 * k));
    this.sfx('land', pos, size * (0.5 + k));
    if (d < L.shakeReach) {
      const f = 1 - d / L.shakeReach;
      this.shakes.push({ t: d / 343, a: Math.min(1.4, f * f * (0.5 + 1.1 * k) * Math.min(1.5, size / 250)), d: 1.2 + 1.4 * k });
    }
    if (d < 500) this.chips(pos, Math.min(30, 4 + size * 0.03), 10, null);
    if (d < 4000) ctx.events.emit('vibrate', { pattern: [40, 30, 90] });
    this.beat(w, pos, size, k, d);
  }

  /**
   * D03's big-landing beat on a wonder's biggest pieces (≤ 1 per beatGap s per wonder): an F02 ring ('huge' flips
   * cars within ~600 m), D03's `collapse.impact` (F11's creaks + the layered boom), the director's impact beat, and
   * one slow-mo dip per collapse when the camera is close.
   */
  private beat(w: Wonder, pos: THREE.Vector3, size: number, k: number, camD: number): void {
    const D = WONDERS.d03;
    if (size < D.beatSize || k < 0.25 || this.clock - w.beatT < D.beatGap) return;
    w.beatT = this.clock;
    const { ctx } = this;
    const huge = size >= D.hugeSize;
    try {
      ctx.features.shockwave?.spawn({ position: pos.clone(), tier: huge ? 'huge' : 'medium', source: 'wonders.fall' });
    } catch {
      /* F02 off */
    }
    ctx.events.emit('collapse.impact', { position: pos.clone(), energy: size * size * k, size, kind: 'wonder' });
    ctx.events.emit('bigMoment', { position: pos.clone(), score: Math.min(2.6, 1 + size / 300), kind: 'wonders.impact', radius: Math.max(60, size * 0.6) });
    if (!w.slowDone && camD < D.slowDist) {
      w.slowDone = true;
      ctx.game.holdTimeScale('wonders', Math.max(0.05, Math.min(1, D.slowmo)));
      this.slowT = Math.max(this.slowT, D.slowS);
    }
  }

  /** A falling tip broke the sound barrier: vapour cone, an air shock (F02), D03's boom event (F11's double crack). */
  boom(w: Wonder, pos: THREE.Vector3, vel: THREE.Vector3): void {
    const { ctx } = this;
    const sp = vel.length();
    const dir = vel.clone().multiplyScalar(1 / Math.max(1e-3, sp));
    const mv = dir.clone().multiplyScalar(-Math.min(60, sp * 0.15));
    for (let k = 0; k < 6; k++) {
      try {
        ctx.fx.mist?.(this._roll.copy(pos).addScaledVector(dir, -k * 25), mv, 30 + k * 12);
      } catch {
        /* fx */
      }
    }
    try {
      ctx.features.shockwave?.spawn({ position: pos.clone(), tier: 'medium', airOnly: true, damage: false, source: 'wonders.boom' });
    } catch {
      /* F02 off */
    }
    ctx.events.emit('collapse.boom', { position: pos.clone(), speed: sp });
    ctx.events.emit('toast', { text: `💥 SONIC BOOM · ${w.site.name} at ${Math.round(sp * 3.6)} km/h`, ms: 2400 });
  }

  private clock = 0;
  private slowT = 0;

  /** Real time: the slow-mo dip ends (FeatureSystem.uiUpdate runs in every state). */
  uiUpdate(realDt: number): void {
    if (this.slowT <= 0) return;
    this.slowT -= Math.min(0.1, Math.max(0, realDt));
    if (this.slowT <= 0) {
      this.slowT = 0;
      this.ctx.game.holdTimeScale('wonders', null);
    }
  }

  onBreakStart(w: Wonder, _s: Sec, hit: DamageHit | null): void {
    const { ctx } = this;
    const site = w.site;
    const at = w.aimPoint(new THREE.Vector3());
    ctx.events.emit('wonders.collapse', { key: site.key, kind: w.kind, name: site.name, position: at });
    ctx.features.chaos?.news?.(`${site.name} is coming down`, 'BREAKING');
    const arch = w.kind === 'arch';
    ctx.director?.request({ position: at.clone(), kind: 'wonders.collapse', prefer: 'wide', score: 2.2, radius: Math.max(400, w.model.radius * 0.8), predictedAt: arch ? WONDERS.fall.archSag : 1.5, duration: 6 });
    if (hit && ctx.engine.camera.position.distanceTo(hit.point) < 3000) ctx.events.emit('bigMoment', { position: at, score: 1.6, kind: 'wonders.collapse', radius: w.model.radius });
  }

  rollShow(w: Wonder, _s: Sec, pos0: THREE.Vector3, radius: number, speed: number): void {
    const { ctx } = this;
    const pos = this._roll.copy(pos0);
    ctx.terrain.blastTrees?.(pos, radius * 1.9);
    this.dust.puff(pos.x, pos.y + radius * 0.3, pos.z, (Math.random() - 0.5) * 10, 6 + Math.random() * 6, (Math.random() - 0.5) * 10, radius * 1.1, radius * 0.06, 16 + Math.random() * 8, 0.55, 0.2, 0.3);
    try {
      ctx.damage?.apply({ position: pos.clone(), radius: radius * 1.15, impulse: 20 + speed * 0.8, kind: 'crush', source: 'wonders.roll', sourceRef: w, legacyEvent: ctx.engine.camera.position.distanceTo(pos) < 1500, falloff: 'smooth' });
    } catch {
      /* D01 off */
    }
    const d = ctx.engine.camera.position.distanceTo(pos);
    if (d < 2500) ctx.cameraRig.shake(Math.min(0.5, (1 - d / 2500) * (0.15 + speed / 80)), 0.6);
    if (Math.random() < 0.35) this.sfx('groan', pos, radius * 6);
  }

  spill(pos: THREE.Vector3, size: number): void {
    this.dust.spill(pos.x, pos.y, pos.z, size);
  }

  sfx(kind: 'groan' | 'crack' | 'land', pos: THREE.Vector3, size: number): void {
    this.ctx.events.emit('wonders.sfx', { kind, position: pos.clone(), size });
  }

  chips(pos: THREE.Vector3, size: number, count: number, dir: THREE.Vector3 | null): void {
    const { ctx } = this;
    const dmg = ctx.damage;
    if (!dmg || ctx.quality.level === 'low') return;
    if (ctx.engine.camera.position.distanceTo(pos) > 450) return;
    try {
      dmg.debris.burst(pos, { count: Math.min(16, count), size: Math.max(0.6, Math.min(6, size * 0.2)), look: 'stone', color: 0xb9a78c, speed: 9 + Math.min(20, size * 0.4), velocity: dir ? _v.copy(dir).multiplyScalar(-6) : undefined });
    } catch {
      /* pool full */
    }
  }

  // ─────────────────────────────── lists, places, targets ───────────────────────────────
  /**
   * Wonder sites with a model, within `km` of the player, nearest first. `cachedOnly`: only what the lattice already
   * settled (the streamer settles 72 km around the focus in its sliced job): no terrain probes, never a stall.
   */
  nearest(km = 80, kind?: WonderKind, cachedOnly = false): { site: StructureSite; d: number; dx: number; dz: number }[] {
    const f = this.focusAbs();
    const r = km * 1000;
    const types = (kind ? [kind] : WONDER_KINDS.filter(hasModel)).map((k) => `wonder.${k}`);
    sitesInRect(f.x - r, f.z - r, f.x + r, f.z + r, CONFIG.game.seed, this.sites, types, cachedOnly);
    const out = this.sites.map((site) => ({ site, dx: site.ax - f.x, dz: site.az - f.z, d: len2(site.ax - f.x, site.az - f.z) })).filter((e) => e.d <= r);
    out.sort((a, b) => a.d - b.d);
    return out;
  }

  /**
   * Like nearest(), but first from the lattice the streamer already settled around the focus (no terrain probes):
   * exact within that radius. Only when nothing matches there does it fall back to the full (synchronous) search.
   */
  nearestQuick(km: number, kind?: WonderKind): { site: StructureSite; d: number; dx: number; dz: number }[] {
    const settled = (this.ctx.features.structures?.settledRadius() ?? 0) / 1000;
    if (settled > 1) {
      const list = this.nearest(Math.min(km, settled), kind, true);
      if (list.length || settled >= km) return list;
    }
    return this.nearest(km, kind);
  }

  /** Forget the cached place list (the next registry read rebuilds it). */
  invalidatePlaces(): void {
    this.placeCache.t = -1e9;
  }

  /** Registry places: each wonder's gate (a viewpoint facing it), nearest first; cached 2 s. */
  places(): PlaceDef[] {
    const f = this.focusAbs();
    const c = this.placeCache;
    const now = performance.now();
    if (now - c.t < 2000 && len2(f.x - c.x, f.z - c.z) < 500) return c.list;
    const list: PlaceDef[] = [];
    // cached lattice only: the Teleport menu / map / director open this list at any time (a cold 140 km square
    // right after a teleport would stall the frame); the streamer's sliced scan fills the rest within seconds
    for (const e of this.nearest(70, undefined, true).slice(0, 30)) {
      const s = e.site;
      const kind = kindOf(s.type);
      const g = s.gate ?? { ax: s.ax, az: s.az, heading: 0 };
      const st = this.live.get(s.key)?.stateText() ?? 'intact';
      list.push({
        id: `wonder-${s.key}`, name: s.name, icon: KIND_ICON[kind], category: 'wonder', feature: 'wonders', ax: g.ax, az: g.az, ring: s.ring,
        blurb: `${KIND_LABEL[kind]} · ${(e.d / 1000).toFixed(1)} km ${compassOf(e.dx, e.dz)} · ${st} · arrive at its gate, facing it`,
        arrive: { agl: 0, heading: g.heading },
      });
    }
    c.t = now;
    c.x = f.x;
    c.z = f.z;
    c.list = list;
    return list;
  }

  /** A site by place id ('wonder-arch-g'), key, kind word ('arch' = the nearest), or name. */
  resolve(words: readonly string[]): StructureSite | null {
    let q = words.join(' ').trim().toLowerCase();
    if (q.startsWith('the ')) q = q.slice(4);
    if (!q) return null;
    // Z02: never a synchronous 240 km lattice scan when the answer is already settled (TRY IT, `target arch`)
    if (q === 'nearest' || q === 'wonder' || q === 'wonders' || q === 'any') return this.nearestQuick(90)[0]?.site ?? null;
    const key = q.startsWith('wonder-') ? q.slice(7) : q;
    const byKey = /\d/.test(key) || key.endsWith('-g') ? siteByKey(key) : null; // one cell, exact
    if (byKey && hasModel(kindOf(byKey.type))) return byKey;
    const kind = KIND_WORDS[q] ?? (q.startsWith('nearest ') ? KIND_WORDS[q.slice(8)] : undefined);
    if (kind) return this.nearestQuick(120, kind)[0]?.site ?? null;
    if (q.length >= 4) return this.nearestQuick(120).find((e) => e.site.name.toLowerCase().includes(q))?.site ?? null;
    return null;
  }

  /** ABSOLUTE aim point of a site (+ its height in scene Y). */
  aimAbs(site: StructureSite): { x: number; y: number; z: number } {
    const w = this.live.get(site.key);
    if (w?.mesh) {
      w.aimPoint(_p);
      return { x: _p.x + this.ctx.origin.offset.x, y: _p.y, z: _p.z + this.ctx.origin.offset.z };
    }
    const a = aimOf(kindOf(site.type), site.seed, site.yaw, site.gate, site.ax, site.az);
    return { x: site.ax + a.x, y: site.ay + a.y, z: site.az + a.z };
  }

  /** `target arch` / `fly jumbo target tether`: the wonder's aim point (ABSOLUTE x/z). */
  findTarget(words: readonly string[]): CommandTarget | null {
    const q = words.join(' ').trim().toLowerCase().replace(/^the /, '');
    if (!q) return null;
    const isOurs = q.startsWith('wonder') || KIND_WORDS[q] !== undefined || (q.startsWith('nearest ') && KIND_WORDS[q.slice(8)] !== undefined);
    let site = isOurs ? this.resolve(words) : null;
    if (!site && !isOurs && q.length >= 5 && NAME_HINT.test(q)) {
      // a wonder's own name ("arch of velmar", "the ishara sentinels")
      site = this.nearestQuick(90).find((e) => e.site.name.toLowerCase().includes(q))?.site ?? null;
    }
    if (!site) return null;
    const a = this.aimAbs(site);
    this.lastAim = { x: a.x, z: a.z, y: a.y };
    return { x: a.x, z: a.z, name: site.name };
  }

  private lastAim: { x: number; y: number; z: number } | null = null;

  /** Aim height (scene Y) when (ax, az) is a wonder's aim point (ABSOLUTE), else null. */
  aimAt(ax: number, az: number): number | null {
    const l = this.lastAim;
    if (l && Math.abs(l.x - ax) < 40 && Math.abs(l.z - az) < 40) return l.y;
    for (const w of this.live.values()) {
      if (!w.mesh) continue;
      const a = this.aimAbs(w.site);
      if (Math.abs(a.x - ax) < 60 && Math.abs(a.z - az) < 60) return a.y;
    }
    return null;
  }

  /**
   * TODO(Z00): replace with registerAimProvider / a target provider once T1 adds them (asked). Until then a thin
   * runtime adapter: the Agent's findTarget (also used by its own `target` / `fly … target` and F03's director) asks
   * us first for wonder words, and the towers' aimAt falls back to our aim heights.
   */
  private wrapAgent(): void {
    this.wrapped = true;
    const cmds = this.ctx.commands as (ICommands & { __s01?: boolean }) | undefined;
    if (cmds && !cmds.__s01 && typeof cmds.findTarget === 'function') {
      const orig = cmds.findTarget.bind(cmds);
      cmds.findTarget = (words: readonly string[]) => {
        try {
          const t = this.findTarget(words);
          if (t) return t;
        } catch {
          /* fall through */
        }
        return orig(words);
      };
      cmds.__s01 = true;
    }
    const tw = this.ctx.towers as (NonNullable<GameContext['towers']> & { __s01?: boolean }) | undefined;
    if (tw && !tw.__s01) {
      const oa = tw.aimAt.bind(tw);
      tw.aimAt = (ax: number, az: number) => oa(ax, az) ?? this.aimAt(ax, az);
      tw.__s01 = true;
    }
  }

  /** Break a section of a loaded wonder: 'keystone' / 'head' / 'top' / 'base' / an index / '' (its weak spot). */
  hit(site: StructureSite, part = ''): string {
    const w = this.live.get(site.key);
    if (!w || !w.mesh) return `error: ${site.name} is not loaded (${this.distanceText(site)} away): go closer (wonders go ${site.key})`;
    const pick = (): Sec | undefined => {
      const n = parseInt(part, 10);
      if (Number.isFinite(n)) return w.secs[n];
      if (part === '' && w.kind === 'tether') {
        // "ram the tether 3 km up": the segment nearest 3 km
        let best: Sec | undefined;
        for (const s of w.secs) if (s.st === 0 && s.spec.role === 'body' && (!best || Math.abs(s.p.y - 3000) < Math.abs(best.p.y - 3000))) best = s;
        return best;
      }
      if (part === '' && w.kind === 'monoliths') {
        // the first slab of a domino row (the rows radiate from the centre: it falls outward along its row)
        const slabs = (w.model as typeof w.model & { slabs?: { secs: number[] }[] }).slabs;
        const row = slabs?.[1]?.secs[0];
        if (row !== undefined && w.secs[row]?.st === 0) return w.secs[row];
      }
      const role = part === '' ? WEAK[w.kind] : part === 'top' ? '' : part;
      if (part === 'top') return w.secs.reduce((a, b) => (b.st === 0 && b.p.y > a.p.y ? b : a), w.secs[0]);
      if (part === 'base' || part === 'foot') return w.secs.find((s) => s.st === 0 && s.spec.rests.includes(-1) && !s.spec.noPart);
      return w.secs.find((s) => s.st === 0 && s.spec.role === role) ?? w.secs.find((s) => s.st === 0 && !s.spec.noPart);
    };
    const s = pick();
    if (!s || s.st !== 0) return `error: nothing left to break on ${site.name} (${w.stateText()})`;
    w.center(s, _v).add(w.mesh.position);
    // a real hit: D01 sees it (kills the part, the plan runs from onPartDestroyed)
    const dmg = this.ctx.damage;
    if (dmg && w.handle && s.part >= 0) {
      dmg.apply({ position: _v.clone(), radius: 8, impulse: 40, kind: 'explosion', source: 'wonders.command', target: w.handle, part: s.part, damage: s.spec.hp * 2 + 10, legacyEvent: false });
    }
    if (s.st === 0) w.breakSection(s.i, null);
    const tier = w.kind === 'sentinel' || w.kind === 'tether' ? 'medium' : 'huge';
    this.ctx.fx.blast?.({ position: _v.clone(), tier, damage: false, legacy: false, chunks: false, fires: false, source: 'wonders.command' });
    return `${site.name}: ${s.spec.role ?? 'section'} ${s.i} broken — ${w.stateText()}`;
  }

  /** Break the weak spot of the wonder owning a D01 handle (F06's collapse event). */
  hitOwner(owner: unknown): boolean {
    for (const w of this.live.values()) {
      if (w !== owner) continue;
      return !this.hit(w.site, '').startsWith('error');
    }
    return false;
  }

  distanceText(site: StructureSite): string {
    const f = this.focusAbs();
    return `${(len2(site.ax - f.x, site.az - f.z) / 1000).toFixed(1)} km`;
  }

  resetAll(near?: StructureSite): number {
    let n = 0;
    for (const w of this.live.values()) {
      if (near && w.site.key !== near.key) continue;
      w.restore();
      w.handle?.restore();
      n++;
    }
    this.dust.clear();
    return n;
  }

  dispose(): void {
    if (this.slowT > 0) this.ctx.game.holdTimeScale('wonders', null);
    this.slowT = 0;
    for (const f of this.offs) f();
    this.offs.length = 0;
    for (const w of Array.from(this.live.values())) w.dispose();
    this.live.clear();
    this.dust.dispose();
    if (this.warmObj) {
      this.warmObj.removeFromParent();
      this.warmObj.dispose();
      this.warmObj = null;
    }
    this.material?.dispose();
  }
}

/** Only phrases that can be a wonder name go through the (wide) name search. */
const NAME_HINT = /arch|pyramid|sentinel|skyhook|ring|monolith/;

/** The weak spot `wonders hit <wonder>` breaks by default. */
const WEAK: Record<WonderKind, string> = { arch: 'keystone', pyramid: 'body', sentinel: 'head', tether: 'body', ringwall: 'gate', monoliths: 'base' };
