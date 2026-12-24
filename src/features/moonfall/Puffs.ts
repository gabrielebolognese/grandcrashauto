import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { setUpdateRange } from '../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * E09 · every puff and rock card of a moonfall in ONE instanced draw (no CPU per-frame work but the trail ring):
 *  kind 0 trail puff   — written when emitted (position relative to the impact point, drift, life, birth time);
 *  kind 1 fireball     — dome / column / mushroom-cap puffs, analytic from the impact time (grow, rise, spread, cool);
 *  kind 2 ejecta       — burning rock streaks on ballistic arcs from the rim (the curtain climbing ~20 km);
 *  kind 3 base surge   — the dust wall rolling outwards over the land;
 *  kind 4 burst shard  — a cancelled fragment breaking up into decelerating streaks.
 * Everything is relative to `uAnchor` (the impact point, LOCAL, rewritten every frame from ABSOLUTE: origin-shift
 * safe), depth-clamped (drawn even beyond the far plane, behind the terrain that covers it), premultiplied blending
 * (fire adds, smoke darkens).
 */

const VERT = /* glsl */ `
attribute vec4 aA;
attribute vec4 aB;
attribute vec4 aC;
uniform vec3 uAnchor;
uniform float uNow;
uniform float uImpact;
uniform float uR;
uniform float uD;
uniform float uG;
uniform vec3 uSun;
uniform vec3 uSunCol;
uniform vec3 uAmb;
uniform vec3 uHazeCol;
uniform float uGlowK;
uniform float uPx;
varying vec2 vUV;
varying vec3 vCol;
varying float vA;
varying float vK;
varying float vStreak;
varying float vSeed;

vec3 heatCol(float h) {
  vec3 c = mix(vec3(0.9, 0.12, 0.02), vec3(3.2, 1.1, 0.2), smoothstep(0.0, 0.5, h));
  return mix(c, vec3(6.0, 4.8, 3.0), smoothstep(0.55, 1.0, h));
}

void main() {
  float kind = aC.x;
  float seed = aC.y;
  float size = aC.z;
  vSeed = seed;
  vec3 p = vec3(0.0);
  vec3 vel = vec3(0.0);
  float heat = 0.0;
  float smoke = 1.0;
  float streak = 0.0;
  float age = -1.0;
  float life = aB.w;
  vec3 base = mix(vec3(0.085, 0.08, 0.075), vec3(0.34, 0.31, 0.28), seed);
  if (kind < 0.5) {
    age = uNow - aC.w;
    p = aA.xyz + aB.xyz * age;
    size *= 0.55 + 0.9 * (1.0 - exp(-age / 4.0));
    heat = exp(-age / 3.2);
    float x = age / max(0.01, life);
    smoke = smoothstep(0.0, 0.6, age) * (1.0 - x) * (1.0 - x) * 0.85;
  } else if (kind < 1.5) {
    age = uNow - uImpact - aA.w;
    float grow = 1.0 - exp(-max(age, 0.0) / 2.0);
    float R = uR * grow;
    p = aA.xyz * R * aB.x;
    p.y *= 0.75;
    p.y += aB.y * uR * (1.0 - exp(-max(age, 0.0) / 35.0));
    p.xz *= 1.0 + aB.z * (1.0 - exp(-max(age, 0.0) / 30.0));
    size *= uR * (0.45 + 0.55 * grow) * (1.0 + age / 90.0);
    heat = exp(-age / (4.5 + 4.0 * seed));
    heat = max(heat, 0.4 * exp(-age / 45.0) * (1.0 - aB.x) * step(aB.y, 1.0));
    float x = age / max(0.01, life);
    smoke = smoothstep(0.0, 0.25, age) * (1.0 - smoothstep(0.7, 1.0, x)) * 0.92;
  } else if (kind < 2.5) {
    age = uNow - uImpact - aA.w;
    vec3 o = vec3(aB.x, 0.0, aB.y) * aB.z;
    p = o + aA.xyz * age + vec3(0.0, -0.5 * uG * age * age, 0.0);
    vel = aA.xyz + vec3(0.0, -uG * age, 0.0);
    if (p.y < -400.0) age = -1.0;
    heat = exp(-age / 24.0);
    smoke = 0.95;
    streak = 1.0;
  } else if (kind < 3.5) {
    age = uNow - uImpact - aA.w;
    float r = uD * 0.55 + uR * 3.2 * aA.z * (1.0 - exp(-max(age, 0.0) / 22.0));
    p = vec3(aA.x * r, 0.0, aA.y * r);
    size *= uD * (0.35 + age / 40.0);
    p.y = size * (0.3 + 0.25 * aB.x);
    heat = exp(-age / 3.0) * 0.6;
    float x = age / max(0.01, life);
    smoke = smoothstep(0.0, 0.6, age) * (1.0 - x) * 0.9;
    base = mix(vec3(0.24, 0.2, 0.16), vec3(0.5, 0.43, 0.36), seed);
  } else {
    age = uNow - aC.w;
    float x = clamp(age / max(0.01, life), 0.0, 1.0);
    p = aA.xyz + aB.xyz * age * (1.0 - 0.5 * x);
    vel = aB.xyz * (1.0 - x) + vec3(0.0, -40.0, 0.0);
    heat = exp(-age / 3.5);
    smoke = (1.0 - x) * 0.8;
    streak = 1.0;
  }
  if (age < 0.0 || age > life) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vA = 0.0;
    vK = 0.0;
    vCol = vec3(0.0);
    vUV = vec2(0.0);
    vStreak = 0.0;
    return;
  }
  vec3 wp = uAnchor + p;
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  vec2 q = position.xy;
  float dist = max(1.0, -mv.z);
  if (streak > 0.5) {
    // a ribbon from the tail (q.y = -1) to the head (q.y = 1), facing the camera, at least ~1.5 px wide
    vec4 tv = viewMatrix * vec4(wp - vel * 0.7, 1.0);
    vec2 d2 = mv.xy / max(1.0, -mv.z) - tv.xy / max(1.0, -tv.z);
    float l2 = length(d2);
    vec2 dir2 = l2 > 1e-7 ? d2 / l2 : vec2(0.0, 1.0);
    vec2 perp = vec2(-dir2.y, dir2.x);
    vec4 c = mix(tv, mv, q.y * 0.5 + 0.5);
    c.xy += perp * q.x * max(size, max(1.0, -c.z) * uPx * 1.5);
    mv = c;
  } else {
    mv.xy += q * max(size, dist * uPx * 2.0);
  }
  vec4 clip = projectionMatrix * mv;
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
  // smoke lit by the key light (soft wrap) and from below by the fireball
  vec3 nrm = normalize(p - vec3(0.0, uR * 0.3, 0.0) + vec3(0.0, 1.0, 0.0));
  float wrap = 0.45 + 0.55 * clamp(dot(nrm, uSun) * 0.5 + 0.5, 0.0, 1.0);
  float glow = uGlowK * exp(-length(p) / max(1.0, uR * 2.5));
  vec3 lit = base * (uSunCol * wrap + uAmb) + vec3(6.4, 2.2, 0.6) * glow * base;
  float a = smoke * (1.0 - 0.6 * heat);
  vec3 col = lit * a + heatCol(heat) * heat * (0.5 + 0.5 * smoke);
  float hz = clamp(dist / 90000.0, 0.0, 0.5);
  // straight colour + its coverage (smoke or heat): the fragment premultiplies AFTER the encode (FR-0021)
  vK = clamp(max(a, heat * (0.5 + 0.5 * smoke)), 0.001, 1.0);
  vCol = mix(col, uHazeCol * a, hz) / vK;
  vA = a;
  vUV = q;
  vStreak = streak;
}
`;

