import type { SurfaceMaterial } from '../../core/Physics';
import { BIOMES } from '../../terrain/biomes/registry';
import { NEON } from '../../terrain/neon/kit';

/**
 * R02 · Biome road styles: PURE data (no three.js, no DOM; worker-safe). A style says how a road looks in the land it
 * crosses: pavement colours, markings, shoulder, barrier / bridge / lamp kinds, the tyre surface and a glow amount.
 * route.ts tags every edge with the style id of the dominant biome at its midpoint (`EdgeRoute.style`, through
 * terrainSample's `roadStyleAt`: W03 `BiomeDef.road.id`, else the biome key) and the styles at both ends (`styleA` /
 * `styleB`: the 200 m blend at biome borders); the chunk builder renders it.
 * A biome def may override fields of the preset it names (B23: `{ id: 'neon', surface: 0x0a0a12, edges: 'district',
 * pulseSpeed: 60 }`: a numeric `surface` is the pavement colour). Unknown ids / values fall back to asphalt (never a crash).
 *
 * Presets: `asphalt` (default), `neon` (B23 / B26 / B27: black glass, light trails), `ice` (B08 arctic: translucent blue
 * ice, snow poles, snowbanks, tyres on snow), `crystal` (B13: faceted pink / cyan glass, glowing seams, crystal-arch
 * bridges that shatter), `candy` (B18: red / white diagonal stripes, candy-cane rails, lollipop lamps), `bone` (B17:
 * ivory, rib barriers, bone-arch bridges), `chain` (B15 isles: plank decks, chain rails, swaying chain bridges),
 * `timber` (B16 titans: dark asphalt, log rails, wooden trestle bridges), `voxel` (B22: smooth grey-blue slabs in a
 * faint 4 m checker, white lane dashes drawn as square pixels, stacked cream cube posts).
 * `look` picks how the pavement is drawn: 'paint' = flat vertex colours in the road material, everything else = a
 * pattern of the styled road material (neonMaterial.ts, variant = LOOK_VARIANT).
 */

export type RoadMarkings = 'lines' | 'candy' | 'neon' | 'none';
export type RoadShoulder = 'gravel' | 'grass' | 'snowbank' | 'glow' | 'none';
export type RoadBarrier = 'guardrail' | 'posts' | 'snowPoles' | 'flags' | 'crystal' | 'candyCane' | 'neonTube' | 'rib' | 'chainRail' | 'cubes' | 'none';
export type RoadBridge = 'girder' | 'plank' | 'crystalArch' | 'boneArch' | 'chain' | 'ice' | 'suspension';
export type RoadLamps = 'street' | 'lollipop' | 'crystalGlow' | 'neonPost' | 'mushroom' | 'none';
/** How the pavement is drawn: flat paint (road material) or a pattern variant of the styled road material. */
export type RoadLook = 'paint' | 'neon' | 'candy' | 'ice' | 'crystal' | 'plank';

export interface RoadLine {
  /** sRGB 0xRRGGBB */
  colour: number;
  dashed: boolean;
}

export interface RoadStyle {
  id: string;
  name: string;
  icon: string;
  /** Pavement colours (sRGB): lanes, shoulders. */
  pavement: [number, number];
  /** Per-face brightness jitter (0 = none, 0.04 = worn asphalt). */
  jitter: number;
  edgeLine: RoadLine | null;
  centreLine: RoadLine | null;
  markings: RoadMarkings;
  shoulder: RoadShoulder;
  barrier: RoadBarrier;
  bridge: RoadBridge;
  lamps: RoadLamps;
  /** What the tyres feel (physics tag of the road collider + `world.surfaceAt` on the road). */
  surface: SurfaceMaterial;
  /** 0..1 glow of the markings (0 = paint). */
  emissive: number;
  /** Verge strip + embankment skirt colours (sRGB). */
  verge: number;
  skirt: number;
  /** Barriers, parapets, poles, piers (sRGB; dark styles darken their structures). */
  structure: number;
  /** neon: where the edge colour comes from ('district' = B23 colour districts, a number = one fixed colour). */
  edges: 'district' | number;
  /** neon: light pulses running with the traffic (m/s along the lanes) and their spacing (m). */
  pulseSpeed: number;
  pulseSpacing: number;
  /** R02: pavement look (material variant). */
  look: RoadLook;
  /** R02: second colour of the pattern (candy white, crystal cyan, ice deep blue, plank gaps), sRGB. */
  accent: number;
  /** R02: lamp heads / glowing parts (sRGB). */
  glow: number;
  /** R02: lanes per direction override (data only: the lattice's lane counts stay, see lane notes). */
  lanes?: number;
  /** R02: visual corrugation (m) of the painted pavement (dirt / washboard); physics stays smooth. */
  corrugation?: number;
  /** R02 (B22): how dashed lines are drawn: 'pixels' = rows of square pixels (+ a faint slab checker), else paint. */
  dash?: 'paint' | 'pixels';
}

