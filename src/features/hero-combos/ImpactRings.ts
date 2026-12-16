import * as THREE from 'three';

/** Pooled impact frames. */
const N = 16;

const VERT = /* glsl */ `
uniform float uT;
attribute vec3 aPos;
attribute vec4 aF;   // t0 (real s), life (s), size (m), seed
attribute vec4 aCol; // tint rgb, strength
varying vec2 vQ;
varying vec4 vF;
varying vec4 vCol;
void main() {
  float age = (uT - aF.x) / max(1e-3, aF.y);
  vF = vec4(age, aF.y, aF.z, aF.w);
  vCol = aCol;
  vQ = position.xy * 2.0;
  if (age < 0.0 || age > 1.0 || aF.z <= 0.0) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    return;
  }
  vec4 mv = viewMatrix * vec4(aPos, 1.0);
  // pulled toward the camera by half its size: the car / wall it lands on never cuts the frame in half
  vec3 toCam = normalize(-mv.xyz);
  mv.xyz += toCam * min(aF.z * 0.5, max(0.0, -mv.z - 0.8));
  mv.xy += position.xy * aF.z;
  gl_Position = projectionMatrix * mv;
}`;

const FRAG = /* glsl */ `
varying vec2 vQ;
varying vec4 vF;
varying vec4 vCol;
void main() {
  float age = vF.x;
  float r = length(vQ);
  if (r > 1.0) discard;
  // the ring races out fast and thins (an anime impact frame), radial speed lines burst past it, a white core pops
  float e = 1.0 - pow(clamp(1.0 - age, 0.0, 1.0), 3.0);
  float R = mix(0.16, 0.9, e);
  float w = mix(0.1, 0.022, age);
  float q = (r - R) / w; // pow() of a negative base is undefined in GLSL: square by hand
  float ring = exp(-q * q);
  float s = vF.w;
  float k = atan(vQ.y, vQ.x) * 1.9098593 + s * 7.0; // 12 sectors
  float cell = floor(k);
  float h = fract(sin(cell * 91.7 + s * 13.1) * 43758.547);
  float f = abs(fract(k) - 0.5) * 2.0;
  float spike = (1.0 - smoothstep(0.0, 0.18 + 0.3 * h, f)) * step(0.3, h);
  float len = 0.12 + 0.3 * h;
  float band = smoothstep(R * 0.98, R * 1.06, r) * (1.0 - smoothstep(R + len * 0.6, R + len, r));
  float lines = spike * band * (1.0 - age);
  float core = exp(-r * r * 28.0) * (1.0 - smoothstep(0.0, 0.35, age)) * 1.5;
  float a = (ring * (1.0 - 0.6 * age) + lines * 0.85 + core) * vCol.a * (1.0 - smoothstep(0.85, 1.0, r));
  vec3 rgb = mix(vCol.rgb, vec3(1.0), 0.6) * a * 2.4;
  gl_FragColor = vec4(rgb, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.a = 0.0;
}`;

/**
 * H03 · white impact frames (ONE draw call): a ring that races out and thins, radial speed lines bursting past it and
 * a white core, billboarded at the fist. 16 pooled slots in one InstancedBufferGeometry; the vertex shader collapses
 * dead slots. REAL time (`tick(realDt)`): the frames pop while the hit-stop freezes the world. LOCAL positions,
 * `noOriginShift` (the slots are shifted by `shift`).
 */
export class ImpactRings {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly geometry: THREE.InstancedBufferGeometry;
  private readonly pos: THREE.InstancedBufferAttribute;
  private readonly f: THREE.InstancedBufferAttribute;
  private readonly col: THREE.InstancedBufferAttribute;
  private readonly uT: THREE.IUniform<number>;
  private next = 0;
  private time = 0;
  private lastEnd = -1;
  private dirty = false;

  constructor() {
    const q = new THREE.PlaneGeometry(1, 1);
    const g = new THREE.InstancedBufferGeometry();
    g.index = q.index;
    g.setAttribute('position', q.getAttribute('position'));
    this.pos = new THREE.InstancedBufferAttribute(new Float32Array(N * 3), 3);
    this.f = new THREE.InstancedBufferAttribute(new Float32Array(N * 4), 4);
    this.col = new THREE.InstancedBufferAttribute(new Float32Array(N * 4), 4);
    for (const a of [this.pos, this.f, this.col]) a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aPos', this.pos);
    g.setAttribute('aF', this.f);
    g.setAttribute('aCol', this.col);
    g.instanceCount = N;
    this.geometry = g;
    this.uT = { value: 0 };
    this.material = new THREE.ShaderMaterial({
      name: 'hero-combo-rings',
      uniforms: { uT: this.uT },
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
    this.mesh.name = 'hero-combo-rings';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 11.8;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'heroCombos';
  }

  /** A frame at a LOCAL point: size (m), life (real s), tint (0..1 rgb), strength. */
  spawn(p: THREE.Vector3, size: number, life: number, tint: readonly number[], strength: number): void {
    const k = this.next;
    this.next = (k + 1) % N;
    const P = this.pos.array as Float32Array;
    const F = this.f.array as Float32Array;
    const C = this.col.array as Float32Array;
    P[k * 3] = p.x;
    P[k * 3 + 1] = p.y;
    P[k * 3 + 2] = p.z;
    F[k * 4] = this.time;
    F[k * 4 + 1] = life;
    F[k * 4 + 2] = size;
    F[k * 4 + 3] = Math.random() * 10;
    C[k * 4] = tint[0];
    C[k * 4 + 1] = tint[1];
    C[k * 4 + 2] = tint[2];
    C[k * 4 + 3] = strength;
    this.lastEnd = Math.max(this.lastEnd, this.time + life);
    this.dirty = true;
    this.mesh.visible = true;
  }

  /** Per frame (real seconds). */
  tick(realDt: number): void {
    this.time += realDt;
    this.uT.value = this.time;
    if (this.dirty) {
      this.dirty = false;
      this.pos.needsUpdate = true;
      this.f.needsUpdate = true;
      this.col.needsUpdate = true;
    }
    if (this.mesh.visible && this.time > this.lastEnd + 0.05) this.mesh.visible = false;
  }

  shift(dx: number, dz: number): void {
    const P = this.pos.array as Float32Array;
    for (let k = 0; k < N; k++) {
      P[k * 3] -= dx;
      P[k * 3 + 2] -= dz;
    }
    this.dirty = true;
  }

  clear(): void {
    const F = this.f.array as Float32Array;
    for (let k = 0; k < N; k++) F[k * 4 + 2] = 0;
    this.dirty = true;
    this.lastEnd = -1;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}
