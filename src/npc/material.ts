import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../core/uniforms';
import { NUM_BONES, PIVOTS } from './rig';

/**
 * Instanced GPU skinning: MeshStandardMaterial (and a depth material for optional shadow casting) patched via
 * onBeforeCompile. Per-vertex: aSkin (bone0, bone1, weight0, region), aPart. Per-instance:
 *   iAnimA = (rowA0, rowA1, fracA, weightB)   current clip: two baked frames + lerp
 *   iAnimB = (rowB0, rowB1, fracB, fade)      previous clip (crossfade) + dither fade-in/out
 *   iCol0  = packed sRGB (skin, top, bottom, shoes)
 *   iCol1  = packed sRGB (hair, acc, inner) + flags (bit 21 = X-ray silhouette, C01)
 *   iExtra = (headYaw, headPitch, packed shape, soot 0..1)
 * Part 4 (C01): iAnimA.x < 0 = a LIVE row (CPU-posed, written by LivePoses): row = -iAnimA.x - 1, read from uNpcLive
 * below NPC_LIVE_ROWS, else from uNpcFrozen (settled ragdolls). Everyone blinks (procedural, per person), static
 * crowds turn their heads toward uNpcLook (GPU rubberneck), soot darkens skin and clothes.
 */

const PARS = /* glsl */ `
uniform highp sampler2D uNpcAnim;
uniform highp sampler2D uNpcLive;
uniform highp sampler2D uNpcFrozen;
uniform vec4 uNpcLook;
uniform float uNpcLookR;
uniform vec4 uNpcFlinch;
uniform vec3 uNpcPivots[${NUM_BONES}];
uniform float uNight;
uniform float uNpcTime;
attribute vec4 aSkin;
attribute float aPart;
attribute vec4 iAnimA;
attribute vec4 iAnimB;
attribute vec4 iCol0;
attribute vec4 iCol1;
attribute vec4 iExtra;
varying vec3 vNpcColor;
varying float vNpcFade;
varying float vNpcRough;
varying float vNpcEmit;
varying float vNpcXray;

vec3 npcUnpack(float v) {
  float f = floor(v + 0.5);
  float r = floor(f / 65536.0);
  float g = floor((f - r * 65536.0) / 256.0);
  float b = f - r * 65536.0 - g * 256.0;
  return vec3(r, g, b) / 255.0;
}
vec3 npcLin(vec3 c) {
  return mix(c * 0.0773993808, pow(c * 0.9478672986 + 0.0521327014, vec3(2.4)), step(0.04045, c));
}
vec4 npcA;
vec4 npcB;
// dynamic NPCs: CPU writes baked rows; static crowd members: rows derived from uNpcTime (no per-frame uploads)
void npcAnimSetup() {
#ifdef NPC_STATIC
  float fr = mod((uNpcTime + iAnimA.w) * iAnimA.z, iAnimA.y);
  float i0 = floor(fr);
  npcA = vec4(iAnimA.x + i0, iAnimA.x + mod(i0 + 1.0, iAnimA.y), fr - i0, 0.0);
  float fade = clamp((uNpcTime - iAnimB.x) / 0.6, 0.0, 1.0) * (1.0 - clamp((uNpcTime - iAnimB.y) / 0.6, 0.0, 1.0));
  npcB = vec4(0.0, 0.0, 0.0, fade);
  // C01: the boom reaches this fan dist/343 s after the flash: a short flinch blended over the loop (GPU only, so
  // the sound wave visibly ripples through a concert crowd). uNpcFlinch = (start row, frames, fps, duration).
  if (uNpcLookR > 0.0 && uNpcFlinch.y > 1.5) {
    vec3 npcO = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    float npcD = length(npcO.xz - uNpcLook.xz);
    float ft = uNpcTime - uNpcLook.w - npcD / 343.0;
    if (npcD < uNpcLookR && ft > 0.0 && ft < uNpcFlinch.w) {
      float ff = clamp(ft * uNpcFlinch.z, 0.0, uNpcFlinch.y - 1.001);
      float fi = floor(ff);
      npcB = vec4(uNpcFlinch.x + fi, uNpcFlinch.x + fi + 1.0, ff - fi, fade);
      npcA.w = smoothstep(0.0, 0.08, ft) * (1.0 - smoothstep(uNpcFlinch.w - 0.2, uNpcFlinch.w, ft));
    }
  }
#else
  npcA = iAnimA;
  npcB = iAnimB;
#endif
}
mat4 npcFetchT(highp sampler2D tex, float row, int bone) {
  ivec2 uv = ivec2(bone * 3, int(row + 0.5));
  vec4 a = texelFetch(tex, uv, 0);
  vec4 b = texelFetch(tex, uv + ivec2(1, 0), 0);
  vec4 c = texelFetch(tex, uv + ivec2(2, 0), 0);
  return mat4(a.x, b.x, c.x, 0.0, a.y, b.y, c.y, 0.0, a.z, b.z, c.z, 0.0, a.w, b.w, c.w, 1.0);
}
mat4 npcFetch(float row, int bone) {
  return npcFetchT(uNpcAnim, row, bone);
}
mat4 npcBone(int bone) {
#ifndef NPC_STATIC
  if (npcA.x < -0.5) {
    // live row (CPU pose, already crossfaded): no baked-frame lerp, no clip crossfade
    float r = -npcA.x - 1.0;
    if (r < NPC_LIVE_ROWS) return npcFetchT(uNpcLive, r, bone);
    return npcFetchT(uNpcFrozen, r - NPC_LIVE_ROWS, bone);
  }
#endif
  mat4 m = npcFetch(npcA.x, bone);
  if (npcA.z > 0.002) m += (npcFetch(npcA.y, bone) - m) * npcA.z;
  if (npcA.w > 0.002) {
    mat4 mb = npcFetch(npcB.x, bone);
    if (npcB.z > 0.002) mb += (npcFetch(npcB.y, bone) - mb) * npcB.z;
    m += (mb - m) * npcA.w;
  }
  return m;
}
void npcLook(inout vec3 p, inout vec3 n, vec2 look) {
  vec3 pv = uNpcPivots[3];
  float cy = cos(look.x), sy = sin(look.x), cp = cos(look.y), sp = sin(look.y);
  vec3 q = p - pv;
  q = vec3(q.x, q.y * cp - q.z * sp, q.y * sp + q.z * cp);
  q = vec3(q.x * cy + q.z * sy, q.y, -q.x * sy + q.z * cy);
  p = pv + q;
  n = vec3(n.x, n.y * cp - n.z * sp, n.y * sp + n.z * cp);
  n = vec3(n.x * cy + n.z * sy, n.y, -n.x * sy + n.z * cy);
}
bool npcBit(uint flags, uint b) { return ((flags >> b) & 1u) != 0u; }
// per-person random in [0,1) (packed colours are exact integers: mod first so the fraction stays precise)
float npcHash() {
  return fract(mod(iCol0.x, 4093.0) * 0.6180339887 + mod(iCol0.y, 2039.0) * 0.4142135624 + mod(iExtra.z, 1021.0) * 0.7320508);
}
// blink: one quick eyelid close at a random moment of every 4 s window (gaps 0.2–7.8 s, ~4 s on average)
float npcBlink() {
  float h = npcHash();
  float t = uNpcTime + h * 37.0;
  float k = floor(t * 0.25);
  float at = fract(sin(k * 91.7 + h * 311.0) * 43758.5453) * 3.7;
  float u = t - k * 4.0 - at;
  return (u > 0.0 && u < 0.16) ? sin(u * 19.6349541) : 0.0;
}
#ifdef NPC_STATIC
// GPU rubberneck (static crowds, zero CPU): heads snap toward the last big blast (uNpcLook.xyz, started at uNpcLook.w
// on the uNpcTime clock) within uNpcLookR metres: 0.3 s in, 2 s hold, 0.3 s out.
vec2 npcRubber() {
  float age = uNpcTime - uNpcLook.w;
  if (age < 0.0 || age > 2.6 || uNpcLookR <= 0.0) return vec2(0.0);
  mat4 im = modelMatrix * instanceMatrix;
  vec3 head = (im * vec4(0.0, 1.6, 0.0, 1.0)).xyz;
  vec3 d = uNpcLook.xyz - head;
  float hd = length(d.xz);
  if (hd > uNpcLookR) return vec2(0.0);
  vec3 fwd = (im * vec4(0.0, 0.0, 1.0, 0.0)).xyz;
  float rel = atan(d.x, d.z) - atan(fwd.x, fwd.z);
  rel = mod(rel + 3.14159265, 6.28318531) - 3.14159265;
  float env = smoothstep(0.0, 0.3, age) * (1.0 - smoothstep(2.3, 2.6, age));
  return vec2(clamp(rel, -1.3, 1.3), clamp(atan(-d.y, hd + 0.1), -0.6, 0.4)) * env;
}
#endif

void npcSkin(out vec3 outP, out vec3 outN) {
  npcAnimSetup();
  uint flags = uint(iCol1.w + 0.5);
  vec3 p = position;
  vec3 n = normal;
  int b0 = int(aSkin.x + 0.5);
  int reg = int(aSkin.w + 0.5);
  // ── body shape (bind space) ──
  float shp = floor(iExtra.z + 0.5);
  float qs = floor(shp / 65536.0);
  float qh = floor((shp - qs * 65536.0) / 256.0);
  float qg = shp - qs * 65536.0 - qh * 256.0;
  vec3 shape = vec3(qs, qh, qg) / 255.0 * 0.5 + 0.8; // shoulder, hip, girth
  float sx = p.x < 0.0 ? -1.0 : 1.0;
  if (b0 <= 2) {
    float wx = mix(shape.y, shape.x, smoothstep(1.0, 1.36, p.y));
    p.x *= wx * mix(1.0, shape.z, 0.55);
    p.z *= p.z > 0.0 ? shape.z : mix(1.0, shape.z, 0.5);
  } else if (b0 >= 4 && b0 <= 7) {
    float ax = sx * ${PIVOTS[4][0].toFixed(3)};
    float g = mix(1.0, shape.z, 0.5);
    float sc = (reg == 8 && npcBit(flags, 17u)) ? 1.13 : 1.0;
    p.x = ax * shape.x + (p.x - ax) * g * sc;
    p.z *= g * sc;
  } else if (b0 >= 8) {
    float lx = sx * ${PIVOTS[8][0].toFixed(3)};
    bool foot = (b0 == 10 || b0 == 13);
    float g = foot ? 1.0 : mix(1.0, shape.z, 0.6);
    float sc = (reg == 10 && npcBit(flags, 18u)) ? 1.14 : 1.0;
    p.x = lx * shape.y + (p.x - lx) * g * sc;
    if (!foot) p.z *= g * sc;
  }
  // ── blink (pupils + eye whites squash onto the lid line) ──
  if (reg == 6 || reg == 18) p.y = 1.655 + (p.y - 1.655) * (1.0 - 0.9 * npcBlink());
  // ── head look: CPU yaw/pitch (+ the GPU rubberneck for static crowds) ──
  vec2 look = iExtra.xy;
#ifdef NPC_STATIC
  look += npcRubber();
#endif
  // ── skinning (linear blend of two bones, each from a 2-clip crossfade) ──
  vec3 p0 = p; vec3 n0 = n;
  if (b0 == 3) npcLook(p0, n0, look);
  mat4 M0 = npcBone(b0);
  vec3 sp = (M0 * vec4(p0, 1.0)).xyz;
  vec3 sn = mat3(M0) * n0;
#ifndef NPC_RIGID
  float w0 = aSkin.z;
  if (w0 < 0.999) {
    int b1 = int(aSkin.y + 0.5);
    vec3 p1 = p; vec3 n1 = n;
    if (b1 == 3) npcLook(p1, n1, look);
    mat4 M1 = npcBone(b1);
    sp = sp * w0 + (M1 * vec4(p1, 1.0)).xyz * (1.0 - w0);
    sn = sn * w0 + (mat3(M1) * n1) * (1.0 - w0);
  }
#endif
  // ── optional parts ──
  if (aPart > 0.5 && !npcBit(flags, uint(aPart + 0.5) - 1u)) sp = vec3(0.0, -50.0, 0.0);
  outP = sp;
  outN = normalize(sn);
}

void npcColor() {
  uint flags = uint(iCol1.w + 0.5);
  int reg = int(aSkin.w + 0.5);
  vec3 skin = npcUnpack(iCol0.x);
  vec3 top = npcUnpack(iCol0.y);
  vec3 bottom = npcUnpack(iCol0.z);
  vec3 c = skin;
  float rough = 0.85;
  vNpcEmit = 0.0;
  switch (reg) {
    case 0: c = skin; rough = 0.62; break;
    case 1: c = top; break;
    case 2: c = npcBit(flags, 22u) ? npcUnpack(iCol1.y) : npcBit(flags, 20u) ? top : bottom; break;
    case 3: c = npcUnpack(iCol0.w); rough = 0.5; break;
    case 4: c = npcUnpack(iCol1.x); rough = 0.55; break;
    case 5: c = npcUnpack(iCol1.y); rough = 0.7; break;
    case 6: c = vec3(0.13, 0.11, 0.15); rough = 0.3; break;
    case 7: c = npcBit(flags, 16u) ? top : skin; rough = npcBit(flags, 16u) ? 0.85 : 0.62; break;
    case 8: c = npcBit(flags, 22u) ? npcUnpack(iCol1.z) : npcBit(flags, 17u) ? top : skin; rough = npcBit(flags, 17u) || npcBit(flags, 22u) ? 0.85 : 0.62; break;
    case 9: c = npcBit(flags, 19u) ? skin : bottom; rough = npcBit(flags, 19u) ? 0.62 : 0.85; break;
    case 10: c = npcBit(flags, 22u) ? npcUnpack(iCol0.w) : npcBit(flags, 18u) ? bottom : skin; rough = npcBit(flags, 18u) || npcBit(flags, 22u) ? 0.85 : 0.62; break;
    case 11: c = npcBit(flags, 20u) ? top : bottom; break;
    case 12: c = vec3(0.07, 0.075, 0.09); rough = 0.25; break;
    case 13: c = npcUnpack(iCol1.z); break;
    case 14: c = vec3(0.94, 0.93, 0.9); rough = 0.6; break;
    case 15: c = npcUnpack(iCol1.x) * 0.7; rough = 0.6; break;
    case 16: c = mix(skin, vec3(0.62, 0.3, 0.32), 0.45) * 0.82; rough = 0.5; break;
    case 17: c = vec3(0.45, 0.78, 0.95); rough = 0.2; vNpcEmit = 1.0; break;
    case 18: c = vec3(0.95, 0.94, 0.91); rough = 0.3; break;
    case 19: c = mix(skin, vec3(0.95, 0.5, 0.48), 0.22); rough = 0.6; break;
  }
  // soot (C01): darken skin and clothes toward #2a2622 by up to 60 %, matte
  float soot = clamp(iExtra.w, 0.0, 1.0);
  c = mix(c, vec3(0.165, 0.149, 0.133), soot * 0.6);
  rough = mix(rough, 0.95, soot);
  // X-ray (lightning, C01 / F05): near-black silhouette; the fragment adds an electric rim
  vNpcXray = npcBit(flags, 21u) ? 1.0 : 0.0;
  c = mix(c, vec3(0.02, 0.025, 0.03), vNpcXray);
  vNpcColor = npcLin(c);
  vNpcRough = rough;
  vNpcFade = npcB.w;
}
`;

