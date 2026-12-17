import type { Noise2 } from '../gen/noise';
import type { BiomeSky } from '../../world/env/skyTypes';

/**
 * W02 + W03 · Biome definitions: the contract every `defs/bNN-<key>.ts` file fills. PURE (no three.js, no DOM):
 * workers and the main thread import the same files, so the world is deterministic from the seed in ABSOLUTE
 * coordinates. A def file is the whole place: height shape, palette, ground style, scatter (trees, rocks…), clusters,
 * giants, structures, road look, sky and fog, weather odds, sound mood, how its things break, explosion style.
 * `defineBiome` (define.ts) fills the rest with today's temperate land, so a metadata-only stub renders exactly like
 * the pre-part-4 world.
 *
 * Determinism rules: every random choice is `hash2(seed, cellX, cellZ, salt)` / `Rng.from(seed, …)` on ABSOLUTE integer
 * lattices; a scatter rule's salt = 2000 + 7·ruleIndex (rule order is part of the def), a cluster's 3000 + 7·index;
 * no Math.random, no Date, no main-thread state. Reserved salts: 0–999 legacy, 1000–1999 W02, 2000–2999 scatter
 * rules, 3000–3999 clusters, 4000+ W04/W05.
 */

/** sRGB colour 0xRRGGBB. */
export type Hex = number;
/** 0 realistic (< 40 km) · 1 dramatic (40–120 km) · 2 uncanny (120–300 km) · 3 fantasy (300–700 km) · 4 absurd (700 km +). */
export type Ring = 0 | 1 | 2 | 3 | 4;

/**
 * How a scatter object breaks (explosions, impacts, any `damage.apply` reaching it). B02 `collapse`: the instance
 * vanishes and a live module that intercepts the model (`terrain.scatterIntercept`) stages the fall (silos split into
 * segments, windmills drop their sails); without one it bursts into debris and dust.
 */
export type BreakMode = 'topple' | 'shatter' | 'pop' | 'squash' | 'burn' | 'melt' | 'collapse' | 'none';

/** Ground shader style (per-vertex `aStyle`, one terrain program for all). Index = the byte in the tile meshes. */
export type GroundStyle = 'standard' | 'mirror' | 'grid' | 'voxel' | 'gloss' | 'lava' | 'ice' | 'crystal' | 'ash' | 'veins' | 'wheat' | 'salt' | 'mycelium';
/** Append only (the index is baked into the tiles). 'wheat' (B02): wind waves rolling across the tall crops. 'salt'
 *  (B05): blinding white crust broken into raised polygons, a faint noon glare. 'mycelium' (B12): matte moss by day,
 *  branching mycelium threads glowing ice-cyan at night with slow pulses running along them. */
export const GROUND_STYLES: readonly GroundStyle[] = ['standard', 'mirror', 'grid', 'voxel', 'gloss', 'lava', 'ice', 'crystal', 'ash', 'veins', 'wheat', 'salt', 'mycelium'];

/**
 * One point of the generator, shared by every def's height / shade / scatter masks (REUSED scratch object: read,
 * never keep). ABSOLUTE coordinates.
 */
export interface GenSample {
  ax: number;
  az: number;
  /** Plain distance from the world centre (0,0) (m). */
  r: number;
  /** Bearing from the world centre (deg, 0 = north = −Z, 90 = east = +X). */
  bearing: number;
  /** Domain-warped coordinates (natural ridgelines, ±480 m). */
  wx: number;
  wz: number;
  /** Continentalness (fbm at 11 km, ≈ −1..1). */
  cont: number;
  /** Long-valley factor: 0 on a valley floor … 1 away from it. */
  valley: number;
  /** Signed inland distance to the nearest sea (m, < 0 offshore). */
  c: number;
  /** 0..1 cliffiness of the nearest coast. */
  cliff: number;
  /** Distance to the nearest river centreline (m, 1e9 = none). */
  river: number;
  /** 0..1 relief scale (0 next to the city / airport flat zones). */
  relief: number;
  seed: number;
  n: Noise2;
  // ── W03 extras (also filled; handy for masks) ──
  /** 0..1 temperate mountain mask (continentalness + distance from the flat zones). */
  mtn: number;
  /** Temperate rolling-hill amplitude (m). */
  hillAmp: number;
  /** Signed distance to the city / airport rectangles (m, < 0 inside). */
  flat: number;
  /** Signed distance to the city rectangle (m). */
  city: number;
  /** Weight of THIS def at the point (1 = pure, < 1 in a border blend). */
  w: number;
  /** B03: normalised radius inside the nearest lake (r / R, < 1 = in it, 9 = none near). Scatter / cluster masks only
   *  (genFromInfo fills it from the sampled TerrainInfo; a def's height() sees 9). */
  lakeR?: number;
}

