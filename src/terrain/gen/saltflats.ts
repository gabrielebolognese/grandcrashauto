import { hash2, noiseFor, sstep, type Noise2 } from './noise';

/**
 * B11 · Mirror salt flats: the PURE, worker-safe geometry of the flats (ABSOLUTE coordinates, deterministic per seed).
 *  - The site level H0: every W02 site of the salt flats carries one constant level (low-pass continentalness at the
 *    site centre, 6–56 m). Between two salt sites that touch, the level ramps over `LEVEL_BLEND` m around their
 *    bisector (continuous), so inside a site the plain is flat to the centimetre.
 *  - The Speed Strip: one per site, 28 km dead straight (20 km timed + 4 km runoff each end), bearing from the site
 *    hash among 6 candidates (the first whose whole length is pure salt flat), centred on the site (or a nudged centre).
 *  - Evaporation ponds (pastel brine pools in a rotated grid with white dykes) near the edges of the flats.
 * The site list comes from field.ts through a hook (the def can't import field.ts: field.ts imports the registry, which
 * imports the defs); field.ts installs it at import, in every thread that generates terrain.
 */

export interface SaltHook {
  /** ABSOLUTE centres of the salt-flat sites near (ax, az) (lattices of its ring and the ring inside, 5×5 windows):
   *  x, z pairs into `out`, returns the count (≤ out.length / 2). */
  sites(ax: number, az: number, seed: number, out: Float64Array): number;
  /** Salt-flat weight at an ABSOLUTE point (0..1). */
  weight(ax: number, az: number, seed: number): number;
  /** The whole world is forced to the salt flats (W03 reality wave / ?biome=saltflats). */
  forced(): boolean;
}
let HOOK: SaltHook | null = null;
export function setSaltHook(h: SaltHook | null): void {
  HOOK = h;
  resetSaltCaches();
}
/** Forget the memoized sites / strips (forced biome, seed or ring config changed: height.ts resetHeightCaches). */
export function resetSaltCaches(): void {
  memoKey.fill(-1);
  stripKey.fill(-1);
  stripVal.fill(null);
}

/**
 * rawHeight's coast lift far inland (height.ts: beach rise + the cliff boost of the nearest shore, before the high
 * cliff-country factor), shared so a def can undo it exactly: h = beachLift(c) + (land + cliffBoostBase(…))·t.
 */
export function beachLift(c: number): number {
  return Math.min(2.4, c * 0.065);
}
export function cliffBoostBase(n: Noise2, ax: number, az: number, cl: number, c: number): number {
  return cl * (15 + 22 * (0.5 + 0.5 * n.n(ax / 900 + 3.3, az / 900 - 5.1))) * sstep(4, 55, c);
}

/** Level of the whole world when it is forced to the flats (no sites to read). */
export const FORCED_LEVEL = 8;
/** Width (m) of the level ramp between two touching salt sites (around their bisector). */
export const LEVEL_BLEND = 7000;

/** Speed Strip geometry (m). */
export const STRIP = {
  /** half length incl. runoff: 14 km each way from the centre */
  half: 14000,
  /** timed section: gates every `gateEvery` m over u ∈ [−timedHalf, +timedHalf] (km 0 … km 20) */
  timedHalf: 10000,
  gateEvery: 1000,
  lanes: 5,
  laneW: 3.75,
  /** painted median (m, total) */
  median: 4,
  /** shoulder each side (m) */
  shoulder: 3,
  /** half width of the asphalt (m) */
  get halfW(): number {
    return this.median / 2 + this.lanes * this.laneW + this.shoulder;
  },
};

/** Level of one site (ABSOLUTE centre): the regional continentalness, low-passed, + a little per-site variety. */
export function siteLevel(sx: number, sz: number, seed: number): number {
  const n = noiseFor(seed);
  const cont = n.fbm(sx / 11000 + 13.7, sz / 11000 - 4.1, 3);
  return 6 + 44 * sstep(-0.5, 0.65, cont) + 6 * hash2(seed, Math.floor(sx / 1000), Math.floor(sz / 1000), 4911);
}

// ─────────────────────────────── per-16-km memo of the nearby sites ───────────────────────────────

