import * as THREE from 'three';

/**
 * Y03 · the boulder's look: a unit low-poly icosphere (detail 3, 1280 faces, flat shaded), displaced by a smooth
 * deterministic noise (the same position → the same offset, so the non-indexed faces stay closed), vertex-coloured
 * rock (warm greys, sandy strata, lichen on the crown) with glowing veins (`aVein` 1 along ridge lines) whose emissive
 * pulses after hard landings. ONE shared geometry (scaled per boulder); a material per boulder (its own glow) sharing
 * ONE program (customProgramCacheKey).
 */

// Smooth "sine noise": a few plane waves with seeded directions (cheap, deterministic, no lattice seams).
const WAVES: number[] = [];
{
  let s = 0x2f6b1d;
  const r = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < 14; i++) {
    const z = r() * 2 - 1, t = r() * Math.PI * 2, q = Math.sqrt(1 - z * z);
    const f = 1.3 * Math.pow(1.75, i % 7);
    WAVES.push(q * Math.cos(t), z, q * Math.sin(t), f, r() * 6.283, 1 / Math.pow(1.9, i % 7));
  }
}
function noise(x: number, y: number, z: number, from: number, to: number): number {
  let v = 0;
  for (let i = from; i < to; i++) {
    const o = i * 6;
    v += Math.sin((x * WAVES[o] + y * WAVES[o + 1] + z * WAVES[o + 2]) * WAVES[o + 3] + WAVES[o + 4]) * WAVES[o + 5];
  }
  return v;
}

let shared: THREE.BufferGeometry | null = null;

/** The shared unit boulder geometry (radius ≈ 1; never dispose it while a boulder lives). */
export function boulderGeometry(): THREE.BufferGeometry {
  if (shared) return shared;
  const ico = new THREE.IcosahedronGeometry(1, 3);
  const g = ico.toNonIndexed();
  ico.dispose();
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const n = pos.count;
  const col = new Float32Array(n * 3);
  const vein = new Float32Array(n);
  const c = new THREE.Color();
  const rock = [new THREE.Color(0xa89a8c), new THREE.Color(0x8d8178), new THREE.Color(0xc2b29d), new THREE.Color(0x7a7068)];
  const lichen = new THREE.Color(0x9aa874);
  const veinC = new THREE.Color(0x4a3a36);
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    // big lumps + crags, flattened a touch (a boulder, not a ball): radius 0.86..1.1
    const big = noise(x, y, z, 0, 3) * 0.07;
    const crag = noise(x, y, z, 3, 7) * 0.035;
    const r = 1 + big + crag;
    pos.setXYZ(i, x * r, y * r * 0.94, z * r);
    // strata + patches
    const strata = Math.sin(y * 9 + noise(x, y, z, 7, 9) * 2.2);
    const k = strata > 0.55 ? 2 : big > 0.04 ? 0 : crag < -0.02 ? 3 : 1;
    c.copy(rock[k]);
    if (y > 0.55 && noise(x, y, z, 9, 11) > 0.15) c.lerp(lichen, 0.55);
    // veins: thin ridge lines of a second noise
    const vn = Math.abs(noise(x * 1.7, y * 1.7, z * 1.7, 10, 14));
    const isVein = vn < 0.05 ? 1 : 0;
    if (isVein) c.copy(veinC);
    vein[i] = isVein;
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aVein', new THREE.BufferAttribute(vein, 1));
  g.computeVertexNormals();
  g.computeBoundingSphere();
  shared = g;
  return g;
}

const VEIN_KEY = 'y03-boulder-vein';
function patch(shader: THREE.WebGLProgramParametersWithUniforms): void {
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nattribute float aVein;\nvarying float vVein;')
    .replace('#include <begin_vertex>', '#include <begin_vertex>\nvVein = aVein;');
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', '#include <common>\nvarying float vVein;')
    .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance *= vVein;');
}

/** A boulder material: vertex colours, flat shading, emissive veins (set `emissiveIntensity` for the glow). */
export function boulderMaterial(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({
    vertexColors: true,
    flatShading: true,
    roughness: 0.93,
    metalness: 0,
    emissive: new THREE.Color(0xff6a2a),
    emissiveIntensity: 0,
  });
  m.onBeforeCompile = patch;
  m.customProgramCacheKey = () => VEIN_KEY;
  m.name = 'boulder';
  return m;
}
