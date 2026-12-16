import * as THREE from 'three';

/**
 * S03 · Procedural farm models (no assets): every geometry is non-indexed position / normal / colour (Float32), the
 * one attribute set the farms' BatchedMesh needs. Each part is modelled in its D03 segment frame (origin = the
 * segment box centre) so a D03 `write(i, m)` matrix places it directly. Colours are authored (linear, via
 * THREE.Color); the per-instance colour multiplies them (tint variation, charring).
 */

// ─────────────────────────────── builder ───────────────────────────────
const _c = new THREE.Color();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _n = new THREE.Vector3();

export class Geo {
  readonly pos: number[] = [];
  readonly nor: number[] = [];
  readonly col: number[] = [];

  private pushV(x: number, y: number, z: number, nx: number, ny: number, nz: number, r: number, g: number, b: number): void {
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    this.col.push(r, g, b);
  }

  /** Flat triangle (counter-clockwise seen from the front). */
  tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, hex: number, k = 1): void {
    _a.set(bx - ax, by - ay, bz - az);
    _b.set(cx - ax, cy - ay, cz - az);
    _n.crossVectors(_a, _b);
    const l = _n.length() || 1;
    const nx = _n.x / l, ny = _n.y / l, nz = _n.z / l;
    _c.setHex(hex);
    const r = _c.r * k, g = _c.g * k, b = _c.b * k;
    this.pushV(ax, ay, az, nx, ny, nz, r, g, b);
    this.pushV(bx, by, bz, nx, ny, nz, r, g, b);
    this.pushV(cx, cy, cz, nx, ny, nz, r, g, b);
  }

  /** Flat quad a b c d (counter-clockwise). */
  quad(a: number[], b: number[], c: number[], d: number[], hex: number, k = 1): void {
    this.tri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], hex, k);
    this.tri(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2], hex, k);
  }

  /** Axis-aligned box; `hex` or six face colours (+x −x +y −y +z −z). */
  box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, hex: number | number[], k = 1): void {
    const h = (i: number) => (typeof hex === 'number' ? hex : hex[i]);
    this.quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], h(0), k);
    this.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], h(1), k);
    this.quad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], h(2), k);
    this.quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], h(3), k);
    this.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], h(4), k);
    this.quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], h(5), k);
  }

  /** Box of half extents (hx, hy, hz) at (cx, cy, cz), turned by yaw about Y. */
  boxR(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, yaw: number, hex: number, k = 1): void {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const P = (x: number, y: number, z: number) => [cx + x * c + z * s, cy + y, cz - x * s + z * c];
    const v = [P(-hx, -hy, -hz), P(hx, -hy, -hz), P(hx, -hy, hz), P(-hx, -hy, hz), P(-hx, hy, -hz), P(hx, hy, -hz), P(hx, hy, hz), P(-hx, hy, hz)];
    this.quad(v[3], v[2], v[6], v[7], hex, k); // +z
    this.quad(v[1], v[0], v[4], v[5], hex, k); // −z
    this.quad(v[2], v[1], v[5], v[6], hex, k); // +x
    this.quad(v[0], v[3], v[7], v[4], hex, k); // −x
    this.quad(v[7], v[6], v[5], v[4], hex, k); // top
    this.quad(v[0], v[1], v[2], v[3], hex, k * 0.7); // bottom
  }

  /** A square beam of width w from a to b. */
  beam(ax: number, ay: number, az: number, bx: number, by: number, bz: number, w: number, hex: number, k = 1): void {
    const d = new THREE.Vector3(bx - ax, by - ay, bz - az);
    const L = d.length();
    if (L < 1e-4) return;
    d.divideScalar(L);
    const up = Math.abs(d.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
    const u = new THREE.Vector3().crossVectors(d, up).normalize().multiplyScalar(w / 2);
    const v = new THREE.Vector3().crossVectors(d, u).normalize().multiplyScalar(w / 2);
    const c = (s: number, i: number, j: number) => [
      (s ? bx : ax) + u.x * i + v.x * j, (s ? by : ay) + u.y * i + v.y * j, (s ? bz : az) + u.z * i + v.z * j,
    ];
    const a00 = c(0, -1, -1), a10 = c(0, 1, -1), a11 = c(0, 1, 1), a01 = c(0, -1, 1);
    const b00 = c(1, -1, -1), b10 = c(1, 1, -1), b11 = c(1, 1, 1), b01 = c(1, -1, 1);
    this.quad(a00, a10, b10, b00, hex, k);
    this.quad(a10, a11, b11, b10, hex, k);
    this.quad(a11, a01, b01, b11, hex, k);
    this.quad(a01, a00, b00, b01, hex, k);
    this.quad(b00, b10, b11, b01, hex, k);
    this.quad(a01, a11, a10, a00, hex, k);
  }

  /** Vertical cylinder side (smooth normals) from y0 to y1, bands coloured by `bandHex(i)` per height step. */
  cyl(cx: number, cz: number, r0: number, r1: number, y0: number, y1: number, segs: number, bands: number, bandHex: (i: number, a: number) => number, capTop = 0, capBot = 0): void {
    for (let b = 0; b < bands; b++) {
      const ya = y0 + ((y1 - y0) * b) / bands, yb = y0 + ((y1 - y0) * (b + 1)) / bands;
      const ra = r0 + ((r1 - r0) * b) / bands, rb = r0 + ((r1 - r0) * (b + 1)) / bands;
      for (let s = 0; s < segs; s++) {
        const a0 = (s / segs) * Math.PI * 2, a1 = ((s + 1) / segs) * Math.PI * 2;
        const hex = bandHex(b, s);
        _c.setHex(hex);
        const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
        const ny = (r0 - r1) / Math.max(1e-3, y1 - y0);
        const P = (c: number, s2: number, r: number, y: number) => {
          const nl = Math.sqrt(1 + ny * ny);
          this.pushV(cx + c * r, y, cz + s2 * r, c / nl, ny / nl, s2 / nl, _c.r, _c.g, _c.b);
        };
        // outward-facing (counter-clockwise from outside): (a0, ya) (a0, yb) (a1, yb) … with +angle going toward −z? use explicit order
        P(c0, s0, ra, ya);
        P(c1, s1, rb, yb);
        P(c1, s1, ra, ya);
        P(c0, s0, ra, ya);
        P(c0, s0, rb, yb);
        P(c1, s1, rb, yb);
      }
    }
    if (capTop) this.disc(cx, y1, cz, r1, segs, capTop, 1);
    if (capBot) this.disc(cx, y0, cz, r0, segs, capBot, -1);
  }

  /** Horizontal disc facing up (dir 1) or down (−1). */
  disc(cx: number, y: number, cz: number, r: number, segs: number, hex: number, dir: number): void {
    for (let s = 0; s < segs; s++) {
      const a0 = (s / segs) * Math.PI * 2, a1 = ((s + 1) / segs) * Math.PI * 2;
      const x0 = cx + Math.cos(a0) * r, z0 = cz + Math.sin(a0) * r, x1 = cx + Math.cos(a1) * r, z1 = cz + Math.sin(a1) * r;
      if (dir > 0) this.tri(cx, y, cz, x1, y, z1, x0, y, z0, hex);
      else this.tri(cx, y, cz, x0, y, z0, x1, y, z1, hex);
    }
  }

  /** Cone from a base ring (radius r at y0) to an apex at y1. */
  cone(cx: number, cz: number, r: number, y0: number, y1: number, segs: number, hex: number, k = 1): void {
    for (let s = 0; s < segs; s++) {
      const a0 = (s / segs) * Math.PI * 2, a1 = ((s + 1) / segs) * Math.PI * 2;
      this.tri(cx + Math.cos(a0) * r, y0, cz + Math.sin(a0) * r, cx, y1, cz, cx + Math.cos(a1) * r, y0, cz + Math.sin(a1) * r, hex, k * (0.92 + 0.08 * Math.cos(a0 * 3)));
    }
  }

  /** Convex polygon in the XY plane at depth z, facing +z (dir 1) or −z (−1). pts = [x, y, …]. */
  poly(pts: number[], z: number, dir: number, hex: number, k = 1): void {
    const n = pts.length / 2;
    let cx = 0, cy = 0;
    for (let i = 0; i < n; i++) {
      cx += pts[i * 2];
      cy += pts[i * 2 + 1];
    }
    cx /= n;
    cy /= n;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      if (dir > 0) this.tri(cx, cy, z, pts[i * 2], pts[i * 2 + 1], z, pts[j * 2], pts[j * 2 + 1], z, hex, k);
      else this.tri(cx, cy, z, pts[j * 2], pts[j * 2 + 1], z, pts[i * 2], pts[i * 2 + 1], z, hex, k);
    }
  }

  /** Rectangle on a plane facing +z at depth z (a decal: windows, doors, trim). */
  rectZ(x0: number, y0: number, x1: number, y1: number, z: number, hex: number, dir = 1, k = 1): void {
    if (dir > 0) this.quad([x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z], hex, k);
    else this.quad([x1, y0, z], [x0, y0, z], [x0, y1, z], [x1, y1, z], hex, k);
  }

  /** Rectangle on a plane facing ±x at x. */
  rectX(z0: number, y0: number, z1: number, y1: number, x: number, hex: number, dir = 1, k = 1): void {
    if (dir > 0) this.quad([x, y0, z1], [x, y0, z0], [x, y1, z0], [x, y1, z1], hex, k);
    else this.quad([x, y0, z0], [x, y0, z1], [x, y1, z1], [x, y1, z0], hex, k);
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }
}