const FRAG = /* glsl */ `
varying vec2 vUV;
varying vec3 vCol;
varying float vA;
varying float vK;
varying float vStreak;
varying float vSeed;
float pH(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float pN(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(pH(i), pH(i + vec2(1.0, 0.0)), f.x), mix(pH(i + vec2(0.0, 1.0)), pH(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  float m;
  if (vStreak > 0.5) {
    float across = abs(vUV.x);
    float along = vUV.y * 0.5 + 0.5;
    m = (1.0 - across * across) * pow(along, 0.8) * (1.0 + 1.5 * smoothstep(0.85, 1.0, along));
  } else {
    float r = length(vUV);
    float n = pN(vUV * 2.3 + vSeed * 17.0) * 0.6 + pN(vUV * 5.1 + vSeed * 9.0) * 0.4;
    m = 1.0 - smoothstep(0.3 + 0.38 * n, 1.0, r);
  }
  if (m <= 0.002) discard;
  gl_FragColor = vec4(vCol, vA * m);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= vK * m; // premultiply LAST
}
`;

export const KIND = { trail: 0, fireball: 1, ejecta: 2, surge: 3, burst: 4 } as const;

export interface PuffCounts {
  trail: number;
  fireball: number;
  surge: number;
  ejecta: number;
  burst: number;
}

