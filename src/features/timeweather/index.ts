/**
 * G10 · Time & weather control (feature `timeweather`, T2). The god menu's Time & Weather page: scrub the clock (any
 * hour, live over whatever you look at), lock it, timelapse it (×120 = a day in 12 s), pick any weather — the new
 * blizzard (snow everywhere in a 22 m/s gale, 60 m), thick fog (35 m) and hail (bouncing ice that cracks your glass
 * and shatters shop windows) besides the old kinds and the sandstorm — and any sky mood (every W07 preset: neon,
 * storm, volcanic, aurora, G10's blood-red sky, the eclipse). "Auto" hands everything back.
 *  - Eclipse sweep: `mood eclipse` plays a 6 s event: the moon's shadow races over the land at 2 km/s (a dark disc in
 *    every patched surface shader, src/world/env/wet.ts uEclipse), people look up, the sky goes to the eclipse preset
 *    (90 s), a blinding diamond-ring flash ends it.
 *  - Hail: a `hail` event every 0.5 s while it hails hard; your car's glass cracks after 20 s and shatters after 60 s,
 *    roof dents, shop windows burst around you.
 *  - The round sun / moon dial (Dial.ts, a G01 card widget): drag = the clock follows, tap = the sun glides there in
 *    ~3 s (`sweepTo`, real time, eased: the whole scene turns gold instead of a jump cut).
 * Commands: time HH:MM [sweep [s]] [lock] | lock | unlock, timespeed <x>, weather <kind|auto>, mood <preset|none>, eclipse.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext, WeatherKind } from '../../game/contracts';
import { WEATHER_KINDS } from '../../game/contracts';
import { defineFeatureConfig, registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem } from '../../game/registry';
import { ECLIPSE_UNIFORMS } from '../../world/env/wet';
import { skyPresetIds } from '../../world/env/skyOverride';
import '../../world/env/api';
import { registerGodWidget } from '../god/widgets';
import { mountDial } from './Dial';
import { ensureEclipsePreset, moodId, moodLabel } from './presets';

const NAME = 'timeweather';

const CFG = defineFeatureConfig(NAME, {
  /** Blend of a manual weather pick (s) and of a mood (s, ≈ 3 τ). */
  weatherBlend: 3,
  moodBlend: 2,
  /** A dial tap / `time … sweep` glides the sun over this many seconds (real time). */
  sweepS: 3,
  eclipse: { speed: 2000, startR: 8000, centreDist: 14000, sweepS: 6, holdS: 90, flash: true },
  hail: { crack: 20, shatter: 60, windowsPerS: 1.5, dentEvery: 1.2, minIntensity: 0.5 },
});

declare module '../../core/events' {
  interface GameEvents {
    /** G10: it hails hard (every 0.5 s while intensity ≥ 0.5): glass owners crack their windows. */
    hail: { intensity: number };
    /** G10: the eclipse sweep started / its shadow front passed you / ended (diamond ring). */
    'timeweather.eclipse': { phase: 'start' | 'front' | 'ring' };
  }
}