// ─────────────────────────────── palette ───────────────────────────────
export const PAL = {
  barn: 0xb5483c,
  barnDark: 0x8e352d,
  trim: 0xf3ede2,
  roof: 0x4e5361,
  roofDark: 0x3a3e49,
  steel: 0xc9ccd1,
  steelDark: 0x9ea2a9,
  glass: 0x2c3a4c,
  white: 0xf4f1ea,
  clap: 0xe9e4d8,
  door: 0x5a7a5f,
  brick: 0x9a5444,
  stone: 0x9a958c,
  wood: 0x9c7a55,
  woodDark: 0x6f5438,
  shed: 0x7c9aa5,
  shedRoof: 0xa7acb3,
  galv: 0xb7bcc2,
  green: 0x3f8f4a,
  red: 0xc4402f,
  yellow: 0xe2b12d,
  tyre: 0x2a2a2c,
  water: 0x3d6e86,
  hay: 0xe2be6a,
};

// ─────────────────────────────── barn (40 × 20 × 16, gambrel) ───────────────────────────────
/** Barn dimensions (barn frame: long axis X, width Z, ground y 0). */
export const BARN = { L: 40, W: 20, H: 16, eave: 6, kneeY: 11.5, kneeZ: 7, overhang: 0.6, wallT: 0.4 };

/** Long-wall section 13.33 × 6 × 0.4 (centre origin); `door` = the middle section with a sliding door. */
export function barnWall(door: boolean): THREE.BufferGeometry {
  const g = new Geo();
  const hx = BARN.L / 6, hy = BARN.eave / 2, hz = BARN.wallT / 2;
  // planks: vertical boards with a darker groove every 0.95 m (outer face +z)
  const N = 14;
  for (let i = 0; i < N; i++) {
    const x0 = -hx + (2 * hx * i) / N, x1 = -hx + (2 * hx * (i + 1)) / N;
    g.rectZ(x0, -hy, x1 - 0.06, hy, hz, PAL.barn, 1, i % 3 === 0 ? 0.94 : 1);
    g.rectZ(x1 - 0.06, -hy, x1, hy, hz, PAL.barnDark);
  }
  g.rectZ(-hx, -hy, hx, hy, -hz, PAL.barnDark, -1, 0.85); // inner face
  g.box(-hx, -hy, -hz, hx, -hy + 0.01, hz, PAL.barnDark); // bottom
  g.box(-hx, hy - 0.01, -hz, hx, hy, hz, PAL.trim); // top
  g.rectX(-hz, -hy, hz, hy, hx, PAL.trim, 1);
  g.rectX(-hz, -hy, hz, hy, -hx, PAL.trim, -1);
  // white trim: top band + corner boards
  g.rectZ(-hx, hy - 0.3, hx, hy, hz + 0.02, PAL.trim);
  g.rectZ(-hx, -hy, -hx + 0.25, hy, hz + 0.02, PAL.trim);
  g.rectZ(hx - 0.25, -hy, hx, hy, hz + 0.02, PAL.trim);
  if (door) {
    // sliding door 4.6 × 4.4 with a white frame and an X brace
    const dz = hz + 0.04;
    g.rectZ(-2.5, -hy, 2.5, -hy + 4.6, dz, PAL.trim);
    g.rectZ(-2.2, -hy, 2.2, -hy + 4.3, dz + 0.01, PAL.barn, 1, 0.92);
    g.beam(-2.1, -hy + 0.2, dz + 0.04, 2.1, -hy + 4.2, dz + 0.04, 0.22, PAL.trim);
    g.beam(-2.1, -hy + 4.2, dz + 0.04, 2.1, -hy + 0.2, dz + 0.04, 0.22, PAL.trim);
    g.box(-3.4, hy - 1.05, hz, 3.4, hy - 0.8, hz + 0.25, PAL.steelDark); // track
  } else {
    for (const cx of [-3.5, 3.5]) {
      g.rectZ(cx - 0.75, 0.2, cx + 0.75, 1.6, hz + 0.03, PAL.trim);
      g.rectZ(cx - 0.6, 0.32, cx + 0.6, 1.48, hz + 0.04, PAL.glass);
      g.rectZ(cx - 0.04, 0.32, cx + 0.04, 1.48, hz + 0.05, PAL.trim);
    }
  }
  return g.build();
}

