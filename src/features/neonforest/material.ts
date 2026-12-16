import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { SKY_UNIFORMS } from '../../world/env/shaders';

/**
 * B26 · Neon titan materials (ShaderMaterials, no scene lights, nothing that changes `defines` at runtime: each
 * program compiles once, behind the loading bar). Black glass bark (fake sky reflection + fresnel) threaded with veins
 * that glow in the grove colour (instance colour), a sap pulse climbing every trunk at 120 m/s, parasol petals with
 * glowing ribs and rims, house-sized pods, light-vines with beads of light dripping down, glowing mushrooms.
 * Every mesh: procedural vertex shader from a unit geometry + per-instance attributes (so one draw per part type),
 * the terrain's radial depth squash (drawn past the far plane in order), the shared aerial perspective, and a
 * TIME-based dithered LOD cross-fade: `aTr.xy` = (start time, dir): dir +1 keeps the Bayer cells below the progress,
 * −1 the cells above it (the two instances of a cross-fade started together never show both nor neither), 0 = solid.
 * Patterns use ABSOLUTE positions (world + uOrigin) or tree-relative coordinates, so origin shifts never move them.
 */

export const NF_UNIFORMS = {
  /** Emissive multiplier (more without bloom). */
  uNFGlow: { value: 1 },
  /** Cross-fade duration (s). */
  uNFFade: { value: 0.6 },
  /** Radians per pixel (vertical): pixel-width floors of vines / impostor lines. */
  uNFPx: { value: 0.0012 },
  /** Heart pulse: ABSOLUTE x, z of the Heart Tree, start time (game s), strength (0 = off). */
  uNFHeart: { value: new THREE.Vector4(0, 0, -1000, 0) },
  /** Heart wave speed (m/s). */
  uNFHeartV: { value: 2400 },
  /** Sap speed (m/s). */
  uNFSap: { value: 120 },
  /** Vine whip: the player's LOCAL position + radius (0 = off) and velocity (m/s): vines bend away as a jet passes. */
  uNFWhip: { value: new THREE.Vector4(0, -1e6, 0, 0) },
  uNFWhipV: { value: new THREE.Vector3() },
};

function shared(): Record<string, THREE.IUniform> {
  const G = GLOBAL_UNIFORMS;
  return {
    uTime: G.uTime,
    uOrigin: G.uOrigin,
    uNight: G.uNight,
    uFogColor: G.uFogColor,
    uFogFar: G.uFogFar,
    uWind: G.uWind,
    uTSquash: HORIZON_UNIFORMS.uTSquash,
    uTHaze: HORIZON_UNIFORMS.uTHaze,
    uHHaze: HORIZON_UNIFORMS.uHHaze,
    uZenith: SKY_UNIFORMS.uZenith,
    uHorizon: SKY_UNIFORMS.uHorizon,
    ...NF_UNIFORMS,
  };
}

// ─────────────────────────────── GLSL library ───────────────────────────────

const VERT_LIB = /* glsl */ `
uniform float uTime;
uniform vec3 uOrigin;
uniform vec3 uTSquash;
uniform vec4 uTHaze;
uniform float uNFFade;
uniform float uNFPx;
uniform vec3 uWind;
varying vec3 vW;
varying float vDist;
varying vec2 vFd;
varying vec3 vCol;
vec4 nfProject(vec3 wp) {
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  float d = length(mv.xyz);
  vDist = d;
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    mv.xyz *= d2 / d;
  }
  return projectionMatrix * mv;
}
vec2 nfFade(vec2 tf) {
  if (tf.y == 0.0) return vec2(1.0, 0.0);
  return vec2(clamp((uTime - tf.x) / max(uNFFade, 0.01), 0.0, 1.0), tf.y);
}
vec2 nfFadeD(vec2 tf, float dur) {
  if (tf.y == 0.0) return vec2(1.0, 0.0);
  return vec2(clamp((uTime - tf.x) / max(dur, 0.01), 0.0, 1.0), tf.y);
}
vec3 nfInstCol() {
  #ifdef USE_INSTANCING_COLOR
    return instanceColor;
  #else
    return vec3(1.0, 0.2, 0.7);
  #endif
}
float nfTrunkR(float y, float H, float R0) {
  return R0 * (1.0 - 0.65 * clamp(y / max(H, 1.0), 0.0, 1.0));
}
`;

