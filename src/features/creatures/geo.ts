import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Rng } from '../../core/rng';

/**
 * C06 · creature geometry, built in code (bind pose, root space: +Z forward, Y up). Every piece is rigidly bound to
 * one bone (or blended between two along a spine) and carries `color`, `skinIndex`, `skinWeight`, `aGlow`.
 * One merged geometry per creature kind and LOD = one draw call.
 */
type ColorFn = (x: number, y: number, z: number, nx: number, ny: number, nz: number) => number;
type WeightFn = (x: number, y: number, z: number, out: { a: number; b: number; w: number }) => void;

const _c = new THREE.Color();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _bw = { a: 0, b: 0, w: 0 };

export class PartBuilder {
  private readonly geos: THREE.BufferGeometry[] = [];
  tris = 0;

  /** Add a primitive transformed by position / euler (XYZ) / scale; rigid on `bone` unless `weights` blends it. */
  add(
    g: THREE.BufferGeometry, at: [number, number, number], rot: [number, number, number] | null, scale: [number, number, number] | number | null,
    color: number | ColorFn, bone: number, glow = 0, weights?: WeightFn,
  ): this {
    const geo = g.index ? g.toNonIndexed() : g;
    if (geo !== g) g.dispose();
    if (typeof scale === 'number') _s.setScalar(scale);
    else if (scale) _s.set(scale[0], scale[1], scale[2]);
    else _s.set(1, 1, 1);
    _q.setFromEuler(_e.set(rot?.[0] ?? 0, rot?.[1] ?? 0, rot?.[2] ?? 0));
    _m.compose(_p.set(at[0], at[1], at[2]), _q, _s);
    geo.applyMatrix4(_m);
    if (geo.getAttribute('uv')) geo.deleteAttribute('uv');
    if (!geo.getAttribute('normal')) geo.computeVertexNormals();
    const pos = geo.getAttribute('position');
    const nrm = geo.getAttribute('normal');
    const n = pos.count;
    const col = new Float32Array(n * 3);
    const si = new Uint16Array(n * 4);
    const sw = new Float32Array(n * 4);
    const gl = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      _c.setHex(typeof color === 'number' ? color : color(x, y, z, nrm.getX(i), nrm.getY(i), nrm.getZ(i)));
      col[i * 3] = _c.r;
      col[i * 3 + 1] = _c.g;
      col[i * 3 + 2] = _c.b;
      if (weights) {
        weights(x, y, z, _bw);
        si[i * 4] = _bw.a;
        si[i * 4 + 1] = _bw.b;
        sw[i * 4] = 1 - _bw.w;
        sw[i * 4 + 1] = _bw.w;
      } else {
        si[i * 4] = bone;
        sw[i * 4] = 1;
      }
      gl[i] = glow;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
    geo.setAttribute('skinWeight', new THREE.BufferAttribute(sw, 4));
    geo.setAttribute('aGlow', new THREE.BufferAttribute(gl, 1));
    this.tris += n / 3;
    this.geos.push(geo);
    return this;
  }

  build(skinned = true): THREE.BufferGeometry {
    const out = mergeGeometries(this.geos, false);
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
    if (!out) throw new Error('creatures: merge failed');
    if (!skinned) {
      out.deleteAttribute('skinIndex');
      out.deleteAttribute('skinWeight');
    }
    out.computeBoundingSphere();
    return out;
  }
}

// ─────────────────────────────── Strider ───────────────────────────────
/** Bone indices of the Strider skeleton (19 bones). Legs: FL, FR, RL, RR (FL at +X, +Z), 3 bones each. */
export const SB = { BODY: 0, VILL: 1, N0: 2, N1: 3, N2: 4, HEAD: 5, TAIL: 6, LEG0: 7 } as const;
export const S_BONES = 19;
export const legBone = (leg: number, part: 0 | 1 | 2) => SB.LEG0 + leg * 3 + part;

