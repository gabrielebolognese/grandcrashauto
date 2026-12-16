/**
 * R05 · Stunt geometry (main thread): one shared stunt-park mesh (built once, every park is a Mesh of it) and the
 * aimed launch ramp (shared) + its per-ramp run-up deck. Frames: X = u (travel), Z = v (right of travel), Y up;
 * the object's rotation.y = atan2(−uz, ux) maps it onto the world. Collider trimeshes are collected in the same
 * frame (the collider gets the same translation + rotation, so the arrays are shared).
 */
import * as THREE from 'three';
import { AIM, LAYOUT, corkAt, groundH, rampP, type AimedRamp } from './gen';

export interface TriSpec {
  v: Float32Array;
  i: Uint32Array;
}

type V3 = [number, number, number];

const C = (hex: number): V3 => {
  const c = new THREE.Color(hex);
  return [c.r, c.g, c.b];
};

export const PAL = {
  slab: C(0xc9c3b8),
  slabEdge: C(0x9a948a),
  paint: C(0xfff4e0),
  coral: C(0xff7a6b),
  peach: C(0xffb38a),
  mint: C(0x9ee0c8),
  aqua: C(0x5cc8d6),
  lilac: C(0xb8a6e8),
  butter: C(0xffe39a),
  yellow: C(0xffd23a),
  black: C(0x2a2a30),
  steel: C(0x8f97a3),
  dirt: C(0x8a6a48),
  dirtDark: C(0x5e4630),
  red: C(0xd8342c),
  concrete: C(0xb9b3a8),
  glow: C(0x7ff6ff),
};

class Builder {
  pos: number[] = [];
  nrm: number[] = [];
  col: number[] = [];
  private tv: number[] = [];
  private ti: number[] = [];
  collide = true;

  tri(a: V3, b: V3, c: V3, k: V3): void {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (l < 1e-9) return;
    nx /= l;
    ny /= l;
    nz /= l;
    for (const p of [a, b, c]) {
      this.pos.push(p[0], p[1], p[2]);
      this.nrm.push(nx, ny, nz);
      this.col.push(k[0], k[1], k[2]);
    }
    if (this.collide) {
      const n = this.tv.length / 3;
      this.tv.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      this.ti.push(n, n + 1, n + 2);
    }
  }

  quad(a: V3, b: V3, c: V3, d: V3, k: V3): void {
    this.tri(a, b, c, k);
    this.tri(a, c, d, k);
  }

  /** Axis-aligned box (outward faces). */
  box(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, k: V3, top?: V3): void {
    const p = (x: number, y: number, z: number): V3 => [x, y, z];
    this.quad(p(x0, y1, z0), p(x0, y1, z1), p(x1, y1, z1), p(x1, y1, z0), top ?? k); // top
    this.quad(p(x0, y0, z0), p(x1, y0, z0), p(x1, y0, z1), p(x0, y0, z1), k); // bottom
    this.quad(p(x0, y0, z0), p(x0, y1, z0), p(x1, y1, z0), p(x1, y0, z0), k); // −z
    this.quad(p(x0, y0, z1), p(x1, y0, z1), p(x1, y1, z1), p(x0, y1, z1), k); // +z
    this.quad(p(x0, y0, z0), p(x0, y0, z1), p(x0, y1, z1), p(x0, y1, z0), k); // −x
    this.quad(p(x1, y0, z0), p(x1, y1, z0), p(x1, y1, z1), p(x1, y0, z1), k); // +x
  }

  /** Flat painted quad (never collides). */
  paint(x0: number, x1: number, z0: number, z1: number, y: number, k: V3): void {
    const was = this.collide;
    this.collide = false;
    this.quad([x0, y, z0], [x0, y, z1], [x1, y, z1], [x1, y, z0], k);
    this.collide = was;
  }

