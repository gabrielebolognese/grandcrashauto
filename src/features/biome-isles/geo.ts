import * as THREE from 'three';
import { Rng } from '../../core/rng';
import { noiseFor, sstep } from '../../terrain/gen/noise';
import { ISLES_PAL } from '../../terrain/biomes/defs/b15-isles';
import { ISLE, rimR, type IsleRec } from './layout';

/**
 * B15 · isle meshes (main thread, built in ctx.tasks slices). Isle-LOCAL frame: origin at (ax, top, az), NO yaw (the
 * mesh / body carry the yaw), +y up. Local polar (cos θ, sin θ) on (x, z).
 *  - Top: a polar grid (rings × sectors, centre vertex) over a gentle mesa: dome + soft hills, a rock lip at the rim.
 *  - Underside: an inverted jagged cone (rings shrinking to a tip at −depth), rock → dark underside, moss near the rim;
 *    hanging roots and stalactites (deco, no collider). The inverted pyramid (kind 2) is cut smooth and square-ish.
 *  - Deco: dirt roads from the bridge pads to the middle, stream ribbons to the waterfalls, cottages, the Chain
 *    Cathedral's chapel (kind 1), a stone arch (kind 3), a lighthouse on isles above 1,380 m (High Isle).
 *  - Collider data: the shell + buildings + arch (trimesh, same frame).
 */

const C = new THREE.Color();
function lin(hex: number): [number, number, number] {
  C.setHex(hex);
  return [C.r, C.g, C.b];
}
const GRASS = lin(ISLES_PAL.grass);
const GRASS2 = lin(0x9ad07a);
const WOOD = lin(0x5f9a4a);
const FLOWER = lin(ISLES_PAL.flowers);
const ROCK = lin(ISLES_PAL.rock);
const ROCK2 = lin(0x9a8a74);
const UNDER = lin(ISLES_PAL.underside);
const MOSS = lin(ISLES_PAL.moss);
const ROOTS = lin(ISLES_PAL.roots);
const ROAD = lin(0xc8a878);
const WATER = lin(0x8fd8f0);
const WALLS = [lin(0xfff4e0), lin(0xffb38a), lin(0x9ee0c8), lin(0xf3dcb2)];
const ROOF = lin(0xff7a6b);
const ROOF2 = lin(0x7a5a8a);
const WHITE = lin(0xf4f0ea);
const RED = lin(0xd04a3a);
const LAMP = lin(0xfff0a0);
const STONE = lin(0xd8ccb8);
const TRUNK = lin(0x7a5a3a);
const LEAF = lin(0x5a9a48);
const LEAF2 = lin(0x78b858);

