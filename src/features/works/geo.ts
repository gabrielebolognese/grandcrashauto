import * as THREE from 'three';

/**
 * T5-N06 · unit geometries of the viaduct works (position + colour, non-indexed, flat shaded: no normals). Every one is
 * drawn instanced: a precast box girder (unit length along z, scaled per span), a pier column (unit height), a
 * hammerhead cap, a rebar cage, a plastic water barrier, a plain block (gantries, cranes, the Launcher's legs and
 * trolleys, trucks, floodlights) and the Launcher's steel truss (one merged mesh per site).
 */

export class GeoB {
  pos: number[] = [];
  col: number[] = [];
  tri(a: number[], b: number[], c: number[], k: readonly number[]): void {
    this.pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    for (let i = 0; i < 3; i++) this.col.push(k[0], k[1], k[2]);
  }
  quad(a: number[], b: number[], c: number[], d: number[], k: readonly number[]): void {
    this.tri(a, b, c, k);
    this.tri(a, c, d, k);
  }
  /** Axis-aligned box (centre, half extents) rotated by yaw about Y then pitch (x) — enough for trusses. */
  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, k: readonly number[], kTop?: readonly number[], rotX = 0): void {
    const c = Math.cos(rotX), s = Math.sin(rotX);
    const P = (x: number, y: number, z: number): number[] => [cx + x, cy + y * c - z * s, cz + y * s + z * c];
    const v = [P(-hx, -hy, -hz), P(hx, -hy, -hz), P(hx, hy, -hz), P(-hx, hy, -hz), P(-hx, -hy, hz), P(hx, -hy, hz), P(hx, hy, hz), P(-hx, hy, hz)];
    const t = kTop ?? k;
    this.quad(v[3], v[2], v[6], v[7], t); // top
    this.quad(v[0], v[4], v[5], v[1], k); // bottom
    this.quad(v[4], v[7], v[6], v[5], k); // +z
    this.quad(v[0], v[1], v[2], v[3], k); // −z
    this.quad(v[1], v[5], v[6], v[2], k); // +x
    this.quad(v[0], v[3], v[7], v[4], k); // −x
  }
  /** A bar from a to b with a square section of half width w. */
  bar(a: number[], b: number[], w: number, k: readonly number[]): void {
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    const f = [dx / L, dy / L, dz / L];
    // any perpendicular pair
    const up = Math.abs(f[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    let u = [f[1] * up[2] - f[2] * up[1], f[2] * up[0] - f[0] * up[2], f[0] * up[1] - f[1] * up[0]];
    const ul = Math.sqrt(u[0] * u[0] + u[1] * u[1] + u[2] * u[2]) || 1;
    u = [(u[0] / ul) * w, (u[1] / ul) * w, (u[2] / ul) * w];
    const v = [(f[1] * u[2] - f[2] * u[1]), (f[2] * u[0] - f[0] * u[2]), (f[0] * u[1] - f[1] * u[0])];
    const P = (p: number[], su: number, sv: number) => [p[0] + u[0] * su + v[0] * sv, p[1] + u[1] * su + v[1] * sv, p[2] + u[2] * su + v[2] * sv];
    const A = [P(a, -1, -1), P(a, 1, -1), P(a, 1, 1), P(a, -1, 1)];
    const B = [P(b, -1, -1), P(b, 1, -1), P(b, 1, 1), P(b, -1, 1)];
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      this.quad(A[i], A[j], B[j], B[i], k);
    }
  }
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this.pos), 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(this.col), 3));
    g.computeBoundingSphere();
    return g;
  }
}

// palette (linear-ish vertex colours)
export const C = {
  concrete: [0.74, 0.72, 0.68] as const,
  concreteNew: [0.84, 0.82, 0.77] as const,
  soffit: [0.5, 0.49, 0.48] as const,
  asphalt: [0.12, 0.125, 0.14] as const,
  line: [0.92, 0.92, 0.88] as const,
  yellowLine: [0.95, 0.72, 0.12] as const,
  rebar: [0.5, 0.26, 0.14] as const,
  steel: [0.96, 0.62, 0.1] as const,
  steelDark: [0.55, 0.36, 0.08] as const,
  red: [0.86, 0.12, 0.08] as const,
  white: [0.95, 0.95, 0.95] as const,
  dark: [0.08, 0.08, 0.09] as const,
};

export const SPAN = { width: 13, thick: 2.6, parapet: 1.1 };

