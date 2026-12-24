import * as THREE from 'three';
import { addUpdateRange } from '../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { ACROSS, LavaChunks } from './LavaChunks';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';

/**
 * E07 · the lava ribbons: ONE preallocated dynamic mesh for every lobe of every source. A ring of rows (ACROSS vertices
 * across the flow each); a row links to the row behind it (same lobe), its quads are written with the row. When the
 * ring wraps, the oldest row is recycled and the row that hung on it is cut loose (its quads go degenerate).
 * Per-vertex `aLava` = (side −1..1, birth time on the lava clock, tag = generation·4 + source slot): the shader ages
 * every row on its own (fresh = bright orange-yellow, crust plates with glowing cracks after ~8 s, black basalt after
 * ~90 s), slowed while its source still feeds the channel (`uFed[slot]` = (fed 0..1, generation)). Patterns use
 * ABSOLUTE coordinates (world + uOrigin). The mesh is a top-level scene child: core's floating origin moves it, the
 * vertices are written relative to its position. CPU copy per row (ABSOLUTE centre, flow dir, half width, birth,
 * tag, y) answers `hotAt()` for contact.
 * E07-b: cooled rows MERGE into static per-source chunks (LavaChunks): the row's owner becomes MERGED (−1), its ring
 * quads go, its vertices stay in the ring (the hot row that hangs on it still draws its quads to them) until the ring
 * recycles the slot. The merge pass also rebuilds the hot rows' bounding box (cheap early-out for `hotAt`).
 */

export { ACROSS };
const QUADS = ACROSS - 1;
const IPR = QUADS * 6; // indices per row
/** Per-row CPU record: ax, az, dx, dz, hw, birth, tag, y. */
export const RS = 8;
/** Owner marker of a row whose copy lives in a basalt chunk. */
const MERGED = -1;

const VS = /* glsl */ `
attribute vec3 aLava;
uniform float uLavaT;
uniform vec2 uFed[4];
uniform vec3 uOrigin;
varying float vSide;
varying float vAge;
varying vec3 vAbs;
varying float vDist;
varying float vY;
${FAR_SQUASH_PARS}
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  // ride over the coarser far terrain tiles
  float d0 = length((viewMatrix * wp).xyz);
  wp.y += d0 * 0.003;
  float tag = aLava.z + 0.5;
  int slot = int(mod(tag, 4.0));
  float gen = floor(tag / 4.0);
  vec2 f = uFed[slot];
  float fed = abs(f.y - gen) < 0.5 ? f.x : 0.0;
  float age = max(0.0, uLavaT - aLava.y) * (1.0 - 0.88 * fed);
  age += aLava.x * aLava.x * 5.0; // the edges crust first
  vAge = age;
  vSide = aLava.x;
  vAbs = wp.xyz + uOrigin;
  vY = wp.y;
  vec4 mv = viewMatrix * wp;
  vDist = length(mv.xyz);
  gl_Position = projectionMatrix * farSquash(mv);
}`;