const FRAG_LIB = /* glsl */ `
uniform float uTime;
uniform vec3 uOrigin;
uniform float uNight;
uniform vec3 uFogColor;
uniform float uFogFar;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform float uNFGlow;
uniform vec4 uNFHeart;
uniform float uNFHeartV;
uniform float uNFSap;
${HAZE_AMOUNT_PARS}
varying vec3 vW;
varying float vDist;
varying vec2 vFd;
varying vec3 vCol;
const float NF_BAYER[16] = float[16](0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);
float nfTrunkR(float y, float H, float R0) {
  return R0 * (1.0 - 0.65 * clamp(y / max(H, 1.0), 0.0, 1.0));
}
void nfDither(vec2 fd) {
  if (fd.y == 0.0) return;
  vec2 q = mod(floor(gl_FragCoord.xy), 4.0);
  float b = (NF_BAYER[int(q.x) + int(q.y) * 4] + 0.5) / 16.0;
  if (fd.y > 0.0 ? b >= fd.x : b < fd.x) discard;
}
vec3 nfSky(vec3 R) {
  return mix(uHorizon, uZenith, smoothstep(-0.05, 0.6, R.y));
}
float nfHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
/** The Heart Tree's pulse ring sweeping through the forest (0..1). */
float nfHeartWave(vec3 wp) {
  if (uNFHeart.w <= 0.0) return 0.0;
  float age = uTime - uNFHeart.z;
  if (age < 0.0 || age > 24.0) return 0.0;
  float d = length(wp.xz + uOrigin.xz - uNFHeart.xy);
  float x = (d - age * uNFHeartV) / 320.0;
  return uNFHeart.w * exp(-x * x) * (1.0 - age / 24.0);
}
/** Glowing vein lines on bark: u = around (0..1, seam-continuous), y = height along (m). Anti-aliased, fades when
 *  sub-pixel. Integral line counts around, so the seam never shows; the veins converge as the trunk tapers. */
float nfVeins(float u, float y, float seed) {
  float x1 = u * 14.0 + 0.32 * sin(y * 0.0061 + seed * 3.1) + 0.16 * sin(y * 0.019 + u * 6.2831853);
  float l1 = abs(fract(x1) - 0.5);
  float a1 = max(fwidth(x1), 1e-4);
  float v1 = (1.0 - smoothstep(0.0, max(0.04, a1 * 1.4), l1)) * clamp(0.12 / a1, 0.25, 1.0);
  float x2 = u * 40.0 - y / 150.0 + 0.45 * sin(y * 0.012 + seed);
  float l2 = abs(fract(x2) - 0.5);
  float a2 = max(fwidth(x2), 1e-4);
  float v2 = (1.0 - smoothstep(0.0, max(0.03, a2 * 1.4), l2)) * clamp(0.08 / a2, 0.15, 1.0);
  v2 *= smoothstep(0.35, 0.6, fract(y / 330.0 + seed * 0.37));
  return v1 + 0.55 * v2;
}
/** Sap pulse at height y (period 720–1200 m of travel = one every 6–10 s at 120 m/s). */
float nfSap(float y, float ph) {
  float P = 720.0 + 480.0 * fract(ph * 7.13);
  float m = mod(y - uTime * uNFSap + ph * P, P);
  float x = (m - 0.5 * P) / 38.0;
  return exp(-x * x);
}
/** Petal glow: uw = (along 0..1, across -1..1). */
float nfPetalGlow(vec2 uw) {
  float e = 1.0 - abs(uw.y);
  float rim = 1.0 - smoothstep(0.0, 0.2, e);
  float rib = (1.0 - smoothstep(0.0, 0.07, abs(uw.y))) * (1.0 - 0.45 * uw.x);
  float side = (1.0 - smoothstep(0.0, 0.06, abs(fract(uw.x * 7.0 - abs(uw.y) * 2.3) - 0.5))) * 0.55;
  float tip = smoothstep(0.82, 1.0, uw.x);
  return 0.2 + 0.14 * uw.x + 1.4 * rib + 0.8 * side + 3.0 * rim + 1.2 * tip * (0.4 + rim);
}
vec3 nfFinish(vec3 col, vec3 em, float d, float py) {
  float hz = hazeAmount(d, cameraPosition.y, py, uFogFar);
  return mix(col, uFogColor, hz) + em * (1.0 - 0.72 * hz);
}
`;

const OUT = /* glsl */ `
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
`;

// ─────────────────────────────── bark (trunks, roots, LOD1 trunk) ───────────────────────────────

const BARK_VARY = /* glsl */ `
varying vec2 vB;
varying vec3 vN;
varying float vPh;
varying float vCap;
varying float vRad;
`;

const BARK_FRAG = /* glsl */ `
${FRAG_LIB}
${BARK_VARY}
void main() {
  nfDither(vFd);
  vec3 V = normalize(cameraPosition - vW);
  vec3 N = normalize(vN);
  if (!gl_FrontFacing) N = -N;
  float ndv = abs(dot(N, V));
  float fr = pow(1.0 - ndv, 4.0);
  vec3 R = reflect(-V, N);
  vec3 col = vec3(0.012, 0.01, 0.02) + nfSky(R) * (0.06 + 0.6 * fr) + vCol * 0.05 * fr;
  float hw = nfHeartWave(vW);
  vec3 em;
  if (vCap > 0.5) {
    // a broken trunk's cross-section: glowing heartwood rings
    float rings = 0.5 + 0.5 * sin(vRad * 0.21);
    em = vCol * (1.1 + 1.8 * rings * rings) * uNFGlow;
    col = vec3(0.02);
  } else {
    float vein = nfVeins(vB.x, vB.y, fract(vPh * 13.7));
    float sap = nfSap(vB.y, vPh);
    em = vCol * (vein * (2.5 + 6.5 * sap) + 0.22 * sap + hw * (0.5 + 2.5 * vein)) * uNFGlow;
  }
  gl_FragColor = vec4(nfFinish(col, em, vDist, vW.y), 1.0);
${OUT}
}
`;

/** Trunk segment (LOD0): unit band (cos θ, v, sin θ; caps scaled by k) → the titan's tapered, fluted trunk between
 *  aSeg.x and aSeg.y (tree-relative m), H = aSeg.z, R0 = aSeg.w. instanceMatrix = the segment frame (D03's write). */
