import { defineBiome } from '../define';

/**
 * B26 · Neon titan forest · ring 3 (fantasy). W02 metadata stub (T4 fills the look per docs/part4/B26.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B26',
  key: 'neontitan',
  name: 'Neon titan forest',
  icon: '🌠',
  ring: 3,
  homeBearingDeg: 180,
  weight: 1,
  relief: { min: 0, max: 400 },
  farColor: 0x1f3350,
});