class Buf {
  pos: number[] = [];
  col: number[] = [];
  idx: number[] = [];
  v(x: number, y: number, z: number, c: readonly number[], k = 1): number {
    this.pos.push(x, y, z);
    this.col.push(c[0] * k, c[1] * k, c[2] * k);
    return this.pos.length / 3 - 1;
  }
  tri(a: number, b: number, c: number): void {
    this.idx.push(a, b, c);
  }
  quad(a: number, b: number, c: number, d: number): void {
    this.idx.push(a, b, c, a, c, d);
  }
  /** Oriented box: centre, half sizes, yaw about Y. */
  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, yaw: number, c: readonly number[], top?: readonly number[]): void {
    const cs = Math.cos(yaw);
    const sn = Math.sin(yaw);
    const P = (x: number, y: number, z: number, col: readonly number[]) => this.v(cx + x * cs + z * sn, cy + y, cz - x * sn + z * cs, col);
    const tc = top ?? c;
    // 6 faces, own vertices (flat colours)
    const f = (pts: number[][], col: readonly number[]) => {
      const a = P(pts[0][0], pts[0][1], pts[0][2], col);
      const b = P(pts[1][0], pts[1][1], pts[1][2], col);
      const d = P(pts[2][0], pts[2][1], pts[2][2], col);
      const e = P(pts[3][0], pts[3][1], pts[3][2], col);
      this.quad(a, b, d, e);
    };
    f([[-hx, hy, -hz], [-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz]], tc);
    f([[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]], c);
    f([[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]], c);
    f([[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]], c);
    f([[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]], c);
    f([[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]], c);
  }
  /** Cone / frustum from (x, y0, z) to height h (negative = hanging), radii r0 → r1, n sides. */
  cone(x: number, y0: number, z: number, h: number, r0: number, r1: number, n: number, c0: readonly number[], c1: readonly number[], rot = 0): void {
    const base = this.pos.length / 3;
    for (let s = 0; s < n; s++) {
      const a = rot + (s / n) * Math.PI * 2;
      this.v(x + Math.cos(a) * r0, y0, z + Math.sin(a) * r0, c0);
    }
    if (r1 <= 0.01) {
      const tip = this.v(x, y0 + h, z, c1);
      for (let s = 0; s < n; s++) {
        const s1 = (s + 1) % n;
        if (h < 0) this.tri(base + s, base + s1, tip);
        else this.tri(base + s1, base + s, tip);
      }
      return;
    }
    for (let s = 0; s < n; s++) {
      const a = rot + (s / n) * Math.PI * 2;
      this.v(x + Math.cos(a) * r1, y0 + h, z + Math.sin(a) * r1, c1);
    }
    for (let s = 0; s < n; s++) {
      const s1 = (s + 1) % n;
      if (h < 0) this.quad(base + s, base + s1, base + n + s1, base + n + s);
      else this.quad(base + s1, base + s, base + n + s, base + n + s1);
    }
    // cap
    const cap = this.v(x, y0 + h, z, c1);
    for (let s = 0; s < n; s++) {
      const s1 = (s + 1) % n;
      if (h < 0) this.tri(base + n + s1, cap, base + n + s);
      else this.tri(base + n + s, cap, base + n + s1);
    }
  }
  append(o: Buf): void {
    const off = this.pos.length / 3;
    for (const p of o.pos) this.pos.push(p);
    for (const c of o.col) this.col.push(c);
    for (const i of o.idx) this.idx.push(i + off);
  }
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setIndex(this.idx);
    g.computeVertexNormals();
    g.computeBoundingSphere();
    return g;
  }
}

/** Local top height (m, relative to the isle's top level) at local (x, z). */
export function topH(I: IsleRec, x: number, z: number): number {
  const n = noiseFor(I.seed & 0xffff);
  const th = Math.atan2(z, x);
  const rim = rimR(I, th);
  const rho = Math.min(1.2, Math.sqrt(x * x + z * z) / rim);
  if (I.kind === 2) return 1 - 2.5 * sstep(0.9, 1, rho);
  const amp = Math.min(11, I.R * 0.05);
  const hills = amp * n.fbm(x / (I.R * 0.55) + 3.7, z / (I.R * 0.55) - 1.3, 2) * (1 - rho * rho * 0.7);
  const dome = I.R * 0.035 * (1 - rho * rho);
  return dome + hills - 3.5 * sstep(0.88, 1, rho);
}

export interface FallDef {
  /** Local rim point (top) and outward angle θ (local polar). */
  x: number;
  y: number;
  z: number;
  th: number;
  width: number;
  len: number;
}

/** The waterfalls of an isle (pure: placement from the record only). */
export function fallsOf(I: IsleRec): FallDef[] {
  const out: FallDef[] = [];
  if (I.falls <= 0) return out;
  const rng = Rng.from(I.seed, 71);
  let th = rng.next() * Math.PI * 2;
  for (let f = 0; f < I.falls; f++) {
    th += (Math.PI * 2) / I.falls + (rng.next() - 0.5) * 0.9;
    const r = rimR(I, th) * 0.985;
    const x = Math.cos(th) * r;
    const z = Math.sin(th) * r;
    const width = 6 + Math.min(26, I.R * 0.09) * (0.5 + rng.next() * 0.5);
    const len = Math.max(220, Math.min(900, (I.top - ISLE.sea - 60) * (0.45 + 0.45 * rng.next())));
    out.push({ x, y: topH(I, x, z) - 0.6, z, th, width, len });
  }
  return out;
}

/** Local angle (isle frame) of a world direction (dx, dz) for an isle with this yaw (mesh.rotation.y = yaw). */
export function localAngle(yaw: number, dx: number, dz: number): number {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  return Math.atan2(dx * s + dz * c, dx * c - dz * s);
}

/** World offset of an isle-local point (x, z) under a yaw (three's rotation.y). */
export function toWorld(yaw: number, x: number, z: number, out: { x: number; z: number }): { x: number; z: number } {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  out.x = x * c + z * s;
  out.z = -x * s + z * c;
  return out;
}

