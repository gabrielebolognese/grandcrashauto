import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * H07 · the Sky Orb's draw calls (each only while it lives): the orb (a churning layered-noise sun + a halo shell, ONE
 * mesh), the dome of white light (one sphere, the ground hides its lower half), the light threads streaming into the
 * orb (one instanced ribbon mesh, the curves are computed on the GPU) and, only without W07 sky overrides, a dark
 * full-screen veil. Every mesh sits at the scene origin with `noOriginShift` and is fed LOCAL positions through
 * uniforms / attributes each frame. Additive HDR (One / OneMinusSrcAlpha with alpha 0), fog-aware.
 */

const ADD = {
  transparent: true,
  depthWrite: false,
  depthTest: true,
  fog: true,
  blending: THREE.CustomBlending,
  blendEquation: THREE.AddEquation,
  blendSrc: THREE.OneFactor,
  blendDst: THREE.OneMinusSrcAlphaFactor,
  blendSrcAlpha: THREE.OneFactor,
  blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
} as const;

const fogFrag = (k: number) => /* glsl */ `
  #ifdef USE_FOG
    #ifdef FOG_EXP2
      float fogFactor = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
      float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    rgb *= 1.0 - fogFactor * ${k.toFixed(2)};
  #endif
`;

const OUT = /* glsl */ `
  gl_FragColor = vec4(rgb, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.a = 0.0;
`;

/** Object-space value noise + fbm (octaves from a uniform: a quality change never recompiles). */
const NOISE = /* glsl */ `
float orbH3(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float orbNoise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(orbH3(i), orbH3(i + vec3(1.0, 0.0, 0.0)), f.x),
                 mix(orbH3(i + vec3(0.0, 1.0, 0.0)), orbH3(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
             mix(mix(orbH3(i + vec3(0.0, 0.0, 1.0)), orbH3(i + vec3(1.0, 0.0, 1.0)), f.x),
                 mix(orbH3(i + vec3(0.0, 1.0, 1.0)), orbH3(i + vec3(1.0, 1.0, 1.0)), f.x), f.y), f.z);
}
float orbFbm(vec3 p, float oct) {
  float a = 0.5;
  float s = 0.0;
  for (int i = 0; i < 4; i++) {
    if (float(i) >= oct) break;
    s += a * orbNoise(p);
    p = p * 2.03 + vec3(1.7, 9.2, 3.1);
    a *= 0.5;
  }
  return s;
}
`;

// ───────────────────────────── the orb ─────────────────────────────
const ORB_VERT = /* glsl */ `
uniform vec3 uCenter;
uniform float uRadius;
uniform float uTime;
uniform float uHeat;
attribute float aShell;
varying vec3 vP;
varying vec3 vW;
varying float vShell;
#include <fog_pars_vertex>
void main() {
  vec3 n = normalize(position);
  float s = aShell > 0.5 ? 1.24 : 1.0;
  // the surface boils (slow, object space)
  float b = aShell > 0.5 ? 0.0 : sin(n.x * 7.0 + uTime * 2.3) * sin(n.y * 6.0 - uTime * 1.7) * sin(n.z * 8.0 + uTime * 2.9) * 0.03 * (0.4 + uHeat);
  vec3 wp = uCenter + n * uRadius * (s + b);
  vP = n;
  vW = wp;
  vShell = aShell;
  vec4 mvPosition = viewMatrix * vec4(wp, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const ORB_FRAG = /* glsl */ `
