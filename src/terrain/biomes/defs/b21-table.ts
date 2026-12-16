import { defineBiome } from '../define';

/**
 * B21 · Giant's table · ring 4 (absurd). W02 metadata stub (T4 fills the look per docs/part4/B21.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B21',
  key: 'table',
  name: "Giant's table",
  icon: '🍽️',
  ring: 4,
  homeBearingDeg: 30,
  weight: 1,
  relief: { min: 0, max: 5 },
  farColor: 0xb08a62,
});
