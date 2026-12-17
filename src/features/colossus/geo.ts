import * as THREE from 'three';

/**
 * T6-N03 · Colossus BW-1: procedural geometry (original design). Everything is flat-shaded vertex-coloured boxes
 * (one shared `vc.flat` material): lattice girders (4 chords + bay frames + zig-zag diagonals), crawler tracks with
 * grousers, a 24 m bucket wheel with 20 toothed buckets, a white cab with blue glass, a striped counterweight, rust
 * streaks. Four moving groups (base · upper · boom · wheel), each with 3 LODs; LOD0 keeps a vertex range per collapse
 * piece so the falling pieces reuse the same buffers (geometry clones sharing the attributes, own drawRange).
 *
 * Frames (metres, +Z forward, +X left, Y up):
 *  - base: ground under the slew centre (crawlers, lower frame, slew ring, discharge boom).
 *  - upper: the slew pivot = base (0, PIVOT_Y, 0), turns about Y (deck, house, mast, counterweight boom).
 *  - boom: the boom foot = upper (0, FOOT_Y, FOOT_Z), luffs about X (+Z along the boom; cab, belt, wheel axle).
 *  - wheel: its centre = boom (WHEEL_X, 0, WHEEL_Z), spins about X.
 */

export const DIM = {
  pivotY: 16,
  crawlers: [
    { x: 19, z: 16 },
    { x: -19, z: 16 },
    { x: 0, z: -26 },
  ],
  crawlerHalf: { x: 7, y: 3, z: 11 },
  footY: 6,
  footZ: 12,
  boomLen: 110,
  wheelR: 12,
  wheelW: 4.4,
  wheelX: 5.2,
  wheelZ: 113,
  mastTop: { x: 2.5, y: 70.5, z: -6 },
  stay: { x: 3, y: 3.6, z: 78 },
  cwEnd: { y: 20, z: -64 },
  disStart: { y: 20, z: -40 },
  disEnd: { y: 44, z: -124 },
  cabZ: 94,
  cabX: -6.2,
} as const;

export const C = {
  yellow: 0xf2c230,
  yellowD: 0xc99a1e,
  dark: 0x3a3a40,
  dark2: 0x26262b,
  steel: 0x8a8f96,
  white: 0xf1f1ec,
  glass: 0x3b6fb0,
  grey: 0x9a9a9a,
  black: 0x232327,
  rust: 0x8b4a26,
  belt: 0x2b2b30,
  bucket: 0x66666c,
  teeth: 0xcfcfcf,
  light: 0xfff1c4,
  beacon: 0xffa31a,
};

const _full = new THREE.Matrix4();
const _L = new THREE.Matrix4();
const _e = new THREE.Euler();
const _q = new THREE.Quaternion();
const _v = [0, 1, 2, 3, 4, 5, 6, 7].map(() => new THREE.Vector3());
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _n = new THREE.Vector3();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _ctr = new THREE.Vector3();
const _col = new THREE.Color();
const _rust = new THREE.Color(C.rust);
const UP = new THREE.Vector3(0, 1, 0);
// corner index bits: 1 = +x, 2 = +y, 4 = +z; faces as quads + their outward axis
const FACES: [number, number, number, number][] = [
  [1, 3, 7, 5], // +x
  [0, 4, 6, 2], // -x
  [2, 6, 7, 3], // +y
  [0, 1, 5, 4], // -y
  [4, 5, 7, 6], // +z
  [0, 2, 3, 1], // -z
];

export class Geo {
  pos: number[] = [];
  nrm: number[] = [];
  col: number[] = [];
  m = new THREE.Matrix4();
  private stack: THREE.Matrix4[] = [];
  private seed: number;
  readonly ranges: Record<string, [number, number]> = {};
  private openName: string | null = null;
  private openAt = 0;
  /** Rust streak chance per box. */
  rust = 0.07;

  constructor(seed = 7, readonly lod = 0) {
    this.seed = seed;
  }

  rnd(): number {
    this.seed = (this.seed * 16807) % 2147483647;
    return this.seed / 2147483647;
  }

  get verts(): number {
    return this.pos.length / 3;
  }

  push(t: THREE.Matrix4): void {
    this.stack.push(this.m.clone());
    this.m.multiply(t);
  }