/** Per-vertex shading inputs (besides the GenSample). */
export interface ShadeIn {
  /** Final ground height (m). */
  h: number;
  /** Normal Y (1 = flat). */
  ny: number;
  /** Grid cell size (m): fine detail (crop rows, hedges) only on small cells. */
  cell: number;
  /** Corridor carve kind (CARVE.*). */
  carve: number;
  /** Lake water level, NaN when none. */
  lake: number;
  /** 0..1 per-vertex random (colour jitter). */
  jit: number;
}

/** A def's shade result: sRGB 0..255 colour, cover code (BIOME.*), surface code (SURF.*), ground style index. */
export interface ShadeOut {
  r: number;
  g: number;
  b: number;
  cover: number;
  surf: number;
  /** GROUND_STYLES index (default: the def's groundStyle). */
  style: number;
}

/** One primitive of a model recipe (local metres, +Y up, base at y = 0). */
export interface ModelPart {
  prim: 'box' | 'cyl' | 'cone' | 'ico' | 'sphere' | 'torus' | 'lathe' | 'blob';
  /** box [w, h, d] · cyl [rTop, rBottom, h] · cone [r, h] · ico/sphere/blob [r] or [rx, ry, rz] · torus [R, tube] ·
   *  lathe [r0, y0, r1, y1, …] profile pairs. */
  size: number[];
  /** Centre of the part (box/sphere/ico/blob/torus) or its base (cyl/cone/lathe). */
  at?: [number, number, number];
  /** Euler XYZ (rad). */
  rot?: [number, number, number];
  color: Hex;
  /** Radial segments / detail (reduced on far LODs). */
  seg?: number;
  /** 0..1 vertex jitter (organic shapes), deterministic. */
  jitter?: number;
  /** 0..1 night glow (the shared `glow` material: emissive = colour × glow × night). */
  glow?: number;
  /**
   * B14 · what colour the part glows in (`glow` material; codes in src/terrain/gen/violet.ts `GLOW`): 0 = its own
   * colour (default), 1 = leaf glow (pink, or cyan on bluish instance tints), 2 cyan, 3 gold, 4 gold pod, 5 pink pod
   * (pods vanish on a "spent" instance: negative tint, `terrain.scatterRetint`), 6 pink. Codes ≥ 1 breathe slowly.
   */
  glowCode?: number;
  /** Dropped on far LODs. */
  minor?: boolean;
}

