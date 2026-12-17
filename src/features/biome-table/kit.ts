import * as THREE from 'three';
import { CLOCK_DIAL, CLOCK_PIVOT, ROOM, RK, RK_COUNT } from '../../terrain/gen/roomsets';
import { FKIND } from './material';

/**
 * B21 · the furniture geometry kit: every room-set kind (roomsets.ts `RK`) as a NEAR geometry (detailed) and a FAR one
 * (≤ ~70 triangles: furniture reads perfectly from far). All non-indexed, attributes position / normal / color
 * (LINEAR) / aMat (kind, param, tinted) so they share one BatchedMesh. Origins and nominal sizes match the lattice:
 * box kinds (table top, leg, placemat, coffee) are UNIT shapes scaled per instance, the rest are built at their real
 * size (metres) with the origin at the base centre (+Z = front / along).
 */

const _c = new THREE.Color();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _s = new THREE.Vector3();

export class Geo {
  pos: number[] = [];
  nor: number[] = [];
  col: number[] = [];
  mat: number[] = [];
  private mk = 0;
  private mp = 0;
  private mt = 0;
  private m: THREE.Matrix4 | null = null;
  private nm = new THREE.Matrix3();

  /** Material of the next triangles. */
  use(kind: number, param = 0, tinted = 0): this {
    this.mk = kind;
    this.mp = param;
    this.mt = tinted;
    return this;
  }

  /** Transform of the next parts (null = identity): translation + Euler XYZ + scale. */
  at(x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1): this {
    _e.set(rx, ry, rz, 'YXZ');
    _q.setFromEuler(_e);
    this.m = new THREE.Matrix4().compose(_v.set(x, y, z), _q, _s.set(sx, sy, sz));
    this.nm.getNormalMatrix(this.m);
    return this;
  }

  reset(): this {
    this.m = null;
    return this;
  }

  private vert(x: number, y: number, z: number, nx: number, ny: number, nz: number, c: THREE.Color): void {
    _v.set(x, y, z);
    _n.set(nx, ny, nz);
    if (this.m) {
      _v.applyMatrix4(this.m);
      _n.applyMatrix3(this.nm).normalize();
    }
    this.pos.push(_v.x, _v.y, _v.z);
    this.nor.push(_n.x, _n.y, _n.z);
    this.col.push(c.r, c.g, c.b);
    this.mat.push(this.mk, this.mp, this.mt);
  }

  /** Flat triangle (counter-clockwise from outside). */
  tri(a: number[], b: number[], c: number[], k: THREE.Color): void {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= l;
    ny /= l;
    nz /= l;
    this.vert(a[0], a[1], a[2], nx, ny, nz, k);
    this.vert(b[0], b[1], b[2], nx, ny, nz, k);
    this.vert(c[0], c[1], c[2], nx, ny, nz, k);
  }

  quad(a: number[], b: number[], c: number[], d: number[], k: THREE.Color): void {
    this.tri(a, b, c, k);
    this.tri(a, c, d, k);
  }

