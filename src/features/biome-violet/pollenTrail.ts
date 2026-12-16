import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { addUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { CFG } from './config';

/**
 * B14 · LIGHT PAINTING: glowing pollen motes and pod-firework sparks in ONE draw (additive camera-facing quads,
 * InstancedBufferGeometry + a tiny ShaderMaterial compiled at warm-up). Every particle is written ONCE into a ring
 * buffer (spawn point, time, velocity, life, colour, size, kind) and animated entirely in the vertex shader:
 *  - motes (kind 0 trail, 2 burst): the kick fades with drag, then they hang in the air for 30 s drifting with the wind
 *    (uWind) and wandering slowly, twinkling; trail motes glow only at night (uNight), bursts also faintly by day;
 *  - sparks (kind 1): ballistic with drag, falling, flickering, shrinking (1–2 s).
 * No per-frame CPU work per particle, no per-frame allocation: only new particles upload (pooled update ranges).
 * Floating origin: the mesh is a top-level scene child, so core shifts its position; particles are stored relative
 * to it (stored = local − mesh.position) and the mesh snaps back to 0 when nothing is alive.
 */

const MAX_MOTES = 4000;
const MAX_SPARKS = 1500;
const CAP = MAX_MOTES + MAX_SPARKS;

const VERT = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec3 uWind;
attribute vec4 aP;
attribute vec4 aV;
attribute vec4 aC;
attribute vec2 aK;
varying vec3 vCol;
varying vec2 vUv;
void main() {
  float age = uTime - aP.w;
  float life = aV.w;
  vUv = position.xy;
  if (life <= 0.0 || age < 0.0 || age >= life) {
    vCol = vec3(0.0);
    gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
    return;
  }
  float u = age / life;
  float sd = aK.y;
  float size = aC.w;
  vec3 p;
  float a;
  if (aK.x > 0.5 && aK.x < 1.5) {
    float e = (1.0 - exp(-1.8 * age)) / 1.8;
    p = aP.xyz + aV.xyz * e + vec3(0.0, -3.2 * age * age, 0.0);
    a = (1.0 - u) * (1.0 - u) * (0.7 + 0.3 * sin(age * 41.0 + sd * 30.0));
    size *= 1.0 - 0.6 * u;
  } else {
    float e = (1.0 - exp(-1.1 * age)) / 1.1;
    float w = min(age, 4.0) * 0.25;
    p = aP.xyz + aV.xyz * e + uWind * (0.22 * age)
      + vec3(sin(age * 0.53 + sd * 6.28), 0.45 * sin(age * 0.37 + sd * 3.7) + 0.035 * age, cos(age * 0.47 + sd * 5.1)) * (1.4 * w);
    float night = smoothstep(0.2, 0.7, uNight);
    float tw = 0.7 + 0.3 * sin(uTime * (1.5 + sd * 2.5) + sd * 40.0);
    a = smoothstep(0.0, 0.06, u) * (1.0 - smoothstep(0.62, 1.0, u)) * tw * (aK.x > 1.5 ? 0.45 + 0.55 * night : 0.1 + 0.9 * night);
  }
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  // far motes keep ~2 px (a ribbon must read from afar), dimmed as they grow
  float sz = max(size, -mv.z * 0.003);
  a *= sqrt(size / sz);
  vCol = aC.rgb * a;
  mv.xy += position.xy * sz;
  gl_Position = projectionMatrix * mv;
}
`;

const FRAG = /* glsl */ `
varying vec3 vCol;
varying vec2 vUv;
void main() {
  float r2 = dot(vUv, vUv);
  if (r2 > 1.0) discard;
  float f = 1.0 - r2;
  gl_FragColor = vec4(vCol * f * f, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// palettes (linear, HDR for the bloom): gold, pink, cyan pollen; pink / gold / white-hot sparks
const MOTE_COLS = [
  [2.2, 1.6, 0.45],
  [2.3, 0.45, 1.5],
  [0.45, 1.8, 2.3],
  [2.4, 1.9, 0.7],
] as const;
const SPARK_COLS = [
  [3.2, 0.6, 2.0],
  [3.2, 2.1, 0.6],
  [3.4, 2.9, 2.4],
] as const;

export class PollenTrail {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private geo: THREE.InstancedBufferGeometry;
  private P: Float32Array;
  private V: Float32Array;
  private C: Float32Array;
  private K: Float32Array;
  private aP: THREE.InstancedBufferAttribute;
  private aV: THREE.InstancedBufferAttribute;
  private aC: THREE.InstancedBufferAttribute;
  private aK: THREE.InstancedBufferAttribute;
  private uTime = { value: 0 };
  /** Own clock (game time: slow-mo slows the motes too). */
  time = 0;
  private moteHead = 0;
  private sparkHead = 0;
  /** Dirty spans this frame: [start, end) per region, wrap flag. */
  private mLo = -1;
  private mHi = -1;
  private mWrap = false;
  private sLo = -1;
  private sHi = -1;
  private sWrap = false;
  /** Time the last particle dies (the mesh hides / re-anchors after it). */
  private deadAt = 0;
  private added = false;
  /** Motes written this frame by bursts (cap). */
  private burstFrame = 0;
  stats = { motes: 0, sparks: 0, bursts: 0 };

  constructor(private ctx: GameContext) {
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    geo.setIndex([0, 1, 2, 0, 2, 3]);
    this.P = new Float32Array(CAP * 4);
    this.V = new Float32Array(CAP * 4);
    this.C = new Float32Array(CAP * 4);
    this.K = new Float32Array(CAP * 2);
    this.aP = new THREE.InstancedBufferAttribute(this.P, 4);
    this.aV = new THREE.InstancedBufferAttribute(this.V, 4);
    this.aC = new THREE.InstancedBufferAttribute(this.C, 4);
    this.aK = new THREE.InstancedBufferAttribute(this.K, 2);
    for (const a of [this.aP, this.aV, this.aC, this.aK]) a.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aP', this.aP);
    geo.setAttribute('aV', this.aV);
    geo.setAttribute('aC', this.aC);
    geo.setAttribute('aK', this.aK);
    geo.instanceCount = CAP;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.geo = geo;
    const G = GLOBAL_UNIFORMS;
    this.material = new THREE.ShaderMaterial({
      name: 'violet.pollen',
      uniforms: { uTime: this.uTime, uNight: G.uNight, uWind: G.uWind },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    const mesh = new THREE.Mesh(geo, this.material);
    mesh.name = 'violet.pollen';
    mesh.frustumCulled = false;
    mesh.renderOrder = 6;
    mesh.visible = false;
    mesh.userData.owner = 'violet.pollen';
    this.mesh = mesh;
  }

  /** The warm-up entry (unusual attributes: the program key needs the real geometry). */
  warmEntry(): { material: THREE.Material; geometry: THREE.BufferGeometry } {
    return { material: this.material, geometry: this.geo };
  }

  private moteCap(): number {
    return this.ctx.quality.level === 'low' ? Math.min(MAX_MOTES, CFG.trail.motes.low) : Math.min(MAX_MOTES, CFG.trail.motes.high);
  }
  private sparkCap(): number {
    return this.ctx.quality.level === 'low' ? Math.min(MAX_SPARKS, CFG.trail.sparks.low) : Math.min(MAX_SPARKS, CFG.trail.sparks.high);
  }

  /** Write one particle (LOCAL position). kind 0 trail mote · 1 spark · 2 burst mote. */
  private write(i: number, x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, r: number, g: number, b: number, size: number, kind: number): void {
    const m = this.mesh.position;
    const o = i * 4;
    this.P[o] = x - m.x;
    this.P[o + 1] = y - m.y;
    this.P[o + 2] = z - m.z;
    this.P[o + 3] = this.time;
    this.V[o] = vx;
    this.V[o + 1] = vy;
    this.V[o + 2] = vz;
    this.V[o + 3] = life;
    this.C[o] = r;
    this.C[o + 1] = g;
    this.C[o + 2] = b;
    this.C[o + 3] = size;
    this.K[i * 2] = kind;
    this.K[i * 2 + 1] = Math.random();
    const end = this.time + life;
    if (end > this.deadAt) this.deadAt = end;
    this.added = true;
  }

  /** A pollen mote at a LOCAL point (kind 0 trail / 2 burst). */
  mote(x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, kind: 0 | 2, scale = 1): void {
    const cap = this.moteCap();
    if (this.moteHead >= cap) this.moteHead = 0;
    const i = this.moteHead++;
    if (this.mLo < 0) {
      this.mLo = i;
      this.mHi = i + 1;
    } else if (i < this.mLo || i < this.mHi - 1) {
      this.mWrap = true;
      this.mHi = i + 1;
    } else this.mHi = i + 1;
    const c = MOTE_COLS[(Math.random() * MOTE_COLS.length) | 0];
    const k = 0.75 + 0.5 * Math.random();
    const s = CFG.trail.size * scale * (0.6 + 0.8 * Math.random());
    this.write(i, x, y, z, vx, vy, vz, life * (0.75 + 0.25 * Math.random()), c[0] * k, c[1] * k, c[2] * k, s, kind);
    this.stats.motes++;
  }

  /** A burst of glowing pollen around a LOCAL point (a tree breaking, a blast). Capped per frame. */
  burst(x: number, y: number, z: number, count: number, radius: number, speed: number): void {
    const room = CFG.trail.burstFrame - this.burstFrame;
    const n = Math.min(count | 0, room);
    if (n <= 0) return;
    this.burstFrame += n;
    this.stats.bursts++;
    const life = CFG.trail.life;
    for (let k = 0; k < n; k++) {
      const a = Math.random() * Math.PI * 2;
      const r = radius * Math.sqrt(Math.random());
      const ux = Math.cos(a);
      const uz = Math.sin(a);
      const sp = speed * (0.4 + 0.6 * Math.random());
      this.mote(x + ux * r, y + (Math.random() - 0.3) * radius * 0.6, z + uz * r, ux * sp, sp * (0.3 + 0.5 * Math.random()), uz * sp, life * 0.55, 2, 1.1);
    }
  }

  /** Pod firework: `count` pink / gold / white sparks bursting from a LOCAL point at ~speed m/s. */
  sparks(x: number, y: number, z: number, count: number, speed: number): void {
    const cap = this.sparkCap();
    for (let k = 0; k < count; k++) {
      if (this.sparkHead >= cap) this.sparkHead = 0;
      const i = MAX_MOTES + this.sparkHead++;
      if (this.sLo < 0) {
        this.sLo = i;
        this.sHi = i + 1;
      } else if (i < this.sLo || i < this.sHi - 1) {
        this.sWrap = true;
        this.sHi = i + 1;
      } else this.sHi = i + 1;
      // uniform direction, a little upward bias
      const u = Math.random() * 2 - 1;
      const a = Math.random() * Math.PI * 2;
      const q = Math.sqrt(1 - u * u);
      const sp = speed * (0.55 + 0.45 * Math.random());
      const c = SPARK_COLS[(Math.random() * SPARK_COLS.length) | 0];
      this.write(i, x, y, z, Math.cos(a) * q * sp, (u + 0.35) * sp, Math.sin(a) * q * sp, 0.9 + 0.9 * Math.random(), c[0], c[1], c[2], 0.2 + 0.18 * Math.random(), 1);
      this.stats.sparks++;
    }
  }

  /** Per frame: the clock, uploads of what was written, visibility, re-anchoring when empty. */
  update(dt: number): void {
    this.time += dt;
    this.uTime.value = this.time;
    this.burstFrame = 0;
    if (this.added) {
      this.added = false;
      this.flushRegion(this.mLo, this.mHi, this.mWrap, 0, this.moteCap());
      this.flushRegion(this.sLo, this.sHi, this.sWrap, MAX_MOTES, MAX_MOTES + this.sparkCap());
      this.mLo = this.mHi = this.sLo = this.sHi = -1;
      this.mWrap = this.sWrap = false;
    }
    const alive = this.time < this.deadAt;
    if (!alive && this.mesh.position.lengthSq() > 0) this.mesh.position.set(0, 0, 0); // nothing stored relative to it
    this.mesh.visible = alive;
  }

  private flushRegion(lo: number, hi: number, wrap: boolean, base: number, end: number): void {
    if (lo < 0) return;
    if (!wrap) this.upload(lo, hi - lo);
    else {
      // wrapped this frame: [lo, end of ring) + [base, hi)
      this.upload(lo, Math.max(0, end - lo));
      this.upload(base, Math.max(0, hi - base));
    }
  }

  private upload(start: number, count: number): void {
    if (count <= 0) return;
    addUpdateRange(this.aP, start * 4, count * 4);
    addUpdateRange(this.aV, start * 4, count * 4);
    addUpdateRange(this.aC, start * 4, count * 4);
    addUpdateRange(this.aK, start * 2, count * 2);
  }

  /** Everything vanishes (world restore / reset of the module). */
  clear(): void {
    this.V.fill(0);
    this.aV.needsUpdate = true;
    this.deadAt = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.material.dispose();
  }
}
