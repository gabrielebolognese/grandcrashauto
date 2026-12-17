import { defineFeatureConfig } from '../../game/features';

/** T2-N14 pocket planets: every tunable number (CONFIG.features.planetoid, live in ?debug: read at use time). */
export const PL = defineFeatureConfig('planetoid', {
  /**
   * ABSOLUTE spot every planet floats over (multiples of 128 m: after G02's re-centre you stand at local (0, 0)). Far
   * from the city-bound systems (south-west ocean, 34 km out), away from the flat worlds' spot.
   */
  ax: -15360,
  az: 30720,
  /** The planet's lowest point sits this high (m): every surface y > 0, nothing in core thinks it fell out. */
  floor: 600,
  /** Surface gravity (m/s², × G09's gravity scale × each body's gravityScale), the moon's = × moonG. */
  g: 9.81,
  moonG: 0.6,
  /** Gravity falls off as (R / r)² out to this many km; beyond `tether` m from every source a slow damping pulls back. */
  tether: 3000,
  tetherDamping: 0.6,
  /** Awake bodies pulled per fixed step (nearest first is not needed: it is one impulse each). */
  maxBodies: 2000,
  /** Plates: Voronoi cells over the icosphere. Subdivision per quality (high / medium / low). */
  plates: 12,
  subdiv: [5, 4, 3] as [number, number, number],
  /** Hills: ± this fraction of R; flattened within `roadW` m of the equator and the two meridian roads. */
  hills: 0.04,
  roadW: 9,
  /** North-pole plaza radius (m, flat: you arrive there). */
  plaza: 26,
  /** Lake: a spherical-cap depression (angular radius rad, depth m) with a water shell. */
  lake: { lat: 0.55, lon: 2.3, radius: 0.2, depth: 7 },
  /** Player orbit assist: within ± this fraction of the circular speed, airborne above `minAlt` m, the orbit holds for
   *  `holdS` s (drag and the glide are cancelled); S / brake = retro burn (`retro` m/s²) to come down. */
  orbit: { band: 0.3, minAlt: 10, holdS: 60, k: 1.5, retro: 7, alt: 60 },
  /** Camera: pull-back above `pullAlt` m (× pullAir) and in orbit (distance ≈ R × orbitView). */
  cam: { pullAlt: 40, pullAir: 1.8, orbitView: 1.1, ease: 1.2 },
  /** Debris ring: speed band around circular, nudge into the ring plane (/s), drag (/s), re-entry. */
  ring: { band: 0.25, flatten: 0.05, drag: 0.003, reentryR: 1.15, reentrySpeed: 30, trails: 8, fragments: 1500, fragmentsPhone: 600, tagMax: 64 },
  /** Crack the core: rumble (s), drift speed (m/s ± jitter), drift decay (s), spin (rad/s), reform (s), slam (s). */
  crack: { rumble: 2, speed: 6, jitter: 2, decay: 8, spin: 0.05, reform: 3, slam: 0.2, lava: 9, lightIntensity: 60, lightDistance: 2000 },
  /** Respawn on the north pole facing this way; planes 150 m up flying at cruise. */
  planeAlt: 150,
  /** Sky: the clock hour held (the palette), weather. */
  hour: 18.6,
  /** The moon launcher (Twin): exit speed toward the moon (m/s) at least this (the "space cannon"). */
  launcher: { minKmh: 120, speed: 80 },
});

export type PlanetKind = 'pebble' | 'town' | 'twin';
export const PLANET_KINDS: readonly PlanetKind[] = ['pebble', 'town', 'twin'];

export interface PlanetDef {
  id: PlanetKind;
  name: string;
  icon: string;
  blurb: string;
  /** Radius (m). */
  R: number;
  /** Buildings [min, max] wrapped around the town belt. */
  buildings: [number, number];
  /** Parked cars around the ring road. */
  cars: number;
  /** A moon: radius, distance from the centre (m), direction (unit, planet frame), houses. */
  moon: { R: number; dist: number; dir: [number, number, number]; houses: number } | null;
  /** Ground palette tint (sRGB): grass, sand, rock, snow. */
  palette: { grass: number; grass2: number; sand: number; rock: number; snow: number; road: number };
}

export const PLANETS: Record<PlanetKind, PlanetDef> = {
  pebble: {
    id: 'pebble', name: 'Pebble', icon: '🪐', blurb: 'a world 500 m wide: drive off the edge into orbit', R: 250, buildings: [12, 16], cars: 6, moon: null,
    palette: { grass: 0x6fbf6a, grass2: 0x9ed27a, sand: 0xf3dcb2, rock: 0x9a8a7a, snow: 0xf4f8ff, road: 0x4a4d57 },
  },
  town: {
    id: 'town', name: 'Townlet', icon: '🏘', blurb: 'a whole little town wrapped around a 1.2 km ball', R: 600, buildings: [40, 70], cars: 16, moon: null,
    palette: { grass: 0x76b866, grass2: 0xb5d98a, sand: 0xf0d6a8, rock: 0xa08f80, snow: 0xf4f8ff, road: 0x4a4d57 },
  },
  twin: {
    id: 'twin', name: 'Twin', icon: '🌗', blurb: 'a 800 m world and its little moon 1.4 km away: jump across', R: 400, buildings: [18, 26], cars: 8,
    moon: { R: 120, dist: 1400, dir: [0.82, 0.57, 0], houses: 3 },
    palette: { grass: 0x8fbf7a, grass2: 0xd2c48a, sand: 0xf5dfb8, rock: 0xb08a7a, snow: 0xf4f8ff, road: 0x4a4d57 },
  },
};

export function planetKindOf(word: string | undefined): PlanetKind | null {
  const w = (word ?? '').toLowerCase().replace(/^planet[-.]?/, '');
  if (!w) return null;
  if ((PLANET_KINDS as readonly string[]).includes(w)) return w as PlanetKind;
  const alias: Record<string, PlanetKind> = {
    small: 'pebble', tiny: 'pebble', mini: 'pebble', rock: 'pebble', townlet: 'town', city: 'town', big: 'town',
    moon: 'twin', twins: 'twin', double: 'twin', binary: 'twin',
  };
  return alias[w] ?? null;
}
