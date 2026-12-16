import * as THREE from 'three';

/**
 * B01 · A tiny flat-shaded geometry builder (non-indexed position / normal / color, like the rest of the world's
 * low-poly look) and the waterfront's model recipes. Build-time only (allocations are fine here): every model ends
 * up as ONE geometry in the waterfront BatchedMesh (one draw call for all of them) or in the static merged mesh.
 * Local frames: +x east / starboard-ish, +y up, +z south / bow; y = 0 at the deck (structures) or the waterline (boats).
 */

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _n = new THREE.Vector3();
const _u = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _col = new THREE.Color();

export const C = (hex: number): THREE.Color => new THREE.Color(hex);

export class GB {
  readonly pos: number[] = [];
  readonly nor: number[] = [];
  readonly col: number[] = [];
  /** Current transform (null = identity) applied to every vertex added. */
  private m: THREE.Matrix4 | null = null;

  setMatrix(m: THREE.Matrix4 | null): this {
    this.m = m;
    return this;
  }

  /** One flat triangle (counter-clockwise seen from the front). shade: × colour (1 = as is). */
  tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, col: THREE.Color, shade = 1): void {
    _a.set(ax, ay, az);
    _b.set(bx, by, bz);
    _c.set(cx, cy, cz);
    if (this.m) {
      _a.applyMatrix4(this.m);
      _b.applyMatrix4(this.m);
      _c.applyMatrix4(this.m);
    }
    _u.subVectors(_b, _a);
    _n.subVectors(_c, _a).cross(_u).negate();
    const l = _n.length();
    if (l < 1e-9) return;
    _n.multiplyScalar(1 / l);
    this.pos.push(_a.x, _a.y, _a.z, _b.x, _b.y, _b.z, _c.x, _c.y, _c.z);
    for (let i = 0; i < 3; i++) this.nor.push(_n.x, _n.y, _n.z);
    for (let i = 0; i < 3; i++) this.col.push(col.r * shade, col.g * shade, col.b * shade);
  }

  quad(a: THREE.Vector3Like, b: THREE.Vector3Like, c: THREE.Vector3Like, d: THREE.Vector3Like, col: THREE.Color, shade = 1): void {
    this.tri(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z, col, shade);
    this.tri(a.x, a.y, a.z, c.x, c.y, c.z, d.x, d.y, d.z, col, shade);
  }

  /** Box from min to max corners. top: other colour for the top face; faces: shade per side (sides darker). */
  box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, col: THREE.Color, o: { top?: THREE.Color; bottom?: boolean; side?: number } = {}): void {
    const s = o.side ?? 0.9;
    const P = (x: number, y: number, z: number) => ({ x, y, z });
    const c0 = P(x0, y0, z0), c1 = P(x1, y0, z0), c2 = P(x1, y1, z0), c3 = P(x0, y1, z0);
    const c4 = P(x0, y0, z1), c5 = P(x1, y0, z1), c6 = P(x1, y1, z1), c7 = P(x0, y1, z1);
    this.quad(c1, c2, c6, c5, col, s); // +x
    this.quad(c4, c7, c3, c0, col, s * 0.97); // -x
    this.quad(c3, c7, c6, c2, o.top ?? col, 1); // +y
    if (o.bottom) this.quad(c0, c1, c5, c4, col, 0.7); // -y
    this.quad(c5, c6, c7, c4, col, 0.95); // +z
    this.quad(c0, c3, c2, c1, col, 0.93); // -z
  }

  /** Box by centre + half extents. */
  boxC(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, col: THREE.Color, o?: { top?: THREE.Color; bottom?: boolean; side?: number }): void {
    this.box(cx - hx, cy - hy, cz - hz, cx + hx, cy + hy, cz + hz, col, o);
  }

  /** A square-section beam from a to b (w × d cross-section). */
  beam(ax: number, ay: number, az: number, bx: number, by: number, bz: number, w: number, d: number, col: THREE.Color): void {
    _u.set(bx - ax, by - ay, bz - az);
    const L = _u.length();
    if (L < 1e-6) return;
    _u.multiplyScalar(1 / L);
    _p.set(0, 1, 0).cross(_u);
    if (_p.lengthSq() < 1e-6) _p.set(1, 0, 0);
    _p.normalize();
    _q.crossVectors(_p, _u);
    const prev = this.m;
    _m.makeBasis(_p, _u, _q).setPosition(ax, ay, az);
    const mm = prev ? prev.clone().multiply(_m) : _m.clone();
    this.m = mm;
    this.box(-w / 2, 0, -d / 2, w / 2, L, d / 2, col, { bottom: true });
    this.m = prev;
  }

  /** Upright cylinder / frustum (r0 at y0 → r1 at y0 + h), optional caps. */
  cyl(cx: number, y0: number, cz: number, r0: number, r1: number, h: number, seg: number, col: THREE.Color, o: { top?: boolean; bottom?: boolean; topCol?: THREE.Color } = {}): void {
    const y1 = y0 + h;
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2;
      const a1 = ((i + 1) / seg) * Math.PI * 2;
      const b0 = { x: cx + Math.cos(a0) * r0, y: y0, z: cz + Math.sin(a0) * r0 };
      const b1 = { x: cx + Math.cos(a1) * r0, y: y0, z: cz + Math.sin(a1) * r0 };
      const t0 = { x: cx + Math.cos(a0) * r1, y: y1, z: cz + Math.sin(a0) * r1 };
      const t1 = { x: cx + Math.cos(a1) * r1, y: y1, z: cz + Math.sin(a1) * r1 };
      const sh = 0.86 + 0.14 * (0.5 + 0.5 * Math.cos(a0 - 0.8));
      if (r1 > 1e-4) this.quad(b0, t0, t1, b1, col, sh);
      else this.tri(b0.x, b0.y, b0.z, t0.x, t0.y, t0.z, b1.x, b1.y, b1.z, col, sh);
      if (o.top && r1 > 1e-4) this.tri(cx, y1, cz, t1.x, y1, t1.z, t0.x, y1, t0.z, o.topCol ?? col, 1);
      if (o.bottom) this.tri(cx, y0, cz, b0.x, y0, b0.z, b1.x, y0, b1.z, col, 0.7);
    }
  }

  /** Horizontal cylinder along z (wheels, booms, pipes): centre line (cx, cy) from z0 to z1. */
  cylZ(cx: number, cy: number, z0: number, z1: number, r: number, seg: number, col: THREE.Color): void {
    const prev = this.m;
    _m.makeRotationX(Math.PI / 2).setPosition(cx, cy, z0);
    this.m = prev ? prev.clone().multiply(_m) : _m.clone();
    this.cyl(0, 0, 0, r, r, z1 - z0, seg, col, { top: true, bottom: true });
    this.m = prev;
  }

  /** Lofted hull: stations (z, half-section from the deck edge down to the keel at x = 0), mirrored; bands colour
   * the segments between section points (band k = points k → k+1). closeStart / closeEnd: transom faces. */
  loft(st: { z: number; pts: [number, number][] }[], bands: THREE.Color[], o: { deck?: THREE.Color; closeStart?: boolean; closeEnd?: boolean } = {}): void {
    for (let i = 0; i < st.length - 1; i++) {
      const A = st[i];
      const B = st[i + 1];
      for (let k = 0; k < A.pts.length - 1; k++) {
        const col = bands[Math.min(k, bands.length - 1)];
        const a = { x: A.pts[k][0], y: A.pts[k][1], z: A.z };
        const b = { x: B.pts[k][0], y: B.pts[k][1], z: B.z };
        const c = { x: B.pts[k + 1][0], y: B.pts[k + 1][1], z: B.z };
        const d = { x: A.pts[k + 1][0], y: A.pts[k + 1][1], z: A.z };
        this.quad(a, b, c, d, col, 0.96);
        this.quad({ x: -a.x, y: a.y, z: a.z }, { x: -d.x, y: d.y, z: d.z }, { x: -c.x, y: c.y, z: c.z }, { x: -b.x, y: b.y, z: b.z }, col, 0.9);
      }
      if (o.deck) {
        const a = A.pts[0];
        const b = B.pts[0];
        this.quad({ x: -a[0], y: a[1], z: A.z }, { x: -b[0], y: b[1], z: B.z }, { x: b[0], y: b[1], z: B.z }, { x: a[0], y: a[1], z: A.z }, o.deck, 1);
      }
    }
    const cap = (S: { z: number; pts: [number, number][] }, front: boolean) => {
      for (let k = 0; k < S.pts.length - 1; k++) {
        const col = bands[Math.min(k, bands.length - 1)];
        const a = { x: -S.pts[k][0], y: S.pts[k][1], z: S.z };
        const b = { x: -S.pts[k + 1][0], y: S.pts[k + 1][1], z: S.z };
        const c = { x: S.pts[k + 1][0], y: S.pts[k + 1][1], z: S.z };
        const d = { x: S.pts[k][0], y: S.pts[k][1], z: S.z };
        if (front) this.quad(a, b, c, d, col, 0.85);
        else this.quad(a, d, c, b, col, 0.85);
      }
    };
    if (o.closeStart) cap(st[0], false);
    if (o.closeEnd) cap(st[st.length - 1], true);
  }

  get triangles(): number {
    return this.pos.length / 9;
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
  coral: 0xff7a6b,
  peach: 0xffb38a,
  sand: 0xf3dcb2,
  mint: 0x9ee0c8,
  aqua: 0x5cc8d6,
  cream: 0xfff4e0,
  butter: 0xffe39a,
  lilac: 0xb8a6e8,
  sea: 0x2aa3c4,
  navy: 0x2b4a6f,
  white: 0xf6f4ef,
  teak: 0xb98a5a,
  teakDark: 0x8f6a45,
  plankA: 0xb88b5e,
  plankB: 0x9a7350,
  float: 0x5a5e68,
  concrete: 0xd8d2c6,
  concreteDark: 0xa9a397,
  asphalt: 0x4a4d57,
  glass: 0x3d5a73,
  black: 0x24262c,
  antifoul: 0x8c3b3b,
  steel: 0x8a8f98,
  gold: 0xd4a937,
  rubber: 0x2c2c30,
  rail: 0x6e6a66,
} as const;

