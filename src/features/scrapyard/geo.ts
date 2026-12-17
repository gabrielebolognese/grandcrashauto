import * as THREE from 'three';
import { Geo } from '../cranes/geo';
import { Rng } from '../../core/rng';
import type { YardLayout } from './layout';

/**
 * T6-N01 · Scrapyard geometry. Statics are merged per site in the site frame (u = X, v = Z, y up from the pad top):
 * ONE vertex-coloured mesh for everything solid, ONE emissive mesh (lamps, beacons, the gate sign). Slabs and cubes
 * are white-painted (vertex colour 1 = paint) so the instance colour paints them.
 */

export const C = {
  gravel: 0x9c9384,
  dirt: 0x7d7364,
  aisle: 0x6e6a63,
  rust: 0xa5582f,
  rust2: 0x8a4a2a,
  sheet: 0x7f8c84,
  sheet2: 0x6b7f8f,
  steel: 0x5b6068,
  dark: 0x2c2e33,
  grey: 0x9aa0a8,
  yellow: 0xffc93c,
  black: 0x202124,
  concrete: 0xb3ab9f,
  red: 0xd9473a,
  rubber: 0x1d1e21,
  belt: 0x2a2b2e,
  cream: 0xfff4e0,
};

// ─────────────────────────────── slab (a flattened car) ───────────────────────────────
/** Origin = box centre; length along X (4.2), height Y (1.1), width Z (1.6). Vertex colour 1 = paint. */
export function slabGeo(L: number, H: number, W: number): THREE.BufferGeometry {
  const g = new Geo();
  const P = 0xffffff, P2 = 0xd8d8d8, GL = 0x26292e, TY = 0x151517, BM = 0x4a4c50, RU = 0x9a6a4a;
  const y0 = -H / 2;
  g.box(L, H * 0.5, W, 0, y0 + H * 0.25, 0, P); // the squashed lower body
  g.box(L * 0.98, H * 0.08, W * 0.97, 0, y0 + H * 0.54, 0, GL); // what is left of the windows
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.03, 0, -0.05));
  g.box(L * 0.56, H * 0.3, W * 0.92, -L * 0.04, y0 + H * 0.73, 0, P2, q); // the roof, folded down and tilted
  const q2 = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.08, 0, 0.12));
  g.box(L * 0.26, H * 0.16, W * 0.9, L * 0.33, y0 + H * 0.62, 0.02, P, q2); // the hood, buckled up
  g.box(L * 0.2, H * 0.13, W * 0.9, -L * 0.37, y0 + H * 0.6, -0.02, P2); // the boot lid
  // flattened wheels, bumpers, a rust streak
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) g.cyl(0.33, 0.24, sx * L * 0.32, y0 + 0.17, sz * (W / 2 - 0.08), TY, 8, 'z');
    g.box(0.12, H * 0.2, W * 0.96, sx * (L / 2 - 0.02), y0 + H * 0.2, 0, BM);
  }
  g.box(L * 0.3, H * 0.12, 0.02, L * 0.1, y0 + H * 0.3, W / 2 + 0.005, RU);
  g.box(L * 0.22, H * 0.1, 0.02, -L * 0.2, y0 + H * 0.22, -W / 2 - 0.005, RU);
  return g.build();
}

export function slabLowGeo(L: number, H: number, W: number): THREE.BufferGeometry {
  return new Geo().box(L, H, W, 0, 0, 0, 0xe0e0e0).build();
}

