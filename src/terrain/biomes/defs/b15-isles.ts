import { BIOME, SURF } from '../../gen/codes';
import { mix, sstep } from '../../gen/noise';
import { temperateHeightWith } from '../../gen/temperate';
import { defineBiome } from '../define';
import type { GenSample, ShadeIn, ShadeOut } from '../types';
import { ISLE, spireAt } from '../../../features/biome-isles/layout';

/**
 * B15 · Floating isles · ring 2 (uncanny), home bearing 310° (north-west). T7 (moved from T3).
 * The GROUND only: a meadow plateau that ends at THE EDGE (an ~800 m cliff where the def's own weight crosses
 * `ISLE.edgeW`: the biome blend is kilometres wide, so the drop keys off the weight and stays ~200 m wide), then the
 * abyss floor at −800 m with fluted rock spires rising out of it (pure layout src/features/biome-isles/layout.ts).
 * The live module src/features/biome-isles draws the cloud sea over the abyss (y −150), the floating isles, their
 * anchor chains, waterfalls and chain bridges, and runs the fall / cut / drift / collide gameplay (feature `isles`).
 */

export const ISLES_PAL = {
  grass: 0x7ec46a,
  flowers: 0xf4d86a,
  rock: 0xb8a48a,
  underside: 0x5a4e48,
  roots: 0x6a5a3a,
  moss: 0x5f9a4a,
  cloud: 0xf4f0f8,
  iron: 0x4a4e56,
  rust: 0x8a5a3a,
  plank: 0xa07a52,
  fall: 0xf0faff,
  abyss: 0x3c3846,
} as const;

type RGB = [number, number, number];
const hex = (h: number): RGB => [(h >> 16) & 255, (h >> 8) & 255, h & 255];
const GRASS = hex(ISLES_PAL.grass);
const MEADOW = hex(0x9ad07a);
const FLOWER = hex(ISLES_PAL.flowers);
const MOSS = hex(ISLES_PAL.moss);
const ROCK = hex(ISLES_PAL.rock);
const ROCK_D = hex(0x8a7a68);
const DEEP = hex(ISLES_PAL.abyss);
const SPIRE_C = hex(0x7a6e66);
const WHITE = hex(0xe8e4ee);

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
  const k = t > 1 ? 1 : t;
  cr += (c[0] - cr) * k;
  cg += (c[1] - cg) * k;
  cb += (c[2] - cb) * k;
}

// ─────────────────────────────── land ───────────────────────────────

/** 0 on the plateau → 1 past the Edge (the def's own weight, jittered so the rim is craggy). */
function edgeOf(g: GenSample): number {
  const w = g.w + 0.006 * g.n.n(g.ax / 260 + 3.3, g.az / 260 - 1.7) + 0.003 * g.n.n(g.ax / 60, g.az / 60);
  return sstep(ISLE.edgeW - ISLE.edgeBand, ISLE.edgeW + ISLE.edgeBand, w);
}

function islesHeight(g: GenSample): number {
  const e = edgeOf(g);
  let land = 0;
  if (e < 1) {
    // gentle high meadows (mountains × 0.25, hills × 0.7, eased above 160 m), rising a little toward the Edge
    land = temperateHeightWith(g, 0.25, 0.7, 160, 50);
    land += 40 * sstep(0.62, ISLE.edgeW - ISLE.edgeBand, g.w);
  }
  if (e <= 0) return land;
  const n = g.n;
  const abyss = ISLE.floor + 30 * n.fbm(g.ax / 400 + 1.9, g.az / 400 - 6.1, 3) + spireAt(g.seed, g.ax, g.az);
  return mix(land, abyss, e);
}

// ─────────────────────────────── ground ───────────────────────────────

function islesShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  const h = s.h;
  let surf: number = SURF.grass;
  let cover: number = BIOME.meadow;
  set(GRASS);
  const patch = n.n(g.ax / 380 + 2.1, g.az / 380 - 5.3);
  blend(MEADOW, sstep(0.1, 0.7, patch) * 0.6);
  blend(MOSS, sstep(-0.2, -0.7, patch) * 0.5);
  if (s.cell <= 8) {
    const fl = n.n(g.ax / 34 - 4.4, g.az / 34 + 1.2);
    if (fl > 0.5 && s.jit > 0.5) blend(FLOWER, (fl - 0.5) * 1.5);
  }
  cr *= 0.95 + s.jit * 0.07;
  cg *= 0.95 + s.jit * 0.07;
  // cliff faces: strata of warm stone (the Edge), moss on the ledges
  const steep = sstep(0.82, 0.55, s.ny);
  if (steep > 0) {
    const band = 0.5 + 0.5 * Math.sin(h / 13 + n.n(g.ax / 90, g.az / 90) * 2.2);
    const t = Math.min(1, steep * 1.2);
    cr += (mix(ROCK[0], ROCK_D[0], band) - cr) * t;
    cg += (mix(ROCK[1], ROCK_D[1], band) - cg) * t;
    cb += (mix(ROCK[2], ROCK_D[2], band) - cb) * t;
    if (steep > 0.5) {
      surf = SURF.rock;
      cover = BIOME.cliffs;
    }
  }
  // the abyss: dim stone in the cloud shadow, pale spire tops above the cloud sea
  if (h < -40) {
    const d = sstep(-40, -500, h);
    blend(DEEP, d * 0.9);
    if (h < -300) cover = BIOME.cloud;
    surf = SURF.rock;
  }
  if (h > ISLE.sea - 120 && h < 0 && steep > 0.3) blend(SPIRE_C, 0.4);
  if (h > ISLE.sea + 40 && steep > 0.5 && g.w > 0.85) blend(WHITE, sstep(ISLE.sea + 40, 120, h) * 0.25); // bird-white spire tips
  out.r = cr;
  out.g = cg;
  out.b = cb;
  out.cover = cover;
  out.surf = surf;
}

