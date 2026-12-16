import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { setUpdateRange } from '../../npc/nogc';

/**
 * H02 · the three draw calls of the ki powers (each only while something is live): blast orbs (one instanced comet
 * shader), the Nova Beam (three merged shells in one mesh: white-hot core, form-coloured glow, soft halo) and the
 * flares (billboards: the charge ball between the palms, the muzzle at the hands, the impact star). Every mesh sits
 * at the scene origin with `noOriginShift` and is fed LOCAL positions each frame (attributes / uniforms), so the
 * floating origin only moves the data the owner shifts. Pure additive (One / OneMinusSrcAlpha with alpha 0), fog-aware.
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

const FOG_FRAG = /* glsl */ `
  #ifdef USE_FOG
    #ifdef FOG_EXP2
      float fogFactor = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
      float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    rgb *= 1.0 - fogFactor * FOG_K;
  #endif
`;

// ───────────────────────────── blast orbs ─────────────────────────────
const ORB_VERT = /* glsl */ `
uniform float uTail;
attribute vec3 aPos;
attribute vec4 aVel;
attribute vec4 aCol;
varying vec3 vN;
varying vec3 vV;
varying float vTail;
varying vec4 vCol;
#include <fog_pars_vertex>
void main() {
  vec3 f = aVel.xyz;
  vec3 up = abs(f.y) < 0.95 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
  vec3 r = normalize(cross(up, f));
  vec3 u = cross(f, r);
  vec3 p = position;
  float back = max(0.0, -p.z);
  vec3 lp = r * p.x + u * p.y + f * (p.z - back * uTail);
  vec3 wp = aPos + lp * aVel.w;
  vN = r * normal.x + u * normal.y + f * normal.z;
  vV = cameraPosition - wp;
  vTail = back;
  vCol = aCol;
  vec4 mvPosition = viewMatrix * vec4(wp, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const ORB_FRAG = /* glsl */ `
