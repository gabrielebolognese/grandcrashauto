import { defineBiome } from '../define';

/**
 * B09 · Volcanic lands · ring 1 (dramatic). W02 metadata stub (T3 fills the look per docs/part4/B09.md;
 * until then W03's defaults render today's temperate land here).
 */
export default defineBiome({
  id: 'B09',
  key: 'volcanic',
  name: 'Volcanic lands',
  icon: '🌋',
  ring: 1,
  homeBearingDeg: 250,
  weight: 1,
  relief: { min: 0, max: 3600 },
  farColor: 0x3a3236,
  // W07: the red ash sky (zenith #5a2a2a, horizon #c25a3a, fog ×0.75, the sun ×2.4 at 60 %, lava-lit cloud bases,
  // falling ash): the same preset E01's eruptions push anywhere, so an eruption's sky matches the land
  sky: { preset: 'volcanic' },
});
