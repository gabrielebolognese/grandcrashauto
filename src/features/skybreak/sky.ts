import { registerSkyPreset, type SkyPreset } from '../../world/env/skyOverride';

/**
 * T4-N06 · W07 sky presets (registered on import, also in God → Time & Weather → Sky):
 *  - `skybreak`: a tint pushed with weight = hole fraction × ≤ 0.35: the ambient cools, a violet cast from the void.
 *  - `skybreakspace`: "behind the sky" (replace, deep night: black, every star, no clouds, fog far away) — the city
 *    below the hole lights up its windows.
 */
export const SKYBREAK_SKY: SkyPreset = {
  id: 'skybreak',
  label: '🌌 Broken sky',
  mode: 'tint',
  tintStrength: 1,
  nightDim: 0.6,
  colors: {
    zenith: '#2a2060',
    skyMid: '#6a64c0',
    horizon: '#b0a8e8',
    fog: '#a8a2d8',
    hemiSky: '#8a7ee0',
    hemiGround: '#4a4270',
    glow: '#c8b8ff',
    cloudShade: '#5a5098',
  },
  mul: { stars: 3 },
};

export const SKYBREAK_SPACE: SkyPreset = {
  id: 'skybreakspace',
  label: '✨ Behind the sky',
  mode: 'replace',
  sunElevation: -18,
  colors: {
    zenith: '#000004',
    skyMid: '#02010a',
    horizon: '#0a0820',
    glow: '#4a3aa0',
    fog: '#05040e',
    ground: '#020208',
    sunColor: '#8aa0ff',
    hemiSky: '#3a3a70',
    hemiGround: '#101024',
    cloudLit: '#20203a',
    cloudShade: '#08081a',
  },
  numbers: { stars: 1, glowStrength: 0.4, sunDisk: 0, exposure: 1.1 },
  light: { azimuthDeg: 30, elevationDeg: 50, color: '#9aa8ff', intensity: 0.12, shadow: 0.2 },
  fogFarMul: 4,
  cloudsMul: 0,
  weatherCeil: { cover: 0, rain: 0, storm: 0, fog: 0 },
};

registerSkyPreset(SKYBREAK_SKY);
registerSkyPreset(SKYBREAK_SPACE);