// ─────────────────────────────── crushed cube ───────────────────────────────
/** A crushed-car cube of edge `s`, origin = centre: creased steel (dented faces), glass and tyre bits pressed in. */
export function cubeGeo(s: number, seed = 7): THREE.BufferGeometry {
  const box = new THREE.BoxGeometry(s, s, s, 4, 4, 4).toNonIndexed();
  box.deleteAttribute('uv');
  const pos = box.getAttribute('position') as THREE.BufferAttribute;
  const n = pos.count;
  const col = new Float32Array(n * 3);
  // dents: hash the (rounded) vertex position so shared corners move together (no cracks)
  const hash = (x: number, y: number, z: number) => {
    const h = Math.sin(x * 127.1 + y * 311.7 + z * 74.7 + seed * 13.3) * 43758.5453;
    return h - Math.floor(h);
  };
  const r = s / 2;
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const kx = Math.round(x * 100), ky = Math.round(y * 100), kz = Math.round(z * 100);
    const h = hash(kx, ky, kz);
    const edge = Math.abs(x) > r * 0.99 || Math.abs(y) > r * 0.99 || Math.abs(z) > r * 0.99 ? 1 : 0;
    const inK = (h - 0.5) * 0.1 * s * edge;
    const len = Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) || 1;
    pos.setXYZ(i, x - (x / len) * inK * (Math.abs(x) > r * 0.99 ? 1 : 0.2), y - (y / len) * inK * (Math.abs(y) > r * 0.99 ? 1 : 0.2), z - (z / len) * inK * (Math.abs(z) > r * 0.99 ? 1 : 0.2));
    const h2 = hash(kz + 3, kx - 5, ky + 9);
    let c = 0.72 + h * 0.3;
    let cr = c, cg = c, cb = c;
    if (h2 > 0.9) cr = cg = cb = 0.1; // tyre rubber pressed in
    else if (h2 > 0.82) (cr = 0.18), (cg = 0.22), (cb = 0.26); // smashed glass
    else if (h2 < 0.06) (cr = 0.62), (cg = 0.4), (cb = 0.28); // rust
    col[i * 3] = cr;
    col[i * 3 + 1] = cg;
    col[i * 3 + 2] = cb;
  }
  box.setAttribute('color', new THREE.BufferAttribute(col, 3));
  box.computeVertexNormals();
  box.computeBoundingSphere();
  box.computeBoundingBox();
  return box;
}

// ─────────────────────────────── fuel drum ───────────────────────────────
export function drumGeo(): THREE.BufferGeometry {
  return new Geo()
    .cyl(0.3, 0.88, 0, 0.44, 0, 0xffffff, 10)
    .cyl(0.31, 0.04, 0, 0.3, 0, 0x8a8a8a, 10)
    .cyl(0.31, 0.04, 0, 0.6, 0, 0x8a8a8a, 10)
    .box(0.12, 0.03, 0.12, 0.12, 0.885, 0.05, 0x303030)
    .build();
}

// ─────────────────────────────── statics of one yard ───────────────────────────────
export interface YardStatics {
  solid: THREE.BufferGeometry;
  glow: THREE.BufferGeometry;
  /** The shredder plinth, hopper and ramp (its own mesh: it can blow up). */
  shredder: THREE.BufferGeometry;
}

