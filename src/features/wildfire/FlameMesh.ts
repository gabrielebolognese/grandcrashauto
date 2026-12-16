import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { WILDFIRE } from './config';
import { CELL, HALF, type FireGrid } from './FireGrid';
import { K_BUILDING, K_DIRT, K_FIELD, K_FOREST, K_BRUSH, K_GRASS } from './fuel';

/**
 * D05 · every flame in ONE draw (additive, no tone mapping): per burning cell a ground-glow quad draped on the
 * cell's 4 corner heights (the front glows from a plane) + 1–3 flame cards (vertical camera-facing sheets that grow,
 * lick and jump to a new spot every 1.6–3 s, all in the shader), facade flames on burning buildings (positions from
 * the CPU, re-rolled every 2 s, climbing the floors), and the fire whirl (cards on a helix around `uWhirl`, spun in
 * the shader). Instances are LOCAL, rebuilt at 10 Hz (and right after an origin shift): the mesh is noOriginShift.
 */

const T_CARD = 0;
const T_GLOW = 1;
const T_WHIRL = 2;
const T_FACADE = 3;
const MAX_INST = 4096;
const WHIRL_CARDS = 44;

const VERT = /* glsl */ `
attribute vec4 aPos;
attribute vec4 aPar;
attribute vec4 aCorn;
uniform float uTime;
uniform vec4 uWhirl;
uniform vec4 uWhirl2;
uniform float uFogNear;
uniform float uFogFar;
uniform vec3 uOrigin;
varying vec2 vUv;
varying float vI;
varying float vSeed;
varying float vType;
varying float vTint;
varying vec2 vW;
varying float vFog;

float h11(float n) { return fract(sin(n) * 43758.5453); }

void main() {
  float type = mod(aPar.x, 4.0);
  vTint = step(3.5, aPar.x);
  vec2 c = position.xy;
  vUv = vec2(c.x + 0.5, c.y);
  vI = aPar.y;
  vSeed = aPar.z;
  vType = type;
  vec3 base = aPos.xyz;
  vec4 mv;
  if (type > 0.5 && type < 1.5) {
    // ground glow: draped on the 4 corner heights
    float qx = c.x < 0.0 ? -1.0 : 1.0;
    float qz = c.y < 0.5 ? -1.0 : 1.0;
    float hc = qx < 0.0 ? (qz < 0.0 ? aCorn.x : aCorn.w) : (qz < 0.0 ? aCorn.y : aCorn.z);
    vec3 p = vec3(base.x + qx * aPos.w * 0.5, hc + 0.35, base.z + qz * aPos.w * 0.5);
    vW = p.xz + uOrigin.xz;
    mv = viewMatrix * vec4(p, 1.0);
  } else {
    float s;
    if (type > 1.5 && type < 2.5) {
      // fire whirl: a helix of cards spun around the column
      float k = aPar.w;
      float H = uWhirl2.x, R = uWhirl2.y;
      float ang = aPar.z * 6.2831 + k * 9.0 - uTime * uWhirl2.z * (1.5 - 0.6 * k);
      float r = R * (0.3 + 0.7 * k) * (0.85 + 0.15 * sin(uTime * 3.1 + aPar.z * 21.0));
      base = uWhirl.xyz + vec3(cos(ang) * r, k * H * 0.82, sin(ang) * r);
      s = aPos.w * (1.2 - 0.5 * k) * uWhirl.w;
    } else {
      // ground / facade card: grows, licks, dies and jumps to a new spot (ground cards) every period
      float per = type > 2.5 ? 2.0 : 1.6 + h11(aPar.z * 7.13) * 1.4;
      float cyc = uTime / per + (type > 2.5 ? 0.0 : aPar.z);
      float slot = floor(cyc);
      float env = sin(3.14159 * fract(cyc));
      if (type < 0.5) {
        base.x += (h11(slot * 3.17 + aPar.z * 91.7) - 0.5) * 2.0 * aPar.w;
        base.z += (h11(slot * 5.71 + aPar.z * 37.3) - 0.5) * 2.0 * aPar.w;
      }
      s = aPos.w * (0.4 + 0.6 * env) * (0.35 + 0.65 * aPar.y);
    }
    vW = base.xz;
    vec4 b = viewMatrix * vec4(base, 1.0);
    vec3 up = (viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz;
    vec3 rt = normalize(vec3(1.0, 0.0, 0.0) - up * up.x);
    b.xyz += rt * (c.x * s * 0.72) + up * (c.y * s);
    mv = b;
  }
  gl_Position = projectionMatrix * mv;
  vFog = smoothstep(uFogNear, uFogFar * 1.6, -mv.z);
}
`;