// ─────────────────────────────── boats ───────────────────────────────
const BOAT_STRIPES: number[][] = [
  [PAL.coral, PAL.aqua, PAL.butter], // runabout: whole hull colour
  [PAL.navy, PAL.coral, PAL.sea], // sail yacht stripe
  [PAL.navy, PAL.gold, PAL.aqua], // motor yacht stripe
];

/** Boat hull + deck furniture (no mast). Origin at the waterline centre, bow +z. */
export function boatGeometry(kind: 0 | 1 | 2, variant: number): THREE.BufferGeometry {
  const g = new GB();
  const L = [7, 12, 18][kind];
  const B = [2.5, 3.8, 5][kind];
  const fb = [0.85, 1.1, 1.55][kind];
  const dr = [0.45, 0.7, 1.0][kind];
  const stripe = C(BOAT_STRIPES[kind][variant % 3]);
  const white = C(PAL.white);
  const bottom = C(kind === 0 ? PAL.white : PAL.antifoul);
  const hullTop = kind === 0 ? stripe : white;
  const fr = [0, 0.14, 0.34, 0.55, 0.72, 0.86, 1];
  const wr = [0.9, 0.98, 1, 1, 0.9, 0.6, 0.02];
  const sheer = [1, 1, 1, 1.03, 1.08, 1.14, 1.2];
  const keel = [0.75, 1, 1, 0.95, 0.75, 0.45, 0.1];
  const st = fr.map((f, i) => {
    const w = (B / 2) * wr[i];
    const yd = fb * sheer[i];
    return {
      z: -L / 2 + L * f,
      pts: [
        [w, yd],
        [w * 0.99, yd - (kind === 0 ? 0.2 : 0.28)],
        [w * 0.93, 0.05],
        [w * 0.45, -dr * keel[i] * 0.55],
        [0, -dr * keel[i]],
      ] as [number, number][],
    };
  });
  g.loft(st, [kind === 0 ? white : stripe, hullTop, bottom, bottom], { deck: C(kind === 1 ? PAL.teak : PAL.white), closeStart: true });
  if (kind === 0) {
    // runabout: console + windscreen, two seats, outboard
    g.box(-0.45, fb, -0.4, 0.45, fb + 0.75, 0.35, white);
    g.quad({ x: -0.75, y: fb + 0.75, z: 0.35 }, { x: 0.75, y: fb + 0.75, z: 0.35 }, { x: 0.75, y: fb + 1.15, z: 0.05 }, { x: -0.75, y: fb + 1.15, z: 0.05 }, C(PAL.glass), 1);
    g.box(-0.9, fb, -1.6, -0.2, fb + 0.45, -1.0, C(PAL.cream));
    g.box(0.2, fb, -1.6, 0.9, fb + 0.45, -1.0, C(PAL.cream));
    g.box(-0.3, fb - 0.6, -L / 2 - 0.45, 0.3, fb + 0.55, -L / 2 + 0.05, C(PAL.black));
  } else if (kind === 1) {
    // sail yacht: coachroof with a window band, cockpit coaming, boom with the furled sail, keel fin
    g.box(-1.15, fb, -1.4, 1.15, fb + 0.55, 2.6, white, { top: C(PAL.cream) });
    g.box(-1.16, fb + 0.22, -1.2, 1.16, fb + 0.42, 2.3, C(PAL.glass));
    g.box(-1.5, fb, -L / 2 + 0.6, -1.3, fb + 0.35, -1.6, white);
    g.box(1.3, fb, -L / 2 + 0.6, 1.5, fb + 0.35, -1.6, white);
    g.box(-0.09, fb + 1.9, -4.2, 0.09, fb + 2.05, 1.0, C(PAL.steel));
    g.box(-0.22, fb + 2.0, -4.0, 0.22, fb + 2.35, 0.8, C(PAL.cream));
    g.box(-0.12, -dr - 1.5, -1.0, 0.12, -dr * 0.5, 0.6, C(PAL.antifoul));
  } else {
    // motor yacht: saloon with a dark window band, flybridge with windscreen, radar arch, swim platform
    g.box(-2.05, fb, -4.6, 2.05, fb + 1.9, 3.4, white, { top: C(PAL.cream) });
    g.box(-2.07, fb + 0.75, -4.2, 2.07, fb + 1.55, 3.1, C(PAL.glass));
    g.quad({ x: -1.9, y: fb + 1.9, z: 3.4 }, { x: 1.9, y: fb + 1.9, z: 3.4 }, { x: 1.7, y: fb + 0.5, z: 5.2 }, { x: -1.7, y: fb + 0.5, z: 5.2 }, C(PAL.glass), 1);
    g.box(-1.6, fb + 1.9, -3.4, 1.6, fb + 2.9, 0.8, white, { top: C(PAL.teak) });
    g.quad({ x: -1.5, y: fb + 2.9, z: 0.8 }, { x: 1.5, y: fb + 2.9, z: 0.8 }, { x: 1.5, y: fb + 3.4, z: 0.2 }, { x: -1.5, y: fb + 3.4, z: 0.2 }, C(PAL.glass), 1);
    g.beam(-1.3, fb + 2.9, -2.6, -0.4, fb + 4.4, -2.2, 0.18, 0.18, white);
    g.beam(1.3, fb + 2.9, -2.6, 0.4, fb + 4.4, -2.2, 0.18, 0.18, white);
    g.box(-0.5, fb + 4.3, -2.5, 0.5, fb + 4.55, -1.9, white);
    g.box(-0.08, fb + 4.5, -2.3, 0.08, fb + 5.6, -2.1, C(PAL.steel));
    g.box(-2.1, 0.12, -L / 2 - 1.1, 2.1, 0.32, -L / 2, C(PAL.teak));
  }
  return g.build();
}

