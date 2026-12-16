import { defineFeatureConfig } from '../../game/features';

/** G07 flat worlds: every tunable number (CONFIG.features.flatworld, live in ?debug: read at use time). */
export const FLAT = defineFeatureConfig('flatworld', {
  /**
   * ABSOLUTE centre of every flat world: 30.7 km south of the city, in the realistic ring, far from every city-bound
   * system (props, people, traffic, city damage, towers). Multiples of 128 m: after G02's re-centre you stand at
   * exactly local (0, 0).
   */
  centre: { ax: 0, az: 30720 },
  /** Ground plane: quads per side; the radius follows the camera's far plane (≤ maxRadius, m). */
  quads: 64,
  maxRadius: 40000,
  /** The plane snaps under the camera in steps of this (m). */
  snap: 128,
  /** Physics floor: half extent of the fixed cuboid (m), re-centred under you on every origin shift. */
  floorHalf: 8000,
  /** High quality: salt + night asphalt get a real planar mirror (one extra scene pass, half resolution). */
  mirror: true,
  /** Planes reset (R) over the centre: this far back (m) and this high (m AGL), flying at the centre. */
  planeResetBack: 900,
  planeResetAgl: 120,
  /** Green grid: an explosion sends a neon ring across the floor at this speed (m/s) for this long (s). */
  rippleSpeed: 140,
  rippleLife: 5,
  /** Night asphalt: lamp posts every N m (grid), drawn within this radius of the camera (m). */
  lampStep: 60,
  lampRadius: 720,
  /** Ice sheet (slice C). Explosions this big (m radius) or impacts this hard (N·s) crack the ice. */
  ice: {
    crackRadius: 15,
    crackImpulse: 2e5,
    /** A second hit within crack radius × this breaks the ice into plates. */
    reHit: 1.1,
    plates: { min: 4, max: 12, size: [6, 18] as [number, number], pool: 48, poolPhone: 24 },
    /** Open water: level (m), plate thickness (m), buoyancy (fraction of displaced water weight). */
    waterLevel: -0.5,
    thickness: 0.9,
    /** Broken plates drift and bob; they freeze again (sleep) after this long (s) without hits. */
    settleS: 40,
  },
});

export type FlatKind = 'studio' | 'salt' | 'grid' | 'ice' | 'night';
export const FLAT_KINDS: readonly FlatKind[] = ['studio', 'salt', 'grid', 'ice', 'night'];

export interface KindDef {
  id: FlatKind;
  name: string;
  short: string;
  icon: string;
  blurb: string;
  /** Tyres / fx surface (CONFIG.vehicle.tyres.surface grip: concrete 1, asphalt 1, snow 0.5). */
  surface: 'concrete' | 'asphalt' | 'snow' | 'sand';
  /** Clock held while here (hours) and the weather (unless the player locked one). */
  hours: number;
  weather: 'clear' | 'fewClouds' | 'cloudy' | 'overcast';
  /** Scene fog tint (hex) or null = the sky's own haze. */
  fog: number | null;
}

export const KINDS: Record<FlatKind, KindDef> = {
  studio: {
    id: 'studio', name: 'White studio', short: 'Studio', icon: '⬜', blurb: 'infinite seamless white, like a product shot',
    surface: 'concrete', hours: 12, weather: 'clear', fog: 0xf4f4f2,
  },
  salt: {
    id: 'salt', name: 'Mirror salt flat', short: 'Salt', icon: '🪞', blurb: 'a white crust that mirrors the sky',
    surface: 'concrete', hours: 18.6, weather: 'fewClouds', fog: null,
  },
  grid: {
    id: 'grid', name: 'Green grid', short: 'Grid', icon: '🟩', blurb: 'a glowing wireframe floor to the horizon',
    surface: 'asphalt', hours: 20.9, weather: 'clear', fog: 0x03181a,
  },
  ice: {
    id: 'ice', name: 'Ice sheet', short: 'Ice', icon: '🧊', blurb: 'slippery blue-white ice that cracks under blasts',
    surface: 'snow', hours: 10.5, weather: 'clear', fog: 0xdcecf6,
  },
  night: {
    id: 'night', name: 'Night asphalt', short: 'Night', icon: '🌃', blurb: 'wet black tarmac, lane paint and lamps to the horizon',
    surface: 'asphalt', hours: 23.5, weather: 'clear', fog: 0x0a0c12,
  },
};

export function kindOf(word: string | undefined): FlatKind | null {
  const w = (word ?? '').toLowerCase().replace(/^flat[-.]?/, '');
  if (!w) return null;
  if ((FLAT_KINDS as readonly string[]).includes(w)) return w as FlatKind;
  const alias: Record<string, FlatKind> = {
    white: 'studio', void: 'studio', product: 'studio', mirror: 'salt', saltflat: 'salt', flats: 'salt',
    neon: 'grid', wireframe: 'grid', tron: 'grid', green: 'grid', frozen: 'ice', lake: 'ice', sheet: 'ice',
    asphalt: 'night', tarmac: 'night', lamps: 'night', parking: 'night', dark: 'night',
  };
  return alias[w] ?? null;
}
