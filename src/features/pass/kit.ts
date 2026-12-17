import * as THREE from 'three';
import { sharedMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { worksKit } from '../works/kit';
import { GeoB } from '../works/geo';

/**
 * T5-N09 · shared geometries + materials of every pass site (built once, never disposed: sites share them).
 * `mat` = the works vertex-colour material (flat, double-sided, W04 squash, the (1, 0.98, 0.9) colour glows at night:
 * hut windows, the mast beacon), used plain (merged site meshes) and instanced with instance colours.
 */
export interface PassKit {
  mat: THREE.MeshStandardMaterial;
  /** unit box x,z ∈ [−0.5, 0.5], y ∈ [0, 1] (parapet blocks, gallery panels / columns / walls, slabs, barrels' lids) */
  block: THREE.BufferGeometry;
  rock: THREE.BufferGeometry;
  barrel: THREE.BufferGeometry;
  /** sign material (per-site canvas atlas: map set per site → one material per site, see Site) */
  signBase: THREE.MeshStandardMaterial;
  snow: THREE.MeshStandardMaterial;
}

export const PC = {
  stone: [0.62, 0.58, 0.52] as const,
  stoneTop: [0.74, 0.71, 0.66] as const,
  stoneDark: [0.42, 0.39, 0.35] as const,
  concrete: [0.72, 0.71, 0.68] as const,
  concreteDark: [0.5, 0.49, 0.47] as const,
  asphalt: [0.13, 0.135, 0.15] as const,
  white: [0.95, 0.95, 0.95] as const,
  red: [0.82, 0.1, 0.08] as const,
  yellow: [0.98, 0.78, 0.1] as const,
  steel: [0.42, 0.44, 0.47] as const,
  steelDark: [0.22, 0.23, 0.25] as const,
  wood: [0.48, 0.3, 0.17] as const,
  roof: [0.36, 0.2, 0.15] as const,
  window: [1.0, 0.98, 0.9] as const, // glows at night (works material)
  gravel: [0.58, 0.52, 0.44] as const,
  snow: [0.96, 0.97, 1.0] as const,
  black: [0.06, 0.06, 0.07] as const,
  orange: [1.0, 0.45, 0.08] as const,
};

function rockGeometry(): THREE.BufferGeometry {
  const ico = new THREE.IcosahedronGeometry(1, 1); // (polyhedra are non-indexed already)
  const p = ico.getAttribute('position') as THREE.BufferAttribute;
  // squash + lumps (deterministic): a boulder, not a ball
  const col: number[] = [];
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const n = 0.82 + 0.18 * Math.sin(x * 5.1 + y * 3.7) * Math.cos(z * 4.3 - x * 2.1);
    p.setXYZ(i, x * n * 1.08, y * n * 0.82, z * n);
  }
  for (let i = 0; i < p.count; i += 3) {
    const k = 0.42 + 0.14 * Math.abs(Math.sin(i * 12.9898));
    for (let q = 0; q < 3; q++) col.push(k * 1.05, k, k * 0.94);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', p);
  g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
  g.computeBoundingSphere();
  return g;
}

function barrelGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  const N = 10, r = 0.45, h = 1.0;
  for (let k = 0; k < N; k++) {
    const a0 = (k / N) * Math.PI * 2, a1 = ((k + 1) / N) * Math.PI * 2;
    const x0 = Math.cos(a0) * r, z0 = Math.sin(a0) * r, x1 = Math.cos(a1) * r, z1 = Math.sin(a1) * r;
    b.quad([x0, 0, z0], [x1, 0, z1], [x1, h * 0.7, z1], [x0, h * 0.7, z0], PC.yellow);
    b.quad([x0, h * 0.7, z0], [x1, h * 0.7, z1], [x1, h * 0.82, z1], [x0, h * 0.82, z0], PC.black);
    b.quad([x0, h * 0.82, z0], [x1, h * 0.82, z1], [x1, h, z1], [x0, h, z0], PC.yellow);
    b.tri([0, h, 0], [x1, h, z1], [x0, h, z0], PC.yellow);
  }
  return b.geometry();
}

let kit: PassKit | null = null;

export function passKit(ctx: GameContext): PassKit {
  if (kit) return kit;
  const blk = new GeoB();
  blk.box(0, 0.5, 0, 0.5, 0.5, 0.5, PC.white, [1, 1, 1]);
  const signBase = sharedMaterial('pass.sign', () => new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.6, metalness: 0, side: THREE.DoubleSide }));
  const snow = sharedMaterial('pass.snow', () => new THREE.MeshStandardMaterial({ color: 0xf4f7ff, roughness: 0.95, metalness: 0, transparent: true, opacity: 0.85, depthWrite: false }));
  kit = {
    mat: worksKit(ctx).mat,
    block: blk.geometry(),
    rock: rockGeometry(),
    barrel: barrelGeometry(),
    signBase,
    snow,
  };
  warmMaterials(ctx, [
    { material: kit.mat, instanced: 'color', geometry: kit.block, shadow: true },
    { material: kit.mat, instanced: true, geometry: kit.rock, shadow: true },
    { material: kit.snow, instanced: true, geometry: kit.rock },
  ]);
  return kit;
}