const rr = (a: number, b: number) => a + Math.random() * (b - a);
const _c = new THREE.Vector3();

export class Puffs {
  readonly mesh: THREE.Mesh;
  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly A: Float32Array;
  private readonly B: Float32Array;
  private readonly C: Float32Array;
  private readonly aA: THREE.InstancedBufferAttribute;
  private readonly aB: THREE.InstancedBufferAttribute;
  private readonly aC: THREE.InstancedBufferAttribute;
  private readonly attrs: THREE.InstancedBufferAttribute[];
  readonly U: Record<string, THREE.IUniform>;
  /** Region starts / sizes (max capacity; quality decides how many are filled). */
  readonly cap: PuffCounts;
  private readonly o: PuffCounts;
  private readonly total: number;
  private trailN = 0;
  private trailNext = 0;
  /** Instance range written since the last upload (lo > hi = nothing). */
  private lo = 0;
  private hi = -1;
  /** Seconds since the last seeding (the mesh hides once everything is dead). */
  liveUntil = -1;

  constructor(private readonly ctx: GameContext, cap: PuffCounts) {
    this.cap = { ...cap };
    this.o = { trail: 0, fireball: cap.trail, surge: cap.trail + cap.fireball, ejecta: cap.trail + cap.fireball + cap.surge, burst: cap.trail + cap.fireball + cap.surge + cap.ejecta };
    this.total = this.o.burst + cap.burst;
    const n = this.total;
    this.A = new Float32Array(n * 4);
    this.B = new Float32Array(n * 4);
    this.C = new Float32Array(n * 4);
    this.aA = new THREE.InstancedBufferAttribute(this.A, 4);
    this.aB = new THREE.InstancedBufferAttribute(this.B, 4);
    this.aC = new THREE.InstancedBufferAttribute(this.C, 4);
    this.attrs = [this.aA, this.aB, this.aC];
    for (const a of this.attrs) a.setUsage(THREE.DynamicDrawUsage);
    this.geo = new THREE.InstancedBufferGeometry();
    this.geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    this.geo.setIndex([0, 1, 2, 0, 2, 3]);
    this.geo.setAttribute('aA', this.aA);
    this.geo.setAttribute('aB', this.aB);
    this.geo.setAttribute('aC', this.aC);
    this.geo.instanceCount = n;
    this.U = {
      uAnchor: { value: new THREE.Vector3() },
      uNow: { value: 0 },
      uImpact: { value: 1e9 },
      uR: { value: 3900 },
      uD: { value: 3000 },
      uG: { value: 22 },
      uSun: GLOBAL_UNIFORMS.uSunDir,
      uSunCol: GLOBAL_UNIFORMS.uSunColor,
      uAmb: { value: new THREE.Color(0.25, 0.26, 0.3) },
      uHazeCol: GLOBAL_UNIFORMS.uFogColor,
      uGlowK: { value: 0 },
      uPx: { value: 0.001 },
    };
    this.mat = new THREE.ShaderMaterial({
      uniforms: this.U,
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
      side: THREE.DoubleSide,
      toneMapped: true,
      fog: false,
    });
    this.mat.name = 'moonfall.puffs';
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.name = 'moonfall.puffs';
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 3;
    this.mesh.userData.owner = 'moonfall';
    this.mesh.userData.noOriginShift = true; // uAnchor is rewritten from ABSOLUTE every frame
    this.clear();
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat, geometry: this.geo }]);
  }

  /** Every instance dead (life 0). */
  clear(): void {
    this.B.fill(0);
    this.C.fill(0);
    for (let i = 0; i < this.total; i++) this.B[i * 4 + 3] = -1;
    this.trailNext = 0;
    this.trailN = 0;
    this.liveUntil = -1;
    this.U.uImpact.value = 1e9;
    this.mark(0, this.total - 1);
  }

  private mark(a: number, b: number): void {
    if (a < this.lo || this.hi < this.lo) this.lo = a;
    if (b > this.hi) this.hi = b;
  }

  /** Trail ring size for this quality. */
  setTrailCount(n: number): void {
    this.trailN = Math.max(0, Math.min(this.cap.trail, n));
    if (this.trailNext >= this.trailN) this.trailNext = 0;
  }

  private write(i: number, a0: number, a1: number, a2: number, a3: number, b0: number, b1: number, b2: number, b3: number, kind: number, seed: number, size: number, birth: number): void {
    const k = i * 4;
    const A = this.A, B = this.B, C = this.C;
    A[k] = a0;
    A[k + 1] = a1;
    A[k + 2] = a2;
    A[k + 3] = a3;
    B[k] = b0;
    B[k + 1] = b1;
    B[k + 2] = b2;
    B[k + 3] = b3;
    C[k] = kind;
    C[k + 1] = seed;
    C[k + 2] = size;
    C[k + 3] = birth;
  }

  /** One trail puff (position relative to the impact point, m), drift m/s, life s, birth = the clock now. */
  emitTrail(x: number, y: number, z: number, size: number, life: number, birth: number, windX: number, windZ: number): void {
    if (this.trailN <= 0) return;
    const i = this.o.trail + this.trailNext;
    this.trailNext = (this.trailNext + 1) % this.trailN;
    this.write(i, x, y, z, 0, windX + rr(-6, 6), rr(2, 9), windZ + rr(-6, 6), life, KIND.trail, Math.random(), size, birth);
    this.mark(i, i);
    this.liveUntil = Math.max(this.liveUntil, birth + life);
  }

  /**
   * The impact: fireball (dome / column / cap), base surge, ejecta curtain, seeded once (analytic afterwards).
   * D = fragment diameter, R = fireball radius, impactAt = the clock at impact, counts per quality.
   */
  seedImpact(D: number, R: number, impactAt: number, n: PuffCounts, g: number): void {
    this.U.uImpact.value = impactAt;
    this.U.uR.value = R;
    this.U.uD.value = D;
    this.U.uG.value = g;
    let end = impactAt;
    // fireball: 55 % dome, 25 % column, 20 % mushroom cap
    const nf = Math.min(n.fireball, this.cap.fireball);
    for (let j = 0; j < this.cap.fireball; j++) {
      const i = this.o.fireball + j;
      if (j >= nf) {
        this.B[i * 4 + 3] = -1;
        continue;
      }
      const u = j / nf;
      const a = Math.random() * Math.PI * 2;
      let dx: number, dy: number, dz: number, rf: number, rise: number, spread: number, sk: number, delay: number, life: number;
      if (u < 0.55) {
        dy = rr(0.05, 1);
        const h = Math.sqrt(1 - dy * dy);
        dx = Math.cos(a) * h;
        dz = Math.sin(a) * h;
        rf = rr(0.5, 1);
        rise = rr(0.1, 0.6);
        spread = rr(0, 0.25);
        sk = rr(0.3, 0.48);
        delay = rr(0, 0.35);
        life = rr(80, 140);
      } else if (u < 0.8) {
        dx = Math.cos(a) * 0.15;
        dy = 1;
        dz = Math.sin(a) * 0.15;
        rf = rr(0.1, 0.45);
        rise = rr(1.1, 3.1);
        spread = 0;
        sk = rr(0.24, 0.36);
        delay = rr(0.4, 4);
        life = rr(120, 170);
      } else {
        dx = Math.cos(a);
        dy = 0.4;
        dz = Math.sin(a);
        rf = rr(0.4, 0.8);
        rise = rr(2.9, 3.5);
        spread = rr(0.6, 1.4);
        sk = rr(0.34, 0.5);
        delay = rr(2, 6);
        life = rr(120, 170);
      }
      const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
      this.write(i, dx / l, dy / l, dz / l, delay, rf, rise, spread, life, KIND.fireball, Math.random(), sk, 0);
      end = Math.max(end, impactAt + delay + life);
    }
    // base surge
    const ns = Math.min(n.surge, this.cap.surge);
    for (let j = 0; j < this.cap.surge; j++) {
      const i = this.o.surge + j;
      if (j >= ns) {
        this.B[i * 4 + 3] = -1;
        continue;
      }
      const a = (j / ns) * Math.PI * 2 + rr(-0.05, 0.05);
      const life = rr(35, 65);
      const delay = rr(0.3, 2.2);
      this.write(i, Math.cos(a), Math.sin(a), rr(0.45, 1), delay, Math.random(), 0, 0, life, KIND.surge, Math.random(), rr(0.6, 1.05), 0);
      end = Math.max(end, impactAt + delay + life);
    }
    // ejecta curtain: rim launches, 35–65°, apex up to ~20 km
    const ne = Math.min(n.ejecta, this.cap.ejecta);
    const sizeK = Math.max(0.4, D / 3000);
    for (let j = 0; j < this.cap.ejecta; j++) {
      const i = this.o.ejecta + j;
      if (j >= ne) {
        this.B[i * 4 + 3] = -1;
        continue;
      }
      const az = Math.random() * Math.PI * 2;
      const el = rr(35, 66) * (Math.PI / 180);
      const v = rr(260, 1060) * Math.sqrt(sizeK);
      const vy = Math.sin(el) * v;
      const vh = Math.cos(el) * v;
      const t0 = rr(0, 3.2);
      const life = Math.min(220, (vy + Math.sqrt(vy * vy + 800 * g)) / g);
      this.write(i, Math.cos(az) * vh, vy, Math.sin(az) * vh, t0, Math.cos(az), Math.sin(az), D * rr(0.45, 0.7), life, KIND.ejecta, Math.random(), rr(50, 200) * sizeK, 0);
      end = Math.max(end, impactAt + t0 + life);
    }
    this.liveUntil = Math.max(this.liveUntil, end);
    this.mark(this.o.fireball, this.o.burst - 1);
  }

  /** A cancelled fragment breaks up at `rel` (relative to the impact point) moving at `vel` (m/s). */
  seedBurst(rel: THREE.Vector3, vel: THREE.Vector3, D: number, now: number, n: number): void {
    const nb = Math.min(n, this.cap.burst);
    const sizeK = Math.max(0.4, D / 3000);
    for (let j = 0; j < this.cap.burst; j++) {
      const i = this.o.burst + j;
      if (j >= nb) {
        this.B[i * 4 + 3] = -1;
        continue;
      }
      _c.set(rr(-1, 1), rr(-1, 1), rr(-1, 1));
      if (_c.lengthSq() < 1e-4) _c.set(0, 1, 0);
      _c.normalize().multiplyScalar(rr(150, 900) * sizeK);
      const life = rr(5, 13);
      const t0 = now + rr(0, 0.35);
      this.write(i, rel.x, rel.y, rel.z, 0, vel.x * 0.75 + _c.x, vel.y * 0.75 + _c.y, vel.z * 0.75 + _c.z, life, KIND.burst, Math.random(), rr(40, 160) * sizeK, t0);
      this.liveUntil = Math.max(this.liveUntil, t0 + life);
    }
    // a few big slow smoke puffs where it broke (trail kind: drift + fade)
    for (let j = 0; j < 14 && this.trailN > 0; j++) {
      this.emitTrail(rel.x + rr(-0.4, 0.4) * D, rel.y + rr(-0.4, 0.4) * D, rel.z + rr(-0.4, 0.4) * D, D * rr(0.6, 1.1), rr(10, 18), now, vel.x * 0.05, vel.z * 0.05);
    }
    this.mark(this.o.burst, this.total - 1);
  }

  /** Per frame: the anchor (LOCAL), the clock, pixel size, the glow under the cloud; uploads what changed. */
  update(anchor: THREE.Vector3, now: number, glowK: number, amb: THREE.Color): void {
    const show = now <= this.liveUntil;
    this.mesh.visible = show;
    if (!show) return;
    const U = this.U;
    (U.uAnchor.value as THREE.Vector3).copy(anchor);
    U.uNow.value = now;
    U.uGlowK.value = glowK;
    (U.uAmb.value as THREE.Color).copy(amb);
    const cam = this.ctx.engine.camera as THREE.PerspectiveCamera;
    const h = Math.max(1, this.ctx.engine.renderer.domElement.height || 720);
    U.uPx.value = (2 * Math.tan(((cam.fov || 60) * Math.PI) / 360)) / h;
    if (this.hi >= this.lo) {
      const start = this.lo * 4, count = (this.hi - this.lo + 1) * 4;
      this.lo = 0;
      this.hi = -1;
      for (const a of this.attrs) {
        setUpdateRange(a, count, start);
        a.needsUpdate = true;
      }
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