const TRUNK_VERT = /* glsl */ `
${VERT_LIB}
${BARK_VARY}
attribute float aCap;
attribute float aU;
attribute vec4 aSeg;
attribute vec4 aTr;
void main() {
  float k = length(position.xz);
  float ang = aU * 6.2831853;
  // aTr.w: extra depth below the segment's bottom (the stump reaches into slopes; its frame centre stays D03's)
  float yt = mix(aSeg.x - aTr.w, aSeg.y, position.y);
  float H = aSeg.z;
  float R0 = aSeg.w;
  float r = nfTrunkR(yt, H, R0);
  float fl = 0.06 * sin(7.0 * ang + yt * 0.004) + 0.035 * sin(13.0 * ang - yt * 0.011);
  float but = 1.0 - smoothstep(0.0, 0.09 * H, yt);
  r *= (1.0 + fl) * (1.0 + but * but * (0.45 + 0.35 * sin(5.0 * ang)));
  vec3 lp = vec3(cos(ang) * k * r, yt - 0.5 * (aSeg.x + aSeg.y), sin(ang) * k * r);
  vec4 wp = modelMatrix * instanceMatrix * vec4(lp, 1.0);
  vec3 n = aCap > 0.5 ? vec3(0.0, position.y > 0.5 ? 1.0 : -1.0, 0.0) : normalize(vec3(cos(ang), 0.65 * R0 / max(H, 1.0), sin(ang)));
  vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * n);
  vW = wp.xyz;
  vB = vec2(aU, yt);
  vPh = aTr.z;
  vCap = aCap;
  vRad = k * r;
  vCol = nfInstCol();
  vFd = nfFade(aTr.xy);
  gl_Position = nfProject(vW);
}
`;

/** Root arch (LOD0): a tube along a quadratic Bézier in the instance's XY plane (outward +X). aRoot = (x0, y0, d,
 *  apex), aRoot2 = (width, H, R0, foot y: the ground under its foot, relative to the tree base, minus the burial). */
const ROOT_VERT = /* glsl */ `
${VERT_LIB}
${BARK_VARY}
attribute float aU;
attribute vec4 aRoot;
attribute vec4 aRoot2;
attribute vec4 aTr;
void main() {
  float t = position.x;
  vec2 P0 = aRoot.xy;
  vec2 P2 = vec2(aRoot.z, aRoot2.w);
  vec2 P1 = vec2(0.5 * (P0.x + P2.x), 2.0 * max(aRoot.w, aRoot2.w + 60.0) - 0.5 * (P0.y + P2.y));
  float it = 1.0 - t;
  vec2 B = it * it * P0 + 2.0 * t * it * P1 + t * t * P2;
  vec2 T = normalize(2.0 * it * (P1 - P0) + 2.0 * t * (P2 - P1));
  vec2 Nn = vec2(-T.y, T.x);
  float r = aRoot2.x * (1.15 - 0.55 * t) * (1.0 + 0.07 * sin(t * 23.0 + position.y * 3.0));
  vec3 nl = vec3(Nn * position.y, position.z);
  vec3 lp = vec3(B, 0.0) + nl * r;
  vec4 wp = modelMatrix * instanceMatrix * vec4(lp, 1.0);
  vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * nl);
  vW = wp.xyz;
  float L = length(P1 - P0) + length(P2 - P1);
  vB = vec2(aU, t * L + aRoot.y);
  vPh = aTr.z;
  vCap = 0.0;
  vRad = 0.0;
  vCol = nfInstCol();
  vFd = nfFade(aTr.xy);
  gl_Position = nfProject(vW);
}
`;

// ─────────────────────────────── tiers (petal fans) ───────────────────────────────

const PETAL_VARY = /* glsl */ `
varying vec2 vUW;
varying vec3 vN;
varying float vPh;
`;

const PETAL_FRAG = /* glsl */ `
${FRAG_LIB}
${PETAL_VARY}
void main() {
  nfDither(vFd);
  vec3 V = normalize(cameraPosition - vW);
  vec3 N = normalize(vN);
  if (!gl_FrontFacing) N = -N;
  float ndv = abs(dot(N, V));
  float fr = pow(1.0 - ndv, 2.0);
  float g = nfPetalGlow(vUW);
  float breathe = 0.85 + 0.15 * sin(uTime * 0.9 + vPh * 6.283 + vUW.x * 2.0);
  float hw = nfHeartWave(vW);
  vec3 col = vec3(0.016, 0.012, 0.026) + vCol * 0.035 + nfSky(reflect(-V, N)) * 0.12 * fr;
  vec3 em = vCol * (g * (1.0 + 0.5 * fr) * breathe + hw * 2.5) * uNFGlow;
  gl_FragColor = vec4(nfFinish(col, em, vDist, vW.y), 1.0);
${OUT}
}
`;

/** Tier (LOD0): 40 petals in one unit geometry (position = (u along, w across, petal index)); aTier = (R, rIn, n,
 *  droop), aMask = (petal bits 0–19, bits 20–39, fold 0..1, rotation). instanceMatrix = the hub frame. */
