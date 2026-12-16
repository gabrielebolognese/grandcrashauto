import { defineBiome } from '../define';

/**
 * B10 · Swamp · ring 1 (dramatic). W02 metadata stub (T3 fills the look per docs/part4/B10.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B10',
  key: 'swamp',
  name: 'Swamp',
  icon: '🐊',
  ring: 1,
  homeBearingDeg: 50,
  weight: 1,
  relief: { min: -3, max: 25 },
  farColor: 0x5f6e4a,
});