/** Typed words → weather kinds. */
const WEATHER_WORDS: Record<string, WeatherKind | 'auto'> = {
  auto: 'auto', clear: 'clear', sunny: 'clear', sun: 'clear', clouds: 'fewClouds', fewclouds: 'fewClouds', cloudy: 'cloudy', overcast: 'overcast',
  drizzle: 'lightRain', lightrain: 'lightRain', rain: 'heavyRain', heavyrain: 'heavyRain', storm: 'storm', thunder: 'storm', fog: 'fog', foggy: 'fog',
  snow: 'snow', sandstorm: 'sandstorm', dust: 'sandstorm', duststorm: 'sandstorm', blizzard: 'blizzard', whiteout: 'blizzard',
  thickfog: 'thickFog', thick: 'thickFog', peasoup: 'thickFog', hail: 'hail', hailstorm: 'hail',
};
const WEATHER_LABEL: Record<WeatherKind, string> = {
  clear: '☀️ Clear', fewClouds: '🌤️ Few clouds', cloudy: '⛅ Cloudy', overcast: '☁️ Overcast', lightRain: '🌦️ Drizzle', heavyRain: '🌧️ Rain',
  storm: '⛈️ Storm', fog: '🌫️ Fog', snow: '🌨️ Snow', sandstorm: '🏜️ Sandstorm', blizzard: '❄️ Blizzard', thickFog: '🌁 Thick fog', hail: '🧊 Hail',
};
const WEATHER_WORD: Record<WeatherKind, string> = {
  clear: 'clear', fewClouds: 'clouds', cloudy: 'cloudy', overcast: 'overcast', lightRain: 'drizzle', heavyRain: 'rain', storm: 'storm', fog: 'fog',
  snow: 'snow', sandstorm: 'sandstorm', blizzard: 'blizzard', thickFog: 'thickfog', hail: 'hail',
};
const SPEEDS = [0.5, 1, 2, 5, 10, 30, 60, 120];

const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
const WORLD_Q = groups(G.ALL, G.WORLD);