const TIER_VERT = /* glsl */ `
${VERT_LIB}
${PETAL_VARY}
attribute vec4 aTier;
attribute vec4 aMask;
attribute vec4 aTr;
void main() {
  float idx = position.z;
  float u = position.x;
  float w = position.y;
  float n = aTier.z;
  uint bits = uint(idx < 19.5 ? aMask.x : aMask.y);
  uint bit = uint(idx < 19.5 ? idx : idx - 20.0);
  vUW = vec2(u, w);
  vN = vec3(0.0, 1.0, 0.0);
  vPh = aTr.z;
  vCol = vec3(0.0);
  vW = vec3(0.0);
  vDist = 0.0;
  vFd = vec2(1.0, 0.0);
  if (idx >= n || ((bits >> bit) & 1u) == 0u) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float R = aTier.x;
  float rIn = aTier.y;
  float droop = aTier.w;
  float phi = aMask.w + 6.2831853 * (idx + 0.5) / n;
  float rho = mix(rIn, R, u);
  float shape = pow(sin(3.14159 * pow(u, 0.62)), 0.8);
  float halfW = 3.14159 * rho / n * 1.2 * max(shape, 0.06);
  float lr = rho - rIn;
  float drop = droop * lr * (0.5 + 0.5 * u);
  float sway = sin(uTime * 0.35 + idx * 1.7 + aTr.z * 6.283) * 6.0 * u * u;
  float ly = -drop + 0.06 * halfW * w * w + sway;
  float fa = aMask.z * 1.25;
  float cf = cos(fa);
  float sf = sin(fa);
  float lr2 = lr * cf + ly * sf;
  float ly2 = -lr * sf + ly * cf;
  vec3 dR = vec3(cos(phi), 0.0, sin(phi));
  vec3 dT = vec3(-sin(phi), 0.0, cos(phi));
  vec3 lp = dR * (rIn + lr2) + dT * (w * halfW) + vec3(0.0, ly2, 0.0);
  // normal: radial slope, the cupped edges, then the fold
  float sl = -droop * (0.5 + u);
  vec3 Tr = vec3(cf + sl * sf, -sf + sl * cf, 0.0);
  vec3 Tt = vec3(0.12 * w * sf, 0.12 * w * cf, 1.0);
  vec3 nr = normalize(cross(Tt, Tr));
  vec3 nl = dR * nr.x + vec3(0.0, nr.y, 0.0) + dT * nr.z;
  vec4 wp = modelMatrix * instanceMatrix * vec4(lp, 1.0);
  vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * nl);
  vW = wp.xyz;
  vCol = nfInstCol();
  vFd = nfFade(aTr.xy);
  gl_Position = nfProject(vW);
}
`;

/** Petal glider: one petal (position = (u, w, 0)), instanceMatrix scaled (length, length, half width). */
const GLIDER_VERT = /* glsl */ `
${VERT_LIB}
${PETAL_VARY}
attribute vec4 aTr;
void main() {
  float u = position.x;
  float w = position.y;
  float shape = pow(sin(3.14159 * pow(u, 0.62)), 0.8);
  float bend = -0.07 * u * u + 0.05 * w * w;
  vec3 lp = vec3(u - 0.5, bend, w * max(shape, 0.06));
  vec4 wp = modelMatrix * instanceMatrix * vec4(lp, 1.0);
  vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * vec3(0.14 * u, 1.0, -0.1 * w));
  vUW = vec2(u, w);
  vPh = aTr.z;
  vW = wp.xyz;
  vCol = nfInstCol();
  vFd = nfFadeD(aTr.xy, aTr.w);
  gl_Position = nfProject(vW);
}
`;

// ─────────────────────────────── pods, mushrooms ───────────────────────────────

const POD_VARY = /* glsl */ `
varying vec3 vN;
varying vec3 vO;
varying float vPh;
varying float vKind;
`;

const POD_VERT = /* glsl */ `
${VERT_LIB}
${POD_VARY}
attribute vec4 aTr;
void main() {
  vec3 p = position;
  // a seed pod: a little longer than wide, ribbed
  float ang = atan(p.z, p.x);
  float rib = 1.0 + 0.06 * cos(ang * 6.0);
  vec3 lp = vec3(p.x * rib, p.y * 1.25, p.z * rib);
  vec4 wp = modelMatrix * instanceMatrix * vec4(lp, 1.0);
  vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
  vO = p;
  vPh = aTr.z;
  vKind = aTr.w;
  vW = wp.xyz;
  vCol = nfInstCol();
  vFd = nfFade(aTr.xy);
  gl_Position = nfProject(vW);
}
`;

const POD_FRAG = /* glsl */ `
${FRAG_LIB}
${POD_VARY}
void main() {
  nfDither(vFd);
  vec3 V = normalize(cameraPosition - vW);
  vec3 N = normalize(vN);
  float ndv = abs(dot(N, V));
  float core = pow(ndv, 2.5);
  float rib = 0.5 + 0.5 * cos(atan(vO.z, vO.x) * 6.0);
  float pulse = 1.0 + 0.3 * sin(uTime * 2.2 + vPh * 6.283) + nfHeartWave(vW) * 2.0;
  vec3 em;
  if (vKind > 0.5) {
    // the Heart Tree's core: a white-hot heart that beats
    float beat = pow(0.5 + 0.5 * sin(uTime * 2.6), 6.0);
    em = mix(vCol, vec3(1.0, 0.95, 1.0), core * 0.8) * (3.0 + 4.0 * core + 3.0 * beat) * uNFGlow;
  } else {
    em = mix(vCol, vec3(1.0), core * core * 0.55) * (2.4 + 2.2 * core + 0.7 * rib) * pulse * uNFGlow;
  }
  gl_FragColor = vec4(nfFinish(vec3(0.02), em, vDist, vW.y), 1.0);
${OUT}
}
`;

