import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { newWaterInfo } from '../../terrain/gen/water';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { EC } from './config';

/**
 * E01-b · pumice rafts: after an island paroxysm the sea around the island fills with floating grey stone. Up to 16
 * rafts (elongated mats of lumpy pale rocks) drift outward and downwind for 10 minutes, bob on the swell
 * (env.waveHeightAt) and ride the tsunami ring (`waveAt`), spread thinner as they age and strand on the first
 * beach they reach. ONE instanced draw: every rock's raft index + offset is a static attribute, the raft frames
 * (LOCAL centre, heading, level, scale, spread) are two uniform arrays rewritten each frame. Raft centres are
 * ABSOLUTE (no origin bookkeeping); the mesh is noOriginShift.
 */

const MAXR = 16;

const VS = /* glsl */ `
attribute vec4 aRaft; // raft index, offset along, offset across, size
attribute vec4 aPh;   // bob phase, yaw, tint, flatness
uniform vec4 uRaftA[${MAXR}]; // local x, local z, cos, sin
uniform vec4 uRaftB[${MAXR}]; // surface y, scale (0 = hidden), bob amplitude, spread
uniform float uTime;
varying vec3 vN;
varying float vTint;
varying float vWet;
varying float vDist;
varying float vY;
${FAR_SQUASH_PARS}
void main() {
  int k = int(aRaft.x + 0.5);
  vec4 A = uRaftA[k];
  vec4 B = uRaftB[k];
  float sc = aRaft.w * B.y;
  float cy = cos(aPh.y), sy = sin(aPh.y);
  vec3 p = position * vec3(1.0, aPh.w, 1.0);
  p = vec3(p.x * cy - p.z * sy, p.y, p.x * sy + p.z * cy) * sc;
  vec3 n = vec3(normal.x * cy - normal.z * sy, normal.y / max(0.25, aPh.w), normal.x * sy + normal.z * cy);
  vec2 o = vec2(aRaft.y * A.z - aRaft.z * A.w, aRaft.y * A.w + aRaft.z * A.z) * B.w;
  float bob = sin(uTime * (0.7 + aPh.x * 0.6) + aPh.x * 6.2832) * B.z;
  vec3 wp = vec3(A.x + o.x, B.x + bob - 0.2 * sc * aPh.w, A.y + o.y) + p;
  vN = normalize(n);
  vTint = aPh.z;
  vWet = position.y;
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  vDist = length(mv.xyz);
  vY = wp.y;
  gl_Position = projectionMatrix * farSquash(mv);
  if (sc < 0.01) gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
}`;

