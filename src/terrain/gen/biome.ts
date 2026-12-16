import { CONFIG } from '../../config';
import { BIOMES } from '../biomes/registry';
import { GROUND_STYLES, type BiomeDef, type GenSample, type ShadeIn, type ShadeOut } from '../biomes/types';
import { BIOME, CARVE, SURF } from './codes';
import { genFromInfo, newGen, type TerrainInfo } from './height';
import { noiseFor, sstep } from './noise';
import { PAL } from './temperate';
import { modGlass, modScar, modShade, modSlide } from './mods'; // T4 hook (E01): volcano cone shading · (B25) glass craters · (E05) slide deposits · W06 fresh scars

/**
 * Ground colours, covers and surfaces for terrain vertices. PURE + worker-safe. Colours are sRGB bytes (the terrain
 * shader converts to linear).
 *
 * W03: the land colour comes from the biome defs (`def.shade`, default `temperateShade` = the pre-W03 code moved to
 * temperate.ts): the dominant def shades, the other slots of the W02 mix (when their shade function differs) are
 * lerped in by weight; cover / surface / ground style come from the dominant. Then the SHARED branches: seabed,
 * beaches + dunes (the def's `shore` / `palette.sand`), rivers, lakes, road corridors (`palette.rock` on cut faces).
 */

// Shared codes + the temperate palette and field helpers (moved to codes.ts / temperate.ts in W03; re-exported for
// older importers: scatter.ts, Terrain.ts, Colliders.ts, the map, the airports feature).
export { BIOME, BIOME_NAMES, CARVE, SURF, SURF_NAMES } from './codes';
export {
  climate, cropOf, CROP_FALLOW, CROP_PASTURE, CROP_STRIPED, CROP_WHEAT, farmMaskAt, FIELD_BLOCK, fieldAt, fieldBlock, forestAt, PAL,
  type FieldBlock, type FieldInfo,
} from './temperate';

type RGB = [number, number, number];
const hex = (h: number): RGB => [(h >> 16) & 255, (h >> 8) & 255, h & 255];

export interface Shade {
  r: number;
  g: number;
  b: number;
  biome: number;
  surf: number;
  /** W03: ground style index (GROUND_STYLES), its weight 0..1 and the snow-line byte (128 = 600 m, 255 = never). */
  style: number;
  styleW: number;
  snow: number;
}

// ── per-def shared-branch colours (sand, wet sand, cut-face rock), precomputed once ──
interface DefLook {
  sand: RGB | null; // null = no beach (cliff / none shores)
  wetSand: RGB;
  rockDark: RGB;
  style: number;
  snow: number; // snow-line byte
}
const SHORE_SAND: Record<string, RGB | null> = {
  beach: null, // → palette.sand ?? PAL.sand
  salt: hex(0xf4f1ea),
  ice: hex(0xdfeef6),
  lava: hex(0x3a3634),
  cliff: null,
  none: null,
};
/** Snow line (m, null = never) → byte: 128 + (line − 600) / 32 (600 m ↔ 128 exactly), 255 = never. */
export function snowByte(line: number | null): number {
  if (line === null || !(line < 1e5)) return 255;
  const b = Math.round(128 + (line - 600) / 32);
  return b < 0 ? 0 : b > 254 ? 254 : b;
}
function lookOf(d: BiomeDef): DefLook {
  const p = d.palette;
  const beach = d.shore === 'beach' || d.shore === 'salt' || d.shore === 'ice' || d.shore === 'lava';
  const sand = !beach ? null : d.shore === 'beach' ? (p.sand !== undefined ? hex(p.sand) : PAL.sand) : SHORE_SAND[d.shore];
  const style = Math.max(0, GROUND_STYLES.indexOf(d.groundStyle));
  return {
    sand,
    wetSand: p.wetSand !== undefined ? hex(p.wetSand) : d.shore === 'beach' && p.sand === undefined ? PAL.wetSand : sand ? [sand[0] * 0.9, sand[1] * 0.9, sand[2] * 0.88] : PAL.wetSand,
    rockDark: p.rock !== undefined ? hex(p.rock) : PAL.rockDark,
    style,
    snow: snowByte(d.snowLine),
  };
}
let LOOKS: DefLook[] | null = null;
function looks(): DefLook[] {
  return (LOOKS ??= BIOMES.map(lookOf));
}
const DEFAULT_LOOK: DefLook = { sand: PAL.sand, wetSand: PAL.wetSand, rockDark: PAL.rockDark, style: 0, snow: 128 };

