import * as THREE from 'three';
import { limbPoint, trunkRadius, TRUNK_TOP, type TitanBlob, type TitanLimb, type TitanRoot, type V3 } from './gen';
import { len3 } from '../../core/math';

/**
 * B16 · Geometry kit of the titans (MAIN THREAD: three.js). Every titan part (trunk, limbs, roots, crown clusters,
 * decks, city buildings) is built here with the same attribute set, so the parts mix freely in one BatchedMesh and
 * in the instanced far / mid bands: position, normal, color (linear), `aMat` (x glow, y kind: 0 bark, 1 leaves,
 * 2 city walls, 3 roofs / decks) and `aBark` (x grooves around, y metres along / 40). Indexed geometries.
 */

export const KIND_BARK = 0;
export const KIND_LEAF = 1;
export const KIND_CITY = 2;
export const KIND_PLAIN = 3;

const _c = new THREE.Color();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _n = new THREE.Vector3();
const _t = new THREE.Vector3();
const _u = new THREE.Vector3();
const _w = new THREE.Vector3();
const P0: V3 = [0, 0, 0];
const P1: V3 = [0, 0, 0];

/** Linear colour of an sRGB hex. */
export function lin(hex: number, out = _c): THREE.Color {
  return out.setHex(hex);
}

export class Geo {
  pos: number[] = [];
  nor: number[] = [];
  col: number[] = [];
  mat: number[] = [];
  bark: number[] = [];
  idx: number[] = [];

  get count(): number {
    return this.pos.length / 3;
  }

  vert(x: number, y: number, z: number, nx: number, ny: number, nz: number, c: THREE.Color, glow: number, kind: number, bu = 0, bv = 0): number {
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    this.col.push(c.r, c.g, c.b);
    this.mat.push(glow, kind);
    this.bark.push(bu, bv);
    return this.pos.length / 3 - 1;
  }

  tri(a: number, b: number, c: number): void {
    this.idx.push(a, b, c);
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.idx.push(a, b, c, a, c, d);
  }

