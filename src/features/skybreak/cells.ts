/**
 * T4-N06 · the cracked sky's cells (pure, no three.js): a jittered-grid Voronoi in the azimuthal-equidistant plane of
 * the impact direction d0 (q = θ / cellRad · (cos ψ, sin ψ)). The SAME integer hash runs in GLSL (`CELL_GLSL`), so the
 * shader's crack lines / open cells and the CPU's pane polygons agree bit for bit. Cells are addressed by grid (i, j)
 * in [-16, 15] (the 32 × 32 open texture).
 */

export const GRID = 16;

export function hash32(x: number): number {
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b | 0);
  x ^= x >>> 16;
  return x >>> 0;
}

/** Seed of cell (i, j) in q units → out[0], out[1]. */
export function seedOf(i: number, j: number, seed: number, jitter: number, out: Float64Array | number[], k = 0): void {
  const h = hash32((Math.imul(i + 4096, 73856093) ^ Math.imul(j + 4096, 19349663) ^ seed) >>> 0);
  const h2 = hash32((h ^ 0x9e3779b9) >>> 0);
  out[k] = i + 0.5 + ((h & 0xffffff) / 16777216 - 0.5) * jitter;
  out[k + 1] = j + 0.5 + ((h2 & 0xffffff) / 16777216 - 0.5) * jitter;
}

/** The impact frame: d0 (unit, outward) and two tangents. */
export interface CapFrame {
  d0x: number; d0y: number; d0z: number;
  e1x: number; e1y: number; e1z: number;
  e2x: number; e2y: number; e2z: number;
  cell: number;
  seed: number;
  jitter: number;
}

export function makeFrame(dx: number, dy: number, dz: number, cell: number, seed: number, jitter: number): CapFrame {
  const l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
  dx /= l; dy /= l; dz /= l;
  // e1 = horizontal-ish tangent
  let ax = 0, ay = 0, az = 1;
  if (Math.abs(dz) > 0.9) { ax = 1; az = 0; }
  // e1 = normalize(a − d0 (a·d0))
  const ad = ax * dx + ay * dy + az * dz;
  let e1x = ax - dx * ad, e1y = ay - dy * ad, e1z = az - dz * ad;
  const l1 = Math.sqrt(e1x * e1x + e1y * e1y + e1z * e1z) || 1;
  e1x /= l1; e1y /= l1; e1z /= l1;
  // e2 = d0 × e1
  const e2x = dy * e1z - dz * e1y, e2y = dz * e1x - dx * e1z, e2z = dx * e1y - dy * e1x;
  return { d0x: dx, d0y: dy, d0z: dz, e1x, e1y, e1z, e2x, e2y, e2z, cell, seed, jitter };
}

/** Direction → q (writes out[0..1]); returns θ (rad from d0). */
export function dirToQ(f: CapFrame, x: number, y: number, z: number, out: Float64Array | number[]): number {
  const c = x * f.d0x + y * f.d0y + z * f.d0z;
  const vx = x - f.d0x * c, vy = y - f.d0y * c, vz = z - f.d0z * c;
  const s = Math.sqrt(vx * vx + vy * vy + vz * vz);
  const th = Math.atan2(s, c);
  if (s < 1e-9) {
    out[0] = 0;
    out[1] = 0;
    return th;
  }
  const k = th / f.cell / s;
  out[0] = (vx * f.e1x + vy * f.e1y + vz * f.e1z) * k;
  out[1] = (vx * f.e2x + vy * f.e2y + vz * f.e2z) * k;
  return th;
}

/** q → unit direction (out[k..k+2]). */
export function qToDir(f: CapFrame, qx: number, qy: number, out: Float64Array | number[], k = 0): void {
  const r = Math.sqrt(qx * qx + qy * qy);
  const th = r * f.cell;
  const st = Math.sin(th), ct = Math.cos(th);
  const cx = r > 1e-9 ? qx / r : 1, cy = r > 1e-9 ? qy / r : 0;
  out[k] = f.d0x * ct + (f.e1x * cx + f.e2x * cy) * st;
  out[k + 1] = f.d0y * ct + (f.e1y * cx + f.e2y * cy) * st;
  out[k + 2] = f.d0z * ct + (f.e1z * cx + f.e2z * cy) * st;
}