const FRAG_PARS = /* glsl */ `
varying vec3 vNpcColor;
varying float vNpcFade;
varying float vNpcRough;
varying float vNpcEmit;
varying float vNpcXray;
uniform float uNight;
`;

const DITHER = /* glsl */ `
  if (vNpcFade < 0.999) {
    float npcN = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    if (vNpcFade <= npcN) discard;
  }
`;

export interface NpcUniforms {
  uNpcAnim: { value: THREE.Texture | null };
  /** C01 live pose rows (CPU-posed characters) and frozen rows (settled ragdolls), RGBA32F, width 42. */
  uNpcLive: { value: THREE.Texture | null };
  uNpcFrozen: { value: THREE.Texture | null };
  /** C01 GPU rubberneck for static crowds: xyz = blast (LOCAL), w = start on the uNpcTime clock; radius (0 = off). */
  uNpcLook: { value: THREE.Vector4 };
  uNpcLookR: { value: number };
  /** C01 GPU flinch of static crowds: (start row, frames, fps, duration) of the flinch clip; y = 0 = off. */
  uNpcFlinch: { value: THREE.Vector4 };
  uNpcPivots: { value: THREE.Vector3[] };
  uNight: { value: number };
  uNpcTime: { value: number };
}

/** Live rows in uNpcLive (the shader's NPC_LIVE_ROWS); fixed for the session by the first makeNpcUniforms call. */
let LIVE_ROWS = 320;

