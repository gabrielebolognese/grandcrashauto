import * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B04 · `builder: 'chalet'` (a mountain hut, 7.5 m to the ridge at scale 1): a rubble-stone ground floor, a timber
 * storey with shuttered windows, a balcony across the front (+Z), a wide 28° gable roof (ridge along Z, 0.9 m
 * overhang) with a stone chimney. Footprint 8 × 9 m. The gables and roof are real triangles (no gaps under the eaves).
 */

const STONE = 0x9a948a;
const WOOD = 0x8b5a3c;
const WOOD_DARK = 0x6e442c;
const ROOF = 0x6b3a2e;
const SHUTTER = 0x3f6a46;
const WINDOW = 0x2c3038;

export const CHALET = { w: 8, d: 9, base: 1.6, wall: 4.4, pitchDeg: 28, overhang: 0.9 } as const;

function bodyParts(k: number): ModelPart[] {
  const s = (v: number) => v * k;
  const { w, d, base, wall } = CHALET;
  const parts: ModelPart[] = [
    { prim: 'box', size: [s(w), s(base), s(d)], at: [0, s(base / 2), 0], color: STONE, jitter: 0.04 },
    { prim: 'box', size: [s(w - 0.2), s(wall - base), s(d - 0.2)], at: [0, s((base + wall) / 2), 0], color: WOOD },
    // balcony slab + rail across the front
    { prim: 'box', size: [s(w + 0.4), s(0.18), s(1.3)], at: [0, s(base + 1.15), s(d / 2 + 0.55)], color: WOOD_DARK },
    { prim: 'box', size: [s(w + 0.4), s(0.9), s(0.1)], at: [0, s(base + 1.65), s(d / 2 + 1.15)], color: WOOD_DARK, minor: true },
    // chimney
    { prim: 'box', size: [s(0.8), s(3.2), s(0.8)], at: [s(-2), s(wall + 1.7), s(-2.2)], color: STONE },
  ];
  // windows with shutters: two on the front, two on each side
  const win = (x: number, z: number, rotY: number) => {
    parts.push({ prim: 'box', size: [s(1.1), s(1.1), s(0.08)], at: [s(x), s(base + 1.4), s(z)], rot: [0, rotY, 0], color: WINDOW });
    if (!rotY) parts.push({ prim: 'box', size: [s(0.45), s(1.15), s(0.06)], at: [s(x + 0.8), s(base + 1.4), s(z + 0.02)], color: SHUTTER, minor: true });
  };
  win(-2, d / 2 + 0.01, 0);
  win(1.6, d / 2 + 0.01, 0);
  win(w / 2 + 0.01, -1.8, Math.PI / 2);
  win(w / 2 + 0.01, 1.9, Math.PI / 2);
  win(-w / 2 - 0.01, -1.8, Math.PI / 2);
  win(-w / 2 - 0.01, 1.9, Math.PI / 2);
  parts.push({ prim: 'box', size: [s(1.2), s(2.1), s(0.1)], at: [s(-2.6), s(1.05), s(d / 2 + 0.02)], color: WOOD_DARK });
  return parts;
}

const _c = new THREE.Color();

/** The gable walls and the two roof slabs as raw flat-shaded triangles (position, normal, linear colour). */
function roofTris(k: number, pos: number[], nor: number[], col: number[], rand: () => number): void {
  const { w, d, wall, pitchDeg, overhang } = CHALET;
  const hw = (w / 2) * k;
  const rise = Math.tan((pitchDeg * Math.PI) / 180) * (w / 2 + overhang) * k;
  const y0 = wall * k;
  const yr = y0 + Math.tan((pitchDeg * Math.PI) / 180) * (w / 2) * k;
  const ox = hw + overhang * k;
  const oz = (d / 2 + overhang) * k;
  const ye = yr - rise; // eave height (below the wall top: the overhang drops)
  const t = 0.22 * k; // slab thickness
  const tri = (a: number[], b: number[], c: number[], color: number) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= l;
    ny /= l;
    nz /= l;
    _c.set(color);
    const sh = (0.86 + 0.14 * (ny * 0.5 + 0.5)) * (0.95 + 0.1 * rand());
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    for (let i = 0; i < 3; i++) {
      nor.push(nx, ny, nz);
      col.push(_c.r * sh, _c.g * sh, _c.b * sh);
    }
  };
  const quad = (a: number[], b: number[], c: number[], e: number[], color: number) => {
    tri(a, b, c, color);
    tri(a, c, e, color);
  };
  // gables (front +Z, back −Z): wall top → ridge
  const gz = (d / 2 - 0.1) * k;
  tri([-hw, y0, gz], [hw, y0, gz], [0, yr, gz], WOOD);
  tri([hw, y0, -gz], [-hw, y0, -gz], [0, yr, -gz], WOOD);
  // roof slabs (top + underside + eave edges), ridge along Z
  for (const sx of [-1, 1]) {
    const r0 = [0, yr + t, -oz], r1 = [0, yr + t, oz];
    const e0 = [sx * ox, ye + t, -oz], e1 = [sx * ox, ye + t, oz];
    const u0 = [0, yr, -oz], u1 = [0, yr, oz];
    const f0 = [sx * ox, ye, -oz], f1 = [sx * ox, ye, oz];
    if (sx > 0) {
      quad(r0, r1, e1, e0, ROOF);
      quad(u1, u0, f0, f1, WOOD_DARK);
      quad(e0, e1, f1, f0, ROOF);
      quad(r1, u1, f1, e1, ROOF);
      quad(u0, r0, e0, f0, ROOF);
    } else {
      quad(r1, r0, e0, e1, ROOF);
      quad(u0, u1, f1, f0, WOOD_DARK);
      quad(e1, e0, f0, f1, ROOF);
      quad(u1, r1, e1, f1, ROOF);
      quad(r0, u0, f0, e0, ROOF);
    }
  }
}

/** One chalet geometry at height scale k (exported: the resort's hut-sized outbuildings can reuse it). */
export function chaletGeometry(k: number, lod: 0 | 1 | 2, rand: () => number): THREE.BufferGeometry {
  const body = partsGeometry(bodyParts(k), lod, 'chalet', rand);
  const pos = Array.from((body.getAttribute('position') as THREE.BufferAttribute).array as Float32Array);
  const nor = Array.from((body.getAttribute('normal') as THREE.BufferAttribute).array as Float32Array);
  const col = Array.from((body.getAttribute('color') as THREE.BufferAttribute).array as Float32Array);
  body.dispose();
  roofTris(k, pos, nor, col, rand);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return g;
}

export default defineModelBuilder('chalet', (recipe, lod, rand): THREE.BufferGeometry => chaletGeometry((recipe.height || 7.5) / 7.5, lod, rand));