/** A scatter model: primitives or a named builder (`src/terrain/models/builders/<name>.ts`, imports `../parts`). */
export interface ModelRecipe {
  parts?: ModelPart[];
  builder?: string;
  /** Shared material: foliage (wind sway) · solid (structures, BatchedMesh) · rock · glow · glass · rotor (B02: spins
   *  about its local Z axis through the origin in the vertex shader, like the wind-turbine rotors: windmill sails). */
  mat: 'foliage' | 'solid' | 'rock' | 'glow' | 'glass' | 'rotor';
  /** 3 = near / mid / far LOD buckets (trees); 1 (default) = one bucket. */
  lods?: 1 | 3;
  /** Model height at scale 1 (m): fallen-tree length, lightning targets, break FX size. */
  height: number;
  // ── W03-b · model defaults (a scatter rule using the model overrides them; clusters use them as they are) ──
  /** How it breaks when no rule says (default by material: foliage topple, rock/glass shatter, glow pop, solid squash). */
  breaks?: BreakMode;
  /** Collider near the player when no rule says (default 'none'; solid structures default to 'box'). */
  collider?: ScatterCollider;
  /** Restitution of its collider (0..1, Max combine: cars bounce off it). */
  bounce?: number;
  /** m/s: impacts faster than this also start a fire (D05). */
  ignite?: number;
  /** B02: toughness (1 = a tree; default height / 9 clamped 1..8): impacts need impactSpeed × tough, explosions a
   *  reach ≥ 2.5 × tough. Silos full of grain dust go off easily (1.4). */
  tough?: number;
  /**
   * B03: instance tints colour the LEAVES only (vertices whose linear colour is green-dominant, g > r); bark / wood
   * vertices take just the tint's brightness, capped at 1. Lets a rule paint autumn oranges and reds (`tintsLin`,
   * multipliers > 1) without orange trunks; charred trees still go black. Foliage material only.
   */
  leafTint?: boolean;
  /** B03: draw radius on LOW quality (m; default the rule's radius × biomes.lowRadiusMul). 0 = not drawn on low. */
  lowRadius?: number;
  /**
   * B14: a `glow` model that is a TREE like the foliage ones (with `breaks: 'topple'`): planes clip it by the trunk /
   * crown test, fire chars it and counts it as fuel. Foliage models that topple are trees anyway.
   */
  tree?: boolean;
  /** B14: burnt tint (sRGB hex, × the model colours) when fire / blasts char it (default charcoal 0x211d1a). */
  ash?: Hex;
}

/**
 * W03-b · collider of a scatter thing near the player (static, G.WORLD, tagged staticProp; built within
 * `terrain.scatter.colliders.radius` of the focus):
 *  - 'trunk': an upright cylinder at the base (the recipe's first base cylinder, else 6 % of the height wide, up to
 *    half the height) — trees, posts, stalks;
 *  - 'box': the model's bounds (instance yaw / tilt / scale) — blocks, houses, cubes;
 *  - 'hull': the convex hull of the far-LOD geometry (≤ 48 points) — crystals, boulders, odd shapes.
 * Hard hits (Δv > `scatter.colliders.breakDv` × toughness) break it by its BreakMode (the hitter keeps part of its
 * speed); a `bounce` thing wobbles instead below that.
 */
export type ScatterCollider = 'none' | 'trunk' | 'box' | 'hull';

/** One scatter rule: a model on the fine (26×26 per 128 m chunk) or coarse (8×8) candidate grid. */
export interface ScatterRule {
  /** Model key in the def's `models` (or a legacy one: 'pine' 'round' 'bush' 'rock' 'boulder' 'palm' 'hay'). */
  model: string;
  /** Instances per hectare at mask 1. */
  density: number;
  grid?: 'fine' | 'coarse';
  /** 0..1 placement mask at a candidate (g = the point, h = ground height, ny = normal Y). */
  mask?(g: GenSample, h: number, ny: number): number;
  /** Allowed normal-Y range [min, max] (default [0.74, 1]). */
  slope?: [number, number];
  /** Allowed height range (m). */
  alt?: [number, number];
  /** Uniform scale range. */
  scale: [number, number];
  /** Extra Y scale range (× scale). */
  yScale?: [number, number];
  /** Instance tints (multiplied with the vertex colours; default white). */
  tints?: Hex[];
  /** B03: raw linear tint multipliers (may exceed 1: green leaves × [6.2, 0.69, 0.29] = autumn orange); wins over
   *  `tints`. Pair with a `leafTint` model so the bark keeps its colour. */
  tintsLin?: [number, number, number][];
  /** Sink into the ground (m at scale 1). */
  sink?: number;
  /** Random tilt (rad). */
  tilt?: number;
  /** Clearance from road corridors (m, default 6). */
  clear?: number;
  /** Draw radius (m). */
  radius: number;
  breaks: BreakMode;
  /** W03-b: collider near the player (see ScatterCollider; default the model's, else 'none'). */
  collider?: ScatterCollider;
  /** W03-b: restitution of the collider (0..1, Max combine): cars bounce off, the thing wobbles. */
  bounce?: number;
  shadow?: boolean;
  /** m/s: hits faster than this also seed D05 fire (W03-b: at the base, through `ctx.fire.ignite`). */
  ignite?: number;
  /**
   * B02: companion models placed with every instance (same yaw and scale, offset `at` in the model's space, no tilt):
   * windmill sails on the tower. When the instance breaks they go with it (topple about its base, vanish on
   * collapse / shatter / pop). A companion model must not be used by another rule.
   */
  attach?: { model: string; at: [number, number, number] }[];
  /** B10: floats on the water: where the ground is under the sea level (wetland / sea water at y = 0) the instance
   *  sits on the surface instead of the ground (lily pads, duckweed mats). Pair with an `alt` range below 0. */
  float?: boolean;
}