export function makeNpcUniforms(anim: THREE.Texture, live?: { live: THREE.Texture; frozen: THREE.Texture; liveRows: number }): NpcUniforms {
  if (live) LIVE_ROWS = live.liveRows;
  return {
    uNpcAnim: { value: anim },
    uNpcLive: { value: live?.live ?? null },
    uNpcFrozen: { value: live?.frozen ?? null },
    uNpcLook: { value: new THREE.Vector4(0, -1e6, 0, -1e6) },
    uNpcLookR: { value: 0 },
    uNpcFlinch: { value: new THREE.Vector4(0, 0, 0, 0) },
    uNpcPivots: { value: PIVOTS.map((p) => new THREE.Vector3(p[0], p[1], p[2])) },
    uNight: GLOBAL_UNIFORMS.uNight,
    uNpcTime: { value: 0 },
  };
}

export function makeNpcMaterial(uniforms: NpcUniforms, rigid: boolean, statik = false): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0, envMapIntensity: 0.5 });
  const defines: Record<string, string> = { NPC_LIVE_ROWS: `${LIVE_ROWS}.0` };
  if (rigid) defines.NPC_RIGID = '';
  if (statik) defines.NPC_STATIC = '';
  mat.defines = defines;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + PARS)
      .replace('#include <beginnormal_vertex>', 'vec3 objectNormal; vec3 npcP; npcSkin(npcP, objectNormal); npcColor();')
      .replace('#include <begin_vertex>', 'vec3 transformed = npcP;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
      .replace('void main() {', 'void main() {\n' + DITHER)
      .replace('#include <color_fragment>', 'diffuseColor.rgb *= vNpcColor;')
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = vNpcRough;')
      .replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vNpcColor * vNpcEmit * (0.25 + 1.4 * uNight);\n' + XRAY_RIM,
      );
  };
  mat.customProgramCacheKey = () => `npc-skin-v3-${rigid ? 'r' : 's'}${statik ? '-static' : ''}`;
  return mat;
}