  /** Axis box centred at (cx, cy, cz), size w h d; optional colours per face (+x −x +y −y +z −z). */
  box(cx: number, cy: number, cz: number, w: number, h: number, d: number, k: THREE.Color | THREE.Color[]): this {
    const x0 = cx - w / 2, x1 = cx + w / 2, y0 = cy - h / 2, y1 = cy + h / 2, z0 = cz - d / 2, z1 = cz + d / 2;
    const f = (i: number) => (Array.isArray(k) ? k[i] : k);
    this.quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], f(0));
    this.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], f(1));
    this.quad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], f(2));
    this.quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], f(3));
    this.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], f(4));
    this.quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], f(5));
    return this;
  }

  /**
   * Lathe about +Y (smooth normals from the profile): prof = [r0, y0, r1, y1, …] bottom → top; colour per segment
   * (k = 0..n−2). Caps are part of the profile (r = 0 ends).
   */
  lathe(prof: number[], seg: number, colorAt: (k: number) => THREE.Color, cx = 0, cy = 0, cz = 0): this {
    const n = prof.length / 2;
    for (let k = 0; k < n - 1; k++) {
      const r0 = prof[k * 2], y0 = prof[k * 2 + 1], r1 = prof[k * 2 + 2], y1 = prof[k * 2 + 3];
      // segment normal in the profile plane (outward for r rising to the right of the up direction)
      let pnx = y1 - y0, pny = -(r1 - r0);
      const l = Math.sqrt(pnx * pnx + pny * pny) || 1;
      pnx /= l;
      pny /= l;
      const col = colorAt(k);
      for (let s = 0; s < seg; s++) {
        const a0 = (s / seg) * Math.PI * 2, a1 = ((s + 1) / seg) * Math.PI * 2;
        const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
        const p = (r: number, y: number, c: number, sn: number) => [cx + r * c, cy + y, cz + r * sn];
        const A = p(r0, y0, c0, s0), B = p(r0, y0, c1, s1), C = p(r1, y1, c1, s1), D = p(r1, y1, c0, s0);
        // smooth normal around (flat along the profile)
        const na = [pnx * c0, pny, pnx * s0], nb = [pnx * c1, pny, pnx * s1];
        if (r0 > 1e-6) this.triN(A, C, B, na, nb, nb, col);
        if (r1 > 1e-6) this.triN(A, D, C, na, na, nb, col);
      }
    }
    return this;
  }

  private triN(a: number[], b: number[], c: number[], na: number[], nb: number[], nc: number[], k: THREE.Color): void {
    this.vert(a[0], a[1], a[2], na[0], na[1], na[2], k);
    this.vert(b[0], b[1], b[2], nb[0], nb[1], nb[2], k);
    this.vert(c[0], c[1], c[2], nc[0], nc[1], nc[2], k);
  }

  /** Cylinder along +Y from y0 to y1 (closed), radius r0 (bottom) / r1 (top). */
  cyl(cx: number, y0: number, cz: number, r0: number, r1: number, h: number, seg: number, k: THREE.Color): this {
    return this.lathe([0, 0, r0, 0, r1, h, 0, h], seg, () => k, cx, y0, cz);
  }

  /** UV sphere (smooth), colour per longitude lobe (or one colour). */
  sphere(cx: number, cy: number, cz: number, r: number, segW: number, segH: number, colorAt: (lobe: number, ring: number) => THREE.Color): this {
    for (let j = 0; j < segH; j++) {
      const t0 = (j / segH) * Math.PI, t1 = ((j + 1) / segH) * Math.PI;
      for (let i = 0; i < segW; i++) {
        const p0 = (i / segW) * Math.PI * 2, p1 = ((i + 1) / segW) * Math.PI * 2;
        const pt = (t: number, p: number) => [Math.sin(t) * Math.cos(p), -Math.cos(t), Math.sin(t) * Math.sin(p)];
        const a = pt(t0, p0), b = pt(t0, p1), c = pt(t1, p1), d = pt(t1, p0);
        const k = colorAt(i, j);
        const P = (n: number[]) => [cx + n[0] * r, cy + n[1] * r, cz + n[2] * r];
        if (j > 0) this.triN(P(a), P(c), P(b), a, c, b, k);
        if (j < segH - 1) this.triN(P(a), P(d), P(c), a, d, c, k);
      }
    }
    return this;
  }

  /** Torus in the XY plane (around +Z) centred at c, arc from a0 to a1 (rad). */
  torus(cx: number, cy: number, cz: number, R: number, tube: number, seg: number, tseg: number, k: THREE.Color, a0 = 0, a1 = Math.PI * 2): this {
    for (let i = 0; i < seg; i++) {
      const u0 = a0 + ((a1 - a0) * i) / seg, u1 = a0 + ((a1 - a0) * (i + 1)) / seg;
      for (let j = 0; j < tseg; j++) {
        const v0 = (j / tseg) * Math.PI * 2, v1 = ((j + 1) / tseg) * Math.PI * 2;
        const pt = (u: number, v: number) => {
          const nx = Math.cos(v) * Math.cos(u), ny = Math.cos(v) * Math.sin(u), nz = Math.sin(v);
          return { p: [cx + (R + tube * Math.cos(v)) * Math.cos(u), cy + (R + tube * Math.cos(v)) * Math.sin(u), cz + tube * Math.sin(v)], n: [nx, ny, nz] };
        };
        const A = pt(u0, v0), B = pt(u1, v0), C = pt(u1, v1), D = pt(u0, v1);
        this.triN(A.p, B.p, C.p, A.n, B.n, C.n, k);
        this.triN(A.p, C.p, D.p, A.n, C.n, D.n, k);
      }
    }
    return this;
  }

  /** Tube from p0 to p1 (radii r0 → r1), `sides` sides, open ends. */
  tube(p0: THREE.Vector3, r0: number, p1: THREE.Vector3, r1: number, sides: number, k: THREE.Color): this {
    const d = new THREE.Vector3().subVectors(p1, p0).normalize();
    const u = new THREE.Vector3(0, 1, 0);
    if (Math.abs(d.y) > 0.9) u.set(1, 0, 0);
    const a = new THREE.Vector3().crossVectors(d, u).normalize();
    const b = new THREE.Vector3().crossVectors(d, a).normalize();
    for (let s = 0; s < sides; s++) {
      const t0 = (s / sides) * Math.PI * 2, t1 = ((s + 1) / sides) * Math.PI * 2;
      const n0 = a.clone().multiplyScalar(Math.cos(t0)).addScaledVector(b, Math.sin(t0));
      const n1 = a.clone().multiplyScalar(Math.cos(t1)).addScaledVector(b, Math.sin(t1));
      const A = p0.clone().addScaledVector(n0, r0), B = p0.clone().addScaledVector(n1, r0);
      const C = p1.clone().addScaledVector(n1, r1), D = p1.clone().addScaledVector(n0, r1);
      this.triN(A.toArray(), B.toArray(), C.toArray(), n0.toArray(), n1.toArray(), n1.toArray(), k);
      this.triN(A.toArray(), C.toArray(), D.toArray(), n0.toArray(), n1.toArray(), n0.toArray(), k);
    }
    return this;
  }

  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aMat', new THREE.Float32BufferAttribute(this.mat, 3));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }
}