/** Sail yacht mast (base at y = 0 on the deck), 14 m, spreaders, masthead light housing. */
export function mastGeometry(): THREE.BufferGeometry {
  const g = new GB();
  const al = C(0xdfe3e8);
  g.cyl(0, 0, 0, 0.13, 0.09, 14, 6, al, { top: true });
  g.box(-1.05, 8.2, -0.05, 1.05, 8.32, 0.05, al);
  g.box(-0.12, 13.9, -0.12, 0.12, 14.2, 0.12, C(PAL.white));
  // stays (thin beams): forestay to the bow, backstay to the stern, shrouds to the sides
  g.beam(0, 14, 0, 0, 0.1, 5.6, 0.035, 0.035, C(0x9aa0a8));
  g.beam(0, 14, 0, 0, 0.1, -5.4, 0.035, 0.035, C(0x9aa0a8));
  g.beam(0, 8.3, 0, 1.75, 0.05, -0.3, 0.03, 0.03, C(0x9aa0a8));
  g.beam(0, 8.3, 0, -1.75, 0.05, -0.3, 0.03, 0.03, C(0x9aa0a8));
  return g.build();
}

// ─────────────────────────────── docks, tanks, containers ───────────────────────────────
/** Floating dock section: deck top at y = 0, length along +z (len), width along x. */
export function dockGeometry(len: number, wid: number): THREE.BufferGeometry {
  const g = new GB();
  const a = C(PAL.plankA);
  const b = C(PAL.plankB);
  const n = Math.max(2, Math.round(len / 1.25));
  for (let i = 0; i < n; i++) {
    const z0 = -len / 2 + (len * i) / n;
    const z1 = -len / 2 + (len * (i + 1)) / n;
    g.quad({ x: -wid / 2, y: 0, z: z0 }, { x: -wid / 2, y: 0, z: z1 }, { x: wid / 2, y: 0, z: z1 }, { x: wid / 2, y: 0, z: z0 }, i % 2 ? a : b, 1);
  }
  const rub = C(PAL.teakDark);
  g.box(-wid / 2 - 0.08, -0.32, -len / 2, -wid / 2 + 0.06, 0.04, len / 2, rub);
  g.box(wid / 2 - 0.06, -0.32, -len / 2, wid / 2 + 0.08, 0.04, len / 2, rub);
  g.box(-wid / 2, -0.32, -len / 2 - 0.06, wid / 2, -0.02, -len / 2 + 0.02, rub);
  g.box(-wid / 2, -0.32, len / 2 - 0.02, wid / 2, -0.02, len / 2 + 0.06, rub);
  const fl = C(PAL.float);
  g.box(-wid / 2 + 0.15, -0.75, -len / 2 + 0.4, -0.15, -0.3, len / 2 - 0.4, fl);
  g.box(0.15, -0.75, -len / 2 + 0.4, wid / 2 - 0.15, -0.3, len / 2 - 0.4, fl);
  const cleat = C(0xc9ccd2);
  for (let z = -len / 2 + 2.5; z < len / 2; z += 5) {
    g.box(-wid / 2 + 0.05, 0, z - 0.18, -wid / 2 + 0.2, 0.12, z + 0.18, cleat);
    g.box(wid / 2 - 0.2, 0, z - 0.18, wid / 2 - 0.05, 0.12, z + 0.18, cleat);
  }
  return g.build();
}

