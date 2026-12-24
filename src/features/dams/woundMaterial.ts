/**
 * FR-0020 (T4) · the dam's concrete with wounds: soot, cracks, knocked-out chunks and wet streaks drawn in the fragment
 * shader from ONE small field texture per dam (Wounds.ts paints it: R soot, G cracks, B missing concrete, A wet), so
 * damage costs no draw calls and rides along when a block falls. Every dam has its own material (uniforms), all share
 * one program (same cache key). `uDamDim.w` = 0 (an unhurt dam, the far silhouettes) skips everything.
 */
import * as THREE from 'three';
import { patchChainMaterial } from '../chain/farMaterial';
import { DAM_GEN } from './gen';

export interface WoundUniforms {
  uDamMap: { value: THREE.Texture };
  /** arc length (m), greatest height (m), column width (m), on */
  uDamDim: { value: THREE.Vector4 };
}

const VERT_PARS = /* glsl */ `
attribute float aTier;
uniform vec4 uDamDim;
varying vec4 vDam;
`;

/** vDam = metres along the arch, metres under the crest, pattern y (across the crest road on top), face (1 air side, 2 crest, −1 water side). */
const VERT_MAIN = /* glsl */ `
vDam = vec4(0.0);
#ifdef USE_INSTANCING
if (uDamDim.w > 0.5) {
  float dmHh = length(instanceMatrix[1].xyz);
  float dmDep = (0.5 - position.y) * dmHh + (1.0 - aTier) * dmHh * ${((1 - DAM_GEN.SPLIT) / DAM_GEN.SPLIT).toFixed(5)};
  float dmFace = normal.y > 0.9 ? 2.0 * aTier : normal.z > 0.05 ? 1.0 : normal.z < -0.5 ? -1.0 : 0.0;
  float dmPy = dmFace > 1.5 ? -(position.z + 0.5) * length(instanceMatrix[2].xyz) : dmDep;
  vDam = vec4((float(gl_InstanceID) + 0.5 + position.x) * uDamDim.z, dmDep, dmPy, dmFace);
}
#endif
`;

const FRAG_PARS = /* glsl */ `
uniform sampler2D uDamMap;
uniform vec4 uDamDim;
varying vec4 vDam;
float dmHash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
float dmNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(dmHash(i), dmHash(i + vec2(1.0, 0.0)), f.x), mix(dmHash(i + vec2(0.0, 1.0)), dmHash(i + 1.0), f.x), f.y);
}
/** Distance (cells) to the nearest border between two random cells = a net of cracks. */
float dmNet(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 best = vec2(0.0);
  float bd = 8.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 g = vec2(float(x), float(y));
    vec2 r = g + vec2(dmHash(i + g), dmHash(i + g + 57.3)) - f;
    float d = dot(r, r);
    if (d < bd) { bd = d; best = r; }
  }
  float e = 8.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 g = vec2(float(x), float(y));
    vec2 r = g + vec2(dmHash(i + g), dmHash(i + g + 57.3)) - f;
    vec2 dv = r - best;
    float l = dot(dv, dv);
    if (l > 1e-4) e = min(e, dot(0.5 * (best + r), dv / sqrt(l)));
  }
  return e;
}
/** A line of half width w (m) at distance e (m), seen with px metres per pixel: thin lines fade, never vanish. */
float dmLine(float e, float w, float px) {
  float ww = max(w, px * 0.55);
  return clamp((ww - e) / max(px, 0.05) + 0.5, 0.0, 1.0) * clamp(0.3 + w / ww, 0.0, 1.0) * step(0.001, w);
}
vec3 dmBump(vec3 pos, vec3 N, vec2 dH, float side) {
  vec3 sx = dFdx(pos), sy = dFdy(pos);
  vec3 r1 = cross(sy, N), r2 = cross(N, sx);
  float det = dot(sx, r1) * side;
  vec3 g = sign(det) * (dH.x * r1 + dH.y * r2);
  return normalize(max(abs(det), 1e-7) * N - g);
}
`;

