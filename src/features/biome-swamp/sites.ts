import { CONFIG } from '../../config';
import { hash2, mix, noiseFor } from '../../terrain/gen/noise';
import { SWAMP, SWAMP_LAST, swampLand } from '../../terrain/gen/swamp';
import { wetlandAt } from '../../terrain/gen/wetland';

/**
 * B10 · Swamp sites (main thread, ABSOLUTE, deterministic from the seed): methane pockets under the water, the sunken
 * riverboat's lagoon, the bayou village's hummock. Everything is hash + the swamp's land function (gen/swamp.ts), so
 * no terrain sampling: cheap and identical in every session.
 */

// ─────────────────────────────── gas pockets ───────────────────────────────

export interface GasPocket {
  /** ABSOLUTE position (y = the water level). */
  ax: number;
  az: number;
  /** Water depth over it (m). */
  depth: number;
  /** 0.6..1.4 bubbling strength. */
  size: number;
  key: number;
}

/** Pocket lattice (m) and the share of cells with a pocket. */
export const GAS_CELL = 60;
const GAS_CHANCE = 0.34;

/** Pockets in an ABSOLUTE rect (60 m lattice, under ≥ 0.15 m of swamp water), appended to `out` (cleared first). */
export function gasPocketsInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: GasPocket[], max = 96, seed = CONFIG.game.seed): GasPocket[] {
  out.length = 0;
  const n = noiseFor(seed);
  const i0 = Math.floor(minX / GAS_CELL);
  const i1 = Math.floor(maxX / GAS_CELL);
  const j0 = Math.floor(minZ / GAS_CELL);
  const j1 = Math.floor(maxZ / GAS_CELL);
  for (let i = i0; i <= i1; i++) {
    for (let j = j0; j <= j1; j++) {
      if (hash2(seed, i, j, 5201) > GAS_CHANCE) continue;
      const ax = (i + 0.15 + 0.7 * hash2(seed, i, j, 5202)) * GAS_CELL;
      const az = (j + 0.15 + 0.7 * hash2(seed, i, j, 5203)) * GAS_CELL;
      if (ax < minX || ax > maxX || az < minZ || az > maxZ) continue;
      const h = swampLand(n, ax, az, seed);
      if (h > -0.15) continue;
      if (!wetlandAt(ax, az, seed)) continue;
      out.push({ ax, az, depth: -h, size: 0.6 + 0.8 * hash2(seed, i, j, 5204), key: i * 73856093 + j * 19349663 });
      if (out.length >= max) return out;
    }
  }
  return out;
}

/** Is an ABSOLUTE point swamp water (depth m > 0) by the swamp's land function? Returns the depth (≤ 0 = dry). */
export function swampDepth(ax: number, az: number, seed = CONFIG.game.seed): number {
  return CONFIG.world.waterLevel - swampLand(noiseFor(seed), ax, az, seed);
}

// ─────────────────────────────── the sunken riverboat ───────────────────────────────

export interface RiverboatSite {
  key: string;
  /** ABSOLUTE centre (the lagoon's), heading of the bow (rad, yaw convention: forward = (sin, cos)). */
  x: number;
  z: number;
  yaw: number;
  /** Lagoon radius (m). */
  R: number;
  name: string;
}

/** One riverboat per 6 km cell (80 %): the biggest, deepest lagoon among 14 hashed pond cells of the cell. */
export const BOAT_CELL = 6000;
const boatMemo = new Map<string, RiverboatSite | null>();
const BOAT_NAMES = ['Delta Belle', 'Magnolia Queen', 'Cypress Star', 'Bayou Lady', 'Evangeline', 'Pearl of the Marsh', 'Southern Mist', 'Heron Queen'];

export function boatCached(i: number, j: number): boolean {
  return boatMemo.has(`${i},${j}`);
}

