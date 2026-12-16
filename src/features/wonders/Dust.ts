import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { TERRAIN_UNIFORMS } from '../../terrain/material';
import { WONDER_UNIFORMS } from './material';

/**
 * S01 · Kilometre-scale dust: walls of dust rolling out from where a wonder's sections land, plumes spilling from
 * cracking joints, the cloud that hangs over a ruin. ONE instanced draw (camera-facing puffs 40–900 m), CPU-simulated
 * (≤ 256 puffs: drift, drag, buoyancy, growth), squashed into the far plane like the wonders, lit by the sun and
 * hazed with the same giant-scale haze. LOCAL positions; the mesh is `noOriginShift` and the data is shifted here.
 */

const CAP_DEFAULT = 256;

const VERT = /* glsl */ `
attribute vec4 aP; // centre (local), size
attribute vec4 aQ; // alpha, seed, rotation, darkness
uniform vec3 uTSquash;
uniform vec4 uTHaze;
varying vec2 vUv;
varying float vAlpha;
varying float vSeed;
varying float vDark;
varying float vDist;
varying float vY;
void main() {
  vUv = position.xy;
  vec4 mv = modelViewMatrix * vec4(aP.xyz, 1.0);
  float c = cos(aQ.z), s = sin(aQ.z);
  mv.xy += vec2(position.x * c - position.y * s, position.x * s + position.y * c) * aP.w;
  float d = length(mv.xyz);
  vDist = d;
  vY = aP.y;
  vSeed = aQ.y;
  vDark = aQ.w;
  // puffs the camera is inside fade (no screen-filling layers: phone fill-rate)
  vAlpha = aQ.x * smoothstep(0.12 * aP.w, 0.55 * aP.w, d);
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    mv.xyz *= d2 / d;
  }
  gl_Position = projectionMatrix * mv;
  if (vAlpha < 0.003) gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
}`;

