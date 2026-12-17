import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * T6-N05 · the ice slab look (one program for every sheet; uniforms per sheet).
 * MeshStandardMaterial + onBeforeCompile. Per-vertex `aIce` = (crack 0..1 at the corner, broken 0/1 per tile,
 * shore distance 0..1 for the freeze front, thickness m). The fragment draws, from the ABSOLUTE position
 * (worldPos + uOrigin: patterns never jump on an origin shift):
 *  - black ice (thin, clear, the lake's darkness showing) → milky blue-white (thick), snow drift streaks along uWind,
 *  - a two-scale Voronoi crack network: hairlines always, white fresh fractures + dark open water lines with vCrack,
 *  - frost sparkle, the white freeze / melt front (uGrow), discard on broken tiles and beyond the front,
 *  - from BELOW (the under-ice camera): a glowing blue-white ceiling, cracks blazing with daylight.
 */

export interface SheetUniforms {
  uGrow: { value: number };
  uFront: { value: number }; // 1 = freezing (white front), 0 = melting (dark wet front)
  /** T6-N05-b · the hockey rink painted into the ice: (centre x, z ABSOLUTE, yaw, on 0/1). */
  uRink: { value: THREE.Vector4 };
}

export function newSheetUniforms(): SheetUniforms {
  return { uGrow: { value: 0 }, uFront: { value: 1 }, uRink: { value: new THREE.Vector4(0, 0, 0, 0) } };
}

/** Rink size (m): half length / half width / corner radius (Rink.ts builds the boards on the same outline). */
export const RINK_HL = 30;
export const RINK_HW = 15;
export const RINK_CR = 8.5;

const VERT_PARS = /* glsl */ `
attribute vec4 aIce;
attribute float aLift;
varying vec4 vIce;
varying vec3 vIceW;
varying float vLift;
`;
const VERT_LIFT = /* glsl */ `
transformed.y += aLift;
`;
const VERT_MAIN = /* glsl */ `
vLift = aLift;
vIce = aIce;
vIceW = (modelMatrix * vec4(transformed, 1.0)).xyz;
`;

const FRAG_PARS = /* glsl */ `
uniform float uGrow;
uniform float uFront;
uniform vec3 uOrigin;
uniform vec3 uWind;
uniform float uTime;
uniform float uNight;
uniform vec4 uRink;
varying vec4 vIce;
varying vec3 vIceW;
varying float vLift;
float iceLine(float d, float w) {
  float f = fwidth(d) * 0.75 + 1e-4;
  return 1.0 - smoothstep(w - f, w + f, d);
}
vec2 iceH2(vec2 p) {
  p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
  return fract(sin(p) * 43758.5453);
}
float iceH1(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
float iceNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(iceH1(i), iceH1(i + vec2(1.0, 0.0)), u.x), mix(iceH1(i + vec2(0.0, 1.0)), iceH1(i + vec2(1.0, 1.0)), u.x), u.y);
}
// distance to the nearest Voronoi edge (F2 - F1 style, cheap 3x3)
float iceEdge(vec2 p) {
  vec2 n = floor(p), f = fract(p);
  float d1 = 8.0, d2 = 8.0;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    vec2 g = vec2(float(i), float(j));
    vec2 o = iceH2(n + g);
    vec2 r = g + o - f;
    float d = dot(r, r);
    if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
  }
  return sqrt(d2) - sqrt(d1);
}
`;

const FRAG_MAP = /* glsl */ `
vec2 ap = vIceW.xz + uOrigin.xz;
float crack = clamp(vIce.x, 0.0, 1.0);
if (vIce.y > 0.5) discard;
// freeze / melt front from the shore inward (vIce.z = 0 at the shore, 1 at the far middle)
float front = uGrow - vIce.z;
if (front < 0.0) discard;
float thick = vIce.w;
// black ice (thin) → milky blue-white (thick)
float tk = smoothstep(0.1, 1.6, thick);
vec3 black = vec3(0.07, 0.16, 0.22);
vec3 milky = vec3(0.70, 0.84, 0.92);
float cloud = iceNoise(ap * 0.045) * 0.6 + iceNoise(ap * 0.17) * 0.4;
vec3 ice = mix(black, milky, clamp(tk * 0.75 + (cloud - 0.5) * 0.5 + 0.12, 0.0, 1.0));
// snow drifts streaked along the wind
vec2 wd = normalize(uWind.xz + vec2(0.001, 0.0));
vec2 wq = vec2(dot(ap, wd), dot(ap, vec2(-wd.y, wd.x)));
float drift = smoothstep(0.55, 0.85, iceNoise(vec2(wq.x * 0.025, wq.y * 0.22)) * 0.7 + iceNoise(ap * 0.06) * 0.45);
ice = mix(ice, vec3(0.93, 0.96, 1.0), drift * (0.35 + 0.5 * tk));
// the hockey rink: resurfaced glassy ice + the painted lines (under the cracks: they cut through it)
float iceRink = 0.0;
if (uRink.w > 0.5) {
  vec2 rd = ap - uRink.xy;
  float rc = cos(uRink.z), rs = sin(uRink.z);
  vec2 q = vec2(rc * rd.x - rs * rd.y, rs * rd.x + rc * rd.y);
  vec2 aq = abs(q);
  vec2 rb = vec2(${RINK_HL.toFixed(1)}, ${RINK_HW.toFixed(1)}) - ${RINK_CR.toFixed(1)};
  float sd = length(max(aq - rb, 0.0)) - ${RINK_CR.toFixed(1)} + min(max(aq.x - rb.x, aq.y - rb.y), 0.0);
  {
    iceRink = 1.0 - smoothstep(-0.05, 0.05, sd);
    vec3 rk = vec3(0.90, 0.95, 0.99);
    float crease = (1.0 - smoothstep(1.75, 1.85, length(vec2(aq.x - 26.6, aq.y)))) * step(aq.x, 26.6);
    rk = mix(rk, vec3(0.50, 0.74, 0.96), crease * 0.85);
    vec2 fo = vec2(aq.x - 20.0, aq.y - 7.0);
    float red = iceLine(aq.x, 0.16);
    red = max(red, iceLine(abs(aq.x - 26.6), 0.05));
    red = max(red, iceLine(abs(length(fo) - 4.5), 0.06));
    red = max(red, iceLine(length(fo), 0.3));
    red = max(red, iceLine(length(vec2(aq.x - 6.0, aq.y - 7.0)), 0.3));
    float blue = iceLine(abs(aq.x - 7.6), 0.16);
    blue = max(blue, iceLine(abs(length(q) - 4.5), 0.06));
    blue = max(blue, iceLine(length(q), 0.16));
    rk = mix(rk, vec3(0.82, 0.10, 0.12), red);
    rk = mix(rk, vec3(0.10, 0.24, 0.74), blue);
    ice = mix(ice, rk, 0.94 * iceRink);
  }
}
// crack network: fine hairlines always, the big pattern opens with vCrack
float e1 = iceEdge(ap / 4.5);
float e2 = iceEdge(ap / 13.0 + 7.3);
float hair = 1.0 - smoothstep(0.0, 0.035, e1);
float fresh = 1.0 - smoothstep(0.0, 0.02 + 0.07 * crack, e2);
float big = fresh * smoothstep(0.05, 0.35, crack);
float small = (1.0 - smoothstep(0.0, 0.02 + 0.05 * crack, e1)) * smoothstep(0.3, 0.8, crack);
ice = mix(ice, ice * 1.25 + 0.08, hair * 0.35);
vec3 white = vec3(0.92, 0.97, 1.0);
ice = mix(ice, white, max(big, small * 0.8));
// open water in the middle of wide cracks
float open = (1.0 - smoothstep(0.0, 0.03 * crack, e2)) * smoothstep(0.55, 1.0, crack);
ice = mix(ice, vec3(0.02, 0.05, 0.08), open);
// the white front (freezing) / dark wet band (melting)
float band = 1.0 - smoothstep(0.0, 0.06, front);
ice = mix(ice, mix(vec3(0.15, 0.22, 0.28), vec3(1.0), uFront), band);
// pressure ridges: crushed blue-white rubble where the sheet buckles up
float ridgeK = smoothstep(0.03, 0.45, vLift);
ice = mix(ice, vec3(0.80, 0.91, 0.97), ridgeK * 0.55);
ice = mix(ice, vec3(0.32, 0.58, 0.74), (1.0 - smoothstep(0.0, 0.07, e1)) * ridgeK * 0.75);
diffuseColor.rgb = ice;
float iceSpark = step(0.996, iceH1(floor(ap * 9.0) + floor(uTime * 2.0))) * (0.4 + 0.6 * tk);
float iceOpen = open;
float iceBand = band;
float iceCrackGlow = max(big, small);
`;

const FRAG_EMIT = /* glsl */ `
#include <emissivemap_fragment>
totalEmissiveRadiance += vec3(0.85, 0.95, 1.0) * iceSpark * (0.6 + uNight * 0.6);
totalEmissiveRadiance += vec3(0.9, 0.97, 1.0) * iceBand * uFront * 0.9;
if (!gl_FrontFacing) {
  // from under the sheet: daylight glowing through, cracks blazing, the holes black
  totalEmissiveRadiance += mix(vec3(0.10, 0.32, 0.42), vec3(0.75, 0.92, 1.0), iceCrackGlow) * (1.0 - uNight * 0.7) * (1.0 - iceOpen);
}
`;

// lifted (ridge) ice: the face normal from the derivatives (flat ice keeps the smooth up normal: identical there)
const FRAG_NORMAL = /* glsl */ `
if (vLift > 0.004) normal = normalize(cross(dFdx(vViewPosition), dFdy(vViewPosition)));
`;

let mat: THREE.MeshStandardMaterial | null = null;

/** One material per sheet (the program is shared: same cache key), its own uGrow / uFront. */
export function createIceMaterial(u: SheetUniforms): THREE.MeshStandardMaterial {
  const G = GLOBAL_UNIFORMS;
  const m = new THREE.MeshStandardMaterial({ name: 'thinice', color: 0xffffff, roughness: 0.18, metalness: 0.05, side: THREE.DoubleSide });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uGrow = u.uGrow;
    sh.uniforms.uFront = u.uFront;
    sh.uniforms.uRink = u.uRink;
    sh.uniforms.uOrigin = G.uOrigin;
    sh.uniforms.uWind = G.uWind;
    sh.uniforms.uTime = G.uTime;
    sh.uniforms.uNight = G.uNight;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${VERT_LIFT}`)
      .replace('#include <project_vertex>', `#include <project_vertex>\n${VERT_MAIN}`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      .replace('#include <map_fragment>', `#include <map_fragment>\n${FRAG_MAP}`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.05, iceRink);')
      .replace('#include <normal_fragment_begin>', `#include <normal_fragment_begin>\n${FRAG_NORMAL}`)
      .replace('#include <emissivemap_fragment>', FRAG_EMIT);
  };
  m.customProgramCacheKey = () => 'thinice.v2';
  return m;
}

