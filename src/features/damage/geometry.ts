import * as THREE from 'three';
import { Rng } from '../../core/rng';

/**
 * Debris geometries (unit half-size: the instance scale is the piece's FULL size, so every geometry spans
 * [-0.5, 0.5]). Flat-shaded, non-indexed, with a baked per-face shade in `color` (instanceColor multiplies it).
 */

/** Truncated ("chipped") box: 6 octagons (36 tris) + 8 corner triangles = 44 tris. cut = corner chip range. */
export function chippedBox(seed: number, cutMin: number, cutMax: number, thinAxis = -1): THREE.BufferGeometry {
  const rng = new Rng(seed);
  // per corner, cut fraction along each axis (of the half size 0.5)
  const cuts: number[][] = [];
  for (let c = 0; c < 8; c++) {
    const k = [rng.range(cutMin, cutMax), rng.range(cutMin, cutMax), rng.range(cutMin, cutMax)];
    if (thinAxis >= 0) k[thinAxis] = Math.min(k[thinAxis], 0.35);
    cuts.push(k);
  }
  const cornerIdx = (sx: number, sy: number, sz: number) => (sx > 0 ? 1 : 0) | (sy > 0 ? 2 : 0) | (sz > 0 ? 4 : 0);
  // the cut point of corner (sx,sy,sz) that lies on the edge along `axis`
  const cutPoint = (sx: number, sy: number, sz: number, axis: number): THREE.Vector3 => {
    const k = cuts[cornerIdx(sx, sy, sz)];
    const p = new THREE.Vector3(sx, sy, sz).multiplyScalar(0.5);
    const s = [sx, sy, sz][axis];
    p.setComponent(axis, s * 0.5 * (1 - k[axis]));
    return p;
  };
  const pos: number[] = [];
  const col: number[] = [];
  const tri = (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, n: THREE.Vector3, shade: number) => {
    // wind so the triangle faces n
    const e1 = new THREE.Vector3().subVectors(b, a), e2 = new THREE.Vector3().subVectors(c, a);
    const fn = new THREE.Vector3().crossVectors(e1, e2);
    if (fn.dot(n) < 0) [b, c] = [c, b];
    pos.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    for (let i = 0; i < 3; i++) col.push(shade, shade, shade);
  };
  // faces: axis a, sign s; the 4 corners around the face in cyclic order, each contributing its two cut points
  for (let axis = 0; axis < 3; axis++) {
    for (const s of [-1, 1]) {
      const u = (axis + 1) % 3, v = (axis + 2) % 3;
      const ring: THREE.Vector3[] = [];
      const order = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
      for (const [su, sv] of order) {
        const c = [0, 0, 0];
        c[axis] = s;
        c[u] = su;
        c[v] = sv;
        // walking the ring ccw in (u,v): arrive along the v-edge? Points: first the one on the edge toward the
        // previous corner, then toward the next corner. For order (-,-)→(+,-)→(+,+)→(-,+) the incoming edge of
        // corner i runs along u for (+,-) / (-,+) and along v for (-,-) / (+,+).
        const pu = cutPoint(c[0], c[1], c[2], u);
        const pv = cutPoint(c[0], c[1], c[2], v);
        const incomingAlongU = (su > 0 && sv < 0) || (su < 0 && sv > 0);
        if (incomingAlongU) ring.push(pu, pv);
        else ring.push(pv, pu);
      }
      const n = new THREE.Vector3();
      n.setComponent(axis, s);
      const shade = 0.86 + rng.next() * 0.2;
      for (let i = 1; i < ring.length - 1; i++) tri(ring[0], ring[i], ring[i + 1], n, shade);
    }
  }
  // corner triangles
  for (const sx of [-1, 1])
    for (const sy of [-1, 1])
      for (const sz of [-1, 1]) {
        const a = cutPoint(sx, sy, sz, 0), b = cutPoint(sx, sy, sz, 1), c = cutPoint(sx, sy, sz, 2);
        const n = new THREE.Vector3(sx, sy, sz).normalize();
        tri(a, b, c, n, 0.72 + rng.next() * 0.12);
      }
  return finish(pos, col);
}

/** Triangular prism (shard / glass / wedge chunk): 8 tris. */
export function wedge(): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const A = [-0.5, -0.5], B = [0.5, -0.5], C = [-0.12, 0.5];
  const zs = [-0.5, 0.5];
  const P = (xy: number[], z: number) => new THREE.Vector3(xy[0], xy[1], z);
  const push = (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, shade: number, out: THREE.Vector3) => {
    const fn = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
    if (fn.dot(out) < 0) [b, c] = [c, b];
    pos.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    for (let i = 0; i < 3; i++) col.push(shade, shade, shade);
  };
  // caps
  push(P(A, zs[0]), P(B, zs[0]), P(C, zs[0]), 0.9, new THREE.Vector3(0, 0, -1));
  push(P(A, zs[1]), P(B, zs[1]), P(C, zs[1]), 0.95, new THREE.Vector3(0, 0, 1));
  // sides
  const sides: [number[], number[], number][] = [[A, B, 0.8], [B, C, 1.0], [C, A, 0.88]];
  for (const [p, q, shade] of sides) {
    const mid = new THREE.Vector3((p[0] + q[0]) / 2, (p[1] + q[1]) / 2, 0);
    const cen = new THREE.Vector3((A[0] + B[0] + C[0]) / 3, (A[1] + B[1] + C[1]) / 3, 0);
    const out = mid.sub(cen);
    push(P(p, zs[0]), P(q, zs[0]), P(q, zs[1]), shade, out);
    push(P(p, zs[0]), P(q, zs[1]), P(p, zs[1]), shade, out);
  }
  return finish(pos, col);
}

