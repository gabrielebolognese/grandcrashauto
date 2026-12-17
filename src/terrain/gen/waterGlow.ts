import { BIOMES } from '../biomes/registry';

/**
 * O01 · "liquid light" (ASK-T4 B26): `BiomeDef.water.glow` (0..3) makes a biome's rivers and lakes emissive at night:
 * emissive = the biome's shallow water colour (LINEAR) × glow, blended over the biome mix like every other water
 * colour (× the night curve in the shaders: smoothstep(0.15, 0.75, uNight), the glow material's). PURE + worker-safe:
 * the river strips bake it per vertex (gen/riverStrip.ts), lake polygons per lake (Features), the env blends the
 * camera's for the ocean grid (seas + the active lake).
 *
 * The table is built on first use (never at module top level: the registry's glob must have evaluated).
 */

let TABLE: Float32Array | null = null;
let ANY = false;

const lin = (c: number): number => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

function table(): Float32Array {
  if (TABLE) return TABLE;
  const t = new Float32Array(BIOMES.length * 3);
  for (let i = 0; i < BIOMES.length; i++) {
    const w = BIOMES[i].water;
    const g = w?.glow ?? 0;
    if (!w || !(g > 0)) continue;
    const hex = w.shallow;
    t[i * 3] = lin(((hex >> 16) & 255) / 255) * g;
    t[i * 3 + 1] = lin(((hex >> 8) & 255) / 255) * g;
    t[i * 3 + 2] = lin((hex & 255) / 255) * g;
    ANY = true;
  }
  TABLE = t;
  return t;
}

/** Does any biome's water glow at all? (false = skip the per-point mix lookups.) */
export function waterGlowAny(): boolean {
  table();
  return ANY;
}

/** One biome's glow colour (linear shallow × glow) into out[o..o+2]. */
export function waterGlowOf(biomeIndex: number, out: Float32Array | number[], o = 0): void {
  const T = table();
  const i = biomeIndex * 3;
  out[o] = T[i] ?? 0;
  out[o + 1] = T[i + 1] ?? 0;
  out[o + 2] = T[i + 2] ?? 0;
}

/** The three-slot biome mix of a TerrainInfo / BiomeMix shape (a = 1 − t − u). */
export interface GlowMix {
  ba: number;
  bb: number;
  bc: number;
  bt: number;
  bu: number;
}

/** The blended glow colour of a mix into out[o..o+2] (0 where no biome of the mix glows). Returns its max channel. */
export function waterGlowMix(m: GlowMix, out: Float32Array | number[], o = 0): number {
  const T = table();
  if (!ANY) {
    out[o] = out[o + 1] = out[o + 2] = 0;
    return 0;
  }
  const wa = Math.max(0, 1 - m.bt - m.bu);
  const a = m.ba * 3;
  const b = m.bb * 3;
  const c = m.bc * 3;
  const r = (T[a] ?? 0) * wa + (T[b] ?? 0) * m.bt + (T[c] ?? 0) * m.bu;
  const g = (T[a + 1] ?? 0) * wa + (T[b + 1] ?? 0) * m.bt + (T[c + 1] ?? 0) * m.bu;
  const bl = (T[a + 2] ?? 0) * wa + (T[b + 2] ?? 0) * m.bt + (T[c + 2] ?? 0) * m.bu;
  out[o] = r;
  out[o + 1] = g;
  out[o + 2] = bl;
  return Math.max(r, g, bl);
}

// ─────────────────────────────── B09 · lava rivers ───────────────────────────────

let LAVA: Float32Array | null = null;
let LAVA_ANY = false;

function lavaTable(): Float32Array {
  if (LAVA) return LAVA;
  const t = new Float32Array(BIOMES.length);
  for (let i = 0; i < BIOMES.length; i++) {
    if (BIOMES[i].water?.lava) {
      t[i] = 1;
      LAVA_ANY = true;
    }
  }
  LAVA = t;
  return t;
}

/** Does any biome turn its rivers into lava (`water.lava`, B09)? */
export function waterLavaAny(): boolean {
  lavaTable();
  return LAVA_ANY;
}

/**
 * B09: 0..1 lava share of a three-slot biome mix (slot indices a/b/c, weights a = 1 − t − u): the rivers of a
 * `water.lava` biome are molten rock (O01 strips bake it as a NEGATIVE red glow channel, waterInfo reports `lava`).
 */
export function waterLavaOf(a: number, b: number, c: number, t: number, u: number): number {
  const T = lavaTable();
  if (!LAVA_ANY) return 0;
  return (T[a] ?? 0) * Math.max(0, 1 - t - u) + (T[b] ?? 0) * t + (T[c] ?? 0) * u;
}

// ─────────────────────────────── B10 · wetlands ───────────────────────────────

let WET: Float32Array | null = null;
let WET_ANY = false;

function wetTable(): Float32Array {
  if (WET) return WET;
  const t = new Float32Array(BIOMES.length);
  for (let i = 0; i < BIOMES.length; i++) {
    if (BIOMES[i].wetland) {
      t[i] = 1;
      WET_ANY = true;
    }
  }
  WET = t;
  return t;
}

/** Does any biome flood its low ground (`wetland`, B10)? (false = skip the per-point mix lookups.) */
export function wetlandAny(): boolean {
  wetTable();
  return WET_ANY;
}

/**
 * B10: 0..1 wetland share of a three-slot biome mix (slot indices a/b/c, weights a = 1 − t − u): inside a `wetland`
 * biome (share > 0.5) any ground below the sea level is sea-level water (waterInfo, oceanDistance, the ocean grid).
 */
export function wetlandOf(a: number, b: number, c: number, t: number, u: number): number {
  const T = wetTable();
  if (!WET_ANY) return 0;
  return (T[a] ?? 0) * Math.max(0, 1 - t - u) + (T[b] ?? 0) * t + (T[c] ?? 0) * u;
}