/** sRGB hex → a new LINEAR colour. */
export const C = (hex: number) => new THREE.Color().setHex(hex);

const WALNUT = C(0x6a3e22);
const WALNUT_D = C(0x4a2a16);
const CHAIR = C(0x8a5a34);
const WHITE = C(0xffffff);
const PORC = C(0xf4f2ee);
const PORC_IN = C(0xe4dcd0);
const BLUE_RIM = C(0x2a4a9a);
const PAGES = C(0xf2e8d0);
const GOLD = C(0xd8a84a);
const STEEL = C(0xc8ccd4);
const BLACK = C(0x18181c);
const GLASS = C(0x1e2a3a);
const PENCIL = C(0xf0c030);
const WOODTIP = C(0xe8c898);
const LEAD = C(0x2a2a2e);
const ERASER = C(0xe88a9a);
const SHADE = C(0xf4e0b8);
const BULB = C(0xffd88a);
const BRASS = C(0xc8a050);
const COFFEE = C(0x3a2214);
const IVORY = C(0xf8f6f0);
const CRUMB = C(0xc8904a);

const W = FKIND;

// ─────────────────────────────── builders ───────────────────────────────

/** Table top: a UNIT slab (x, z ∈ ±0.5, y 0..1) + the apron boards under it (unit space: 2 slab heights deep). */
function topGeo(far: boolean): THREE.BufferGeometry {
  const g = new Geo().use(W.wood, 2);
  g.box(0, 0.5, 0, 1, 1, 1, [WALNUT, WALNUT, WALNUT, WALNUT_D, WALNUT, WALNUT]);
  if (!far) {
    g.use(W.wood, 0).box(0.44, -1, 0, 0.02, 2, 0.88, WALNUT_D).box(-0.44, -1, 0, 0.02, 2, 0.88, WALNUT_D);
    g.use(W.wood, 0).box(0, -1, 0.47, 0.86, 2, 0.02, WALNUT_D).box(0, -1, -0.47, 0.86, 2, 0.02, WALNUT_D);
  }
  return g.geometry();
}

/** Leg: UNIT square leg, base at 0, top at 1, tapering a little, with a foot block. */
function legGeo(far: boolean): THREE.BufferGeometry {
  const g = new Geo().use(W.wood, 1);
  if (far) return g.box(0, 0.5, 0, 1, 1, 1, WALNUT).geometry();
  g.box(0, 0.52, 0, 1, 0.96, 1, WALNUT);
  g.box(0, 0.02, 0, 0.86, 0.04, 0.86, WALNUT_D);
  return g.geometry();
}

