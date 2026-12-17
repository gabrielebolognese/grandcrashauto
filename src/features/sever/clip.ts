/**
 * T6-N07 · Sever: pure box × plane clipping (no THREE, no allocation in the hot path: pooled typed arrays).
 * A box clipped by a plane = two convex polyhedra: the corners on each side + the points where the 12 edges cross
 * the plane (≤ 6, the cap polygon, ordered round its centroid). Rapier builds the convex hulls from the point sets;
 * the renderer draws the box with a discard plane + the cap polygon.
 */

/** A cut plane: point P + unit normal n (LOCAL). n points to the side that falls (the "upper" side). */
export interface CutPlane {
  px: number; py: number; pz: number;
  nx: number; ny: number; nz: number;
}

export function makePlane(): CutPlane {
  return { px: 0, py: 0, pz: 0, nx: 0, ny: 1, nz: 0 };
}

export function copyPlane(dst: CutPlane, src: CutPlane): CutPlane {
  dst.px = src.px;
  dst.py = src.py;
  dst.pz = src.pz;
  dst.nx = src.nx;
  dst.ny = src.ny;
  dst.nz = src.nz;
  return dst;
}

/** Signed distance of a point to the plane (+ = the upper / falling side). */
export function planeDist(p: CutPlane, x: number, y: number, z: number): number {
  return (x - p.px) * p.nx + (y - p.py) * p.ny + (z - p.pz) * p.nz;
}

/** Corner i of a box: bit 0 = +x, bit 1 = top, bit 2 = +z. 12 edges = pairs differing in one bit. */
const EDGES = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 0, 2, 1, 3, 4, 6, 5, 7, 0, 4, 1, 5, 2, 6, 3, 7]);

/**
 * The 8 corners (LOCAL xyz) of a bottom-anchored yawed box (the world's building section convention: centre x/z,
 * base y, size w × h × d, yaw about +Y: x' = x cos + z sin, z' = −x sin + z cos).
 */
export function boxCorners(cx: number, y: number, cz: number, w: number, h: number, d: number, yaw: number, out: Float64Array): Float64Array {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  for (let i = 0; i < 8; i++) {
    const lx = (i & 1 ? 0.5 : -0.5) * w;
    const ly = i & 2 ? h : 0;
    const lz = (i & 4 ? 0.5 : -0.5) * d;
    out[i * 3] = cx + lx * c + lz * s;
    out[i * 3 + 1] = y + ly;
    out[i * 3 + 2] = cz - lx * s + lz * c;
  }
  return out;
}

/** Result of one clip (views into pooled arrays: copy what you keep). */
export interface ClipResult {
  /** Points of the upper / lower polyhedra (xyz triples). */
  up: Float64Array;
  nUp: number;
  lo: Float64Array;
  nLo: number;
  /** The cap polygon (xyz triples, ordered counter-clockwise seen from +n). */
  cap: Float64Array;
  nCap: number;
  /** Max distance of a corner above / below the plane (m). */
  maxUp: number;
  maxLo: number;
}

const RES: ClipResult = {
  up: new Float64Array(14 * 3), nUp: 0,
  lo: new Float64Array(14 * 3), nLo: 0,
  cap: new Float64Array(12 * 3), nCap: 0,
  maxUp: 0, maxLo: 0,
};
const _d = new Float64Array(8);
const _ang = new Float64Array(12);
const _ord = new Int32Array(12);
const _tmp = new Float64Array(12 * 3);

/**
 * Clip a convex box (8 corners from `boxCorners`) by the plane. Points exactly on the plane (|d| < 1e-4) go to both
 * sides. Returns the shared pooled result.
 */
