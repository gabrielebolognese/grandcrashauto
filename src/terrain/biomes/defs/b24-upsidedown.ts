import { defineBiome } from '../define';

/**
 * B24 · Upside-down lands · ring 4 (absurd). W02 metadata stub (T4 fills the look per docs/part4/B24.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B24',
  key: 'upsidedown',
  name: 'Upside-down lands',
  icon: '🙃',
  ring: 4,
  homeBearingDeg: 270,
  weight: 1,
  relief: { min: 0, max: 400 },
  farColor: 0xa8b088,
});
