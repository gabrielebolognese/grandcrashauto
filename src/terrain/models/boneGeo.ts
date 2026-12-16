import * as THREE from 'three';

/**
 * B17 · bone geometry kit (LEAF: three only; the scatter builders vertebra / ribcage / skull / skeleton and the live
 * module src/features/biome-bones share it). Indexed buffers with position, normal and LINEAR vertex colours:
 *  - `tube`: a lofted tube along a polyline (parallel-transport frames) with knuckle bulges at the ends, the radius
 *    tapering r0 → r1, a faint porous banding in the colour, capped ends;
 *  - `vertebra`: a unit vertebra (centrum along +X, radius 1, neural spine up +Y leaning back, transverse processes ±Z);
 *  - `skull`: a unit skull (+X = snout, length 1, width / height 1 before scaling), eye sockets and the nasal hollow
 *    pressed in and darkened, a brow ridge, a jaw line, a row of teeth; `hollow` = an inner shell (arena) and an open
 *    back so a car drives in.
 */

export class GeoBuf {
  pos: number[] = [];
  nrm: number[] = [];
  col: number[] = [];
  idx: number[] = [];
  get count(): number {
    return this.pos.length / 3;
  }
  toGeometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

const _c = new THREE.Color();
const _t = new THREE.Vector3();
const _n = new THREE.Vector3();
const _b = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _tmp = new THREE.Vector3();

/** sRGB hex → linear rgb into out. */
export function lin(hex: number, out: THREE.Color = _c): THREE.Color {
  return out.setHex(hex);
}

/** Deterministic hash of a float (colour mottling). */
function h1(x: number): number {
  const s = Math.sin(x * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

/**
 * A tube along `path` (≥ 2 points) with radius r0 → r1 (knuckles: ends bulge × (1 + knuckle)), `sides` around, caps on.
 * Colours: `color` (linear rgb) mottled, ends a shade darker.
 */
export function tube(buf: GeoBuf, path: readonly THREE.Vector3[], r0: number, r1: number, sides: number, color: THREE.Color, knuckle = 0.45, caps = true, seed = 0): void {
  const n = path.length;
  if (n < 2) return;
  const base = buf.count;
  // frames: parallel transport from an initial normal
  _t.subVectors(path[1], path[0]).normalize();
  if (Math.abs(_t.y) < 0.9) _n.set(0, 1, 0);
  else _n.set(1, 0, 0);
  _b.crossVectors(_t, _n).normalize();
  _n.crossVectors(_b, _t).normalize();
  // arc length for the radius profile
  let total = 0;
  const acc: number[] = [0];
  for (let i = 1; i < n; i++) {
    total += path[i].distanceTo(path[i - 1]);
    acc.push(total);
  }
  for (let i = 0; i < n; i++) {
    if (i > 0) {
      // transport the frame along the new tangent
      const prevT = _tmp.copy(_t);
      if (i < n - 1) _t.subVectors(path[i + 1], path[i - 1]).normalize();
      else _t.subVectors(path[i], path[i - 1]).normalize();
      const axis = _q.crossVectors(prevT, _t);
      const s = axis.length();
      if (s > 1e-6) {
        axis.multiplyScalar(1 / s);
        const ang = Math.asin(Math.min(1, s));
        _n.applyAxisAngle(axis, ang);
        _b.applyAxisAngle(axis, ang);
      }
    }
    const u = total > 0 ? acc[i] / total : 0;
    const bulge = 1 + knuckle * (Math.exp(-Math.pow(u / 0.07, 2)) + Math.exp(-Math.pow((1 - u) / 0.07, 2)));
    const r = (r0 + (r1 - r0) * u) * bulge;
    const shade = 0.82 + 0.18 * (1 - Math.max(Math.exp(-Math.pow(u / 0.1, 2)), Math.exp(-Math.pow((1 - u) / 0.1, 2)))) * (0.85 + 0.3 * h1(i * 1.7 + seed));
    for (let k = 0; k < sides; k++) {
      const a = (k / sides) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const nx = _n.x * ca + _b.x * sa;
      const ny = _n.y * ca + _b.y * sa;
      const nz = _n.z * ca + _b.z * sa;
      buf.pos.push(path[i].x + nx * r, path[i].y + ny * r, path[i].z + nz * r);
      buf.nrm.push(nx, ny, nz);
      const m = shade * (0.94 + 0.12 * h1(i * 3.1 + k * 7.7 + seed));
      buf.col.push(color.r * m, color.g * m, color.b * m);
    }
  }
  for (let i = 0; i < n - 1; i++) {
    for (let k = 0; k < sides; k++) {
      const a = base + i * sides + k;
      const b = base + i * sides + ((k + 1) % sides);
      const c = a + sides;
      const d = b + sides;
      buf.idx.push(a, c, b, b, c, d);
    }
  }
  if (caps) {
    for (const end of [0, n - 1]) {
      const ci = buf.count;
      const p = path[end];
      _p.subVectors(path[end === 0 ? 1 : n - 2], p).normalize().multiplyScalar(-1);
      buf.pos.push(p.x, p.y, p.z);
      buf.nrm.push(_p.x, _p.y, _p.z);
      buf.col.push(color.r * 0.8, color.g * 0.8, color.b * 0.8);
      const ring = base + end * sides;
      for (let k = 0; k < sides; k++) {
        const a = ring + k;
        const b = ring + ((k + 1) % sides);
        if (end === 0) buf.idx.push(ci, a, b);
        else buf.idx.push(ci, b, a);
      }
    }
  }
}

/** A squashed sphere (lat-long) centred at c with radii (rx, ry, rz), `seg` around. */
export function blob(buf: GeoBuf, c: THREE.Vector3, rx: number, ry: number, rz: number, seg: number, color: THREE.Color, jitter = 0.08, seed = 0): void {
  const base = buf.count;
  const rings = Math.max(3, Math.round(seg / 2));
  for (let i = 0; i <= rings; i++) {
    const th = (i / rings) * Math.PI;
    const st = Math.sin(th);
    const ct = Math.cos(th);
    for (let k = 0; k <= seg; k++) {
      const ph = (k / seg) * Math.PI * 2;
      const x = st * Math.cos(ph);
      const z = st * Math.sin(ph);
      const j = 1 + jitter * (h1(i * 5.3 + (k % seg) * 2.9 + seed) - 0.5) * (i > 0 && i < rings ? 1 : 0);
      buf.pos.push(c.x + x * rx * j, c.y + ct * ry * j, c.z + z * rz * j);
      _p.set(x / rx, ct / ry, z / rz).normalize();
      buf.nrm.push(_p.x, _p.y, _p.z);
      const m = 0.9 + 0.12 * h1(i * 1.3 + k * 4.1 + seed);
      buf.col.push(color.r * m, color.g * m, color.b * m);
    }
  }
  for (let i = 0; i < rings; i++) {
    for (let k = 0; k < seg; k++) {
      const a = base + i * (seg + 1) + k;
      const b = a + 1;
      const c2 = a + seg + 1;
      const d = c2 + 1;
      buf.idx.push(a, c2, b, b, c2, d);
    }
  }
}

const v3 = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

/**
 * A unit vertebra: centrum along +X (radius 1, length 1.1, rimmed), the neural spine up (+Y, leaning back toward −X),
 * two transverse processes (±Z), knobbed. `detail` 0 = far (4 sides), 1 = mid, 2 = near.
 */
export function vertebra(buf: GeoBuf, detail: 0 | 1 | 2, bone: number, shade: number): void {
  const s = detail === 2 ? 10 : detail === 1 ? 7 : 5;
  const cb = lin(bone, new THREE.Color());
  const cs = lin(shade, new THREE.Color());
  // centrum: a rimmed drum
  tube(buf, [v3(-0.56, 0, 0), v3(-0.4, 0, 0), v3(0, 0, 0), v3(0.4, 0, 0), v3(0.56, 0, 0)], 1.08, 1.08, s, cb, -0.12, true, 1);
  // neural arch + spine: a blade sweeping back
  tube(buf, [v3(0.05, 0.75, 0), v3(-0.05, 1.5, 0), v3(-0.3, 2.3, 0), v3(-0.62, 2.85, 0)], 0.42, 0.12, Math.max(4, s - 3), cs, 0.25, true, 2);
  // transverse processes
  for (const side of [-1, 1]) tube(buf, [v3(0, 0.35, side * 0.7), v3(0.05, 0.62, side * 1.45), v3(-0.05, 0.6, side * 2.05)], 0.3, 0.14, Math.max(4, s - 4), cb, 0.35, true, 3 + side);
  if (detail > 0) {
    // zygapophyses: the little knobs that lock the vertebrae together
    for (const side of [-1, 1]) {
      blob(buf, v3(0.55, 0.95, side * 0.38), 0.22, 0.18, 0.18, 6, cs, 0.1, 5 + side);
      blob(buf, v3(-0.55, 0.95, side * 0.38), 0.2, 0.16, 0.16, 6, cs, 0.1, 7 + side);
    }
  }
}

/** Socket / nasal / brow directions on the unit sphere (before the skull deformation). */
const SOCK = [new THREE.Vector3(0.62, 0.36, -0.7).normalize(), new THREE.Vector3(0.62, 0.36, 0.7).normalize()];
const NASAL = new THREE.Vector3(0.96, 0.24, 0).normalize();
const BROW = [new THREE.Vector3(0.5, 0.62, -0.6).normalize(), new THREE.Vector3(0.5, 0.62, 0.6).normalize()];

/** Unit-sphere direction → skull surface point (length 1 along X, width / height 1), the socket darkness in .w. */
function skullPoint(sx: number, sy: number, sz: number, out: THREE.Vector4): THREE.Vector4 {
  const fwd = Math.max(0, sx);
  const taper = 1 - 0.45 * fwd * fwd;
  let k = 1;
  let dark = 0;
  for (const d of SOCK) {
    const e = Math.exp(-(1 - (sx * d.x + sy * d.y + sz * d.z)) / 0.012);
    dark = Math.max(dark, e);
    k -= 0.13 * e;
  }
  const en = Math.exp(-(1 - (sx * NASAL.x + sy * NASAL.y + sz * NASAL.z)) / 0.006);
  dark = Math.max(dark, en * 0.85);
  k -= 0.08 * en;
  for (const d of BROW) k += 0.05 * Math.exp(-(1 - (sx * d.x + sy * d.y + sz * d.z)) / 0.01);
  const jaw = Math.exp(-((sy + 0.25) ** 2) / 0.002) * sstep01(-0.3, 0.1, sx);
  dark = Math.max(dark, jaw * 0.55);
  out.x = 0.5 * sx * (1 + 0.12 * fwd) * k;
  out.y = (0.5 * sy * taper * (sy > 0 ? 1 - 0.3 * fwd : 0.75) - 0.06 * fwd * fwd) * k;
  out.z = 0.5 * sz * taper * k;
  out.w = dark;
  return out;
}
const _v4 = new THREE.Vector4();

/** True where the arena skull is open: the back (low) and the two eye sockets. */
export function skullHole(sx: number, sy: number, sz: number): boolean {
  if (sx < -0.55 && sy < 0.15 && Math.abs(sz) < 0.55) return true;
  for (const d of SOCK) if (1 - (sx * d.x + sy * d.y + sz * d.z) < 0.009) return true;
  return false;
}

/** The unit-skull surface point of a socket centre (side 0 = −Z, 1 = +Z) and its outward direction. */
export function skullSocket(side: 0 | 1, outP: THREE.Vector3, outN: THREE.Vector3): void {
  const d = SOCK[side];
  skullPoint(d.x, d.y, d.z, _v4);
  outP.set(_v4.x, _v4.y, _v4.z);
  outN.copy(d);
}

/**
 * A unit skull: +X = snout, centre at the origin, length 1, width 1 (Z), height 1 (Y) before the instance scale.
 * `hollow` adds an inner shell and opens the back + the eye sockets (the arena skull: plates fill the sockets).
 */
export function skull(buf: GeoBuf, detail: 0 | 1 | 2, bone: number, socketHex: number, hollow = false): void {
  const seg = detail === 2 ? 30 : detail === 1 ? 16 : 10;
  const rings = Math.round(seg * 0.6);
  const cb = lin(bone, new THREE.Color());
  const cd = lin(socketHex, new THREE.Color());
  const shell = (inner: boolean) => {
    const base = buf.count;
    const k = inner ? 0.93 : 1;
    const holeAt: boolean[] = [];
    for (let i = 0; i <= rings; i++) {
      const th = (i / rings) * Math.PI; // 0 = top
      for (let j = 0; j <= seg; j++) {
        const ph = (j / seg) * Math.PI * 2; // 0 = +X (snout)
        const sx = Math.sin(th) * Math.cos(ph);
        const sy = Math.cos(th);
        const sz = Math.sin(th) * Math.sin(ph);
        const p = skullPoint(sx, sy, sz, _v4);
        buf.pos.push(p.x * k, p.y * k, p.z * k);
        _p.set(p.x, p.y * 1.2, p.z).normalize();
        if (inner) buf.nrm.push(-_p.x, -_p.y, -_p.z);
        else buf.nrm.push(_p.x, _p.y, _p.z);
        const dark = p.w;
        const m = (0.88 + 0.14 * h1(i * 2.3 + j * 5.7)) * (inner ? 0.62 : 1);
        buf.col.push((cb.r * (1 - dark) + cd.r * dark) * m, (cb.g * (1 - dark) + cd.g * dark) * m, (cb.b * (1 - dark) + cd.b * dark) * m);
        holeAt.push(hollow && skullHole(sx, sy, sz));
      }
    }
    for (let i = 0; i < rings; i++) {
      for (let j = 0; j < seg; j++) {
        const a = base + i * (seg + 1) + j;
        const b = a + 1;
        const c = a + seg + 1;
        const d = c + 1;
        const la = a - base;
        if (holeAt[la] || holeAt[la + 1] || holeAt[la + seg + 1] || holeAt[la + seg + 2]) continue;
        if (inner) buf.idx.push(a, b, c, b, d, c);
        else buf.idx.push(a, c, b, b, c, d);
      }
    }
  };
  shell(false);
  if (hollow) shell(true);
  if (detail > 0) {
    // teeth along the jaw line, hanging down
    const ct = lin(0xf2ead8, new THREE.Color());
    const n = detail === 2 ? 9 : 5;
    for (const side of [-1, 1]) {
      for (let t = 0; t < n; t++) {
        const sx = 0.12 + (t / (n - 1)) * 0.8;
        const sy = -0.27;
        const sz = side * Math.sqrt(Math.max(0, 1 - sx * sx - sy * sy));
        const p = skullPoint(sx, sy, sz, _v4);
        const L = 0.07 - 0.03 * (t / (n - 1));
        tube(buf, [v3(p.x, p.y + 0.01, p.z * 0.96), v3(p.x + 0.005, p.y - L * 0.6, p.z * 0.96), v3(p.x + 0.012, p.y - L, p.z * 0.94)], 0.02, 0.004, 4, ct, 0, true, t);
      }
    }
  }
}

function sstep01(a: number, b: number, v: number): number {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Cubic Bézier through 4 control points (12 numbers), `n` samples into fresh vectors (offset added). */
export function bezierPath(p: readonly number[], n: number, ox = 0, oy = 0, oz = 0): THREE.Vector3[] {
  const out: THREE.Vector3[] = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const u = 1 - t;
    const a = u * u * u;
    const b = 3 * u * u * t;
    const c = 3 * u * t * t;
    const d = t * t * t;
    out.push(new THREE.Vector3(a * p[0] + b * p[3] + c * p[6] + d * p[9] + ox, a * p[1] + b * p[4] + c * p[7] + d * p[10] + oy, a * p[2] + b * p[5] + c * p[8] + d * p[11] + oz));
  }
  return out;
}
