import * as THREE from 'three';
import type { ParamValues } from '../spawn/params';
import { KIT } from './config';
import { DOMINO_TILES } from './shapes';
import { P_BARREL, P_BARRELX, P_CRATE, P_DOMINO, P_PIN, type PieceSpec } from './Pieces';

/**
 * G08 · Pure prefab layouts: params + scale + seed → piece specs in the prefab frame (origin = the placement point on
 * the ground, +Z = away from you, +X = your left; y up). The first thing you hit sits at the origin.
 */

const num = (v: ParamValues, k: string, d: number): number => {
  const x = v[k];
  return typeof x === 'number' && Number.isFinite(x) ? x : d;
};
const str = (v: ParamValues, k: string, d: string): string => (typeof v[k] === 'string' ? (v[k] as string) : d);

export function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const _c = new THREE.Color();

/** Colour schemes shared by dominoes and pins (i of n). */
export function schemeColor(scheme: string, i: number, n: number, rnd: () => number): number {
  switch (scheme) {
    case 'rainbow':
      return _c.setHSL((i / Math.max(1, n)) * 0.92, 0.78, 0.6).getHex();
    case 'coral':
      return i % 2 ? 0xff7a6b : 0xfff4e0;
    case 'neon':
      return [0xff3fd2, 0x3ff2ff, 0xb46bff, 0x5dff8f][i % 4];
    case 'gold':
      return _c.setHSL(0.12, 0.75, 0.5 + rnd() * 0.12).getHex();
    case 'ebony':
      return 0x5a5660;
    default:
      return 0xffffff; // ivory / classic: the texture's own colours
  }
}

export type PathKind = 'straight' | 'arc' | 'spiral';

/**
 * Points + headings along a domino path: n points `sp` apart, starting at the origin heading +Z.
 * arc = a right-hand curve (≤ 300°), spiral = an Archimedean spiral winding inward (arms `gap` apart).
 */
export function pathPoints(kind: PathKind, n: number, sp: number, gap: number, minR: number, out: Float32Array): void {
  if (kind === 'straight') {
    for (let i = 0; i < n; i++) {
      out[i * 3] = 0;
      out[i * 3 + 1] = i * sp;
      out[i * 3 + 2] = 0;
    }
    return;
  }
  const L = Math.max(sp, (n - 1) * sp);
  if (kind === 'arc') {
    const R = Math.max(minR, L / ((300 * Math.PI) / 180));
    for (let i = 0; i < n; i++) {
      const phi = (i * sp) / R;
      // centre at (−R, 0): turning right (toward −X)
      out[i * 3] = -R + R * Math.cos(phi);
      out[i * 3 + 1] = R * Math.sin(phi);
      out[i * 3 + 2] = -phi; // heading: +Z rotated right by phi
    }
    return;
  }
  // spiral r = bθ, walked from the outer end inward (s = arc length from the outer end)
  const b = gap / (2 * Math.PI);
  const th0 = Math.max(minR / b, 2.5);
  const th1 = Math.sqrt((2 * L) / b + th0 * th0);
  let ax = 0;
  let az = 0;
  let rot = 0;
  for (let i = 0; i < n; i++) {
    const s = i * sp;
    const th = Math.sqrt(Math.max(th0 * th0, th1 * th1 - (2 * s) / b));
    const r = b * th;
    const x = r * Math.cos(th);
    const z = r * Math.sin(th);
    // travel direction (decreasing θ) = −dP/dθ
    const tx = -(b * Math.cos(th) - r * Math.sin(th));
    const tz = -(b * Math.sin(th) + r * Math.cos(th));
    if (i === 0) {
      ax = x;
      az = z;
      rot = Math.atan2(tx, tz); // rotate the whole path by −rot so the start heads +Z
    }
    const dx = x - ax;
    const dz = z - az;
    const c = Math.cos(rot);
    const sn = Math.sin(rot);
    out[i * 3] = dx * c - dz * sn;
    out[i * 3 + 1] = dx * sn + dz * c;
    out[i * 3 + 2] = Math.atan2(tx * c - tz * sn, tx * sn + tz * c);
  }
}

let pathBuf = new Float32Array(3 * 256);

