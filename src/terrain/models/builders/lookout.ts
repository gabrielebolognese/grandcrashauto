import * as THREE from 'three';
import { defineModelBuilder } from '../recipe';

/**
 * B03 · `builder: 'lookout'`: a 30 m fire lookout tower (base at y = 0, cabin door facing +Z): four splayed steel legs
 * with ring beams and X-bracing, a zig-zag stair inside, a wooden catwalk with railings, the cream cabin with its band
 * of windows and a green pyramid roof with a lightning rod. Split at `LOOKOUT.split` (the collapse hinge) into the
 * `stump` (legs below) and the `top` (everything above): the live module (src/features/biome-forest) draws both
 * halves and topples the top about the hinge. ~560 triangles.
 */
export const LOOKOUT = {
  /** Roof apex (m). */
  height: 29.6,
  /** Collapse hinge: a ring beam level (m). */
  split: 11,
  /** Leg half-spread at the ground / at the catwalk (m). */
  base: 3.4,
  top: 2.0,
  /** Catwalk level (m). */
  deck: 24,
  levels: [0.5, 5.5, 11, 17.5, 24],
} as const;

const _c = new THREE.Color();
const _d = new THREE.Vector3();
const _u = new THREE.Vector3();
const _w = new THREE.Vector3();
const _n = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const UPV = new THREE.Vector3(0, 1, 0);

/** Flat-shaded vertex-coloured geometry from triangles, quads, square beams and boxes (lookouts, logging camps). */
export class BeamGeo {
  pos: number[] = [];
  nor: number[] = [];
  col: number[] = [];
  tri(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, hex: number, sh = 1): void {
    _a.subVectors(b, a);
    _b.subVectors(c, a);
    _n.crossVectors(_a, _b).normalize();
    _c.set(hex);
    const k = sh * (0.88 + 0.12 * (_n.y * 0.5 + 0.5));
    for (const v of [a, b, c]) {
      this.pos.push(v.x, v.y, v.z);
      this.nor.push(_n.x, _n.y, _n.z);
      this.col.push(_c.r * k, _c.g * k, _c.b * k);
    }
  }
  quad(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3, hex: number, sh = 1): void {
    this.tri(a, b, c, hex, sh);
    this.tri(a, c, d, hex, sh);
  }
  /** Square beam from p to q, w thick (4 sides, no caps). */
  beam(p: THREE.Vector3, q: THREE.Vector3, w: number, hex: number): void {
    _d.subVectors(q, p).normalize();
    _u.crossVectors(_d, Math.abs(_d.y) > 0.9 ? _w.set(1, 0, 0) : UPV).normalize().multiplyScalar(w / 2);
    _w.crossVectors(_d, _u).normalize().multiplyScalar(w / 2);
    const c: THREE.Vector3[] = [];
    for (const [su, sw] of [[1, 1], [-1, 1], [-1, -1], [1, -1]]) {
      c.push(p.clone().addScaledVector(_u, su).addScaledVector(_w, sw), q.clone().addScaledVector(_u, su).addScaledVector(_w, sw));
    }
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      this.quad(c[i * 2], c[j * 2], c[j * 2 + 1], c[i * 2 + 1], hex);
    }
  }
  /** Axis-aligned box (all six faces). */
  box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, hex: number, top = hex): void {
    const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
    this.quad(v(x1, y0, z0), v(x1, y1, z0), v(x1, y1, z1), v(x1, y0, z1), hex, 0.94);
    this.quad(v(x0, y0, z1), v(x0, y1, z1), v(x0, y1, z0), v(x0, y0, z0), hex, 0.94);
    this.quad(v(x1, y0, z1), v(x1, y1, z1), v(x0, y1, z1), v(x0, y0, z1), hex);
    this.quad(v(x0, y0, z0), v(x0, y1, z0), v(x1, y1, z0), v(x1, y0, z0), hex);
    this.quad(v(x0, y1, z0), v(x0, y1, z1), v(x1, y1, z1), v(x1, y1, z0), top);
    this.quad(v(x0, y0, z0), v(x1, y0, z0), v(x1, y0, z1), v(x0, y0, z1), hex, 0.7);
  }
  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.computeBoundingSphere();
    return g;
  }
}

const STEEL = 0x6b6e6a;
const BRACE = 0x5c5f5b;
const WOOD = 0x8a6a48;
const CREAM = 0xe9e2cf;
const GLASS = 0x2f3a44;
const ROOF = 0x4f6a52;

