import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';

/**
 * T8-N05 · the paint splat shader ("hint mode" decals: no scene depth texture exists, so every splat is a flat polar
 * disc laid on a surface found at splat time, conformed to the ground by 16 sampled heights).
 *
 * Geometry: centre + 2 rings × 8 vertices (r 0.55 and 1.09 = the octagon around the unit circle). position =
 * (x, which, z): `which` (-1 centre, 0..3) + the per-vertex one-hot `aSel` pick this vertex's height from aH0..aH3.
 * Per instance (all in the mesh's space: the world layer sits at the origin, car splats ride the car):
 *   aC = centre xyz, radius (0 = dead slot)      aT = tangent xyz, aspect (walls: the disc stretches down for drips)
 *   aN = normal xyz, seed                        aH0..3 = heights along N (ring 0: aH0 aH1, ring 1: aH2 aH3)
 *   aK = colour (linear rgb), alpha              aL = birth, death, fade s, style + 4 × kind (paint clock)
 * Styles: 0 plain, 1 UV (glows at night), 2 ink (white rim). Kinds: 0 ground, 1 wall (drips), 2 big ring blot,
 * 3 slick (water), 4 handprint (car / people), 5 powder (soft dusty blot).
 */

export const PAINT_UNIFORMS = {
  /** Paint clock (s): life / drips / fades are measured on it. */
  uPaintClock: { value: 0 },
};

const VERT = /* glsl */ `
attribute vec4 aSel;
attribute vec4 aC;
attribute vec4 aT;
attribute vec4 aN;
attribute vec4 aH0;
attribute vec4 aH1;
attribute vec4 aH2;
attribute vec4 aH3;
attribute vec4 aK;
attribute vec4 aL;
uniform float uPaintClock;
uniform vec3 uWind;
varying vec2 vP;
varying vec3 vW;
varying vec3 vNw;
varying vec4 vK;
varying vec4 vInfo; // age, aspect, style, kind
varying float vSeed;
varying float vD;
void main() {
  float r = aC.w;
  float age = uPaintClock - aL.x;
  float a = aK.a * (1.0 - smoothstep(aL.y - max(aL.z, 0.01), aL.y, uPaintClock));
  if (r <= 0.0 || a <= 0.003 || age < 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float which = position.y;
  float h = 0.0;
  if (which > -0.5) {
    vec4 hv = which < 0.5 ? aH0 : which < 1.5 ? aH1 : which < 2.5 ? aH2 : aH3;
    h = dot(hv, aSel);
  }
  vec3 N = normalize(aN.xyz);
  vec3 T = normalize(aT.xyz);
  vec3 C = aC.xyz;
  float z = position.z;
  float zz = z < 0.0 ? z * max(aT.w, 1.0) : z;
  // the splash: lands at 55 % and spreads out in 0.15 s
  float rs = r * mix(0.55, 1.0, smoothstep(0.0, 0.15, age));
  float kind0 = floor(aL.w / 4.0 + 0.001);
  if (kind0 > 2.5 && kind0 < 3.5) {
    // T8-N05-b: water slicks drift (the wind + a per-slick current + a slow bounded swirl), spread and turn
    float sa = min(age, 90.0);
    float ph = aN.w * 6.2832;
    vec2 cur = vec2(cos(ph), sin(ph)) * 0.14 + uWind.xz * 0.045;
    vec2 sw = (vec2(sin(ph + sa * 0.23), cos(ph * 1.7 + sa * 0.19)) - vec2(sin(ph), cos(ph * 1.7))) * (1.2 + 0.08 * r);
    C.xz += cur * sa + sw;
    rs *= 1.0 + 0.4 * smoothstep(0.0, 40.0, sa);
    float ra = sa * 0.025 * (aN.w > 0.5 ? 1.0 : -1.0);
    T = T * cos(ra) + cross(N, T) * sin(ra);
  }
  vec3 B = cross(N, T);
  float lift = 0.05 + 0.006 * r;
  vec3 lp = C + T * (position.x * rs) + B * (zz * rs) + N * (h + lift);
  vec4 wp = modelMatrix * vec4(lp, 1.0);
  vW = wp.xyz;
  vNw = normalize(mat3(modelMatrix) * N);
  vec4 mv = viewMatrix * wp;
  vD = length(mv.xyz);
  gl_Position = projectionMatrix * mv;
  vP = vec2(position.x, zz);
  vK = vec4(aK.rgb, a);
  float sk = aL.w;
  float kind = floor(sk / 4.0 + 0.001);
  vInfo = vec4(age, max(aT.w, 1.0), sk - kind * 4.0, kind);
  vSeed = aN.w;
}
`;

