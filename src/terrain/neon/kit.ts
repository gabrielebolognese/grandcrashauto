/**
 * B23 · The neon kit: the palette shared by every neon biome (B23 realm, B26 titan forest, B27 metropolis) and by W07's
 * neon sky preset, plus the colour-district names. PURE (no three.js, no DOM): biome defs run in the terrain workers.
 * Colours are sRGB 0xRRGGBB.
 */

export const NEON = {
  pink: 0xff2fa0,
  green: 0x39ff6a,
  cyan: 0x34e8ff,
  orange: 0xff7a1a,
  uv: 0x8a2bff,
  /** Base dark glass of the plains. */
  glass: 0x07060e,
  /** Dark grid ground between the lines. */
  gridDark: 0x120f22,
  /** White-hot cores, sparks, the drop flash. */
  whiteHot: 0xfff4ff,
} as const;

/** District keys in index order (the district field's `index`). */
export const NEON_DISTRICT_KEYS = ['pink', 'green', 'cyan', 'orange', 'uv'] as const;
export type NeonDistrictKey = (typeof NEON_DISTRICT_KEYS)[number];
export const NEON_DISTRICT_NAMES = ['Synth Pink', 'Toxic Green', 'Ice Cyan', 'Sunset Orange', 'Ultraviolet'] as const;
export const NEON_DISTRICT_ICONS = ['💗', '💚', '🩵', '🧡', '💜'] as const;
export const NEON_DISTRICT_COLORS: readonly number[] = [NEON.pink, NEON.green, NEON.cyan, NEON.orange, NEON.uv];

/** sRGB 0..1 channels of the district colours (r, g, b per district). */
export const NEON_DISTRICT_RGB: readonly number[] = NEON_DISTRICT_COLORS.flatMap((c) => [((c >> 16) & 255) / 255, ((c >> 8) & 255) / 255, (c & 255) / 255]);

/** Biome keys where the districts exist (they continue across all neon biomes). */
export const NEON_BIOME_KEYS: readonly string[] = ['neon', 'neontitan', 'neoncity'];

/** 'pink' | 'synth' | 'magenta' | 'green' | 'toxic' | 'cyan' | 'ice' | 'orange' | 'sunset' | 'uv' | 'violet' | 'purple' | '0'..'4' → index, else −1. */
export function neonDistrictIndex(word: string): number {
  const w = String(word ?? '').toLowerCase().trim();
  if (/^[0-4]$/.test(w)) return Number(w);
  const i = (NEON_DISTRICT_KEYS as readonly string[]).indexOf(w);
  if (i >= 0) return i;
  if (w === 'synth' || w === 'magenta' || w === 'hotpink' || w === 'rose') return 0;
  if (w === 'toxic' || w === 'lime') return 1;
  if (w === 'ice' || w === 'aqua' || w === 'teal' || w === 'blue') return 2;
  if (w === 'sunset' || w === 'amber' || w === 'gold' || w === 'yellow') return 3;
  if (w === 'ultraviolet' || w === 'violet' || w === 'purple' || w === 'indigo') return 4;
  return -1;
}