/** Gambrel gable end 20 × 16 × 0.4 (centre origin, outer face +z): big door + hay loft door. */
export function barnGable(): THREE.BufferGeometry {
  const g = new Geo();
  const hw = BARN.W / 2, hy = BARN.H / 2, hz = BARN.wallT / 2;
  const ey = BARN.eave - hy, ky = BARN.kneeY - hy;
  const shape = [-hw, -hy, hw, -hy, hw, ey, BARN.kneeZ, ky, 0, hy, -BARN.kneeZ, ky, -hw, ey];
  // outer face: plank bands (vertical boards drawn as thin darker grooves on top)
  g.poly(shape, hz, 1, PAL.barn);
  g.poly(shape, -hz, -1, PAL.barnDark, 0.85);
  for (let x = -hw + 1.2; x < hw - 0.5; x += 1.2) {
    // groove height limited by the gambrel outline
    const ax = Math.abs(x);
    const top = ax > BARN.kneeZ ? ey + ((ky - ey) * (hw - ax)) / (hw - BARN.kneeZ) : ky + ((hy - ky) * (BARN.kneeZ - ax)) / BARN.kneeZ;
    g.rectZ(x - 0.04, -hy, x + 0.04, top - 0.15, hz + 0.01, PAL.barnDark);
  }
  // edges (thickness): sides + roof line
  for (let i = 0; i < shape.length / 2; i++) {
    const j = (i + 1) % (shape.length / 2);
    const x0 = shape[i * 2], y0 = shape[i * 2 + 1], x1 = shape[j * 2], y1 = shape[j * 2 + 1];
    g.quad([x0, y0, hz], [x0, y0, -hz], [x1, y1, -hz], [x1, y1, hz], i >= 2 && i <= 5 ? PAL.trim : PAL.barnDark);
  }
  // white trim along the roof line
  const tz = hz + 0.03;
  const trim = (x0: number, y0: number, x1: number, y1: number) => g.beam(x0, y0, tz, x1, y1, tz, 0.3, PAL.trim);
  trim(hw, ey, BARN.kneeZ, ky);
  trim(BARN.kneeZ, ky, 0, hy);
  trim(0, hy, -BARN.kneeZ, ky);
  trim(-BARN.kneeZ, ky, -hw, ey);
  g.rectZ(-hw, -hy, -hw + 0.3, ey, tz, PAL.trim);
  g.rectZ(hw - 0.3, -hy, hw, ey, tz, PAL.trim);
  // big double door 6 × 5.6 with X braces
  const dz = hz + 0.05;
  g.rectZ(-3.3, -hy, 3.3, -hy + 5.9, dz, PAL.trim);
  for (const s of [-1, 1]) {
    const x0 = s < 0 ? -3.0 : 0.1, x1 = s < 0 ? -0.1 : 3.0;
    g.rectZ(x0, -hy, x1, -hy + 5.6, dz + 0.01, PAL.barn, 1, 0.9);
    g.beam(x0 + 0.15, -hy + 0.2, dz + 0.05, x1 - 0.15, -hy + 5.4, dz + 0.05, 0.22, PAL.trim);
    g.beam(x0 + 0.15, -hy + 5.4, dz + 0.05, x1 - 0.15, -hy + 0.2, dz + 0.05, 0.22, PAL.trim);
  }
  // hay loft door + hood beam
  g.rectZ(-1.5, ky - 3.6, 1.5, ky - 0.6, dz, PAL.trim);
  g.rectZ(-1.25, ky - 3.4, 1.25, ky - 0.8, dz + 0.01, PAL.woodDark);
  g.beam(0, ky + 0.6, hz, 0, ky + 0.6, hz + 1.6, 0.35, PAL.woodDark);
  // a round vent near the peak
  g.rectZ(-0.6, hy - 2.6, 0.6, hy - 1.6, dz, PAL.trim);
  g.rectZ(-0.45, hy - 2.45, 0.45, hy - 1.75, dz + 0.01, PAL.woodDark);
  return g.build();
}

/** One quarter of the gambrel roof (20.5 m along x, the front half profile toward +z), centre origin. */
export const ROOF_Q = { hx: (BARN.L / 2 + 0.5) / 2, cy: 10.8, cz: 5.3, th: 0.28 };
export function barnRoof(): THREE.BufferGeometry {
  const g = new Geo();
  const hx = ROOF_Q.hx;
  const ridge = [0 - ROOF_Q.cz, BARN.H - ROOF_Q.cy];
  const knee = [BARN.kneeZ - ROOF_Q.cz, BARN.kneeY - ROOF_Q.cy];
  const eaveZ = BARN.W / 2 + BARN.overhang;
  // eave point continues the lower slope out over the wall
  const sl = (BARN.eave - BARN.kneeY) / (BARN.W / 2 - BARN.kneeZ);
  const eave = [eaveZ - ROOF_Q.cz, BARN.kneeY + sl * (eaveZ - BARN.kneeZ) - ROOF_Q.cy];
  const pr = [ridge, knee, eave];
  const t = ROOF_Q.th;
  for (let i = 0; i < 2; i++) {
    const [z0, y0] = pr[i], [z1, y1] = pr[i + 1];
    // top surface (outward normal: up and toward +z)
    g.quad([-hx, y0 + t, z0], [-hx, y1 + t, z1], [hx, y1 + t, z1], [hx, y0 + t, z0], i ? PAL.roof : PAL.roof, i ? 0.94 : 1);
    // underside
    g.quad([hx, y0, z0], [hx, y1, z1], [-hx, y1, z1], [-hx, y0, z0], PAL.woodDark, 0.8);
    // standing seams every 1.3 m (raised strips)
    for (let x = -hx + 0.65; x < hx; x += 1.3) {
      g.quad([x - 0.05, y0 + t + 0.03, z0], [x - 0.05, y1 + t + 0.03, z1], [x + 0.05, y1 + t + 0.03, z1], [x + 0.05, y0 + t + 0.03, z0], PAL.roofDark);
    }
    // end caps
    g.quad([-hx, y0, z0], [-hx, y1, z1], [-hx, y1 + t, z1], [-hx, y0 + t, z0], PAL.trim);
    g.quad([hx, y1, z1], [hx, y0, z0], [hx, y0 + t, z0], [hx, y1 + t, z1], PAL.trim);
  }
  // eave fascia + ridge cap
  g.quad([-hx, eave[1], eave[0]], [hx, eave[1], eave[0]], [hx, eave[1] + t, eave[0]], [-hx, eave[1] + t, eave[0]], PAL.trim);
  g.box(-hx, ridge[1] + t - 0.05, ridge[0] - 0.02, hx, ridge[1] + t + 0.18, ridge[0] + 0.35, PAL.roofDark);
  return g.build();
}

