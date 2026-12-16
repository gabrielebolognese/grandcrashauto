import { defineBiome } from '../define';

/**
 * B25 · Storm realm · ring 4 (absurd). W02 metadata stub (T4 fills the look per docs/part4/B25.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B25',
  key: 'storm',
  name: 'Storm realm',
  icon: '⛈️',
  ring: 4,
  homeBearingDeg: 135,
  weight: 1,
  relief: { min: 0, max: 300 },
  farColor: 0x1e2230,
  sky: { preset: 'storm' }, // T3 hook (W07): B25.md's sky (storm floor, anvils, constant lightning) until T4 fills the def
});