export interface IsleBuild {
  geo: THREE.BufferGeometry;
  colVerts: Float32Array;
  colIdx: Uint32Array;
  /** x, y, z, scale, yaw per tree (local). */
  trees: Float32Array;
  nTrees: number;
  /** B15-b cottages (instanced, they slide off a tilting isle): x, base y, z, half w, half h, half d, yaw, wall colour. */
  houses: Float32Array;
  nHouses: number;
  /** x, y, z per chain anchor (local, on the underside). */
  anchors: Float32Array;
  tris: number;
}

/** Chain anchor angles (local) of an isle: evenly spread with a little jitter. */
export function anchorAngles(I: IsleRec): number[] {
  const rng = Rng.from(I.seed, 73);
  const a0 = rng.next() * Math.PI * 2;
  const out: number[] = [];
  for (let c = 0; c < I.chains; c++) out.push(a0 + (c / I.chains) * Math.PI * 2 + (rng.next() - 0.5) * (2.4 / I.chains));
  return out;
}

/** Local anchor point of chain angle th (underside, 35 % down). */
export function anchorLocal(I: IsleRec, th: number, out: THREE.Vector3): THREE.Vector3 {
  const t = 0.3;
  const r = rimR(I, th) * Math.pow(1 - t, I.kind === 2 ? 1 : 0.75) * 0.92;
  return out.set(Math.cos(th) * r, -I.depth * Math.pow(t, 1.15) - 2, Math.sin(th) * r);
}

/**
 * Build an isle: `pads` = local angles of its bridge pads (dirt roads lead there), `lighthouse` on High Isle.
 */
