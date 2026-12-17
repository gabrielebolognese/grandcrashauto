import type * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B06 · `builder: 'mangrove'`: a delta mangrove, 9 m at scale 1, standing on STILT ROOTS: a short trunk that ends
 * 2.6 m up in a crown of arched props (8 roots, each a two-piece arc from the trunk out to the mud 3–4 m away, plus
 * a few aerial drop roots from the limbs) under a dense rounded crown. ~300 triangles at LOD 0; one LOD drops the
 * minor parts. Squashes flat when driven over (the def's rule says `squash`).
 */
const ROOT = 0x6e5a44;
const ROOT_DARK = 0x54453a;
const BARK = 0x5d4c3c;
const LEAF = 0x3f7f3e;
const LEAF_HI = 0x5a9a4a;
const LEAF_DARK = 0x2d6232;

export function mangroveParts(H: number): ModelPart[] {
  const k = H / 9;
  const s = (v: number) => v * k;
  const parts: ModelPart[] = [{ prim: 'cyl', size: [s(0.22), s(0.3), s(4.6)], at: [0, s(2.4), 0], color: BARK, seg: 5 }];
  const n = 8;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + 0.3 * Math.sin(i * 1.9);
    const R = s(3.0 + 0.8 * Math.sin(i * 2.7));
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    // upper arc piece: from the trunk at 2.6 m outward and a little up, then the long leg down to the mud
    parts.push({ prim: 'cyl', size: [s(0.09), s(0.13), s(1.9)], at: [ca * s(0.15), s(2.5), sa * s(0.15)], rot: [sa * 1.15, 0, -ca * 1.15], color: ROOT_DARK, seg: 3 });
    const kx = ca * s(1.65);
    const kz = sa * s(1.65);
    const dx = ca * R - kx;
    const dz = sa * R - kz;
    const dh = Math.sqrt(dx * dx + dz * dz);
    const lean = Math.atan2(dh, s(3.25));
    parts.push({ prim: 'cyl', size: [s(0.08), s(0.11), Math.sqrt(dh * dh + s(3.25) * s(3.25))], at: [ca * R, 0, sa * R], rot: [-sa * lean, 0, ca * lean], color: i % 2 ? ROOT : ROOT_DARK, seg: 3 });
  }
  // aerial drop roots from the limbs
  parts.push({ prim: 'cyl', size: [s(0.04), s(0.05), s(5.2)], at: [s(1.8), 0, s(0.6)], color: ROOT, seg: 3, minor: true });
  parts.push({ prim: 'cyl', size: [s(0.04), s(0.05), s(5.6)], at: [s(-1.3), 0, s(-1.5)], color: ROOT, seg: 3, minor: true });
  // the crown
  parts.push(
    { prim: 'ico', size: [s(3.4), s(2.2), s(3.4)], at: [0, s(7.3), 0], color: LEAF, jitter: 0.26 },
    { prim: 'ico', size: [s(2.3), s(1.7), s(2.3)], at: [s(2.2), s(6.6), s(0.8)], color: LEAF_DARK, jitter: 0.24 },
    { prim: 'ico', size: [s(2.2), s(1.6), s(2.2)], at: [s(-2.0), s(6.8), s(-1.0)], color: LEAF_HI, jitter: 0.24 },
    { prim: 'ico', size: [s(2.0), s(1.5), s(2.0)], at: [s(-0.4), s(6.5), s(2.3)], color: LEAF, jitter: 0.24, minor: true },
    { prim: 'ico', size: [s(2.0), s(1.4), s(2.0)], at: [s(0.6), s(8.4), s(-0.8)], color: LEAF_HI, jitter: 0.22, minor: true },
  );
  return parts;
}

export default defineModelBuilder('mangrove', (recipe, lod, rand): THREE.BufferGeometry =>
  partsGeometry(mangroveParts(recipe.height || 9), lod, 'mangrove', rand),
);
