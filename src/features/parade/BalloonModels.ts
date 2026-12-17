import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * T8-N02 · the eight parade balloons, all original characters built from soft lobes (ellipsoids). Each character is
 * merged into ONE geometry (position, normal, uv for the seam gores, colour, aLobe = lobe centre xyz + flags) and
 * cached for the session. Model origin = the rope ring at the bottom centre; +Z = the character's front, +Y up.
 * Flags (aLobe.w): 0 skin · 1 Puff's spines (grow with uSpine) · 2 glows at night / always a little (eyes, windows,
 * flames) · 4 streamers (Glim: sway in the wind).
 */
export type BalloonId = 'sunny' | 'clank' | 'puff' | 'toast' | 'glim' | 'rex' | 'nana' | 'comet';
export const BALLOON_IDS: readonly BalloonId[] = ['sunny', 'clank', 'puff', 'toast', 'glim', 'rex', 'nana', 'comet'];

interface Lobe {
  c: [number, number, number];
  r: [number, number, number];
  col: number;
  /** Optional orientation: the lobe's +Y axis points along this direction. */
  up?: [number, number, number];
  flag?: number;
  /** Mirror across X (adds the twin at −x). */
  mirror?: boolean;
}

export interface BalloonDef {
  id: BalloonId;
  name: string;
  icon: string;
  /** Total height (m), mass (kg incl. helium), handlers, rope length (m). */
  height: number;
  mass: number;
  handlers: number;
  rope: number;
  lobes: Lobe[];
  blurb: string;
}

const C = {
  yellow: 0xffd84a, orange: 0xff9a3c, ink: 0x2a2a40, cream: 0xfff4e0, silver: 0xb9c3cf, steel: 0x8b97a6, cyan: 0x7fe9ff,
  red: 0xff5a5a, gold: 0xe8b84a, coral: 0xff7a6b, peach: 0xffb38a, mint: 0x9ee0c8, white: 0xffffff, toast: 0xe8b071,
  crust: 0xa8683a, butter: 0xffe39a, lilac: 0xb8a6e8, pink: 0xff9ec7, green: 0x6fbf73, dkgreen: 0x4f9a5a, skin: 0xf4c7a1,
  aqua: 0x5cc8d6, sky: 0x8fd0ec, violet: 0x8f7ad8,
};

function puffSpines(): Lobe[] {
  const out: Lobe[] = [];
  const n = 16;
  for (let i = 0; i < n; i++) {
    // fibonacci sphere over the upper / side body
    const y = 1 - ((i + 0.5) / n) * 1.6;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const a = i * 2.39996;
    const dx = Math.cos(a) * r, dz = Math.sin(a) * r;
    out.push({ c: [dx * 7.6, 9 + y * 7.1, dz * 7.6], r: [0.45, 2.2, 0.45], col: C.cream, up: [dx, y, dz], flag: 1 });
  }
  return out;
}

function glimStreamers(): Lobe[] {
  const out: Lobe[] = [];
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2 + 0.3;
    const rr = i % 2 ? 6.5 : 4;
    const len = i % 3 === 0 ? 15 : 11;
    out.push({ c: [Math.sin(a) * rr, 27 - len, Math.cos(a) * rr], r: [0.55, len, 0.55], col: i % 2 ? C.pink : C.cyan, flag: 4 | 2 });
  }
  return out;
}

