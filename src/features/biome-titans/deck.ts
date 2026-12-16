import * as THREE from 'three';
import { Geo, KIND_BARK, KIND_PLAIN } from '../../terrain/titans/mesh';

/**
 * B16-b · Road ribbons for the titan landmarks (the fallen bridge's deck on the spine, the stump's entrance road, the
 * road under the Root Gate): the spiral road's cross-section (bark shoulders, edge lines, asphalt; optional bark rails,
 * lamps and a skirt down the sides) along any polyline, plus the matching trimesh (surface + rails). Frame = the
 * caller's (a landmark's local frame). No allocations per frame: built once.
 */

export interface DeckPath {
  n: number;
  px: Float32Array;
  py: Float32Array;
  pz: Float32Array;
  /** Horizontal unit to the right of travel. */
  lx: Float32Array;
  lz: Float32Array;
}

export interface DeckOpts {
  width: number;
  /** Bark rails on both edges (m high; 0 = none). */
  rail: number;
  /** A lamp every `lamps` points (0 = none). */
  lamps: number;
  /** Skirt down the sides (m; hides the gap to a curved surface below). */
  skirt: number;
  /** Lift of the surface above the path (m). */
  lift: number;
}

const ASPHALT = 0x3e3e40;
const SHOULDER = 0x6a4a32;
const LINE = 0xe8e0c8;
const UNDER = 0x4a3a2a;
const LAMP = 0xffd08a;

/** A path from points (x, y, z triples, the caller's frame): lateral = right of travel. */
export function deckPath(pts: readonly number[]): DeckPath {
  const n = pts.length / 3;
  const P: DeckPath = { n, px: new Float32Array(n), py: new Float32Array(n), pz: new Float32Array(n), lx: new Float32Array(n), lz: new Float32Array(n) };
  for (let i = 0; i < n; i++) {
    P.px[i] = pts[i * 3];
    P.py[i] = pts[i * 3 + 1];
    P.pz[i] = pts[i * 3 + 2];
  }
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
    let tx = P.px[b] - P.px[a], tz = P.pz[b] - P.pz[a];
    const l = Math.sqrt(tx * tx + tz * tz) || 1;
    tx /= l;
    tz /= l;
    // right of the direction (tx, tz) in this game's yaw convention: (−tz, tx)
    P.lx[i] = -tz;
    P.lz[i] = tx;
  }
  return P;
}

const _c = new THREE.Color();

