import { defineBiome } from '../define';

/**
 * B01 · Lake City · ring 0 (realistic): the start city on the north shore of the Halcyon Sea (W01), the centre disc
 * (rw < 2200 m, W02). The land stays today's temperate land (height / shade / scatter defaults: the city, beach and pier
 * look unchanged; no `sand` / `rock` palette keys, which would re-shade the shared beach branches). What makes it the
 * lake: greener-teal water, softer waves (0.7 of the ocean's, choppier only in storms), lake-mist mornings in the
 * weather odds, and the waterfront runtime (src/features/biome-lakecity: marina, harbour cranes, ferry terminal).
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
  palette: {
    coral: 0xff7a6b,
    peach: 0xffb38a,
    beach: 0xf3dcb2,
    mint: 0x9ee0c8,
    aqua: 0x5cc8d6,
    cream: 0xfff4e0,
    asphalt: 0x4a4d57,
    sidewalk: 0xd9d2c5,
  },
  snowLine: 600,
  shore: 'beach',
  water: { shallow: 0x5fd3c0, mid: 0x2a9fb0, deep: 0x156f8a, foam: 0xf4fbf8, waves: 0.7 },
  weather: { clear: 30, fewClouds: 28, cloudy: 16, overcast: 8, lightRain: 8, heavyRain: 4, storm: 3, fog: 5, snow: 0 },
  ambience: { bed: ['city', 'lapping'], birds: 0.6, insects: 0.2, night: 'crickets', wind: 0.3, music: 'sunny-boulevard' },
  structures: [
    { id: 'lakecity.marina', family: 'place', anchor: 'pierX + 96 m (marina.x0)', pad: { level: 0.9 } },
    { id: 'lakecity.harbour', family: 'place', anchor: 'pierX + 300 m (harbour.x0)', pad: { level: 0.9 } },
    { id: 'lakecity.ferryTerminal', family: 'place', anchor: 'seaWallEndX + 130 m', pad: { level: 0.9 } },
  ],
  explosionStyle: 'default',
});