/** Mushroom: unit lathe (stem, cap, gills: aPart 0/1/2), instanceMatrix scaled by its height. */
const SHROOM_VERT = /* glsl */ `
${VERT_LIB}
${POD_VARY}
attribute float aPart;
attribute vec4 aTr;
void main() {
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
  vO = position;
  vPh = aTr.z;
  vKind = aPart;
  vW = wp.xyz;
  vCol = nfInstCol();
  vFd = nfFade(aTr.xy);
  gl_Position = nfProject(vW);
}
`;

const SHROOM_FRAG = /* glsl */ `
${FRAG_LIB}
${POD_VARY}
void main() {
  nfDither(vFd);
  vec3 V = normalize(cameraPosition - vW);
  vec3 N = normalize(vN);
  if (!gl_FrontFacing) N = -N;
  float fr = pow(1.0 - abs(dot(N, V)), 3.0);
  vec3 col = vec3(0.014, 0.012, 0.022) + nfSky(reflect(-V, N)) * 0.4 * fr;
  float pulse = 0.85 + 0.15 * sin(uTime * 1.3 + vPh * 6.283) + nfHeartWave(vW);
  vec3 em;
  float a = atan(vO.z, vO.x);
  float r = length(vO.xz);
  if (vKind < 0.5) {
    em = vCol * 0.35 * (1.0 - smoothstep(0.0, 0.06, abs(fract(a * 1.9 + vO.y * 3.0) - 0.5))) * uNFGlow;
  } else if (vKind < 1.5) {
    float spots = step(0.82, nfHash(floor(vec2(a * 5.0, r * 14.0))));
    em = vCol * (0.45 + 2.6 * spots + 2.2 * smoothstep(0.42, 0.5, r)) * pulse * uNFGlow;
  } else {
    float gill = 1.0 - smoothstep(0.0, 0.12, abs(fract(a * 9.55) - 0.5));
    em = vCol * (1.2 + 2.8 * gill) * pulse * uNFGlow;
  }
  gl_FragColor = vec4(nfFinish(col, em, vDist, vW.y), 1.0);
${OUT}
}
`;

// ─────────────────────────────── vines ───────────────────────────────

const VINE_VERT = /* glsl */ `
${VERT_LIB}
uniform vec4 uNFWhip;
uniform vec3 uNFWhipV;
attribute vec4 aVine;
attribute vec4 aTr;
varying vec2 vV;
varying float vI;
varying float vPh;
varying float vL;
void main() {
  vec3 anchor = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  float s = position.y;
  float L = aVine.x;
  float ph = aVine.z;
  float amp = aVine.w * s * s;
  float lean = s * s * L * 0.012;
  vec3 p = anchor + vec3(sin(uTime * 0.6 + ph + s * 2.2) * amp + uWind.x * lean, -s * L, cos(uTime * 0.43 + ph * 1.7 + s * 1.3) * amp * 0.6 + uWind.z * lean);
  vec3 T = normalize(vec3(cos(uTime * 0.6 + ph + s * 2.2) * aVine.w * 2.0 * s * 2.2 / max(L, 1.0) + uWind.x * 0.024 * s, -1.0, uWind.z * 0.024 * s));
  // a jet tearing past whips the strands along and away (the anchor end stays put)
  if (uNFWhip.w > 0.0) {
    vec3 dv = p - uNFWhip.xyz;
    float dd = length(dv);
    if (dd < uNFWhip.w) {
      float k = (1.0 - dd / uNFWhip.w);
      k *= k * min(1.0, s * 4.0);
      float sp = min(1.0, length(uNFWhipV) / 120.0);
      vec3 vd = length(uNFWhipV) > 1.0 ? normalize(uNFWhipV) : vec3(0.0);
      p += (vd * 55.0 * sp + (dd > 0.5 ? dv / dd : vec3(0.0)) * 22.0) * k;
    }
  }
  vec3 V = normalize(cameraPosition - p);
  vec3 side = cross(T, V);
  float sl = length(side);
  side = sl > 1e-4 ? side / sl : vec3(1.0, 0.0, 0.0);
  float d = length(cameraPosition - p);
  float w0 = aVine.y * (1.0 - 0.55 * s);
  float ww = max(w0, d * uNFPx * 0.9);
  vI = clamp(w0 / ww, 0.15, 1.0);
  p += side * position.x * ww;
  vV = vec2(position.x, s);
  vPh = ph;
  vL = L;
  vW = p;
  vCol = nfInstCol();
  vFd = nfFade(aTr.xy);
  gl_Position = nfProject(p);
}
`;

const VINE_FRAG = /* glsl */ `
${FRAG_LIB}
varying vec2 vV;
varying float vI;
varying float vPh;
varying float vL;
void main() {
  nfDither(vFd);
  float bead = smoothstep(0.78, 1.0, fract(vV.y * vL / 55.0 - uTime * 0.55 + vPh));
  float core = 1.0 - vV.x * vV.x;
  float tipFade = 1.0 - smoothstep(0.9, 1.0, vV.y);
  vec3 em = vCol * (0.8 + 3.2 * bead) * (0.5 + 0.5 * core) * 2.0 * vI * tipFade * uNFGlow * (1.0 + nfHeartWave(vW) * 2.0);
  gl_FragColor = vec4(nfFinish(vec3(0.01), em, vDist, vW.y), 1.0);
${OUT}
}
`;

// ─────────────────────────────── LOD1: the whole tree in ~640 triangles ───────────────────────────────

