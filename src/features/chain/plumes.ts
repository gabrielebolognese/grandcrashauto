import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { CHAIN } from './config';
import type { ChainSiteKind } from './gen';
import { GLOW_FIRE, type ChainGlows } from './glows';

/**
 * S07-b · The smoke column over a burning chain site, seen from 10+ km: it climbs over the first ~40 s, leans
 * downwind (`uWind`), billows, spreads into an anvil at the top, glows orange at its base at night (plus a fire glow
 * point under it), holds for minutes after the last blast (refinery 6 min) and fades over a minute. It survives the
 * site unloading (keyed by site, ABSOLUTE): fly away and it stays in your mirror. Near the camera its fragments fade
 * (150–450 m) so the real particle smoke owns the close view. ONE instanced draw (≤ 8 columns), W04 squash + a
 * thinner haze so it reads through the air.
 * TODO(F10): F10 owns far plumes (`fx.plume`). When it exists the chain hands every column to it and draws none.
 */

type PlumeFx = { plume?(o: { position: THREE.Vector3; kind: string; height?: number; width?: number; life?: number }): number };

const CAP = 8;

/** Column per site kind: height, base radius, top radius (m). F10's table: a refinery chain ≈ 1.2 km. */
const SHAPE: Record<ChainSiteKind, [number, number, number]> = {
  refinery: [1200, 95, 400],
  depot: [950, 75, 330],
  power: [720, 60, 270],
  fireworks: [620, 48, 250],
  gas: [340, 14, 120],
  custom: [420, 24, 160],
};

interface Plume {
  key: string;
  kind: ChainSiteKind;
  ax: number;
  ay: number;
  az: number;
  H: number;
  rb: number;
  rt: number;
  seed: number;
  born: number;
  last: number;
  hold: number;
  /** Fast fade (restored site): clock it started, else −1. */
  kill: number;
  lx: number;
  lz: number;
  glow: number;
  alpha: number;
}

