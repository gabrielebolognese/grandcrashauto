/**
 * T5-N04 · Jackpot Strip layout (PURE constants, strip frame: metres, local +Z runs DOWNHILL toward the lake, the deck
 * plane is y = −GRADE·z above the site height). Original designs only.
 *
 *   N gate (z −1740) ─ welcome sign ─ 3 km boulevard (6 lanes + 12 m palm median) ─ roulette roundabout (z 820)
 *   ─ cross road (z 1350, east to the S gate) ─ promenade ─ dancing-water lake (z 1415…1525).
 */

export const GRADE = 0.015;

export const BLVD = {
  /** north end (gate) and south end (the cross road's centre) */
  z0: -1740,
  z1: 1350,
  median: 6,
  lane: 3.6,
  lanes: 3,
  /** outer edge of the lanes */
  road: 16.8,
  /** outer edge of the sidewalk */
  walk: 24,
} as const;

/** Cross road (z = BLVD.z1) from the boulevard east to the S gate. */
export const CROSS = { z: 1350, hw: 8, x1: 446 } as const;

/** Spur gates (strip frame) + their outward directions. */
export const GATES = {
  n: { x: 0, z: -1745, dx: 0, dz: -1 },
  s: { x: 448, z: 1350, dx: 1, dz: 0 },
} as const;

/** Roulette roundabout: turntable radius, ring road outer radius, the ball's guide radius. */
export const ROUND = { z: 820, r: 35, ring: 54, ballR: 4.5, guide: 29.5, fence: 35.6, fenceN: 24, fenceH: 3.2 } as const;

/** Dancing-water lake (centre, half extents), its water level above the deck at its upstream edge. */
export const LAKE = { x: 0, z: 1470, hx: 150, hz: 55, level: 0.7, rim: 1.0, jetsX: 20, jetsZ: 12 } as const;

export type TowerKind = 'crown' | 'sail' | 'corkscrew' | 'dice' | 'jukebox' | 'comet' | 'liner' | 'giant';

export interface TowerDef {
  kind: TowerKind;
  name: string;
  /** centre of the tower footprint (strip frame) */
  x: number;
  z: number;
  /** footprint half extents (x across, z along), height of the shaft */
  hx: number;
  hz: number;
  h: number;
  /** podium (casino floor) half extents + height; centred between the sidewalk and the tower */
  podium: { x: number; z: number; hx: number; hz: number; h: number };
  /** main colours */
  base: number;
  accent: number;
  glass: number;
}

const side = (s: number, d: number): number => s * d;

/** Eight towers, alternating sides (west = −X, east = +X). */
export const TOWERS: TowerDef[] = [
  { kind: 'crown', name: 'the Crown', x: side(-1, 92), z: -1300, hx: 32, hz: 32, h: 280, podium: { x: side(-1, 58), z: -1300, hx: 30, hz: 70, h: 14 }, base: 0xf3dcb2, accent: 0xffc94a, glass: 0xd9b24a },
  { kind: 'sail', name: 'the Sail', x: side(1, 90), z: -1040, hx: 22, hz: 46, h: 220, podium: { x: side(1, 56), z: -1040, hx: 28, hz: 64, h: 12 }, base: 0xfff4e0, accent: 0x5cc8d6, glass: 0x8fd0ec },
  { kind: 'corkscrew', name: 'the Corkscrew', x: side(-1, 88), z: -720, hx: 26, hz: 26, h: 240, podium: { x: side(-1, 56), z: -720, hx: 28, hz: 60, h: 12 }, base: 0xb8a6e8, accent: 0xff5fd2, glass: 0xc9b8ff },
  { kind: 'dice', name: 'the Dice Stack', x: side(1, 84), z: -420, hx: 26, hz: 26, h: 252, podium: { x: side(1, 54), z: -420, hx: 26, hz: 52, h: 10 }, base: 0xfff4e0, accent: 0xe2251f, glass: 0xffffff },
  { kind: 'jukebox', name: 'the Jukebox', x: side(-1, 88), z: -90, hx: 34, hz: 26, h: 164, podium: { x: side(-1, 56), z: -90, hx: 28, hz: 58, h: 12 }, base: 0xff7a6b, accent: 0x3dff9e, glass: 0xffb38a },
  { kind: 'comet', name: 'the Comet', x: side(1, 90), z: 230, hx: 26, hz: 30, h: 204, podium: { x: side(1, 56), z: 230, hx: 28, hz: 60, h: 12 }, base: 0x9ee0c8, accent: 0x7af2ff, glass: 0x5cc8d6 },
  { kind: 'liner', name: 'the Liner', x: side(-1, 90), z: 520, hx: 22, hz: 34, h: 140, podium: { x: side(-1, 56), z: 520, hx: 28, hz: 60, h: 12 }, base: 0xfff4e0, accent: 0x146c94, glass: 0x8fd0ec },
  { kind: 'giant', name: 'the One-Armed Giant', x: side(1, 92), z: 1110, hx: 34, hz: 40, h: 124, podium: { x: side(1, 56), z: 1110, hx: 24, hz: 66, h: 10 }, base: 0xe2251f, accent: 0xffe39a, glass: 0xffc94a },
];