/** Tier pairs (x, y): floor(x) = hub height, fract(x) = droop; floor(y) = radius, fract(y) × 64 = petal count. */
const TREE_ATTRS = /* glsl */ `
attribute vec4 aT0;
attribute vec4 aT1;
attribute vec4 aT2;
attribute vec4 aTB;
attribute vec4 aTr;
vec2 nfTier(int k) {
  if (k == 0) return aT0.xy;
  if (k == 1) return aT0.zw;
  if (k == 2) return aT1.xy;
  if (k == 3) return aT1.zw;
  if (k == 4) return aT2.xy;
  return aT2.zw;
}
`;

const LOD1_VARY = /* glsl */ `
varying vec2 vB;
varying vec3 vN;
varying float vPh;
varying float vK;
varying vec2 vUW;
varying float vTn;
`;

const LOD1_VERT = /* glsl */ `
${VERT_LIB}
${TREE_ATTRS}
${LOD1_VARY}
attribute float aK;
attribute float aU;
void main() {
  float H = aTB.x;
  float R0 = aTB.y;
  vec3 lp;
  vec3 nl;
  vK = aK;
  vUW = vec2(0.0);
  vB = vec2(0.0);
  vTn = 32.0;
  if (aK < 0.5) {
    float yt = mix(-0.06 * H, H, position.y);
    float r = nfTrunkR(yt, H, R0);
    float but = 1.0 - smoothstep(0.0, 0.09 * H, yt);
    r *= 1.0 + but * but * 0.5;
    lp = vec3(position.x * r, yt, position.z * r);
    nl = vec3(position.x, 0.65 * R0 / H, position.z);
    vB = vec2(aU, yt);
  } else if (aK < 9.5) {
    vec2 tr = nfTier(int(aK - 0.5));
    if (tr.y <= 0.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vW = vec3(0.0); vDist = 0.0; vFd = vec2(1.0, 0.0); vCol = vec3(0.0); vN = vec3(0.0, 1.0, 0.0); vPh = 0.0;
      return;
    }
    float u = position.y;
    float ty = floor(tr.x);
    float tR = floor(tr.y);
    vTn = max(8.0, floor(fract(tr.y) * 64.0 + 0.5));
    float rIn = nfTrunkR(ty, H, R0) * 0.92;
    float rho = mix(rIn, tR, u);
    float drop = fract(tr.x) * (rho - rIn) * (0.5 + 0.5 * u);
    lp = vec3(position.x * rho, ty - drop, position.z * rho);
    nl = normalize(vec3(position.x * 0.15, 1.0, position.z * 0.15));
    float ang = atan(position.z, position.x);
    vUW = vec2(u, ang);
  } else {
    float ri = aK - 10.0;
    float az = ri * 1.5708 + 0.4 + aTr.z * 6.283;
    float t = position.x;
    vec2 P0 = vec2(R0 * 0.85, 95.0);
    vec2 P2 = vec2(aTB.w, -25.0);
    vec2 P1 = vec2(0.5 * (P0.x + P2.x), 2.0 * 150.0 - 0.5 * (P0.y + P2.y));
    float it = 1.0 - t;
    vec2 B = it * it * P0 + 2.0 * t * it * P1 + t * t * P2;
    vec2 T = normalize(2.0 * it * (P1 - P0) + 2.0 * t * (P2 - P1));
    vec2 Nn = vec2(-T.y, T.x);
    float r = R0 * 0.24 * (1.15 - 0.55 * t);
    vec3 nr = vec3(Nn * position.y, position.z);
    vec3 q = vec3(B, 0.0) + nr * r;
    float ca = cos(az);
    float sa = sin(az);
    lp = vec3(q.x * ca - q.z * sa, q.y, q.x * sa + q.z * ca);
    nl = vec3(nr.x * ca - nr.z * sa, nr.y, nr.x * sa + nr.z * ca);
    vB = vec2(aU, t * 400.0);
  }
  vec4 wp = modelMatrix * instanceMatrix * vec4(lp, 1.0);
  vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * nl);
  vW = wp.xyz;
  vPh = aTr.z;
  vCol = nfInstCol();
  vFd = nfFade(aTr.xy);
  gl_Position = nfProject(vW);
}
`;

const LOD1_FRAG = /* glsl */ `
${FRAG_LIB}
${LOD1_VARY}
void main() {
  nfDither(vFd);
  vec3 V = normalize(cameraPosition - vW);
  vec3 N = normalize(vN);
  if (!gl_FrontFacing) N = -N;
  float ndv = abs(dot(N, V));
  float hw = nfHeartWave(vW);
  vec3 col;
  vec3 em;
  if (vK > 0.5 && vK < 9.5) {
    // the petal fan: the tier's own petal count cut out of the cone (scalloped rim), same glow as the full petals
    float n = vTn;
    float pw = fract((vUW.y + vPh * 6.283) * n / 6.2831853) * 2.0 - 1.0;
    float u = vUW.x;
    float shape = pow(sin(3.14159 * pow(clamp(u, 0.0, 1.0), 0.62)), 0.8) * 1.2;
    if (u > 0.25 && abs(pw) > shape) discard;
    vec2 uw = vec2(u, clamp(pw / max(shape, 0.06), -1.0, 1.0));
    float fr = pow(1.0 - ndv, 2.0);
    col = vec3(0.016, 0.012, 0.026) + vCol * 0.035 + nfSky(reflect(-V, N)) * 0.12 * fr;
    em = vCol * (nfPetalGlow(uw) * (1.0 + 0.5 * fr) + hw * 2.5) * uNFGlow;
  } else {
    float fr = pow(1.0 - ndv, 4.0);
    col = vec3(0.012, 0.01, 0.02) + nfSky(reflect(-V, N)) * (0.06 + 0.6 * fr);
    float vein = nfVeins(vB.x, vB.y, fract(vPh * 13.7));
    float sap = vK < 0.5 ? nfSap(vB.y, vPh) : 0.0;
    em = vCol * (vein * (2.5 + 6.5 * sap) + 0.22 * sap + hw * (0.5 + 2.5 * vein)) * uNFGlow;
  }
  gl_FragColor = vec4(nfFinish(col, em, vDist, vW.y), 1.0);
${OUT}
}
`;

