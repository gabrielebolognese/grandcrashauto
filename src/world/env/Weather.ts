import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { WeatherKind, WeatherState } from '../../game/contracts';

/**
 * Weather state machine (SPEC-PART3 §6): clear → fewClouds → cloudy → overcast → rain → storm, fog, snow.
 * Auto mode picks weighted random successors (plausible neighbours only) with 1–3 min transitions; a locked
 * setting jumps there quickly and stays. Derives wetness, snow cover, grip, wind with gusts.
 */

interface Params {
  cover: number;
  rain: number;
  storm: number;
  fog: number;
  wind: number;
  clouds: number;
  snowAll: number;
  /** G10 · blowing dust 0..1 (sandstorm) */
  dust: number;
  /** G10 (T2) · share of the rain that is hail, thick air 0..1 + its visibility (m), grip ceiling. */
  hail: number;
  thick: number;
  thickVis: number;
  gripMax: number;
}

const NEXT: Record<WeatherKind, WeatherKind[]> = {
  clear: ['fewClouds', 'cloudy', 'fog', 'sandstorm'],
  fewClouds: ['clear', 'cloudy', 'fog', 'sandstorm'],
  cloudy: ['fewClouds', 'overcast', 'lightRain', 'clear'],
  overcast: ['cloudy', 'lightRain', 'heavyRain', 'snow', 'fog'],
  lightRain: ['overcast', 'heavyRain', 'cloudy'],
  heavyRain: ['lightRain', 'storm', 'overcast'],
  storm: ['heavyRain', 'lightRain'],
  fog: ['clear', 'fewClouds', 'cloudy'],
  snow: ['overcast', 'cloudy', 'blizzard'],
  // G10 (B05-b): only biomes whose odds list it (desert) ever roll it (global weight 0)
  sandstorm: ['clear', 'fewClouds', 'cloudy'],
  // G10 (T2): likewise weight 0 unless a biome lists them (tundra blizzards, …)
  blizzard: ['snow', 'overcast'],
  thickFog: ['fog', 'cloudy'],
  hail: ['heavyRain', 'storm', 'overcast'],
};

/** B06-b: the storm ladder (afternoon build-up climbs it, the clearing walks back down). */
const LADDER: WeatherKind[] = ['clear', 'fewClouds', 'cloudy', 'overcast', 'lightRain', 'heavyRain', 'storm'];
function rank(k: WeatherKind): number {
  const i = LADDER.indexOf(k);
  if (i >= 0) return i;
  return k === 'fog' || k === 'thickFog' || k === 'sandstorm' ? 1 : k === 'hail' ? 5 : 3;
}

/** B06-b: a biome's daily storm cycle (BiomeDef.stormHours): build-up from `build` h, storm `peak`…`clear` h, rain-out. */
export interface DiurnalStorm {
  build: number;
  peak: number;
  clear: number;
  /** Share of days it happens (0..1, rolled per game day). */
  chance: number;
}

function params(kind: WeatherKind, out: Params): Params {
  const k = (CONFIG.env.weather.kinds as unknown as Record<string, Partial<Params>>)[kind] ?? {};
  out.cover = k.cover ?? 0;
  out.rain = k.rain ?? 0;
  out.storm = k.storm ?? 0;
  out.fog = k.fog ?? 0;
  out.wind = k.wind ?? 3;
  out.clouds = k.clouds ?? 0.5;
  out.snowAll = k.snowAll ?? 0;
  out.dust = k.dust ?? 0;
  out.hail = k.hail ?? 0;
  out.thick = k.thick ?? 0;
  out.thickVis = k.thickVis ?? 80;
  out.gripMax = k.gripMax ?? 1;
  return out;
}

function blank(): Params {
  return { cover: 0, rain: 0, storm: 0, fog: 0, wind: 3, clouds: 0.5, snowAll: 0, dust: 0, hail: 0, thick: 0, thickVis: 80, gripMax: 1 };
}