export function riverboatInCell(i: number, j: number, seed = CONFIG.game.seed): RiverboatSite | null {
  const k = `${i},${j}`;
  if (boatMemo.has(k)) return boatMemo.get(k) ?? null;
  let site: RiverboatSite | null = null;
  if (hash2(seed, i, j, 5301) < 0.8) {
    const n = noiseFor(seed);
    const P = SWAMP.pond;
    const C = P.cell;
    let best = -1;
    for (let t = 0; t < 14; t++) {
      const pi = Math.floor((i * BOAT_CELL + hash2(seed, i * 31 + t, j, 5302) * BOAT_CELL) / C);
      const pj = Math.floor((j * BOAT_CELL + hash2(seed, i, j * 31 + t, 5303) * BOAT_CELL) / C);
      if (hash2(seed, pi, pj, 5101) > P.chance) continue;
      const R = mix(P.rMin, P.rMax, hash2(seed, pi, pj, 5104));
      if (R < 70) continue;
      const px = (pi + 0.2 + 0.6 * hash2(seed, pi, pj, 5102)) * C;
      const pz = (pj + 0.2 + 0.6 * hash2(seed, pi, pj, 5103)) * C;
      if (swampLand(n, px, pz, seed) > -1.0) continue;
      if (!wetlandAt(px, pz, seed)) continue;
      if (R > best) {
        best = R;
        site = { key: `boat.${i}.${j}`, x: px, z: pz, yaw: hash2(seed, pi, pj, 5304) * Math.PI * 2, R, name: `the ${BOAT_NAMES[Math.floor(hash2(seed, i, j, 5305) * BOAT_NAMES.length)]}` };
      }
    }
  }
  if (boatMemo.size > 512) boatMemo.clear();
  boatMemo.set(k, site);
  return site;
}

/** The nearest riverboat to an ABSOLUTE point within `radius` (rings of cells; memoized). */
export function nearestRiverboat(ax: number, az: number, radius = 9000, seed = CONFIG.game.seed): RiverboatSite | null {
  const ci = Math.floor(ax / BOAT_CELL);
  const cj = Math.floor(az / BOAT_CELL);
  const rings = Math.ceil(radius / BOAT_CELL) + 1;
  let best: RiverboatSite | null = null;
  let bd = radius * radius;
  for (let ring = 0; ring <= rings; ring++) {
    for (let i = ci - ring; i <= ci + ring; i++) {
      for (let j = cj - ring; j <= cj + ring; j++) {
        if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== ring) continue;
        const s = riverboatInCell(i, j, seed);
        if (!s) continue;
        const d = (s.x - ax) ** 2 + (s.z - az) ** 2;
        if (d < bd) {
          bd = d;
          best = s;
        }
      }
    }
    if (best && ring >= 1) break;
  }
  return best;
}

// ─────────────────────────────── the bayou village ───────────────────────────────

export interface VillageSite {
  key: string;
  /** ABSOLUTE centre (a low hummock beside the water) and the village's facing (toward the water). */
  x: number;
  z: number;
  yaw: number;
  /** Houses 6–14. */
  houses: number;
  name: string;
}

export const VILLAGE_CELL = 5000;
const villageMemo = new Map<string, VillageSite | null>();
const VILLAGE_NAMES = ['Bayou Gris', 'Pointe-aux-Herons', 'Cypremort', 'Grand Marais', 'Lac Noir', 'Belle Ride', 'Isle Mouton', 'Chenier Rouge'];

export function villageCached(i: number, j: number): boolean {
  return villageMemo.has(`${i},${j}`);
}

/**
 * One village per 5 km cell (75 %): the best of 16 hashed candidates = dry centre (0.25–1.6 m) with water on 3–6 of 8
 * directions at 45 m (a hummock on a bayou bend), inside the wetland. Faces the open water.
 */
export function villageInCell(i: number, j: number, seed = CONFIG.game.seed): VillageSite | null {
  const k = `${i},${j}`;
  if (villageMemo.has(k)) return villageMemo.get(k) ?? null;
  let site: VillageSite | null = null;
  if (hash2(seed, i, j, 5401) < 0.75) {
    const n = noiseFor(seed);
    let bestScore = 0;
    for (let t = 0; t < 16; t++) {
      const x = (i + 0.12 + 0.76 * hash2(seed, i * 17 + t, j, 5402)) * VILLAGE_CELL;
      const z = (j + 0.12 + 0.76 * hash2(seed, i, j * 17 + t, 5403)) * VILLAGE_CELL;
      const h = swampLand(n, x, z, seed);
      if (h < 0.25 || h > 1.6) continue;
      let wet = 0;
      let wx = 0;
      let wz = 0;
      for (let a = 0; a < 8; a++) {
        const ang = (a / 8) * Math.PI * 2;
        const c = Math.cos(ang);
        const s = Math.sin(ang);
        if (swampLand(n, x + c * 45, z + s * 45, seed) < -0.2) {
          wet++;
          wx += c;
          wz += s;
        }
      }
      if (wet < 3 || wet > 6) continue;
      if (!wetlandAt(x, z, seed)) continue;
      const score = 10 - Math.abs(wet - 4) - Math.abs(h - 0.8);
      if (score > bestScore) {
        bestScore = score;
        // yaw: local +Z (the front) points at the water
        site = { key: `village.${i}.${j}`, x, z, yaw: Math.atan2(wx, wz), houses: 6 + Math.floor(hash2(seed, i, j, 5404) * 9), name: VILLAGE_NAMES[Math.floor(hash2(seed, i, j, 5405) * VILLAGE_NAMES.length)] };
      }
    }
  }
  if (villageMemo.size > 512) villageMemo.clear();
  villageMemo.set(k, site);
  return site;
}