export const BALLOONS: readonly BalloonDef[] = [
  {
    id: 'sunny', name: 'Sunny', icon: '🦆', height: 24, mass: 1100, handlers: 16, rope: 26,
    blurb: 'the sunglasses duck',
    lobes: [
      { c: [0, 8, 0], r: [7, 6, 8], col: C.yellow },
      { c: [0, 16, 4], r: [5, 5, 5], col: C.yellow },
      { c: [0, 14.8, 9.2], r: [2.8, 1.2, 3.2], col: C.orange },
      { c: [2.1, 17, 8.4], r: [1.9, 1.35, 0.7], col: C.ink, mirror: true },
      { c: [0, 17.2, 8.9], r: [0.9, 0.35, 0.4], col: C.ink },
      { c: [7, 9, 0], r: [1.5, 3.6, 5.2], col: C.yellow, up: [0.5, 1, 0], mirror: true },
      { c: [0, 10.5, -8], r: [3, 2, 2.8], col: C.yellow, up: [0, 1, -0.8] },
      { c: [3, 1.4, 3], r: [2.1, 0.8, 2.8], col: C.orange, mirror: true },
      { c: [0, 21.3, 3.2], r: [0.9, 2.1, 0.9], col: C.orange, up: [0, 1, -0.4] },
    ],
  },
  {
    id: 'clank', name: 'Clank', icon: '🤖', height: 30, mass: 1500, handlers: 18, rope: 30,
    blurb: 'the tin robot with a wind-up key',
    lobes: [
      { c: [0, 13, 0], r: [6, 7, 5], col: C.silver },
      { c: [0, 23, 0], r: [4.6, 4, 4.6], col: C.silver },
      { c: [1.7, 23.4, 4.2], r: [1.15, 1.15, 0.55], col: C.cyan, flag: 2, mirror: true },
      { c: [0, 21.3, 4.3], r: [2.2, 0.5, 0.4], col: C.ink },
      { c: [0, 28, 0], r: [0.5, 2.1, 0.5], col: C.steel },
      { c: [0, 30.6, 0], r: [1.15, 1.15, 1.15], col: C.red, flag: 2 },
      { c: [8, 14, 0], r: [1.6, 5.6, 1.6], col: C.steel, up: [0.25, 1, 0], mirror: true },
      { c: [9.3, 8, 0.6], r: [1.9, 1.9, 1.9], col: C.silver, mirror: true },
      { c: [2.6, 3.6, 0], r: [1.9, 3.6, 1.9], col: C.steel, mirror: true },
      { c: [0, 15, -6], r: [0.8, 0.8, 1.6], col: C.gold },
      { c: [2.2, 15, -7.4], r: [2.1, 1.5, 0.55], col: C.gold, mirror: true },
      { c: [0, 14, 4.8], r: [1.6, 1.6, 0.45], col: C.coral, flag: 2 },
    ],
  },
  {
    id: 'puff', name: 'Puff', icon: '🐡', height: 18, mass: 900, handlers: 14, rope: 24,
    blurb: 'the pufferfish (hit it once: it puffs; twice: BANG)',
    lobes: [
      { c: [0, 9, 0], r: [8, 7.5, 8], col: C.peach },
      { c: [0, 7, 2.2], r: [6.6, 5.6, 6.8], col: C.cream },
      { c: [3.2, 11.2, 6.2], r: [1.7, 1.9, 1.3], col: C.white, mirror: true },
      { c: [3.35, 11.4, 7.25], r: [0.85, 0.95, 0.5], col: C.ink, mirror: true },
      { c: [0, 8.4, 8.1], r: [1.7, 1.15, 1.1], col: C.coral },
      { c: [0, 9, -9], r: [0.6, 3.6, 3.1], col: C.mint },
      { c: [8.1, 8, 1], r: [0.55, 2.5, 2.1], col: C.mint, up: [1, 0.4, 0], mirror: true },
      ...puffSpines(),
    ],
  },
  {
    id: 'toast', name: 'Sir Toast', icon: '🍞', height: 30, mass: 1400, handlers: 18, rope: 30,
    blurb: 'a knight made of toast, with a butter shield',
    lobes: [
      { c: [0, 13.5, -0.3], r: [7.6, 9.6, 2.1], col: C.crust },
      { c: [0, 13.5, 0.2], r: [7, 9, 2.2], col: C.toast },
      { c: [2.4, 16.5, 2.25], r: [0.95, 1.15, 0.45], col: C.ink, mirror: true },
      { c: [0, 12.8, 2.3], r: [2.3, 0.6, 0.45], col: C.coral },
      { c: [0, 24.8, 0], r: [4.6, 3.6, 3.6], col: C.silver },
      { c: [0, 29.2, -1], r: [1, 3, 2.6], col: C.coral },
      { c: [8, 13, 0.5], r: [1.4, 4.6, 1.4], col: C.toast, mirror: true },
      { c: [2.5, 2.6, 0], r: [1.6, 3, 1.6], col: C.toast, mirror: true },
      { c: [-10, 12, 2.2], r: [3.6, 4.3, 0.85], col: C.butter },
      { c: [9.2, 17, 2], r: [0.55, 6.5, 0.55], col: C.silver, up: [0.15, 1, 0.2] },
      { c: [9, 11.2, 1.4], r: [1.8, 0.45, 0.6], col: C.gold },
    ],
  },
  {
    id: 'glim', name: 'Glim', icon: '🪼', height: 42, mass: 1300, handlers: 16, rope: 34,
    blurb: 'a jellyfish with 40 m streamers',
    lobes: [
      { c: [0, 33, 0], r: [9, 7.5, 9], col: C.lilac, flag: 2 },
      { c: [0, 27.6, 0], r: [10.2, 2.1, 10.2], col: C.pink },
      { c: [0, 30, 0], r: [7, 4, 7], col: C.violet },
      { c: [3, 33.5, 8], r: [1.2, 1.5, 0.6], col: C.ink, mirror: true },
      { c: [0, 31.6, 8.6], r: [1.6, 0.5, 0.4], col: C.coral },
      ...glimStreamers(),
    ],
  },
  {
    id: 'rex', name: 'Rex', icon: '🦕', height: 24, mass: 1600, handlers: 20, rope: 28,
    blurb: 'a sleepy green dinosaur in a nightcap',
    lobes: [
      { c: [0, 10, 0], r: [6, 6, 9], col: C.green },
      { c: [0, 8.6, 1.5], r: [5, 4.6, 7.6], col: C.mint },
      { c: [0, 17, 9], r: [4, 4, 5], col: C.green },
      { c: [0, 16, 13.6], r: [3, 2.5, 3], col: C.green },
      { c: [2.3, 18.4, 12], r: [1.25, 0.45, 0.65], col: C.ink, mirror: true },
      { c: [0, 21.8, 8], r: [2.5, 3.1, 2.5], col: C.coral, up: [0, 1, -0.5] },
      { c: [0, 24.6, 6.4], r: [1.05, 1.05, 1.05], col: C.cream },
      { c: [0, 8, -12], r: [3, 3, 6], col: C.green, up: [0, 0.3, -1] },
      { c: [0, 6.5, -18], r: [1.8, 1.8, 4], col: C.green, up: [0, 0.4, -1] },
      { c: [4, 2.6, 5], r: [2.2, 3, 2.2], col: C.dkgreen, mirror: true },
      { c: [4, 2.6, -5], r: [2.2, 3, 2.2], col: C.dkgreen, mirror: true },
      { c: [0, 16, -3], r: [0.6, 1.9, 1.5], col: C.butter },
      { c: [0, 15.6, 0.5], r: [0.6, 1.9, 1.5], col: C.butter },
      { c: [0, 15.2, -6.5], r: [0.6, 1.7, 1.4], col: C.butter },
    ],
  },
  {
    id: 'nana', name: 'Nana', icon: '👵', height: 30, mass: 1400, handlers: 18, rope: 30,
    blurb: 'a grandmother knitting a scarf',
    lobes: [
      { c: [0, 10, 0], r: [7, 10, 6], col: C.lilac },
      { c: [0, 17.5, 0], r: [7.6, 3, 6.6], col: C.mint },
      { c: [0, 23.4, 0.5], r: [4.2, 4.5, 4.2], col: C.skin },
      { c: [0, 25.6, -0.6], r: [4.5, 3, 4.5], col: C.white },
      { c: [0, 28.2, -1.6], r: [2.6, 2.2, 2.6], col: C.white },
      { c: [1.6, 23.8, 4.3], r: [1.25, 1, 0.45], col: C.ink, mirror: true },
      { c: [2.6, 22.2, 3.6], r: [1, 0.8, 0.5], col: C.pink, mirror: true },
      { c: [5, 15, 4], r: [1.5, 3.6, 1.5], col: C.lilac, up: [-0.4, 1, 0.6], mirror: true },
      { c: [0, 13, 6.6], r: [4, 1.25, 1], col: C.coral },
      { c: [0, 8.8, 7.6], r: [2, 2, 2], col: C.red },
      { c: [1.6, 15, 7], r: [0.25, 3, 0.25], col: C.cream, up: [0.4, 1, 0.3], mirror: true },
    ],
  },
  {
    id: 'comet', name: 'the Comet', icon: '🚀', height: 36, mass: 1500, handlers: 16, rope: 32,
    blurb: 'a pastel rocket at the back',
    lobes: [
      { c: [0, 18, 0], r: [5.5, 13, 5.5], col: C.cream },
      { c: [0, 31.5, 0], r: [4, 5, 4], col: C.coral },
      { c: [0, 21, 0], r: [5.75, 1.5, 5.75], col: C.aqua },
      { c: [0, 14, 0], r: [5.75, 1.5, 5.75], col: C.aqua },
      { c: [0, 24.5, 5.1], r: [2, 2, 0.65], col: C.sky, flag: 2 },
      { c: [0, 7, 5.2], r: [0.8, 4, 3], col: C.coral, up: [0, 1, 0.3] },
      { c: [4.5, 7, -2.6], r: [0.8, 4, 3], col: C.coral, up: [0.3, 1, -0.15], mirror: true },
      { c: [0, 3, 0], r: [3, 3.6, 3], col: C.butter, flag: 2 },
      { c: [0, 1, 0], r: [1.8, 2, 1.8], col: C.orange, flag: 2 },
    ],
  },
];