/** Strider layout (bind pose, root space). */
export const SD = {
  body: [0, 236, 0] as const,
  vill: [0, 266, 0] as const,
  neck: [[0, 246, 74], [0, 246, 129], [0, 246, 184]] as const,
  head: [0, 246, 239] as const,
  tail: [0, 232, -78] as const,
  neckLen: 55,
  hipY: 212,
  hips: [[34, 52], [-34, 52], [34, -52], [-34, -52]] as const,
  feet: [[58, 66], [-58, 66], [58, -66], [-58, -66]] as const, // rest foot spots (x, z)
  shell: [48, 34, 84] as const, // half sizes
};

/** House spots on the shell (x, z, yaw, w, d, colour) — the village. Shell top height via `shellTop`. */
export const HOUSES: [number, number, number, number, number, number][] = [
  [-12, 22, 0.3, 7, 9, 0xfff4e0], [10, 30, -0.4, 6, 8, 0xffb38a], [16, 8, 0.9, 6, 7, 0xb8a6e8], [-18, -4, -0.2, 8, 7, 0x9ee0c8],
  [2, -18, 0.5, 7, 10, 0xffe39a], [-8, -34, 1.2, 6, 6, 0xff7a6b], [18, -30, -0.8, 6, 8, 0xfff4e0], [0, 6, 0, 9, 9, 0xf3dcb2],
];
/** People spots on the shell (x, z) — 20 villagers. */
export const PEOPLE: [number, number][] = [
  [-6, 16], [4, 24], [12, 18], [-14, 10], [-4, 0], [8, -4], [14, -12], [-12, -14], [-2, -26], [6, -32],
  [-16, 30], [20, 22], [22, -2], [-22, -22], [12, -40], [-10, -44], [0, 36], [-20, 2], [16, 40], [2, 14],
];

export function shellTop(x: number, z: number): number {
  const [a, b, c] = SD.shell;
  const k = 1 - (x / a) ** 2 - (z / c) ** 2;
  return SD.body[1] + b * Math.sqrt(Math.max(0, k));
}

const MOSS = 0x6f9a5a;
const MOSS_D = 0x557f48;
const STONE = 0xa79bb5;
const STONE_D = 0x7f7896;
const LEG = 0xbcae96;
const LEG_D = 0x8f8170;
const FOOT = 0x6f6458;
const HIDE = 0xd9cdb5;
const LANTERN = 0xffcf70;
const ROOF = 0xd8674f;