const VERT = /* glsl */ `
attribute vec3 aPP;
attribute vec4 aPA;
attribute vec4 aPB;
uniform float uTime;
uniform vec3 uTSquash;
uniform vec4 uTHaze;
varying vec3 vW;
varying vec3 vN;
varying vec3 vRing;
varying float vA;
varying float vD;
varying float vFire;
varying float vSeed;
void main() {
  float y = position.y;
  vec2 rc = normalize(position.xz + vec2(1e-5));
  float ang = atan(rc.y, rc.x);
  float seed = aPB.z;
  float t = uTime;
  float spread = smoothstep(0.7, 1.0, y);
  float r = mix(aPA.y, aPA.z, pow(y, 0.62)) * (1.0 + 0.5 * spread * spread);
  // billows rolling up the column + lobes around it (integer multiples of the angle: no seam)
  float b = 0.13 * sin(y * 7.0 - t * 0.18 + seed * 5.0 + 1.7 * sin(ang * 3.0 + seed * 2.0))
          + 0.07 * sin(y * 19.0 - t * 0.4 + ang * 2.0 + seed)
          + 0.05 * sin(ang * 5.0 + y * 4.0 + seed * 3.0);
  r *= 1.0 + b;
  vec3 p = aPP + vec3(rc.x * r, y * aPA.x, rc.y * r);
  p.xz += aPB.xy * pow(y, 1.5);
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vW = wp.xyz;
  vN = normalize(vec3(rc.x, 0.2 + 0.7 * spread, rc.y));
  vRing = vec3(rc * 2.0, y);
  vec4 mv = viewMatrix * wp;
  float d = length(mv.xyz);
  vD = d;
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    mv.xyz *= d2 / d;
  }
  gl_Position = projectionMatrix * mv;
  vA = aPA.w;
  vFire = aPB.w;
  vSeed = seed;
}
`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform float uFogFar;
${HAZE_AMOUNT_PARS}
varying vec3 vW;
varying vec3 vN;
varying vec3 vRing;
varying float vA;
varying float vD;
varying float vFire;
varying float vSeed;
float pHash(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}
float pNoise(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(pHash(i), pHash(i + vec3(1, 0, 0)), f.x), mix(pHash(i + vec3(0, 1, 0)), pHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(pHash(i + vec3(0, 0, 1)), pHash(i + vec3(1, 0, 1)), f.x), mix(pHash(i + vec3(0, 1, 1)), pHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
void main() {
  float y = vRing.z;
  vec3 V = normalize(vW - cameraPosition);
  vec3 N = normalize(vN);
  // a cylinder seen edge-on thins out: reads as a round volume
  float a = vA * smoothstep(0.03, 0.6, abs(dot(N, V)));
  // wisps drifting up (3D noise on the ring: no seam)
  float n = 0.62 * pNoise(vec3(vRing.xy * 1.3 + vSeed * 7.0, y * 9.0 - uTime * 0.035))
          + 0.38 * pNoise(vec3(vRing.xy * 3.1 - vSeed, y * 23.0 - uTime * 0.06));
  a *= 0.5 + 0.65 * n;
  a *= 1.0 - smoothstep(0.76 + 0.14 * n, 1.0, y);
  a *= smoothstep(0.0, 0.035, y);
  // no wall in the lens: the real particle smoke owns the close view
  a *= smoothstep(150.0, 450.0, vD);
  if (a < 0.004) discard;
  // sun side warm, shade lavender, a sooty base; night: dark blue-grey
  float lit = clamp(0.5 + 0.5 * dot(N, uSunDir), 0.0, 1.0);
  vec3 col = mix(vec3(0.34, 0.32, 0.41), vec3(0.72, 0.65, 0.58) * uSunColor, lit);
  col *= mix(0.6, 1.0, smoothstep(0.0, 0.45, y)) * (0.86 + 0.22 * n);
  col = mix(col, vec3(0.07, 0.08, 0.12), uNight * 0.9);
  // the fires under it light its base
  float fire = vFire * (1.0 - smoothstep(0.0, 0.22, y)) * (0.85 + 0.15 * sin(uTime * 6.0 + vSeed * 11.0 + vRing.x * 3.0));
  col += vec3(1.0, 0.42, 0.12) * fire * mix(0.35, 1.8, uNight);
  // aerial perspective, thinner than the ground's (columns read from 10+ km)
  float hz = hazeAmount(vD * 0.5, cameraPosition.y, vW.y, uFogFar);
  col = mix(col, uFogColor, hz * 0.85);
  a *= 1.0 - 0.45 * hz;
  gl_FragColor = vec4(col, min(a, 0.95));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class ChainPlumes {
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.InstancedBufferGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private aP: THREE.InstancedBufferAttribute | null = null;
  private aA: THREE.InstancedBufferAttribute | null = null;
  private aB: THREE.InstancedBufferAttribute | null = null;
  private readonly list: Plume[] = [];
  /** F10 plumes handed out (key → clock), so a running chain asks once. */
  private readonly f10 = new Map<string, number>();
  private hidden = false;
  readonly stats = { own: 0, f10: 0 };
  private readonly tmp = new THREE.Vector3();

  constructor(private ctx: GameContext, private glows: ChainGlows) {}

  init(): void {
    const cyl = new THREE.CylinderGeometry(1, 1, 1, 18, 16, true).translate(0, 0.5, 0);
    const g = new THREE.InstancedBufferGeometry();
    g.setIndex(cyl.getIndex());
    g.setAttribute('position', cyl.getAttribute('position'));
    this.aP = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.aA = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aB = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aPP', this.aP);
    g.setAttribute('aPA', this.aA);
    g.setAttribute('aPB', this.aB);
    g.instanceCount = 0;
    this.geo = g;
    const G = GLOBAL_UNIFORMS;
    const mat = new THREE.ShaderMaterial({
      name: 'chain-plumes',
      uniforms: {
        uTime: G.uTime, uNight: G.uNight, uSunDir: G.uSunDir, uSunColor: G.uSunColor, uFogColor: G.uFogColor, uFogFar: G.uFogFar,
        uTSquash: HORIZON_UNIFORMS.uTSquash, uTHaze: HORIZON_UNIFORMS.uTHaze, uHHaze: HORIZON_UNIFORMS.uHHaze,
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
    });
    this.mat = mat;
    const m = new THREE.Mesh(g, mat);
    m.name = 'chain-plumes';
    m.frustumCulled = false;
    m.renderOrder = 2;
    m.visible = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'chain';
    m.userData.warmup = true;
    this.ctx.engine.scene.add(m);
    this.mesh = m;
  }

  private plumeFx(): PlumeFx['plume'] | null {
    const f = (this.ctx.fx as unknown as PlumeFx).plume;
    return typeof f === 'function' ? f : null;
  }

  /**
   * A site starts burning (ABSOLUTE base at the site's aim point on its floor). `clock` = the chain clock; `scale`
   * sizes the column (fuel dumps). Already burning → just touched.
   */
  start(key: string, kind: ChainSiteKind, ax: number, ay: number, az: number, clock: number, seed: number): void {
    const [H, rb, rt] = SHAPE[kind] ?? SHAPE.custom;
    const hold = CHAIN.plume.hold[kind] ?? 150;
    const f10 = this.plumeFx();
    if (f10) {
      // TODO(F10): F10's own merge rule keeps one column per site; we ask once per chain
      const at = this.f10.get(key);
      if (at !== undefined && clock - at < hold) return;
      this.f10.set(key, clock);
      const o = this.ctx.origin.offset;
      try {
        f10.call(this.ctx.fx, { position: this.tmp.set(ax - o.x, ay, az - o.z), kind: 'smoke', height: H, width: rt * 2, life: hold + 60 });
        this.stats.f10++;
      } catch {
        /* F10 changed its mind: nothing drawn */
      }
      return;
    }
    const old = this.list.find((p) => p.key === key);
    if (old) {
      old.last = clock;
      old.kill = -1;
      return;
    }
    if (this.list.length >= this.cap()) {
      // the oldest-touched column goes
      let k = 0;
      for (let i = 1; i < this.list.length; i++) if (this.list[i].last < this.list[k].last) k = i;
      this.removeAt(k);
    }
    const lvl = this.ctx.quality.level ?? 'medium';
    const glow = lvl === 'low' ? -1 : this.glows.alloc(ax, ay + rb * 0.25, az, rb * 1.3, GLOW_FIRE, (seed % 997) / 997, 1.6, 1, 0.45, 0.14);
    this.list.push({ key, kind, ax, ay, az, H, rb, rt, seed: (seed % 1000) / 100, born: clock, last: clock, hold, kill: -1, lx: 0, lz: 0, glow, alpha: 0 });
    this.stats.own = this.list.length;
  }

  /** Still burning: keep the column at full strength. */
  touch(key: string, clock: number): void {
    for (const p of this.list) if (p.key === key) {
      p.last = clock;
      return;
    }
  }

  has(key: string): boolean {
    return this.list.some((p) => p.key === key) || this.f10.has(key);
  }

  /** The site was rebuilt (chains reset): its column thins out in a few seconds. */
  stop(key: string, clock: number): void {
    this.f10.delete(key);
    for (const p of this.list) if (p.key === key && p.kill < 0) p.kill = clock;
  }

  clear(): void {
    while (this.list.length) this.removeAt(this.list.length - 1);
    this.f10.clear();
  }

  setHidden(on: boolean): void {
    this.hidden = on;
  }

  private cap(): number {
    return Math.min(CAP, CHAIN.plume.cap[this.ctx.quality.level ?? 'medium'] ?? 6);
  }

  private removeAt(i: number): void {
    const p = this.list[i];
    if (p.glow >= 0) this.glows.release(p.glow);
    this.list[i] = this.list[this.list.length - 1];
    this.list.pop();
    this.stats.own = this.list.length;
  }

  /** Per frame (≤ 8 columns): envelope, lean, uploads. `clock` = the chain clock (game time). */
  update(dt: number, clock: number): void {
    const m = this.mesh;
    if (!m) return;
    const o = this.ctx.origin.offset;
    const P = this.aP!.array as Float32Array, A = this.aA!.array as Float32Array, B = this.aB!.array as Float32Array;
    const w = GLOBAL_UNIFORMS.uWind.value;
    const lean = CHAIN.plume.lean;
    const kLean = 1 - Math.exp(-dt * 0.25);
    // expire first (removeAt swaps the last column into the freed index), then write every live one in order
    for (let i = this.list.length - 1; i >= 0; i--) if (this.fadeOut(this.list[i], clock) <= 0) this.removeAt(i);
    for (let k = 0; k < this.list.length; k++) {
      const p = this.list[k];
      const age = clock - p.born;
      const since = clock - p.last;
      const fadeIn = Math.min(1, Math.max(0, age / CHAIN.plume.fadeIn));
      const fadeOut = this.fadeOut(p, clock);
      p.alpha = CHAIN.plume.alpha * fadeIn * fadeOut;
      // the column climbs over its first ~40 s
      const grow = Math.sqrt(Math.min(1, age / CHAIN.plume.climbS));
      const H = p.H * (0.18 + 0.82 * grow);
      // downwind lean (smoothed: gusts do not whip a kilometre of smoke)
      const tx = Math.max(-0.6, Math.min(0.6, w.x * lean)) * H, tz = Math.max(-0.6, Math.min(0.6, w.z * lean)) * H;
      p.lx += (tx - p.lx) * kLean;
      p.lz += (tz - p.lz) * kLean;
      // fire under it: dies down before the smoke does
      const fire = Math.max(0, Math.min(1, 1 - (since - p.hold * 0.4) / (p.hold * 0.5))) * fadeIn * (p.kill >= 0 ? 0 : 1);
      if (p.glow >= 0) this.glows.setLevel(p.glow, fire);
      P[k * 3] = p.ax - o.x;
      P[k * 3 + 1] = p.ay;
      P[k * 3 + 2] = p.az - o.z;
      A[k * 4] = H;
      A[k * 4 + 1] = p.rb;
      A[k * 4 + 2] = p.rt * (0.4 + 0.6 * grow);
      A[k * 4 + 3] = p.alpha;
      B[k * 4] = p.lx;
      B[k * 4 + 1] = p.lz;
      B[k * 4 + 2] = p.seed;
      B[k * 4 + 3] = fire;
    }
    this.geo!.instanceCount = this.list.length;
    m.visible = !this.hidden && this.list.length > 0;
    if (this.list.length) {
      this.aP!.needsUpdate = true;
      this.aA!.needsUpdate = true;
      this.aB!.needsUpdate = true;
    }
  }

  private fadeOut(p: Plume, clock: number): number {
    const since = clock - p.last;
    let f = since <= p.hold ? 1 : 1 - (since - p.hold) / CHAIN.plume.fadeOut;
    if (p.kill >= 0) f = Math.min(f, 1 - (clock - p.kill) / 4);
    return f;
  }

  /** Columns for the state: key, kind, age (s), alpha. */
  describe(clock: number): { key: string; kind: ChainSiteKind; age: number; alpha: number }[] {
    return this.list.map((p) => ({ key: p.key, kind: p.kind, age: Math.round(clock - p.born), alpha: Math.round(p.alpha * 100) / 100 }));
  }

  get count(): number {
    return this.list.length;
  }

  dispose(): void {
    this.clear();
    this.mesh?.removeFromParent();
    this.geo?.dispose();
    this.mat?.dispose();
    this.mesh = null;
    this.geo = null;
    this.mat = null;
  }
}