function fmt(h: number): string {
  const hh = Math.floor(((h % 24) + 24) % 24);
  const mm = Math.floor((((h % 24) + 24) % 24 - hh) * 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function parseHours(w: string | undefined): number {
  if (!w) return NaN;
  const named: Record<string, number> = { noon: 12, midday: 12, midnight: 0, dawn: 6.2, sunrise: 6.2, sunset: 19.3, dusk: 19.6, golden: 18.4, day: 12, night: 23, morning: 8.5, evening: 20.5 };
  if (named[w] !== undefined) return named[w];
  const m = /^(\d{1,2})(?::(\d{2}))?(am|pm)?$/.exec(w);
  if (!m) return NaN;
  let h = Number(m[1]) % 24;
  if (m[3] === 'pm' && h < 12) h += 12;
  if (m[3] === 'am' && h === 12) h = 0;
  return h + (m[2] ? Number(m[2]) / 60 : 0);
}

class TimeWeather implements FeatureSystem {
  readonly name = NAME;
  /** Eclipse sweep: t (s, -1 = idle), ABSOLUTE centre, the force it replaced. */
  private ecT = -1;
  private ecX = 0;
  private ecZ = 0;
  private ecPrevForce = 'auto';
  private ecHold = -1;
  private ecFront = false;
  private ecRing = false;
  private flashEl: HTMLDivElement | null = null;
  eclipses = 0;
  // hail
  private hailT = 0;
  private hailCar = 0;
  private hailWin = 0;
  private hailDent = 0;
  hailWindows = 0;
  glass = 0;
  private offs: (() => void)[] = [];
  // time glide (sweepTo): from / to hours (to may be < 0 or > 24: the shortest arc), t (s, -1 = idle), duration
  private swFrom = 0;
  private swTo = 0;
  private swT = -1;
  private swDur = 3;

  constructor(private ctx: GameContext) {}

  init(): void {
    ensureEclipsePreset();
    this.offs.push(
      this.ctx.events.on('carReset', () => {
        this.hailCar = 0;
        this.glass = 0;
      }),
    );
  }

  // ─────────────────────────────── time ───────────────────────────────

  get hours(): number {
    return this.ctx.env.clockHours ?? 12;
  }
  get locked(): boolean {
    return !!this.ctx.settings.values.timeLocked;
  }
  /** Clock speed (× the default 24-minute day). */
  get speed(): number {
    return 24 / Math.max(0.2, this.ctx.settings.values.dayLengthMin ?? 24);
  }

  setTime(h: number): void {
    this.swT = -1; // a direct set (dial drag, command) ends a glide
    this.ctx.env.setTime?.(h);
  }
  /** Glide the clock to `h` along the shortest arc over `seconds` (real time, eased in and out). */
  sweepTo(h: number, seconds = CFG.sweepS): void {
    const from = this.hours;
    let d = ((((h - from) % 24) + 24) % 24);
    if (d > 12) d -= 24;
    if (Math.abs(d) < 1e-3) return;
    this.swFrom = from;
    this.swTo = from + d;
    this.swDur = Math.max(0.1, seconds);
    this.swT = 0;
  }
  get sweeping(): boolean {
    return this.swT >= 0;
  }
  private updateSweep(realDt: number): void {
    if (this.swT < 0) return;
    this.swT += realDt;
    const k = Math.min(1, this.swT / this.swDur);
    const e = k * k * (3 - 2 * k);
    this.ctx.env.setTime?.((((this.swFrom + (this.swTo - this.swFrom) * e) % 24) + 24) % 24);
    if (k >= 1) this.swT = -1;
  }
  lock(on: boolean): void {
    this.ctx.settings.set({ timeLocked: on });
  }
  setSpeed(x: number): void {
    const v = Math.max(1 / 5, Math.min(120, x));
    this.ctx.settings.set({ dayLengthMin: Math.max(0.2, Math.min(120, 24 / v)), timeLocked: false });
  }

  // ─────────────────────────────── weather / mood ───────────────────────────────

  get weather(): WeatherKind | 'auto' {
    return (this.ctx.settings.values.weather as WeatherKind | 'auto') ?? 'auto';
  }
  setWeather(k: WeatherKind | 'auto'): void {
    CONFIG.env.weather.lockedTransition = CFG.weatherBlend;
    this.ctx.settings.set({ weather: k });
  }
  get mood(): string {
    const f = String(CONFIG.env.skyOverride.force ?? 'auto');
    return f === 'auto' || f === 'off' ? '' : f;
  }
  setMood(id: string): void {
    CONFIG.env.skyOverride.tau = Math.max(0.1, CFG.moodBlend / 3);
    if (id === 'eclipse') {
      this.startEclipse();
      return;
    }
    if (this.ecT >= 0 || this.ecHold > 0) this.stopEclipse(false);
    CONFIG.env.skyOverride.force = id || 'auto';
  }
  /** Hand everything back: auto weather, biome skies, the clock running at the normal speed. */
  auto(): void {
    this.stopEclipse(false);
    this.setWeather('auto');
    CONFIG.env.skyOverride.force = 'auto';
    this.ctx.settings.set({ timeLocked: false, dayLengthMin: 24 });
  }

  // ─────────────────────────────── eclipse sweep ───────────────────────────────

  startEclipse(): void {
    const ctx = this.ctx;
    const E = CFG.eclipse;
    const cam = ctx.engine.camera;
    const o = ctx.origin.offset;
    // the shadow comes from where the camera looks (so the front races toward you on screen)
    cam.getWorldDirection(_d);
    _d.y = 0;
    if (_d.lengthSq() < 1e-4) _d.set(0, 0, -1);
    _d.normalize();
    this.ecX = cam.position.x + o.x + _d.x * E.centreDist;
    this.ecZ = cam.position.z + o.z + _d.z * E.centreDist;
    if (this.ecT < 0 && this.ecHold <= 0) this.ecPrevForce = String(CONFIG.env.skyOverride.force ?? 'auto');
    if (this.ecPrevForce === 'eclipse') this.ecPrevForce = 'auto';
    this.ecT = 0;
    this.ecHold = -1;
    this.ecFront = false;
    this.ecRing = false;
    this.eclipses++;
    ctx.ui.setCinematic(NAME, true);
    ctx.events.emit('toast', { text: '🌑 Eclipse: the moon\'s shadow is coming', ms: 2400 });
    ctx.events.emit('timeweather.eclipse', { phase: 'start' });
  }

  stopEclipse(restore: boolean): void {
    if (this.ecT >= 0) this.ctx.ui.setCinematic(NAME, false);
    this.ecT = -1;
    this.ecHold = -1;
    ECLIPSE_UNIFORMS.uEclipse.value.w = 0;
    if (restore && CONFIG.env.skyOverride.force === 'eclipse') CONFIG.env.skyOverride.force = this.ecPrevForce || 'auto';
  }

  private updateEclipse(realDt: number): void {
    const u = ECLIPSE_UNIFORMS.uEclipse.value;
    if (this.ecHold > 0) {
      this.ecHold -= realDt;
      if (this.ecHold <= 0) this.stopEclipse(true);
    }
    if (this.ecT < 0) {
      u.w = 0;
      return;
    }
    const ctx = this.ctx;
    const E = CFG.eclipse;
    this.ecT += realDt;
    const t = this.ecT;
    const o = ctx.origin.offset;
    const R = E.startR + E.speed * t;
    u.set(this.ecX - o.x, this.ecZ - o.z, R, ctx.quality.level === 'low' ? 0 : Math.min(1, t / 0.6) * (1 - THREE.MathUtils.smoothstep(t, E.sweepS, E.sweepS + 3)));
    const cam = ctx.engine.camera.position;
    const dCam = len2(cam.x + o.x - this.ecX, cam.z + o.z - this.ecZ);
    if (!this.ecFront && R >= dCam) {
      // the front passes over you: the sky goes dark, streetlights come on (the preset's night), heads turn up
      this.ecFront = true;
      CONFIG.env.skyOverride.tau = 0.6;
      CONFIG.env.skyOverride.force = 'eclipse';
      ctx.npcs.hear?.(cam, 400);
      // a low murmur of the crowd looking up (no screams: awe, not panic)
      _p.copy(cam);
      ctx.events.emit('npcStartled', { position: _p, count: 14, scream: false, level: 0.3 });
      ctx.events.emit('timeweather.eclipse', { phase: 'front' });
      ctx.events.emit('vibrate', { pattern: [30, 60, 30] });
    }
    if (!this.ecRing && t >= E.sweepS) {
      this.ecRing = true;
      this.diamondRing();
      ctx.ui.setCinematic(NAME, false);
    }
    if (t >= E.sweepS + 3) {
      this.ecT = -1;
      u.w = 0;
      this.ecHold = E.holdS;
    }
  }

  /** The blinding diamond-ring flash at the end of totality. */
  private diamondRing(): void {
    const ctx = this.ctx;
    ctx.events.emit('timeweather.eclipse', { phase: 'ring' });
    if (!CFG.eclipse.flash) return;
    const cam = ctx.engine.camera;
    _p.copy(cam.position).addScaledVector(cam.getWorldDirection(_d), 60);
    ctx.fx.flash?.(_p.x, _p.y, _p.z, 6, 1.2, 600);
    if (typeof document === 'undefined') return;
    let el = this.flashEl;
    if (!el) {
      el = document.createElement('div');
      el.className = 'keep';
      el.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:40;opacity:0;background:radial-gradient(circle at 50% 38%, #ffffff 0%, rgba(255,248,230,0.85) 18%, rgba(255,240,210,0.25) 45%, rgba(255,240,210,0) 70%);transition:opacity 1.4s ease-out';
      document.body.appendChild(el);
      this.flashEl = el;
    }
    el.style.transition = 'none';
    el.style.opacity = '1';
    void el.offsetWidth;
    el.style.transition = 'opacity 1.4s ease-out';
    el.style.opacity = '0';
  }

  // ─────────────────────────────── hail ───────────────────────────────

  private updateHail(dt: number): void {
    const ctx = this.ctx;
    const ws = ctx.env.weather;
    if (!ws) return;
    const I = (ws.hail ?? 0) * Math.min(1, (ws.rain + ws.snow) / 0.45);
    if (I < CFG.hail.minIntensity) {
      this.hailT = 0;
      return;
    }
    this.hailT += dt;
    if (this.hailT >= 0.5) {
      this.hailT -= 0.5;
      ctx.events.emit('hail', { intensity: I });
    }
    // your car: dents on the roof, cracked glass after 20 s, shattered after 60 s (not in a tunnel)
    const vis = ctx.vehicle.visual;
    const st = ctx.vehicle.state;
    if (ctx.game.mode === 'car' && vis && !st.exploded && !(ctx.highways?.inTunnel?.(st.position) ?? false)) {
      this.hailCar += dt * I;
      const lvl = this.hailCar >= CFG.hail.shatter ? 2 : this.hailCar >= CFG.hail.crack ? 1 : 0;
      if (lvl > this.glass) {
        this.glass = lvl;
        vis.setGlassDamage(lvl as 1 | 2);
        ctx.events.emit('toast', { text: lvl === 2 ? '🧊 The hail smashed your windows' : '🧊 Hail is cracking your windscreen', ms: 2000 });
        _p.copy(st.position);
        _p.y += 1.3;
        ctx.fx.glassShards(_p, lvl === 2 ? 28 : 10);
      }
      this.hailDent -= dt;
      if (this.hailDent <= 0) {
        this.hailDent = CFG.hail.dentEvery * (0.6 + Math.random() * 0.8);
        const d = vis.dims as unknown as { width?: number; length?: number; height?: number };
        _p.set((Math.random() - 0.5) * (d.width ?? 1.8) * 0.7, (d.height ?? 1.4) * 0.98, (Math.random() - 0.5) * (d.length ?? 4.2) * 0.5);
        _d.set(0, -1, 0);
        try {
          vis.dent(_p, _d, 0.04 + 0.04 * I);
        } catch {
          /* optional */
        }
      }
    }
    // shop windows around you burst (a ray toward a random facade within 80 m)
    this.hailWin += dt * CFG.hail.windowsPerS * I;
    if (this.hailWin >= 1) {
      this.hailWin -= 1;
      this.burstWindow();
    }
  }

  private burstWindow(): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera.position;
    const a = Math.random() * Math.PI * 2;
    _ray.origin.x = cam.x;
    _ray.origin.y = Math.max(cam.y - 6, (ctx.terrain?.heightAt(cam.x, cam.z) ?? cam.y - 10) + 3 + Math.random() * 6);
    _ray.origin.z = cam.z;
    _ray.dir.x = Math.cos(a);
    _ray.dir.y = 0;
    _ray.dir.z = Math.sin(a);
    const hit = ctx.physics.world.castRayAndGetNormal(_ray, 80, true, undefined, WORLD_Q);
    if (!hit || Math.abs(hit.normal.y) > 0.4) return;
    const tag = ctx.physics.tagOf(hit.collider.handle);
    if (!tag || tag.kind !== 'building') return;
    _p.set(_ray.origin.x + _ray.dir.x * hit.timeOfImpact, _ray.origin.y, _ray.origin.z + _ray.dir.z * hit.timeOfImpact);
    ctx.fx.glassShards(_p, 14);
    ctx.npcs.hear?.(_p, 35);
    this.hailWindows++;
  }

  // ─────────────────────────────── loop ───────────────────────────────

  update(dt: number): void {
    this.updateHail(dt);
  }

  uiUpdate(realDt: number): void {
    this.updateSweep(realDt);
    this.updateEclipse(realDt);
  }

  status(): Record<string, unknown> {
    return {
      hours: Math.round(this.hours * 100) / 100,
      time: fmt(this.hours),
      sweeping: this.sweeping,
      locked: this.locked,
      speed: Math.round(this.speed * 100) / 100,
      weather: this.weather,
      now: this.ctx.env.weather?.kind ?? null,
      mood: this.mood || 'none',
      eclipse: this.ecT >= 0 ? `sweep ${this.ecT.toFixed(1)} s` : this.ecHold > 0 ? `totality ${Math.round(this.ecHold)} s` : null,
      hailWindows: this.hailWindows,
      glass: this.glass,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.stopEclipse(true);
    this.flashEl?.remove();
    this.flashEl = null;
  }
}

let sys: TimeWeather | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['G10'],
  slot: 'fx',
  create: (ctx) => {
    gctx = ctx;
    return (sys = new TimeWeather(ctx));
  },
});

// ─────────────────────────────── commands ───────────────────────────────

function timeCmd(args: string[], _raw: string, ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: timeweather is off';
  const a = args[0];
  if (!a || a === 'status') return `time ${fmt(S.hours)}${S.locked ? ' (locked)' : ''} · ×${Math.round(S.speed * 100) / 100}`;
  if (a === 'lock' || a === 'freeze' || a === 'stop') {
    S.lock(true);
    return `time locked at ${fmt(S.hours)}`;
  }
  if (a === 'unlock' || a === 'run' || a === 'go') {
    S.lock(false);
    return `time running (×${Math.round(S.speed * 100) / 100})`;
  }
  if (a === 'toggle') {
    S.lock(!S.locked);
    return S.locked ? `time locked at ${fmt(S.hours)}` : 'time running';
  }
  const h = parseHours(a);
  if (!Number.isFinite(h) || !ctx.env.setTime) return 'error: time HH | HH:MM | noon | sunset [sweep [s]] [lock] | lock | unlock';
  const rest = args.slice(1).map((x) => x.toLowerCase());
  const lock = rest.includes('lock');
  const si = rest.findIndex((x) => x === 'sweep' || x === 'glide');
  if (si >= 0) {
    const sec = parseFloat(rest[si + 1] ?? '');
    const s = Number.isFinite(sec) && sec > 0 ? Math.min(60, sec) : CFG.sweepS;
    S.sweepTo(h, s);
    if (lock) S.lock(true);
    return `time gliding to ${fmt(h)} over ${s} s${lock ? ' (locked)' : ''}`;
  }
  S.setTime(h);
  if (lock) S.lock(true);
  return `time ${fmt(h)}${lock ? ' (locked)' : ''}`;
}

registerAgentCommand('time', timeCmd, 'time HH | HH:MM | 7pm | noon | sunset | golden [sweep [s]] [lock] · set the clock (the sky sweeps over whatever you look at); sweep = the sun glides there in 3 s (or s) · time lock | unlock | toggle · time (status)', { feature: NAME, override: true });

registerAgentCommand(
  'timespeed',
  (args) => {
    const S = sys;
    if (!S) return 'error: timeweather is off';
    const a = args[0];
    if (!a) return `time ×${Math.round(S.speed * 100) / 100} (a day in ${(24 / S.speed).toFixed(1)} min)`;
    const x = parseFloat(a.replace(/^x/, ''));
    if (!Number.isFinite(x)) return 'error: timespeed <x> (1 = normal, 120 = a day in 12 s, 0 = freeze)';
    if (x <= 0) {
      S.lock(true);
      return `time frozen at ${fmt(S.hours)}`;
    }
    S.setSpeed(x);
    return `time ×${Math.round(S.speed * 100) / 100}: a day in ${(24 * 60 / S.speed).toFixed(0)} s`;
  },
  'timespeed <x> · clock speed: 1 = normal (a 24-min day), 120 = timelapse (a day in 12 s), 0 = freeze · timespeed (status)',
  { feature: NAME, aliases: ['timelapse'] },
);

function weatherCmd(args: string[], _raw: string, ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: timeweather is off';
  const w = (args[0] ?? '').toLowerCase();
  if (!w) return `weather ${S.weather}${S.weather === 'auto' ? ` (now ${ctx.env.weather?.kind ?? '?'})` : ''}`;
  const k = WEATHER_WORDS[w];
  if (!k) return `error: weather ${Object.keys(WEATHER_WORDS).join('|')}`;
  if (k === 'auto') {
    S.auto();
    return 'weather auto: the world picks again, sky moods cleared, the clock runs';
  }
  S.setWeather(k);
  return `weather ${k} (blends in ~${CFG.weatherBlend} s)`;
}

registerAgentCommand('weather', weatherCmd, 'weather clear|clouds|cloudy|overcast|drizzle|rain|storm|fog|snow|sandstorm|blizzard|thickfog|hail|auto · any weather anywhere (blends in ~3 s); auto hands control back and clears sky moods', { feature: NAME, override: true });

registerAgentCommand(
  'mood',
  (args) => {
    const S = sys;
    if (!S) return 'error: timeweather is off';
    const w = args[0];
    if (!w) return `mood ${S.mood || 'none'} · moods: ${skyPresetIds().join(', ')}`;
    const id = moodId(w);
    if (!id && !['none', 'auto', 'off', 'clear'].includes(w)) return `error: mood <${skyPresetIds().join('|')}|none> (blood = bloodRed)`;
    S.setMood(id);
    return id ? (id === 'eclipse' ? 'eclipse: the moon\'s shadow sweeps over you in 3 s, totality for 90 s' : `mood ${moodLabel(id)} (anywhere, blends ~${CFG.moodBlend} s; mood none / weather auto releases it)`) : 'mood none (biome skies back)';
  },
  'mood blood|aurora|eclipse|neon|storm|volcanic|none (any registered W07 sky preset) · overrides the biome sky anywhere; eclipse plays the 6 s shadow sweep + diamond ring',
  { feature: NAME },
);

registerAgentCommand(
  'eclipse',
  (args, _raw, ctx) => {
    // T7 hook (F16): eclipse solar|lunar [seconds] | stop → the F16 sky timeline (moon disc, corona, diamond ring)
    if (args[0] && /^(solar|lunar|stop|off|end|\d)/.test(args[0]) && ctx.commands.has('skyeclipse')) return ctx.commands.exec(`skyeclipse ${args.join(' ')}`);
    if (!sys) return 'error: timeweather is off';
    sys.setMood('eclipse');
    return 'eclipse: the moon\'s shadow races over the land at 2 km/s (front reaches you in ~3 s), totality 90 s, diamond ring';
  },
  'eclipse · the eclipse sweep now (= mood eclipse) · eclipse solar|lunar [seconds] | stop = the F16 sky eclipse (skyeclipse)',
  { feature: NAME },
);

registerAgentState(NAME, () => sys?.status() ?? {});

registerBookmarkPart(NAME, () => {
  const S = sys;
  if (!S) return '';
  const out: string[] = [];
  if (S.locked) out.push('time lock');
  if (Math.abs(S.speed - 1) > 0.01) out.push(`timespeed ${Math.round(S.speed * 100) / 100}`);
  const w = S.weather;
  if (w === 'blizzard' || w === 'thickFog' || w === 'hail') out.push(`weather ${WEATHER_WORD[w]}`);
  if (S.mood && S.mood !== 'eclipse') out.push(`mood ${S.mood}`);
  return out.join('; ');
});

// ─────────────────────────────── God → Time & Weather ───────────────────────────────

const SECTION = 'Time & Weather';
registerGodWidget('timeweather.clock', (range, item) =>
  mountDial(range, item, {
    sweepTo: (h, s) => sys?.sweepTo(h, s),
    speed: () => sys?.speed ?? 1,
    locked: () => sys?.locked ?? false,
  }),
);
registerGodItem({
  id: 'timeweather.clock', tab: 'time', section: SECTION, label: 'Time of day (drag the sun: the sky sweeps live)', icon: '🕰️', feature: NAME, kind: 'slider',
  min: 0, max: 24, step: 0.05,
  get: () => sys?.hours ?? 12,
  set: (v) => sys?.setTime(Number(v)),
  command: 'time HH:MM',
});
registerGodItem({
  id: 'timeweather.lock', tab: 'time', section: SECTION, label: 'Lock time', icon: '🔒', feature: NAME, kind: 'toggle',
  get: () => sys?.locked ?? false,
  set: (v) => sys?.lock(!!v),
  command: 'time lock · time unlock',
});
registerGodItem({
  id: 'timeweather.speed', tab: 'time', section: SECTION, label: 'Clock speed', icon: '⏩', feature: NAME, kind: 'choice',
  options: SPEEDS.map((x) => ({ value: String(x), label: x === 1 ? '×1 (24-min day)' : x === 120 ? '×120 timelapse (a day in 12 s)' : `×${x}` })),
  get: () => {
    const s = sys?.speed ?? 1;
    let best = 1;
    for (const x of SPEEDS) if (Math.abs(Math.log(x / s)) < Math.abs(Math.log(best / s))) best = x;
    return String(best);
  },
  set: (v) => sys?.setSpeed(Number(v)),
  command: 'timespeed <x>',
});
registerGodItem({
  id: 'timeweather.weather', tab: 'time', section: SECTION, label: 'Weather', icon: '⛅', feature: NAME, kind: 'choice',
  options: [{ value: 'auto', label: '🌍 Auto' }, ...WEATHER_KINDS.map((k) => ({ value: k, label: WEATHER_LABEL[k] ?? k }))],
  get: () => sys?.weather ?? 'auto',
  set: (v) => {
    const k = String(v);
    if (k === 'auto') sys?.setWeather('auto');
    else if ((WEATHER_KINDS as readonly string[]).includes(k)) sys?.setWeather(k as WeatherKind);
  },
  command: 'weather <kind|auto>',
});
registerGodItem({
  id: 'timeweather.mood', tab: 'time', section: SECTION, label: 'Sky mood', icon: '🎨', feature: NAME, kind: 'choice',
  get options() {
    return [{ value: 'none', label: '🌍 None (biome skies)' }, ...skyPresetIds().map((id) => ({ value: id, label: moodLabel(id) }))];
  },
  get: () => sys?.mood || 'none',
  set: (v) => sys?.setMood(String(v) === 'none' ? '' : String(v)),
  command: 'mood <preset|none>',
});
registerGodItem({
  id: 'timeweather.eclipse', tab: 'time', section: SECTION, label: 'Eclipse sweep', icon: '🌑', feature: NAME, kind: 'button',
  onPress: () => sys?.setMood('eclipse'),
  command: 'mood eclipse',
});
registerGodItem({
  id: 'timeweather.golden', tab: 'time', section: SECTION, label: 'Golden sweep (14:00 → sunset timelapse)', icon: '🌇', feature: NAME, kind: 'button',
  onPress: () => void gctx?.commands.run('time 14:00; timespeed 120; wait 2.5; timespeed 1; time lock'),
  command: 'time 14:00; timespeed 120; wait 2.5; timespeed 1; time lock',
});
registerGodItem({
  id: 'timeweather.auto', tab: 'time', section: SECTION, label: 'Auto (hand time, weather and sky back)', icon: '🌍', feature: NAME, kind: 'button',
  onPress: () => sys?.auto(),
  command: 'weather auto',
});

registerCodex({
  id: 'G10',
  title: 'Time & weather control',
  pitch: 'Scrub the sun, freeze time, summon any sky.',
  category: 'God tools',
  feature: NAME,
  controls: {
    pc: 'Tab → Time & Weather: drag the sun around the dial (tap the ring or a chip: the sun glides there in 3 s; wheel = ±15 min), Lock time, Clock speed (×1 … ×120), Weather (blizzard, thick fog, hail, sandstorm…), Sky mood (blood-red, aurora, eclipse, neon…), Auto to hand it back. No new keys.',
    pad: 'GOD → Time & Weather: left stick ← / → turns the dial (15 min a step), the chips under it glide the sun, FIRE / A picks tiles.',
    phone: '☰ GOD → Time & Weather: drag the sun around the dial with one finger, tap a chip (Dawn · Noon · Golden · Sunset · Midnight) to glide there, tap the tiles. No HUD buttons.',
  },
  tryIt: 'time 14:00; time lock; time sunset sweep 3; wait 4; mood blood; weather hail; cam orbit',
});