/** Fuel tank (base at y = 0): white drum with a coral band, dome, ladder. */
export function tankGeometry(): THREE.BufferGeometry {
  const g = new GB();
  const w = C(PAL.white);
  g.cyl(0, 0, 0, 1.55, 1.55, 1.5, 14, w);
  g.cyl(0, 1.5, 0, 1.57, 1.57, 0.7, 14, C(PAL.coral));
  g.cyl(0, 2.2, 0, 1.55, 1.55, 1.9, 14, w);
  g.cyl(0, 4.1, 0, 1.55, 0.35, 0.6, 14, w, { top: true, topCol: C(PAL.steel) });
  g.box(1.5, 0, -0.25, 1.62, 4.4, 0.25, C(PAL.steel));
  g.box(-0.18, 4.6, -0.18, 0.18, 4.95, 0.18, C(PAL.steel));
  return g.build();
}

/** 40 ft container centred at its base centre (y 0..2.6), long axis x. White: the instance colour tints it. */
export function containerGeometry(): THREE.BufferGeometry {
  const g = new GB();
  const L = 12.2;
  const H = 2.6;
  const W = 2.44;
  const body = C(0xffffff);
  const n = 10;
  for (let i = 0; i < n; i++) {
    const x0 = -L / 2 + (L * i) / n;
    const x1 = -L / 2 + (L * (i + 1)) / n;
    const s = i % 2 ? 0.86 : 1;
    g.quad({ x: x0, y: 0.08, z: W / 2 }, { x: x1, y: 0.08, z: W / 2 }, { x: x1, y: H - 0.12, z: W / 2 }, { x: x0, y: H - 0.12, z: W / 2 }, body, s);
    g.quad({ x: x1, y: 0.08, z: -W / 2 }, { x: x0, y: 0.08, z: -W / 2 }, { x: x0, y: H - 0.12, z: -W / 2 }, { x: x1, y: H - 0.12, z: -W / 2 }, body, s * 0.92);
  }
  const rail = C(0xbdbdbd);
  // top + bottom rails, roof, door end, blind end
  g.box(-L / 2, H - 0.12, -W / 2, L / 2, H, W / 2, rail, { top: C(0xe9e9e9) });
  g.box(-L / 2, 0, -W / 2, L / 2, 0.08, W / 2, rail, { bottom: true });
  g.quad({ x: L / 2, y: 0.08, z: W / 2 }, { x: L / 2, y: 0.08, z: -W / 2 }, { x: L / 2, y: H - 0.12, z: -W / 2 }, { x: L / 2, y: H - 0.12, z: W / 2 }, body, 0.8);
  g.quad({ x: -L / 2, y: 0.08, z: -W / 2 }, { x: -L / 2, y: 0.08, z: W / 2 }, { x: -L / 2, y: H - 0.12, z: W / 2 }, { x: -L / 2, y: H - 0.12, z: -W / 2 }, body, 0.75);
  g.box(L / 2, 0.2, -0.04, L / 2 + 0.04, H - 0.2, 0.04, C(0x555555));
  return g.build();
}

