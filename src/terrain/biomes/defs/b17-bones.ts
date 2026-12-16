import { GIANT_RULES } from '../../giants/models';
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
  // W04 rule moved here (W04-b): B17 replaces it with its skeletons
  giants: [GIANT_RULES.ribGiant],
});
