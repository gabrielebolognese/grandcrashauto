/**
 * B05 · shared dimensions of the desert's scatter models (LEAF: no imports): the builders draw them, the live module
 * (src/features/biome-desert) splits a collapsing hoodoo into the same three blocks.
 */

/** Hoodoo at scale 1 (m): 20 m tall; the three blocks it collapses into ([y0, y1, radius] each) and their colours. */
export const HOODOO = {
  height: 20,
  blocks: [
    [0, 7.5, 2.5],
    [7.5, 15.5, 1.7],
    [15.5, 20, 3.0],
  ] as [number, number, number][],
  colors: [0xe8b98a, 0xc8693c, 0x5a3324],
};

/** Pillar cactus at scale 1 (m): 9 m column, radius, the three arms [height, yaw, out, up]. */
export const CACTUS = {
  height: 9,
  radius: 0.42,
  arms: [
    [3.4, 0.3, 1.05, 2.4],
    [4.6, 2.5, 0.95, 2.0],
    [5.6, 4.4, 0.85, 1.7],
  ] as [number, number, number, number][],
  color: 0x6f8a4c,
};
