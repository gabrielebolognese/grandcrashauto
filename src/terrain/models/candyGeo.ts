import * as THREE from 'three';

/**
 * B18 · candy geometry LEAF (three only): the builders in ./builders (lollipop, gumdrop, cupcakeHouse, candyCane,
 * gumballGlobe) and the live module src/features/biome-candy (rolling lollipop discs, the Gumball Globe) share these.
 * Everything is flat-shaded non-indexed triangles with LINEAR vertex colours (`position`, `normal`, `color`).
 */

const _c = new THREE.Color();
const _d = new THREE.Vector3();
const _u = new THREE.Vector3();
const _w = new THREE.Vector3();

/** Triangle accumulator (linear colours). */
export class Acc {
  pos: number[] = [];
  col: number[] = [];
  /** Night glow 0..1 of the next triangles (the `glow` scatter material reads `aGlow`). */
  g = 0;
  private glw: number[] = [];
  private anyGlow = false;

  /** One triangle a b c (counter-clockwise seen from outside) with one colour (linear r g b). */
  tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, r: number, g: number, b: number): void {
    this.pos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    this.col.push(r, g, b, r, g, b, r, g, b);
    this.glw.push(this.g, this.g, this.g);
    if (this.g > 0) this.anyGlow = true;
  }

  quad(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3, k: THREE.Color): void {
    this.tri(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z, k.r, k.g, k.b);
    this.tri(a.x, a.y, a.z, c.x, c.y, c.z, d.x, d.y, d.z, k.r, k.g, k.b);
  }

  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    if (this.anyGlow) g.setAttribute('aGlow', new THREE.Float32BufferAttribute(this.glw, 1));
    g.computeVertexNormals();
    return g;
  }
}

/** sRGB hex → linear Color (into out). */
export function lin(hex: number, out: THREE.Color = new THREE.Color()): THREE.Color {
  return out.setHex(hex);
}

/**
 * A lollipop disc: a round candy of radius R and thickness T in the XY plane (faces ±Z) centred on c, its faces
 * swirled with `arms` spiral stripes (colours a / b, sRGB) and a rounded rim (stripe colour b).
 */
export function swirlDisc(acc: Acc, cx: number, cy: number, cz: number, R: number, T: number, seg: number, rings: number, a: number, b: number, arms = 3): void {
  const ka = lin(a, new THREE.Color());
  const kb = lin(b, new THREE.Color());
  const h = T / 2;
  for (const side of [1, -1]) {
    for (let r = 0; r < rings; r++) {
      const r0 = (r / rings) * R;
      const r1 = ((r + 1) / rings) * R;
      for (let s = 0; s < seg; s++) {
        const t0 = (s / seg) * Math.PI * 2;
        const t1 = ((s + 1) / seg) * Math.PI * 2;
        // spiral stripe at the quad's centre: arms × angle + radius twist
        const tm = (t0 + t1) / 2;
        const rm = (r0 + r1) / 2;
        const ph = (tm / (Math.PI * 2)) * arms + (rm / R) * 1.6 * (side > 0 ? 1 : -1);
        const k = ph - Math.floor(ph) < 0.5 ? ka : kb;
        // the faces bulge a touch toward the centre (a candy, not a coin)
        const z0 = cz + side * (h + 0.06 * T * (1 - (r0 / R) * (r0 / R)));
        const z1 = cz + side * (h + 0.06 * T * (1 - (r1 / R) * (r1 / R)));
        const ax = cx + Math.cos(t0) * r0, ay = cy + Math.sin(t0) * r0;
        const bx = cx + Math.cos(t1) * r0, by = cy + Math.sin(t1) * r0;
        const qx = cx + Math.cos(t1) * r1, qy = cy + Math.sin(t1) * r1;
        const dx = cx + Math.cos(t0) * r1, dy = cy + Math.sin(t0) * r1;
        if (side > 0) {
          if (r > 0) acc.tri(ax, ay, z0, dx, dy, z1, bx, by, z0, k.r, k.g, k.b);
          acc.tri(bx, by, z0, dx, dy, z1, qx, qy, z1, k.r, k.g, k.b);
        } else {
          if (r > 0) acc.tri(ax, ay, z0, bx, by, z0, dx, dy, z1, k.r, k.g, k.b);
          acc.tri(bx, by, z0, qx, qy, z1, dx, dy, z1, k.r, k.g, k.b);
        }
      }
    }
  }
  // rim: a rounded band (3 strips)
  const steps = 3;
  for (let s = 0; s < seg; s++) {
    const t0 = (s / seg) * Math.PI * 2;
    const t1 = ((s + 1) / seg) * Math.PI * 2;
    for (let q = 0; q < steps; q++) {
      const p0 = -Math.PI / 2 + (q / steps) * Math.PI;
      const p1 = -Math.PI / 2 + ((q + 1) / steps) * Math.PI;
      const rr0 = R + Math.cos(p0) * h * 0.7;
      const rr1 = R + Math.cos(p1) * h * 0.7;
      const z0 = cz + Math.sin(p0) * h;
      const z1 = cz + Math.sin(p1) * h;
      const k = (s + q) % 2 === 0 ? kb : ka;
      acc.tri(cx + Math.cos(t0) * rr0, cy + Math.sin(t0) * rr0, z0, cx + Math.cos(t1) * rr0, cy + Math.sin(t1) * rr0, z0, cx + Math.cos(t1) * rr1, cy + Math.sin(t1) * rr1, z1, k.r, k.g, k.b);
      acc.tri(cx + Math.cos(t0) * rr0, cy + Math.sin(t0) * rr0, z0, cx + Math.cos(t1) * rr1, cy + Math.sin(t1) * rr1, z1, cx + Math.cos(t0) * rr1, cy + Math.sin(t0) * rr1, z1, k.r, k.g, k.b);
    }
  }
}

