/**
 * W02 · Biome definitions: the contract every `defs/bNN-<key>.ts` file fills. PURE (no three.js, no DOM): workers and
 * the main thread import the same files, so the world is deterministic from the seed in ABSOLUTE coordinates.
 *
 * W02 needs only the metadata below (ring, home bearing, weight, relief, far colour): the weirdness-ring field
 * (gen/field.ts) picks a biome per Voronoi site from it. W03 extends this interface with the look of each biome
 * (height, shade, scatter, models, sky, ambience…) and `defineBiome` fills those with today's temperate defaults,
 * so a stub renders exactly like the pre-part-4 land until its B-spec fills the file.
 */

/** sRGB colour 0xRRGGBB. */
export type Hex = number;
/** 0 realistic (< 4 km) · 1 dramatic (4–12 km) · 2 uncanny (12–30 km) · 3 fantasy (30–70 km) · 4 absurd (70 km +). */
export type Ring = 0 | 1 | 2 | 3 | 4;

/** What a def file writes (the rest has defaults). */
export interface BiomeInput {
  /** Feature id 'B01'…'B27' (sort order = biome index). */
  id: string;
  /** Short unique key used by commands and the map: 'lakecity', 'violet', 'neoncity'. */
  key: string;
  /** Display name ("Violet forest"). */
  name: string;
  /** Emoji for menus, toasts and the map legend (default 🌍). */
  icon?: string;
  ring: Ring;
  /** Home bearing (deg, 0 = north = −Z, 90 = east = +X): sites near it pick this biome most often. */
  homeBearingDeg: number;
  /** Relative pick weight inside the ring (default 1; 0 = never picked by a site). */
  weight?: number;
  /** The ring-0 city disc biome (B01): it owns the disc around (0,0) and is never picked by a Voronoi site. */
  centre?: boolean;
  /** Ground relief range (m): wide-relief neighbours blend over longer distances (an alp never meets a salt flat
   * in a wall). */
  relief: { min: number; max: number };
  /** Colour from afar (map, far LOD tint). */
  farColor: Hex;
  /** Named colours (W03 + the B-specs). */
  palette?: Record<string, Hex>;
}

/** A def after `defineBiome` (defaults filled). W03 adds the look fields here. */
export interface BiomeDef extends BiomeInput {
  icon: string;
  weight: number;
  centre: boolean;
  palette: Record<string, Hex>;
}

/** Ring names, shown in toasts and the `ring` command. */
export const RING_WORDS = ['realistic', 'dramatic', 'uncanny', 'fantasy', 'absurd'] as const;
/** Ring colours (title cards, the border seam's glowing cracks): mint, peach, lilac, coral, neon pink. */
export const RING_COLORS = ['#9ee0c8', '#ffb38a', '#b8a6e8', '#ff7a6b', '#ff2fa0'] as const;
