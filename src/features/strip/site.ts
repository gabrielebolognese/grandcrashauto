import { CONFIG } from '../../config';
import { edgesNearRect, getNode, nearHome } from '../../highway/net/lattice';
import { baseHeight, coastDistance, lakeLevelAt } from '../../terrain/gen/height';
import { ringAt, sampleBiome } from '../../terrain/gen/field';
import { hash2 } from '../../terrain/gen/noise';
import { BIOMES } from '../../terrain/biomes/registry';
import { launchSiteClear } from '../rocket/siteFilter';
import { PAD_STATE } from '../airports/padHook';

/**
 * T5-N04 · Jackpot Strip: the PURE placement core (worker-safe: no three.js, no DOM, no main-thread state, and NO
 * import of the S01 lattice or the road spurs, so R01's country.ts can import it without a module cycle).
 *  - `STRIP_TYPE` settles in B05 red desert / B11 salt flats (one candidate per 28 km cell, the S01 jitter rule
 *    replicated in `rawCandidate`) plus one guaranteed strip 12–28 km out (`stripGuarantee`: the flattest legal spot);
 *  - `stripAccept`: dry, the 3.6 × 0.9 km footprint fits a 1.5 % graded plane within ±18 m (terrace), clear of the
 *    start city, B05 salt basins / mines and every HIGHWAY chord (country roads keep off the strip instead:
 *    `stripKeepOut`, called by country.ts, so a 3.6 km footprint never has to dodge the 1.6 km country lattice);
 *  - `stripFrame`: which end is downhill (the lake end): the frame's local +Z always runs toward the lake.
 * ABSOLUTE metres. Frame (THREE yaw): local +X → (cos yaw, −sin yaw), local +Z → (sin yaw, cos yaw).
 */

export const STRIP_TYPE = 'place.strip';

/** Footprint half extents, grade, terrace range, highway clearance, lattice spacing (m). */
export const STRIP_SITE = { hx: 450, hz: 1800, grade: 0.015, maxRange: 36, hwClear: 300, spacing: 28000, weight: 1, rings: [0, 3] as [number, number] } as const;
export const STRIP_BIOMES = ['desert', 'saltflats'] as const;
/** S01 radius (half diagonal + a margin). */
export const STRIP_RADIUS = Math.ceil(Math.sqrt(STRIP_SITE.hx * STRIP_SITE.hx + STRIP_SITE.hz * STRIP_SITE.hz)) + 50;

/** The S01 per-type salt (same rule as structures/lattice.ts `saltOf`). */
function saltOf(id: string): number {
  let h = 4100;
  for (let k = 0; k < id.length; k++) h = (h * 31 + id.charCodeAt(k)) | 0;
  return 4000 + (Math.abs(h) % 900);
}
const SALT = saltOf(STRIP_TYPE);

// ─────────────────────────────── probes ───────────────────────────────
const dry = (x: number, z: number, seed: number, margin: number): boolean => {
  if (coastDistance(x, z, seed) < margin) return false;
  const l = lakeLevelAt(x, z, seed);
  return !(l === l);
};

const biomeKey = (x: number, z: number, seed: number): string => BIOMES[sampleBiome(x, z, seed).a]?.key ?? '';

/** Relief of the footprint against the graded plane: residual range, centre height, downhill sign. */
const REL = { range: 0, ay: 0, sign: 1 };
const RES_A = new Float64Array(64);
const RES_V = new Float64Array(64);

/**
 * Probes 3 × `nz` points over the footprint (false = a wet probe). Picks the downhill direction (sign +1 = the lake at
 * local +Z of `yaw`) whose residuals (h + sign·G·v) have the smaller range.
 */
function relief(ax: number, az: number, yaw: number, seed: number, nz: number): boolean {
  // NATURAL heights (no airport pads): the same verdict on every thread whatever the caller's pad state
  PAD_STATE.off++;
  try {
    return reliefNatural(ax, az, yaw, seed, nz);
  } finally {
    PAD_STATE.off--;
  }
}

function reliefNatural(ax: number, az: number, yaw: number, seed: number, nz: number): boolean {
  const cs = Math.cos(yaw), sn = Math.sin(yaw);
  const S = STRIP_SITE;
  let n = 0;
  for (let a = -1; a <= 1; a++)
    for (let b = 0; b < nz; b++) {
      const u = a * S.hx * 0.92, v = (-1 + (2 * b) / (nz - 1)) * S.hz * 0.96;
      const x = ax + u * cs + v * sn, z = az - u * sn + v * cs;
      if (!dry(x, z, seed, 160)) return false;
      const h = baseHeight(x, z, seed);
      if (!(h > -300)) return false;
      RES_A[n] = h;
      RES_V[n] = v;
      n++;
    }
  let best = Infinity;
  for (const sign of [1, -1]) {
    let lo = Infinity, hi = -Infinity, sum = 0;
    for (let k = 0; k < n; k++) {
      const r = RES_A[k] + sign * S.grade * RES_V[k];
      if (r < lo) lo = r;
      if (r > hi) hi = r;
      sum += r;
    }
    if (hi - lo < best) {
      best = hi - lo;
      REL.range = hi - lo;
      REL.ay = sum / n;
      REL.sign = sign;
    }
  }
  return true;
}