// ─────────────────────────────── gantry crane (4 segments) ───────────────────────────────
/**
 * Crane frame: origin at the crane centre on the quay deck, x along the rails (the row of cranes), z toward the sea:
 * legs at x = ±legX/2, seaward rail z = +gauge/2, landward z = −gauge/2. Segment k: 0 portal (legs, bogies, portal
 * beams), 1 upper frame (girder over the legs + A-frame), 2 machinery house + cab, 3 boom over the water + stays.
 */
export function craneSegment(k: number, gauge: number, legX: number, apex: number, boomY: number, outreach: number, backreach: number): THREE.BufferGeometry {
  const g = new GB();
  const coral = C(PAL.coral);
  const cream = C(PAL.cream);
  const white = C(PAL.white);
  const hx = legX / 2;
  const hz = gauge / 2;
  const portalTop = boomY - 8;
  if (k === 0) {
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        g.boxC(sx * hx, portalTop / 2, sz * hz, 0.85, portalTop / 2, 0.85, coral);
        g.boxC(sx * hx, 0.7, sz * hz, 1.4, 0.7, 2.2, cream); // bogie
        for (const wz of [-1.3, 0, 1.3]) g.cylZ(sx * hx + 1.45, 0.45, sz * hz + wz - 0.4, sz * hz + wz + 0.4, 0.42, 6, C(PAL.black));
      }
      g.boxC(sx * hx, portalTop - 1, 0, 0.75, 1, hz, coral); // cross tie (z)
      g.boxC(sx * hx, 9, 0, 0.45, 0.45, hz, cream); // low tie
      g.beam(sx * hx, 9.5, -hz, sx * hx, portalTop - 2, hz, 0.55, 0.55, cream); // diagonal brace
    }
    for (const sz of [-1, 1]) g.boxC(0, portalTop - 1.2, sz * hz, hx + 0.9, 1.2, 0.9, coral); // portal beams (x)
    g.boxC(0, 1.6, -hz, hx, 0.35, 0.35, cream); // sill beam (landward)
  } else if (k === 1) {
    // trolley girder over the legs (two box girders) + A-frame to the apex
    for (const sx of [-1, 1]) {
      g.box(sx * 3.4 - 0.9, boomY - 2.6, -hz - 2, sx * 3.4 + 0.9, boomY, hz + 2, cream, { bottom: true });
      g.beam(sx * hx, portalTop, -hz, sx * 2.4, apex - 0.8, -3, 0.9, 0.9, coral);
      g.beam(sx * hx, portalTop, hz, sx * 2.4, apex - 0.8, -3, 0.9, 0.9, coral);
      g.boxC(sx * hx, portalTop + 0.6, 0, 0.6, 0.6, hz, cream);
    }
    g.boxC(0, apex - 0.4, -3, 3.4, 0.6, 1, coral);
    for (const sx of [-1, 1]) g.boxC(sx * hx * 0.6, portalTop + 0.6, 0, hx * 0.42, 0.5, 0.5, cream);
    g.boxC(0, boomY - 1.3, 0, 2.5, 0.3, 0.3, cream);
  } else if (k === 2) {
    // machinery house on the backreach, operator cab under the girder (seaward side)
    const z0 = -hz - backreach;
    g.box(-4.2, boomY, z0, 4.2, boomY + 5.5, z0 + 13, white, { top: C(PAL.concrete) });
    g.box(-4.25, boomY + 3.1, z0 + 0.5, 4.25, boomY + 4.0, z0 + 12.5, C(PAL.aqua));
    g.box(-4.6, boomY - 2.6, z0, 4.6, boomY, -hz - 2, cream, { bottom: true });
    g.box(-1.5, boomY - 6.4, hz - 6, 1.5, boomY - 3.0, hz - 2.6, white, { bottom: true });
    g.box(-1.52, boomY - 5.4, hz - 6.05, 1.52, boomY - 3.9, hz - 2.55, C(PAL.glass));
    g.box(-0.6, boomY - 3.0, hz - 4.8, 0.6, boomY - 2.6, hz - 3.6, C(PAL.steel));
  } else {
    // boom over the water: two girders, lattice diagonals, stays from the apex, trolley + spreader cables
    const z1 = hz + 2 + outreach;
    for (const sx of [-1, 1]) {
      g.box(sx * 3.4 - 0.8, boomY - 2.4, hz + 2, sx * 3.4 + 0.8, boomY, z1, cream, { bottom: true });
      for (let z = hz + 4; z < z1 - 2; z += 9) g.beam(sx * 3.4, boomY - 2.3, z, sx * 3.4, boomY - 0.1, z + 8, 0.22, 0.22, coral);
      g.beam(sx * 2.4, apex - 1, -3, sx * 3.2, boomY, z1 - 1, 0.32, 0.32, C(PAL.steel));
      g.beam(sx * 2.4, apex - 1, -3, sx * 3.2, boomY, hz + outreach * 0.5, 0.28, 0.28, C(PAL.steel));
    }
    g.boxC(0, boomY - 1.2, z1 - 0.6, 4.4, 1.2, 0.6, coral);
    for (let z = hz + 6; z < z1; z += 12) g.boxC(0, boomY - 2.3, z, 3.4, 0.2, 0.2, cream);
    // trolley above the hanging container (at 0.62 of the outreach)
    const tz = hz + 2 + outreach * 0.62;
    g.boxC(0, boomY - 2.9, tz, 2.2, 0.5, 2.0, C(PAL.butter));
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.beam(sx * 1.2, boomY - 3.3, tz + sz * 1.2, sx * 1.6, 22.4, tz + sz * 1.6, 0.06, 0.06, C(PAL.black));
    g.boxC(0, 22.2, tz, 6.4, 0.25, 1.4, C(PAL.butter)); // spreader
    // warning-light housings at the boom tip and the apex
    g.boxC(0, boomY + 0.25, z1 - 0.6, 0.3, 0.25, 0.3, C(PAL.black));
  }
  return g.build();
}

