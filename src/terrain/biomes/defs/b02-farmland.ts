import { defineBiome } from '../define';

/**
 * B02 · Farmland · ring 0 (realistic). W02 metadata stub (T3 fills the look per docs/part4/B02.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B02',
  key: 'farmland',
  name: 'Farmland',
  icon: '🌾',
  ring: 0,
  homeBearingDeg: 60,
  weight: 1,
  relief: { min: 0, max: 180 },
  farColor: 0xb9bf7a,
});
