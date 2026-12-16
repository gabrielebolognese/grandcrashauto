import { defineBiome } from '../define';

/**
 * B16 · Titan trees · ring 3 (fantasy). W02 metadata stub (T4 fills the look per docs/part4/B16.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B16',
  key: 'titans',
  name: 'Titan trees',
  icon: '🌳',
  ring: 3,
  homeBearingDeg: 0,
  weight: 1,
  relief: { min: 50, max: 400 },
  farColor: 0x4a6a3e,
});