/** Where the hanging container sits in the crane frame (its base centre). */
export function hangingContainerPos(gauge: number, outreach: number): { y: number; z: number } {
  return { y: 19.4, z: gauge / 2 + 2 + outreach * 0.62 };
}

/** Linkspan: hinge at the origin, deck along +z (len) at y 0, width along x. */
export function linkspanGeometry(len: number, width: number): THREE.BufferGeometry {
  const g = new GB();
  const steel = C(PAL.steel);
  g.box(-width / 2, -0.6, 0, width / 2, 0, len, C(PAL.asphalt), { top: C(0x5a5d66), bottom: true });
  for (const sx of [-1, 1]) {
    g.box(sx * (width / 2) - 0.15, 0, 0, sx * (width / 2) + 0.15, 1.1, len, C(PAL.butter));
    g.box(sx * (width / 2) - 0.2, -1.6, 0.5, sx * (width / 2) + 0.2, -0.6, len - 0.5, steel);
  }
  g.box(-width / 2, -0.3, len, width / 2, 0, len + 1.4, steel); // the lip
  // chevrons
  for (let z = 2; z < len - 1; z += 3) {
    g.quad({ x: -1.2, y: 0.02, z }, { x: 0, y: 0.02, z: z + 1 }, { x: 0, y: 0.02, z: z + 1.5 }, { x: -1.2, y: 0.02, z: z + 0.5 }, C(PAL.butter), 1);
    g.quad({ x: 0, y: 0.02, z: z + 1 }, { x: 1.2, y: 0.02, z }, { x: 1.2, y: 0.02, z: z + 0.5 }, { x: 0, y: 0.02, z: z + 1.5 }, C(PAL.butter), 1);
  }
  return g.build();
}

