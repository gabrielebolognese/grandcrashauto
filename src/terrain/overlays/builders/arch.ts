/**
 * W06 · natural stone arch geometry (main thread, built once per arch when it comes within draw range).
 * A rough sandstone beam swept along an inverted catenary between two legs that dive into the canyon floor / walls.
 * Local frame: origin on the canyon floor at the arch centre, +X across the canyon (leg A at −span/2, leg B at
 * +span/2), +Y up, +Z along the canyon. Five pieces (leg A, span A, keystone, span B, leg B) share their boundary rings
 * exactly, so the merged intact arch is seamless and the collapse can drop the three middle ones as rigid chunks.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { rgb, strataColor, type RGB } from '../../gen/relief';
import type { ArchSite } from '../sites';

/** Piece t ranges (t = −1 … 1 between the legs' ground points; beyond = buried legs). */
export const ARCH_PIECES: readonly [number, number][] = [
  [-1.32, -0.6],
  [-0.6, -0.19],
  [-0.19, 0.19],
  [0.19, 0.6],
  [0.6, 1.32],
];
const RING = 14;
const K = 1.55;
const COSHK = Math.cosh(K);

const STRATA: RGB[] = [rgb(0xb5532f), rgb(0xe8b98a), rgb(0x9c4423), rgb(0xc8693c), rgb(0x6e3424), rgb(0xd9905a), rgb(0xb5532f)];
const TMP: RGB = [0, 0, 0];

export interface ArchGeometry {
  /** One geometry per piece (local frame, vertex colours, normals). */
  pieces: THREE.BufferGeometry[];
  /** All pieces merged (the intact arch: one draw). */
  merged: THREE.BufferGeometry;
  /** A coarser merged copy for the trimesh collider (positions + index only). */
  colVerts: Float32Array;
  colIndex: Uint32Array;
}

/** Centre-line point of the beam at t (local), into out[0..1] (x, y). */
function centre(a: ArchSite, t: number, out: number[]): void {
  const S = a.span * 0.5;
  const yA = a.hA - a.floorY;
  const yB = a.hB - a.floorY;
  const crown = a.rise + a.thick * 0.5;
  const tc = t < -1 ? -1 : t > 1 ? 1 : t;
  const base = yA + (yB - yA) * (tc + 1) * 0.5;
  const mid = (yA + yB) * 0.5;
  const cat = (COSHK - Math.cosh(K * tc)) / (COSHK - 1);
  let y = base + (crown - mid) * cat;
  if (t < -1 || t > 1) {
    // the legs keep diving at the end slope, a little steeper (into the rock)
    const e = 0.01;
    const s1 = t < 0 ? -1 : 1;
    const ty = s1 * (1 - e);
    const yb = yA + (yB - yA) * (ty + 1) * 0.5 + (crown - mid) * ((COSHK - Math.cosh(K * ty)) / (COSHK - 1));
    const slope = (y - yb) / e; // dy per unit t (pointing outward)
    y += slope * (Math.abs(t) - 1) * 1.4 - a.thick * 2.2 * (Math.abs(t) - 1);
  }
  out[0] = t * S;
  out[1] = y;
}

/** Smooth roughness of the rock surface at (t, φ) (deterministic per arch seed; continuous in t and φ). */
function rough(seed: number, t: number, ph: number): number {
  const s = (seed % 997) * 0.013;
  return (
    1 +
    0.1 * Math.sin(t * 9.1 + ph * 2 + s) +
    0.07 * Math.sin(t * 17.3 - ph * 3 + s * 2.1) +
    0.05 * Math.sin(t * 31.7 + ph * 5 + s * 3.7) +
    0.04 * Math.cos(ph * 7 + t * 4.3 - s)
  );
}

