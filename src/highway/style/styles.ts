import type { SurfaceMaterial } from '../../core/Physics';
import { BIOMES } from '../../terrain/biomes/registry';
import { NEON } from '../../terrain/neon/kit';

/**
 * R02 · Biome road styles: PURE data (no three.js, no DOM; worker-safe). A style says how a road looks in the land it
 * crosses: pavement colours, markings, shoulder, barrier / bridge / lamp kinds, the tyre surface and a glow amount.
 * route.ts tags every edge with the style id of the dominant biome at its midpoint (`EdgeRoute.style`, through
 * terrainSample's `roadStyleAt`: W03 `BiomeDef.road.id`, else the biome key); the chunk builder renders it.
 * A biome def may override fields of the preset it names (B23: `{ id: 'neon', surface: 0x0a0a12, edges: 'district',
 * pulseSpeed: 60 }`: a numeric `surface` is the pavement colour). Unknown ids fall back to asphalt (never a crash).
 *
 * Slice 1 (ASK from T4, B23): `asphalt` + `neon` (black glass, edge lines in the B23 colour district, light pulses
 * running with the traffic). The neon titan forest (B26) and the neon metropolis (B27) reach `neon` by alias.
 * TODO(R02): ice / crystal / candy / bone / chain / timber presets, 200 m transitions, bridge + barrier builders.
 */

export type RoadMarkings = 'lines' | 'candy' | 'neon' | 'none';
export type RoadShoulder = 'gravel' | 'grass' | 'snowbank' | 'glow' | 'none';
export type RoadBarrier = 'guardrail' | 'posts' | 'snowPoles' | 'flags' | 'crystal' | 'candyCane' | 'neonTube' | 'rib' | 'chainRail' | 'none';
export type RoadBridge = 'girder' | 'plank' | 'crystalArch' | 'boneArch' | 'chain' | 'ice' | 'suspension';
export type RoadLamps = 'street' | 'lollipop' | 'crystalGlow' | 'neonPost' | 'mushroom' | 'none';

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
  /** What the tyres feel (physics tag of the road collider). */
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
};

const NEON_STYLE: RoadStyle = {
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
  bridge: 'girder',
  lamps: 'neonPost',
  surface: 'asphalt',
  emissive: 1,
  verge: NEON.gridDark,
  skirt: 0x0c0a18,
  structure: 0x16122a,
  edges: 'district',
  pulseSpeed: 40,
  pulseSpacing: 90,
};

/** Neon road vertex code (`aNeon.w`): kind + NEON_MINOR (country / spur) + NEON_FORK (junction zone: no lines). */
export const NEON_KIND_PAVE = 0;
export const NEON_KIND_TUBE = 1;
export const NEON_KIND_LAMP = 2;
export const NEON_MINOR = 4;
export const NEON_FORK = 8;

/** Shipped presets by id. */
export const ROAD_STYLE_PRESETS: Readonly<Record<string, RoadStyle>> = { asphalt: ASPHALT, neon: NEON_STYLE };

/** Biome keys without a `road` field that still take a preset (the neon districts run on across all neon biomes). */
const ALIAS: Readonly<Record<string, string>> = { neontitan: 'neon', neoncity: 'neon' };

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

/** Lift each sRGB channel of a hex colour by `k` (0..1 of the way to white). */
function lift(hex: number, k: number): number {
  const ch = (s: number) => Math.round(((hex >> s) & 255) + (255 - ((hex >> s) & 255)) * k);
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
    if (ref) {
      // W03 refs: a numeric `surface` is the pavement colour (B23), a string one the tyre surface
      if (isHex(ref.surface)) s.pavement = [ref.surface, lift(ref.surface, 0.03)];
      else if (typeof ref.surface === 'string') s.surface = ref.surface as SurfaceMaterial;
      if (Array.isArray(ref.pavement) && isHex(ref.pavement[0])) s.pavement = [ref.pavement[0], isHex(ref.pavement[1]) ? ref.pavement[1] : ref.pavement[0]];
      if (ref.edges === 'district' || isHex(ref.edges)) s.edges = ref.edges;
      if (isPos(ref.pulseSpeed)) s.pulseSpeed = ref.pulseSpeed;
      if (isPos(ref.pulseSpacing)) s.pulseSpacing = ref.pulseSpacing;
      if (typeof ref.emissive === 'number' && Number.isFinite(ref.emissive)) s.emissive = Math.max(0, Math.min(1, ref.emissive));
      if (typeof ref.name === 'string' && ref.name) s.name = ref.name;
    }
  } catch {
    /* registry unavailable: the preset as is */
  }
  memo.set(key, s);
  return s;
}

/** Is this style id drawn with the neon light-trail look? */
export function isNeonStyle(id: string | undefined | null): boolean {
  return !!id && roadStyle(id).markings === 'neon';
}

/** Words the commands accept for a style ('neon', 'synthwave', 'lighttrail', …) → preset id, else ''. */
export function styleWord(word: string): string {
  const w = String(word ?? '').toLowerCase().trim();
  if (!w) return '';
  if (w in ROAD_STYLE_PRESETS) return w;
  if (w in ALIAS) return ALIAS[w];
  if (w === 'synthwave' || w === 'lighttrail' || w === 'light-trail' || w === 'tron' || w === 'glow') return 'neon';
  if (w === 'default' || w === 'normal' || w === 'road' || w === 'tarmac') return 'asphalt';
  return '';
}