const FS = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec3 uFogColor;
uniform float uFogFar;
varying float vSide;
varying float vAge;
varying vec3 vAbs;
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
float plates(vec2 x) {
  vec2 n = floor(x);
  vec2 f = fract(x);
  float d1 = 8.0;
  float d2 = 8.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 g = vec2(float(i), float(j));
      vec2 o = 0.5 + 0.4 * (lh2(n + g) - 0.5) * 2.0;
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
  // keep the patterns small numbers (absolute coords can be 100 km): wrap at 4096 m, seams hide under the crust
  vec2 p = mod(vAbs.xz, 4096.0);
  float en = lnoise(p * 0.07) * 0.6 + lnoise(p * 0.23) * 0.3;
  if (abs(vSide) > 0.66 + en * 0.42) discard; // lobed, toed edges
  float age = vAge;
  float t = uTime;
  float crust = smoothstep(3.0, 13.0, age);
  float cold = smoothstep(35.0, 90.0, age);
  vec2 q = p * 0.2 + vec2(lnoise(p * 0.05), lnoise(p * 0.05 + 7.3)) * 1.6;
  float e = plates(q);
  float crack = 1.0 - smoothstep(0.015, 0.05 + 0.14 * (1.0 - crust), e);
  float fine = lnoise(p * 0.6);
  float churn = lnoise(p * 0.12 + vec2(t * 0.35, -t * 0.27)) * 0.7 + lnoise(p * 0.45 - vec2(t * 0.6, t * 0.4)) * 0.3;
  // fresh: a molten skin, yellow where it churns
  vec3 fresh = mix(vec3(1.0, 0.24, 0.03), vec3(1.0, 0.72, 0.26), smoothstep(0.35, 0.85, churn)) * (2.4 + 0.8 * churn);
  float lit = 1.0 - 0.65 * uNight;
  vec3 crustC = mix(vec3(0.05, 0.034, 0.03), vec3(0.13, 0.075, 0.05), fine) * lit;
  float edgeHot = 1.0 - smoothstep(0.3, 0.75, abs(vSide));
  vec3 cracks = mix(vec3(1.0, 0.18, 0.02), vec3(1.0, 0.5, 0.12), edgeHot) * crack * (2.2 - 1.2 * smoothstep(8.0, 40.0, age));
  vec3 col = mix(fresh, crustC + cracks * (1.0 - cold), crust);
  // cold basalt: blue-black, a faint glassy sheen on the ropes
  vec3 basalt = (vec3(0.028, 0.028, 0.034) + vec3(0.05) * pow(fine, 6.0)) * lit;
  col = mix(col, basalt + cracks * 0.15 * (1.0 - smoothstep(60.0, 120.0, age)), cold);
  float hz = hazeAmount(vDist, cameraPosition.y, vY, uFogFar);
  float glowK = max(0.0, 1.0 - crust) + crack * (1.0 - cold);
  col = mix(col, uFogColor, hz * (1.0 - 0.6 * min(1.0, glowK)));
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

export class LavaMesh {
  readonly mesh: THREE.Mesh;
  readonly cap: number;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly pos: THREE.BufferAttribute;
  private readonly dat: THREE.BufferAttribute;
  private readonly idx: THREE.BufferAttribute;
  /** Row linked behind this one (-1 none) / the row that hangs on it (-1 none). */
  private readonly prevOf: Int32Array;
  private readonly nextOf: Int32Array;
  /** Owner lobe uid of each row (0 = free, −1 = merged into a chunk). */
  readonly owner: Float64Array;
  /** CPU records (RS floats per row). */
  readonly rec: Float64Array;
  private head = 0;
  /** Highest row index ever written + 1 (draw range). */
  private top = 0;
  /** Live rows. */
  used = 0;
  readonly uLavaT = { value: 0 };
  readonly fed: THREE.Vector2[] = [new THREE.Vector2(), new THREE.Vector2(), new THREE.Vector2(), new THREE.Vector2()];
  /** Static basalt chunks (one per source). */
  readonly chunks: LavaChunks;
  /** Rows merged so far (session). */
  merged = 0;
  /** Per ring row: serial of the chunk holding its merged copy (0 none) and its base vertex there. */
  private readonly chunkSerial: Float64Array;
  private readonly chunkBase: Int32Array;
  /** ABSOLUTE bounding box of the live (unmerged) rows: hotAt's early-out. */
  private bx0 = Infinity;
  private bz0 = Infinity;
  private bx1 = -Infinity;
  private bz1 = -Infinity;

  constructor(private readonly ctx: GameContext, rows: number) {
    const cap = (this.cap = Math.max(64, rows | 0));
    const g = (this.geo = new THREE.BufferGeometry());
    this.pos = new THREE.BufferAttribute(new Float32Array(cap * ACROSS * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.dat = new THREE.BufferAttribute(new Float32Array(cap * ACROSS * 3), 3).setUsage(THREE.DynamicDrawUsage);
    const big = cap * ACROSS > 65535;
    this.idx = new THREE.BufferAttribute(big ? new Uint32Array(cap * IPR) : new Uint16Array(cap * IPR), 1).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.pos);
    g.setAttribute('aLava', this.dat);
    g.setIndex(this.idx);
    g.setDrawRange(0, 0);
    this.prevOf = new Int32Array(cap).fill(-1);
    this.nextOf = new Int32Array(cap).fill(-1);
    this.owner = new Float64Array(cap);
    this.rec = new Float64Array(cap * RS);
    this.chunkSerial = new Float64Array(cap);
    this.chunkBase = new Int32Array(cap);
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'lava.ribbon',
      vertexShader: VS,
      fragmentShader: FS,
      uniforms: {
        uTime: G.uTime,
        uNight: G.uNight,
        uFogColor: G.uFogColor,
        uFogFar: G.uFogFar,
        uOrigin: G.uOrigin,
        uTSquash: HORIZON_UNIFORMS.uTSquash,
        uTHaze: HORIZON_UNIFORMS.uTHaze,
        uHHaze: HORIZON_UNIFORMS.uHHaze,
        uLavaT: this.uLavaT,
        uFed: { value: this.fed },
      },
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });
    const m = (this.mesh = new THREE.Mesh(g, this.mat));
    m.name = 'lava.ribbons';
    m.frustumCulled = false;
    m.visible = false;
    m.userData.owner = 'lava';
    m.receiveShadow = false;
    m.castShadow = false;
    this.chunks = new LavaChunks(ctx, this.mat, 8);
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat, geometry: this.geo }]);
  }

  /** A fresh row for lobe `uid` (recycles the oldest; its follower is cut loose). */
  alloc(uid: number): number {
    const r = this.head;
    this.head = (this.head + 1) % this.cap;
    if (this.owner[r] !== 0) this.kill(r);
    this.owner[r] = uid;
    this.chunkSerial[r] = 0;
    this.prevOf[r] = -1;
    this.nextOf[r] = -1;
    this.used++;
    if (r + 1 > this.top) {
      this.top = r + 1;
      this.geo.setDrawRange(0, this.top * IPR);
    }
    this.mesh.visible = true;
    return r;
  }

  private kill(r: number): void {
    const n = this.nextOf[r];
    if (n >= 0 && this.prevOf[n] === r) {
      this.prevOf[n] = -1;
      this.zeroIdx(n);
    }
    const p = this.prevOf[r];
    if (p >= 0 && this.nextOf[p] === r) this.nextOf[p] = -1;
    if (this.owner[r] > 0) this.used = Math.max(0, this.used - 1);
    this.owner[r] = 0;
    this.chunkSerial[r] = 0;
    this.zeroIdx(r);
  }

  private zeroIdx(r: number): void {
    const a = this.idx.array as Uint16Array;
    a.fill(0, r * IPR, r * IPR + IPR);
    addUpdateRange(this.idx, r * IPR, IPR);
    this.idx.needsUpdate = true;
  }

  /** Link row r behind `prev` (same lobe) — or start a strip (prev = -1). */
  link(r: number, prev: number): void {
    this.prevOf[r] = prev;
    if (prev >= 0) this.nextOf[prev] = r;
    const a = this.idx.array as Uint16Array;
    const o = r * IPR;
    if (prev < 0 || this.owner[prev] === 0) {
      this.prevOf[r] = -1;
      a.fill(0, o, o + IPR);
    } else {
      for (let j = 0; j < QUADS; j++) {
        const a0 = prev * ACROSS + j, a1 = a0 + 1;
        const b0 = r * ACROSS + j, b1 = b0 + 1;
        const k = o + j * 6;
        a[k] = a0;
        a[k + 1] = b0;
        a[k + 2] = a1;
        a[k + 3] = a1;
        a[k + 4] = b0;
        a[k + 5] = b1;
      }
    }
    addUpdateRange(this.idx, o, IPR);
    this.idx.needsUpdate = true;
  }

  /** Vertex j of row r (LOCAL). */
  vertex(r: number, j: number, out: THREE.Vector3): THREE.Vector3 {
    const P = this.pos.array as Float32Array;
    const o = (r * ACROSS + j) * 3;
    const mp = this.mesh.position;
    return out.set(P[o] + mp.x, P[o + 1] + mp.y, P[o + 2] + mp.z);
  }

  /**
   * Write row r: centre (ABSOLUTE ax, az), flow dir (dx, dz), half width hw, heights ys[ACROSS] (LOCAL y, already
   * lifted), birth (lava clock), tag.
   */
  write(r: number, ax: number, az: number, dx: number, dz: number, hw: number, ys: Float64Array, birth: number, tag: number): void {
    const off = this.ctx.origin.offset;
    const mp = this.mesh.position;
    const P = this.pos.array as Float32Array;
    const D = this.dat.array as Float32Array;
    const px = -dz, pz = dx; // across
    const bx = ax - off.x - mp.x, bz = az - off.z - mp.z;
    let o = r * ACROSS * 3;
    for (let j = 0; j < ACROSS; j++, o += 3) {
      const s = (j / (ACROSS - 1)) * 2 - 1;
      P[o] = bx + px * s * hw;
      P[o + 1] = ys[j] - mp.y;
      P[o + 2] = bz + pz * s * hw;
      D[o] = s;
      D[o + 1] = birth;
      D[o + 2] = tag;
    }
    addUpdateRange(this.pos, r * ACROSS * 3, ACROSS * 3);
    addUpdateRange(this.dat, r * ACROSS * 3, ACROSS * 3);
    this.pos.needsUpdate = true;
    this.dat.needsUpdate = true;
    const R = this.rec;
    const k = r * RS;
    R[k] = ax;
    R[k + 1] = az;
    R[k + 2] = dx;
    R[k + 3] = dz;
    R[k + 4] = hw;
    R[k + 5] = birth;
    R[k + 6] = tag;
    R[k + 7] = ys[ACROSS >> 1];
    if (ax - hw < this.bx0) this.bx0 = ax - hw;
    if (ax + hw > this.bx1) this.bx1 = ax + hw;
    if (az - hw < this.bz0) this.bz0 = az - hw;
    if (az + hw > this.bz1) this.bz1 = az + hw;
  }

  /**
   * Merge every row whose effective age reached `minAge` into its source's basalt chunk (ring order = oldest first,
   * so a chain merges in one pass and every row finds the row behind it already merged). Rebuilds the hot box.
   * Returns the rows merged.
   */
  mergeCooled(minAge: number, fedAge: (tag: number, age: number) => number): number {
    const R = this.rec;
    const now = this.uLavaT.value;
    let n = 0, i0 = this.cap, i1 = -1;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    const cap = this.cap;
    for (let i = 0; i < cap; i++) {
      const r = (this.head + i) % cap;
      if (this.owner[r] <= 0) continue;
      const k = r * RS;
      if (fedAge(R[k + 6], now - R[k + 5]) >= minAge) {
        this.mergeRow(r);
        n++;
        if (r < i0) i0 = r;
        if (r > i1) i1 = r;
        continue;
      }
      const hw = R[k + 4];
      if (R[k] - hw < x0) x0 = R[k] - hw;
      if (R[k] + hw > x1) x1 = R[k] + hw;
      if (R[k + 1] - hw < z0) z0 = R[k + 1] - hw;
      if (R[k + 1] + hw > z1) z1 = R[k + 1] + hw;
    }
    this.bx0 = x0;
    this.bz0 = z0;
    this.bx1 = x1;
    this.bz1 = z1;
    if (n > 0) {
      // the merged rows' ring quads were zeroed in place: ONE upload range for all of them
      addUpdateRange(this.idx, i0 * IPR, (i1 - i0 + 1) * IPR);
      this.idx.needsUpdate = true;
      this.chunks.flush();
      this.merged += n;
    }
    return n;
  }

  private mergeRow(r: number): void {
    const P = this.pos.array as Float32Array;
    const D = this.dat.array as Float32Array;
    const mp = this.mesh.position;
    const o = r * ACROSS * 3;
    const mid = o + (ACROSS >> 1) * 3;
    const ch = this.chunks.target(this.rec[r * RS + 6], 2, P[mid] + mp.x, 0, P[mid + 2] + mp.z);
    // the row behind (already merged: ring order) joins it in the chunk; a full / evicted chunk gets a copy of it
    const p = this.prevOf[r];
    let pb = -1;
    if (p >= 0 && this.owner[p] === MERGED && this.nextOf[p] === r) {
      if (this.chunkSerial[p] === ch.serial) pb = this.chunkBase[p];
      else pb = ch.pushRow(P, D, p * ACROSS * 3, mp);
    }
    const b = ch.pushRow(P, D, o, mp);
    if (pb >= 0) ch.quads(pb, b);
    this.chunkSerial[r] = ch.serial;
    this.chunkBase[r] = b;
    this.owner[r] = MERGED;
    this.used = Math.max(0, this.used - 1);
    (this.idx.array as Uint16Array).fill(0, r * IPR, r * IPR + IPR);
  }

  /**
   * Up to `max` rows younger than `maxAge` (effective) within `range` m of the LOCAL point (x, z), written to `out`.
   * Returns the count. (Heat shimmer candidates.)
   */
  hotNear(x: number, z: number, range: number, maxAge: number, fedAge: (tag: number, age: number) => number, out: Int32Array): number {
    if (this.used === 0) return 0;
    const off = this.ctx.origin.offset;
    const ax = x + off.x, az = z + off.z;
    if (ax < this.bx0 - range || ax > this.bx1 + range || az < this.bz0 - range || az > this.bz1 + range) return 0;
    const R = this.rec;
    const now = this.uLavaT.value;
    const r2 = range * range;
    let n = 0;
    const top = this.top;
    const r0 = (Math.random() * top) | 0; // random start: no bias toward low ring slots when more rows qualify
    for (let i = 0; i < top && n < out.length; i++) {
      const r = (r0 + i) % top;
      if (this.owner[r] <= 0) continue;
      const k = r * RS;
      const dx = R[k] - ax, dz = R[k + 1] - az;
      if (dx * dx + dz * dz > r2) continue;
      if (fedAge(R[k + 6], now - R[k + 5]) > maxAge) continue;
      out[n++] = r;
    }
    return n;
  }

  /**
   * Hot lava under an ABSOLUTE point: the lava surface y (LOCAL) of the youngest hot row covering it, else NaN.
   * `fedAge(tag, age)` maps a row's raw age to its effective age (the channel stays hot while fed).
   */
  hotAt(ax: number, az: number, hotAge: number, spacing: number, fedAge: (tag: number, age: number) => number): number {
    if (this.used === 0) return NaN;
    if (ax < this.bx0 - spacing || ax > this.bx1 + spacing || az < this.bz0 - spacing || az > this.bz1 + spacing) return NaN;
    const R = this.rec;
    const now = this.uLavaT.value;
    const half = spacing * 0.75;
    let best = NaN, bestAge = hotAge;
    for (let r = 0; r < this.top; r++) {
      if (this.owner[r] <= 0) continue;
      const k = r * RS;
      const rx = ax - R[k], rz = az - R[k + 1];
      const hw = R[k + 4];
      if (rx * rx + rz * rz > (hw + half) * (hw + half)) continue;
      const along = rx * R[k + 2] + rz * R[k + 3];
      if (along > half || along < -half) continue;
      const across = Math.abs(-rx * R[k + 3] + rz * R[k + 2]);
      if (across > hw * 0.8) continue;
      const age = fedAge(R[k + 6], now - R[k + 5]);
      if (age < bestAge) {
        bestAge = age;
        best = R[k + 7];
      }
    }
    return best;
  }

  /** Remove every row (world restore). */
  clear(): void {
    this.owner.fill(0);
    this.chunkSerial.fill(0);
    this.chunks.clear();
    this.bx0 = this.bz0 = Infinity;
    this.bx1 = this.bz1 = -Infinity;
    this.prevOf.fill(-1);
    this.nextOf.fill(-1);
    (this.idx.array as Uint16Array).fill(0);
    this.idx.clearUpdateRanges();
    this.idx.needsUpdate = true;
    this.head = 0;
    this.top = 0;
    this.used = 0;
    this.geo.setDrawRange(0, 0);
    this.mesh.visible = false;
  }

  dispose(): void {
    this.chunks.clear();
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