const FRAG = /* glsl */ `
uniform float uTime;
varying vec2 vUv;
varying float vI;
varying float vSeed;
varying float vType;
varying float vTint;
varying vec2 vW;
varying float vFog;

float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), u.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) { return vn(p) * 0.55 + vn(p * 2.03 + 7.1) * 0.3 + vn(p * 4.1 + 3.3) * 0.15; }

void main() {
  if (vType > 0.5 && vType < 1.5) {
    vec2 q = vUv * 2.0 - 1.0;
    float edge = 1.0 - smoothstep(0.5, 1.0, max(abs(q.x), abs(q.y)));
    float n = fbm(vW * 0.2 + vec2(uTime * 0.13, -uTime * 0.1));
    float n2 = vn(vW * 0.85 + vec2(uTime * 0.7, uTime * 0.4));
    float e = edge * (0.2 + 0.8 * smoothstep(0.3, 0.8, n)) * (0.7 + 0.3 * n2);
    vec3 col = mix(vec3(0.5, 0.05, 0.01), vec3(1.0, 0.42, 0.07), smoothstep(0.35, 0.95, n * (0.6 + n2)));
    col = mix(col, vec3(1.0, 0.25, 0.75), vTint * 0.8);
    gl_FragColor = vec4(col * e * vI * 0.95 * (1.0 - vFog * 0.6), 1.0);
    return;
  }
  float x = vUv.x * 2.0 - 1.0;
  float y = vUv.y;
  float n = fbm(vec2(x * 1.4 + vSeed * 17.0, y * 2.1 - uTime * 2.7 - vSeed * 5.0));
  float w = (1.0 - y * 0.92) * (0.8 + 0.2 * sin(uTime * 7.3 + vSeed * 31.0));
  float body = 1.0 - abs(x + (n - 0.5) * 0.5 * y) / max(0.06, w * (0.55 + 0.7 * n));
  float f = body * (1.1 - y * 0.55) + (n - 0.5) * 0.9 - y * 0.18;
  float a = smoothstep(0.0, 0.32, f) * smoothstep(0.0, 0.07, y);
  float heat = smoothstep(0.2, 0.95, f + (1.0 - y) * 0.25);
  vec3 col = mix(vec3(0.62, 0.07, 0.02), vec3(1.0, 0.48, 0.09), heat);
  col = mix(col, vec3(1.0, 0.9, 0.58), smoothstep(0.75, 1.25, f + (1.0 - y) * 0.3));
  vec3 cm = mix(vec3(0.75, 0.06, 0.5), vec3(1.0, 0.45, 0.92), heat);
  col = mix(col, mix(cm, vec3(1.0, 0.88, 0.98), smoothstep(0.75, 1.25, f + (1.0 - y) * 0.3)), vTint);
  float k = a * (0.55 + 0.95 * vI) * (1.0 - vFog * 0.55);
  gl_FragColor = vec4(col * k * 1.45, 1.0);
}
`;

export class FlameMesh {
  readonly mesh: THREE.Mesh;
  readonly geo: THREE.InstancedBufferGeometry;
  readonly mat: THREE.ShaderMaterial;
  private aPos: THREE.InstancedBufferAttribute;
  private aPar: THREE.InstancedBufferAttribute;
  private aCorn: THREE.InstancedBufferAttribute;
  readonly whirl = new THREE.Vector4(0, 0, 0, 0);
  readonly whirl2 = new THREE.Vector4(45, 9, 3.2, 0);
  count = 0;