// ─────────────────────────────── silo (Ø 8 m, 24 m body in 3 segments + roof) ───────────────────────────────
export const SILO = { r: 4, seg: 8, n: 3, roofH: 3.6 };
export function siloSegment(): THREE.BufferGeometry {
  const g = new Geo();
  const r = SILO.r, h = SILO.seg / 2;
  g.cyl(0, 0, r, r, -h, h, 22, 8, (b, s) => (s % 11 === 0 ? PAL.steelDark : b % 2 ? PAL.steel : 0xd4d7dc), PAL.steelDark, PAL.steelDark);
  // stiffener ring at the top + the ladder cage on one side (+x)
  g.cyl(0, 0, r + 0.06, r + 0.06, h - 0.25, h, 22, 1, () => PAL.steelDark);
  g.box(r + 0.1, -h, -0.32, r + 0.22, h, -0.24, PAL.steelDark);
  g.box(r + 0.1, -h, 0.24, r + 0.22, h, 0.32, PAL.steelDark);
  for (let y = -h + 0.4; y < h; y += 0.8) g.box(r + 0.1, y, -0.24, r + 0.18, y + 0.06, 0.24, PAL.steelDark);
  return g.build();
}

/** Silo roof: a cone (overhang) with an eave band and a top hatch; origin at its base centre. */
export function siloRoof(): THREE.BufferGeometry {
  const g = new Geo();
  const r = SILO.r + 0.35;
  g.cyl(0, 0, r, r, 0, 0.35, 22, 1, () => PAL.steelDark, 0, PAL.steelDark);
  g.cone(0, 0, r, 0.35, SILO.roofH, 22, 0xdfe2e6);
  g.cyl(0, 0, 0.75, 0.75, SILO.roofH - 0.55, SILO.roofH + 0.35, 10, 1, () => PAL.steelDark, PAL.steel);
  return g.build();
}

// ─────────────────────────────── farmhouse ───────────────────────────────
export const HOUSE = { w: 12, d: 9, gf: 3.2, uf: 2.8, roofH: 3.6, porchD: 3.2 };

function windowsZ(g: Geo, xs: number[], y0: number, y1: number, z: number, dir: number): void {
  for (const x of xs) {
    g.rectZ(x - 0.62, y0 - 0.12, x + 0.62, y1 + 0.12, z, PAL.white, dir);
    g.rectZ(x - 0.5, y0, x + 0.5, y1, z + 0.01 * dir, PAL.glass, dir);
    g.rectZ(x - 0.03, y0, x + 0.03, y1, z + 0.02 * dir, PAL.white, dir);
    g.rectZ(x - 0.85, y0, x - 0.65, y1, z + 0.01 * dir, PAL.door, dir); // shutters
    g.rectZ(x + 0.65, y0, x + 0.85, y1, z + 0.01 * dir, PAL.door, dir);
  }
}
function windowsX(g: Geo, zs: number[], y0: number, y1: number, x: number, dir: number): void {
  for (const z of zs) {
    g.rectX(z - 0.62, y0 - 0.12, z + 0.62, y1 + 0.12, x, PAL.white, dir);
    g.rectX(z - 0.5, y0, z + 0.5, y1, x + 0.01 * dir, PAL.glass, dir);
  }
}

/** A clapboard floor block w × h × d (centre origin); `ground` adds the front door + foundation. */
export function houseFloor(ground: boolean): THREE.BufferGeometry {
  const g = new Geo();
  const hx = HOUSE.w / 2, hz = HOUSE.d / 2, hy = (ground ? HOUSE.gf : HOUSE.uf) / 2;
  // clapboards: horizontal bands
  const bands = ground ? 12 : 11;
  for (let b = 0; b < bands; b++) {
    const y0 = -hy + (2 * hy * b) / bands, y1 = -hy + (2 * hy * (b + 1)) / bands;
    const k = b % 2 ? 0.95 : 1;
    g.rectZ(-hx, y0, hx, y1, hz, PAL.clap, 1, k);
    g.rectZ(-hx, y0, hx, y1, -hz, PAL.clap, -1, k);
    g.rectX(-hz, y0, hz, y1, hx, PAL.clap, 1, k);
    g.rectX(-hz, y0, hz, y1, -hx, PAL.clap, -1, k);
  }
  g.box(-hx, hy - 0.01, -hz, hx, hy, hz, PAL.clap, 0.8);
  g.box(-hx, -hy, -hz, hx, -hy + 0.01, hz, PAL.stone);
  if (ground) {
    g.box(-hx - 0.05, -hy, -hz - 0.05, hx + 0.05, -hy + 0.35, hz + 0.05, PAL.stone);
    g.rectZ(-0.65, -hy + 0.35, 0.65, -hy + 2.5, hz + 0.02, PAL.white);
    g.rectZ(-0.52, -hy + 0.35, 0.52, -hy + 2.38, hz + 0.03, PAL.door);
    windowsZ(g, [-3.6, 3.6], -hy + 1.0, -hy + 2.4, hz + 0.02, 1);
    windowsZ(g, [-3.6, 0, 3.6], -hy + 1.0, -hy + 2.4, -hz - 0.02, -1);
    windowsX(g, [-2, 2], -hy + 1.0, -hy + 2.4, hx + 0.02, 1);
    windowsX(g, [-2, 2], -hy + 1.0, -hy + 2.4, -hx - 0.02, -1);
  } else {
    windowsZ(g, [-3.6, 0, 3.6], -hy + 0.7, -hy + 2.0, hz + 0.02, 1);
    windowsZ(g, [-3.6, 3.6], -hy + 0.7, -hy + 2.0, -hz - 0.02, -1);
    windowsX(g, [0], -hy + 0.7, -hy + 2.0, hx + 0.02, 1);
    windowsX(g, [0], -hy + 0.7, -hy + 2.0, -hx - 0.02, -1);
  }
  // corner boards
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.box(sx * hx - 0.12, -hy, sz * hz - 0.12, sx * hx + 0.12, hy, sz * hz + 0.12, PAL.white);
  return g.build();
}