/** G07/G10: the whole weather sim at one moment (Earth's weather waits there while you are in a flat world). */
export interface WeatherSnapshot {
  kind: WeatherKind;
  cur: Params;
  from: Params;
  to: Params;
  t: number;
  dur: number;
  remaining: number;
  wetness: number;
  snowCover: number;
}

export class Weather {
  readonly state: WeatherState = {
    kind: 'fewClouds', transition: 1, cloudCover: 0.2, rain: 0, snow: 0, fog: 0, wetness: 0, storm: 0,
    grip: 1, visibility: 3000, windSpeed: 3, gust: 0, dust: 0,
  };
  /** Current blended parameters (read by the environment). */
  readonly cur: Params = blank();
  readonly wind = new THREE.Vector3(2, 0, 1);
  snowCover = 0;
  snowLine = 600;
  /** Fraction of the cumulus field shown. */
  get clouds(): number {
    return this.cur.clouds;
  }

  private from: Params = blank();
  private to: Params = blank();
  private t = 1;
  private dur = 1;
  private remaining = 300;
  private time = Math.random() * 1000;
  private windAngle = 1.2;
  onChange: ((kind: WeatherKind) => void) | null = null;
  /** W03: the camera biome's odds per weather kind (null = the global CONFIG.env.weather.weights). */
  odds: Record<string, number> | null = null;
  /** B06-b: the camera biome's afternoon storm cycle (null = none) + the clock (set by the environment each frame). */
  diurnal: DiurnalStorm | null = null;
  hours = 12;
  day = 0;
  /** Real seconds per game hour. */
  hourSec = 60;
  /** B06-b: 0 = none, 1 = build-up, 2 = storm, 3 = clearing (auto weather only). */
  phase = 0;

  constructor(initial: WeatherKind) {
    this.state.kind = initial;
    params(initial, this.to);
    Object.assign(this.from, this.to);
    Object.assign(this.cur, this.to);
    this.remaining = this.randomDuration();
  }

  /** Go to `kind` over `seconds` (0 = instantly). */
  set(kind: WeatherKind, seconds: number): void {
    Object.assign(this.from, this.cur);
    params(kind, this.to);
    this.t = seconds <= 0 ? 1 : 0;
    this.dur = Math.max(0.01, seconds);
    if (this.t >= 1) Object.assign(this.cur, this.to);
    const changed = kind !== this.state.kind;
    this.state.kind = kind;
    this.remaining = this.randomDuration() + seconds;
    if (changed) this.onChange?.(kind);
  }

  /** G07/G10: copy the whole sim (rare: entering a flat world). */
  snapshot(): WeatherSnapshot {
    return {
      kind: this.state.kind, cur: { ...this.cur }, from: { ...this.from }, to: { ...this.to }, t: this.t, dur: this.dur,
      remaining: this.remaining, wetness: this.state.wetness, snowCover: this.snowCover,
    };
  }

  /** G07/G10: put a snapshot back exactly (transition progress, wet roads, snow cover included). */
  restore(s: WeatherSnapshot): void {
    const changed = s.kind !== this.state.kind;
    this.state.kind = s.kind;
    Object.assign(this.cur, s.cur);
    Object.assign(this.from, s.from);
    Object.assign(this.to, s.to);
    this.t = s.t;
    this.dur = s.dur;
    this.remaining = s.remaining;
    this.state.wetness = s.wetness;
    this.snowCover = s.snowCover;
    if (changed) this.onChange?.(this.state.kind);
  }

  /**
   * G07/G10: jump to `kind` at once and settle the slow state with it (behind a fade: no rain carried into a dry
   * world, roads dry, no snow lying around unless the kind snows).
   */
  settle(kind: WeatherKind): void {
    this.set(kind, 0);
    const c = this.cur;
    if (c.rain < 0.08) this.state.wetness = 0;
    if (c.rain < 0.08 || c.snowAll < 0.5) this.snowCover = 0;
  }

