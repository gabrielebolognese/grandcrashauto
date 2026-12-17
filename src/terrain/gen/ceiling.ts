import { hash2, noiseFor, sstep, type Noise2 } from './noise';

/**
 * B24 · Upside-down lands: the PURE ceiling layout (imports only noise.ts: the def's height / shade run it in the
 * terrain workers, the live module src/features/biome-upsidedown draws it; never import terrain/gen/field.ts here,
 * see the T4 notes). ABSOLUTE coordinates, salts 7900+.
 *
 *  - Plates: one blob per `CEIL.cell` (6 km) Worley cell (chance 0.85, centre jittered ± 16 %), mean radius
 *    1.8–3.5 km with a 3 / 5 / 11-lobe outline (≈ 55 % of the sky covered), underside base at 3,000–3,500 m, top
 *    300–600 m above it. `plateEdge` = 1 − d / R(θ) (> 0 inside, 1 at the centre).
 *  - Underside relief `hangDepth` (0 … CEIL.reliefMax m below the base): an inverted ridged mountain land, fading to
 *    the rim, flat under an inverted city.
 *  - Hanging peaks (stalactites) per plate: 2–5 inverted ridged cones 0.6–2 km long, root radius 200–600 m; a few
 *    plates carry the Longest Spike (2.4 km) or the Mirror Hill (a ground hill under peak 0, tip to tip
 *    `CEIL.mirrorGap`). EVERY tip stays ≥ CEIL.clearance above the ground below it (clamped against the meadow + the
 *    terrain's own offsets + the mirror hills around).
 *  - Inverted cities on 1 plate in 3: a street grid of blocks (a deck hanging on two anchor pylons, 1–2 pastel towers
 *    hanging from the deck, roofs down); the central block of some is the Inverted Cathedral (a 400 m spire).
 *  - Up-fall springs: one candidate per `CEIL.upCell` (1 km), kept under a plate; the def carves a spring pool there
 *    and the live module raises a water ribbon from it to the underside.
 * Everything is a deterministic function of (seed, ABSOLUTE position); records are memoized per cell.
 */

export const CEIL = {
  cell: 6000,
  chance: 0.85,
  jitter: 0.16,
  rMin: 1800,
  rMax: 3500,
  underMin: 3000,
  underMax: 3500,
  thickMin: 300,
  thickMax: 600,
  /** Max depth of the underside relief below the base (m). */
  reliefMax: 760,
  cityShare: 0.34,
  peakMin: 600,
  peakMax: 2000,
  longest: 2400,
  /** Tips stay ≥ this above the ground (m), on top of `slack` for the terrain's own offsets above the meadow. */
  clearance: 250,
  slack: 45,
  /** Mirror Hill: ground top this far under its peak's tip (m), hill radius (m). */
  mirrorGap: 262,
  mirrorR: 1500,
  /** Up-fall springs: lattice (m), chance, pool radius range (m). */
  upCell: 1000,
  upChance: 0.5,
  poolMin: 34,
  poolMax: 54,
  /** Inverted city: block pitch (m), deck size (m), deck thickness (m). */
  pitch: 170,
  deck: 112,
  deckT: 10,
} as const;

export interface CeilPeak {
  /** plate key × 16 + index. */
  key: number;
  plate: number;
  /** ABSOLUTE root centre. */
  ax: number;
  az: number;
  /** Root top (m, embedded in the plate) and tip (m). */
  rootY: number;
  tipY: number;
  len: number;
  rootR: number;
  yaw: number;
  /** 0 hanging peak · 1 the Longest Spike · 2 the Mirror Hill peak · 3 a cathedral spire (cream, hangs from a block). */
  kind: number;
  /** 0..1 tone variation. */
  tone: number;
  /** Cathedral spire: index of its block in the plate's city. */
  block: number;
  /** Mirror Hill: ground top under it (m). */
  hillTop: number;
}

export interface CeilTower {
  ax: number;
  az: number;
  /** Footprint (m) along the block's axes, height (m, hanging down from the deck's underside). */
  w: number;
  d: number;
  h: number;
  /** Palette index (coral / peach / mint / cream / lilac). */
  color: number;
}

