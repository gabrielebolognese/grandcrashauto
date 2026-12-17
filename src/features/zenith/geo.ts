import * as THREE from 'three';
import {
  ATRIUM_MOD, ATRIUM_Y0, ATRIUM_Y1, CAFE, CROWN, GLASS, H_ROOF, H_TOTAL, LIFT, LOBE_A, MOD_H, NEEDLE, N_BODY, RAMP,
  SECTION_H, modOf, sectionOf, tipR, wallR,
} from './gen';

/**
 * T5-N12 · Zenith geometry (tower-local metres, y from the plaza top). One non-indexed geometry for the whole tower
 * (position, normal, color, aFac = (perimeter m, kind, module, 0)), the atrium glass, the crown extras, the plaza,
 * the far silhouette (vertex colours, for ctx.lod) and the lift cab.
 */

const OUT_N = 120;

class Geo {
  readonly p: number[] = [];
  readonly n: number[] = [];
  readonly c: number[] = [];
  readonly f: number[] = [];
  mod = 0;
  kind = 0;
  r = 1;
  g = 1;
  b = 1;

  set(mod: number, kind: number, col: number): this {
    this.mod = mod;
    this.kind = kind;
    this.r = ((col >> 16) & 255) / 255;
    this.g = ((col >> 8) & 255) / 255;
    this.b = (col & 255) / 255;
    return this;
  }

  private v(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number): void {
    this.p.push(x, y, z);
    this.n.push(nx, ny, nz);
    this.c.push(this.r, this.g, this.b);
    this.f.push(u, this.kind, this.mod, 0);
  }

  /** Planar polygon (convex or star-shaped about its first point… use for quads / tris); outward from hint. */
  quad(q: number[], u: number[], hx: number, hy: number, hz: number): void {
    // q = 4 points (x,y,z) × 4, u = 4 perimeter values
    const ax = q[3] - q[0], ay = q[4] - q[1], az = q[5] - q[2];
    const bx = q[9] - q[0], by = q[10] - q[1], bz = q[11] - q[2];
    let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= l;
    ny /= l;
    nz /= l;
    const cx = (q[0] + q[6]) / 2 - hx, cy = (q[1] + q[7]) / 2 - hy, cz = (q[2] + q[8]) / 2 - hz;
    const flip = nx * cx + ny * cy + nz * cz < 0;
    if (flip) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }
    const order = flip ? [0, 3, 2, 0, 2, 1] : [0, 1, 2, 0, 2, 3];
    for (const i of order) this.v(q[i * 3], q[i * 3 + 1], q[i * 3 + 2], nx, ny, nz, u[i]);
  }

  tri(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, up: boolean): void {
    const ny = up ? 1 : -1;
    // horizontal tri: orient so the normal is ±y
    const cr = (x1 - x0) * (z2 - z0) - (z1 - z0) * (x2 - x0); // y of (b − a) × (c − a) is −cr
    const pos = -cr > 0;
    if (pos === up) {
      this.v(x0, y0, z0, 0, ny, 0, 0);
      this.v(x1, y1, z1, 0, ny, 0, 0);
      this.v(x2, y2, z2, 0, ny, 0, 0);
    } else {
      this.v(x0, y0, z0, 0, ny, 0, 0);
      this.v(x2, y2, z2, 0, ny, 0, 0);
      this.v(x1, y1, z1, 0, ny, 0, 0);
    }
  }

  /** Closed outline (x,z pairs) walls from y0 to y1, outward from (hx, hz); u = cumulative perimeter. */
  walls(o: number[], y0: number, y1: number, hx: number, hz: number): void {
    const n = o.length / 2;
    let u = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const x0 = o[i * 2], z0 = o[i * 2 + 1], x1 = o[j * 2], z1 = o[j * 2 + 1];
      const d = Math.sqrt((x1 - x0) ** 2 + (z1 - z0) ** 2);
      this.quad([x0, y0, z0, x1, y0, z1, x1, y1, z1, x0, y1, z0], [u, u + d, u + d, u], hx, (y0 + y1) / 2, hz);
      u += d;
    }
  }

  /** Star-shaped outline cap (fan from cx, cz). */
  cap(o: number[], y: number, cx: number, cz: number, up: boolean): void {
    const n = o.length / 2;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      this.tri(cx, y, cz, o[i * 2], y, o[i * 2 + 1], o[j * 2], y, o[j * 2 + 1], up);
    }
  }

  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, yaw = 0, bottom = true): void {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const P = (x: number, y: number, z: number): number[] => [cx + x * c + z * s, cy + y, cz - x * s + z * c];
    const corners = [P(-hx, -hy, -hz), P(hx, -hy, -hz), P(hx, -hy, hz), P(-hx, -hy, hz), P(-hx, hy, -hz), P(hx, hy, -hz), P(hx, hy, hz), P(-hx, hy, hz)];
    const F = (a: number, b: number, cc: number, d: number) => this.quad([...corners[a], ...corners[b], ...corners[cc], ...corners[d]], [0, 0, 0, 0], cx, cy, cz);
    F(0, 1, 5, 4);
    F(1, 2, 6, 5);
    F(2, 3, 7, 6);
    F(3, 0, 4, 7);
    F(4, 5, 6, 7);
    if (bottom) F(0, 1, 2, 3);
  }

  cyl(cx: number, cz: number, r0: number, r1: number, y0: number, y1: number, seg: number, caps = true): void {
    const o0: number[] = [], o1: number[] = [];
    for (let i = 0; i < seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      o0.push(cx + Math.cos(a) * r0, cz + Math.sin(a) * r0);
      o1.push(cx + Math.cos(a) * r1, cz + Math.sin(a) * r1);
    }
    let u = 0;
    for (let i = 0; i < seg; i++) {
      const j = (i + 1) % seg;
      const d = Math.sqrt((o0[j * 2] - o0[i * 2]) ** 2 + (o0[j * 2 + 1] - o0[i * 2 + 1]) ** 2);
      this.quad([o0[i * 2], y0, o0[i * 2 + 1], o0[j * 2], y0, o0[j * 2 + 1], o1[j * 2], y1, o1[j * 2 + 1], o1[i * 2], y1, o1[i * 2 + 1]], [u, u + d, u + d, u], cx, (y0 + y1) / 2, cz);
      u += d;
    }
    if (caps) {
      this.cap(o1, y1, cx, cz, true);
      this.cap(o0, y0, cx, cz, false);
    }
  }

  /** Box split at module boundaries (a vertical member running through several modules). */
  column(cx: number, cz: number, hx: number, hz: number, y0: number, y1: number): void {
    const keep = this.mod;
    for (let k = modOf(y0 + 0.01); k <= modOf(y1 - 0.01); k++) {
      const a = Math.max(y0, k * MOD_H), b = Math.min(y1, (k + 1) * MOD_H);
      if (b - a < 0.01) continue;
      this.mod = k;
      this.box(cx, (a + b) / 2, cz, hx, (b - a) / 2, hz);
    }
    this.mod = keep;
  }

  build(withFac = true): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    if (withFac) g.setAttribute('aFac', new THREE.Float32BufferAttribute(this.f, 4));
    g.computeBoundingSphere();
    return g;
  }
}