/**
 * B02 · a def that keeps today's temperate scatter (trees, hedgerows, bushes, rocks, farmsteads, fences, turbines,
 * power lines: the legacy generator) UNDER its own rules, with a farmland of its own. The same numbers shape its
 * ground (`temperateShadeWith`) so fields, hedges, fences and farmsteads agree. Defaults = today's land.
 */
export interface FieldOptions {
  /** Farm-mask weight: 1 = today's patchwork (~55 % of the land), 1.35 ≈ fields wherever it is flat enough. */
  farm: number;
  /** Fields fade out between these heights (m; today 70–170). */
  fieldTop: [number, number];
  /** × the mountain mask in the field weight (1 = today: no fields on mountain land; 0 = fields ignore it). */
  fieldMtn: number;
  /** Share of fields planted as orchards (rows of round fruit trees 7 × 8 m; the field reads as mown grass). */
  orchards: number;
}
export interface FarmlandSpec extends FieldOptions {
  /** Farmstead chance per 128 m chunk (house + barn + yard fence + hay; today 0.17). */
  farmsteads: number;
  /** Silos in a row beside each farmstead's barn: the def's model key, count range [min, max], scale range. */
  silos?: { model: string; count: [number, number]; scale: [number, number] };
  /** Orchard tree tints (× the round tree's colours) and scale range. */
  orchardTints?: Hex[];
  orchardScale?: [number, number];
}

/** A group of models placed together (farmsteads, temples, camps): at most one per 128 m chunk per rule. */
export interface ClusterRule {
  id: string;
  /** Chance per 128 m chunk. */
  chance: number;
  /** Radius (m) that must be clear of roads and fairly flat. */
  footprint: number;
  /** Max height difference across the footprint (m). */
  flatTol: number;
  accept?(g: GenSample, h: number): boolean;
  /** Parts at local offsets (m, rotated by the cluster yaw). */
  parts: { model: string; at: [number, number]; yaw?: number; scale?: number }[];
}

/**
 * W04 giants (titan trees, colossi, bergs, monoliths…): one candidate per `cell` (jitter 0.7, salt 4000 + the global
 * rule index), kept with `chance`, only where the site's biome is the rule's (dominant, or a border slot dithered by
 * its weight), on dry land (or `on: 'sea'`), off highways and ≥ 1.5 km from the city / airport. `model` = a key of
 * `GIANT_MODELS` (src/terrain/giants/models.ts; `registerGiantModel` adds yours). Everything but `model` defaults.
 * Records are ABSOLUTE and deterministic from the seed (src/terrain/giants/gen.ts).
 */
