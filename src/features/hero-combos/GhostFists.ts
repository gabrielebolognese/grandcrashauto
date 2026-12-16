import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export const GHOSTS = 8;

const VERT = /* glsl */ `
attribute vec3 aFrom;
attribute vec3 aTo;
attribute vec4 aF; // alpha, scale, -, -
varying vec3 vN;
varying vec3 vV;
varying float vA;
varying float vZ;
void main() {
  vA = aF.x;
  if (aF.x <= 0.002) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    return;
  }
  vec3 ax = aTo - aFrom;
  float len = max(0.05, length(ax));
  ax /= len;
  vec3 up = abs(ax.y) > 0.95 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
  vec3 sd = normalize(cross(up, ax));
  vec3 uu = cross(ax, sd);
  // x / y are metres (× scale), z runs 0 → 1 along the arm, the fist box sits past 1
  vec3 wp = aFrom + ax * (position.z * len) + (sd * position.x + uu * position.y) * aF.y;
  vec3 wn = normalize(sd * normal.x + uu * normal.y + ax * normal.z);
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  vN = normalize(mat3(viewMatrix) * wn);
  vV = -mv.xyz;
  vZ = position.z;
  gl_Position = projectionMatrix * mv;
}`;

const FRAG = /* glsl */ `
uniform vec3 uCol;
varying vec3 vN;
varying vec3 vV;
varying float vA;
varying float vZ;
void main() {
  float rim = 1.0 - abs(dot(normalize(vN), normalize(vV)));
  // the elbow end fades out: afterimages trail into nothing
  float fade = smoothstep(0.0, 0.55, vZ);
  vec3 rgb = mix(uCol, vec3(1.0), 0.25 + 0.5 * smoothstep(0.85, 1.05, vZ)) * (0.22 + 1.5 * rim * rim) * vA * fade;
  gl_FragColor = vec4(rgb, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.a = 0.0;
}`;

/**
 * H03 · Storm Rush afterimages (ONE draw call): 8 ghost arms (forearm + fist) in the form's ki colour, additive with a
 * fresnel rim, each thrusting into the target on its own beat from a ring around it. The arm is built in the vertex
 * shader from two points (elbow → fist) per instance: `set(i, from, to, alpha, scale)` then `commit()`. LOCAL
 * positions, `noOriginShift` (written every frame while the rush runs, hidden otherwise).
 */
export class GhostFists {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly geometry: THREE.InstancedBufferGeometry;
  private readonly from: THREE.InstancedBufferAttribute;
  private readonly to: THREE.InstancedBufferAttribute;
  private readonly f: THREE.InstancedBufferAttribute;
  private readonly uCol: THREE.IUniform<THREE.Color>;
  private any = false;

  constructor() {
    // forearm: 0.1 m square along z ∈ [0, 1]; fist: a 0.17 m block at the far end (z ∈ [0.93, 1.16] at 1 m arms)
    const arm = new THREE.BoxGeometry(0.1, 0.11, 1).translate(0, 0, 0.5);
    const fist = new THREE.BoxGeometry(0.17, 0.15, 0.23).translate(0, 0, 1.045);
    const merged = mergeGeometries([arm, fist], false) ?? arm;
    const g = new THREE.InstancedBufferGeometry();
    g.index = merged.index;
    g.setAttribute('position', merged.getAttribute('position'));
    g.setAttribute('normal', merged.getAttribute('normal'));
    this.from = new THREE.InstancedBufferAttribute(new Float32Array(GHOSTS * 3), 3);
    this.to = new THREE.InstancedBufferAttribute(new Float32Array(GHOSTS * 3), 3);
    this.f = new THREE.InstancedBufferAttribute(new Float32Array(GHOSTS * 4), 4);
    for (const a of [this.from, this.to, this.f]) a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aFrom', this.from);
    g.setAttribute('aTo', this.to);
    g.setAttribute('aF', this.f);
    g.instanceCount = GHOSTS;
    this.geometry = g;
    if (merged !== arm) arm.dispose();
    fist.dispose();
    this.uCol = { value: new THREE.Color(0.55, 0.95, 0.92) };
    this.material = new THREE.ShaderMaterial({
      name: 'hero-combo-ghosts',
      uniforms: { uCol: this.uCol },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.name = 'hero-combo-ghosts';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 11.6;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'heroCombos';
  }

  color(rgb: readonly number[]): void {
    this.uCol.value.setRGB(rgb[0], rgb[1], rgb[2]);
  }

  /** Arm i from the elbow to the fist (LOCAL), alpha 0..1 (0 = hidden), scale = thickness × (1 = life size). */
  set(i: number, from: THREE.Vector3, to: THREE.Vector3, alpha: number, scale: number): void {
    const A = this.from.array as Float32Array;
    const B = this.to.array as Float32Array;
    const F = this.f.array as Float32Array;
    A[i * 3] = from.x;
    A[i * 3 + 1] = from.y;
    A[i * 3 + 2] = from.z;
    B[i * 3] = to.x;
    B[i * 3 + 1] = to.y;
    B[i * 3 + 2] = to.z;
    F[i * 4] = alpha;
    F[i * 4 + 1] = scale;
    if (alpha > 0.002) this.any = true;
  }

  /** Upload this frame's arms (or hide the mesh when none is visible). */
  commit(): void {
    this.mesh.visible = this.any;
    if (this.any) {
      this.from.needsUpdate = true;
      this.to.needsUpdate = true;
      this.f.needsUpdate = true;
    }
    this.any = false;
  }

  hide(): void {
    const F = this.f.array as Float32Array;
    for (let i = 0; i < GHOSTS; i++) F[i * 4] = 0;
    this.any = false;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}
