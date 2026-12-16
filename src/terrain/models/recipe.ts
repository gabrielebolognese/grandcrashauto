import * as THREE from 'three';
import type { ModelPart, ModelRecipe } from '../biomes/types';

/**
 * W03 · Model recipes → geometry (MAIN THREAD only: three.js). A recipe is a list of primitives (box, cyl, cone, ico,
 * sphere, torus, lathe, blob) or a named builder (`./builders/<name>.ts`, found by glob: adding a file adds a builder).
 * Output: NON-indexed, flat-shaded (low-poly look like the legacy models), linear vertex colours (position + normal +
 * color, plus `aGlow` for the glow material), origin on the ground, +Y up. LODs: 0 full, 1 ≈ 60 % segments, 2 ≈ 35 %
 * segments with `minor` parts dropped. Deterministic (jitter from a hash of the model key + vertex position).
 */

export interface BuiltModel {
  geometry: THREE.BufferGeometry;
  tris: number;
}

/** A named builder: `export default defineModelBuilder('violetTree', (recipe, lod, rand) => geometry)`. */
export type ModelBuilderFn = (recipe: ModelRecipe, lod: 0 | 1 | 2, rand: () => number) => THREE.BufferGeometry;
export interface ModelBuilder {
  name: string;
  build: ModelBuilderFn;
}
export function defineModelBuilder(name: string, build: ModelBuilderFn): ModelBuilder {
  return { name, build };
}

const builderMods = import.meta.glob<{ default: ModelBuilder }>('./builders/*.ts', { eager: true });
// Builders import this module (defineModelBuilder / partsGeometry): an import cycle. Read their default exports on
// first use, never at import time: when a feature imports a builder directly (B03 lookouts / log piles, B14 lantern
// pods) that builder is still uninitialised while this module evaluates, and reading its `default` threw a TDZ
// ReferenceError that stopped the game at the loading screen.
let BUILDERS: Map<string, ModelBuilderFn> | null = null;
function builders(): Map<string, ModelBuilderFn> {
  if (BUILDERS) return BUILDERS;
  BUILDERS = new Map();
  for (const path of Object.keys(builderMods)) {
    const b = builderMods[path]?.default;
    if (b && typeof b.name === 'string' && typeof b.build === 'function') BUILDERS.set(b.name, b.build);
  }
  return BUILDERS;
}

/** Small deterministic PRNG (mulberry32) from a string key. */
export function randFor(key: string): () => number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619) >>> 0;
  let s = h || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const _c = new THREE.Color();
const _e = new THREE.Euler();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();

function segFor(p: ModelPart, lod: number, def: number): number {
  const s = p.seg ?? def;
  const k = lod === 0 ? 1 : lod === 1 ? 0.6 : 0.35;
  return Math.max(3, Math.round(s * k));
}

/** A primitive as an indexed or non-indexed three.js geometry in part space. */
function primitive(p: ModelPart, lod: number): THREE.BufferGeometry {
  const z = p.size;
  const a = (i: number, d = 1) => (z[i] !== undefined ? z[i] : z[0] ?? d);
  switch (p.prim) {
    case 'box':
      return new THREE.BoxGeometry(a(0), a(1), a(2));
    case 'cyl': {
      const g = new THREE.CylinderGeometry(a(0), a(1), a(2), segFor(p, lod, 7), 1);
      g.translate(0, a(2) / 2, 0); // base at y = 0
      return g;
    }
    case 'cone': {
      const g = new THREE.ConeGeometry(a(0), a(1), segFor(p, lod, 7), 1);
      g.translate(0, a(1) / 2, 0);
      return g;
    }
    case 'sphere': {
      const s = segFor(p, lod, 10);
      const g = new THREE.SphereGeometry(1, s, Math.max(2, Math.round(s * 0.6)));
      g.scale(a(0), a(1), a(2));
      return g;
    }
    case 'torus': {
      const s = segFor(p, lod, 12);
      return new THREE.TorusGeometry(a(0), a(1, 0.2), Math.max(3, Math.round(s / 2)), s);
    }
    case 'lathe': {
      const pts: THREE.Vector2[] = [];
      for (let i = 0; i + 1 < z.length; i += 2) pts.push(new THREE.Vector2(Math.max(0, z[i]), z[i + 1]));
      if (pts.length < 2) pts.push(new THREE.Vector2(0.5, 0), new THREE.Vector2(0, 1));
      return new THREE.LatheGeometry(pts, segFor(p, lod, 8));
    }
    case 'ico':
    case 'blob':
    default: {
      const detail = p.prim === 'blob' ? (lod === 0 ? 1 : 0) : (p.seg ?? 0) > 0 && lod === 0 ? 1 : 0;
      const g = new THREE.IcosahedronGeometry(1, detail);
      g.scale(a(0), a(1), a(2));
      return g;
    }
  }
}