/** Floor-band height (m): every band boundary is a multiple of it (window grid continuity). */
export const BAND_H = 4;

/** Band boundaries (m from the tower base) of a tower: 8–18 bands, the top band may be taller. */
export function bandsOf(t: TowerDef): number[] {
  const n = Math.max(8, Math.min(18, Math.round(t.h / 18)));
  const out: number[] = [0];
  for (let k = 1; k < n; k++) out.push(Math.round((t.h * k) / n / BAND_H) * BAND_H);
  out.push(t.h);
  return out;
}

export type SignShape =
  | 'cocktail' | 'star' | 'hand' | 'horseshoe' | 'cards' | 'rocket' | 'heart' | 'crown' | 'dice' | 'spade' | 'moon' | 'cactus' | 'welcome';

export interface SignDef {
  shape: SignShape;
  /** pylon foot (strip frame), panel centre height, panel half width / half height */
  x: number;
  z: number;
  h: number;
  w: number;
  ph: number;
  /** tube colours (hex) */
  c1: number;
  c2: number;
}

/** Twelve 30–50 m neon signs on the sidewalk edges (falling across the lanes), plus the 40 m welcome sign. */
export const SIGNS: SignDef[] = [
  { shape: 'welcome', x: 0, z: -1650, h: 30, w: 22, ph: 10, c1: 0xff4fa3, c2: 0xffe39a },
  { shape: 'cocktail', x: 26, z: -1460, h: 38, w: 10, ph: 11, c1: 0x7af2ff, c2: 0xff5fd2 },
  { shape: 'star', x: -26, z: -1170, h: 34, w: 10, ph: 10, c1: 0xffe39a, c2: 0xff7a6b },
  { shape: 'hand', x: 26, z: -880, h: 32, w: 9, ph: 10, c1: 0xff4fa3, c2: 0xffffff },
  { shape: 'horseshoe', x: -26, z: -560, h: 30, w: 9, ph: 9, c1: 0x3dff9e, c2: 0xffe39a },
  { shape: 'cards', x: 26, z: -250, h: 40, w: 11, ph: 11, c1: 0xff3b3b, c2: 0x7af2ff },
  { shape: 'rocket', x: -26, z: 80, h: 46, w: 9, ph: 13, c1: 0xffb38a, c2: 0x7af2ff },
  { shape: 'heart', x: 26, z: 420, h: 36, w: 10, ph: 10, c1: 0xff3b6b, c2: 0xffe39a },
  { shape: 'crown', x: -26, z: 700, h: 42, w: 11, ph: 9, c1: 0xffc94a, c2: 0xff5fd2 },
  { shape: 'dice', x: 26, z: 960, h: 34, w: 10, ph: 10, c1: 0xffffff, c2: 0xff3b3b },
  { shape: 'spade', x: -26, z: 1000, h: 38, w: 10, ph: 11, c1: 0xb8a6ff, c2: 0x7af2ff },
  { shape: 'moon', x: -26, z: 1250, h: 50, w: 11, ph: 11, c1: 0xffe39a, c2: 0x7a9bff },
  { shape: 'cactus', x: 26, z: -1600, h: 30, w: 9, ph: 11, c1: 0x3dff9e, c2: 0xff7a6b },
];

/** One-Armed Giant (tower index 7): reels on its boulevard face, the coin mouth, the lever housing on the sidewalk. */
export const GIANT = {
  tower: 7,
  /** reel axis height, radius, width (along z) and the z of each reel (relative to the tower centre) */
  reelY: 76,
  reelR: 12,
  reelW: 20,
  reelZ: [-23, 0, 23] as readonly number[],
  /** coin mouth (relative to the tower centre, on the boulevard face) */
  mouthY: 42,
  /** lever: pivot on the sidewalk (strip frame), arm length, knob radius */
  lever: { x: 30, z: 1160, len: 40, knob: 4.5 },
} as const;

/** Places (strip frame): position, heading toward (tx, tz), optional height above the deck. */
export const PLACES = {
  sign: { x: -8, z: -1840, tx: 0, tz: 0 },
  roundabout: { x: -10, z: 700, tx: 0, tz: ROUND.z },
  crown: { x: -92, z: -1300, tx: 0, tz: 0, up: 290 },
  liner: { x: -90, z: 540, tx: 0, tz: 1400, up: 183 },
  lake: { x: -60, z: 1300, tx: 0, tz: LAKE.z },
  giant: { x: -8, z: 1040, tx: 92, tz: 1110 },
} as const;