  private randomDuration(): number {
    const w = CONFIG.env.weather;
    return w.durationMin + Math.random() * (w.durationMax - w.durationMin);
  }

  private pickNext(): WeatherKind {
    const options = NEXT[this.state.kind] ?? ['clear'];
    // W03: the camera biome's odds (kinds it does not list never come); none of the neighbours allowed → global odds
    const odds = this.odds;
    if (odds) {
      let total = 0;
      for (const o of options) total += Math.max(0, odds[o] ?? 0);
      if (total > 0) {
        let r = Math.random() * total;
        for (const o of options) {
          r -= Math.max(0, odds[o] ?? 0);
          if (r <= 0 && (odds[o] ?? 0) > 0) return o;
        }
      } else {
        // the biome never has any neighbour of today's weather: head for its most likely kind's neighbour chain
        let best: WeatherKind | null = null;
        for (const k of Object.keys(odds) as WeatherKind[]) if (NEXT[k] && (!best || odds[k] > odds[best])) best = k;
        if (best && options.includes(best)) return best;
      }
    }
    const weights = CONFIG.env.weather.weights as unknown as Record<string, number>;
    let total = 0;
    for (const o of options) total += weights[o] ?? 1;
    let r = Math.random() * total;
    for (const o of options) {
      r -= weights[o] ?? 1;
      if (r <= 0) return o;
    }
    return options[0];
  }

  /** B06-b: today's phase of the biome's storm cycle (0 none · 1 build · 2 storm · 3 clearing). */
  diurnalPhase(): number {
    const d = this.diurnal;
    if (!d) return 0;
    const r = Math.sin((this.day + 1) * 12.9898 + 78.233) * 43758.5453;
    if (r - Math.floor(r) > d.chance) return 0;
    const h = this.hours;
    if (h >= d.build && h < d.peak) return 1;
    if (h >= d.peak && h < d.clear) return 2;
    if (h >= d.clear && h < d.clear + 1.5) return 3;
    return 0;
  }

  /**
   * B06-b: the afternoon storm cycle in auto mode: thunderheads climb the cloud ladder one step at a time (cloudy at
   * `build`, a storm by ~80 % of the way to `peak`), the storm holds until `clear`, then rains itself out over 1.5 h.
   * Transitions scale with the clock speed; random changes wait while the cycle runs.
   */
  private diurnalStep(): number {
    const ph = this.diurnalPhase();
    const d = this.diurnal;
    if (!ph || !d) return ph;
    if (ph !== 3 && this.remaining < 20) this.remaining = 20;
    if (this.t < 1) return ph;
    const cur = rank(this.state.kind);
    const sec = Math.min(90, Math.max(6, this.hourSec * 0.35));
    if (ph === 1 || ph === 2) {
      const f = ph === 2 ? 1 : (this.hours - d.build) / Math.max(0.1, d.peak - d.build);
      const want = Math.min(6, 2 + Math.floor(f * 5));
      if (cur < want) this.set(LADDER[Math.min(want, cur + 2)], sec);
    } else {
      const f = (this.hours - d.clear) / 1.5;
      const want = Math.max(2, 6 - Math.ceil(f * 4));
      if (cur > want && cur <= 6) this.set(LADDER[cur - 1], sec);
    }
    return ph;
  }