export function buildStrider(lod: 0 | 1): { geo: THREE.BufferGeometry; tris: number } {
  const b = new PartBuilder();
  const hi = lod === 0;
  const rng = Rng.from(1306, lod);
  const [sx, sy, sz] = SD.shell;
  const [bx, by, bz] = SD.body;
  // shell: moss on top, stone below (with a mottled band)
  b.add(new THREE.SphereGeometry(1, hi ? 26 : 10, hi ? 14 : 6), [bx, by, bz], null, [sx, sy, sz], (x, y, z, _nx, ny) => {
    const n = Math.sin(x * 0.21) * Math.cos(z * 0.13) + Math.sin(z * 0.37 + x * 0.05);
    if (ny > 0.35) return n > 0.6 ? MOSS_D : MOSS;
    if (ny > 0.05) return n > 0.3 ? 0x8ea36a : STONE;
    return n > 0.4 ? STONE_D : STONE;
  }, SB.BODY);
  // underbelly + shoulders
  b.add(new THREE.SphereGeometry(1, hi ? 18 : 8, hi ? 10 : 5), [0, by - 16, 0], null, [36, 22, 72], HIDE, SB.BODY);
  if (hi) {
    // ridge plates along the rim
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2;
      const x = Math.sin(a) * sx * 0.98;
      const z = Math.cos(a) * sz * 0.98;
      b.add(new THREE.BoxGeometry(10, 8, 16), [x, by + 2, z], [0, a, 0.2 * Math.sign(x)], null, STONE_D, SB.BODY);
    }
    // moss lumps
    for (let i = 0; i < 12; i++) {
      const x = rng.range(-36, 36);
      const z = rng.range(-70, 70);
      const y = shellTop(x, z);
      b.add(new THREE.IcosahedronGeometry(1, 0), [x, y - 1, z], [rng.range(0, 3), rng.range(0, 3), 0], [rng.range(5, 9), rng.range(2, 4), rng.range(5, 9)], MOSS_D, SB.BODY);
    }
  }
  // village (own bone: it slides / pours off)
  for (const [x, z, yaw, w, d, c] of HOUSES) {
    const y = shellTop(x, z);
    b.add(new THREE.BoxGeometry(w, 5, d), [x, y + 2, z], [0, yaw, 0], null, c, SB.VILL);
    b.add(new THREE.ConeGeometry(Math.max(w, d) * 0.72, 4, 4), [x, y + 6.5, z], [0, yaw + Math.PI / 4, 0], null, ROOF, SB.VILL);
    if (hi) {
      // lit windows (glow at night)
      const fx = Math.sin(yaw), fz = Math.cos(yaw);
      b.add(new THREE.BoxGeometry(1.4, 1.4, 0.3), [x + fx * (d / 2 + 0.05), y + 2.4, z + fz * (d / 2 + 0.05)], [0, yaw, 0], null, 0xffd890, SB.VILL, 1);
    }
  }
  const trees = hi ? 22 : 6;
  for (let i = 0; i < trees; i++) {
    const x = rng.range(-34, 34);
    const z = rng.range(-66, 66);
    const y = shellTop(x, z);
    const h = rng.range(9, 17);
    if (hi) b.add(new THREE.CylinderGeometry(0.6, 0.9, h * 0.4, 5), [x, y + h * 0.2, z], null, null, 0x7a5b44, SB.VILL);
    b.add(new THREE.ConeGeometry(h * 0.32, h, hi ? 7 : 4), [x, y + h * 0.55 + 1, z], null, null, rng.chance(0.3) ? 0x4f9a5a : 0x5fae62, SB.VILL);
  }
  if (hi) {
    // a little bell tower with a glowing lamp at the top
    const y = shellTop(-2, 10);
    b.add(new THREE.BoxGeometry(4, 14, 4), [-2, y + 7, 10], null, null, 0xfff4e0, SB.VILL);
    b.add(new THREE.ConeGeometry(3.6, 5, 4), [-2, y + 16.5, 10], [0, Math.PI / 4, 0], null, ROOF, SB.VILL);
    b.add(new THREE.SphereGeometry(1.3, 8, 6), [-2, y + 12, 10], null, null, LANTERN, SB.VILL, 1);
  }
  // neck (3 bones, along +Z in bind)
  for (let i = 0; i < 3; i++) {
    const [nx, ny, nz] = SD.neck[i];
    const r0 = 13 - i * 2.5, r1 = 11 - i * 2.5;
    b.add(new THREE.CylinderGeometry(r1, r0, SD.neckLen + 6, hi ? 12 : 6), [nx, ny, nz + SD.neckLen / 2], [Math.PI / 2, 0, 0], null, (_x, y) => (y < ny - r1 * 0.4 ? HIDE : LEG), SB.N0 + i);
    if (hi) for (let k = 0; k < 3; k++) b.add(new THREE.BoxGeometry(4, 5, 7), [nx, ny + r1 + 1, nz + 10 + k * 16], [0.2, 0, 0], null, STONE_D, SB.N0 + i);
  }
  // head + the lantern
  {
    const [hx, hy, hz] = SD.head;
    b.add(new THREE.SphereGeometry(1, hi ? 16 : 8, hi ? 10 : 5), [hx, hy + 2, hz + 12], null, [12, 10, 19], HIDE, SB.HEAD);
    b.add(new THREE.SphereGeometry(1, hi ? 12 : 6, hi ? 8 : 4), [hx, hy - 4, hz + 26], null, [8, 5, 9], LEG, SB.HEAD);
    // antlers / horns sweeping back
    for (const s of [-1, 1]) {
      b.add(new THREE.ConeGeometry(2.6, 26, hi ? 6 : 4), [hx + s * 7, hy + 14, hz + 4], [-0.9, 0, -s * 0.45], null, STONE_D, SB.HEAD);
      // eyes
      b.add(new THREE.SphereGeometry(1.8, 8, 6), [hx + s * 9.5, hy + 4, hz + 20], null, null, 0xbff4ff, SB.HEAD, 1);
    }
    // the lantern: a glowing orb hanging under the chin in a stone cage
    b.add(new THREE.SphereGeometry(6.5, hi ? 14 : 8, hi ? 10 : 6), [hx, hy - 14, hz + 32], null, null, LANTERN, SB.HEAD, 1);
    if (hi) {
      b.add(new THREE.CylinderGeometry(0.8, 0.8, 10, 5), [hx, hy - 6, hz + 32], null, null, STONE_D, SB.HEAD);
      for (let k = 0; k < 4; k++) {
        const a = (k / 4) * Math.PI * 2 + 0.4;
        b.add(new THREE.BoxGeometry(1, 15, 1), [hx + Math.sin(a) * 7.2, hy - 14, hz + 32 + Math.cos(a) * 7.2], null, null, STONE_D, SB.HEAD);
      }
    }
  }
  // tail
  b.add(new THREE.ConeGeometry(9, 48, hi ? 8 : 5), [SD.tail[0], SD.tail[1] - 4, SD.tail[2] - 22], [-Math.PI / 2 - 0.25, 0, 0], null, LEG, SB.TAIL);
  // legs: upper (hip → knee), lower (knee → foot), foot pad
  const L1 = 118, L2 = 118;
  for (let leg = 0; leg < 4; leg++) {
    const [hx, hz] = SD.hips[leg];
    const ky = SD.hipY - L1;
    const fy = ky - L2;
    b.add(new THREE.CylinderGeometry(10, 7.5, L1, hi ? 10 : 5, 1), [hx, SD.hipY - L1 / 2, hz], null, null, LEG, legBone(leg, 0));
    b.add(new THREE.SphereGeometry(13, hi ? 10 : 5, hi ? 7 : 4), [hx, SD.hipY, hz], null, null, HIDE, legBone(leg, 0));
    if (hi) {
      for (const t of [0.3, 0.72]) b.add(new THREE.CylinderGeometry(10.5 - t * 2.6, 10.5 - t * 2.6, 5, 10), [hx, SD.hipY - L1 * t, hz], null, null, LEG_D, legBone(leg, 0));
      b.add(new THREE.SphereGeometry(10, 10, 7), [hx, ky, hz], null, null, LEG_D, legBone(leg, 0));
    }
    b.add(new THREE.CylinderGeometry(7.5, 5.5, L2, hi ? 10 : 5, 1), [hx, ky - L2 / 2, hz], null, null, LEG, legBone(leg, 1));
    if (hi) for (const t of [0.25, 0.6]) b.add(new THREE.CylinderGeometry(8 - t * 2, 8 - t * 2, 4, 10), [hx, ky - L2 * t, hz], null, null, LEG_D, legBone(leg, 1));
    // foot (pad + toes)
    b.add(new THREE.CylinderGeometry(9, 15, 10, hi ? 12 : 6), [hx, fy + 5, hz], null, null, FOOT, legBone(leg, 2));
    if (hi) for (let k = -1; k <= 1; k++) b.add(new THREE.BoxGeometry(5, 5, 9), [hx + k * 8, fy + 2.5, hz + 14], [0, k * 0.4, 0], null, FOOT, legBone(leg, 2));
  }
  const tris = b.tris;
  return { geo: b.build(true), tris };
}