/** Everything that never moves, site frame. `skirt` = how far the pad reaches down (hides uneven terrain). */
export function yardStatics(L: YardLayout, seed: number, skirt: number, ramps: [number, number]): YardStatics {
  const g = new Geo();
  const e = new Geo();
  const R = Rng.from(seed, 0x9e0);
  const w = L.W / 2, d = L.D / 2;
  // pad + aisle + tyre tracks + oil stains
  g.box(L.W + 1, skirt, L.D + 1, 0, -skirt / 2, 0, C.gravel);
  g.box(L.W + 1, 0.02, L.aisle * 2, 0, 0.01, 0, C.aisle);
  for (let i = 0; i < 26; i++) {
    const s = R.range(1.5, 5);
    g.box(s, 0.015, s * R.range(0.4, 1), R.range(-w + 5, w - 5), 0.02, R.range(-d + 5, d - 5), R.chance(0.5) ? C.dirt : 0x4d4842);
  }
  // gate ramps (pad above the outside ground)
  for (let k = 0; k < 2; k++) {
    const h = ramps[k];
    if (h < 0.12) continue;
    const len = Math.max(4, h * 5);
    const sx = k ? 1 : -1;
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), sx * -Math.atan2(h, len));
    g.box(Math.sqrt(len * len + h * h), 0.4, 13, sx * (w + len / 2), h / 2 - 0.2, 0, C.concrete, q);
  }
  // corrugated fence: patchwork sheets, posts, a gate gap at both ends of the aisle
  const gate = 6.5;
  const fenceH = 3;
  const fenceSide = (ax: number, az: number, bx: number, bz: number) => {
    const len = Math.sqrt((bx - ax) ** 2 + (bz - az) ** 2);
    const n = Math.max(1, Math.round(len / 2.6));
    const yaw = Math.atan2(bx - ax, bz - az);
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n;
      const x = ax + (bx - ax) * t, z = az + (bz - az) * t;
      const c = R.pick([C.sheet, C.sheet2, C.rust, C.rust2, C.sheet, 0x8b8f86]);
      const hh = fenceH + R.range(-0.25, 0.15);
      g.box(0.06, hh, len / n + 0.05, x, hh / 2, z, c, q);
      if (i % 2 === 0) g.box(0.12, fenceH + 0.3, 0.12, ax + ((bx - ax) * i) / n, (fenceH + 0.3) / 2, az + ((bz - az) * i) / n, C.dark);
    }
  };
  fenceSide(-w, -d, w, -d);
  fenceSide(-w, d, w, d);
  fenceSide(-w, -d, -w, -gate);
  fenceSide(-w, gate, -w, d);
  fenceSide(w, -d, w, -gate);
  fenceSide(w, gate, w, d);
  // gate arches with a sign (lit at night) on both ends
  for (const sx of [-1, 1]) {
    const x = sx * w;
    for (const sz of [-1, 1]) g.box(0.5, 7, 0.5, x, 3.5, sz * gate, C.steel);
    g.box(0.6, 0.6, gate * 2 + 0.5, x, 7, 0, C.steel);
    g.box(0.2, 1.6, 8, x - sx * 0.25, 6, 0, C.dark);
    e.box(0.08, 1.1, 7.2, x - sx * 0.38, 6, 0, 0xff8a3c);
    for (let i = 0; i < 5; i++) e.box(0.1, 0.18, 0.9, x - sx * 0.44, 6, -2.8 + i * 1.4, 0xfff1c0);
  }
  // floodlight masts
  for (const m of L.masts) {
    g.cyl(0.18, 14, m.u, 7, m.v, C.grey, 6);
    g.box(2.2, 0.3, 0.6, m.u, 14.1, m.v, C.dark);
    for (let i = 0; i < 3; i++) e.box(0.55, 0.12, 0.45, m.u - 0.7 + i * 0.7, 13.9, m.v, 0xfff3d6);
  }
  // cabins
  for (const c of L.cabins) {
    g.box(6, 2.6, 2.5, c.u, 1.3 + 0.3, c.v, R.pick([C.cream, 0x9ee0c8, 0xffb38a]));
    g.box(6.1, 0.15, 2.6, c.u, 2.95, c.v, C.dark);
    g.box(6.0, 0.3, 2.4, c.u, 0.15, c.v, C.dark);
    for (let i = 0; i < 2; i++) g.box(1.2, 0.8, 0.05, c.u - 1.5 + i * 3, 1.9, c.v + 1.27, 0x3d6b78);
    g.box(0.9, 2.0, 0.05, c.u + 2.2, 1.3, c.v + 1.27, C.steel);
    e.box(0.25, 0.25, 0.06, c.u + 2.2, 2.5, c.v + 1.3, 0xffd27a);
  }
  crusherStatics(g, e, L);
  const sg = new Geo();
  shredderStatics(sg, e, L);
  tyreMountain(g, L, R);
  craneBase(g, L);
  return { solid: g.build(), glow: e.build(), shredder: sg.build() };
}

function hazard(g: Geo, u: number, y: number, v: number, len: number, alongU: boolean, h = 0.25): void {
  const n = Math.max(2, Math.round(len / 0.5));
  for (let i = 0; i < n; i++) {
    const t = -len / 2 + (i + 0.5) * (len / n);
    const c = i % 2 ? C.black : C.yellow;
    if (alongU) g.box(len / n, h, 0.06, u + t, y, v, c);
    else g.box(0.06, h, len / n, u, y, v + t, c);
  }
}

