/**
 * W07 · Biome skies: the PURE data types of a sky preset (no three.js, no DOM: biome defs import `BiomeSky` and run in
 * the terrain workers). The registry and the runtime live in `skyOverride.ts`.
 *
 * Colours are sRGB (0xRRGGBB numbers or '#rrggbb' strings), angles in degrees, bearings 0 = north = −Z, 90 = east = +X.
 */

export type SkyHex = number | string;

/** Every colour of the env palette (src/world/env/atmosphere.ts). */
export type SkyColorKey =
  | 'zenith' | 'skyMid' | 'horizon' | 'fog' | 'ground' | 'glow' | 'sunColor' | 'hemiSky' | 'hemiGround'
  | 'cloudLit' | 'cloudShade' | 'waterDeep' | 'waterMid' | 'waterShallow';
/** Every number of the env palette. */
export type SkyNumberKey =
  | 'glowStrength' | 'sunIntensity' | 'sunDisk' | 'sunSize' | 'hemiIntensity' | 'envIntensity' | 'exposure'
  | 'bloomStrength' | 'bloomThreshold' | 'stars' | 'night';

/** Weather bounds (0..1, wind in m/s): a floor raises the world weather, a ceiling caps it. */
export interface SkyWeatherBound {
  cover?: number;
  rain?: number;
  storm?: number;
  fog?: number;
  wind?: number;
}

/** Sky-shader extras (weights 0..1; drawn by the sky dome, its env-map capture and the ocean's reflection). */
export interface SkyFeatures {
  retroSun?: number;
  ringedPlanet?: number;
  ash?: number;
  aurora?: number;
  anvils?: number;
}

/** The preset's own key light (replace mode) — the single env directional light, never a new one. */
export interface SkyLight {
  azimuthDeg?: number;
  elevationDeg?: number;
  color?: SkyHex;
  /** Fraction of the full day sun (1 = noon). */
  intensity?: number;
  /** Shadow strength 0..1. */
  shadow?: number;
}

export interface SkyPrecip {
  kind: 'ash' | 'embers' | 'rain' | 'snow';
  /** 0..1 (same scale as the weather's rain). */
  amount: number;
  color?: SkyHex;
}

export interface SkyPreset {
  id: string;
  /** Toast / menu label ("🌌 Neon night"). */
  label?: string;
  /**
   * 'replace': a fixed clock (the palette is sampled at `sunElevation`, the preset's own light); 'tint': the world
   * clock's palette lerped toward the preset colours by `tintStrength`. Default 'tint'.
   */
  mode?: 'replace' | 'tint';
  /** replace: the sun elevation the palette is sampled at (deg; −16 = deep night). */
  sunElevation?: number;
  /** tint: 0..1 (default 0.8). */
  tintStrength?: number;
  /** tint: colours × lerp(1, nightDim, world night) so a daytime tint never lights up the night (default 0.18). */
  nightDim?: number;
  /** tint: strength × the world's night factor (aurora: invisible by day). */
  nightOnly?: boolean;
  colors?: Partial<Record<SkyColorKey, SkyHex>>;
  /** Absolute palette numbers (tint: lerped by tintStrength). */
  numbers?: Partial<Record<SkyNumberKey, number>>;
  /** Palette number multipliers (stars × 0.3, sunSize × 2.4…). */
  mul?: Partial<Record<SkyNumberKey, number>>;
  light?: SkyLight;
  /** replace: where the sky glow is centred (default the light). */
  glowDir?: { azimuthDeg: number; elevationDeg: number };
  weatherFloor?: SkyWeatherBound;
  weatherCeil?: SkyWeatherBound;
  /** What `env.weather.kind` reports while this preset dominates ('storm'). */
  weatherKind?: string;
  /** Fog / view distance × (0.5 = thick, 1.3 = crisp). */
  fogFarMul?: number;
  /** Cumulus amount × (0.3 = a few clouds). */
  cloudsMul?: number;
  precip?: SkyPrecip;
  features?: SkyFeatures;
  /** Lightning strike rate × (storm presets: "constant lightning"). */
  lightningMul?: number;
  /** tint: the sun's elevation is clamped to [min, max] (B08's low arctic sun). */
  clampSunElevation?: [number, number];
  /** Cloud bases lit from below (lava glow), strongest at night. */
  underglow?: SkyHex;
  /** Neon: horizon / glow / fog / clouds / rain toward B23's district colour (0..1). */
  districtTint?: number;
  /** Spatial sharpening across biome borders: 1 = the linear biome mix, 0.24 = snaps over the middle quarter. */
  edge?: number;
  /** Square-ish stars (B23) 0..1. */
  starSquare?: number;
  /** T4 hook (B22): the pixel sky 0..1: square sun and moon, the sky banded into 8 flat steps, cube clouds (> 0.5),
   *  stepped lightning (E03). */
  pixelSky?: number;
  /** The striped synthwave sun (features.retroSun). */
  retroSun?: { azimuthDeg: number; elevationDeg: number; radiusDeg: number; top?: SkyHex; bottom?: SkyHex };
  /** The ringed planet (features.ringedPlanet). */
  planet?: { azimuthDeg: number; elevationDeg: number; radiusDeg: number };
}

/**
 * A biome's sky (W03 `BiomeDef.sky`): a registered preset by name (`{ preset: 'neon' }`) and/or inline data like the
 * B-specs' "Sky (W07 data)" lines. Inline data = a `tint` preset (tintStrength 0.8) for the colours it lists.
 * Shorthands: `forceNight: true` = replace mode at sun elevation −16 · `forceWeather: '<kind>'` = weatherFloor from
 * CONFIG.env.weather.kinds · `fx: ['retroSun', …]` = features at weight 1 · colour keys at the top level
 * (`zenith`, `horizon`, `haze` = fog…) · `starsMul`, `sunSizeMul`, `sunIntensityMul`. Unknown keys are ignored.
 */
export interface BiomeSky extends Partial<Omit<SkyPreset, 'id'>> {
  preset?: string;
  forceNight?: boolean;
  forceWeather?: string;
  fx?: string[];
  zenith?: SkyHex;
  skyMid?: SkyHex;
  horizon?: SkyHex;
  haze?: SkyHex;
  glow?: SkyHex;
  sun?: SkyHex;
  cloudLit?: SkyHex;
  cloudShade?: SkyHex;
  starsMul?: number;
  sunSizeMul?: number;
  sunIntensityMul?: number;
  [k: string]: unknown;
}
