import { defineBiome } from '../define';

/**
 * B22 · Voxel lands · ring 4 (absurd). W02 metadata stub (T4 fills the look per docs/part4/B22.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B22',
  key: 'voxel',
  name: 'Voxel lands',
  icon: '🟩',
  ring: 4,
  homeBearingDeg: 90,
  weight: 1,
  relief: { min: 0, max: 600 },
  farColor: 0x86c47a,
});