export interface GiantRule {
  model: string;
  /** Separate models for the mid / far bands (default: the model with fewer segments / no minor parts). */
  mid?: string;
  far?: string;
  /** Candidate cell (m, default 3000). */
  cell?: number;
  /** Chance per cell (default 0.5). */
  chance?: number;
  /** Uniform scale range (× the model, default [1, 1]). */
  scale?: [number, number];
  /** Height at scale 1 (m, default the model's). */
  height?: number;
  /** Footprint radius at scale 1 (m, default the model's). */
  radius?: number;
  /** Altitude above the ground (m): floating isles / ceilings. */
  float?: [number, number];
  /** Extra placement test (g = the site, h = ground height, ny = normal Y). */
  accept?(g: GenSample, h: number, ny: number): boolean;
  segments?: number;
  /** Colliders near the player (≤ 1.5 km): per part ('segments', default) or none. */
  collider?: 'segments' | 'hull' | 'box' | 'trimesh' | 'none';
  /** How it breaks when its HP is gone: fell (rigid topple, ~30 s for 3 km), collapse, shatter, none. */
  breaks?: 'fell' | 'collapse' | 'shatter' | 'none';
  /** D01 HP of the giant (a jumbo at 250 m/s ≈ 15,000; default 100,000). */
  hp?: number;
  /** Restitution of its colliders (Max combine: a jumbo bounces off a mushroom cap). */
  bounce?: number;
  /** Night glow point colour (one instanced point per giant, seen to the horizon). */
  glow?: Hex;
  /** Share of sites that glow (default 1: canopy cities on 1 titan in 2 → 0.5). */
  glowShare?: number;
  shape?: 'point' | 'wall';
  /** Where it stands: dry land (default), the sea (bergs: base at y = 0), or either. */
  on?: 'land' | 'sea' | 'any';
  /** Max ground slope under the footprint (rise / run, default 0.5). */
  slope?: number;
  /** W04-b: farthest distance it is placed / drawn (m, default max(8 km, 90 × the tallest height)): dense small giants
   *  (mushrooms) keep their worker job and far band cheap. */
  reach?: number;
  /** B14: placed after every other rule in the global table (a new rule must not shift the existing rules' salts / ids). */
  late?: boolean;
  /**
   * W05-b · a far-only PROXY of a structure another module builds near the player (violet arch, pillar garden, jungle
   * rope bridge): not drawn within this many m (× 0.75 on low quality, like the structure streamers), no colliders /
   * D01 / breaking of its own; the owner marks it a ruin (`giants.markRuin`).
   */
  proxyHide?: number;
  [k: string]: unknown;
}
/** S01 / W05 structure contract (W05 types.ts adopts it). Carried as data until W05 lands. */
export interface StructureTypeRef {
  id: string;
  [k: string]: unknown;
}
/** R02's road style (src/highway/style, T5). Carried as data until R02 lands. */
export interface RoadStyleRef {
  id?: string;
  [k: string]: unknown;
}
/** W07's sky override (a preset name and/or inline colours): W07 owns the type (src/world/env/skyTypes.ts, pure). */
export type { BiomeSky } from '../../world/env/skyTypes';

export type ParticleKind = 'pollen' | 'spores' | 'ash' | 'embers' | 'snow' | 'sprinkles' | 'fireflies' | 'sparks' | 'leaves' | 'dust';
export const PARTICLE_KINDS: readonly ParticleKind[] = ['pollen', 'spores', 'ash', 'embers', 'snow', 'sprinkles', 'fireflies', 'sparks', 'leaves', 'dust'];

