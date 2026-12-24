import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * FR-0025 · Fire that belongs to the plane. The world particles (src/fx) are left behind at 144 m/s: 5 m per film frame.
 * These puffs are analytic in the frame of the burning part instead (position = f(age) along the airflow), so the fire
 * stands on the part at any speed, tapers into its wake and hands over to the world smoke trail behind the plane.
 * One draw per plume, no CPU work but a few uniforms. Two shapes share the program:
 *   uMode 0 = the hit: flash, fireball, then flames + black smoke + sparks in the slipstream;
 *   uMode 1 = the canopy (cockpit view): the blast washing over it, then smoke, licks and sparks streaming past.
 * Premultiplied blending (fire adds, smoke covers), premultiplied AFTER the encode (FR-0021).
 */
const VERT = /* glsl */ `
attribute vec4 aS;
attribute float aKind;
uniform vec3 uAnchor;
uniform mat3 uRot;
uniform vec3 uFlow;
uniform float uSpeedK;
uniform float uAge;
uniform float uEnd;
uniform float uR;
uniform float uMode;
uniform float uSide;
uniform float uHalfW;
uniform float uK;
uniform vec3 uSun;
uniform vec3 uSunCol;
varying vec2 vUV;
varying vec3 vCol;
varying float vA;
varying float vK;
varying float vSeed;
varying float vSoft;

float h1(float n) { return fract(sin(n * 91.3458) * 47453.5453); }
vec3 heatCol(float h) {
  vec3 c = mix(vec3(0.7, 0.08, 0.01), vec3(3.4, 1.05, 0.16), smoothstep(0.0, 0.55, h));
  return mix(c, vec3(7.0, 5.0, 2.8), smoothstep(0.6, 1.0, h));
}

void main() {
  // kinds: 0 smoke, 1 burst puff, 2 flame, 3 spark, 4 flash
  float once = (aKind > 0.5 && aKind < 1.5) || aKind > 3.5 ? 1.0 : 0.0;
  float life = aKind < 0.5 ? mix(0.8, 1.5, aS.w) : aKind < 1.5 ? mix(0.7, 1.3, aS.w) : aKind < 2.5 ? mix(0.28, 0.55, aS.w) : aKind < 3.5 ? mix(0.25, 0.6, aS.w) : 0.24;
  if (uMode > 0.5 && once < 0.5) life *= 0.55;
  float cyc = 0.0;
  float f = uAge / life;
  if (once < 0.5) {
    float ph = uAge / life + aS.x;
    cyc = floor(ph);
    f = ph - cyc;
  }
  float birth = uAge - f * life;
  // a new random place every cycle
  vec4 s = once > 0.5 ? aS : vec4(h1(aS.x * 7.0 + cyc), h1(aS.y * 5.0 + cyc * 1.7), h1(aS.z * 3.0 + cyc * 2.3), aS.w);
  if (f < 0.0 || f >= 1.0 || birth < 0.0 || birth > uEnd || uK <= 0.001) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vUV = vec2(0.0);
    vCol = vec3(0.0);
    vA = 0.0;
    vK = 0.0;
    vSeed = 0.0;
    vSoft = 0.0;
    return;
  }
  float t = f * life;
  float ang = s.y * 6.2831853;
  float cz = s.z * 2.0 - 1.0;
  vec3 dir = vec3(cos(ang) * sqrt(1.0 - cz * cz), cz, sin(ang) * sqrt(1.0 - cz * cz));
  vec3 p = vec3(0.0);
  vec3 streak = vec3(0.0);
  float size = uR;
  float heat = 0.0;
  float smoke = 0.0;
  float fade = 1.0;
  vec3 up = vec3(0.0, 1.0, 0.0);
  vec3 wob = vec3(sin(uAge * 9.0 + s.x * 40.0), sin(uAge * 11.0 + s.y * 40.0), cos(uAge * 8.0 + s.z * 40.0));
  if (uMode < 0.5) {
    if (aKind < 0.5) {
      float L = uR * mix(3.0, 15.0, uSpeedK);
      p = dir * uR * (0.25 + 0.7 * f) + uFlow * (uR * 0.5 + L * pow(f, 1.25)) + up * uR * (0.35 + mix(1.1, 2.4, uSpeedK) * f) + wob * uR * 0.22 * f;
      size = uR * (0.5 + 1.7 * f);
      heat = 0.5 * exp(-t * 9.0);
      smoke = smoothstep(0.0, 0.14, f) * pow(1.0 - f, 0.9) * 0.92;
    } else if (aKind < 1.5) {
      float g = 1.0 - exp(-t * 9.0);
      p = dir * uR * 1.7 * g + uFlow * uR * 7.0 * t * t * uSpeedK + up * uR * 0.6 * t;
      size = uR * (0.6 + 1.0 * g) * (0.8 + 0.4 * s.x);
      heat = exp(-t * (2.6 + 1.6 * s.x));
      smoke = smoothstep(0.02, 0.2, t) * (1.0 - f) * 0.9;
    } else if (aKind < 2.5) {
      float L = uR * mix(1.2, 4.2, uSpeedK);
      p = dir * uR * 0.42 * (1.0 - 0.5 * f) + uFlow * L * pow(f, 1.4) + up * uR * (0.2 + mix(1.4, 0.35, uSpeedK) * f) + wob * uR * 0.12;
      size = uR * (0.62 + 0.35 * s.w) * sqrt(max(0.0, sin(3.1416 * min(1.0, f * 0.85 + 0.12))));
      heat = 1.0 - 0.75 * f;
      fade = 0.75;
    } else if (aKind < 3.5) {
      p = dir * uR * (0.4 + 1.4 * f) + uFlow * uR * mix(3.0, 16.0, uSpeedK) * f;
      streak = (uFlow * mix(0.3, 1.0, uSpeedK) + dir * 0.25) * uR * 0.55;
      size = 0.035 + 0.02 * uR;
      heat = 1.0 - 0.6 * f;
      fade = 1.0 - f;
    } else {
      size = uR * (4.0 + 14.0 * t);
      heat = exp(-t * 14.0);
      fade = 0.8;
    }
  } else {
    // plane axes: +X left, +Y up, +Z nose; origin = the pilot's eye
    float side = uSide != 0.0 ? uSide : (aS.y > 0.5 ? 1.0 : -1.0);
    float calm = mix(0.32, 1.0, exp(-uAge * 1.1));
    vec3 q;
    if (aKind < 0.5) {
      size = 0.3 + 0.75 * f + 0.25 * s.w;
      q = vec3(side * (uHalfW + 0.35 + 0.9 * s.y + size * 0.6), mix(-0.7, 1.0, s.z) + 0.3 * f, 5.0 - 10.5 * f);
      smoke = smoothstep(0.0, 0.15, f) * (1.0 - f) * 0.62 * calm;
      heat = 0.12 * calm * exp(-t * 6.0);
    } else if (aKind < 1.5) {
      // the fireball overtakes the canopy, then the slipstream takes it
      size = 0.7 + 1.3 * f;
      q = vec3(side * (uHalfW + 0.5 + 1.5 * s.y + size * 0.4), mix(-0.8, 1.7, s.z), -4.5 + (5.0 + 4.0 * s.x) * (1.0 - exp(-t * 9.0)) - 16.0 * t * t);
      heat = exp(-t * 3.6);
      smoke = smoothstep(0.05, 0.3, t) * (1.0 - f) * 0.8;
    } else if (aKind < 2.5) {
      size = 0.25 + 0.35 * s.w;
      q = vec3(side * (uHalfW + 0.3 + 0.7 * s.y + size * 0.6), mix(-0.8, 0.5, s.z), 3.2 - 8.0 * f);
      heat = 1.0 - 0.7 * f;
      fade = 0.7 * calm * calm;
    } else if (aKind < 3.5) {
      q = vec3(side * (uHalfW + 0.2 + 1.8 * s.y), mix(-1.0, 1.5, s.z), 7.0 - 14.0 * f);
      streak = uRot * vec3(0.0, 0.05, -0.7);
      size = 0.018;
      heat = 1.0;
      fade = calm;
    } else {
      size = 3.5;
      q = vec3(side * (uHalfW + 2.5), 0.4, 1.5);
      heat = exp(-t * 14.0);
      fade = 0.7;
    }
    p = uRot * q;
  }
  float x = min(1.0, (uEnd - birth) * 0.5); // the last puffs get thinner as it burns out
  fade *= uK * x;
  vec3 wp = uAnchor + p;
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  vec2 c2 = position.xy;
  if (dot(streak, streak) > 0.0) {
    vec4 tv = viewMatrix * vec4(wp - streak, 1.0);
    vec2 d2 = mv.xy / max(0.1, -mv.z) - tv.xy / max(0.1, -tv.z);
    float l2 = length(d2);
    vec2 a2 = l2 > 1e-6 ? d2 / l2 : vec2(0.0, 1.0);
    vec4 c = mix(tv, mv, c2.y * 0.5 + 0.5);
    c.xy += vec2(-a2.y, a2.x) * c2.x * max(size, -c.z * 0.0012);
    mv = c;
  } else {
    float ro = s.x * 6.28 + uAge * (s.z - 0.5) * 1.5;
    mv.xy += mat2(cos(ro), sin(ro), -sin(ro), cos(ro)) * c2 * size;
  }
  gl_Position = projectionMatrix * mv;
  // never a hard quad across the lens
  fade *= smoothstep(0.15, 0.9, -mv.z);
  float wrap = 0.45 + 0.55 * clamp(dot(normalize(dir + vec3(0.0, 0.6, 0.0)), uSun) * 0.5 + 0.5, 0.0, 1.0);
  vec3 base = mix(vec3(0.018, 0.017, 0.017), vec3(0.075, 0.07, 0.066), s.w * f);
  vec3 lit = base * (uSunCol * wrap + 0.3) + vec3(2.2, 0.6, 0.12) * 0.07 * exp(-f * 5.0);
  float a = clamp(smoke * fade * (1.0 - 0.6 * heat), 0.0, 1.0);
  float hk = heat * fade * (aKind < 0.5 ? smoke : 1.0);
  vK = clamp(max(a, hk), 0.001, 1.0);
  vCol = (lit * a + heatCol(heat) * hk) / vK;
  vA = a + (aKind > 1.5 && aKind < 2.5 ? 0.35 * hk : 0.0);
  vUV = c2;
  vSeed = s.x + s.y;
  vSoft = aKind > 3.5 ? 2.0 : dot(streak, streak) > 0.0 ? 1.0 : 0.0;
}
`;

