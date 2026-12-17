import * as THREE from 'three';

/**
 * T2-N16 · The Void: the ground-erasing shader chunk (pure module: only three). `src/world/env/wet.ts`
 * (`patchMaterial`, T2 hook) adds it to every 'road' / 'ground' material: inside a void the fragment is discarded, a
 * 1.6 m band outside the rim sparkles violet-white (and crumbles pixel by pixel while the void opens / heals / eats).
 *
 * Data: ONE RGBA32F texture 256 × 2 (row 0 = capsule a.x, a.z, b.x, b.z, row 1 = current radius), LOCAL metres, plus
 * per void a box (min x, min z, max x, max z, LOCAL, grown by radius + band) and an info vec4 (first texel, count,
 * glow 0..1). Constant loop bounds with early exits: no defines ever change (no recompiles), uVoidN = 0 = one branch.
 */
export const VOID_MAX = 16;
export const VOID_PRIMS = 256;

const texData = new Float32Array(VOID_PRIMS * 2 * 4);
const tex = new THREE.DataTexture(texData, VOID_PRIMS, 2, THREE.RGBAFormat, THREE.FloatType);
tex.minFilter = THREE.NearestFilter;
tex.magFilter = THREE.NearestFilter;
tex.generateMipmaps = false;
tex.needsUpdate = true;

const boxes: THREE.Vector4[] = [];
const infos: THREE.Vector4[] = [];
for (let i = 0; i < VOID_MAX; i++) {
  boxes.push(new THREE.Vector4(1, 1, -1, -1));
  infos.push(new THREE.Vector4(0, 0, 0, 0));
}

export const VOID_UNIFORMS = {
  uVoidN: { value: 0 },
  uVoidBox: { value: boxes },
  uVoidInfo: { value: infos },
  uVoidTex: { value: tex as THREE.Texture },
};

/** Raw access for the packer (Shapes.ts). */
export const VOID_DATA = { texData, tex, boxes, infos };

/** Fragment declarations (after `#include <common>`). */
export const VOID_GLSL_DECL = /* glsl */ `
uniform float uVoidN;
uniform vec4 uVoidBox[${VOID_MAX}];
uniform vec4 uVoidInfo[${VOID_MAX}];
uniform highp sampler2D uVoidTex;
vec2 gcaVoid(vec2 p) {
  float d = 1e9;
  float g = 0.0;
  int n = int(uVoidN + 0.5);
  for (int i = 0; i < ${VOID_MAX}; i++) {
    if (i >= n) break;
    vec4 b = uVoidBox[i];
    if (p.x < b.x || p.y < b.y || p.x > b.z || p.y > b.w) continue;
    vec4 inf = uVoidInfo[i];
    int s = int(inf.x + 0.5);
    int c = int(inf.y + 0.5);
    float dv = 1e9;
    for (int j = 0; j < 64; j++) {
      if (j >= c) break;
      vec4 sg = texelFetch(uVoidTex, ivec2(s + j, 0), 0);
      float r = texelFetch(uVoidTex, ivec2(s + j, 1), 0).x;
      vec2 pa = p - sg.xy;
      vec2 ba = sg.zw - sg.xy;
      float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-4), 0.0, 1.0);
      dv = min(dv, length(pa - ba * h) - r);
    }
    if (dv < d) {
      d = dv;
      g = inf.z;
    }
  }
  return vec2(d, g);
}
`;

/**
 * Fragment block (needs `vEnvWorld` = world position, LOCAL, and `totalEmissiveRadiance`): runs before the lighting
 * chunk. Discards inside, sparkles the rim band.
 */
export const VOID_GLSL_BLOCK = /* glsl */ `
  if (uVoidN > 0.5) {
    vec2 gcaV = gcaVoid(vEnvWorld.xz);
    if (gcaV.x < 0.0) discard;
    if (gcaV.x < 1.6) {
      float gcaE = gcaV.x / 1.6;
      float gcaH = fract(sin(dot(floor(vEnvWorld.xz * 2.5), vec2(12.9898, 78.233))) * 43758.5453);
      if (gcaH * gcaV.y > gcaE + 0.25) discard;
      float gcaTw = step(0.82, fract(gcaH * 13.0 + uTime * 1.7));
      totalEmissiveRadiance += vec3(0.72, 0.42, 1.0) * (1.0 - gcaE) * (0.5 + gcaV.y * 2.5 + gcaTw * (0.6 + gcaV.y * 3.0));
    }
  }
`;

/** Binds the chunk's uniforms to a compiled shader (onBeforeCompile). */
export function bindVoidUniforms(uniforms: Record<string, THREE.IUniform>): void {
  uniforms.uVoidN = VOID_UNIFORMS.uVoidN;
  uniforms.uVoidBox = VOID_UNIFORMS.uVoidBox;
  uniforms.uVoidInfo = VOID_UNIFORMS.uVoidInfo;
  uniforms.uVoidTex = VOID_UNIFORMS.uVoidTex;
}
