import { GIANT_RULES } from '../../giants/models';
import { defineBiome } from '../define';

/**
 * B19 · Megastructure wastes · ring 3 (fantasy). W02 metadata stub (T4 fills the look per docs/part4/B19.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B19',
  key: 'mega',
  name: 'Megastructure wastes',
  icon: '🏗️',
  ring: 3,
  homeBearingDeg: 240,
  weight: 1,
  relief: { min: 0, max: 500 },
  farColor: 0x8a8a88,
  // W04 rule moved here (W04-b): B19 replaces it (monoliths / walls / arcologies)
  giants: [GIANT_RULES.monolith],
});