  pop(): void {
    const m = this.stack.pop();
    if (m) this.m.copy(m);
  }

  begin(name: string): void {
    this.end();
    this.openName = name;
    this.openAt = this.verts;
  }

  end(): void {
    if (this.openName) this.ranges[this.openName] = [this.openAt, this.verts - this.openAt];
    this.openName = null;
  }

  /** A box: local matrix L (unit axes, centre) scaled by the half sizes. */
  boxL(L: THREE.Matrix4, hx: number, hy: number, hz: number, color: number, jitter = 0.07): void {
    _full.multiplyMatrices(this.m, L);
    for (let i = 0; i < 8; i++) _v[i].set(i & 1 ? hx : -hx, i & 2 ? hy : -hy, i & 4 ? hz : -hz).applyMatrix4(_full);
    _ctr.set(0, 0, 0).applyMatrix4(_full);
    _col.setHex(color);
    const j = 1 + (this.rnd() - 0.5) * 2 * jitter;
    _col.multiplyScalar(j);
    if (this.rust > 0 && this.rnd() < this.rust) _col.lerp(_rust, 0.25 + this.rnd() * 0.3);
    for (const f of FACES) {
      const a = _v[f[0]], b = _v[f[1]], c = _v[f[2]], d = _v[f[3]];
      // outward check (robust to mirrored frames)
      _a.subVectors(b, a);
      _b.subVectors(c, a);
      _n.crossVectors(_a, _b);
      _c.addVectors(a, c).multiplyScalar(0.5).sub(_ctr);
      const flip = _n.dot(_c) < 0;
      const nl = _n.length() || 1;
      _n.multiplyScalar((flip ? -1 : 1) / nl);
      if (flip) {
        this.tri(a, d, c);
        this.tri(a, c, b);
      } else {
        this.tri(a, b, c);
        this.tri(a, c, d);
      }
    }
  }

