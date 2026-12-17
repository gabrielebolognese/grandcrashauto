import { hash2, sstep } from './noise';

/**
 * B06 · Jungle WATERFALLS + TOWER KARST: PURE, deterministic (ABSOLUTE coordinates). Imports noise only: the B06 def
 * imports this file while the biome registry initialises (its height raises the falls massifs and the karst towers),
 * the scatter keeps the pools / creeks / caves clear (workers), the live module (src/features/biome-jungle/falls.ts)
 * draws the water.
 *
 * W01 rivers keep a smooth low level (≤ ~8 m), so they never drop off a cliff: the falls are their own landforms.
 *  - FALLS MASSIF (one per 3 km cell, 70 %): a table hill (plateau) of radius R 260–520 m raised H 45–140 m above the
 *    land with steep walls; a creek grooved into its top runs to the LIP on its rim, where the wall turns near-vertical
 *    (a 4–7 m riser); the water drops into a plunge pool carved at the foot and leaves through an outflow groove.
 *  - GREAT FALLS "Thunder Falls" (one per 14 km cell, 85 %): the same at landmark scale: a 360–420 m table mountain
 *    (R 1.4–2.2 km), a 150–190 m wide curtain, a 150 m pool, and a CAVE behind the curtain (W06-style notch: the
 *    heightfield drops to the foot in a 140 m deep, 520 m long recess; the live module puts the rock roof back above
 *    `caveH` so a jet can fly through the curtain into the cave and out the side).
 * Frame of a site: origin at the lip, `a` = along u (downstream, off the lip: + = toward the pool), `b` = across.
 * The site is hash-only; the live module keeps the ones whose centre is jungle-dominant on dry land (sampler).
 * Salts 5140–5179.
 */

export interface FallsSite {
  /** 'f<ci>_<cj>' (falls) or 'g<ci>_<cj>' (great falls). */
  key: string;
  great: boolean;
  name: string;
  ci: number;
  cj: number;
  /** Lip (ABSOLUTE x/z) and the unit flow direction off the lip. */
  x: number;
  z: number;
  ux: number;
  uz: number;
  /** Plateau centre (ABSOLUTE), radius, raised height (= the drop, m). */
  px: number;
  pz: number;
  R: number;
  H: number;
  /** Lip width (m), creek depth (m). */
  W: number;
  creekD: number;
  /** Plunge pool: centre distance along u from the lip, radius, depth (m). */
  poolA: number;
  poolR: number;
  poolD: number;
  /** Cave behind the curtain (great falls; 0 = none): depth into the cliff, height of its roof, half length. */
  cave: number;
  caveH: number;
  caveHalf: number;
  /** Rim wobble phases. */
  p1: number;
  p2: number;
}

/** Tunables (pure data: the workers use the same numbers). */
export const JFALLS = {
  falls: { cell: 3000, chance: 0.7, R: [260, 520], H: [45, 140], W: [14, 46] },
  great: { cell: 14000, chance: 0.85, R: [1400, 2200], H: [360, 420], W: [150, 190], cave: 140, caveH: 130, caveHalfExtra: 170 },
  /** Fade-outs of the massifs: coast, city / airport flats (m). */
  coastFade: [500, 1100],
  flatFade: [1500, 3000],
  /** Outflow groove length (m). */
  outflow: 260,
} as const;

const FALLS_NAMES = ['Jade Veil', 'Howler Falls', 'Orchid Falls', 'Twin Ribbons', 'Monkey Ladder', 'Emerald Stair', 'Heron Drop', 'Mist Throat', 'Parrot Falls', 'Silver Thread', 'Kingfisher Falls', 'Moss Curtain', 'Echo Falls', 'Tapir Falls', 'Orchid Steps', 'Rain Gate'];

// ─────────────────────────────── memo ───────────────────────────────

class Memo {
  private m = new Map<number, FallsSite | null>();
  private seed = NaN;
  get(ci: number, cj: number, seed: number, make: (ci: number, cj: number, seed: number) => FallsSite | null): FallsSite | null {
    if (seed !== this.seed || this.m.size > 8192) {
      this.m.clear();
      this.seed = seed;
    }
    const k = (ci + 32768) * 65536 + (cj + 32768);
    const hit = this.m.get(k);
    if (hit !== undefined) return hit;
    const v = make(ci, cj, seed);
    this.m.set(k, v);
    return v;
  }
}
const smallMemo = new Memo();
const greatMemo = new Memo();

