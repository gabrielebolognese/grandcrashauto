/**
 * S05 · Town styles (PURE data, worker-safe). A biome names its style with the W03 field `BiomeDef.townStyle`; biomes
 * without one fall back to `BIOME_STYLE` (then `pastel`). Each style = palette, roof kind, floors, facade styles (the
 * world facade shader's ids: 0 deco · 1 glass · 2 house · 3 hotel · 4 solid · 5 awning · 6 neon · 7 garage ·
 * 8 container · 9 shop · 10 apartment), street lamp kind, sign words and the name suffixes (19 each: see names in gen.ts).
 */

export type RoofKind = 'gable' | 'flat' | 'steep' | 'dome' | 'cube' | 'frosting';
export type LampKind = 'classic' | 'lantern' | 'lollipop' | 'neon' | 'block' | 'post';

export interface TownStyle {
  id: string;
  name: string;
  /** House walls, shop fronts, sign / trim accents, roofs (hex). */
  walls: number[];
  shops: number[];
  accents: number[];
  roofs: number[];
  /** House roof kind; shops use `shopRoof`. */
  roof: RoofKind;
  shopRoof: RoofKind;
  /** Floors of houses / shops (inclusive range). */
  floors: [number, number];
  shopFloors: [number, number];
  floorH: number;
  /** Facade styles of houses and shop fronts. */
  houseFacade: number;
  shopFacade: number;
  /** Lit-window fraction at night (neon: every window). */
  lit: number;
  lamp: LampKind;
  /** Lamp glow colour (hex). */
  lampColor: number;
  /** Shop sign words (labels on the storefront signs). */
  signs: string[];
  /** Name suffixes (19, joined to a stem: a leading space = two words). */
  suffixes: string[];
  /** Square paving, sidewalk and lawn tints (hex). */
  paving: number;
  sidewalk: number;
  lawn: number;
  /** Houses stand on piles (swamp villages over water). */
  stilts?: boolean;
  /** Emissive trims on every building (neon towns). */
  glow?: boolean;
  /** Water tower colours: legs, tank, cap, name band; chapel: wall, roof, spire. */
  tower: { leg: number; tank: number; cap: number; band: number; text: string };
  chapel: { wall: number; roof: number; spire: number };
  /** Street trees: trunk + crown colours (crown 0 = no trees). */
  tree: { trunk: number; crown: number };
}

const PASTEL: TownStyle = {
  id: 'pastel',
  name: 'Pastel',
  walls: [0xffb38a, 0x9ee0c8, 0xb8a6e8, 0xffe39a, 0xfff4e0, 0x8fd0ec, 0xff9e8c, 0xf3dcb2],
  shops: [0xfff4e0, 0xffd6b8, 0xd8f2e8, 0xe8e0fa, 0xfff0c0, 0xf6e6d2],
  accents: [0xff7a6b, 0x5cc8d6, 0x4f9a5a, 0xb8a6e8, 0xffb000, 0x2aa3c4],
  roofs: [0xc8664e, 0xb35a4a, 0x6a6f78, 0x8a5a48, 0x5b6f7a],
  roof: 'gable',
  shopRoof: 'flat',
  floors: [1, 2],
  shopFloors: [2, 3],
  floorH: 3.1,
  houseFacade: 2,
  shopFacade: 9,
  lit: 0.55,
  lamp: 'classic',
  lampColor: 0xffc98a,
  signs: ['BAKERY', 'HARDWARE', 'BOOKS', 'FLORIST', 'BARBER', 'CAFE', 'GROCER', 'PHARMACY', 'TOYS', 'BANK', 'POST', 'CINEMA'],
  suffixes: ['ford', 'ton', 'field', 'bury', 'dale', 'wick', 'more', ' Springs', ' Falls', ' Hollow', ' Creek', ' Corners', ' Crossing', 'ville', 'brook', ' Junction', ' Mill', 'haven', 'stead'],
  paving: 0xe6d8c2,
  sidewalk: 0xd9d2c5,
  lawn: 0x7fbf6a,
  tower: { leg: 0xdfe4ea, tank: 0x8fd0ec, cap: 0xff7a6b, band: 0xfff4e0, text: '#2a5d8a' },
  chapel: { wall: 0xfff4e0, roof: 0x6a6f78, spire: 0xff7a6b },
  tree: { trunk: 0x7a5a40, crown: 0x4f9a5a },
};

