import { GIANT_RULES } from '../../giants/models';
import { defineBiome } from '../define';

/**
 * B04 · Alpine peaks · ring 1 (dramatic). W02 metadata stub (T3 fills the look per docs/part4/B04.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B04',
  key: 'alpine',
  name: 'Alpine peaks',
  icon: '🏔️',
  ring: 1,
  homeBearingDeg: 0,
  weight: 1,
  relief: { min: 300, max: 6000 },
  farColor: 0xb8c2d4,
  // W04 granite sentinels (800 m needles, D03 topple)
  giants: [GIANT_RULES.sentinel],
});
