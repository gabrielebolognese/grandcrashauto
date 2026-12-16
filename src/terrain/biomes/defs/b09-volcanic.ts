import { defineBiome } from '../define';

/**
 * B09 · Volcanic lands · ring 1 (dramatic). W02 metadata stub (T3 fills the look per docs/part4/B09.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B09',
  key: 'volcanic',
  name: 'Volcanic lands',
  icon: '🌋',
  ring: 1,
  homeBearingDeg: 250,
  weight: 1,
  relief: { min: 0, max: 3600 },
  farColor: 0x3a3236,
});