/** Chair (nominal: 520 wide, 500 deep, seat 600, back 1,200), facing +Z, tinted wood. */
function chairGeo(far: boolean): THREE.BufferGeometry {
  const g = new Geo().use(W.wood, 1, 1);
  const hw = ROOM.chairW / 2, hd = ROOM.chairD / 2, L = 46, S = ROOM.seat;
  for (const [x, z] of [[hw - L / 2, hd - L / 2], [-(hw - L / 2), hd - L / 2], [hw - L / 2, -(hd - L / 2)], [-(hw - L / 2), -(hd - L / 2)]]) {
    g.box(x, (S - 40) / 2, z, L, S - 40, L, CHAIR);
  }
  g.use(W.wood, 2, 1).box(0, S - 20, 0, ROOM.chairW, 40, ROOM.chairD, CHAIR);
  if (far) {
    g.use(W.wood, 1, 1).box(0, (S + ROOM.back) / 2, -hd + 22, ROOM.chairW, ROOM.back - S, 44, CHAIR);
    return g.geometry();
  }
  // back posts, slats, top rail
  g.use(W.wood, 1, 1);
  g.box(hw - L / 2, (S + ROOM.back) / 2, -hd + L / 2, L, ROOM.back - S, L, CHAIR);
  g.box(-(hw - L / 2), (S + ROOM.back) / 2, -hd + L / 2, L, ROOM.back - S, L, CHAIR);
  g.use(W.wood, 0, 1);
  for (const y of [770, 930]) g.box(0, y, -hd + L / 2, ROOM.chairW - 2 * L, 46, 22, CHAIR);
  g.box(0, ROOM.back - 40, -hd + L / 2, ROOM.chairW + 20, 80, 50, CHAIR);
  // apron rails under the seat
  g.box(0, S - 70, hd - L / 2, ROOM.chairW - 2 * L, 40, 20, CHAIR).box(0, S - 70, -hd + L / 2, ROOM.chairW - 2 * L, 40, 20, CHAIR);
  g.box(hw - L / 2, S - 70, 0, 20, 40, ROOM.chairD - 2 * L, CHAIR).box(-(hw - L / 2), S - 70, 0, 20, 40, ROOM.chairD - 2 * L, CHAIR);
  // a cushion (rug red)
  g.use(W.cloth, 0).box(0, S + 6, 10, ROOM.chairW - 50, 14, ROOM.chairD - 60, C(0xa83a3a));
  return g.geometry();
}

/** Book (312 × 44 × 224): tinted covers + spine (−X), cream page block, gold bands on the spine. */
function bookGeo(far: boolean): THREE.BufferGeometry {
  const g = new Geo();
  if (far) return g.use(W.cloth, 0, 1).box(0, 22, 0, 312, 44, 224, WHITE).geometry();
  g.use(W.cloth, 0, 1);
  g.box(0, 2, 0, 312, 4, 224, WHITE).box(0, 42, 0, 312, 4, 224, WHITE).box(-153, 22, 0, 6, 44, 224, WHITE);
  g.use(W.paper, 0).box(4, 22, 0, 300, 36, 214, PAGES);
  g.use(W.metal, 0).box(-156.5, 22, 80, 1.5, 34, 8, GOLD).box(-156.5, 22, -80, 1.5, 34, 8, GOLD);
  return g.geometry();
}

function cupGeo(far: boolean): THREE.BufferGeometry {
  const g = new Geo().use(W.porcelain);
  const R = ROOM.cupR, H = ROOM.cupH;
  if (far) return g.lathe([0, 0, R * 0.75, 0, R, H, R * 0.9, H, 0, H - 8], 10, (k) => (k === 3 ? COFFEE : PORC)).geometry();
  // outer wall, rim, inner wall down to the floor of the cup
  g.lathe([0, 0, 40, 0, 42, 5, 47, 22, 53, 55, R, H - 6, R, H, R - 4, H, R - 5, H - 30, R - 8, 20, 0, 14], 40, (k) => (k === 5 || k === 6 ? BLUE_RIM : k >= 7 ? PORC_IN : PORC));
  // handle (+X)
  g.torus(R + 14, 52, 0, 22, 6.5, 14, 8, PORC, -Math.PI / 2 - 0.2, Math.PI / 2 + 0.2);
  return g.geometry();
}

