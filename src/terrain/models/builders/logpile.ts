import * as THREE from 'three';
import { defineModelBuilder } from '../recipe';

/**
 * B03 · logs and log piles of the logging camps (src/features/biome-forest). One log = a 12 m trunk section lying
 * along local X (centred at the origin, radius 0.42 m): bark sides and pale cut ends (≈ 32 triangles). A pile = 40 logs
 * in seven rows (9, 8, 7, 6, 5, 3, 2) stacked in each other's grooves, 7.6 m deep and 4.6 m high, pile space +Z = the
 * downhill side (the chute end). `builder: 'logpile'` = a whole static pile as one model (for defs that scatter them).
 */
export const LOG = { length: 12, radius: 0.42, sides: 8 } as const;
export const PILE_ROWS = [9, 8, 7, 6, 5, 3, 2] as const;
export const PILE_COUNT = PILE_ROWS.reduce((a, b) => a + b, 0);

const _c = new THREE.Color();

/** One log (axis X, centred). `k` scales it (1 = 12 m × 0.42 m). Non-indexed, flat shaded, linear vertex colours. */
export function logGeometry(k = 1): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const col: number[] = [];
  const L = (LOG.length / 2) * k;
  const R = LOG.radius * k;
  const N = LOG.sides;
  const push = (x: number, y: number, z: number, nx: number, ny: number, nz: number, hex: number, sh: number) => {
    _c.set(hex);
    pos.push(x, y, z);
    nor.push(nx, ny, nz);
    col.push(_c.r * sh, _c.g * sh, _c.b * sh);
  };
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * Math.PI * 2;
    const a1 = ((i + 1) / N) * Math.PI * 2;
    const am = (a0 + a1) / 2;
    const y0 = Math.cos(a0) * R, z0 = Math.sin(a0) * R;
    const y1 = Math.cos(a1) * R, z1 = Math.sin(a1) * R;
    const ny = Math.cos(am), nz = Math.sin(am);
    const bark = i % 3 === 0 ? 0x7a4e2e : 0x8a5a36;
    const sh = 0.8 + 0.2 * (ny * 0.5 + 0.5);
    // side quad (two triangles), outward normal
    push(-L, y0, z0, 0, ny, nz, bark, sh);
    push(L, y1, z1, 0, ny, nz, bark, sh);
    push(L, y0, z0, 0, ny, nz, bark, sh);
    push(-L, y0, z0, 0, ny, nz, bark, sh);
    push(-L, y1, z1, 0, ny, nz, bark, sh);
    push(L, y1, z1, 0, ny, nz, bark, sh);
    // cut ends (fans)
    push(L, 0, 0, 1, 0, 0, 0xd8b27a, 1);
    push(L, y0, z0, 1, 0, 0, 0xd8b27a, 1);
    push(L, y1, z1, 1, 0, 0, 0xcaa06a, 1);
    push(-L, 0, 0, -1, 0, 0, 0xd8b27a, 0.92);
    push(-L, y1, z1, -1, 0, 0, 0xcaa06a, 0.92);
    push(-L, y0, z0, -1, 0, 0, 0xd8b27a, 0.92);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.computeBoundingSphere();
  return g;
}

/**
 * The 40 log centres of a pile in pile space (x = 0: logs lie along X; z across the pile, +Z downhill; y up from the
 * pile base), bottom row first: out = [y, z] pairs. Returns the count.
 */
export function pileLayout(out: number[]): number {
  out.length = 0;
  const d = LOG.radius * 2 * 1.02;
  let n = 0;
  for (let r = 0; r < PILE_ROWS.length; r++) {
    const c = PILE_ROWS[r];
    const y = LOG.radius + r * d * 0.87;
    for (let i = 0; i < c; i++) {
      out.push(y, (i - (c - 1) / 2) * d);
      n++;
    }
  }
  return n;
}

export default defineModelBuilder('logpile', (recipe): THREE.BufferGeometry => {
  const one = logGeometry((recipe.height || 4.6) / 4.6);
  const P = one.getAttribute('position') as THREE.BufferAttribute;
  const N = one.getAttribute('normal') as THREE.BufferAttribute;
  const C = one.getAttribute('color') as THREE.BufferAttribute;
  const lay: number[] = [];
  const n = pileLayout(lay);
  const k = (recipe.height || 4.6) / 4.6;
  const pos = new Float32Array(P.count * 3 * n);
  const nor = new Float32Array(P.count * 3 * n);
  const col = new Float32Array(P.count * 3 * n);
  for (let l = 0; l < n; l++) {
    const y = lay[l * 2] * k;
    const z = lay[l * 2 + 1] * k;
    for (let i = 0; i < P.count; i++) {
      const o = (l * P.count + i) * 3;
      pos[o] = P.getX(i);
      pos[o + 1] = P.getY(i) + y;
      pos[o + 2] = P.getZ(i) + z;
      nor[o] = N.getX(i);
      nor[o + 1] = N.getY(i);
      nor[o + 2] = N.getZ(i);
      const sh = 0.9 + 0.1 * ((l * 7) % 3) * 0.5;
      col[o] = C.getX(i) * sh;
      col[o + 1] = C.getY(i) * sh;
      col[o + 2] = C.getZ(i) * sh;
    }
  }
  one.dispose();
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
});
