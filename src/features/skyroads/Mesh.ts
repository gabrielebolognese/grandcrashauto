import * as THREE from 'three';
import { sharedMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import { F_BOOST, F_CORK, F_GAP, F_LOOP, F_WALL, type RoadPath } from './Path';

/**
 * T2-N15 · Road geometry. One merged, vertex-coloured deck geometry per 1 km chunk (deck + rails + centre dashes +
 * boost stripes + the crate wall + the rail glow strips, emissive through the `aE` vertex attribute so the glow costs
 * no extra draw; phones: no glow) on ONE shared material. The shader "flips" segments into place: every vertex carries its segment's reveal
 * time (`aT`, on the feature clock `SKY_CLOCK`) and pivot (`aPv`, the segment's start); before aT it collapses onto
 * the pivot, then it springs out over `flipS`. Positions are relative to the chunk anchor (precision); the chunk mesh
 * is a top-level scene child (moved by the floating origin).
 */

/** Feature clock (game seconds) shared by both materials. */
export const SKY_CLOCK = { value: 0 };
export const SKY_FLIP = { value: 0.12 };

const VS_DECL = /* glsl */ `
attribute float aT;
attribute vec3 aPv;
attribute float aE;
varying float vSkyE;
uniform float uSkyClock;
uniform float uSkyFlip;
`;
const VS_FLIP = /* glsl */ `
{
  float k = clamp((uSkyClock - aT) / uSkyFlip, 0.0, 1.0);
  float e = k <= 0.0 ? 0.0 : 1.0 + 2.2 * pow(k - 1.0, 3.0) + 1.2 * pow(k - 1.0, 2.0);
  transformed = aPv + (transformed - aPv) * e;
  transformed.y -= (1.0 - k) * 6.0 * step(0.001, k);
}
`;

function patchFlip(m: THREE.Material, key: string): void {
  const prev = m.onBeforeCompile;
  m.onBeforeCompile = (shader, renderer) => {
    shader.uniforms.uSkyClock = SKY_CLOCK;
    shader.uniforms.uSkyFlip = SKY_FLIP;
    shader.vertexShader = VS_DECL + shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>\nvSkyE = aE;\n${VS_FLIP}`);
    // rail glow strips + boost chevrons ride in the same draw: emissive = their vertex colour × aE
    shader.fragmentShader = 'varying float vSkyE;\n' + shader.fragmentShader.replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vColor.rgb * vSkyE;');
    prev.call(m, shader, renderer);
  };
  m.customProgramCacheKey = () => key;
}

export function deckMaterial(ctx: GameContext): THREE.Material {
  return sharedMaterial('skyroads.deck', () => {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.15 });
    m.name = 'skyroads.deck';
    patchFlip(m, 'skyroads.deck');
    ctx.env?.patchMaterial?.(m, 'road'); // wetness / snow, chained after ours
    return m;
  });
}

export interface ChunkBuild {
  deck: THREE.BufferGeometry | null;
}

export interface BuildOpts {
  width: number;
  deck: number;
  rail: number;
  segSamples: number;
  glow: boolean;
}

const C = {
  asphalt: new THREE.Color(0x3f424b),
  asphalt2: new THREE.Color(0x474a55),
  dash: new THREE.Color(0xf4efe2),
  boostA: new THREE.Color(0xffcf4a),
  boostB: new THREE.Color(0xff7a6b),
  railIn: new THREE.Color(0xfff4e0),
  railTop: new THREE.Color(0xf3dcb2),
  side: new THREE.Color(0xff9a86),
  sideLoop: new THREE.Color(0xb8a6e8),
  under: new THREE.Color(0xd9d2c5),
  crate: new THREE.Color(0xc98d4e),
  crate2: new THREE.Color(0xa8723c),
  glowL: new THREE.Color(0xff6a5a),
  glowR: new THREE.Color(0x5ce8f6),
  chevron: new THREE.Color(0xffd34a),
};

class Soup {
  pos: Float32Array;
  nor: Float32Array;
  col: Float32Array;
  t: Float32Array;
  pv: Float32Array;
  e: Float32Array;
  idx: Uint32Array;
  v = 0;
  i = 0;
  /** Emissive strength of the next verts. */
  glow = 0;
  constructor(verts: number, idx: number) {
    this.e = new Float32Array(verts);
    this.pos = new Float32Array(verts * 3);
    this.nor = new Float32Array(verts * 3);
    this.col = new Float32Array(verts * 3);
    this.t = new Float32Array(verts);
    this.pv = new Float32Array(verts * 3);
    this.idx = new Uint32Array(idx);
  }
  vert(x: number, y: number, z: number, nx: number, ny: number, nz: number, c: THREE.Color, t: number, px: number, py: number, pz: number): void {
    const v = this.v++;
    this.pos[v * 3] = x;
    this.pos[v * 3 + 1] = y;
    this.pos[v * 3 + 2] = z;
    this.nor[v * 3] = nx;
    this.nor[v * 3 + 1] = ny;
    this.nor[v * 3 + 2] = nz;
    this.col[v * 3] = c.r;
    this.col[v * 3 + 1] = c.g;
    this.col[v * 3 + 2] = c.b;
    this.t[v] = t;
    this.e[v] = this.glow;
    this.pv[v * 3] = px;
    this.pv[v * 3 + 1] = py;
    this.pv[v * 3 + 2] = pz;
  }
  /** Quad of the last 4 verts: (a0, b0, a1, b1) → (a0, b0, a1), (b0, b1, a1). */
  quad(): void {
    const a0 = this.v - 4;
    const ix = this.idx;
    ix[this.i++] = a0;
    ix[this.i++] = a0 + 1;
    ix[this.i++] = a0 + 2;
    ix[this.i++] = a0 + 1;
    ix[this.i++] = a0 + 3;
    ix[this.i++] = a0 + 2;
  }
  geometry(): THREE.BufferGeometry | null {
    if (!this.v) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos.subarray(0, this.v * 3), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(this.nor.subarray(0, this.v * 3), 3));
    g.setAttribute('color', new THREE.BufferAttribute(this.col.subarray(0, this.v * 3), 3));
    g.setAttribute('aT', new THREE.BufferAttribute(this.t.subarray(0, this.v), 1));
    g.setAttribute('aPv', new THREE.BufferAttribute(this.pv.subarray(0, this.v * 3), 3));
    g.setAttribute('aE', new THREE.BufferAttribute(this.e.subarray(0, this.v), 1));
    g.setIndex(new THREE.BufferAttribute(this.idx.subarray(0, this.i), 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

/** Profile edges (r0, u0) → (r1, u1) across the deck, colour picker per edge. */
interface Edge {
  r0: number;
  u0: number;
  r1: number;
  u1: number;
  kind: 'deckL' | 'dash' | 'deckR' | 'railIn' | 'railTop' | 'side' | 'under';
}

function profile(o: BuildOpts): Edge[] {
  const hw = o.width / 2;
  const W = hw + 0.35;
  const rh = o.rail;
  const d = o.deck;
  return [
    { r0: -hw, u0: 0, r1: -0.15, u1: 0, kind: 'deckL' },
    { r0: -0.15, u0: 0, r1: 0.15, u1: 0, kind: 'dash' },
    { r0: 0.15, u0: 0, r1: hw, u1: 0, kind: 'deckR' },
    { r0: hw, u0: 0, r1: hw, u1: rh, kind: 'railIn' },
    { r0: hw, u0: rh, r1: W, u1: rh, kind: 'railTop' },
    { r0: W, u0: rh, r1: W, u1: -d, kind: 'side' },
    { r0: W, u0: -d, r1: -W, u1: -d, kind: 'under' },
    { r0: -W, u0: -d, r1: -W, u1: rh, kind: 'side' },
    { r0: -W, u0: rh, r1: -hw, u1: rh, kind: 'railTop' },
    { r0: -hw, u0: rh, r1: -hw, u1: 0, kind: 'railIn' },
  ];
}

const _R = new THREE.Vector3();

/** Right vector of sample i (T × U) into out. */
export function rightAt(path: RoadPath, i: number, out: THREE.Vector3): THREE.Vector3 {
  const t = path.t, u = path.u, k = i * 3;
  return out.set(t[k + 1] * u[k + 2] - t[k + 2] * u[k + 1], t[k + 2] * u[k] - t[k] * u[k + 2], t[k] * u[k + 1] - t[k + 1] * u[k]);
}

/**
 * Geometry of samples [a, b] (quads i → i+1 for a ≤ i < b) relative to ABSOLUTE anchor (ax, ay, az).
 * `skip(seg)` = segment not drawn here (broken / hinged); `segT[seg]` = reveal time.
 */
export function buildChunk(path: RoadPath, a: number, b: number, ax: number, ay: number, az: number, o: BuildOpts, segT: Float32Array, skip: (seg: number) => boolean): ChunkBuild {
  const edges = profile(o);
  const p = path.p, u = path.u, f = path.f;
  let quads = 0;
  let glowQ = 0;
  for (let i = a; i < b; i++) {
    if (skip(Math.floor(i / o.segSamples)) || f[i] & F_GAP || f[i + 1] & F_GAP) continue;
    quads += edges.length;
    if (o.glow) glowQ += 2 + (f[i] & F_BOOST && !(i & 1) ? 2 : 0);
  }
  const wall = f[b] & F_WALL && !skip(Math.floor(Math.max(0, b - 1) / o.segSamples));
  if (wall) quads += 12 * 6;
  const deck = new Soup((quads + glowQ) * 4, (quads + glowQ) * 6);
  const glow = o.glow ? deck : null;
  const hw = o.width / 2;
  const W = hw + 0.35;
  for (let i = a; i < b; i++) {
    const seg = Math.floor(i / o.segSamples);
    if (skip(seg) || f[i] & F_GAP || f[i + 1] & F_GAP) continue;
    const t = segT[seg] ?? 0;
    const s0 = seg * o.segSamples;
    const px = p[s0 * 3] - ax, py = p[s0 * 3 + 1] - ay, pz = p[s0 * 3 + 2] - az;
    const special = (f[i] & (F_LOOP | F_CORK)) !== 0;
    for (const e of edges) {
      const c = edgeColor(e.kind, i, f[i], special);
      let dr = e.r1 - e.r0, du = e.u1 - e.u0;
      const dl = Math.sqrt(dr * dr + du * du) || 1;
      dr /= dl;
      du /= dl;
      for (let j = 0; j < 2; j++) {
        const s = i + j;
        const k = s * 3;
        rightAt(path, s, _R);
        const ux = u[k], uy = u[k + 1], uz = u[k + 2];
        const nx = dr * ux - du * _R.x, ny = dr * uy - du * _R.y, nz = dr * uz - du * _R.z;
        const cx = p[k] - ax, cy = p[k + 1] - ay, cz = p[k + 2] - az;
        deck.vert(cx + _R.x * e.r0 + ux * e.u0, cy + _R.y * e.r0 + uy * e.u0, cz + _R.z * e.r0 + uz * e.u0, nx, ny, nz, c, t, px, py, pz);
        deck.vert(cx + _R.x * e.r1 + ux * e.u1, cy + _R.y * e.r1 + uy * e.u1, cz + _R.z * e.r1 + uz * e.u1, nx, ny, nz, c, t, px, py, pz);
      }
      // verts order: a0 b0 a1 b1
      deck.quad();
    }
    if (glow) {
      glow.glow = 1;
      for (let side = -1; side <= 1; side += 2) {
        const c = side < 0 ? C.glowL : C.glowR;
        const r0 = side < 0 ? -W : hw, r1 = side < 0 ? -hw : W;
        for (let j = 0; j < 2; j++) {
          const s = i + j;
          const k = s * 3;
          rightAt(path, s, _R);
          const h = o.rail + 0.04;
          const cx = p[k] - ax + u[k] * h, cy = p[k + 1] - ay + u[k + 1] * h, cz = p[k + 2] - az + u[k + 2] * h;
          glow.vert(cx + _R.x * r0, cy + _R.y * r0, cz + _R.z * r0, u[k], u[k + 1], u[k + 2], c, t, px, py, pz);
          glow.vert(cx + _R.x * r1, cy + _R.y * r1, cz + _R.z * r1, u[k], u[k + 1], u[k + 2], c, t, px, py, pz);
        }
        glow.quad();
      }
      if (f[i] & F_BOOST && !(i & 1)) chevron(path, i, ax, ay, az, hw, glow, t, px, py, pz);
      glow.glow = 0;
    }
  }
  if (wall) crateWall(path, b, ax, ay, az, o, deck, segT[Math.floor(Math.max(0, b - 1) / o.segSamples)] ?? 0);
  return { deck: deck.geometry() };
}

function edgeColor(kind: Edge['kind'], i: number, flags: number, special: boolean): THREE.Color {
  switch (kind) {
    case 'deckL':
    case 'deckR':
      if (flags & F_BOOST) return i & 1 ? C.boostB : C.boostA;
      return (i >> 3) & 1 ? C.asphalt2 : C.asphalt;
    case 'dash':
      if (flags & F_BOOST) return C.dash;
      return (i >> 1) & 1 ? C.asphalt : C.dash;
    case 'railIn':
      return C.railIn;
    case 'railTop':
      return C.railTop;
    case 'side':
      return special ? C.sideLoop : C.side;
    case 'under':
      return C.under;
  }
}

/** A forward-pointing V of two quads on the deck at sample i. */
function chevron(path: RoadPath, i: number, ax: number, ay: number, az: number, hw: number, g: Soup, t: number, px: number, py: number, pz: number): void {
  const k = i * 3;
  const p = path.p, u = path.u, tt = path.t;
  rightAt(path, i, _R);
  const h = 0.05;
  const cx = p[k] - ax + u[k] * h, cy = p[k + 1] - ay + u[k + 1] * h, cz = p[k + 2] - az + u[k + 2] * h;
  const tx = tt[k], ty = tt[k + 1], tz = tt[k + 2];
  const wv = 0.9; // stroke width along the path
  for (let side = -1; side <= 1; side += 2) {
    const ro = side * hw * 0.7;
    // outer end at (ro, 0) → tip at (0, +2.4)
    const pts: [number, number][] = [
      [ro, 0],
      [0, 2.4],
      [ro, wv],
      [0, 2.4 + wv],
    ];
    for (const [r, fw] of pts) g.vert(cx + _R.x * r + tx * fw, cy + _R.y * r + ty * fw, cz + _R.z * r + tz * fw, u[k], u[k + 1], u[k + 2], C.chevron, t, px, py, pz);
    // winding: a0 = outer, b0 = tip, a1 = outer + fw, b1 = tip + fw; flip for the right side so the face points up
    if (side < 0) g.quad();
    else {
      const a0 = g.v - 4;
      const ix = g.idx;
      ix[g.i++] = a0;
      ix[g.i++] = a0 + 2;
      ix[g.i++] = a0 + 1;
      ix[g.i++] = a0 + 1;
      ix[g.i++] = a0 + 2;
      ix[g.i++] = a0 + 3;
    }
  }
}

/** 12 crates (4 × 3) across the deck end. */
function crateWall(path: RoadPath, i: number, ax: number, ay: number, az: number, o: BuildOpts, g: Soup, t: number): void {
  const k = i * 3;
  const p = path.p, u = path.u, tt = path.t;
  rightAt(path, i, _R);
  const s = 2.6;
  const cx = p[k] - ax, cy = p[k + 1] - ay, cz = p[k + 2] - az;
  for (let row = 0; row < 3; row++)
    for (let col = 0; col < 4; col++) {
      const r = (col - 1.5) * (o.width / 4) + (row & 1 ? 0.5 : -0.5);
      const h = s / 2 + row * s;
      const ox = cx + _R.x * r + u[k] * h, oy = cy + _R.y * r + u[k + 1] * h, oz = cz + _R.z * r + u[k + 2] * h;
      box(g, ox, oy, oz, _R.x, _R.y, _R.z, u[k], u[k + 1], u[k + 2], tt[k], tt[k + 1], tt[k + 2], s / 2, (row + col) & 1 ? C.crate : C.crate2, t, cx, cy, cz);
    }
}

const _f = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];
function box(g: Soup, x: number, y: number, z: number, rx: number, ry: number, rz: number, ux: number, uy: number, uz: number, tx: number, ty: number, tz: number, h: number, c: THREE.Color, t: number, px: number, py: number, pz: number): void {
  for (const [a, b, d] of _f) {
    // face normal in (R, U, T) basis
    const nx = rx * a + ux * b + tx * d, ny = ry * a + uy * b + ty * d, nz = rz * a + uz * b + tz * d;
    // two tangents of the face
    let e1: number[], e2: number[];
    if (a) {
      e1 = [ux, uy, uz];
      e2 = [tx, ty, tz];
    } else if (b) {
      e1 = [tx, ty, tz];
      e2 = [rx, ry, rz];
    } else {
      e1 = [rx, ry, rz];
      e2 = [ux, uy, uz];
    }
    const sg = a + b + d; // ±1
    const fx = x + nx * h, fy = y + ny * h, fz = z + nz * h;
    const corners: [number, number][] = [
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1],
    ];
    for (const [i, j] of corners) {
      const ii = -i * sg; // e1 × e2 = −(base normal): flip so the quad faces out
      g.vert(fx + (e1[0] * ii + e2[0] * j) * h, fy + (e1[1] * ii + e2[1] * j) * h, fz + (e1[2] * ii + e2[2] * j) * h, nx, ny, nz, c, t, px, py, pz);
    }
    g.quad();
  }
}

/** Pylon geometry: a unit-height tapered column (base at y = 0) with a wide cap at the top. */
export function pylonGeometry(): THREE.BufferGeometry {
  const col = new THREE.CylinderGeometry(0.8, 1, 1, 10, 1, true);
  col.translate(0, 0.5, 0);
  return col;
}

/** Sky hook: two crossed vertical quads, base at y = 0, height 1, bright at the bottom fading to black (additive). */
export function hookGeometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  const w = 0.9;
  const pos = new Float32Array([-w, 0, 0, w, 0, 0, -w, 1, 0, w, 1, 0, 0, 0, -w, 0, 0, w, 0, 1, -w, 0, 1, w]);
  const c0 = [0.35, 0.95, 1.0];
  const col = new Float32Array(8 * 3);
  for (let v = 0; v < 8; v++) {
    const top = v % 4 >= 2;
    col[v * 3] = top ? 0 : c0[0];
    col[v * 3 + 1] = top ? 0 : c0[1];
    col[v * 3 + 2] = top ? 0 : c0[2];
  }
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setIndex([0, 1, 2, 1, 3, 2, 4, 5, 6, 5, 7, 6]);
  g.computeBoundingSphere();
  return g;
}
