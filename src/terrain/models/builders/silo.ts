import type * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { SILO_BODY, SILO_RADIUS_RATIO, SILO_ROOF, SILO_SECTIONS } from '../farmDims';
import { defineModelBuilder, partsGeometry } from '../recipe';

/**
 * B02 · `builder: 'silo'`: a corrugated steel grain silo, `recipe.height` tall (24 m at scale 1, radius H / 8), base at
 * y = 0: concrete ring, a body of THREE stacked sections (the collapse splits it there: farmDims SILO_SECTIONS), stiffening
 * rings at the joints, a conical roof with a vent cap, the access ladder and the hatch facing +Z. Colours are the
 * B02 palette (silo steel #c9ccd1); the instance tint varies them a little.
 */
export function siloParts(H: number): ModelPart[] {
  const R = H / SILO_RADIUS_RATIO;
  const body = H * SILO_BODY;
  const sec = body / SILO_SECTIONS;
  const roof = H * SILO_ROOF;
  const steel = [0xc9ccd1, 0xc1c5cb, 0xcfd2d7];
  const parts: ModelPart[] = [{ prim: 'cyl', size: [R + 0.3, R + 0.4, 0.5], color: 0xbdb6aa, seg: 16 }];
  for (let k = 0; k < SILO_SECTIONS; k++) {
    parts.push({ prim: 'cyl', size: [R, R, sec], at: [0, 0.3 + k * sec, 0], color: steel[k], seg: 18 });
    parts.push({ prim: 'torus', size: [R + 0.06, 0.14], at: [0, 0.3 + (k + 1) * sec, 0], rot: [Math.PI / 2, 0, 0], color: 0x9da2a9, seg: 18, minor: true });
  }
  parts.push(
    { prim: 'cone', size: [R + 0.2, roof], at: [0, 0.3 + body, 0], color: 0xe2e5e9, seg: 18 },
    { prim: 'cyl', size: [0.5, 0.65, 0.9], at: [0, 0.1 + body + roof, 0], color: 0xb4b8be, seg: 8 },
    { prim: 'box', size: [0.55, body - 1.6, 0.1], at: [0, 1.9 + (body - 1.6) / 2, R + 0.08], color: 0x7a7f87, minor: true },
    { prim: 'box', size: [1.3, 2.1, 0.14], at: [0, 1.4, R + 0.04], color: 0x8a8f96 },
    { prim: 'box', size: [1.6, 0.12, 1.6], at: [0, 0.3 + body + 0.06, R - 0.4], color: 0x7a7f87, minor: true },
  );
  return parts;
}

export default defineModelBuilder('silo', (recipe, lod, rand): THREE.BufferGeometry => partsGeometry(siloParts(recipe.height || 24), lod, 'silo', rand));