const ALPINE: TownStyle = {
  id: 'alpine',
  name: 'Alpine',
  walls: [0xf4ead8, 0xe8d4b0, 0xfff8ec, 0xd8c2a0, 0xf0e2c8],
  shops: [0xf4ead8, 0xe0c8a0, 0xfff8ec],
  accents: [0x8a3a2a, 0x2e5a3a, 0x7a4a2a, 0xb03a2e, 0x3a4a6a],
  roofs: [0x4a3a32, 0x5a4636, 0x3e3a38, 0x6a5040],
  roof: 'steep',
  shopRoof: 'steep',
  floors: [2, 3],
  shopFloors: [2, 3],
  floorH: 2.9,
  houseFacade: 2,
  shopFacade: 9,
  lit: 0.6,
  lamp: 'lantern',
  lampColor: 0xffb870,
  signs: ['BAKERY', 'CHEESE', 'SKI HIRE', 'INN', 'CLOCKS', 'BUTCHER', 'POST', 'CAFE', 'GEAR', 'CHALET'],
  suffixes: ['berg', 'wald', 'horn', ' Alp', 'matt', 'egg', 'stein', ' Pass', 'tal', 'bach', 'au', 'feld', ' Ridge', 'fluh', 'boden', ' Peak', 'joch', 'hof', 'kirch'],
  paving: 0xc8c2b8,
  sidewalk: 0xbdb6aa,
  lawn: 0x6aa860,
  tower: { leg: 0x6a5040, tank: 0x8a6a4a, cap: 0x4a3a32, band: 0xf4ead8, text: '#4a3a32' },
  chapel: { wall: 0xfff8ec, roof: 0x4a3a32, spire: 0x3a6a4a },
  tree: { trunk: 0x5a4030, crown: 0x2e5a3a },
};

const ADOBE: TownStyle = {
  id: 'adobe',
  name: 'Adobe',
  walls: [0xd8a878, 0xe0b88a, 0xc8906a, 0xe8c8a0, 0xd0a070, 0xf0d8b8],
  shops: [0xe8c8a0, 0xd8a878, 0xf0d8b8, 0xe0b88a],
  accents: [0x2aa3c4, 0xc8503a, 0x3a8a6a, 0xe8a030, 0x7a4ab0],
  roofs: [0xb8805a, 0xa87050, 0xc89068],
  roof: 'flat',
  shopRoof: 'flat',
  floors: [1, 2],
  shopFloors: [1, 2],
  floorH: 3.2,
  houseFacade: 2,
  shopFacade: 9,
  lit: 0.5,
  lamp: 'post',
  lampColor: 0xffb060,
  signs: ['CANTINA', 'SALOON', 'TRADING POST', 'JAIL', 'GENERAL STORE', 'CURIOS', 'BANK', 'ASSAY', 'TACOS', 'MOTOR'],
  suffixes: [' Mesa', ' Wells', ' Gulch', ' Flats', 'ito', ' Canyon', ' Butte', ' Arroyo', 'ita', ' Springs', ' Rock', ' Junction', ' Pueblo', ' Bluff', ' Sands', ' Hot Springs', ' Ranch', ' Tank', ' Dry Creek'],
  paving: 0xd8b890,
  sidewalk: 0xc8a882,
  lawn: 0xb8a060,
  tower: { leg: 0x8a8a90, tank: 0xd8d8dc, cap: 0xc8503a, band: 0xd8d8dc, text: '#c8503a' },
  chapel: { wall: 0xf0e0c8, roof: 0xb8805a, spire: 0xf0e0c8 },
  tree: { trunk: 0x8a6a4a, crown: 0x6a8a4a },
};

const STILT: TownStyle = {
  id: 'stilt',
  name: 'Stilt',
  walls: [0x8a7a5a, 0x6a7a6a, 0x9a8a6a, 0x5a6a5a, 0xa89878, 0x7a8a7a],
  shops: [0x9a8a6a, 0x7a8a7a, 0xa89878],
  accents: [0xd8b040, 0xc8503a, 0x40a0a0, 0xe0e0d0],
  roofs: [0x6a6a6a, 0x7a5a48, 0x5a6a6a, 0x8a8a88],
  roof: 'gable',
  shopRoof: 'gable',
  floors: [1, 2],
  shopFloors: [1, 2],
  floorH: 3.0,
  houseFacade: 2,
  shopFacade: 9,
  lit: 0.45,
  lamp: 'lantern',
  lampColor: 0xffc070,
  signs: ['BAIT', 'GUMBO', 'BOATS', 'GATOR TOURS', 'FERRY', 'ICE', 'TACKLE', 'CRAWFISH', 'GENERAL'],
  suffixes: [' Bayou', ' Landing', ' Hollow', ' Marsh', ' Pier', ' Point', ' Reeds', ' Bog', ' Ferry', ' Stilts', ' Wharf', ' Fen', ' Slough', ' Inlet', ' Moorings', ' Pond', ' Creek', ' Docks', ' Shallows'],
  paving: 0x9a8a70,
  sidewalk: 0x8a7a62,
  lawn: 0x5a7a40,
  stilts: true,
  tower: { leg: 0x5a4a3a, tank: 0x7a8a7a, cap: 0x5a4a3a, band: 0xd8d0b0, text: '#3a4a3a' },
  chapel: { wall: 0xe0dcd0, roof: 0x5a6a6a, spire: 0xe0dcd0 },
  tree: { trunk: 0x5a4a30, crown: 0x4a6a3a },
};