  /** Curved kicker along +X from (u, base) centred on z = v: top, sides down to `floor`, lip face, stripes. */
  ramp(u: number, v: number, w: number, len: number, h: number, lipDeg: number, k: V3, side: V3, base = 0, floor = 0, n = 10): void {
    const p = rampP(len, h, lipDeg);
    const z0 = v - w / 2, z1 = v + w / 2;
    const y = (x: number) => base + h * Math.pow(Math.max(0, x) / len, p);
    for (let j = 0; j < n; j++) {
      const xa = (len * j) / n, xb = (len * (j + 1)) / n;
      const ya = y(xa) + 0.03, yb = y(xb) + 0.03;
      if (j === n - 1) {
        // yellow / black lip stripes
        const S = 6;
        for (let q = 0; q < S; q++) {
          const za = z0 + ((z1 - z0) * q) / S, zb = z0 + ((z1 - z0) * (q + 1)) / S;
          this.quad([u + xa, ya, za], [u + xa, ya, zb], [u + xb, yb, zb], [u + xb, yb, za], q % 2 ? PAL.black : PAL.yellow);
        }
      } else this.quad([u + xa, ya, z0], [u + xa, ya, z1], [u + xb, yb, z1], [u + xb, yb, z0], k);
      this.quad([u + xa, floor, z0], [u + xa, ya, z0], [u + xb, yb, z0], [u + xb, floor, z0], side);
      this.quad([u + xa, floor, z1], [u + xb, floor, z1], [u + xb, yb, z1], [u + xa, ya, z1], side);
    }
    const yl = y(len) + 0.03;
    this.quad([u + len, floor, z0], [u + len, yl, z0], [u + len, yl, z1], [u + len, floor, z1], side);
  }

  trimesh(): TriSpec {
    return { v: new Float32Array(this.tv), i: new Uint32Array(this.ti) };
  }