// ─────────────────────────────── scatter (the plateau only) ───────────────────────────────

const plateau = (h: number) => sstep(-5, 20, h);
const woodMask = (g: GenSample, h: number) => plateau(h) * sstep(0.15, 0.6, g.n.n(g.ax / 520 - 8.1, g.az / 520 + 3.7));
const lonelyMask = (g: GenSample, h: number) => plateau(h) * 0.25;
const bushMask = (g: GenSample, h: number) => plateau(h) * (0.4 + 0.6 * sstep(-0.3, 0.4, g.n.n(g.ax / 200, g.az / 200)));
const rockMask = (g: GenSample, h: number, ny: number) => plateau(h) * (0.3 + 1.5 * sstep(0.95, 0.75, ny));

export default defineBiome({
  id: 'B15',
  key: 'isles',
  name: 'Floating isles',
  icon: '☁️',
  ring: 2,
  homeBearingDeg: 310,
  weight: 1,
  relief: { min: -800, max: 400 },
  farColor: 0x9fb8d0,
  palette: { rock: ISLES_PAL.rock, sand: 0xd8cbb0 },
  height: islesHeight,
  shade: islesShade,
  groundStyle: 'standard',
  snowLine: null,
  shore: 'cliff',
  seas: 0,
  lakes: 0,
  rivers: 0,
  scatter: [
    { model: 'round', density: 9, mask: woodMask, scale: [0.9, 1.5], tints: [0xd8f0c8, 0xc8e8b8, 0xe0f0d0], radius: 1100, breaks: 'topple', collider: 'trunk', shadow: true, slope: [0.8, 1.01] },
    { model: 'pine', density: 5, mask: woodMask, scale: [1, 1.6], tints: [0xd0e8d0, 0xc0dcc4], radius: 1100, breaks: 'topple', collider: 'trunk', shadow: true, slope: [0.8, 1.01] },
    { model: 'round', density: 0.6, mask: lonelyMask, scale: [1.1, 1.8], radius: 900, breaks: 'topple', collider: 'trunk', shadow: true, slope: [0.85, 1.01] },
    { model: 'bush', density: 7, mask: bushMask, scale: [0.8, 1.5], tints: [0xa8d890, 0xc0e0a0, 0xf0e090], radius: 450, breaks: 'pop', slope: [0.75, 1.01] },
    { model: 'boulder', density: 1.4, grid: 'coarse', mask: rockMask, scale: [0.7, 2.4], tints: [0xe0d4c0, 0xc8bca8], radius: 1000, breaks: 'shatter', collider: 'hull', slope: [0.55, 1.01], sink: 0.35, tilt: 0.25 },
  ],
  giants: [],
  landmarks: [
    { type: 'isles.highIsle', weight: 1 },
    { type: 'isles.cathedral', weight: 1 },
    { type: 'isles.pyramid', weight: 1 },
    { type: 'isles.arch', weight: 1 },
    { type: 'isles.edge', weight: 2 },
  ],
  road: { id: 'chain', name: 'Isle road' },
  sky: { zenith: 0x3f8fe8, horizon: 0xdff0ff, haze: 0xd8ecfa, sun: 0xfff6e4, cloudLit: 0xffffff, tintStrength: 0.55, fogFarMul: 1.3, starsMul: 1.3, nightDim: 0.12, edge: 0.6 },
  fog: { color: 0xd8ecfa, distanceMul: 1.3 },
  particles: { kind: 'pollen', density: 0.15, color: 0xfff6e0 },
  weather: { clear: 40, fewClouds: 30, cloudy: 15, overcast: 2, lightRain: 5, storm: 3, fog: 5 },
  ambience: { bed: ['highWind', 'farFalls'], birds: 0.6, insects: 0.1, night: 'wind', wind: 0.8, music: 'sky-islands' },
  live: 'biome-isles',
});
