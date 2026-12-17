import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { SurfaceMaterial } from '../../core/Physics';
import { len2 } from '../../core/math';
import { GB } from './config';

/**
 * T8-N04 · the slab's ONE merged mesh (slab frame: origin = the ground at the centre, +Y up, no rotation at build):
 * a polar grid top sampled from the real ground (heights + surface colours), a soil rim wall, a jagged inverted-dome
 * underside with strata (noise in ABSOLUTE coordinates: the same spot gives the same rock), and the buildings that came
 * along (boxes with floor bands, gable roofs, tanks). Each building's vertices are one contiguous range, so a building
 * breaking off mid-flight just collapses its range (no rebuild). Vertex colours, `libMaterial('vc.flat')`.
 */

/** One section box of a building riding the slab (slab-local base centre, metres). */
export interface SlabSec {
  x: number; y: number; z: number; w: number; h: number; d: number; yaw: number;
  color: number; accent: number; style: number; seed: number; floorH: number; baseOff: number; groundH: number; lit: number;
}
/** A building on the slab: its vertex range + what the break-off needs. */
export interface SlabBuilding {
  start: number;
  count: number;
  /** Slab-local footprint centre, height, rough radius. */
  x: number; z: number; top: number; rad: number;
  secs: SlabSec[];
  wall: number;
  /** Broken off already. */
  gone: boolean;
}
export interface SlabRoof { x: number; y: number; z: number; w: number; d: number; h: number; yaw: number; color: number }
export interface SlabTank { x: number; y: number; z: number; r: number; h: number; color: number }
/** A lot handed to the builder (slab-local). */
export interface SlabLotIn { secs: SlabSec[]; roofs: SlabRoof[]; tanks: SlabTank[]; wall: number }

// ── tiny deterministic value noise (ABSOLUTE coordinates in) ──
function h3(x: number, y: number, z: number): number {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(z | 0, 1274126177)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h & 0xffff) / 0xffff;
}
function vnoise(x: number, y: number, z: number): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf), w = zf * zf * (3 - 2 * zf);
  const a = h3(xi, yi, zi), b = h3(xi + 1, yi, zi), c = h3(xi, yi + 1, zi), d = h3(xi + 1, yi + 1, zi);
  const e = h3(xi, yi, zi + 1), f = h3(xi + 1, yi, zi + 1), g = h3(xi, yi + 1, zi + 1), k = h3(xi + 1, yi + 1, zi + 1);
  const x1 = a + (b - a) * u, x2 = c + (d - c) * u, x3 = e + (f - e) * u, x4 = g + (k - g) * u;
  const y1 = x1 + (x2 - x1) * v, y2 = x3 + (x4 - x3) * v;
  return y1 + (y2 - y1) * w;
}
/** 3 octaves, -1..1. */
export function fbm3(x: number, y: number, z: number): number {
  return (vnoise(x, y, z) * 0.57 + vnoise(x * 2.03, y * 2.03, z * 2.03) * 0.29 + vnoise(x * 4.1, y * 4.1, z * 4.1) * 0.14) * 2 - 1;
}

const SURF: Partial<Record<SurfaceMaterial, number>> = {
  asphalt: 0x4a4d57, concrete: 0xd2cabd, grass: 0x6fa553, sand: 0xe8d3a0, snow: 0xf2f5fa, dirt: 0x8a6a4a,
  gravel: 0x9a948a, rock: 0x8c8781, foliage: 0x4f9a5a, water: 0x6a8f8f, metal: 0x8f9298, wood: 0x9a7a55, glass: 0xa8c4cc,
};
const BIOME_TINT: [string, number][] = [
  ['neon', 0x3a2c66], ['candy', 0xf3a6cb], ['violet', 0x8c6ad0], ['desert', 0xe2c48e], ['alpine', 0xeef2f6], ['snow', 0xeef2f6],
  ['ash', 0x55504c], ['volcan', 0x4a4440], ['jungle', 0x3f8a44], ['savanna', 0xc8b06a], ['crystal', 0xb9d8f0], ['voxel', 0x78b860],
];
const STRATA = [0x5a3f2a, 0x8f6440, 0xb49870, 0x7c746c, 0x5f5a56];
const _c = new THREE.Color();
const _c2 = new THREE.Color();

