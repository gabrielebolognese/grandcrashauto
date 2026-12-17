import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * S10 · Park materials (made once per session, kept alive: never dispose a warm-up material).
 *  - `parkMaterial`: vertex colours + `aGlow` (bulbs, neon trims: a little by day, bright at night). DoubleSide (thin
 *    rails, awnings and gondola shells are seen from both sides). Used by the static mesh AND the parts BatchedMesh.
 *  - `mascotMaterial`: glossy vinyl with an inflation wobble (uPress) and a deflate crumple (uCrumple); one material per
 *    mascot (own uniforms), one program for all (same cache key).
 */

let park: THREE.MeshStandardMaterial | null = null;

export function parkMaterial(): THREE.MeshStandardMaterial {
  if (park) return park;
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.12, side: THREE.DoubleSide });
  m.name = 'themepark';
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    sh.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aGlow;\nvarying float vGlow;\nvarying float vGP;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = aGlow;\nvGP = position.x + position.y * 0.7 + position.z;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vGlow;\nvarying float vGP;\nuniform float uNight;\nuniform float uTime;')
      .replace(
        '#include <emissivemap_fragment>',
        /* glsl */ `#include <emissivemap_fragment>
// chasing bulbs: glow > 1.5 blinks in a slow chase along the world position
float gk = vGlow > 1.5 ? 0.55 + 0.45 * step(0.0, sin(uTime * 5.0 + vGP * 0.9)) : 1.0;
totalEmissiveRadiance += diffuseColor.rgb * min(vGlow, 1.0) * gk * (0.25 + 2.4 * uNight);`,
      );
  };
  m.customProgramCacheKey = () => 'themepark-v1';
  park = m;
  return m;
}

export interface MascotUniforms {
  uPress: { value: number };
  uCrumple: { value: number };
  uSeed: { value: number };
}

export function mascotMaterial(u: MascotUniforms): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.28, metalness: 0.0 });
  m.name = 'themepark-mascot';
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uPress = u.uPress;
    sh.uniforms.uCrumple = u.uCrumple;
    sh.uniforms.uSeed = u.uSeed;
    sh.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uPress;\nuniform float uCrumple;\nuniform float uSeed;\nuniform float uTime;')
      .replace(
        '#include <begin_vertex>',
        /* glsl */ `#include <begin_vertex>
float tw = uTime + uSeed;
// inflation pressure: slow breathing bulges
float wob = sin(tw * 1.7 + position.y * 0.35) * 0.5 + sin(tw * 2.3 + position.x * 0.41 + position.z * 0.3) * 0.5;
transformed += normal * wob * 0.035 * uPress * length(position) * 0.1;
// deflating: wrinkles + sag
float cr = sin(position.x * 1.9 + tw * 7.0) * sin(position.y * 2.3 - tw * 5.0) * sin(position.z * 1.7 + tw * 3.0);
transformed += normal * cr * uCrumple * 0.9;
transformed.y -= uCrumple * max(0.0, position.y) * 0.25;`,
      );
  };
  m.customProgramCacheKey = () => 'themepark-mascot-v1';
  return m;
}
