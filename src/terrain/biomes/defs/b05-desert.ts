import { BIOME, SURF } from '../../gen/codes';
import { mix, sstep } from '../../gen/noise';
import { notchShade } from '../../gen/notchCache';
import { buttes, canyon, plateau, rgb, strataColor, terraces, type RGB } from '../../gen/relief';
import { defineBiome } from '../define';
import type { GenSample, ShadeIn, ShadeOut } from '../types';

/**
 * B05 · Red desert & canyons · ring 1 (dramatic). W06 relief (2026-12-16): an orange sand plain (~420 m) under table
 * land raised 560–760 m with terraced (45 m strata) edges, mesas and buttes on top, and canyons 1 km deep with
 * 250–700 m floors cut through it (own warped zero-lines + every W01 river), banded strata walls (W06 `strataColor`),
 * canyons darkened by depth so a dark line reads from far away. The rest of B05 (scatter, mine, salt basins, sky,
 * ambience, arches gauntlet) is the B05 task.
 */

const P = {
  redRock: rgb(0xb5532f),
  rust: rgb(0x9c4423),
  maroon: rgb(0x6e3424),
  cream: rgb(0xe8b98a),
  sand: rgb(0xd98a4e),
  dune: rgb(0xe3a066),
  sage: rgb(0x9aa57a),
  varnish: rgb(0x4a2f25),
};
const STRATA: RGB[] = [P.redRock, P.cream, P.rust, P.redRock, P.maroon, rgb(0xc8693c), P.cream, P.rust];
const TMP: RGB = [0, 0, 0];

/** The smooth table-land surface (no terraces / mesas / canyons): the canyon floor and the depth shading follow it. */
export function desertRef(g: GenSample): number {
  const n = g.n;
  const plain = 420 + 140 * n.fbm(g.wx / 9000 + 3.3, g.wz / 9000 - 1.1, 3);
  const top = 560 + 200 * n.n(g.ax / 11000 + 5.5, g.az / 11000 - 2.2);
  const fade = sstep(300, 5000, g.c) * sstep(1200, 7000, g.flat);
  const plate = sstep(0, 2500, g.c) * sstep(300, 3000, g.flat);
  return 1 + (plain + plateau(g, top, 0.06, 7500, -0.05) * fade - 1) * plate;
}

/** Red desert land: plain + terraced table land + mesas + buttes − canyons; faded near seas and the flat zones. */
export function desertHeight(g: GenSample): number {
  const n = g.n;
  const plain = 420 + 140 * n.fbm(g.wx / 9000 + 3.3, g.wz / 9000 - 1.1, 3);
  const plTop = 560 + 200 * n.n(g.ax / 11000 + 5.5, g.az / 11000 - 2.2);
  const pl = plateau(g, plTop, 0.06, 7500, -0.05);
  // mesas on the plain and the table land: islands of +170–350 m
  const ms = n.fbm(g.wx / 2100 + 9.1, g.wz / 2100 - 4.4, 3);
  const mesa = sstep(0.3, 0.36, ms) * (170 + 180 * (0.5 + 0.5 * n.n(g.ax / 3000 + 1.1, g.az / 3000 - 7.3)));
  const fade = sstep(300, 5000, g.c) * sstep(1200, 7000, g.flat);
  let top = plain + terraces((pl + mesa) * fade, 45, 0.85);
  // buttes: flat-topped towers 120–320 m on the plain (fewer on the table land)
  top += buttes(g, 1700, 0.22, 120, 320, 70, 190) * fade * (1 - 0.6 * sstep(80, 300, pl));
  // low dunes on the open sand
  const open = 1 - sstep(5, 60, pl + mesa);
  if (open > 0) top += open * 9 * Math.max(0, n.fbm(g.ax / 160 + 2.7, g.az / 90 - 1.9, 2) + 0.25);
  // canyons: 0.8–1 km deep (≤ the table-land height), floors 250–700 m wide, walls 0.85
  const ref = plain + pl * fade;
  const cut = canyon(g, 1000, 520, 0.85, top, undefined, ref) * fade;
  const h = top - cut;
  // near seas / the city: back to low, gentle ground
  const plate = sstep(0, 2500, g.c) * sstep(300, 3000, g.flat);
  return 1 + (h - 1) * plate;
}

