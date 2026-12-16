import * as THREE from 'three';
import type { DamageMaterial } from '../damage/types';
import type { ColumnOpts, LinkDef, SegmentDef, StructureSpec } from './types';

/** Default segment hit points by material (× size: thick trunks and chimneys take more). */
const HP: Partial<Record<DamageMaterial, number>> = {
  concrete: 200, brick: 130, stone: 260, metal: 160, wood: 90, foliage: 60, glass: 40, ice: 70, crystal: 80, candy: 50, neon: 60,
};

export function defaultHp(material: DamageMaterial, radius: number, height: number): number {
  const base = HP[material] ?? 120;
  return base * Math.max(0.5, Math.min(6, Math.sqrt(Math.max(0.5, radius) * Math.max(0.5, height)) / 4));
}

/**
 * `column()` builder: n stacked segments from `base` up (segment i supports i + 1, the ground supports 0), radius
 * tapering to `topRadius`, an optional crown on top (trees). Segment indices: 0 … n−1 bottom → top, n = the crown.
 * Every segment hands its frame to `o.write` (centre of the segment, no scale): owners scale their unit piece.
 */
export function buildColumn(o: ColumnOpts): StructureSpec {
  const n = Math.max(1, Math.min(256, Math.round(o.segments) || 1));
  const H = Math.max(1, o.height);
  const hs = H / n;
  const r0 = Math.max(0.1, o.radius), r1 = Math.max(0.05, o.topRadius ?? r0);
  const segments: SegmentDef[] = [];
  const links: LinkDef[] = [];
  const write = o.write;
  for (let i = 0; i < n; i++) {
    const u = (i + 0.5) / n;
    const r = r0 + (r1 - r0) * u;
    segments.push({
      center: new THREE.Vector3(o.base.x, o.base.y + (i + 0.5) * hs, o.base.z),
      half: new THREE.Vector3(r, hs / 2, r),
      mass: Math.max(1, o.massPerM * hs),
      hp: o.hp ?? defaultHp(o.material, r, hs),
      material: o.material,
      write,
      colliders: o.colliders?.[i],
    });
    links.push({ a: i - 1, b: i, strength: 1 });
  }
  if (o.crown) {
    const cr = Math.max(0.5, o.crown.radius);
    segments.push({
      center: new THREE.Vector3(o.base.x, o.base.y + H + cr * 0.55, o.base.z),
      half: new THREE.Vector3(cr, cr * 0.7, cr),
      mass: Math.max(1, o.crown.mass),
      hp: Infinity,
      material: o.material === 'wood' ? 'foliage' : o.material,
      write,
      colliders: o.colliders?.[n],
    });
    links.push({ a: n - 1, b: n, strength: 1 });
  }
  return {
    name: o.name ?? (o.crown ? 'tree' : 'column'),
    kind: o.kind ?? (o.crown ? 'tree' : 'tower'),
    segments,
    links,
    mode: o.mode,
    color: o.color,
    onFall: o.onFall,
    onLand: o.onLand,
    onRestore: o.onRestore,
  };
}