const CANDY: TownStyle = {
  id: 'candy',
  name: 'Candy',
  walls: [0xff9ecb, 0xa8f0d8, 0xfff08a, 0xc8b0ff, 0xffc0a0, 0x9ad8ff, 0xffd0ec],
  shops: [0xffe0f0, 0xe0fff4, 0xfff8c8, 0xf0e8ff],
  accents: [0xff4fa0, 0x3ad0a0, 0xffb000, 0x8a5aff, 0xff6a4a],
  roofs: [0xffffff, 0xffe0f0, 0xfff4e0, 0x8a5040],
  roof: 'frosting',
  shopRoof: 'frosting',
  floors: [1, 2],
  shopFloors: [2, 2],
  floorH: 3.0,
  houseFacade: 2,
  shopFacade: 9,
  lit: 0.6,
  lamp: 'lollipop',
  lampColor: 0xffa8d8,
  signs: ['FUDGE', 'TAFFY', 'GUMDROPS', 'COCOA', 'SPRINKLES', 'SWEETS', 'CUPCAKES', 'LOLLIES', 'BONBONS'],
  suffixes: [' Sugarloaf', 'drop', ' Fudge', ' Gumdrop', ' Taffy', ' Sprinkles', 'mallow', ' Caramel', ' Cocoa', ' Frosting', ' Lolly', ' Toffee', ' Nougat', ' Praline', ' Truffle', ' Meringue', ' Brittle', ' Licorice', ' Sherbet'],
  paving: 0xffe8f4,
  sidewalk: 0xfff0d8,
  lawn: 0x9ae8a8,
  tower: { leg: 0xffffff, tank: 0xff9ecb, cap: 0xffffff, band: 0xfff4e0, text: '#ff4fa0' },
  chapel: { wall: 0xfff4e0, roof: 0xff9ecb, spire: 0xffffff },
  tree: { trunk: 0xffffff, crown: 0xff7ac0 },
};

const NEON: TownStyle = {
  id: 'neon',
  name: 'Neon',
  walls: [0x1a1a2e, 0x22223a, 0x16213e, 0x2a1a3a, 0x1e2a3a],
  shops: [0x1a1a2e, 0x2a1a3a, 0x16213e],
  accents: [0xff2fa0, 0x2ff0ff, 0xb04fff, 0xffe02f, 0x2fff8a, 0xff6a2f],
  roofs: [0x14141e, 0x1a1a28],
  roof: 'flat',
  shopRoof: 'flat',
  floors: [2, 3],
  shopFloors: [2, 4],
  floorH: 3.2,
  houseFacade: 10,
  shopFacade: 9,
  lit: 1,
  lamp: 'neon',
  lampColor: 0xff6ad8,
  signs: ['ARCADE', 'NOODLES', 'KARAOKE', 'DINER', 'VOLT', 'SYNTH', 'TATTOO', 'HOTEL', 'BAR', 'PIXEL', 'RAMEN', 'DISCO'],
  suffixes: [' City', ' Grid', ' Strip', ' Volt', ' Arcade', '-9', ' Neon', ' Boulevard', ' Glow', ' Pulse', ' Prism', ' Flux', ' Circuit', ' Static', ' Hertz', ' Laser', ' Beam', ' Spark', ' Wave'],
  paving: 0x2a2a3a,
  sidewalk: 0x24243a,
  lawn: 0x1a3a3a,
  glow: true,
  tower: { leg: 0x2a2a3a, tank: 0x1a1a2e, cap: 0xff2fa0, band: 0x2ff0ff, text: '#ff2fa0' },
  chapel: { wall: 0x22223a, roof: 0x14141e, spire: 0x2ff0ff },
  tree: { trunk: 0x2a2a3a, crown: 0xb04fff },
};

