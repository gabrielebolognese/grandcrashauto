import { CONFIG, type QualityLevel } from '../config';
import type { EventBus } from './EventBus';
import type { GameEvents } from './events';
import type { SaveStore } from './Save';
import { isMobileDevice } from './Quality';

/** Player settings (spec §13). Persisted inside the SaveStore. Owner: core. */
export interface Settings {
  // graphics
  quality: QualityLevel;
  qualityUserSet: boolean; // false = auto-detected preset in use
  shadows: boolean;
  bloom: boolean;
  npcDensity: number; // multiplier 0..1.5 of the preset's npcCount
  renderScale: number; // 0.5..1 upper bound for the render scale
  dynamicResolution: boolean;
  timeOfDay: 'day' | 'sunset' | 'night';
  showFps: boolean;
  autoQuality: boolean; // Z10: the governor trims far crowds / view / effects to hold the target fps (off = presets only)
  batterySaver: boolean; // Z07: render at most CONFIG.quality.batterySaverFps (30) frames per second; physics stays 60 Hz
  // controls
  steeringMode: 'slider' | 'buttons' | 'tilt';
  leftHanded: boolean;
  controlsScale: number; // 0.75..1.4
  controlsOpacity: number; // 0.2..1
  steerSensitivity: number; // 0.5..1.5
  vibration: boolean;
  hudDensity: 'full' | 'minimal' | 'clean'; // U03: full = always on, minimal = auto-fade, clean = essentials only
  // flight (part 2)
  flightAssisted: boolean; // Assisted (default) / Realistic
  flightTilt: boolean; // tilt the phone to steer the plane
  invertPitch: boolean; // stick up = nose up when true
  // part 3: time, weather, traffic, post fx
  dayLengthMin: number; // 4..120 real minutes per game day
  timeLocked: boolean;
  weather: 'auto' | 'clear' | 'fewClouds' | 'cloudy' | 'overcast' | 'lightRain' | 'heavyRain' | 'storm' | 'fog' | 'snow' | 'sandstorm' | 'blizzard' | 'thickFog' | 'hail'; // non-auto = locked (T3 hook (B05-b): G10 sandstorm; T2 hook (G10): blizzard, thickFog, hail)
  traffic: boolean; // optional light highway traffic
  postFx: boolean; // turbo blur / chromatic aberration (Medium/High)
  // gameplay
  units: 'kmh' | 'mph';
  autoReset: boolean; // auto reset 6 s after explosion
  attractMode: boolean; // Z12: scripted crashes play behind the title screen
  // audio
  muted: boolean;
  masterVolume: number; // 0..1
  sfxVolume: number;
  engineVolume: number;
  ambienceVolume: number;
  // T8 hook (F11): Settings → Audio → Cinematic mix (sub layer, pressure duck, slow-mo stretch, hits) / Ear ringing
  cineMix: boolean;
  earRinging: boolean;
  // T8 hook (F14): Settings → Audio → Music volume (0 = off)
  musicVolume: number;
}

export const DEFAULT_SETTINGS: Settings = {
  quality: 'medium',
  qualityUserSet: false,
  shadows: CONFIG.quality.presets.medium.shadows,
  bloom: CONFIG.quality.presets.medium.bloom,
  npcDensity: 1,
  renderScale: 1,
  dynamicResolution: true,
  timeOfDay: 'day',
  showFps: false,
  batterySaver: false,
  autoQuality: true,
  steeringMode: 'slider',
  leftHanded: false,
  controlsScale: 1,
  controlsOpacity: 0.3, // opacity of touch controls while the car is moving (100% when slow)
  steerSensitivity: 1,
  vibration: true,
  hudDensity: 'minimal',
  flightAssisted: true,
  flightTilt: false,
  invertPitch: false,
  dayLengthMin: 24,
  timeLocked: false,
  weather: 'auto',
  traffic: false,
  postFx: true,
  units: 'kmh',
  autoReset: false,
  attractMode: true,
  muted: false,
  masterVolume: 0.8,
  sfxVolume: 0.9,
  engineVolume: 0.8,
  ambienceVolume: 0.7,
  cineMix: true,
  earRinging: true,
  musicVolume: 0.5,
};

export function normalizeSettings(raw: unknown): Settings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: Settings = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
    const def = DEFAULT_SETTINGS[key];
    const v = r[key];
    if (typeof def === typeof v) (out as any)[key] = v;
  }
  if (!['low', 'medium', 'high'].includes(out.quality)) out.quality = 'medium';
  if (!['day', 'sunset', 'night'].includes(out.timeOfDay)) out.timeOfDay = 'day';
  if (!['slider', 'buttons', 'tilt'].includes(out.steeringMode)) out.steeringMode = 'slider';
  if (!['kmh', 'mph'].includes(out.units)) out.units = 'kmh';
  if (!['full', 'minimal', 'clean'].includes(out.hudDensity)) out.hudDensity = 'minimal';
  if (!['auto', 'clear', 'fewClouds', 'cloudy', 'overcast', 'lightRain', 'heavyRain', 'storm', 'fog', 'snow', 'sandstorm', 'blizzard', 'thickFog', 'hail'].includes(out.weather)) out.weather = 'auto'; // T2 hook (G10): new kinds
  out.dayLengthMin = Math.min(120, Math.max(0.2, out.dayLengthMin)); // T2 hook (G10): timespeed 120 = 0.2 min days
  return out;
}

/** Live settings accessor: read `settings.values.x`, write with `settings.set({...})`. */
export class SettingsStore {
  constructor(
    private save: SaveStore,
    private events: EventBus<GameEvents>,
  ) {}

  get values(): Readonly<Settings> {
    return this.save.data.settings;
  }

  set(patch: Partial<Settings>): void {
    const cur = this.save.data.settings;
    const keys: (keyof Settings)[] = [];
    for (const k of Object.keys(patch) as (keyof Settings)[]) {
      if (patch[k] !== undefined && patch[k] !== cur[k]) {
        (cur as any)[k] = patch[k];
        keys.push(k);
      }
    }
    if (!keys.length) return;
    this.save.scheduleWrite();
    this.events.emit('settingsChanged', { settings: cur, keys });
  }

  /** Apply a quality preset: sets the preset and resets the per-feature toggles to the preset's values. */
  applyPreset(level: QualityLevel, userSet: boolean): void {
    const p = CONFIG.quality.presets[level];
    // Z07: phones never get bloom from a preset (the user's own toggle still can) and post effects only on High
    const phone = isMobileDevice();
    this.set({ quality: level, qualityUserSet: userSet, shadows: p.shadows, bloom: p.bloom && !phone, npcDensity: 1, renderScale: 1, postFx: p.postFx && (!phone || level === 'high') });
  }
}
