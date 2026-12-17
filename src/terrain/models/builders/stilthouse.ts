import type * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B10 · `builder: 'stilthouse'`: a bayou stilt house, 7 m at scale 1 (base at y = 0 = the mud): six stilts driven
 * 1.6 m into the mud, a plank floor 2.5 m up, weathered board walls, a rust-streaked tin roof (two slopes, an
 * overhang over the front porch), porch rail, a stove pipe, a ladder down to the water and a skiff tied under the
 * porch. Local +Z = the front (porch). ~360 triangles. The live bayou village builds its houses from the same parts
 * (src/features/biome-swamp/village.ts) so the scatter shacks and the village match.
 */
export const STILT = {
  wood: 0x8a7a62,
  woodDark: 0x6c5f4c,
  woodLight: 0xa08e72,
  tin: 0x9aa0a6,
  tinDark: 0x80868c,
  rust: 0x9a5a3a,
  window: 0x2e3a36,
  glow: 0xffc870,
  skiff: 0x4f6a5a,
};

/** Floor height (m above the base). */
export const STILT_FLOOR = 2.5;

/** The parts of a stilt house (W × D body, scale 1 = 6 × 5 m). `glow` = the windows glow at night (glow material). */
export function stiltHouseParts(W = 6, D = 5, variant = 0): ModelPart[] {
  const F = STILT_FLOOR;
  const P: ModelPart[] = [];
  // stilts (into the mud) and the floor deck (+ the porch)
  for (const [x, z] of [[-W / 2 + 0.3, -D / 2 + 0.3], [W / 2 - 0.3, -D / 2 + 0.3], [-W / 2 + 0.3, D / 2 - 0.3], [W / 2 - 0.3, D / 2 - 0.3], [-W / 2 + 0.3, D / 2 + 1.8], [W / 2 - 0.3, D / 2 + 1.8]] as const) {
    P.push({ prim: 'cyl', size: [0.12, 0.14, F + 1.6], at: [x, -1.6, z], color: STILT.woodDark, seg: 4 });
  }
  P.push({ prim: 'box', size: [W + 0.4, 0.22, D + 2.4], at: [0, F, 1.0], color: STILT.woodDark });
  // walls + door + windows
  P.push({ prim: 'box', size: [W, 2.5, D], at: [0, F + 1.36, 0], color: variant % 2 ? STILT.woodLight : STILT.wood });
  P.push({ prim: 'box', size: [0.95, 1.8, 0.06], at: [-W * 0.18, F + 1.0, D / 2 + 0.03], color: STILT.woodDark });
  P.push({ prim: 'box', size: [1.0, 0.75, 0.06], at: [W * 0.24, F + 1.5, D / 2 + 0.03], color: STILT.window, glow: 0.9 });
  P.push({ prim: 'box', size: [0.06, 0.75, 1.0], at: [W / 2 + 0.03, F + 1.5, -0.4], color: STILT.window, glow: 0.9 });
  P.push({ prim: 'box', size: [0.06, 0.75, 1.0], at: [-W / 2 - 0.03, F + 1.5, 0.6], color: STILT.window, glow: 0.9, minor: true });
  // tin roof: two slopes (ridge along x), the front one running out over the porch; rust streaks
  const pitch = 0.36;
  const halfD = D / 2 + 0.5;
  const sl = halfD / Math.cos(pitch);
  P.push({ prim: 'box', size: [W + 0.8, 0.08, sl], at: [0, F + 2.62 + (halfD / 2) * Math.tan(pitch), -halfD / 2], rot: [-pitch, 0, 0], color: STILT.tin });
  P.push({ prim: 'box', size: [W + 0.8, 0.08, sl], at: [0, F + 2.62 + (halfD / 2) * Math.tan(pitch), halfD / 2], rot: [pitch, 0, 0], color: STILT.tinDark });
  P.push({ prim: 'box', size: [W + 0.4, 0.06, 2.3], at: [0, F + 2.5, D / 2 + 1.5], rot: [0.12, 0, 0], color: STILT.tin });
  P.push({ prim: 'box', size: [1.2, 0.09, sl * 0.8], at: [W * 0.28, F + 2.66 + (halfD / 2) * Math.tan(pitch), halfD / 2], rot: [pitch, 0, 0], color: STILT.rust, minor: true });
  P.push({ prim: 'box', size: [0.9, 0.09, sl * 0.7], at: [-W * 0.3, F + 2.66 + (halfD / 2) * Math.tan(pitch), -halfD / 2], rot: [-pitch, 0, 0], color: STILT.rust, minor: true });
  // porch posts + rail
  for (const x of [-W / 2 + 0.3, W / 2 - 0.3]) P.push({ prim: 'cyl', size: [0.07, 0.07, 2.4], at: [x, F, D / 2 + 2.0], color: STILT.woodDark, seg: 4, minor: true });
  P.push({ prim: 'box', size: [W - 1.6, 0.08, 0.08], at: [0.6, F + 0.95, D / 2 + 2.05], color: STILT.wood, minor: true });
  // stove pipe, ladder down, the skiff under the porch
  P.push({ prim: 'cyl', size: [0.12, 0.12, 1.6], at: [W * 0.32, F + 3.2, -D * 0.2], color: STILT.tinDark, seg: 5, minor: true });
  P.push({ prim: 'box', size: [0.55, F + 0.6, 0.06], at: [W / 2 - 0.9, F / 2 - 0.3, D / 2 + 2.35], rot: [0.25, 0, 0], color: STILT.woodDark, minor: true });
  if (variant % 3 !== 2) P.push({ prim: 'box', size: [1.2, 0.35, 3.6], at: [-W * 0.15, 0.05, D / 2 + 3.4], rot: [0, 0.35, 0], color: STILT.skiff, minor: true });
  return P;
}

export default defineModelBuilder('stilthouse', (_recipe, lod, rand): THREE.BufferGeometry => partsGeometry(stiltHouseParts(6, 5, 0), lod, 'stilthouse', rand));