const FRAG = /* glsl */ `
uniform float uNight;
uniform float uWetness;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform float uFogFar;
uniform float uDripSpeed;
${HAZE_AMOUNT_PARS}
varying vec2 vP;
varying vec3 vW;
varying vec3 vNw;
varying vec4 vK;
varying vec4 vInfo;
varying float vSeed;
varying float vD;
float h11(float n) { return fract(sin(n * 12.9898 + 4.1) * 43758.5453); }
float h21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), f.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), f.x), f.y);
}
float cap(vec2 p, vec2 a, vec2 b, float r) {
  vec2 pa = p - a, ba = b - a;
  float t = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * t) - r;
}
void main() {
  vec2 p = vP;
  float s = vSeed;
  float age = vInfo.x;
  float style = vInfo.z;
  float kind = vInfo.w;
  float d = length(p);
  float ang = atan(p.y, p.x);
  float aa = max(fwidth(d), 0.004) * 0.9;
  float m = 0.0;     // paint coverage 0..1
  float edge = 1.0;  // 0 at the outline (thick lip), 1 inside
  float R = 0.6;
  if (kind > 3.5 && kind < 4.5) {
    // a handprint: palm + 5 fingers (rotated by the seed)
    float ca = cos(s * 6.2831), sa = sin(s * 6.2831);
    vec2 q = vec2(p.x * ca - p.y * sa, p.x * sa + p.y * ca) * 1.25;
    float sd = length((q - vec2(0.0, -0.18)) * vec2(1.0, 0.85)) - 0.36;
    sd = min(sd, cap(q, vec2(-0.36, -0.1), vec2(-0.62, 0.22), 0.09));
    sd = min(sd, cap(q, vec2(-0.2, 0.15), vec2(-0.27, 0.62), 0.085));
    sd = min(sd, cap(q, vec2(-0.02, 0.18), vec2(-0.02, 0.72), 0.085));
    sd = min(sd, cap(q, vec2(0.16, 0.15), vec2(0.22, 0.66), 0.08));
    sd = min(sd, cap(q, vec2(0.3, 0.06), vec2(0.42, 0.44), 0.07));
    sd += 0.03 * (vn(q * 9.0 + s * 31.0) - 0.5);
    m = 1.0 - smoothstep(-aa, aa, sd);
    edge = smoothstep(0.0, 0.05, -sd);
  } else if (kind > 4.5) {
    // powder: a soft dusty blot with a grainy edge
    float n = vn(p * 3.0 + s * 17.0) * 0.6 + vn(p * 11.0 - s * 7.0) * 0.4;
    R = 0.55 + 0.35 * n;
    m = (1.0 - smoothstep(R - 0.35, R, d)) * (0.55 + 0.45 * vn(p * 23.0 + s));
    edge = 1.0;
  } else {
    // a radial splat: noise-warped disc + spokes + droplets (+ drips on walls)
    float n1 = vn(vec2(ang * 1.6 + s * 17.0, s * 3.0));
    float n2 = vn(vec2(ang * 4.3 - s * 5.0, s * 7.0));
    R = (kind > 2.5 ? 0.78 : 0.56) + 0.13 * n1 + 0.07 * n2;
    if (kind > 1.5 && kind < 2.5) R = 0.8 + 0.08 * n1;
    float body = 1.0 - smoothstep(R - aa, R + aa, d);
    edge = smoothstep(0.0, 0.07, R - d);
    m = body;
    if (kind < 2.5) {
      float nS = 6.0 + floor(h11(s * 3.1) * 9.0);
      float sa = (ang / 6.2831853 + 0.5) * nS + s * 11.0;
      float sid = floor(sa);
      float sf = abs(fract(sa) - 0.5);
      float sLen = 0.12 + 0.3 * h11(sid * 1.7 + s * 9.0);
      float t = clamp((d - R * 0.75) / max(sLen + R * 0.25, 0.01), 0.0, 1.0);
      float sw = (0.1 + 0.16 * h11(sid * 2.9 + s)) * (1.0 - t * 0.8) * (0.6 / max(d, 0.3));
      float spoke = (1.0 - smoothstep(sw - aa * 4.0, sw + aa * 4.0, sf)) * (1.0 - smoothstep(R + sLen - aa, R + sLen + aa, d));
      // a round blob at the spoke tip
      float ta = ((sid + 0.5 - s * 11.0) / nS - 0.5) * 6.2831853;
      vec2 tip = vec2(cos(ta), sin(ta)) * (R + sLen + 0.02);
      float tipR = 0.025 + 0.035 * h11(sid * 5.3 + s);
      float blob = 1.0 - smoothstep(tipR - aa, tipR + aa, length(p - tip));
      m = max(m, max(spoke * step(R * 0.6, d), blob));
      // droplets around
      vec2 g = p * 8.0 + s * 13.0;
      vec2 gi = floor(g);
      float hp = h21(gi + s);
      vec2 c = gi + 0.2 + 0.6 * vec2(h21(gi + 3.1), h21(gi + 7.7));
      float dr = (0.12 + 0.22 * h21(gi + 1.3)) * step(hp, 0.32);
      float drop = 1.0 - smoothstep(dr - aa * 8.0, dr + aa * 8.0, length(g - c));
      m = max(m, drop * step(R + 0.04, d) * step(d, 1.04));
    }
    if (kind > 0.5 && kind < 1.5 && p.y < 0.0) {
      // drips: columns under the blob grow downward over ~3 s (paint clock)
      float cx = floor(p.x * 13.0 + s * 5.0);
      float hc = h21(vec2(cx, s * 7.0));
      float colX = (cx + 0.5 - s * 5.0 + (hc - 0.5) * 0.5) / 13.0;
      if (hc < 0.55 && abs(colX) < R * 0.85) {
        float top = -sqrt(max(R * R - colX * colX, 0.0)) + 0.06;
        float grow = 1.0 - exp(-age * uDripSpeed / 3.0);
        float L = (0.25 + 0.75 * h21(vec2(cx, s * 3.0 + 1.0))) * (vInfo.y - 1.0 + 0.2) * grow;
        float w = (0.016 + 0.022 * h21(vec2(cx + 4.0, s))) * (1.0 - 0.3 * clamp((top - p.y) / max(L, 0.01), 0.0, 1.0));
        float stem = (1.0 - smoothstep(w - aa, w + aa, abs(p.x - colX))) * step(top - L, p.y) * step(p.y, top);
        float bulb = 1.0 - smoothstep(w * 1.6 - aa, w * 1.6 + aa, length(p - vec2(colX, top - L)));
        m = max(m, max(stem, bulb));
      }
    }
  }
  m *= vK.a;
  if (m < 0.02) discard;
  vec3 base = vK.rgb;
  float grain = vn(p * 7.0 + s * 23.0);
  vec3 col = base * (0.9 + 0.16 * grain);
  // thick paint: a darker lip at the outline
  col *= 0.8 + 0.2 * edge;
  if (style > 1.5) {
    // ink: black with a white rim
    col = mix(vec3(0.92, 0.9, 0.86), vec3(0.012, 0.012, 0.016), edge);
  }
  vec3 N = normalize(vNw);
  float lit = 0.42 + 0.58 * max(dot(N, uSunDir), 0.0);
  lit *= mix(1.0, 0.14, uNight);
  vec3 outc = col * lit * mix(vec3(1.0), uSunColor, 0.6);
  // glossy wet paint (fresh paint and rain shine more)
  vec3 V = normalize(cameraPosition - vW);
  vec3 H = normalize(V + uSunDir);
  float fresh = exp(-age / 40.0);
  float gloss = (0.12 + 0.3 * fresh + 0.35 * uWetness) * (1.0 - uNight * 0.8) * (kind > 4.5 ? 0.0 : 1.0);
  outc += uSunColor * pow(max(dot(N, H), 0.0), 70.0) * gloss * (0.6 + 0.4 * grain);
  if (style > 0.5 && style < 1.5) {
    // UV: black-light glow after dark
    outc += base * (0.15 + 2.6 * uNight) * (0.85 + 0.3 * grain);
  }
  float hz = hazeAmount(vD, cameraPosition.y, vW.y, uFogFar);
  outc = mix(outc, uFogColor, hz);
  float alpha = min(m, 1.0) * (kind > 4.5 ? 0.85 : 0.93) * (1.0 - 0.6 * hz);
  gl_FragColor = vec4(outc, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/** Drip speed (× the base 3 s growth): live in CONFIG.features.technicolor via the layer. */
export const PAINT_DRIP = { value: 1 };

let shared: THREE.ShaderMaterial | null = null;

/** The one paint material (world layer + car splats share it: one program). Never disposed (warm-up rule). */
export function paintMaterial(): THREE.ShaderMaterial {
  if (shared) return shared;
  const G = GLOBAL_UNIFORMS;
  shared = new THREE.ShaderMaterial({
    name: 'fx-paint',
    uniforms: {
      uPaintClock: PAINT_UNIFORMS.uPaintClock, uWind: G.uWind,
      uNight: G.uNight, uWetness: G.uWetness, uSunDir: G.uSunDir, uSunColor: G.uSunColor, uFogColor: G.uFogColor,
      uFogFar: G.uFogFar, uDripSpeed: PAINT_DRIP,
      uTHaze: HORIZON_UNIFORMS.uTHaze, uHHaze: HORIZON_UNIFORMS.uHHaze,
    },
    vertexShader: VERT,
    fragmentShader: FRAG,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -8,
    side: THREE.DoubleSide,
  });
  return shared;
}

/** Instance attributes in shader order (name, item size 4). */
export const PAINT_ATTRS = ['aC', 'aT', 'aN', 'aH0', 'aH1', 'aH2', 'aH3', 'aK', 'aL'] as const;
export type PaintAttr = (typeof PAINT_ATTRS)[number];

/** The polar disc (centre + 2 rings × 8) with `which` in position.y and the one-hot aSel. */
export function paintDiscGeometry(): { position: Float32Array; sel: Float32Array; index: number[] } {
  const n = 17;
  const position = new Float32Array(n * 3);
  const sel = new Float32Array(n * 4);
  position[1] = -1;
  const rings = [0.55, 1.09];
  for (let ri = 0; ri < 2; ri++) {
    for (let j = 0; j < 8; j++) {
      const k = 1 + ri * 8 + j;
      const a = (j / 8) * Math.PI * 2;
      position[k * 3] = Math.cos(a) * rings[ri];
      position[k * 3 + 2] = Math.sin(a) * rings[ri];
      const slot = ri * 8 + j; // 0..15
      position[k * 3 + 1] = Math.floor(slot / 4);
      sel[k * 4 + (slot % 4)] = 1;
    }
  }
  const index: number[] = [];
  for (let j = 0; j < 8; j++) index.push(0, 1 + ((j + 1) % 8), 1 + j);
  for (let j = 0; j < 8; j++) {
    const a = 1 + j, b = 1 + ((j + 1) % 8), c = 9 + j, d = 9 + ((j + 1) % 8);
    index.push(a, b, c, b, d, c);
  }
  return { position, sel, index };
}

/** Ring sample offsets (unit disc) in slot order: the 16 heights the CPU samples. */
export const PAINT_SAMPLES: { x: number; z: number }[] = (() => {
  const out: { x: number; z: number }[] = [];
  const rings = [0.55, 1.09];
  for (let ri = 0; ri < 2; ri++) for (let j = 0; j < 8; j++) {
    const a = (j / 8) * Math.PI * 2;
    out.push({ x: Math.cos(a) * rings[ri], z: Math.sin(a) * rings[ri] });
  }
  return out;
})();