const FRAG = /* glsl */ `
varying vec2 vUV;
varying vec3 vCol;
varying float vA;
varying float vK;
varying float vSeed;
varying float vSoft;
float pH(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float pN(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(pH(i), pH(i + vec2(1.0, 0.0)), f.x), mix(pH(i + vec2(0.0, 1.0)), pH(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  float m;
  float r = length(vUV);
  if (vSoft > 1.5) {
    m = max(0.0, 1.0 - r);
    m *= m;
  } else if (vSoft > 0.5) {
    m = (1.0 - vUV.x * vUV.x) * (vUV.y * 0.5 + 0.5);
  } else {
    float n = pN(vUV * 2.2 + vSeed * 17.0) * 0.6 + pN(vUV * 5.3 + vSeed * 9.0) * 0.4;
    m = 1.0 - smoothstep(0.22 + 0.45 * n, 1.0, r);
  }
  if (m <= 0.003) discard;
  gl_FragColor = vec4(vCol, min(1.0, vA) * m);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= vK * m; // premultiply LAST
}
`;

/** The shared puff quads: smoke first, fire over it, the flash last. `k` = quality share. */
export function plumeGeometry(k: number): THREE.InstancedBufferGeometry {
  const counts = [54, 30, 44, 26].map((n) => Math.max(6, Math.round(n * k)));
  counts.push(1);
  let n = 0;
  for (const c of counts) n += c;
  const S = new Float32Array(n * 4);
  const K = new Float32Array(n);
  let i = 0;
  for (let kind = 0; kind < counts.length; kind++) {
    for (let j = 0; j < counts[kind]; j++, i++) {
      for (let q = 0; q < 4; q++) S[i * 4 + q] = Math.random();
      S[i * 4] = (j + Math.random()) / counts[kind]; // phases spread evenly: no pulsing
      K[i] = kind;
    }
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  g.setAttribute('aS', new THREE.InstancedBufferAttribute(S, 4));
  g.setAttribute('aKind', new THREE.InstancedBufferAttribute(K, 1));
  g.instanceCount = n;
  return g;
}

export class Plume {
  readonly mesh: THREE.Mesh;
  readonly mat: THREE.ShaderMaterial;
  readonly anchor = new THREE.Vector3();
  readonly rot = new THREE.Matrix3();
  /** Unit direction the slipstream blows (world), and how fast it is (0 = standing still … 1). */
  readonly flow = new THREE.Vector3(0, 1, 0);

  constructor(geo: THREE.BufferGeometry, mode: 0 | 1) {
    this.mat = new THREE.ShaderMaterial({
      name: 'planehit.plume',
      uniforms: {
        uAnchor: { value: this.anchor }, uRot: { value: this.rot }, uFlow: { value: this.flow }, uSpeedK: { value: 0 },
        uAge: { value: 0 }, uEnd: { value: 0 }, uR: { value: 1 }, uMode: { value: mode }, uSide: { value: 0 }, uHalfW: { value: 1 },
        uK: { value: 0 }, uSun: GLOBAL_UNIFORMS.uSunDir, uSunCol: GLOBAL_UNIFORMS.uSunColor,
      },
      vertexShader: VERT, fragmentShader: FRAG, transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false,
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.name = 'planehit.plume';
    this.mesh.frustumCulled = false; // placed by uAnchor
    this.mesh.visible = false;
    this.mesh.renderOrder = 4;
    this.mesh.userData.owner = 'planehit';
    this.mesh.userData.noOriginShift = true; // uAnchor is rewritten from the plane part every frame
  }

  set(age: number, end: number, r: number, speedK: number, k: number): void {
    const U = this.mat.uniforms;
    U.uAge.value = age;
    U.uEnd.value = end;
    U.uR.value = r;
    U.uSpeedK.value = speedK;
    U.uK.value = k;
    this.mesh.visible = k > 0.001;
  }

  side(side: number, halfW: number): void {
    this.mat.uniforms.uSide.value = side;
    this.mat.uniforms.uHalfW.value = halfW;
  }
}
