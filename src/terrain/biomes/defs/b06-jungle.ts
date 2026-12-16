import { defineBiome } from '../define';

/**
 * B06 · Jungle · ring 1 (dramatic). W02 metadata stub (T3 fills the look per docs/part4/B06.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B06',
  key: 'jungle',
  name: 'Jungle',
  icon: '🌴',
  ring: 1,
  homeBearingDeg: 195,
  weight: 1,
  relief: { min: 0, max: 900 },
  farColor: 0x3f7a4c,
});
