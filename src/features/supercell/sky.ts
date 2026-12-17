import { registerSkyPreset, type SkyPreset } from '../../world/env/skyOverride';

/**
 * W07 `supercell` sky (registered on import: also in God → Time & Weather → Sky): the green-grey dusk under a hail
 * core. Pushed by the supercell with a weight that follows the camera's distance to the core. sRGB colours, near-full
 * tint (linear lerps read pastel otherwise).
 */
export const SUPERCELL_SKY: SkyPreset = {
  id: 'supercell',
  label: '⛈️ Supercell (hail light)',
  mode: 'tint',
  tintStrength: 0.92,
  nightDim: 0.35,
  colors: {
    zenith: '#1f2826',
    skyMid: '#3b4c45',
    horizon: '#7f9a86',
    fog: '#5f7a6c',
    ground: '#2f3830',
    glow: '#b9d6a8',
    sunColor: '#cfe3b4',
    hemiSky: '#7f9a88',
    hemiGround: '#3e4438',
    cloudLit: '#6f8476',
    cloudShade: '#202925',
    waterDeep: '#18251f',
    waterMid: '#2d4237',
    waterShallow: '#4d6a58',
  },
  numbers: { exposure: 0.85, envIntensity: 0.35, glowStrength: 0.5, sunDisk: 0.1, bloomStrength: 0.25 },
  mul: { sunIntensity: 0.45, hemiIntensity: 0.9 },
  weatherFloor: { cover: 0.95, storm: 0.55, rain: 0.75, wind: 16, fog: 0.12 },
  fogFarMul: 0.7,
  features: { anvils: 0.5 },
  lightningMul: 1.2,
  weatherKind: 'storm',
};

registerSkyPreset(SUPERCELL_SKY);
