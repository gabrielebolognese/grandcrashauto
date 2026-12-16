import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * B26 · Unit geometries of the neon titans (built once, shared, disposed with the feature). They are PARAMETER
 * grids: the vertex shaders (material.ts) turn them into the actual shapes from per-instance attributes, so every
 * titan of every size is the same few buffers. Bounding spheres are meaningless: meshes using them disable frustum
 * culling (the forest is huge anyway and the counts are small).
 */

/** Trunk segment: N around (+ seam column, `aU` 0..1) × rows v 0..1 (position = (cos, v, sin)), + bottom / top caps
 *  (`aCap` 1, rim at k = 1, centre k = 0). */
export function trunkGeometry(N = 24, rows = 4): THREE.BufferGeometry {
  const pos: number[] = [];
  const au: number[] = [];
  const cap: number[] = [];
  const idx: number[] = [];
  const C = N + 1;
  for (let r = 0; r <= rows; r++) {
    const v = r / rows;
    for (let i = 0; i <= N; i++) {
      const a = (i / N) * Math.PI * 2;
      pos.push(Math.cos(a), v, Math.sin(a));
      au.push(i / N);
      cap.push(0);
    }
  }
  for (let r = 0; r < rows; r++)
    for (let i = 0; i < N; i++) {
      const a = r * C + i;
      const b = a + 1;
      const c = a + C;
      const d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  // caps (glowing heartwood when a segment is torn off)
  for (const v of [0, 1]) {
    const c0 = pos.length / 3;
    pos.push(0, v, 0);
    au.push(0);
    cap.push(1);
    for (let i = 0; i <= N; i++) {
      const a = (i / N) * Math.PI * 2;
      pos.push(Math.cos(a), v, Math.sin(a));
      au.push(i / N);
      cap.push(1);
    }
    for (let i = 0; i < N; i++) {
      if (v === 0) idx.push(c0, c0 + 1 + i, c0 + 2 + i);
      else idx.push(c0, c0 + 2 + i, c0 + 1 + i);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aU', new THREE.Float32BufferAttribute(au, 1));
  g.setAttribute('aCap', new THREE.Float32BufferAttribute(cap, 1));
  g.setIndex(idx);
  return g;
}

/** Root arch / cage rib: tube grid, position = (t along, cos, sin) around, `aU` around 0..1. */
export function rootGeometry(along = 12, around = 6): THREE.BufferGeometry {
  const pos: number[] = [];
  const au: number[] = [];
  const idx: number[] = [];
  const C = around + 1;
  for (let s = 0; s <= along; s++) {
    const t = s / along;
    for (let i = 0; i <= around; i++) {
      const a = (i / around) * Math.PI * 2;
      pos.push(t, Math.cos(a), Math.sin(a));
      au.push(i / around);
    }
  }
  for (let s = 0; s < along; s++)
    for (let i = 0; i < around; i++) {
      const a = s * C + i;
      const b = a + 1;
      const c = a + C;
      const d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aU', new THREE.Float32BufferAttribute(au, 1));
  g.setIndex(idx);
  return g;
}

/** Petal fan: `petals` petals × (nu along × nw across), position = (u, w, petal index). */
export function tierGeometry(petals = 40, nu = 5, nw = 3): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  for (let p = 0; p < petals; p++) {
    const b = pos.length / 3;
    for (let i = 0; i < nu; i++) {
      const u = i / (nu - 1);
      for (let j = 0; j < nw; j++) pos.push(u, (j / (nw - 1)) * 2 - 1, p);
    }
    for (let i = 0; i < nu - 1; i++)
      for (let j = 0; j < nw - 1; j++) {
        const a = b + i * nw + j;
        const c = a + nw;
        idx.push(a, c, a + 1, a + 1, c, c + 1);
      }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}

/** One loose petal (gliders): position = (u, w, 0). */
export function petalGeometry(nu = 7, nw = 3): THREE.BufferGeometry {
  return tierGeometry(1, nu, nw);
}

/** Light-vine ribbon: position = (side ±1, s 0..1 down, 0). */
export function vineGeometry(segs = 12): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= segs; i++) {
    const s = i / segs;
    pos.push(-1, s, 0, 1, s, 0);
  }
  for (let i = 0; i < segs; i++) {
    const a = i * 2;
    idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}

/** Seed pod (unit sphere, the shader stretches + ribs it). */
export function podGeometry(): THREE.BufferGeometry {
  return new THREE.IcosahedronGeometry(1, 1);
}

/** Mushroom of height 1: stem, cap dome, gills (`aPart` 0 / 1 / 2). */
export function shroomGeometry(): THREE.BufferGeometry {
  const seg = 10;
  const part = (pts: [number, number][], id: number): THREE.BufferGeometry => {
    const g = new THREE.LatheGeometry(pts.map(([x, y]) => new THREE.Vector2(x, y)), seg);
    g.deleteAttribute('uv');
    const n = g.getAttribute('position').count;
    g.setAttribute('aPart', new THREE.Float32BufferAttribute(new Array(n).fill(id), 1));
    return g;
  };
  const stem = part([[0.11, 0], [0.095, 0.2], [0.08, 0.45], [0.075, 0.7]], 0);
  const cap = part([[0.5, 0.64], [0.47, 0.75], [0.38, 0.86], [0.24, 0.95], [0.0, 1.0]], 1);
  const gills = part([[0.07, 0.69], [0.28, 0.67], [0.5, 0.635]], 2);
  const g = mergeGeometries([stem, cap, gills], false);
  stem.dispose();
  cap.dispose();
  gills.dispose();
  return g ?? new THREE.SphereGeometry(0.5, 8, 6);
}

/**
 * The whole low-poly tree (LOD1, ~640 triangles): trunk (`aK` 0: position = (cos, v, sin), aU), six petal cones (aK
 * 1..6: (cos, u, sin), u = 0 hub … 1 rim), four root arches (aK 10..13: (t, cos, sin), aU).
 */
export function lod1Geometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const kk: number[] = [];
  const au: number[] = [];
  const idx: number[] = [];
  const grid = (k: number, cols: number, rows: number, fn: (i: number, r: number) => [number, number, number, number]) => {
    const b = pos.length / 3;
    for (let r = 0; r <= rows; r++)
      for (let i = 0; i <= cols; i++) {
        const [x, y, z, u] = fn(i, r);
        pos.push(x, y, z);
        kk.push(k);
        au.push(u);
      }
    const C = cols + 1;
    for (let r = 0; r < rows; r++)
      for (let i = 0; i < cols; i++) {
        const a = b + r * C + i;
        idx.push(a, a + C, a + 1, a + 1, a + C, a + C + 1);
      }
  };
  // trunk: 8 around × 4 rows
  grid(0, 8, 4, (i, r) => {
    const a = (i / 8) * Math.PI * 2;
    return [Math.cos(a), r / 4, Math.sin(a), i / 8];
  });
  // tiers: 16 around × 2 rows (hub → mid → rim)
  for (let t = 0; t < 6; t++)
    grid(1 + t, 16, 2, (i, r) => {
      const a = (i / 16) * Math.PI * 2;
      return [Math.cos(a), r / 2, Math.sin(a), i / 16];
    });
  // roots: 6 along × 4 around
  for (let q = 0; q < 4; q++)
    grid(10 + q, 4, 6, (i, r) => {
      const a = (i / 4) * Math.PI * 2;
      return [r / 6, Math.cos(a), Math.sin(a), i / 4];
    });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aK', new THREE.Float32BufferAttribute(kk, 1));
  g.setAttribute('aU', new THREE.Float32BufferAttribute(au, 1));
  g.setIndex(idx);
  return g;
}

/** Impostor quad: x −1..1, y 0..1. */
export function impostorGeometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, 0, 0, 1, 0, 0, 1, 1, 0, -1, 1, 0], 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  return g;
}