/** Growable build buffers (allocations at lift time only). */
class Buf {
  pos: number[] = [];
  col: number[] = [];
  idx: number[] = [];
  get n(): number {
    return this.pos.length / 3;
  }
  v(x: number, y: number, z: number, c: THREE.Color): number {
    this.pos.push(x, y, z);
    this.col.push(c.r, c.g, c.b);
    return this.n - 1;
  }
  tri(a: number, b: number, c: number): void {
    this.idx.push(a, b, c);
  }
  /** A quad (counter-clockwise from outside: a b c d) with one colour. */
  quad(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, dx: number, dy: number, dz: number, c: THREE.Color): void {
    const a = this.v(ax, ay, az, c), b = this.v(bx, by, bz, c), cc = this.v(cx, cy, cz, c), d = this.v(dx, dy, dz, c);
    this.idx.push(a, b, cc, a, cc, d);
  }
}

/** Sampled top grid (filled by `sampleRing` slices, then `build`). */
export class SlabSampler {
  readonly NR: number;
  readonly NS: number;
  /** Rim radius per segment (jagged). */
  readonly rim: Float32Array;
  /** Heights (relative to y0) and colours per grid vertex: index 0 = centre, then ring i (1..NR) × segment s. */
  readonly h: Float32Array;
  readonly c: Uint32Array;
  ring = 0;
  y0 = 0;
  constructor(
    private ctx: GameContext,
    readonly cx: number,
    readonly cz: number,
    readonly r: number,
    phone: boolean,
  ) {
    this.NR = phone ? 16 : 24;
    this.NS = phone ? 32 : 48;
    this.rim = new Float32Array(this.NS);
    this.h = new Float32Array(1 + this.NR * this.NS);
    this.c = new Uint32Array(1 + this.NR * this.NS);
    const off = ctx.origin.offset;
    const ax = cx + off.x, az = cz + off.z;
    for (let s = 0; s < this.NS; s++) {
      const a = (s / this.NS) * Math.PI * 2;
      this.rim[s] = r * (0.97 + 0.07 * fbm3(ax * 0.01 + Math.cos(a) * 2.2, 0.5, az * 0.01 + Math.sin(a) * 2.2));
    }
    this.y0 = this.ground(cx, cz);
    this.h[0] = 0;
    this.c[0] = this.color(cx, cz);
  }

  private ground(x: number, z: number): number {
    const g = this.ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : this.y0;
  }

  private color(x: number, z: number): number {
    let hex = 0x6fa553;
    try {
      hex = SURF[this.ctx.world.surfaceAt(x, z)] ?? hex;
    } catch {
      /* world */
    }
    return hex;
  }

  /** Sample one ring (≈ NS ground queries); true when every ring is done. */
  sampleRing(): boolean {
    if (this.ring >= this.NR) return true;
    const i = ++this.ring;
    const { NS } = this;
    for (let s = 0; s < NS; s++) {
      const a = (s / NS) * Math.PI * 2;
      const rr = (this.rim[s] * i) / this.NR;
      const x = this.cx + Math.sin(a) * rr, z = this.cz + Math.cos(a) * rr;
      const k = 1 + (i - 1) * NS + s;
      this.h[k] = this.ground(x, z) - this.y0;
      this.c[k] = this.color(x, z);
    }
    return this.ring >= this.NR;
  }

  /** Biome tint of the slab (terrain.biomeAt), null = none. */
  biomeTint(): number | null {
    let b = '';
    try {
      b = this.ctx.terrain?.biomeAt?.(this.cx, this.cz) ?? '';
    } catch {
      return null;
    }
    for (const [k, hex] of BIOME_TINT) if (b.includes(k)) return hex;
    return null;
  }
}

export interface SlabGeo {
  geometry: THREE.BufferGeometry;
  buildings: SlabBuilding[];
  /** Vertex / index counts of the top surface (the plateau trimesh uses the first ones). */
  topVerts: number;
  topIdx: number;
  /** Index count of the slab itself (top + rim + underside, before the buildings): the plateau trimesh. */
  slabIdx: number;
  /** Highest point above y0 (buildings included) and the lowest (the underside). */
  maxY: number;
  minY: number;
}