export const BALLOON_BY: Record<BalloonId, BalloonDef> = Object.fromEntries(BALLOONS.map((b) => [b.id, b])) as Record<BalloonId, BalloonDef>;

/** Expanded lobe list (mirrors added). */
export function lobesOf(def: BalloonDef): Lobe[] {
  const out: Lobe[] = [];
  for (const l of def.lobes) {
    out.push(l);
    if (l.mirror) out.push({ ...l, c: [-l.c[0], l.c[1], l.c[2]], up: l.up ? [-l.up[0], l.up[1], l.up[2]] : undefined, mirror: false });
  }
  return out;
}

/** The biggest lobes as collision balls (model space centre + radius), at most n. */
export function collisionBalls(def: BalloonDef, n: number): { x: number; y: number; z: number; r: number }[] {
  const ls = lobesOf(def).filter((l) => !(l.flag && l.flag & 5));
  ls.sort((a, b) => b.r[0] * b.r[1] * b.r[2] - a.r[0] * a.r[1] * a.r[2]);
  return ls.slice(0, n).map((l) => ({ x: l.c[0], y: l.c[1], z: l.c[2], r: Math.cbrt(l.r[0] * l.r[1] * l.r[2]) * 0.92 }));
}

/** Rough frontal area (m²) for the wind and the bounding radius (m) about the centre of buoyancy. */
export function shapeStats(def: BalloonDef): { area: number; radius: number; cy: number } {
  let a = 0, cy = 0, w = 0;
  const ls = lobesOf(def);
  for (const l of ls) {
    const v = l.r[0] * l.r[1] * l.r[2];
    a += Math.PI * l.r[0] * l.r[1];
    cy += l.c[1] * v;
    w += v;
  }
  cy /= w || 1;
  let r = 0;
  for (const l of ls) r = Math.max(r, Math.sqrt(l.c[0] ** 2 + (l.c[1] - cy) ** 2 + l.c[2] ** 2) + Math.max(l.r[0], l.r[1], l.r[2]));
  return { area: a * 0.5, radius: r, cy };
}

