import * as THREE from 'three';
import { CONFIG } from '../../config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { baseHeight } from '../../terrain/gen/height';
import { hash2 } from '../../terrain/gen/noise';
import { neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';
import { NEON_DISTRICT_COLORS } from '../../terrain/neon/kit';
import { TERRAIN_UNIFORMS } from '../../terrain/material';
import { neonAt } from './gen';
import { len2, len3 } from '../../core/math';

/**
 * B23 · Hologram whales: 1 km wireframe whales swimming slowly 400–900 m above the realm (one per 7.5 km cell = per
 * 3 × 3 colour districts, in its district's colour), looping a wide ellipse at ~28 m/s, tail strokes up and down.
 * ONE instanced LineSegments draw for every whale (≤ 12): the body (14 rings × 14 longitudinal lines), fins, flukes,
 * dorsal fin and mouth line are built once; the swim, the scanline shimmer and the GLITCH live in the vertex shader.
 * Fly through a whale (or blow something up next to it) and it glitches apart into drifting, flickering lines, then
 * reassembles 20 s later. Paths are a pure function of the game clock (uTime) + the seed: same seed → same whales.
 */

export const WHALE_CELL = 7500;
const MAX_WHALES = 12;
const LEN = 1000;
const SPEED = 28;
const GLITCH_S = 20;
// body radius (× length) from the tail (u = 0) to the nose (u = 1)
const PROF_U = [0, 0.05, 0.12, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.88, 0.94, 0.98, 1];
const PROF_R = [0.01, 0.016, 0.024, 0.036, 0.052, 0.066, 0.077, 0.083, 0.082, 0.074, 0.06, 0.042, 0.022, 0.004];

export function whaleRadius(u: number): number {
  if (u <= 0) return PROF_R[0];
  if (u >= 1) return PROF_R[PROF_R.length - 1];
  let k = 0;
  while (k < PROF_U.length - 2 && u > PROF_U[k + 1]) k++;
  const t = (u - PROF_U[k]) / (PROF_U[k + 1] - PROF_U[k]);
  return PROF_R[k] + (PROF_R[k + 1] - PROF_R[k]) * t;
}

const VERT = /* glsl */ `
attribute vec3 aRnd;   // per segment: drift direction × random
attribute float aSeg;  // per segment: random 0..1
attribute vec4 aWP;    // per whale: LOCAL x, y, z, yaw
attribute vec4 aWS;    // per whale: glitch 0..1, seconds since the glitch, length, swim phase
attribute vec3 aWC;    // per whale: colour (linear HDR)
uniform float uTime;
uniform vec3 uTSquash;
uniform vec4 uTHaze;
varying vec3 vCol;
varying float vA;
float wh(float x) { return fract(sin(x * 91.3458) * 47453.5453); }
void main() {
  float L = aWS.z;
  vec3 p = position;            // unit whale: nose +Z, z in [-0.5, 0.5]
  float u = p.z + 0.5;
  // tail strokes (up / down), stronger toward the flukes
  float sw = sin(aWS.w - u * 5.5);
  p.y += 0.032 * (1.0 - u) * (1.0 - u) * sw;
  // glitch: segments drift apart and flicker
  float g = aWS.x;
  p += aRnd * g * (0.04 + aWS.y * 0.012);
  vec3 lp = p * L;
  float c = cos(aWP.w);
  float s = sin(aWP.w);
  vec3 wp = vec3(aWP.x + c * lp.x + s * lp.z, aWP.y + lp.y, aWP.z - s * lp.x + c * lp.z);
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  float d = length(mv.xyz);
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    mv.xyz *= d2 / d;
  }
  gl_Position = projectionMatrix * mv;
  // hologram shimmer: a scan band sweeping nose → tail, slight flicker
  float band = smoothstep(0.92, 1.0, fract(u * 1.5 - uTime * 0.21));
  float flick = 0.85 + 0.15 * step(0.5, wh(floor(uTime * 9.0) + aSeg * 13.0));
  float on = g > 0.01 ? step(g * 0.55, wh(aSeg * 31.0 + floor(uTime * 12.0))) : 1.0;
  vA = on * flick * (1.0 - smoothstep(9000.0, 14000.0, d)) * (1.0 - 0.45 * g);
  vCol = aWC * (1.0 + 2.2 * band) + vec3(0.6, 0.9, 1.0) * g * 0.6;
}
`;
const FRAG = /* glsl */ `
varying vec3 vCol;
varying float vA;
void main() {
  gl_FragColor = vec4(vCol * vA, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/** The unit whale as line segments (pairs of points). */
function buildWhale(): { pos: number[]; rnd: number[]; seg: number[] } {
  const pos: number[] = [];
  const rnd: number[] = [];
  const seg: number[] = [];
  let sN = 0;
  const line = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => {
    pos.push(ax, ay, az, bx, by, bz);
    // drift: outward from the body axis + random, same for both ends (the segment stays a line)
    const mx = (ax + bx) * 0.5;
    const my = (ay + by) * 0.5;
    const h = (k: number) => {
      const v = Math.sin((sN + 1) * 12.9898 + k * 78.233) * 43758.5453;
      return v - Math.floor(v);
    };
    const ol = len2(mx, my) || 1;
    const rx = (mx / ol) * (0.6 + h(1)) + (h(2) - 0.5) * 1.2;
    const ry = (my / ol) * (0.6 + h(3)) + (h(4) - 0.5) * 1.2 + 0.25;
    const rz = (h(5) - 0.5) * 1.4;
    rnd.push(rx, ry, rz, rx, ry, rz);
    const r0 = h(6);
    seg.push(r0, r0);
    sN++;
  };
  const RINGS = PROF_U.length;
  const AROUND = 14;
  const pt = (k: number, a: number): [number, number, number] => {
    const u = PROF_U[k];
    const r = PROF_R[k];
    const ang = (a / AROUND) * Math.PI * 2;
    // a little flatter belly, wider than tall
    const yy = Math.sin(ang);
    return [Math.cos(ang) * r * 1.12, yy * r * (yy < 0 ? 0.78 : 0.95), u - 0.5];
  };
  for (let k = 1; k < RINGS - 1; k++) {
    for (let a = 0; a < AROUND; a++) {
      const p = pt(k, a);
      const q = pt(k, (a + 1) % AROUND);
      line(p[0], p[1], p[2], q[0], q[1], q[2]);
    }
  }
  for (let a = 0; a < AROUND; a++) {
    for (let k = 0; k < RINGS - 1; k++) {
      const p = pt(k, a);
      const q = pt(k + 1, a);
      line(p[0], p[1], p[2], q[0], q[1], q[2]);
    }
  }
  // tail flukes: a wide horizontal crescent behind the tail stock
  const fl: [number, number][] = [
    [0, -0.5], [0.07, -0.52], [0.14, -0.545], [0.19, -0.575], [0.16, -0.585], [0.09, -0.565], [0.03, -0.56], [0, -0.545],
  ];
  for (const sx of [1, -1]) {
    for (let k = 0; k < fl.length - 1; k++) line(fl[k][0] * sx, 0, fl[k][1], fl[k + 1][0] * sx, 0, fl[k + 1][1]);
    line(0, 0, -0.5, fl[3][0] * sx, 0, fl[3][1]);
  }
  // pectoral fins: long, swept back and down
  for (const sx of [1, -1]) {
    const r0 = 0.07;
    const ax = sx * r0;
    const fin: [number, number, number][] = [
      [ax, -0.03, 0.22], [sx * 0.15, -0.075, 0.13], [sx * 0.2, -0.1, 0.06], [sx * 0.17, -0.09, 0.06], [ax, -0.04, 0.14],
    ];
    for (let k = 0; k < fin.length - 1; k++) line(fin[k][0], fin[k][1], fin[k][2], fin[k + 1][0], fin[k + 1][1], fin[k + 1][2]);
    line(fin[0][0], fin[0][1], fin[0][2], fin[2][0], fin[2][1], fin[2][2]);
  }
  // dorsal fin
  line(0, 0.034, -0.24, 0, 0.06, -0.27);
  line(0, 0.06, -0.27, 0, 0.03, -0.31);
  // mouth line and eyes
  for (const sx of [1, -1]) {
    line(sx * 0.03, -0.028, 0.49, sx * 0.07, -0.045, 0.36);
    line(sx * 0.07, -0.045, 0.36, sx * 0.083, -0.03, 0.3);
    line(sx * 0.081, -0.012, 0.33, sx * 0.083, -0.006, 0.322);
  }
  return { pos, rnd, seg };
}

interface Whale {
  key: string;
  hx: number;
  hz: number;
  hy: number;
  a: number;
  b: number;
  rot: number;
  phase: number;
  omega: number;
  alt: number;
  district: number;
  /** LOCAL pose this frame. */
  x: number;
  y: number;
  z: number;
  yaw: number;
  glitch: number;
  glitchT: number;
}

const DQ = newNeonDistrict();
const _c = new THREE.Color();

export class NeonWhales {
  readonly mesh: THREE.LineSegments;
  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly WP: THREE.InstancedBufferAttribute;
  private readonly WS: THREE.InstancedBufferAttribute;
  private readonly WC: THREE.InstancedBufferAttribute;
  readonly list: Whale[] = [];
  private readonly memo = new Map<number, Whale | null>();
  private scanT = 0;
  glitches = 0;

  constructor(private readonly ctx: GameContext) {
    const w = buildWhale();
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(w.pos, 3));
    geo.setAttribute('aRnd', new THREE.Float32BufferAttribute(w.rnd, 3));
    geo.setAttribute('aSeg', new THREE.Float32BufferAttribute(w.seg, 1));
    this.WP = new THREE.InstancedBufferAttribute(new Float32Array(MAX_WHALES * 4), 4);
    this.WS = new THREE.InstancedBufferAttribute(new Float32Array(MAX_WHALES * 4), 4);
    this.WC = new THREE.InstancedBufferAttribute(new Float32Array(MAX_WHALES * 3), 3);
    for (const a of [this.WP, this.WS, this.WC]) a.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aWP', this.WP);
    geo.setAttribute('aWS', this.WS);
    geo.setAttribute('aWC', this.WC);
    geo.instanceCount = 0;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.geo = geo;
    this.mat = new THREE.ShaderMaterial({
      name: 'neon.whales',
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uTSquash: TERRAIN_UNIFORMS.uTSquash, uTHaze: TERRAIN_UNIFORMS.uTHaze },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    this.mesh = new THREE.LineSegments(geo, this.mat);
    this.mesh.name = 'neon.whales';
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'neon';
    this.mesh.renderOrder = 3;
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat, line: true }]);
  }

  /** The whale of cell (i, j) (null when its home isn't neon), memoized. */
  private whaleAt(i: number, j: number): Whale | null {
    const key = (i + 100000) * 200001 + (j + 100000);
    const got = this.memo.get(key);
    if (got !== undefined) return got;
    const seed = CONFIG.game.seed;
    const hx = (i + 0.3 + 0.4 * hash2(seed, i, j, 6300)) * WHALE_CELL;
    const hz = (j + 0.3 + 0.4 * hash2(seed, i, j, 6301)) * WHALE_CELL;
    let w: Whale | null = null;
    if (neonAt(hx, hz, seed, 0.5)) {
      const a = 1300 + 600 * hash2(seed, i, j, 6302);
      const b = 700 + 400 * hash2(seed, i, j, 6303);
      w = {
        key: `w${i}_${j}`, hx, hz, hy: Math.max(0, baseHeight(hx, hz, seed)), a, b,
        rot: hash2(seed, i, j, 6304) * Math.PI * 2, phase: hash2(seed, i, j, 6305) * Math.PI * 2,
        omega: (SPEED / Math.sqrt((a * a + b * b) / 2)) * (hash2(seed, i, j, 6306) < 0.5 ? 1 : -1),
        alt: 400 + 500 * hash2(seed, i, j, 6307), district: neonDistrictAt(hx, hz, DQ, seed).index,
        x: 0, y: 0, z: 0, yaw: 0, glitch: 0, glitchT: 0,
      };
    }
    if (this.memo.size > 4000) this.memo.clear();
    this.memo.set(key, w);
    return w;
  }

  /** Per frame: which whales swim near the focus, their poses, glitches, fly-through. */
  update(dt: number, active: boolean, view: number): void {
    const o = this.ctx.origin.offset;
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 1;
      const fx = f.x + o.x;
      const fz = f.z + o.z;
      const keep = this.list.filter((w) => active && len2(w.hx - fx, w.hz - fz) < view + 2500);
      this.list.length = 0;
      for (const w of keep) this.list.push(w);
      if (active) {
        const R = view + 2500;
        for (let i = Math.floor((fx - R) / WHALE_CELL); i <= Math.floor((fx + R) / WHALE_CELL); i++) {
          for (let j = Math.floor((fz - R) / WHALE_CELL); j <= Math.floor((fz + R) / WHALE_CELL); j++) {
            const w = this.whaleAt(i, j);
            if (!w || this.list.includes(w) || this.list.length >= MAX_WHALES) continue;
            if (len2(w.hx - fx, w.hz - fz) < R) this.list.push(w);
          }
        }
      }
    }
    const n = this.list.length;
    this.mesh.visible = n > 0;
    this.geo.instanceCount = n;
    if (!n) return;
    const t = GLOBAL_UNIFORMS.uTime.value as number;
    const P = this.WP.array as Float32Array;
    const S = this.WS.array as Float32Array;
    const C = this.WC.array as Float32Array;
    for (let k = 0; k < n; k++) {
      const w = this.list[k];
      const th = w.phase + t * w.omega;
      const ca = Math.cos(w.rot);
      const sa = Math.sin(w.rot);
      const ex = w.a * Math.cos(th);
      const ez = w.b * Math.sin(th);
      // velocity direction (derivative of the ellipse, rotated)
      const vx0 = -w.a * Math.sin(th) * w.omega;
      const vz0 = w.b * Math.cos(th) * w.omega;
      w.x = w.hx + ca * ex - sa * ez - o.x;
      w.z = w.hz + sa * ex + ca * ez - o.z;
      w.y = w.hy + w.alt + 60 * Math.sin(th * 2);
      const vx = ca * vx0 - sa * vz0;
      const vz = sa * vx0 + ca * vz0;
      w.yaw = Math.atan2(vx, vz);
      if (w.glitch > 0 || w.glitchT > 0) {
        w.glitchT += dt;
        // apart for 15 s, then reassembles over the last 5 s
        w.glitch = w.glitchT < GLITCH_S - 5 ? 1 : Math.max(0, (GLITCH_S - w.glitchT) / 5);
        if (w.glitchT >= GLITCH_S) {
          w.glitch = 0;
          w.glitchT = 0;
        }
      }
      P[k * 4] = w.x;
      P[k * 4 + 1] = w.y;
      P[k * 4 + 2] = w.z;
      P[k * 4 + 3] = w.yaw;
      S[k * 4] = w.glitch;
      S[k * 4 + 1] = w.glitchT;
      S[k * 4 + 2] = LEN;
      S[k * 4 + 3] = t * 1.1 + w.phase * 3;
      _c.set(NEON_DISTRICT_COLORS[w.district]).multiplyScalar(1.9);
      C[k * 3] = _c.r;
      C[k * 3 + 1] = _c.g;
      C[k * 3 + 2] = _c.b;
      // fly-through: inside the body (whale frame)?
      if (w.glitch <= 0) {
        const dx = f.x - w.x;
        const dy = f.y - w.y;
        const dz = f.z - w.z;
        if (dx * dx + dy * dy + dz * dz < LEN * LEN * 0.36) {
          const sy = Math.sin(w.yaw);
          const cy = Math.cos(w.yaw);
          const lz = dx * sy + dz * cy;
          const lx = dx * cy - dz * sy;
          const u = lz / LEN + 0.5;
          if (u > -0.08 && u < 1) {
            const r = Math.max(0.03, whaleRadius(u)) * LEN * 1.15;
            if (lx * lx + dy * dy < r * r) this.glitch(w);
          }
        }
      }
    }
    this.WP.needsUpdate = true;
    this.WS.needsUpdate = true;
    this.WC.needsUpdate = true;
  }

  /** Glitch a whale apart (it reassembles 20 s later). */
  glitch(w: Whale): boolean {
    if (w.glitch > 0) return false;
    w.glitch = 1;
    w.glitchT = 0.001;
    this.glitches++;
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    this.ctx.events.emit('neon.whale', { key: w.key, near: len3(f.x - w.x, f.y - w.y, f.z - w.z) < 1600 });
    return true;
  }

  /** A blast near a whale glitches it. LOCAL position. */
  blastAt(p: THREE.Vector3, radius: number): void {
    for (const w of this.list) {
      if (w.glitch > 0) continue;
      const d = len3(p.x - w.x, p.y - w.y, p.z - w.z);
      if (d < LEN * 0.55 + radius) this.glitch(w);
    }
  }

  /** The whale nearest to an ABSOLUTE point (±2 cells) and its ABSOLUTE pose now (heading in degrees, 0 = north). */
  locate(ax: number, az: number): { key: string; x: number; y: number; z: number; heading: number; color: number } | null {
    const ci = Math.floor(ax / WHALE_CELL);
    const cj = Math.floor(az / WHALE_CELL);
    let best: Whale | null = null;
    let bd = Infinity;
    for (let i = ci - 2; i <= ci + 2; i++) {
      for (let j = cj - 2; j <= cj + 2; j++) {
        const w = this.whaleAt(i, j);
        if (!w) continue;
        const d = len2(w.hx - ax, w.hz - az);
        if (d < bd) {
          bd = d;
          best = w;
        }
      }
    }
    if (!best) return null;
    const w = best;
    const t = GLOBAL_UNIFORMS.uTime.value as number;
    const th = w.phase + t * w.omega;
    const ca = Math.cos(w.rot);
    const sa = Math.sin(w.rot);
    const ex = w.a * Math.cos(th);
    const ez = w.b * Math.sin(th);
    const vx0 = -w.a * Math.sin(th) * w.omega;
    const vz0 = w.b * Math.cos(th) * w.omega;
    const vx = ca * vx0 - sa * vz0;
    const vz = sa * vx0 + ca * vz0;
    return {
      key: w.key, x: w.hx + ca * ex - sa * ez, y: w.hy + w.alt + 60 * Math.sin(th * 2), z: w.hz + sa * ex + ca * ez,
      heading: ((Math.atan2(vx, -vz) * 180) / Math.PI + 360) % 360, color: NEON_DISTRICT_COLORS[w.district],
    };
  }

  /** The nearest whale to a LOCAL point (null when none swims near). */
  nearest(p: THREE.Vector3): Whale | null {
    let best: Whale | null = null;
    let bd = Infinity;
    for (const w of this.list) {
      const d = len2(w.x - p.x, w.z - p.z);
      if (d < bd) {
        bd = d;
        best = w;
      }
    }
    return best;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
