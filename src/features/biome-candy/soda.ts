import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { SODA, fizzField, sodaFlavour } from '../../terrain/candy/kit';
import { sampleBiome } from '../../terrain/gen/field';
import { lakeAt, lakeAtCell, lakeWobble, type Lake } from '../../terrain/gen/height';
import { noiseFor } from '../../terrain/gen/noise';
import { CC } from './config';

/**
 * B18 · soda lakes. Every lake whose centre lies in the sugarlands is soda: cola, lime or berry by its key. The terrain
 * draws lakes in the camera biome's water colour (chocolate here, so the rivers read as chocolate); this module lays a
 * fizzing soda surface over each candy lake within `sodaRadius`, with EXACTLY the terrain's shoreline (same 48-gon,
 * same `lakeWobble`): ONE merged mesh for all of them (rebuilt when the set changes), bubbles rising and popping in the
 * fragment shader (absolute-position cells: no jump on an origin shift), a foam line at the shore, and up to 4
 * eruption boils (`uErupt`: LOCAL x, z, radius, strength) the geysers write.
 * The lake scan is incremental (≤ 8 lattice cells per frame: a cold cell runs 17 height probes).
 */

export interface SodaLake {
  key: number;
  L: Lake;
  flavour: number;
  /** ABSOLUTE centre and the mean shoreline radius (m). */
  ax: number;
  az: number;
  r0: number;
  level: number;
  name: string;
  /** Game-time seconds until an automatic eruption may fire again. */
  cool: number;
  /** Fizz Lake: a geyser field (small spouts all the time, a big eruption on its own every ~minute). */
  field: boolean;
  /** Geyser field timers (s): next spout, next big eruption. */
  spoutT: number;
  bigT: number;
}

const SEG = 48;
const UP = 0.22;
let candyIx = -2;

/** The sugarlands own this ABSOLUTE point (dominant biome). */
export function candyAt(ax: number, az: number): boolean {
  if (candyIx === -2) candyIx = biomeIndexOf('candy');
  return candyIx >= 0 && sampleBiome(ax, az, CONFIG.game.seed).a === candyIx;
}

const ERUPT_N = 4;

export class SodaLakes {
  readonly lakes = new Map<number, SodaLake>();
  /** Every soda lake record handed out (cooldowns live here), pruned past 256. */
  private recs = new Map<number, SodaLake>();
  /** key → soda (true) or not (false); kept across scans (pure from the seed). */
  private sodaOf = new Map<number, boolean>();
  readonly mesh: THREE.Mesh;
  private readonly mat: THREE.MeshStandardMaterial;
  readonly uErupt: { value: THREE.Vector4[] } = { value: Array.from({ length: ERUPT_N }, () => new THREE.Vector4()) };
  private scanT = 0;
  /** Incremental scan: cell range, cursor, keys found this pass. */
  private cur = { i0: 0, i1: -1, j0: 0, j1: -1, i: 0, j: 0, active: false };
  private found = new Map<number, Lake>();
  private seed = NaN;
  stats = { lakes: 0, rebuilds: 0 };

