import type { StructureProbe } from '../../features/structures/types';
import { hash2 } from '../gen/noise';
import { LANDMARK_MODELS } from './models';
import type { LandmarkType } from './types';

/**
 * W05 · The landmark types (PURE), the per-biome candidate tables, the fallbacks and the names. The type index
 * (ids sorted) is part of the seed: append-only renames are not free (they move every landmark rule id).
 */

/** Right vector of a yaw (local +X in the world, THREE convention). */
const right = (yaw: number): [number, number] => [Math.cos(yaw), -Math.sin(yaw)];

/** Viaducts span a dip: both ends dry and level-ish, the middle lower but within the piers' reach. */
function viaductAccept(ax: number, az: number, yaw: number, p: StructureProbe): number {
  const [rx, rz] = right(yaw);
  const half = 175;
  const xa = ax - rx * half, za = az - rz * half;
  const xb = ax + rx * half, zb = az + rz * half;
  if (!p.dry(xa, za, 60) || !p.dry(xb, zb, 60)) return NaN;
  const hA = p.height(xa, za);
  const hB = p.height(xb, zb);
  if (Math.abs(hA - hB) > 36) return NaN;
  const base = Math.min(hA, hB) - 3;
  for (const u of [-0.5, 0, 0.5]) {
    const h = p.height(ax + rx * half * u, az + rz * half * u);
    if (h > base + 46 || h < base - 34) return NaN;
  }
  return base;
}

/** HP ≤ 14,000: a jumbo at full speed (≈ 15,000) always brings a landmark down; missiles / bombs take a few. */
const T = (t: Omit<LandmarkType, 'rule'> & { rule?: LandmarkType['rule'] }): LandmarkType => ({ ...t, rule: { collider: 'segments', breaks: 'fell', hp: 12000, ...(t.rule ?? {}) } });