export function buildIsle(I: IsleRec, pads: number[], low: boolean): IsleBuild {
  const n = noiseFor(I.seed & 0xffff);
  const rng = Rng.from(I.seed, 77);
  const R = I.R;
  const NS = low ? (R < 80 ? 16 : R < 160 ? 24 : 30) : R < 80 ? 22 : R < 160 ? 32 : 44;
  const NR = R < 60 ? 4 : R < 120 ? 6 : R < 200 ? 8 : 10;
  const NU = I.kind === 2 ? 4 : low ? 5 : 7;
  const shell = new Buf();
  const deco = new Buf();
  const falls = fallsOf(I);

  // ── top ──
  const centre = shell.v(0, topH(I, 0, 0), 0, GRASS);
  const ring = (k: number, s: number) => 1 + (k - 1) * NS + s;
  const rimY: number[] = [];
  for (let k = 1; k <= NR; k++) {
    const rho = Math.pow(k / NR, 0.85);
    for (let s = 0; s < NS; s++) {
      const th = (s / NS) * Math.PI * 2;
      const rim = rimR(I, th);
      const x = Math.cos(th) * rim * rho;
      const z = Math.sin(th) * rim * rho;
      const y = topH(I, x, z);
      if (k === NR) rimY.push(y);
      // colours: meadow patches, woods, flowers, the rock lip
      const p = n.n(x / 90 + 7.1, z / 90 - 2.3);
      let c: readonly number[] = p > 0.15 ? GRASS2 : GRASS;
      const wood = n.n(x / 70 - 5.5, z / 70 + 9.9);
      if (wood > 0.2 && rho < 0.85) c = WOOD;
      else if (n.n(x / 23, z / 23) > 0.55) c = FLOWER;
      if (k === NR) c = ROCK;
      shell.v(x, y, z, c, 0.94 + 0.1 * rng.next());
    }
  }
  for (let s = 0; s < NS; s++) shell.tri(centre, ring(1, (s + 1) % NS), ring(1, s));
  for (let k = 1; k < NR; k++)
    for (let s = 0; s < NS; s++) {
      const s1 = (s + 1) % NS;
      shell.quad(ring(k, s), ring(k, s1), ring(k + 1, s1), ring(k + 1, s));
    }

  // ── underside ──
  const ub = 1 + NR * NS;
  const uring = (k: number, s: number) => ub + (k - 1) * NS + s;
  const tipX = (rng.next() - 0.5) * R * 0.2;
  const tipZ = (rng.next() - 0.5) * R * 0.2;
  for (let k = 1; k <= NU; k++) {
    const t = k / (NU + 1);
    for (let s = 0; s < NS; s++) {
      const th = (s / NS) * Math.PI * 2;
      const rim = rimR(I, th);
      let r: number;
      let y: number;
      if (k === 1) {
        // the rock lip just under the rim
        r = rim * 1.025;
        y = rimY[s] - 6 - 2 * rng.next();
      } else if (I.kind === 2) {
        r = rim * (1 - t);
        y = -I.depth * t;
      } else {
        const jag = 1 + 0.16 * n.n(th * 3 + k * 1.7, k * 0.9) + 0.1 * (rng.next() - 0.5);
        r = rim * Math.pow(1 - t, 0.75) * jag;
        y = -I.depth * Math.pow(t, 1.15) * (1 + 0.08 * n.n(th * 5, k * 2.3));
      }
      const x = Math.cos(th) * r + tipX * t;
      const z = Math.sin(th) * r + tipZ * t;
      const moss = k <= 2 && n.n(x / 40, z / 40) > 0.2;
      const c = moss ? MOSS : t < 0.3 ? ROCK : t < 0.55 ? ROCK2 : UNDER;
      shell.v(x, y, z, c, 0.9 + 0.15 * rng.next());
    }
  }
  for (let s = 0; s < NS; s++) {
    const s1 = (s + 1) % NS;
    shell.quad(ring(NR, s1), ring(NR, s), uring(1, s), uring(1, s1));
  }
  for (let k = 1; k < NU; k++)
    for (let s = 0; s < NS; s++) {
      const s1 = (s + 1) % NS;
      shell.quad(uring(k, s1), uring(k, s), uring(k + 1, s), uring(k + 1, s1));
    }
  const tip = shell.v(tipX, -I.depth, tipZ, UNDER, 0.8);
  for (let s = 0; s < NS; s++) shell.tri(uring(NU, (s + 1) % NS), uring(NU, s), tip);

  const solid = new Buf(); // buildings / arch: rendered AND collided

  // ── roads to the bridge pads, streams to the falls (ribbons just above the top) ──
  const ribbon = (th: number, from: number, to: number, width: number, col: readonly number[], lift: number) => {
    const rim = rimR(I, th);
    const steps = Math.max(2, Math.ceil(((to - from) * rim) / 9));
    const cs = Math.cos(th);
    const sn = Math.sin(th);
    let prevA = -1;
    let prevB = -1;
    for (let i = 0; i <= steps; i++) {
      const rho = from + ((to - from) * i) / steps;
      const wob = Math.sin(rho * 9 + th * 3) * 0.04 * rim * (1 - rho);
      const x = cs * rho * rim - sn * wob;
      const z = sn * rho * rim + cs * wob;
      const ax = x - sn * width * 0.5;
      const az = z + cs * width * 0.5;
      const bx = x + sn * width * 0.5;
      const bz = z - cs * width * 0.5;
      const a = deco.v(ax, topH(I, ax, az) + lift, az, col);
      const b = deco.v(bx, topH(I, bx, bz) + lift, bz, col);
      if (prevA >= 0) deco.quad(prevA, a, b, prevB);
      prevA = a;
      prevB = b;
    }
  };
  for (const th of pads) ribbon(th, 0, 0.87, 7, ROAD, 0.12);
  for (const f of falls) ribbon(f.th, 0.3, 0.99, Math.max(3, f.width * 0.4), WATER, 0.18);

  // ── buildings ──
  const taken: number[] = []; // x, z, r of things trees keep away from
  const clearOfRoads = (x: number, z: number, r: number) => {
    const th = Math.atan2(z, x);
    for (const p of pads) {
      let d = Math.abs(((th - p + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
      d = d * Math.sqrt(x * x + z * z);
      if (d < r + 8) return false;
    }
    return true;
  };
  if (I.kind === 1) {
    // the Chain Cathedral: a chapel with a bell tower at the middle
    const y = topH(I, 0, 0);
    solid.box(0, y + 6, 0, 9, 6, 16, I.yaw * 0, WALLS[0], ROOF2);
    solid.box(0, y + 17, 0, 5, 5, 13, 0, ROOF2);
    solid.box(0, y + 15, -19, 4, 15, 4, 0, WALLS[3]);
    solid.cone(0, y + 30, -19, 14, 4.5, 0, 4, ROOF2, ROOF2, Math.PI / 4);
    taken.push(0, 0, 32);
  } else if (I.kind === 3) {
    // a stone arch over the middle (drive under it)
    const y = topH(I, 0, 0);
    const AR = Math.min(26, R * 0.22);
    for (let i = 0; i < 10; i++) {
      const a0 = (i / 10) * Math.PI;
      const a1 = ((i + 1) / 10) * Math.PI;
      const am = (a0 + a1) / 2;
      const x = Math.cos(am) * AR;
      const yy = y + Math.sin(am) * AR;
      solid.box(x, yy, 0, 3.4, 3.4, 4, 0, STONE);
    }
    taken.push(0, 0, AR + 6);
  }
  const houseData: number[] = [];
  if (I.kind !== 2 && R > 90) {
    const houses = Math.min(3, 1 + Math.floor(R / 110));
    for (let h = 0, tries = 0; h < houses && tries < 20; tries++) {
      const th = rng.next() * Math.PI * 2;
      const rho = 0.25 + 0.35 * rng.next();
      const x = Math.cos(th) * rimR(I, th) * rho;
      const z = Math.sin(th) * rimR(I, th) * rho;
      if (!clearOfRoads(x, z, 10)) continue;
      let ok = true;
      for (let t = 0; t < taken.length; t += 3) if ((taken[t] - x) ** 2 + (taken[t + 1] - z) ** 2 < (taken[t + 2] + 12) ** 2) ok = false;
      if (!ok) continue;
      const y = topH(I, x, z);
      const yaw = rng.next() * Math.PI;
      const w = 4 + rng.next() * 2;
      const d = 3 + rng.next() * 1.5;
      const hh = 2.6 + rng.next();
      // B15-b: instanced by the system (walls + roof), own cuboid collider (they slide off a tilting isle)
      houseData.push(x, y - 0.5, z, w, hh, d, yaw, Math.floor(rng.next() * WALLS.length));
      taken.push(x, z, Math.max(w, d) + 3);
      h++;
    }
  }
  if (I.top >= 1380 && I.kind !== 1) {
    // High Isle: a lighthouse on its highest rim
    const th = pads.length ? pads[0] + Math.PI : 0.7;
    const r = rimR(I, th) * 0.8;
    const x = Math.cos(th) * r;
    const z = Math.sin(th) * r;
    const y = topH(I, x, z);
    solid.cone(x, y - 1, z, 12, 4.6, 3.8, 10, WHITE, WHITE);
    solid.cone(x, y + 11, z, 8, 3.8, 3.3, 10, RED, RED);
    solid.cone(x, y + 19, z, 6, 3.3, 3, 10, WHITE, WHITE);
    solid.cone(x, y + 25, z, 3.5, 2.6, 2.6, 8, LAMP, LAMP);
    solid.cone(x, y + 28.5, z, 4, 3.2, 0, 8, RED, RED);
    taken.push(x, z, 10);
  }

  // ── roots + stalactites (deco) ──
  const nRoots = Math.min(low ? 10 : 26, 5 + Math.floor(R / 14));
  for (let i = 0; i < nRoots; i++) {
    const th = rng.next() * Math.PI * 2;
    const t = 0.08 + rng.next() * 0.55;
    const r = rimR(I, th) * Math.pow(1 - t, 0.75) * 0.85;
    const x = Math.cos(th) * r;
    const z = Math.sin(th) * r;
    const y = -I.depth * Math.pow(t, 1.15);
    if (rng.next() < 0.5) {
      // dangling root strands near the rim
      const L = 6 + rng.next() * Math.min(30, R * 0.2);
      deco.cone(x, y + 1, z, -L, 0.5 + rng.next() * 0.7, 0, 4, ROOTS, ROOTS, rng.next() * 3);
    } else {
      const L = I.depth * (0.08 + rng.next() * 0.25);
      deco.cone(x, y + 2, z, -L, 1.5 + rng.next() * Math.min(10, R * 0.05), 0, 5, UNDER, ROCK2, rng.next() * 3);
    }
  }

  // ── trees (instanced by the system) ──
  const trees: number[] = [];
  if (I.kind !== 2) {
    const cap = low ? 50 : 140;
    const tries = Math.min(cap * 3, Math.floor((R * R) / 220) + 8);
    for (let i = 0; i < tries && trees.length / 5 < cap; i++) {
      const th = rng.next() * Math.PI * 2;
      const rho = Math.sqrt(rng.next()) * 0.86;
      const x = Math.cos(th) * rimR(I, th) * rho;
      const z = Math.sin(th) * rimR(I, th) * rho;
      const wood = n.n(x / 70 - 5.5, z / 70 + 9.9);
      if (wood < -0.15 && rng.next() > 0.08) continue;
      if (!clearOfRoads(x, z, 3)) continue;
      let ok = true;
      for (let t = 0; t < taken.length; t += 3) if ((taken[t] - x) ** 2 + (taken[t + 1] - z) ** 2 < taken[t + 2] ** 2) ok = false;
      for (const f of falls) if ((f.x * 0.6 - x) ** 2 + (f.z * 0.6 - z) ** 2 < 15 ** 2) ok = false;
      if (!ok) continue;
      trees.push(x, topH(I, x, z) - 0.3, z, 0.8 + rng.next() * 0.9 + (wood > 0.3 ? 0.3 : 0), rng.next() * 6.28);
    }
  }

  // ── chain anchors ──
  const anchors = new Float32Array(I.chains * 3);
  const tmp = new THREE.Vector3();
  anchorAngles(I).forEach((th, c) => {
    anchorLocal(I, th, tmp);
    anchors[c * 3] = tmp.x;
    anchors[c * 3 + 1] = tmp.y;
    anchors[c * 3 + 2] = tmp.z;
    // an iron ring plate where it hangs
    deco.cone(tmp.x, tmp.y + 1, tmp.z, -3, 4, 2.5, 6, lin(ISLES_PAL.iron), lin(ISLES_PAL.rust));
  });

  // collider: shell + solid
  const col = new Buf();
  col.append(shell);
  col.append(solid);
  const all = new Buf();
  all.append(shell);
  all.append(solid);
  all.append(deco);
  return {
    geo: all.geometry(),
    colVerts: new Float32Array(col.pos),
    colIdx: new Uint32Array(col.idx),
    trees: new Float32Array(trees),
    nTrees: trees.length / 5,
    houses: new Float32Array(houseData),
    nHouses: houseData.length / 8,
    anchors,
    tris: all.idx.length / 3,
  };
}

// ─────────────────────────────── shared instanced geometries ───────────────────────────────

/** Far isle impostor: unit radius, unit depth (scale R, depth, R). ~110 triangles. */
export function impostorGeometry(): THREE.BufferGeometry {
  const b = new Buf();
  const NS = 14;
  const c = b.v(0, 0.06, 0, GRASS);
  for (let s = 0; s < NS; s++) {
    const a = (s / NS) * Math.PI * 2;
    b.v(Math.cos(a), 0, Math.sin(a), s % 3 ? GRASS : WOOD);
  }
  for (let s = 0; s < NS; s++) b.tri(c, 1 + ((s + 1) % NS), 1 + s);
  const rings = [
    [1.03, -0.05, ROCK],
    [0.78, -0.3, ROCK2],
    [0.45, -0.62, UNDER],
  ] as const;
  for (let k = 0; k < rings.length; k++) {
    for (let s = 0; s < NS; s++) {
      const a = (s / NS) * Math.PI * 2;
      const j = 1 + ((s * 7 + k * 3) % 5) * 0.035;
      b.v(Math.cos(a) * rings[k][0] * j, rings[k][1], Math.sin(a) * rings[k][0] * j, rings[k][2]);
    }
  }
  const base = (k: number) => 1 + NS * k;
  for (let k = 0; k < rings.length; k++)
    for (let s = 0; s < NS; s++) {
      const s1 = (s + 1) % NS;
      b.quad(base(k) + s1, base(k) + s, base(k + 1) + s, base(k + 1) + s1);
    }
  const tip = b.v(0.05, -1, -0.04, UNDER, 0.8);
  for (let s = 0; s < NS; s++) b.tri(base(rings.length) + ((s + 1) % NS), base(rings.length) + s, tip);
  return b.geometry();
}

/** B15-b cottage wall colours (sRGB hex, instance colours of the walls). */
export const HOUSE_WALLS = [0xfff4e0, 0xffb38a, 0x9ee0c8, 0xf3dcb2];

/** Cottage walls: unit box x/z ∈ [−1, 1], y ∈ [0, 2] (scale half w, half h, half d). No colours (instance colour). */
export function houseWallGeometry(): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(2, 2, 2);
  g.translate(0, 1, 0);
  g.deleteAttribute('uv');
  return g;
}

/** Cottage roof (same unit frame): a hipped pyramid from y 2 to 3 (× half h ≈ 2.6–3.6 m tall), eaves at ±1.15. */
export function houseRoofGeometry(): THREE.BufferGeometry {
  const b = new Buf();
  b.cone(0, 2, 0, 1, 1.15 * Math.SQRT2, 0, 4, ROOF, ROOF, Math.PI / 4);
  // the eaves' underside
  const e = 1.15;
  const a0 = b.v(-e, 2, -e, ROOF, 0.7);
  const a1 = b.v(e, 2, -e, ROOF, 0.7);
  const a2 = b.v(e, 2, e, ROOF, 0.7);
  const a3 = b.v(-e, 2, e, ROOF, 0.7);
  b.quad(a0, a1, a2, a3);
  return b.geometry();
}

/** A round meadow tree (~7 m at scale 1). */
export function treeGeometry(): THREE.BufferGeometry {
  const b = new Buf();
  b.cone(0, 0, 0, 3.4, 0.38, 0.26, 5, TRUNK, TRUNK);
  const ico = new THREE.IcosahedronGeometry(2.6, 0);
  const p = ico.getAttribute('position');
  const base = b.pos.length / 3;
  for (let i = 0; i < p.count; i++) b.v(p.getX(i), p.getY(i) * 0.9 + 4.6, p.getZ(i), p.getY(i) > 0.5 ? LEAF2 : LEAF);
  const idx = ico.index;
  if (idx) for (let i = 0; i < idx.count; i++) b.idx.push(base + idx.getX(i));
  else for (let i = 0; i < p.count; i++) b.idx.push(base + i);
  ico.dispose();
  const base2 = b.pos.length / 3;
  const ico2 = new THREE.IcosahedronGeometry(1.7, 0);
  const p2 = ico2.getAttribute('position');
  for (let i = 0; i < p2.count; i++) b.v(p2.getX(i) + 1.1, p2.getY(i) + 3.8, p2.getZ(i) - 0.6, LEAF);
  if (ico2.index) for (let i = 0; i < ico2.index.count; i++) b.idx.push(base2 + ico2.index.getX(i));
  else for (let i = 0; i < p2.count; i++) b.idx.push(base2 + i);
  ico2.dispose();
  return b.geometry();
}

/**
 * A chain link (loop of 4 bars), long axis +Y, centred: 6.4 m long, 3.6 m wide, bars 0.9 m (a car-thick chain).
 * 48 triangles.
 */
export function linkGeometry(): THREE.BufferGeometry {
  const b = new Buf();
  const iron = lin(ISLES_PAL.iron);
  const rust = lin(ISLES_PAL.rust);
  b.box(1.35, 0, 0, 0.45, 3.2, 0.45, 0, iron);
  b.box(-1.35, 0, 0, 0.45, 3.2, 0.45, 0, iron);
  b.box(0, 2.75, 0, 1.8, 0.45, 0.45, 0, rust, iron);
  b.box(0, -2.75, 0, 1.8, 0.45, 0.45, 0, iron);
  return b.geometry();
}

/** Unit beam: x/z ∈ [−0.5, 0.5], y ∈ [0, 1] (scale to thickness × length). */
export function beamGeometry(): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(1, 1, 1);
  g.translate(0, 0.5, 0);
  g.deleteAttribute('uv');
  return g;
}

/**
 * A waterfall ribbon (instanced): width 1 (x ∈ [−0.5, 0.5] widening below), drop 1 (y 0 → −1), arcing out along +z.
 * uv.y = 0 at the lip → 1 at the bottom.
 */
export function fallGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const ROWS = 14;
  const COLS = 3;
  for (let j = 0; j <= ROWS; j++) {
    const v = j / ROWS;
    const spread = 1 + v * 1.6;
    for (let i = 0; i <= COLS; i++) {
      const u = i / COLS - 0.5;
      pos.push(u * spread, -v, 0.03 + 0.07 * Math.sqrt(v) + u * 0.01);
      uv.push(i / COLS, v);
    }
  }
  for (let j = 0; j < ROWS; j++)
    for (let i = 0; i < COLS; i++) {
      const a = j * (COLS + 1) + i;
      const b = a + COLS + 1;
      idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}