/** The road surface + shoulders + lines (+ rails, skirt, lamps) of points i0..i1. */
export function deckGeo(P: DeckPath, i0: number, i1: number, o: DeckOpts, g = new Geo()): Geo {
  const W2 = o.width / 2;
  const X = [-W2, -W2 + 1.4, -W2 + 1.7, W2 - 1.7, W2 - 1.4, W2];
  const COL = [SHOULDER, LINE, ASPHALT, LINE, SHOULDER];
  const row = (i: number, off: number, up: number, out: number[]) => {
    out.push(P.px[i] + P.lx[i] * off, P.py[i] + o.lift + up, P.pz[i] + P.lz[i] * off);
  };
  const tmp: number[] = [];
  for (let s = 0; s < X.length - 1; s++) {
    const base = g.count;
    _c.setHex(COL[s]);
    for (let i = i0; i <= i1; i++) {
      tmp.length = 0;
      row(i, X[s], 0.02, tmp);
      row(i, X[s + 1], 0.02, tmp);
      g.vert(tmp[0], tmp[1], tmp[2], 0, 1, 0, _c, 0, KIND_PLAIN);
      g.vert(tmp[3], tmp[4], tmp[5], 0, 1, 0, _c, 0, KIND_PLAIN);
    }
    for (let i = 0; i < i1 - i0; i++) {
      const a = base + i * 2;
      g.quad(a, a + 1, a + 3, a + 2);
    }
  }
  const wall = (off: number, sign: number, h0: number, h1: number, color: number, kind: number) => {
    const base = g.count;
    _c.setHex(color);
    for (let i = i0; i <= i1; i++) {
      tmp.length = 0;
      row(i, off, h0, tmp);
      row(i, off, h1, tmp);
      const nx = P.lx[i] * sign, nz = P.lz[i] * sign;
      g.vert(tmp[0], tmp[1], tmp[2], nx, 0, nz, _c, 0, kind, i * 0.3, h0);
      g.vert(tmp[3], tmp[4], tmp[5], nx, 0, nz, _c, 0, kind, i * 0.3, h1);
    }
    for (let i = 0; i < i1 - i0; i++) {
      const a = base + i * 2;
      if (sign > 0) g.quad(a, a + 2, a + 3, a + 1);
      else g.quad(a, a + 1, a + 3, a + 2);
    }
  };
  const top = Math.max(o.rail, 0.02);
  if (o.skirt > 0 || o.rail > 0) {
    wall(W2, 1, -o.skirt, top, 0x5a3e2a, KIND_BARK);
    wall(-W2, -1, -o.skirt, top, 0x5a3e2a, KIND_BARK);
  }
  if (o.rail > 0) {
    wall(W2 - 0.5, -1, 0, o.rail, 0x6a4a32, KIND_BARK);
    wall(-W2 + 0.5, 1, 0, o.rail, 0x6a4a32, KIND_BARK);
  }
  if (o.skirt > 0) {
    const base = g.count;
    _c.setHex(UNDER);
    for (let i = i0; i <= i1; i++) {
      tmp.length = 0;
      row(i, -W2, -o.skirt, tmp);
      row(i, W2, -o.skirt, tmp);
      g.vert(tmp[0], tmp[1], tmp[2], 0, -1, 0, _c, 0, KIND_PLAIN);
      g.vert(tmp[3], tmp[4], tmp[5], 0, -1, 0, _c, 0, KIND_PLAIN);
    }
    for (let i = 0; i < i1 - i0; i++) {
      const a = base + i * 2;
      g.quad(a, a + 2, a + 3, a + 1);
    }
  }
  if (o.lamps > 0)
    for (let i = i0; i <= i1; i++) {
      if (i % o.lamps !== 0) continue;
      for (const side of [-1, 1]) {
        if ((i / o.lamps) % 2 === (side < 0 ? 0 : 1)) continue; // staggered: one side, then the other
        tmp.length = 0;
        row(i, side * (W2 - 0.3), Math.max(o.rail, 0) + 4.6, tmp);
        g.box(tmp[0], tmp[1], tmp[2], 0.5, 0.35, 0.5, 0, LAMP, KIND_PLAIN, 1);
        tmp.length = 0;
        row(i, side * (W2 - 0.3), Math.max(o.rail, 0), tmp);
        g.box(tmp[0], tmp[1] + 2.2, tmp[2], 0.14, 2.3, 0.14, 0, 0xf4eee2, KIND_PLAIN);
      }
    }
  return g;
}

/** The deck's trimesh (surface + rail tops) of points i0..i1 (caller's frame). */
export function deckTrimesh(P: DeckPath, i0: number, i1: number, o: DeckOpts): { verts: Float32Array; idx: Uint32Array } {
  const W2 = o.width / 2;
  const rail = Math.max(o.rail, 0);
  const v: number[] = [];
  const idx: number[] = [];
  for (let i = i0; i <= i1; i++) {
    const x = P.px[i], y = P.py[i] + o.lift + 0.02, z = P.pz[i], lx = P.lx[i], lz = P.lz[i];
    v.push(x - lx * W2, y + rail, z - lz * W2);
    v.push(x - lx * W2, y, z - lz * W2);
    v.push(x + lx * W2, y, z + lz * W2);
    v.push(x + lx * W2, y + rail, z + lz * W2);
  }
  const cols = rail > 0 ? 3 : 1;
  const k0 = rail > 0 ? 0 : 1;
  for (let i = 0; i < i1 - i0; i++) {
    const a = i * 4, b = a + 4;
    for (let k = k0; k < k0 + cols; k++) idx.push(a + k, b + k, b + k + 1, a + k, b + k + 1, a + k + 1);
  }
  return { verts: new Float32Array(v), idx: new Uint32Array(idx) };
}
