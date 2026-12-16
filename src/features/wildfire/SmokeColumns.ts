import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { WILDFIRE } from './config';
import type { FireGrid } from './FireGrid';

/**
 * D05 · smoke columns in ONE draw: each column is one instance = a stack of K soft camera-facing puffs that rise
 * continuously (the stack scrolls up one puff spacing per cycle, so it never pops), widen with height, lean downwind
 * (bend ∝ h²) and wobble; sooty at the base, grey-brown at the top, lit orange from below by the fire (strong at
 * night: the whole column glows). Columns sit on the busiest 64 m super-cells of each fire (≥ 90 m apart), 80–400 m
 * tall by the fire's size, so a big blaze is a row of leaning towers visible for kilometres (fog at 60 %).
 * Slots ease in / out (smoke lingers ~10 s after its fire). Data ABSOLUTE, instances LOCAL (noOriginShift).
 */

const K = 14;
const SLOTS = 65; // 64 columns + the whirl's
const WHIRL = SLOTS - 1;

const VERT = /* glsl */ `
attribute vec4 aBase;
attribute vec4 aPar;
attribute vec4 aLean;
uniform float uTime;
uniform float uRise;
uniform float uFogNear;
uniform float uFogFar;
varying vec2 vUv;
varying float vH;
varying float vA;
varying float vI;
varying float vSeed;
varying float vDark;
varying float vFog;
void main() {
  float k = position.z;
  float H = aBase.w;
  float spacing = H / ${K.toFixed(1)};
  float rise = fract(uTime * uRise * (0.6 + 0.4 * aLean.w) / spacing + aPar.w * 7.0);
  float h01 = (k + rise) / ${K.toFixed(1)};
  vec3 c = aBase.xyz;
  c.xz += aLean.xy * h01 * h01;
  c.y += h01 * H;
  float W = aPar.x;
  float wob = W * 0.32 * h01;
  c.x += sin(aPar.w * 17.0 + h01 * 6.0 + uTime * 0.21) * wob;
  c.z += cos(aPar.w * 11.0 + h01 * 5.0 + uTime * 0.17) * wob;
  float size = W * (0.5 + 1.7 * h01);
  vec4 mv = viewMatrix * vec4(c, 1.0);
  float dist = -mv.z;
  float rot = aPar.w * 6.2831 + k * 1.7 + uTime * 0.06 * (mod(k, 2.0) - 0.5);
  vec2 q = position.xy;
  mv.xy += vec2(q.x * cos(rot) - q.y * sin(rot), q.x * sin(rot) + q.y * cos(rot)) * size;
  gl_Position = projectionMatrix * mv;
  vUv = q;
  vH = h01;
  vA = aPar.y * smoothstep(0.0, 0.08, h01) * (1.0 - smoothstep(0.6, 1.0, h01)) * smoothstep(size * 0.35, size * 1.4, dist);
  vI = aPar.z;
  vSeed = aPar.w * 3.1 + k * 0.137;
  vDark = aLean.z;
  vFog = smoothstep(uFogNear, uFogFar * 2.5, dist) * 0.6;
}
`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform float uGlow;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
varying vec2 vUv;
varying float vH;
varying float vA;
varying float vI;
varying float vSeed;
varying float vDark;
varying float vFog;
float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), u.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), u.x), u.y);
}
void main() {
  float r = length(vUv);
  if (r > 1.0 || vA < 0.003) discard;
  vec2 p = vUv * 1.8 + vec2(vSeed * 13.0, vSeed * 7.0 - uTime * 0.04);
  float n = vn(p) * 0.6 + vn(p * 2.1 + 3.7) * 0.4;
  float a = (1.0 - smoothstep(0.2, 1.0, r + (n - 0.5) * 0.6)) * vA;
  if (a < 0.004) discard;
  vec3 col = mix(vec3(0.085, 0.078, 0.072), vec3(0.58, 0.55, 0.52), clamp(vH * 0.85 + (1.0 - vDark) * 0.55, 0.0, 1.0));
  float sun = clamp(uSunDir.y * 1.3 + 0.3, 0.12, 1.0);
  float top = 0.78 + 0.32 * clamp(0.5 - vUv.y * 0.5, 0.0, 1.0);
  col *= uSunColor * sun * top * (1.0 - 0.85 * uNight) * (0.8 + 0.4 * n);
  // the fire lights it from below (the whole column at night)
  float glow = vI * (pow(1.0 - vH, 2.2) * (0.35 + uGlow * uNight) + 0.3 * uNight * uGlow * smoothstep(0.25, 0.75, vH) * (1.0 - vH));
  col += vec3(1.0, 0.36, 0.07) * glow * (0.55 + 0.45 * n);
  col = mix(col, uFogColor, vFog);
  gl_FragColor = vec4(col, a * 0.92);
}
`;

export class SmokeColumns {
  readonly mesh: THREE.Mesh;
  readonly geo: THREE.InstancedBufferGeometry;
  readonly mat: THREE.ShaderMaterial;
  private aBase: THREE.InstancedBufferAttribute;
  private aPar: THREE.InstancedBufferAttribute;
  private aLean: THREE.InstancedBufferAttribute;
  // slots (ABSOLUTE)
  private used = new Uint8Array(SLOTS);
  private sx = new Float64Array(SLOTS);
  private sz = new Float64Array(SLOTS);
  private sy = new Float32Array(SLOTS);
  private H = new Float32Array(SLOTS);
  private W = new Float32Array(SLOTS);
  private I = new Float32Array(SLOTS);
  private A = new Float32Array(SLOTS);
  private dark = new Float32Array(SLOTS);
  private tx = new Float64Array(SLOTS);
  private tz = new Float64Array(SLOTS);
  private ty = new Float32Array(SLOTS);
  private tH = new Float32Array(SLOTS);
  private tW = new Float32Array(SLOTS);
  private tI = new Float32Array(SLOTS);
  private tA = new Float32Array(SLOTS);
  private tDark = new Float32Array(SLOTS);
  private seed = new Float32Array(SLOTS);
  private order = new Int32Array(SLOTS);
  private dist = new Float32Array(SLOTS);
  private picked = new Uint8Array(1024);
  private chosenX = new Float64Array(64);
  private chosenZ = new Float64Array(64);
  readonly uRise = { value: 9 };
  readonly uGlow = { value: 1.3 };
  count = 0;

  constructor(private ctx: GameContext) {
    const pos: number[] = [];
    const idx: number[] = [];
    for (let k = 0; k < K; k++) {
      const b = k * 4;
      pos.push(-1, -1, k, 1, -1, k, 1, 1, k, -1, 1, k);
      idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    this.aBase = new THREE.InstancedBufferAttribute(new Float32Array(SLOTS * 4), 4);
    this.aPar = new THREE.InstancedBufferAttribute(new Float32Array(SLOTS * 4), 4);
    this.aLean = new THREE.InstancedBufferAttribute(new Float32Array(SLOTS * 4), 4);
    for (const a of [this.aBase, this.aPar, this.aLean]) a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aBase', this.aBase);
    g.setAttribute('aPar', this.aPar);
    g.setAttribute('aLean', this.aLean);
    g.instanceCount = 0;
    this.geo = g;
    const U = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'wildfire.smoke',
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        uTime: U.uTime,
        uNight: U.uNight,
        uSunDir: U.uSunDir,
        uSunColor: U.uSunColor,
        uFogColor: U.uFogColor,
        uFogNear: U.uFogNear,
        uFogFar: U.uFogFar,
        uRise: this.uRise,
        uGlow: this.uGlow,
      },
      transparent: true,
      depthWrite: false,
      fog: false,
    });
    const m = new THREE.Mesh(g, this.mat);
    m.name = 'wildfire.smoke';
    m.frustumCulled = false;
    m.visible = false;
    m.renderOrder = 6;
    m.userData.noOriginShift = true;
    m.userData.perfOwner = 'wildfire';
    this.mesh = m;
    ctx.engine.scene.add(m);
    for (let s = 0; s < SLOTS; s++) this.seed[s] = Math.random();
  }

  /** Pick the columns from the grid's supers (2 Hz, after grid.clusters()). */
  select(grid: FireGrid): void {
    const S = WILDFIRE.smoke;
    const lvl = this.ctx.quality.level;
    const maxC = Math.max(1, Math.min(64, (WILDFIRE.capColumns as Record<string, number>)[lvl] ?? 32));
    for (let s = 0; s < WHIRL; s++) this.tA[s] = 0;
    const nS = Math.min(grid.nSup, this.picked.length);
    this.picked.fill(0, 0, nS);
    let chosen = 0;
    let iter = 0;
    const minD2 = 90 * 90;
    while (chosen < maxC && iter++ < 160) {
      // the busiest remaining super (≥ 2 burning cells, or a lone fire's only one)
      let best = -1, bn = 0;
      for (let s = 0; s < nS; s++) {
        if (this.picked[s]) continue;
        const n = grid.supN[s] * (0.4 + 0.6 * grid.supI[s]);
        if (n > bn) {
          bn = n;
          best = s;
        }
      }
      if (best < 0) break;
      this.picked[best] = 1;
      const ax = grid.supAx[best], az = grid.supAz[best];
      let near = false;
      for (let c = 0; c < chosen; c++) {
        const dx = this.chosenX[c] - ax, dz = this.chosenZ[c] - az;
        if (dx * dx + dz * dz < minD2) {
          near = true;
          break;
        }
      }
      if (near) continue;
      this.chosenX[chosen] = ax;
      this.chosenZ[chosen] = az;
      chosen++;
      const c = grid.supC[best];
      const N = c >= 0 ? grid.cluN[c] : grid.supN[best];
      const H = Math.max(S.minH, Math.min(S.maxH, S.minH + (S.maxH - S.minH) * Math.sqrt(N / 320)));
      const W = Math.max(16, Math.min(85, 14 + 5 * Math.sqrt(grid.supN[best]) + 2.2 * Math.sqrt(N)));
      // reuse the slot already near here (smooth), else a free one
      let slot = -1;
      let bd = 75 * 75;
      for (let s = 0; s < WHIRL; s++) {
        if (!this.used[s]) continue;
        const dx = this.tx[s] - ax, dz = this.tz[s] - az;
        const d = dx * dx + dz * dz;
        if (d < bd && this.tA[s] === 0) {
          bd = d;
          slot = s;
        }
      }
      if (slot < 0) {
        for (let s = 0; s < WHIRL; s++) {
          if (!this.used[s]) {
            slot = s;
            break;
          }
        }
        if (slot < 0) continue;
        this.used[slot] = 1;
        this.sx[slot] = ax;
        this.sz[slot] = az;
        this.sy[slot] = grid.supY[best];
        this.H[slot] = H * 0.4;
        this.W[slot] = W * 0.6;
        this.I[slot] = 0;
        this.A[slot] = 0;
        this.dark[slot] = 1;
      }
      this.tx[slot] = ax;
      this.tz[slot] = az;
      this.ty[slot] = grid.supY[best];
      this.tH[slot] = H;
      this.tW[slot] = W;
      this.tI[slot] = Math.min(1, grid.supI[best] * (0.6 + 0.4 * Math.min(1, grid.supN[best] / 6)));
      this.tA[slot] = WILDFIRE.smoke.alpha * Math.min(1, 0.45 + 0.12 * grid.supN[best]);
      this.tDark[slot] = Math.min(1, 0.35 + 0.65 * grid.supI[best]);
    }
  }

  /** The whirl's own dark spinning column (on = a whirl is alive). ABSOLUTE x/z. */
  setWhirl(on: boolean, ax: number, az: number, y: number, strength: number): void {
    const s = WHIRL;
    if (on) {
      if (!this.used[s]) {
        this.used[s] = 1;
        this.sx[s] = ax;
        this.sz[s] = az;
        this.sy[s] = y;
        this.A[s] = 0;
        this.H[s] = 60;
        this.W[s] = 8;
      }
      this.tx[s] = ax;
      this.tz[s] = az;
      this.ty[s] = y;
      this.tH[s] = 150 + 90 * strength;
      this.tW[s] = 9 + 5 * strength;
      this.tI[s] = 1;
      this.tA[s] = 0.95 * strength;
      this.tDark[s] = 1;
    } else this.tA[s] = 0;
  }

  /** Per frame: ease the slots, write the instances (far first). wind = m/s (x, z) for the lean. */
  update(dt: number, windX: number, windZ: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const S = WILDFIRE.smoke;
    this.uRise.value = S.rise;
    this.uGlow.value = ctx.quality.level === 'low' ? 0.35 : S.nightGlow;
    const kIn = 1 - Math.exp(-dt / 2.5);
    const kOut = 1 - Math.exp(-dt / 9);
    const kMove = 1 - Math.exp(-dt / 3);
    let n = 0;
    for (let s = 0; s < SLOTS; s++) {
      if (!this.used[s]) continue;
      const tA = this.tA[s];
      this.A[s] += (tA - this.A[s]) * (tA > this.A[s] ? kIn : kOut);
      if (tA === 0 && this.A[s] < 0.01) {
        this.used[s] = 0;
        continue;
      }
      const km = s === WHIRL ? 1 - Math.exp(-dt / 0.3) : kMove;
      this.sx[s] += (this.tx[s] - this.sx[s]) * km;
      this.sz[s] += (this.tz[s] - this.sz[s]) * km;
      this.sy[s] += (this.ty[s] - this.sy[s]) * km;
      this.H[s] += (this.tH[s] - this.H[s]) * kMove;
      this.W[s] += (this.tW[s] - this.W[s]) * kMove;
      // a dying column stops being fed: it pales and its fire glow fades
      const tI = tA === 0 ? 0 : this.tI[s];
      this.I[s] += (tI - this.I[s]) * kMove;
      this.dark[s] += ((tA === 0 ? 0.2 : this.tDark[s]) - this.dark[s]) * kMove;
      const dx = this.sx[s] - off.x - cam.x, dz = this.sz[s] - off.z - cam.z;
      this.dist[s] = dx * dx + dz * dz;
      this.order[n++] = s;
    }
    // far first (insertion sort, ≤ 65)
    for (let a = 1; a < n; a++) {
      const v = this.order[a];
      const d = this.dist[v];
      let b = a - 1;
      while (b >= 0 && this.dist[this.order[b]] < d) {
        this.order[b + 1] = this.order[b];
        b--;
      }
      this.order[b + 1] = v;
    }
    const B = this.aBase.array as Float32Array;
    const P = this.aPar.array as Float32Array;
    const L = this.aLean.array as Float32Array;
    const ws = Math.sqrt(windX * windX + windZ * windZ);
    for (let j = 0; j < n; j++) {
      const s = this.order[j];
      const o = j * 4;
      B[o] = this.sx[s] - off.x;
      B[o + 1] = this.sy[s] + 2;
      B[o + 2] = this.sz[s] - off.z;
      B[o + 3] = this.H[s];
      P[o] = this.W[s];
      P[o + 1] = this.A[s];
      P[o + 2] = this.I[s];
      P[o + 3] = this.seed[s];
      const lean = S.lean * (this.H[s] / 200);
      L[o] = windX * lean;
      L[o + 1] = windZ * lean;
      L[o + 2] = this.dark[s];
      L[o + 3] = s === WHIRL ? 2.2 : Math.min(1, 0.4 + ws / 12);
    }
    this.count = n;
    this.geo.instanceCount = n;
    this.mesh.visible = n > 0 && !WILDFIRE.hidden;
    if (n) {
      setUpdateRange(this.aBase, n * 4);
      setUpdateRange(this.aPar, n * 4);
      setUpdateRange(this.aLean, n * 4);
      this.aBase.needsUpdate = true;
      this.aPar.needsUpdate = true;
      this.aLean.needsUpdate = true;
    }
  }

  /** Every column gone at once (restore). */
  clear(): void {
    this.used.fill(0);
    this.tA.fill(0);
    this.A.fill(0);
    this.count = 0;
    this.geo.instanceCount = 0;
    this.mesh.visible = false;
  }

  /** Live columns (stats). */
  get columns(): number {
    return this.count;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