/** Builds one LOD of a recipe. `key` seeds the jitter (use the model key: same shape everywhere). */
export function buildRecipe(recipe: ModelRecipe, lod: 0 | 1 | 2, key: string): BuiltModel {
  const rand = randFor(`${key}#${lod}`);
  if (recipe.builder) {
    const fn = builders().get(recipe.builder);
    if (fn) {
      try {
        const g = fn(recipe, lod, rand);
        return finishBuilt(g, recipe);
      } catch (err) {
        console.warn(`[terrain] model builder "${recipe.builder}" failed for ${key}`, err);
      }
    } else console.warn(`[terrain] model builder "${recipe.builder}" not found (src/terrain/models/builders/${recipe.builder}.ts)`);
  }
  const parts = recipe.parts?.length ? recipe.parts : [{ prim: 'ico', size: [recipe.height * 0.4], at: [0, recipe.height * 0.4, 0], color: 0xff00ff } as ModelPart];
  return finishBuilt(partsGeometry(parts, lod, key, rand, recipe.mat === 'glow'), recipe);
}

/**
 * B02 · primitives → one flat-shaded non-indexed geometry (position, normal, linear colour, + `aGlow` when `glow`):
 * the recipe path, exported for builders that compose parts procedurally (silo, windmill). `rand` = the LOD's PRNG.
 */
export function partsGeometry(parts: ModelPart[], lod: 0 | 1 | 2, key: string, rand: () => number, glow = false): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const col: number[] = [];
  const glw: number[] = [];
  const jkey = randFor(key)();
  for (let pi = 0; pi < parts.length; pi++) {
    const p = parts[pi];
    if (p.minor && lod >= 2) continue;
    let g = primitive(p, lod);
    if (g.index) {
      const ng = g.toNonIndexed();
      g.dispose();
      g = ng;
    }
    const P = g.getAttribute('position') as THREE.BufferAttribute;
    // deterministic jitter: the same corner moves the same way in every triangle (no cracks)
    if (p.jitter && p.jitter > 0) {
      const amp = p.jitter * 0.35;
      for (let i = 0; i < P.count; i++) {
        _v.fromBufferAttribute(P, i);
        const hx = Math.sin(_v.x * 12.9898 + _v.y * 78.233 + _v.z * 37.719 + jkey * 91.7 + pi * 3.1) * 43758.5453;
        const f = 1 + (hx - Math.floor(hx) - 0.5) * 2 * amp;
        P.setXYZ(i, _v.x * f, _v.y * f, _v.z * f);
      }
    }
    _e.set(p.rot?.[0] ?? 0, p.rot?.[1] ?? 0, p.rot?.[2] ?? 0);
    _q.setFromEuler(_e);
    _m.compose(_v.set(p.at?.[0] ?? 0, p.at?.[1] ?? 0, p.at?.[2] ?? 0), _q, _s.set(1, 1, 1));
    g.applyMatrix4(_m);
    g.computeVertexNormals(); // non-indexed → face normals (flat, low-poly)
    const N = g.getAttribute('normal') as THREE.BufferAttribute;
    _c.set(p.color); // sRGB hex → linear working colour (like the legacy models)
    // B14: the glow code rides in the same attribute (aGlow = 2·code + intensity; material.ts decodes it per vertex)
    const gl = Math.max(0, Math.min(1, p.glow ?? 0)) + 2 * Math.max(0, Math.min(15, Math.floor(p.glowCode ?? 0)));
    for (let i = 0; i < P.count; i += 3) {
      // per-face shade: darker undersides + a little random variation (reads as facets)
      const ny = (N.getY(i) + N.getY(i + 1) + N.getY(i + 2)) / 3;
      const k = (0.86 + 0.14 * (ny * 0.5 + 0.5)) * (0.95 + 0.1 * rand());
      for (let v = 0; v < 3; v++) {
        pos.push(P.getX(i + v), P.getY(i + v), P.getZ(i + v));
        nor.push(N.getX(i + v), N.getY(i + v), N.getZ(i + v));
        col.push(_c.r * k, _c.g * k, _c.b * k);
        glw.push(gl);
      }
    }
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  if (glow) out.setAttribute('aGlow', new THREE.Float32BufferAttribute(glw, 1));
  return out;
}

/** Normalise a built geometry: non-indexed, colour + normal present, aGlow iff the glow material. */
function finishBuilt(g: THREE.BufferGeometry, recipe: ModelRecipe): BuiltModel {
  let geo = g;
  if (geo.index) {
    const ng = geo.toNonIndexed();
    geo.dispose();
    geo = ng;
  }
  const n = geo.getAttribute('position').count;
  if (!geo.getAttribute('normal')) geo.computeVertexNormals();
  if (!geo.getAttribute('color')) geo.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(n * 3).fill(1), 3));
  if (recipe.mat === 'glow' && !geo.getAttribute('aGlow')) geo.setAttribute('aGlow', new THREE.Float32BufferAttribute(new Float32Array(n), 1));
  if (recipe.mat !== 'glow' && geo.getAttribute('aGlow')) geo.deleteAttribute('aGlow');
  for (const k of Object.keys(geo.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'color' && k !== 'aGlow') geo.deleteAttribute(k);
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return { geometry: geo, tris: n / 3 };
}
