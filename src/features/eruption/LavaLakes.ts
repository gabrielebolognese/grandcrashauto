import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import type { AshPuffs } from './AshPuffs';
import type { VolcanoRec } from './types';
import { groundAbs } from './volcanoes';
import { warmRegionJob } from '../structures/warmRegion';

/**
 * E02 · lava lakes in the craters of E01's raised cones and O02 islands (TODO(B09): B09 draws its own lakes and owns
 * `lavaSurfaceAt`; its records are skipped here). One instanced draw for every lake near the camera: a flat disc at
 * the record's lavaY whose part outside the lake hides under the crater walls. The shader: black crust plates
 * drifting outward from the upwelling centre, glowing cracks between them, the crust tearing bright along the shore,
 * and impact rings (a plane hitting the lake) racing out from the splash. Patterns are relative to the lake centre
 * (no floating-origin jumps); the terrain's far squash + haze keep it in order with the far terrain. A soft additive
 * halo over each lake (the shared AshPuffs draw) makes the crater a beacon at night.
 */

const CAP = 6;

/** One crater lake. ABSOLUTE centre; y = lava surface; r = lake radius measured from the live terrain. */
export interface Lake {
  rec: VolcanoRec;
  id: string;
  ax: number;
  az: number;
  y: number;
  r: number;
  seed: number;
  /** The record values it was measured against (re-measured when a caldera / heal changes them). */
  mY: number;
  mR: number;
  measured: boolean;
  /** Extra glow (a splash): decays. */
  flare: number;
}

const VS = /* glsl */ `
attribute vec4 aLake; // x heat, y seed, z drawn radius (m), w lake radius (m)
varying vec2 vC;
varying vec4 vLake;
varying float vDist;
varying float vY;
${FAR_SQUASH_PARS}
void main() {
  mat4 im = mat4(1.0);
  #ifdef USE_INSTANCING
    im = instanceMatrix;
  #endif
  vec4 wp = modelMatrix * im * vec4(position, 1.0);
  vC = position.xz * aLake.z;
  vLake = aLake;
  vec4 mv = viewMatrix * wp;
  vDist = length(mv.xyz);
  vY = wp.y;
  gl_Position = projectionMatrix * farSquash(mv);
}`;