export interface CeilBlock {
  /** ABSOLUTE centre of the deck. */
  ax: number;
  az: number;
  /** Deck top (m: hangs pylonLen under the plate base). */
  deckY: number;
  pylonLen: number;
  /** Two anchor pylons (ABSOLUTE centres, on the deck diagonal). */
  pylons: { ax: number; az: number }[];
  towers: CeilTower[];
  cathedral: boolean;
}

export interface CeilCity {
  ax: number;
  az: number;
  R: number;
  yaw: number;
  blocks: CeilBlock[];
  name: string;
}

export interface CeilPlate {
  key: number;
  ci: number;
  cj: number;
  ax: number;
  az: number;
  /** Mean radius and the farthest rim (m). */
  R: number;
  rMax: number;
  a1: number;
  p1: number;
  a2: number;
  p2: number;
  p3: number;
  /** Underside base (m) and thickness (m). */
  under: number;
  thick: number;
  /** Noise offsets of the relief. */
  sx: number;
  sz: number;
  city: CeilCity | null;
  peaks: CeilPeak[];
  name: string;
}

export interface CeilSpring {
  key: number;
  ax: number;
  az: number;
  r: number;
  plate: number;
  /** Underside height above the spring (m). */
  topY: number;
  /** The meadow level at the pool (m, before the terrain's offsets) and the up-fall's tone 0..1. */
  rim: number;
  tone: number;
}

// ─────────────────────────────── meadow ───────────────────────────────

/** The meadow below (m, before the terrain's own offsets): soft hills 50–300 m. */
export function meadowHeight(n: Noise2, ax: number, az: number): number {
  const a = n.n(ax / 3100 + 11.3, az / 3100 - 4.1);
  const b = n.n(ax / 1100 - 2.7, az / 1100 + 8.8);
  const c = n.n(ax / 380 + 5.5, az / 380 + 1.9);
  const h = 165 + a * 92 + b * 44 + c * 9;
  return h < 55 ? 55 + (h - 55) * 0.25 : h;
}

// ─────────────────────────────── plates ───────────────────────────────

let memoSeed = NaN;
const plates = new Map<number, CeilPlate | null>();
const mirrors = new Map<number, CeilPeak | null>();
const springs = new Map<number, CeilSpring | null>();

const cellKey = (ci: number, cj: number) => (ci + 4096) * 8192 + (cj + 4096);

function memo(seed: number): void {
  if (seed !== memoSeed || plates.size > 4000 || springs.size > 20000) {
    plates.clear();
    mirrors.clear();
    springs.clear();
    nbKey = NaN;
    memoSeed = seed;
  }
}

const NAMES_A = ['Lilac', 'Hollow', 'Drifting', 'Quiet', 'Pale', 'Upturned', 'Mirror', 'Hanging', 'Silver', 'Lantern', 'Velvet', 'Cloud'];
const NAMES_B = ['Shelf', 'Ceiling', 'Plateau', 'Canopy', 'Vault', 'Roof', 'Isle', 'Floor'];
const CITY_A = ['Under', 'Nether', 'Low', 'Down', 'Back', 'Turn', 'Flip', 'Over'];
const CITY_B = ['haven', 'spire', 'gate', 'market', 'bridge', 'crown', 'reach', 'mere'];

