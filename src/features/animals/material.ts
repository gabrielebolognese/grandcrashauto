import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { QN } from './clips';
import type { SpeciesDef } from './species';

/**
 * C05 · animal materials: MeshStandardMaterial (flat shading from derivatives: indexed meshes, no normals) patched
 * with the C01 GPU-skinning technique on our own baked quadruped rows. Per instance:
 *   iAnimA = (rowA0, rowA1, fracA, wB)      current clip: two baked frames + lerp; wB = weight of pose B
 *   iAnimB = (rowB0, rowB1, fracB, liveRow) pose B: the previous clip (crossfade) or, liveRow ≥ 0, a CPU-posed row
 *                                            of uAnimLive (quad ragdolls, the get-up blend out of a ragdoll)
 *   iLook  = (hide sRGB packed, patch sRGB packed, seed 0..1, flags)
 *            flags: bit 0 no horns / antlers · bits 4–7 pattern · bits 8–11 soot (0..15)
 * Patterns run on the bind-space position (stable while the animal moves): Holstein patches, strider stripes, two-tone
 * bellies, wool, appaloosa spots, pig mud. Eyes catch the headlights at night (eyeshine).
 * CHICKEN define: rigid chickens animated here (aSkin.x = part): iAnimA = (walk 0..1, phase, peck 0..1, flap 0..1).
 */
const PARS = /* glsl */ `
uniform highp sampler2D uAnimTex;
uniform highp sampler2D uAnimLive;
uniform vec3 uHornHide;
uniform float uATime;
attribute vec4 aSkin;
attribute vec4 iAnimA;
attribute vec4 iAnimB;
attribute vec4 iLook;
varying vec3 vAP;
varying float vAReg;
varying vec4 vALook;
#ifndef CHICKEN
mat4 aFetch(highp sampler2D t, float row, int bone) {
  ivec2 uv = ivec2(bone * 3, int(row + 0.5));
  vec4 a = texelFetch(t, uv, 0);
  vec4 b = texelFetch(t, uv + ivec2(1, 0), 0);
  vec4 c = texelFetch(t, uv + ivec2(2, 0), 0);
  return mat4(a.x, b.x, c.x, 0.0, a.y, b.y, c.y, 0.0, a.z, b.z, c.z, 0.0, a.w, b.w, c.w, 1.0);
}
mat4 aBone(int bone) {
  mat4 m;
  if (iAnimA.w > 0.998 && iAnimB.w > -0.5) return aFetch(uAnimLive, iAnimB.w, bone);
  m = aFetch(uAnimTex, iAnimA.x, bone);
  if (iAnimA.z > 0.002) m += (aFetch(uAnimTex, iAnimA.y, bone) - m) * iAnimA.z;
  if (iAnimA.w > 0.002) {
    mat4 mb;
    if (iAnimB.w > -0.5) mb = aFetch(uAnimLive, iAnimB.w, bone);
    else {
      mb = aFetch(uAnimTex, iAnimB.x, bone);
      if (iAnimB.z > 0.002) mb += (aFetch(uAnimTex, iAnimB.y, bone) - mb) * iAnimB.z;
    }
    m += (mb - m) * iAnimA.w;
  }
  return m;
}
vec3 aSkinPos() {
  vec3 p = position;
  uint fl = uint(iLook.w + 0.5);
  if (int(aSkin.w + 0.5) == 3 && (fl & 1u) != 0u) p = uHornHide;
  mat4 M0 = aBone(int(aSkin.x + 0.5));
  vec3 sp = (M0 * vec4(p, 1.0)).xyz;
  if (aSkin.z < 0.999) {
    mat4 M1 = aBone(int(aSkin.y + 0.5));
    sp = sp * aSkin.z + (M1 * vec4(p, 1.0)).xyz * (1.0 - aSkin.z);
  }
  return sp;
}
#else
vec3 aRotX(vec3 p, vec3 o, float a) {
  vec3 q = p - o;
  float c = cos(a), s = sin(a);
  return o + vec3(q.x, q.y * c - q.z * s, q.y * s + q.z * c);
}
vec3 aRotZ(vec3 p, vec3 o, float a) {
  vec3 q = p - o;
  float c = cos(a), s = sin(a);
  return o + vec3(q.x * c - q.y * s, q.x * s + q.y * c, q.z);
}
vec3 aSkinPos() {
  vec3 p = position;
  int part = int(aSkin.x + 0.5);
  float walk = iAnimA.x, ph = iAnimA.y * 6.2831853, peck = iAnimA.z, flap = iAnimA.w;
  float seed = iLook.z;
  if (part == 1) {
    // head: bob while walking, peck down at the grain
    p.z += sin(ph * 2.0) * 0.025 * walk;
    p = aRotX(p, vec3(0.0, 0.3, 0.12), peck * 1.25);
  } else if (part == 2 || part == 3) {
    float s = part == 2 ? 1.0 : -1.0;
    float a = flap * (0.7 + 0.8 * sin(uATime * 34.0 + seed * 40.0));
    p = aRotZ(p, vec3(s * 0.09, 0.31, 0.0), s * a);
  } else if (part == 4 || part == 5) {
    float s = part == 4 ? 0.0 : 3.14159265;
    p = aRotX(p, vec3(0.0, 0.17, 0.0), sin(ph + s) * 0.7 * walk * (1.0 - flap));
    if (flap > 0.5) p = aRotX(p, vec3(0.0, 0.17, 0.0), 0.9);
  }
  if (part != 4 && part != 5) p.y += abs(sin(ph)) * 0.025 * walk;
  return p;
}
#endif
`;