#define FOG_K 0.85
uniform float uGlow;
varying vec3 vN;
varying vec3 vV;
varying float vTail;
varying vec4 vCol;
#include <fog_pars_fragment>
void main() {
  float ndv = abs(dot(normalize(vN), normalize(vV)));
  float core = pow(ndv, 3.0);
  float rim = 1.0 - ndv;
  vec3 hot = mix(vCol.rgb, vec3(1.0), 0.75);
  vec3 rgb = vCol.rgb * (0.45 + 1.9 * rim * rim) + hot * core * 2.8;
  float a = vCol.a * (1.0 - 0.94 * smoothstep(0.0, 1.0, vTail));
  rgb *= a * uGlow;
  ${FOG_FRAG}
  gl_FragColor = vec4(rgb, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.a = 0.0;
}`;

/** One instanced comet per live ki blast: a white-hot core, a coloured fresnel rim, a stretched fading tail. */
export class OrbMesh {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly geometry: THREE.InstancedBufferGeometry;
  private readonly pos: THREE.InstancedBufferAttribute;
  private readonly vel: THREE.InstancedBufferAttribute;
  private readonly col: THREE.InstancedBufferAttribute;
  readonly cap: number;

  constructor(cap: number) {
    this.cap = cap;
    const ico = new THREE.IcosahedronGeometry(1, 1); // 80 triangles
    const g = new THREE.InstancedBufferGeometry();
    g.index = ico.index;
    g.setAttribute('position', ico.getAttribute('position'));
    g.setAttribute('normal', ico.getAttribute('normal'));
    this.pos = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    this.vel = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
    this.col = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
    for (const a of [this.pos, this.vel, this.col]) a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aPos', this.pos);
    g.setAttribute('aVel', this.vel);
    g.setAttribute('aCol', this.col);
    g.instanceCount = 0;
    this.geometry = g;
    this.material = new THREE.ShaderMaterial({
      name: 'hero-ki-orbs',
      uniforms: { uTail: { value: 4.5 }, uGlow: { value: 1 }, ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog) },
      vertexShader: ORB_VERT,
      fragmentShader: ORB_FRAG,
      ...ADD,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.name = 'hero-ki-orbs';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 11.5;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'heroBeams';
  }

  /** Write instance i (LOCAL position, unit direction, radius, colour, alpha). */
  set(i: number, x: number, y: number, z: number, dx: number, dy: number, dz: number, r: number, cr: number, cg: number, cb: number, a: number): void {
    const p = this.pos.array as Float32Array;
    const v = this.vel.array as Float32Array;
    const c = this.col.array as Float32Array;
    p[i * 3] = x;
    p[i * 3 + 1] = y;
    p[i * 3 + 2] = z;
    v[i * 4] = dx;
    v[i * 4 + 1] = dy;
    v[i * 4 + 2] = dz;
    v[i * 4 + 3] = r;
    c[i * 4] = cr;
    c[i * 4 + 1] = cg;
    c[i * 4 + 2] = cb;
    c[i * 4 + 3] = a;
  }

  commit(n: number): void {
    this.geometry.instanceCount = n;
    this.mesh.visible = n > 0;
    if (n <= 0) return;
    setUpdateRange(this.pos, n * 3);
    setUpdateRange(this.vel, n * 4);
    setUpdateRange(this.col, n * 4);
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}

// ───────────────────────────── the Nova Beam ─────────────────────────────
/** Ring positions along the beam (m): dense at the palms (the taper), sparse far away; clamped to the length. */
const RINGS = [0, 0.35, 0.8, 1.4, 2.2, 3.4, 5, 8, 13, 21, 34, 55, 90, 150, 250, 400, 650, 1000, 1600, 2400, 3200];
const SEG = 18;
const SHELLS = [0.36, 1, 1.85];

const BEAM_VERT = /* glsl */ `
uniform float uLen;
uniform float uR;
uniform float uT;
uniform vec3 uO;
uniform vec3 uX;
uniform vec3 uY;
uniform vec3 uZ;
attribute float aShell;
varying float vAlong;
varying float vShell;
varying float vAng;
varying vec3 vN;
varying vec3 vV;
#include <fog_pars_vertex>
void main() {
  float along = min(position.y, uLen);
  float taper = smoothstep(0.0, 0.9 + uR * 0.45, along);
  float wob = 1.0 + 0.07 * sin(along * 0.45 - uT * 42.0 + aShell * 2.1) + 0.04 * sin(along * 0.13 + uT * 17.0);
  float rad = uR * taper * wob;
  vec3 wp = uO + uX * (position.x * rad) + uY * along + uZ * (position.z * rad);
  vN = normalize(uX * normal.x + uZ * normal.z);
  vV = cameraPosition - wp;
  vAlong = along;
  vShell = aShell;
  vAng = uv.x;
  vec4 mvPosition = viewMatrix * vec4(wp, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const BEAM_FRAG = /* glsl */ `
#define FOG_K 0.7
uniform float uLen;
uniform float uT;
uniform float uA;
uniform float uGlow;
uniform float uNoise;
uniform float uEndFade;
uniform vec3 uColor;
varying float vAlong;
varying float vShell;
varying float vAng;
varying vec3 vN;
varying vec3 vV;
#include <fog_pars_fragment>
void main() {
  float ndv = abs(dot(normalize(vN), normalize(vV)));
  float pulse = 0.84 + 0.16 * sin(vAlong * 0.32 - uT * 58.0);
  float n = 1.0;
  if (uNoise > 0.5) {
    float n1 = sin(vAlong * 0.21 - uT * 31.0 + vAng * 12.566);
    float n2 = sin(vAlong * 0.047 - uT * 13.0 - vAng * 18.85);
    n = 0.62 + 0.24 * n1 + 0.22 * n2;
  }
  vec3 rgb;
  if (vShell < 0.5) {
    float k = pow(ndv, 0.65);
    rgb = mix(uColor, vec3(1.0), 0.85) * 3.4 * k * pulse;
  } else if (vShell < 1.5) {
    float k = pow(ndv, 1.5);
    float spiral = 0.72 + 0.28 * sin(vAng * 12.566 + vAlong * 0.11 - uT * 34.0);
    rgb = uColor * 1.7 * k * n * spiral * pulse;
  } else {
    float k = pow(ndv, 2.6) * 0.42;
    rgb = uColor * k * (0.8 + 0.2 * n);
  }
  float startFade = smoothstep(0.0, 0.6, vAlong);
  float endFade = 1.0 - uEndFade * smoothstep(uLen * 0.78, uLen, vAlong);
  rgb *= uA * startFade * endFade * uGlow;
  ${FOG_FRAG}
  gl_FragColor = vec4(rgb, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.a = 0.0;
}`;

function beamGeometry(): THREE.BufferGeometry {
  const nr = RINGS.length;
  const pos: number[] = [];
  const nrm: number[] = [];
  const uv: number[] = [];
  const shell: number[] = [];
  const idx: number[] = [];
  for (let s = 0; s < SHELLS.length; s++) {
    const base = pos.length / 3;
    const R = SHELLS[s];
    for (let i = 0; i < nr; i++) {
      for (let j = 0; j <= SEG; j++) {
        const a = (j / SEG) * Math.PI * 2;
        const c = Math.cos(a), sn = Math.sin(a);
        pos.push(c * R, RINGS[i], sn * R);
        nrm.push(c, 0, sn);
        uv.push(j / SEG, i / (nr - 1));
        shell.push(s);
      }
    }
    for (let i = 0; i < nr - 1; i++) {
      for (let j = 0; j < SEG; j++) {
        const a = base + i * (SEG + 1) + j;
        const b = a + SEG + 1;
        idx.push(a, b, a + 1, b, b + 1, a + 1);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('aShell', new THREE.Float32BufferAttribute(shell, 1));
  g.setIndex(idx);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
  return g;
}

/** The beam: origin + orthonormal basis (uY = the beam) + length + radius, all uniforms. */
export class BeamMesh {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly geometry: THREE.BufferGeometry;
  private readonly u: Record<string, THREE.IUniform>;

  constructor() {
    this.geometry = beamGeometry();
    this.u = {
      uLen: { value: 100 },
      uR: { value: 1 },
      uT: { value: 0 },
      uA: { value: 0 },
      uGlow: { value: 1 },
      uNoise: { value: 1 },
      uEndFade: { value: 0 },
      uColor: { value: new THREE.Color(1, 0.85, 0.45) },
      uO: { value: new THREE.Vector3() },
      uX: { value: new THREE.Vector3(1, 0, 0) },
      uY: { value: new THREE.Vector3(0, 1, 0) },
      uZ: { value: new THREE.Vector3(0, 0, 1) },
      ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
    };
    this.material = new THREE.ShaderMaterial({ name: 'hero-nova-beam', uniforms: this.u, vertexShader: BEAM_VERT, fragmentShader: BEAM_FRAG, side: THREE.DoubleSide, ...ADD });
    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'hero-nova-beam';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 11.6;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'heroBeams';
  }

  /** Pose + look for this frame. a = 0 hides it. */
  set(o: THREE.Vector3, d: THREE.Vector3, len: number, r: number, a: number, color: readonly number[], endFade: boolean, noise: boolean, glow: number): void {
    const u = this.u;
    this.mesh.visible = a > 0.002 && len > 0.5;
    if (!this.mesh.visible) return;
    (u.uO.value as THREE.Vector3).copy(o);
    const Y = (u.uY.value as THREE.Vector3).copy(d);
    const X = u.uX.value as THREE.Vector3;
    if (Math.abs(Y.y) < 0.95) X.set(0, 1, 0);
    else X.set(1, 0, 0);
    X.cross(Y).normalize();
    (u.uZ.value as THREE.Vector3).crossVectors(X, Y);
    u.uLen.value = len;
    u.uR.value = r;
    u.uA.value = a;
    u.uT.value = GLOBAL_UNIFORMS.uTime.value as number;
    u.uEndFade.value = endFade ? 1 : 0;
    u.uNoise.value = noise ? 1 : 0;
    u.uGlow.value = glow;
    (u.uColor.value as THREE.Color).setRGB(color[0], color[1], color[2]);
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

// ───────────────────────────── flares ─────────────────────────────
const FLARE_VERT = /* glsl */ `
attribute vec3 aPos;
attribute vec4 aCol;
attribute vec4 aF;
varying vec2 vQ;
varying vec4 vCol;
varying vec4 vF;
#include <fog_pars_vertex>
void main() {
  vec4 mvPosition = viewMatrix * vec4(aPos, 1.0);
  // pulled toward the camera by half its size: walls / the body do not cut the star in half
  vec3 toCam = normalize(-mvPosition.xyz);
  mvPosition.xyz += toCam * min(aF.x * 0.5, max(0.0, -mvPosition.z - 0.6));
  mvPosition.xy += position.xy * aF.x;
  gl_Position = projectionMatrix * mvPosition;
  vQ = position.xy * 2.0;
  vCol = aCol;
  vF = aF;
  #include <fog_vertex>
}`;

const FLARE_FRAG = /* glsl */ `
#define FOG_K 0.6
uniform float uT;
varying vec2 vQ;
varying vec4 vCol;
varying vec4 vF;
#include <fog_pars_fragment>
void main() {
  float r = length(vQ);
  if (r > 1.0) discard;
  float core = exp(-r * r * 22.0);
  float glow = exp(-r * 3.4) * 0.6;
  float ang = atan(vQ.y, vQ.x) + vF.z;
  float rays = pow(abs(cos(ang * 4.0)), 28.0) * (1.0 - smoothstep(0.05, 1.0, r));
  float rays2 = pow(abs(cos(ang * 3.0 + 0.7 + uT * 0.6)), 44.0) * (1.0 - smoothstep(0.03, 0.75, r)) * 0.7;
  float rq = (r - 0.55 - 0.05 * sin(uT * 9.0)) * 11.0; // squared by hand: pow(x < 0, 2.0) is undefined in GLSL
  float ring = vF.w > 0.5 ? exp(-rq * rq) * 0.45 : 0.0;
  float crackle = vF.w > 0.5 ? (0.75 + 0.25 * sin(ang * 9.0 + uT * 23.0) * sin(r * 21.0 - uT * 31.0)) : 1.0;
  vec3 hot = mix(vCol.rgb, vec3(1.0), clamp(core * 1.2, 0.0, 1.0));
  vec3 rgb = hot * (core * 3.2 + glow * crackle + (rays + rays2) * vF.y + ring) * vCol.a;
  rgb *= 1.0 - smoothstep(0.8, 1.0, r);
  ${FOG_FRAG}
  gl_FragColor = vec4(rgb, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.a = 0.0;
}`;

/** Flare slots. */
export const FL = { BALL: 0, MUZZLE: 1, IMPACT: 2, IMPACT2: 3 } as const;
const FL_N = 4;

/** Billboard stars: charge ball, muzzle, impact. */
export class FlareMesh {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly geometry: THREE.InstancedBufferGeometry;
  private readonly pos: THREE.InstancedBufferAttribute;
  private readonly col: THREE.InstancedBufferAttribute;
  private readonly f: THREE.InstancedBufferAttribute;
  private readonly on = new Uint8Array(FL_N);
  private readonly uT: THREE.IUniform;

  constructor() {
    const q = new THREE.PlaneGeometry(1, 1);
    const g = new THREE.InstancedBufferGeometry();
    g.index = q.index;
    g.setAttribute('position', q.getAttribute('position'));
    this.pos = new THREE.InstancedBufferAttribute(new Float32Array(FL_N * 3), 3);
    this.col = new THREE.InstancedBufferAttribute(new Float32Array(FL_N * 4), 4);
    this.f = new THREE.InstancedBufferAttribute(new Float32Array(FL_N * 4), 4);
    for (const a of [this.pos, this.col, this.f]) a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aPos', this.pos);
    g.setAttribute('aCol', this.col);
    g.setAttribute('aF', this.f);
    g.instanceCount = FL_N;
    this.geometry = g;
    this.uT = { value: 0 };
    this.material = new THREE.ShaderMaterial({
      name: 'hero-ki-flares',
      uniforms: { uT: this.uT, ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog) },
      vertexShader: FLARE_VERT,
      fragmentShader: FLARE_FRAG,
      ...ADD,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.name = 'hero-ki-flares';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 11.7;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'heroBeams';
  }

  /** Slot k: LOCAL position, size (m), colour × intensity, ray strength, rotation, ball style (ring + crackle). */
  set(k: number, p: THREE.Vector3, size: number, col: readonly number[], intensity: number, rays: number, rot: number, ball: boolean): void {
    const P = this.pos.array as Float32Array;
    const C = this.col.array as Float32Array;
    const F = this.f.array as Float32Array;
    P[k * 3] = p.x;
    P[k * 3 + 1] = p.y;
    P[k * 3 + 2] = p.z;
    C[k * 4] = col[0];
    C[k * 4 + 1] = col[1];
    C[k * 4 + 2] = col[2];
    C[k * 4 + 3] = intensity;
    F[k * 4] = size;
    F[k * 4 + 1] = rays;
    F[k * 4 + 2] = rot;
    F[k * 4 + 3] = ball ? 1 : 0;
    this.on[k] = intensity > 0.002 && size > 0.01 ? 1 : 0;
  }

  off(k: number): void {
    const C = this.col.array as Float32Array;
    C[k * 4 + 3] = 0;
    const F = this.f.array as Float32Array;
    F[k * 4] = 0;
    this.on[k] = 0;
  }

  commit(): void {
    let any = 0;
    for (let k = 0; k < FL_N; k++) any |= this.on[k];
    this.mesh.visible = any > 0;
    if (!any) return;
    this.uT.value = GLOBAL_UNIFORMS.uTime.value as number;
    this.pos.needsUpdate = true;
    this.col.needsUpdate = true;
    this.f.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}
