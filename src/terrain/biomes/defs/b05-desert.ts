import { defineBiome } from '../define';

/**
 * B05 · Red desert · ring 1 (dramatic). W02 metadata stub (T3 fills the look per docs/part4/B05.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B05',
  key: 'desert',
  name: 'Red desert',
  icon: '🏜️',
  ring: 1,
  homeBearingDeg: 100,
  weight: 1,
  relief: { min: 200, max: 1400 },
  farColor: 0xc7774c,
});