/** Raw plate shape of a cell (no peaks / city), or null. */
function plateShape(seed: number, ci: number, cj: number): CeilPlate | null {
  if (hash2(seed, ci, cj, 7900) >= CEIL.chance) return null;
  const C = CEIL.cell;
  const j = CEIL.jitter;
  const ax = (ci + 0.5 + (hash2(seed, ci, cj, 7901) * 2 - 1) * j) * C;
  const az = (cj + 0.5 + (hash2(seed, ci, cj, 7902) * 2 - 1) * j) * C;
  const R = CEIL.rMin + (CEIL.rMax - CEIL.rMin) * hash2(seed, ci, cj, 7903);
  const a1 = 0.05 + 0.09 * hash2(seed, ci, cj, 7904);
  const a2 = 0.03 + 0.05 * hash2(seed, ci, cj, 7905);
  const under = CEIL.underMin + (CEIL.underMax - CEIL.underMin) * hash2(seed, ci, cj, 7908);
  const thick = CEIL.thickMin + (CEIL.thickMax - CEIL.thickMin) * hash2(seed, ci, cj, 7909);
  const ha = hash2(seed, ci, cj, 7910);
  return {
    key: cellKey(ci, cj),
    ci,
    cj,
    ax,
    az,
    R,
    rMax: R * (1 + a1 + a2 + 0.035),
    a1,
    p1: hash2(seed, ci, cj, 7906) * 6.2832,
    a2,
    p2: hash2(seed, ci, cj, 7907) * 6.2832,
    p3: ha * 6.2832,
    under,
    thick,
    sx: (hash2(seed, ci, cj, 7911) - 0.5) * 200,
    sz: (hash2(seed, ci, cj, 7912) - 0.5) * 200,
    city: null,
    peaks: [],
    name: `${NAMES_A[(ha * NAMES_A.length) | 0]} ${NAMES_B[(hash2(seed, ci, cj, 7913) * NAMES_B.length) | 0]}`,
  };
}

/** 1 − d / R(θ): > 0 inside the plate's outline, 1 at its centre. */
export function plateEdge(P: CeilPlate, ax: number, az: number): number {
  const dx = ax - P.ax;
  const dz = az - P.az;
  const d2 = dx * dx + dz * dz;
  if (d2 > P.rMax * P.rMax) return -1;
  const d = Math.sqrt(d2);
  const th = Math.atan2(dz, dx);
  return 1 - d / plateRadius(P, th);
}

/** Outline radius at angle th (rad, atan2(dz, dx)). */
export function plateRadius(P: CeilPlate, th: number): number {
  return P.R * (1 + P.a1 * Math.cos(3 * th + P.p1) + P.a2 * Math.cos(5 * th + P.p2) + 0.035 * Math.cos(11 * th + P.p3));
}

/** Underside relief below the base (m, ≥ 0) at a point with edge factor e. */
export function hangDepth(P: CeilPlate, n: Noise2, ax: number, az: number, e: number): number {
  if (e <= 0) return 0;
  const m = sstep(0.03, 0.42, e);
  const r1 = 1 - Math.abs(n.n(ax / 1500 + P.sx, az / 1500 + P.sz));
  const r2 = 1 - Math.abs(n.n(ax / 520 - P.sz, az / 520 + P.sx));
  const r3 = n.n(ax / 190 + P.sz, az / 190 - P.sx);
  let d = (r1 * r1 * r1 * 0.72 + r2 * r2 * 0.22 + 0.06 + r3 * 0.03) * CEIL.reliefMax * m;
  const C = P.city;
  if (C) {
    const dc = Math.sqrt((ax - C.ax) * (ax - C.ax) + (az - C.az) * (az - C.az));
    d *= sstep(C.R * 0.98, C.R * 1.6, dc);
  }
  return d;
}

/** Underside height (m) of a plate at a point (its base where outside). */
export function undersideY(P: CeilPlate, n: Noise2, ax: number, az: number): number {
  const e = plateEdge(P, ax, az);
  return P.under - hangDepth(P, n, ax, az, e);
}

/** Top surface (m): a gentle meadow dome; the rim lip rounds into the underside. */
export function topY(P: CeilPlate, n: Noise2, ax: number, az: number, e: number): number {
  const k = sstep(0, 0.22, e);
  return P.under + P.thick * (0.3 + 0.7 * k) + n.n(ax / 900 + P.sz, az / 900 - P.sx) * 38 * k;
}

/** Peak 0 of a cell's plate (no clamps against neighbours: the mirror hill source), memoized. */
function peakZero(seed: number, ci: number, cj: number): CeilPeak | null {
  const k = cellKey(ci, cj);
  const hit = mirrors.get(k);
  if (hit !== undefined) return hit;
  const P = plateShape(seed, ci, cj);
  const res = P ? makePeak(seed, P, 0, noiseFor(seed), null) : null;
  mirrors.set(k, res);
  return res;
}