  /**
   * A tube through `pts` (rings of `sides` vertices; smooth normals). `rad(i, a)` = radius at ring i and angle a,
   * `color(i, a, out)` writes the vertex colour. `grooves` = bark grooves around. Caps: 'none' | 'tip' (cone to a point).
   */
  tube(pts: V3[], sides: number, rad: (i: number, a: number) => number, color: (i: number, a: number, out: THREE.Color) => void, kind: number, grooves: number, tip = false, along0 = 0): void {
    const n = pts.length;
    const base = this.count;
    // along0: bark v of the first ring (a band of a longer tube keeps the pattern continuous across its seams)
    let along = along0;
    // a stable frame: side vector perpendicular to the tangent, carried along (parallel transport light)
    _t.set(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1], pts[1][2] - pts[0][2]).normalize();
    _u.set(0, 1, 0);
    if (Math.abs(_t.dot(_u)) > 0.95) _u.set(1, 0, 0);
    _a.crossVectors(_t, _u).normalize(); // side
    _b.crossVectors(_a, _t).normalize(); // up-ish
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      if (i > 0) along += len3(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1], p[2] - pts[i - 1][2]);
      const q = pts[Math.min(n - 1, i + 1)];
      const o = pts[Math.max(0, i - 1)];
      _t.set(q[0] - o[0], q[1] - o[1], q[2] - o[2]).normalize();
      // re-orthogonalise the carried frame
      _b.addScaledVector(_t, -_b.dot(_t)).normalize();
      _a.crossVectors(_t, _b).normalize();
      for (let s = 0; s <= sides; s++) {
        const a = (s / sides) * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const r = rad(i, a);
        _n.set(0, 0, 0).addScaledVector(_a, ca).addScaledVector(_b, sa);
        color(i, a, _c);
        this.vert(p[0] + _n.x * r, p[1] + _n.y * r, p[2] + _n.z * r, _n.x, _n.y, _n.z, _c, 0, kind, (s / sides) * grooves, along / 40);
      }
    }
    const row = sides + 1;
    for (let i = 0; i < n - 1; i++)
      for (let s = 0; s < sides; s++) {
        const a = base + i * row + s;
        this.quad(a, a + row, a + row + 1, a + 1);
      }
    if (tip) {
      const p = pts[n - 1];
      const r = rad(n - 1, 0);
      _t.set(p[0] - pts[n - 2][0], p[1] - pts[n - 2][1], p[2] - pts[n - 2][2]).normalize();
      color(n - 1, 0, _c);
      const c = this.vert(p[0] + _t.x * r * 1.4, p[1] + _t.y * r * 1.4, p[2] + _t.z * r * 1.4, _t.x, _t.y, _t.z, _c, 0, kind, 0, (along + r) / 40);
      const last = base + (n - 1) * row;
      for (let s = 0; s < sides; s++) this.tri(last + s, c, last + s + 1);
    }
  }

  /**
   * A lumpy leaf cluster: an icosphere (detail 0–2), jittered per vertex (deterministic from `seed`), flat-shaded,
   * coloured light on top and shade below. Radii rx / ry / rz.
   */
  blob(cx: number, cy: number, cz: number, rx: number, ry: number, rz: number, detail: number, seed: number, light: number, mid: number, shade: number, jitter = 0.22): void {
    const ico = icoFor(detail);
    const P = ico.pos;
    const J = new Float32Array(P.length);
    for (let v = 0; v < P.length / 3; v++) {
      const h = hashf(seed, v);
      const k = 1 + jitter * (h * 2 - 1);
      J[v * 3] = P[v * 3] * k;
      J[v * 3 + 1] = P[v * 3 + 1] * k;
      J[v * 3 + 2] = P[v * 3 + 2] * k;
    }
    const cl = lin(light, new THREE.Color());
    const cm = lin(mid, new THREE.Color());
    const cs = lin(shade, new THREE.Color());
    for (let f = 0; f < ico.idx.length; f += 3) {
      const ia = ico.idx[f], ib = ico.idx[f + 1], ic = ico.idx[f + 2];
      _a.set(J[ia * 3] * rx, J[ia * 3 + 1] * ry, J[ia * 3 + 2] * rz);
      _b.set(J[ib * 3] * rx, J[ib * 3 + 1] * ry, J[ib * 3 + 2] * rz);
      _w.set(J[ic * 3] * rx, J[ic * 3 + 1] * ry, J[ic * 3 + 2] * rz);
      _t.subVectors(_b, _a);
      _u.subVectors(_w, _a);
      _n.crossVectors(_t, _u).normalize();
      const up = _n.y;
      if (up > 0) _c.copy(cm).lerp(cl, Math.min(1, up * 1.3));
      else _c.copy(cm).lerp(cs, Math.min(1, -up * 1.6));
      _c.multiplyScalar(0.9 + 0.2 * hashf(seed + 7, f));
      const a = this.vert(cx + _a.x, cy + _a.y, cz + _a.z, _n.x, _n.y, _n.z, _c, 0, KIND_LEAF);
      const b = this.vert(cx + _b.x, cy + _b.y, cz + _b.z, _n.x, _n.y, _n.z, _c, 0, KIND_LEAF);
      const c = this.vert(cx + _w.x, cy + _w.y, cz + _w.z, _n.x, _n.y, _n.z, _c, 0, KIND_LEAF);
      this.tri(a, b, c);
    }
  }

  /** An oriented box (yaw about +Y), flat faces; `bottom` = include the bottom face. */
  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, yaw: number, color: number, kind: number, glow = 0, bottom = false, sideColor?: number): void {
    const cs = Math.cos(yaw), sn = Math.sin(yaw);
    const ct = lin(color, new THREE.Color());
    const cside = sideColor !== undefined ? lin(sideColor, new THREE.Color()) : ct;
    // local axes: X' = (cos, 0, -sin), Z' = (sin, 0, cos)
    const faces: [number, number, number, number][] = [
      [1, 0, 0, 0], [-1, 0, 0, 0], [0, 0, 1, 0], [0, 0, -1, 0], [0, 1, 0, 1], [0, -1, 0, 2],
    ];
    for (const [fx, fy, fz, kindF] of faces) {
      if (kindF === 2 && !bottom) continue;
      // face normal in world
      const nx = fx * cs + fz * sn, nz = -fx * sn + fz * cs, ny = fy;
      // two tangents in local space
      let ux = 0, uy = 0, uz = 0, vx = 0, vy = 0, vz = 0;
      if (fy !== 0) {
        ux = 1;
        vz = -fy; // u × v = face normal (CCW from outside)
      } else if (fx !== 0) {
        uz = -fx;
        vy = 1;
      } else {
        ux = fz;
        vy = 1;
      }
      const c = kindF === 1 ? ct : cside;
      const ids: number[] = [];
      for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        const lx = fx * hx + su * ux * hx + sv * vx * hx;
        const ly = fy * hy + su * uy * hy + sv * vy * hy;
        const lz = fz * hz + su * uz * hz + sv * vz * hz;
        ids.push(this.vert(cx + lx * cs + lz * sn, cy + ly, cz - lx * sn + lz * cs, nx, ny, nz, c, glow, kind));
      }
      this.quad(ids[0], ids[1], ids[2], ids[3]);
    }
  }

  /** A vertical cylinder / cone frustum (base at cy), `sides` faces, flat-ish (smooth side normals), optional caps. */
  cyl(cx: number, cy: number, cz: number, rBot: number, rTop: number, h: number, sides: number, color: number, kind: number, capTop = true, glow = 0, topColor?: number, a0 = 0): void {
    const cc = lin(color, new THREE.Color());
    const ctop = topColor !== undefined ? lin(topColor, new THREE.Color()) : cc;
    const base = this.count;
    const slope = (rBot - rTop) / Math.max(h, 1e-3);
    for (let s = 0; s <= sides; s++) {
      const a = a0 + (s / sides) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      _n.set(sa, slope, ca).normalize();
      this.vert(cx + sa * rBot, cy, cz + ca * rBot, _n.x, _n.y, _n.z, cc, glow, kind, s / sides * 8, 0);
      this.vert(cx + sa * rTop, cy + h, cz + ca * rTop, _n.x, _n.y, _n.z, cc, glow, kind, s / sides * 8, h / 40);
    }
    for (let s = 0; s < sides; s++) {
      const a = base + s * 2;
      this.quad(a, a + 2, a + 3, a + 1);
    }
    if (capTop && rTop > 0.01) {
      const c = this.vert(cx, cy + h, cz, 0, 1, 0, ctop, glow, kind === KIND_CITY ? KIND_PLAIN : kind);
      const ring: number[] = [];
      for (let s = 0; s <= sides; s++) {
        const a = a0 + (s / sides) * Math.PI * 2;
        ring.push(this.vert(cx + Math.sin(a) * rTop, cy + h, cz + Math.cos(a) * rTop, 0, 1, 0, ctop, glow, kind === KIND_CITY ? KIND_PLAIN : kind));
      }
      for (let s = 0; s < sides; s++) this.tri(c, ring[s], ring[s + 1]);
    }
  }

  /** A horizontal annulus (top face up or bottom face down) from r0 to r1 at height y. */
  ring(cx: number, y: number, cz: number, r0: number, r1: number, sides: number, color: number, kind: number, down = false, glow = 0): void {
    const cc = lin(color, new THREE.Color());
    const base = this.count;
    const ny = down ? -1 : 1;
    for (let s = 0; s <= sides; s++) {
      const a = (s / sides) * Math.PI * 2;
      const sa = Math.sin(a), ca = Math.cos(a);
      this.vert(cx + sa * r0, y, cz + ca * r0, 0, ny, 0, cc, glow, kind);
      this.vert(cx + sa * r1, y, cz + ca * r1, 0, ny, 0, cc, glow, kind);
    }
    for (let s = 0; s < sides; s++) {
      const a = base + s * 2;
      if (down) this.quad(a, a + 2, a + 3, a + 1);
      else this.quad(a, a + 1, a + 3, a + 2);
    }
  }

  /** Append another Geo (offset by x/y/z). */
  merge(g: Geo, x = 0, y = 0, z = 0): void {
    const base = this.count;
    for (let i = 0; i < g.pos.length; i += 3) this.pos.push(g.pos[i] + x, g.pos[i + 1] + y, g.pos[i + 2] + z);
    for (const v of g.nor) this.nor.push(v);
    for (const v of g.col) this.col.push(v);
    for (const v of g.mat) this.mat.push(v);
    for (const v of g.bark) this.bark.push(v);
    for (const i of g.idx) this.idx.push(i + base);
  }

  toGeometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aMat', new THREE.Float32BufferAttribute(this.mat, 2));
    g.setAttribute('aBark', new THREE.Float32BufferAttribute(this.bark, 2));
    g.setIndex(this.count > 65535 ? new THREE.Uint32BufferAttribute(this.idx, 1) : new THREE.Uint16BufferAttribute(this.idx, 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

// ─────────────────────────────── helpers ───────────────────────────────
function hashf(seed: number, i: number): number {
  let h = Math.imul(seed | 0, 0x9e3779b1) ^ Math.imul(i | 0, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

const icoCache = new Map<number, { pos: Float32Array; idx: number[] }>();
function icoFor(detail: number): { pos: Float32Array; idx: number[] } {
  let c = icoCache.get(detail);
  if (c) return c;
  const g = new THREE.IcosahedronGeometry(1, detail);
  const merged = mergeVerts(g.getAttribute('position') as THREE.BufferAttribute);
  g.dispose();
  c = merged;
  icoCache.set(detail, c);
  return c;
}

/** Index a non-indexed position list (shared vertices get the same jitter: no cracks). */
function mergeVerts(attr: THREE.BufferAttribute): { pos: Float32Array; idx: number[] } {
  const map = new Map<string, number>();
  const pos: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i < attr.count; i++) {
    const x = attr.getX(i), y = attr.getY(i), z = attr.getZ(i);
    const k = `${Math.round(x * 1e4)}|${Math.round(y * 1e4)}|${Math.round(z * 1e4)}`;
    let v = map.get(k);
    if (v === undefined) {
      v = pos.length / 3;
      pos.push(x, y, z);
      map.set(k, v);
    }
    idx.push(v);
  }
  return { pos: new Float32Array(pos), idx };
}

// ─────────────────────────────── titan parts ───────────────────────────────
export const BARK = 0x6a4a32;
export const BARK_DEEP = 0x4a3222;
export const BARK_LIGHT = 0x7d5a3e;
export const MOSS = 0x5f7a3e;
export const ROOTC = 0x5a3e2a;
export const LEAF = 0x3f8a3a;
export const LEAF_LIGHT = 0x6ab04a;
export const LEAF_SHADE = 0x2a5a2e;

const barkA = new THREE.Color();
const barkB = new THREE.Color();
const mossC = new THREE.Color();

/**
 * The trunk of a titan (H, R0) with its flare, bark ridges (vertex colour bands + grooves), buttress lobes toward the
 * roots (`rootAz`), rounded into the crown at TRUNK_TOP. `sides` × `rings` (near 48 × 44, mid 16 × 14, far 7 × 6).
 */
export function trunkGeo(g: Geo, H: number, R0: number, rootAz: readonly number[], sides: number, rings: number, seed: number): void {
  trunkBandGeo(g, H, R0, rootAz, sides, rings, seed, -Infinity, Infinity, false, false);
}

/**
 * The band y0..y1 of trunkGeo's trunk (same rings, radius, bark and colours: the bands of one trunk join seamlessly),
 * with splintered heartwood caps where it may break (`capLo` / `capHi`: hidden inside the trunk while it stands; they
 * show once a neighbour band is blown out or falls away). D03 cuts (near.ts) draw the near trunk as these bands.
 */
export function trunkBandGeo(g: Geo, H: number, R0: number, rootAz: readonly number[], sides: number, rings: number, seed: number, y0: number, y1: number, capLo: boolean, capHi: boolean): void {
  const pts: V3[] = [];
  const ys: number[] = [];
  const top = TRUNK_TOP * H;
  const lo = Math.max(-0.03 * H, y0);
  const hi = Math.min(top, y1);
  if (!(hi > lo)) return;
  pts.push([0, lo, 0]);
  ys.push(lo);
  // denser rings at the flare: y = top · s², buried 3 % under the base
  for (let i = 0; i <= rings; i++) {
    const s = i / rings;
    const y = -0.03 * H + (top + 0.03 * H) * (s * s * 0.65 + s * 0.35);
    if (y <= lo + 1e-3 || y >= hi - 1e-3) continue;
    pts.push([0, y, 0]);
    ys.push(y);
  }
  pts.push([0, hi, 0]);
  ys.push(hi);
  lin(BARK, barkA);
  lin(BARK_DEEP, barkB);
  lin(MOSS, mossC);
  const lobes = rootAz.length;
  g.tube(
    pts, sides,
    (i, a) => {
      const y = ys[i];
      let r = trunkRadius(R0, H, y);
      // buttress lobes at the foot (toward each root), bark ridges all the way up
      if (lobes) {
        let lobe = 0;
        for (let k = 0; k < lobes; k++) {
          let d = a - rootAz[k];
          d -= Math.round(d / (Math.PI * 2)) * Math.PI * 2;
          lobe = Math.max(lobe, Math.exp(-(d * d) / 0.035));
        }
        r *= 1 + 0.42 * lobe * Math.exp(-Math.max(0, y) / (0.035 * H));
      }
      r *= 1 + 0.045 * Math.sin(a * 23 + y * 0.004 + seed * 0.01) + 0.025 * Math.sin(a * 57 - y * 0.011);
      // rounded top
      if (y > top - R0 * 0.6) r *= Math.max(0.05, Math.sqrt(Math.max(0, 1 - Math.pow((y - (top - R0 * 0.6)) / (R0 * 0.6 + 1), 2))));
      return r;
    },
    (i, a, out) => {
      const y = ys[i];
      const band = 0.5 + 0.5 * Math.sin(y * 0.013 + Math.sin(a * 3 + seed) * 1.5);
      out.copy(barkA).lerp(barkB, band * 0.55);
      // moss climbing the foot on one side
      const mossK = Math.max(0, 1 - Math.max(0, y) / (0.12 * H)) * (0.5 + 0.5 * Math.cos(a - seed * 0.3)) * 0.8;
      if (mossK > 0) out.lerp(mossC, mossK);
    },
    KIND_BARK, Math.max(6, Math.round(sides * 0.6)), false, lo + 0.03 * H,
  );
  if (capLo) heartCap(g, H, R0, lo, -1, sides, seed);
  if (capHi) heartCap(g, H, R0, hi, 1, sides, seed);
}

const heartA = new THREE.Color();
const heartB = new THREE.Color();

/** A splintered heartwood cap where a trunk broke (y, facing `dir` = ±1): growth rings + splinters along the axis. */
function heartCap(g: Geo, H: number, R0: number, y: number, dir: number, sides: number, seed: number): void {
  lin(0xc39b68, heartA);
  lin(0x7a5434, heartB);
  const r0 = trunkRadius(R0, H, y) * 0.97;
  const c = g.vert(0, y, 0, 0, dir, 0, heartA, 0, KIND_PLAIN);
  const ringV: number[] = [];
  for (let s = 0; s <= sides; s++) {
    const a = (s / sides) * Math.PI * 2;
    // growth rings: bands of light and dark heartwood from the pith out
    const k = 0.5 + 0.5 * Math.sin(r0 * 0.35 + s * 0.3);
    _c.copy(heartA).lerp(heartB, 0.35 + 0.45 * k);
    ringV.push(g.vert(Math.sin(a) * r0, y, Math.cos(a) * r0, 0, dir, 0, _c, 0, KIND_PLAIN));
  }
  for (let s = 0; s < sides; s++) {
    if (dir > 0) g.tri(c, ringV[s], ringV[s + 1]);
    else g.tri(c, ringV[s + 1], ringV[s]);
  }
  // splinters: thin wedges sticking out of the break along the axis
  const n = Math.max(8, Math.round(sides * 0.6));
  for (let k = 0; k < n; k++) {
    const h = hashf(seed + Math.round(y), k);
    const a = (k / n) * Math.PI * 2 + h * 0.4;
    const rr = r0 * (0.35 + 0.6 * hashf(seed + 3, k));
    const len = r0 * (0.12 + 0.5 * h * h);
    const w = r0 * (0.06 + 0.05 * hashf(seed + 5, k));
    const ca = Math.cos(a), sa = Math.sin(a);
    const bx = sa * rr, bz = ca * rr;
    const tx = ca * w, tz = -sa * w;
    _c.copy(heartA).lerp(heartB, 0.25 * h);
    const p0 = g.vert(bx - tx, y, bz - tz, sa, 0, ca, _c, 0, KIND_PLAIN);
    const p1 = g.vert(bx + tx, y, bz + tz, sa, 0, ca, _c, 0, KIND_PLAIN);
    const p2 = g.vert(bx * 0.96, y + dir * len, bz * 0.96, sa, 0, ca, _c, 0, KIND_PLAIN);
    const p3 = g.vert(bx * 0.9 - sa * w, y, bz * 0.9 - ca * w, -sa, 0, -ca, _c, 0, KIND_PLAIN);
    g.tri(p0, p1, p2);
    g.tri(p1, p3, p2);
    g.tri(p3, p0, p2);
  }
}

/** A buttress root: an arch from the trunk (attach height `ya`) out and down into the ground at `reach`. */
export function rootGeo(g: Geo, H: number, R0: number, root: TitanRoot, sides: number, segs: number): void {
  const dx = Math.sin(root.az), dz = Math.cos(root.az);
  const r0 = trunkRadius(R0, H, root.ya) * 0.55;
  const r1 = trunkRadius(R0, H, root.ya) + 0.35 * (root.reach - trunkRadius(R0, H, root.ya));
  // cubic Bézier: from inside the trunk, nearly level, then arching down into the ground
  const c0: V3 = [dx * r0, root.ya, dz * r0];
  const c1: V3 = [dx * r1, root.ya * 1.02, dz * r1];
  const c2: V3 = [dx * root.reach * 0.86, root.ya * 0.55, dz * root.reach * 0.86];
  const c3: V3 = [dx * root.reach, -0.02 * H, dz * root.reach];
  const pts: V3[] = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const a = (1 - t) ** 3, b = 3 * t * (1 - t) ** 2, c = 3 * t * t * (1 - t), d = t ** 3;
    pts.push([a * c0[0] + b * c1[0] + c * c2[0] + d * c3[0], a * c0[1] + b * c1[1] + c * c2[1] + d * c3[1], a * c0[2] + b * c1[2] + c * c2[2] + d * c3[2]]);
  }
  lin(ROOTC, barkA);
  lin(MOSS, mossC);
  g.tube(pts, sides, (i) => root.r * (1.5 - 0.7 * (i / segs)) * (1 + 0.25 * Math.exp(-i / 2)), (i, a, out) => {
    out.copy(barkA);
    const mk = Math.max(0, Math.cos(a - Math.PI / 2)) * 0.6; // moss on top of the arch
    if (mk > 0) out.lerp(mossC, mk);
  }, KIND_BARK, Math.max(4, Math.round(sides * 0.5)));
}

/** A limb along its curved centreline (p0 → p1 → p2), tapered, with a pointed tip. */
export function limbGeo(g: Geo, l: TitanLimb, sides: number, segs: number, seed: number): void {
  const pts: V3[] = [];
  const rs: number[] = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const r = limbPoint(l, t, P0);
    pts.push([P0[0], P0[1], P0[2]]);
    rs.push(r);
  }
  lin(BARK_LIGHT, barkA);
  lin(BARK_DEEP, barkB);
  g.tube(pts, sides, (i, a) => rs[i] * (1 + 0.05 * Math.sin(a * 11 + i * 0.7 + seed)), (i, a, out) => {
    out.copy(barkA).lerp(barkB, 0.3 + 0.3 * Math.sin(i * 0.9 + a * 2 + seed));
  }, KIND_BARK, Math.max(5, Math.round(sides * 0.5)), true);
}

/** A crown cluster: a few overlapping lumps (near) or one (mid / far). */
export function blobGeo(g: Geo, b: TitanBlob, lumps: number, detail: number, seed: number): void {
  if (lumps <= 1) {
    g.blob(b.x, b.y, b.z, b.r, b.r * b.sy, b.r, detail, seed, LEAF_LIGHT, LEAF, LEAF_SHADE);
    return;
  }
  g.blob(b.x, b.y, b.z, b.r * 0.86, b.r * b.sy * 0.9, b.r * 0.86, detail, seed, LEAF_LIGHT, LEAF, LEAF_SHADE);
  for (let k = 1; k < lumps; k++) {
    const a = hashf(seed, k * 3) * Math.PI * 2;
    const d = b.r * (0.42 + 0.2 * hashf(seed, k * 3 + 1));
    const r = b.r * (0.48 + 0.18 * hashf(seed, k * 3 + 2));
    g.blob(b.x + Math.sin(a) * d, b.y + b.r * b.sy * (0.1 + 0.3 * hashf(seed, k + 50)), b.z + Math.cos(a) * d, r, r * b.sy * 1.1, r, detail, seed + k * 101, LEAF_LIGHT, LEAF, LEAF_SHADE);
  }
}

/** Straight limb segment along +X from 0 to 1, radius 1 → TAPER (the instanced mid / far limbs and roots). */
export const SEG_TAPER = 0.62;
export function segmentGeo(g: Geo, sides: number): void {
  lin(BARK_LIGHT, barkA);
  lin(BARK_DEEP, barkB);
  const pts: V3[] = [[-0.02, 0, 0], [0.5, 0, 0], [1.04, 0, 0]];
  g.tube(pts, sides, (i) => (i === 0 ? 1 : i === 1 ? (1 + SEG_TAPER) / 2 : SEG_TAPER), (i, a, out) => {
    out.copy(barkA).lerp(barkB, 0.25 + 0.25 * Math.sin(a * 2 + i));
  }, KIND_BARK, Math.max(3, Math.round(sides * 0.5)));
}

// ─────────────────────────────── B16-b: broken trunk segments ───────────────────────────────

/**
 * A segment y0..y1 of a titan's trunk (titan frame: vertical, base at the origin) with the trunk's own bark ridges,
 * colour bands and buttress lobes toward `rootAz` near the base, plus splintered heartwood caps where it broke
 * (`capLo` / `capHi`: a disc of growth rings and a ring of splinters sticking out along the axis).
 */
export function trunkSegmentGeo(g: Geo, H: number, R0: number, y0: number, y1: number, sides: number, rings: number, seed: number, rootAz: readonly number[], capLo: boolean, capHi: boolean): void {
  const pts: V3[] = [];
  const ys: number[] = [];
  for (let i = 0; i <= rings; i++) {
    const y = y0 + ((y1 - y0) * i) / rings;
    pts.push([0, y, 0]);
    ys.push(y);
  }
  lin(BARK, barkA);
  lin(BARK_DEEP, barkB);
  lin(MOSS, mossC);
  const lobes = rootAz.length;
  const radius = (y: number, a: number) => {
    let r = trunkRadius(R0, H, y);
    if (lobes) {
      let lobe = 0;
      for (let k = 0; k < lobes; k++) {
        let d = a - rootAz[k];
        d -= Math.round(d / (Math.PI * 2)) * Math.PI * 2;
        lobe = Math.max(lobe, Math.exp(-(d * d) / 0.035));
      }
      r *= 1 + 0.42 * lobe * Math.exp(-Math.max(0, y) / (0.035 * H));
    }
    return r * (1 + 0.045 * Math.sin(a * 23 + y * 0.004 + seed * 0.01) + 0.025 * Math.sin(a * 57 - y * 0.011));
  };
  g.tube(
    pts, sides,
    (i, a) => radius(ys[i], a),
    (i, a, out) => {
      const y = ys[i];
      const band = 0.5 + 0.5 * Math.sin(y * 0.013 + Math.sin(a * 3 + seed) * 1.5);
      out.copy(barkA).lerp(barkB, band * 0.55);
      const mossK = Math.max(0, 1 - Math.max(0, y) / (0.12 * H)) * (0.5 + 0.5 * Math.cos(a - seed * 0.3)) * 0.8;
      if (mossK > 0) out.lerp(mossC, mossK);
    },
    KIND_BARK, Math.max(6, Math.round(sides * 0.6)),
  );
  if (capLo) heartCap(g, H, R0, y0, -1, sides, seed);
  if (capHi) heartCap(g, H, R0, y1, 1, sides, seed);
}