const _s = new Float64Array(2);
const _t = new Float64Array(2);

/** The cell (grid i, j packed as (i + 16) + (j + 16) · 32, or −1 outside the grid) nearest to q. */
export function cellAt(f: CapFrame, qx: number, qy: number): number {
  const ix = Math.floor(qx), iy = Math.floor(qy);
  let best = 1e9, bi = 0, bj = 0;
  for (let y = -1; y <= 1; y++)
    for (let x = -1; x <= 1; x++) {
      seedOf(ix + x, iy + y, f.seed, f.jitter, _s);
      const d = (_s[0] - qx) ** 2 + (_s[1] - qy) ** 2;
      if (d < best) {
        best = d;
        bi = ix + x;
        bj = iy + y;
      }
    }
  if (bi < -GRID || bi >= GRID || bj < -GRID || bj >= GRID) return -1;
  return bi + GRID + (bj + GRID) * GRID * 2;
}

export const cellI = (c: number): number => (c % (GRID * 2)) - GRID;
export const cellJ = (c: number): number => Math.floor(c / (GRID * 2)) - GRID;

/**
 * The Voronoi polygon of cell (i, j) in q space (convex, CCW), clipped by the bisectors of its 5 × 5 neighbourhood.
 * Returns the vertex count written into out (x, y pairs), ≤ maxV (0 = too many vertices).
 */
export function cellPolygon(f: CapFrame, i: number, j: number, out: Float64Array, maxV: number): number {
  seedOf(i, j, f.seed, f.jitter, _s);
  const sx = _s[0], sy = _s[1];
  // start: a square around the seed
  let poly: number[] = [sx - 3, sy - 3, sx + 3, sy - 3, sx + 3, sy + 3, sx - 3, sy + 3];
  for (let y = -2; y <= 2; y++)
    for (let x = -2; x <= 2; x++) {
      if (x === 0 && y === 0) continue;
      seedOf(i + x, j + y, f.seed, f.jitter, _t);
      const nx = _t[0] - sx, ny = _t[1] - sy;
      const mx = (_t[0] + sx) / 2, my = (_t[1] + sy) / 2;
      // keep points p with (p − m)·n ≤ 0
      const res: number[] = [];
      const n = poly.length / 2;
      for (let k = 0; k < n; k++) {
        const ax = poly[k * 2], ay = poly[k * 2 + 1];
        const bx = poly[((k + 1) % n) * 2], by = poly[((k + 1) % n) * 2 + 1];
        const da = (ax - mx) * nx + (ay - my) * ny;
        const db = (bx - mx) * nx + (by - my) * ny;
        if (da <= 0) res.push(ax, ay);
        if ((da <= 0) !== (db <= 0)) {
          const t = da / (da - db);
          res.push(ax + (bx - ax) * t, ay + (by - ay) * t);
        }
      }
      poly = res;
      if (poly.length < 6) return 0;
    }
  const n = poly.length / 2;
  if (n > maxV) return 0;
  for (let k = 0; k < poly.length; k++) out[k] = poly[k];
  return n;
}

