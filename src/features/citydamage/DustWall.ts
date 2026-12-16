import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { CITY } from './config';

const CAP = 256;

const VERT = /* glsl */ `
attribute vec4 aP; // centre (root-relative), size
attribute vec4 aQ; // alpha, seed, rotation, warmth
uniform vec3 uSunView;
varying vec2 vUv;
varying float vAlpha;
varying float vSeed;
varying float vWarm;
varying vec3 vSun;
#include <fog_pars_vertex>
void main() {
  vUv = position.xy;
  vec4 mvPosition = modelViewMatrix * vec4(aP.xyz, 1.0);
  float c = cos(aQ.z), s = sin(aQ.z);
  vec2 q = vec2(position.x * c - position.y * s, position.x * s + position.y * c) * aP.w;
  mvPosition.xy += q;
  // puffs hugging the lens fade over the last metres (no hard quad edge slicing the view)
  float dist = -mvPosition.z;
  // fade puffs the camera is inside (they would cover the screen many layers deep: phone fill-rate)
  vAlpha = aQ.x * smoothstep(0.4, 3.5, dist) * smoothstep(0.12 * aP.w, 0.4 * aP.w, dist);
  vSeed = aQ.y;
  vWarm = aQ.w;
  vSun = uSunView;
  gl_Position = projectionMatrix * mvPosition;
  if (vAlpha < 0.003) gl_Position = vec4(0.0, 0.0, -2.0, 1.0); // fully faded: clipped, no fragments
  #include <fog_vertex>
}`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec3 uSunColor;
varying vec2 vUv;
varying float vAlpha;
varying float vSeed;
varying float vWarm;
varying vec3 vSun;
#include <fog_pars_fragment>
float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), f.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  vec2 p = vUv * 2.0; // -1..1
  float r = length(p);
  float t = uTime * 0.05;
  float n = vn(p * 2.1 + vSeed * 37.0 + t) * 0.6 + vn(p * 4.7 - vSeed * 11.0 - t * 1.7) * 0.4;
  float a = smoothstep(1.0, 0.35, r + (n - 0.5) * 0.55) * vAlpha;
  if (a < 0.004) discard;
  // fake sphere normal → soft sun-side lighting, darker core underneath
  vec3 nrm = normalize(vec3(p * 0.85, sqrt(max(0.0, 1.0 - min(1.0, r * r)))));
  float lit = clamp(dot(nrm, normalize(vSun)) * 0.5 + 0.55, 0.0, 1.0);
  vec3 shade = vec3(0.42, 0.40, 0.39);
  vec3 hi = mix(vec3(0.80, 0.76, 0.70), vec3(0.86, 0.78, 0.66), vWarm) * (0.55 + 0.45 * uSunColor);
  vec3 rgb = mix(shade, hi, lit) * (0.82 + 0.3 * n);
  rgb *= 1.0 - 0.78 * uNight;
  #ifdef USE_FOG
    #ifdef FOG_EXP2
      float fogFactor = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
      float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    rgb = mix(rgb, fogColor, fogFactor);
  #endif
  gl_FragColor = vec4(rgb, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * a, a);
}`;

/**
 * D02 dust wall: big soft billboard puffs (10–40 m) that roll out of a collapsing building, ring by ring at the crush
 * front and as a ground wall growing to 2.5 × the footprint, swallowing the camera. One instanced quad mesh
 * (1 draw call), puff count by quality, no per-frame allocations. Positions are root-relative (root shifted by core).
 */
export class DustWall {
  readonly root = new THREE.Group();
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.InstancedBufferGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private aP: THREE.InstancedBufferAttribute | null = null;
  private aQ: THREE.InstancedBufferAttribute | null = null;
  // sim (struct of arrays), compact [0, n)
  private x = new Float32Array(CAP);
  private y = new Float32Array(CAP);
  private z = new Float32Array(CAP);
  private vx = new Float32Array(CAP);
  private vy = new Float32Array(CAP);
  private vz = new Float32Array(CAP);
  private s0 = new Float32Array(CAP);
  private s1 = new Float32Array(CAP);
  private age = new Float32Array(CAP);
  private life = new Float32Array(CAP);
  private a0 = new Float32Array(CAP);
  private rot = new Float32Array(CAP);
  private spin = new Float32Array(CAP);
  private drag = new Float32Array(CAP);
  private floor = new Float32Array(CAP);
  private seed = new Float32Array(CAP);
  private warm = new Float32Array(CAP);
  private n = 0;
  private sunView = new THREE.Vector3();

  constructor(private ctx: GameContext) {}

  get active(): number {
    return this.n;
  }

  private get cap(): number {
    return Math.max(8, Math.min(CAP, CITY.dust.puffs[this.ctx.quality.level] ?? 128));
  }

  init(): void {
    this.root.name = 'citydamage-dust';
    this.ctx.engine.scene.add(this.root);
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]), 3));
    geo.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1));
    this.aP = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
    this.aQ = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
    this.aP.setUsage(THREE.DynamicDrawUsage);
    this.aQ.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aP', this.aP);
    geo.setAttribute('aQ', this.aQ);
    geo.instanceCount = 0;
    this.geo = geo;
    this.mat = new THREE.ShaderMaterial({
      name: 'citydamage-dust',
      uniforms: {
        uTime: GLOBAL_UNIFORMS.uTime,
        uNight: GLOBAL_UNIFORMS.uNight,
        uSunColor: GLOBAL_UNIFORMS.uSunColor,
        uSunView: { value: this.sunView },
        ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      fog: true,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    const mesh = new THREE.Mesh(geo, this.mat);
    mesh.frustumCulled = false;
    mesh.renderOrder = 5;
    mesh.name = 'citydamage-dust';
    mesh.visible = false;
    mesh.userData.warmup = true;
    this.mesh = mesh;
    this.root.add(mesh);
  }

  /** One puff. LOCAL position / velocity; sizes in m; life s. */
  puff(x: number, y: number, z: number, vx: number, vy: number, vz: number, size0: number, size1: number, life: number, alpha: number, drag = 0.6, floorY = -1e9): void {
    if (!this.mesh) return;
    let i = this.n;
    if (i >= this.cap) {
      // full: recycle the oldest-looking (most aged fraction) of a few samples
      let best = 0, bestK = -1;
      for (let k = 0; k < 8; k++) {
        const j = (Math.random() * this.n) | 0;
        const f = this.age[j] / Math.max(0.01, this.life[j]);
        if (f > bestK) {
          bestK = f;
          best = j;
        }
      }
      i = best;
    } else this.n++;
    const r = this.root.position;
    this.x[i] = x - r.x;
    this.y[i] = y - r.y;
    this.z[i] = z - r.z;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    this.s0[i] = size0;
    this.s1[i] = size1;
    this.age[i] = 0;
    this.life[i] = Math.max(0.2, life);
    this.a0[i] = alpha;
    this.rot[i] = Math.random() * 6.283;
    this.spin[i] = (Math.random() - 0.5) * 0.25;
    this.drag[i] = drag;
    this.floor[i] = floorY - r.y;
    this.seed[i] = Math.random();
    this.warm[i] = Math.random();
  }

  /** A ring of puffs around (cx, cz) at y: radius r, outward speed, sizes, life. LOCAL. */
  ring(cx: number, y: number, cz: number, r: number, count: number, speed: number, size0: number, size1: number, life: number, alpha: number, floorY: number, up = 0.6): void {
    const n = Math.max(1, Math.round(count));
    const a0 = Math.random() * 6.283;
    for (let k = 0; k < n; k++) {
      const a = a0 + (k / n) * 6.283 + (Math.random() - 0.5) * 0.4;
      const ca = Math.cos(a), sa = Math.sin(a);
      const rr = r * (0.85 + Math.random() * 0.3);
      const sp = speed * (0.7 + Math.random() * 0.6);
      this.puff(cx + ca * rr, y + (Math.random() - 0.3) * size0 * 0.4, cz + sa * rr, ca * sp, up * (0.5 + Math.random()), sa * sp,
        size0 * (0.8 + Math.random() * 0.4), size1 * (0.8 + Math.random() * 0.4), life * (0.8 + Math.random() * 0.4), alpha, 0.55, floorY);
    }
  }

  update(dt: number): void {
    if (!this.mesh || !this.aP || !this.aQ || !this.geo) return;
    const P = this.aP.array as Float32Array, Q = this.aQ.array as Float32Array;
    const wind = GLOBAL_UNIFORMS.uWind.value;
    let i = 0;
    while (i < this.n) {
      const age = (this.age[i] += dt);
      const life = this.life[i];
      if (age >= life) {
        this.kill(i);
        continue;
      }
      const k = Math.exp(-this.drag[i] * dt);
      this.vx[i] = this.vx[i] * k + wind.x * 0.25 * dt;
      this.vz[i] = this.vz[i] * k + wind.z * 0.25 * dt;
      this.vy[i] = this.vy[i] * k + 0.15 * dt; // warm dust rises a little
      this.x[i] += this.vx[i] * dt;
      this.y[i] += this.vy[i] * dt;
      this.z[i] += this.vz[i] * dt;
      const f = age / life;
      const size = this.s0[i] + (this.s1[i] - this.s0[i]) * (1 - Math.exp(-3.2 * f));
      const fl = this.floor[i] + size * 0.28;
      if (this.y[i] < fl) {
        this.y[i] = fl;
        if (this.vy[i] < 0) this.vy[i] = 0;
      }
      this.rot[i] += this.spin[i] * dt;
      const fadeIn = Math.min(1, age / 0.35);
      const fadeOut = f > 0.55 ? 1 - (f - 0.55) / 0.45 : 1;
      const o = i * 4;
      P[o] = this.x[i];
      P[o + 1] = this.y[i];
      P[o + 2] = this.z[i];
      P[o + 3] = size;
      Q[o] = this.a0[i] * fadeIn * fadeOut * fadeOut;
      Q[o + 1] = this.seed[i];
      Q[o + 2] = this.rot[i];
      Q[o + 3] = this.warm[i];
      i++;
    }
    this.geo.instanceCount = this.n;
    this.mesh.visible = this.n > 0;
    if (this.n > 0) {
      this.aP.clearUpdateRanges();
      this.aP.addUpdateRange(0, this.n * 4);
      this.aP.needsUpdate = true;
      this.aQ.clearUpdateRanges();
      this.aQ.addUpdateRange(0, this.n * 4);
      this.aQ.needsUpdate = true;
      // sun direction in view space for the fake sphere lighting
      const cam = this.ctx.engine.camera;
      this.sunView.copy(GLOBAL_UNIFORMS.uSunDir.value).transformDirection(cam.matrixWorldInverse);
    }
  }

  private kill(i: number): void {
    const j = --this.n;
    if (i === j) return;
    this.x[i] = this.x[j];
    this.y[i] = this.y[j];
    this.z[i] = this.z[j];
    this.vx[i] = this.vx[j];
    this.vy[i] = this.vy[j];
    this.vz[i] = this.vz[j];
    this.s0[i] = this.s0[j];
    this.s1[i] = this.s1[j];
    this.age[i] = this.age[j];
    this.life[i] = this.life[j];
    this.a0[i] = this.a0[j];
    this.rot[i] = this.rot[j];
    this.spin[i] = this.spin[j];
    this.drag[i] = this.drag[j];
    this.floor[i] = this.floor[j];
    this.seed[i] = this.seed[j];
    this.warm[i] = this.warm[j];
  }

  clear(): void {
    this.n = 0;
    if (this.geo) this.geo.instanceCount = 0;
    if (this.mesh) this.mesh.visible = false;
  }

  dispose(): void {
    this.clear();
    this.geo?.dispose();
    this.mat?.dispose();
    if (this.mesh) this.root.remove(this.mesh);
    this.mesh = null;
    this.geo = null;
    this.mat = null;
    this.root.removeFromParent();
  }
}
