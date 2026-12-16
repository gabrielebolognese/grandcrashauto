import { defineBiome } from '../define';

/**
 * B18 · Candy land · ring 3 (fantasy). W02 metadata stub (T4 fills the look per docs/part4/B18.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B18',
  key: 'candy',
  name: 'Candy land',
  icon: '🍭',
  ring: 3,
  homeBearingDeg: 120,
  weight: 1,
  relief: { min: 0, max: 1200 },
  farColor: 0xf2b8d4,
});
