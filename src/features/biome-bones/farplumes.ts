import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { BC } from './config';

/**
 * B17-b · F10-style far plume sprites for the ash plumes: the near view is the WonderDust puffs (plumes.ts); from
 * 300 m out a stack of soft camera-facing ash sprites per plume takes over (cross-fade 150–420 m), so a plume stays on
 * the horizon for minutes and is readable from 10+ km (W04 squash, thinner haze). It climbs over ~30 s, leans down the
 * dune wind, spreads at the top, holds `plumeLife` s, fades over a minute. ONE instanced draw (≤ 8 plumes × 8 sprites),
 * ABSOLUTE positions (rewritten as LOCAL every frame: origin-shift free), no per-frame allocation.
 * TODO(F10): when `ctx.fx.plume` exists every plume goes to F10 (kind 'dust') and nothing is drawn here.
 */

type PlumeFx = { plume?(o: { position: THREE.Vector3; kind: string; height?: number; width?: number; life?: number }): number };

const MAXP = 8;
const PER = 8;
const CAP = MAXP * PER;

interface FarPlume {
  ax: number;
  ay: number;
  az: number;
  H: number;
  born: number;
  life: number;
  seed: number;
  lx: number;
  lz: number;
}

const VERT = /* glsl */ `
attribute vec4 aS;
attribute vec4 aT;
uniform float uTime;
uniform vec3 uSunDir;
uniform vec3 uTSquash;
uniform vec4 uTHaze;
varying vec2 vUv;
varying float vA;
varying float vD;
varying float vY;
varying float vSeed;
varying vec3 vW;
varying vec3 vSunV;
void main() {
  vec4 mv = viewMatrix * vec4(aS.xyz, 1.0);
  float d = length(mv.xyz);
  vD = d;
  float ang = aT.y * 6.2831 + uTime * 0.012 * (fract(aT.y * 7.0) - 0.5);
  float c = cos(ang), s = sin(ang);
  vec2 q = vec2(c * position.x - s * position.y, s * position.x + c * position.y);
  vUv = position.xy;
  mv.xy += q * aS.w;
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    mv.xyz *= d2 / d;
  }
  vW = aS.xyz + vec3(0.0, position.y * aS.w, 0.0);
  vSunV = normalize((viewMatrix * vec4(uSunDir, 0.0)).xyz);
  gl_Position = projectionMatrix * mv;
  vA = aT.x;
  vY = aT.w;
  vSeed = aT.y;
}
`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform float uFogFar;
${HAZE_AMOUNT_PARS}
varying vec2 vUv;
varying float vA;
varying float vD;
varying float vY;
varying float vSeed;
varying vec3 vW;
varying vec3 vSunV;
float fpHash(vec2 p) {
  p = fract(p * vec2(0.1031, 0.1030));
  p += dot(p, p.yx + 33.33);
  return fract((p.x + p.y) * p.x);
}
float fpNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(fpHash(i), fpHash(i + vec2(1.0, 0.0)), f.x), mix(fpHash(i + vec2(0.0, 1.0)), fpHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  float r = length(vUv);
  float n = 0.6 * fpNoise(vUv * 2.3 + vSeed * 17.0 + vec2(0.0, -uTime * 0.02)) + 0.4 * fpNoise(vUv * 5.1 - vSeed * 9.0);
  float a = vA * (1.0 - smoothstep(0.35 + 0.35 * n, 1.0, r));
  // the WonderDust puffs own the close view
  a *= smoothstep(150.0, 420.0, vD);
  if (a < 0.004) discard;
  vec3 N = normalize(vec3(vUv * 0.9, sqrt(max(0.05, 1.0 - r * r))));
  float lit = clamp(0.5 + 0.5 * dot(N, vSunV), 0.0, 1.0);
  // ash: grey with an orange-lit side, lavender shade, a sooty base; night dark blue-grey
  vec3 col = mix(vec3(0.33, 0.31, 0.36), vec3(0.70, 0.62, 0.55) * uSunColor, lit);
  col *= mix(0.62, 1.0, smoothstep(0.0, 0.5, vY)) * (0.84 + 0.24 * n);
  col = mix(col, vec3(0.08, 0.08, 0.11), uNight * 0.88);
  float hz = hazeAmount(vD * 0.5, cameraPosition.y, vW.y, uFogFar);
  col = mix(col, uFogColor, hz * 0.85);
  a *= 1.0 - 0.45 * hz;
  gl_FragColor = vec4(col, min(a, 0.9));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class FarPlumes {
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.InstancedBufferGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private aS: THREE.InstancedBufferAttribute | null = null;
  private aT: THREE.InstancedBufferAttribute | null = null;
  private readonly list: FarPlume[] = [];
  private clock = 0;
  private readonly tmp = new THREE.Vector3();
  readonly stats = { own: 0, f10: 0 };

  constructor(private ctx: GameContext) {}

  init(): void {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    this.aS = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aT = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aS', this.aS);
    g.setAttribute('aT', this.aT);
    g.instanceCount = 0;
    this.geo = g;
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'bones.farplumes',
      uniforms: {
        uTime: G.uTime, uNight: G.uNight, uSunDir: G.uSunDir, uSunColor: G.uSunColor, uFogColor: G.uFogColor, uFogFar: G.uFogFar,
        uTSquash: HORIZON_UNIFORMS.uTSquash, uTHaze: HORIZON_UNIFORMS.uTHaze, uHHaze: HORIZON_UNIFORMS.uHHaze,
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
    });
    const m = new THREE.Mesh(g, this.mat);
    m.name = 'bones.farplumes';
    m.frustumCulled = false;
    m.renderOrder = 2;
    m.visible = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'bones';
    m.userData.warmup = true;
    this.ctx.engine.scene.add(m);
    this.mesh = m;
  }

  /** A plume rose at ABSOLUTE (ax, ay, az), H m high. */
  add(ax: number, ay: number, az: number, H: number): void {
    const f10 = (this.ctx.fx as unknown as PlumeFx).plume;
    if (typeof f10 === 'function') {
      const o = this.ctx.origin.offset;
      try {
        f10.call(this.ctx.fx, { position: this.tmp.set(ax - o.x, ay, az - o.z), kind: 'dust', height: H, width: H * 0.9, life: BC.plumeLife + 60 });
        this.stats.f10++;
        return;
      } catch {
        /* F10 changed its mind: ours */
      }
    }
    // merge with a plume within 150 m (the bigger one grows)
    for (const p of this.list) {
      if ((p.ax - ax) ** 2 + (p.az - az) ** 2 < 150 * 150) {
        p.H = Math.max(p.H, H) * 1.08;
        p.born = Math.min(p.born, this.clock - 10);
        p.life = Math.max(p.life, this.clock - p.born + BC.plumeLife);
        return;
      }
    }
    const cap = this.ctx.quality.level === 'low' ? 3 : MAXP;
    if (this.list.length >= cap) {
      let k = 0;
      for (let i = 1; i < this.list.length; i++) if (this.list[i].born < this.list[k].born) k = i;
      this.list[k] = this.list[this.list.length - 1];
      this.list.pop();
    }
    this.list.push({ ax, ay, az, H, born: this.clock, life: BC.plumeLife, seed: Math.random(), lx: 0, lz: 0 });
    this.stats.own = this.list.length;
  }

  clear(): void {
    this.list.length = 0;
    this.stats.own = 0;
  }

  /** Per frame (game time: slow-mo slows the climb too). `wx / wz` = the drift wind (m/s). */
  update(dt: number, wx: number, wz: number): void {
    const m = this.mesh;
    if (!m || !this.aS || !this.aT || !this.geo) return;
    this.clock += dt;
    const S = this.aS.array as Float32Array;
    const T = this.aT.array as Float32Array;
    const o = this.ctx.origin.offset;
    const kLean = 1 - Math.exp(-dt * 0.2);
    for (let i = this.list.length - 1; i >= 0; i--) {
      const p = this.list[i];
      if (this.clock - p.born > p.life + 60) {
        this.list[i] = this.list[this.list.length - 1];
        this.list.pop();
      }
    }
    let n = 0;
    for (const p of this.list) {
      const age = this.clock - p.born;
      const fadeIn = Math.min(1, age / 8);
      const fadeOut = Math.max(0, Math.min(1, 1 - (age - p.life) / 60));
      const grow = Math.sqrt(Math.min(1, age / 30));
      const H = p.H * (0.2 + 0.8 * grow);
      // lean: the top drifts downwind (≈ wind × H × 0.6 / 10, F10's rule), smoothed
      const tx = Math.max(-0.7, Math.min(0.7, wx * 0.06)) * H;
      const tz = Math.max(-0.7, Math.min(0.7, wz * 0.06)) * H;
      p.lx += (tx - p.lx) * kLean;
      p.lz += (tz - p.lz) * kLean;
      const alpha = 0.62 * fadeIn * fadeOut;
      for (let k = 0; k < PER; k++) {
        const f = (k + 0.5) / PER;
        const lean = Math.pow(f, 1.5);
        const j = n * 4;
        S[j] = p.ax - o.x + p.lx * lean;
        S[j + 1] = p.ay + H * f;
        S[j + 2] = p.az - o.z + p.lz * lean;
        // fat base, a narrower waist, a spreading anvil
        S[j + 3] = H * (0.16 + 0.1 * f + 0.32 * f * f * f) * (0.9 + 0.2 * ((p.seed * 13.7 + k * 0.37) % 1));
        T[j] = alpha * (1 - 0.25 * f);
        T[j + 1] = (p.seed * 7.31 + k * 0.618) % 1;
        T[j + 2] = 0;
        T[j + 3] = f;
        n++;
      }
    }
    this.geo.instanceCount = n;
    m.visible = n > 0;
    if (n > 0) {
      this.aS.needsUpdate = true;
      this.aT.needsUpdate = true;
    }
  }

  dispose(): void {
    if (this.mesh) this.mesh.removeFromParent();
    this.geo?.dispose();
    // the material stays alive (warm program): no dispose while another owner could reuse it — it is ours alone
    this.mat?.dispose();
    this.mesh = null;
  }
}
