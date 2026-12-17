import type { GameContext } from '../../game/contracts';
import type { PlaceDef } from '../../game/registry';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { naturalHeightAbs } from '../../missiles/ground';
import { findBiome as findBiomeSite } from '../../terrain/gen/field';
import type { SpecialKind } from './balloons/BalloonMesh';
import type { FiestaMode, Palette } from './balloons/Fiesta';

/**
 * Y14-b · W03 biome fiesta sites. One fiesta per biome kind, at the nearest site of that biome (W02 `findBiome`, pure
 * lattice + ABSOLUTE = deterministic from the seed), on the flattest dry spot near its centre (the valley: the LOWEST
 * flat spot = a valley floor between the peaks). Teleport lists them (a place provider), and a site's fiesta starts by
 * itself while the camera is within `activeKm` (index.ts `sites()`), like the fixed farmland one.
 */
export interface BiomeFiestaDef {
  key: string;
  /** W02 biome keys, first found wins. */
  biomes: readonly string[];
  name: string;
  icon: string;
  count: number;
  palette: Palette;
  /** Forced mode (glow = tethered lanterns all day); undefined = by the time of day. */
  mode?: FiestaMode;
  giant?: boolean;
  special?: SpecialKind | 'none';
  /** Prefer the lowest flat spot (a valley floor). */
  valley?: boolean;
  /** Search half-size (m) around the biome site for the field. */
  search: number;
  blurb: string;
}

export const BIOME_FIESTAS: readonly BiomeFiestaDef[] = [
  {
    key: 'valley', biomes: ['alpine', 'savanna', 'jungle'], name: 'Alpine Valley Balloon Fiesta', icon: '🏔', count: 30, palette: 'classic', special: 'whale', valley: true, search: 2400,
    blurb: 'Thirty balloons on a valley floor between the peaks (and Big Blue the whale). Dawn: they rise past the summits; the wind turns with height.',
  },
  {
    key: 'violet', biomes: ['violet'], name: 'Violet Lantern Fiesta', icon: '🏮', count: 24, palette: 'violet', mode: 'glow', special: 'teapot', search: 1600,
    blurb: 'Twenty-four tethered balloons glowing like lanterns in the violet forest, burners pulsing together, day and night.',
  },
  {
    key: 'giants', biomes: ['titans', 'candy', 'mushrooms'], name: "Giant's Fiesta", icon: '🐄', count: 16, palette: 'classic', giant: true, search: 2000,
    blurb: 'Envelopes three times the size (66 m tall) among the titan trees, with all four specials: the cow, the whale, the teapot and the hot dog.',
  },
  {
    key: 'neon', biomes: ['neon', 'neoncity', 'neontitan'], name: 'Neon Night Fiesta', icon: '💗', count: 30, palette: 'synth', mode: 'glow', special: 'hotdog', search: 1600,
    blurb: 'A synth-pink night glow in the neon realm: thirty balloons pulsing on the beat of their burners. Fly through. They burn beautifully.',
  },
];

export interface FiestaSite {
  def: BiomeFiestaDef;
  /** ABSOLUTE field centre + its ground. */
  ax: number;
  az: number;
  gy: number;
  ring: number;
  /** Arrival spot (ABSOLUTE) and the heading (deg, 0 = north) facing the field. */
  tx: number;
  tz: number;
  heading: number;
}

/** Field picks per biome site (pure + deterministic: the same site always gives the same field). */
const fieldCache = new Map<string, FiestaSite>();

function biomeSite(ctx: GameContext, key: string, ax: number, az: number, maxKm?: number): { ax: number; az: number; ring: number } | null {
  const t = ctx.terrain;
  if (t?.findBiome) return maxKm === undefined ? t.findBiome(key, ax, az) : t.findBiome(key, ax, az, maxKm);
  const s = maxKm === undefined ? findBiomeSite(key, ax, az, CONFIG.game.seed) : findBiomeSite(key, ax, az, CONFIG.game.seed, maxKm * 1000);
  return s ? { ax: s.ax, az: s.az, ring: s.ring } : null;
}