// ─────────────────────────────── B10-b · the lift bridge over the main bayou ───────────────────────────────

export interface LiftBridgeSite {
  key: string;
  /** ABSOLUTE centre of the crossing (mid-channel) and the span's direction (yaw of the span axis: +X of the frame). */
  x: number;
  z: number;
  yaw: number;
  /** Bank-to-bank gap (m) and the offset of the gap's centre from (x, z) along the span axis. */
  gap: number;
  off: number;
  /** The bayou's half-width there. */
  chanW: number;
  name: string;
}

/** One lift bridge per 7 km cell (70 %) where a WIDE bayou (half-width ≥ 26 m) runs: the shortest bank-to-bank line. */
export const LIFT_CELL = 7000;
const liftMemo = new Map<string, LiftBridgeSite | null>();
const LIFT_NAMES = ['Bayou Gris Lift', 'Old Heron Span', 'Cypremort Lift', 'Marais Crossing', 'Rust Bucket Bridge', 'Lac Noir Lift', 'Gator Gate', 'Chenier Span'];

export function liftCached(i: number, j: number): boolean {
  return liftMemo.has(`${i},${j}`);
}

/** Distance (m) from (x, z) along (ux, uz) to dry ground (swampLand > 0.25), stepping 4 m up to `max` (NaN = none). */
function toDry(n: ReturnType<typeof noiseFor>, x: number, z: number, ux: number, uz: number, max: number, seed: number): number {
  for (let d = 4; d <= max; d += 4) if (swampLand(n, x + ux * d, z + uz * d, seed) > 0.25) return d;
  return NaN;
}

export function liftBridgeInCell(i: number, j: number, seed = CONFIG.game.seed): LiftBridgeSite | null {
  const k = `${i},${j}`;
  if (liftMemo.has(k)) return liftMemo.get(k) ?? null;
  let site: LiftBridgeSite | null = null;
  if (hash2(seed, i, j, 5501) < 0.7) {
    const n = noiseFor(seed);
    let best = 1e9;
    for (let t = 0; t < 10 && !site; t++) {
      let x = (i + 0.1 + 0.8 * hash2(seed, i * 13 + t, j, 5502)) * LIFT_CELL;
      let z = (j + 0.1 + 0.8 * hash2(seed, i, j * 13 + t, 5503)) * LIFT_CELL;
      // walk onto the nearest bayou centreline (the channel distance field's gradient points away from it)
      let ok = true;
      for (let it = 0; it < 4; it++) {
        swampLand(n, x, z, seed);
        const d = SWAMP_LAST.chan;
        if (d > 400) {
          ok = false;
          break;
        }
        if (d < 3) break;
        swampLand(n, x + 3, z, seed);
        const gx = (SWAMP_LAST.chan - d) / 3;
        swampLand(n, x, z + 3, seed);
        const gz = (SWAMP_LAST.chan - d) / 3;
        const g2 = gx * gx + gz * gz;
        if (g2 < 0.04) break;
        x -= (gx * d) / g2;
        z -= (gz * d) / g2;
      }
      if (!ok || Math.floor(x / LIFT_CELL) !== i || Math.floor(z / LIFT_CELL) !== j) continue;
      const h = swampLand(n, x, z, seed);
      if (h > -0.9 || SWAMP_LAST.chan > 8 || SWAMP_LAST.chanW < 26 || SWAMP_LAST.pond < 1.4) continue;
      const chanW = SWAMP_LAST.chanW;
      if (!wetlandAt(x, z, seed)) continue;
      // the shortest bank-to-bank line through this point (12 bearings)
      for (let a = 0; a < 12; a++) {
        const yaw = (a / 12) * Math.PI;
        const ux = Math.cos(yaw);
        const uz = -Math.sin(yaw);
        const d1 = toDry(n, x, z, -ux, -uz, 150, seed);
        if (!(d1 === d1)) continue;
        const d2 = toDry(n, x, z, ux, uz, 150, seed);
        if (!(d2 === d2)) continue;
        const gap = d1 + d2;
        if (gap < 40 || gap > 170 || gap >= best) continue;
        // both banks really dry a little further out (the towers and approaches stand there)
        if (swampLand(n, x - ux * (d1 + 14), z - uz * (d1 + 14), seed) < 0.2 || swampLand(n, x + ux * (d2 + 14), z + uz * (d2 + 14), seed) < 0.2) continue;
        best = gap;
        site = { key: `lift.${i}.${j}`, x, z, yaw, gap, off: (d2 - d1) / 2, chanW, name: `the ${LIFT_NAMES[Math.floor(hash2(seed, i, j, 5504) * LIFT_NAMES.length)]}` };
      }
    }
  }
  if (liftMemo.size > 512) liftMemo.clear();
  liftMemo.set(k, site);
  return site;
}