function saucerGeo(far: boolean): THREE.BufferGeometry {
  const R = ROOM.saucerR, H = ROOM.saucerH;
  const prof = [0, 0, 55, 0, 62, 2, R - 4, H - 3, R, H, R - 6, H, 64, 8, 46, 6, 0, 6];
  return new Geo().use(W.porcelain).lathe(prof, far ? 10 : 40, (k) => (k === 4 ? BLUE_RIM : PORC)).geometry();
}

function plateGeo(far: boolean): THREE.BufferGeometry {
  const R = ROOM.plateR;
  const prof = [0, 0, 80, 0, 92, 3, 108, 8, R - 6, 14, R, 15, R - 8, 15, 120, 11, 100, 6, 0, 5];
  return new Geo().use(W.porcelain).lathe(prof, far ? 10 : 48, (k) => (k === 5 || k === 6 ? BLUE_RIM : PORC)).geometry();
}

/** Cutlery: lying flat, long axis Z (250 m), origin at the base centre. */
function forkGeo(far: boolean): THREE.BufferGeometry {
  const g = new Geo().use(W.metal);
  if (far) return g.box(0, 2.5, 0, 26, 5, 250, STEEL).geometry();
  g.box(0, 3, -55, 16, 6, 140, STEEL);
  g.box(0, 4, 30, 12, 5, 40, STEEL);
  g.box(0, 4, 62, 34, 5, 26, STEEL);
  for (const x of [-13.5, -4.5, 4.5, 13.5]) g.box(x, 4, 100, 5, 4, 52, STEEL);
  return g.geometry();
}

function knifeGeo(far: boolean): THREE.BufferGeometry {
  const g = new Geo().use(W.metal);
  if (far) return g.box(0, 4, 0, 24, 8, 250, STEEL).geometry();
  g.box(0, 6, -70, 20, 12, 110, STEEL);
  g.box(0, 3, 40, 24, 4, 110, STEEL);
  g.tri([-12, 1, 95], [12, 1, 95], [-12, 1, 122], STEEL);
  g.tri([-12, 5, 95], [-12, 5, 122], [12, 5, 95], STEEL);
  return g.geometry();
}

function spoonGeo(far: boolean): THREE.BufferGeometry {
  const g = new Geo().use(W.metal);
  if (far) return g.box(0, 4, 0, 30, 8, 190, STEEL).geometry();
  g.box(0, 3, -35, 13, 6, 130, STEEL);
  g.at(0, 6, 62, 0, 0, 0, 17, 5, 30).sphere(0, 0, 0, 1, 14, 7, () => STEEL).reset();
  return g.geometry();
}

/** Pencil: hexagonal yellow body along Z, ferrule + eraser at −Z, sharpened tip at +Z. Lying (axis at y = R). */
function pencilGeo(far: boolean): THREE.BufferGeometry {
  const g = new Geo();
  const R = 4.6;
  const s = far ? 4 : 6;
  g.at(0, R, 0, Math.PI / 2, 0, 0);
  g.use(W.paint).lathe([0, -100, R, -100, R, 95, 0, 95], s, () => PENCIL);
  g.use(W.wood, 1).lathe([R, 95, 1.2, 122], s, () => WOODTIP);
  g.use(W.paint).lathe([1.2, 122, 0, 130], s, () => LEAD);
  if (!far) {
    g.use(W.metal).lathe([0, -115, R + 0.3, -115, R + 0.3, -100, 0, -100], 10, () => STEEL);
    g.use(W.paint).lathe([0, -130, R - 0.2, -128, R, -115, 0, -115], 10, () => ERASER);
  }
  g.reset();
  return g.geometry();
}