  constructor(private ctx: GameContext) {
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.16, metalness: 0.05, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
    mat.name = 'candy.soda';
    const uErupt = this.uErupt;
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
      sh.uniforms.uOrigin = GLOBAL_UNIFORMS.uOrigin;
      sh.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
      sh.uniforms.uErupt = uErupt;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aRim;\nvarying float vRim;\nvarying vec3 vSodaW;')
        .replace('#include <project_vertex>', '#include <project_vertex>\nvRim = aRim;\nvSodaW = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      sh.fragmentShader = sh.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
uniform float uTime;
uniform float uNight;
uniform vec3 uOrigin;
uniform vec4 uErupt[${ERUPT_N}];
varying float vRim;
varying vec3 vSodaW;
float sodaBubble(vec2 ap, float cellSize, float speed, float seed) {
  vec2 cell = floor(ap / cellSize);
  vec2 f = fract(ap / cellSize) - 0.5;
  float h = fract(sin(dot(cell, vec2(127.1, 311.7)) + seed) * 43758.5453);
  float ph = fract(uTime * speed * (0.5 + h) + h * 7.0);
  vec2 o = vec2(fract(h * 13.7), fract(h * 71.3)) - 0.5;
  float d = length(f - o * 0.5);
  float br = 0.05 + 0.25 * ph;
  return smoothstep(0.06, 0.0, abs(d - br)) * (1.0 - ph) * step(0.3, h);
}`,
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
{
  vec2 ap = vSodaW.xz + uOrigin.xz;
  float fizz = sodaBubble(ap, 2.4, 0.45, 0.0) + 0.7 * sodaBubble(ap + 0.37, 0.9, 0.8, 3.1);
  float foam = smoothstep(0.86, 1.0, vRim) * (0.55 + 0.45 * sin(ap.x * 0.9 + ap.y * 0.7 + uTime * 2.0));
  for (int i = 0; i < ${ERUPT_N}; i++) {
    vec4 e = uErupt[i];
    if (e.w > 0.0) {
      float dd = length(vSodaW.xz - e.xy);
      float boil = smoothstep(e.z, e.z * 0.25, dd) * (0.6 + 0.4 * sin(dd * 0.7 - uTime * 7.0));
      foam += e.w * boil;
      fizz *= 1.0 + 2.0 * e.w;
    }
  }
  diffuseColor.rgb *= mix(0.72, 1.0, vRim);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1.0, 0.98, 0.96), clamp(fizz * 0.75 + foam, 0.0, 1.0));
}`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
totalEmissiveRadiance += diffuseColor.rgb * 0.18 * uNight;`,
        );
    };
    mat.customProgramCacheKey = () => 'candy-soda-v1';
    this.mat = mat;
    const geo = new THREE.BufferGeometry();
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.name = 'candy.soda';
    this.mesh.userData.owner = 'candy';
    this.mesh.userData.noOriginShift = true; // rebuilt in LOCAL coords on every originShift
    this.mesh.frustumCulled = true;
    this.mesh.receiveShadow = true;
    this.mesh.visible = false;
  }

  get material(): THREE.Material {
    return this.mat;
  }

  /** Is this lake soda (its centre in the sugarlands)? Cached per key. */
  isSoda(L: Lake): boolean {
    let v = this.sodaOf.get(L.key);
    if (v === undefined) {
      v = candyAt(L.x, L.z);
      if (this.sodaOf.size > 4000) this.sodaOf.clear();
      this.sodaOf.set(L.key, v);
    }
    return v;
  }

  /** The record of a soda lake (made on demand, even outside the overlay radius). */
  record(L: Lake): SodaLake {
    let s = this.recs.get(L.key);
    if (s) return s;
    const seed = CONFIG.game.seed;
    const flavour = sodaFlavour(seed, L.key);
    const field = fizzField(seed, L.key);
    s = { key: L.key, L, flavour, ax: L.x, az: L.z, r0: L.R + 0.5 * L.W, level: L.level, name: field ? `Fizz Lake (${SODA[flavour].name.toLowerCase()})` : `${SODA[flavour].name} Lake`, cool: 0, field, spoutT: 1 + Math.random() * 2, bigT: 20 + Math.random() * 40 };
    if (this.recs.size > 256) {
      for (const [k, v] of this.recs) if (v.cool <= 0 && !this.lakes.has(k)) this.recs.delete(k);
    }
    this.recs.set(L.key, s);
    return s;
  }

  /** The soda lake under a LOCAL point (null = no lake or not soda). */
  lakeAtLocal(x: number, z: number): SodaLake | null {
    const o = this.ctx.origin.offset;
    let L: Lake | null = null;
    try {
      L = lakeAt(x + o.x, z + o.z, CONFIG.game.seed, 1.1);
    } catch {
      L = null;
    }
    if (!L || !this.isSoda(L)) return null;
    return this.record(L);
  }

  /** The nearest soda lake to an ABSOLUTE point within maxR (m): synchronous lattice walk (commands only). */
  nearest(ax: number, az: number, maxR = 16000, fieldOnly = false): SodaLake | null {
    const cell = CONFIG.terrain.lake.cell;
    const seed = CONFIG.game.seed;
    const ci = Math.floor(ax / cell);
    const cj = Math.floor(az / cell);
    const rings = Math.ceil(maxR / cell);
    let best: SodaLake | null = null;
    let bd = maxR;
    for (let k = 0; k <= rings; k++) {
      if (best && k * cell - cell > bd) break;
      for (let j = cj - k; j <= cj + k; j++) {
        for (let i = ci - k; i <= ci + k; i++) {
          if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== k) continue;
          const L = lakeAtCell(seed, i, j);
          if (!L || !this.isSoda(L)) continue;
          if (fieldOnly && !this.record(L).field) continue;
          const d = len2(L.x - ax, L.z - az);
          if (d < bd) {
            bd = d;
            best = this.record(L);
          }
        }
      }
    }
    return best;
  }

  /** Per frame (game time): the incremental scan, cooldowns. near = the sugarlands are around. */
  update(dt: number, near: boolean): void {
    for (const s of this.recs.values()) if (s.cool > 0) s.cool -= dt;
    const seed = CONFIG.game.seed;
    if (seed !== this.seed) {
      this.seed = seed;
      this.sodaOf.clear();
      this.lakes.clear();
      this.recs.clear();
      this.rebuild();
    }
    if (!near) {
      if (this.lakes.size) {
        this.lakes.clear();
        this.rebuild();
      }
      return;
    }
    const c = this.cur;
    if (!c.active) {
      if ((this.scanT -= dt) > 0) return;
      this.scanT = CC.scanEvery;
      const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
      const o = this.ctx.origin.offset;
      const cell = CONFIG.terrain.lake.cell;
      const R = CC.sodaRadius;
      const ax = f.x + o.x;
      const az = f.z + o.z;
      c.i0 = Math.floor((ax - R) / cell);
      c.i1 = Math.floor((ax + R) / cell);
      c.j0 = Math.floor((az - R) / cell);
      c.j1 = Math.floor((az + R) / cell);
      c.i = c.i0;
      c.j = c.j0;
      c.active = true;
      this.found.clear();
    }
    // time-budgeted: a cold lake cell runs ~17 terrain samples
    const t0 = performance.now();
    let k = 0;
    while (c.active && (k++ === 0 || performance.now() - t0 < 0.6)) {
      const L = lakeAtCell(seed, c.i, c.j);
      if (L && this.isSoda(L)) this.found.set(L.key, L);
      if (++c.i > c.i1) {
        c.i = c.i0;
        if (++c.j > c.j1) c.active = false;
      }
    }
    if (c.active) return;
    // pass complete: swap the set when it changed
    let changed = this.found.size !== this.lakes.size;
    if (!changed) for (const k of this.found.keys()) if (!this.lakes.has(k)) changed = true;
    if (!changed) return;
    const keep = new Map<number, SodaLake>();
    for (const [k, L] of this.found) keep.set(k, this.record(L));
    this.lakes.clear();
    for (const [k, v] of keep) this.lakes.set(k, v);
    this.rebuild();
  }

  /** One merged fan per lake in LOCAL coordinates (the terrain's exact shoreline). */
  rebuild(): void {
    const old = this.mesh.geometry;
    const n = this.lakes.size;
    this.stats.lakes = n;
    this.stats.rebuilds++;
    if (!n) {
      this.mesh.visible = false;
      return;
    }
    const nz = noiseFor(CONFIG.game.seed);
    const o = this.ctx.origin.offset;
    const nv = n * SEG * 3;
    const pos = new Float32Array(nv * 3);
    const nor = new Float32Array(nv * 3);
    const col = new Float32Array(nv * 3);
    const rim = new Float32Array(nv);
    const c = new THREE.Color();
    const rx: number[] = new Array(SEG);
    const rz: number[] = new Array(SEG);
    let v = 0;
    for (const s of this.lakes.values()) {
      const L = s.L;
      const r0 = L.R + 0.5 * L.W;
      for (let i = 0; i < SEG; i++) {
        const a = (i / SEG) * Math.PI * 2;
        const px = L.x + Math.cos(a) * r0;
        const pz = L.z + Math.sin(a) * r0;
        const wob = lakeWobble(nz, L, px, pz);
        rx[i] = Math.cos(a) * r0 * wob;
        rz[i] = Math.sin(a) * r0 * wob;
      }
      c.setHex(SODA[s.flavour].color);
      const cx = L.x - o.x;
      const cz = L.z - o.z;
      const y = L.level + UP;
      for (let i = 0; i < SEG; i++) {
        const j = (i + 1) % SEG;
        const pts = [cx, cz, cx + rx[j], cz + rz[j], cx + rx[i], cz + rz[i]];
        for (let k = 0; k < 3; k++) {
          pos[v * 3] = pts[k * 2];
          pos[v * 3 + 1] = y;
          pos[v * 3 + 2] = pts[k * 2 + 1];
          nor[v * 3 + 1] = 1;
          col[v * 3] = c.r;
          col[v * 3 + 1] = c.g;
          col[v * 3 + 2] = c.b;
          rim[v] = k === 0 ? 0 : 1;
          v++;
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setAttribute('aRim', new THREE.BufferAttribute(rim, 1));
    geo.computeBoundingSphere();
    this.mesh.geometry = geo;
    this.mesh.position.set(0, 0, 0);
    this.mesh.visible = true;
    old.dispose();
  }

  /** The eruption boil slots (LOCAL): the geysers write them every frame. */
  setErupt(i: number, x: number, z: number, r: number, k: number): void {
    if (i < 0 || i >= ERUPT_N) return;
    this.uErupt.value[i].set(x, z, r, k);
  }

  onOriginShift(): void {
    if (this.lakes.size) this.rebuild();
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}

export const SODA_ERUPT_SLOTS = ERUPT_N;