/** Gable roof over the house (ridge along x), centre origin; a brick chimney on one side. */
export function houseRoof(): THREE.BufferGeometry {
  const g = new Geo();
  const hx = HOUSE.w / 2 + 0.5, hz = HOUSE.d / 2 + 0.6, hy = HOUSE.roofH / 2;
  const t = 0.22;
  for (const s of [-1, 1]) {
    // slope from the eave (z = s·hz, y −hy) up to the ridge (z 0, y +hy)
    if (s > 0) {
      g.quad([-hx, -hy + t, hz], [hx, -hy + t, hz], [hx, hy + t, 0], [-hx, hy + t, 0], PAL.roof);
      g.quad([hx, -hy, hz], [-hx, -hy, hz], [-hx, hy, 0], [hx, hy, 0], PAL.woodDark, 0.8);
    } else {
      g.quad([hx, -hy + t, -hz], [-hx, -hy + t, -hz], [-hx, hy + t, 0], [hx, hy + t, 0], PAL.roof, 0.93);
      g.quad([-hx, -hy, -hz], [hx, -hy, -hz], [hx, hy, 0], [-hx, hy, 0], PAL.woodDark, 0.8);
    }
    g.rectZ(-hx, -hy, hx, -hy + t, s * hz, PAL.white, s);
  }
  // gable triangles (clapboard) at both ends, set in from the overhang
  const gx = HOUSE.w / 2;
  const gz = HOUSE.d / 2;
  g.tri(gx, -hy, gz, gx, -hy, -gz, gx, hy - 0.2, 0, PAL.clap);
  g.tri(-gx, -hy, -gz, -gx, -hy, gz, -gx, hy - 0.2, 0, PAL.clap);
  g.rectX(-0.4, -hy + 0.6, 0.4, -hy + 1.6, gx + 0.02, PAL.glass, 1);
  g.box(-hx, hy + t - 0.04, -0.2, hx, hy + t + 0.12, 0.2, PAL.roofDark);
  g.box(-hx * 0.55 - 0.5, -hy + 1.0, -0.9, -hx * 0.55 + 0.5, hy + 1.6, 0.1, PAL.brick);
  g.box(-hx * 0.55 - 0.6, hy + 1.5, -1.0, -hx * 0.55 + 0.6, hy + 1.7, 0.2, PAL.stone);
  return g.build();
}

/** Front porch 12 × 3 × 3.2 (centre origin): deck, posts, railing, shallow roof. */
export function porch(): THREE.BufferGeometry {
  const g = new Geo();
  const hx = HOUSE.w / 2, hz = HOUSE.porchD / 2, hy = 1.5;
  g.box(-hx, -hy, -hz, hx, -hy + 0.35, hz, PAL.wood);
  for (const x of [-hx + 0.2, -hx / 2, hx / 2, hx - 0.2]) g.box(x - 0.1, -hy + 0.35, hz - 0.3, x + 0.1, hy - 0.2, hz - 0.1, PAL.white);
  g.box(-hx, -hy + 1.15, hz - 0.25, -0.8, -hy + 1.25, hz - 0.15, PAL.white);
  g.box(0.8, -hy + 1.15, hz - 0.25, hx, -hy + 1.25, hz - 0.15, PAL.white);
  for (let x = -hx + 0.5; x < hx; x += 0.45) if (Math.abs(x) > 0.8) g.box(x - 0.03, -hy + 0.35, hz - 0.22, x + 0.03, -hy + 1.15, hz - 0.18, PAL.white);
  // shallow roof sloping out
  const t = 0.18;
  g.quad([-hx - 0.2, hy - 0.2 + t, hz + 0.3], [hx + 0.2, hy - 0.2 + t, hz + 0.3], [hx + 0.2, hy + 0.3 + t, -hz], [-hx - 0.2, hy + 0.3 + t, -hz], PAL.roof);
  g.quad([hx + 0.2, hy - 0.2, hz + 0.3], [-hx - 0.2, hy - 0.2, hz + 0.3], [-hx - 0.2, hy + 0.3, -hz], [hx + 0.2, hy + 0.3, -hz], PAL.white, 0.85);
  g.quad([-hx - 0.2, hy - 0.2, hz + 0.3], [hx + 0.2, hy - 0.2, hz + 0.3], [hx + 0.2, hy - 0.2 + t, hz + 0.3], [-hx - 0.2, hy - 0.2 + t, hz + 0.3], PAL.white);
  // steps
  g.box(-0.8, -hy - 0.01, hz, 0.8, -hy + 0.2, hz + 0.5, PAL.wood, 0.9);
  return g.build();
}

// ─────────────────────────────── machine shed (24 × 12 × 7, open front +z) ───────────────────────────────
export const SHED = { w: 24, d: 12, h: 7 };
export function shedWall(len: number): THREE.BufferGeometry {
  const g = new Geo();
  const hx = len / 2, hy = SHED.h / 2, hz = 0.15;
  const N = Math.round(len / 0.6);
  for (let i = 0; i < N; i++) {
    const x0 = -hx + (2 * hx * i) / N, x1 = -hx + (2 * hx * (i + 1)) / N;
    g.rectZ(x0, -hy, x1, hy, hz, PAL.shed, 1, i % 2 ? 0.9 : 1);
  }
  g.rectZ(-hx, -hy, hx, hy, -hz, PAL.shed, -1, 0.7);
  g.box(-hx, hy - 0.01, -hz, hx, hy, hz, PAL.galv);
  g.rectX(-hz, -hy, hz, hy, hx, PAL.galv, 1);
  g.rectX(-hz, -hy, hz, hy, -hx, PAL.galv, -1);
  g.rectZ(-hx, -hy, hx, -hy + 0.5, hz + 0.02, PAL.stone);
  return g.build();
}
/** Monopitch roof 25 × 13, centre origin, slopes down toward −z; with steel columns at the open front. */
export function shedRoof(): THREE.BufferGeometry {
  const g = new Geo();
  const hx = SHED.w / 2 + 0.5, hz = SHED.d / 2 + 0.5, t = 0.2;
  const yf = 0.35, yb = -0.35;
  const N = Math.round((2 * hx) / 0.6);
  for (let i = 0; i < N; i++) {
    const x0 = -hx + (2 * hx * i) / N, x1 = -hx + (2 * hx * (i + 1)) / N;
    g.quad([x0, yb + t, -hz], [x0, yf + t, hz], [x1, yf + t, hz], [x1, yb + t, -hz], PAL.shedRoof, i % 2 ? 0.9 : 1);
  }
  g.quad([hx, yb, -hz], [hx, yf, hz], [-hx, yf, hz], [-hx, yb, -hz], PAL.galv, 0.6);
  g.quad([-hx, yf, hz], [hx, yf, hz], [hx, yf + t, hz], [-hx, yf + t, hz], PAL.galv);
  g.quad([hx, yb, -hz], [-hx, yb, -hz], [-hx, yb + t, -hz], [hx, yb + t, -hz], PAL.galv);
  return g.build();
}
/** Front columns of the shed (stand under the roof edge), origin at the shed's ground centre. */
export function shedColumns(): THREE.BufferGeometry {
  const g = new Geo();
  for (const x of [-SHED.w / 2 + 0.3, -SHED.w / 6, SHED.w / 6, SHED.w / 2 - 0.3]) g.box(x - 0.18, -SHED.h / 2, -0.18, x + 0.18, SHED.h / 2, 0.18, PAL.galv);
  g.box(-SHED.w / 2, SHED.h / 2 - 0.5, -0.2, SHED.w / 2, SHED.h / 2, 0.2, PAL.galv);
  return g.build();
}

