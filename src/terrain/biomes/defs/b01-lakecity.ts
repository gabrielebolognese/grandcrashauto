import { defineBiome } from '../define';

/**
 * B01 · Lake City · ring 0 (realistic). W02 metadata stub (T3 fills the look per docs/part4/B01.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B01',
  key: 'lakecity',
  name: 'Lake City',
  icon: '🏙️',
  ring: 0,
  homeBearingDeg: 0,
  centre: true, // the city disc (rw < 2200 m), never a Voronoi site
  weight: 1,
  relief: { min: 0, max: 120 },
  farColor: 0xd9c7b0,
});
