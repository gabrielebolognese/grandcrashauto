import { defineBiome } from '../define';

/**
 * B03 · Temperate forest · ring 0 (realistic). W02 metadata stub (T3 fills the look per docs/part4/B03.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B03',
  key: 'forest',
  name: 'Temperate forest',
  icon: '🌲',
  ring: 0,
  homeBearingDeg: 330,
  weight: 1,
  relief: { min: 0, max: 650 },
  farColor: 0x5f8a5c,
});