/** Half-spread of the legs at height y. */
const spread = (y: number) => LOOKOUT.base + (LOOKOUT.top - LOOKOUT.base) * Math.min(1, Math.max(0, y / LOOKOUT.deck));
const corner = (k: number, y: number) => {
  const s = spread(y);
  return new THREE.Vector3((k === 0 || k === 3 ? 1 : -1) * s, y, (k < 2 ? 1 : -1) * s);
};

/** 'stump' = below the hinge, 'top' = above it, 'all' = the whole tower (model space, base at y = 0). */
export function lookoutGeometry(part: 'stump' | 'top' | 'all' = 'all'): THREE.BufferGeometry {
  const g = new BeamGeo();
  const S = LOOKOUT.split;
  const lo = part === 'top' ? S : 0;
  const hi = part === 'stump' ? S : LOOKOUT.deck;
  // legs
  for (let k = 0; k < 4; k++) g.beam(corner(k, lo), corner(k, hi), 0.34, STEEL);
  // ring beams + X-bracing on the four faces between consecutive levels
  const L = LOOKOUT.levels;
  for (let i = 0; i < L.length; i++) {
    const y = L[i];
    const ring = part === 'all' || (part === 'stump' ? y <= S : y > S);
    if (ring) for (let k = 0; k < 4; k++) g.beam(corner(k, y), corner((k + 1) % 4, y), 0.2, BRACE);
    if (i + 1 >= L.length) continue;
    const y1 = L[i + 1];
    const inside = part === 'all' || (part === 'stump' ? y1 <= S : y >= S);
    if (!inside) continue;
    for (let k = 0; k < 4; k++) {
      const j = (k + 1) % 4;
      g.beam(corner(k, y), corner(j, y1), 0.13, BRACE);
      g.beam(corner(j, y), corner(k, y1), 0.13, BRACE);
    }
  }
  // zig-zag stair flights inside the legs
  const flights = 6;
  for (let f = 0; f < flights; f++) {
    const y0 = 0.4 + (f * (LOOKOUT.deck - 0.6)) / flights;
    const y1 = 0.4 + ((f + 1) * (LOOKOUT.deck - 0.6)) / flights;
    const inside = part === 'all' || (part === 'stump' ? y1 <= S + 0.01 : y0 >= S - 0.01);
    if (!inside) continue;
    const s = spread(y1) * 0.55;
    const x = f % 2 ? -s * 0.3 : s * 0.3;
    g.beam(new THREE.Vector3(x, y0, f % 2 ? s : -s), new THREE.Vector3(x, y1, f % 2 ? -s : s), 0.7, WOOD);
  }
  if (part !== 'stump') {
    const D = LOOKOUT.deck;
    // catwalk + railing
    g.box(-3, D - 0.25, -3, 3, D, 3, WOOD);
    for (const [x0, z0, x1, z1] of [[-3, 2.92, 3, 3], [-3, -3, 3, -2.92], [2.92, -3, 3, 3], [-3, -3, -2.92, 3]]) g.box(x0, D + 0.95, z0, x1, D + 1.05, z1, WOOD);
    for (const [x, z] of [[2.95, 2.95], [-2.95, 2.95], [2.95, -2.95], [-2.95, -2.95]]) g.box(x - 0.06, D, z - 0.06, x + 0.06, D + 1.05, z + 0.06, WOOD);
    // cabin with its window band
    g.box(-2.2, D, -2.2, 2.2, D + 3.0, 2.2, CREAM);
    g.box(-2.23, D + 1.15, -2.23, 2.23, D + 2.45, 2.23, GLASS, CREAM);
    // pyramid roof, eaves overhanging
    const ey = D + 2.95;
    const apex = new THREE.Vector3(0, LOOKOUT.height, 0);
    const e = [new THREE.Vector3(2.9, ey, 2.9), new THREE.Vector3(-2.9, ey, 2.9), new THREE.Vector3(-2.9, ey, -2.9), new THREE.Vector3(2.9, ey, -2.9)];
    for (let k = 0; k < 4; k++) {
      g.tri(e[(k + 1) % 4], e[k], apex, ROOF);
      g.tri(e[k], e[(k + 1) % 4], new THREE.Vector3(0, ey - 0.05, 0), ROOF, 0.6); // soffit
    }
    g.beam(new THREE.Vector3(0, LOOKOUT.height - 0.2, 0), new THREE.Vector3(0, LOOKOUT.height + 1.6, 0), 0.07, BRACE);
  }
  return g.build();
}

export default defineModelBuilder('lookout', (): THREE.BufferGeometry => lookoutGeometry('all'));