/** Precast box girder: frame centred (deck top at +thick/2), unit length on z (−0.5 … 0.5), width 13 m. */
export function spanGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  const hw = SPAN.width / 2, ht = SPAN.thick / 2;
  const z0 = -0.5, z1 = 0.5;
  const yT = ht, yW = ht - 0.45, yB = -ht;
  const bw = 3.1; // box bottom half width
  const ww = 4.0; // web top half width (under the wings)
  // deck top (asphalt) + lines
  b.quad([-hw, yT, z0], [-hw, yT, z1], [hw, yT, z1], [hw, yT, z0], C.asphalt);
  for (const lx of [-5.2, 5.2]) b.quad([lx - 0.11, yT + 0.015, z0], [lx - 0.11, yT + 0.015, z1], [lx + 0.11, yT + 0.015, z1], [lx + 0.11, yT + 0.015, z0], C.line);
  b.quad([-0.09, yT + 0.015, z0], [-0.09, yT + 0.015, z1], [0.09, yT + 0.015, z1], [0.09, yT + 0.015, z0], C.yellowLine);
  // wing edges
  for (const sd of [-1, 1]) {
    const x = sd * hw;
    b.quad([x, yW, z0], [x, yT, z0], [x, yT, z1], [x, yW, z1], C.concreteNew);
    // wing underside → web
    b.quad([x, yW, z0], [x, yW, z1], [sd * ww, yW - 0.25, z1], [sd * ww, yW - 0.25, z0], C.soffit);
    // sloped web
    b.quad([sd * ww, yW - 0.25, z0], [sd * ww, yW - 0.25, z1], [sd * bw, yB, z1], [sd * bw, yB, z0], C.concrete);
    // parapet
    const px = sd * (hw - 0.28);
    b.box(px, yT + SPAN.parapet / 2, 0, 0.26, SPAN.parapet / 2, 0.5, C.concreteNew, C.concrete);
  }
  // bottom
  b.quad([-bw, yB, z0], [bw, yB, z0], [bw, yB, z1], [-bw, yB, z1], C.soffit);
  // end faces (the cross-section; hidden between neighbours, the cut face at a mid-air end)
  for (const z of [z0, z1]) {
    const sec = [[-hw, yT], [hw, yT], [hw, yW], [ww, yW - 0.25], [bw, yB], [-bw, yB], [-ww, yW - 0.25], [-hw, yW]];
    for (let i = 1; i < sec.length - 1; i++) b.tri([sec[0][0], sec[0][1], z], [sec[i][0], sec[i][1], z], [sec[i + 1][0], sec[i + 1][1], z], C.concrete);
  }
  return b.geometry();
}

/** Pier column: unit height (y −0.5 … 0.5), chamfered 4.4 × 2.6 m section, a slight ribbed band look by colour. */
export function pierGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  const hx = 2.2, hz = 1.3, ch = 0.45;
  const sec = [[-hx + ch, -hz], [hx - ch, -hz], [hx, -hz + ch], [hx, hz - ch], [hx - ch, hz], [-hx + ch, hz], [-hx, hz - ch], [-hx, -hz + ch]];
  for (let i = 0; i < sec.length; i++) {
    const a = sec[i], c = sec[(i + 1) % sec.length];
    const k = i % 2 ? C.concrete : C.concreteNew;
    b.quad([a[0], -0.5, a[1]], [a[0], 0.5, a[1]], [c[0], 0.5, c[1]], [c[0], -0.5, c[1]], k);
  }
  return b.geometry();
}

/** Hammerhead pier cap: frame centred, half extents (6.9, 1.5, 1.7): 13.8 m on top, 4.4 m at the column. */
export const CAP = { hx: 6.9, hy: 1.5, hz: 1.7 };
export function capGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  const { hx, hy, hz } = CAP;
  const bx = 2.3;
  for (const z of [-hz, hz]) b.quad([-bx, -hy, z], [bx, -hy, z], [hx, hy * 0.2, z], [-hx, hy * 0.2, z], C.concrete);
  for (const z of [-hz, hz]) b.quad([-hx, hy * 0.2, z], [hx, hy * 0.2, z], [hx, hy, z], [-hx, hy, z], C.concreteNew);
  b.quad([-hx, hy, -hz], [-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], C.concreteNew);
  b.quad([-bx, -hy, -hz], [-bx, -hy, hz], [bx, -hy, hz], [bx, -hy, -hz], C.soffit);
  for (const sd of [-1, 1]) {
    b.quad([sd * bx, -hy, -hz], [sd * bx, -hy, hz], [sd * hx, hy * 0.2, hz], [sd * hx, hy * 0.2, -hz], C.soffit);
    b.quad([sd * hx, hy * 0.2, -hz], [sd * hx, hy * 0.2, hz], [sd * hx, hy, hz], [sd * hx, hy, -hz], C.concrete);
  }
  // bearing pads
  for (const x of [-3.2, 3.2]) b.box(x, hy + 0.12, 0, 0.6, 0.12, 0.6, C.dark);
  return b.geometry();
}