const ASPHALT: RoadStyle = {
  id: 'asphalt',
  name: 'Asphalt',
  icon: '🛣️',
  pavement: [0x4a4d57, 0x5b5d66],
  jitter: 0.04,
  edgeLine: { colour: 0xf1efe6, dashed: false },
  centreLine: { colour: 0xead07a, dashed: true },
  markings: 'lines',
  shoulder: 'gravel',
  barrier: 'guardrail',
  bridge: 'girder',
  lamps: 'street',
  surface: 'asphalt',
  emissive: 0,
  verge: 0xa29a86,
  skirt: 0x8d8b6a,
  structure: 0xc3cad1,
  edges: 0xf1efe6,
  pulseSpeed: 0,
  pulseSpacing: 0,
  look: 'paint',
  accent: 0xffffff,
  glow: 0xfff1dc,
};

const NEON_STYLE: RoadStyle = {
  ...ASPHALT,
  id: 'neon',
  name: 'Neon light-trail road',
  icon: '🌃',
  pavement: [0x0a0a12, 0x0d0c18],
  jitter: 0,
  edgeLine: { colour: NEON.cyan, dashed: false },
  centreLine: { colour: NEON.pink, dashed: true },
  markings: 'neon',
  shoulder: 'glow',
  barrier: 'neonTube',
  lamps: 'neonPost',
  emissive: 1,
  verge: NEON.gridDark,
  skirt: 0x0c0a18,
  structure: 0x16122a,
  edges: 'district',
  pulseSpeed: 40,
  pulseSpacing: 90,
  look: 'neon',
  accent: NEON.pink,
  glow: NEON.cyan,
};

const ICE: RoadStyle = {
  ...ASPHALT,
  id: 'ice',
  name: 'Ice road',
  icon: '🧊',
  pavement: [0xa6dcf2, 0x7fc0e2],
  jitter: 0.06,
  edgeLine: null,
  centreLine: null,
  markings: 'none',
  shoulder: 'snowbank',
  barrier: 'snowPoles',
  bridge: 'ice',
  lamps: 'street',
  surface: 'snow',
  emissive: 0.15,
  verge: 0xf2f8fc,
  skirt: 0xe2edf5,
  structure: 0xcfe9f6,
  edges: 0xff6a1a,
  look: 'ice',
  accent: 0x2b6f9c,
  glow: 0xd8f2ff,
};

const CRYSTAL: RoadStyle = {
  ...ASPHALT,
  id: 'crystal',
  name: 'Crystal road',
  icon: '💎',
  pavement: [0xf59fd4, 0x7ce6f4],
  jitter: 0,
  edgeLine: { colour: 0xffffff, dashed: false },
  centreLine: { colour: 0xfff0ff, dashed: true },
  markings: 'lines',
  shoulder: 'glow',
  barrier: 'crystal',
  bridge: 'crystalArch',
  lamps: 'crystalGlow',
  surface: 'glass',
  emissive: 0.6,
  verge: 0xd9c6e6,
  skirt: 0xb9a6d0,
  structure: 0xe8c8f0,
  edges: 0xffffff,
  look: 'crystal',
  accent: 0x6fe2f5,
  glow: 0xffb8ec,
};

const CANDY: RoadStyle = {
  ...ASPHALT,
  id: 'candy',
  name: 'Candy-stripe road',
  icon: '🍭',
  pavement: [0xff2f55, 0xfff4ee],
  jitter: 0,
  edgeLine: { colour: 0xfff8f2, dashed: false },
  centreLine: null,
  markings: 'candy',
  shoulder: 'grass',
  barrier: 'candyCane',
  bridge: 'girder',
  lamps: 'lollipop',
  surface: 'asphalt',
  emissive: 0.2,
  verge: 0xffc8de,
  skirt: 0xf6a4c6,
  structure: 0xfff4ee,
  edges: 0xfff8f2,
  look: 'candy',
  accent: 0xfff4ee,
  glow: 0xff8ac4,
};

