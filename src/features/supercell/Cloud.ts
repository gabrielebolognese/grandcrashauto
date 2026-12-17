import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';

/**
 * T4-N01 · the supercell's look: 4 draw calls.
 *  1. tower + anvil: one lathe (SEG × rings) whose vertex shader scales the profile by the storm's core / anvil radii and
 *     heights, rotates the base bands, bulges the cauliflower column, lowers mammatus pouches under the anvil and
 *     spreads the anvil downwind. Lit-cumulus fragment (sun side, self-shadow by height, green hail tint low, inner
 *     lightning patches, distance haze to ~45 km).
 *  2. shelf cloud: a wedge-shaped roll tube on an arc ahead of the core (gust front).
 *  3. wall cloud + funnel stub: a short rotating lathe hanging under the updraft (lowers before a tornado).
 *  4. rain / hail shafts: 4 camera-facing curtains (3 in the core, 1 = the downburst's rain bomb), green inside the core.
 * The meshes sit at the origin with `noOriginShift` (the owner writes LOCAL positions into uniforms every frame) and
 * clamp their depth to the far plane, so the tower stays visible from tens of km.
 */

const NOISE = /* glsl */ `
float sc_h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float sc_n(vec2 p, float per) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float x0 = mod(i.x, per), x1 = mod(i.x + 1.0, per);
  return mix(mix(sc_h(vec2(x0, i.y)), sc_h(vec2(x1, i.y)), f.x), mix(sc_h(vec2(x0, i.y + 1.0)), sc_h(vec2(x1, i.y + 1.0)), f.x), f.y);
}
float sc_f(vec2 p, float per) {
  return sc_n(p, per) * 0.55 + sc_n(p * 2.0 + 7.1, per * 2.0) * 0.3 + sc_n(p * 4.0 + 3.7, per * 4.0) * 0.15;
}
`;