/** Rebar cage: 9 m of starter bars on a 4 × 2.4 m footprint (base at y 0), three hoops. */
export function rebarGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  const H = 9;
  for (let i = 0; i < 5; i++)
    for (const z of [-1.1, 1.1]) {
      const x = -1.9 + i * 0.95;
      b.bar([x, 0, z], [x + (i - 2) * 0.03, H, z * 1.02], 0.045, C.rebar);
    }
  for (const x of [-1.9, 1.9]) b.bar([x, 0, 0], [x, H, 0], 0.045, C.rebar);
  for (const y of [2.5, 5.5, 8.3]) {
    b.bar([-1.95, y, -1.15], [1.95, y, -1.15], 0.035, C.rebar);
    b.bar([-1.95, y, 1.15], [1.95, y, 1.15], 0.035, C.rebar);
    b.bar([-1.95, y, -1.15], [-1.95, y, 1.15], 0.035, C.rebar);
    b.bar([1.95, y, -1.15], [1.95, y, 1.15], 0.035, C.rebar);
  }
  // formwork footing
  b.box(0, 0.35, 0, 2.8, 0.35, 1.9, C.concreteNew);
  return b.geometry();
}

/** Plastic water-filled barrier (2 m long, base at y 0), white with a red band (instance colour tints it). */
export function barrierGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  b.box(0, 0.35, 0, 0.32, 0.35, 0.98, C.white);
  b.box(0, 0.83, 0, 0.2, 0.13, 0.98, C.red);
  return b.geometry();
}

/** Plain unit block (−0.5 … 0.5): instance colour + scale. Darker underside. */
export function blockGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  b.box(0, 0, 0, 0.5, 0.5, 0.5, [1, 1, 1], [1, 1, 1]);
  // shade the bottom face a little
  const col = b.col;
  for (let v = 6; v < 12; v++) for (let c = 0; c < 3; c++) col[v * 3 + c] = 0.62;
  return b.geometry();
}

/** The Launcher's twin steel trusses: 120 m long (z −60 … 60), main girders at x ±LAUNCHER.gx, bottom chord at y 0. */
export const LAUNCHER = { len: 120, gx: 8.2, h: 6.5, chord: 0.45 };
export function trussGeometry(len = LAUNCHER.len, nose = true): THREE.BufferGeometry {
  const b = new GeoB();
  const { gx, h, chord } = LAUNCHER;
  const z0 = -len / 2;
  const panel = 5;
  const n = Math.round(len / panel);
  for (const sx of [-gx, gx]) {
    // chords
    b.box(sx, chord, 0, chord, chord, len / 2, C.steel, C.steel);
    b.box(sx, h, 0, chord, chord * 0.8, len / 2, C.steel, C.steelDark);
    for (let i = 0; i <= n; i++) {
      const z = z0 + i * panel;
      b.bar([sx, chord, z], [sx, h, z], 0.16, C.steel);
      if (i < n) b.bar([sx, chord, z + (i % 2 ? panel : 0)], [sx, h, z + (i % 2 ? 0 : panel)], 0.14, C.steelDark);
    }
    // rail on top (the trolleys run on it)
    b.box(sx, h + chord * 0.8 + 0.15, 0, 0.18, 0.15, len / 2, C.dark);
  }
  // cross frames every 4 panels
  for (let i = 0; i <= n; i += 4) {
    const z = z0 + i * panel;
    b.bar([-gx, h, z], [gx, h, z], 0.18, C.steelDark);
    b.bar([-gx, chord, z], [gx, h, z], 0.12, C.steelDark);
  }
  // nose (launching beak) taper at the front
  if (nose) b.bar([-gx, h, len / 2], [-gx * 0.6, chord + 1.5, len / 2 + 8], 0.3, C.steel);
  if (nose) b.bar([gx, h, len / 2], [gx * 0.6, chord + 1.5, len / 2 + 8], 0.3, C.steel);
  if (nose) b.bar([-gx * 0.6, chord + 1.5, len / 2 + 8], [gx * 0.6, chord + 1.5, len / 2 + 8], 0.3, C.steel);
  // walkway along the right girder
  b.box(gx + 1.3, h + 0.1, 0, 0.9, 0.06, len / 2, C.dark);
  return b.geometry();
}