/**
 * Peak i of a plate: position inside the rim (e > 0.3), off the city, clamped ≥ clearance above the ground (meadow +
 * slack + the given mirror hills); null when the candidate fails.
 */
function makePeak(seed: number, P: CeilPlate, i: number, n: Noise2, hills: CeilPeak[] | null): CeilPeak | null {
  const { ci, cj } = P;
  const s = 7920 + i * 5;
  const a = hash2(seed, ci, cj, s) * 6.2832;
  const f = i === 0 ? 0.1 + 0.25 * hash2(seed, ci, cj, s + 1) : 0.15 + 0.5 * hash2(seed, ci, cj, s + 1);
  const ax = P.ax + Math.cos(a) * P.R * f;
  const az = P.az + Math.sin(a) * P.R * f;
  const e = plateEdge(P, ax, az);
  if (e < 0.3) return null;
  const C = P.city;
  if (C && i > 0 && (ax - C.ax) * (ax - C.ax) + (az - C.az) * (az - C.az) < (C.R + 500) * (C.R + 500)) return null;
  let kind = 0;
  const hk = hash2(seed, ci, cj, 7914);
  let len = CEIL.peakMin + (CEIL.peakMax - CEIL.peakMin) * Math.pow(hash2(seed, ci, cj, s + 2), 0.8);
  if (i === 0 && hk < 0.09) {
    kind = 1;
    len = CEIL.longest;
  } else if (i === 0 && hk < 0.24) {
    kind = 2;
    len = Math.max(len, 1500);
  }
  const rootY = P.under - hangDepth(P, n, ax, az, e) + 40;
  let ground = meadowHeight(n, ax, az) + CEIL.slack;
  if (hills) for (const h of hills) ground = Math.max(ground, hillAt(h, ax, az) + CEIL.slack);
  const maxLen = rootY - ground - CEIL.clearance;
  if (maxLen < 400) return null;
  if (len > maxLen) len = maxLen;
  const rootR = len * (0.2 + 0.1 * hash2(seed, ci, cj, s + 3));
  const tipY = rootY - len;
  return {
    key: P.key * 16 + i,
    plate: P.key,
    ax,
    az,
    rootY,
    tipY,
    len,
    rootR: Math.max(200, Math.min(600, rootR)),
    yaw: hash2(seed, ci, cj, s + 4) * 6.2832,
    kind,
    tone: hash2(seed, ci, cj, s + 2) * 0.7 + 0.3 * hash2(seed, ci, cj, 7915),
    block: -1,
    hillTop: kind === 2 ? tipY - CEIL.mirrorGap : NaN,
  };
}

/** A mirror hill's height (m above zero) at a point (−inf outside it). */
function hillAt(h: CeilPeak, ax: number, az: number): number {
  if (h.kind !== 2) return -1e9;
  const dx = ax - h.ax;
  const dz = az - h.az;
  const t2 = (dx * dx + dz * dz) / (CEIL.mirrorR * CEIL.mirrorR);
  if (t2 >= 1) return -1e9;
  // conservative: ≥ the drawn hill (meadow ≤ 320 m, base ≥ 55 m) everywhere inside it
  return 320 + (h.hillTop - 55) * (1 - t2) * (1 - t2);
}

