import type { HerdSpecies } from './types';

/**
 * C05 · herd species data (pure): sizes, gaits, colours, patterns, voices. Every quadruped shares ONE 14-bone rig
 * (clips.ts) built from these numbers; chickens are rigid (model.ts `chickenGeometry`, vertex-shader animation).
 * Heights are withers heights (m), speeds m/s. Colours sRGB hex. Patterns (material.ts):
 *   0 solid · 1 patches (Holstein / pinto) · 2 stripes (strider) · 3 two-tone belly (deer, leaper) · 4 wool (sheep)
 *   5 rump spots (appaloosa) · 6 mud splashes (pigs)
 */
export interface SpeciesDef {
  id: HerdSpecies;
  name: string;
  plural: string;
  icon: string;
  mass: number;
  /** Withers height (m). */
  H: number;
  /** Torso depth (withers → belly), length shoulder ↔ hip pivots, half width. */
  depth: number;
  L: number;
  W: number;
  /** Neck length + angle above horizontal (rad), head length + angle below horizontal, head half width. */
  neck: number;
  neckA: number;
  head: number;
  headA: number;
  headW: number;
  /** Tail length, hang angle from vertical (rad, + = lifted back). */
  tail: number;
  tailA: number;
  /** Leg thickness (upper radius). */
  legR: number;
  walk: number;
  trot: number;
  gallop: number;
  /** Horns: 0 none · 1 short (cow) · 2 big sweeping (ox) · 3 antlers (deer) · 4 long spiral (leaper) · 5 curled (rams). */
  horns: number;
  /** Mane (horse, strider), udder (cow), hump (ox), snout (pig), wool (sheep), long ears (leaper, deer). */
  mane: boolean;
  udder: boolean;
  hump: number;
  snout: boolean;
  wool: boolean;
  ears: number;
  /** Hide looks: [hide, patch, pattern, weight]. */
  looks: [number, number, number, number][];
  /** Hooves / horns / eyes / nose / mane colours. */
  hoof: number;
  horn: number;
  nose: number;
  mane2: number;
  /** Chance an animal has no horns / antlers (polled cows, does). */
  noHorns: number;
  /** Voice for sound.ts. */
  voice: 'moo' | 'oink' | 'baa' | 'neigh' | 'bleat' | 'grunt' | 'cluck' | 'bellow';
  /** Rigid vertex-animated mesh (chickens) instead of the skinned rig. */
  rigid?: boolean;
}

const D = (d: Partial<SpeciesDef> & Pick<SpeciesDef, 'id' | 'name' | 'plural' | 'icon' | 'mass' | 'H' | 'gallop' | 'looks' | 'voice'>): SpeciesDef => ({
  depth: 0.7, L: 1.4, W: 0.3, neck: 0.5, neckA: 0.35, head: 0.5, headA: 0.6, headW: 0.12, tail: 0.6, tailA: 0.12, legR: 0.07,
  walk: 1.3, trot: 3.5, horns: 0, mane: false, udder: false, hump: 0, snout: false, wool: false, ears: 0.12,
  hoof: 0x2a2421, horn: 0xe8dcc0, nose: 0x3a2c2c, mane2: 0x2a211c, noHorns: 0,
  ...d,
});