const BONE: RoadStyle = {
  ...ASPHALT,
  id: 'bone',
  name: 'Bone road',
  icon: '🦴',
  pavement: [0xe4d8bc, 0xcdbf9e],
  jitter: 0.05,
  edgeLine: { colour: 0x6b5440, dashed: false },
  centreLine: { colour: 0x6b5440, dashed: true },
  markings: 'lines',
  shoulder: 'gravel',
  barrier: 'rib',
  bridge: 'boneArch',
  lamps: 'street',
  surface: 'concrete',
  emissive: 0,
  verge: 0xbcae8c,
  skirt: 0xa4977a,
  structure: 0xeee3c8,
  edges: 0x6b5440,
  look: 'paint',
  accent: 0x8a7a5e,
  glow: 0xffd9a0,
};

const CHAIN: RoadStyle = {
  ...ASPHALT,
  id: 'chain',
  name: 'Plank & chain road',
  icon: '⛓️',
  pavement: [0x9c6c43, 0x7c5434],
  jitter: 0.05,
  edgeLine: null,
  centreLine: null,
  markings: 'none',
  shoulder: 'grass',
  barrier: 'chainRail',
  bridge: 'chain',
  lamps: 'none',
  surface: 'wood',
  emissive: 0,
  verge: 0x7faa5c,
  skirt: 0x6f8f52,
  structure: 0x4a4f58,
  edges: 0xffffff,
  look: 'plank',
  accent: 0x3e2a1a,
  glow: 0xffc070,
};

const TIMBER: RoadStyle = {
  ...ASPHALT,
  id: 'timber',
  name: 'Timber road',
  icon: '🪵',
  pavement: [0x3e3e40, 0x4a4644],
  jitter: 0.04,
  edgeLine: { colour: 0xe8dcc2, dashed: false },
  centreLine: { colour: 0xe8c070, dashed: true },
  markings: 'lines',
  shoulder: 'grass',
  barrier: 'guardrail',
  bridge: 'plank',
  lamps: 'mushroom',
  surface: 'asphalt',
  emissive: 0,
  verge: 0x6a4a32,
  skirt: 0x5a6a3a,
  structure: 0x8a5e3a,
  edges: 0xe8dcc2,
  look: 'paint',
  accent: 0x3a2616,
  glow: 0xffd27a,
};

const VOXEL: RoadStyle = {
  ...ASPHALT,
  id: 'voxel',
  name: 'Pixel slab road',
  icon: '🟦',
  pavement: [0x8a94a8, 0x97a0b2],
  jitter: 0,
  edgeLine: { colour: 0xffffff, dashed: false },
  centreLine: { colour: 0xffffff, dashed: true },
  markings: 'lines',
  shoulder: 'grass',
  barrier: 'cubes',
  bridge: 'girder',
  lamps: 'street',
  surface: 'concrete',
  emissive: 0,
  verge: 0x7ed46a,
  skirt: 0xc89a6a,
  structure: 0xfff4e0,
  edges: 0xffffff,
  look: 'paint',
  accent: 0xff5a4a,
  glow: 0xfff1dc,
  dash: 'pixels',
};

/** Styled road vertex code (`aNeon.w`): kind + S_MINOR (country / spur) + S_FORK (junction zone: no lines) + 16 × variant. */
export const NEON_KIND_PAVE = 0;
export const NEON_KIND_TUBE = 1;
export const NEON_KIND_LAMP = 2;
/** R02: a solid part of a styled road (arch blocks, shards, canes, chains): the variant's surface look. */
export const NEON_KIND_SOLID = 3;
export const NEON_MINOR = 4;
export const NEON_FORK = 8;
export const NEON_VARIANT = 16;
/** Pattern variant of a look in the styled road material (−1 = painted in the road material). */
export const LOOK_VARIANT: Readonly<Record<RoadLook, number>> = { neon: 0, candy: 1, ice: 2, crystal: 3, plank: 4, paint: -1 };
export const VARIANT_COUNT = 5;

/** R02 chain bridges: tower / chain height above the deck at the supports and the chains' lowest point mid-bay (m). */
export const CHAIN_BRIDGE = { h: 11, low: 1.6 } as const;
/** Chain height above the deck at fraction u (0..1) of a bay. */
export function chainHeightAt(u: number): number {
  const k = 2 * u - 1;
  return CHAIN_BRIDGE.low + (CHAIN_BRIDGE.h - CHAIN_BRIDGE.low) * k * k;
}

/** Shipped presets by id. */
export const ROAD_STYLE_PRESETS: Readonly<Record<string, RoadStyle>> = {
  asphalt: ASPHALT, neon: NEON_STYLE, ice: ICE, crystal: CRYSTAL, candy: CANDY, bone: BONE, chain: CHAIN, timber: TIMBER, voxel: VOXEL,
};