const MEMO_CELL = 16000;
const MEMO_SLOTS = 64;
const MAX_SITES = 12;
const memoKey = new Float64Array(MEMO_SLOTS).fill(-1);
const memoSeed = new Float64Array(MEMO_SLOTS);
const memoN = new Int32Array(MEMO_SLOTS);
const memoX = new Float64Array(MEMO_SLOTS * MAX_SITES);
const memoZ = new Float64Array(MEMO_SLOTS * MAX_SITES);
const memoH = new Float64Array(MEMO_SLOTS * MAX_SITES);
const SCRATCH = new Float64Array(MAX_SITES * 2);

/** Memo slot of the nearby salt sites of (ax, az). */
function memo(ax: number, az: number, seed: number): number {
  const mi = Math.floor(ax / MEMO_CELL);
  const mj = Math.floor(az / MEMO_CELL);
  const key = (mi + 524288) * 1048576 + (mj + 524288);
  const slot = (Math.imul(mi, 0x9e3779b1) ^ Math.imul(mj, 0x85ebca6b)) >>> 26;
  if (memoKey[slot] === key && memoSeed[slot] === seed) return slot;
  const n = HOOK ? HOOK.sites((mi + 0.5) * MEMO_CELL, (mj + 0.5) * MEMO_CELL, seed, SCRATCH) : 0;
  const o = slot * MAX_SITES;
  for (let i = 0; i < n; i++) {
    const x = SCRATCH[i * 2];
    const z = SCRATCH[i * 2 + 1];
    memoX[o + i] = x;
    memoZ[o + i] = z;
    memoH[o + i] = siteLevel(x, z, seed);
  }
  memoN[slot] = n;
  memoKey[slot] = key;
  memoSeed[slot] = seed;
  return slot;
}

/** The two nearest salt sites of the last `nearestTwo` call (slot offsets into the memo arrays, −1 = none). */
const NEAR = { s1: -1, s2: -1, d1: 0, d2: 0 };
function nearestTwo(ax: number, az: number, seed: number): void {
  const slot = memo(ax, az, seed);
  const o = slot * MAX_SITES;
  const n = memoN[slot];
  let s1 = -1;
  let s2 = -1;
  let d1 = 1e30;
  let d2 = 1e30;
  for (let i = 0; i < n; i++) {
    const dx = memoX[o + i] - ax;
    const dz = memoZ[o + i] - az;
    const d = dx * dx + dz * dz;
    if (d < d1) {
      d2 = d1;
      s2 = s1;
      d1 = d;
      s1 = o + i;
    } else if (d < d2) {
      d2 = d;
      s2 = o + i;
    }
  }
  NEAR.s1 = s1;
  NEAR.s2 = s2;
  NEAR.d1 = d1;
  NEAR.d2 = d2;
}

/**
 * The plain's level H0 at an ABSOLUTE point (m): the nearest salt site's level, ramping toward the second nearest
 * over LEVEL_BLEND m around their bisector (continuous; exact constant inside a site).
 */
export function saltLevelAt(ax: number, az: number, seed: number): number {
  if (!HOOK || HOOK.forced()) return FORCED_LEVEL;
  nearestTwo(ax, az, seed);
  const s1 = NEAR.s1;
  if (s1 < 0) return FORCED_LEVEL;
  const h1 = memoH[s1];
  const s2 = NEAR.s2;
  if (s2 < 0) return h1;
  const h2 = memoH[s2];
  if (h1 === h2) return h1;
  const sx = memoX[s2] - memoX[s1];
  const sz = memoZ[s2] - memoZ[s1];
  const L = Math.sqrt(sx * sx + sz * sz);
  if (!(L > 1)) return h1;
  const dB = (NEAR.d2 - NEAR.d1) / (2 * L); // distance from the bisector (≥ 0 on site 1's side)
  if (dB >= LEVEL_BLEND) return h1;
  return h1 + (h2 - h1) * 0.5 * (1 - sstep(0, LEVEL_BLEND, dB));
}

/** ABSOLUTE centre of the nearest salt-flat site (null when there is none / forced worlds use the lattice too). */
export function nearestSaltSite(ax: number, az: number, seed: number, out: { x: number; z: number }): { x: number; z: number } | null {
  nearestTwo(ax, az, seed);
  if (NEAR.s1 < 0) return null;
  out.x = memoX[NEAR.s1];
  out.z = memoZ[NEAR.s1];
  return out;
}

// ─────────────────────────────── the Speed Strip ───────────────────────────────