export const SPECIES: Record<HerdSpecies, SpeciesDef> = {
  cow: D({
    id: 'cow', name: 'Cow', plural: 'cows', icon: '🐄', mass: 650, H: 1.45, depth: 0.74, L: 1.5, W: 0.33, neck: 0.5, neckA: 0.3,
    head: 0.55, headA: 0.75, headW: 0.13, tail: 0.85, tailA: 0.06, legR: 0.075, walk: 1.2, trot: 3.2, gallop: 12, horns: 1,
    udder: true, ears: 0.13, nose: 0xd89a98, horn: 0xe9e0c8, noHorns: 0.45, voice: 'moo',
    looks: [
      [0xf3f0ea, 0x1d1b1d, 1, 5], // Holstein
      [0xf1ece2, 0x8a4b2c, 1, 2], // red & white
      [0x7a4a2d, 0x7a4a2d, 0, 2], // brown
      [0x1e1c1e, 0x1e1c1e, 0, 1.5], // black
      [0xe9dcc2, 0xe9dcc2, 0, 1.5], // cream
    ],
  }),
  horse: D({
    id: 'horse', name: 'Horse', plural: 'horses', icon: '🐎', mass: 500, H: 1.6, depth: 0.66, L: 1.3, W: 0.26, neck: 0.85,
    neckA: 0.9, head: 0.6, headA: 1.15, headW: 0.1, tail: 0.95, tailA: 0.18, legR: 0.06, walk: 1.6, trot: 4.2, gallop: 16,
    mane: true, ears: 0.12, voice: 'neigh', nose: 0x2a2424,
    looks: [
      [0x6b3a1f, 0x1a1412, 0, 3], // bay
      [0x9a5228, 0x7a3c1c, 0, 2], // chestnut
      [0x1d1a1a, 0x111010, 0, 1], // black
      [0xb8b4ae, 0x6a6662, 0, 1.2], // grey
      [0xe8e2d6, 0xb8b0a2, 0, 0.6], // white
      [0xd4ab62, 0xf0e4c4, 0, 0.8], // palomino
      [0xf2eee6, 0x5a3420, 1, 1], // pinto
      [0xe6dccb, 0x2a2220, 5, 0.6], // appaloosa
    ],
  }),
  pig: D({
    id: 'pig', name: 'Pig', plural: 'pigs', icon: '🐖', mass: 120, H: 0.82, depth: 0.52, L: 0.85, W: 0.27, neck: 0.16, neckA: 0.1,
    head: 0.34, headA: 0.22, headW: 0.12, tail: 0.18, tailA: 1.2, legR: 0.055, walk: 0.9, trot: 2.4, gallop: 7, snout: true,
    ears: 0.11, hoof: 0x6b4a40, nose: 0xd98585, voice: 'oink',
    looks: [
      [0xf0b2a8, 0xf0b2a8, 6, 4], // pink, muddy
      [0xf2bcb0, 0x2a2224, 1, 1.5], // spotted
      [0x2a2426, 0xe8c4bc, 0, 0.8], // black
      [0xb06a48, 0x6a3a28, 6, 1], // ginger
    ],
  }),
  sheep: D({
    id: 'sheep', name: 'Sheep', plural: 'sheep', icon: '🐑', mass: 70, H: 0.88, depth: 0.55, L: 0.72, W: 0.3, neck: 0.3, neckA: 0.45,
    head: 0.3, headA: 0.85, headW: 0.085, tail: 0.25, tailA: 0.1, legR: 0.035, walk: 1.0, trot: 2.8, gallop: 9, wool: true, horns: 5,
    ears: 0.1, hoof: 0x2a2421, nose: 0x2a2424, horn: 0xcfc2a2, noHorns: 0.8, voice: 'baa',
    looks: [
      [0x1e1b1c, 0xf1ece0, 4, 6], // black face, cream wool
      [0xece4d6, 0xf4efe4, 4, 3], // white face
      [0x6a4c38, 0xc9b9a0, 4, 1], // brown
      [0x1a1718, 0x2c2829, 4, 0.5], // the black sheep
    ],
  }),
  deer: D({
    id: 'deer', name: 'Deer', plural: 'deer', icon: '🦌', mass: 90, H: 1.25, depth: 0.44, L: 0.92, W: 0.19, neck: 0.55, neckA: 1.0,
    head: 0.36, headA: 0.7, headW: 0.075, tail: 0.18, tailA: 0.5, legR: 0.035, walk: 1.4, trot: 4.5, gallop: 15, horns: 3,
    ears: 0.16, noHorns: 0.55, voice: 'bleat', nose: 0x1e1a1a, horn: 0x8a6a4a,
    looks: [
      [0x8a5a34, 0xe8dcc6, 3, 4],
      [0x9a6a40, 0xf0e6d4, 3, 2],
      [0x7a5236, 0xf0e4cc, 5, 1], // spotted
    ],
  }),
  strider: D({
    id: 'strider', name: 'Savanna strider', plural: 'striders', icon: '🦓', mass: 350, H: 1.45, depth: 0.6, L: 1.2, W: 0.24,
    neck: 0.7, neckA: 0.8, head: 0.55, headA: 1.0, headW: 0.095, tail: 0.6, tailA: 0.12, legR: 0.055, walk: 1.5, trot: 4.4,
    gallop: 17, mane: true, ears: 0.15, voice: 'neigh', nose: 0x1a1616, mane2: 0x161212,
    looks: [
      [0xf2eee4, 0x161314, 2, 4],
      [0xe8dcc4, 0x2a1e18, 2, 1.5], // brown-striped
    ],
  }),
  leaper: D({
    id: 'leaper', name: 'Savanna leaper', plural: 'leapers', icon: '🦌', mass: 60, H: 1.05, depth: 0.38, L: 0.78, W: 0.16, neck: 0.48,
    neckA: 1.05, head: 0.3, headA: 0.65, headW: 0.065, tail: 0.2, tailA: 0.3, legR: 0.03, walk: 1.5, trot: 5, gallop: 20, horns: 4,
    ears: 0.14, noHorns: 0.4, voice: 'bleat', nose: 0x1a1616, horn: 0x2a2420,
    looks: [
      [0xc9874a, 0xf4ece0, 3, 4],
      [0xb87a44, 0xf2e8d8, 3, 2],
    ],
  }),
  ox: D({
    id: 'ox', name: 'Plains ox', plural: 'oxen', icon: '🐃', mass: 700, H: 1.6, depth: 0.86, L: 1.45, W: 0.36, neck: 0.42, neckA: 0.08,
    head: 0.52, headA: 0.55, headW: 0.16, tail: 0.7, tailA: 0.05, legR: 0.085, walk: 1.1, trot: 3, gallop: 11, horns: 2, hump: 0.22,
    ears: 0.11, voice: 'bellow', nose: 0x1e1a1a, horn: 0x2e2a28, mane2: 0x1e1a18,
    looks: [
      [0x2e2a2a, 0x1e1a1a, 0, 3],
      [0x4a3a2e, 0x2a221e, 0, 2],
    ],
  }),
  chicken: D({
    id: 'chicken', name: 'Chicken', plural: 'chickens', icon: '🐔', mass: 2.5, H: 0.4, depth: 0.25, L: 0.2, W: 0.12, gallop: 5,
    walk: 0.5, trot: 2, voice: 'cluck', rigid: true,
    looks: [
      [0xf4f0e6, 0xd83a2a, 0, 3], // white hen
      [0xa65a2a, 0xd83a2a, 0, 3], // brown hen
      [0x2a2626, 0xd83a2a, 0, 1], // black
      [0xd9a24a, 0xd83a2a, 0, 1], // buff
    ],
  }),
};

