import { registerSkyPreset, type SkyPreset } from '../../world/env/skyOverride';

/**
 * T4-N05 · W07 sky presets (registered on import, also in God → Time & Weather → Sky):
 *  - `solarstorm`: the sun swells and turns copper (pushed at 0.6 from the flare to the end of the storm).
 *  - `solarstormaurora`: the green cast while the curtains hang overhead (weight = curtain level × overhead), plus
 *    the sky dome's own aurora at night (W07 `features.aurora` is × night by design: our curtains carry the day).
 */
export const SOLAR_SKY: SkyPreset = {
  id: 'solarstorm',
  label: '☀️ Solar storm (copper sun)',
  mode: 'tint',
  tintStrength: 1,
  nightDim: 0.5,
  colors: {
    sunColor: '#ff9a52',
    glow: '#ffb070',
    horizon: '#f6d2a8',
    cloudLit: '#ffd8b0',
  },
  mul: { sunSize: 2.2, glowStrength: 1.6, sunDisk: 1.4 },
};

export const SOLAR_AURORA_SKY: SkyPreset = {
  id: 'solarstormaurora',
  label: '🟩 Solar storm (green sky)',
  mode: 'tint',
  tintStrength: 1,
  nightDim: 0.7,
  colors: {
    zenith: '#1c6a5a',
    skyMid: '#5ad0a8',
    horizon: '#b8f0d0',
    fog: '#a8e6c8',
    hemiSky: '#8af0bc',
    hemiGround: '#5a4a80',
    cloudShade: '#6a8aa0',
  },
  features: { aurora: 1 },
  mul: { stars: 1.5 },
};

registerSkyPreset(SOLAR_SKY);
registerSkyPreset(SOLAR_AURORA_SKY);