/** Union outline of section s (tower-local x,z pairs, OUT_N samples by angle). */
export function sectionOutline(s: number, n = OUT_N): number[] {
  const h = (s + 0.5) * SECTION_H;
  const o: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const r = wallR(a, h);
    o.push(Math.cos(a) * r, Math.sin(a) * r);
  }
  return o;
}

const C_GLASS = 0xffffff;
const C_CONC = 0xd9d2c5;
const C_STEEL = 0xc9ced8;
const C_DECK = 0x9a958c;
const C_DARK = 0x3a3f4a;

/** The tower body: 20 modules + the needle + the crown deck, ramp, glass-floor frame, mast, café deck. */
export function towerGeometry(): THREE.BufferGeometry {
  const G = new Geo();
  for (let s = 0; s < 8; s++) {
    const o = sectionOutline(s);
    const ys0 = s * SECTION_H, ys1 = (s + 1) * SECTION_H;
    for (let k = modOf(ys0 + 0.01); k <= modOf(ys1 - 0.01); k++) {
      const a = Math.max(ys0, k * MOD_H), b = Math.min(ys1, (k + 1) * MOD_H);
      if (b - a < 0.01) continue;
      if (k === ATRIUM_MOD) {
        // the damper atrium: slab bottom and top, glass drawn by its own mesh
        G.set(k, 1, C_CONC);
        if (a <= ATRIUM_Y0 + 0.01) {
          G.walls(o, a, a + 2.2, 0, 0);
          G.cap(o, a + 2.2, 0, 0, true);
        }
        if (b >= ATRIUM_Y1 - 0.01) {
          G.walls(o, b - 2.4, b, 0, 0);
          G.cap(o, b - 2.4, 0, 0, false);
        }
        // mullion fins every 10 samples
        G.set(k, 5, C_DARK);
        for (let i = 0; i < o.length / 2; i += 6) G.box(o[i * 2] * 1.0, (a + b) / 2, o[i * 2 + 1] * 1.0, 0.35, (b - a) / 2, 0.35, Math.atan2(o[i * 2 + 1], o[i * 2]));
        continue;
      }
      G.set(k, 0, C_GLASS);
      G.walls(o, a, b, 0, 0);
    }
    // setback ledge cap (the roof is the crown deck)
    if (s < 7) {
      G.set(modOf(ys1 - 0.01), 1, C_CONC);
      G.cap(o, ys1, 0, 0, true);
    }
  }
  // aviation lights on the lobe tips at every ledge (blink with the beacon)
  for (let s = 0; s < 7; s++) {
    const y = (s + 1) * SECTION_H;
    G.set(modOf(y - 0.01), 4, 0xff3030);
    for (const a of LOBE_A) G.box(Math.cos(a) * (tipR(s) - 0.6), y + 0.5, Math.sin(a) * (tipR(s) - 0.6), 0.5, 0.5, 0.5);
  }
  // needle (module 20)
  G.set(NEEDLE, 2, C_STEEL);
  G.cyl(0, 0, 5.2, 0.7, H_ROOF, H_TOTAL - 3, 12);
  G.set(NEEDLE, 5, C_DARK);
  G.cyl(0, 0, 7.5, 7.5, H_ROOF + 30, H_ROOF + 32.5, 12);
  G.cyl(0, 0, 5.8, 5.8, H_ROOF + 72, H_ROOF + 74, 12);
  G.cyl(0, 0, 4, 4, H_ROOF + 118, H_ROOF + 119.5, 10);
  G.set(NEEDLE, 4, 0xff2a2a);
  G.cyl(0, 0, 1.4, 1.1, H_TOTAL - 3, H_TOTAL, 8);
  // crown (module 19): the top deck disc, parapet, east arm, ramp, glass-floor frame
  const top = N_BODY - 1;
  const disc: number[] = [];
  for (let i = 0; i < 48; i++) {
    const a = (i / 48) * Math.PI * 2;
    disc.push(Math.cos(a) * CROWN.r, Math.sin(a) * CROWN.r);
  }
  G.set(top, 1, C_CONC);
  G.walls(disc, H_ROOF - CROWN.thick, H_ROOF, 0, 0);
  G.cap(disc, H_ROOF - CROWN.thick, 0, 0, false);
  G.set(top, 3, C_DECK);
  G.cap(disc, H_ROOF, 0, 0, true);
  // parapet with gaps: east arm, the ramp (south), the glass cantilever (west)
  G.set(top, 2, C_STEEL);
  for (let i = 0; i < 48; i++) {
    const a = ((i + 0.5) / 48) * Math.PI * 2;
    if (gapAt(a)) continue;
    G.box(Math.cos(a) * (CROWN.r - 0.3), H_ROOF + 0.6, Math.sin(a) * (CROWN.r - 0.3), 0.15, 0.6, (Math.PI * CROWN.r) / 48 + 0.05, -a);
  }
  G.set(top, 3, C_DECK);
  const armCx = (CROWN.armX0 + CROWN.armX1) / 2, armHx = (CROWN.armX1 - CROWN.armX0) / 2;
  G.box(armCx, H_ROOF - CROWN.thick / 2 - 0.03, 0, armHx, CROWN.thick / 2, CROWN.armHalfZ);
  G.set(top, 2, C_STEEL);
  for (const zs of [-1, 1]) G.box(armCx, H_ROOF + 0.6, zs * (CROWN.armHalfZ - 0.15), armHx, 0.6, 0.15);
  rampGeo(G, top);
  // glass cantilever frame (panes are their own instanced mesh)
  G.set(top, 5, C_DARK);
  const gx0 = GLASS.x1, gx1 = GLASS.x0, gcx = (gx0 + gx1) / 2, ghx = (gx1 - gx0) / 2;
  for (const zs of [-1, 1]) G.box(gcx, H_ROOF - 0.5, zs * GLASS.halfZ, ghx, 0.5, 0.25);
  G.box(gx0, H_ROOF - 0.5, 0, 0.25, 0.5, GLASS.halfZ);
  for (let x = gx0 + GLASS.pane; x < gx1 - 0.1; x += GLASS.pane) G.box(x, H_ROOF - 0.45, 0, 0.12, 0.4, GLASS.halfZ);
  G.set(top, 2, C_STEEL);
  for (const zs of [-1, 1]) G.box(gcx, H_ROOF + 0.6, zs * (GLASS.halfZ - 0.1), ghx, 0.6, 0.08);
  G.box(gx0 + 0.1, H_ROOF + 0.6, 0, 0.08, 0.6, GLASS.halfZ);
  // elevator mast: two columns on the cab's north / south sides + ties to the lobe at every module joint
  G.set(0, 2, C_STEEL);
  const mz = LIFT.half + 1.1;
  for (const zs of [-1, 1]) G.column(LIFT.x, zs * mz, 0.55, 0.55, 0, H_ROOF + 6);
  G.set(0, 5, C_DARK);
  for (let k = 1; k < N_BODY; k++) {
    const y = k * MOD_H;
    if (Math.abs(y - LIFT.lower) < 4) continue;
    G.mod = modOf(y - 0.01);
    const t = tipR(sectionOf(y - 0.01)) - 1;
    for (const zs of [-1, 1]) G.box((t + LIFT.x) / 2, y - 0.6, zs * mz, (LIFT.x - t) / 2, 0.35, 0.3);
  }
  // café deck at the lower stop (module of 560 m)
  const cm = modOf(LIFT.lower - 0.01);
  G.set(cm, 3, C_DECK);
  const ccx = (CAFE.x0 + CAFE.x1) / 2, chx = (CAFE.x1 - CAFE.x0) / 2;
  G.box(ccx, LIFT.lower - CAFE.thick / 2, 0, chx, CAFE.thick / 2, CAFE.halfZ);
  G.set(cm, 2, C_STEEL);
  for (const zs of [-1, 1]) G.box(ccx, LIFT.lower + 0.6, zs * (CAFE.halfZ - 0.15), chx, 0.6, 0.15);
  for (const zs of [-1, 1]) G.box(CAFE.x1 - 0.15, LIFT.lower + 0.6, zs * (CAFE.halfZ + LIFT.half + 0.5) / 2, 0.15, 0.6, (CAFE.halfZ - LIFT.half - 0.5) / 2);
  // parasols + tables
  const cols = [0xff7a6b, 0x9ee0c8, 0xffe39a, 0xb8a6e8, 0x5cc8d6, 0xffb38a];
  let ci = 0;
  for (const px of [CAFE.x0 + 6, CAFE.x0 + 15]) {
    for (const pz of [-12, 0, 12]) {
      if (px > CAFE.x0 + 10 && pz === 0) continue;
      G.set(cm, 6, 0xf0ece4);
      G.cyl(px, pz, 0.12, 0.12, LIFT.lower, LIFT.lower + 2.6, 5, false);
      G.cyl(px, pz, 0.9, 0.9, LIFT.lower + 0.75, LIFT.lower + 0.8, 8);
      G.set(cm, 6, cols[ci++ % cols.length]);
      G.cyl(px, pz, 2.6, 0.05, LIFT.lower + 2.3, LIFT.lower + 3.2, 8, false);
    }
  }
  return G.build();
}