// ─────────────────────────────── windmill (18 m, multi-blade wind pump) ───────────────────────────────
export const MILL = { h: 16, r0: 1.7, r1: 0.55, crownR: 2.2, rotorR: 2.4 };
/** Lattice tower segment k (0 lower, 1 upper), 8 m tall, centre origin. */
export function millSegment(k: number): THREE.BufferGeometry {
  const g = new Geo();
  const hh = MILL.h / 4;
  const rA = MILL.r0 + ((MILL.r1 - MILL.r0) * k) / 2, rB = MILL.r0 + ((MILL.r1 - MILL.r0) * (k + 1)) / 2;
  const legs = [[1, 1], [1, -1], [-1, -1], [-1, 1]];
  for (const [sx, sz] of legs) g.beam(sx * rA, -hh, sz * rA, sx * rB, hh, sz * rB, 0.16, PAL.galv);
  // X braces on every face, two bays per segment
  for (let bay = 0; bay < 2; bay++) {
    const y0 = -hh + bay * hh, y1 = y0 + hh;
    const r0 = rA + ((rB - rA) * bay) / 2, r1 = rA + ((rB - rA) * (bay + 1)) / 2;
    for (let f = 0; f < 4; f++) {
      const [ax, az] = legs[f], [bx, bz] = legs[(f + 1) % 4];
      g.beam(ax * r0, y0, az * r0, bx * r1, y1, bz * r1, 0.07, PAL.galv, 0.85);
      g.beam(bx * r0, y0, bz * r0, ax * r1, y1, az * r1, 0.07, PAL.galv, 0.85);
      g.beam(ax * r1, y1, az * r1, bx * r1, y1, bz * r1, 0.08, PAL.galv, 0.9);
    }
  }
  if (k === 1) g.box(-0.9, hh - 0.12, -0.9, 0.9, hh, 0.9, PAL.wood); // platform
  return g.build();
}
/** The head (gearbox, tail boom and vane) around the crown centre; the tower top is 1.21 m below it. */
export const MILL_HUB = { y: -0.55, z: 0.85 };
export function millHead(): THREE.BufferGeometry {
  const g = new Geo();
  const top = -MILL.crownR * 0.55;
  g.box(-0.35, top, -0.6, 0.35, top + 0.9, 0.7, PAL.galv);
  g.cyl(0, 0, 0.18, 0.18, top - 0.2, top + 0.1, 8, 1, () => PAL.galv);
  // tail boom + vane (−z)
  g.beam(0, top + 0.45, -0.5, 0, top + 0.6, -3.2, 0.12, PAL.galv);
  g.quad([0, top - 0.2, -2.2], [0, top - 0.2, -3.6], [0, top + 1.5, -3.6], [0, top + 1.2, -2.2], PAL.red);
  g.quad([0, top - 0.2, -3.6], [0, top - 0.2, -2.2], [0, top + 1.2, -2.2], [0, top + 1.5, -3.6], PAL.red, 0.85);
  // pump rod down the tower centre
  g.beam(0, top - 0.1, 0, 0, top - 3, 0, 0.05, PAL.steelDark);
  return g.build();
}
/** The multi-blade wheel (18 blades) in its own frame: axis = +z, origin at the hub. */
export function millRotor(): THREE.BufferGeometry {
  const g = new Geo();
  const R = MILL.rotorR, r0 = 0.6, n = 18;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const w = 0.24;
    const ca = Math.cos(a), sa = Math.sin(a);
    const px = -sa, py = ca; // across the blade
    const tw = 0.12; // twist: z offset across the blade
    const p = (r: number, s: number, z: number) => [ca * r + px * s, sa * r + py * s, z];
    const A = p(r0, -w * 0.6, -tw), B = p(R, -w, -tw), C = p(R, w, tw), D = p(r0, w * 0.6, tw);
    g.quad(A, B, C, D, i % 2 ? PAL.steel : 0xe8e9ec);
    g.quad(D, C, B, A, PAL.steelDark);
  }
  // rings + hub
  for (const rr of [r0, R * 0.62, R]) {
    for (let s = 0; s < 24; s++) {
      const a0 = (s / 24) * Math.PI * 2, a1 = ((s + 1) / 24) * Math.PI * 2;
      g.beam(Math.cos(a0) * rr, Math.sin(a0) * rr, 0, Math.cos(a1) * rr, Math.sin(a1) * rr, 0, 0.06, PAL.galv);
    }
  }
  g.box(-0.2, -0.2, -0.3, 0.2, 0.2, 0.2, PAL.steelDark);
  return g.build();
}