const FRAG_COLOR = /* glsl */ `
float dmH = 0.0, dmWet = 0.0;
vec4 dmT = texture2D(uDamMap, vDam.xy / max(uDamDim.xy, vec2(1.0)));
float dmPx = max(length(vec2(dFdx(vDam.x), dFdy(vDam.x))), length(vec2(dFdx(vDam.z), dFdy(vDam.z))));
if (uDamDim.w > 0.5 && abs(vDam.w) > 0.5 && max(max(dmT.r, dmT.g), max(dmT.b, dmT.a)) > 0.006) {
  float dmF = vDam.w < 0.0 ? 0.4 : 1.0;
  vec2 dmP = vDam.xz;
  float n0 = dmNoise(dmP * 0.21), n1 = dmNoise(dmP * 0.62 + 11.0), n2 = dmNoise(dmP * 2.3 + 5.0);
  float nn = n0 * 0.5 + n1 * 0.32 + n2 * 0.18 - 0.5;
  // soot: a ragged black heart, a brown burnt rim
  float dmS = dmT.r * dmF;
  float heart = smoothstep(0.22, 0.7, dmS + nn * 0.55 * step(0.01, dmS));
  float rim = smoothstep(0.03, 0.4, dmS + nn * 0.3 * step(0.01, dmS));
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.5, 0.43, 0.36), rim * 0.75);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.03, 0.028, 0.027), heart * 0.88);
  // chunks knocked out: raw concrete with a crisp broken edge, rusty bars deep inside
  float hole = smoothstep(0.0, 0.07, dmT.b * dmF - 0.3 + nn * 0.42);
  if (hole > 0.0) {
    float deep = smoothstep(0.3, 0.95, dmT.b);
    vec3 raw = vec3(0.4, 0.35, 0.29) * (0.45 + 0.8 * n2) * mix(1.0, 0.42, deep);
    float near = 1.0 - smoothstep(0.12, 0.6, dmPx);
    vec2 bar = abs(fract(dmP / vec2(1.7, 2.3)) - 0.5) * vec2(1.7, 2.3);
    float rebar = near * deep * (1.0 - smoothstep(0.06, 0.12, min(bar.x, bar.y)));
    raw = mix(raw, vec3(0.3, 0.13, 0.06), rebar);
    diffuseColor.rgb = mix(diffuseColor.rgb, raw, hole);
    dmH -= hole * (0.5 + 1.9 * deep) * (0.65 + 0.7 * n1);
  }
  // cracks: long fissures first, a finer net between them when it gets bad
  float dmC = dmT.g * dmF;
  if (dmC > 0.02) {
    vec2 q = dmP + (vec2(dmNoise(dmP * 0.16), dmNoise(dmP * 0.16 + 31.0)) - 0.5) * 7.0 + (vec2(n1, n2) - 0.5) * 1.2;
    float gate = dmNoise(dmP * 0.085 + 3.0);
    float w1 = clamp((dmC * 1.15 - 0.12 - 0.62 * gate) * 0.55, 0.0, 0.5);
    float k = dmLine(dmNet(q / 13.0) * 13.0, w1, dmPx);
    float w2 = clamp((dmC - 0.42 - 0.35 * n0) * 0.32, 0.0, 0.16);
    k = max(k, dmLine(dmNet(q / 4.3 + 19.0) * 4.3, w2, dmPx) * 0.85 * (1.0 - smoothstep(0.7, 2.2, dmPx)));
    diffuseColor.rgb *= 1.0 - 0.9 * k;
    dmH -= k * 0.35;
  }
  // water running down from the leaks
  float run = dmNoise(vec2(dmP.x * 1.5, dmP.y * 0.05)) * 0.6 + dmNoise(vec2(dmP.x * 0.5, dmP.y * 0.03 + 9.0)) * 0.4;
  dmWet = vDam.w > 0.5 ? smoothstep(0.12, 0.5, dmT.a * (0.55 + 0.9 * run)) : 0.0;
  diffuseColor.rgb *= 1.0 - 0.6 * dmWet;
}
`;

const FRAG_ROUGH = /* glsl */ `
roughnessFactor = mix(roughnessFactor, 0.16, dmWet);
`;

const FRAG_NORMAL = /* glsl */ `
{
  vec2 dmG = clamp(vec2(dFdx(dmH), dFdy(dmH)) * 0.6, vec2(-1.5), vec2(1.5));
  if (dot(dmG, dmG) > 1e-7) normal = dmBump(-vViewPosition, normal, dmG, faceDirection);
}
`;

let blank: THREE.DataTexture | null = null;
/** 1 × 1 "nothing wrong here" (shared, never disposed). */
export function blankWounds(): THREE.DataTexture {
  if (!blank) {
    blank = new THREE.DataTexture(new Uint8Array(4), 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    blank.needsUpdate = true;
  }
  return blank;
}

export function damMaterial(): { mat: THREE.MeshStandardMaterial; uniforms: WoundUniforms } {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0 });
  // seen from 6 km: W04 far squash + haze (the ground far plane is only ~2–4 km)
  patchChainMaterial(mat, 's08-dam');
  const uniforms: WoundUniforms = { uDamMap: { value: blankWounds() }, uDamDim: { value: new THREE.Vector4(1, 1, 1, 0) } };
  const prev = mat.onBeforeCompile;
  mat.onBeforeCompile = (shader, renderer) => {
    prev.call(mat, shader, renderer);
    shader.uniforms.uDamMap = uniforms.uDamMap;
    shader.uniforms.uDamDim = uniforms.uDamDim;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + VERT_PARS)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + VERT_MAIN);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + FRAG_COLOR)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n' + FRAG_ROUGH)
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + FRAG_NORMAL);
  };
  mat.customProgramCacheKey = () => 's08-dam|fr20-wounds';
  return { mat, uniforms };
}