function buildPiece(a: ArchSite, t0: number, t1: number, segs: number, ring: number, withColor: boolean): THREE.BufferGeometry {
  const nV = (segs + 1) * ring + 2;
  const pos = new Float32Array(nV * 3);
  const col = withColor ? new Float32Array(nV * 3) : null;
  const C = [0, 0];
  const Cn = [0, 0];
  const Cp = [0, 0];
  for (let i = 0; i <= segs; i++) {
    const t = t0 + ((t1 - t0) * i) / segs;
    centre(a, t, C);
    centre(a, t + 0.004, Cn);
    centre(a, t - 0.004, Cp);
    let tx = Cn[0] - Cp[0];
    let ty = Cn[1] - Cp[1];
    const tl = Math.sqrt(tx * tx + ty * ty) || 1;
    tx /= tl;
    ty /= tl;
    // in-plane normal (up at the crown), side = +Z
    const nx = -ty;
    const ny = tx;
    const at = Math.abs(t);
    const ha = a.thick * 0.5 * (1 + 1.25 * at * at);
    const hb = a.width * 0.5 * (1 + 0.8 * at * at);
    for (let j = 0; j < ring; j++) {
      const ph = (j / ring) * Math.PI * 2;
      const c = Math.cos(ph);
      const s = Math.sin(ph);
      // a boxy superellipse (sandstone breaks in blocks)
      const ce = Math.sign(c) * Math.pow(Math.abs(c), 0.62);
      const se = Math.sign(s) * Math.pow(Math.abs(s), 0.62);
      const r = rough(a.seed, t, ph);
      const k = (i * ring + j) * 3;
      pos[k] = C[0] + nx * ha * ce * r;
      pos[k + 1] = C[1] + ny * ha * ce * r;
      pos[k + 2] = hb * se * r;
      if (col) {
        const wy = a.floorY + pos[k + 1];
        strataColor(wy, STRATA, TMP, 6 * Math.sin(pos[k + 2] * 0.05 + t * 3), 26);
        // underside (facing down) and the legs' feet a little darker; sunlit top dusted paler
        const down = -(ny * ce);
        let f = 1 - 0.28 * Math.max(0, down);
        f *= 1 - 0.18 * Math.max(0, at - 0.8);
        f *= 0.9 + 0.1 * Math.sin(t * 23 + ph * 4 + a.seed);
        col[k] = (TMP[0] / 255) * f;
        col[k + 1] = (TMP[1] / 255) * f;
        col[k + 2] = (TMP[2] / 255) * f;
      }
    }
  }
  // end caps (fan around the ring centre)
  const capA = (segs + 1) * ring;
  const capB = capA + 1;
  for (const [vi, ti] of [
    [capA, t0],
    [capB, t1],
  ] as const) {
    centre(a, ti, C);
    pos[vi * 3] = C[0];
    pos[vi * 3 + 1] = C[1];
    pos[vi * 3 + 2] = 0;
    if (col) {
      // fresh break: the pale inner stone
      col[vi * 3] = 0.85;
      col[vi * 3 + 1] = 0.62;
      col[vi * 3 + 2] = 0.45;
    }
  }
  const idx: number[] = [];
  for (let i = 0; i < segs; i++) {
    for (let j = 0; j < ring; j++) {
      const a0 = i * ring + j;
      const a1 = i * ring + ((j + 1) % ring);
      const b0 = a0 + ring;
      const b1 = a1 + ring;
      idx.push(a0, a1, b0, a1, b1, b0); // outward (CCW seen from outside)
    }
  }
  for (let j = 0; j < ring; j++) {
    const j1 = (j + 1) % ring;
    idx.push(capA, j1, j);
    idx.push(capB, segs * ring + j, segs * ring + j1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  if (col) g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setIndex(idx);
  return g;
}

/** Build the arch's pieces, the merged intact mesh and the collider data. */
export function buildArch(a: ArchSite, detail = 1): ArchGeometry {
  const pieces: THREE.BufferGeometry[] = [];
  for (const [t0, t1] of ARCH_PIECES) {
    const segs = Math.max(3, Math.round(((t1 - t0) / 0.05) * detail));
    const g = buildPiece(a, t0, t1, segs, RING, true);
    g.computeVertexNormals();
    pieces.push(g);
  }
  const merged = mergeGeometries(pieces, false)!;
  // collider: one coarser tube (fewer rings / segments), same profile
  const cg = buildPiece(a, ARCH_PIECES[0][0], ARCH_PIECES[ARCH_PIECES.length - 1][1], 44, 10, false);
  const colVerts = (cg.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
  const colIndex = new Uint32Array(cg.getIndex()!.array as ArrayLike<number>);
  cg.dispose();
  return { pieces, merged, colVerts, colIndex };
}
