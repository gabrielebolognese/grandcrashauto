import { GIANT_RULES } from '../../giants/models';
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
  // W04 rule moved here (W04-b): B26 replaces it (or `giants: []` for its own forest)
  giants: [GIANT_RULES.neonTitan],
  sky: { preset: 'neon' }, // T3 hook (W07): B26.md's eternal night from the border, until T4 fills the def
});
