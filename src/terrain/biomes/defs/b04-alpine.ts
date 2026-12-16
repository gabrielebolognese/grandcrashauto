import { GIANT_RULES } from '../../giants/models';
import { BIOME, SURF } from '../../gen/codes';
import { mix, sstep } from '../../gen/noise';
import { megaMountains, rgb } from '../../gen/relief';
import { temperateShade } from '../../gen/temperate';
import { defineBiome } from '../define';
import { GROUND_STYLES, type GenSample, type ShadeIn, type ShadeOut } from '../types';

/**
 * B04 · Alpine peaks · ring 1 (dramatic). W06 relief (2026-12-16): a 600 m plateau with `megaMountains(g, 5000,
 * 14000)` ranges (2–5 km, rare 6 km needles), U-shaped valleys from the W01 valley mask (floors 600–1,400 m, rivers
 * cut gorges in them), the snow line at 2,200 m, glacier ice in the hollows above 3 km, scree and rock above the tree
 * line. The rest of B04 (resort, cable car, dam, scatter, sky, ambience) is the B04 task.
 */

const ICE = GROUND_STYLES.indexOf('ice');
const C = {
  meadow: rgb(0x8fb86a),
  meadowDry: rgb(0xa9b47a),
  pine: rgb(0x3d5e44),
  larch: rgb(0xa8b04a),
  scree: rgb(0xa7a196),
  rock: rgb(0x8e8a86),
  rockDark: rgb(0x5f5c5a),
  glacier: rgb(0xbfe6f0),
};

/** Alpine land: plateau + mega ranges, valleys from the W01 valley mask, faded near seas / the flat zones. */
export function alpineHeight(g: GenSample): number {
  const n = g.n;
  const base = 600 + 170 * n.fbm(g.wx / 4200 + 1.7, g.wz / 4200 - 6.1, 3) + 18 * n.fbm(g.ax / 230 + 4.4, g.az / 230 - 9.2, 2);
  const m = megaMountains(g, 5000, 14000);
  // glacial U-valleys along the long-valley noise (floors 600–1,400 m: the valley never fully flattens a massif)
  const v = g.valley;
  const vf = 0.14 + 0.86 * v * v * (3 - 2 * v);
  // the ranges fade toward seas (a 5 km wall at the shore reads wrong) and the city / airport (a forced alpine world)
  const fade = sstep(150, 2600, g.c) * sstep(1500, 9000, g.flat);
  const plate = sstep(0, 1200, g.c) * sstep(300, 3000, g.flat);
  return 1 + (base - 1) * plate + m * vf * fade;
}

/** Montane meadows and pines below the tree line (~2 km), scree and rock above, glacier ice above 3 km. */
export function alpineShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  temperateShade(g, s, out);
  const h = s.h;
  if (h < 650) return;
  const n = g.n;
  const ny = s.ny;
  const jit = s.jit;
  const tl = 2000 + 140 * n.n(g.ax / 700 + 2.2, g.az / 700 - 5.5) + (jit - 0.5) * 70;
  // montane base: meadow / larch / pine patches by noise and moisture-ish tone
  const pf = n.fbm(g.ax / 900 + 3.3, g.az / 900 - 1.1, 2);
  const forest = sstep(-0.05, 0.3, pf) * (1 - sstep(tl - 260, tl, h)) * sstep(0.7, 0.86, ny);
  const larch = sstep(tl - 500, tl - 150, h) * forest;
  let r = mix(C.meadow[0], C.meadowDry[0], sstep(0.3, -0.3, pf));
  let gg = mix(C.meadow[1], C.meadowDry[1], sstep(0.3, -0.3, pf));
  let b = mix(C.meadow[2], C.meadowDry[2], sstep(0.3, -0.3, pf));
  r = mix(r, mix(C.pine[0], C.larch[0], larch / Math.max(1e-3, forest)), forest * 0.9);
  gg = mix(gg, mix(C.pine[1], C.larch[1], larch / Math.max(1e-3, forest)), forest * 0.9);
  b = mix(b, mix(C.pine[2], C.larch[2], larch / Math.max(1e-3, forest)), forest * 0.9);
  // above the tree line: alpine turf → scree
  const sc = sstep(tl, tl + 600, h) * 0.85;
  r = mix(r, C.scree[0], sc);
  gg = mix(gg, C.scree[1], sc);
  b = mix(b, C.scree[2], sc);
  // rock: steep faces everywhere, everything high (snow is the shader's: above 2.2 km on gentle slopes)
  const rk = sstep(0.25, 0.75, n.n(g.ax / 110 + 4.4, g.az / 110 - 2.2) * 0.5 + 0.5 + (jit - 0.5) * 0.3);
  const rockW = Math.max(1 - sstep(0.58, 0.8, ny), sstep(3200, 3900, h) * (1 - sstep(0.86, 0.96, ny)));
  r = mix(r, mix(C.rock[0], C.rockDark[0], rk), rockW);
  gg = mix(gg, mix(C.rock[1], C.rockDark[1], rk), rockW);
  b = mix(b, mix(C.rock[2], C.rockDark[2], rk), rockW);
  // glaciers: gentle hollows above ~3 km (blue ice where the snow thins on the steeper parts)
  const gl = sstep(2900, 3250, h + (jit - 0.5) * 120) * sstep(0.74, 0.86, ny) * sstep(-0.2, 0.25, n.n(g.ax / 1400 - 7.7, g.az / 1400 + 3.1));
  r = mix(r, C.glacier[0], gl);
  gg = mix(gg, C.glacier[1], gl);
  b = mix(b, C.glacier[2], gl);
  // blend over today's colours from the foothills up
  const w = sstep(650, 1000, h);
  out.r = mix(out.r, r, w);
  out.g = mix(out.g, gg, w);
  out.b = mix(out.b, b, w);
  if (w > 0.5) {
    if (gl > 0.5) {
      out.cover = BIOME.ice;
      out.surf = SURF.snow;
      out.style = ICE;
    } else if (rockW > 0.5) {
      out.cover = BIOME.rock;
      out.surf = SURF.rock;
    } else if (sc > 0.45) {
      out.cover = BIOME.rockyHills;
      out.surf = SURF.gravel;
    } else if (forest > 0.5) {
      out.cover = BIOME.pine;
      out.surf = SURF.grass;
    } else {
      out.cover = BIOME.alpine;
      out.surf = SURF.grass;
    }
  }
}

export default defineBiome({
  id: 'B04',
  key: 'alpine',
  name: 'Alpine peaks',
  icon: '🏔️',
  ring: 1,
  homeBearingDeg: 0,
  weight: 1,
  relief: { min: 300, max: 6000 },
  farColor: 0xb8c2d4,
  palette: { rock: 0x5f5c5a, snow: 0xf4f7fb, scree: 0xa7a196, meadow: 0x8fb86a, glacier: 0xbfe6f0 },
  height: alpineHeight,
  shade: alpineShade,
  snowLine: 2200,
  shore: 'cliff',
  // fewer noise seas inside the massifs (the ranges need room)
  seas: 0.6,
  // W04 granite sentinels (800 m needles, D03 topple)
  giants: [GIANT_RULES.sentinel],
});