/** The whole plate of a cell (peaks + city), memoized; null = no plate. */
export function plateAt(seed: number, ci: number, cj: number): CeilPlate | null {
  memo(seed);
  const k = cellKey(ci, cj);
  const hit = plates.get(k);
  if (hit !== undefined) return hit;
  const P = plateShape(seed, ci, cj);
  if (P) {
    const n = noiseFor(seed);
    // the city first (peaks keep clear of it)
    if (hash2(seed, ci, cj, 7916) < CEIL.cityShare && P.R > 2000) P.city = makeCity(seed, P, n);
    // mirror hills around (peak 0 of the 3×3 neighbourhood)
    const hills: CeilPeak[] = [];
    for (let dj = -1; dj <= 1; dj++)
      for (let di = -1; di <= 1; di++) {
        const z = peakZero(seed, ci + di, cj + dj);
        if (z && z.kind === 2) hills.push(z);
      }
    const z0 = peakZero(seed, ci, cj);
    const n0 = 2 + Math.floor(hash2(seed, ci, cj, 7917) * 4);
    for (let i = 0; i < n0 + 2 && P.peaks.length < n0; i++) {
      let pk: CeilPeak | null;
      if (i === 0) {
        pk = z0 && !(P.city && (z0.ax - P.city.ax) ** 2 + (z0.az - P.city.az) ** 2 < (P.city.R + 500) ** 2) ? z0 : null;
        if (pk && P.city) {
          // the city flattens the relief around it: the root follows the real underside (the tip stays)
          const rootY = P.under - hangDepth(P, n, pk.ax, pk.az, plateEdge(P, pk.ax, pk.az)) + 40;
          pk = { ...pk, rootY, len: rootY - pk.tipY };
        }
      } else pk = makePeak(seed, P, i, n, hills);
      if (!pk) continue;
      // keep 700 m between roots, 1.8 km around a mirror peak
      let ok = true;
      for (const q of P.peaks) {
        const dd = (q.ax - pk.ax) ** 2 + (q.az - pk.az) ** 2;
        const need = q.kind === 2 || pk.kind === 2 ? 1800 : q.rootR + pk.rootR + 300;
        if (dd < need * need) ok = false;
      }
      if (ok) P.peaks.push(pk);
    }
    // the Inverted Cathedral's spire
    const C = P.city;
    if (C) {
      const bi = C.blocks.findIndex((b) => b.cathedral);
      if (bi >= 0) {
        const B = C.blocks[bi];
        const T = B.towers[0];
        const rootY = B.deckY - CEIL.deckT - T.h + 30;
        const len = 240;
        P.peaks.push({ key: P.key * 16 + 15, plate: P.key, ax: B.ax, az: B.az, rootY, tipY: rootY - len, len, rootR: 26, yaw: C.yaw, kind: 3, tone: 0.5, block: bi, hillTop: NaN });
      }
    }
  }
  plates.set(k, P);
  return P;
}

function makeCity(seed: number, P: CeilPlate, n: Noise2): CeilCity {
  const { ci, cj } = P;
  const a = hash2(seed, ci, cj, 7930) * 6.2832;
  const off = P.R * 0.3 * hash2(seed, ci, cj, 7931);
  const cx = P.ax + Math.cos(a) * off;
  const cz = P.az + Math.sin(a) * off;
  const R = 470 + 190 * hash2(seed, ci, cj, 7932);
  const yaw = hash2(seed, ci, cj, 7933) * 1.5708;
  const cathedral = hash2(seed, ci, cj, 7934) < 0.45;
  const C: CeilCity = { ax: cx, az: cz, R, yaw, blocks: [], name: `${CITY_A[(hash2(seed, ci, cj, 7935) * 8) | 0]}${CITY_B[(hash2(seed, ci, cj, 7936) * 8) | 0]}` };
  const ca = Math.cos(yaw);
  const sa = Math.sin(yaw);
  const pitch = CEIL.pitch;
  const m = Math.ceil(R / pitch);
  for (let j = -m; j <= m; j++) {
    for (let i = -m; i <= m; i++) {
      const u = i * pitch;
      const v = j * pitch;
      const dc = Math.sqrt(u * u + v * v);
      if (dc > R - 70) continue;
      const bx = cx + u * ca - v * sa;
      const bz = cz + u * sa + v * ca;
      const hb = hash2(seed, ci * 64 + i, cj * 64 + j, 7937);
      const pylonLen = 42 + 30 * hash2(seed, ci * 64 + i, cj * 64 + j, 7938);
      const deckY = P.under - pylonLen;
      const half = CEIL.deck / 2 - 20;
      const pylons = [
        { ax: bx + (-half * ca + half * sa) * 0.8, az: bz + (-half * sa - half * ca) * 0.8 },
        { ax: bx + (half * ca - half * sa) * 0.8, az: bz + (half * sa + half * ca) * 0.8 },
      ];
      const towers: CeilTower[] = [];
      const centre = 1 - dc / R;
      const isCath = cathedral && i === 0 && j === 0;
      if (isCath) {
        towers.push({ ax: bx, az: bz, w: 64, d: 64, h: 160, color: 3 });
      } else {
        const nt = hb < 0.45 ? 1 : 2;
        for (let t = 0; t < nt; t++) {
          const ht = hash2(seed, ci * 64 + i, cj * 64 + j, 7940 + t);
          const w = nt === 1 ? 40 + 34 * ht : 26 + 18 * ht;
          const d = nt === 1 ? 40 + 30 * hash2(seed, ci * 64 + i, cj * 64 + j, 7942 + t) : 54 + 30 * hash2(seed, ci * 64 + i, cj * 64 + j, 7942 + t);
          const tu = nt === 1 ? 0 : (t === 0 ? -1 : 1) * 26;
          const h = 20 + 130 * Math.min(1, Math.pow(hash2(seed, ci * 64 + i, cj * 64 + j, 7944 + t), 1.5) * 0.55 + centre * 0.6);
          towers.push({ ax: bx + tu * ca, az: bz + tu * sa, w, d, h, color: (hash2(seed, ci * 64 + i, cj * 64 + j, 7946 + t) * 5) | 0 });
        }
      }
      C.blocks.push({ ax: bx, az: bz, deckY, pylonLen, pylons, towers, cathedral: isCath });
    }
  }
  void n;
  return C;
}