/** Build the merged geometry from a finished sampler + the lots (slab-local). */
export function buildSlabGeometry(sm: SlabSampler, lots: SlabLotIn[], absX: number, absZ: number): SlabGeo {
  const { NR, NS, r } = sm;
  const B = new Buf();
  const tint = sm.biomeTint();
  // ── top grid ──
  const vcol = (hex: number, x: number, z: number) => {
    _c.setHex(hex);
    if (tint !== null && (hex === 0x6fa553 || hex === 0x4f9a5a)) _c.lerp(_c2.setHex(tint), 0.6);
    const n = fbm3((absX + x) * 0.13, 0.3, (absZ + z) * 0.13) * 0.09;
    _c.r = Math.max(0, _c.r * (1 + n));
    _c.g = Math.max(0, _c.g * (1 + n));
    _c.b = Math.max(0, _c.b * (1 + n));
    return _c;
  };
  const LIFT = 0.04;
  B.v(0, sm.h[0] + LIFT, 0, vcol(sm.c[0], 0, 0));
  for (let i = 1; i <= NR; i++) {
    for (let s = 0; s < NS; s++) {
      const a = (s / NS) * Math.PI * 2;
      const rr = (sm.rim[s] * i) / NR;
      const x = Math.sin(a) * rr, z = Math.cos(a) * rr;
      const k = 1 + (i - 1) * NS + s;
      B.v(x, sm.h[k] + LIFT, z, vcol(sm.c[k], x, z));
    }
  }
  for (let s = 0; s < NS; s++) {
    const s1 = (s + 1) % NS;
    B.tri(0, 1 + s, 1 + s1);
  }
  for (let i = 1; i < NR; i++) {
    const a0 = 1 + (i - 1) * NS, b0 = 1 + i * NS;
    for (let s = 0; s < NS; s++) {
      const s1 = (s + 1) % NS;
      B.tri(a0 + s, b0 + s, b0 + s1);
      B.tri(a0 + s, b0 + s1, a0 + s1);
    }
  }
  const topVerts = B.n;
  const topIdx = B.idx.length;
  let maxY = 0;
  for (let k = 0; k < sm.h.length; k++) maxY = Math.max(maxY, sm.h[k]);
  // ── rim wall (soil) + jagged underside ──
  const rimD = GB.rimDepth * r, coreD = GB.coreDepth * r;
  const NU = NR > 16 ? 10 : 7;
  const outer = 1 + (NR - 1) * NS;
  // wall: top edge (copy of the outer ring) → rimD below the lowest point of that edge
  let minEdge = 0;
  for (let s = 0; s < NS; s++) minEdge = Math.min(minEdge, sm.h[outer + s]);
  const ring0 = B.n;
  const ringV = (j: number, s: number) => {
    // j = 0 top edge, 1 wall foot, 2..NU+1 underside toward the apex
    const a = (s / NS) * Math.PI * 2;
    let rr: number, y: number;
    if (j === 0) {
      rr = sm.rim[s];
      y = sm.h[outer + s] + LIFT;
    } else {
      const u = (j - 1) / NU; // 0 rim foot .. 1 apex
      rr = sm.rim[s] * Math.pow(1 - u, 0.75);
      y = minEdge - rimD - (coreD - rimD) * (1 - (1 - u) * (1 - u));
    }
    const x = Math.sin(a) * rr, z = Math.cos(a) * rr;
    let jx = x, jy = y, jz = z;
    if (j > 0) {
      const n = fbm3((absX + x) * 0.05, y * 0.07, (absZ + z) * 0.05);
      const amp = r * (j === 1 ? 0.03 : 0.07);
      jy += n * amp;
      const rad = rr > 0.5 ? 1 + (n * amp * 0.6) / rr : 1;
      jx *= rad;
      jz *= rad;
    }
    // strata by depth below the surface (wavy bands), darker in cracks
    const depth = (-jy + sm.h[outer + s]) / Math.max(1, coreD);
    const wav = fbm3((absX + x) * 0.02, 0.7, (absZ + z) * 0.02) * 0.08;
    const band = Math.min(STRATA.length - 1, Math.max(0, Math.floor((depth + wav) * 6.5)));
    _c.setHex(j === 0 ? 0x4a3524 : STRATA[band]);
    const shade = 0.82 + 0.3 * vnoise((absX + jx) * 0.3, jy * 0.3, (absZ + jz) * 0.3);
    _c.multiplyScalar(shade);
    return B.v(jx, jy, jz, _c);
  };
  const rows = NU + 2;
  for (let j = 0; j < rows; j++) for (let s = 0; s < NS; s++) ringV(j, s);
  // apex
  _c.setHex(STRATA[STRATA.length - 1]).multiplyScalar(0.8);
  const apex = B.v(0, minEdge - coreD - r * 0.05, 0, _c);
  for (let j = 0; j < rows - 1; j++) {
    const a0 = ring0 + j * NS, b0 = ring0 + (j + 1) * NS;
    for (let s = 0; s < NS; s++) {
      const s1 = (s + 1) % NS;
      // outward-facing (seen from outside / below)
      B.tri(a0 + s, b0 + s1, a0 + s1);
      B.tri(a0 + s, b0 + s, b0 + s1);
    }
  }
  const last = ring0 + (rows - 1) * NS;
  for (let s = 0; s < NS; s++) B.tri(last + (s + 1) % NS, last + s, apex);
  const minY = minEdge - coreD - r * 0.05;
  const slabIdx = B.idx.length;
  // ── buildings ──
  const buildings: SlabBuilding[] = [];
  for (const lot of lots) {
    const start = B.n;
    let top = 0, sx = 0, sz = 0, rad = 0;
    for (const s of lot.secs) {
      addSection(B, s);
      top = Math.max(top, s.y + s.h);
      sx += s.x;
      sz += s.z;
    }
    for (const rf of lot.roofs) {
      addRoof(B, rf);
      top = Math.max(top, rf.y + rf.h);
    }
    for (const t of lot.tanks) addTank(B, t);
    const n = Math.max(1, lot.secs.length);
    sx /= n;
    sz /= n;
    for (const s of lot.secs) rad = Math.max(rad, len2(s.x - sx, s.z - sz) + 0.5 * len2(s.w, s.d));
    buildings.push({ start, count: B.n - start, x: sx, z: sz, top, rad, secs: lot.secs, wall: lot.wall, gone: false });
    maxY = Math.max(maxY, top);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(B.pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(B.col, 3));
  g.setIndex(B.idx);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return { geometry: g, buildings, topVerts, topIdx, slabIdx, maxY, minY };
}

/** A section box with floor bands (window strip + spandrel per floor; storefront at the bottom). */
function addSection(B: Buf, s: SlabSec): void {
  const cs = Math.cos(s.yaw), sn = Math.sin(s.yaw);
  const hw = s.w / 2, hd = s.d / 2;
  // corners (local X along w, Z along d) → slab frame, rotation about Y by yaw (three's convention)
  const X = (lx: number, lz: number) => s.x + cs * lx + sn * lz;
  const Z = (lx: number, lz: number) => s.z - sn * lx + cs * lz;
  const cx = [X(-hw, -hd), X(hw, -hd), X(hw, hd), X(-hw, hd)];
  const cz = [Z(-hw, -hd), Z(hw, -hd), Z(hw, hd), Z(-hw, hd)];
  const glass = s.style === 1;
  const wall = _c.setHex(s.color);
  const wr = wall.r, wg = wall.g, wb = wall.b;
  _c2.setHex(glass ? 0x6f9fc0 : 0x34404e);
  if (glass) _c2.lerp(_c.setRGB(wr, wg, wb), 0.25);
  const winR = _c2.r, winG = _c2.g, winB = _c2.b;
  let floors = Math.max(1, Math.round(s.h / Math.max(2.5, s.floorH || 3.3)));
  if (floors > 36) floors = 36;
  const fh = s.h / floors;
  const y0 = s.y;
  const c = new THREE.Color();
  for (let f = 0; f < 4; f++) {
    const a = (f + 1) % 4, b = f;
    const ax = cx[a], az = cz[a], bx = cx[b], bz = cz[b];
    for (let k = 0; k < floors; k++) {
      const yb = y0 + k * fh, ym = yb + fh * (glass ? 0.12 : 0.38), yt = yb + fh;
      // spandrel
      c.setRGB(wr, wg, wb);
      B.quad(ax, yb, az, bx, yb, bz, bx, ym, bz, ax, ym, az, c);
      // window strip
      c.setRGB(winR, winG, winB);
      if (k === 0 && s.groundH > 0 && !glass) c.setRGB(winR * 0.7 + 0.1, winG * 0.7 + 0.08, winB * 0.7 + 0.05);
      B.quad(ax, ym, az, bx, ym, bz, bx, yt, bz, ax, yt, az, c);
    }
  }
  // roof slab
  c.setRGB(wr * 0.8, wg * 0.8, wb * 0.8);
  const yt = y0 + s.h;
  B.quad(cx[0], yt, cz[0], cx[3], yt, cz[3], cx[2], yt, cz[2], cx[1], yt, cz[1], c);
}

function addRoof(B: Buf, r: SlabRoof): void {
  const cs = Math.cos(r.yaw), sn = Math.sin(r.yaw);
  const hw = r.w / 2, hd = r.d / 2;
  const X = (lx: number, lz: number) => r.x + cs * lx + sn * lz;
  const Z = (lx: number, lz: number) => r.z - sn * lx + cs * lz;
  const c = new THREE.Color().setHex(r.color);
  const y0 = r.y, y1 = r.y + r.h;
  // two slopes (ridge along local X at z = 0)
  B.quad(X(-hw, 0), y1, Z(-hw, 0), X(hw, 0), y1, Z(hw, 0), X(hw, -hd), y0, Z(hw, -hd), X(-hw, -hd), y0, Z(-hw, -hd), c);
  B.quad(X(hw, 0), y1, Z(hw, 0), X(-hw, 0), y1, Z(-hw, 0), X(-hw, hd), y0, Z(-hw, hd), X(hw, hd), y0, Z(hw, hd), c);
  // gables
  c.multiplyScalar(0.85);
  const a = B.v(X(-hw, -hd), y0, Z(-hw, -hd), c), b = B.v(X(-hw, 0), y1, Z(-hw, 0), c), d = B.v(X(-hw, hd), y0, Z(-hw, hd), c);
  B.tri(a, d, b);
  const e = B.v(X(hw, hd), y0, Z(hw, hd), c), f = B.v(X(hw, 0), y1, Z(hw, 0), c), g = B.v(X(hw, -hd), y0, Z(hw, -hd), c);
  B.tri(e, g, f);
}

function addTank(B: Buf, t: SlabTank): void {
  const c = new THREE.Color().setHex(t.color);
  const N = 8;
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * Math.PI * 2, a1 = ((i + 1) / N) * Math.PI * 2;
    const x0 = t.x + Math.sin(a0) * t.r, z0 = t.z + Math.cos(a0) * t.r, x1 = t.x + Math.sin(a1) * t.r, z1 = t.z + Math.cos(a1) * t.r;
    B.quad(x0, t.y, z0, x1, t.y, z1, x1, t.y + t.h, z1, x0, t.y + t.h, z0, c);
  }
}