/** Gaps in the crown parapet (rad, atan2(z, x)). */
export function gapAt(a: number): boolean {
  const d = (t: number) => Math.abs(Math.atan2(Math.sin(a - t), Math.cos(a - t)));
  const arm = Math.asin(CROWN.armHalfZ / CROWN.r) + 0.03;
  const ramp = Math.asin((RAMP.halfW + 0.5) / CROWN.r);
  const glass = Math.asin(GLASS.halfZ / CROWN.r) + 0.03;
  return d(0) < arm || d(Math.PI / 2) < ramp || d(Math.PI) < glass;
}

/** Ramp profile: height above the deck at distance t (0..len) along it. */
export const rampY = (t: number): number => RAMP.lip * (t / RAMP.len) ** 2;
export const RAMP_SEG = 8;

function rampGeo(G: Geo, mod: number): void {
  const y0 = H_ROOF + 0.03, w = RAMP.halfW;
  for (let i = 0; i < RAMP_SEG; i++) {
    const t0 = (i / RAMP_SEG) * RAMP.len, t1 = ((i + 1) / RAMP_SEG) * RAMP.len;
    const z0 = RAMP.z0 + t0, z1 = RAMP.z0 + t1, h0 = y0 + rampY(t0), h1 = y0 + rampY(t1);
    G.set(mod, 6, i % 2 ? 0x2a2d33 : 0xffd23a);
    G.quad([-w, h0, z0, w, h0, z0, w, h1, z1, -w, h1, z1], [0, 0, 0, 0], 0, h0 - 5, (z0 + z1) / 2);
    G.set(mod, 2, C_STEEL);
    for (const xs of [-1, 1]) G.quad([xs * w, y0 - 0.4, z0, xs * w, y0 - 0.4, z1, xs * w, h1, z1, xs * w, h0, z0], [0, 0, 0, 0], 0, h0, (z0 + z1) / 2);
  }
  const zEnd = RAMP.z0 + RAMP.len, hEnd = y0 + RAMP.lip;
  G.set(mod, 2, C_STEEL);
  G.quad([-w, y0 - 0.4, zEnd, w, y0 - 0.4, zEnd, w, hEnd, zEnd, -w, hEnd, zEnd], [0, 0, 0, 0], 0, hEnd / 2 + y0 / 2, zEnd - 3);
  G.quad([-w, y0 - 0.4, RAMP.z0, w, y0 - 0.4, RAMP.z0, w, y0 - 0.4, zEnd, -w, y0 - 0.4, zEnd], [0, 0, 0, 0], 0, y0 + 3, (RAMP.z0 + zEnd) / 2);
  // struts under the overhang past the disc edge
  G.set(mod, 5, C_DARK);
  for (const xs of [-1, 1]) G.box(xs * (w - 0.5), y0 - 3, CROWN.r + 2, 0.3, 3, 2.5, 0);
}