// ─────────────────────────────── neighbourhood queries ───────────────────────────────

const NB: CeilPlate[] = [];
let nbKey = NaN;

/** Plates whose outline may touch the 6 km cell of a point (the 3×3 neighbourhood; REUSED array). */
export function platesNear(seed: number, ax: number, az: number): readonly CeilPlate[] {
  memo(seed);
  const ci = Math.floor(ax / CEIL.cell);
  const cj = Math.floor(az / CEIL.cell);
  const k = cellKey(ci, cj) * 2 + (seed & 1);
  if (k === nbKey) return NB;
  nbKey = k;
  NB.length = 0;
  for (let dj = -1; dj <= 1; dj++)
    for (let di = -1; di <= 1; di++) {
      const P = plateAt(seed, ci + di, cj + dj);
      if (P) NB.push(P);
    }
  return NB;
}

/** The plate over a point with the largest edge factor (and that factor), or null. */
export function plateOver(seed: number, ax: number, az: number, out: { e: number }): CeilPlate | null {
  const L = platesNear(seed, ax, az);
  let best: CeilPlate | null = null;
  let be = 0;
  for (let i = 0; i < L.length; i++) {
    const e = plateEdge(L[i], ax, az);
    if (e > be) {
      be = e;
      best = L[i];
    }
  }
  out.e = be;
  return best;
}

/** Mirror hill height under a point (−1e9 when none). */
export function mirrorHillAt(seed: number, ax: number, az: number): number {
  const L = platesNear(seed, ax, az);
  let h = -1e9;
  for (let i = 0; i < L.length; i++) {
    const pk = L[i].peaks[0];
    if (pk && pk.kind === 2) {
      const v = hillAt(pk, ax, az);
      if (v > h) h = v;
    }
  }
  return h;
}

/** Plates whose outline may touch an ABSOLUTE rectangle (fills `out`). */
export function platesInRect(seed: number, minX: number, minZ: number, maxX: number, maxZ: number, out: CeilPlate[]): CeilPlate[] {
  const C = CEIL.cell;
  const i0 = Math.floor((minX - 4500) / C);
  const i1 = Math.floor((maxX + 4500) / C);
  const j0 = Math.floor((minZ - 4500) / C);
  const j1 = Math.floor((maxZ + 4500) / C);
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++) {
      const P = plateAt(seed, i, j);
      if (!P) continue;
      if (P.ax + P.rMax < minX || P.ax - P.rMax > maxX || P.az + P.rMax < minZ || P.az - P.rMax > maxZ) continue;
      out.push(P);
    }
  return out;
}

// ─────────────────────────────── up-fall springs ───────────────────────────────

const OVER = { e: 0 };