const lerp = (a: readonly number[], t: number) => a[0] + (a[1] - a[0]) * t;

function makeSite(ci: number, cj: number, seed: number, great: boolean): FallsSite | null {
  const P = great ? JFALLS.great : JFALLS.falls;
  const s0 = great ? 5160 : 5140;
  if (hash2(seed, ci, cj, s0) > P.chance) return null;
  const C = P.cell;
  const R = lerp(P.R, hash2(seed, ci, cj, s0 + 1));
  const H = lerp(P.H, hash2(seed, ci, cj, s0 + 2));
  const W = lerp(P.W, hash2(seed, ci, cj, s0 + 3));
  const ang = hash2(seed, ci, cj, s0 + 4) * Math.PI * 2;
  const ux = Math.cos(ang);
  const uz = Math.sin(ang);
  // plateau centre inside the cell's middle, so the whole massif (≤ ~1.35 R) stays inside the cell's 3×3 block
  const m = great ? 0.3 : 0.25;
  const px = (ci + m + (1 - 2 * m) * hash2(seed, ci, cj, s0 + 5)) * C;
  const pz = (cj + m + (1 - 2 * m) * hash2(seed, ci, cj, s0 + 6)) * C;
  const poolR = great ? 150 : W * 0.8 + 14;
  const G = JFALLS.great;
  return {
    key: `${great ? 'g' : 'f'}${ci}_${cj}`,
    great,
    name: great ? 'Thunder Falls' : FALLS_NAMES[Math.floor(hash2(seed, ci, cj, s0 + 7) * FALLS_NAMES.length) % FALLS_NAMES.length],
    ci,
    cj,
    x: px + ux * R,
    z: pz + uz * R,
    ux,
    uz,
    px,
    pz,
    R,
    H,
    W,
    creekD: great ? 7 : 3,
    poolA: poolR * (great ? 0.55 : 0.7),
    poolR,
    poolD: great ? 16 : 5.5,
    cave: great ? G.cave : 0,
    caveH: great ? G.caveH : 0,
    caveHalf: great ? W * 0.5 + G.caveHalfExtra : 0,
    p1: hash2(seed, ci, cj, s0 + 8) * 6.283,
    p2: hash2(seed, ci, cj, s0 + 9) * 6.283,
  };
}

/** The falls massif of a 3 km cell (null = none). Hash-only, memoized. */
export function fallsOf(ci: number, cj: number, seed: number): FallsSite | null {
  return smallMemo.get(ci, cj, seed, (i, j, s) => {
    const f = makeSite(i, j, s, false);
    // never inside a great falls' table mountain
    if (f && greatInfluence(f.px, f.pz, s, 1.45) > 0) return null;
    return f;
  });
}

/** The great falls of a 14 km cell (null = none). Hash-only, memoized. */
export function greatFallsOf(ci: number, cj: number, seed: number): FallsSite | null {
  return greatMemo.get(ci, cj, seed, (i, j, s) => makeSite(i, j, s, true));
}

/** > 0 when (ax, az) lies within `k` × R of a great falls' plateau centre (cheap: one memo lookup per nearby cell). */
function greatInfluence(ax: number, az: number, seed: number, k: number): number {
  const C = JFALLS.great.cell;
  const ci = Math.floor(ax / C);
  const cj = Math.floor(az / C);
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const g = greatFallsOf(ci + di, cj + dj, seed);
      if (!g) continue;
      const dx = ax - g.px;
      const dz = az - g.pz;
      const r = g.R * k;
      if (dx * dx + dz * dz < r * r) return 1;
    }
  }
  return 0;
}

// ─────────────────────────────── the landform ───────────────────────────────

/** Last `fallsShape` call (shading / scatter): 0..1 on the plateau top, the wet carve (creek / pool / outflow) and rock. */
export const FALLS_LAST = { top: 0, wet: 0, cliff: 0, cave: 0, infl: 0 };

/** Rim radius of a site at the angle whose cosine to the flow direction is `cu` (the lip sector stays round). */
function rimR(f: FallsSite, ang: number, cu: number): number {
  const wob = 0.11 * Math.sin(3 * ang + f.p1) + 0.06 * Math.sin(7 * ang + f.p2) + 0.03 * Math.sin(13 * ang + f.p1 * 2);
  return f.R * (1 + wob * sstep(0.97, 0.75, cu));
}

const CREEK = { b: 0, half: 0 };

