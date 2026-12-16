import * as THREE from 'three';
import type { ModelPart, ModelRecipe } from '../biomes/types';

/**
 * W03 · the LEAF half of the model recipes (imports three + types only, never a builder and never recipe.ts): what
 * builders need (`defineModelBuilder`, `partsGeometry`, `randFor`). recipe.ts globs ./builders/*.ts and the
 * builders import THIS module, so there is no import cycle: a feature may import a builder directly without
 * reordering anything at boot (v350–v355 stopped at the loading screen when builders imported recipe.ts).
 * Constants that live code shares with a builder go in a leaf next to this file (farmDims, logGeo, lookoutGeo,
 * lanternDims), not in builders/.
 */

/**
 * A named builder (`src/terrain/models/builders/<name>.ts`): `import { defineModelBuilder } from '../parts'` then
 * `export default defineModelBuilder('violetTree', (recipe, lod, rand) => geometry)`. Builders import this leaf, never
 * recipe.ts; live code imports shared constants from a leaf beside it, never a builder.
 */
export type ModelBuilderFn = (recipe: ModelRecipe, lod: 0 | 1 | 2, rand: () => number) => THREE.BufferGeometry;
export interface ModelBuilder {
  name: string;
  build: ModelBuilderFn;
}
export function defineModelBuilder(name: string, build: ModelBuilderFn): ModelBuilder {
  return { name, build };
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
