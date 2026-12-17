import { GIANT_RULES } from '../../giants/models';
import { defineBiome } from '../define';

/**
 * B08 · Arctic tundra · ring 1 (dramatic). W02 metadata stub (T3 fills the look per docs/part4/B08.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B08',
  key: 'arctic',
  name: 'Arctic tundra',
  icon: '🧊',
  ring: 1,
  homeBearingDeg: 315,
  weight: 1,
  relief: { min: 0, max: 1600 },
  farColor: 0xdde8f2,
  // B08 tabular bergs 300–600 m (W04 giants, shatter)
  giants: [GIANT_RULES.berg],
  // W07 (B08 sky data): a low sun all day (≤ 18°: long golden-pink light), pink horizon, crisp air, more stars, aurora
  // curtains every night
  sky: { fx: ['aurora'], clampSunElevation: [-90, 18], zenith: 0x7fa8e0, horizon: 0xf4c6d0, haze: 0xdce8f4, fogFarMul: 1.2, starsMul: 1.4, tintStrength: 0.7, edge: 0.6 },
  // T2 hook (G10): tundra blizzards in auto weather (G10's kinds have weight 0 elsewhere)
  weather: { clear: 30, fewClouds: 18, cloudy: 12, overcast: 14, fog: 6, snow: 14, blizzard: 6 },
});