/** Every landmark type, sorted by id (index = part of the seed). */
export const LANDMARK_TYPES: readonly LandmarkType[] = [
  T({ id: 'buoyTower', model: 'lm.buoyTower', label: 'Buoy tower', noun: 'Buoy', icon: '🛟', rings: [0, 4], radius: 30, water: true, waterOnly: true, rule: { hp: 7000, glow: 0xffe39a } }),
  T({ id: 'clockTower', model: 'lm.clockTower', label: 'Clock tower', noun: 'Clock', icon: '🕰️', rings: [0, 4], radius: 40, rule: { hp: 14000, glow: 0xfff0c8 } }),
  T({ id: 'coolingTowers', model: 'lm.coolingTowers', label: 'Cooling towers', noun: 'Stacks', icon: '🏭', rings: [0, 4], radius: 150, slope: 0.18, pad: 135, rule: { hp: 14000, breaks: 'shatter' } }),
  T({ id: 'crystalSpire', model: 'lm.crystalSpire', label: 'Crystal spire', noun: 'Spire', icon: '💎', rings: [1, 4], radius: 50, slope: 0.5, rule: { hp: 14000, breaks: 'shatter', glow: 0xd8f4ff } }),
  T({ id: 'grainElevator', model: 'lm.grainElevator', label: 'Grain elevator', noun: 'Elevator', icon: '🌾', rings: [0, 2], radius: 70, slope: 0.2, pad: 62, rule: { hp: 14000, breaks: 'shatter' } }),
  T({ id: 'invertedPyramid', model: 'lm.invertedPyramid', label: 'Upturned pyramid', noun: 'Top', icon: '🔻', rings: [2, 4], radius: 60, rule: { hp: 12000, glow: 0xb8a6e8 } }),
  T({ id: 'lanternSpire', model: 'lm.lanternSpire', label: 'Lantern spire', noun: 'Lantern', icon: '🏮', rings: [1, 4], radius: 50, slope: 0.5, rule: { hp: 14000, breaks: 'shatter', glow: 0xff9ad8 } }),
  T({ id: 'lighthouse', model: 'lm.lighthouse', label: 'Lighthouse', noun: 'Light', icon: '🗼', rings: [0, 4], radius: 30, water: true, waterOnly: true, rule: { hp: 9000, glow: 0xfff1c0 } }),
  T({ id: 'lollipop', model: 'lm.lollipop', label: 'Giant lollipop', noun: 'Pop', icon: '🍭', rings: [2, 4], radius: 40, rule: { hp: 8000, glow: 0xff7ab8 } }),
  T({ id: 'neonPyramid', model: 'lm.neonPyramid', label: 'Neon pyramid', noun: 'Pyramid', icon: '🔺', rings: [2, 4], radius: 150, slope: 0.2, pad: 118, rule: { hp: 14000, breaks: 'shatter', glow: 0xff4fd8 } }),
  T({ id: 'obsTower', model: 'lm.obsTower', label: 'Observation tower', noun: 'Tower', icon: '🗼', rings: [0, 2], radius: 30, rule: { hp: 14000, glow: 0xff3020 } }),
  T({ id: 'obsidianSpire', model: 'lm.obsidianSpire', label: 'Obsidian fang', noun: 'Fang', icon: '🌋', rings: [1, 4], radius: 40, slope: 0.6, rule: { hp: 14000 } }),
  T({ id: 'radioMast', model: 'lm.radioMast', label: 'Radio mast', noun: 'Mast', icon: '📡', rings: [0, 2], radius: 150, slope: 0.3, rule: { hp: 10000, glow: 0xff3020 } }),
  T({ id: 'rockArch', model: 'lm.rockArch', label: 'Balanced-rock arch', noun: 'Arch', icon: '🪨', rings: [1, 3], radius: 140, slope: 0.3, rule: { hp: 14000, breaks: 'shatter' } }),
  T({ id: 'rockSpire', model: 'lm.rockSpire', label: 'Rock needle', noun: 'Needle', icon: '🗻', rings: [0, 4], radius: 40, slope: 0.7, rule: { hp: 14000 } }),
  T({ id: 'seaStack', model: 'lm.seaStack', label: 'Sea stack', noun: 'Stack', icon: '🪨', rings: [0, 4], radius: 50, water: true, waterOnly: true, rule: { hp: 14000, breaks: 'shatter' } }),
  T({ id: 'skiJump', model: 'lm.skiJump', label: 'Ski-jump tower', noun: 'Jump', icon: '⛷️', rings: [0, 3], radius: 60, slope: 0.6, rule: { hp: 12000, glow: 0xffffff } }),
  T({ id: 'skull', model: 'lm.skull', label: 'Colossal skull', noun: 'Skull', icon: '💀', rings: [2, 4], radius: 90, slope: 0.35, pad: 72, rule: { hp: 14000, breaks: 'shatter', glow: 0xff4020 } }),
  T({ id: 'statue', model: 'lm.statue', label: 'Colossus', noun: 'Colossus', icon: '🗽', rings: [0, 4], radius: 30, slope: 0.5, rule: { hp: 14000, glow: 0xffb347 } }),
  T({ id: 'stele', model: 'lm.stele', label: 'Glyph stele', noun: 'Stone', icon: '🪧', rings: [0, 4], radius: 30, slope: 0.6, rule: { hp: 14000, glow: 0x6af0ff } }),
  T({ id: 'stormMast', model: 'lm.stormMast', label: 'Storm mast', noun: 'Rod', icon: '⚡', rings: [2, 4], radius: 200, slope: 0.35, rule: { hp: 12000, glow: 0x9ad8ff } }),
  T({ id: 'templePyramid', model: 'lm.templePyramid', label: 'Temple pyramid', noun: 'Temple', icon: '🛕', rings: [0, 4], radius: 140, slope: 0.25, pad: 128, rule: { hp: 14000, breaks: 'shatter', glow: 0xff8a30 } }),
  T({ id: 'viaduct', model: 'lm.viaduct', label: 'Stone viaduct', noun: 'Viaduct', icon: '🌉', rings: [0, 2], radius: 195, spans: true, accept: viaductAccept, rule: { hp: 14000, breaks: 'shatter' } }),
  T({ id: 'voxelTower', model: 'lm.voxelTower', label: 'Block tower', noun: 'Stack', icon: '🧱', rings: [2, 4], radius: 30, slope: 0.5, rule: { hp: 14000, breaks: 'shatter', glow: 0xffe39a } }),
  T({ id: 'waterTower', model: 'lm.waterTower', label: 'Water tower', noun: 'Water Tower', icon: '🚰', rings: [0, 2], radius: 30, slope: 0.3, rule: { hp: 9000, glow: 0xff3020 } }),
  T({ id: 'windmill', model: 'lm.windmill', label: 'Old windmill', noun: 'Mill', icon: '🌬️', rings: [0, 2], radius: 70, slope: 0.35, rule: { hp: 12000, glow: 0xffd27a } }),
]
  .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  // W05-b: structure proxies are APPENDED (unsorted) so the existing type indices / site ids keep their seed
  .concat([
    T({ id: 'violetArch', model: 'lm.violetArch', label: 'Lavender arch', noun: 'Arch', icon: '🌈', rings: [0, 4], radius: 130, proxy: 'arch', rule: { collider: 'none', breaks: 'none', glow: 0xffd47a, proxyHide: 7000 } }),
    T({ id: 'violetGarden', model: 'lm.violetGarden', label: 'Pillar garden', noun: 'Pillars', icon: '🗿', rings: [0, 4], radius: 200, proxy: 'garden', rule: { collider: 'none', breaks: 'none', proxyHide: 4500 } }),
    T({ id: 'ropeBridge', model: 'lm.ropeBridge', label: 'Rope bridge', noun: 'Crossing', icon: '🌉', rings: [0, 4], radius: 90, proxy: 'bridge', rule: { collider: 'none', breaks: 'none', glow: 0xffb347, proxyHide: 1500 } }),
    // B05: appended too (the desert's own landmarks; old indices / ids unchanged)
    T({ id: 'radioDish', model: 'lm.radioDish', label: 'Radio telescope', noun: 'Ear', icon: '📡', rings: [1, 2], radius: 62, slope: 0.22, pad: 48, rule: { hp: 12000, glow: 0xff3020 } }),
    T({ id: 'balancedRock', model: 'lm.balancedRock', label: 'Balanced Rock', noun: 'Rock', icon: '🪨', rings: [1, 2], radius: 105, slope: 0.6, rule: { hp: 14000 } }),
    // B07 savanna: appended (old indices / ids unchanged)
    T({ id: 'greatBaobab', model: 'lm.greatBaobab', label: 'Great Baobab', noun: 'Baobab', icon: '🌳', rings: [1, 2], radius: 34, slope: 0.3, rule: { hp: 9000 } }),
    T({ id: 'termiteCathedral', model: 'lm.termiteCathedral', label: 'Termite cathedral', noun: 'Cathedral', icon: '🏰', rings: [1, 2], radius: 75, slope: 0.35, pad: 60, rule: { hp: 11000, breaks: 'shatter' } }),
    // T2 hook (B12) mushroom forest: appended (old indices / ids unchanged); bouncy caps (restitution 0.92 = trampolines)
    T({ id: 'fairyRing', model: 'lm.fairyRing', label: 'Fairy ring', noun: 'Ring', icon: '🍄', rings: [1, 3], radius: 160, slope: 0.25, pad: 150, rule: { hp: 12000, breaks: 'shatter', bounce: 0.92, glow: 0x7af0ff } }),
    T({ id: 'mushroomArch', model: 'lm.mushroomArch', label: 'Mushroom arch', noun: 'Arch', icon: '🍄', rings: [1, 3], radius: 130, slope: 0.3, rule: { hp: 12000, breaks: 'shatter', bounce: 0.92, glow: 0xff9ae0 } }),
    T({ id: 'sporeHollow', model: 'lm.sporeHollow', label: 'Spore Hollow', noun: 'Hollow', icon: '🫧', rings: [1, 3], radius: 165, slope: 0.3, pad: 150, rule: { hp: 9000, breaks: 'shatter', bounce: 0.92, glow: 0xc8ff9a } }),
    // B13 crystal fields: appended (old indices / ids unchanged); they shatter into the shard rain + a resonance chain
    T({ id: 'prism', model: 'lm.prism', label: 'The Prism', noun: 'Prism', icon: '💎', rings: [2, 3], radius: 70, slope: 0.4, scale: [1.12, 1.22], rule: { hp: 14000, breaks: 'shatter', glow: 0xe8fcff } }),
    T({ id: 'singingRing', model: 'lm.singingRing', label: 'Singing Ring', noun: 'Ring', icon: '🔔', rings: [2, 3], radius: 175, slope: 0.25, pad: 160, rule: { hp: 12000, breaks: 'shatter', glow: 0x9af4ff } }),
    T({ id: 'crystalCathedral', model: 'lm.crystalCathedral', label: 'Crystal cathedral', noun: 'Cathedral', icon: '⛪', rings: [2, 3], radius: 140, slope: 0.3, rule: { hp: 14000, breaks: 'shatter', glow: 0xff9af0 } }),
    // B10 swamp: appended (old indices / ids unchanged); Grandfather, the 130 m bald cypress (fells into the bayou)
    T({ id: 'grandCypress', model: 'lm.grandCypress', label: 'Grandfather cypress', noun: 'Grandfather', icon: '🌳', rings: [1, 2], radius: 24, slope: 0.3, rule: { hp: 9000 } }),
    // B10-b: the swamp's rusted, leaning water tower (appended: old indices / ids unchanged)
    T({ id: 'rustyWaterTower', model: 'lm.rustyWaterTower', label: 'Rusted water tower', noun: 'Tank', icon: '🚰', rings: [1, 2], radius: 30, slope: 0.3, rule: { hp: 8000, glow: 0xff3020 } }),
    // B10-b: far silhouettes of the swamp's own sites (riverboat: 60 m wreck; lift bridge: towers + raised span)
    T({ id: 'swampRiverboat', model: 'lm.swampRiverboat', label: 'Sunken riverboat', noun: 'Wreck', icon: '⛴️', rings: [1, 2], radius: 34, water: true, waterOnly: true, proxy: 'riverboat', rule: { collider: 'none', breaks: 'none', glow: 0xffc870, proxyHide: 1550 } }),
    T({ id: 'liftBridge', model: 'lm.liftBridge', label: 'Lift bridge', noun: 'Lift', icon: '🌉', rings: [1, 2], radius: 60, spans: true, proxy: 'liftbridge', rule: { collider: 'none', breaks: 'none', glow: 0xff3020, proxyHide: 1450 } }),
  ]);