/** kit.dominowall: count, height, path, color. Spacing 0.6 × height. */
export function buildDominoes(v: ParamValues, scale: number, seed: number, maxN: number): PieceSpec[] {
  const n = Math.max(2, Math.min(maxN, Math.round(num(v, 'count', 60))));
  const h = num(v, 'height', 4) * scale;
  const D = KIT.domino;
  const w = h * D.width;
  const t = h * D.thick;
  const sp = h * 0.6;
  const path = str(v, 'path', 'straight') as PathKind;
  if (pathBuf.length < n * 3) pathBuf = new Float32Array(n * 3);
  pathPoints(path, n, sp, Math.max(h * 1.25, w + 1.2), h * 2.6, pathBuf);
  const mass = Math.max(D.massMin, Math.min(D.massMax, D.massMin * Math.pow(h / 2, 2.5)));
  const scheme = str(v, 'color', 'rainbow');
  const rnd = mulberry(seed);
  const out: PieceSpec[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      kind: P_DOMINO, ox: pathBuf[i * 3], oy: h / 2, oz: pathBuf[i * 3 + 1], yaw: pathBuf[i * 3 + 2],
      sx: w, sy: h, sz: t, mass, color: schemeColor(scheme, i, n, rnd), tile: (i + (seed & 3)) % DOMINO_TILES,
    });
  }
  return out;
}

/** kit.pins: 10 pins in a triangle (head pin at the origin, pointing at you), height. */
export function buildPins(v: ParamValues, scale: number, seed: number): PieceSpec[] {
  const h = num(v, 'height', 10) * scale;
  const d = h * KIT.pin.spacing;
  const mass = KIT.pin.massK * (h / 2) * (h / 2);
  const scheme = str(v, 'color', 'classic');
  const rnd = mulberry(seed);
  const out: PieceSpec[] = [];
  let i = 0;
  for (let row = 0; row < 4; row++)
    for (let j = 0; j <= row; j++) {
      out.push({
        kind: P_PIN, ox: (j - row / 2) * d, oy: h / 2, oz: row * d * 0.866, yaw: rnd() * Math.PI * 2,
        sx: h, sy: h, sz: h, mass, color: schemeColor(scheme, i++, 10, rnd),
      });
    }
  return out;
}

const BARREL_TINTS = [0x3d7fc4, 0x4f9a5a, 0x9aa3ad, 0xe8c547, 0x2f9a9a];

/** kit.barrelpyramid: a tetrahedral stack (levels 3–10 → 10…220 barrels), explosive %. Front row at the origin. */
export function buildBarrels(v: ParamValues, scale: number, seed: number, maxN: number): PieceSpec[] {
  let L = Math.max(1, Math.min(10, Math.round(num(v, 'levels', 5))));
  while (L > 1 && (L * (L + 1) * (L + 2)) / 6 > maxN) L--;
  const pct = Math.max(0, Math.min(100, num(v, 'explosive', 30))) / 100;
  const B = KIT.barrel;
  const r = B.radius * scale;
  const hgt = B.height * scale;
  const rp = r * 1.03;
  const rnd = mulberry(seed);
  const out: PieceSpec[] = [];
  // the bottom triangle's centroid sits (L − 1) · √3 rp / 3 behind its front row
  const cz = rp + ((L - 1) * Math.sqrt(3) * rp) / 3;
  for (let k = 0; k < L; k++) {
    const m = L - k;
    const y = hgt / 2 + k * (hgt + 0.004 * scale);
    // a size-m triangle centred on its centroid (rows along x, front row first)
    const c0 = ((m - 1) * Math.sqrt(3) * rp) / 3;
    for (let row = 0; row < m; row++) {
      const inRow = m - row;
      for (let j = 0; j < inRow; j++) {
        const x = (j - (inRow - 1) / 2) * 2 * rp;
        const z = row * Math.sqrt(3) * rp - c0;
        const ex = rnd() < pct;
        out.push({
          kind: ex ? P_BARRELX : P_BARREL, ox: x, oy: y, oz: z + cz, yaw: rnd() * Math.PI * 2,
          sx: r, sy: hgt, sz: r, mass: B.mass * scale * scale * scale, color: ex ? 0xffffff : BARREL_TINTS[Math.floor(rnd() * BARREL_TINTS.length)],
        });
      }
    }
  }
  return out;
}

/** kit.crate: one explosive crate (size by scale). */
export function buildCrate(_v: ParamValues, scale: number): PieceSpec[] {
  const e = KIT.crate.size * scale;
  return [{ kind: P_CRATE, ox: 0, oy: e / 2 + 0.01, oz: e / 2, yaw: 0, sx: e, sy: e, sz: e, mass: KIT.crate.mass * scale * scale * scale, color: 0xffffff }];
}

/** Ground-standing pieces (dominoes, pins) follow the ground under each one; stacks keep one base height. */
export function standsAlone(kind: number): boolean {
  return kind === P_DOMINO || kind === P_PIN;
}