/** Biome keys / authored ids without a preset of their own that still take one. */
const ALIAS: Readonly<Record<string, string>> = {
  neontitan: 'neon', neoncity: 'neon',
  arctic: 'ice', crystals: 'crystal', bones: 'bone', isles: 'chain', titans: 'timber',
};

const MARKINGS = new Set<string>(['lines', 'candy', 'neon', 'none']);
const SHOULDERS = new Set<string>(['gravel', 'grass', 'snowbank', 'glow', 'none']);
const BARRIERS = new Set<string>(['guardrail', 'posts', 'snowPoles', 'flags', 'crystal', 'candyCane', 'neonTube', 'rib', 'chainRail', 'cubes', 'none']);
const BRIDGES = new Set<string>(['girder', 'plank', 'crystalArch', 'boneArch', 'chain', 'ice', 'suspension']);
const LAMPS = new Set<string>(['street', 'lollipop', 'crystalGlow', 'neonPost', 'mushroom', 'none']);
const SURFACES = new Set<string>(['concrete', 'asphalt', 'metal', 'plastic', 'glass', 'wood', 'foliage', 'sand', 'grass', 'rock', 'snow', 'dirt', 'gravel']);
/** Authored words that mean one of ours. */
const WORDS: Readonly<Record<string, string>> = { timber: 'plank', wood: 'guardrail', wooden: 'plank', log: 'guardrail', cube: 'cubes', blocks: 'cubes' };

const memo = new Map<string, RoadStyle>();

/** The biome-authored style reference (W03 `BiomeDef.road`) that names this id, if any. */
function biomeRef(id: string): Record<string, unknown> | null {
  for (const def of BIOMES) {
    const ref = def?.road as Record<string, unknown> | undefined;
    if (ref && ref.id === id) return ref;
  }
  return null;
}

const isHex = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 0xffffff;
const isPos = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
/** A string field of a known set (authored synonyms mapped), else null. */
function pick<T extends string>(v: unknown, set: Set<string>): T | null {
  if (typeof v !== 'string') return null;
  if (set.has(v)) return v as T;
  const w = WORDS[v];
  return w && set.has(w) ? (w as T) : null;
}