export const LANDMARK_INDEX = new Map<string, number>(LANDMARK_TYPES.map((t, i) => [t.id, i]));

/** Def-data names that map onto a type (B02's 'stoneWindmill'…); unknown ids in `def.landmarks` are ignored. */
export const LANDMARK_ALIASES: Record<string, string> = { stoneWindmill: 'windmill', stoneViaduct: 'viaduct', radioTower: 'radioMast', obelisk: 'stele', monolith: 'stele' };

/** Candidates per biome key (merged with the def's own `landmarks` list). */
export const BIOME_LANDMARKS: Record<string, [string, number][]> = {
  lakecity: [['radioMast', 2], ['obsTower', 2], ['waterTower', 1], ['coolingTowers', 1]],
  farmland: [['grainElevator', 1], ['windmill', 1]],
  forest: [['obsTower', 1], ['viaduct', 1]],
  alpine: [['skiJump', 3], ['radioMast', 1], ['obsTower', 1]],
  desert: [['rockArch', 3], ['rockSpire', 1], ['radioMast', 1]],
  jungle: [['templePyramid', 3], ['rockSpire', 1]],
  savanna: [['rockArch', 2], ['waterTower', 1], ['radioMast', 1]],
  arctic: [['radioMast', 2], ['obsTower', 1], ['crystalSpire', 1]],
  volcanic: [['obsidianSpire', 3], ['obsTower', 1]],
  swamp: [['grandCypress', 3], ['rustyWaterTower', 1]],
  saltflats: [['stele', 2], ['radioMast', 1], ['crystalSpire', 1]],
  mushrooms: [['rockSpire', 1], ['stele', 1], ['lanternSpire', 1]],
  crystals: [['crystalSpire', 2], ['prism', 2], ['singingRing', 2], ['crystalCathedral', 2]],
  violet: [['lanternSpire', 3], ['stele', 1]],
  isles: [['rockSpire', 2], ['statue', 1]],
  titans: [['stele', 1], ['statue', 1], ['clockTower', 1]],
  bones: [['skull', 3], ['obsidianSpire', 1]],
  candy: [['lollipop', 3], ['voxelTower', 1]],
  mega: [['coolingTowers', 2], ['stormMast', 1], ['stele', 1]],
  clockwork: [['clockTower', 3], ['coolingTowers', 1]],
  table: [['stele', 1], ['invertedPyramid', 1]],
  voxel: [['voxelTower', 3], ['stele', 1]],
  neon: [['neonPyramid', 3], ['invertedPyramid', 1]],
  neoncity: [['neonPyramid', 3], ['stormMast', 1]],
  neontitan: [['neonPyramid', 2], ['lanternSpire', 1]],
  upsidedown: [['invertedPyramid', 3], ['statue', 1]],
  storm: [['stormMast', 3], ['obsidianSpire', 1]],
};