/** 10-sided cylinder along Y: 20 side + 16 cap tris. */
export function cylinder(sides = 10): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const ring = (y: number) => {
    const out: THREE.Vector3[] = [];
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      out.push(new THREE.Vector3(Math.cos(a) * 0.5, y, Math.sin(a) * 0.5));
    }
    return out;
  };
  const lo = ring(-0.5), hi = ring(0.5);
  const push = (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, shade: number, out: THREE.Vector3) => {
    const fn = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
    if (fn.dot(out) < 0) [b, c] = [c, b];
    pos.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    for (let i = 0; i < 3; i++) col.push(shade, shade, shade);
  };
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    const out = new THREE.Vector3(lo[i].x + lo[j].x, 0, lo[i].z + lo[j].z);
    const shade = 0.82 + 0.18 * (0.5 + 0.5 * Math.cos((i / sides) * Math.PI * 2 - 0.8));
    push(lo[i], lo[j], hi[j], shade, out);
    push(lo[i], hi[j], hi[i], shade, out);
  }
  for (let i = 1; i < sides - 1; i++) {
    push(lo[0], lo[i], lo[i + 1], 0.78, new THREE.Vector3(0, -1, 0));
    push(hi[0], hi[i], hi[i + 1], 1.0, new THREE.Vector3(0, 1, 0));
  }
  return finish(pos, col);
}

/** Plain centred unit box (12 tris) for facade-mapped pieces (the facade shader classifies faces by normal). */
export function facadeBox(): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
  g.deleteAttribute('uv');
  return g;
}

/**
 * Rubble heap: a lumpy low dome over the unit footprint (x,z ∈ [-0.5, 0.5], y ∈ [0, 1]) made of jumbled facets,
 * with darker crevices. Returns the geometry and its hull points (for the convex-hull collider).
 */
export function rubbleDome(seed: number): { geo: THREE.BufferGeometry; hull: Float32Array } {
  const rng = new Rng(seed);
  const rings = 5, segs = 14;
  // vertex grid: centre + rings; radius by ring, height by a dome profile, jittered
  const verts: THREE.Vector3[] = [];
  const top = new THREE.Vector3(rng.range(-0.04, 0.04), 1, rng.range(-0.04, 0.04));
  verts.push(top);
  for (let r = 1; r <= rings; r++) {
    const t = r / rings;
    for (let s = 0; s < segs; s++) {
      const a = (s / segs) * Math.PI * 2 + rng.range(-0.12, 0.12);
      const rad = 0.5 * t * (r === rings ? rng.range(0.9, 1) : rng.range(0.8, 1.1));
      // dome profile: high middle, jumbled slopes with lumps and dents (reads as broken blocks, not a dune)
      let y = r === rings ? 0 : Math.pow(1 - t * t, 0.75) * rng.range(0.62, 1.12);
      if (r === rings - 1) y *= rng.range(0.5, 1.0);
      if (r < rings && rng.chance(0.22)) y *= rng.range(1.1, 1.3);
      verts.push(new THREE.Vector3(Math.cos(a) * rad, y, Math.sin(a) * rad));
    }
  }
  const idx = (r: number, s: number) => (r === 0 ? 0 : 1 + (r - 1) * segs + (((s % segs) + segs) % segs));
  const pos: number[] = [];
  const col: number[] = [];
  const up = new THREE.Vector3(0, 1, 0);
  const push = (ia: number, ib: number, ic: number) => {
    const a = verts[ia];
    let b = verts[ib], c = verts[ic];
    const fn = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
    if (fn.dot(up) < 0) [b, c] = [c, b];
    pos.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    const h = (a.y + b.y + c.y) / 3;
    const shade = (0.55 + h * 0.35) * rng.range(0.68, 1.15);
    for (let i = 0; i < 3; i++) col.push(shade, shade, shade);
  };
  for (let s = 0; s < segs; s++) push(0, idx(1, s), idx(1, s + 1));
  for (let r = 1; r < rings; r++) {
    for (let s = 0; s < segs; s++) {
      push(idx(r, s), idx(r + 1, s), idx(r + 1, s + 1));
      push(idx(r, s), idx(r + 1, s + 1), idx(r, s + 1));
    }
  }
  const hull = new Float32Array(verts.length * 3);
  verts.forEach((v, i) => hull.set([v.x, v.y, v.z], i * 3));
  return { geo: finish(pos, col), hull };
}

function finish(pos: number[], col: number[]): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.computeVertexNormals(); // non-indexed: flat normals per face
  g.computeBoundingSphere();
  return g;
}