/** The creek on the plateau at `la` m along the lip axis (la < 0 upstream): lateral offset of its centre + half width. */
export function creekAt(f: FallsSite, la: number, out: { b: number; half: number }): { b: number; half: number } {
  const t = -la / f.R;
  out.b = f.W * 0.7 * Math.sin(t * 7 + f.p1) * sstep(0.18, 0.4, t);
  out.half = f.W * (0.5 - 0.22 * sstep(0, 0.6, t)) + 1;
  return out;
}

/** The outflow groove below the pool at `la` m along the lip axis (la > poolA): lateral offset + half width. */
export function outflowAt(f: FallsSite, la: number, out: { b: number; half: number }): { b: number; half: number } {
  const t = (la - f.poolA) / JFALLS.outflow;
  out.b = f.W * 0.5 * Math.sin(t * 5 + f.p2) * sstep(0.1, 0.4, t);
  out.half = f.W * 0.4 + 3;
  return out;
}

/** Where the plateau's top edge meets the lip riser, along the lip axis (m, < 0: behind the lip point). */
export function lipEdgeA(f: FallsSite): number {
  return -f.R * 0.0255;
}

/**
 * Height ADDED by one site at an ABSOLUTE point (m; may be negative: pool / outflow below the land). Writes FALLS_LAST.
 * `fade` (0..1) scales it (coast / flats).
 */
function siteShape(f: FallsSite, ax: number, az: number, fade: number): number {
  const dx = ax - f.px;
  const dz = az - f.pz;
  const d2 = dx * dx + dz * dz;
  const reach = f.R * 1.25 + f.poolR + JFALLS.outflow;
  if (d2 > reach * reach) return 0;
  const d = Math.sqrt(d2);
  // lip frame
  const la = (ax - f.x) * f.ux + (az - f.z) * f.uz;
  const lb = -(ax - f.x) * f.uz + (az - f.z) * f.ux;
  const alb = lb < 0 ? -lb : lb;
  const cu = d > 1e-3 ? (dx * f.ux + dz * f.uz) / d : 0;
  const ang = Math.atan2(dz, dx);
  const Rr = rimR(f, ang, cu);
  const u = d / Rr;
  if (FALLS_LAST.infl < 1) FALLS_LAST.infl = Math.max(FALLS_LAST.infl, 1 - sstep(1.1, 1.35, u));
  // walls: steep everywhere (0.9 → 1.0 R), a near-vertical riser at the lip (and around the great falls' curtain)
  const lipBand = 1 - sstep(f.W * 0.8, f.W * (f.great ? 1.8 : 2.2), alb);
  const edge0 = 0.9 + 0.075 * lipBand;
  const wall = 1 - sstep(edge0 + (1 - edge0) * 0.02, 1.0 + 0.004 * (1 - lipBand), u);
  let rise = f.H * wall;
  // the cave behind the great curtain: the land drops to the foot in the recess (the live module roofs it)
  if (f.cave > 0 && la < 6 && la > -f.cave - 6 && alb < f.caveHalf + 6) {
    const inA = sstep(6, 0, la) * sstep(-f.cave - 6, -f.cave, la);
    const inB = sstep(f.caveHalf + 6, f.caveHalf, alb);
    const k = inA * inB;
    if (k > 0) {
      FALLS_LAST.cave = Math.max(FALLS_LAST.cave, k);
      rise *= 1 - k;
    }
  }
  let add = rise;
  if (wall > 0.5) {
    FALLS_LAST.top = Math.max(FALLS_LAST.top, sstep(0.5, 0.95, wall));
    // the creek: along the lip axis upstream, a gentle meander that straightens over the last 0.2 R
    if (la < 2 && la > -f.R * 0.95) {
      creekAt(f, la, CREEK);
      const mean = CREEK.b;
      const half = CREEK.half;
      const off = lb - mean;
      const ao = off < 0 ? -off : off;
      if (ao < half + 4) {
        const bank = 1 - sstep(half * 0.6, half + 4, ao);
        const cut = f.creekD * bank * sstep(f.R * 0.95, f.R * 0.75, -la);
        add -= cut;
        if (bank > 0.3) FALLS_LAST.wet = Math.max(FALLS_LAST.wet, bank);
      }
    }
  } else {
    // the plunge pool and the outflow groove at the foot
    const pa = la - f.poolA;
    const pr2 = pa * pa + lb * lb;
    const pR = f.poolR;
    if (pr2 < pR * pR * 1.6) {
      const q = Math.sqrt(pr2) / pR;
      const bowl = 1 - sstep(0.55, 1.12, q);
      if (bowl > 0) {
        add -= f.poolD * bowl * (1 - wall * 2);
        FALLS_LAST.wet = Math.max(FALLS_LAST.wet, sstep(0.05, 0.4, bowl));
      }
    }
    if (la > f.poolA && la < f.poolA + JFALLS.outflow) {
      const t = (la - f.poolA) / JFALLS.outflow;
      outflowAt(f, la, CREEK);
      const half = CREEK.half;
      const mean = CREEK.b;
      const off = lb - mean;
      const ao = off < 0 ? -off : off;
      if (ao < half + 5) {
        const cut = (f.great ? 5 : 2.4) * (1 - sstep(half * 0.5, half + 5, ao)) * (1 - sstep(0.55, 1, t));
        add -= cut * (1 - wall * 2);
        if (cut > 0.8) FALLS_LAST.wet = Math.max(FALLS_LAST.wet, 0.6);
      }
    }
  }
  // the rock walls (shading)
  FALLS_LAST.cliff = Math.max(FALLS_LAST.cliff, sstep(0.02, 0.15, wall) * sstep(0.98, 0.85, wall));
  return add * fade;
}