/** Small octahedron (light bulbs: instance scale = size). */
export function bulbGeometry(): THREE.BufferGeometry {
  return new THREE.OctahedronGeometry(1, 0);
}

// ─────────────────────────────── the ferry (local adapter model, see ferry.ts) ───────────────────────────────
/**
 * Double-ended car ferry, 86 × 18 m, origin at the waterline centre, ends at z = ±43: white topsides with a coral
 * band over navy, open car deck (y = 3) with lane markings, a superstructure "island" on the starboard (+x) side
 * with a wrap-around bridge, an aqua funnel with a coral band, orange lifeboats.
 */
export function ferryGeometry(len: number, beam: number, deckY: number, draft: number): THREE.BufferGeometry {
  const g = new GB();
  const hl = len / 2;
  const hb = beam / 2;
  const white = C(PAL.white);
  const navy = C(PAL.navy);
  const red = C(PAL.antifoul);
  const coral = C(PAL.coral);
  const fr = [-1, -0.92, -0.7, 0, 0.7, 0.92, 1];
  const wr = [0.62, 0.86, 1, 1, 1, 0.86, 0.62];
  const st = fr.map((f, i) => {
    const w = hb * wr[i];
    return {
      z: f * hl,
      pts: [
        [w, deckY],
        [w, deckY - 0.5],
        [w, deckY - 1.1],
        [w * 0.99, 0.45],
        [w * 0.9, -draft * 0.6],
        [w * 0.4, -draft],
        [0, -draft],
      ] as [number, number][],
    };
  });
  const deck = C(0x5b5f68);
  g.loft(st, [white, coral, navy, red, red, red], { deck, closeStart: true, closeEnd: true });
  // lane markings
  for (const lx of [-4.2, -0.2]) {
    for (let z = -hl + 4; z < hl - 4; z += 6) g.quad({ x: lx - 0.08, y: deckY + 0.02, z }, { x: lx - 0.08, y: deckY + 0.02, z: z + 3 }, { x: lx + 0.08, y: deckY + 0.02, z: z + 3 }, { x: lx + 0.08, y: deckY + 0.02, z }, C(PAL.cream), 1);
  }
  // bulwarks along the parallel mid-body (the ends stay open for the cars)
  for (const sx of [-1, 1]) {
    g.box(sx > 0 ? hb - 0.35 : -hb, deckY, -hl * 0.68, sx > 0 ? hb : -hb + 0.35, deckY + 1.3, hl * 0.68, white);
    g.box(sx > 0 ? hb - 0.45 : -hb - 0.05, deckY + 1.3, -hl * 0.68, sx > 0 ? hb + 0.05 : -hb + 0.45, deckY + 1.42, hl * 0.68, C(PAL.cream));
  }
  // superstructure island (starboard), bridge, funnel, lifeboats, masts
  const x0 = hb * 0.3;
  const x1 = hb * 0.95;
  g.box(x0, deckY, -15, x1, deckY + 8.5, 15, white, { top: C(PAL.concrete) });
  for (const y of [deckY + 2, deckY + 5.2]) g.box(x0 - 0.02, y, -14.5, x1 + 0.02, y + 1.4, 14.5, C(PAL.glass));
  g.box(x0 - 3, deckY + 8.5, -7, x1 + 0.6, deckY + 11.5, 7, white, { top: C(PAL.concrete) });
  g.box(x0 - 3.05, deckY + 9.4, -7.05, x1 + 0.65, deckY + 10.9, 7.05, C(PAL.glass));
  g.cyl((x0 + x1) / 2 + 0.5, deckY + 8.5, -10.5, 1.6, 1.4, 6.5, 10, C(PAL.aqua), { top: true, topCol: C(PAL.black) });
  g.cyl((x0 + x1) / 2 + 0.5, deckY + 12.2, -10.5, 1.47, 1.45, 1.1, 10, coral);
  for (const z of [-9, 3, 11]) g.box(x1 + 0.1, deckY + 6.4, z - 2.6, x1 + 1.3, deckY + 7.6, z + 2.6, C(0xff8a3d));
  g.box((x0 + x1) / 2, deckY + 11.5, -0.1, (x0 + x1) / 2 + 0.2, deckY + 16, 0.1, C(PAL.steel));
  // gangway gates at both ends (little yellow posts)
  for (const sz of [-1, 1]) for (const sx of [-1, 1]) g.box(sx * hb * 0.85 - 0.2, deckY, sz * hl * 0.9 - 0.2, sx * hb * 0.85 + 0.2, deckY + 1.2, sz * hl * 0.9 + 0.2, C(PAL.butter));
  return g.build();
}

/** A deck car (4.3 m), white: the instance colour paints it. */
export function deckCarGeometry(): THREE.BufferGeometry {
  const g = new GB();
  const body = C(0xffffff);
  g.box(-0.9, 0.25, -2.15, 0.9, 1.0, 2.15, body, { side: 0.85 });
  g.box(-0.82, 1.0, -1.1, 0.82, 1.5, 0.9, body, { top: C(0xdddddd), side: 0.8 });
  g.box(-0.84, 1.05, -1.0, 0.84, 1.42, 0.8, C(0x8a9aa8));
  for (const sx of [-1, 1]) for (const sz of [-1.35, 1.35]) g.box(sx * 0.9 - 0.12, 0, sz - 0.33, sx * 0.9 + 0.12, 0.6, sz + 0.33, C(0x222222));
  return g.build();
}
