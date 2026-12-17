import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * E06 · materials.
 *  - ICE: MeshStandard (vertex colours) + a fake subsurface (blue glow on grazing faces, dimmed at night) + crack
 *    glow: the BatchedMesh instance colour's ALPHA above 1 lights the piece cyan (vIceGlow), the RGB stays a tint.
 *    Then `env.patchMaterial(mat, 'ground')` adds wetness / snow (chained onBeforeCompile).
 *  - CRACKS: additive ribbons; each vertex carries the time it lights (aT) and a life (aL): the crack races along
 *    an edge (discard while uTime < aT), flares, then glows down; uFade kills a front's set at once.
 *  - CLEAR: the clear-ice block around a frozen secret (transparent, fresnel rim, inner glow).
 */

export const ICE_UNIFORMS = {
  uIceSSS: { value: new THREE.Color(0.1, 0.35, 0.55) },
};

export function makeIceMaterial(ctx: GameContext): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.32, metalness: 0.0, flatShading: true });
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uIceSSS = ICE_UNIFORMS.uIceSSS;
    shader.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vIceGlow;')
      .replace('#include <color_vertex>', '#include <color_vertex>\n#if defined( USE_COLOR ) || defined( USE_BATCHING_COLOR )\n  vIceGlow = max(0.0, vColor.a - 1.0);\n  vColor.a = 1.0;\n#else\n  vIceGlow = 0.0;\n#endif');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vIceGlow;\nuniform vec3 uIceSSS;\nuniform float uNight;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
  {
    float graze = 1.0 - abs(dot(normalize(vViewPosition), normal));
    float side = 1.0 - abs(normal.y) * 0.6;
    totalEmissiveRadiance += uIceSSS * (0.35 + 0.9 * graze * graze) * side * (1.0 - 0.75 * uNight);
    totalEmissiveRadiance += vec3(0.35, 0.95, 1.25) * vIceGlow * 2.2;
  }`,
      );
  };
  m.customProgramCacheKey = () => 'gca-ice-e06';
  ctx.env.patchMaterial?.(m, 'ground');
  return m;
}

export function makeCrackMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { uTime: { value: 0 }, uFade: { value: 1 } },
    vertexShader: `
      attribute float aT;
      attribute float aL;
      varying float vT;
      varying float vL;
      void main() {
        vT = aT;
        vL = aL;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform float uTime;
      uniform float uFade;
      varying float vT;
      varying float vL;
      void main() {
        float age = uTime - vT;
        if (age < 0.0 || age > vL) discard;
        float k = (age < 0.25 ? 1.0 + (0.25 - age) * 8.0 : 1.0) * (1.0 - smoothstep(vL * 0.6, vL, age));
        gl_FragColor = vec4(vec3(0.35, 0.95, 1.0) * k * 1.6 * uFade, 1.0);
      }`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
}

export function makeClearMaterial(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({
    color: 0xc8f0ff,
    roughness: 0.06,
    metalness: 0.1,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    emissive: 0x2a8fb8,
    emissiveIntensity: 0.35,
    side: THREE.DoubleSide,
  });
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
  {
    float f = 1.0 - abs(dot(normalize(vViewPosition), normal));
    totalEmissiveRadiance += vec3(0.45, 0.95, 1.1) * (f * f * 0.9 + 0.25 + 0.15 * sin(uTime * 1.7));
    diffuseColor.a = clamp(diffuseColor.a + f * 0.45, 0.0, 0.9);
  }`,
      );
  };
  m.customProgramCacheKey = () => 'gca-ice-clear';
  return m;
}
