import type { GameContext } from '../../game/contracts';
import { registerSkyPreset, type SkyOverrideHandle, type SkyPreset } from '../../world/env/skyOverride';
import { CC } from './config';

/**
 * W07 `apocalypse` sky preset (registered on import, so it is also in God → Time & Weather → Sky and `biomesky force`;
 * F06's Apocalypse level pushes it, E08's omen will push the same id). The sky bleeds red from the horizon down from an
 * ink-red zenith, a low blood-red sun that never climbs above 9° (long red shadows all day), cloud bases lit from below
 * by the fires, ash drifting down, a smokier, dimmer world. Colours sRGB.
 */
export const APOCALYPSE_SKY: SkyPreset = {
  id: 'apocalypse',
  label: '🔥 Apocalypse',
  mode: 'tint',
  // linear colours: a partial lerp toward red still reads pastel (the F06 smoke run), so near-full strength
  tintStrength: 0.92,
  nightDim: 0.5,
  colors: {
    zenith: '#2a0606',
    skyMid: '#7c1607',
    horizon: '#ff2a14',
    fog: '#5a1408',
    ground: '#3a0e08',
    glow: '#ff8a2a',
    sunColor: '#ff5a24',
    hemiSky: '#ff6e3e',
    hemiGround: '#5a1a12',
    cloudLit: '#ff6a30',
    cloudShade: '#3e0c0a',
    waterDeep: '#1e0604',
    waterMid: '#4a1208',
    waterShallow: '#7a2a12',
  },
  numbers: { exposure: 0.95, envIntensity: 0.32, glowStrength: 1.7, sunDisk: 3, stars: 0, bloomStrength: 0.55 },
  mul: { sunIntensity: 0.7, sunSize: 2.2, hemiIntensity: 0.9 },
  clampSunElevation: [-90, 9],
  underglow: '#ff4a14',
  weatherFloor: { cover: 0.62, fog: 0.12, wind: 9 },
  fogFarMul: 0.72,
  precip: { kind: 'ash', amount: 0.3, color: '#6a5a52' },
  features: { ash: 0.45 },
};

registerSkyPreset(APOCALYPSE_SKY);

/**
 * F06 Apocalypse mood: W07's `apocalypse` preset at weight `CC.skyTint` while the level is Apocalypse (fade in 4 s,
 * out 5 s). `k` (τ 2.5 s) drives mood.ts (embers, ash, EMERGENCY ALERT). Leaving the level after `CC.aftermath[1]`+ s
 * of it: the red sky gives way to an impact winter (F04's `meteors.winter`: ash lid, dim orange sun) for
 * `CC.aftermath[0]` s, the aftermath.
 */
export class ApocalypseSky {
  k = 0;
  private handle: SkyOverrideHandle | null = null;
  private liveS = 0;

  constructor(private readonly ctx: GameContext) {}

  /** Call from the director's update. target 0..1. */
  update(target: number, realDt: number): void {
    const { ctx } = this;
    this.k += (target - this.k) * (1 - Math.exp(-realDt / 2.5));
    if (target === 0 && this.k < 0.004) this.k = 0;
    const w = Math.max(0, Math.min(1, CC.skyTint));
    if (target > 0 && w > 0) {
      this.liveS += realDt;
      if (!this.handle) this.handle = ctx.env.pushSkyOverride?.('apocalypse', w, 4) ?? null;
      return;
    }
    if (!this.handle) {
      this.liveS = 0;
      return;
    }
    this.release(5);
    // the aftermath (only when you turned the level down while playing, not on a quit to the menu)
    const [secs, after] = CC.aftermath;
    if (target === 0 && secs > 0 && this.liveS >= after && ctx.game.state === 'driving') ctx.features.meteors?.winter(secs, 0.85);
    this.liveS = 0;
  }

  private release(fadeS: number): void {
    if (!this.handle) return;
    this.ctx.env.releaseSkyOverride?.(this.handle, fadeS);
    this.handle = null;
  }

  dispose(): void {
    this.release(2);
  }
}