  /** Close the current collider group (returns it) and start a new one. */
  cut(): TriSpec {
    const t = this.trimesh();
    this.tv.length = 0;
    this.ti.length = 0;
    return t;
  }

  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

export interface ParkGeo {
  geometry: THREE.BufferGeometry;
  /** slab collider half extents + centre (park frame) */
  slab: { c: V3; h: V3 };
  /** loop, half-pipe, corkscrew, everything else */
  tris: TriSpec[];
}

/** THE stunt-park mesh (one geometry for every park; ~6k triangles). */
export function buildParkGeo(): ParkGeo {
  const b = new Builder();
  const S = LAYOUT.slab;
  // ── slab (its collider is a cuboid) + paint
  b.collide = false;
  b.box(S.u0, S.u1, -0.6, 0, S.v0, S.v1, PAL.slabEdge, PAL.slab);
  for (const v of [46, 72, 98]) b.paint(S.u0 + 4, S.u1 - 4, v - 0.15, v + 0.15, 0.015, PAL.paint);
  for (let u = S.u0 + 8; u < S.u1 - 8; u += 16) b.paint(u, u + 8, 2.6, 3.0, 0.015, PAL.yellow); // frontage dashes
  // lane arrows into the loop / launch / step-up lanes
  for (const [v, k] of [[24, PAL.mint], [58, PAL.coral], [108, PAL.lilac]] as [number, V3][]) {
    for (let u = S.u0 + 10; u < (v === 24 ? LAYOUT.loop.u - 30 : v === 58 ? LAYOUT.launch.u - 12 : LAYOUT.step.u - 12); u += 14) {
      b.paint(u, u + 6, v - 0.25, v + 0.25, 0.02, k);
      b.paint(u + 5, u + 6, v - 1.2, v + 1.2, 0.02, k);
    }
  }
  // dirt pit (dark patch inside the launch lane) + berm edges
  const Pt = LAYOUT.pit;
  b.paint(Pt.u0, Pt.u1, Pt.v0, Pt.v1, 0.02, PAL.dirtDark);
  b.collide = true;

  // ── loop (helix: enters at v0, leaves at v1) + rails
  const L = LAYOUT.loop;
  const N = 84;
  const inner: V3[] = [], outer: V3[] = [], nrm: V3[] = [];
  for (let k = 0; k <= N; k++) {
    const th = (k / N) * Math.PI * 2;
    const vc = L.v0 + (L.v1 - L.v0) * (k / N);
    nrm.push([-Math.sin(th), Math.cos(th), 0]);
    inner.push([L.u + L.R * Math.sin(th), L.R - L.R * Math.cos(th) + 0.04, vc]);
    outer.push([L.u + (L.R + 0.5) * Math.sin(th), L.R - (L.R + 0.5) * Math.cos(th) + 0.04, vc]);
  }
  const hw = L.W / 2;
  const add = (p: V3, dz: number, n: V3 | null, s: number): V3 => [p[0] + (n ? n[0] * s : 0), p[1] + (n ? n[1] * s : 0), p[2] + dz];
  for (let k = 0; k < N; k++) {
    const a = inner[k], c = inner[k + 1], na = nrm[k], nc = nrm[k + 1];
    const kk = k % 6 < 3 ? PAL.mint : PAL.aqua;
    // riding surface (normal toward the centre) + rails
    b.quad(add(a, -hw, null, 0), add(a, hw, null, 0), add(c, hw, null, 0), add(c, -hw, null, 0), kk);
    b.quad(add(a, -hw, null, 0), add(c, -hw, null, 0), add(c, -hw, nc, 1.0), add(a, -hw, na, 1.0), PAL.coral);
    b.quad(add(a, hw, null, 0), add(a, hw, na, 1.0), add(c, hw, nc, 1.0), add(c, hw, null, 0), PAL.coral);
  }
  const loopTris = b.cut();
  b.collide = false;
  for (let k = 0; k < N; k++) {
    const a = outer[k], c = outer[k + 1];
    b.quad(add(a, -hw - 0.3, null, 0), add(c, -hw - 0.3, null, 0), add(c, hw + 0.3, null, 0), add(a, hw + 0.3, null, 0), PAL.steel);
    b.quad(add(inner[k], -hw, null, 0), add(a, -hw - 0.3, null, 0), add(c, -hw - 0.3, null, 0), add(inner[k + 1], -hw, null, 0), PAL.steel);
    b.quad(add(inner[k], hw, null, 0), add(inner[k + 1], hw, null, 0), add(c, hw + 0.3, null, 0), add(a, hw + 0.3, null, 0), PAL.steel);
  }
  b.collide = true;
  // ── loop frame: 4 columns, side beams at the loop's waist (holding it), top beams, a crown
  const fu = L.R + 1.3;
  for (const su of [-1, 1]) {
    for (const v of [L.frame, L.frame2]) b.box(L.u + su * fu - 0.7, L.u + su * fu + 0.7, 0, 2 * L.R + 3, v - 0.7, v + 0.7, PAL.coral);
    b.box(L.u + su * (L.R + 0.6) - 0.35, L.u + su * fu + 0.7, L.R - 0.5, L.R + 0.5, L.frame, L.frame2, PAL.steel);
    b.box(L.u + su * fu - 0.6, L.u + su * fu + 0.6, 2 * L.R + 2.2, 2 * L.R + 3.2, L.frame - 0.7, L.frame2 + 0.7, PAL.coral);
  }
  for (const v of [L.frame, L.frame2]) b.box(L.u - fu, L.u + fu, 2 * L.R + 2.2, 2 * L.R + 3.2, v - 0.6, v + 0.6, PAL.coral);
  b.box(L.u - 0.5, L.u + 0.5, 2 * L.R + 0.6, 2 * L.R + 2.2, L.frame, L.frame2, PAL.steel);
  b.box(L.u - 3, L.u + 3, 2 * L.R + 3.2, 2 * L.R + 4.6, (L.frame + L.frame2) / 2 - 3, (L.frame + L.frame2) / 2 + 3, PAL.butter);

  // ── half-pipe (extruded U profile + decks + outer walls)
  const Hp = LAYOUT.half;
  const prof: [number, number][] = [];
  const outerV = Hp.flat + Hp.r + Hp.deck;
  prof.push([-outerV, Hp.r]);
  for (let j = 0; j <= 10; j++) {
    const ph = (Math.PI / 2) * (1 - j / 10);
    prof.push([-Hp.flat - Hp.r * Math.sin(ph), Hp.r - Hp.r * Math.cos(ph)]);
  }
  for (let j = 0; j <= 10; j++) {
    const ph = (Math.PI / 2) * (j / 10);
    prof.push([Hp.flat + Hp.r * Math.sin(ph), Hp.r - Hp.r * Math.cos(ph)]);
  }
  prof.push([outerV, Hp.r]);
  for (let j = 0; j < prof.length - 1; j++) {
    const [va, ya] = prof[j], [vb, yb] = prof[j + 1];
    const k = j === 0 || j === prof.length - 2 ? PAL.concrete : (j & 1 ? PAL.lilac : PAL.peach);
    b.quad([Hp.u0, ya + 0.04, Hp.v + va], [Hp.u1, ya + 0.04, Hp.v + va], [Hp.u1, yb + 0.04, Hp.v + vb], [Hp.u0, yb + 0.04, Hp.v + vb], k);
  }
  for (const s of [-1, 1]) {
    b.box(Hp.u0, Hp.u1, 0, Hp.r + 0.04, Hp.v + s * outerV - (s > 0 ? 0 : 0.6), Hp.v + s * outerV + (s > 0 ? 0.6 : 0), PAL.concrete);
    b.box(Hp.u0, Hp.u1, Hp.r + 0.04, Hp.r + 1.1, Hp.v + s * outerV - (s > 0 ? 0.3 : 0), Hp.v + s * outerV + (s > 0 ? 0 : 0.3), PAL.coral); // coping rail
  }
  const halfTris = b.cut();
  // end caps (solid between the curve and the outer walls)
  b.collide = false;
  for (const u of [Hp.u0, Hp.u1]) {
    for (let j = 1; j < prof.length - 2; j++) {
      const [va, ya] = prof[j], [vb, yb] = prof[j + 1];
      if (Math.abs(va) <= Hp.flat && Math.abs(vb) <= Hp.flat) continue;
      const s = va < 0 ? -1 : 1;
      b.quad([u, ya, Hp.v + va], [u, yb, Hp.v + vb], [u, yb, Hp.v + s * outerV], [u, ya, Hp.v + s * outerV], PAL.concrete);
      b.quad([u, ya, Hp.v + va], [u, ya, Hp.v + s * outerV], [u, 0, Hp.v + s * outerV], [u, 0, Hp.v + va], PAL.concrete);
    }
  }
  b.collide = true;

  // ── corkscrew: a ribbon rising 5 m while it banks to 120° about its low (−v) edge
  const Ck = LAYOUT.cork;
  const NC = 24;
  const cp = { y: 0, bank: 0 };
  const eA: V3[] = [], eB: V3[] = [], nn: V3[] = [];
  for (let k = 0; k <= NC; k++) {
    const t = k / NC;
    corkAt(t, cp);
    const u = Ck.u0 + (Ck.u1 - Ck.u0) * t;
    const a: V3 = [u, cp.y + 0.05, Ck.v - Ck.W / 2];
    const sb = Math.sin(cp.bank), cb = Math.cos(cp.bank);
    eA.push(a);
    eB.push([u, a[1] + Ck.W * sb, a[2] + Ck.W * cb]);
    nn.push([0, cb, -sb]);
  }
  for (let k = 0; k < NC; k++) {
    const kk = k % 2 ? PAL.butter : PAL.coral;
    b.quad(eA[k], eB[k], eB[k + 1], eA[k + 1], kk);
    // inner rail on the low edge
    b.quad(eA[k], eA[k + 1], add(eA[k + 1], 0, nn[k + 1], 0.8), add(eA[k], 0, nn[k], 0.8), PAL.steel);
  }
  const corkTris = b.cut();
  b.collide = false;
  for (let k = 0; k < NC; k++) {
    const d = (p: V3, n: V3): V3 => [p[0] - n[0] * 0.4, p[1] - n[1] * 0.4, p[2] - n[2] * 0.4];
    b.quad(d(eA[k], nn[k]), d(eA[k + 1], nn[k + 1]), d(eB[k + 1], nn[k + 1]), d(eB[k], nn[k]), PAL.steel);
    if (k % 4 === 0 && eA[k][1] > 0.4) b.box(eA[k][0] - 0.3, eA[k][0] + 0.3, 0, eA[k][1], eA[k][2] - 0.3, eA[k][2] + 0.3, PAL.steel);
    if (k % 4 === 0 && eB[k][1] > 0.6) b.box(eB[k][0] - 0.25, eB[k][0] + 0.25, 0, eB[k][1] - 0.3, eB[k][2] - 0.25, eB[k][2] + 0.25, PAL.steel);
  }
  b.collide = true;

  // ── kickers, launch pad, landing mound, step-up
  const K1 = LAYOUT.kick1, K2 = LAYOUT.kick2, Lp = LAYOUT.launch, St = LAYOUT.step, Md = LAYOUT.mound;
  b.ramp(K1.u, K1.v, K1.w, K1.len, K1.h, K1.lip, PAL.coral, PAL.peach);
  b.ramp(K2.u, K2.v, K2.w, K2.len, K2.h, K2.lip, PAL.aqua, PAL.mint);
  b.ramp(Lp.u, Lp.v, Lp.w, Lp.len, Lp.h, Lp.lip, PAL.coral, PAL.peach);
  b.ramp(St.u, St.v, St.w, St.len, St.h, St.lip, PAL.lilac, PAL.peach);
  // landing mound (dirt): up 10 m, flat 12 m, down to the slab
  {
    const z0 = Md.v - Md.w / 2, z1 = Md.v + Md.w / 2;
    const pts: [number, number][] = [[Md.u0, 0.02], [Md.u0 + 10, Md.h], [Md.u0 + 22, Md.h], [Md.u1, 0.02]];
    for (let j = 0; j < pts.length - 1; j++) {
      const [ua, ya] = pts[j], [ub, yb] = pts[j + 1];
      b.quad([ua, ya, z0], [ua, ya, z1], [ub, yb, z1], [ub, yb, z0], j === 1 ? PAL.dirt : PAL.dirtDark);
      b.quad([ua, 0, z0], [ua, ya, z0], [ub, yb, z0], [ub, 0, z0], PAL.dirt);
      b.quad([ua, 0, z1], [ub, 0, z1], [ub, yb, z1], [ua, ya, z1], PAL.dirt);
    }
  }
  // step-up platform (6 m) + down ramp
  b.box(St.pu0, St.pu1, 0, St.ph, St.pv0, St.pv1, PAL.concrete, PAL.lilac);
  {
    const z0 = St.pv0, z1 = St.pv1;
    b.quad([St.pu1, St.ph, z0], [St.pu1, St.ph, z1], [St.du1, 0.03, z1], [St.du1, 0.03, z0], PAL.peach);
    b.quad([St.pu1, 0, z0], [St.pu1, St.ph, z0], [St.du1, 0.03, z0], [St.du1, 0, z0], PAL.concrete);
    b.quad([St.pu1, 0, z1], [St.du1, 0, z1], [St.du1, 0.03, z1], [St.pu1, St.ph, z1], PAL.concrete);
  }
  // pit berms
  for (const z of [Pt.v0 - 1.2, Pt.v1]) b.box(Pt.u0, Pt.u1, 0, 0.9, z, z + 1.2, PAL.dirt);
  // entrance pylons by the road (no text: colour bands)
  for (const u of [S.u0 + 6, S.u1 - 6]) {
    b.box(u - 0.6, u + 0.6, 0, 9, 4, 5.2, PAL.coral);
    b.box(u - 0.8, u + 0.8, 9, 10.4, 3.8, 5.4, PAL.butter);
  }
  const miscTris = b.cut();

  return {
    geometry: b.geometry(),
    slab: { c: [(S.u0 + S.u1) / 2, -0.3, (S.v0 + S.v1) / 2], h: [(S.u1 - S.u0) / 2, 0.3, (S.v1 - S.v0) / 2] },
    tris: [loopTris, halfTris, corkTris, miscTris],
  };
}

// ─────────────────────────────── aimed ramp ───────────────────────────────
/** Charge positions of a rigged ramp (ramp frame: origin = toe), in firing order (back → lip). */
export const CHARGES: [number, number][] = [
  [-60, -7], [-60, 7], [-25, -7], [-25, 7], [8, -7], [8, 7], [30, -7], [30, 7], [52, -7], [52, 7], [72, -7], [72, 7],
];

export interface AimRampGeo {
  geometry: THREE.BufferGeometry;
  tris: TriSpec;
}

/** The launch ramp (shared): 80 m, 20 m high, lip 30°, with a skirt 16 m below the toe level. */
export function buildAimRampGeo(): AimRampGeo {
  const b = new Builder();
  const w = AIM.w;
  b.ramp(0, 0, w, AIM.len, AIM.h, AIM.lipDeg, PAL.coral, PAL.concrete, 0, -16, 16);
  // side walls (kerbs) along the ramp so a car at speed stays on
  const p = rampP(AIM.len, AIM.h, AIM.lipDeg);
  for (let j = 0; j < 16; j++) {
    const xa = (AIM.len * j) / 16, xb = (AIM.len * (j + 1)) / 16;
    const ya = AIM.h * Math.pow(xa / AIM.len, p) + 0.03, yb = AIM.h * Math.pow(xb / AIM.len, p) + 0.03;
    for (const s of [-1, 1]) {
      const z = s * (w / 2);
      b.quad([xa, ya, z], [xb, yb, z], [xb, yb + 0.7, z], [xa, ya + 0.7, z], s > 0 ? PAL.yellow : PAL.yellow);
    }
  }
  // lattice towers under the lip (looks: steel trusses)
  for (const x of [AIM.len - 2, AIM.len * 0.66]) for (const s of [-1, 1]) b.box(x - 0.8, x + 0.8, -16, AIM.h * Math.pow(x / AIM.len, p), s * (w / 2) - 0.8 * s - 0.8, s * (w / 2) - 0.8 * s + 0.8, PAL.steel);
  return { geometry: b.geometry(), tris: b.trimesh() };
}

/** The charges of a rigged ramp (red drums), one shared geometry. */
export function buildChargesGeo(): THREE.BufferGeometry {
  const b = new Builder();
  b.collide = false;
  const p = rampP(AIM.len, AIM.h, AIM.lipDeg);
  for (const [x, z] of CHARGES) {
    const y = x > 0 ? AIM.h * Math.pow(x / AIM.len, p) : -AIM.grade * 0;
    b.box(x - 0.6, x + 0.6, y, y + 1.3, z - 0.6, z + 0.6, PAL.red, PAL.black);
  }
  return b.geometry();
}

/** The run-up deck of one ramp (its own geometry: piers follow the ground). */
export function buildRunGeo(r: AimedRamp): AimRampGeo {
  const b = new Builder();
  b.collide = false; // the deck + kerbs collide as cuboids (Stunts.buildAim); only the entry wedge is a trimesh
  const w = AIM.w / 2;
  const y = (u: number) => -r.grade * u; // u ≤ 0 behind the toe
  const N = 30;
  const step = AIM.run / N;
  for (let j = 0; j < N; j++) {
    const ua = -AIM.run + j * step, ub = ua + step;
    const ya = y(ua), yb = y(ub);
    b.quad([ua, ya, -w], [ua, ya, w], [ub, yb, w], [ub, yb, -w], j % 2 ? PAL.slab : PAL.concrete);
    for (const s of [-1, 1]) b.quad([ua, ya, s * w], [ub, yb, s * w], [ub, yb + 0.7, s * w], [ua, ya + 0.7, s * w], j % 2 ? PAL.coral : PAL.paint);
  }
  // turbo-refill chevrons (glow paint) every 40 m, aimed at the lip
  for (let u = -AIM.run + 30; u < -10; u += 40) {
    const yy = y(u) + 0.03;
    for (const s of [-1, 1]) b.quad([u, yy, 0], [u - 3, yy, s * 4.5], [u - 4.2, yy, s * 4.5], [u - 1.2, yy, 0], PAL.glow);
  }
  // deck underside + piers to the ground
  for (let j = 0; j < N; j++) {
    const ua = -AIM.run + j * step, ub = ua + step;
    b.quad([ua, y(ua) - 0.8, -w], [ub, y(ub) - 0.8, -w], [ub, y(ub) - 0.8, w], [ua, y(ua) - 0.8, w], PAL.steel);
    for (const s of [-1, 1]) b.quad([ua, y(ua) - 0.8, s * w], [ua, y(ua), s * w], [ub, y(ub), s * w], [ub, y(ub) - 0.8, s * w], PAL.concrete);
  }
  for (let u = -AIM.run + 15; u < -5; u += 30) {
    const ax = r.toeX + r.dx * u, az = r.toeZ + r.dz * u;
    const gy = groundH(ax, az) - r.toeY;
    const top = y(u) - 0.8;
    if (top - gy < 0.6) continue;
    b.box(u - 0.8, u + 0.8, gy - 1.5, top, -3.5, 3.5, PAL.concrete);
  }
  // entry wedge from the ground up to the deck start
  b.collide = true;
  const u0 = -AIM.run;
  const gy0 = groundH(r.toeX + r.dx * u0, r.toeZ + r.dz * u0) - r.toeY;
  const gap = y(u0) - gy0;
  if (gap > 0.1) {
    const wl = Math.max(4, gap * 9);
    b.quad([u0 - wl, gy0, -w], [u0 - wl, gy0, w], [u0, y(u0), w], [u0, y(u0), -w], PAL.concrete);
  }
  return { geometry: b.geometry(), tris: b.cut() };
}
