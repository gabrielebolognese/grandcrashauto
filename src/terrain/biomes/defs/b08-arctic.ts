import { GIANT_RULES } from '../../giants/models';
import { defineBiome } from '../define';

/**
 * B08 · Arctic tundra · ring 1 (dramatic). W02 metadata stub (T3 fills the look per docs/part4/B08.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B08',
  key: 'arctic',
  name: 'Arctic tundra',
  icon: '🧊',
  ring: 1,
  homeBearingDeg: 315,
  weight: 1,
  relief: { min: 0, max: 1600 },
  farColor: 0xdde8f2,
  // B08 tabular bergs 300–600 m (W04 giants, shatter)
  giants: [GIANT_RULES.berg],
});