/** Lift each sRGB channel of a hex colour by `k` (0..1 of the way to white). */
function lift(hex: number, k: number): number {
  const ch = (s: number) => Math.round(((hex >> s) & 255) + (255 - ((hex >> s) & 255)) * k);
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

/** sRGB hex lerp (a → b by t). */
export function mixHex(a: number, b: number, t: number): number {
  const ch = (s: number) => Math.round(((a >> s) & 255) + (((b >> s) & 255) - ((a >> s) & 255)) * t);
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

/** The resolved style of a style id ('' / unknown = asphalt). Memoized: treat the result as read-only. */
export function roadStyle(id: string | undefined | null): RoadStyle {
  const key = id || '';
  let s = memo.get(key);
  if (s) return s;
  const base = ROAD_STYLE_PRESETS[key] ?? ROAD_STYLE_PRESETS[ALIAS[key] ?? ''] ?? ASPHALT;
  s = { ...base, pavement: [base.pavement[0], base.pavement[1]] };
  try {
    const ref = key ? biomeRef(key) : null;
    if (ref) applyRef(s, ref);
  } catch {
    /* registry unavailable: the preset as is */
  }
  memo.set(key, s);
  return s;
}

/** W03 refs override the preset they name: every field is optional, unknown values are ignored. */
function applyRef(s: RoadStyle, ref: Record<string, unknown>): void {
  // a numeric `surface` is the pavement colour (B23), a string one the tyre surface; B16 says `asphalt`
  if (isHex(ref.surface)) s.pavement = [ref.surface, lift(ref.surface, 0.03)];
  else {
    const sf = pick<SurfaceMaterial>(ref.surface, SURFACES);
    if (sf) s.surface = sf;
  }
  if (isHex(ref.asphalt)) s.pavement = [ref.asphalt, lift(ref.asphalt, 0.05)];
  if (Array.isArray(ref.pavement) && isHex(ref.pavement[0])) s.pavement = [ref.pavement[0], isHex(ref.pavement[1]) ? ref.pavement[1] : ref.pavement[0]];
  const tyre = pick<SurfaceMaterial>(ref.tyres, SURFACES);
  if (tyre) s.surface = tyre;
  if (s.look === 'neon') {
    if (ref.edges === 'district' || isHex(ref.edges)) s.edges = ref.edges;
  } else if (isHex(ref.edges) && s.edgeLine) s.edgeLine = { colour: ref.edges, dashed: false };
  if (isHex(ref.line)) {
    s.edgeLine = { colour: ref.line, dashed: false };
    s.centreLine = { colour: ref.line, dashed: true };
  }
  if (ref.centre === 'yellow') s.centreLine = { colour: 0xead07a, dashed: true };
  else if (ref.centre === 'white') s.centreLine = { colour: 0xf1efe6, dashed: true };
  else if (isHex(ref.centre)) s.centreLine = { colour: ref.centre, dashed: true };
  // B22: `dash` = the dashed lines' colour, `dashStyle: 'pixels'` = square pixel dashes
  if (isHex(ref.dash)) s.centreLine = { colour: ref.dash, dashed: true };
  if (ref.dashStyle === 'pixels' || ref.dashStyle === 'paint') s.dash = ref.dashStyle;
  if (isHex(ref.shoulder)) s.verge = ref.shoulder;
  else {
    const sh = pick<RoadShoulder>(ref.shoulder, SHOULDERS);
    if (sh) s.shoulder = sh;
  }
  const mk = pick<RoadMarkings>(ref.markings, MARKINGS);
  if (mk && (mk === 'neon') === (s.look === 'neon')) s.markings = mk;
  const br = pick<RoadBarrier>(ref.barrier ?? ref.rails, BARRIERS);
  if (br) s.barrier = br;
  // B22 `posts: 'cube'` (other posts words keep the preset's barrier); `postColor` = barrier / structure colour
  if (!br && (ref.posts === 'cube' || ref.posts === 'cubes')) s.barrier = 'cubes';
  if (isHex(ref.postColor)) s.structure = ref.postColor;
  const bg = pick<RoadBridge>(ref.bridge ?? ref.bridges, BRIDGES);
  if (bg) s.bridge = bg;
  const lp = pick<RoadLamps>(ref.lamps ?? ref.lights, LAMPS);
  if (lp) s.lamps = lp;
  if (isHex(ref.lightColor)) s.glow = ref.lightColor;
  if (isHex(ref.structure)) s.structure = ref.structure;
  if (isHex(ref.verge)) s.verge = ref.verge;
  if (isHex(ref.skirt)) s.skirt = ref.skirt;
  if (isHex(ref.accent)) s.accent = ref.accent;
  if (isPos(ref.pulseSpeed)) s.pulseSpeed = ref.pulseSpeed;
  if (isPos(ref.pulseSpacing)) s.pulseSpacing = ref.pulseSpacing;
  if (isPos(ref.lanes)) s.lanes = Math.max(1, Math.min(6, Math.round(ref.lanes)));
  if (isPos(ref.corrugation)) s.corrugation = Math.min(0.3, ref.corrugation);
  if (typeof ref.jitter === 'number' && Number.isFinite(ref.jitter)) s.jitter = Math.max(0, Math.min(0.2, ref.jitter));
  if (typeof ref.emissive === 'number' && Number.isFinite(ref.emissive)) s.emissive = Math.max(0, Math.min(1, ref.emissive));
  if (typeof ref.name === 'string' && ref.name) s.name = ref.name;
  if (typeof ref.icon === 'string' && ref.icon) s.icon = ref.icon;
}

/** Is this style id drawn with the neon light-trail look? */
export function isNeonStyle(id: string | undefined | null): boolean {
  return !!id && roadStyle(id).look === 'neon';
}

/** Words the commands accept for a style ('neon', 'synthwave', 'lighttrail', 'candy', 'glass', …) → preset id, else ''. */
export function styleWord(word: string): string {
  const w = String(word ?? '').toLowerCase().trim();
  if (!w) return '';
  if (w in ROAD_STYLE_PRESETS) return w;
  if (w in ALIAS) return ALIAS[w];
  if (w === 'synthwave' || w === 'lighttrail' || w === 'light-trail' || w === 'tron' || w === 'glow') return 'neon';
  if (w === 'default' || w === 'normal' || w === 'road' || w === 'tarmac') return 'asphalt';
  if (w === 'frozen' || w === 'snow' || w === 'arctic') return 'ice';
  if (w === 'glass' || w === 'crystals' || w === 'gem') return 'crystal';
  if (w === 'sweet' || w === 'candycane' || w === 'lollipop' || w === 'sugar') return 'candy';
  if (w === 'bones' || w === 'rib' || w === 'skeleton' || w === 'ivory') return 'bone';
  if (w === 'plank' || w === 'chains' || w === 'isles' || w === 'rope') return 'chain';
  if (w === 'wood' || w === 'wooden' || w === 'titans' || w === 'log') return 'timber';
  if (w === 'pixel' || w === 'pixels' || w === 'voxels' || w === 'cube' || w === 'cubes' || w === 'blocks') return 'voxel';
  return '';
}