/** Flattest dry spot (5 × 5 candidates over ± search, slope from 4 samples at ± 70 m); valley = lowest wins too. */
function pickField(def: BiomeFiestaDef, sx: number, sz: number, ring: number): FiestaSite {
  const k = `${def.key}:${Math.round(sx)}:${Math.round(sz)}`;
  const c = fieldCache.get(k);
  if (c) return c;
  const wl = CONFIG.world.waterLevel;
  let best = Infinity, bx = sx, bz = sz, by = naturalHeightAbs(sx, sz);
  const N = 5, S = def.search;
  let lo = Infinity;
  const hs: number[] = [];
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const x = sx + ((i / (N - 1)) * 2 - 1) * S, z = sz + ((j / (N - 1)) * 2 - 1) * S;
      const h = naturalHeightAbs(x, z);
      hs.push(h);
      if (h < lo) lo = h;
    }
  }
  let n = 0;
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const x = sx + ((i / (N - 1)) * 2 - 1) * S, z = sz + ((j / (N - 1)) * 2 - 1) * S;
      const h = hs[n++];
      if (h < wl + 3) continue; // lakes / sea: no field
      const a = naturalHeightAbs(x + 70, z), b = naturalHeightAbs(x - 70, z), cc = naturalHeightAbs(x, z + 70), d = naturalHeightAbs(x, z - 70);
      const rough = Math.max(a, b, cc, d, h) - Math.min(a, b, cc, d, h);
      if (Math.min(a, b, cc, d) < wl + 1) continue;
      // the valley: low beats high (a floor between peaks); elsewhere flat beats near-centre by a little
      const score = rough * 4 + (def.valley ? (h - lo) * 0.6 : 0) + len2(x - sx, z - sz) * 0.004;
      if (score < best) {
        best = score;
        bx = x;
        bz = z;
        by = h;
      }
    }
  }
  // arrive 300 m south of the field (or north when that is lower ground = in the valley), facing it
  const hS = naturalHeightAbs(bx, bz + 300), hN = naturalHeightAbs(bx, bz - 300);
  const south = def.valley ? hS <= hN : hS >= wl + 1 || hN < wl + 1;
  const site: FiestaSite = {
    def, ax: bx, az: bz, gy: Math.max(by, wl), ring,
    tx: bx, tz: south ? bz + 300 : bz - 300, heading: south ? 0 : 180,
  };
  if (fieldCache.size > 64) fieldCache.clear();
  fieldCache.set(k, site);
  return site;
}

/** The nearest site of a def to an ABSOLUTE point (null: no such biome within `maxKm`, default every ring). */
export function fiestaSite(ctx: GameContext, def: BiomeFiestaDef, ax: number, az: number, maxKm?: number): FiestaSite | null {
  for (const key of def.biomes) {
    const s = biomeSite(ctx, key, ax, az, maxKm);
    if (s) return pickField(def, s.ax, s.az, s.ring);
  }
  return null;
}

export function defOf(word: string): BiomeFiestaDef | null {
  const w = word.toLowerCase();
  for (const d of BIOME_FIESTAS) if (d.key === w || d.key.startsWith(w) || d.biomes.includes(w)) return d;
  if (w === 'alpine' || w === 'mountain' || w === 'mountains') return BIOME_FIESTAS[0];
  if (w === 'lantern' || w === 'lanterns' || w === 'forest') return BIOME_FIESTAS[1];
  if (w === 'giant' || w === 'fantasy' || w === 'titan') return BIOME_FIESTAS[2];
  if (w === 'synth' || w === 'pink' || w === 'night') return BIOME_FIESTAS[3];
  return null;
}

// ───────────────────────────── teleport places ─────────────────────────────
const placeCache: { t: number; list: PlaceDef[] } = { t: -1e9, list: [] };

/** Place provider: the nearest site of each biome fiesta (cached 4 s; findBiome is cached by the terrain too). */
export function fiestaPlaces(ctx: GameContext, feature: string): PlaceDef[] {
  if (!ctx.origin || !ctx.engine) return [];
  const now = performance.now();
  if (now - placeCache.t < 4000) return placeCache.list;
  placeCache.t = now;
  const off = ctx.origin.offset;
  const cam = ctx.engine.camera.position;
  const fx = cam.x + off.x, fz = cam.z + off.z;
  const out: PlaceDef[] = [];
  for (const d of BIOME_FIESTAS) {
    const s = fiestaSite(ctx, d, fx, fz);
    if (!s) continue;
    out.push({ id: `skyshow.fiesta.${d.key}`, name: d.name, icon: d.icon, category: 'site', feature, ax: s.tx, az: s.tz, ring: s.ring, yaw: s.heading, blurb: d.blurb, arrive: { heading: s.heading } });
  }
  placeCache.list = out;
  return out;
}