/**
 * A tube p0 → p1 (radii r0 → r1, `sides` sides); colour per face from `color(i / sides, segT)` (linear) or one colour.
 * `capTop` closes the far end with a fan (flat).
 */
export function tube(acc: Acc, p0: THREE.Vector3, r0: number, p1: THREE.Vector3, r1: number, sides: number, color: THREE.Color | ((u: number) => THREE.Color), capTop = false): void {
  _d.subVectors(p1, p0);
  if (_d.lengthSq() < 1e-9) return;
  _d.normalize();
  _u.set(0, 1, 0);
  if (Math.abs(_d.y) > 0.9) _u.set(1, 0, 0);
  _u.cross(_d).normalize();
  _w.crossVectors(_d, _u).normalize();
  const ux = _u.x, uy = _u.y, uz = _u.z, wx = _w.x, wy = _w.y, wz = _w.z;
  for (let i = 0; i < sides; i++) {
    const a0 = (i / sides) * Math.PI * 2;
    const a1 = ((i + 1) / sides) * Math.PI * 2;
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    const k = typeof color === 'function' ? color((i + 0.5) / sides) : color;
    const ax = p0.x + (ux * c0 + wx * s0) * r0, ay = p0.y + (uy * c0 + wy * s0) * r0, az = p0.z + (uz * c0 + wz * s0) * r0;
    const bx = p0.x + (ux * c1 + wx * s1) * r0, by = p0.y + (uy * c1 + wy * s1) * r0, bz = p0.z + (uz * c1 + wz * s1) * r0;
    const cx = p1.x + (ux * c1 + wx * s1) * r1, cy = p1.y + (uy * c1 + wy * s1) * r1, cz = p1.z + (uz * c1 + wz * s1) * r1;
    const dx = p1.x + (ux * c0 + wx * s0) * r1, dy = p1.y + (uy * c0 + wy * s0) * r1, dz = p1.z + (uz * c0 + wz * s0) * r1;
    acc.tri(ax, ay, az, bx, by, bz, cx, cy, cz, k.r, k.g, k.b);
    acc.tri(ax, ay, az, cx, cy, cz, dx, dy, dz, k.r, k.g, k.b);
    if (capTop && r1 > 0) acc.tri(p1.x, p1.y, p1.z, dx, dy, dz, cx, cy, cz, k.r, k.g, k.b);
  }
}

/**
 * A lathe around +Y: profile pairs [r, y, …] (bottom → top), `seg` sides; `colorAt(y01, angle01)` gives each face a
 * linear colour; `flute` = radius ripple (cupcake wrappers: amplitude, count).
 */
