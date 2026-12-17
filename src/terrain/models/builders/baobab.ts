import * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B07 · `builder: 'baobab'`: the bottle tree, 22 m at scale 1 (base at y = 0). A swollen grey-pink trunk (a lathe
 * bottle 8 m across at the belly), a crown of stubby root-like limbs splayed out at the top and sparse small leaf tufts:
 * the upside-down tree. 3 LODs (segments × 0.6 / 0.35, minor tufts dropped far away).
 */
const BARK = 0xa08a74;
const BARK_DARK = 0x8a7462;
const LEAF = 0x6f8f3e;
const LEAF_HI = 0x8aa24e;

export function baobabParts(H: number): ModelPart[] {
  const k = H / 22;
  const s = (v: number) => v * k;
  const top = s(14);
  const parts: ModelPart[] = [
    // the bottle: flared foot, fat belly, a tapering neck
    { prim: 'lathe', size: [s(4.2), 0, s(4.4), s(1.2), s(4.1), s(4), s(3.6), s(8), s(2.6), s(11.5), s(1.7), top, s(1.2), top + s(0.6)], color: BARK, seg: 12 },
  ];
  // stubby limbs, splayed like roots in the air
  const N = 7;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2 + 0.35 * Math.sin(i * 2.7);
    const tilt = 0.7 + 0.25 * Math.sin(i * 1.9);
    const len = s(5 + 1.6 * Math.cos(i * 3.1));
    parts.push({ prim: 'cyl', size: [s(0.18), s(0.55), len], at: [0, top - s(0.4), 0], rot: [Math.sin(a) * tilt, 0, -Math.cos(a) * tilt], color: i % 2 ? BARK_DARK : BARK, seg: 5, minor: i >= 5 });
    const r = Math.sin(tilt) * len;
    const y = top - s(0.4) + Math.cos(tilt) * len;
    parts.push({ prim: 'blob', size: [s(1.9), s(0.9), s(1.8)], at: [Math.cos(a) * r, y + s(0.4), Math.sin(a) * r], color: i % 3 ? LEAF : LEAF_HI, jitter: 0.3, minor: i % 2 === 1 });
  }
  parts.push({ prim: 'blob', size: [s(2.2), s(1.1), s(2.2)], at: [0, top + s(2.6), 0], color: LEAF, jitter: 0.3 });
  return parts;
}

export default defineModelBuilder('baobab', (recipe, lod, rand): THREE.BufferGeometry => partsGeometry(baobabParts(recipe.height || 22), lod, 'baobab', rand));
