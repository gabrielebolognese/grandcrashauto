import { defineBiome } from '../define';

/**
 * B14 · Violet forest · ring 2 (uncanny). W02 metadata stub (T3 fills the look per docs/part4/B14.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B14',
  key: 'violet',
  name: 'Violet forest',
  icon: '🌌',
  ring: 2,
  homeBearingDeg: 30,
  weight: 1,
  relief: { min: 40, max: 520 },
  farColor: 0x9b7cc8,
});
