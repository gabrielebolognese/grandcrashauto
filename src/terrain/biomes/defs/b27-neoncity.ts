import { defineBiome } from '../define';

/**
 * B27 · Neon metropolis · ring 4 (absurd). W02 metadata stub (T4 fills the look per docs/part4/B27.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B27',
  key: 'neoncity',
  name: 'Neon metropolis',
  icon: '🌆',
  ring: 4,
  homeBearingDeg: 192,
  weight: 1,
  relief: { min: 0, max: 200 },
  farColor: 0x3c1a5c,
  sky: { preset: 'neon' }, // T3 hook (W07): B27.md's neon night sky, until T4 fills the def
});
