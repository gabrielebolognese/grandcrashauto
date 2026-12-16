import type * as THREE from 'three';
import { Geo } from '../../titans/mesh';
import { deckGeo } from '../../titans/city';
import { defineModelBuilder } from '../recipe';

/**
 * B16 · `builder: 'canopyDeck'`: a canopy-city ring deck at recipe scale (`recipe.height` = outer radius) around a
 * trunk of 45 % of it: planked top, rail, warm lamps on the rim, struts under it. The live module builds ring / limb
 * / strip decks per titan with the same `deckGeo` (src/terrain/titans/city.ts).
 */
export default defineModelBuilder('canopyDeck', (recipe, lod): THREE.BufferGeometry => {
  const R = recipe.height;
  const g = new Geo();
  deckGeo(g, { kind: 'ring', y: 0, r: R, cx: 0, cz: 0, az: 0, hl: 0, hw: 0, limb: -1 }, R * 0.45, lod);
  return g.toGeometry().toNonIndexed();
});