const FRAG = /* glsl */ `
uniform vec3 uFogColor;
uniform float uFogFar;
uniform float uFogDensity;
uniform vec3 uSunColor;
uniform vec3 uSunView;
uniform float uNight;
uniform vec3 uDust;
uniform vec4 uWHaze;
varying vec2 vUv;
varying float vAlpha;
varying float vSeed;
varying float vDark;
varying float vDist;
varying float vY;
float h2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float n2(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h2(i), h2(i + vec2(1, 0)), f.x), mix(h2(i + vec2(0, 1)), h2(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  float r = length(vUv);
  if (r > 1.0) discard;
  float n = n2(vUv * 2.3 + vSeed * 13.7) * 0.65 + n2(vUv * 5.1 - vSeed * 7.1) * 0.35;
  float a = (1.0 - smoothstep(0.3 + 0.35 * n, 1.0, r)) * vAlpha;
  if (a < 0.004) discard;
  vec3 nrm = normalize(vec3(vUv, sqrt(max(0.0, 1.0 - r * r))));
  float lit = 0.5 + 0.5 * max(dot(nrm, uSunView), 0.0);
  vec3 col = uDust * mix(0.62, 1.08, lit) * mix(vec3(1.0), uSunColor, 0.35) * (1.0 - 0.78 * uNight) * (1.0 - 0.35 * vDark) * (0.85 + 0.3 * n);
  float fogK = clamp(uFogDensity, 0.0, 1.0);
  float hd = mix(uWHaze.x, max(uFogFar * 0.6, 40.0), fogK);
  float hz = 1.0 - exp(-pow(vDist / hd, 1.25));
  hz = clamp(min(hz, mix(uWHaze.y, 1.0, fogK)), 0.0, 1.0);
  col = mix(col, uFogColor * uWHaze.z, hz);
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const _sun = new THREE.Vector3();

export class WonderDust {
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.InstancedBufferGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private aP: THREE.InstancedBufferAttribute | null = null;
  private aQ: THREE.InstancedBufferAttribute | null = null;
  /** B17: pool size + dust colour (sRGB) per owner (wonders: 256 sandy puffs; bone wastes: ash plumes). */
  private readonly CAP: number;
  // simulation (SoA)
  private px: Float32Array;
  private py: Float32Array;
  private pz: Float32Array;
  private vx: Float32Array;
  private vy: Float32Array;
  private vz: Float32Array;
  private size: Float32Array;
  private grow: Float32Array;
  private age: Float32Array;
  private life: Float32Array;
  private peak: Float32Array;
  private seed: Float32Array;
  private rot: Float32Array;
  private spin: Float32Array;
  private dark: Float32Array;
  private drag: Float32Array;
  /** B17: per-puff buoyancy (m/s², default 0.8: warm dust keeps rising a little; plumes that hang use ~0). */
  private lift: Float32Array;
  /** B17: a steady drift added to every puff (m/s, LOCAL x / z): ash plumes ride the wind. */
  readonly wind = { x: 0, z: 0 };
  private n = 0;
  private uSunView = { value: new THREE.Vector3(0, 1, 0) };
  private uDust = { value: new THREE.Color(0xc4b29a) };
  private offs: (() => void)[] = [];

  constructor(
    private ctx: GameContext,
    private opts: { cap?: number; color?: number; name?: string } = {},
  ) {
    const C = (this.CAP = Math.max(16, opts.cap ?? CAP_DEFAULT));
    this.px = new Float32Array(C);
    this.py = new Float32Array(C);
    this.pz = new Float32Array(C);
    this.vx = new Float32Array(C);
    this.vy = new Float32Array(C);
    this.vz = new Float32Array(C);
    this.size = new Float32Array(C);
    this.grow = new Float32Array(C);
    this.age = new Float32Array(C);
    this.life = new Float32Array(C);
    this.peak = new Float32Array(C);
    this.seed = new Float32Array(C);
    this.rot = new Float32Array(C);
    this.spin = new Float32Array(C);
    this.dark = new Float32Array(C);
    this.drag = new Float32Array(C);
    this.lift = new Float32Array(C);
    if (opts.color !== undefined) this.uDust.value.setHex(opts.color);
  }

  init(): void {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    this.aP = new THREE.InstancedBufferAttribute(new Float32Array(this.CAP * 4), 4);
    this.aQ = new THREE.InstancedBufferAttribute(new Float32Array(this.CAP * 4), 4);
    this.aP.setUsage(THREE.DynamicDrawUsage);
    this.aQ.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aP', this.aP);
    g.setAttribute('aQ', this.aQ);
    g.instanceCount = 0;
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: this.opts.name ?? 'wonders.dust',
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      uniforms: {
        uTSquash: TERRAIN_UNIFORMS.uTSquash,
        uTHaze: TERRAIN_UNIFORMS.uTHaze,
        uFogColor: G.uFogColor,
        uFogFar: G.uFogFar,
        uFogDensity: G.uFogDensity,
        uSunColor: G.uSunColor,
        uNight: G.uNight,
        uSunView: this.uSunView,
        uDust: this.uDust,
        uWHaze: WONDER_UNIFORMS.uWHaze,
      },
    });
    this.geo = g;
    const m = new THREE.Mesh(g, this.mat);
    m.name = this.opts.name ?? 'wonders.dust';
    m.frustumCulled = false;
    m.renderOrder = 3;
    m.userData.noOriginShift = true;
    this.mesh = m;
    this.ctx.engine.scene.add(m);
    this.offs.push(
      this.ctx.events.on('originShift', (e) => {
        for (let i = 0; i < this.n; i++) {
          this.px[i] -= e.delta.x;
          this.pz[i] -= e.delta.z;
        }
      }),
    );
  }

  get count(): number {
    return this.n;
  }

  /** One puff (LOCAL position). Returns false when full. */
  puff(x: number, y: number, z: number, vx: number, vy: number, vz: number, size: number, grow: number, life: number, alpha: number, dark = 0, drag = 0.25, lift = 0.8): boolean {
    let i = this.n;
    if (i >= this.CAP) {
      // full: recycle the oldest-looking (most faded) slot
      let best = 0, bk = -1;
      for (let k = 0; k < this.n; k++) {
        const f = this.age[k] / this.life[k];
        if (f > bk) {
          bk = f;
          best = k;
        }
      }
      if (bk < 0.45) return false;
      i = best;
    } else this.n++;
    this.px[i] = x;
    this.py[i] = y;
    this.pz[i] = z;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    this.size[i] = size;
    this.grow[i] = grow;
    this.age[i] = 0;
    this.life[i] = life;
    this.peak[i] = alpha;
    this.seed[i] = Math.random();
    this.rot[i] = Math.random() * Math.PI * 2;
    this.spin[i] = (Math.random() - 0.5) * 0.06;
    this.dark[i] = dark;
    this.drag[i] = drag;
    this.lift[i] = lift;
    return true;
  }

  /**
   * The landing of a giant mass: a ring wall of dust rolling out, a churning column, low hanging clouds.
   * `size` = the piece's size (m), `k` = 0..1 energy share (scale with quality's particleScale outside).
   */
  impact(x: number, y: number, z: number, size: number, k: number, count: number): void {
    const n = Math.max(4, Math.round(count));
    const ring = Math.round(n * 0.62);
    const v0 = 26 + 70 * k;
    for (let j = 0; j < ring; j++) {
      const a = (j / ring) * Math.PI * 2 + Math.random() * 0.3;
      const c = Math.cos(a), s = Math.sin(a);
      const r0 = size * (0.35 + 0.2 * Math.random());
      const sp = v0 * (0.7 + 0.5 * Math.random());
      this.puff(x + c * r0, y + size * 0.12, z + s * r0, c * sp, 3 + 5 * Math.random(), s * sp, size * (0.45 + 0.3 * Math.random()), size * (0.05 + 0.04 * k), 24 + 18 * Math.random(), 0.62, 0.15 * Math.random(), 0.16);
    }
    for (let j = ring; j < n; j++) {
      const a = Math.random() * Math.PI * 2;
      const r0 = size * 0.3 * Math.random();
      this.puff(x + Math.cos(a) * r0, y + size * (0.2 + 0.6 * Math.random()), z + Math.sin(a) * r0, Math.cos(a) * 6, 10 + 22 * k * Math.random(), Math.sin(a) * 6, size * (0.55 + 0.35 * Math.random()), size * 0.035, 30 + 20 * Math.random(), 0.7, 0.25 + 0.25 * Math.random(), 0.3);
    }
  }

  /** Dust spilling down from a cracking joint (LOCAL). */
  spill(x: number, y: number, z: number, size: number): void {
    this.puff(x, y, z, (Math.random() - 0.5) * 8, -6 - 8 * Math.random(), (Math.random() - 0.5) * 8, size, size * 0.08, 12 + 8 * Math.random(), 0.55, 0.1, 0.35);
  }

  update(dt: number): void {
    const mesh = this.mesh;
    if (!mesh || !this.aP || !this.aQ || !this.geo) return;
    const cam = this.ctx.engine.camera;
    _sun.copy(GLOBAL_UNIFORMS.uSunDir.value).transformDirection(cam.matrixWorldInverse);
    this.uSunView.value.copy(_sun);
    if (!this.n) {
      this.geo.instanceCount = 0;
      mesh.visible = false;
      return;
    }
    mesh.visible = true;
    const P = this.aP.array as Float32Array;
    const Q = this.aQ.array as Float32Array;
    for (let i = 0; i < this.n; i++) {
      this.age[i] += dt;
      if (this.age[i] >= this.life[i]) {
        this.kill(i);
        i--;
        continue;
      }
      const dr = Math.exp(-this.drag[i] * dt);
      this.vx[i] *= dr;
      this.vz[i] *= dr;
      this.vy[i] = this.vy[i] * dr + this.lift[i] * dt; // warm dust keeps rising a little
      this.px[i] += (this.vx[i] + this.wind.x) * dt;
      this.py[i] += this.vy[i] * dt;
      this.pz[i] += (this.vz[i] + this.wind.z) * dt;
      this.size[i] += this.grow[i] * dt;
      this.grow[i] *= Math.exp(-0.06 * dt);
      this.rot[i] += this.spin[i] * dt;
      const f = this.age[i] / this.life[i];
      const alpha = this.peak[i] * Math.min(1, this.age[i] / 1.2) * (1 - Math.max(0, (f - 0.55) / 0.45));
      const o = i * 4;
      P[o] = this.px[i];
      P[o + 1] = this.py[i];
      P[o + 2] = this.pz[i];
      P[o + 3] = this.size[i];
      Q[o] = alpha;
      Q[o + 1] = this.seed[i];
      Q[o + 2] = this.rot[i];
      Q[o + 3] = this.dark[i];
    }
    this.geo.instanceCount = this.n;
    this.aP.needsUpdate = true;
    this.aQ.needsUpdate = true;
  }

  private kill(i: number): void {
    const j = --this.n;
    if (i === j) return;
    this.px[i] = this.px[j];
    this.py[i] = this.py[j];
    this.pz[i] = this.pz[j];
    this.vx[i] = this.vx[j];
    this.vy[i] = this.vy[j];
    this.vz[i] = this.vz[j];
    this.size[i] = this.size[j];
    this.grow[i] = this.grow[j];
    this.age[i] = this.age[j];
    this.life[i] = this.life[j];
    this.peak[i] = this.peak[j];
    this.seed[i] = this.seed[j];
    this.rot[i] = this.rot[j];
    this.spin[i] = this.spin[j];
    this.dark[i] = this.dark[j];
    this.drag[i] = this.drag[j];
    this.lift[i] = this.lift[j];
  }

  clear(): void {
    this.n = 0;
    if (this.geo) this.geo.instanceCount = 0;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.mesh?.removeFromParent();
    this.geo?.dispose();
    this.mat?.dispose();
    this.mesh = null;
    this.geo = null;
    this.mat = null;
  }
}