export interface Strip {
  /** ABSOLUTE centre of the strip (m) */
  cx: number;
  cz: number;
  /** unit vector along the strip (start gate at −timedHalf, driving +u) */
  ux: number;
  uz: number;
  /** level of the plain under it (m) */
  level: number;
  /** the whole length lies in the pure flats (else the best candidate: may run into the border hills) */
  ok: boolean;
  /** lowest salt weight found along it (0..1) */
  minW: number;
  /** stable id ("<cx>_<cz>" in km) */
  id: string;
}

const LIST = new Float64Array(MAX_SITES * 2);
const STRIP_SLOTS = 64;
const stripKey = new Float64Array(STRIP_SLOTS).fill(-1);
const stripVal: (Strip | null)[] = new Array(STRIP_SLOTS).fill(null);

/** Lowest salt weight along a candidate (ends + quarters + the corners of the ends, 600 m past them). */
function stripMinW(cx: number, cz: number, ux: number, uz: number, seed: number, stopBelow: number): number {
  const H = HOOK!;
  const L = STRIP.half + 600;
  let m = 1;
  for (let k = -4; k <= 4; k++) {
    const u = (k / 4) * L;
    const w = H.weight(cx + ux * u, cz + uz * u, seed);
    if (w < m) m = w;
    if (m < stopBelow) return m;
  }
  for (const s of [-1, 1]) {
    for (const v of [-300, 300]) {
      const w = H.weight(cx + ux * L * s - uz * v, cz + uz * L * s + ux * v, seed);
      if (w < m) m = w;
      if (m < stopBelow) return m;
    }
  }
  return m;
}

/** The Speed Strip of the salt site centred at (sx, sz) (cached; ~100–600 biome samples the first time). */
export function stripOfSite(sx: number, sz: number, seed: number): Strip | null {
  if (!HOOK) return null;
  const key = Math.round(sx) * 4194304 + Math.round(sz) + seed * 1e-3;
  const slot = (Math.imul(Math.round(sx / 1000), 0x9e3779b1) ^ Math.imul(Math.round(sz / 1000), 0x85ebca6b)) >>> 26;
  if (stripKey[slot] === key) return stripVal[slot];
  const si = Math.floor(sx / 1000);
  const sj = Math.floor(sz / 1000);
  let best: Strip | null = null;
  // centres: the site, then nudged 6 / 12 km four ways (the site centre may sit near its warped Voronoi edge)
  const offs = [0, 0, 6000, 0, -6000, 0, 0, 6000, 0, -6000, 12000, 0, -12000, 0, 0, 12000, 0, -12000];
  const base = hash2(seed, si, sj, 4913) * Math.PI;
  for (let c = 0; c < offs.length && !(best && best.ok); c += 2) {
    const cx = sx + offs[c];
    const cz = sz + offs[c + 1];
    for (let k = 0; k < 6; k++) {
      const th = base + (k * Math.PI) / 6;
      const ux = Math.sin(th);
      const uz = -Math.cos(th);
      const m = stripMinW(cx, cz, ux, uz, seed, best ? best.minW : 0);
      if (!best || m > best.minW) {
        best = { cx, cz, ux, uz, level: 0, ok: m >= 0.97, minW: m, id: `${Math.round(sx / 1000)}_${Math.round(sz / 1000)}` };
        if (best.ok) break;
      }
    }
  }
  if (best) {
    if (best.minW < 0.55) best = null;
    else best.level = siteLevel(sx, sz, seed);
  }
  stripKey[slot] = key;
  stripVal[slot] = best;
  return best;
}

/** Strips of the salt sites near (ax, az) into `out` (cleared first). */
export function stripsNear(ax: number, az: number, seed: number, out: Strip[]): Strip[] {
  out.length = 0;
  if (!HOOK) return out;
  const slot = memo(ax, az, seed);
  const o = slot * MAX_SITES;
  const n = memoN[slot];
  for (let i = 0; i < n; i++) {
    LIST[i * 2] = memoX[o + i];
    LIST[i * 2 + 1] = memoZ[o + i];
  }
  // copied first: stripOfSite samples the biome field (may refill memo slots)
  for (let i = 0; i < n; i++) {
    const s = stripOfSite(LIST[i * 2], LIST[i * 2 + 1], seed);
    if (s) out.push(s);
  }
  return out;
}