export const SPECIES_IDS: HerdSpecies[] = ['cow', 'horse', 'pig', 'sheep', 'deer', 'strider', 'leaper', 'ox', 'chicken'];
/** Rig species (skinned, one baked clip block each): every species but chickens, in this order. */
export const RIG_SPECIES: HerdSpecies[] = SPECIES_IDS.filter((s) => !SPECIES[s].rigid);

/** Command / menu words → species. */
export const SPECIES_WORDS: Record<string, HerdSpecies> = {
  cow: 'cow', cows: 'cow', cattle: 'cow', bull: 'cow', bulls: 'cow',
  horse: 'horse', horses: 'horse', pony: 'horse', ponies: 'horse', mustang: 'horse', mustangs: 'horse',
  pig: 'pig', pigs: 'pig', hog: 'pig', hogs: 'pig', piglets: 'pig',
  sheep: 'sheep', lamb: 'sheep', lambs: 'sheep', ewe: 'sheep',
  deer: 'deer', stag: 'deer', stags: 'deer', doe: 'deer',
  strider: 'strider', striders: 'strider', zebra: 'strider', zebras: 'strider', striped: 'strider',
  leaper: 'leaper', leapers: 'leaper', antelope: 'leaper', antelopes: 'leaper', gazelle: 'leaper', gazelles: 'leaper',
  ox: 'ox', oxen: 'ox', buffalo: 'ox', buffaloes: 'ox', bison: 'ox',
  chicken: 'chicken', chickens: 'chicken', hens: 'chicken', hen: 'chicken', poultry: 'chicken',
};

/** Pick a look index by weight (r ∈ [0, 1)). */
export function pickLook(sp: SpeciesDef, r: number): number {
  let tot = 0;
  for (const l of sp.looks) tot += l[3];
  let a = r * tot;
  for (let i = 0; i < sp.looks.length; i++) {
    a -= sp.looks[i][3];
    if (a < 0) return i;
  }
  return 0;
}

/** Fauna of biomes without a `fauna` list (B07 savanna herds, wild horses on the plains, reindeer, water oxen). */
export const DEFAULT_FAUNA: Record<string, { species: string; herdsPerKm2: number; size: [number, number] }[]> = {
  savanna: [
    { species: 'strider', herdsPerKm2: 0.9, size: [6, 18] },
    { species: 'leaper', herdsPerKm2: 1.1, size: [8, 24] },
    { species: 'ox', herdsPerKm2: 0.45, size: [6, 16] },
    { species: 'horse', herdsPerKm2: 0.3, size: [4, 10] },
  ],
  lakecity: [
    { species: 'cow', herdsPerKm2: 0.35, size: [4, 10] },
    { species: 'horse', herdsPerKm2: 0.18, size: [3, 6] },
    { species: 'deer', herdsPerKm2: 0.2, size: [2, 5] },
  ],
  alpine: [
    { species: 'sheep', herdsPerKm2: 0.6, size: [6, 16] },
    { species: 'deer', herdsPerKm2: 0.25, size: [2, 6] },
  ],
  arctic: [{ species: 'deer', herdsPerKm2: 0.5, size: [5, 14] }],
  swamp: [{ species: 'ox', herdsPerKm2: 0.4, size: [4, 10] }],
  isles: [{ species: 'horse', herdsPerKm2: 0.3, size: [3, 8] }],
  testgarden: [{ species: 'cow', herdsPerKm2: 1, size: [4, 10] }],
};
