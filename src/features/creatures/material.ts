import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { CREATURES } from './config';

/**
 * C06 · ONE material for every creature (skinned Striders / sky whales, instanced sea whales): vertex colours, flat
 * shading, plus a per-vertex `aGlow` (0..1) that adds emissive = albedo × glow × uCrGlow (lantern, eyes, windows,
 * bioluminescent spots). uCrGlow rises at night (uNight). Programs: skinned + instanced variants (warmed at init).
 */
const uGlow = { value: 0.35 };
let mat: THREE.MeshStandardMaterial | null = null;

export function creatureMaterial(): THREE.MeshStandardMaterial {
  if (mat) return mat;
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.84, metalness: 0, flatShading: true });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uCrGlow = uGlow;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aGlow;\nvarying float vCrGlow;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvCrGlow = aGlow;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uCrGlow;\nvarying float vCrGlow;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += diffuseColor.rgb * vCrGlow * uCrGlow;');
  };
  m.customProgramCacheKey = () => 'c06-creature-v1';
  mat = m;
  return m;
}

/** Once per frame: the glow follows the night. */
export function updateCreatureGlow(): void {
  uGlow.value = CREATURES.glow + CREATURES.glowNight * GLOBAL_UNIFORMS.uNight.value;
}

/** Additive beam material (lantern / mouth beams), shared. */
let beamMat: THREE.MeshBasicMaterial | null = null;
let beamCore: THREE.MeshBasicMaterial | null = null;
export function beamMaterials(): { outer: THREE.MeshBasicMaterial; core: THREE.MeshBasicMaterial } {
  if (!beamMat || !beamCore) {
    beamMat = new THREE.MeshBasicMaterial({ color: CREATURES.beam.color, transparent: true, opacity: 0.42, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
    beamCore = new THREE.MeshBasicMaterial({ color: 0xfff6e0, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
  }
  return { outer: beamMat, core: beamCore };
}

export function disposeCreatureMaterials(): void {
  mat?.dispose();
  mat = null;
  beamMat?.dispose();
  beamCore?.dispose();
  beamMat = beamCore = null;
}