/** Shared fragment lighting: lit cumulus, haze, night, flashes. */
const LOOK = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform float uNight;
uniform float uLightning;
vec3 sc_light(vec3 N, float shade, float n) {
  float sun = clamp(dot(N, uSunDir) * 0.5 + 0.5, 0.0, 1.0);
  vec3 lit = mix(vec3(0.62, 0.66, 0.7), vec3(1.0), sun) * (0.55 + 0.45 * uSunColor);
  vec3 dark = vec3(0.12, 0.14, 0.16);
  vec3 c = mix(dark, lit, clamp(shade, 0.0, 1.0)) * (0.82 + 0.3 * n);
  return c * (1.0 - 0.86 * uNight);
}
vec3 sc_haze(vec3 c, float d, float far) {
  float hz = 1.0 - exp(-pow(d / far, 1.3));
  hz = min(hz, 0.82);
  hz = max(hz, clamp(uFogDensity, 0.0, 1.0) * smoothstep(400.0, 5000.0, d) * 0.85);
  return mix(c, uFogColor * 0.95, hz);
}
`;

const DITHER = /* glsl */ `
float sc_dither(vec2 fc) { return fract(52.9829189 * fract(dot(fc, vec2(0.06711056, 0.00583715)))); }
`;

// ─────────────────────────────── 1 · tower + anvil ───────────────────────────────
const TOWER_VS = /* glsl */ `
attribute vec4 aRing;   // core weight, anvil weight, height fraction, kind (0 column, 1 anvil underside, 2 anvil top, 3 overshoot, 4 base)
attribute vec2 aN;      // profile normal (radial, up)
uniform vec4 uC;        // LOCAL centre x, ground y, z, clock
uniform vec4 uS;        // core R, anvil A, base height, top height (above the ground)
uniform vec4 uShift;    // anvil direction x, z, anvil shift (m), growth k 0..1
varying vec3 vN;
varying vec3 vW;
varying float vY;
varying float vKind;
varying vec2 vUv;
varying float vDist;
${NOISE}
void main() {
  float k = uShift.w;
  float R = uS.x;
  float A = mix(R * 0.9, uS.y, smoothstep(0.35, 1.0, k));
  float base = uS.z;
  float H = (uS.w - base) * mix(0.22, 1.0, smoothstep(0.0, 0.75, k));
  float yf = aRing.z;
  float kind = aRing.w;
  float t = uC.w;
  float rot = t * 0.02 * (1.0 - smoothstep(0.05, 0.55, yf));
  float ang = uv.x * 6.2831853 + rot;
  vec3 dir = vec3(sin(ang), 0.0, cos(ang));
  float r = aRing.x * R + aRing.y * A;
  // cauliflower: big turrets on the column, small lumps on the anvil
  float bump = sc_f(vec2(uv.x * 14.0, yf * 10.0 - t * 0.003), 14.0);
  float colK = 1.0 - smoothstep(0.62, 0.8, yf);
  r *= 1.0 + (bump - 0.45) * mix(0.05, 0.22, colK) * step(kind, 3.5);
  float y = base + yf * H;
  // mammatus pouches under the anvil
  if (kind > 0.5 && kind < 1.5) {
    vec2 m = vec2(uv.x * 90.0, yf * 40.0);
    float c = sin(m.x) * sin(m.y + 1.3);
    y -= max(c, 0.0) * 260.0 * smoothstep(0.2, 0.7, aRing.y);
  }
  // overshooting top: a dome pulsing above the anvil
  if (kind > 2.5 && kind < 3.5) y += (0.4 + 0.25 * sin(t * 0.05)) * 900.0 * (1.0 - aRing.x);
  float sh = smoothstep(0.55, 0.85, yf) * uShift.z * smoothstep(0.35, 1.0, k);
  vec3 wp = vec3(uC.x + uShift.x * sh, uC.y + y, uC.z + uShift.y * sh) + dir * r;
  if (kind > 3.5) wp.y += bump * 40.0;
  vN = normalize(dir * aN.x + vec3(0.0, aN.y, 0.0));
  vW = wp;
  vY = yf;
  vKind = kind;
  vUv = uv;
  vDist = distance(cameraPosition, wp);
  vec4 clip = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const TOWER_FS = /* glsl */ `
uniform vec4 uC;
uniform vec4 uLook;     // inner flash, darkness, green, fade 0..1
uniform vec4 uFlash;    // flash centre: angle fraction, height fraction, size, 0
uniform vec4 uHole;     // punched hole in the anvil top: LOCAL x, z, radius, open 0..1
varying vec3 vN;
varying vec3 vW;
varying float vY;
varying float vKind;
varying vec2 vUv;
varying float vDist;
${NOISE}
${LOOK}
${DITHER}
void main() {
  if (uLook.w < 0.999 && sc_dither(gl_FragCoord.xy) > uLook.w) discard;
  // the hailstone punched out through the anvil top: a ragged hole that heals from its rim
  float rim = 0.0;
  if (uHole.w > 0.001 && vKind > 1.5 && vKind < 3.5) {
    vec2 hv = vW.xz - uHole.xy;
    float hd = length(hv);
    vec2 hu = hv / max(hd, 1.0);
    float edge = uHole.z * uHole.w * (0.7 + 0.55 * sc_n(hu * 3.0 + 11.0 + uC.w * 0.004, 999.0));
    if (hd < edge) discard;
    rim = 1.0 - smoothstep(edge, edge * 1.35 + 30.0, hd);
  }
  vec3 N = gl_FrontFacing ? vN : -vN;
  float n = sc_f(vec2(vUv.x * 40.0, vY * 30.0 - uC.w * 0.01), 40.0);
  // self-shadow: the lower column is in its own shade, the anvil top is bright, the underside dark
  float shade = mix(0.18, 1.0, smoothstep(0.0, 0.8, vY));
  if (vKind > 0.5 && vKind < 1.5) shade *= 0.35;
  if (vKind > 3.5) shade = 0.05;
  vec3 col = sc_light(N, shade * (0.75 + 0.35 * n), n);
  col *= 1.0 - uLook.y * (1.0 - smoothstep(0.0, 0.5, vY));
  // hail core: a sickly green glow low in the column
  col = mix(col, vec3(0.18, 0.3, 0.25), uLook.z * (1.0 - smoothstep(0.02, 0.35, vY)) * 0.6);
  // lightning inside the tower: a patch lit from within + the global flash
  float da = abs(fract(vUv.x - uFlash.x + 0.5) - 0.5) * 6.0;
  float dy = (vY - uFlash.y) * 3.0;
  float patchK = exp(-(da * da + dy * dy) / max(uFlash.z, 0.01));
  col += vec3(0.75, 0.8, 1.0) * (uLook.x * patchK * 1.8 + uLightning * 0.25);
  col += vec3(1.0, 0.96, 0.88) * rim * 0.35 * uHole.w * (1.0 - 0.86 * uNight); // the torn rim catches the sun
  col = sc_haze(col, vDist, 45000.0);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// ─────────────────────────────── 2 · shelf cloud ───────────────────────────────
const SHELF_VS = /* glsl */ `
attribute vec2 aT;      // s along the arc -1..1, tube angle 0..2π
uniform vec4 uC;        // LOCAL storm centre x, ground y, z, clock
uniform vec4 uH;        // heading sin, cos, arc radius, height of the roll
uniform vec4 uSz;       // roll half width, half height, arc half angle, k
varying vec3 vN;
varying float vS;
varying float vV;
varying float vDist;
${NOISE}
void main() {
  float s = aT.x;
  float phi = aT.y;
  float head = atan(uH.x, uH.y);
  float a = head + s * uSz.z;
  vec3 od = vec3(sin(a), 0.0, cos(a));
  float taper = sqrt(max(0.0, 1.0 - s * s)) * uSz.w;
  float n = sc_f(vec2(s * 18.0 + uC.w * 0.02 + sin(phi) * 1.2, cos(phi) * 1.2), 999.0); // continuous round the tube (no seam)
  float w = uSz.x * taper * (0.75 + 0.5 * n);
  float h = uSz.y * taper * (0.8 + 0.4 * n);
  // a wedge: flat underside, the leading edge tucked down, billowing on top
  float cx = cos(phi), cy = sin(phi);
  float lower = cy < 0.0 ? 0.35 : 1.0;
  vec3 p = vec3(uC.x, uC.y + uH.w, uC.z) + od * (uH.z + cx * w * (cx > 0.0 ? 1.25 : 0.8)) + vec3(0.0, cy * h * lower - max(cx, 0.0) * h * 0.35, 0.0);
  vN = normalize(od * cx + vec3(0.0, cy, 0.0));
  vS = s;
  vV = cy;
  vDist = distance(cameraPosition, p);
  vec4 clip = projectionMatrix * viewMatrix * vec4(p, 1.0);
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const SHELF_FS = /* glsl */ `
uniform vec4 uC;
uniform vec4 uLook;
varying vec3 vN;
varying float vS;
varying float vV;
varying float vDist;
${NOISE}
${LOOK}
${DITHER}
void main() {
  if (uLook.w < 0.999 && sc_dither(gl_FragCoord.xy) > uLook.w) discard;
  vec3 N = gl_FrontFacing ? vN : -vN;
  float n = sc_f(vec2(vS * 60.0 + uC.w * 0.05, vV * 4.0), 999.0);
  float shade = mix(0.12, 0.7, smoothstep(-0.6, 0.9, vV));
  vec3 col = sc_light(N, shade * (0.7 + 0.5 * n), n);
  col += vec3(0.6, 0.65, 0.9) * uLightning * 0.2;
  col = sc_haze(col, vDist, 30000.0);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// ─────────────────────────────── 3 · wall cloud + funnel stub ───────────────────────────────
const WALL_VS = /* glsl */ `
attribute vec4 aRing;   // radius fraction, part (0 wall, 1 funnel), height fraction within the part, 0
uniform vec4 uW;        // LOCAL centre x, ground y, z, wall radius
uniform vec4 uW2;       // cloud base AGL, wall bottom AGL, funnel length fraction, clock
uniform vec4 uW3;       // spin rad/s, k visible, 0, 0
varying vec3 vN;
varying float vH;
varying float vPart;
varying vec2 vUv;
varying float vDist;
${NOISE}
void main() {
  float part = aRing.y;
  float hf = aRing.z;
  float t = uW2.w;
  float spin = t * uW3.x * (part > 0.5 ? 2.5 : 1.0);
  float ang = uv.x * 6.2831853 + spin;
  vec3 dir = vec3(sin(ang), 0.0, cos(ang));
  float r = aRing.x * uW.w;
  float y;
  if (part < 0.5) {
    y = mix(uW2.x, uW2.y, hf);
    r *= 1.0 + 0.12 * (sc_f(vec2(uv.x * 10.0 + hf * 2.0, hf * 6.0 - t * 0.05), 10.0) - 0.5);
  } else {
    float len = uW2.y * uW2.z;
    y = uW2.y - hf * len;
    r *= 1.0 + 0.3 * sin(hf * 9.0 + t * 2.0);
  }
  r *= uW3.y;
  vec3 p = vec3(uW.x, uW.y + y, uW.z) + dir * r;
  vN = normalize(dir + vec3(0.0, part < 0.5 ? -0.3 : 0.0, 0.0));
  vH = hf;
  vPart = part;
  vUv = uv;
  vDist = distance(cameraPosition, p);
  vec4 clip = projectionMatrix * viewMatrix * vec4(p, 1.0);
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const WALL_FS = /* glsl */ `
uniform vec4 uW2;
uniform vec4 uW3;
varying vec3 vN;
varying float vH;
varying float vPart;
varying vec2 vUv;
varying float vDist;
${NOISE}
${LOOK}
${DITHER}
void main() {
  if (uW3.y < 0.02) discard;
  if (vPart > 0.5 && uW2.z < 0.01) discard;
  vec3 N = gl_FrontFacing ? vN : -vN;
  float n = sc_f(vec2(vUv.x * 16.0 + vH * 3.0, vH * 12.0 - uW2.w * 0.3), 16.0);
  float band = smoothstep(0.3, 0.8, sc_n(vec2(vUv.x * 8.0 - vH * 4.0, vH * 3.0), 8.0));
  vec3 col = sc_light(N, (0.12 + 0.2 * band) * (0.7 + 0.5 * n), n);
  col = mix(col, vec3(0.2, 0.19, 0.17), vPart * 0.5);
  col += vec3(0.6, 0.65, 0.9) * uLightning * 0.3;
  col = sc_haze(col, vDist, 30000.0);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// ─────────────────────────────── 4 · rain / hail shafts ───────────────────────────────
export const SHAFTS = 4;
const SHAFT_VS = /* glsl */ `
attribute vec3 aI;      // shaft index, u 0..1, v 0..1
uniform vec4 uA[${SHAFTS}];  // LOCAL x, z, half width, alpha
uniform vec4 uB[${SHAFTS}];  // top y, bottom y, green, darkness
varying vec2 vUv;
varying vec4 vB;
varying float vA;
varying float vDist;
void main() {
  int i = int(aI.x + 0.5);
  vec4 A = uA[i];
  vec4 B = uB[i];
  vec3 c = vec3(A.x, 0.0, A.y);
  vec3 tc = vec3(cameraPosition.x, 0.0, cameraPosition.z) - c;
  vec3 right = normalize(vec3(tc.z, 0.0, -tc.x) + vec3(1e-4, 0.0, 0.0));
  vec3 p = c + right * (aI.y * 2.0 - 1.0) * A.z;
  p.y = mix(B.y, B.x, aI.z);
  vUv = vec2(aI.y, aI.z);
  vB = B;
  vA = A.w;
  vDist = distance(cameraPosition, p);
  vec4 clip = projectionMatrix * viewMatrix * vec4(p, 1.0);
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const SHAFT_FS = /* glsl */ `
uniform float uTime;
varying vec2 vUv;
varying vec4 vB;
varying float vA;
varying float vDist;
${NOISE}
${LOOK}
void main() {
  if (vA < 0.003) discard;
  float u = vUv.x, v = vUv.y;
  float streak = sc_n(vec2(u * 90.0, v * 6.0 + uTime * 1.6), 90.0) * 0.6 + sc_n(vec2(u * 31.0, v * 2.0 + uTime * 0.9), 31.0) * 0.4;
  float edge = smoothstep(0.0, 0.3, u) * smoothstep(1.0, 0.7, u);
  float vert = smoothstep(0.0, 0.08, v) * (1.0 - smoothstep(0.85, 1.0, v));
  float a = vA * edge * vert * (0.55 + 0.45 * streak) * smoothstep(30.0, 400.0, vDist);
  if (a < 0.003) discard;
  vec3 rain = vec3(0.32, 0.36, 0.4);
  vec3 green = vec3(0.16, 0.3, 0.24);
  vec3 col = mix(rain, green, vB.z) * (1.0 - 0.6 * vB.w) * (0.75 + 0.35 * streak);
  col *= 1.0 - 0.86 * uNight;
  col += vec3(0.5, 0.55, 0.8) * uLightning * 0.25;
  col = sc_haze(col, vDist, 40000.0);
  gl_FragColor = vec4(col, min(a, 0.92));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/** One storm's render state, written by the storm each frame (LOCAL). */
export interface CloudView {
  x: number;
  y: number;
  z: number;
  R: number;
  A: number;
  base: number;
  top: number;
  /** Heading (unit XZ) and anvil spread direction (unit XZ). */
  hx: number;
  hz: number;
  ax: number;
  az: number;
  k: number;
  fade: number;
  green: number;
  dark: number;
  /** Wall cloud centre (LOCAL), radius, bottom AGL, funnel fraction, spin, visible k. */
  wx: number;
  wz: number;
  wy: number;
  wr: number;
  wBottom: number;
  funnel: number;
  spin: number;
  /** Wall-cloud weight 0..1 (a cyclic storm occludes the old one and builds the next). */
  wallK: number;
}

/** Tower profile rings: [core weight, anvil weight, height fraction, kind, normal radial, normal up]. */
const PROFILE: number[][] = [
  [0.0, 0, 0.0, 4, 0, -1],
  [0.45, 0, 0.0, 4, 0, -1],
  [0.85, 0, 0.0, 4, 0.2, -1],
  [1.0, 0, 0.02, 0, 0.8, -0.6],
  [1.06, 0, 0.08, 0, 1, -0.1],
  [1.1, 0, 0.2, 0, 1, 0],
  [1.06, 0, 0.34, 0, 1, 0.1],
  [1.0, 0, 0.48, 0, 1, 0.15],
  [0.94, 0, 0.6, 0, 1, 0.1],
  [0.9, 0, 0.68, 0, 1, -0.2],
  [0.6, 0.25, 0.74, 1, 0.4, -1],
  [0.25, 0.55, 0.79, 1, 0.2, -1],
  [0.05, 0.85, 0.83, 1, 0.3, -1],
  [0, 1.0, 0.86, 2, 1, -0.2],
  [0, 1.02, 0.885, 2, 1, 0.3],
  [0, 0.92, 0.91, 2, 0.4, 1],
  [0, 0.65, 0.925, 2, 0.1, 1],
  [0, 0.35, 0.935, 2, 0.05, 1],
  [0.45, 0, 0.94, 3, 0.5, 1],
  [0.25, 0, 0.97, 3, 0.6, 1],
  [0.0, 0, 0.98, 3, 0, 1],
];

function towerGeometry(seg: number): THREE.BufferGeometry {
  const rings = PROFILE.length;
  const pos: number[] = [];
  const uv: number[] = [];
  const ring: number[] = [];
  const nrm: number[] = [];
  const idx: number[] = [];
  for (let j = 0; j < rings; j++) {
    const p = PROFILE[j];
    const nl = Math.sqrt(p[4] * p[4] + p[5] * p[5]) || 1;
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      const r = p[0] + p[1] * 5;
      pos.push(Math.sin(a) * r, p[2], Math.cos(a) * r);
      uv.push(i / seg, j / (rings - 1));
      ring.push(p[0], p[1], p[2], p[3]);
      nrm.push(p[4] / nl, p[5] / nl);
    }
  }
  for (let j = 0; j < rings - 1; j++)
    for (let i = 0; i < seg; i++) {
      const a = j * (seg + 1) + i, b = a + seg + 1;
      idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  const g = new THREE.BufferGeometry();
  g.setIndex(idx);
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('aRing', new THREE.Float32BufferAttribute(ring, 4));
  g.setAttribute('aN', new THREE.Float32BufferAttribute(nrm, 2));
  return g;
}

function shelfGeometry(segS: number, segT: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const t: number[] = [];
  const idx: number[] = [];
  for (let j = 0; j <= segS; j++) {
    const s = (j / segS) * 2 - 1;
    for (let i = 0; i <= segT; i++) {
      const phi = (i / segT) * Math.PI * 2;
      pos.push(s, Math.sin(phi), Math.cos(phi));
      t.push(s, phi);
    }
  }
  for (let j = 0; j < segS; j++)
    for (let i = 0; i < segT; i++) {
      const a = j * (segT + 1) + i, b = a + segT + 1;
      idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  const g = new THREE.BufferGeometry();
  g.setIndex(idx);
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aT', new THREE.Float32BufferAttribute(t, 2));
  return g;
}

/** Wall cloud rings: [radius fraction, part, height fraction]. */
const WALL: number[][] = [
  [1.15, 0, 0], [1.05, 0, 0.25], [1.0, 0, 0.55], [0.92, 0, 0.85], [0.7, 0, 1.0], [0.0, 0, 1.0],
];
const FUNNEL = 8;

function wallGeometry(seg: number): THREE.BufferGeometry {
  const rows: number[][] = WALL.slice();
  for (let i = 0; i <= FUNNEL; i++) {
    const h = i / FUNNEL;
    rows.push([0.22 * (1 - h) + 0.035 * h, 1, h]);
  }
  const pos: number[] = [];
  const uv: number[] = [];
  const ring: number[] = [];
  const idx: number[] = [];
  for (let j = 0; j < rows.length; j++) {
    const p = rows[j];
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      pos.push(Math.sin(a) * p[0], -p[2], Math.cos(a) * p[0]);
      uv.push(i / seg, j / (rows.length - 1));
      ring.push(p[0], p[1], p[2], 0);
    }
  }
  for (let j = 0; j < rows.length - 1; j++) {
    if (j === WALL.length - 1) continue; // the wall's closing disc and the funnel are separate strips
    for (let i = 0; i < seg; i++) {
      const a = j * (seg + 1) + i, b = a + seg + 1;
      idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setIndex(idx);
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('aRing', new THREE.Float32BufferAttribute(ring, 4));
  return g;
}

function shaftGeometry(): THREE.BufferGeometry {
  const ai: number[] = [];
  const pos: number[] = [];
  const idx: number[] = [];
  for (let s = 0; s < SHAFTS; s++) {
    const o = s * 4;
    for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      ai.push(s, u, v);
      pos.push(u, v, 0);
    }
    idx.push(o, o + 1, o + 2, o + 2, o + 1, o + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setIndex(idx);
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aI', new THREE.Float32BufferAttribute(ai, 3));
  return g;
}

export class CloudRenderer {
  readonly tower: THREE.Mesh;
  readonly shelf: THREE.Mesh;
  readonly wall: THREE.Mesh;
  readonly shafts: THREE.Mesh;
  readonly materials: THREE.ShaderMaterial[];
  private towerMat: THREE.ShaderMaterial;
  private shelfMat: THREE.ShaderMaterial;
  private wallMat: THREE.ShaderMaterial;
  private shaftMat: THREE.ShaderMaterial;
  private seg = 0;
  /** The anvil hole (ABSOLUTE centre), radius, age (s, −1 = none), heal time. */
  private holeAx = 0;
  private holeAz = 0;
  private holeR = 0;
  private holeT = -1;
  private holeS = 60;
  /** Shaft slots (written by the storm): LOCAL x, z, half width, alpha / top y, bottom y, green, dark. */
  readonly shaftA: THREE.Vector4[] = [];
  readonly shaftB: THREE.Vector4[] = [];

  constructor(private readonly ctx: GameContext) {
    const G = GLOBAL_UNIFORMS;
    const look = {
      uSunDir: G.uSunDir,
      uSunColor: G.uSunColor,
      uFogColor: G.uFogColor,
      uFogDensity: G.uFogDensity,
      uNight: G.uNight,
      uLightning: G.uLightning,
    };
    const uC = { value: new THREE.Vector4() };
    this.towerMat = new THREE.ShaderMaterial({
      vertexShader: TOWER_VS,
      fragmentShader: TOWER_FS,
      uniforms: {
        ...look,
        uC,
        uS: { value: new THREE.Vector4(2000, 10000, 1250, 14000) },
        uShift: { value: new THREE.Vector4(0, 1, 0, 0) },
        uLook: { value: new THREE.Vector4(0, 0, 0, 1) },
        uFlash: { value: new THREE.Vector4(0, 0.4, 0.1, 0) },
        uHole: { value: new THREE.Vector4(0, 0, 0, 0) },
      },
      side: THREE.DoubleSide,
    });
    this.shelfMat = new THREE.ShaderMaterial({
      vertexShader: SHELF_VS,
      fragmentShader: SHELF_FS,
      uniforms: {
        ...look,
        uC,
        uH: { value: new THREE.Vector4(0, 1, 2000, 500) },
        uSz: { value: new THREE.Vector4(200, 120, 1, 0) },
        uLook: this.towerMat.uniforms.uLook,
      },
      side: THREE.DoubleSide,
    });
    this.wallMat = new THREE.ShaderMaterial({
      vertexShader: WALL_VS,
      fragmentShader: WALL_FS,
      uniforms: {
        ...look,
        uW: { value: new THREE.Vector4(0, 0, 0, 500) },
        uW2: { value: new THREE.Vector4(1250, 300, 0, 0) },
        uW3: { value: new THREE.Vector4(0.05, 0, 0, 0) },
      },
      side: THREE.DoubleSide,
    });
    for (let i = 0; i < SHAFTS; i++) {
      this.shaftA.push(new THREE.Vector4(0, 0, 100, 0));
      this.shaftB.push(new THREE.Vector4(1000, 0, 0, 0));
    }
    this.shaftMat = new THREE.ShaderMaterial({
      vertexShader: SHAFT_VS,
      fragmentShader: SHAFT_FS,
      uniforms: { ...look, uTime: { value: 0 }, uA: { value: this.shaftA }, uB: { value: this.shaftB } },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.materials = [this.towerMat, this.shelfMat, this.wallMat, this.shaftMat];
    this.tower = new THREE.Mesh(towerGeometry(this.segments()), this.towerMat);
    this.shelf = new THREE.Mesh(shelfGeometry(48, 10), this.shelfMat);
    this.wall = new THREE.Mesh(wallGeometry(28), this.wallMat);
    this.shafts = new THREE.Mesh(shaftGeometry(), this.shaftMat);
    this.shafts.renderOrder = 4;
    for (const m of [this.tower, this.shelf, this.wall, this.shafts]) {
      m.frustumCulled = false;
      m.visible = false;
      m.matrixAutoUpdate = false;
      m.userData.noOriginShift = true;
      m.userData.owner = 'supercell';
    }
  }

  private segments(): number {
    const q = this.ctx.quality as typeof this.ctx.quality | undefined;
    this.seg = q && (q.isMobile || q.level === 'low') ? 32 : 48;
    return this.seg;
  }

  init(): void {
    this.ctx.engine.scene.add(this.tower, this.shelf, this.wall, this.shafts);
  }

  /** qualityChanged: rebuild the tower lathe at the tier's resolution. */
  requality(): void {
    const old = this.seg;
    if (this.segments() === old) return;
    this.tower.geometry.dispose();
    this.tower.geometry = towerGeometry(this.seg);
  }

  hide(): void {
    this.tower.visible = this.shelf.visible = this.wall.visible = this.shafts.visible = false;
  }

  /** Flash inside the tower: angle fraction 0..1 round it, height fraction, intensity (decays in the storm). */
  flash(angleFrac: number, heightFrac: number, size: number, k: number): void {
    const f = this.towerMat.uniforms.uFlash.value as THREE.Vector4;
    f.set(angleFrac, heightFrac, size, 0);
    const l = this.towerMat.uniforms.uLook.value as THREE.Vector4;
    l.x = Math.max(l.x, k);
  }

  /** Punch a hole (ABSOLUTE centre, radius m) through the anvil top: tears open in ~1 s, heals over `seconds`. */
  hole(ax: number, az: number, r: number, seconds: number): void {
    this.holeAx = ax;
    this.holeAz = az;
    this.holeR = r;
    this.holeT = 0;
    this.holeS = Math.max(5, seconds);
  }

  draw(v: CloudView, clock: number, dt: number): void {
    const u = this.towerMat.uniforms;
    const hv = u.uHole.value as THREE.Vector4;
    if (this.holeT >= 0) {
      this.holeT += dt;
      const t = this.holeT;
      const open = Math.min(1, t / 1.1);
      const heal = 1 - Math.min(1, Math.max(0, t - 3) / this.holeS);
      const off = this.ctx.origin.offset;
      hv.set(this.holeAx - off.x, this.holeAz - off.z, this.holeR * (0.55 + 0.45 * Math.sqrt(open)), open * heal * heal);
      if (heal <= 0) this.holeT = -1;
    } else hv.w = 0;
    (u.uC.value as THREE.Vector4).set(v.x, v.y, v.z, clock);
    (u.uS.value as THREE.Vector4).set(v.R, v.A, v.base, v.top);
    (u.uShift.value as THREE.Vector4).set(v.ax, v.az, v.A * 0.42, v.k);
    const l = u.uLook.value as THREE.Vector4;
    l.x = Math.max(0, l.x - dt * 4);
    l.y = v.dark;
    l.z = v.green;
    l.w = v.fade;
    const s = this.shelfMat.uniforms;
    (s.uH.value as THREE.Vector4).set(v.hx, v.hz, v.R * 1.08, v.base * 0.42);
    (s.uSz.value as THREE.Vector4).set(Math.min(420, v.R * 0.1), Math.min(220, v.R * 0.055), 1.05, Math.min(1, v.k * 1.3) * v.fade);
    const w = this.wallMat.uniforms;
    (w.uW.value as THREE.Vector4).set(v.wx, v.wy, v.wz, v.wr);
    (w.uW2.value as THREE.Vector4).set(v.base, v.wBottom, v.funnel, clock);
    (w.uW3.value as THREE.Vector4).set(v.spin, Math.min(1, v.k * 1.2) * v.fade * v.wallK, 0, 0);
    this.shaftMat.uniforms.uTime.value = clock % 600;
    this.tower.visible = this.shelf.visible = this.wall.visible = this.shafts.visible = true;
  }

  dispose(): void {
    for (const m of [this.tower, this.shelf, this.wall, this.shafts]) {
      m.removeFromParent();
      m.geometry.dispose();
    }
    for (const m of this.materials) m.dispose();
  }
}