// ─────────────────────────────── impostors ───────────────────────────────

const IMP_VARY = /* glsl */ `
varying vec2 vQ;
varying float vHD;
varying float vCamH;
varying vec4 vI0;
varying vec4 vI1;
varying vec4 vI2;
varying vec3 vTB;
varying float vHeart;
`;

const IMP_VERT = /* glsl */ `
${VERT_LIB}
${TREE_ATTRS}
${IMP_VARY}
void main() {
  vec3 base = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  float H = aTB.x;
  float Rm = max(max(max(aT0.y, aT0.w), max(aT1.y, aT1.w)), max(aT2.y, aT2.w));
  vec2 tc = cameraPosition.xz - base.xz;
  float hd = length(tc);
  vec2 rt = hd > 1.0 ? vec2(-tc.y, tc.x) / hd : vec2(1.0, 0.0);
  float W = Rm * 1.06 + 30.0;
  float y = mix(-40.0, H * 1.03 + 40.0, position.y);
  vec3 wp = base + vec3(rt.x, 0.0, rt.y) * (position.x * W) + vec3(0.0, y, 0.0);
  vQ = vec2(position.x * W, y);
  vHD = max(hd, 1.0);
  vCamH = cameraPosition.y - base.y;
  vI0 = aT0;
  vI1 = aT1;
  vI2 = aT2;
  vTB = vec3(H, aTB.y, aTr.z);
  vHeart = aTr.w;
  vW = wp;
  vCol = nfInstCol();
  vFd = nfFade(aTr.xy);
  gl_Position = nfProject(wp);
}
`;

const IMP_FRAG = /* glsl */ `
${FRAG_LIB}
${IMP_VARY}
vec2 impTier(int k) {
  if (k == 0) return vI0.xy;
  if (k == 1) return vI0.zw;
  if (k == 2) return vI1.xy;
  if (k == 3) return vI1.zw;
  if (k == 4) return vI2.xy;
  return vI2.zw;
}
void main() {
  nfDither(vFd);
  vec2 q = vQ;
  float H = vTB.x;
  float R0 = vTB.y;
  float ph = vTB.z;
  float px = max(fwidth(q.x), 0.5);
  float best = 1e9;
  vec3 em = vec3(0.0);
  vec3 col = vec3(0.0);
  bool hit = false;
  // the Heart Tree's core: a beacon seen to the horizon (in front of everything of its tree)
  if (vHeart > 0.5) {
    vec2 dc = vec2(q.x, q.y - 0.6 * H) / max(120.0, px * 3.0);
    float rc = dot(dc, dc);
    if (rc < 1.0) {
      float beat = pow(0.5 + 0.5 * sin(uTime * 2.6), 6.0);
      vec3 hc = mix(vCol, vec3(1.0, 0.95, 1.0), 0.6 * (1.0 - rc));
      gl_FragColor = vec4(nfFinish(vec3(0.02), hc * (3.0 + 2.5 * (1.0 - rc) + 2.0 * beat) * uNFGlow, vDist, vW.y), 1.0);
${OUT}
      return;
    }
  }
  // canopy tiers: the disc seen from the camera (an ellipse squashed by the elevation angle), petals and glowing rims
  for (int k = 0; k < 6; k++) {
    vec2 trp = impTier(k);
    if (trp.y <= 0.0) continue;
    vec2 tr = floor(trp);
    float tn = max(8.0, floor(fract(trp.y) * 64.0 + 0.5));
    float rIn = nfTrunkR(tr.x, H, R0) * 0.92;
    float drop = fract(trp.x) * 0.75 * (tr.y - rIn);
    float dy = vCamH - (tr.x - drop * 0.5);
    float sb = abs(dy) / length(vec2(dy, vHD));
    float cb = vHD / length(vec2(dy, vHD));
    float ey = max(tr.y * sb + drop * 0.5 * cb, 3.0 * px);
    vec2 e = vec2(q.x / tr.y, (q.y - (tr.x - drop * 0.5)) / ey);
    float rr = dot(e, e);
    if (rr >= 1.0) continue;
    float a = atan(e.y, e.x);
    float pw = fract((a + ph * 6.283) * tn / 6.2831853) * 2.0 - 1.0;
    float u = sqrt(rr);
    float shape = pow(sin(3.14159 * pow(u, 0.62)), 0.8) * 1.2;
    if (u > 0.3 && abs(pw) > shape) continue;
    float key = abs(dy);
    if (key < best) {
      best = key;
      hit = true;
      vec2 uw = vec2(u, clamp(pw / max(shape, 0.06), -1.0, 1.0));
      col = vec3(0.016, 0.012, 0.026) + vCol * 0.035;
      em = vCol * nfPetalGlow(uw) * 1.1;
    }
  }
  if (!hit) {
    // trunk: black glass with vein lines + the sap pulse
    float r = nfTrunkR(q.y, H, R0);
    if (q.y > -10.0 && q.y < H && abs(q.x) < r + px * 0.5) {
      hit = true;
      float sx = q.x / max(r, 1.0);
      float vein = 1.0 - smoothstep(0.0, max(0.08, px / r * 2.0), abs(fract(sx * 2.5 + q.y * 0.0022 + ph) - 0.5));
      float sap = nfSap(q.y, ph);
      col = vec3(0.012, 0.01, 0.02) + uHorizon * 0.12 * (1.0 - sx * sx);
      em = vCol * (vein * (1.6 + 5.0 * sap) * clamp(r / (px * 3.0), 0.3, 1.0) + 0.3 * sap);
    }
  }
  if (!hit) {
    // light-vines hanging under the lowest tiers (18 columns per tier, pixel-wide floor)
    for (int k = 0; k < 6; k++) {
      vec2 trp = impTier(k);
      if (trp.y <= 0.0) continue;
      vec2 tr = floor(trp);
      float c = floor((q.x / tr.y + 1.0) * 9.0);
      if (c < 0.0 || c > 17.0) continue;
      float h = nfHash(vec2(c + float(k) * 31.0, ph * 97.0));
      if (h < 0.4) continue;
      float xc = ((c + 0.2 + 0.6 * h) / 9.0 - 1.0) * tr.y;
      float len = 100.0 + 300.0 * h * h;
      float yb = tr.x - 0.09 * (tr.y - nfTrunkR(tr.x, H, R0)) * 0.5 - 10.0;
      if (q.y > yb || q.y < yb - len) continue;
      float wv = max(2.0, px * 0.9);
      float dx = abs(q.x - xc);
      if (dx > wv) continue;
      hit = true;
      col = vec3(0.01);
      em = vCol * 1.6 * (1.0 - dx / wv) * (1.0 - (yb - q.y) / len) * clamp(2.0 / wv, 0.25, 1.0);
      break;
    }
  }
  if (!hit) discard;
  em = (em + vCol * nfHeartWave(vW) * 1.5) * uNFGlow;
  gl_FragColor = vec4(nfFinish(col, em, vDist, vW.y), 1.0);
${OUT}
}
`;