/** Toy car (190 × 90, 75 tall), front +Z, tinted plastic body, glass cabin, black wheels. */
function toyGeo(far: boolean): THREE.BufferGeometry {
  const g = new Geo();
  g.use(W.plastic, 0, 1).box(0, 34, 0, 90, 38, 190, WHITE);
  const cab = [GLASS, GLASS, WHITE, GLASS, GLASS, GLASS];
  if (far) {
    g.use(W.plastic, 0, 1).box(0, 64, -12, 78, 26, 96, WHITE);
    g.use(W.paint).box(0, 14, 58, 96, 28, 30, BLACK).box(0, 14, -58, 96, 28, 30, BLACK);
    return g.geometry();
  }
  g.use(W.plastic, 0, 1).box(0, 64, -12, 78, 26, 96, cab);
  g.use(W.plastic, 0, 1).box(0, 79, -12, 70, 4, 86, WHITE);
  for (const [x, z] of [[46, 58], [-46, 58], [46, -58], [-46, -58]]) {
    g.use(W.paint).at(x, 16, z, 0, 0, Math.PI / 2).cyl(0, -7, 0, 16, 16, 14, 12, BLACK);
    g.use(W.metal).at(x + Math.sign(x) * 7.5, 16, z, 0, 0, Math.PI / 2).cyl(0, -1, 0, 7, 7, 2, 8, STEEL).reset();
  }
  g.use(W.metal).box(0, 22, 96, 92, 10, 4, STEEL).box(0, 22, -96, 92, 10, 4, STEEL);
  g.use(W.glow, 0.8).box(30, 38, 95.5, 16, 8, 2, C(0xfff2c0)).box(-30, 38, 95.5, 16, 8, 2, C(0xfff2c0));
  g.use(W.glow, 0.5).box(30, 38, -95.5, 14, 7, 2, C(0xff3020)).box(-30, 38, -95.5, 14, 7, 2, C(0xff3020));
  return g.geometry();
}

/** Beach ball (90 m), six lobes. */
function ballGeo(far: boolean): THREE.BufferGeometry {
  const lobes = [C(0xe83a3a), WHITE, C(0x3a7ae8), C(0xf0c030), WHITE, C(0x3ab060)];
  return new Geo().use(W.plastic).sphere(0, 45, 0, 45, far ? 6 : 18, far ? 4 : 12, (i, j) => (j === 0 || j === (far ? 3 : 11) ? WHITE : lobes[Math.floor((i / (far ? 6 : 18)) * 6) % 6])).geometry();
}

function dominoGeo(): THREE.BufferGeometry {
  const D = ROOM.domino;
  return new Geo().use(W.domino).box(0, D.h / 2, 0, D.w, D.h, D.t, IVORY).geometry();
}

function cardGeo(): THREE.BufferGeometry {
  const K = ROOM.card;
  return new Geo().use(W.card).box(0, K.h / 2, 0, K.w, K.h, K.t, WHITE).geometry();
}

/** Floor lamp (2 km): weighted base, brass pole, cream cloth shade (glows at night), bulb. */
function lampGeo(far: boolean): THREE.BufferGeometry {
  const g = new Geo();
  const H = ROOM.lampH;
  const s = far ? 8 : 28;
  g.use(W.metal).lathe([0, 0, 190, 0, 192, 18, 150, 40, 60, 70, 20, 90, 0, 90], s, () => BRASS);
  g.use(W.metal).cyl(0, 80, 0, 15, 13, H - 480, far ? 4 : 12, BRASS);
  if (!far) g.use(W.metal).sphere(0, H - 420, 0, 26, 10, 6, () => BRASS);
  // shade: an outer shell + its inside (lit at night), open top and bottom
  g.use(W.glow, 0.35).lathe([340, H - 460, 200, H - 40], s, () => SHADE);
  g.use(W.glow, 1.1).lathe([196, H - 44, 334, H - 456], s, () => SHADE);
  g.use(W.glow, 2.2).sphere(0, H - 330, 0, 60, far ? 6 : 12, far ? 4 : 8, () => BULB);
  if (!far) g.use(W.metal).cyl(0, H - 40, 0, 6, 6, 60, 6, BRASS).sphere(0, H + 30, 0, 14, 8, 6, () => BRASS);
  return g.geometry();
}