/** Atrium glass envelope (transparent, its own mesh in module 18's frame). */
export function atriumGeometry(): THREE.BufferGeometry {
  const G = new Geo();
  const o = sectionOutline(sectionOf(ATRIUM_Y0 + 10), 72);
  G.set(ATRIUM_MOD, 0, 0xffffff);
  G.walls(o, ATRIUM_Y0 + 2.2, ATRIUM_Y1 - 2.4, 0, 0);
  return G.build(false);
}

/** Damper anchor brackets (gold) are drawn with the ball: a ring plate under the atrium ceiling. */
export function anchorRingGeometry(r: number, y: number): THREE.BufferGeometry {
  const G = new Geo();
  G.set(0, 0, 0xd4a640);
  const n = 8;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    G.box(Math.cos(a) * r, y + 0.6, Math.sin(a) * r, 1.1, 0.6, 1.1, -a);
  }
  G.cyl(0, 0, r + 1.2, r + 1.2, y + 1.2, y + 1.8, 24);
  return G.build(false);
}

/** Plaza dressing (static, tower-local): fountains, the lobby canopy over the lift approach, plinth, flag poles. */
export function plazaGeometry(): THREE.BufferGeometry {
  const G = new Geo();
  // plinth ring round the base (a step the cars bump on)
  const o = sectionOutline(0, 60);
  const o2: number[] = [];
  for (let i = 0; i < o.length; i += 2) {
    const l = Math.sqrt(o[i] * o[i] + o[i + 1] * o[i + 1]);
    o2.push((o[i] * (l + 2.5)) / l, (o[i + 1] * (l + 2.5)) / l);
  }
  G.set(0, 0, 0xcfc6b8);
  G.walls(o2, -0.2, 0.45, 0, 0);
  G.cap(o2, 0.45, 0, 0, true);
  for (const ang of [Math.PI / 3, -Math.PI / 3]) {
    const fx = Math.cos(ang) * 54, fz = Math.sin(ang) * 54;
    G.set(0, 0, 0xe8e0d0);
    G.cyl(fx, fz, 10, 10, -0.1, 0.75, 28, false);
    G.cyl(fx, fz, 9.2, 9.2, -0.1, 0.75, 28, false);
    G.set(0, 0, 0x2aa3c4);
    G.cyl(fx, fz, 9.3, 9.3, 0.3, 0.55, 28, true);
    G.set(0, 0, 0xfff4e0);
    G.cyl(fx, fz, 1.6, 0.8, 0.5, 2.6, 10);
    G.set(0, 0, 0xd8f4ff);
    G.cyl(fx, fz, 0.5, 0.15, 2.6, 7.5, 8);
  }
  // lobby canopy over the drive-in lift approach (east)
  G.set(0, 0, 0xe9e4da);
  G.box(LIFT.x + 1, 8.6, 0, 9.5, 0.4, 12);
  G.set(0, 0, 0x5cc8d6);
  G.box(LIFT.x + 1, 9.1, 0, 9.2, 0.12, 11.6, 0, false);
  G.set(0, 0, 0xc9ced8);
  for (const zs of [-1, 1]) G.box(LIFT.x + 10, 4.2, zs * 11.4, 0.3, 4.2, 0.3);
  // flag poles toward the west gap
  for (let i = -2; i <= 2; i++) {
    G.set(0, 0, 0xf0f0f0);
    G.cyl(-56, i * 7, 0.18, 0.12, 0, 14, 6, false);
    G.set(0, 0, [0xff7a6b, 0x5cc8d6, 0xffe39a, 0xb8a6e8, 0x9ee0c8][i + 2]);
    G.box(-56, 12.6, i * 7 + 1.3, 0.05, 0.9, 1.2, 0, true);
  }
  return G.build(false);
}