function crusherStatics(g: Geo, e: Geo, L: YardLayout): void {
  const { u, v } = L.crusher;
  // bed plate (flush), side walls, back ram wall, 4 frame columns, crosshead, cylinder housings
  g.box(3.2, 0.06, 6.2, u, 0.03, v, 0x6a6e74);
  for (const s of [-1, 1]) {
    g.box(0.8, 3.4, 6.4, u + s * 2.0, 1.7, v, C.steel);
    hazard(g, u + s * 1.58, 3.1, v, 6.2, false);
    g.box(0.7, 6.4, 0.7, u + s * 2.0, 3.2, v - 3.0, C.yellow);
    g.box(0.7, 6.4, 0.7, u + s * 2.0, 3.2, v + 3.0, C.yellow);
  }
  g.box(4.9, 0.9, 7.2, u, 6.8, v, C.yellow);
  for (const s of [-1, 1]) g.cyl(0.45, 1.6, u, 7.9, v + s * 1.6, C.steel, 10);
  g.box(3.2, 1.6, 0.5, u, 0.8, v + 3.25, C.dark); // back ram plate
  g.box(5.0, 0.12, 0.5, u, 6.3, v - 3.4, C.black);
  hazard(g, u, 6.3, v - 3.66, 5, true, 0.3);
  // control box with a mushroom button
  const cb = L.crusherBox;
  g.box(0.9, 1.3, 0.6, cb.u, 0.65, cb.v, C.yellow);
  g.cyl(0.05, 1.3, cb.u, 0.65, cb.v - 0.2, C.dark, 5);
  e.cyl(0.14, 0.12, cb.u, 1.36, cb.v, C.red, 10);
  e.box(0.2, 0.2, 0.2, u + 2.0, 7.4, v - 3.0, 0xff9a2a); // beacon
  // conveyor: frame, rollers, belt, a catch bin at the end
  const b = L.belt;
  const len = b.v1 - b.v0;
  const mid = (b.v0 + b.v1) / 2;
  for (const s of [-1, 1]) g.box(0.2, 0.35, len, u + s * 1.15, b.y - 0.1, mid, C.yellow);
  g.box(2.1, 0.08, len, u, b.y, mid, C.belt);
  for (let i = 0; i <= len; i += 2) for (const s of [-1, 1]) g.box(0.15, b.y - 0.1, 0.15, u + s * 1.1, (b.y - 0.1) / 2, b.v0 + i, C.steel);
  for (const s of [-1, 1]) g.box(0.25, 1.6, 4, u + s * 2.2, 0.8, b.v1 + 2, C.rust2);
  g.box(4.6, 1.6, 0.25, u, 0.8, b.v1 + 4, C.rust2);
}