const VERT_BEGIN = /* glsl */ `
vec3 transformed = aSkinPos();
vAP = position;
vAReg = aSkin.w;
vALook = iLook;
`;

const FRAG_PARS = /* glsl */ `
uniform vec3 uRegCol[10];
uniform float uManeMode;
uniform float uBellyY;
uniform float uNightA;
varying vec3 vAP;
varying float vAReg;
varying vec4 vALook;
float aRough = 0.85;
vec3 aEmit = vec3(0.0);
vec3 aUnpack(float v) {
  float f = floor(v + 0.5);
  float r = floor(f / 65536.0);
  float g = floor((f - r * 65536.0) / 256.0);
  float b = f - r * 65536.0 - g * 256.0;
  return vec3(r, g, b) / 255.0;
}
vec3 aLin(vec3 c) {
  return mix(c * 0.0773993808, pow(c * 0.9478672986 + 0.0521327014, vec3(2.4)), step(0.04045, c));
}
float aHash(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float aNoise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(aHash(i), aHash(i + vec3(1, 0, 0)), f.x), mix(aHash(i + vec3(0, 1, 0)), aHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(aHash(i + vec3(0, 0, 1)), aHash(i + vec3(1, 0, 1)), f.x), mix(aHash(i + vec3(0, 1, 1)), aHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
vec3 aColor() {
  vec3 hide = aLin(aUnpack(vALook.x));
  vec3 patchC = aLin(aUnpack(vALook.y));
  float seed = vALook.z * 97.0;
  uint fl = uint(vALook.w + 0.5);
  int pat = int((fl >> 4u) & 15u);
  float soot = float((fl >> 8u) & 15u) / 15.0;
  int reg = int(vAReg + 0.5);
  vec3 p = vAP;
  vec3 c = hide;
  if (reg == 0 || reg == 1 || reg == 9) {
#ifdef CHICKEN
    if (reg == 1) c = hide * 0.78;
#else
    if (pat == 1) {
      float n = aNoise(p * 3.1 + seed) * 0.7 + aNoise(p * 7.3 + seed * 1.7) * 0.3;
      c = mix(hide, patchC, step(0.56, n));
    } else if (pat == 2) {
      float w = aNoise(p * 2.2 + seed) * 2.6;
      float s = p.y < uBellyY ? sin(p.y * 34.0 + w) : sin(p.z * 21.0 + p.y * 9.0 + w);
      c = mix(hide, patchC, step(0.05, s));
      if (reg == 1) c = hide;
    } else if (pat == 3) {
      if (reg == 1 || (p.z < -0.35 && p.y > uBellyY && aNoise(p * 4.0 + seed) > 0.62)) c = patchC;
    } else if (pat == 5) {
      float m = 1.0 - smoothstep(-0.3, 0.1, p.z);
      c = mix(hide, patchC, m * step(0.62, aNoise(p * 11.0 + seed)));
    } else if (pat == 6) {
      float m = (1.0 - smoothstep(uBellyY * 0.5, uBellyY * 1.5, p.y)) * smoothstep(0.35, 0.6, aNoise(p * 5.0 + seed));
      c = mix(hide, vec3(0.16, 0.1, 0.06), m * 0.9);
    }
    if (reg == 9) {
      float n = aNoise(p * 26.0 + seed);
      c = patchC * (0.78 + 0.3 * n);
      aRough = 1.0;
    } else if (reg == 1 && pat != 3 && pat != 2) c *= 1.12;
#endif
  } else {
    c = uRegCol[reg];
    if (reg == 6 && uManeMode > 0.5) c = patchC * 0.85;
    if (reg == 2) aRough = 0.55;
    else if (reg == 3) aRough = 0.45;
    else if (reg == 4) {
      aRough = 0.15;
      aEmit = vec3(0.55, 0.85, 0.45) * uNightA * 0.9;
    } else if (reg == 5) aRough = 0.5;
  }
  c *= 1.0 - soot * 0.8;
  return c;
}
`;