/** Far silhouette (≤ 600 tris, vertex colours) for ctx.lod. */
export function farGeometry(): THREE.BufferGeometry {
  const G = new Geo();
  for (let s = 0; s < 8; s++) {
    const o = sectionOutline(s, 12);
    G.set(0, 0, s % 2 ? 0x3b5466 : 0x40596b);
    G.walls(o, s * SECTION_H, (s + 1) * SECTION_H, 0, 0);
    G.set(0, 0, 0x9aa4ad);
    G.cap(o, (s + 1) * SECTION_H, 0, 0, true);
  }
  G.set(0, 0, 0xc0c6cf);
  G.cyl(0, 0, 4.5, 0.8, H_ROOF, H_TOTAL, 5, false);
  G.set(0, 0, 0xff3030);
  G.cyl(0, 0, 2, 2, H_TOTAL - 4, H_TOTAL, 4, false);
  return G.build(false);
}

/** The glass lift cab (frame + floor; glass walls separate), cab-local: floor top at y = 0. */
export function cabGeometry(): { frame: THREE.BufferGeometry; glass: THREE.BufferGeometry } {
  const h = LIFT.half;
  const F = new Geo();
  F.set(0, 0, 0x8d939c);
  F.box(0, -0.6, 0, h, 0.6, h);
  F.set(0, 0, 0xffd23a);
  F.box(0, 0.02, 0, h - 0.3, 0.02, h - 0.3, 0, false);
  F.set(0, 0, 0xc9ced8);
  for (const xs of [-1, 1]) for (const zs of [-1, 1]) F.box(xs * (h - 0.2), 2.6, zs * (h - 0.2), 0.2, 2.6, 0.2);
  F.box(0, 5.3, 0, h, 0.15, h);
  const W = new Geo();
  W.set(0, 0, 0xffffff);
  for (const zs of [-1, 1]) W.quad([-h, 0, zs * h, h, 0, zs * h, h, 5.2, zs * h, -h, 5.2, zs * h], [0, 0, 0, 0], 0, 2.6, 0);
  return { frame: F.build(false), glass: W.build(false) };
}