function shredderStatics(g: Geo, e: Geo, L: YardLayout): void {
  const S = L.shredder;
  const { u, v, top, hu, hv, pu, pv } = S;
  // plinth around the hole (4 blocks) + the pit floor under the rotors
  g.box(pu * 2, top, pv - hv, u, top / 2, v - (pv + hv) / 2, C.concrete);
  g.box(pu * 2, top, pv - hv, u, top / 2, v + (pv + hv) / 2, C.concrete);
  g.box(pu - hu, top, hv * 2, u - (pu + hu) / 2, top / 2, v, C.concrete);
  g.box(pu - hu, top, hv * 2, u + (pu + hu) / 2, top / 2, v, C.concrete);
  g.box(hu * 2, 2.6, hv * 2, u, 1.3, v, C.dark);
  hazard(g, u, top + 0.02, v + hv + 0.3, hu * 2, true, 0.04);
  // hopper: flared steel walls on three sides (the ramp side is open with a lip)
  const qa = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.35);
  const qb = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -0.35);
  const qc = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.35);
  g.box(0.25, 3, hv * 2 + 1.4, u - hu - 0.5, top + 1.4, v, C.rust, qa);
  g.box(0.25, 3, hv * 2 + 1.4, u + hu + 0.5, top + 1.4, v, C.rust, qb);
  g.box(hu * 2 + 1.4, 3, 0.25, u, top + 1.4, v - hv - 0.5, C.rust2, qc);
  g.box(hu * 2, 0.3, 0.3, u, top + 0.15, v + hv + 0.1, C.yellow);
  // rotor bearings + motor housings on the sides, side chute (+u)
  for (const s of [-1, 1]) {
    g.box(0.6, 1.4, hv * 2 + 0.4, u + s * (hu + 0.3), top - 2.4, v, C.steel);
    g.box(1.6, 1.8, 2.4, u + s * (hu + 2.6), top + 0.9, v - 3.4, 0x4f8a6e);
  }
  const qch = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -0.5);
  g.box(3.2, 0.15, 2.4, u + pu + 1.2, 2.4, v, C.rust, qch);
  for (const s of [-1, 1]) g.box(3.2, 0.7, 0.12, u + pu + 1.2, 2.75, v + s * 1.2, C.rust, qch);
  // ramp up from the aisle
  const R = L.ramp;
  const rl = R.foot - R.head;
  const slope = Math.atan2(top, rl);
  const qr = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), slope); // +Z (toward the aisle) goes down
  const hyp = Math.sqrt(rl * rl + top * top);
  g.box(R.w, 0.5, hyp, R.u, top / 2 - 0.25 * Math.cos(slope), (R.foot + R.head) / 2, 0x8f8a80, qr);
  for (const s of [-1, 1]) g.box(0.25, 0.9, hyp, R.u + s * (R.w / 2 + 0.1), top / 2 + 0.2, (R.foot + R.head) / 2, C.yellow, qr);
  // walls under the ramp (so it reads as solid)
  for (const s of [-1, 1]) g.box(0.3, top * 0.5, rl * 0.5, R.u + s * (R.w / 2 - 0.2), top * 0.25, R.head + rl * 0.25, C.concrete);
  // control box by the ramp foot + beacons
  const sb = L.shredBox;
  g.box(0.9, 1.3, 0.6, sb.u, 0.65, sb.v, C.yellow);
  e.cyl(0.14, 0.12, sb.u, 1.36, sb.v, C.red, 10);
  for (const s of [-1, 1]) e.box(0.25, 0.25, 0.25, u + s * (pu - 0.4), top + 0.2, v - pv + 0.4, 0xff9a2a);
}

function tyreMountain(g: Geo, L: YardLayout, R: Rng): void {
  const T = L.tyres;
  const cone = new THREE.ConeGeometry(T.r, T.h, 14, 3);
  cone.translate(T.u, T.h / 2, T.v);
  // jitter the cone so it reads as a heap
  const p = cone.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    const y = p.getY(i);
    if (y < 0.2 || y > T.h - 0.2) continue;
    const k = Math.sin(p.getX(i) * 1.7 + p.getZ(i) * 2.3) * 0.5;
    p.setXYZ(i, p.getX(i) + k * 0.6, y + k * 0.4, p.getZ(i) - k * 0.5);
  }
  g.add(cone, C.rubber);
  // loose tyres on the slopes and around the foot
  for (let i = 0; i < 46; i++) {
    const a = R.range(0, Math.PI * 2);
    const t = R.range(0.05, 1.05);
    const rr = T.r * t;
    const y = Math.max(0.2, T.h * (1 - t) + 0.1);
    const tor = new THREE.TorusGeometry(0.36, 0.13, 5, 9);
    tor.rotateX(R.range(0.6, 1.8));
    tor.rotateY(R.range(0, 3));
    tor.translate(T.u + Math.cos(a) * rr, y, T.v + Math.sin(a) * rr);
    g.add(tor, R.chance(0.15) ? 0x3a3a3d : C.rubber);
  }
}

function craneBase(g: Geo, L: YardLayout): void {
  const c = L.crane;
  g.box(4.4, 0.8, 4.4, c.u, 0.4, c.v, C.concrete);
  g.lattice(0.8, 22, 1.9, 1.7, 0.18, 0.07, C.yellow, c.u, c.v);
  // a ladder cage and a little site office at the foot
  g.box(0.6, 21, 0.06, c.u + 1.1, 11.3, c.v + 1.05, C.grey);
}
