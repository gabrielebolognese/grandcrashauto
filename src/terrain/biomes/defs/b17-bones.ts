import { defineBiome } from '../define';

/**
 * B17 · Bone wastes · ring 3 (fantasy). W02 metadata stub (T4 fills the look per docs/part4/B17.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B17',
  key: 'bones',
  name: 'Bone wastes',
  icon: '💀',
  ring: 3,
  homeBearingDeg: 60,
  weight: 1,
  relief: { min: 0, max: 600 },
  farColor: 0xa08a76,
});
