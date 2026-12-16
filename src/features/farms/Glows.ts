import * as THREE from 'three';
import { addUpdateRange } from '../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';

/**
 * S03 · "Harvest moon": ONE additive instanced draw for
 *  - burning-grain embers (a ring buffer, `pool` slots): launched from a blown silo in a column up to ~140 m, falling
 *    back with drag and the wind, white-hot → orange → red, computed entirely in the vertex shader from
 *    (p0, v0, t0, life) on game time (slow-mo slows them too);
 *  - the yard lamps at night (static slots: a bright head + a soft halo, × uNight).
 * Positions are root-relative (the mesh is top-level: core shifts it); rebased past 4 km. Never thinner than ~2 px.
 */

const LAMP_SLOTS = 256;

const VERT = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec3 uWind;
uniform float uPxK;
attribute vec3 aP0;
attribute vec3 aV0;
attribute vec4 aT; // t0, life, size, kind (0 ember, 1 lamp head, 2 lamp halo)
attribute vec3 aCol;
varying vec2 vUv;
varying vec3 vCol;
varying float vA;
void main() {
  vUv = position.xy + 0.5;
  vec3 p = aP0;
  float a = 1.0;
  float size = aT.z;
  vCol = aCol;
  if (aT.w < 0.5) {
    float t = uTime - aT.x;
    if (t < 0.0 || t > aT.y) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vA = 0.0; return; }
    float k = 0.2;
    float e = exp(-k * t);
    p += aV0 * (1.0 - e) / k;
    p.y -= 5.4 / k * (t - (1.0 - e) / k);
    p += uWind * (t * 0.8);
    // a little flutter
    float s = fract(sin(dot(aP0.xz + aV0.xy, vec2(12.9898, 78.233))) * 43758.5453);
    p.x += sin(t * (2.0 + 3.0 * s) + s * 6.28) * 0.8;
    p.z += cos(t * (1.7 + 2.0 * s) + s * 3.1) * 0.8;
    float u = t / aT.y;
    a = smoothstep(0.0, 0.03, u) * (1.0 - smoothstep(0.55, 1.0, u)) * (0.75 + 0.25 * sin(t * 13.0 + s * 40.0));
    vCol = mix(vec3(1.0, 0.95, 0.75), mix(vec3(1.0, 0.55, 0.15), vec3(0.85, 0.18, 0.05), smoothstep(0.35, 0.9, u)), smoothstep(0.0, 0.25, u));
    size *= 1.0 - 0.5 * u;
  } else {
    a = smoothstep(0.25, 0.6, uNight) * (aT.w < 1.5 ? 1.0 : 0.35);
    if (a <= 0.001) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vA = 0.0; return; }
  }
  vA = a;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  size = max(size, max(-mv.z, 1.0) * uPxK * 2.0);
  mv.xy += position.xy * size;
  gl_Position = projectionMatrix * mv;
}
`;

const FRAG = /* glsl */ `
varying vec2 vUv;
varying vec3 vCol;
varying float vA;
void main() {
  vec2 d = vUv - 0.5;
  float r2 = dot(d, d) * 4.0;
  float g = exp(-r2 * 4.0);
  float core = exp(-r2 * 18.0);
  float a = (g * 0.7 + core) * vA;
  if (a < 0.003) discard;
  gl_FragColor = vec4(vCol * a * 1.6, a);
}
`;

export class FarmGlows {
  mesh: THREE.Mesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private p0!: THREE.InstancedBufferAttribute;
  private v0!: THREE.InstancedBufferAttribute;
  private tA!: THREE.InstancedBufferAttribute;
  private col!: THREE.InstancedBufferAttribute;
  private pool = 2048;
  private next = 0;
  private lampFree: number[] = [];
  private lampHigh = 0;
  private lastEmberEnd = -1e9;
  private readonly uPxK = { value: 0.001 };
  /** Embers launched (stats). */
  launched = 0;

  constructor(private ctx: GameContext) {}

  init(pool: number): void {
    this.pool = Math.max(256, Math.min(8192, pool | 0));
    const N = LAMP_SLOTS + this.pool;
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    const mk = (n: number) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(N * n), n);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    this.p0 = mk(3);
    this.v0 = mk(3);
    this.tA = mk(4);
    this.col = mk(3);
    // every slot starts dead (an ember born long ago)
    for (let i = 0; i < N; i++) {
      this.tA.setXYZW(i, -1e6, 0.001, 0, 0);
    }
    g.setAttribute('aP0', this.p0);
    g.setAttribute('aV0', this.v0);
    g.setAttribute('aT', this.tA);
    g.setAttribute('aCol', this.col);
    g.instanceCount = N;
    const G = GLOBAL_UNIFORMS;
    const mat = new THREE.ShaderMaterial({
      uniforms: { uTime: G.uTime, uNight: G.uNight, uWind: G.uWind, uPxK: this.uPxK },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    mat.name = 'farms-glow';
    this.mat = mat;
    const mesh = new THREE.Mesh(g, mat);
    mesh.name = 'farms-glow';
    mesh.frustumCulled = false;
    mesh.renderOrder = 5;
    mesh.visible = false;
    mesh.userData.perfOwner = 'farms';
    mesh.userData.warmup = true;
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
  }

  // ─────────────────────────────── lamps ───────────────────────────────
  /** A lamp (head + halo) at LOCAL p; returns its first slot (−1 when full). */
  addLamp(x: number, y: number, z: number, glow: number, halo: number): number {
    const m = this.mesh;
    if (!m) return -1;
    let s = this.lampFree.pop() ?? -1;
    if (s < 0) {
      if (this.lampHigh + 2 > LAMP_SLOTS) return -1;
      s = this.lampHigh;
      this.lampHigh += 2;
    }
    const mp = m.position;
    for (let k = 0; k < 2; k++) {
      this.p0.setXYZ(s + k, x - mp.x, y - mp.y - k * 0.6, z - mp.z);
      this.v0.setXYZ(s + k, 0, 0, 0);
      this.tA.setXYZW(s + k, 0, 1e9, k ? halo : glow, k ? 2 : 1);
      this.col.setXYZ(s + k, 1, 0.84, 0.55);
    }
    this.mark(s, 2);
    return s;
  }

  removeLamp(s: number): void {
    if (s < 0 || !this.mesh) return;
    for (let k = 0; k < 2; k++) this.tA.setXYZW(s + k, -1e6, 0.001, 0, 0);
    this.mark(s, 2);
    this.lampFree.push(s);
  }

  // ─────────────────────────────── embers ───────────────────────────────
  /**
   * A column of burning grain from LOCAL (x, y, z): `count` embers launched up in a narrow cone (speed range m/s,
   * lateral spread m/s), each living `life` s. Ring buffer: the oldest embers are recycled first.
   */
  emit(x: number, y: number, z: number, count: number, speed: [number, number], spread: number, life: [number, number]): void {
    const m = this.mesh;
    if (!m || count <= 0) return;
    const n = Math.min(count | 0, this.pool);
    const mp = m.position;
    const t0 = GLOBAL_UNIFORMS.uTime.value;
    let start = this.next;
    let left = n;
    while (left > 0) {
      const run = Math.min(left, this.pool - start);
      for (let k = 0; k < run; k++) {
        const i = LAMP_SLOTS + start + k;
        const up = speed[0] + (speed[1] - speed[0]) * Math.pow(Math.random(), 0.7);
        const a = Math.random() * Math.PI * 2;
        const r = spread * Math.sqrt(Math.random());
        this.p0.setXYZ(i, x - mp.x + (Math.random() - 0.5) * 4, y - mp.y + Math.random() * 6, z - mp.z + (Math.random() - 0.5) * 4);
        this.v0.setXYZ(i, Math.cos(a) * r, up, Math.sin(a) * r);
        const L = life[0] + (life[1] - life[0]) * Math.random();
        this.tA.setXYZW(i, t0 + Math.random() * 0.6, L, 0.35 + Math.random() * 0.55, 0);
        this.col.setXYZ(i, 1, 0.6, 0.2);
      }
      this.mark(LAMP_SLOTS + start, run);
      left -= run;
      start = (start + run) % this.pool;
    }
    this.next = start;
    this.launched += n;
    this.lastEmberEnd = Math.max(this.lastEmberEnd, t0 + life[1] + 1);
    m.visible = true;
  }

  private mark(start: number, count: number): void {
    addUpdateRange(this.p0, start * 3, count * 3);
    addUpdateRange(this.v0, start * 3, count * 3);
    addUpdateRange(this.tA, start * 4, count * 4);
    addUpdateRange(this.col, start * 3, count * 3);
  }

  /** Per frame: pixel floor, visibility, rebase. */
  update(): void {
    const m = this.mesh;
    if (!m) return;
    const cam = this.ctx.engine.camera;
    const h = Math.max(1, this.ctx.engine.renderer.domElement.height || 720);
    this.uPxK.value = (2 * Math.tan((cam.fov * Math.PI) / 360)) / h;
    const now = GLOBAL_UNIFORMS.uTime.value;
    const embers = now < this.lastEmberEnd;
    const lamps = this.lampHigh - this.lampFree.length * 2 > 0 && GLOBAL_UNIFORMS.uNight.value > 0.25;
    m.visible = embers || lamps;
    // a far-drifted root with nothing in flight: fold the offset into the lamp slots
    const mp = m.position;
    if (!embers && (Math.abs(mp.x) > 4000 || Math.abs(mp.z) > 4000)) {
      for (let i = 0; i < this.lampHigh; i++) this.p0.setXYZ(i, this.p0.getX(i) + mp.x, this.p0.getY(i) + mp.y, this.p0.getZ(i) + mp.z);
      if (this.lampHigh) addUpdateRange(this.p0, 0, this.lampHigh * 3);
      mp.set(0, 0, 0);
    }
  }

  /** Kill every ember (farms reset). */
  clearEmbers(): void {
    for (let i = 0; i < this.pool; i++) this.tA.setX(LAMP_SLOTS + i, -1e6);
    addUpdateRange(this.tA, LAMP_SLOTS * 4, this.pool * 4);
    this.lastEmberEnd = -1e9;
  }

  dispose(): void {
    const m = this.mesh;
    if (m) {
      m.removeFromParent();
      m.geometry.dispose();
    }
    this.mat?.dispose();
    this.mesh = null;
  }
}