export function lathe(acc: Acc, prof: number[], seg: number, colorAt: (y01: number, a01: number) => THREE.Color, ox = 0, oy = 0, oz = 0, flute = 0, fluteN = 0): void {
  const n = prof.length / 2;
  const y0 = prof[1];
  const yN = prof[prof.length - 1];
  const span = Math.max(1e-6, yN - y0);
  const rad = (i: number, a: number) => prof[i * 2] * (1 + (flute > 0 ? flute * Math.cos(a * fluteN) : 0));
  for (let i = 0; i + 1 < n; i++) {
    const ya = prof[i * 2 + 1];
    const yb = prof[i * 2 + 3];
    for (let s = 0; s < seg; s++) {
      const a0 = (s / seg) * Math.PI * 2;
      const a1 = ((s + 1) / seg) * Math.PI * 2;
      const k = colorAt(((ya + yb) / 2 - y0) / span, (s + 0.5) / seg);
      const ra0 = rad(i, a0), ra1 = rad(i, a1), rb0 = rad(i + 1, a0), rb1 = rad(i + 1, a1);
      const ax = ox + Math.cos(a0) * ra0, az = oz + Math.sin(a0) * ra0;
      const bx = ox + Math.cos(a1) * ra1, bz = oz + Math.sin(a1) * ra1;
      const cx = ox + Math.cos(a1) * rb1, cz = oz + Math.sin(a1) * rb1;
      const dx = ox + Math.cos(a0) * rb0, dz = oz + Math.sin(a0) * rb0;
      // winding: outward normals for a profile going up
      if (ra0 > 1e-6 || ra1 > 1e-6) acc.tri(ax, oy + ya, az, cx, oy + yb, cz, bx, oy + ya, bz, k.r, k.g, k.b);
      if (rb0 > 1e-6 || rb1 > 1e-6) acc.tri(ax, oy + ya, az, dx, oy + yb, dz, cx, oy + yb, cz, k.r, k.g, k.b);
    }
  }
}

/** A low-poly ball (icosahedron, detail 0/1) at c, radius r, one linear colour. */
export function ball(acc: Acc, cx: number, cy: number, cz: number, r: number, k: THREE.Color, detail = 0): void {
  const g = new THREE.IcosahedronGeometry(r, detail);
  const p = g.getAttribute('position');
  const idx = g.index;
  const n = idx ? idx.count : p.count;
  for (let t = 0; t < n; t += 3) {
    const a = idx ? idx.getX(t) : t;
    const b = idx ? idx.getX(t + 1) : t + 1;
    const c = idx ? idx.getX(t + 2) : t + 2;
    acc.tri(cx + p.getX(a), cy + p.getY(a), cz + p.getZ(a), cx + p.getX(b), cy + p.getY(b), cz + p.getZ(b), cx + p.getX(c), cy + p.getY(c), cz + p.getZ(c), k.r, k.g, k.b);
  }
  g.dispose();
}

/** A box (centre c, size w h d, yaw about Y) in one linear colour. */
export function box(acc: Acc, cx: number, cy: number, cz: number, w: number, h: number, d: number, k: THREE.Color, yaw = 0): void {
  const g = new THREE.BoxGeometry(w, h, d);
  if (yaw) g.rotateY(yaw);
  const p = g.getAttribute('position');
  const idx = g.index!;
  for (let t = 0; t < idx.count; t += 3) {
    const a = idx.getX(t), b = idx.getX(t + 1), c = idx.getX(t + 2);
    acc.tri(cx + p.getX(a), cy + p.getY(a), cz + p.getZ(a), cx + p.getX(b), cy + p.getY(b), cz + p.getZ(b), cx + p.getX(c), cy + p.getY(c), cz + p.getZ(c), k.r, k.g, k.b);
  }
  g.dispose();
}

/** Candy-cane stripes: a helical red / white pattern along a tube (u = around 0..1, s = along 0..1, turns). */
export function caneStripe(u: number, s: number, turns: number, a: THREE.Color, b: THREE.Color): THREE.Color {
  const ph = u + s * turns;
  return ph - Math.floor(ph) < 0.5 ? a : b;
}

/** Lollipop dimensions at scale 1 (m): stick height / radius, disc radius / thickness (live discs use them). */
export const LOLLY = { stickH: 6.2, stickR: 0.16, discR: 2.6, discT: 0.7, discY: 6.6 } as const;

/** The detached lollipop disc alone (centred on the origin, faces ±Z): the live module's rolling wheels. */
export function lollipopDiscGeometry(a: number, b: number, seg = 28, rings = 6): THREE.BufferGeometry {
  const acc = new Acc();
  swirlDisc(acc, 0, 0, 0, LOLLY.discR, LOLLY.discT, seg, rings, a, b, 3);
  return acc.geometry();
}

/** A linear colour scratch (reused). */
export function scratchColor(hex: number): THREE.Color {
  return _c.setHex(hex);
}
