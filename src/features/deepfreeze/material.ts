import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * T4-N09 · Deep Freeze materials (one of each, made once, warmed at init).
 *  - SOLID ice (chunks, ridges): flat-shaded glossy white-blue with a fake subsurface on grazing faces.
 *  - SHELL: the translucent frost shell over a frozen car / prop (fresnel rim, frost sparkle, inner blue).
 *  - WAVE: the frozen tsunami: smooth, vertex colours (thick = deep green-blue, thin lip = bright cyan, crest =
 *    frozen foam white) + subsurface + glints, snow on the up-facing parts (env.patchMaterial).
 */

const SSS = /* glsl */ `
  {
    float graze = 1.0 - abs(dot(normalize(vViewPosition), normal));
    float side = 1.0 - abs(normal.y) * 0.55;
    totalEmissiveRadiance += vec3(0.07, 0.28, 0.42) * (0.35 + 0.95 * graze * graze) * side * (1.0 - 0.75 * uNight);
  }`;

export function makeSolidIce(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ color: 0xe4f4ff, roughness: 0.16, metalness: 0.0, flatShading: true });
  m.name = 'deepfreeze.solid';
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uNight;')
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${SSS}`);
  };
  m.customProgramCacheKey = () => 'gca-deepfreeze-solid';
  return m;
}

export function makeShellIce(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({
    color: 0xd6f1ff,
    roughness: 0.08,
    metalness: 0.05,
    transparent: true,
    opacity: 0.5,
    depthWrite: false,
    emissive: 0x2a7fa8,
    emissiveIntensity: 0.3,
    flatShading: true,
  });
  m.name = 'deepfreeze.shell';
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vFrostP;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvFrostP = position * 3.1;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nvarying vec3 vFrostP;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
  {
    float f = 1.0 - abs(dot(normalize(vViewPosition), normal));
    vec3 q = floor(vFrostP * 4.0);
    float sp = fract(sin(dot(q, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
    float tw = step(0.965, sp) * (0.5 + 0.5 * sin(uTime * 6.0 + sp * 40.0));
    totalEmissiveRadiance += vec3(0.5, 0.9, 1.1) * (f * f * 0.85 + 0.12) + vec3(1.2) * tw;
    diffuseColor.a = clamp(diffuseColor.a + f * 0.4, 0.0, 0.92);
  }`,
      );
  };
  m.customProgramCacheKey = () => 'gca-deepfreeze-shell';
  return m;
}

export function makeWaveIce(ctx: GameContext): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.1, metalness: 0.0, side: THREE.DoubleSide });
  m.name = 'deepfreeze.wave';
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    shader.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    shader.uniforms.uOrigin = GLOBAL_UNIFORMS.uOrigin;
    shader.uniforms.uSeam = WAVE_UNIFORMS.uSeam;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aThin;\nvarying float vThin;\nvarying vec3 vWP;\nuniform vec3 uOrigin;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvThin = aThin;\nvWP = (modelMatrix * vec4(position, 1.0)).xyz + uOrigin;');
    shader.fragmentShader = shader.fragmentShader
      // T0 hook (Z13): no `uniform float uTime` here: env.patchMaterial (below) declares it → "redefinition" compile error
      .replace('#include <common>', '#include <common>\nuniform float uNight;\nuniform vec4 uSeam;\nvarying float vThin;\nvarying vec3 vWP;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
  {
    float graze = 1.0 - abs(dot(normalize(vViewPosition), normal));
    float day = 1.0 - 0.7 * uNight;
    // frozen streaks (flow lines) and trapped debris shadows
    float st = sin(vWP.y * 0.9 + sin(vWP.x * 0.05 + vWP.z * 0.04) * 6.0) * 0.5 + 0.5;
    vec2 cell = floor(vWP.xz / 7.0 + vec2(vWP.y * 0.11));
    float dh = fract(sin(dot(cell, vec2(41.3, 289.1))) * 13758.55);
    float trapped = step(0.93, dh) * (1.0 - vThin) * 0.55;
    diffuseColor.rgb *= 1.0 - trapped;
    totalEmissiveRadiance += vec3(0.05, 0.32, 0.4) * (0.4 + 1.1 * graze * graze) * day * (1.0 - trapped);
    totalEmissiveRadiance += vec3(0.25, 0.85, 1.0) * vThin * (0.55 + 0.25 * st) * day;
    // the crack seam (thaw / big hit): a glowing line racing along the wave
    if (uSeam.w > 0.0) {
      float s = abs(sin(vWP.x * 0.021 + vWP.z * 0.017) * 9.0 - (vWP.y - uSeam.y) * 0.35);
      totalEmissiveRadiance += vec3(0.5, 1.3, 1.8) * uSeam.w * (1.0 - smoothstep(0.0, 0.6, s)) * 2.5;
    }
  }`,
      );
  };
  m.customProgramCacheKey = () => 'gca-deepfreeze-wave';
  ctx.env.patchMaterial?.(m, 'ground');
  return m;
}

/** The wave's crack seam: y = the seam height (m), w = glow 0..1. */
export const WAVE_UNIFORMS = { uSeam: { value: new THREE.Vector4(0, 0, 0, 0) } };

/** The faceted rounded box used by shells (radius ~1 on each axis: scale it by the half extents). */
export function shellGeometry(): THREE.BufferGeometry {
  const g = new THREE.IcosahedronGeometry(1, 1);
  const p = g.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const m = Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) || 1;
    // 70 % cube, 30 % sphere: a rounded faceted block; tiny seeded jitter
    const j = 1 + 0.06 * Math.sin(i * 12.9898 + x * 7.1);
    p.setXYZ(i, (x / m * 0.7 + x * 0.3) * j, (y / m * 0.7 + y * 0.3) * j, (z / m * 0.7 + z * 0.3) * j);
  }
  const ng = g.toNonIndexed();
  g.dispose();
  ng.computeVertexNormals();
  return ng;
}

/** A faceted ice chunk (≈ unit size). */
export function chunkGeometry(): THREE.BufferGeometry {
  const g = new THREE.IcosahedronGeometry(0.6, 0);
  const p = g.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    const k = 0.75 + 0.5 * Math.abs(Math.sin(i * 7.31));
    p.setXYZ(i, p.getX(i) * k * 1.25, p.getY(i) * k * 0.8, p.getZ(i) * k);
  }
  const ng = g.toNonIndexed();
  g.dispose();
  ng.computeVertexNormals();
  return ng;
}