// ─────────────────────────────── Sky whale ───────────────────────────────
export const SKY_BONES = 8;
export const SKY_LEN = 200;
export const SKY_SEG = SKY_LEN / SKY_BONES; // 25 m
/** Bone i pivot (bind) z: the head is at +100, bones run back toward the tail. */
export const skyBoneZ = (i: number) => SKY_LEN / 2 - i * SKY_SEG;

const spineWeights: WeightFn = (_x, _y, z, out) => {
  const t = Math.min(SKY_BONES - 1, Math.max(0, (SKY_LEN / 2 - z) / SKY_SEG - 0.5));
  const a = Math.floor(t);
  out.a = a;
  out.b = Math.min(SKY_BONES - 1, a + 1);
  out.w = out.b === a ? 0 : t - a;
};

export function buildSkyWhale(lod: 0 | 1): { geo: THREE.BufferGeometry; tris: number } {
  const b = new PartBuilder();
  const hi = lod === 0;
  const rng = Rng.from(2306, lod);
  const TOP = 0x4b5d9a, MID = 0x6c7fc0, BELLY = 0xd9e4f2, SPOT = 0x8ff7ff;
  // body: an ellipsoid tapered toward the tail
  const body = new THREE.SphereGeometry(1, hi ? 30 : 12, hi ? 14 : 7);
  body.rotateX(Math.PI / 2); // poles along Z
  const p = body.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    const z = p.getZ(i);
    const u = (1 - z) / 2; // 0 head … 1 tail
    const taper = 1 - 0.8 * Math.pow(u, 1.7);
    const head = 1 + 0.15 * Math.max(0, 1 - u * 4);
    p.setXYZ(i, p.getX(i) * 22 * taper * head, p.getY(i) * 18 * taper * (p.getY(i) < 0 ? 0.8 : 1), z * (SKY_LEN / 2));
  }
  body.computeVertexNormals();
  b.add(body, [0, 0, 0], null, null, (_x, _y, z, _nx, ny) => (ny < -0.35 ? ((Math.floor(z / 6) & 1) ? BELLY : 0xc4d2ea) : ny < 0.1 ? MID : TOP), 0, 0, spineWeights);
  // pectoral fins (wide, wing-like) and tail flukes
  for (const s of [-1, 1]) {
    b.add(new THREE.BoxGeometry(70, 2.4, 18), [s * 50, -6, 40], [0, s * 0.35, s * -0.18], null, MID, 2);
    b.add(new THREE.BoxGeometry(42, 2, 16), [s * 22, 0, -98], [0, s * -0.5, 0], null, TOP, SKY_BONES - 1);
  }
  // bioluminescent spots: rows along the back and sides
  const spots = hi ? 40 : 10;
  for (let i = 0; i < spots; i++) {
    const z = rng.range(-70, 85);
    const u = (SKY_LEN / 2 - z) / SKY_LEN;
    const taper = 1 - 0.8 * Math.pow(u, 1.7);
    const a = rng.range(-1.2, 1.2);
    const x = Math.sin(a) * 22 * taper;
    const y = Math.cos(a) * 18 * taper;
    b.add(new THREE.IcosahedronGeometry(hi ? rng.range(1.6, 3.2) : 3, 0), [x, y, z], null, null, SPOT, 0, 1, spineWeights);
  }
  // eyes
  for (const s of [-1, 1]) b.add(new THREE.SphereGeometry(2.4, 8, 6), [s * 18, 2, 78], null, null, 0xfff1c0, 0, 1);
  const tris = b.tris;
  return { geo: b.build(true), tris };
}