  private tri(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): void {
    this.pos.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    for (let k = 0; k < 3; k++) {
      this.nrm.push(_n.x, _n.y, _n.z);
      this.col.push(_col.r, _col.g, _col.b);
    }
  }

  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, color: number, rx = 0, ry = 0, rz = 0): void {
    _q.setFromEuler(_e.set(rx, ry, rz));
    _L.makeRotationFromQuaternion(_q).setPosition(cx, cy, cz);
    this.boxL(_L, hx, hy, hz, color);
  }

  /** A box with explicit axes (x', y', z' unit, right-handed or not). */
  boxB(cx: number, cy: number, cz: number, xa: THREE.Vector3, ya: THREE.Vector3, za: THREE.Vector3, hx: number, hy: number, hz: number, color: number): void {
    _L.makeBasis(xa, ya, za).setPosition(cx, cy, cz);
    this.boxL(_L, hx, hy, hz, color);
  }

  /** A square / rectangular member from a to b (tx across, ty "up"). */
  beam(ax: number, ay: number, az: number, bx: number, by: number, bz: number, tx: number, ty: number, color: number): void {
    _z.set(bx - ax, by - ay, bz - az);
    const len = _z.length();
    if (len < 1e-4) return;
    _z.multiplyScalar(1 / len);
    _y.copy(Math.abs(_z.y) < 0.95 ? UP : _x.set(1, 0, 0));
    _x.crossVectors(_y, _z).normalize();
    _y.crossVectors(_z, _x).normalize();
    _L.makeBasis(_x, _y, _z).setPosition((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
    this.boxL(_L, tx / 2, ty / 2, len / 2, color, 0.05);
  }

  /**
   * A lattice girder from a to b: section w × h at a tapering to w1 × h1 at b (centred on the a→b line), `bays` bays.
   * LOD0: 4 chords, a frame per bay station, zig-zag diagonals on all four faces. LOD1: chords + every 3rd frame +
   * side diagonals. LOD2: one tapered box.
   */
  truss(a: THREE.Vector3, b: THREE.Vector3, w0: number, h0: number, w1: number, h1: number, bays: number, chord = C.yellow, brace = C.yellowD, t = 0.7): void {
    const zx = b.x - a.x, zy = b.y - a.y, zz = b.z - a.z;
    const len = Math.sqrt(zx * zx + zy * zy + zz * zz);
    if (len < 0.1) return;
    const z = new THREE.Vector3(zx / len, zy / len, zz / len);
    const ref = Math.abs(z.y) < 0.95 ? UP : new THREE.Vector3(1, 0, 0);
    const x = new THREE.Vector3().crossVectors(ref, z).normalize();
    const y = new THREE.Vector3().crossVectors(z, x).normalize();
    const P = (s: number, u: number, v: number, out: THREE.Vector3) => {
      const w = (w0 + (w1 - w0) * s) / 2, h = (h0 + (h1 - h0) * s) / 2;
      return out.set(a.x + zx * s + x.x * u * w + y.x * v * h, a.y + zy * s + x.y * u * w + y.y * v * h, a.z + zz * s + x.z * u * w + y.z * v * h);
    };
    if (this.lod >= 2) {
      _L.makeBasis(x, y, z).setPosition((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
      this.boxL(_L, (w0 + w1) / 4, (h0 + h1) / 4, len / 2, chord);
      return;
    }
    const p = new THREE.Vector3(), q = new THREE.Vector3();
    const corners: [number, number][] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    for (const [u, v] of corners) {
      P(0, u, v, p);
      P(1, u, v, q);
      this.beam(p.x, p.y, p.z, q.x, q.y, q.z, t * 1.25, t * 1.25, chord);
    }
    const n = Math.max(1, Math.round(bays));
    const step = this.lod === 1 ? 3 : 1;
    for (let k = 0; k <= n; k += step) {
      const s = k / n;
      for (let c = 0; c < 4; c++) {
        const [u0, v0] = corners[c], [u1, v1] = corners[(c + 1) & 3];
        P(s, u0, v0, p);
        P(s, u1, v1, q);
        this.beam(p.x, p.y, p.z, q.x, q.y, q.z, t * 0.8, t * 0.8, brace);
      }
      if (k === n) break;
      const s1 = Math.min(1, (k + step) / n);
      for (let c = 0; c < 4; c++) {
        if (this.lod === 1 && (c === 0 || c === 2)) continue;
        const [u0, v0] = corners[c], [u1, v1] = corners[(c + 1) & 3];
        const flip = (k + c) & 1;
        P(s, flip ? u1 : u0, flip ? v1 : v0, p);
        P(s1, flip ? u0 : u1, flip ? v0 : v1, q);
        this.beam(p.x, p.y, p.z, q.x, q.y, q.z, t * 0.65, t * 0.65, brace);
      }
    }
  }

  /** A ring of `segs` boxes about the Y axis (radius r, radial thickness t, from y0 to y1). */
  ringY(r: number, t: number, y0: number, y1: number, segs: number, color: number): void {
    const seg = ((2 * Math.PI * r) / segs) * 0.53;
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      this.box(Math.sin(a) * r, (y0 + y1) / 2, Math.cos(a) * r, seg, (y1 - y0) / 2, t / 2, color, 0, a, 0);
    }
  }

  /** A ring of boxes about the X axis at x (radius r to the box centre, radial half rh, axial half xh). */
  ringX(x: number, r: number, rh: number, xh: number, segs: number, color: number): void {
    const seg = ((2 * Math.PI * r) / segs) * 0.53;
    const xa = new THREE.Vector3(1, 0, 0), ya = new THREE.Vector3(), za = new THREE.Vector3();
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      ya.set(0, Math.sin(a), Math.cos(a));
      za.set(0, -Math.cos(a), Math.sin(a));
      this.boxB(x, ya.y * r, ya.z * r, xa, ya, za, xh, rh, seg, color);
    }
  }

  toGeometry(): THREE.BufferGeometry {
    this.end();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

// ─────────────────────────────── base ───────────────────────────────
function crawlerGroup(g: Geo, cx: number, cz: number): void {
  const lod = g.lod;
  for (const s of [-1, 1]) {
    const tx = cx + s * 3.7;
    g.box(tx, 2.4, cz, 2.9, 2.2, 10.2, C.dark);
    if (lod < 2) {
      g.box(tx, 2.4, cz + 10.2, 2.9, 1.55, 1.55, C.dark, Math.PI / 4);
      g.box(tx, 2.4, cz - 10.2, 2.9, 1.55, 1.55, C.dark, Math.PI / 4);
      g.box(tx + s * 3.0, 2.7, cz, 0.25, 1.25, 9.4, C.yellow);
    }
    if (lod === 0) {
      for (let k = 0; k < 16; k++) g.box(tx, 4.66, cz - 9.6 + k * 1.28, 2.95, 0.12, 0.26, C.dark2);
      for (let k = 0; k < 16; k++) g.box(tx, 0.14, cz - 9.6 + k * 1.28, 2.95, 0.12, 0.26, C.dark2);
      for (let k = 0; k < 5; k++) g.box(tx + s * 3.3, 1.4, cz - 8 + k * 4, 0.18, 0.7, 0.7, C.steel, Math.PI / 4);
    }
  }
  g.box(cx, 5.9, cz, 6.4, 1.3, 6.6, C.yellow);
  if (lod < 2) {
    g.box(cx, 7.7, cz, 2.6, 0.6, 2.6, C.yellowD);
    for (const s of [-1, 1]) g.beam(cx + s * 4.5, 7.1, cz + 3, cx + s * 2, 10.5, cz * 0.8, 0.55, 0.55, C.steel);
  }
}

function buildBase(g: Geo): void {
  const lod = g.lod;
  const names = ['crawlerFL', 'crawlerFR', 'crawlerR'];
  DIM.crawlers.forEach((c, i) => {
    g.begin(names[i]);
    crawlerGroup(g, c.x, c.z);
    // column up into the lower frame
    g.beam(c.x, 7.4, c.z, c.x * 0.72, 12.5, c.z * 0.72, 3.2, 3.2, C.yellow);
  });
  g.begin('frame');
  const segs = lod === 0 ? 28 : lod === 1 ? 14 : 8;
  g.ringY(11, 2.6, 12.4, 15.6, segs, C.yellow);
  if (lod < 2) g.ringY(11.7, 0.7, 15.2, 16, segs, C.dark);
  g.box(0, 11.4, -1, 10.5, 1.3, 10.5, C.yellowD);
  for (const c of DIM.crawlers) g.truss(V(0, 11.5, 0), V(c.x * 0.85, 10.5, c.z * 0.85), 5, 4, 4, 3.2, lod === 0 ? 5 : 2);
  g.truss(V(16, 10.5, 13.6), V(-16, 10.5, 13.6), 3.4, 3, 3.4, 3, lod === 0 ? 6 : 2);
  if (lod === 0) {
    // stairs and a walkway down to the crawlers
    for (let k = 0; k < 9; k++) g.box(13 - k * 0.9, 1.5 + k * 1.1, -6, 0.5, 0.12, 1.1, C.steel);
    g.beam(13.5, 1.5, -5, 5.5, 11.4, -5, 0.15, 0.15, C.yellowD);
  }
  // discharge boom: pylon from the rear crawler, a small mast, the girder, belt, chute
  g.begin('discharge');
  const ds = DIM.disStart, de = DIM.disEnd;
  for (const s of [-1, 1]) g.beam(s * 4.2, 7.2, -28, s * 1.6, ds.y - 1.5, ds.z + 1, 1.7, 1.7, C.yellow);
  g.truss(V(0, ds.y, ds.z), V(0, de.y, de.z), 5.6, 4.6, 4, 3.2, lod === 0 ? 16 : 4);
  g.beam(0, ds.y + 2.3, ds.z, 0, de.y + 1.6, de.z + 1, 2.2, 0.35, C.belt);
  g.beam(0, ds.y + 1, ds.z + 1, 0, ds.y + 18, ds.z - 5, 1.4, 1.4, C.yellow);
  if (lod < 2) {
    g.beam(-0.5, ds.y + 18, ds.z - 5, -0.5, de.y + 2.5, de.z + 34, 0.22, 0.22, C.dark2);
    g.beam(0.5, ds.y + 18, ds.z - 5, 0.5, de.y + 2.2, de.z + 3, 0.22, 0.22, C.dark2);
    g.box(0, de.y - 2.2, de.z - 1.6, 1.8, 2.6, 1.4, C.steel, -0.5);
    g.box(0, ds.y + 3, ds.z + 2.5, 2.4, 1.2, 2.2, C.steel);
  }
  if (lod === 0) for (let k = 1; k < 16; k++) {
    const s = k / 16;
    g.box(0, ds.y + (de.y - ds.y) * s + 2.05, ds.z + (de.z - ds.z) * s, 1.3, 0.12, 0.12, C.grey);
  }
  g.end();
}

// ─────────────────────────────── upper (slewing) ───────────────────────────────
function buildUpper(g: Geo): void {
  const lod = g.lod;
  g.begin('deck');
  g.box(0, 2.2, -3, 13, 2.2, 19, C.yellow);
  g.box(0, 9.2, -10, 9, 4.8, 8, C.white);
  g.box(0, 14.2, -10, 9.4, 0.3, 8.4, C.grey);
  g.box(0, 6.2, 9, 5, 2, 4, C.yellowD);
  for (const s of [-1, 1]) g.box(s * 4.6, 6.2, DIM.footZ, 1.1, 2.4, 2.2, C.yellowD);
  if (lod < 2) {
    // window band + doors on the machinery house
    for (const s of [-1, 1]) g.box(s * 9.05, 11.2, -10, 0.1, 0.8, 6.8, C.glass);
    g.box(0, 11.2, -2, 7.6, 0.8, 0.1, C.glass);
    // rooftop gear
    g.box(4, 15.2, -13, 2, 0.8, 2, C.steel);
    g.box(-3.5, 15.4, -7, 1.6, 1, 3, C.steel);
  }
  if (lod === 0) {
    // railings round the deck
    for (const s of [-1, 1]) {
      g.beam(s * 12.8, 5.5, -21.5, s * 12.8, 5.5, 15.5, 0.12, 0.12, C.yellowD);
      for (let k = 0; k < 10; k++) g.box(s * 12.8, 4.95, -21 + k * 4, 0.08, 0.55, 0.08, C.yellowD);
    }
    g.beam(-12.8, 5.5, -21.8, 12.8, 5.5, -21.8, 0.12, 0.12, C.yellowD);
  }
  g.begin('mast');
  const mt = DIM.mastTop;
  for (const s of [-1, 1]) g.truss(V(s * 10, 4.4, 4), V(s * mt.x, mt.y - 1, mt.z), 3.2, 3.2, 2.4, 2.4, lod === 0 ? 12 : 3, C.yellow, C.yellowD, 0.6);
  for (const h of [0.3, 0.55, 0.8]) {
    const x = 10 + (mt.x - 10) * h, y = 4.4 + (mt.y - 5.4) * h, z = 4 + (mt.z - 4) * h;
    g.beam(x, y, z, -x, y, z, 1, 1, C.yellowD);
  }
  g.box(0, mt.y, mt.z, 4.4, 1.5, 2, C.yellow);
  if (lod < 2) for (const s of [-1, 1]) {
    g.box(s * mt.x, mt.y + 1.8, mt.z, 0.5, 1.4, 1.4, C.steel, Math.PI / 4);
    // back stays down to the deck
    g.beam(s * mt.x, mt.y - 1, mt.z - 0.5, s * 6, 4.4, -20, 1.1, 1.1, C.yellowD);
  }
  g.begin('cwboom');
  const ce = DIM.cwEnd;
  g.truss(V(0, 7, -20), V(0, ce.y, ce.z), 8, 6, 6, 4.6, lod === 0 ? 8 : 2);
  // the striped counterweight
  for (let k = 0; k < 6; k++) g.box(-7.5 + k * 3, ce.y - 3, ce.z - 6, 1.5, 6, 5, k & 1 ? C.black : C.yellow);
  if (lod < 2) {
    g.box(0, ce.y + 3.2, ce.z - 6, 9.2, 0.3, 5.2, C.grey);
    for (const s of [-1, 1]) for (const o of [-0.6, 0.6]) g.beam(s * mt.x + o, mt.y, mt.z, s * 3 + o, ce.y + 2.6, ce.z, 0.3, 0.3, C.dark2);
  }
  g.end();
}

/** Work lights + red obstruction lights on the upper (emissive, unlit). */
function buildLights(g: Geo): void {
  g.rust = 0;
  const mt = DIM.mastTop;
  for (const s of [-1, 1]) {
    g.box(s * 3.4, mt.y - 0.4, mt.z + 2.05, 0.5, 0.4, 0.1, C.light);
    g.box(s * 9.1, 13.4, -2.1, 0.6, 0.35, 0.1, C.light);
    g.box(s * 12.9, 4.6, 15.8, 0.5, 0.35, 0.1, C.light);
    g.box(s * 9.1, 13.4, -17.9, 0.6, 0.35, 0.1, C.light);
    g.box(s * 4, DIM.cwEnd.y + 3.7, DIM.cwEnd.z - 6, 0.35, 0.35, 0.35, 0xff3322);
  }
}

function buildBeacon(g: Geo): void {
  g.rust = 0;
  const mt = DIM.mastTop;
  g.box(0, mt.y + 2.2, mt.z, 0.7, 0.7, 0.7, C.beacon, 0, Math.PI / 4);
}

// ─────────────────────────────── wheel boom ───────────────────────────────
function buildBoom(g: Geo): void {
  const lod = g.lod;
  const L = DIM.boomLen;
  g.begin('boom');
  g.truss(V(0, 0, 0), V(0, 0, L), 9, 8, 5, 4.6, lod === 0 ? 20 : 5);
  // the belt on top + rollers
  g.beam(0, 4.5, 0, 0, 2.85, L - 2, 2.4, 0.35, C.belt);
  if (lod === 0) for (let k = 1; k < 22; k++) {
    const s = k / 22;
    g.box(0, 4.15 - 1.6 * s, s * (L - 2), 1.5, 0.12, 0.12, C.grey);
  }
  // fork / axle stub on the wheel side, a chute onto the belt
  g.box(3.2, 0, L + 0.5, 0.6, 2.4, 4, C.yellow);
  g.box(DIM.wheelX / 2 + 1.2, 0, DIM.wheelZ, DIM.wheelX / 2 - 0.4, 0.9, 0.9, C.steel);
  if (lod < 2) g.box(1.6, 2.6, L - 4, 1.6, 0.6, 3.5, C.steel, 0.35);
  // stay anchor plates
  for (const s of [-1, 1]) g.box(s * DIM.stay.x, DIM.stay.y - 0.6, DIM.stay.z, 0.5, 1.2, 1.2, C.yellowD);
  // the operator cab on the right of the boom (white, blue glass, its arm)
  g.beam(-2.4, -0.5, DIM.cabZ, DIM.cabX + 1.8, -0.5, DIM.cabZ, 0.8, 0.8, C.yellowD);
  g.box(DIM.cabX, -0.6, DIM.cabZ, 2.4, 2, 3, C.white);
  if (lod < 2) {
    g.box(DIM.cabX, 0, DIM.cabZ + 0.3, 2.45, 0.75, 2.75, C.glass);
    g.box(DIM.cabX, -0.2, DIM.cabZ + 3.02, 2.2, 0.95, 0.06, C.glass);
    g.box(DIM.cabX, 1.55, DIM.cabZ, 2.55, 0.18, 3.15, C.grey);
  }
  if (lod === 0) {
    // walkway handrail along the left chord
    g.beam(4.6, 4.6, 2, 2.8, 3.0, L - 6, 0.1, 0.1, C.yellowD);
    // lamp housings (bright, not emissive: the boom has no emissive draw)
    g.box(-1.5, 2.4, L - 1, 0.4, 0.3, 0.2, C.light);
    g.box(DIM.cabX, 1.8, DIM.cabZ + 3.1, 0.3, 0.2, 0.1, C.light);
  }
  g.end();
}

// ─────────────────────────────── bucket wheel ───────────────────────────────
function buildWheel(g: Geo): void {
  const lod = g.lod;
  const R = DIM.wheelR - 0.8;
  const segs = lod === 0 ? 36 : lod === 1 ? 18 : 10;
  g.begin('wheel');
  for (const s of [-1, 1]) g.ringX(s * 1.95, R, 0.55, 0.3, segs, C.yellow);
  if (lod < 2) g.ringX(0, R - 1.6, 0.2, 2.1, segs, C.yellowD);
  g.box(0, 0, 0, 2.4, 1.8, 1.8, C.yellowD);
  g.box(0, 0, 0, 2.5, 1.8, 1.8, C.yellow, Math.PI / 4);
  const nSp = lod === 0 ? 10 : lod === 1 ? 6 : 0;
  for (const s of [-1, 1]) for (let i = 0; i < nSp; i++) {
    const a = (i / nSp) * Math.PI * 2 + (s > 0 ? 0 : Math.PI / nSp);
    g.beam(s * 1.6, 0, 0, s * 1.95, Math.sin(a) * (R - 0.5), Math.cos(a) * (R - 0.5), 0.6, 0.6, C.yellowD);
  }
  const nB = lod === 2 ? 10 : 20;
  const xa = new THREE.Vector3(1, 0, 0), ya = new THREE.Vector3(), za = new THREE.Vector3();
  for (let i = 0; i < nB; i++) {
    const a = (i / nB) * Math.PI * 2;
    ya.set(0, Math.sin(a), Math.cos(a)); // radial
    za.set(0, Math.cos(a), -Math.sin(a)); // leading tangent (the wheel turns toward +a)
    const r = R + 0.75;
    const px = 0, py = ya.y * r, pz = ya.z * r;
    g.boxB(px, py, pz, xa, ya, za, 2.0, 0.95, 1.35, C.bucket);
    if (lod < 2) {
      g.boxB(px, py + ya.y * 0.75 + za.y * 1.3, pz + ya.z * 0.75 + za.z * 1.3, xa, ya, za, 2.08, 0.42, 0.14, C.steel);
      // the back plate rises behind the bucket
      g.boxB(px, py + ya.y * 0.5 - za.y * 1.3, pz + ya.z * 0.5 - za.z * 1.3, xa, ya, za, 2.05, 0.75, 0.12, C.bucket);
    }
    if (lod === 0) for (let t = 0; t < 4; t++) {
      const tx = -1.5 + t;
      g.boxB(tx, py + ya.y * 1.3 + za.y * 1.5, pz + ya.z * 1.3 + za.z * 1.5, xa, ya, za, 0.18, 0.32, 0.22, C.teeth);
    }
  }
  g.end();
}

export interface PartGeos {
  /** LOD0..2 per group. */
  base: THREE.BufferGeometry[];
  upper: THREE.BufferGeometry[];
  boom: THREE.BufferGeometry[];
  wheel: THREE.BufferGeometry[];
  lights: THREE.BufferGeometry;
  beacon: THREE.BufferGeometry;
  /** LOD0 vertex ranges per collapse piece, by group. */
  ranges: { base: Record<string, [number, number]>; upper: Record<string, [number, number]>; boom: Record<string, [number, number]>; wheel: Record<string, [number, number]> };
  tris: number;
}

export type GroupName = 'base' | 'upper' | 'boom' | 'wheel';
const BUILDERS: Record<GroupName, (g: Geo) => void> = { base: buildBase, upper: buildUpper, boom: buildBoom, wheel: buildWheel };

/** One group at one LOD (the sliced build calls these one by one). */
export function buildGroup(name: GroupName, lod: number): { geo: THREE.BufferGeometry; ranges: Record<string, [number, number]> } {
  const seed = { base: 11, upper: 23, boom: 37, wheel: 41 }[name];
  const g = new Geo(seed, lod);
  if (lod > 0) g.rust = 0.04;
  BUILDERS[name](g);
  return { geo: g.toGeometry(), ranges: { ...g.ranges } };
}

export function buildLightsGeo(): THREE.BufferGeometry {
  const g = new Geo(5, 0);
  buildLights(g);
  return g.toGeometry();
}

export function buildBeaconGeo(): THREE.BufferGeometry {
  const g = new Geo(6, 0);
  buildBeacon(g);
  return g.toGeometry();
}

/** A geometry sharing `src`'s attributes, drawing only [start, count) (collapse pieces, the runaway wheel). */
export function rangeView(src: THREE.BufferGeometry, r: [number, number]): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  for (const k of ['position', 'normal', 'color']) {
    const a = src.getAttribute(k);
    if (a) g.setAttribute(k, a);
  }
  g.setDrawRange(r[0], r[1]);
  return g;
}

/** Local AABB of a vertex range (centre + half). */
export function rangeBox(src: THREE.BufferGeometry, r: [number, number], c: THREE.Vector3, h: THREE.Vector3): void {
  const p = src.getAttribute('position');
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = r[0]; i < r[0] + r[1]; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (z < z0) z0 = z;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
    if (z > z1) z1 = z;
  }
  if (!(x1 >= x0)) {
    c.set(0, 0, 0);
    h.set(1, 1, 1);
    return;
  }
  c.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
  h.set(Math.max(0.5, (x1 - x0) / 2), Math.max(0.5, (y1 - y0) / 2), Math.max(0.5, (z1 - z0) / 2));
}