  /**
   * @param locked null = auto, else the player's chosen weather
   * @param focusY altitude of the player (snow instead of rain above the snow line)
   */
  update(realDt: number, locked: WeatherKind | null, focusY: number): void {
    const cfg = CONFIG.env.weather;
    this.time += realDt;
    if (locked) {
      if (locked !== this.state.kind) this.set(locked, cfg.lockedTransition);
    } else {
      this.remaining -= realDt;
      this.phase = this.diurnalStep();
      if (this.remaining <= 0 && this.t >= 1) {
        this.set(this.pickNext(), cfg.transitionMin + Math.random() * (cfg.transitionMax - cfg.transitionMin));
      }
    }
    if (this.t < 1) {
      this.t = Math.min(1, this.t + realDt / this.dur);
      const s = this.t * this.t * (3 - 2 * this.t);
      const c = this.cur, a = this.from, b = this.to;
      c.cover = a.cover + (b.cover - a.cover) * s;
      // Rain lags the clouds a little (clouds build first, rain clears first).
      const sr = THREE.MathUtils.smoothstep(this.t, b.rain > a.rain ? 0.35 : 0, b.rain > a.rain ? 1 : 0.65);
      c.rain = a.rain + (b.rain - a.rain) * sr;
      c.storm = a.storm + (b.storm - a.storm) * sr;
      c.fog = a.fog + (b.fog - a.fog) * s;
      c.wind = a.wind + (b.wind - a.wind) * s;
      c.clouds = a.clouds + (b.clouds - a.clouds) * s;
      c.snowAll = a.snowAll + (b.snowAll - a.snowAll) * s;
      c.dust = a.dust + (b.dust - a.dust) * s;
      c.hail = a.hail + (b.hail - a.hail) * sr;
      c.thick = a.thick + (b.thick - a.thick) * s;
      c.thickVis = a.thickVis + (b.thickVis - a.thickVis) * s;
      c.gripMax = a.gripMax + (b.gripMax - a.gripMax) * s;
    } else {
      params(this.state.kind, this.cur); // live tuning
    }

    const c = this.cur;
    this.snowLine = THREE.MathUtils.lerp(cfg.snowLine, -80, c.snowAll);
    const snowFrac = Math.max(c.snowAll, THREE.MathUtils.smoothstep(focusY, this.snowLine - 40, this.snowLine + 40));
    const precip = c.rain;
    const st = this.state;
    st.transition = this.t;
    st.cloudCover = c.cover;
    st.rain = precip * (1 - snowFrac);
    st.snow = precip * snowFrac;
    st.fog = c.fog;
    st.storm = c.storm;
    st.dust = c.dust;
    st.hail = c.hail;
    st.thick = c.thick;
    st.thickVis = c.thickVis;

    // Wet roads fade in over ~1 min of rain and dry over minutes; snow piles up and melts slowly.
    if (st.rain > 0.08) st.wetness = Math.min(1, st.wetness + (realDt / cfg.wetIn) * (0.4 + st.rain));
    else st.wetness = Math.max(0, st.wetness - realDt / cfg.dryOut);
    if (st.snow > 0.08) this.snowCover = Math.min(1, this.snowCover + (realDt / cfg.snowIn) * (0.4 + st.snow));
    else this.snowCover = Math.max(0, this.snowCover - realDt / cfg.snowOut);

    const snowAtFocus = Math.max(st.snow, this.snowCover * Math.max(c.snowAll, focusY > this.snowLine ? 1 : 0));
    const rainGrip = 1 - 0.25 * st.wetness - 0.1 * st.storm * st.wetness;
    st.grip = Math.min(rainGrip, 1 - 0.55 * THREE.MathUtils.clamp(snowAtFocus, 0, 1), 1 - (1 - (cfg.dust?.grip ?? 0.8)) * c.dust, c.gripMax);

    // Wind: slowly veering direction, gusts from layered sines (storms gust hard).
    this.windAngle += realDt * 0.004 * Math.sin(this.time * 0.013);
    const t = this.time;
    const g = 0.5 + 0.5 * (Math.sin(t * 0.73) * 0.5 + Math.sin(t * 1.91 + 1.3) * 0.3 + Math.sin(t * 4.3 + 0.4) * 0.2);
    st.windSpeed = c.wind;
    st.gust = g * g * c.wind * (0.35 + 0.9 * c.storm);
    const speed = st.windSpeed + st.gust;
    this.wind.set(Math.sin(this.windAngle) * speed, 0, Math.cos(this.windAngle) * speed);
  }
}