// ─────────────────────────────── small parts ───────────────────────────────
/** Galvanised stock trough 3.2 × 0.7 × 1.1, origin on the ground. */
export function trough(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(-1.6, 0, -0.55, 1.6, 0.7, -0.45, PAL.galv);
  g.box(-1.6, 0, 0.45, 1.6, 0.7, 0.55, PAL.galv);
  g.box(-1.6, 0, -0.55, -1.5, 0.7, 0.55, PAL.galv);
  g.box(1.5, 0, -0.55, 1.6, 0.7, 0.55, PAL.galv);
  g.box(-1.5, 0, -0.45, 1.5, 0.55, 0.45, PAL.water);
  return g.build();
}
/** Yard lamp: 9 m pole, arm, shade; origin on the ground. The lamp head sits at LAMP_HEAD. */
export const LAMP_HEAD = { x: 1.25, y: 8.6 };
export function lampPost(): THREE.BufferGeometry {
  const g = new Geo();
  g.cyl(0, 0, 0.13, 0.09, 0, 9, 8, 1, () => PAL.woodDark);
  g.beam(0, 8.9, 0, 1.3, 8.9, 0, 0.08, PAL.steelDark);
  g.cone(1.3, 0, 0.45, 8.55, 8.95, 10, PAL.green);
  g.disc(1.3, 8.55, 0, 0.32, 10, 0xfff6d8, -1);
  return g.build();
}
/** Chicken coop 3 × 2 × 2.2 with a sloped roof and a ramp; origin on the ground. */
export function coop(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(-1.5, 0.5, -1, 1.5, 1.9, 1, PAL.red, 0.9);
  for (const x of [-1.4, 1.4]) for (const z of [-0.9, 0.9]) g.box(x - 0.08, 0, z - 0.08, x + 0.08, 0.5, z + 0.08, PAL.woodDark);
  g.quad([-1.7, 1.9, 1.2], [1.7, 1.9, 1.2], [1.7, 2.3, -1.2], [-1.7, 2.3, -1.2], PAL.roof);
  g.quad([1.7, 1.86, 1.2], [-1.7, 1.86, 1.2], [-1.7, 2.26, -1.2], [1.7, 2.26, -1.2], PAL.woodDark);
  g.tri(1.5, 1.9, 1, 1.5, 1.9, -1, 1.5, 2.25, -1, PAL.red, 0.85);
  g.tri(-1.5, 1.9, -1, -1.5, 1.9, 1, -1.5, 2.25, -1, PAL.red, 0.85);
  g.rectZ(-0.3, 0.6, 0.3, 1.2, 1.01, PAL.woodDark);
  g.quad([-0.3, 0.02, 2.0], [0.3, 0.02, 2.0], [0.3, 0.6, 1.0], [-0.3, 0.6, 1.0], PAL.wood);
  return g.build();
}

/** Tractor ~4.4 × 2.3 × 3 (origin on the ground, nose +z). Green / red with big rear wheels. */
export function tractor(body: number): THREE.BufferGeometry {
  const g = new Geo();
  const wheel = (x: number, z: number, r: number, w: number) => {
    // a wheel = a 12-sided cylinder along x
    const n = 12;
    for (let s = 0; s < n; s++) {
      const a0 = (s / n) * Math.PI * 2, a1 = ((s + 1) / n) * Math.PI * 2;
      const y0 = r + Math.sin(a0) * r, z0 = z + Math.cos(a0) * r, y1 = r + Math.sin(a1) * r, z1 = z + Math.cos(a1) * r;
      g.quad([x + w, y0, z0], [x + w, y1, z1], [x - w, y1, z1], [x - w, y0, z0], PAL.tyre, s % 2 ? 0.8 : 1);
      g.tri(x + w, r, z, x + w, y1, z1, x + w, y0, z0, s % 3 ? PAL.yellow : PAL.tyre);
      g.tri(x - w, r, z, x - w, y0, z0, x - w, y1, z1, s % 3 ? PAL.yellow : PAL.tyre);
    }
  };
  wheel(0.95, -1.0, 0.85, 0.28);
  wheel(-0.95, -1.0, 0.85, 0.28);
  wheel(0.8, 1.45, 0.5, 0.18);
  wheel(-0.8, 1.45, 0.5, 0.18);
  g.box(-0.55, 0.55, -0.6, 0.55, 1.45, 2.2, body); // hood / engine
  g.box(-0.6, 1.45, 1.9, 0.6, 1.55, 2.25, PAL.tyre); // grille top
  g.box(-0.75, 0.5, -1.9, 0.75, 1.0, 0.0, body, 0.85); // chassis
  g.box(-0.95, 1.0, -1.75, 0.95, 1.15, -0.25, body, 0.8); // fenders
  // cab: glass box + roof
  g.box(-0.72, 1.15, -1.7, 0.72, 2.6, -0.35, PAL.glass);
  g.box(-0.82, 2.6, -1.8, 0.82, 2.78, -0.25, body);
  for (const x of [-0.72, 0.72]) for (const z of [-1.7, -0.35]) g.box(x - 0.05, 1.15, z - 0.05, x + 0.05, 2.6, z + 0.05, PAL.tyre);
  g.cyl(0.35, 1.4, 0.06, 0.06, 1.45, 2.7, 6, 1, () => PAL.tyre); // exhaust
  g.box(-0.3, 1.0, -2.25, 0.3, 1.25, -1.9, PAL.steelDark); // hitch
  return g.build();
}

/** Combine harvester ~9 × 3.4 × 3.9 + a 7 m header (origin on the ground, header +z). */
export function combine(): THREE.BufferGeometry {
  const g = new Geo();
  const body = PAL.green;
  const wheel = (x: number, z: number, r: number, w: number) => {
    const n = 12;
    for (let s = 0; s < n; s++) {
      const a0 = (s / n) * Math.PI * 2, a1 = ((s + 1) / n) * Math.PI * 2;
      const y0 = r + Math.sin(a0) * r, z0 = z + Math.cos(a0) * r, y1 = r + Math.sin(a1) * r, z1 = z + Math.cos(a1) * r;
      g.quad([x + w, y0, z0], [x + w, y1, z1], [x - w, y1, z1], [x - w, y0, z0], PAL.tyre, s % 2 ? 0.8 : 1);
      g.tri(x + w, r, z, x + w, y1, z1, x + w, y0, z0, s % 3 ? PAL.yellow : PAL.tyre);
      g.tri(x - w, r, z, x - w, y0, z0, x - w, y1, z1, s % 3 ? PAL.yellow : PAL.tyre);
    }
  };
  wheel(1.45, 1.4, 0.85, 0.35);
  wheel(-1.45, 1.4, 0.85, 0.35);
  wheel(1.2, -2.9, 0.55, 0.22);
  wheel(-1.2, -2.9, 0.55, 0.22);
  g.box(-1.35, 0.6, -3.8, 1.35, 3.0, 2.2, body); // body
  g.box(-1.1, 3.0, -2.6, 1.1, 3.9, 0.4, PAL.yellow); // grain tank
  g.box(-0.95, 2.5, 1.0, 0.95, 3.9, 2.6, PAL.glass); // cab
  g.box(-1.05, 3.9, 0.9, 1.05, 4.05, 2.7, body);
  g.box(-3.5, 0.25, 2.6, 3.5, 1.1, 4.0, PAL.yellow); // header
  g.box(-0.6, 0.6, 2.0, 0.6, 1.4, 2.8, body, 0.85); // feeder
  // reel: a long cylinder along x + bat bars
  for (let s = 0; s < 6; s++) {
    const a = (s / 6) * Math.PI * 2;
    g.beam(-3.4, 1.5 + Math.sin(a) * 0.55, 3.7 + Math.cos(a) * 0.55, 3.4, 1.5 + Math.sin(a) * 0.55, 3.7 + Math.cos(a) * 0.55, 0.07, PAL.red);
  }
  g.beam(-3.5, 1.5, 3.7, 3.5, 1.5, 3.7, 0.12, PAL.steelDark);
  // unloading auger folded along the side
  g.beam(1.4, 3.6, -2.2, 1.6, 3.4, 1.6, 0.3, PAL.green, 0.9);
  g.box(-0.4, 3.0, -3.9, 0.4, 3.4, -3.4, PAL.steelDark);
  return g.build();
}