/** Doors (east / west faces of the cab) shown while it moves. */
export function cabDoorGeometry(): THREE.BufferGeometry {
  const h = LIFT.half;
  const W = new Geo();
  W.set(0, 0, 0xffffff);
  for (const xs of [-1, 1]) W.quad([xs * h, 0, -h, xs * h, 0, h, xs * h, 5.2, h, xs * h, 5.2, -h], [0, 0, 0, 0], 0, 2.6, 0);
  return W.build(false);
}

/** Window-cleaning cradle (cradle-local, platform top at y = 0, facing +z = the facade). */
export function cradleGeometry(): THREE.BufferGeometry {
  const G = new Geo();
  G.set(0, 0, 0x8d939c);
  G.box(0, -0.15, 0, 3.2, 0.15, 0.7);
  G.set(0, 0, 0xffd23a);
  for (const xs of [-1, 1]) G.box(xs * 3.1, 0.55, 0, 0.06, 0.55, 0.65);
  G.box(0, 1.08, -0.62, 3.1, 0.05, 0.05);
  G.box(0, 1.08, 0.62, 3.1, 0.05, 0.05);
  G.set(0, 0, 0xc9ced8);
  for (const xs of [-1, 1]) G.box(xs * 2.6, 1.4, 0, 0.12, 0.3, 0.12);
  // a worker (mint overalls)
  G.set(0, 0, 0x9ee0c8);
  G.box(0.6, 0.55, -0.1, 0.22, 0.55, 0.16);
  G.set(0, 0, 0xffb38a);
  G.box(0.6, 1.28, -0.1, 0.14, 0.17, 0.14);
  return G.build(false);
}