export function clipBox(corners: Float64Array, p: CutPlane): ClipResult {
  const r = RES;
  r.nUp = r.nLo = r.nCap = 0;
  r.maxUp = r.maxLo = 0;
  for (let i = 0; i < 8; i++) {
    const x = corners[i * 3], y = corners[i * 3 + 1], z = corners[i * 3 + 2];
    const d = planeDist(p, x, y, z);
    _d[i] = d;
    if (d > r.maxUp) r.maxUp = d;
    if (-d > r.maxLo) r.maxLo = -d;
    if (d >= -1e-4) push(r.up, r.nUp++, x, y, z);
    if (d <= 1e-4) push(r.lo, r.nLo++, x, y, z);
  }
  // edge crossings → cap polygon (and both point sets)
  for (let e = 0; e < 12; e++) {
    const a = EDGES[e * 2], b = EDGES[e * 2 + 1];
    const da = _d[a], db = _d[b];
    if ((da > 1e-4 && db < -1e-4) || (da < -1e-4 && db > 1e-4)) {
      const t = da / (da - db);
      const x = corners[a * 3] + (corners[b * 3] - corners[a * 3]) * t;
      const y = corners[a * 3 + 1] + (corners[b * 3 + 1] - corners[a * 3 + 1]) * t;
      const z = corners[a * 3 + 2] + (corners[b * 3 + 2] - corners[a * 3 + 2]) * t;
      if (r.nCap < 12) push(r.cap, r.nCap++, x, y, z);
      if (r.nUp < 14) push(r.up, r.nUp++, x, y, z);
      if (r.nLo < 14) push(r.lo, r.nLo++, x, y, z);
    }
  }
  if (r.nCap >= 3) orderPolygon(r.cap, r.nCap, p);
  return r;
}

function push(a: Float64Array, i: number, x: number, y: number, z: number): void {
  a[i * 3] = x;
  a[i * 3 + 1] = y;
  a[i * 3 + 2] = z;
}

/** Sort a convex planar polygon by angle round its centroid (counter-clockwise seen from +n). */
function orderPolygon(pts: Float64Array, n: number, p: CutPlane): void {
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < n; i++) {
    cx += pts[i * 3];
    cy += pts[i * 3 + 1];
    cz += pts[i * 3 + 2];
  }
  cx /= n;
  cy /= n;
  cz /= n;
  // basis (u, v) on the plane: u ⟂ n, v = n × u
  let ux: number, uy: number, uz: number;
  if (Math.abs(p.ny) < 0.9) {
    // u = n × up
    ux = -p.nz;
    uy = 0;
    uz = p.nx;
  } else {
    // u = n × x
    ux = 0;
    uy = p.nz;
    uz = -p.ny;
  }
  const ul = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
  ux /= ul;
  uy /= ul;
  uz /= ul;
  const vx = p.ny * uz - p.nz * uy, vy = p.nz * ux - p.nx * uz, vz = p.nx * uy - p.ny * ux;
  for (let i = 0; i < n; i++) {
    const dx = pts[i * 3] - cx, dy = pts[i * 3 + 1] - cy, dz = pts[i * 3 + 2] - cz;
    _ang[i] = Math.atan2(dx * vx + dy * vy + dz * vz, dx * ux + dy * uy + dz * uz);
    _ord[i] = i;
  }
  // insertion sort (n ≤ 12)
  for (let i = 1; i < n; i++) {
    const k = _ord[i];
    let j = i - 1;
    while (j >= 0 && _ang[_ord[j]] > _ang[k]) {
      _ord[j + 1] = _ord[j];
      j--;
    }
    _ord[j + 1] = k;
  }
  for (let i = 0; i < n * 3; i++) _tmp[i] = pts[i];
  for (let i = 0; i < n; i++) {
    const s = _ord[i] * 3;
    pts[i * 3] = _tmp[s];
    pts[i * 3 + 1] = _tmp[s + 1];
    pts[i * 3 + 2] = _tmp[s + 2];
  }
}

/** Area of an ordered planar polygon (m²). */
export function polygonArea(pts: Float64Array, n: number): number {
  let ax = 0, ay = 0, az = 0;
  const x0 = pts[0], y0 = pts[1], z0 = pts[2];
  for (let i = 1; i + 1 < n; i++) {
    const x1 = pts[i * 3] - x0, y1 = pts[i * 3 + 1] - y0, z1 = pts[i * 3 + 2] - z0;
    const x2 = pts[i * 3 + 3] - x0, y2 = pts[i * 3 + 4] - y0, z2 = pts[i * 3 + 5] - z0;
    ax += y1 * z2 - z1 * y2;
    ay += z1 * x2 - x1 * z2;
    az += x1 * y2 - y1 * x2;
  }
  return 0.5 * Math.sqrt(ax * ax + ay * ay + az * az);
}

/**
 * Volume of the part of a box above the plane, estimated from the corner distances (exact for a box cut parallel to
 * a face, close otherwise): box volume × mean of clamp(d / span) over the corners.
 */
export function upperFraction(r: ClipResult): number {
  const span = r.maxUp + r.maxLo;
  if (span <= 1e-6) return 0.5;
  let s = 0;
  for (let i = 0; i < 8; i++) s += Math.max(0, Math.min(1, (_d[i] + r.maxLo) / span));
  return s / 8;
}