// ─────────────────────────────── Sea whale (instanced, rigid) ───────────────────────────────
export function buildSeaWhale(): { geo: THREE.BufferGeometry; tris: number } {
  const b = new PartBuilder();
  const TOP = 0x3d4a5e, BELLY = 0xdde3ea;
  const body = new THREE.SphereGeometry(1, 20, 10);
  body.rotateX(Math.PI / 2);
  const p = body.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    const z = p.getZ(i);
    const u = (1 - z) / 2;
    const taper = 1 - 0.82 * Math.pow(u, 1.6);
    p.setXYZ(i, p.getX(i) * 3.4 * taper, p.getY(i) * 3 * taper, z * 14);
  }
  body.computeVertexNormals();
  b.add(body, [0, 0, 0], null, null, (_x, _y, z, _nx, ny) => (ny < -0.3 ? ((Math.floor(z * 1.5) & 1) ? BELLY : 0xc9d0d8) : TOP), 0);
  for (const s of [-1, 1]) {
    b.add(new THREE.BoxGeometry(8, 0.5, 2.4), [s * 4.6, -1.6, 5], [0, s * 0.5, s * -0.35], null, TOP, 0);
    b.add(new THREE.BoxGeometry(5, 0.45, 2.6), [s * 2.6, 0, -14.4], [0, s * -0.45, 0], null, TOP, 0);
  }
  b.add(new THREE.ConeGeometry(0.8, 1.6, 4), [0, 2.6, -5], null, null, TOP, 0);
  const tris = b.tris;
  return { geo: b.build(false), tris };
}
