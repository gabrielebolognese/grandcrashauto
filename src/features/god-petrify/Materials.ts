import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { sharedMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { MATS, type PetMat } from './config';

/**
 * T2-N13 · the four petrify materials (MeshStandardMaterial + a world-space pattern from `uOrigin`-aware positions):
 * marble (cream, lilac veins), gold (metal, hammered sparkle), glass (pale blue, fresnel rim, 0.55 opacity), ice (frost
 * noise, cold rim). Three families per material, all shared (their dispose() is a no-op, so an owner disposing a
 * petrified mesh never kills them): `mesh` (swapped onto petrified meshes + merged statues), `crack` (the thaw: bright
 * fracture lines crawl in with uCrack), `inst` (white base, instance colours carry the tint: frozen fireball lumps and
 * shards). `hidden` = material.visible false (originals of a merged statue).
 */

const BASE: Record<PetMat, { color: number; roughness: number; metalness: number; opacity: number; emissive: number }> = {
  marble: { color: 0xefe9df, roughness: 0.42, metalness: 0, opacity: 1, emissive: 0x000000 },
  gold: { color: 0xffcf5a, roughness: 0.25, metalness: 1, opacity: 1, emissive: 0x2a1800 },
  glass: { color: 0xbfe6ff, roughness: 0.06, metalness: 0.1, opacity: 0.55, emissive: 0x05101a },
  ice: { color: 0xdff3ff, roughness: 0.2, metalness: 0, opacity: 0.88, emissive: 0x06121c },
};

/** Per material: the thaw crack progress (0..1), written by Petrify. */
export const CRACK: Record<PetMat, { value: number }> = { marble: { value: 0 }, gold: { value: 0 }, glass: { value: 0 }, ice: { value: 0 } };

const KIND_INDEX: Record<PetMat, number> = { marble: 0, gold: 1, glass: 2, ice: 3 };

const NOISE = /* glsl */ `
varying vec3 vPetW;
float petH(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float petN(vec3 x) {
  vec3 i = floor(x); vec3 f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(petH(i), petH(i + vec3(1,0,0)), f.x), mix(petH(i + vec3(0,1,0)), petH(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(petH(i + vec3(0,0,1)), petH(i + vec3(1,0,1)), f.x), mix(petH(i + vec3(0,1,1)), petH(i + vec3(1,1,1)), f.x), f.y), f.z);
}
float petF(vec3 p) { return petN(p) * 0.55 + petN(p * 2.07) * 0.3 + petN(p * 4.3) * 0.15; }
`;

function patch(m: THREE.MeshStandardMaterial, kind: PetMat, crack: boolean, inst: boolean): void {
  const k = KIND_INDEX[kind];
  m.defines = { ...(m.defines ?? {}), PET_KIND: k, ...(crack ? { PET_CRACK: 1 } : {}) };
  m.customProgramCacheKey = () => `petrify.${k}.${crack ? 1 : 0}.${inst ? 1 : 0}`;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uOrigin = GLOBAL_UNIFORMS.uOrigin;
    sh.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    sh.uniforms.uCrack = CRACK[kind];
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vPetW;\nuniform vec3 uOrigin;')
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
  vec4 petWp = vec4(transformed, 1.0);
  #ifdef USE_INSTANCING
  petWp = instanceMatrix * petWp;
  #endif
  petWp = modelMatrix * petWp;
  vPetW = petWp.xyz + uOrigin;`,
      );
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\n${NOISE}\nuniform float uTime;\nuniform float uCrack;`)
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
  float petn = petF(vPetW * 0.9);
  #if PET_KIND == 0
    float vein = abs(sin((vPetW.x * 0.7 + vPetW.y * 0.45 + vPetW.z * 0.3 + petn * 5.5) * 1.6));
    float vv = pow(1.0 - vein, 10.0) + 0.35 * pow(1.0 - abs(sin((vPetW.z * 1.3 - vPetW.y + petn * 3.0) * 2.2)), 16.0);
    diffuseColor.rgb = mix(diffuseColor.rgb * (0.94 + 0.1 * petn), vec3(0.62, 0.55, 0.78), clamp(vv, 0.0, 1.0) * 0.7);
  #elif PET_KIND == 1
    diffuseColor.rgb *= 0.82 + 0.36 * petn;
  #elif PET_KIND == 2
    diffuseColor.rgb *= 0.9 + 0.2 * petn;
  #else
    float frost = smoothstep(0.42, 0.82, petF(vPetW * 2.3));
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1.0), frost * 0.65);
  #endif`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
  {
    vec3 petV = normalize(vViewPosition);
    float petFr = pow(1.0 - clamp(abs(dot(normalize(normal), petV)), 0.0, 1.0), 3.0);
    // sparkle: hashed facets that blink (glass / gold / ice)
    float petS = petH(floor(vPetW * 7.0) + floor(uTime * 2.5));
    float spark = step(0.992, petS);
    #if PET_KIND == 1
      totalEmissiveRadiance += vec3(1.0, 0.85, 0.45) * (spark * 2.5 + petFr * 0.25);
    #elif PET_KIND == 2
      diffuseColor.a = mix(diffuseColor.a, 1.0, petFr);
      totalEmissiveRadiance += vec3(0.75, 0.9, 1.0) * (petFr * 0.55 + spark * 3.0);
    #elif PET_KIND == 3
      diffuseColor.a = mix(diffuseColor.a, 1.0, petFr * 0.8);
      totalEmissiveRadiance += vec3(0.7, 0.88, 1.0) * (petFr * 0.35 + spark * 1.5);
    #else
      totalEmissiveRadiance += vec3(0.9, 0.85, 1.0) * petFr * 0.08;
    #endif
    #ifdef PET_CRACK
      float cn = petF(vPetW * 1.7 + 11.0);
      float edge = abs(fract(cn * 6.0) - 0.5);
      float w = 0.02 + 0.12 * uCrack;
      float line = (1.0 - smoothstep(0.0, w, edge)) * smoothstep(0.0, 0.25, uCrack);
      totalEmissiveRadiance += vec3(1.0, 0.92, 0.7) * line * (2.0 + 4.0 * uCrack);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1.0), line * 0.5);
    #endif
  }`,
      );
  };
  m.needsUpdate = true;
}

function make(kind: PetMat, crack: boolean, inst: boolean): THREE.MeshStandardMaterial {
  const b = BASE[kind];
  const m = new THREE.MeshStandardMaterial({
    color: inst ? 0xffffff : b.color,
    roughness: b.roughness,
    metalness: b.metalness,
    emissive: b.emissive,
    transparent: b.opacity < 1,
    opacity: b.opacity,
    envMapIntensity: kind === 'gold' ? 1.6 : 1.2,
  });
  if (b.opacity < 1) m.depthWrite = kind === 'ice';
  patch(m, kind, crack, inst);
  return m;
}

export function petMaterial(kind: PetMat): THREE.MeshStandardMaterial {
  return sharedMaterial(`petrify.mesh.${kind}`, () => make(kind, false, false));
}

export function crackMaterial(kind: PetMat): THREE.MeshStandardMaterial {
  return sharedMaterial(`petrify.crack.${kind}`, () => make(kind, true, false));
}

export function instMaterial(kind: PetMat): THREE.MeshStandardMaterial {
  return sharedMaterial(`petrify.inst.${kind}`, () => make(kind, false, true));
}

export function hiddenMaterial(): THREE.Material {
  return sharedMaterial('petrify.hidden', () => {
    const m = new THREE.MeshBasicMaterial({ color: 0xffffff });
    m.visible = false;
    return m;
  });
}

/** The pulse shell / aim preview: additive fresnel bubble (one material per use: their uniforms differ). */
export function shellMaterial(color: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(color) }, uAlpha: { value: 0 }, uTime: GLOBAL_UNIFORMS.uTime },
    vertexShader: /* glsl */ `
      varying vec3 vN; varying vec3 vV;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vN = normalize(normalMatrix * normal); vV = -mv.xyz;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor; uniform float uAlpha; uniform float uTime;
      varying vec3 vN; varying vec3 vV;
      void main() {
        float f = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 2.2);
        float band = 0.5 + 0.5 * sin(vN.y * 40.0 + uTime * 6.0);
        gl_FragColor = vec4(uColor * (0.25 + 1.6 * f) * (0.85 + 0.15 * band), (0.08 + 0.92 * f) * uAlpha);
      }`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
}

/** Compile every program behind the loading bar (meshes, merged statues, instanced lumps / shards, the thaw). */
export function warmPetrify(ctx: GameContext, extra: THREE.Material[], instanced: THREE.Material[]): void {
  const items: Parameters<typeof warmMaterials>[1] = [];
  for (const k of MATS) {
    items.push(
      { material: petMaterial(k), shadow: true },
      { material: petMaterial(k), instanced: true }, // real shards buried in the Z05 graveyard
      { material: crackMaterial(k) },
      { material: instMaterial(k), instanced: 'color', shadow: true },
    );
  }
  for (const m of extra) items.push({ material: m });
  for (const m of instanced) items.push({ material: m, instanced: true });
  warmMaterials(ctx, items);
}
