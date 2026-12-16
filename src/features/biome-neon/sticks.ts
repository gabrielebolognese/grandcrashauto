import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { KIT_UNIFORMS } from './materials';
import { len3 } from '../../core/math';

/**
 * B23 · Shatter sticks: ONE instanced draw for every glowing stick of every shattered neon structure (≤ 1,500, the
 * tier's cap, a ring buffer). The flight is analytic in the vertex shader (zero CPU per frame): ballistic arc to the
 * stick's ground height, then a short slide; tumbling about a random axis (Rodrigues) starting ALIGNED with the
 * edge it came from; white-hot at birth → district colour → fades out over its life. Positions are stored relative
 * to an ABSOLUTE anchor (uniform = its LOCAL position each frame): floating-origin safe without touching the buffers.
 * Game time: slow-mo slows the shards.
 */

const VERT = /* glsl */ `
attribute vec4 aP0;  // xyz = start relative to the anchor, w = birth time
attribute vec4 aV;   // xyz = velocity, w = gravity
attribute vec4 aR;   // xyz = tumble axis (unit), w = spin (rad/s)
attribute vec4 aS;   // x = length, y = thickness, z = ground y, w = life
attribute vec3 aD;   // initial long axis (unit)
attribute vec3 aC;   // colour (linear, HDR)
uniform float uStickTime;
uniform vec3 uAnchor;
uniform float uPxAngle;
varying vec3 vCol;
varying float vA;
void main() {
  float t = uStickTime - aP0.w;
  float life = aS.w;
  if (t < 0.0 || t > life) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vCol = vec3(0.0);
    vA = 0.0;
    return;
  }
  vec3 p0 = uAnchor + aP0.xyz;
  vec3 v = aV.xyz;
  float g = max(aV.w, 0.1);
  float h0 = max(p0.y - aS.z, 0.0);
  float th = (v.y + sqrt(v.y * v.y + 2.0 * g * h0)) / g;
  float tt = min(t, th);
  vec3 c = p0 + v * tt;
  c.y -= 0.5 * g * tt * tt;
  if (t > th) {
    float s = t - th;
    c.xz += v.xz * 0.3 * (1.0 - exp(-2.5 * s)) / 2.5;
    c.y = aS.z + 0.2;
  }
  vec3 d0 = aD;
  vec3 e1 = normalize(cross(d0, abs(d0.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
  vec3 e2 = cross(d0, e1);
  float dist = length(c - cameraPosition);
  float thick = max(aS.y, uPxAngle * dist * 0.9);
  vec3 lp = e1 * (position.x * thick) + d0 * (position.y * aS.x) + e2 * (position.z * thick);
  float ang = aR.w * (tt + 0.2 * max(t - th, 0.0));
  float ca = cos(ang);
  float sa = sin(ang);
  vec3 ax = aR.xyz;
  lp = lp * ca + cross(ax, lp) * sa + ax * dot(ax, lp) * (1.0 - ca);
  gl_Position = projectionMatrix * viewMatrix * vec4(c + lp, 1.0);
  float f = t / life;
  vA = 1.0 - smoothstep(0.5, 1.0, f);
  vCol = mix(vec3(1.0, 0.92, 1.0) * 3.2, aC, smoothstep(0.0, 0.45, t));
  vCol *= 1.0 + 1.5 * step(t, th) * (0.5 + 0.5 * sin(t * 23.0 + aP0.w * 7.0)) * (1.0 - f);
}
`;
const FRAG = /* glsl */ `
varying vec3 vCol;
varying float vA;
void main() {
  gl_FragColor = vec4(vCol * vA, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export interface StickSpawn {
  /** LOCAL start (centre of the stick). */
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** Initial long axis (unit). */
  dx: number;
  dy: number;
  dz: number;
  len: number;
  thick: number;
  /** Ground y where it lands. */
  ground: number;
  gravity: number;
  /** Linear HDR colour. */
  r: number;
  g: number;
  b: number;
  life: number;
}

export class StickPool {
  readonly mesh: THREE.Mesh;
  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly P0: THREE.InstancedBufferAttribute;
  private readonly V: THREE.InstancedBufferAttribute;
  private readonly R: THREE.InstancedBufferAttribute;
  private readonly S: THREE.InstancedBufferAttribute;
  private readonly D: THREE.InstancedBufferAttribute;
  private readonly C: THREE.InstancedBufferAttribute;
  private cursor = 0;
  private dirty = false;
  private ax = 0;
  private az = 0;
  /** Game time of the pool (uniform). */
  time = 0;
  /** Time the last live stick dies. */
  private liveUntil = -1;
  cap: number;
  spawned = 0;

  constructor(private readonly ctx: GameContext, readonly max: number) {
    this.cap = max;
    const box = new THREE.BoxGeometry(1, 1, 1);
    const geo = new THREE.InstancedBufferGeometry();
    geo.setIndex(box.getIndex());
    geo.setAttribute('position', box.getAttribute('position'));
    const mk = (n: number) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(max * n), n);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    this.P0 = mk(4);
    this.V = mk(4);
    this.R = mk(4);
    this.S = mk(4);
    this.D = mk(3);
    this.C = mk(3);
    // dead until spawned: birth far in the future
    for (let i = 0; i < max; i++) this.P0.array[i * 4 + 3] = 1e9;
    geo.setAttribute('aP0', this.P0);
    geo.setAttribute('aV', this.V);
    geo.setAttribute('aR', this.R);
    geo.setAttribute('aS', this.S);
    geo.setAttribute('aD', this.D);
    geo.setAttribute('aC', this.C);
    geo.instanceCount = max;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    box.dispose();
    this.geo = geo;
    this.mat = new THREE.ShaderMaterial({
      name: 'neon.sticks',
      uniforms: { uStickTime: { value: 0 }, uAnchor: { value: new THREE.Vector3() }, uPxAngle: KIT_UNIFORMS.uPxAngle },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.name = 'neon.sticks';
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'neon';
  }

  get alive(): boolean {
    return this.time < this.liveUntil;
  }

  setCap(n: number): void {
    this.cap = Math.max(16, Math.min(this.max, Math.floor(n)));
    this.geo.instanceCount = this.cap;
    if (this.cursor >= this.cap) this.cursor = 0;
  }

  /** Before a burst: re-anchor at the burst when nothing is alive (keeps the relative floats small). */
  begin(ax: number, az: number): void {
    if (!this.alive) {
      this.ax = ax;
      this.az = az;
    }
  }

  spawn(s: StickSpawn): void {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.cap;
    const o = this.ctx.origin.offset;
    const P = this.P0.array as Float32Array;
    P[i * 4] = s.x + o.x - this.ax;
    P[i * 4 + 1] = s.y;
    P[i * 4 + 2] = s.z + o.z - this.az;
    P[i * 4 + 3] = this.time;
    const V = this.V.array as Float32Array;
    V[i * 4] = s.vx;
    V[i * 4 + 1] = s.vy;
    V[i * 4 + 2] = s.vz;
    V[i * 4 + 3] = s.gravity;
    const R = this.R.array as Float32Array;
    // random tumble axis + spin
    let rx = Math.random() - 0.5;
    let ry = Math.random() - 0.5;
    let rz = Math.random() - 0.5;
    const rl = len3(rx, ry, rz) || 1;
    rx /= rl;
    ry /= rl;
    rz /= rl;
    R[i * 4] = rx;
    R[i * 4 + 1] = ry;
    R[i * 4 + 2] = rz;
    R[i * 4 + 3] = (0.8 + Math.random() * 3.2) * (Math.random() < 0.5 ? -1 : 1) * Math.min(1, 40 / Math.max(5, s.len));
    const S = this.S.array as Float32Array;
    S[i * 4] = s.len;
    S[i * 4 + 1] = s.thick;
    S[i * 4 + 2] = s.ground;
    S[i * 4 + 3] = s.life;
    const D = this.D.array as Float32Array;
    D[i * 3] = s.dx;
    D[i * 3 + 1] = s.dy;
    D[i * 3 + 2] = s.dz;
    const C = this.C.array as Float32Array;
    C[i * 3] = s.r;
    C[i * 3 + 1] = s.g;
    C[i * 3 + 2] = s.b;
    this.liveUntil = Math.max(this.liveUntil, this.time + s.life);
    this.dirty = true;
    this.spawned++;
  }

  update(dt: number): void {
    this.time += Math.max(0, dt);
    const on = this.alive;
    this.mesh.visible = on;
    if (!on) return;
    if (this.dirty) {
      this.dirty = false;
      this.P0.needsUpdate = true;
      this.V.needsUpdate = true;
      this.R.needsUpdate = true;
      this.S.needsUpdate = true;
      this.D.needsUpdate = true;
      this.C.needsUpdate = true;
    }
    const o = this.ctx.origin.offset;
    this.mat.uniforms.uStickTime.value = this.time;
    (this.mat.uniforms.uAnchor.value as THREE.Vector3).set(this.ax - o.x, 0, this.az - o.z);
  }

  clear(): void {
    const P = this.P0.array as Float32Array;
    for (let i = 0; i < this.max; i++) P[i * 4 + 3] = 1e9;
    this.P0.needsUpdate = true;
    this.liveUntil = -1;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
