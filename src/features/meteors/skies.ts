import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerSkyPreset, type SkyOverrideHandle, type SkyPreset } from '../../world/env/skyOverride';

/**
 * F04 · W07 sky presets of the falling rocks (registered on import: they also show in God → Time & Weather → Sky and
 * `biomesky force|push`). Colours sRGB, bearings 0 = north = −Z.
 *
 * - `meteorSky` (replace): an extinction rock's last seconds. The rock BECOMES the sun: the one env key light, the sky
 *   glow and the hot horizon swing toward it every frame (`aimMeteorSky`), shadows sweep away from it as it comes down.
 * - `impactWinter` (tint): the aftermath of a big impact (shared with E08's aftermath and E09 moonfall): a brown-grey
 *   ash lid, a dim orange coin of a sun, ash falling like grey snow, the wind dropping, the world gone quiet.
 */
export const METEOR_SKY: SkyPreset = {
  id: 'meteorSky',
  label: '☄️ Meteor sky',
  mode: 'replace',
  sunElevation: 2,
  colors: {
    zenith: '#160a1c',
    skyMid: '#5a2230',
    horizon: '#ff7a32',
    glow: '#ffd08a',
    fog: '#9a4e34',
    ground: '#2e1612',
    sunColor: '#ffc890',
    hemiSky: '#ff9a6a',
    hemiGround: '#4a2420',
    cloudLit: '#ff9a5a',
    cloudShade: '#3a1a26',
  },
  // no fake sun disk: the rock itself is the white-hot point the glow sits on
  numbers: { glowStrength: 2.6, sunDisk: 0, exposure: 1.02, stars: 0.25, bloomStrength: 0.6 },
  light: { azimuthDeg: 0, elevationDeg: 45, color: '#ffd2a0', intensity: 1.15, shadow: 0.9 },
  glowDir: { azimuthDeg: 0, elevationDeg: 45 },
  fogFarMul: 0.95,
};

export const IMPACT_WINTER_SKY: SkyPreset = {
  id: 'impactWinter',
  label: '🌫️ Impact winter',
  mode: 'tint',
  tintStrength: 0.85,
  nightDim: 0.3,
  colors: {
    zenith: '#2e2a28',
    skyMid: '#4e443e',
    horizon: '#86705e',
    fog: '#6a625c',
    ground: '#2a2522',
    glow: '#ff7a2a',
    sunColor: '#ff9a5a',
    hemiSky: '#8c847c',
    hemiGround: '#3a322c',
    cloudLit: '#6e645c',
    cloudShade: '#2a2522',
    waterDeep: '#141618',
    waterMid: '#262a2c',
    waterShallow: '#3e403e',
  },
  numbers: { exposure: 0.88, envIntensity: 0.35, stars: 0, bloomStrength: 0.35 },
  mul: { sunIntensity: 0.3, sunDisk: 0.18, sunSize: 1.5, hemiIntensity: 0.85, glowStrength: 0.6 },
  weatherFloor: { cover: 0.85, fog: 0.4 },
  weatherCeil: { wind: 3.5 },
  fogFarMul: 0.5,
  cloudsMul: 1.2,
  precip: { kind: 'ash', amount: 0.6, color: '#a39a92' },
  features: { ash: 0.8 },
};

registerSkyPreset(METEOR_SKY);
registerSkyPreset(IMPACT_WINTER_SKY);

const R2D = 180 / Math.PI;

/** Point meteorSky's light + sky glow along a world direction (unit, camera → rock). No allocation. */
export function aimMeteorSky(dir: THREE.Vector3): void {
  const az = Math.atan2(dir.x, -dir.z) * R2D;
  // a rock below your horizon (an impact 30 km away) still lights the sky from just above it
  const el = Math.min(84, Math.max(4, Math.asin(Math.max(-1, Math.min(1, dir.y))) * R2D));
  const L = METEOR_SKY.light!;
  L.azimuthDeg = az;
  L.elevationDeg = el;
  const G = METEOR_SKY.glowDir!;
  G.azimuthDeg = az;
  G.elevationDeg = Math.max(2, el * 0.8);
}

type SkyRuntimeLike = { setHandleWeight?(h: SkyOverrideHandle, w: number): void };
const runtimeOf = (ctx: GameContext): SkyRuntimeLike | undefined => (ctx.env as unknown as { skyOverride?: SkyRuntimeLike }).skyOverride;

/** Can a live handle be re-weighed (W07's runtime `env.skyOverride.setHandleWeight`; duck-typed)? */
export function canSetSkyWeight(ctx: GameContext): boolean {
  return typeof runtimeOf(ctx)?.setHandleWeight === 'function';
}

/** Weight of a live handle (fades with the handle's own τ). False when unavailable. */
export function setSkyWeight(ctx: GameContext, h: SkyOverrideHandle | null, w: number): boolean {
  const rt = runtimeOf(ctx);
  if (!h || typeof rt?.setHandleWeight !== 'function') return false;
  rt.setHandleWeight(h, Math.max(0, Math.min(1, w)));
  return true;
}

/**
 * The impact-winter aftermath: ONE handle, raised by every big impact (weight = the max asked), held until the last
 * one's `holdS` is over, then a slow release. `seconds(t)` from Meteors.update; `dispose()` fades it out.
 */
export class ImpactWinter {
  private h: SkyOverrideHandle | null = null;
  private w = 0;
  private until = 0;
  private t = 0;

  constructor(private readonly ctx: GameContext) {}

  /** Seconds left (0 = clear sky). */
  get left(): number {
    return this.h ? Math.max(0, this.until - this.t) : 0;
  }

  get weight(): number {
    return this.h ? this.w : 0;
  }

  /** Ash the sky at `weight` (0..1) for `holdS` seconds (fade in over `fadeS`). */
  start(weight: number, holdS: number, fadeS = 5): void {
    const env = this.ctx.env;
    const w = Math.max(0, Math.min(1, weight));
    if (w <= 0 || !env.pushSkyOverride) return;
    if (!this.h) {
      this.h = env.pushSkyOverride('impactWinter', w, fadeS) ?? null;
      if (!this.h) return;
      this.w = w;
      this.until = this.t;
    } else if (w > this.w) {
      if (setSkyWeight(this.ctx, this.h, w)) this.w = w;
    }
    this.until = Math.max(this.until, this.t + Math.max(1, holdS));
  }

  /** Clear the sky now (fade seconds). */
  stop(fadeS = 6): void {
    if (!this.h) return;
    this.ctx.env.releaseSkyOverride?.(this.h, fadeS);
    this.h = null;
    this.w = 0;
  }

  /** time = Meteors' game clock (slow-mo stretches the winter too). */
  update(time: number): void {
    this.t = time;
    if (this.h && time >= this.until) this.stop(25);
  }

  dispose(): void {
    this.stop(3);
  }
}
