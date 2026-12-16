import { defineBiome } from '../define';

/**
 * B15 · Floating isles · ring 2 (uncanny). W02 metadata stub (T3 fills the look per docs/part4/B15.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B15',
  key: 'isles',
  name: 'Floating isles',
  icon: '☁️',
  ring: 2,
  homeBearingDeg: 310,
  weight: 1,
  relief: { min: -800, max: 400 },
  farColor: 0x9fb8d0,
});