/** Grandfather clock (2.5 km): plinth, trunk with a dark window panel, hood with the dial, broken-arch crown. */
function clockGeo(far: boolean): THREE.BufferGeometry {
  const g = new Geo().use(W.wood, 1);
  const H = ROOM.clockH;
  if (far) {
    g.box(0, 150, 0, 700, 300, 480, WALNUT).box(0, 900, 0, 540, 1200, 340, WALNUT).box(0, 1850, 0, 640, 700, 440, WALNUT).box(0, 2350, 0, 700, 300, 460, WALNUT_D);
    g.use(W.porcelain).box(0, CLOCK_DIAL[0], 219, 420, 420, 6, C(0xf0ead8));
    return g.geometry();
  }
  g.box(0, 150, 0, 700, 300, 480, WALNUT).box(0, 310, 0, 740, 30, 500, WALNUT_D);
  g.box(0, 900, 0, 540, 1200, 340, WALNUT);
  // the window panel the pendulum swings in front of (dark)
  g.use(W.paint).box(0, 950, 171, 380, 1000, 2, C(0x1c140e));
  g.use(W.wood, 0).box(0, 1500, 0, 600, 30, 420, WALNUT_D);
  g.use(W.wood, 1).box(0, 1850, 0, 640, 700, 440, WALNUT);
  // columns on the hood corners
  for (const x of [-300, 300]) g.use(W.wood, 1).cyl(x, 1515, 212, 22, 22, 670, 10, WALNUT_D);
  // dial: a white disc + brass bezel + hour marks
  g.use(W.porcelain).at(0, CLOCK_DIAL[0], CLOCK_DIAL[1], Math.PI / 2, 0, 0).cyl(0, -2, 0, 228, 228, 3, 40, C(0xf0ead8)).reset();
  g.use(W.metal).torus(0, CLOCK_DIAL[0], CLOCK_DIAL[1], 232, 10, 40, 6, BRASS);
  for (let h = 0; h < 12; h++) {
    const a = (h / 12) * Math.PI * 2;
    g.use(W.paint).at(Math.sin(a) * 195, CLOCK_DIAL[0] + Math.cos(a) * 195, CLOCK_DIAL[1] + 2, 0, 0, -a).box(0, 0, 0, h % 3 === 0 ? 14 : 8, 44, 3, BLACK).reset();
  }
  g.use(W.metal).sphere(0, CLOCK_DIAL[0], CLOCK_DIAL[1] + 8, 12, 8, 6, () => BRASS);
  // crown: pediment + broken arch + finials
  g.use(W.wood, 0).box(0, 2240, 0, 720, 80, 480, WALNUT_D);
  g.use(W.wood, 0).torus(0, 2280, 0, 240, 40, 20, 8, WALNUT_D, 0, Math.PI);
  for (const x of [-320, 0, 320]) g.use(W.metal).cyl(x, 2280, 0, 26, 18, 80, 8, BRASS).sphere(x, x === 0 ? 2520 : 2390, 0, 30, 8, 6, () => BRASS);
  void H;
  return g.geometry();
}

/** Pendulum: origin at the pivot, the rod hangs down −Y, a brass bob. */
function pendulumGeo(): THREE.BufferGeometry {
  const g = new Geo().use(W.metal);
  g.box(0, -430, 0, 10, 860, 5, BRASS);
  g.at(0, -900, 0, Math.PI / 2, 0, 0).cyl(0, -9, 0, 105, 105, 18, 24, BRASS).reset();
  void CLOCK_PIVOT;
  return g.geometry();
}

/** Clock hand: origin at the dial centre, pointing +Y (the instance scale picks hour / minute length). */
function handGeo(): THREE.BufferGeometry {
  const g = new Geo().use(W.paint);
  g.box(0, 70, 0, 12, 170, 3, BLACK);
  g.tri([-14, 150, 1.6], [14, 150, 1.6], [0, 190, 1.6], BLACK);
  g.box(0, -22, 0, 18, 44, 3, BLACK);
  return g.geometry();
}

/** Teapot (430 m): a cream pot with blue bands, spout (+X), handle (−X), lid knob. */
function teapotGeo(far: boolean): THREE.BufferGeometry {
  const g = new Geo().use(W.porcelain);
  const s = far ? 10 : 36;
  const prof = [0, 0, 150, 0, 165, 12, 215, 70, 238, 150, 232, 220, 200, 290, 150, 330, 120, 340, 120, 348, 80, 372, 30, 392, 0, 400];
  g.lathe(prof, s, (k) => (k === 3 || k === 5 ? BLUE_RIM : PORC));
  if (!far) {
    g.sphere(0, 410, 0, 24, 10, 6, () => BLUE_RIM);
    // spout: a curved tapered tube in three pieces
    const P = [new THREE.Vector3(200, 110, 0), new THREE.Vector3(290, 170, 0), new THREE.Vector3(350, 260, 0), new THREE.Vector3(395, 330, 0)];
    const r = [48, 34, 24, 18];
    for (let k = 0; k < 3; k++) g.tube(P[k], r[k], P[k + 1], r[k + 1], 14, PORC);
    g.torus(-215, 215, 0, 95, 22, 18, 10, PORC, Math.PI / 2 - 0.15, Math.PI * 1.5 + 0.15);
  } else {
    g.tube(new THREE.Vector3(200, 110, 0), 40, new THREE.Vector3(395, 330, 0), 18, 5, PORC);
  }
  return g.geometry();
}