uniform vec3 uCenter;
uniform float uRadius;
uniform float uTime;
uniform float uHeat;
uniform vec3 uColor;
uniform float uAlpha;
uniform float uGlow;
uniform float uOct;
uniform float uInside;
varying vec3 vP;
varying vec3 vW;
varying float vShell;
#include <fog_pars_fragment>
${NOISE}
void main() {
  vec3 rgb;
  if (vShell < 0.5) {
    vec3 V = normalize(cameraPosition - vW);
    vec3 N = normalize(vW - uCenter);
    float ndv = abs(dot(N, V));
    // plasma: noise swirling round the vertical axis, bands crawling up, a second finer layer against it
    float a = uTime * 0.35;
    vec3 q = vP * 2.2;
    q.xz = mat2(cos(a), -sin(a), sin(a), cos(a)) * q.xz;
    float n1 = orbFbm(q + vec3(0.0, uTime * 0.45, 0.0), uOct);
    float n2 = orbFbm(vP * 5.3 - vec3(uTime * 0.7), max(1.0, uOct - 1.0));
    float bands = 0.5 + 0.5 * sin(vP.y * 9.0 + n1 * 6.0 - uTime * 2.2);
    float plasma = smoothstep(0.3, 0.85, n1 * 0.75 + n2 * 0.45 + bands * 0.22);
    float core = pow(ndv, 1.6);
    float rim = pow(1.0 - ndv, 2.4);
    vec3 hot = mix(uColor, vec3(1.0), 0.72 + 0.2 * uHeat);
    rgb = hot * (0.9 + 2.6 * core) * (0.5 + 0.7 * plasma) + uColor * rim * 2.6 + uColor * plasma * (0.8 + 0.8 * uHeat);
    // seen from inside: a blinding wash of its colour
    if (!gl_FrontFacing) rgb *= mix(0.32, 0.75, uInside);
  } else {
    // the halo: back faces of a wider shell, bright where the view ray passes close to the centre
    if (gl_FrontFacing) discard;
    vec3 rd = normalize(vW - cameraPosition);
    vec3 oc = uCenter - cameraPosition;
    float t = max(0.0, dot(oc, rd));
    float d = length(oc - rd * t) / max(1.0, uRadius);
    float h = 1.0 - smoothstep(0.92, 1.24, d);
    rgb = uColor * h * h * (1.3 + 0.5 * uHeat) * (1.0 - 0.6 * uInside);
  }
  rgb *= uAlpha * uGlow;
  ${fogFrag(0.55)}
  ${OUT}
}`;

/** The Sky Orb: a churning sun (ico 1280 tris) + a halo shell (ico 320 tris) in ONE draw call. */
export class SkyOrbMesh {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly geometry: THREE.BufferGeometry;
  private readonly u: {
    uCenter: { value: THREE.Vector3 };
    uRadius: { value: number };
    uTime: { value: number };
    uHeat: { value: number };
    uColor: { value: THREE.Color };
    uAlpha: { value: number };
    uGlow: { value: number };
    uOct: { value: number };
    uInside: { value: number };
  };

  constructor() {
    const core = new THREE.IcosahedronGeometry(1, 7);
    const halo = new THREE.IcosahedronGeometry(1, 3);
    core.deleteAttribute('uv');
    halo.deleteAttribute('uv');
    core.setAttribute('aShell', new THREE.Float32BufferAttribute(new Float32Array(core.getAttribute('position').count), 1));
    halo.setAttribute('aShell', new THREE.Float32BufferAttribute(new Float32Array(halo.getAttribute('position').count).fill(1), 1));
    const g = mergeGeometries([core, halo], false) ?? core;
    if (g !== core) core.dispose();
    halo.dispose();
    this.geometry = g;
    this.u = {
      uCenter: { value: new THREE.Vector3() },
      uRadius: { value: 1 },
      uTime: { value: 0 },
      uHeat: { value: 0 },
      uColor: { value: new THREE.Color(1, 0.9, 0.6) },
      uAlpha: { value: 1 },
      uGlow: { value: 1 },
      uOct: { value: 3 },
      uInside: { value: 0 },
    };
    this.material = new THREE.ShaderMaterial({
      name: 'hero-sky-orb',
      uniforms: { ...this.u, ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog) },
      vertexShader: ORB_VERT,
      fragmentShader: ORB_FRAG,
      side: THREE.DoubleSide,
      ...ADD,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.name = 'hero-sky-orb';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 11.6;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'heroOrb';
  }

  /** Draw it this frame (LOCAL centre, radius m, colour rgb, alpha, heat 0..1, time s, octaves, camera inside 0..1). */
  set(c: THREE.Vector3, r: number, col: readonly number[], alpha: number, heat: number, time: number, oct: number, inside: number, glow: number): void {
    const u = this.u;
    u.uCenter.value.copy(c);
    u.uRadius.value = Math.max(0.05, r);
    u.uColor.value.setRGB(col[0], col[1], col[2]);
    u.uAlpha.value = alpha;
    u.uHeat.value = heat;
    u.uTime.value = time;
    u.uOct.value = oct;
    u.uInside.value = inside;
    u.uGlow.value = glow;
    this.mesh.visible = alpha > 0.002 && r > 0.05;
  }

  hide(): void {
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}

// ───────────────────────────── the dome ─────────────────────────────
const DOME_VERT = /* glsl */ `
uniform vec3 uCenter;
uniform float uRadius;
uniform float uTime;
varying vec3 vP;
varying vec3 vW;
#include <fog_pars_vertex>
void main() {
  vec3 n = normalize(position);
  float b = sin(n.x * 5.0 + uTime * 1.3) * sin(n.z * 6.0 - uTime * 1.1) * sin(n.y * 4.0 + uTime * 0.9) * 0.035;
  vec3 wp = uCenter + n * uRadius * (1.0 + b);
  vP = n;
  vW = wp;
  vec4 mvPosition = viewMatrix * vec4(wp, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const DOME_FRAG = /* glsl */ `
uniform vec3 uCenter;
uniform float uTime;
uniform vec3 uColor;
uniform float uInt;
uniform float uErode;
uniform float uOct;
uniform float uGlow;
varying vec3 vP;
varying vec3 vW;
#include <fog_pars_fragment>
${NOISE}
void main() {
  vec3 V = normalize(cameraPosition - vW);
  vec3 N = normalize(vW - uCenter);
  float ndv = abs(dot(N, V));
  float rim = pow(1.0 - ndv, 2.2);
  float n1 = orbFbm(vP * 3.0 + vec3(0.0, -uTime * 0.6, 0.0), uOct);
  float n2 = orbFbm(vP * 7.0 + vec3(uTime * 0.3), max(1.0, uOct - 1.0));
  float hot = 0.7 + 0.5 * n1 + 0.3 * n2;
  // the foot of the dome (where it meets the ground) burns hottest
  float foot = 1.0 - smoothstep(0.0, 0.3, abs(vP.y));
  vec3 white = mix(uColor, vec3(1.0), 0.86);
  vec3 rgb = white * hot * (0.6 + 0.6 * ndv) + uColor * rim * 1.6 + white * foot * 0.9;
  // fading: the light tears into holes
  float er = smoothstep(uErode - 0.12, uErode + 0.12, n1 * 0.8 + n2 * 0.45);
  rgb *= uInt * uGlow * er;
  if (!gl_FrontFacing) rgb *= 0.55;
  ${fogFrag(0.45)}
  ${OUT}
}`;

/** The dome of white light (ico 1280 tris, depth-tested: the ground hides its lower half). One draw call. */
export class DomeMesh {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly geometry: THREE.BufferGeometry;
  private readonly u: {
    uCenter: { value: THREE.Vector3 };
    uRadius: { value: number };
    uTime: { value: number };
    uColor: { value: THREE.Color };
    uInt: { value: number };
    uErode: { value: number };
    uOct: { value: number };
    uGlow: { value: number };
  };

  constructor() {
    const g = new THREE.IcosahedronGeometry(1, 7);
    g.deleteAttribute('uv');
    this.geometry = g;
    this.u = {
      uCenter: { value: new THREE.Vector3() },
      uRadius: { value: 1 },
      uTime: { value: 0 },
      uColor: { value: new THREE.Color(1, 0.95, 0.8) },
      uInt: { value: 0 },
      uErode: { value: 0 },
      uOct: { value: 3 },
      uGlow: { value: 1 },
    };
    this.material = new THREE.ShaderMaterial({
      name: 'hero-orb-dome',
      uniforms: { ...this.u, ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog) },
      vertexShader: DOME_VERT,
      fragmentShader: DOME_FRAG,
      side: THREE.DoubleSide,
      ...ADD,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.name = 'hero-orb-dome';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 11.4;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'heroOrb';
  }

  /** Draw it this frame (LOCAL centre, radius, colour, intensity (HDR), erosion 0..1, time, octaves). */
  set(c: THREE.Vector3, r: number, col: readonly number[], intensity: number, erode: number, time: number, oct: number, glow: number): void {
    const u = this.u;
    u.uCenter.value.copy(c);
    u.uRadius.value = Math.max(0.1, r);
    u.uColor.value.setRGB(col[0], col[1], col[2]);
    u.uInt.value = intensity;
    u.uErode.value = erode;
    u.uTime.value = time;
    u.uOct.value = oct;
    u.uGlow.value = glow;
    this.mesh.visible = intensity > 0.003 && erode < 1.15;
  }

  hide(): void {
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}

// ───────────────────────────── the light threads ─────────────────────────────
const SEG = 20;

const THREAD_VERT = /* glsl */ `
uniform vec3 uEnd;
uniform float uTime;
uniform float uTail;
attribute vec4 aA;
attribute vec4 aC;
attribute vec4 aW;
varying float vU;
varying float vSide;
varying float vA;
#include <fog_pars_vertex>
vec3 orbBez(vec3 a, vec3 c, vec3 b, float s) {
  float o = 1.0 - s;
  return o * o * a + 2.0 * o * s * c + s * s * b;
}
void main() {
  float age = (uTime - aA.w) / max(0.05, aC.w);
  vU = position.x;
  vSide = position.y;
  vA = 0.0;
  if (age <= 0.0 || age >= 1.0 || aW.x <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  // the head accelerates into the orb (slow start, fast end)
  float h = age * age * (1.6 - 0.6 * age);
  float s = clamp(h - uTail * (1.0 - position.x), 0.0, 1.0);
  vec3 A = aA.xyz;
  vec3 B = uEnd;
  vec3 C = mix(A, B, 0.5) + aC.xyz;
  vec3 p = orbBez(A, C, B, s);
  vec3 t = 2.0 * (1.0 - s) * (C - A) + 2.0 * s * (B - C);
  vec3 v = cameraPosition - p;
  vec3 side = cross(t, v);
  float sl = length(side);
  side = sl > 1e-6 ? side / sl : vec3(0.0, 1.0, 0.0);
  float w = aW.x * (0.2 + 0.8 * position.x) * (0.75 + 0.25 * sin(uTime * 17.0 + aW.y * 6.2832));
  p += side * position.y * w;
  vA = smoothstep(0.0, 0.1, age) * (1.0 - smoothstep(0.86, 1.0, age)) * aW.w;
  vec4 mvPosition = viewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const THREAD_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uGlow;
varying float vU;
varying float vSide;
varying float vA;
#include <fog_pars_fragment>
void main() {
  float x = 1.0 - vSide * vSide;
  float core = x * x;
  float head = smoothstep(0.0, 1.0, vU);
  vec3 c = mix(uColor, vec3(1.0), 0.3 + 0.55 * head * core);
  vec3 rgb = c * (0.25 + 2.8 * head * head) * core * vA * uGlow;
  ${fogFrag(0.4)}
  ${OUT}
}`;

/**
 * The light threads: up to `cap` ribbons, each a quadratic curve from where it was born (ground, sea, clouds) into the
 * orb's centre (a uniform: the threads follow the orb), drawn head-bright with a fading tail. A ring buffer of
 * instances; one draw call.
 */
export class ThreadMesh {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly geometry: THREE.InstancedBufferGeometry;
  readonly cap: number;
  private readonly aA: THREE.InstancedBufferAttribute;
  private readonly aC: THREE.InstancedBufferAttribute;
  private readonly aW: THREE.InstancedBufferAttribute;
  private next = 0;
  private dirty = false;
  private readonly u: {
    uEnd: { value: THREE.Vector3 };
    uTime: { value: number };
    uTail: { value: number };
    uColor: { value: THREE.Color };
    uGlow: { value: number };
  };

  constructor(cap: number) {
    this.cap = cap;
    const pos = new Float32Array((SEG + 1) * 2 * 3);
    const idx: number[] = [];
    for (let i = 0; i <= SEG; i++) {
      const u = i / SEG;
      pos.set([u, -1, 0, u, 1, 0], i * 6);
      if (i < SEG) {
        const a = i * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    this.aA = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
    this.aC = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
    this.aW = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
    for (const a of [this.aA, this.aC, this.aW]) a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aA', this.aA);
    g.setAttribute('aC', this.aC);
    g.setAttribute('aW', this.aW);
    g.instanceCount = cap;
    this.geometry = g;
    this.u = {
      uEnd: { value: new THREE.Vector3() },
      uTime: { value: 0 },
      uTail: { value: 0.42 },
      uColor: { value: new THREE.Color(1, 0.9, 0.6) },
      uGlow: { value: 1 },
    };
    this.material = new THREE.ShaderMaterial({
      name: 'hero-orb-threads',
      uniforms: { ...this.u, ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog) },
      vertexShader: THREAD_VERT,
      fragmentShader: THREAD_FRAG,
      side: THREE.DoubleSide,
      ...ADD,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.name = 'hero-orb-threads';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 11.55;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'heroOrb';
  }

  /** A new thread from a LOCAL start, curving by `ctrl` (offset of the midpoint), born at `t` (feature clock), life s. */
  add(sx: number, sy: number, sz: number, cx: number, cy: number, cz: number, t: number, life: number, width: number, bright: number): void {
    const i = this.next;
    this.next = (this.next + 1) % this.cap;
    const a = this.aA.array as Float32Array;
    const c = this.aC.array as Float32Array;
    const w = this.aW.array as Float32Array;
    const o = i * 4;
    a[o] = sx;
    a[o + 1] = sy;
    a[o + 2] = sz;
    a[o + 3] = t;
    c[o] = cx;
    c[o + 1] = cy;
    c[o + 2] = cz;
    c[o + 3] = life;
    w[o] = width;
    w[o + 1] = Math.random();
    w[o + 2] = 0;
    w[o + 3] = bright;
    this.dirty = true;
  }

  /** Floating origin: every start point moves with the world. */
  shift(dx: number, dz: number): void {
    const a = this.aA.array as Float32Array;
    for (let i = 0; i < this.cap; i++) {
      a[i * 4] -= dx;
      a[i * 4 + 2] -= dz;
    }
    this.dirty = true;
  }

  /** Every thread gone (reset). */
  clear(): void {
    (this.aW.array as Float32Array).fill(0);
    this.dirty = true;
    this.mesh.visible = false;
  }

  /** Per frame: the orb centre they pour into, the clock, colour; visible while any can live. */
  frame(end: THREE.Vector3, time: number, col: readonly number[], tail: number, glow: number, visible: boolean): void {
    const u = this.u;
    u.uEnd.value.copy(end);
    u.uTime.value = time;
    u.uTail.value = tail;
    u.uColor.value.setRGB(col[0], col[1], col[2]);
    u.uGlow.value = glow;
    if (this.dirty) {
      this.dirty = false;
      this.aA.needsUpdate = true;
      this.aC.needsUpdate = true;
      this.aW.needsUpdate = true;
    }
    this.mesh.visible = visible;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}

// ───────────────────────────── fallback veil ─────────────────────────────
const VEIL_VERT = /* glsl */ `
void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

const VEIL_FRAG = /* glsl */ `
uniform float uAmount;
uniform vec3 uTint;
void main() {
  gl_FragColor = vec4(uTint * uAmount, uAmount);
}`;

/**
 * Only when env has no W07 sky overrides: the world darkens under a full-screen veil drawn before the orb (renderOrder
 * below its meshes), so the orb and the threads stay bright. Idle = invisible.
 */
export class DimVeil {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private readonly geo = new THREE.PlaneGeometry(2, 2);

  constructor() {
    this.material = new THREE.ShaderMaterial({
      name: 'hero-orb-veil',
      uniforms: { uAmount: { value: 0 }, uTint: { value: new THREE.Color(0.02, 0.02, 0.06) } },
      vertexShader: VEIL_VERT,
      fragmentShader: VEIL_FRAG,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      fog: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    const m = new THREE.Mesh(this.geo, this.material);
    m.name = 'hero-orb-veil';
    m.frustumCulled = false;
    m.matrixAutoUpdate = false;
    m.renderOrder = 11;
    m.visible = false;
    m.userData.noOriginShift = true;
    m.userData.perfOwner = 'heroOrb';
    this.mesh = m;
  }

  set(amount: number): void {
    (this.material.uniforms.uAmount as { value: number }).value = amount;
    this.mesh.visible = amount > 0.004;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.material.dispose();
  }
}
