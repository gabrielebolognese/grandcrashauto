import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { addUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { FAR_SQUASH_PARS } from '../../terrain/horizon';
import { HORIZON_UNIFORMS } from '../../terrain/horizon';

/**
 * B27 · Pixel bursts: a billboard that dies bursts into its pixels, big glowing cubes tumbling out and down. ONE
 * InstancedMesh (ring buffer of ≤ 300 cubes), animated entirely in the vertex shader (ballistic flight from a birth
 * time, spin, a bounce at the floor, fading out): the CPU only writes a burst's slots once. Positions relative to a
 * top-level root (core shifts it with the floating origin).
 */

const CAP = 300;
const LIFE = 4.5;

const VERT = /* glsl */ `
${FAR_SQUASH_PARS}
attribute vec4 aP;
attribute vec4 aV;
attribute vec3 aCol;
uniform float uTime;
uniform float uFloor;
varying vec3 vCol;
varying float vA;
varying vec3 vN;
void main() {
  float t = uTime - aP.w;
  if (t < 0.0 || t > ${LIFE.toFixed(1)} || aV.w <= 0.0) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vCol = vec3(0.0);
    vA = 0.0;
    vN = vec3(0.0, 1.0, 0.0);
    return;
  }
  vec3 c = aP.xyz + aV.xyz * t + vec3(0.0, -4.9, 0.0) * t * t;
  // bounce once on the floor (local y), then slide
  if (c.y < uFloor) {
    float tb = t * 0.6;
    c.y = uFloor + abs(aV.y) * 0.12 * exp(-tb * 3.0);
  }
  float s = aV.w * (1.0 - smoothstep(${(LIFE * 0.6).toFixed(2)}, ${LIFE.toFixed(1)}, t));
  // tumble about a per-cube axis
  float h = fract(sin(aP.w * 91.7 + aV.x * 3.1) * 43758.5453);
  vec3 ax = normalize(vec3(h - 0.5, 0.7, fract(h * 7.3) - 0.5));
  float a = t * (2.0 + 5.0 * h);
  float ca = cos(a);
  float sa = sin(a);
  vec3 p = position * s;
  p = p * ca + cross(ax, p) * sa + ax * dot(ax, p) * (1.0 - ca);
  vec3 n = normal * ca + cross(ax, normal) * sa + ax * dot(ax, normal) * (1.0 - ca);
  vN = normalize(mat3(modelMatrix) * n);
  vec4 wp = modelMatrix * vec4(c + p, 1.0);
  vCol = aCol;
  vA = 1.0 - smoothstep(${(LIFE * 0.45).toFixed(2)}, ${LIFE.toFixed(1)}, t);
  gl_Position = projectionMatrix * farSquash(viewMatrix * wp);
}
`;

const FRAG = /* glsl */ `
varying vec3 vCol;
varying float vA;
varying vec3 vN;
void main() {
  float l = 0.55 + 0.45 * abs(vN.y) + 0.25 * abs(vN.x);
  gl_FragColor = vec4(vCol * l * (0.6 + 1.6 * vA), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class Pixels {
  readonly root = new THREE.Group();
  private mesh: THREE.InstancedMesh | null = null;
  private P = new Float32Array(CAP * 4);
  private V = new Float32Array(CAP * 4);
  private C = new Float32Array(CAP * 3);
  private aP: THREE.InstancedBufferAttribute | null = null;
  private aV: THREE.InstancedBufferAttribute | null = null;
  private aC: THREE.InstancedBufferAttribute | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private head = 0;
  private lastT = -1e9;
  readonly floor = { value: 0 };
  rootAbsX = 0;
  rootAbsZ = 0;

  constructor(private readonly ctx: GameContext) {
    this.root.name = 'neoncity.pixels';
    this.root.userData.perfOwner = 'neoncity';
  }

  init(): void {
    const geo = new THREE.BoxGeometry(1, 1, 1);
    geo.deleteAttribute('uv');
    this.aP = new THREE.InstancedBufferAttribute(this.P, 4);
    this.aV = new THREE.InstancedBufferAttribute(this.V, 4);
    this.aC = new THREE.InstancedBufferAttribute(this.C, 3);
    for (const a of [this.aP, this.aV, this.aC]) a.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aP', this.aP);
    geo.setAttribute('aV', this.aV);
    geo.setAttribute('aCol', this.aC);
    this.mat = new THREE.ShaderMaterial({
      name: 'neoncity.pixels',
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uFloor: this.floor, uTSquash: HORIZON_UNIFORMS.uTSquash },
      vertexShader: VERT,
      fragmentShader: FRAG,
      fog: false,
    });
    const mesh = new THREE.InstancedMesh(geo, this.mat, CAP);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.name = 'neoncity.pixels';
    mesh.userData.perfOwner = 'neoncity';
    this.mesh = mesh;
    this.root.add(mesh);
    this.ctx.engine.scene.add(this.root);
    const o = this.ctx.origin.offset;
    this.rootAbsX = o.x;
    this.rootAbsZ = o.z;
    this.root.position.set(0, 0, 0);
  }

  material(): THREE.ShaderMaterial | null {
    return this.mat;
  }

  geometry(): THREE.BufferGeometry | null {
    return this.mesh?.geometry ?? null;
  }

  /**
   * Burst a rectangle (ABSOLUTE centre, yaw, w × h) into cols × rows pixels: colour per pixel from `color(i, j)` (linear
   * rgb into out), velocity = outward (the quad normal) × push + dir × kick + random.
   */
  burst(ax: number, ay: number, az: number, yaw: number, w: number, h: number, cols: number, rows: number, color: (i: number, j: number, out: number[]) => void, push: number, dx = 0, dy = 0, dz = 0): number {
    if (!this.mesh) return 0;
    const t = GLOBAL_UNIFORMS.uTime.value;
    // the root stays where it is while bursts fly; re-base only when idle
    if (t - this.lastT > LIFE + 0.5) {
      const o = this.ctx.origin.offset;
      this.rootAbsX = Math.round(ax / 64) * 64;
      this.rootAbsZ = Math.round(az / 64) * 64;
      this.root.position.set(this.rootAbsX - o.x, 0, this.rootAbsZ - o.z);
    }
    this.lastT = t;
    const n = Math.min(CAP, cols * rows);
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    // quad axes: right = local +X (cos, −sin), normal = local +Z (sin, cos)
    const nx = s;
    const nz = c;
    const size = Math.min(w / cols, h / rows) * 0.82;
    const col = [0, 0, 0];
    let k = 0;
    const start = this.head;
    for (let j = 0; j < rows && k < n; j++) {
      for (let i = 0; i < cols && k < n; i++, k++) {
        const slot = (start + k) % CAP;
        const u = (i + 0.5) / cols - 0.5;
        const v = (j + 0.5) / rows - 0.5;
        const lx = u * w;
        const ly = v * h;
        const px = ax + c * lx - this.rootAbsX;
        const pz = az - s * lx - this.rootAbsZ;
        const r1 = Math.random() - 0.5;
        const r2 = Math.random() - 0.5;
        const r3 = Math.random();
        const out = push * (0.4 + 0.8 * r3);
        this.P[slot * 4] = px;
        this.P[slot * 4 + 1] = ay + ly;
        this.P[slot * 4 + 2] = pz;
        this.P[slot * 4 + 3] = t + r3 * 0.12;
        this.V[slot * 4] = nx * out + c * u * push * 0.9 + dx + r1 * push * 0.5;
        this.V[slot * 4 + 1] = v * push * 0.6 + 4 + dy + r2 * push * 0.4;
        this.V[slot * 4 + 2] = nz * out - s * u * push * 0.9 + dz + r2 * push * 0.5;
        this.V[slot * 4 + 3] = size * (0.7 + 0.5 * Math.random());
        color(i, j, col);
        this.C[slot * 3] = col[0];
        this.C[slot * 3 + 1] = col[1];
        this.C[slot * 3 + 2] = col[2];
      }
    }
    this.head = (start + k) % CAP;
    // upload the written slots (one or two ranges when the ring wraps)
    const a = start;
    const b = start + k;
    for (const [attr, sz] of [[this.aP!, 4], [this.aV!, 4], [this.aC!, 3]] as [THREE.InstancedBufferAttribute, number][]) {
      if (b <= CAP) addUpdateRange(attr, a * sz, k * sz);
      else {
        addUpdateRange(attr, a * sz, (CAP - a) * sz);
        addUpdateRange(attr, 0, (b - CAP) * sz);
      }
      attr.needsUpdate = true;
    }
    this.mesh.count = CAP;
    this.mesh.visible = true;
    return k;
  }

  /** Per frame: hide the mesh once every burst is over. */
  update(): void {
    if (this.mesh?.visible && GLOBAL_UNIFORMS.uTime.value - this.lastT > LIFE + 0.3) this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh?.geometry.dispose();
    this.mesh?.dispose();
    this.mat?.dispose();
    this.root.removeFromParent();
  }
}