/** Placemat: UNIT box (y 0..1), cloth with woven stripes (shader). */
function matGeo(): THREE.BufferGeometry {
  return new Geo().use(W.cloth, 1).box(0, 0.5, 0, 1, 1, 1, C(0xd8c8a0)).geometry();
}

function crumbGeo(): THREE.BufferGeometry {
  const g = new Geo().use(W.paint);
  const ico = new THREE.IcosahedronGeometry(1, 0);
  const p = ico.getAttribute('position');
  const jit = [1, 0.8, 1.15, 0.9, 1.05, 0.85, 1.2, 0.95, 1.1, 0.8, 1, 0.9];
  for (let i = 0; i < p.count; i += 3) {
    const v = (k: number) => {
      const x = p.getX(k), y = p.getY(k), z = p.getZ(k);
      const j = jit[Math.abs(Math.round((x * 7 + y * 13 + z * 17) * 10)) % jit.length];
      return [x * j, (y * j + 1) * 0.5, z * j];
    };
    g.tri(v(i), v(i + 1), v(i + 2), i % 9 === 0 ? C(0xe0b070) : CRUMB);
  }
  ico.dispose();
  return g.geometry();
}

/** Coffee lake: a UNIT disc (radius 1) at y 0. */
function coffeeGeo(): THREE.BufferGeometry {
  const g = new Geo().use(W.coffee);
  const n = 32;
  for (let i = 0; i < n; i++) {
    const a0 = (i / n) * Math.PI * 2, a1 = ((i + 1) / n) * Math.PI * 2;
    g.tri([0, 0, 0], [Math.cos(a1), 0, Math.sin(a1)], [Math.cos(a0), 0, Math.sin(a0)], COFFEE);
  }
  return g.geometry();
}

// ─────────────────────────────── the kit ───────────────────────────────

export interface KindGeo {
  near: THREE.BufferGeometry;
  far: THREE.BufferGeometry;
}

/** Every kind's near + far geometry (index = RK). */
export function buildKit(): KindGeo[] {
  const out: KindGeo[] = new Array(RK_COUNT);
  const both = (f: (far: boolean) => THREE.BufferGeometry) => ({ near: f(false), far: f(true) });
  const one = (g: THREE.BufferGeometry) => ({ near: g, far: g });
  out[RK.top] = both(topGeo);
  out[RK.leg] = both(legGeo);
  out[RK.chair] = both(chairGeo);
  out[RK.book] = both(bookGeo);
  out[RK.cup] = both(cupGeo);
  out[RK.saucer] = both(saucerGeo);
  out[RK.plate] = both(plateGeo);
  out[RK.fork] = both(forkGeo);
  out[RK.knife] = both(knifeGeo);
  out[RK.spoon] = both(spoonGeo);
  out[RK.pencil] = both(pencilGeo);
  out[RK.toyCar] = both(toyGeo);
  out[RK.ball] = both(ballGeo);
  out[RK.domino] = one(dominoGeo());
  out[RK.card] = one(cardGeo());
  out[RK.lamp] = both(lampGeo);
  out[RK.clock] = both(clockGeo);
  out[RK.teapot] = both(teapotGeo);
  out[RK.mat] = one(matGeo());
  out[RK.crumb] = one(crumbGeo());
  out[RK.coffee] = one(coffeeGeo());
  out[RK.pendulum] = one(pendulumGeo());
  out[RK.hand] = one(handGeo());
  return out;
}

/**
 * Local bounding box of a kind at scale 1 (min / max, metres or unit space): colliders, D01 boxes, fall pivots.
 * Read from the near geometry so it always matches what is drawn.
 */
export function kindBox(kit: KindGeo[], k: number): THREE.Box3 {
  const g = kit[k].near;
  if (!g.boundingBox) g.computeBoundingBox();
  return g.boundingBox!;
}