// ─────────────────────────────── B10-b · the pumping station ───────────────────────────────

export interface PumpSite {
  key: string;
  /** ABSOLUTE centre on a bank hummock, facing (yaw: local +Z) the water its pipes discharge into. */
  x: number;
  z: number;
  yaw: number;
  /** Station number (painted on it). */
  no: number;
  name: string;
}

/** One pumping station per 6 km cell (65 %): a dry bank (0.3–1.8 m) with water on 2–4 of 8 sides at 40 m. */
export const PUMP_CELL = 6000;
const pumpMemo = new Map<string, PumpSite | null>();
const PUMP_NAMES = ['Marais Drainage', 'Bayou Gris Pumps', 'Lower Basin Station', 'Levee District', 'Cypress Point Pumps', 'Black Water Station'];

export function pumpCached(i: number, j: number): boolean {
  return pumpMemo.has(`${i},${j}`);
}

export function pumpInCell(i: number, j: number, seed = CONFIG.game.seed): PumpSite | null {
  const k = `${i},${j}`;
  if (pumpMemo.has(k)) return pumpMemo.get(k) ?? null;
  let site: PumpSite | null = null;
  if (hash2(seed, i, j, 5601) < 0.65) {
    const n = noiseFor(seed);
    let bestScore = 0;
    for (let t = 0; t < 14; t++) {
      const x = (i + 0.15 + 0.7 * hash2(seed, i * 19 + t, j, 5602)) * PUMP_CELL;
      const z = (j + 0.15 + 0.7 * hash2(seed, i, j * 19 + t, 5603)) * PUMP_CELL;
      const h = swampLand(n, x, z, seed);
      if (h < 0.3 || h > 1.8) continue;
      // the footprint (±14 m) stays dry
      let dry = true;
      for (const [dx, dz] of [[-14, -14], [14, -14], [-14, 10], [14, 10]] as const) if (swampLand(n, x + dx, z + dz, seed) < 0.1) dry = false;
      if (!dry) continue;
      let wet = 0;
      let wx = 0;
      let wz = 0;
      for (let a = 0; a < 8; a++) {
        const ang = (a / 8) * Math.PI * 2;
        const c = Math.cos(ang);
        const s = Math.sin(ang);
        if (swampLand(n, x + c * 40, z + s * 40, seed) < -0.3) {
          wet++;
          wx += c;
          wz += s;
        }
      }
      if (wet < 2 || wet > 4) continue;
      if (!wetlandAt(x, z, seed)) continue;
      const score = 10 - Math.abs(wet - 3) - Math.abs(h - 0.9);
      if (score > bestScore) {
        bestScore = score;
        site = { key: `pump.${i}.${j}`, x, z, yaw: Math.atan2(wx, wz), no: 1 + Math.floor(hash2(seed, i, j, 5604) * 19), name: PUMP_NAMES[Math.floor(hash2(seed, i, j, 5605) * PUMP_NAMES.length)] };
      }
    }
  }
  if (pumpMemo.size > 512) pumpMemo.clear();
  pumpMemo.set(k, site);
  return site;
}
