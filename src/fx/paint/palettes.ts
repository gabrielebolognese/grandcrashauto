/**
 * T8-N05 · Technicolor palettes (sRGB hex). `pick(palette, rnd)` returns a colour; 'random' = any hue. 'uv' glows at
 * night (style 1 in the paint shader), 'ink' = black splats with a white rim (style 2).
 */
export type PaletteId = 'pastel' | 'uv' | 'primary' | 'ink' | 'random';
export const PALETTE_IDS: readonly PaletteId[] = ['pastel', 'uv', 'primary', 'ink', 'random'];

export const PALETTE_NAMES: Record<PaletteId, string> = {
  pastel: 'Pastel', uv: 'Neon UV', primary: 'Primary', ink: 'Monochrome ink', random: 'Random',
};

export const PALETTES: Record<Exclude<PaletteId, 'random'>, readonly number[]> = {
  // the game's own palette: coral, peach, mint, aqua, lilac, butter, sky, cream
  pastel: [0xff7a6b, 0xffb38a, 0x9ee0c8, 0x5cc8d6, 0xb8a6e8, 0xffe39a, 0x8fd0ec, 0xfff4e0],
  // hot pink, acid green, electric blue, orange, violet
  uv: [0xff2fa8, 0x9dff1f, 0x2f6bff, 0xff8a1a, 0xa43cff],
  primary: [0xe8262b, 0xffd21f, 0x1f5fe8, 0xf6f4ee],
  ink: [0x0c0c10],
};

/** Rainbow, outside (red) → in (violet): the rainbow nuke's rings and the mushroom bands. */
export const RAINBOW: readonly number[] = [0xff2a2a, 0xff8a1a, 0xffe01f, 0x3fe05a, 0x2fb8ff, 0x3a4dff, 0xa43cff];

/** Shader style per palette: 0 plain, 1 UV glow at night, 2 ink (white rim). */
export function paletteStyle(p: PaletteId): number {
  return p === 'uv' ? 1 : p === 'ink' ? 2 : 0;
}

/** HSV → packed RGB (h 0..1). */
export function hsv(h: number, s: number, v: number): number {
  h = ((h % 1) + 1) % 1;
  const i = Math.floor(h * 6);
  const f = h * 6 - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  let r = v, g = t, b = p;
  switch (i % 6) {
    case 1: r = q; g = v; b = p; break;
    case 2: r = p; g = v; b = t; break;
    case 3: r = p; g = q; b = v; break;
    case 4: r = t; g = p; b = v; break;
    case 5: r = v; g = p; b = q; break;
  }
  return (Math.round(r * 255) << 16) | (Math.round(g * 255) << 8) | Math.round(b * 255);
}

/** One colour of the palette (rnd 0..1). */
export function pickColor(p: PaletteId, rnd: number): number {
  if (p === 'random') return hsv(rnd * 7.31, 0.75 + 0.25 * ((rnd * 13.7) % 1), 0.95);
  const list = PALETTES[p];
  return list[Math.min(list.length - 1, Math.floor(rnd * list.length))];
}

/** Named colours for `paint here <colour>`. */
export const NAMED: Record<string, number> = {
  red: 0xe8262b, coral: 0xff7a6b, peach: 0xffb38a, orange: 0xff8a1a, yellow: 0xffd21f, butter: 0xffe39a,
  green: 0x3fe05a, mint: 0x9ee0c8, aqua: 0x5cc8d6, blue: 0x1f5fe8, sky: 0x8fd0ec, lilac: 0xb8a6e8, violet: 0xa43cff,
  purple: 0x8a3cff, pink: 0xff2fa8, white: 0xf6f4ee, cream: 0xfff4e0, black: 0x0c0c10, acid: 0x9dff1f,
};