  constructor(private ctx: GameContext) {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, 0, 0.5, 0, 0, 0.5, 1, 0, -0.5, 1, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    this.aPos = new THREE.InstancedBufferAttribute(new Float32Array(MAX_INST * 4), 4);
    this.aPar = new THREE.InstancedBufferAttribute(new Float32Array(MAX_INST * 4), 4);
    this.aCorn = new THREE.InstancedBufferAttribute(new Float32Array(MAX_INST * 4), 4);
    for (const a of [this.aPos, this.aPar, this.aCorn]) a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aPos', this.aPos);
    g.setAttribute('aPar', this.aPar);
    g.setAttribute('aCorn', this.aCorn);
    g.instanceCount = 0;
    this.geo = g;
    const U = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'wildfire.flames',
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        uTime: U.uTime,
        uFogNear: U.uFogNear,
        uFogFar: U.uFogFar,
        uOrigin: U.uOrigin,
        uWhirl: { value: this.whirl },
        uWhirl2: { value: this.whirl2 },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
    });
    const m = new THREE.Mesh(g, this.mat);
    m.name = 'wildfire.flames';
    m.frustumCulled = false;
    m.visible = false;
    m.renderOrder = 5;
    m.userData.noOriginShift = true; // instances are LOCAL, rebuilt from ABSOLUTE cells
    m.userData.perfOwner = 'wildfire';
    this.mesh = m;
    ctx.engine.scene.add(m);
  }

  /** Rewrite every instance from the grid (10 Hz + after an origin shift). */
  rebuild(grid: FireGrid, whirlOn: boolean): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const P = this.aPos.array as Float32Array;
    const Q = this.aPar.array as Float32Array;
    const C = this.aCorn.array as Float32Array;
    const lvl = ctx.quality.level;
    const per = Math.max(1, Math.min(3, (WILDFIRE.cardsPerCell as Record<string, number>)[lvl] ?? 2));
    const now = ctx.engine.time;
    const bucket = Math.floor(now / 2);
    let n = 0;
    const cap = MAX_INST - WHIRL_CARDS;
    for (let k = 0; k < grid.nBurning && n < cap - 4; k++) {
      const i = grid.burnList[k];
      const I = grid.inten[i];
      if (I < 0.02) continue;
      const kind = grid.kind[i];
      const tint = grid.tint[i] ? 4 : 0;
      const lx = grid.ix[i] * CELL + HALF - off.x;
      const lz = grid.iz[i] * CELL + HALF - off.z;
      const y = grid.y[i];
      const sd = grid.seed[i];
      const fuel = grid.fuel[i];
      // ground glow (buildings: the lot burns, no ground sheet)
      if (kind !== K_BUILDING) {
        let o = n * 4;
        P[o] = lx;
        P[o + 1] = y;
        P[o + 2] = lz;
        P[o + 3] = CELL * 1.18;
        Q[o] = T_GLOW + tint;
        Q[o + 1] = I * (0.45 + 0.55 * fuel);
        Q[o + 2] = sd;
        Q[o + 3] = 0;
        const c = i * 4;
        C[o] = grid.cy[c];
        C[o + 1] = grid.cy[c + 1];
        C[o + 2] = grid.cy[c + 2];
        C[o + 3] = grid.cy[c + 3];
        n++;
        // flame cards
        const cards = Math.max(1, Math.min(per, Math.round(per * (0.35 + 0.65 * I) * Math.min(1, fuel + 0.35))));
        const h = kind === K_FOREST ? 9 + 8 * fuel : kind === K_BRUSH ? 6 : kind === K_FIELD ? 4.2 : kind === K_GRASS ? 3 : kind === K_DIRT ? 1.2 : 2.6;
        for (let q = 0; q < cards; q++) {
          o = n * 4;
          const s2 = (sd + q * 0.618) % 1;
          P[o] = lx;
          P[o + 1] = y - 0.3;
          P[o + 2] = lz;
          P[o + 3] = h * (0.75 + 0.5 * ((s2 * 7.31) % 1));
          Q[o] = T_CARD + tint;
          Q[o + 1] = I;
          Q[o + 2] = s2;
          Q[o + 3] = HALF * 0.85;
          C[o] = C[o + 1] = C[o + 2] = C[o + 3] = 0;
          n++;
        }
        continue;
      }
      // a burning building: flames licking out of the facade, climbing the floors over time
      const b = grid.bld.get(i);
      if (!b) continue;
      const bx = b.ax - off.x, bz = b.az - off.z;
      const cs = Math.cos(b.yaw), sn = Math.sin(b.yaw);
      // cell centre in the box frame
      const rx = lx - bx, rz = lz - bz;
      const ux = cs * rx - sn * rz;
      const uz = sn * rx + cs * rz;
      const climb = Math.min(b.top - b.base, 3 + grid.timer[i] * 0.35);
      const cards = Math.max(1, Math.min(per + 1, Math.round((per + 1) * I)));
      for (let q = 0; q < cards; q++) {
        const r1 = hash(sd * 977 + bucket * 13.1 + q * 3.7);
        const r2 = hash(sd * 311 + bucket * 7.3 + q * 5.1);
        const r3 = hash(sd * 157 + bucket * 2.9 + q * 9.7);
        // nearest face to the cell centre, a spot along it
        let fx: number, fz: number;
        if (b.hw - Math.abs(ux) < b.hd - Math.abs(uz)) {
          fx = (ux < 0 ? -1 : 1) * (b.hw + 0.7);
          fz = clampN(uz + (r1 - 0.5) * 12, -b.hd, b.hd);
        } else {
          fz = (uz < 0 ? -1 : 1) * (b.hd + 0.7);
          fx = clampN(ux + (r1 - 0.5) * 12, -b.hw, b.hw);
        }
        // back to world (inverse yaw)
        const wx = cs * fx + sn * fz + bx;
        const wz = -sn * fx + cs * fz + bz;
        const o = n * 4;
        P[o] = wx;
        P[o + 1] = b.base + 0.5 + r2 * climb;
        P[o + 2] = wz;
        P[o + 3] = 3.6 + 3 * r3;
        Q[o] = T_FACADE + tint;
        Q[o + 1] = I;
        Q[o + 2] = r3;
        Q[o + 3] = 0;
        C[o] = C[o + 1] = C[o + 2] = C[o + 3] = 0;
        n++;
      }
    }
    // the fire whirl: cards on a helix (positions in the shader)
    if (whirlOn) {
      const wc = ctx.quality.level === 'high' ? WHIRL_CARDS : 30;
      for (let q = 0; q < wc; q++) {
        const o = n * 4;
        const k = q / (wc - 1);
        P[o] = P[o + 1] = P[o + 2] = 0;
        P[o + 3] = 9 + 6 * hash(q * 1.7);
        Q[o] = T_WHIRL;
        Q[o + 1] = 1;
        Q[o + 2] = hash(q * 3.3 + 0.5);
        Q[o + 3] = k;
        C[o] = C[o + 1] = C[o + 2] = C[o + 3] = 0;
        n++;
      }
    }
    this.count = n;
    this.geo.instanceCount = n;
    this.mesh.visible = n > 0 && !WILDFIRE.hidden;
    if (n) {
      setUpdateRange(this.aPos, n * 4);
      setUpdateRange(this.aPar, n * 4);
      setUpdateRange(this.aCorn, n * 4);
      this.aPos.needsUpdate = true;
      this.aPar.needsUpdate = true;
      this.aCorn.needsUpdate = true;
    }
  }

  clear(): void {
    this.count = 0;
    this.geo.instanceCount = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}

function hash(n: number): number {
  const s = Math.sin(n) * 43758.5453;
  return s - Math.floor(s);
}

function clampN(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