/** Orange sand, sage flats, banded strata on every wall, desert varnish streaks, dark canyon depths. */
export function desertShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  const h = s.h;
  const ny = s.ny;
  const ax = g.ax;
  const az = g.az;
  // sand base: dunes, orange sand, sage flats
  let r = P.sand[0];
  let gg = P.sand[1];
  let b = P.sand[2];
  const du = sstep(-0.2, 0.45, n.n(ax / 420 + 1.3, az / 420 - 2.9)) * 0.6;
  r = mix(r, P.dune[0], du);
  gg = mix(gg, P.dune[1], du);
  b = mix(b, P.dune[2], du);
  const sg = sstep(0.25, 0.6, n.n(ax / 1300 - 4.1, az / 1300 + 8.8)) * 0.4 * sstep(0.9, 0.97, ny);
  r = mix(r, P.sage[0], sg);
  gg = mix(gg, P.sage[1], sg);
  b = mix(b, P.sage[2], sg);
  // rock: walls and steps show banded strata; flat table tops keep a rusty caprock dusted with sand
  const ref = desertRef(g);
  const raised = sstep(20, 80, h - (420 + 140 * n.fbm(g.wx / 9000 + 3.3, g.wz / 9000 - 1.1, 3)));
  const steep = 1 - sstep(0.6, 0.86, ny);
  const rockW = Math.max(steep, raised * 0.55);
  if (rockW > 0.01) {
    strataColor(h, STRATA, TMP, 9 * n.n(ax / 650 + 3.3, az / 650 - 1.7), 38);
    let rr = TMP[0];
    let rg = TMP[1];
    let rb = TMP[2];
    // desert varnish: dark streaks down the walls
    const vs = sstep(0.35, 0.85, n.n(ax / 21 + 7.1, az / 21 - 2.3)) * steep * 0.45;
    rr = mix(rr, P.varnish[0], vs);
    rg = mix(rg, P.varnish[1], vs);
    rb = mix(rb, P.varnish[2], vs);
    // flat tops: caprock with drifted sand
    const capT = (1 - steep) * 0.45;
    rr = mix(rr, P.rust[0], capT * 0.6);
    rg = mix(rg, P.rust[1], capT * 0.6);
    rb = mix(rb, P.rust[2], capT * 0.6);
    r = mix(r, rr, rockW);
    gg = mix(gg, rg, rockW);
    b = mix(b, rb, rockW);
  }
  // canyon depths darken (even on coarse tiles: a dark line reads from far away), a cool shadow tint
  const deep = sstep(60, 900, ref - h);
  if (deep > 0) {
    const k = 1 - 0.42 * deep;
    r *= k * 0.96;
    gg *= k;
    b *= k * (1 + 0.1 * deep);
  }
  // W06 cave mouths: the slot walls and floor sink into shadow
  const cave = notchShade(ax, az, g.seed);
  if (cave > 0) {
    const k = 1 - 0.78 * cave;
    r *= k;
    gg *= k;
    b *= k * 1.05;
  }
  out.r = r;
  out.g = gg;
  out.b = b;
  if (rockW > 0.5) {
    out.cover = BIOME.rock;
    out.surf = SURF.rock;
  } else {
    out.cover = BIOME.desert;
    out.surf = SURF.sand;
  }
}

export default defineBiome({
  id: 'B05',
  key: 'desert',
  name: 'Red desert',
  icon: '🏜️',
  ring: 1,
  homeBearingDeg: 100,
  weight: 1,
  relief: { min: 200, max: 1400 },
  farColor: 0xc7774c,
  palette: { rock: 0x9c4423, sand: 0xd98a4e, wetSand: 0xb9703c, redRock: 0xb5532f, cream: 0xe8b98a },
  height: desertHeight,
  shade: desertShade,
  snowLine: null,
  rivers: 1.5,
  lakes: 0.2,
  seas: 0.4,
  // bare rock and sand until the B05 task brings its cacti / sage / hoodoos (no temperate forests on red sand)
  scatter: [],
});