/** Ring defaults for a biome with no table. */
export const RING_LANDMARKS: [string, number][][] = [
  [['radioMast', 2], ['obsTower', 1], ['waterTower', 1]],
  [['rockSpire', 2], ['obsTower', 1], ['radioMast', 1]],
  [['stele', 1], ['crystalSpire', 1], ['lanternSpire', 1]],
  [['stele', 1], ['skull', 1], ['statue', 1]],
  [['neonPyramid', 1], ['invertedPyramid', 1], ['voxelTower', 1]],
];

/**
 * Fallbacks (they accept any ground / any water): three per role, picked by (i + 2j) mod 3 so two side-by-side
 * fallback cells never repeat a type (a sea of buoy towers would read as a pattern).
 */
export const FALLBACK_WATER = ['seaStack', 'buoyTower', 'lighthouse'] as const;
export const FALLBACK_LAND: readonly (readonly [string, string, string])[] = [
  ['rockSpire', 'statue', 'stele'],
  ['rockSpire', 'obsidianSpire', 'statue'],
  ['stele', 'rockSpire', 'statue'],
  ['stele', 'statue', 'obsidianSpire'],
  ['stele', 'invertedPyramid', 'statue'],
];

// ─────────────────────────────── names ───────────────────────────────

interface NameSet {
  pre: string[];
  post: string[];
  /** '' = one word ("Saltglass"), ' ' = two ("Old Kestrel"). */
  join: string;
}