/** Highway chords (the 4 km lattice) keep `hwClear` m off the rectangle. Country roads keep off by themselves. */
function clearOfHighways(ax: number, az: number, yaw: number): boolean {
  const cs = Math.cos(yaw), sn = Math.sin(yaw);
  const S = STRIP_SITE;
  const R = STRIP_RADIUS + S.hwClear + 200;
  try {
    for (const e of edgesNearRect(ax - R, az - R, ax + R, az + R, 0)) {
      const A = getNode(e.a), B = getNode(e.b);
      if (!A || !B) continue;
      const L = Math.sqrt((B.x - A.x) ** 2 + (B.z - A.z) ** 2);
      const n = Math.min(80, Math.max(2, Math.ceil(L / 60)));
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        const dx = A.x + (B.x - A.x) * t - ax, dz = A.z + (B.z - A.z) * t - az;
        const u = dx * cs - dz * sn, v = dx * sn + dz * cs;
        if (Math.abs(u) < S.hx + S.hwClear && Math.abs(v) < S.hz + S.hwClear) return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

let why = '';
/** Why the last accept failed ('' = it passed). */
export const stripWhy = (): string => why;

/** The guaranteed spot (its relief may exceed maxRange: the flattest near the start). */
const APPROVED = new Map<number, { ax: number; az: number } | null>();

/** Strip floor height at the centre (m, on the graded plane) or NaN. */
export function stripAccept(ax: number, az: number, yaw: number, seed = CONFIG.game.seed): number {
  why = '';
  if (nearHome(ax, az, STRIP_RADIUS + 2500)) return (why = 'home'), NaN;
  if (!relief(ax, az, yaw, seed, 9)) return (why = 'wet'), NaN;
  const ap = APPROVED.get(seed);
  const ok = !!ap && Math.abs(ap.ax - ax) < 1 && Math.abs(ap.az - az) < 1;
  if (!ok && REL.range > STRIP_SITE.maxRange) return (why = `steep ${Math.round(REL.range)}`), NaN;
  const ay = REL.ay;
  try {
    if (!launchSiteClear(ax, az, seed, 1100)) return (why = 'basin/mine'), NaN;
  } catch {
    /* desert sites off */
  }
  if (!clearOfHighways(ax, az, yaw)) return (why = 'highway'), NaN;
  return Math.round(ay * 10) / 10;
}

// ─────────────────────────────── guarantee ───────────────────────────────
const GUAR = new Map<number, { ax: number; az: number; yaw: number } | null>();
const GUAR_R = [12000, 14500, 17000, 19500, 22000, 24500, 27000];

/**
 * The guaranteed strip: the flattest legal footprint 12–28 km out (7 radii × 36 bearings × 2 facings, coarse relief
 * first, then the full rules on the 80 flattest; desert / salt flats get a 30 m bonus). Pure + memoized per seed.
 */
export function stripGuarantee(seed = CONFIG.game.seed): { ax: number; az: number; yaw: number } | null {
  const got = GUAR.get(seed);
  if (got !== undefined) return got;
  const C: { ax: number; az: number; yaw: number; score: number }[] = [];
  for (let ri = 0; ri < GUAR_R.length; ri++) {
    const rr = GUAR_R[ri];
    for (let k = 0; k < 36; k++) {
      const th = (k / 36) * Math.PI * 2 + ri * 0.41 + hash2(seed, ri, k, 9133) * 0.1;
      const ax = Math.sin(th) * rr, az = -Math.cos(th) * rr;
      if (nearHome(ax, az, STRIP_RADIUS + 2500)) continue;
      const face = Math.atan2(-ax, -az); // the long axis points at the start (one end faces home)
      for (const yaw of [face, face + Math.PI / 2]) {
        if (!relief(ax, az, yaw, seed, 5)) continue;
        let score = REL.range + rr / 2000;
        try {
          const b = biomeKey(ax, az, seed);
          if (b === 'desert' || b === 'saltflats') score -= 30;
        } catch {
          /* biomes off */
        }
        C.push({ ax, az, yaw, score });
      }
    }
  }
  C.sort((a, b) => a.score - b.score);
  let out: { ax: number; az: number; yaw: number } | null = null;
  for (let k = 0; k < C.length && k < 80 && !out; k++) {
    const c = C[k];
    if (!relief(c.ax, c.az, c.yaw, seed, 9)) continue;
    try {
      if (!launchSiteClear(c.ax, c.az, seed, 1100)) continue;
    } catch {
      /* desert sites off */
    }
    if (!clearOfHighways(c.ax, c.az, c.yaw)) continue;
    out = { ax: c.ax, az: c.az, yaw: c.yaw };
  }
  GUAR.set(seed, out);
  APPROVED.set(seed, out ? { ax: out.ax, az: out.az } : null);
  return out;
}

// ─────────────────────────────── raw candidates (country keep-out) ───────────────────────────────
export interface StripRect {
  ax: number;
  az: number;
  /** frame yaw (lake at local +Z) */
  yaw: number;
  ay: number;
}

const RAW = new Map<string, StripRect | null>();
let rawSeed = NaN;

/**
 * The lattice candidate of cell (i, j) with only the strip's OWN rules (S01's airport / overlap checks may still drop
 * it: then the country roads merely have a hole there). Same jitter / chance / ring / biome rule as S01.
 */
export function rawCandidate(i: number, j: number, seed = CONFIG.game.seed): StripRect | null {
  if (seed !== rawSeed) {
    RAW.clear();
    rawSeed = seed;
  }
  const k = `${i}|${j}`;
  const got = RAW.get(k);
  if (got !== undefined) return got;
  let out: StripRect | null = null;
  const S = STRIP_SITE;
  if (hash2(seed, i, j, SALT) < S.weight) {
    const ax = (i + 0.18 + 0.64 * hash2(seed, i, j, SALT + 1)) * S.spacing;
    const az = (j + 0.18 + 0.64 * hash2(seed, i, j, SALT + 2)) * S.spacing;
    const ring = ringAt(ax, az, seed);
    if (ring >= S.rings[0] && ring <= S.rings[1]) {
      const yaw = hash2(seed, i, j, SALT + 3) * Math.PI * 2;
      if ((STRIP_BIOMES as readonly string[]).includes(biomeKey(ax, az, seed))) {
        const ay = stripAccept(ax, az, yaw, seed);
        if (ay === ay) out = { ax, az, ay, yaw: yaw + (REL.sign > 0 ? 0 : Math.PI) };
      }
    }
  }
  if (RAW.size > 4000) RAW.clear();
  RAW.set(k, out);
  return out;
}

let guarRect: StripRect | null | undefined;
let guarSeed = NaN;
function guaranteeRect(seed: number): StripRect | null {
  if (seed === guarSeed && guarRect !== undefined) return guarRect;
  guarSeed = seed;
  const g = stripGuarantee(seed);
  guarRect = null;
  if (g) {
    const ay = stripAccept(g.ax, g.az, g.yaw, seed);
    if (ay === ay) guarRect = { ax: g.ax, az: g.az, ay, yaw: g.yaw + (REL.sign > 0 ? 0 : Math.PI) };
  }
  return guarRect;
}

let keepBusy = false;
/**
 * R01 hook: true when ABSOLUTE (x, z) lies within `margin` m of a strip footprint (raw candidates + the guaranteed
 * strip). Country junctions and country edges keep off. Never throws; re-entrant calls answer false.
 */
export function stripKeepOut(x: number, z: number, margin: number): boolean {
  if (keepBusy) return false;
  keepBusy = true;
  try {
    const seed = CONFIG.game.seed;
    const S = STRIP_SITE;
    const g = guaranteeRect(seed);
    if (g && inRect(g, x, z, margin)) return true;
    const R = STRIP_RADIUS + margin;
    const i0 = Math.floor((x - R) / S.spacing), i1 = Math.floor((x + R) / S.spacing);
    const j0 = Math.floor((z - R) / S.spacing), j1 = Math.floor((z + R) / S.spacing);
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++) {
        // cheap reject before the candidate's probes: the jittered centre can't be within R
        const c = rawCandidate(i, j, seed);
        if (c && inRect(c, x, z, margin)) return true;
      }
    return false;
  } catch {
    return false;
  } finally {
    keepBusy = false;
  }
}

/** Does the segment (ABSOLUTE) pass within `margin` of a strip footprint? (sampled every 80 m) */
export function stripKeepOutSeg(ax: number, az: number, bx: number, bz: number, margin: number): boolean {
  const L = Math.sqrt((bx - ax) ** 2 + (bz - az) ** 2);
  const n = Math.min(60, Math.max(1, Math.ceil(L / 80)));
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    if (stripKeepOut(ax + (bx - ax) * t, az + (bz - az) * t, margin)) return true;
  }
  return false;
}

function inRect(s: StripRect, x: number, z: number, margin: number): boolean {
  const dx = x - s.ax, dz = z - s.az;
  if (dx * dx + dz * dz > (STRIP_RADIUS + margin) ** 2) return false;
  const cs = Math.cos(s.yaw), sn = Math.sin(s.yaw);
  const u = dx * cs - dz * sn, v = dx * sn + dz * cs;
  return Math.abs(u) < STRIP_SITE.hx + margin && Math.abs(v) < STRIP_SITE.hz + margin;
}

// ─────────────────────────────── frame ───────────────────────────────
/** Which end is downhill for a settled site: the frame yaw (lake at local +Z). Pure (same probes as accept). */
export function stripFrameYaw(ax: number, az: number, yaw: number, seed = CONFIG.game.seed): number {
  if (!relief(ax, az, yaw, seed, 9)) return yaw;
  return yaw + (REL.sign > 0 ? 0 : Math.PI);
}