const FS = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform vec3 uFogColor;
uniform float uFogFar;
varying vec3 vN;
varying float vTint;
varying float vWet;
varying float vDist;
varying float vY;
${HAZE_AMOUNT_PARS}
void main() {
  vec3 n = normalize(vN);
  float day = 1.0 - 0.85 * uNight;
  float lam = max(0.0, dot(n, uSunDir)) * day;
  vec3 base = mix(vec3(0.56, 0.55, 0.52), vec3(0.8, 0.77, 0.7), vTint);
  base *= mix(0.6, 1.0, smoothstep(-0.5, 0.3, vWet)); // wet and darker at the waterline
  vec3 amb = mix(vec3(0.3, 0.3, 0.36), vec3(0.55, 0.6, 0.72), 0.5 + 0.5 * n.y) * (0.3 + 0.7 * day);
  vec3 col = base * (amb + uSunColor * lam);
  float hz = hazeAmount(vDist, cameraPosition.y, vY, uFogFar);
  col = mix(col, uFogColor, hz);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

interface Raft {
  on: boolean;
  ax: number;
  az: number;
  vx: number;
  vz: number;
  /** Outward spread speed (m/s, decays) and its direction. */
  ox: number;
  oz: number;
  ang: number;
  w: number;
  level: number;
  y: number;
  age: number;
  life: number;
  beached: boolean;
  checkT: number;
}

const rr = (a: number, b: number): number => a + Math.random() * (b - a);

export class PumiceRafts {
  readonly mesh: THREE.Mesh;
  private geo: THREE.InstancedBufferGeometry;
  private mat: THREE.ShaderMaterial;
  private rafts: Raft[] = [];
  private uA: THREE.Vector4[] = [];
  private uB: THREE.Vector4[] = [];
  private pending: { at: number; ax: number; az: number; R: number; n: number }[] = [];
  private time = 0;
  private wi = newWaterInfo();
  /** Extra surface height at an ABSOLUTE point (the tsunami ring), set by the owner. */
  waveAt: ((ax: number, az: number) => number) | null = null;
  private per: number;

  constructor(private ctx: GameContext, private wind: THREE.Vector3) {
    const per = (this.per = Math.max(8, Math.min(64, EC.pumice.per | 0)));
    for (let i = 0; i < MAXR; i++) {
      this.rafts.push({ on: false, ax: 0, az: 0, vx: 0, vz: 0, ox: 0, oz: 0, ang: 0, w: 0, level: 0, y: 0, age: 0, life: 1, beached: false, checkT: 0 });
      this.uA.push(new THREE.Vector4());
      this.uB.push(new THREE.Vector4());
    }
    const src = new THREE.IcosahedronGeometry(1, 0);
    const g = (this.geo = new THREE.InstancedBufferGeometry());
    g.setAttribute('position', src.getAttribute('position'));
    g.setAttribute('normal', src.getAttribute('normal'));
    const total = MAXR * per;
    const R = new Float32Array(total * 4);
    const P = new Float32Array(total * 4);
    for (let k = 0; k < MAXR; k++) {
      for (let j = 0; j < per; j++) {
        const o = (k * per + j) * 4;
        // a mat elongated along its drift: clumps along a streak, a few strays
        const clump = Math.floor(Math.random() * 4);
        const ca = (clump - 1.5) * 55 + rr(-28, 28);
        const cs = rr(-18, 18);
        R[o] = k;
        R[o + 1] = ca + rr(-1, 1) * rr(0, 26);
        R[o + 2] = cs + rr(-1, 1) * rr(0, 14);
        R[o + 3] = rr(2.2, 7.5) * (Math.random() < 0.12 ? 1.8 : 1);
        P[o] = Math.random();
        P[o + 1] = Math.random() * Math.PI * 2;
        P[o + 2] = Math.random();
        P[o + 3] = rr(0.35, 0.6);
      }
    }
    g.setAttribute('aRaft', new THREE.InstancedBufferAttribute(R, 4));
    g.setAttribute('aPh', new THREE.InstancedBufferAttribute(P, 4));
    g.instanceCount = total;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    src.dispose();
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'eruption.pumice',
      vertexShader: VS,
      fragmentShader: FS,
      uniforms: {
        uRaftA: { value: this.uA },
        uRaftB: { value: this.uB },
        uTime: G.uTime,
        uSunDir: G.uSunDir,
        uSunColor: G.uSunColor,
        uNight: G.uNight,
        uFogColor: G.uFogColor,
        uFogFar: G.uFogFar,
        uTSquash: HORIZON_UNIFORMS.uTSquash,
        uTHaze: HORIZON_UNIFORMS.uTHaze,
        uHHaze: HORIZON_UNIFORMS.uHHaze,
      },
    });
    const m = (this.mesh = new THREE.Mesh(g, this.mat));
    m.name = 'eruption.pumice';
    m.frustumCulled = false;
    m.visible = false;
    m.userData.noOriginShift = true;
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat, geometry: this.geo }]);
  }

  get count(): number {
    let n = 0;
    for (const r of this.rafts) if (r.on) n++;
    return n;
  }

  private cap(): number {
    return this.ctx.quality.isMobile || this.ctx.quality.level === 'low' ? MAXR / 2 : MAXR;
  }

  /** n rafts around an island (ABSOLUTE centre, cone radius R), after `delay` s (game time). */
  around(ax: number, az: number, R: number, n: number, delay = 0): void {
    if (this.pending.length >= 8) this.pending.shift();
    this.pending.push({ at: this.time + Math.max(0, delay), ax, az, R, n });
  }

  /** One raft at an ABSOLUTE water point (outward from ox/oz). Returns false when it isn't water or none is free. */
  spawn(ax: number, az: number, fromX: number, fromZ: number): boolean {
    const off = this.ctx.origin.offset;
    const I = this.ctx.terrain?.waterInfo?.(ax - off.x, az - off.z, this.wi);
    if (!I || I.kind === 'none' || I.depth < 1) return false;
    let slot = -1;
    let oldest = -1;
    const cap = this.cap();
    for (let i = 0; i < cap; i++) {
      const r = this.rafts[i];
      if (!r.on) {
        slot = i;
        break;
      }
      if (oldest < 0 || r.age > this.rafts[oldest].age) oldest = i;
    }
    if (slot < 0) slot = oldest;
    if (slot < 0) return false;
    const r = this.rafts[slot];
    let ux = ax - fromX, uz = az - fromZ;
    const l = Math.sqrt(ux * ux + uz * uz) || 1;
    ux /= l;
    uz /= l;
    const sp = rr(EC.pumice.spread[0], EC.pumice.spread[1]);
    r.on = true;
    r.ax = ax;
    r.az = az;
    r.vx = r.vz = 0;
    r.ox = ux * sp;
    r.oz = uz * sp;
    // the mat lies along the shore, then turns with its drift
    r.ang = Math.atan2(-ux, uz) + rr(-0.4, 0.4);
    r.w = rr(-0.004, 0.004);
    r.level = I.level;
    r.y = I.level;
    r.age = 0;
    r.life = EC.pumice.life * rr(0.85, 1.1);
    r.beached = false;
    r.checkT = Math.random();
    this.mesh.visible = true;
    return true;
  }

  clear(): void {
    for (const r of this.rafts) r.on = false;
    this.pending.length = 0;
    this.mesh.visible = false;
  }

  update(dt: number): void {
    if (dt > 0) this.time += dt;
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const p = this.pending[i];
      if (p.at > this.time) continue;
      this.pending.splice(i, 1);
      this.ring(p.ax, p.az, p.R, p.n);
    }
    if (!this.mesh.visible) return;
    try {
      this.step(dt);
    } catch (err) {
      reportError('[eruption] pumice failed', err);
      this.clear();
    }
  }

  private ring(ax: number, az: number, R: number, n: number): void {
    let made = 0;
    for (let k = 0; k < n * 3 && made < n; k++) {
      const a = Math.random() * Math.PI * 2;
      const d = R * rr(0.85, 1.35);
      if (this.spawn(ax + Math.cos(a) * d, az + Math.sin(a) * d, ax, az)) made++;
    }
  }

  private step(dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const env = ctx.env;
    const drift = EC.pumice.drift;
    const W = this.wind;
    let live = 0;
    for (let i = 0; i < MAXR; i++) {
      const r = this.rafts[i];
      const A = this.uA[i], B = this.uB[i];
      if (!r.on) {
        B.y = 0;
        continue;
      }
      r.age += dt;
      if (r.age >= r.life) {
        r.on = false;
        B.y = 0;
        continue;
      }
      live++;
      if (!r.beached && dt > 0) {
        const k = Math.exp(-r.age / 150);
        r.vx = W.x * drift + r.ox * k;
        r.vz = W.z * drift + r.oz * k;
        r.ax += r.vx * dt;
        r.az += r.vz * dt;
        // swing slowly into the drift
        const want = Math.atan2(-r.vx, r.vz);
        let da = want - r.ang;
        da = Math.atan2(Math.sin(da), Math.cos(da));
        r.ang += da * Math.min(1, dt * 0.02) + r.w * dt;
        r.checkT -= dt;
        if (r.checkT <= 0) {
          r.checkT = 1;
          const I = ctx.terrain?.waterInfo?.(r.ax - off.x, r.az - off.z, this.wi);
          if (!I || I.kind === 'none' || I.depth < 0.8) r.beached = true; // stranded on a beach: a grey tide line
          else r.level = I.level;
        }
      }
      const lx = r.ax - off.x, lz = r.az - off.z;
      let y = r.level;
      if (!r.beached) {
        y += env.waveHeightAt?.(lx, lz, r.level) ?? 0;
        y += this.waveAt?.(r.ax, r.az) ?? 0;
      }
      r.y += (y - r.y) * Math.min(1, dt * 3);
      const fadeIn = Math.min(1, r.age / 5);
      const fadeOut = Math.min(1, (r.life - r.age) / 40);
      A.set(lx, lz, Math.cos(r.ang), Math.sin(r.ang));
      B.set(r.y, fadeIn * fadeOut, r.beached ? 0.02 : 0.35, 0.75 + 1.35 * Math.min(1, r.age / 420));
    }
    if (!live && !this.pending.length) this.mesh.visible = false;
  }

  dispose(): void {
    this.clear();
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