const cache = new Map<string, THREE.BufferGeometry>();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _c = new THREE.Color();

/** Merged geometry of one character (cached per session; never dispose it yourself: `disposeBalloonGeometry`). */
export function balloonGeometry(def: BalloonDef, low: boolean): THREE.BufferGeometry {
  const key = `${def.id}:${low ? 1 : 0}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const parts: THREE.BufferGeometry[] = [];
  for (const l of lobesOf(def)) {
    const big = Math.max(l.r[0], l.r[1], l.r[2]);
    const ws = low ? (big > 4 ? 16 : 8) : big > 6 ? 28 : big > 2.5 ? 18 : 10;
    const hs = Math.max(6, Math.round(ws * 0.66));
    const g = new THREE.SphereGeometry(1, ws, hs);
    _q.identity();
    if (l.up) _q.setFromUnitVectors(_up, _v.set(l.up[0], l.up[1], l.up[2]).normalize());
    _m.compose(_v.set(l.c[0], l.c[1], l.c[2]), _q, new THREE.Vector3(l.r[0], l.r[1], l.r[2]));
    g.applyMatrix4(_m);
    const n = g.getAttribute('position').count;
    const col = new Float32Array(n * 3);
    const lobe = new Float32Array(n * 4);
    _c.setHex(l.col).convertSRGBToLinear();
    // spines grow out of their base (the end nearest the body), not their middle
    let bx = l.c[0], by = l.c[1], bz = l.c[2];
    if (l.flag && l.flag & 1 && l.up) {
      _v.set(l.up[0], l.up[1], l.up[2]).normalize();
      bx -= _v.x * l.r[1];
      by -= _v.y * l.r[1];
      bz -= _v.z * l.r[1];
    }
    for (let i = 0; i < n; i++) {
      col[i * 3] = _c.r;
      col[i * 3 + 1] = _c.g;
      col[i * 3 + 2] = _c.b;
      lobe[i * 4] = bx;
      lobe[i * 4 + 1] = by;
      lobe[i * 4 + 2] = bz;
      lobe[i * 4 + 3] = l.flag ?? 0;
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aLobe', new THREE.BufferAttribute(lobe, 4));
    parts.push(g);
  }
  const merged = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  merged.computeBoundingSphere();
  merged.computeBoundingBox();
  // drape / deflate move vertices: keep the bounds generous
  if (merged.boundingSphere) merged.boundingSphere.radius *= 1.6;
  cache.set(key, merged);
  return merged;
}

export function disposeBalloonGeometry(): void {
  for (const g of cache.values()) g.dispose();
  cache.clear();
}
