import * as THREE from 'three';
import { sharedMaterial } from '../../core/materials';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * T2-N16 · The Void: the shared materials (one program each, warmed at init).
 *  - 'void.strata': the shaft walls. aWall = (metres along the rim, depth under the rim). Turf, topsoil, clay, gravel,
 *    limestone bands, slate, basalt; a water table that drips, gas pipes and metro tubes cut open at seeded spots, a
 *    magma glow 300–480 m down, then black. Light falls off with depth (no lights: everything is in the shader).
 *  - 'void.stars': a bottomless starfield sampled by VIEW DIRECTION (infinitely far: the shaft has no floor), faint
 *    violet / teal nebula, twinkle. Also the inside of the sky mouth.
 *  - 'void.glow': additive violet rings (the sky mouth's lip, the brush preview).
 */

const HASH = /* glsl */ `
float vdH1(float x) { return fract(sin(x * 127.1) * 43758.5453); }
float vdH2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vdN2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(vdH2(i), vdH2(i + vec2(1.0, 0.0)), u.x), mix(vdH2(i + vec2(0.0, 1.0)), vdH2(i + vec2(1.0, 1.0)), u.x), u.y);
}
`;

export function strataMaterial(): THREE.ShaderMaterial {
  return sharedMaterial(
    'void.strata',
    () =>
      new THREE.ShaderMaterial({
        name: 'void.strata',
        side: THREE.DoubleSide,
        fog: false,
        uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uNight: GLOBAL_UNIFORMS.uNight, uSunDir: GLOBAL_UNIFORMS.uSunDir },
        vertexShader: /* glsl */ `
attribute vec2 aWall;
varying vec2 vWall;
varying vec3 vN;
void main() {
  vWall = aWall;
  vN = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * (modelMatrix * vec4(position, 1.0));
}`,
        fragmentShader: /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec3 uSunDir;
varying vec2 vWall;
varying vec3 vN;
${HASH}
void main() {
  float u = vWall.x;
  float d = max(vWall.y, 0.0);
  float wv = sin(u * 0.045) * 1.4 + sin(u * 0.13 + 1.7) * 0.6 + vdN2(vec2(u * 0.08, d * 0.05)) * 2.0;
  float dd = d + wv * smoothstep(0.0, 3.0, d);
  float gr = vdN2(vec2(u * 0.9, d * 0.9));
  vec3 c;
  if (dd < 0.35) c = mix(vec3(0.20, 0.32, 0.12), vec3(0.18, 0.12, 0.07), dd / 0.35);
  else if (dd < 1.6) c = vec3(0.20, 0.13, 0.08);
  else if (dd < 6.0) c = vec3(0.52, 0.30, 0.17);
  else if (dd < 10.0) c = vec3(0.64, 0.55, 0.40) * (0.85 + 0.3 * step(0.7, gr));
  else if (dd < 70.0) c = vec3(0.46, 0.43, 0.41) * (0.88 + 0.12 * sin(dd * 1.3));
  else if (dd < 230.0) c = vec3(0.26, 0.25, 0.30) * (0.85 + 0.15 * sin(dd * 0.45 + vdN2(vec2(u * 0.05, dd * 0.1)) * 3.0));
  else c = vec3(0.13, 0.11, 0.13);
  c *= 0.85 + 0.3 * gr;
  vec3 e = vec3(0.0);
  // the water table: a wet dark line and drips running down from it
  float wt = 12.0 + sin(u * 0.02) * 1.5;
  float wet = smoothstep(wt - 2.0, wt, d) * (1.0 - smoothstep(wt + 0.4, wt + 1.2, d));
  c = mix(c, c * 0.45 + vec3(0.02, 0.05, 0.08), wet);
  float col = floor(u * 1.3);
  float dr = vdH1(col);
  float lane = step(abs(fract(u * 1.3) - 0.5), 0.1);
  if (dr > 0.8 && d > wt && d < wt + 30.0 * dr) {
    c = mix(c, c * 0.55, 0.6 * lane);
    float ph = fract(uTime * (0.35 + dr) + dr * 9.0);
    float y = wt + ph * 30.0 * dr;
    e += vec3(0.16, 0.3, 0.42) * smoothstep(1.0, 0.0, abs(d - y)) * lane;
  }
  // a gas pipe cut open every ~37 m
  float pc = floor(u / 37.0);
  if (vdH1(pc + 3.1) > 0.4) {
    float r = length(vec2(u - (pc + 0.5) * 37.0, d - 2.6));
    c = mix(c, vec3(0.95, 0.75, 0.1), smoothstep(0.56, 0.5, r) * smoothstep(0.32, 0.38, r));
    c = mix(c, vec3(0.02), smoothstep(0.36, 0.32, r));
  }
  // a metro tube every ~140 m: concrete ring, dark inside, a lit strip and rails
  float mc = floor(u / 140.0);
  if (vdH1(mc + 7.7) > 0.55) {
    vec2 q = vec2(u - (mc + 0.5) * 140.0, d - 18.0);
    float r = length(q);
    c = mix(c, vec3(0.55, 0.55, 0.52), smoothstep(3.6, 3.4, r) * smoothstep(2.8, 3.0, r));
    float ins = smoothstep(3.0, 2.8, r);
    c = mix(c, vec3(0.04, 0.04, 0.05) + vec3(0.25, 0.24, 0.22) * step(2.2, q.y) * step(abs(fract(q.x * 0.7) - 0.5), 0.1), ins);
    e += vec3(1.0, 0.82, 0.5) * smoothstep(0.35, 0.0, abs(q.y + 2.1)) * ins * 0.9;
  }
  // light: the sun reaches the top, the depth eats it
  vec3 n = normalize(vN);
  float sun = max(dot(n, normalize(uSunDir)), 0.0) * (1.0 - 0.85 * uNight);
  float amb = mix(0.5, 0.14, uNight);
  float fall = exp(-d / 60.0);
  vec3 lit = c * (amb + sun * 0.9) * (0.04 + 0.96 * fall);
  // magma far down
  float mg = smoothstep(290.0, 400.0, d) * (1.0 - smoothstep(470.0, 590.0, d));
  float cr = vdN2(vec2(u * 0.08, d * 0.12) + vec2(0.0, uTime * 0.05));
  e += mix(vec3(0.8, 0.12, 0.02), vec3(1.0, 0.55, 0.08), cr) * mg * (0.35 + 1.6 * smoothstep(0.55, 0.72, cr));
  // the violet rim (the void's edge)
  e += vec3(0.5, 0.25, 0.9) * (1.0 - smoothstep(0.0, 1.5, d)) * 0.6;
  vec3 outc = mix(lit + e, vec3(0.006, 0.0, 0.016), smoothstep(520.0, 600.0, d));
  gl_FragColor = vec4(outc, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`,
      }),
  );
}

export function starsMaterial(): THREE.ShaderMaterial {
  return sharedMaterial(
    'void.stars',
    () =>
      new THREE.ShaderMaterial({
        name: 'void.stars',
        side: THREE.DoubleSide,
        fog: false,
        uniforms: { uTime: GLOBAL_UNIFORMS.uTime },
        vertexShader: /* glsl */ `
varying vec3 vW;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vW = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`,
        fragmentShader: /* glsl */ `
uniform float uTime;
varying vec3 vW;
float vdH3(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float vdN3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(vdH3(i), vdH3(i + vec3(1, 0, 0)), f.x), mix(vdH3(i + vec3(0, 1, 0)), vdH3(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(vdH3(i + vec3(0, 0, 1)), vdH3(i + vec3(1, 0, 1)), f.x), mix(vdH3(i + vec3(0, 1, 1)), vdH3(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
void main() {
  vec3 dir = normalize(vW - cameraPosition);
  float a = uTime * 0.012;
  float ca = cos(a), sa = sin(a);
  dir = vec3(ca * dir.x - sa * dir.z, dir.y, sa * dir.x + ca * dir.z);
  vec3 col = vec3(0.004, 0.0, 0.012);
  float neb = vdN3(dir * 2.6) * 0.6 + vdN3(dir * 6.0 + 3.0) * 0.4;
  float neb2 = vdN3(dir * 4.0 + 11.0);
  col += vec3(0.42, 0.12, 0.7) * pow(neb, 3.0) * 0.5 + vec3(0.04, 0.28, 0.38) * pow(neb2, 4.0) * 0.35;
  for (int k = 0; k < 2; k++) {
    float s = 120.0 + float(k) * 170.0;
    vec3 q = dir * s;
    vec3 id = floor(q);
    float h = vdH3(id + float(k) * 17.0);
    if (h > 0.972) {
      vec3 f = fract(q) - 0.5;
      float tw = 0.55 + 0.45 * sin(uTime * (2.0 + h * 6.0) + h * 40.0);
      col += vec3(0.8 + 0.2 * h, 0.86, 1.0) * smoothstep(0.3, 0.0, length(f)) * tw * (1.6 - float(k) * 0.6);
    }
  }
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`,
      }),
  );
}

export function glowMaterial(): THREE.ShaderMaterial {
  return sharedMaterial(
    'void.glow',
    () =>
      new THREE.ShaderMaterial({
        name: 'void.glow',
        side: THREE.DoubleSide,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        fog: false,
        uniforms: { uTime: GLOBAL_UNIFORMS.uTime },
        vertexShader: /* glsl */ `
varying vec2 vP;
void main() {
  vP = position.xy;
  gl_Position = projectionMatrix * viewMatrix * (modelMatrix * vec4(position, 1.0));
}`,
        fragmentShader: /* glsl */ `
uniform float uTime;
varying vec2 vP;
void main() {
  float r = length(vP);
  float an = atan(vP.y, vP.x);
  float sw = 0.6 + 0.4 * sin(an * 7.0 - uTime * 2.6 + r * 9.0);
  float edge = smoothstep(0.0, 0.08, r - 0.88) * (1.0 - smoothstep(0.0, 0.42, r - 1.0));
  float inner = 1.0 - smoothstep(0.0, 0.05, abs(r - 1.0));
  vec3 c = vec3(0.62, 0.3, 1.0) * (edge * sw * 0.9 + inner * 1.4);
  gl_FragColor = vec4(c, 1.0);
}`,
      }),
  );
}