/** The spring of a 1 km cell (pool centre ≥ 150 m inside the cell), or null. */
export function springAt(seed: number, ci: number, cj: number): CeilSpring | null {
  memo(seed);
  const k = cellKey(ci, cj);
  const hit = springs.get(k);
  if (hit !== undefined) return hit;
  let res: CeilSpring | null = null;
  if (hash2(seed, ci, cj, 7960) < CEIL.upChance) {
    const U = CEIL.upCell;
    const ax = (ci + 0.15 + 0.7 * hash2(seed, ci, cj, 7961)) * U;
    const az = (cj + 0.15 + 0.7 * hash2(seed, ci, cj, 7962)) * U;
    const P = plateOver(seed, ax, az, OVER);
    if (P && OVER.e > 0.18) {
      const n = noiseFor(seed);
      const C = P.city;
      const inCity = C && (ax - C.ax) ** 2 + (az - C.az) ** 2 < (C.R + 60) ** 2;
      // not right under a peak's tip (the ribbon would end on the spike)
      let underPeak = false;
      for (const pk of P.peaks) if ((pk.ax - ax) ** 2 + (pk.az - az) ** 2 < (pk.rootR * 0.8) ** 2) underPeak = true;
      if (!underPeak && mirrorHillAt(seed, ax, az) < -1e8) {
        res = {
          key: k,
          ax,
          az,
          r: CEIL.poolMin + (CEIL.poolMax - CEIL.poolMin) * hash2(seed, ci, cj, 7963),
          plate: P.key,
          topY: inCity ? P.under - 80 : undersideY(P, n, ax, az),
          rim: meadowHeight(n, ax, az),
          tone: hash2(seed, ci, cj, 7964),
        };
      }
    }
  }
  springs.set(k, res);
  return res;
}

/** The spring whose pool (+ its 40 m bank) covers a point, else null (own 1 km cell only). */
export function springNear(seed: number, ax: number, az: number): CeilSpring | null {
  const U = CEIL.upCell;
  const s = springAt(seed, Math.floor(ax / U), Math.floor(az / U));
  if (!s) return null;
  const dx = ax - s.ax;
  const dz = az - s.az;
  const R = s.r + 40;
  return dx * dx + dz * dz < R * R ? s : null;
}

/** Springs within an ABSOLUTE rectangle (fills `out`). */
export function springsInRect(seed: number, minX: number, minZ: number, maxX: number, maxZ: number, out: CeilSpring[]): CeilSpring[] {
  const U = CEIL.upCell;
  for (let j = Math.floor(minZ / U); j <= Math.floor(maxZ / U); j++)
    for (let i = Math.floor(minX / U); i <= Math.floor(maxX / U); i++) {
      const s = springAt(seed, i, j);
      if (s && s.ax >= minX && s.ax <= maxX && s.az >= minZ && s.az <= maxZ) out.push(s);
    }
  return out;
}

/** Ground height (m) of the upside-down def at a point, before the terrain's offsets: meadow, mirror hills, pools. */
export function upsideGround(n: Noise2, seed: number, ax: number, az: number): number {
  let h = meadowHeight(n, ax, az);
  const mh = mirrorHillAt(seed, ax, az);
  if (mh > -1e8) {
    // blend the hill into the meadow (the profile already falls 900 m to its edge)
    const L = platesNear(seed, ax, az);
    for (let i = 0; i < L.length; i++) {
      const pk = L[i].peaks[0];
      if (!pk || pk.kind !== 2) continue;
      const dx = ax - pk.ax;
      const dz = az - pk.az;
      const t2 = (dx * dx + dz * dz) / (CEIL.mirrorR * CEIL.mirrorR);
      if (t2 >= 1) continue;
      const b = (1 - t2) * (1 - t2);
      const base = meadowHeight(n, pk.ax, pk.az);
      h += Math.max(0, pk.hillTop - base) * b * (0.85 + 0.15 * n.n(ax / 260, az / 260));
    }
  }
  const s = springNear(seed, ax, az);
  if (s) {
    const d = Math.sqrt((ax - s.ax) * (ax - s.ax) + (az - s.az) * (az - s.az));
    const rim = s.rim;
    if (d < s.r) {
      const t = d / s.r;
      h = rim - 5 * (1 - t * t);
    } else h = rim + (h - rim) * sstep(s.r, s.r + 40, d);
  }
  return h;
}