/** A tiny geometry carrying `aIce` (the warm-up compiles the real attribute layout). */
export function warmGeometry(): THREE.BufferGeometry {
  const g = new THREE.PlaneGeometry(1, 1);
  g.setAttribute('aIce', new THREE.BufferAttribute(new Float32Array(4 * 4), 4));
  g.setAttribute('aLift', new THREE.BufferAttribute(new Float32Array(4), 1));
  return g;
}

/** The warm-up material (never disposed: its program is the one every sheet uses). */
export function warmIceMaterial(): THREE.MeshStandardMaterial {
  return (mat ??= createIceMaterial(newSheetUniforms()));
}

/** Floes: the same ice colours without the per-tile attributes (vertex-coloured slab, white rim). */
export function floeMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ name: 'thinice.floe', vertexColors: true, roughness: 0.22, metalness: 0.04 });
}

/** Under the ice: daylight shafts falling through the hole (additive, fog-free, fades with depth). */
export function shaftMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'thinice.shaft',
    uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uNight: GLOBAL_UNIFORMS.uNight },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uNight;
      varying vec2 vUv;
      void main() {
        float rays = 0.55 + 0.45 * sin(vUv.x * 43.0 + uTime * 0.7) * sin(vUv.x * 17.0 - uTime * 0.4);
        float a = pow(vUv.y, 1.6) * rays * 0.32 * (1.0 - uNight * 0.75);
        gl_FragColor = vec4(vec3(0.62, 0.9, 1.0) * a, a);
      }`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
}
