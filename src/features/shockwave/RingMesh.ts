import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/** Angular segments of a ground ring (97 vertex columns: the last repeats angle 0 with a continuous u). */
export const RING_SEG = 96;
/** Ring slots drawn at once: 4 waves + 2 echoes. */
export const RING_SLOTS = 6;
/** Vertices per ring: inner + outer per column. */
export const RING_VPR = (RING_SEG + 1) * 2;
/** Air shell instances (one per wave). */
export const SHELL_CAP = 4;

const RING_VERT = /* glsl */ `
attribute vec4 aRing; // x edge (0 inner .. 1 outer), y along (m / 8), z alpha, w hot
attribute vec3 aTint;
varying vec4 vRing;
varying vec3 vTint;
#include <fog_pars_vertex>
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  // far terrain LODs sit above the exact ground height: lift the band with the view distance (+ polygon offset)
  float dist = length(cameraPosition - wp.xyz);
  wp.y += (0.25 + 0.011 * dist) * (0.55 + 0.45 * aRing.x);
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  vRing = aRing;
  vTint = aTint;
  if (aRing.z < 0.002) gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
  #include <fog_vertex>
}`;

const RING_FRAG = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec3 uSunColor;
varying vec4 vRing;
varying vec3 vTint;
#include <fog_pars_fragment>
float h11(float n) { return fract(sin(n * 12.9898) * 43758.5453); }
float vn1(float x) { float i = floor(x); float f = fract(x); f = f * f * (3.0 - 2.0 * f); return mix(h11(i), h11(i + 1.0), f); }
void main() {
  float e = vRing.x;
  float u = vRing.y;
  float n = vn1(u * 1.3 + uTime * 0.7) * 0.55 + vn1(u * 4.1 - uTime * 1.9) * 0.45;
  // the thin bright leading edge, the ragged dust band behind it
  float edge = smoothstep(0.84, 0.975, e) * (1.0 - smoothstep(0.985, 1.0, e));
  float band = smoothstep(0.0, 0.75, e + (n - 0.5) * 0.4) * (1.0 - smoothstep(0.9, 1.0, e));
  float a = band * vRing.z * (0.5 + 0.5 * n) * 0.8;
  vec3 lit = vTint * (0.42 + 0.58 * uSunColor) * (1.0 - 0.72 * uNight);
  vec3 hot = mix(vec3(0.94, 0.97, 1.0), vec3(1.0, 0.8, 0.55), clamp(vRing.w - 0.55, 0.0, 1.0)) * (0.7 + 1.8 * vRing.w);
  vec3 add = hot * edge * vRing.z * (0.55 + 0.45 * n);
  float fogF = 0.0;
  #ifdef USE_FOG
    #ifdef FOG_EXP2
      fogF = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
      fogF = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    lit = mix(lit, fogColor, fogF);
  #endif
  add *= 1.0 - 0.85 * fogF;
  if (a < 0.002 && dot(add, vec3(1.0)) < 0.004) discard;
  // tone map + colour space the straight dust colour and the additive edge separately, then premultiply
  gl_FragColor = vec4(lit, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  vec3 litO = gl_FragColor.rgb;
  gl_FragColor = vec4(add, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor = vec4(litO * a + gl_FragColor.rgb, a);
}`;

const SHELL_VERT = /* glsl */ `
attribute vec2 aShell; // alpha, hot
varying float vNV;
varying vec2 vShell;
#include <fog_pars_vertex>
void main() {
  mat4 m = modelMatrix;
  #ifdef USE_INSTANCING
  m = m * instanceMatrix;
  #endif
  vec4 wp = m * vec4(position, 1.0);
  vec3 nrm = normalize(mat3(m) * normal);
  vNV = dot(nrm, normalize(cameraPosition - wp.xyz));
  vShell = aShell;
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  if (aShell.x < 0.002) gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
  #include <fog_vertex>
}`;

const SHELL_FRAG = /* glsl */ `
uniform float uTime;
varying float vNV;
varying vec2 vShell;
#include <fog_pars_fragment>
void main() {
  float nv = clamp(vNV, 0.0, 1.0);
  // fresnel rim only (the low-poly silhouette itself fades out), a slow shimmer along it
  float rim = pow(1.0 - nv, 3.0) * smoothstep(0.0, 0.14, nv);
  rim *= 0.85 + 0.15 * sin(gl_FragCoord.y * 0.05 + uTime * 9.0);
  float a = rim * vShell.x;
  if (a < 0.002) discard;
  vec3 col = mix(vec3(0.8, 0.9, 1.0), vec3(1.0, 0.86, 0.66), clamp(vShell.y, 0.0, 1.0)) * 1.7;
  #ifdef USE_FOG
    #ifdef FOG_EXP2
      float fogF = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
      float fogF = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    a *= 1.0 - 0.8 * fogF;
  #endif
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * a, a);
}`;

/**
 * F02 ground rings: ONE dynamic ribbon geometry for every live wave + echo (≤ 6 × 96 quads, 1 draw call, hidden when
 * none). The system writes LOCAL positions straight into the typed arrays each frame (the mesh is noOriginShift and
 * sits at the origin), packs live rings into the first slots and sets the draw range.
 */
export class ShockRings {
  readonly mesh: THREE.Mesh;
  readonly pos: Float32Array;
  readonly ring: Float32Array;
  readonly tint: Float32Array;
  /** Rings written this frame. */
  n = 0;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly aPos: THREE.BufferAttribute;
  private readonly aRing: THREE.BufferAttribute;
  private readonly aTint: THREE.BufferAttribute;

  constructor() {
    const nV = RING_SLOTS * RING_VPR;
    this.pos = new Float32Array(nV * 3);
    this.ring = new Float32Array(nV * 4);
    this.tint = new Float32Array(nV * 3);
    const geo = new THREE.BufferGeometry();
    this.aPos = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.aRing = new THREE.BufferAttribute(this.ring, 4).setUsage(THREE.DynamicDrawUsage);
    this.aTint = new THREE.BufferAttribute(this.tint, 3).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.aPos);
    geo.setAttribute('aRing', this.aRing);
    geo.setAttribute('aTint', this.aTint);
    const idx = new Uint16Array(RING_SLOTS * RING_SEG * 6);
    let o = 0;
    for (let s = 0; s < RING_SLOTS; s++) {
      const b = s * RING_VPR;
      for (let k = 0; k < RING_SEG; k++) {
        const i0 = b + 2 * k, o0 = i0 + 1, i1 = i0 + 2, o1 = i0 + 3;
        idx[o++] = i0;
        idx[o++] = o0;
        idx[o++] = o1;
        idx[o++] = i0;
        idx[o++] = o1;
        idx[o++] = i1;
      }
    }
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.setDrawRange(0, 0);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.geo = geo;
    this.mat = new THREE.ShaderMaterial({
      name: 'shockwave-ring',
      uniforms: {
        uTime: GLOBAL_UNIFORMS.uTime,
        uNight: GLOBAL_UNIFORMS.uNight,
        uSunColor: GLOBAL_UNIFORMS.uSunColor,
        ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
      },
      vertexShader: RING_VERT,
      fragmentShader: RING_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      fog: true,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    const mesh = new THREE.Mesh(geo, this.mat);
    mesh.name = 'shockwave-rings';
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = 9; // under the fx particle pools (10 / 11): the dust wall draws over the band
    mesh.castShadow = mesh.receiveShadow = false;
    mesh.visible = false;
    mesh.userData.warmup = true;
    mesh.userData.noOriginShift = true; // positions are rebuilt every frame from the (shifted) wave centres
    mesh.userData.owner = 'shockwave';
    this.mesh = mesh;
  }

  begin(): void {
    this.n = 0;
  }

  /** Next free ring slot's first vertex index (-1 = full). */
  take(): number {
    if (this.n >= RING_SLOTS) return -1;
    return this.n++ * RING_VPR;
  }

  end(): void {
    const n = this.n;
    this.mesh.visible = n > 0;
    if (n <= 0) return;
    this.geo.setDrawRange(0, n * RING_SEG * 6);
    const nv = n * RING_VPR;
    for (const [a, size] of [[this.aPos, 3], [this.aRing, 4], [this.aTint, 3]] as const) {
      a.clearUpdateRanges();
      a.addUpdateRange(0, nv * size);
      a.needsUpdate = true;
    }
  }

  hide(): void {
    this.n = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}

/** F02 air shells: one InstancedMesh (≤ 4 low-poly spheres, fresnel rim only, additive), 1 draw call while one lives. */
export class ShockShells {
  readonly mesh: THREE.InstancedMesh;
  private readonly geo: THREE.SphereGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly aShell: THREE.InstancedBufferAttribute;
  private readonly m = new THREE.Matrix4();

  constructor() {
    this.geo = new THREE.SphereGeometry(1, 20, 10);
    this.aShell = new THREE.InstancedBufferAttribute(new Float32Array(SHELL_CAP * 2), 2);
    this.aShell.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('aShell', this.aShell);
    this.mat = new THREE.ShaderMaterial({
      name: 'shockwave-shell',
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime, ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog) },
      vertexShader: SHELL_VERT,
      fragmentShader: SHELL_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      fog: true,
      side: THREE.FrontSide,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
    });
    const mesh = new THREE.InstancedMesh(this.geo, this.mat, SHELL_CAP);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.name = 'shockwave-shells';
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = 12;
    mesh.castShadow = mesh.receiveShadow = false;
    mesh.visible = false;
    mesh.userData.warmup = true;
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'shockwave';
    this.mesh = mesh;
  }

  set(i: number, x: number, y: number, z: number, r: number, alpha: number, hot: number): void {
    if (i < 0 || i >= SHELL_CAP) return;
    const e = this.m.elements;
    e[0] = r; e[1] = 0; e[2] = 0; e[3] = 0;
    e[4] = 0; e[5] = r; e[6] = 0; e[7] = 0;
    e[8] = 0; e[9] = 0; e[10] = r; e[11] = 0;
    e[12] = x; e[13] = y; e[14] = z; e[15] = 1;
    this.mesh.setMatrixAt(i, this.m);
    const a = this.aShell.array as Float32Array;
    a[i * 2] = alpha;
    a[i * 2 + 1] = hot;
  }

  commit(n: number): void {
    const mesh = this.mesh;
    mesh.count = n;
    mesh.visible = n > 0;
    if (n <= 0) return;
    mesh.instanceMatrix.clearUpdateRanges();
    mesh.instanceMatrix.addUpdateRange(0, n * 16);
    mesh.instanceMatrix.needsUpdate = true;
    this.aShell.clearUpdateRanges();
    this.aShell.addUpdateRange(0, n * 2);
    this.aShell.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