const OUT: Shade = { r: 0, g: 0, b: 0, biome: 0, surf: 0, style: 0, styleW: 1, snow: 128 };
let cr = 0;
let cg = 0;
let cb = 0;
function set(c: RGB): void {
  cr = c[0];
  cg = c[1];
  cb = c[2];
}
function blend(c: RGB, t: number): void {
  if (t <= 0) return;
  if (t >= 1) {
    cr = c[0];
    cg = c[1];
    cb = c[2];
    return;
  }
  cr += (c[0] - cr) * t;
  cg += (c[1] - cg) * t;
  cb += (c[2] - cb) * t;
}

const GEN: GenSample = newGen();
const SIN: ShadeIn = { h: 0, ny: 1, cell: 2, carve: 0, lake: NaN, jit: 0.5 };
const SO: ShadeOut = { r: 0, g: 0, b: 0, cover: 0, surf: 0, style: 0 };
const SO2: ShadeOut = { r: 0, g: 0, b: 0, cover: 0, surf: 0, style: 0 };

/**
 * Colour + cover + surface (+ W03 ground style and snow line) for a terrain vertex. `info` must come from
 * sampleTerrain (it carries the biome mix).
 * @param ny face-pair normal Y (1 = flat)
 * @param carve corridor carve kind (CARVE.*)
 * @param cell grid cell size (m) — fine detail (crop rows, hedges) only at small cells
 * @param jit 0..1 per-vertex random (face jitter)
 */