/**
 * The falls massifs' height change at an ABSOLUTE point (m, added to the land by the B06 def). coast = signed sea
 * distance, flat = city / airport distance. Resets and fills FALLS_LAST. ~0.1 µs away from every site.
 */
export function fallsCarve(ax: number, az: number, seed: number, coast: number, flat: number): number {
  FALLS_LAST.top = 0;
  FALLS_LAST.wet = 0;
  FALLS_LAST.cliff = 0;
  FALLS_LAST.cave = 0;
  FALLS_LAST.infl = 0;
  const fade = sstep(JFALLS.coastFade[0], JFALLS.coastFade[1], coast) * sstep(JFALLS.flatFade[0], JFALLS.flatFade[1], flat);
  if (fade <= 0) return 0;
  let add = 0;
  // great falls (14 km cells) then falls (3 km cells): the non-empty sites of the 3×3 block around the point's cell,
  // cached per block (height samples come in coherent rows: one compare per sample)
  const G = blockOf(GREAT_BLOCK, ax, az, seed);
  for (let i = 0; i < G.n; i++) add += siteShape(G.s[i], ax, az, fade);
  const F = blockOf(SMALL_BLOCK, ax, az, seed);
  for (let i = 0; i < F.n; i++) add += siteShape(F.s[i], ax, az, fade);
  return add;
}

interface Block {
  great: boolean;
  ci: number;
  cj: number;
  seed: number;
  n: number;
  s: FallsSite[];
}
const GREAT_BLOCK: Block = { great: true, ci: NaN, cj: NaN, seed: NaN, n: 0, s: [] };
const SMALL_BLOCK: Block = { great: false, ci: NaN, cj: NaN, seed: NaN, n: 0, s: [] };

function blockOf(b: Block, ax: number, az: number, seed: number): Block {
  const C = b.great ? JFALLS.great.cell : JFALLS.falls.cell;
  const ci = Math.floor(ax / C);
  const cj = Math.floor(az / C);
  if (ci === b.ci && cj === b.cj && seed === b.seed) return b;
  b.ci = ci;
  b.cj = cj;
  b.seed = seed;
  b.n = 0;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const f = b.great ? greatFallsOf(ci + di, cj + dj, seed) : fallsOf(ci + di, cj + dj, seed);
      if (f) b.s[b.n++] = f;
    }
  }
  return b;
}

/** Forget the cached blocks (the seed or the falls numbers changed). */
export function resetFallsBlocks(): void {
  GREAT_BLOCK.ci = NaN;
  SMALL_BLOCK.ci = NaN;
}

/** 0..1 scatter clearance at an ABSOLUTE point: 0 in the pools, creeks, outflows and the great caves. */
export function fallsClear(ax: number, az: number, seed: number): number {
  fallsCarve(ax, az, seed, 1e9, 1e9);
  const w = Math.max(FALLS_LAST.wet, FALLS_LAST.cave);
  return w > 0.25 ? 0 : 1;
}