/** X-ray silhouette rim (iCol1.w bit 21): an electric fresnel glow around the near-black body. */
const XRAY_RIM = /* glsl */ `
  if (vNpcXray > 0.5) {
    float npcRim = 1.0 - abs(dot(normalize(normal), normalize(vViewPosition)));
    totalEmissiveRadiance += vec3(0.55, 0.85, 1.0) * (0.12 + 2.8 * pow(npcRim, 2.2));
  }
`;

export function makeNpcDepthMaterial(uniforms: NpcUniforms, rigid: boolean): THREE.MeshDepthMaterial {
  const mat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  const defines: Record<string, string> = { NPC_LIVE_ROWS: `${LIVE_ROWS}.0` };
  if (rigid) defines.NPC_RIGID = '';
  mat.defines = defines;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + PARS)
      .replace('#include <begin_vertex>', 'vec3 npcP; vec3 npcN; npcSkin(npcP, npcN); vec3 transformed = npcP;');
  };
  mat.customProgramCacheKey = () => (rigid ? 'npc-depth-rigid-v2' : 'npc-depth-v2');
  return mat;
}

/** Instanced soft blob shadows (one draw call). Instance attribute iShadow = opacity. */
export function makeBlobMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      { uColor: { value: new THREE.Color(0x2a2850) }, uOpacity: { value: 0.42 } },
    ]),
    vertexShader: /* glsl */ `
      attribute float iShadow;
      varying vec2 vUv;
      varying float vA;
      #include <common>
      #include <fog_pars_vertex>
      void main() {
        vUv = uv;
        vA = iShadow;
        vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      varying vec2 vUv;
      varying float vA;
      #include <common>
      #include <fog_pars_fragment>
      void main() {
        vec2 d = vUv * 2.0 - 1.0;
        float r = dot(d, d);
        float a = (1.0 - smoothstep(0.08, 1.0, r)) * uOpacity * vA;
        gl_FragColor = vec4(uColor, a);
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`,
    transparent: true,
    depthWrite: false,
    fog: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
}
