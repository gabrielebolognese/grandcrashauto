import { defineBiome } from '../define';

/**
 * B07 · Savanna · ring 1 (dramatic). W02 metadata stub (T3 fills the look per docs/part4/B07.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B07',
  key: 'savanna',
  name: 'Savanna',
  icon: '🦒',
  ring: 1,
  homeBearingDeg: 145,
  weight: 1,
  relief: { min: 20, max: 500 },
  farColor: 0xc9a768,
});