// ─────────────────────────────── pod halos (no bloom) ───────────────────────────────

/** Additive shell around every pod (and the Heart's core) for tiers without bloom: bright in the middle, soft rim. */
const HALO_VERT = /* glsl */ `
${VERT_LIB}
attribute vec4 aTr;
varying float vA;
void main() {
  vec3 lp = position * vec3(2.3, 2.7, 2.3);
  vec4 wp = modelMatrix * instanceMatrix * vec4(lp, 1.0);
  vec3 n = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
  vec3 V = normalize(cameraPosition - wp.xyz);
  vA = pow(abs(dot(n, V)), 1.8) * (1.0 + 0.25 * sin(uTime * 2.2 + aTr.z * 6.283));
  vW = wp.xyz;
  vCol = nfInstCol();
  vFd = nfFade(aTr.xy);
  gl_Position = nfProject(vW);
}
`;

const HALO_FRAG = /* glsl */ `
${FRAG_LIB}
varying float vA;
void main() {
  nfDither(vFd);
  float hz = hazeAmount(vDist, cameraPosition.y, vW.y, uFogFar);
  gl_FragColor = vec4(vCol * vA * 0.5 * (1.0 - 0.8 * hz) * uNFGlow, 1.0);
${OUT}
}
`;

// ─────────────────────────────── factories ───────────────────────────────

function make(name: string, vert: string, frag: string, side: THREE.Side = THREE.FrontSide): THREE.ShaderMaterial {
  const m = new THREE.ShaderMaterial({ name, uniforms: shared(), vertexShader: vert, fragmentShader: frag, side, fog: false });
  return m;
}

export interface NFMaterials {
  trunk: THREE.ShaderMaterial;
  root: THREE.ShaderMaterial;
  tier: THREE.ShaderMaterial;
  glider: THREE.ShaderMaterial;
  pod: THREE.ShaderMaterial;
  shroom: THREE.ShaderMaterial;
  vine: THREE.ShaderMaterial;
  lod1: THREE.ShaderMaterial;
  imp: THREE.ShaderMaterial;
  halo: THREE.ShaderMaterial;
}

export function createMaterials(): NFMaterials {
  return {
    trunk: make('neonforest.trunk', TRUNK_VERT, BARK_FRAG),
    root: make('neonforest.root', ROOT_VERT, BARK_FRAG),
    tier: make('neonforest.tier', TIER_VERT, PETAL_FRAG, THREE.DoubleSide),
    glider: make('neonforest.glider', GLIDER_VERT, PETAL_FRAG, THREE.DoubleSide),
    pod: make('neonforest.pod', POD_VERT, POD_FRAG),
    shroom: make('neonforest.shroom', SHROOM_VERT, SHROOM_FRAG, THREE.DoubleSide),
    vine: make('neonforest.vine', VINE_VERT, VINE_FRAG, THREE.DoubleSide),
    lod1: make('neonforest.lod1', LOD1_VERT, LOD1_FRAG, THREE.DoubleSide),
    imp: make('neonforest.impostor', IMP_VERT, IMP_FRAG, THREE.DoubleSide),
    halo: (() => {
      const m = make('neonforest.podHalo', HALO_VERT, HALO_FRAG);
      m.transparent = true;
      m.depthWrite = false;
      m.blending = THREE.AdditiveBlending;
      return m;
    })(),
  };
}