const RING_NAMES: NameSet[] = [
  { pre: ['Old', 'Grey', 'Long', 'High', 'North', 'Little', 'Stony', 'Bright', 'Windy', 'Low', 'Far', 'Kings'], post: ['Kestrel', 'Heron', 'Bramble', 'Harrow', 'Ashford', 'Wren', 'Thistle', 'Copper', 'Elder', 'Hollin', 'Merrow', 'Fallow'], join: ' ' },
  { pre: ['Salt', 'Red', 'Storm', 'Iron', 'Sun', 'Wind', 'Dust', 'Frost', 'Ember', 'Thunder', 'Raven', 'Gold'], post: ['glass', 'spur', 'crown', 'fall', 'reach', 'gate', 'horn', 'watch', 'fang', 'peak', 'song', 'mark'], join: '' },
  { pre: ['Hush', 'Mirror', 'Lantern', 'Velvet', 'Opal', 'Whisper', 'Dream', 'Ghost', 'Moon', 'Silk', 'Pale', 'Amber'], post: ['mere', 'light', 'veil', 'bloom', 'hollow', 'drift', 'shade', 'wake', 'glow', 'well', 'thorn', 'loom'], join: '' },
  { pre: ['Titan', 'Bone', 'Elder', 'Sky', 'Star', 'Cinder', 'Gloom', 'Rune', 'Grim', 'Vast', 'Hollow', 'Crown'], post: ['maw', 'spire', 'throne', 'warden', 'heart', 'veil', 'rest', 'deep', 'hold', 'rook', 'grave', 'dawn'], join: '' },
  { pre: ['Neon', 'Static', 'Pixel', 'Candy', 'Glitch', 'Hyper', 'Laser', 'Turbo', 'Mega', 'Ultra', 'Disco', 'Sonic'], post: ['tron', 'pulse', 'zone', 'drome', 'byte', 'max', 'wave', 'flux', 'core', 'blast', 'beam', 'grid'], join: '' },
];

