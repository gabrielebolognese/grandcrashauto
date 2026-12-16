import { GIANT_RULES } from '../../giants/models';
import { defineBiome } from '../define';

/**
 * B13 · Crystal fields · ring 2 (uncanny). W02 metadata stub (T3 fills the look per docs/part4/B13.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B13',
  key: 'crystals',
  name: 'Crystal fields',
  icon: '💎',
  ring: 2,
  homeBearingDeg: 240,
  weight: 1,
  relief: { min: 80, max: 700 },
  farColor: 0xa6b4e0,
  // B13 crystal colossi (cell 900, shatter)
  giants: [GIANT_RULES.colossus],
});