const VOXEL: TownStyle = {
  id: 'voxel',
  name: 'Voxel',
  walls: [0xc8a070, 0x9a9a9a, 0xd8d0b0, 0x8a6a4a, 0xb0b8c0, 0xe0c890],
  shops: [0xd8d0b0, 0xb0b8c0, 0xe0c890],
  accents: [0x3a8a3a, 0xc83a3a, 0x3a5ac8, 0xe0c030],
  roofs: [0x6a4a2a, 0x5a8a3a, 0x7a7a7a, 0xa05030],
  roof: 'cube',
  shopRoof: 'cube',
  floors: [1, 2],
  shopFloors: [2, 3],
  floorH: 4,
  houseFacade: 2,
  shopFacade: 9,
  lit: 0.5,
  lamp: 'block',
  lampColor: 0xffd890,
  signs: ['BLOCKS', 'TOOLS', 'GEMS', 'BREAD', 'WOOL', 'LAMPS', 'STONE', 'SEEDS'],
  suffixes: [' Blocks', ' Cubes', ' Stack', ' Pixel', ' Bricks', ' Grid', ' Square', ' Tiles', ' Corner', ' Quad', ' Cube Hill', ' Voxels', ' Pillar', ' Steps', ' Terrace', ' Slab', ' Column', ' Crate', ' Box'],
  paving: 0x9a9a9a,
  sidewalk: 0x8a8a8a,
  lawn: 0x5aa04a,
  tower: { leg: 0x8a6a4a, tank: 0x9a9a9a, cap: 0x6a4a2a, band: 0xd8d0b0, text: '#3a3a3a' },
  chapel: { wall: 0xd8d0b0, roof: 0x6a4a2a, spire: 0x9a9a9a },
  tree: { trunk: 0x6a4a2a, crown: 0x3a8a3a },
};

export const TOWN_STYLES: Record<string, TownStyle> = {
  pastel: PASTEL,
  alpine: ALPINE,
  adobe: ADOBE,
  stilt: STILT,
  candy: CANDY,
  neon: NEON,
  voxel: VOXEL,
};

export const STYLE_IDS = Object.keys(TOWN_STYLES);

/** Biome key → style for biomes that don't set `townStyle` (W03). */
const BIOME_STYLE: Record<string, string> = {
  lakecity: 'pastel', farmland: 'pastel', forest: 'pastel', savanna: 'adobe', jungle: 'stilt', isles: 'pastel',
  alpine: 'alpine', arctic: 'alpine', storm: 'alpine', titans: 'alpine', table: 'alpine',
  desert: 'adobe', saltflats: 'adobe', volcanic: 'adobe', bones: 'adobe', upsidedown: 'adobe',
  swamp: 'stilt', mushrooms: 'candy', candy: 'candy', violet: 'candy', crystals: 'neon',
  neon: 'neon', neontitan: 'neon', neoncity: 'neon', mega: 'neon', clockwork: 'voxel', voxel: 'voxel',
};

/** Aliases a biome def may use in `townStyle` (B02 says 'village'). */
const ALIASES: Record<string, string> = { village: 'pastel', chalet: 'alpine', desert: 'adobe', swamp: 'stilt', blocky: 'voxel' };

/** The style of a biome (its W03 `townStyle` when it names a known style, else the table, else pastel). */
export function styleForBiome(key: string, townStyle?: string): TownStyle {
  if (townStyle) {
    const id = TOWN_STYLES[townStyle] ? townStyle : ALIASES[townStyle];
    if (id && TOWN_STYLES[id]) return TOWN_STYLES[id];
  }
  return TOWN_STYLES[BIOME_STYLE[key] ?? 'pastel'] ?? PASTEL;
}

export function townStyle(id: string): TownStyle {
  return TOWN_STYLES[id] ?? PASTEL;
}

/** Name stems (57: × 19 suffixes = 1083 = 3 · 19² lattice slots, see gen.ts names). */
export const STEMS = [
  'Ash', 'Barrow', 'Bel', 'Birch', 'Bram', 'Bright', 'Cedar', 'Clay', 'Cobble', 'Copper', 'Corn', 'Crane', 'Crow',
  'Dale', 'Deer', 'Dove', 'Elm', 'Fair', 'Fern', 'Flint', 'Fox', 'Glen', 'Gold', 'Hart', 'Hazel', 'Heron', 'Holly',
  'Iron', 'Ivy', 'Juniper', 'Kings', 'Lark', 'Linden', 'Maple', 'Marsh', 'Mill', 'Moss', 'Oak', 'Orchard', 'Owl',
  'Pine', 'Quail', 'Raven', 'Red', 'Rose', 'Rush', 'Sage', 'Salt', 'Silver', 'Stone', 'Sun', 'Thorn', 'Wheat',
  'Willow', 'Wren', 'Yarrow', 'Amber',
];
