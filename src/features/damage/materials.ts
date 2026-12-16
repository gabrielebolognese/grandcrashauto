import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { DAMAGE } from './config';
import type { DebrisLook } from './types';

/**
 * Shared debris / rubble material: instance colour × baked face shade, per-instance `aLook` =
 * (roughness, metalness | 2 + self-glow, hot 0..1, birth time in uTime seconds). Hot pieces glow molten orange through
 * a cell-noise "crack" mask and cool over CONFIG.features.damage.debris.hotTime; glossy/metal looks get a fake sky
 * reflection (the world scene has no env map).
 */
export const HOT_TIME = { value: 6 };

export function createDebrisMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0, color: 0xffffff });
  mat.name = 'damage-debris';
  mat.onBeforeCompile = (shader) => {
    HOT_TIME.value = DAMAGE.debris.hotTime;
    shader.uniforms.uDTime = GLOBAL_UNIFORMS.uTime;
    shader.uniforms.uDHot = HOT_TIME;
    shader.uniforms.uDFog = GLOBAL_UNIFORMS.uFogColor;
    shader.uniforms.uDNight = GLOBAL_UNIFORMS.uNight;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec4 aLook;
uniform float uDTime; uniform float uDHot;
varying vec4 vLook; varying float vHeat; varying vec3 vObjP;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
vLook = aLook;
vObjP = position;
vHeat = aLook.z * pow(1.0 - clamp((uDTime - aLook.w) / max(0.1, uDHot), 0.0, 1.0), 1.6);`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform vec3 uDFog; uniform float uDNight;
varying vec4 vLook; varying float vHeat; varying vec3 vObjP;
float dHash(vec3 p){ p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
diffuseColor.rgb *= 0.9 + dHash(floor(vObjP * 7.0 + 3.0)) * 0.16;
diffuseColor.rgb *= 1.0 - 0.55 * clamp(vHeat * 1.4, 0.0, 1.0);`,
      )
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = clamp(vLook.x, 0.04, 1.0);')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = vLook.y >= 1.5 ? 0.0 : clamp(vLook.y, 0.0, 1.0);')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
{
  float crack = smoothstep(0.35, 0.95, dHash(floor(vObjP * 5.0 + 0.5)));
  vec3 hotC = mix(vec3(0.9, 0.12, 0.01), vec3(1.0, 0.62, 0.18), clamp(vHeat * 1.2, 0.0, 1.0));
  totalEmissiveRadiance += hotC * vHeat * (1.2 + 3.5 * crack) * 1.6;
  float selfGlow = max(vLook.y - 2.0, 0.0);
  totalEmissiveRadiance += diffuseColor.rgb * selfGlow * (0.6 + uDNight * 1.5);
}`,
      )
      .replace(
        '#include <opaque_fragment>',
        `{
  vec3 vd = normalize(vViewPosition);
  vec3 rv = reflect(-vd, normal);
  vec3 rw = (vec4(rv, 0.0) * viewMatrix).xyz;
  float fres = 0.08 + 0.92 * pow(1.0 - clamp(dot(normal, vd), 0.0, 1.0), 4.0);
  vec3 sky = mix(uDFog * 1.05, vec3(0.42, 0.66, 0.92), clamp(rw.y * 1.6, 0.0, 1.0));
  sky = mix(vec3(0.33, 0.33, 0.38), sky, smoothstep(-0.08, 0.04, rw.y));
  sky *= 1.0 - uDNight * 0.88;
  float met = vLook.y >= 1.5 ? 0.0 : clamp(vLook.y, 0.0, 1.0);
  float gloss = (1.0 - smoothstep(0.08, 0.45, vLook.x)) * 0.75 + met * 0.3;
  outgoingLight = mix(outgoingLight, sky * mix(vec3(1.0), diffuseColor.rgb * 1.4, met), clamp(gloss * fres, 0.0, 0.85));
}
#include <opaque_fragment>`,
      );
  };
  mat.customProgramCacheKey = () => 'damage-debris-v1';
  return mat;
}

/** Per-look defaults: albedo, roughness, metalness, self-glow, physics surface material. */
export interface LookInfo {
  color: number;
  rough: number;
  metal: number;
  glow: number;
  surface: 'concrete' | 'metal' | 'glass' | 'wood' | 'foliage' | 'flesh' | 'rock' | 'dirt' | 'plastic' | 'snow';
  density: number;
}

const L = (color: number, rough: number, metal: number, glow: number, surface: LookInfo['surface'], density = 1): LookInfo => ({ color, rough, metal, glow, surface, density });

export const LOOKS: Record<DebrisLook, LookInfo> = {
  concrete: L(0xb9b3a8, 0.92, 0, 0, 'concrete'),
  brick: L(0xb4644a, 0.9, 0, 0, 'concrete'),
  stone: L(0x9d968b, 0.88, 0, 0, 'rock', 1.1),
  glass: L(0xc4ecf4, 0.05, 0.25, 0, 'glass', 0.9),
  wood: L(0x8b5b37, 0.85, 0, 0, 'wood', 0.55),
  metal: L(0x8f969e, 0.35, 0.75, 0, 'metal', 1.4),
  foliage: L(0x4f9a5a, 0.95, 0, 0, 'foliage', 0.3),
  crystal: L(0xb8a6e8, 0.08, 0.1, 0.35, 'glass', 0.9),
  ice: L(0xd9f1ff, 0.06, 0.05, 0, 'snow', 0.8),
  flesh: L(0xc98a7a, 0.7, 0, 0, 'flesh', 0.9),
  soft: L(0xe3d4c2, 0.95, 0, 0, 'plastic', 0.4),
  bone: L(0xeee6d2, 0.6, 0, 0, 'rock', 0.8),
  candy: L(0xff9ec4, 0.25, 0, 0.08, 'plastic', 0.6),
  neon: L(0x40f0ff, 0.3, 0, 1, 'glass', 0.8),
  facade: L(0xd8cfc2, 0.85, 0, 0, 'concrete'),
  dirt: L(0x7a6248, 0.98, 0, 0, 'dirt', 0.9),
  paint: L(0xff7a6b, 0.45, 0.2, 0, 'metal', 1.2),
  voxel: L(0x6fbf5a, 0.9, 0, 0, 'dirt', 0.9),
  ash: L(0x3b3735, 1, 0, 0, 'dirt', 0.5),
};
