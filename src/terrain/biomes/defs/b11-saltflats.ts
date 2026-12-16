import { defineBiome } from '../define';

/**
 * B11 · Mirror salt flats · ring 2 (uncanny). W02 metadata stub (T3 fills the look per docs/part4/B11.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B11',
  key: 'saltflats',
  name: 'Mirror salt flats',
  icon: '🪞',
  ring: 2,
  homeBearingDeg: 100,
  weight: 1,
  relief: { min: 0, max: 30 },
  farColor: 0xeef0f2,
});