export type ExplosionStyle = 'default' | 'neon' | 'candy' | 'voxel' | 'ash' | 'crystal' | 'storm';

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
  /** Named colours. Shared branches read `sand` (beaches) and `rock` (cliff/cut faces) when present. */
  palette?: Record<string, Hex>;

  // ── W03 · the look ──
  /**
   * Land height before the sea / lake / river / flat-zone shaping (default `temperateHeight`; call it and reshape).
   * Pure function of g: never call baseHeight / sampleTerrain from here (they share scratch state with the caller).
   */
  height?(g: GenSample): number;
  /** Ground colour, cover, surface (default `temperateShade`). */
  shade?(g: GenSample, s: ShadeIn, out: ShadeOut): void;
  groundStyle?: GroundStyle;
  /** Snow line (m, default 600); null = never snows here. */
  snowLine?: number | null;
  shore?: 'beach' | 'cliff' | 'ice' | 'salt' | 'lava' | 'none';
  /**
   * Multipliers on W01 water (0 = none; default 1). `seas` scales the area of the far noise seas (the Halcyon Sea
   * stays): 0 = none, 0.4 = rare, 2 ≈ twice the sea (a log shift of the sea-field threshold, blended across borders).
   */
  seas?: number;
  lakes?: number;
  rivers?: number;
  /** Ground below y = 0 counts as sea-level water (B10). */
  wetland?: boolean;
  /** Water look: colours, foam, glow; `waves` = wave height × (B01's lake 0.7: softer, choppier only in storms);
   *  `clear` (B10) = depth (m) where the water turns opaque (default CONFIG.env.ocean.clearDepth 1.4: murky swamp 0.35). */
  water?: { shallow: Hex; mid: Hex; deep: Hex; foam?: Hex; glow?: number; ice?: boolean; lava?: boolean; waves?: number; clear?: number };
  /** Model recipes by key (scatter rules and clusters refer to them; the table key is `${biomeKey}.${model}`). */
  models?: Record<string, ModelRecipe>;
  /** Scatter rules (default: today's temperate trees / palms / bushes / rocks + farms, houses, turbines, pylons). */
  scatter?: ScatterRule[];
  /** B02: keep today's temperate scatter under the rules above, with this farmland (fields, orchards, farmsteads, silos). */
  farmland?: FarmlandSpec;
  clusters?: ClusterRule[];
  /** W04. */
  giants?: GiantRule[];
  /** S01 / W05. */
  structures?: StructureTypeRef[];
  /** W05. */
  landmarks?: { type: string; weight: number }[];
  /** R02 (T5). */
  road?: RoadStyleRef;
  /** C05 reads it per chunk. */
  fauna?: { species: string; herdsPerKm2: number; size: [number, number] }[];
  /** S05 TownStyle id. */
  townStyle?: string;
  /** W07 owns the type and applies it (forced night, storm sky, sky FX). */
  sky?: BiomeSky;
  /** Fog tint, view distance × distanceMul, ground fog 0..1 (the dawn mist); `nightMist` (B10) 0..1 = the same mist
   *  after dark too (21:00–05:00). */
  fog?: { color?: Hex; distanceMul?: number; ground?: number; nightMist?: number };
  particles?: { kind: ParticleKind; density: number; color?: Hex; nightOnly?: boolean };
  /** Odds per weather kind (+ G10 kinds); default `CONFIG.env.weather.weights`. */
  weather?: Record<string, number>;
  /**
   * B06-b: a daily afternoon storm (auto weather while this biome dominates the camera): thunderheads build from
   * `build` h, a storm from ~`peak` h until `clear` h, then it rains out over 1.5 h; `chance` = share of days.
   */
  stormHours?: { build: number; peak: number; clear: number; chance: number };
  /** F11 / F14. */
  ambience?: { bed: string[]; birds: number; insects: number; night: string; wind: number; hum?: number; music: string };
  /** F01. */
  explosionStyle?: ExplosionStyle;
  /** V01 reads grip / sink (mud, ice). */
  surface?: { grip?: number; sink?: number };
  /** `src/features/<live>/`: a runtime module, active while `biomeWeightNear(key, 3000) > 0`. */
  live?: string;
}

/** A def after `defineBiome` (defaults filled). */
export interface BiomeDef extends BiomeInput {
  icon: string;
  weight: number;
  centre: boolean;
  palette: Record<string, Hex>;
  height(g: GenSample): number;
  shade(g: GenSample, s: ShadeIn, out: ShadeOut): void;
  groundStyle: GroundStyle;
  snowLine: number | null;
  shore: 'beach' | 'cliff' | 'ice' | 'salt' | 'lava' | 'none';
  seas: number;
  lakes: number;
  rivers: number;
  wetland: boolean;
  models: Record<string, ModelRecipe>;
  scatter: ScatterRule[];
  clusters: ClusterRule[];
  weather: Record<string, number>;
  explosionStyle: ExplosionStyle;
}

/** Ring names, shown in toasts and the `ring` command. */
export const RING_WORDS = ['realistic', 'dramatic', 'uncanny', 'fantasy', 'absurd'] as const;
/** Ring colours (title cards, the border seam's glowing cracks): mint, peach, lilac, coral, neon pink. */
export const RING_COLORS = ['#9ee0c8', '#ffb38a', '#b8a6e8', '#ff7a6b', '#ff2fa0'] as const;