export interface AnimalMatOpts {
  tex: THREE.DataTexture;
  live: THREE.DataTexture;
  sp: SpeciesDef | null;
  chicken?: boolean;
  hornHide: THREE.Vector3;
  bellyY: number;
}

const srgbVec = (hex: number): THREE.Vector3 => {
  const c = new THREE.Color().setHex(hex);
  return new THREE.Vector3(c.r, c.g, c.b);
};

/** Shared uniforms for every animal material (the animal clock, night). */
export const ANIMAL_U = { uATime: { value: 0 }, uNightA: { value: 0 } };

export function makeAnimalMaterial(o: AnimalMatOpts): THREE.MeshStandardMaterial {
  const sp = o.sp;
  const col = (hex: number) => srgbVec(hex);
  const reg = [
    col(0xffffff), // hide (unused)
    col(0xffffff), // belly (unused)
    col(o.chicken ? 0xe6a23a : sp?.hoof ?? 0x2a2421),
    col(sp?.horn ?? 0xe8dcc0),
    col(0x0b0908),
    col(o.chicken ? 0xf0b030 : sp?.nose ?? 0x3a2c2c),
    col(o.chicken ? 0xd83a2a : sp?.mane2 ?? 0x2a211c),
    col(0xd8a8a0),
    col(0xeaa8a4),
    col(0xf0ece0),
  ];
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0, flatShading: true });
  if (o.chicken) mat.defines = { CHICKEN: '' };
  const U = {
    uAnimTex: { value: o.tex },
    uAnimLive: { value: o.live },
    uHornHide: { value: o.hornHide },
    uATime: ANIMAL_U.uATime,
    uNightA: ANIMAL_U.uNightA,
    uRegCol: { value: reg },
    uManeMode: { value: sp && (sp.id === 'horse' || sp.id === 'strider') ? 1 : 0 },
    uBellyY: { value: o.bellyY },
  };
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, U);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>\n${PARS}`)
      .replace('#include <beginnormal_vertex>', 'vec3 objectNormal = vec3(0.0, 1.0, 0.0);')
      .replace('#include <begin_vertex>', VERT_BEGIN);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb = aColor();')
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = aRough;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += aEmit;');
  };
  mat.customProgramCacheKey = () => (o.chicken ? 'gca.animals.chicken.1' : 'gca.animals.quad.1');
  return mat;
}

/** Blob shadows: a soft dark disc per animal (instanceColor.r = strength). */
export function makeBlobMaterial(): THREE.MeshBasicMaterial {
  const mat = new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, depthWrite: false, opacity: 1 });
  mat.polygonOffset = true;
  mat.polygonOffsetFactor = -2;
  mat.polygonOffsetUnits = -4;
  mat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vBlobUv;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvBlobUv = position.xz * 2.0;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vBlobUv;')
      .replace('#include <color_fragment>', '#include <color_fragment>\nfloat bl = 1.0 - smoothstep(0.25, 1.0, length(vBlobUv));\ndiffuseColor = vec4(0.04, 0.035, 0.06, bl * bl * 0.55 * vColor.r);');
  };
  mat.customProgramCacheKey = () => 'gca.animals.blob.1';
  return mat;
}

/** Night factor for the eyeshine (read GLOBAL_UNIFORMS.uNight each frame). */
export function syncAnimalUniforms(t: number): void {
  ANIMAL_U.uATime.value = t;
  const n = (GLOBAL_UNIFORMS as unknown as { uNight?: { value: number } }).uNight?.value ?? 0;
  ANIMAL_U.uNightA.value = Math.max(0, Math.min(1, (n - 0.35) / 0.4));
}

export const LIVE_WIDTH = QN * 3;