// ─────────────────────────────── far LODs (≤ 60 tris each) ───────────────────────────────
/** Barn LOD: walls box + gambrel roof, origin on the ground at the barn centre (long axis x). */
export function lodBarn(): THREE.BufferGeometry {
  const g = new Geo();
  const hx = BARN.L / 2, hz = BARN.W / 2;
  g.box(-hx, 0, -hz, hx, BARN.eave, hz, PAL.barn);
  // profile (z, y) from the back eave over the ridge to the front eave
  const pr = [[-hz - 0.5, BARN.eave - 0.3], [-BARN.kneeZ, BARN.kneeY], [0, BARN.H], [BARN.kneeZ, BARN.kneeY], [hz + 0.5, BARN.eave - 0.3]];
  for (let i = 0; i < 4; i++) {
    const [z0, y0] = pr[i], [z1, y1] = pr[i + 1];
    g.quad([-hx, y0, z0], [-hx, y1, z1], [hx, y1, z1], [hx, y0, z0], PAL.roof, i < 2 ? 0.9 : 1);
  }
  // gambrel gables (fan from the back eave)
  const P = [[-hz, BARN.eave], [-BARN.kneeZ, BARN.kneeY], [0, BARN.H], [BARN.kneeZ, BARN.kneeY], [hz, BARN.eave]];
  for (const sx of [-1, 1]) {
    const x = sx * hx;
    for (let i = 1; i < 4; i++) {
      const [z0, y0] = P[0], [z1, y1] = P[i], [z2, y2] = P[i + 1];
      if (sx > 0) g.tri(x, y0, z0, x, y1, z1, x, y2, z2, PAL.barn);
      else g.tri(x, y0, z0, x, y2, z2, x, y1, z1, PAL.barn);
    }
  }
  return g.build();
}
/** Silo LOD: 8-sided body + cone, origin on the ground. */
export function lodSilo(): THREE.BufferGeometry {
  const g = new Geo();
  g.cyl(0, 0, SILO.r, SILO.r, 0, SILO.seg * SILO.n, 8, 1, () => PAL.steel);
  g.cone(0, 0, SILO.r + 0.3, SILO.seg * SILO.n, SILO.seg * SILO.n + SILO.roofH, 8, 0xdfe2e6);
  return g.build();
}
/** House LOD: box + roof prism, origin on the ground. */
export function lodHouse(): THREE.BufferGeometry {
  const g = new Geo();
  const hx = HOUSE.w / 2, hz = HOUSE.d / 2, H = HOUSE.gf + HOUSE.uf;
  g.box(-hx, 0, -hz, hx, H, hz, PAL.clap);
  g.quad([-hx - 0.4, H, hz + 0.5], [hx + 0.4, H, hz + 0.5], [hx + 0.4, H + HOUSE.roofH, 0], [-hx - 0.4, H + HOUSE.roofH, 0], PAL.roof);
  g.quad([hx + 0.4, H, -hz - 0.5], [-hx - 0.4, H, -hz - 0.5], [-hx - 0.4, H + HOUSE.roofH, 0], [hx + 0.4, H + HOUSE.roofH, 0], PAL.roof, 0.9);
  g.tri(hx, H, hz, hx, H, -hz, hx, H + HOUSE.roofH, 0, PAL.clap);
  g.tri(-hx, H, -hz, -hx, H, hz, -hx, H + HOUSE.roofH, 0, PAL.clap);
  return g.build();
}
/** Shed LOD: one box. */
export function lodShed(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(-SHED.w / 2, 0, -SHED.d / 2, SHED.w / 2, SHED.h, SHED.d / 2, [PAL.shed, PAL.shed, PAL.shedRoof, PAL.shed, PAL.tyre, PAL.shed]);
  return g.build();
}

// ─────────────────────────────── bale + fence (their own InstancedMeshes) ───────────────────────────────
export const BALE = { r: 0.8, len: 1.25 };
/** Round hay bale: axis along x, centre origin; spiral-ish end faces. */
export function bale(): THREE.BufferGeometry {
  const g = new Geo();
  const r = BALE.r, hl = BALE.len / 2, n = 14;
  for (let s = 0; s < n; s++) {
    const a0 = (s / n) * Math.PI * 2, a1 = ((s + 1) / n) * Math.PI * 2;
    const y0 = Math.sin(a0) * r, z0 = Math.cos(a0) * r, y1 = Math.sin(a1) * r, z1 = Math.cos(a1) * r;
    g.quad([hl, y0, z0], [hl, y1, z1], [-hl, y1, z1], [-hl, y0, z0], PAL.hay, s % 2 ? 0.92 : 1);
    g.tri(hl, 0, 0, hl, y1, z1, hl, y0, z0, PAL.hay, 0.86 + 0.1 * ((s * 7) % 3) / 2);
    g.tri(-hl, 0, 0, -hl, y0, z0, -hl, y1, z1, PAL.hay, 0.86 + 0.1 * ((s * 5) % 3) / 2);
  }
  // net wrap bands
  for (const x of [-hl * 0.55, hl * 0.55]) {
    for (let s = 0; s < n; s++) {
      const a0 = (s / n) * Math.PI * 2, a1 = ((s + 1) / n) * Math.PI * 2;
      const rr = r + 0.012;
      g.quad([x + 0.06, Math.sin(a0) * rr, Math.cos(a0) * rr], [x + 0.06, Math.sin(a1) * rr, Math.cos(a1) * rr], [x - 0.06, Math.sin(a1) * rr, Math.cos(a1) * rr], [x - 0.06, Math.sin(a0) * rr, Math.cos(a0) * rr], 0xd9d3c2);
    }
  }
  return g.build();
}
/** Fence panel 4 m long (x from 0 to 1 after scale: modelled 4 m), 2 posts + 3 rails; origin at the first post foot. */
export const FENCE_SPAN = 4;
export function fencePanel(): THREE.BufferGeometry {
  const g = new Geo();
  const L = FENCE_SPAN;
  g.box(-0.07, 0, -0.07, 0.07, 1.35, 0.07, PAL.woodDark);
  for (const y of [0.42, 0.8, 1.18]) g.box(0, y - 0.06, -0.025, L, y + 0.06, 0.025, PAL.white, 0.95);
  return g.build();
}