/** Like stripsNear but only from the caches (never samples the biome field): the main thread's cheap `known` asks. */
export function peekStripsNear(ax: number, az: number, seed: number, out: Strip[]): Strip[] {
  out.length = 0;
  if (!HOOK) return out;
  const mi = Math.floor(ax / MEMO_CELL);
  const mj = Math.floor(az / MEMO_CELL);
  const key = (mi + 524288) * 1048576 + (mj + 524288);
  const slot = (Math.imul(mi, 0x9e3779b1) ^ Math.imul(mj, 0x85ebca6b)) >>> 26;
  if (memoKey[slot] !== key || memoSeed[slot] !== seed) return out;
  const o = slot * MAX_SITES;
  for (let i = 0; i < memoN[slot]; i++) {
    const sx = memoX[o + i];
    const sz = memoZ[o + i];
    const k = Math.round(sx) * 4194304 + Math.round(sz) + seed * 1e-3;
    const ss = (Math.imul(Math.round(sx / 1000), 0x9e3779b1) ^ Math.imul(Math.round(sz / 1000), 0x85ebca6b)) >>> 26;
    const S = stripKey[ss] === k ? stripVal[ss] : null;
    if (S) out.push(S);
  }
  return out;
}

/** The two ends of a strip's runoff (ABSOLUTE): a = −u end, b = +u end. */
export function stripEnds(S: Strip): { ax: number; az: number; bx: number; bz: number } {
  const L = STRIP.half;
  return { ax: S.cx - S.ux * L, az: S.cz - S.uz * L, bx: S.cx + S.ux * L, bz: S.cz + S.uz * L };
}

/** Distance (m) from an ABSOLUTE point to the nearest Speed Strip's centreline (capsule over its length), 1e9 = none.
 *  Only strips whose site is among the two nearest salt sites (scatter masks call it per candidate). */
export function stripDist(ax: number, az: number, seed: number): number {
  if (!HOOK) return 1e9;
  nearestTwo(ax, az, seed);
  const s1 = NEAR.s1;
  const s2 = NEAR.s2;
  const x1 = s1 >= 0 ? memoX[s1] : 0;
  const z1 = s1 >= 0 ? memoZ[s1] : 0;
  const x2 = s2 >= 0 ? memoX[s2] : 0;
  const z2 = s2 >= 0 ? memoZ[s2] : 0;
  let best = 1e9;
  for (let k = 0; k < 2; k++) {
    if ((k === 0 ? s1 : s2) < 0) continue;
    const S = stripOfSite(k === 0 ? x1 : x2, k === 0 ? z1 : z2, seed);
    if (!S) continue;
    const dx = ax - S.cx;
    const dz = az - S.cz;
    let u = dx * S.ux + dz * S.uz;
    u = u < -STRIP.half ? -STRIP.half : u > STRIP.half ? STRIP.half : u;
    const ex = dx - S.ux * u;
    const ez = dz - S.uz * u;
    const d = Math.sqrt(ex * ex + ez * ez);
    if (d < best) best = d;
  }
  return best;
}

// ─────────────────────────────── evaporation ponds ───────────────────────────────

/** Pond colours (sRGB): pink, blue, teal, peach, milky white. */
export const POND_COLORS = [0xf0b8c0, 0x9fd0e0, 0x8fd8c8, 0xf6c8a0, 0xe8eef0] as const;
const POND = { kind: -1, dyke: 0 };
const PA = 0.4; // grid rotation (rad)
const PC = Math.cos(PA);
const PS = Math.sin(PA);
const PW = 230; // pond size along / across (m)
const PH = 140;

/**
 * Evaporation pond at an ABSOLUTE point: `kind` = POND_COLORS index (−1 = no pond here: outside the pond fields),
 * `dyke` 0..1 = on the white crust walls between the pools. `zone` = the caller's 0..1 "pond field" weight.
 */
export function pondAt(ax: number, az: number, seed: number, zone: number): { kind: number; dyke: number } {
  POND.kind = -1;
  POND.dyke = 0;
  if (zone <= 0) return POND;
  const px = ax * PC - az * PS;
  const pz = ax * PS + az * PC;
  const i = Math.floor(px / PW);
  const j = Math.floor(pz / PH);
  // a field = 3 × 5 pools; some fields are left dry
  if (hash2(seed, Math.floor(i / 3), Math.floor(j / 5), 4917) > zone * 1.25) return POND;
  const fx = px - i * PW;
  const fz = pz - j * PH;
  const e = Math.min(fx, PW - fx, fz, PH - fz);
  POND.dyke = 1 - sstep(3, 6, e);
  POND.kind = Math.floor(hash2(seed, i, j, 4919) * POND_COLORS.length);
  return POND;
}
