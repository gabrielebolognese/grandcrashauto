import { GIANT_RULES } from '../../giants/models';
import { defineBiome } from '../define';

/**
 * B12 · Mushroom forest · ring 2 (uncanny). W02 metadata stub (T3 fills the look per docs/part4/B12.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B12',
  key: 'mushrooms',
  name: 'Mushroom forest',
  icon: '🍄',
  ring: 2,
  homeBearingDeg: 170,
  weight: 1,
  relief: { min: 50, max: 450 },
  farColor: 0x9a7f8f,
  // B12 parasols (cell 600, bouncy caps 0.92, D03 topple)
  giants: [GIANT_RULES.parasol],
});
