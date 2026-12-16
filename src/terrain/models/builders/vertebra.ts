import * as THREE from 'three';
import { GeoBuf, vertebra } from '../boneGeo';
import { defineModelBuilder } from '../parts';

/**
 * B17 · a loose vertebra half sunk in the ash (`builder: 'vertebra'`, rock material): the unit vertebra of the bone kit
 * lying on its side, sized so its neural spine reaches `recipe.height`. Colours: the recipe's first part colour (bone)
 * and second (shade). Fewer sides on the far LODs.
 */
export default defineModelBuilder('vertebra', (recipe, lod, rand) => {
  const buf = new GeoBuf();
  const bone = recipe.parts?.[0]?.color ?? 0xe8dcc4;
  const shade = recipe.parts?.[1]?.color ?? 0xc8b89a;
  vertebra(buf, lod === 0 ? 2 : lod === 1 ? 1 : 0, bone, shade);
  const g = buf.toGeometry();
  // unit spine reaches y ≈ 2.9: scale to the recipe height, lay it over, sink a little
  const k = recipe.height / 2.9;
  g.scale(k, k, k);
  g.rotateX(0.5 + rand() * 0.7);
  g.rotateZ((rand() - 0.5) * 0.6);
  g.translate(0, k * 0.4, 0);
  return g;
});
