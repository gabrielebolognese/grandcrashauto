import { defineBiome } from '../define';

/**
 * B23 · Neon realm · ring 4 (absurd). W02 metadata stub (T4 fills the look per docs/part4/B23.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B23',
  key: 'neon',
  name: 'Neon realm',
  icon: '🌃',
  ring: 4,
  homeBearingDeg: 180,
  weight: 1,
  relief: { min: 0, max: 1300 },
  farColor: 0x2c1658,
});