/** Collapse a building's vertex range to one point (it broke off): no rebuild, one upload. */
export function hideBuilding(g: THREE.BufferGeometry, b: SlabBuilding): void {
  const pa = g.getAttribute('position') as THREE.BufferAttribute;
  const arr = pa.array as Float32Array;
  const o = b.start * 3;
  const x = arr[o], y = arr[o + 1], z = arr[o + 2];
  for (let i = b.start; i < b.start + b.count; i++) {
    arr[i * 3] = x;
    arr[i * 3 + 1] = y;
    arr[i * 3 + 2] = z;
  }
  pa.needsUpdate = true;
}

/** One shared tree geometry (cone crown + trunk, vertex colours) for the slab's instanced trees. */
export function treeGeometry(): THREE.BufferGeometry {
  const B = new Buf();
  const c = new THREE.Color();
  const N = 6;
  // trunk
  c.setHex(0x6b4a30);
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * Math.PI * 2, a1 = ((i + 1) / N) * Math.PI * 2;
    const r = 0.35;
    B.quad(Math.sin(a0) * r, 0, Math.cos(a0) * r, Math.sin(a1) * r, 0, Math.cos(a1) * r, Math.sin(a1) * r, 2.6, Math.cos(a1) * r, Math.sin(a0) * r, 2.6, Math.cos(a0) * r, c);
  }
  // two crown cones
  for (const [y0, h, r, hex] of [[2, 5, 2.6, 0x3f8a48], [4.6, 4.2, 1.9, 0x4f9a5a]] as const) {
    c.setHex(hex);
    const tip = B.v(0, y0 + h, 0, c);
    const base: number[] = [];
    for (let i = 0; i < N + 1; i++) {
      const a = (i / N) * Math.PI * 2;
      base.push(B.v(Math.sin(a) * r, y0, Math.cos(a) * r, c));
    }
    for (let i = 0; i < N; i++) B.tri(base[i], base[i + 1], tip);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(B.pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(B.col, 3));
  g.setIndex(B.idx);
  g.computeVertexNormals();
  return g;
}
