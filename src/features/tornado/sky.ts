import { registerSkyPreset, type SkyPreset } from '../../world/env/skyOverride';

/**
 * W07 `tornado` sky (registered on import: also in God → Time & Weather → Sky): the sickly green-grey light under a
 * supercell. Pushed by TornadoSystem with a weight that grows as a tornado comes within ~1.5 km of the camera.
 * Colours sRGB; near-full tint strength (linear space: a half lerp still reads pastel).
 */
export const TORNADO_SKY: SkyPreset = {
  id: 'tornado',
  label: '🌪️ Tornado light',
  mode: 'tint',
  tintStrength: 0.9,
  nightDim: 0.35,
  colors: {
    zenith: '#2c3530',
    skyMid: '#4f5f52',
    horizon: '#93a88a',
    fog: '#6f7f6c',
    ground: '#3c4236',
    glow: '#c9d9a8',
    sunColor: '#d8e6b8',
    hemiSky: '#8fa48c',
    hemiGround: '#4a4a3c',
    cloudLit: '#7e8f7a',
    cloudShade: '#283029',
    waterDeep: '#1d2b26',
    waterMid: '#34483e',
    waterShallow: '#56705e',
  },
  numbers: { exposure: 0.9, envIntensity: 0.4, glowStrength: 0.6, sunDisk: 0.2, bloomStrength: 0.3 },
  mul: { sunIntensity: 0.55, hemiIntensity: 0.95 },
  weatherFloor: { cover: 0.9, storm: 0.6, wind: 14, fog: 0.05 },
  fogFarMul: 0.85,
  features: { anvils: 0.7 },
  lightningMul: 1.5,
  weatherKind: 'storm',
};

registerSkyPreset(TORNADO_SKY);
