import { defineBiome } from '../define';

/**
 * B20 · Clockwork plains · ring 3 (fantasy). W02 metadata stub (T4 fills the look per docs/part4/B20.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B20',
  key: 'clockwork',
  name: 'Clockwork plains',
  icon: '⚙️',
  ring: 3,
  homeBearingDeg: 300,
  weight: 1,
  relief: { min: 0, max: 200 },
  farColor: 0xb89a62,
});
