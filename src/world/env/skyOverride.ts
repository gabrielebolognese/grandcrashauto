import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext, WeatherState } from '../../game/contracts';
import { BIOMES } from '../../terrain/biomes/registry';
import type { BiomeDef } from '../../terrain/biomes/types';
import { neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';
import { applyWeather, copyPalette, lerpPalette, makePalette, samplePalette, type Palette, type WeatherMix } from './atmosphere';
import { SKY_UNIFORMS } from './shaders';
import type { BiomeSky, SkyColorKey, SkyHex, SkyNumberKey, SkyPreset } from './skyTypes';

export type { BiomeSky, SkyPreset, SkyHex } from './skyTypes';

/**
 * W07 · Biome skies & perpetual night. Some lands bring their own sky regardless of the world clock: the Neon Realm is
 * eternal night (retro sun, ringed planet, square stars, district-tinted horizon), the Storm Realm a black storm with
 * constant lightning, the Volcanic Lands a red ash sky, the tundra aurora curtains. Everything is a PALETTE BLEND on the
 * one env directional light + one hemisphere light: no lights, no defines, no new materials.
 *
 * Weights per preset p: biome target T_p (the camera's biome mix, widened by 8 samples around you above 1 km, sharpened
 * per preset by `edge`), smoothed B_p (τ biomeTau, teleports snap); event overrides E_p (`pushSkyOverride` handles, each
 * smoothed by its own fade); the manual force F_p (CONFIG.env.skyOverride.force, τ `tau`; G10 writes it).
 * S_p = max(F_p, (1 − force)·max((1 − off)·B_p, E_p)), normalised when ΣS > 1; W = ΣS.
 * Palette: P = lerp(P_world, mix of the ≤ 3 strongest preset palettes, W) — see `apply`.
 * Clock independence: the clock keeps running and saving; only the palette / light / weather you SEE change.
 */

// ─────────────────────────────── registry ───────────────────────────────

const PRESETS = new Map<string, SkyPreset>();
let presetVersion = 0;

/** Register (or REPLACE by id: F16 overrides G10's fallback eclipse) a sky preset. Fields are read at use time. */
export function registerSkyPreset(p: SkyPreset): void {
  if (!p || typeof p.id !== 'string' || !p.id || p.id === 'auto' || p.id === 'off') {
    console.warn('[sky] registerSkyPreset needs an id (not auto / off)', p);
    return;
  }
  PRESETS.set(p.id, p);
  presetVersion++;
}

export function skyPreset(id: string): SkyPreset | undefined {
  return PRESETS.get(id);
}

export function hasSkyPreset(id: string): boolean {
  return PRESETS.has(id);
}

/** Registered preset ids (registration order). */
export function skyPresetIds(): string[] {
  return [...PRESETS.keys()];
}

// W07's own presets: data in CONFIG.env.skyOverride.presets (live-tunable in ?debug, registered by reference)
{
  const P = CONFIG.env.skyOverride.presets;
  registerSkyPreset(Object.assign(P.neon, { id: 'neon' }));
  registerSkyPreset(Object.assign(P.storm, { id: 'storm' }));
  registerSkyPreset(Object.assign(P.volcanic, { id: 'volcanic' }));
  registerSkyPreset(Object.assign(P.aurora, { id: 'aurora' }));
}

// ─────────────────────────────── helpers ───────────────────────────────

const COLOR_KEYS: readonly SkyColorKey[] = [
  'zenith', 'skyMid', 'horizon', 'fog', 'ground', 'glow', 'sunColor', 'hemiSky', 'hemiGround',
  'cloudLit', 'cloudShade', 'waterDeep', 'waterMid', 'waterShallow',
];
const NUMBER_KEYS: readonly SkyNumberKey[] = [
  'glowStrength', 'sunIntensity', 'sunDisk', 'sunSize', 'hemiIntensity', 'envIntensity', 'exposure',
  'bloomStrength', 'bloomThreshold', 'stars', 'night',
];
/** Top-level colour shorthands of the B-specs' "Sky (W07 data)" lines → palette keys. */
const SHORT_COLORS: Record<string, SkyColorKey> = {
  zenith: 'zenith', skyMid: 'skyMid', horizon: 'horizon', haze: 'fog', fog: 'fog', ground: 'ground', glow: 'glow',
  alpenglow: 'glow', sun: 'sunColor', sunColor: 'sunColor', hemiSky: 'hemiSky', hemiGround: 'hemiGround',
  cloudLit: 'cloudLit', cloudShade: 'cloudShade', waterDeep: 'waterDeep', waterMid: 'waterMid', waterShallow: 'waterShallow',
};
/** Preset fields a biome sky may carry inline (copied when valid). */
const COPY_KEYS = [
  'label', 'mode', 'sunElevation', 'tintStrength', 'nightDim', 'nightOnly', 'light', 'glowDir', 'weatherFloor', 'weatherCeil',
  'weatherKind', 'fogFarMul', 'cloudsMul', 'precip', 'lightningMul', 'clampSunElevation', 'underglow', 'districtTint',
  'edge', 'starSquare', 'retroSun', 'planet',
  'pixelSky', // T4 hook (B22)
] as const;
const FX_KEYS = ['retroSun', 'ringedPlanet', 'ash', 'aurora', 'anvils'] as const;
const DAY_SUN = 3.3; // = Environment's DAY_SUN_INTENSITY (palette sunIntensity of the full day sun)
const D2R = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);