/** Every falls site (both kinds) whose lip lies in an ABSOLUTE rectangle (hash-only: the live module filters biome). */
export function fallsInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed: number, out: FallsSite[] = []): FallsSite[] {
  out.length = 0;
  for (const great of [true, false]) {
    const C = great ? JFALLS.great.cell : JFALLS.falls.cell;
    const pad = great ? JFALLS.great.R[1] : JFALLS.falls.R[1];
    const i0 = Math.floor((minX - pad) / C);
    const i1 = Math.floor((maxX + pad) / C);
    const j0 = Math.floor((minZ - pad) / C);
    const j1 = Math.floor((maxZ + pad) / C);
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const f = great ? greatFallsOf(i, j, seed) : fallsOf(i, j, seed);
        if (f && f.x >= minX && f.x <= maxX && f.z >= minZ && f.z <= maxZ) out.push(f);
      }
    }
  }
  return out;
}

/** A site by key ('f12_-30' / 'g1_-6'), null when that cell has none. */
export function fallsByKey(key: string, seed: number): FallsSite | null {
  const m = /^([fg])(-?\d+)_(-?\d+)$/.exec(key);
  if (!m) return null;
  const i = Number(m[2]);
  const j = Number(m[3]);
  return m[1] === 'g' ? greatFallsOf(i, j, seed) : fallsOf(i, j, seed);
}

// ─────────────────────────────── tower karst ───────────────────────────────

/** Tower karst tunables: Worley-distance mogotes in ~35 % of the jungle (regional mask). */
export const KARST = { cell: 560, chance: 0.72, hMin: 150, hMax: 300, rMin: 120, rMax: 260, maskScale: 4200, maskLo: 0.04, maskHi: 0.2 } as const;

/** Last `towerKarst` call: 0..1 on a tower's steep side (shading), 0..1 on its top. */
export const KARST_LAST = { side: 0, top: 0, mask: 0 };

/**
 * Tower karst (PURE): per 560 m cell a seeded limestone mogote 150–300 m tall, radius 120–260 m: a rounded top and
 * 60–75° sides (profile (1 − u^2.2)^1.3 with a wobbling, fluted rim) and a short talus apron. Only where the regional
 * mask is on (~35 % of the biome). `nmask` = the mask noise value at the point (n.n(ax/4200 + 17.3, az/4200 − 5.9)).
 * Returns the height added (m, max of the overlapping towers).
 */
export function towerKarst(ax: number, az: number, seed: number, nmask: number): number {
  KARST_LAST.side = 0;
  KARST_LAST.top = 0;
  const K = KARST;
  const mask = sstep(K.maskLo, K.maskHi, nmask);
  KARST_LAST.mask = mask;
  if (mask <= 0) return 0;
  const C = K.cell;
  const ci = Math.floor(ax / C);
  const cj = Math.floor(az / C);
  let best = 0;
  let bu = 2;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const i = ci + di;
      const j = cj + dj;
      if (hash2(seed, i, j, 5170) >= K.chance) continue;
      const px = (i + 0.15 + 0.7 * hash2(seed, i, j, 5171)) * C;
      const pz = (j + 0.15 + 0.7 * hash2(seed, i, j, 5172)) * C;
      const R = K.rMin + (K.rMax - K.rMin) * hash2(seed, i, j, 5173);
      const dx = ax - px;
      const dz = az - pz;
      const d2 = dx * dx + dz * dz;
      const lim = R * 1.45;
      if (d2 >= lim * lim) continue;
      const d = Math.sqrt(d2);
      const ang = Math.atan2(dz, dx);
      const wob = 1 + 0.14 * Math.sin(ang * 3 + i * 1.7) + 0.07 * Math.sin(ang * 8 - j * 2.3) + 0.035 * Math.sin(ang * 19 + i + j);
      const u = d / (R * wob);
      const H = (K.hMin + (K.hMax - K.hMin) * hash2(seed, i, j, 5174)) * mask;
      let h = 0;
      if (u < 1) {
        const p = Math.pow(u, 2.2);
        h = H * Math.pow(1 - p, 1.3);
      }
      // talus apron
      const apron = H * 0.07 * (1 - sstep(0.85, 1.42, u));
      if (apron > h) h = apron;
      if (h > best) {
        best = h;
        bu = u;
      }
    }
  }
  if (best > 0) {
    KARST_LAST.side = sstep(0.45, 0.62, bu) * (1 - sstep(0.97, 1.05, bu));
    KARST_LAST.top = 1 - sstep(0.35, 0.55, bu);
  }
  return best;
}
