import { CONFIG } from '../../config';
import * as TH from '../../terrain/gen/height';
import { seaC } from '../../terrain/gen/geo';
import { newRiverInfo, riverAt } from '../../terrain/gen/river';
import { PAD_STATE } from '../../features/airports/padHook';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { BIOMES } from '../../terrain/biomes/registry';
const { baseHeight, lakeLevelAt } = TH;

/**
 * Natural terrain sampling for the PURE highway generator (worker-safe: no three.js, no DOM).
 * All coordinates ABSOLUTE. Wrapped so we can count calls (profiling) and reset caches when the seed changes.
 */
export const sampleStats = { calls: 0 };

export function H(ax: number, az: number): number {
  sampleStats.calls++;
  // S02: the network is planned on NATURAL terrain (airport pads must not change node positions / profiles)
  PAD_STATE.off++;
  try {
    return baseHeight(ax, az);
  } finally {
    PAD_STATE.off--;
  }
}

// ───────────────────────────── water (R01: W01 seas, lakes, rivers) ─────────────────────────────

/** Signed inland distance to the nearest sea (m): > 0 land, < 0 offshore (W01 `seaC`). */
export function seaDist(ax: number, az: number): number {
  return seaC(ax, az);
}

/** Lake water level at (ax, az) when the point is inside a lake, else NaN. */
export function lakeAt(ax: number, az: number): number {
  return lakeLevelAt(ax, az);
}

const RIV = newRiverInfo();
/** River water level when (ax, az) is within `pad` m of a river channel, else NaN. */
export function riverWater(ax: number, az: number, pad = 4): number {
  const r = riverAt(ax, az, CONFIG.game.seed, RIV);
  return r.d < r.halfWidth + pad && r.level === r.level ? r.level : NaN;
}

/**
 * Water surface under a road sample (sea, lake or river), NaN when dry. `g` = natural ground at the point (the sea is
 * wherever the ground is below ~sea level near a shore).
 */
export function waterLevelAt(ax: number, az: number, g: number): number {
  WATER.kind = 1;
  if (g < 0.3) return CONFIG.world.waterLevel;
  const l = lakeLevelAt(ax, az);
  if (l === l) return l;
  WATER.kind = 2;
  const r = riverWater(ax, az);
  if (r !== r) WATER.kind = 0;
  return r;
}
/** Kind of the last waterLevelAt() hit: 1 sea / lake, 2 river, 0 dry. */
export const WATER = { kind: 0 };

/** True when (ax, az) is dry land a road junction may sit on: ≥ minSea m from any sea, not in a lake or a river. */
export function dryLand(ax: number, az: number, minSea: number): boolean {
  if (seaC(ax, az) < minSea) return false;
  const l = lakeLevelAt(ax, az);
  if (l === l) return false;
  const r = riverWater(ax, az, 40);
  return r !== r; // NaN: no river here
}

let cacheSeed = NaN;
const resetters: (() => void)[] = [];

/** Register a cache clear function; called whenever CONFIG.game.seed changes (workers may set it after import). */
export function onSeedChange(fn: () => void): void {
  resetters.push(fn);
}

/** Call at the top of every public entry point: clears all caches if the seed changed. */
export function checkSeed(): number {
  const s = CONFIG.game.seed;
  if (s !== cacheSeed) {
    cacheSeed = s;
    for (const fn of resetters) fn();
  }
  return s;
}

const coastZCache = new Map<number, number>();
const coastXCache = new Map<number, number>();
onSeedChange(() => {
  coastZCache.clear();
  coastXCache.clear();
});

const isSea = (h0: number, h1: number, h2: number) => h0 < 0.25 && h1 < -0.4 && h2 < -1.2;

/** z of the south coastline (land → sea going +z) at absolute x. */
export function coastZAt(x: number): number {
  const fn = (TH as { southShoreZ?: (ax: number) => number }).southShoreZ;
  if (fn) return fn(x); // terrain's analytic shoreline (exact, cheap)
  const key = Math.round(x);
  const c = coastZCache.get(key);
  if (c !== undefined) return c;
  const base = CONFIG.world.coast.southZ;
  let lo = NaN;
  for (let z = base - 900; z < base + 1800; z += 30) {
    if (isSea(H(key, z), H(key, z + 60), H(key, z + 150))) {
      lo = z;
      break;
    }
  }
  let res = base;
  if (!Number.isNaN(lo)) {
    let a = lo - 30, b = lo;
    for (let k = 0; k < 6; k++) {
      const m = (a + b) / 2;
      if (H(key, m) < 0.25) b = m;
      else a = m;
    }
    res = (a + b) / 2;
  }
  coastZCache.set(key, res);
  return res;
}

/** x of the west coastline (land → sea going −x) at absolute z. */
export function coastXAt(z: number): number {
  const fn = (TH as { westShoreX?: (az: number) => number }).westShoreX;
  if (fn) return fn(z);
  const key = Math.round(z);
  const c = coastXCache.get(key);
  if (c !== undefined) return c;
  const base = CONFIG.world.coast.westX;
  let hi = NaN;
  for (let x = base + 900; x > base - 1800; x -= 30) {
    if (isSea(H(x, key), H(x - 60, key), H(x - 150, key))) {
      hi = x;
      break;
    }
  }
  let res = base;
  if (!Number.isNaN(hi)) {
    let a = hi + 30, b = hi;
    for (let k = 0; k < 6; k++) {
      const m = (a + b) / 2;
      if (H(m, key) < 0.25) b = m;
      else a = m;
    }
    res = (a + b) / 2;
  }
  coastXCache.set(key, res);
  return res;
}

const MIX = newBiomeMix();
/** R01 → R02: the road style of the dominant biome at (ax, az): W03 `BiomeDef.road.id`, else the biome key. */
export function roadStyleAt(ax: number, az: number): string {
  try {
    const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
    const def = BIOMES[m.a];
    if (!def) return '';
    const id = (def.road as { id?: unknown } | undefined)?.id;
    return typeof id === 'string' && id ? id : def.key;
  } catch {
    return '';
  }
}