const isHex = (v: unknown): v is SkyHex => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && /^#?[0-9a-f]{6}$/i.test(v));
const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const lum = (c: THREE.Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
function sstep(x: number, e0: number, e1: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

const colCache = new Map<SkyHex, THREE.Color>();
/** Linear colour of an sRGB hex (cached: the same few dozen values every frame). */
function hexColor(h: SkyHex): THREE.Color {
  let c = colCache.get(h);
  if (!c) {
    c = new THREE.Color();
    if (typeof h === 'number') c.setHex(h);
    else c.set(h.startsWith('#') ? h : `#${h}`);
    if (colCache.size > 400) colCache.clear();
    colCache.set(h, c);
  }
  return c;
}

/** Direction for a bearing (0 = north = −Z, 90 = east = +X) and an elevation (deg). */
function dirOf(azDeg: number, elDeg: number, out: THREE.Vector3): THREE.Vector3 {
  const az = azDeg * D2R;
  const el = elDeg * D2R;
  return out.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
}

/** Sharpen a spatial weight: edge 1 = linear, smaller = snaps over the middle `edge` of the blend. */
function sharpen(w: number, edge: number): number {
  if (!(edge < 0.999)) return w > 1 ? 1 : w;
  const e = Math.max(0.02, edge);
  return sstep(w, 0.5 - e / 2, 0.5 + e / 2);
}

/** A biome's sky data → a registered preset (shared entry) or an inline preset `biome.<key>`. */
function resolveBiomeSky(def: BiomeDef): SkyPreset | null {
  const sky = def.sky as BiomeSky | undefined;
  if (!sky || typeof sky !== 'object') return null;
  const base = typeof sky.preset === 'string' ? PRESETS.get(sky.preset) : undefined;
  // only shorthands the base already implies (B23: preset neon + forceNight + its fx) → the shared preset
  let own = false;
  for (const k of Object.keys(sky)) {
    if (k === 'preset') continue;
    if (k === 'forceNight') {
      if (sky.forceNight && base?.mode !== 'replace') own = true;
      continue;
    }
    if (k === 'fx') {
      const fx = Array.isArray(sky.fx) ? sky.fx : [];
      for (const f of fx) if (!((base?.features as Record<string, number> | undefined)?.[f] ?? 0)) own = true;
      continue;
    }
    if (k in SHORT_COLORS || (COPY_KEYS as readonly string[]).includes(k) || k === 'colors' || k === 'numbers' || k === 'mul' || k === 'features' || k === 'forceWeather' || k === 'starsMul' || k === 'sunSizeMul' || k === 'sunIntensityMul') own = true;
  }
  if (base && !own) return base;
  if (!base && !own) return null;
  const src = sky as Record<string, unknown>;
  const p: SkyPreset = { id: `biome.${def.key}`, label: `${def.icon} ${def.name} sky`, mode: 'tint', tintStrength: 0.8, edge: 1 };
  if (base) for (const k of COPY_KEYS) if (base[k] !== undefined) (p as unknown as Record<string, unknown>)[k] = base[k];
  for (const k of COPY_KEYS) if (src[k] !== undefined && src[k] !== null && typeof src[k] !== 'function') (p as unknown as Record<string, unknown>)[k] = src[k];
  if (p.mode !== 'replace' && p.mode !== 'tint') p.mode = 'tint';
  // colours: base → preset-shaped `colors` → top-level shorthands
  const colors: Partial<Record<SkyColorKey, SkyHex>> = { ...(base?.colors ?? {}) };
  const sc = src.colors as Record<string, unknown> | undefined;
  if (sc && typeof sc === 'object') for (const k of COLOR_KEYS) if (isHex(sc[k])) colors[k] = sc[k] as SkyHex;
  for (const [k, key] of Object.entries(SHORT_COLORS)) if (isHex(src[k])) colors[key] = src[k] as SkyHex;
  // haze: W03 applies the def's own fog colour (never both)
  if (def.fog?.color !== undefined) delete colors.fog;
  p.colors = colors;
  const numbers: Partial<Record<SkyNumberKey, number>> = { ...(base?.numbers ?? {}) };
  const sn = src.numbers as Record<string, unknown> | undefined;
  if (sn && typeof sn === 'object') for (const k of NUMBER_KEYS) if (typeof sn[k] === 'number') numbers[k] = sn[k] as number;
  p.numbers = numbers;
  const mul: Partial<Record<SkyNumberKey, number>> = { ...(base?.mul ?? {}) };
  const sm = src.mul as Record<string, unknown> | undefined;
  if (sm && typeof sm === 'object') for (const k of NUMBER_KEYS) if (typeof sm[k] === 'number') mul[k] = sm[k] as number;
  if (typeof sky.starsMul === 'number') mul.stars = sky.starsMul;
  if (typeof sky.sunSizeMul === 'number') mul.sunSize = sky.sunSizeMul;
  if (typeof sky.sunIntensityMul === 'number') mul.sunIntensity = sky.sunIntensityMul;
  p.mul = mul;
  const features: Record<string, number> = { ...((base?.features as Record<string, number> | undefined) ?? {}) };
  const sf = src.features as Record<string, unknown> | undefined;
  if (sf && typeof sf === 'object') for (const k of FX_KEYS) if (typeof sf[k] === 'number') features[k] = sf[k] as number;
  if (Array.isArray(sky.fx)) for (const f of sky.fx) if ((FX_KEYS as readonly string[]).includes(f)) features[f] = 1;
  p.features = features;
  if (sky.forceNight) {
    p.mode = 'replace';
    if (p.sunElevation === undefined) p.sunElevation = -16;
    if (src.edge === undefined) p.edge = 0.24;
  }
  if (typeof sky.forceWeather === 'string') {
    const k = (CONFIG.env.weather.kinds as unknown as Record<string, { cover?: number; rain?: number; storm?: number; fog?: number; wind?: number }>)[sky.forceWeather];
    if (k) {
      p.weatherFloor = { cover: k.cover, rain: k.rain, storm: k.storm, fog: k.fog, wind: k.wind };
      p.weatherKind = sky.forceWeather;
    }
  }
  return p;
}

// ─────────────────────────────── runtime ───────────────────────────────

interface Entry {
  id: string;
  p: SkyPreset;
  /** Smoothed biome weight, force weight, events (max of the handles), final weight. */
  B: number;
  F: number;
  E: number;
  S: number;
  /** Scratch: this frame's biome target, the widened ring accumulation. */
  T: number;
  ring: number;
  /** S at the last env-map refresh. */
  keyS: number;
  /** S last frame (settle detection). */
  prevS: number;
}

/** Opaque handle of an event override (pushSkyOverride → releaseSkyOverride). */
export interface SkyOverrideHandle {
  readonly id: number;
  readonly preset: string;
}

interface Handle extends SkyOverrideHandle {
  e: Entry;
  target: number;
  cur: number;
  tau: number;
  released: boolean;
}

/** gca / agent view of the sky (env.sky). `weights` is ONE live object (values updated in place). */
export interface SkyStateView {
  dominant: string | null;
  weights: Record<string, number>;
  total: number;
}

export type SkySource = 'biome' | 'force' | 'event' | null;

declare module '../../core/events' {
  interface GameEvents {
    /**
     * W07: the dominant sky preset changed (crossed 0.5): HUD toast `label`, F14 music. `source` = what drives the new
     * dominant ('biome' | 'force' | 'event'; null when the world sky is back).
     */
    skyOverride: { dominant: string | null; previous: string | null; label?: string; source?: SkySource };
  }
}

const _c = new THREE.Color();
const _c2 = new THREE.Color();
const HSL_A = { h: 0, s: 0, l: 0 };
const HSL_B = { h: 0, s: 0, l: 0 };
const _v = new THREE.Vector3();

export class SkyOverride {
  private readonly entries: Entry[] = [];
  private readonly byId = new Map<string, Entry>();
  private biomeEntry: (Entry | null)[] = [];
  private version = -1;
  private readonly handles: Handle[] = [];
  private nextHandle = 1;
  /** Smoothed "a preset is forced" / "world sky only". */
  private fk = 0;
  private ok = 0;
  private frame = 0;
  private wideOk = false;
  /**
   * G07 flat worlds: no biome under you (they are not on Earth's biome map), so no biome skies. Forced (G10 moods) and
   * pushed (events) presets still show.
   */
  biomesMuted = false;
  /** ΣS (≤ 1). */
  total = 0;
  dominant: string | null = null;
  dominantSource: SkySource = null;
  readonly view: SkyStateView = { dominant: null, weights: {}, total: 0 };
  /** A dominant with lightning just arrived this frame (the env strikes on frame one). */
  stormArrived = false;
  // palettes (scratch, made once)
  private readonly pw = makePalette();
  private readonly pp = makePalette();
  private readonly pm = makePalette();
  private readonly mixW: WeatherMix = { cover: 0, rain: 0, storm: 0, fog: 0 };
  private readonly top: (Entry | null)[] = [null, null, null];
  private topN = 0;
  // light mix (replace presets + clamped suns), read by Environment after its world light
  /** Weight of presets with their own light direction (R) and Σ S·dir. */
  dirW = 0;
  readonly dirSum = new THREE.Vector3();
  /** Weight R of presets with their own light colour / intensity / shadow and Σ S·value (blend: x·(1 − R) + sum). */
  litW = 0;
  readonly litColor = new THREE.Color();
  litIntensity = 0;
  litShadow = 0;
  /** Sky glow / sun-disk direction mix (G and Σ S·dir). */
  glowW = 0;
  readonly glowSum = new THREE.Vector3();
  // weather / visibility / precip effects
  fogFarMul = 1;
  cloudsMul = 1;
  /** Cumulus amount floor (a storm / ash cover floor fills the sky with clouds): Σ S·sstep(0.3, 0.6, floor.cover). */
  cloudFloor = 0;
  lightningRate = 1;
  stormFloor = 0;
  precipSnowLike = 0;
  precipRain = 0;
  readonly precipColor = new THREE.Color(1, 1, 1);
  // B23 district tint (smoothed, linear)
  readonly district = new THREE.Color(0xff2fa0);
  private districtOn = false;
  private readonly D = newNeonDistrict();
  private readonly districtKey = new THREE.Color(-1, -1, -1);
  private moving = false;
  private wasMoving = false;

  constructor(private readonly ctx: GameContext) {}

  // ── registry sync ──
  private sync(): void {
    if (this.version === presetVersion) return;
    this.version = presetVersion;
    const keep = new Map<string, Entry>(this.byId);
    this.entries.length = 0;
    this.byId.clear();
    const add = (p: SkyPreset): Entry => {
      const old = this.byId.get(p.id);
      if (old) return old;
      const prev = keep.get(p.id);
      const e: Entry = prev ?? { id: p.id, p, B: 0, F: 0, E: 0, S: 0, T: 0, ring: 0, keyS: 0, prevS: 0 };
      e.p = p;
      this.entries.push(e);
      this.byId.set(p.id, e);
      if (!(p.id in this.view.weights)) this.view.weights[p.id] = 0;
      return e;
    };
    for (const p of PRESETS.values()) add(p);
    this.biomeEntry = BIOMES.map((d) => {
      let p: SkyPreset | null = null;
      try {
        p = resolveBiomeSky(d);
      } catch (err) {
        console.warn(`[sky] biome ${d.key}: bad sky data`, err);
      }
      return p ? add(p) : null;
    });
    // handles keep their entries (re-pointed by id)
    for (const h of this.handles) {
      const e = this.byId.get(h.preset);
      if (e) h.e = e;
    }
  }

  // ── event overrides ──
  push(id: string, weight = 1, fadeS = 3): SkyOverrideHandle | null {
    this.sync();
    const e = this.byId.get(id);
    if (!e) return null;
    const h: Handle = { id: this.nextHandle++, preset: id, e, target: clamp01(weight), cur: 0, tau: Math.max(0.05, fadeS / 3), released: false };
    this.handles.push(h);
    return h;
  }

  release(handle: SkyOverrideHandle | null | undefined, fadeS = 3): void {
    if (!handle) return;
    const h = this.handles.find((x) => x.id === handle.id);
    if (!h) return;
    h.released = true;
    h.target = 0;
    h.tau = Math.max(0.05, fadeS / 3);
  }

  /** Change a live handle's weight (fade with its own τ). */
  setHandleWeight(handle: SkyOverrideHandle, weight: number): void {
    const h = this.handles.find((x) => x.id === handle.id);
    if (h && !h.released) h.target = clamp01(weight);
  }

  /** Release every handle of a preset (commands). Returns how many. */
  releasePreset(id: string, fadeS = 3): number {
    let n = 0;
    for (const h of this.handles) {
      if (h.preset !== id || h.released) continue;
      this.release(h, fadeS);
      n++;
    }
    return n;
  }

  handleCount(): number {
    return this.handles.length;
  }

  weightOf(id: string): number {
    return this.byId.get(id)?.S ?? 0;
  }

  presetOf(id: string): SkyPreset | undefined {
    return this.byId.get(id)?.p;
  }

  /** Entry ids with a biome source (inline biome skies included). */
  biomeSkies(): { biome: string; sky: string }[] {
    this.sync();
    const out: { biome: string; sky: string }[] = [];
    this.biomeEntry.forEach((e, i) => {
      if (e) out.push({ biome: BIOMES[i].key, sky: e.id });
    });
    return out;
  }

  // ── weights (per frame) ──
  /**
   * @param agl camera height above the ground (m) @param jumped the camera jumped > 1.5 km (teleport: biome skies snap)
   */
  update(realDt: number, agl: number, jumped: boolean): void {
    this.sync();
    this.frame++;
    const cfg = CONFIG.env.skyOverride;
    const force = String(cfg.force ?? 'auto');
    const forced = force !== 'auto' && force !== 'off' && force !== 'none' ? this.byId.get(force) ?? null : null;
    for (const e of this.entries) e.T = 0;
    if (!this.biomesMuted) this.biomeTargets(agl);
    else this.wideOk = false; // back on Earth: the wide ring is sampled afresh
    const dt = Math.max(0, realDt);
    const kB = jumped ? 1 : 1 - Math.exp(-dt / Math.max(0.05, cfg.biomeTau));
    const kF = 1 - Math.exp(-dt / Math.max(0.05, cfg.tau));
    this.fk = approach(this.fk, forced ? 1 : 0, kF);
    this.ok = approach(this.ok, force === 'off' ? 1 : 0, kF);
    for (const e of this.entries) {
      e.B = approach(e.B, e.T, kB);
      e.F = approach(e.F, e === forced ? 1 : 0, kF);
      e.E = 0;
    }
    // event handles (each with its own fade); finished releases are swap-removed
    for (let i = this.handles.length - 1; i >= 0; i--) {
      const h = this.handles[i];
      h.cur = approach(h.cur, h.target, 1 - Math.exp(-dt / h.tau));
      if (h.released && h.cur <= 0) {
        this.handles[i] = this.handles[this.handles.length - 1];
        this.handles.pop();
        continue;
      }
      if (h.cur > h.e.E) h.e.E = h.cur;
    }
    // combine: force > (events, biome) > world
    let sum = 0;
    for (const e of this.entries) {
      e.S = Math.max(e.F, (1 - this.fk) * Math.max((1 - this.ok) * e.B, e.E));
      sum += e.S;
    }
    if (sum > 1) for (const e of this.entries) e.S /= sum;
    this.total = Math.min(1, sum);
    // view + dominant + settle detection
    let best: Entry | null = null;
    this.moving = false;
    const W = this.view.weights;
    for (const e of this.entries) {
      W[e.id] = e.S;
      if (!best || e.S > best.S) best = e;
      if (Math.abs(e.S - e.prevS) > 2e-4) this.moving = true;
      e.prevS = e.S;
    }
    this.view.total = this.total;
    const dom = best && best.S >= 0.5 ? best.id : null;
    this.stormArrived = false;
    if (dom !== this.dominant) {
      const prev = this.dominant;
      this.dominant = dom;
      this.view.dominant = dom;
      const e = dom ? this.byId.get(dom)! : null;
      this.dominantSource = !e ? null : e.F >= 0.5 ? 'force' : e.E >= (1 - this.ok) * e.B ? 'event' : 'biome';
      this.stormArrived = !!e && (e.p.lightningMul ?? 1) > 1;
      try {
        this.ctx.events.emit('skyOverride', { dominant: dom, previous: prev, label: e?.p.label, source: this.dominantSource });
      } catch {
        /* listeners */
      }
    }
    this.updateDistrict(realDt, jumped);
    this.updateEffects();
  }

  /** Biome targets T_p from the camera's instant mix (+ the widened ring above altWidenFrom), sharpened per preset. */
  private biomeTargets(agl: number): void {
    const terrain = this.ctx.terrain;
    const here = terrain?.biomeHere?.();
    if (here) {
      const m = here.mix;
      this.addMix(m.a, 1 - m.t - m.u, false);
      if (m.t > 0) this.addMix(m.b, m.t, false);
      if (m.u > 0) this.addMix(m.c, m.u, false);
      // above ~1 km the sky reads the land around you (borders far below turn it early)
      const cfg = CONFIG.env.skyOverride;
      const from = Math.max(10, cfg.altWidenFrom);
      const wid = sstep(agl, from, from * 2);
      if (wid > 0.001 && terrain?.regionAt) {
        if (!this.wideOk || this.frame % Math.max(1, Math.round(cfg.sampleEvery)) === 0) {
          for (const e of this.entries) e.ring = 0;
          const R = cfg.ringAltGain * agl;
          const cam = this.ctx.engine.camera.position;
          for (let k = 0; k < 8; k++) {
            const a = (k * Math.PI) / 4;
            let r;
            try {
              r = terrain.regionAt(cam.x + Math.cos(a) * R, cam.z + Math.sin(a) * R);
            } catch {
              r = null;
            }
            if (!r) continue;
            this.addMix(r.a, 1 - r.t - r.u, true);
            if (r.t > 0) this.addMix(r.b, r.t, true);
            if (r.u > 0) this.addMix(r.c, r.u, true);
          }
          this.wideOk = true;
        }
        for (const e of this.entries) e.T = e.T * (1 - wid) + ((e.T + e.ring) / 9) * wid;
      } else this.wideOk = false;
    }
    // B23's `neon sky on|off|auto` command keeps working (T4's adapter stepped aside for W07)
    const nm = (CONFIG.features as Record<string, { sky?: unknown } | undefined>).neon?.sky;
    if (nm === 'on' || nm === 'off') {
      const ne = this.byId.get('neon');
      if (ne) ne.T = nm === 'on' ? 1 : 0;
    }
    for (const e of this.entries) if (e.T > 0) e.T = sharpen(e.T, e.p.edge ?? 1);
  }

  private addMix(biome: number, w: number, ring: boolean): void {
    if (!(w > 0)) return;
    const e = this.biomeEntry[biome];
    if (!e) return;
    if (ring) e.ring += w;
    else e.T += w;
  }

  /** B23's district colour at the camera (only while a district-tinted preset shows). */
  private updateDistrict(realDt: number, jumped: boolean): void {
    let on = false;
    for (const e of this.entries) if (e.S > 0.0005 && (e.p.districtTint ?? 0) > 0) on = true;
    if (!on) {
      this.districtOn = false;
      return;
    }
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin?.offset;
    try {
      const d = neonDistrictAt(cam.x + (o?.x ?? 0), cam.z + (o?.z ?? 0), this.D, CONFIG.game.seed);
      _c.setRGB(d.r, d.g, d.b, THREE.SRGBColorSpace);
    } catch {
      return;
    }
    const k = !this.districtOn || jumped ? 1 : 1 - Math.exp(-Math.max(0, realDt) / 1.2);
    this.district.lerp(_c, k);
    this.districtOn = true;
  }

  /** Visibility, clouds, lightning rate, storm floor, precip from the weights. */
  private updateEffects(): void {
    let fog = 0;
    let clouds = 0;
    let rate = 0;
    let storm = 0;
    let snowLike = 0;
    let rain = 0;
    let cumulus = 0;
    _c2.setRGB(0, 0, 0);
    for (const e of this.entries) {
      const s = e.S;
      if (s <= 0.0005) continue;
      const p = e.p;
      fog += s * (p.fogFarMul ?? 1);
      clouds += s * (p.cloudsMul ?? 1);
      rate += s * Math.max(1, p.lightningMul ?? 1);
      storm += s * (p.weatherFloor?.storm ?? 0);
      cumulus += s * sstep(p.weatherFloor?.cover ?? 0, 0.3, 0.6);
      const pr = p.precip;
      if (pr && pr.amount > 0) {
        const a = s * pr.amount;
        if (pr.kind === 'rain') rain += a;
        else {
          snowLike += a;
          const c = pr.color !== undefined ? hexColor(pr.color) : pr.kind === 'embers' ? hexColor('#ff7a2a') : pr.kind === 'ash' ? hexColor('#8a827a') : hexColor('#ffffff');
          const g = pr.kind === 'embers' ? 3.5 : 1; // HDR orange embers bloom
          _c2.r += c.r * g * a;
          _c2.g += c.g * g * a;
          _c2.b += c.b * g * a;
        }
      }
    }
    const W = this.total;
    this.fogFarMul = 1 - W + fog;
    this.cloudsMul = 1 - W + clouds;
    this.lightningRate = 1 - W + rate;
    this.stormFloor = Math.min(1, storm);
    this.cloudFloor = Math.min(1, cumulus);
    this.precipSnowLike = snowLike;
    this.precipRain = rain;
    if (snowLike > 1e-4) this.precipColor.copy(_c2).multiplyScalar(1 / snowLike);
  }

  // ── effective weather (what you see: env.weather) ──
  /** raw (the world sim) → out: floors / ceilings of the active presets blended by their weights. */
  effectiveWeather(raw: WeatherState, out: WeatherState): WeatherState {
    out.kind = raw.kind;
    out.transition = raw.transition;
    out.cloudCover = raw.cloudCover;
    out.rain = raw.rain;
    out.snow = raw.snow;
    out.fog = raw.fog;
    out.wetness = raw.wetness;
    out.storm = raw.storm;
    out.grip = raw.grip;
    out.visibility = raw.visibility;
    out.windSpeed = raw.windSpeed;
    out.gust = raw.gust;
    out.dust = raw.dust ?? 0;
    // T2 hook (G10): hail / thick air ride along
    out.hail = raw.hail ?? 0;
    out.thick = raw.thick ?? 0;
    out.thickVis = raw.thickVis ?? 80;
    if (this.total < 0.0005) return out;
    const rawP = raw.rain + raw.snow;
    let dCover = 0;
    let dP = 0;
    let dStorm = 0;
    let dFog = 0;
    let dWind = 0;
    let dWet = 0;
    for (const e of this.entries) {
      const s = e.S;
      if (s <= 0.0005) continue;
      const f = e.p.weatherFloor;
      const c = e.p.weatherCeil;
      if (!f && !c) continue;
      const cover = bound(raw.cloudCover, f?.cover, c?.cover);
      const p = bound(rawP, f?.rain, c?.rain);
      dCover += s * (cover - raw.cloudCover);
      dP += s * (p - rawP);
      dStorm += s * (bound(raw.storm, f?.storm, c?.storm) - raw.storm);
      dFog += s * (bound(raw.fog, f?.fog, c?.fog) - raw.fog);
      dWind += s * (bound(raw.windSpeed, f?.wind, c?.wind) - raw.windSpeed);
      // a realm that always rains is always soaked; a capped one dries with its rain
      const wet = p >= rawP ? Math.max(raw.wetness, sstep(p, 0.05, 0.35)) : raw.wetness * (rawP > 1e-4 ? p / rawP : 1);
      dWet += s * (wet - raw.wetness);
    }
    out.cloudCover = clamp01(raw.cloudCover + dCover);
    if (dP >= 0) out.rain = Math.min(1, raw.rain + dP);
    else if (rawP > 1e-4) {
      const k = clamp01((rawP + dP) / rawP);
      out.rain = raw.rain * k;
      out.snow = raw.snow * k;
    }
    out.storm = clamp01(raw.storm + dStorm);
    out.fog = clamp01(raw.fog + dFog);
    out.windSpeed = Math.max(0, raw.windSpeed + dWind);
    const gk = raw.windSpeed > 0.01 ? out.windSpeed / raw.windSpeed : 1;
    out.gust = raw.gust * gk * ((0.35 + 0.9 * out.storm) / (0.35 + 0.9 * raw.storm));
    out.wetness = clamp01(raw.wetness + dWet);
    out.grip = Math.min(raw.grip, 1 - 0.25 * out.wetness - 0.1 * out.storm * out.wetness);
    const dom = this.dominant ? this.byId.get(this.dominant) : null;
    if (dom?.p.weatherKind) out.kind = dom.p.weatherKind as WeatherState['kind'];
    return out;
  }

  /** Wind vector scale (effective / world speed incl. gusts). */
  windScale(raw: WeatherState, eff: WeatherState): number {
    const a = raw.windSpeed + raw.gust;
    return a > 0.01 ? (eff.windSpeed + eff.gust) / a : 1;
  }

  // ── palette ──
  /**
   * In place: `p` = the world palette (clock + world weather) on entry → the mixed palette. Up to 3 presets by weight:
   * replace → samplePalette(its sun elevation), tint → the clock's (clamped) palette; then the preset's weather
   * (world bounded by its floor / ceiling); then its colours / numbers (tint: by tintStrength, night-dimmed).
   * M = P1; c = S1; M = lerp(M, Pk, Sk / c) …; P = lerp(P_world, M, ΣS). Also fills the light mix.
   */
  apply(p: Palette, sunElevation: number, sunDir: THREE.Vector3, raw: WeatherState): void {
    this.dirW = 0;
    this.litW = 0;
    this.glowW = 0;
    this.dirSum.set(0, 0, 0);
    this.glowSum.set(0, 0, 0);
    this.litColor.setRGB(0, 0, 0);
    this.litIntensity = 0;
    this.litShadow = 0;
    if (this.total < 0.0005) {
      this.writeFx(p, 0);
      return;
    }
    const worldNight = clamp01(p.night);
    copyPalette(this.pw, p);
    // the ≤ 3 strongest (no sort, no allocation)
    this.topN = 0;
    this.top[0] = this.top[1] = this.top[2] = null;
    for (const e of this.entries) {
      if (e.S <= 0.0005) continue;
      for (let i = 0; i < 3; i++) {
        const t = this.top[i];
        if (!t || e.S > t.S) {
          for (let j = 2; j > i; j--) this.top[j] = this.top[j - 1];
          this.top[i] = e;
          break;
        }
      }
    }
    let c = 0;
    for (let i = 0; i < 3; i++) {
      const e = this.top[i];
      if (!e) break;
      this.topN++;
      this.build(e, this.pp, sunElevation, raw, worldNight);
      if (c === 0) {
        copyPalette(this.pm, this.pp);
        c = e.S;
      } else {
        c += e.S;
        lerpPalette(this.pm, this.pm, this.pp, e.S / c);
      }
      this.lightOf(e, sunElevation, sunDir);
    }
    lerpPalette(p, this.pw, this.pm, Math.min(1, c));
    this.writeFx(p, worldNight);
  }

  /** One preset's palette into `out`. */
  private build(e: Entry, out: Palette, sunElevation: number, raw: WeatherState, worldNight: number): void {
    const P = e.p;
    const replace = P.mode === 'replace';
    let el = replace ? P.sunElevation ?? -16 : sunElevation;
    const cl = P.clampSunElevation;
    if (!replace && cl) el = Math.min(cl[1], Math.max(cl[0], el));
    samplePalette(el, out);
    const f = P.weatherFloor;
    const cc = P.weatherCeil;
    const W = this.mixW;
    W.cover = bound(raw.cloudCover, f?.cover, cc?.cover);
    W.rain = bound(raw.rain + raw.snow, f?.rain, cc?.rain);
    W.storm = bound(raw.storm, f?.storm, cc?.storm);
    W.fog = bound(raw.fog, f?.fog, cc?.fog);
    applyWeather(out, W);
    const g = !replace && P.nightOnly ? worldNight : 1;
    const tint = replace ? 1 : clamp01(P.tintStrength ?? 0.8) * g;
    const dim = replace ? 1 : 1 + ((P.nightDim ?? 0.18) - 1) * worldNight;
    const cols = P.colors;
    if (cols && tint > 0) {
      for (const k of COLOR_KEYS) {
        const h = cols[k];
        if (h === undefined) continue;
        _c.copy(hexColor(h));
        if (k !== 'sunColor') _c.multiplyScalar(dim);
        out[k].lerp(_c, tint);
      }
      if (cols.skyMid === undefined && cols.zenith !== undefined && cols.horizon !== undefined) {
        _c.copy(hexColor(cols.zenith)).lerp(hexColor(cols.horizon), 0.45).multiplyScalar(dim);
        out.skyMid.lerp(_c, tint);
      }
      if (cols.ground === undefined && cols.fog !== undefined) {
        _c.copy(hexColor(cols.fog)).multiplyScalar(0.55 * dim);
        out.ground.lerp(_c, tint);
      }
    }
    const nums = P.numbers;
    if (nums && tint > 0) {
      for (const k of NUMBER_KEYS) {
        const v = nums[k];
        if (typeof v === 'number') out[k] += (v - out[k]) * tint;
      }
    }
    const mul = P.mul;
    if (mul) {
      for (const k of NUMBER_KEYS) {
        const m = mul[k];
        if (typeof m === 'number') out[k] *= 1 + (m - 1) * g;
      }
    }
    const dt = P.districtTint ?? 0;
    if (dt > 0 && this.districtOn) this.applyDistrict(out, dt);
  }

  /** Hue toward B23's district colour at the base colour's luminance (a plain lerp pink → green reads olive). */
  private applyDistrict(out: Palette, s: number): void {
    // the horizon band, clouds and haze carry the district colour (pink · toxic green · ice cyan · sunset orange · UV)
    this.hueAt(out.horizon, s / 0.6);
    this.hueAt(out.cloudLit, s * 1.4);
    this.hueAt(out.fog, s);
    this.hueAt(out.waterShallow, s * 0.8);
    this.hueAt(out.hemiSky, s * 0.5);
    this.hueAt(out.glow, s * 0.35);
  }

  /**
   * c → the district hue by k, keeping c's luminance. The hue turns along the shorter arc in HSL (a linear RGB lerp
   * between two saturated hues, pink → toxic green, reads khaki: the smoke run showed exactly that).
   */
  private hueAt(c: THREE.Color, k: number): void {
    const f = Math.min(1, Math.max(0, k));
    if (f <= 0) return;
    const L0 = lum(c);
    c.getHSL(HSL_A);
    this.district.getHSL(HSL_B);
    let dh = HSL_B.h - HSL_A.h;
    if (dh > 0.5) dh -= 1;
    else if (dh < -0.5) dh += 1;
    c.setHSL((HSL_A.h + dh * f + 1) % 1, HSL_A.s + (HSL_B.s - HSL_A.s) * f, HSL_A.l);
    const L1 = lum(c);
    if (L1 > 1e-6) c.multiplyScalar(L0 / L1);
  }

  /** Light / glow contributions of one preset (replace: its own light; clamped tints: the low sun). Sums × S. */
  private lightOf(e: Entry, sunElevation: number, sunDir: THREE.Vector3): void {
    const P = e.p;
    const s = e.S;
    if (P.mode === 'replace') {
      const L = P.light ?? {};
      dirOf(L.azimuthDeg ?? 180, L.elevationDeg ?? 40, _v);
      this.dirSum.addScaledVector(_v, s);
      this.dirW += s;
      const lc = hexColor(L.color ?? P.colors?.sunColor ?? '#ffffff');
      this.litColor.r += lc.r * s;
      this.litColor.g += lc.g * s;
      this.litColor.b += lc.b * s;
      this.litIntensity += s * (L.intensity ?? 0.25) * DAY_SUN;
      this.litShadow += s * (L.shadow ?? 0.5);
      this.litW += s;
      const gd = P.glowDir;
      if (gd) dirOf(gd.azimuthDeg, gd.elevationDeg, _v);
      this.glowSum.addScaledVector(_v, s);
      this.glowW += s;
      return;
    }
    const cl = P.clampSunElevation;
    if (cl && sunElevation > -4 && (sunElevation > cl[1] || sunElevation < cl[0])) {
      // the sun (and its light) sit at the clamped elevation, same bearing
      const el = Math.min(cl[1], Math.max(cl[0], sunElevation)) * D2R;
      const h = Math.sqrt(sunDir.x * sunDir.x + sunDir.z * sunDir.z) || 1;
      _v.set((sunDir.x / h) * Math.cos(el), Math.sin(el), (sunDir.z / h) * Math.cos(el));
      this.dirSum.addScaledVector(_v, s);
      this.dirW += s;
      this.glowSum.addScaledVector(_v, s);
      this.glowW += s;
    }
  }

  /** Final light / glow direction: L = normalize((1 − R)·Lw + Σ S·Lp + 4R(1 − R)·UP), never collapsing. */
  mixDir(world: THREE.Vector3, sum: THREE.Vector3, R: number, out: THREE.Vector3): THREE.Vector3 {
    if (R <= 0.0005) return out.copy(world);
    out.copy(world).multiplyScalar(1 - R).add(sum).addScaledVector(UP, 4 * R * (1 - R));
    if (out.lengthSq() < 1e-8) out.copy(UP);
    return out.normalize();
  }

  // ── sky-shader extras ──
  private writeFx(p: Palette, worldNight: number): void {
    const U = SKY_UNIFORMS;
    let neon = 0;
    let planet = 0;
    let ash = 0;
    let aurora = 0;
    let anvil = 0;
    let square = 0;
    let pixel = 0; // T4 hook (B22)
    let sunE: Entry | null = null;
    let planetE: Entry | null = null;
    _c2.setRGB(0, 0, 0);
    for (const e of this.entries) {
      const s = e.S;
      if (s <= 0.0005) continue;
      const fx = e.p.features;
      if (fx) {
        const rs = s * (fx.retroSun ?? 0);
        if (rs > neon) sunE = e;
        neon += rs;
        const pl = s * (fx.ringedPlanet ?? 0);
        if (pl > planet) planetE = e;
        planet += pl;
        ash += s * (fx.ash ?? 0);
        aurora += s * (fx.aurora ?? 0);
        anvil += s * (fx.anvils ?? 0);
      }
      square += s * (e.p.starSquare ?? 0);
      pixel += s * (e.p.pixelSky ?? 0); // T4 hook (B22)
      if (e.p.underglow !== undefined) {
        const c = hexColor(e.p.underglow);
        _c2.r += c.r * s;
        _c2.g += c.g * s;
        _c2.b += c.b * s;
      }
    }
    U.uOvNeon.value = Math.min(1, neon);
    U.uOvPlanet.value = Math.min(1, planet);
    U.uOvAsh.value = Math.min(1, ash);
    U.uOvAurora.value = Math.min(1, aurora) * worldNight;
    U.uOvAnvil.value = Math.min(1, anvil);
    U.uStarSquare.value = Math.min(1, square);
    U.uPixelSky.value = Math.min(1, pixel); // T4 hook (B22)
    // the retro sun rises out of the haze as the realm fades in
    const rs = sunE?.p.retroSun;
    if (rs) {
      dirOf(rs.azimuthDeg, rs.elevationDeg - 10 * (1 - Math.min(1, neon * 1.25)), U.uRetroSunDir.value);
      U.uOvSizes.value.x = Math.max(0.2, rs.radiusDeg) * D2R;
      U.uOvSunTop.value.copy(hexColor(rs.top ?? '#ffe84a'));
      U.uOvSunBottom.value.copy(hexColor(rs.bottom ?? '#ff2fd0'));
    }
    const pl = planetE?.p.planet;
    if (pl) {
      dirOf(pl.azimuthDeg, pl.elevationDeg, U.uPlanetDir.value);
      U.uOvSizes.value.y = Math.max(0.2, pl.radiusDeg) * D2R;
      // lit from the retro sun when there is one (a glowing crescent from below), else from the key light
      if (rs) U.uPlanetLight.value.copy(U.uRetroSunDir.value);
      else {
        const L = planetE?.p.light;
        dirOf(L?.azimuthDeg ?? 180, L?.elevationDeg ?? 40, U.uPlanetLight.value);
      }
    }
    U.uOvTint.value.copy(p.horizon);
    U.uOvTint2.value.copy(_c2).multiplyScalar(0.35 + 0.65 * clamp01(p.night));
  }

  /** Rain colour: B23's glowing district rain in the neon realm. */
  tintRain(c: THREE.Color): void {
    if (!this.districtOn) return;
    let w = 0;
    for (const e of this.entries) if ((e.p.districtTint ?? 0) > 0) w += e.S;
    if (w <= 0.001) return;
    c.lerp(_c.copy(this.district).multiplyScalar(2.2), Math.min(1, w));
  }

  // ── env-map refresh ──
  /** A refresh is due: a weight moved by refreshDelta, a crossfade settled, or the district tint changed. */
  refreshWanted(): boolean {
    const d = CONFIG.env.skyOverride.refreshDelta;
    let moved = 0;
    for (const e of this.entries) moved = Math.max(moved, Math.abs(e.S - e.keyS));
    if (moved > d) return true;
    const settled = this.wasMoving && !this.moving;
    this.wasMoving = this.moving || (this.wasMoving && moved > 0.004);
    if (settled && moved > 0.004) return true;
    if (this.districtOn) {
      const k = this.districtKey;
      if (Math.abs(k.r - this.district.r) + Math.abs(k.g - this.district.g) + Math.abs(k.b - this.district.b) > 0.2) return true;
    }
    return false;
  }

  markRefreshed(): void {
    for (const e of this.entries) e.keyS = e.S;
    this.districtKey.copy(this.district);
    this.wasMoving = this.moving;
  }

  /** Short status for commands / gca.json. */
  weightsRounded(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const e of this.entries) if (e.S > 0.005) out[e.id] = Math.round(e.S * 100) / 100;
    return out;
  }

  /** Biome / force / event parts of a preset (debug). */
  parts(id: string): { biome: number; force: number; event: number; total: number } | null {
    const e = this.byId.get(id);
    return e ? { biome: +e.B.toFixed(3), force: +e.F.toFixed(3), event: +e.E.toFixed(3), total: +e.S.toFixed(3) } : null;
  }
}

function bound(x: number, lo: number | undefined, hi: number | undefined): number {
  if (lo !== undefined && x < lo) x = lo;
  if (hi !== undefined && x > hi) x = hi;
  return x;
}

/** Exponential approach with a snap at the end (exact 0 / 1 weights, acceptance "neon = 1", "stormEffective = 1"). */
function approach(x: number, target: number, k: number): number {
  const y = x + (target - x) * k;
  return Math.abs(target - y) < 1.5e-3 ? target : y;
}
