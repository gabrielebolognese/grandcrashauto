/**
 * W06 · rock overhang geometry (main thread). A rough sandstone slab jutting from a canyon rim: local frame origin at
 * the rim root on the top surface, +X out over the drop, +Y up, +Z along the rim. Flat-ish top, a rounded underside,
 * thinning and narrowing toward the tip, buried `back` m into the rim. Vertex colours: strata bands by height.
 */
import * as THREE from 'three';
import { rgb, strataColor, type RGB } from '../../gen/relief';
import type { LedgeSite } from '../sites';

const STRATA: RGB[] = [rgb(0xb5532f), rgb(0xe8b98a), rgb(0x9c4423), rgb(0xc8693c), rgb(0x6e3424), rgb(0xd9905a)];
const TMP: RGB = [0, 0, 0];
const NX = 12;
const RING = 12;

/** The slab (local frame) with colours + normals, and its points for a convex hull collider. */
export function buildLedge(L: LedgeSite): { geo: THREE.BufferGeometry; hull: Float32Array } {
  const nV = (NX + 1) * RING + 2;
  const pos = new Float32Array(nV * 3);
  const col = new Float32Array(nV * 3);
  const s = (L.seed % 991) * 0.017;
  const x0 = -L.back;
  const x1 = L.len;
  for (let i = 0; i <= NX; i++) {
    const x = x0 + ((x1 - x0) * i) / NX;
    const f = Math.max(0, x / L.len); // 0 at the rim … 1 at the tip
    const tip = i === NX ? 0.35 : 1;
    const T = L.thick * (1 - 0.6 * f) * tip;
    const W = L.width * 0.5 * (1 - 0.35 * f) * tip;
    for (let j = 0; j < RING; j++) {
      const ph = (j / RING) * Math.PI * 2;
      const c = Math.cos(ph);
      const sn = Math.sin(ph);
      const r = 1 + 0.1 * Math.sin(x * 0.11 + ph * 3 + s) + 0.07 * Math.sin(x * 0.29 - ph * 5 + s * 2);
      // top (sn > 0) nearly flat, the underside rounded
      const yo = sn > 0 ? Math.pow(sn, 0.25) * 0.08 * T : sn * T * (0.85 + 0.15 * Math.abs(c));
      const k = (i * RING + j) * 3;
      pos[k] = x + (j % 2 ? 0.8 : -0.8) * (1 - tip * 0.5);
      pos[k + 1] = (sn > 0 ? yo : yo * r) - 0.08 * T;
      pos[k + 2] = Math.sign(c) * Math.pow(Math.abs(c), 0.55) * W * r;
      strataColor(L.topY + pos[k + 1], STRATA, TMP, 3 * Math.sin(pos[k + 2] * 0.07 + x * 0.05), 9);
      const shade = sn < 0 ? 0.62 + 0.25 * (1 + sn) : 1;
      col[k] = (TMP[0] / 255) * shade;
      col[k + 1] = (TMP[1] / 255) * shade;
      col[k + 2] = (TMP[2] / 255) * shade;
    }
  }
  const capA = (NX + 1) * RING;
  const capB = capA + 1;
  pos[capA * 3] = x0;
  pos[capA * 3 + 1] = -L.thick * 0.5;
  pos[capB * 3] = x1 + 1;
  pos[capB * 3 + 1] = -L.thick * 0.12;
  for (const v of [capA, capB]) {
    col[v * 3] = 0.8;
    col[v * 3 + 1] = 0.55;
    col[v * 3 + 2] = 0.4;
  }
  const idx: number[] = [];
  for (let i = 0; i < NX; i++) {
    for (let j = 0; j < RING; j++) {
      const a0 = i * RING + j;
      const a1 = i * RING + ((j + 1) % RING);
      // ring φ runs from +Z (c = 1) toward +Y (sn = 1): outward = (+X step) × (φ step) → (a0, a0+RING, a1)
      idx.push(a0, a0 + RING, a1, a1, a0 + RING, a1 + RING);
    }
  }
  for (let j = 0; j < RING; j++) {
    const j1 = (j + 1) % RING;
    idx.push(capA, j, j1);
    idx.push(capB, NX * RING + j1, NX * RING + j);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return { geo, hull: pos };
}