const FS = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec3 uFogColor;
uniform float uFogFar;
uniform vec4 uHitA[2]; // x, z from the lake centre (m), t0 (uTime), strength
uniform vec4 uHitB[2]; // x = seed of the lake that was hit
varying vec2 vC;
varying vec4 vLake;
varying float vDist;
varying float vY;
${HAZE_AMOUNT_PARS}
vec2 lh2(vec2 p) {
  p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
  return fract(sin(p) * 43758.5453);
}
float lnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = lh2(i).x;
  float b = lh2(i + vec2(1.0, 0.0)).x;
  float c = lh2(i + vec2(0.0, 1.0)).x;
  float d = lh2(i + vec2(1.0, 1.0)).x;
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
// crust plates: gap between the two nearest cell centres (0 on a crack)
float plates(vec2 x, float t) {
  vec2 n = floor(x);
  vec2 f = fract(x);
  float d1 = 8.0;
  float d2 = 8.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 g = vec2(float(i), float(j));
      vec2 o = lh2(n + g);
      o = 0.5 + 0.38 * sin(t * 0.35 + 6.2831 * o);
      float d = length(g + o - f);
      if (d < d1) {
        d2 = d1;
        d1 = d;
      } else if (d < d2) {
        d2 = d;
      }
    }
  }
  return d2 - d1;
}
void main() {
  float heat = vLake.x;
  float t = uTime;
  float r = length(vC);
  vec2 p = vC + vLake.y * 173.0;
  // convection: the crust drifts out from the upwelling centre and wrinkles as it goes
  vec2 drift = vC / max(r, 1.0) * (t * 0.6);
  vec2 q = (p - drift) * 0.055;
  q += vec2(lnoise(p * 0.02 + t * 0.03), lnoise(p * 0.02 - t * 0.027)) * 1.4;
  float e = plates(q, t);
  float crack = 1.0 - smoothstep(0.015, 0.09 + 0.08 * heat, e);
  float fine = lnoise(p * 0.35 + vec2(t * 0.12, -t * 0.09));
  float R = max(vLake.w, 1.0);
  // the crust tears bright against the crater wall; the centre wells up
  float shore = smoothstep(R * 0.8, R * 0.98, r) * (1.0 - smoothstep(R * 1.02, R * 1.15, r));
  float well = 1.0 - smoothstep(0.0, R * 0.35, r);
  float pulse = 0.85 + 0.15 * sin(t * 1.3 + fine * 6.0);
  float g = crack * (0.9 + 0.7 * heat) + shore * (0.8 + heat) + well * heat * 0.8 * fine;
  // impact rings racing out from a splash
  for (int i = 0; i < 2; i++) {
    vec4 h = uHitA[i];
    if (h.w <= 0.0 || abs(uHitB[i].x - vLake.y) > 0.001) continue;
    float age = t - h.z;
    if (age < 0.0 || age > 14.0) continue;
    float d = length(vC - h.xy);
    float x = (d - age * 26.0) / (5.0 + age * 3.0);
    float ring = exp(-x * x) * exp(-age * 0.3);
    float core = exp(-d / (14.0 + age * 6.0)) * exp(-age * 0.45);
    g += (ring * 2.2 + core * 3.2) * h.w;
  }
  g *= pulse;
  vec3 hotC = mix(vec3(1.0, 0.22, 0.03), vec3(1.0, 0.62, 0.18), clamp(g * 0.55, 0.0, 1.0));
  vec3 crust = mix(vec3(0.045, 0.03, 0.028), vec3(0.11, 0.06, 0.04), fine) * (1.0 - 0.6 * uNight);
  vec3 glow = hotC * g * (1.7 + 1.1 * heat);
  float hz = hazeAmount(vDist, cameraPosition.y, vY, uFogFar);
  vec3 col = mix(crust, uFogColor, hz) + glow * (1.0 - 0.7 * hz);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();

/** Glow by the volcano's state (0..1+). */
const HEAT: Record<string, number> = { dormant: 0.3, rumbling: 0.65, erupting: 1, blown: 0.55 };

export class LavaLakes {
  readonly lakes: Lake[] = [];
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly mesh: THREE.InstancedMesh;
  private readonly aLake: THREE.InstancedBufferAttribute;
  private readonly hitA: THREE.Vector4[] = [new THREE.Vector4(), new THREE.Vector4()];
  private readonly hitB: THREE.Vector4[] = [new THREE.Vector4(), new THREE.Vector4()];
  private hitSlot = 0;
  private seq = 0;

  constructor(private readonly ctx: GameContext, private readonly puffs: AshPuffs) {
    const g = new THREE.CircleGeometry(1, 56);
    g.rotateX(-Math.PI / 2);
    this.geo = g;
    this.aLake = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aLake', this.aLake);
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'eruption.lavaLake',
      vertexShader: VS,
      fragmentShader: FS,
      uniforms: {
        uTime: G.uTime,
        uNight: G.uNight,
        uFogColor: G.uFogColor,
        uFogFar: G.uFogFar,
        uTSquash: HORIZON_UNIFORMS.uTSquash,
        uTHaze: HORIZON_UNIFORMS.uTHaze,
        uHHaze: HORIZON_UNIFORMS.uHHaze,
        uHitA: { value: this.hitA },
        uHitB: { value: this.hitB },
      },
    });
    const m = (this.mesh = new THREE.InstancedMesh(g, this.mat, CAP));
    m.name = 'eruption.lavaLakes';
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.frustumCulled = false;
    m.count = 0;
    m.visible = false;
    m.userData.noOriginShift = true;
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat, instanced: true, geometry: this.geo }]);
  }

  /** Lakes of these volcanoes (nearest first; B09 records skipped: B09 has its own). Cheap: re-measures lazily. */
  sync(recs: readonly VolcanoRec[]): void {
    const L = this.lakes;
    let n = 0;
    for (const rec of recs) {
      if (n >= CAP) break;
      if (rec.source === 'b09' || (!rec.local && rec.source !== 'o02')) continue;
      let lake = L.find((l) => l.id === rec.id) ?? null;
      if (!lake) {
        lake = { rec, id: rec.id, ax: rec.ax, az: rec.az, y: rec.lavaY, r: rec.craterR * 0.6, seed: ((++this.seq * 0.6180339) % 1) * 0.98 + 0.01, mY: NaN, mR: NaN, measured: false, flare: 0 };
      }
      lake.rec = rec;
      lake.ax = rec.ax;
      lake.az = rec.az;
      lake.y = rec.lavaY;
      if (lake.mY !== rec.lavaY || lake.mR !== rec.craterR) lake.measured = false;
      // keep the order: nearest first
      const at = L.indexOf(lake);
      if (at >= 0) L.splice(at, 1);
      L.splice(n, 0, lake);
      n++;
    }
    L.length = Math.min(L.length, n);
  }

  /** Lake radius from the live terrain: where the crater wall rises out of the lava (6 azimuths, bisection). */
  /** Lake id → 1 warming its region, 2 warmed (the bisection's probes are cached). */
  private warmed = new Map<string, number>();

  private warmLake(l: Lake): void {
    if (this.warmed.has(l.id)) return;
    if (this.warmed.size > 256) this.warmed.clear();
    this.warmed.set(l.id, 1);
    const R = l.rec.craterR * 1.3 + 50;
    const job = warmRegionJob(l.ax - R, l.az - R, l.ax + R, l.az + R);
    const id = l.id;
    this.ctx.tasks.enqueue('eruption', () => {
      const t0 = performance.now();
      try {
        for (;;) {
          if (job.next().done) {
            this.warmed.set(id, 2);
            return true;
          }
          if (performance.now() - t0 > 1.5) return false;
        }
      } catch {
        this.warmed.set(id, 2); // measure with the sync probes
        return true;
      }
    }, -1);
  }

  private measure(l: Lake): void {
    const ctx = this.ctx;
    const rMax = l.rec.craterR * 1.3;
    let sum = 0;
    const N = 6;
    for (let k = 0; k < N; k++) {
      const a = (k / N) * Math.PI * 2 + 0.3;
      const sx = Math.sin(a), sz = Math.cos(a);
      if (groundAbs(ctx, l.ax + sx * rMax, l.az + sz * rMax) < l.y) {
        sum += rMax;
        continue;
      }
      let lo = 0, hi = rMax;
      for (let i = 0; i < 9; i++) {
        const mid = (lo + hi) * 0.5;
        if (groundAbs(ctx, l.ax + sx * mid, l.az + sz * mid) < l.y) lo = mid;
        else hi = mid;
      }
      sum += (lo + hi) * 0.5;
    }
    l.r = Math.max(20, sum / N);
    l.mY = l.rec.lavaY;
    l.mR = l.rec.craterR;
    l.measured = true;
  }

  /** The lake under an ABSOLUTE point (inside its radius × k), or null. */
  at(ax: number, az: number, k = 1): Lake | null {
    for (const l of this.lakes) {
      const dx = ax - l.ax, dz = az - l.az;
      if (dx * dx + dz * dz < l.r * l.r * k * k) return l;
    }
    return null;
  }

  byId(id: string): Lake | null {
    for (const l of this.lakes) if (l.id === id) return l;
    return null;
  }

  /** A splash: a glowing ring races out over the lake (ABSOLUTE point), and the lake flares. */
  hit(l: Lake, ax: number, az: number, strength: number): void {
    const i = this.hitSlot;
    this.hitSlot = (i + 1) % 2;
    this.hitA[i].set(ax - l.ax, az - l.az, GLOBAL_UNIFORMS.uTime.value, Math.max(0.2, Math.min(2.5, strength)));
    this.hitB[i].set(l.seed, 0, 0, 0);
    l.flare = Math.max(l.flare, Math.min(1.5, strength));
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const A = this.aLake.array as Float32Array;
    let measuredOne = false;
    let n = 0;
    for (const l of this.lakes) {
      if (!l.measured) {
        if (measuredOne) continue; // one bisection pass per frame (≈ 60 height probes)
        // ASK-T1-mxr5wql0: a far crater's probes read cold highway corridors: warm its region in ctx.tasks slices first
        if (this.warmed.get(l.id) !== 2) {
          this.warmLake(l);
          continue;
        }
        this.measure(l);
        measuredOne = true;
      }
      const lx = l.ax - off.x, lz = l.az - off.z;
      l.flare = Math.max(0, l.flare - dt * 0.15);
      const heat = (HEAT[l.rec.state] ?? 0.3) + l.flare;
      const drawR = l.r * 1.18;
      _p.set(lx, l.y, lz);
      _s.set(drawR, 1, drawR);
      _m.compose(_p, _q, _s);
      this.mesh.setMatrixAt(n, _m);
      const o = n * 4;
      A[o] = heat;
      A[o + 1] = l.seed;
      A[o + 2] = drawR;
      A[o + 3] = l.r;
      n++;
      // the halo: hot air glowing over the lake (a beacon at night); erupting volcanoes glow on their own
      const dx = cam.x - lx, dz = cam.z - lz;
      if (l.rec.state !== 'erupting' && dx * dx + dz * dz < 9000 * 9000) this.puffs.glow(lx, l.y + 20, lz, l.r * 1.5, 0.45 + 0.8 * Math.min(1.5, heat - 0.3), 0.55);
    }
    this.mesh.count = n;
    this.mesh.visible = n > 0;
    if (n) {
      this.mesh.instanceMatrix.needsUpdate = true;
      this.aLake.needsUpdate = true;
    }
  }

  clear(): void {
    this.lakes.length = 0;
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