/** GLSL twin of seedOf / dirToQ + the cell lookup (open texture 32 × 32, R = open 0..1). */
export const CELL_GLSL = /* glsl */ `
uniform float uSbSeed;
uniform float uSbJit;
uniform float uSbCell;
uniform vec3 uSbD0;
uniform vec3 uSbE1;
uniform vec3 uSbE2;
uniform sampler2D uSbOpen;

uint sbHash(uint x) {
  x ^= x >> 16u;
  x *= 0x7feb352du;
  x ^= x >> 15u;
  x *= 0x846ca68bu;
  x ^= x >> 16u;
  return x;
}
vec2 sbSeed(ivec2 c) {
  uint h = sbHash((uint(c.x + 4096) * 73856093u) ^ (uint(c.y + 4096) * 19349663u) ^ uint(uSbSeed));
  uint h2 = sbHash(h ^ 0x9e3779b9u);
  return vec2(c) + 0.5 + (vec2(float(h & 0xffffffu), float(h2 & 0xffffffu)) / 16777216.0 - 0.5) * uSbJit;
}
float sbOpen(ivec2 c) {
  if (c.x < -16 || c.x > 15 || c.y < -16 || c.y > 15) return 0.0;
  return texelFetch(uSbOpen, c + 16, 0).r;
}
// q (cell units) of a unit direction; th = angle from d0
vec2 sbQ(vec3 d, out float th) {
  float c = dot(d, uSbD0);
  vec3 v = d - uSbD0 * c;
  float s = length(v);
  th = atan(s, c);
  if (s < 1e-6) return vec2(0.0);
  return vec2(dot(v, uSbE1), dot(v, uSbE2)) * (th / uSbCell / s);
}
// nearest cell of q: returns its grid coord; edge = distance (cells) to the nearest border, rim = to the nearest
// border with a cell of another open state, own = this cell's open value, hid = 0..1 cell hash
ivec2 sbCells(vec2 q, out float edge, out float rim, out float own, out float hid) {
  ivec2 ip = ivec2(floor(q));
  float bd = 1e9;
  vec2 best = vec2(0.0);
  ivec2 bc = ip;
  for (int y = -1; y <= 1; y++)
    for (int x = -1; x <= 1; x++) {
      ivec2 c = ip + ivec2(x, y);
      vec2 s = sbSeed(c);
      vec2 dd = s - q;
      float d = dot(dd, dd);
      if (d < bd) { bd = d; best = s; bc = c; }
    }
  own = sbOpen(bc);
  edge = 1e9;
  rim = 1e9;
  for (int y = -1; y <= 1; y++)
    for (int x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) continue;
      ivec2 c = bc + ivec2(x, y);
      vec2 s = sbSeed(c);
      vec2 n = s - best;
      float e = dot(0.5 * (best + s) - q, normalize(n));
      edge = min(edge, e);
      if (abs(sbOpen(c) - own) > 0.5) rim = min(rim, e);
    }
  hid = fract(best.x * 0.6180339 + best.y * 0.4142135);
  return bc;
}
`;

/** Deep space in a direction: stars + a slow violet nebula (no world position: origin-free). */
export const SPACE_GLSL = /* glsl */ `
// stars + slow violet nebula in a direction (deep space; no world position)
float sbH3(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
float sbN3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(sbH3(i), sbH3(i + vec3(1, 0, 0)), f.x), mix(sbH3(i + vec3(0, 1, 0)), sbH3(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(sbH3(i + vec3(0, 0, 1)), sbH3(i + vec3(1, 0, 1)), f.x), mix(sbH3(i + vec3(0, 1, 1)), sbH3(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
float sbStarLayer(vec3 d, float scale, float thr) {
  vec3 p = d * scale;
  vec3 c = floor(p);
  float h = sbH3(c);
  if (h < thr) return 0.0;
  vec3 sp = c + 0.5 + (vec3(sbH3(c + 7.1), sbH3(c + 13.7), sbH3(c + 21.3)) - 0.5) * 0.7;
  float r = length(p - sp);
  return smoothstep(0.16, 0.0, r) * (h - thr) / (1.0 - thr);
}
vec3 sbSpace(vec3 d, float t) {
  vec3 col = vec3(0.004, 0.003, 0.012);
  float n = sbN3(d * 2.2 + vec3(t * 0.01, 0.0, t * 0.007)) * 0.55 + sbN3(d * 5.1 - t * 0.013) * 0.3 + sbN3(d * 11.0) * 0.15;
  float neb = smoothstep(0.42, 0.85, n);
  vec3 nc = mix(vec3(0.22, 0.05, 0.42), vec3(0.05, 0.28, 0.45), sbN3(d * 1.3 + 4.0));
  col += nc * neb * 0.9 + vec3(0.6, 0.25, 0.9) * pow(neb, 3.0) * 0.6;
  float s = sbStarLayer(d, 220.0, 0.82) * 2.4 + sbStarLayer(d, 90.0, 0.9) * 4.0 + sbStarLayer(d, 520.0, 0.75) * 0.9;
  float tw = 0.75 + 0.25 * sin(t * 3.0 + sbH3(floor(d * 220.0)) * 40.0);
  col += vec3(0.85, 0.9, 1.0) * s * tw;
  return col;
}
`;