export function shadeAt(ax: number, az: number, info: TerrainInfo, ny: number, carve: number, cell: number, jit: number, seed = CONFIG.game.seed): Shade {
  const n = noiseFor(seed);
  const h = info.h;
  const c = info.coast;
  let biome: number = BIOME.meadow;
  let surf: number = SURF.grass;
  const LK = looks();
  const A = BIOMES[info.ba];
  const look = LK[info.ba] ?? DEFAULT_LOOK;
  const t = info.bt;
  const u = info.bu;
  // ground style + its weight (slots sharing the dominant's style), snow line (weighted; "never" counts as 4.6 km)
  OUT.style = look.style;
  OUT.snow = look.snow;
  OUT.styleW = 1;
  if (t > 0 || u > 0) {
    const lb = LK[info.bb] ?? look;
    const lc = LK[info.bc] ?? look;
    let sw = 1 - t - u;
    if (lb.style === look.style) sw += t;
    if (lc.style === look.style) sw += u;
    OUT.styleW = sw;
    if (lb.snow !== look.snow || lc.snow !== look.snow) {
      if (look.snow === 255 && lb.snow === 255 && lc.snow === 255) OUT.snow = 255;
      else {
        const v = (b: number) => (b === 255 ? 254 : b);
        const s = v(look.snow) * (1 - t - u) + v(lb.snow) * t + v(lc.snow) * u;
        OUT.snow = Math.round(s);
      }
    }
  }

  // ── underwater: seabed / lake bed ──
  if (h < 0.15 && c < 40) {
    set(PAL.wetSand);
    blend(PAL.seabed, sstep(0.2, 1.5, -h));
    blend(PAL.seabedDeep, sstep(3, 22, -h));
    if (ny < 0.72) blend(look.rockDark, 0.6);
    // O02: island shallows (white lagoon sand around resorts / sandbars / islets, dark basalt round a volcano)
    const isle = info.isle;
    if (isle !== 0) {
      const w = 1 - sstep(1, 16, -h);
      if (isle === 2 || isle === 4) blend(isle === 2 ? ISLE_BASALT_BED : ISLE_ROCK_BED, w * 0.75);
      else blend(ISLE_LAGOON, w * 0.85);
    }
    biome = BIOME.ocean;
    surf = SURF.sand;
    return finish(jit, biome, surf, 0.05);
  }
  const lakeUnder = info.lake === info.lake && h < info.lake - 0.05;

  // ── the biome defs' land (temperateShade by default) ──
  const g = genFromInfo(GEN, ax, az, info, seed);
  SIN.h = h;
  SIN.ny = ny;
  SIN.cell = cell;
  SIN.carve = carve;
  SIN.lake = info.lake;
  SIN.jit = jit;
  SO.style = look.style;
  if (A) A.shade(g, SIN, SO);
  cr = SO.r;
  cg = SO.g;
  cb = SO.b;
  biome = SO.cover;
  surf = SO.surf;
  if (SO.style !== look.style) {
    OUT.style = SO.style; // a def may pick its style per vertex
  }
  if (t > 0 || u > 0) {
    const r0 = cr;
    const g0 = cg;
    const b0 = cb;
    if (t > 0) {
      const B = BIOMES[info.bb];
      if (B && A && B.shade !== A.shade) {
        g.w = t;
        SO2.style = (LK[info.bb] ?? look).style;
        B.shade(g, SIN, SO2);
        cr += (SO2.r - r0) * t;
        cg += (SO2.g - g0) * t;
        cb += (SO2.b - b0) * t;
      }
    }
    if (u > 0) {
      const C = BIOMES[info.bc];
      if (C && A && C.shade !== A.shade) {
        g.w = u;
        SO2.style = (LK[info.bc] ?? look).style;
        C.shade(g, SIN, SO2);
        cr += (SO2.r - r0) * u;
        cg += (SO2.g - g0) * u;
        cb += (SO2.b - b0) * u;
      }
    }
  }
  const steep = sstep(0.82, 0.62, ny);

  // ── beaches + dunes (the dominant def's shore; O02 islands bring their own: black volcanic sand, white coral) ──
  const isle = info.isle;
  const sand = isle === 0 ? look.sand : isle === 2 ? ISLE_BLACK_SAND : isle === 4 ? (look.sand ?? PAL.sand) : ISLE_WHITE_SAND;
  if (sand) {
    const sandW = (1 - sstep(14, 40, c + n.n(ax / 60, az / 60) * 9)) * (1 - info.cliff * sstep(0.65, 0.85, 1 - ny + 0.3)) * (h < 6 ? 1 : 0);
    if (info.dune > 0.05) {
      const dw = info.dune * (0.75 + 0.25 * n.n(ax / 30 + 2.2, az / 30));
      blend(sand === PAL.sand ? PAL.dune : sand, dw);
      blend(PAL.duneGrass, dw * sstep(0.2, 0.6, n.n(ax / 22 - 3.1, az / 22 + 8.8)) * 0.75 * (sand === PAL.sand ? 1 : 0));
      if (dw > 0.5) {
        biome = BIOME.dunes;
        surf = SURF.sand;
      }
    }
    if (sandW > 0.02) {
      blend(sand, sandW);
      blend(isle === 2 ? ISLE_BLACK_WET : isle === 0 || isle === 4 ? look.wetSand : ISLE_WHITE_WET, sandW * (1 - sstep(0.15, 0.9, h)));
      if (sandW > 0.5) {
        biome = BIOME.beach;
        surf = SURF.sand;
      }
    }
  }

  // ── rivers: tinted channel, wet sand / shingle banks and delta bars ──
  const rl = info.riverLevel;
  if (rl === rl) {
    if (h < rl - 0.1) {
      set(PAL.riverShallow);
      blend(PAL.riverDeep, sstep(0.5, 4, rl - h));
      if (ny < 0.8) blend(look.rockDark, 0.35);
      return finish(jit, BIOME.river, SURF.gravel, 0.05);
    }
    if (h < rl + 1.6) {
      const bank = 1 - sstep(0.2, 1.6, h - rl);
      blend(PAL.shingle, bank * 0.8);
      blend(look.wetSand, bank * (1 - sstep(0.1, 0.6, h - rl)) * 0.7);
      if (bank > 0.5) surf = SURF.gravel;
    }
  }

  // ── lakes: muddy/sandy shore, lake bed ──
  if (info.lake === info.lake) {
    if (lakeUnder) {
      set(PAL.mud);
      blend(PAL.lakeBed, sstep(0.3, 3, info.lake - h));
      biome = BIOME.lake;
      surf = SURF.dirt;
    } else if (h < info.lake + 1.2 && info.lakeR < 1.35) {
      blend(sand ?? PAL.sand, 0.65 * (1 - sstep(0.3, 1.2, h - info.lake)));
      surf = SURF.sand;
    }
  }

  // ── highway corridor formation / cuttings / embankments ──
  if (carve === CARVE.road) {
    set(PAL.gravel);
    biome = BIOME.road;
    surf = SURF.gravel;
  } else if (carve === CARVE.cut) {
    blend(steep > 0.3 ? look.rockDark : PAL.cut, 0.85);
    surf = steep > 0.3 ? SURF.rock : SURF.dirt;
  } else if (carve === CARVE.fill) {
    blend(PAL.grass, 0.5);
  }
  // W06: fresh scars (craters, trenches, calderas, slabs, slides): dark churned earth and broken rock
  const sc = carve === CARVE.road ? 0 : modScar(ax, az);
  if (sc > 0.02) {
    blend(steep > 0.4 ? look.rockDark : SCAR_EARTH, sc * 0.8);
    if (sc > 0.5) surf = steep > 0.4 ? SURF.rock : SURF.dirt;
  }
  // T4 hook (E01): a raised volcano cone (W06 mound with `shade`) wears dark basalt on its steep faces, ash elsewhere
  const vs = carve === CARVE.road ? 0 : modShade(ax, az);
  if (vs > 0) {
    blend(steep > 0.35 ? VOLC_ROCK : VOLC_ASH, vs);
    if (vs > 0.5) surf = SURF.rock;
  }
  // T4 hook (E05): an avalanche / landslide deposit buries everything (roads too): packed snow or brown rubble
  const sd = modSlide(ax, az);
  if (sd !== 0) {
    blend(sd > 0 ? SLIDE_SNOW : SLIDE_RUBBLE, Math.abs(sd));
    if (Math.abs(sd) > 0.5) surf = sd > 0 ? SURF.snow : SURF.dirt;
  }
  // T4 hook (B25): a superbolt's glass crater: deep blue glass → pale edge, crystal glints (W06 `glass` craters)
  const gu = carve === CARVE.road ? 9 : modGlass(ax, az);
  if (gu < 1.15) {
    const e = sstep(0.25, 1, gu);
    GLASS_C[0] = 58 + 101 * e;
    GLASS_C[1] = (122 + 86 * e) * (0.55 + 0.45 * e);
    GLASS_C[2] = 255 * (0.55 + 0.45 * e);
    GLASS_C[0] *= 0.55 + 0.45 * e;
    blend(GLASS_C, 1 - sstep(0.98, 1.15, gu));
    if (gu < 1.02) {
      OUT.style = 7; // crystal
      OUT.styleW = 1;
      surf = SURF.glass;
    }
  }

  // ── O02 islands: the type's own look over the def's land ──
  if (isle !== 0 && carve === CARVE.none) {
    const q = info.isleQ;
    const k = info.isleK;
    if (isle === 2) {
      // volcanic: ash + basalt from the summit down to a green (biome) apron, oxidised rim, sulphur crater floor
      const ash = sstep(0.93, 0.62, q + (n.n(ax / 90 + 3.3, az / 90 - 1.7) - 0.5) * 0.12);
      if (ash > 0.01) {
        blend(steep > 0.3 ? VOLC_ROCK : VOLC_ASH, ash);
        // dark lava tongues down the gullies
        if (n.n(ax / 55 - 7.1, az / 55 + 2.2) > 0.35) blend(ISLE_LAVA_OLD, ash * 0.7);
        if (ash > 0.5) {
          biome = BIOME.rock;
          surf = SURF.rock;
        }
      }
      if (k > 0.02) {
        blend(ISLE_CRATER, k);
        if (n.n(ax / 14 + 9.9, az / 14 - 4.4) > 0.3) blend(ISLE_SULPHUR, k * 0.85);
      } else if (q < 0.3) blend(ISLE_RIM, (1 - sstep(0.12, 0.3, q)) * 0.45);
    } else if (isle === 5) {
      // resort: manicured lawns inside the beach ring, a pale prepared strip along the runway
      const lawn = (1 - sstep(0.72, 0.84, q)) * (1 - steep);
      if (lawn > 0.01) {
        blend(ISLE_LAWN, lawn * 0.7);
        if (lawn > 0.5) {
          biome = BIOME.suburbs;
          surf = SURF.grass;
        }
      }
      if (k > 0.02) {
        blend(ISLE_STRIP, k * 0.85);
        if (k > 0.5) surf = SURF.gravel;
      }
    } else if (isle === 3) {
      // sandbar: bleached crest, wet flanks
      set(ISLE_WHITE_SAND);
      blend(ISLE_WHITE_WET, 1 - sstep(0.15, 0.6, k));
      biome = BIOME.beach;
      surf = SURF.sand;
    }
  }

  return finish(jit, biome, surf, 0.11);
}
// O02 island palette (sRGB)
const ISLE_BLACK_SAND: RGB = [62, 58, 60];
const ISLE_BLACK_WET: RGB = [40, 38, 42];
const ISLE_WHITE_SAND: RGB = [248, 238, 214];
const ISLE_WHITE_WET: RGB = [222, 208, 178];
const ISLE_LAGOON: RGB = [236, 226, 196];
const ISLE_BASALT_BED: RGB = [70, 66, 70];
const ISLE_ROCK_BED: RGB = [120, 112, 104];
const ISLE_LAVA_OLD: RGB = [44, 38, 38];
const ISLE_CRATER: RGB = [92, 64, 52];
const ISLE_SULPHUR: RGB = [214, 196, 92];
const ISLE_RIM: RGB = [128, 76, 58];
const ISLE_LAWN: RGB = [118, 188, 92];
const ISLE_STRIP: RGB = [196, 192, 182];
const VOLC_ROCK: RGB = [58, 52, 50]; // T4 hook (E01)
const SCAR_EARTH: RGB = [92, 72, 54]; // W06: churned earth in fresh craters / trenches
const VOLC_ASH: RGB = [104, 97, 92]; // T4 hook (E01)
const SLIDE_SNOW: RGB = [232, 238, 247]; // T4 hook (E05)
const SLIDE_RUBBLE: RGB = [118, 96, 76]; // T4 hook (E05)
const GLASS_C: RGB = [58, 122, 255]; // T4 hook (B25): scratch (glass crater colour)

function finish(jit: number, biome: number, surf: number, amount: number): Shade {
  const k = 1 + (jit - 0.5) * amount;
  OUT.r = cr * k;
  OUT.g = cg * k;
  OUT.b = cb * k;
  OUT.biome = biome;
  OUT.surf = surf;
  return OUT;
}