const BIOME_NAMES: Record<string, NameSet> = {
  bones: { pre: ['Bleak', 'Marrow', 'Ash', 'Rib', 'Dust', 'Skull', 'Wither', 'Hollow', 'Grave', 'Pale', 'Dread', 'Crypt'], post: ['jaw', 'rest', 'watch', 'gate', 'mourn', 'fall', 'spire', 'crown', 'deep', 'howl', 'rot', 'end'], join: '' },
  candy: { pre: ['Sugar', 'Fizz', 'Gum', 'Taffy', 'Sherbet', 'Toffee', 'Jelly', 'Cocoa', 'Lolly', 'Sprinkle', 'Honey', 'Mint'], post: ['drop', 'swirl', 'top', 'pop', 'twist', 'bun', 'burst', 'puff', 'fudge', 'crisp', 'dip', 'glaze'], join: '' },
  desert: { pre: ['Salt', 'Red', 'Sun', 'Dust', 'Copper', 'Scorch', 'Mesa', 'Sand', 'Rust', 'Ochre', 'Dry', 'Burnt'], post: ['glass', 'spur', 'gate', 'fang', 'rock', 'bow', 'horn', 'mark', 'reach', 'claw', 'span', 'crest'], join: '' },
  // T2 (B07): savanna names ("Lionkop Baobab", "Dustveld Cathedral")
  savanna: { pre: ['Lion', 'Red', 'Sun', 'Dust', 'Gold', 'Thorn', 'Ember', 'Amber', 'Long', 'Grass', 'Copper', 'Kudu'], post: ['kop', 'veld', 'pan', 'ridge', 'crest', 'gate', 'reach', 'well', 'hollow', 'spur', 'mark', 'drift'], join: '' },
  // T2 (B12): mushroom names ("Glimmercap Ring", "Mosswhisper Hollow")
  mushrooms: { pre: ['Glimmer', 'Moss', 'Spore', 'Velvet', 'Dew', 'Puff', 'Toad', 'Gill', 'Hush', 'Fern', 'Lantern', 'Mellow'], post: ['cap', 'whisper', 'dell', 'shade', 'gill', 'bell', 'moor', 'glen', 'bloom', 'stool', 'drift', 'nook'], join: '' },
  // B13: crystal names ("Glimmersong Ring", "Quartzlight Prism")
  crystals: { pre: ['Prism', 'Quartz', 'Glimmer', 'Opal', 'Shard', 'Facet', 'Halo', 'Glass', 'Spark', 'Lumen', 'Echo', 'Crystal'], post: ['song', 'light', 'spire', 'glow', 'peak', 'gate', 'heart', 'crown', 'chime', 'veil', 'mere', 'fall'], join: '' },
  arctic: { pre: ['Frost', 'Rime', 'Snow', 'Ice', 'White', 'Glacier', 'Polar', 'Hail', 'Winter', 'Silver', 'Pale', 'Cold'], post: ['watch', 'spire', 'horn', 'reach', 'crown', 'gate', 'peak', 'call', 'fall', 'mark', 'hold', 'light'], join: '' },
};

/** Seeded 64-entry permutation (one per seed). */
let permSeed = NaN;
const PERM = new Uint8Array(64);
function perm(seed: number): Uint8Array {
  if (seed === permSeed) return PERM;
  permSeed = seed;
  for (let k = 0; k < 64; k++) PERM[k] = k;
  for (let k = 63; k > 0; k--) {
    const r = Math.floor(hash2(seed, k, 7, 4611) * (k + 1));
    const t = PERM[k];
    PERM[k] = PERM[r];
    PERM[r] = t;
  }
  return PERM;
}

/**
 * The site's name ("Old Kestrel Mast", "Saltglass Needle"): words from the biome's (else the ring's) lists through
 * a seeded bijection of (i mod 8, j mod 8), so two cells within 8 cells (24 km) of each other never share both words:
 * no collisions within 20 km in one biome. Pure and cheap (no terrain).
 */
export function landmarkName(i: number, j: number, ring: number, biomeKey: string, biome: number, noun: string, seed: number): string {
  const set = BIOME_NAMES[biomeKey] ?? RING_NAMES[Math.max(0, Math.min(4, ring))];
  const n = perm(seed)[((i & 7) << 3) | (j & 7)];
  const P = set.pre.length;
  const Q = set.post.length;
  const oP = Math.floor(hash2(seed, biome, ring, 4612) * P);
  const oQ = Math.floor(hash2(seed, biome, ring, 4613) * Q);
  const pre = set.pre[((n & 7) + oP) % P];
  const post = set.post[((n >> 3) + oQ) % Q];
  return `${pre}${set.join}${post} ${noun}`;
}

/** Model heights (m at scale 1) of each type (worker-safe: data only). */
export function typeHeight(t: LandmarkType): number {
  return LANDMARK_MODELS[t.model]?.height ?? 150;
}
