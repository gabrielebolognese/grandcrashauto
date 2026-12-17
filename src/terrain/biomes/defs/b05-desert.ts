import { BIOME, SURF } from '../../gen/codes';
import { DESERT_SITES, craterOffset, desertSitesAt, minePitDepth } from '../../gen/desertSites';
import { mix, sstep } from '../../gen/noise';
import { notchShade } from '../../gen/notchCache';
import { buttes, canyon, plateau, rgb, strataColor, terraces, type RGB } from '../../gen/relief';
import { defineBiome } from '../define';
import { GROUND_STYLES, type GenSample, type ModelPart, type ShadeIn, type ShadeOut } from '../types';

/**
 * B05 · Red desert & canyons · ring 1 (dramatic). W06 relief (2026-12-16): an orange sand plain (~420 m) under table
 * land raised 560–760 m with terraced (45 m strata) edges, mesas and buttes on top, and canyons 1 km deep with
 * 250–700 m floors cut through it (own warped zero-lines + every W01 river), banded strata walls (W06 `strataColor`),
 * canyons darkened by depth so a dark line reads from far away.
 * B05 (2026-12-17): blinding white SALT BASINS (gen/desertSites.ts: 6–25 km ellipses flattened to a constant floor,
 * ±0.3 m crust, a dead-straight road along the long axis, ground style 'salt' = polygon crust), terraced OPEN-PIT
 * MINES (7 benches × 43 m, spiral haul ramp, a flat pad round the rim), meteor CRATERS; scatter = sagebrush, pillar
 * cacti (3 arms, topple), spike yuccas, red boulders, hoodoos 10–40 m (collapse into 3 blocks: the live module),
 * wind pumps; sky / fog / dust motes / weather / ambience / road style / landmarks (radio dish, Balanced Rock).
 * Live module: src/features/biome-desert (mine blasts, tumbleweeds, haboob, salt road stop, Arch Gauntlet).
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
  salt: rgb(0xece6da),
  saltDust: rgb(0xd9cbb4),
  road: rgb(0x6a625c),
  dirt: rgb(0xb06a42),
};
const STRATA: RGB[] = [P.redRock, P.cream, P.rust, P.redRock, P.maroon, rgb(0xc8693c), P.cream, P.rust];
const TMP: RGB = [0, 0, 0];
const SALT_STYLE = GROUND_STYLES.indexOf('salt');
const MC = DESERT_SITES.mine;
const BC = DESERT_SITES.basin;

/** The plain's regional base (m): the floor every relief term stands on. */
const plainOf = (g: GenSample): number => 420 + 140 * g.n.fbm(g.wx / 9000 + 3.3, g.wz / 9000 - 1.1, 3);

/** The smooth table-land surface (no terraces / mesas / canyons): the canyon floor and the depth shading follow it. */
export function desertRef(g: GenSample): number {
  const n = g.n;
  const S = desertSitesAt(g.ax, g.az, g.seed, n);
  let plain = plainOf(g);
  const top = 560 + 200 * n.n(g.ax / 11000 + 5.5, g.az / 11000 - 2.2);
  const fade = sstep(300, 5000, g.c) * sstep(1200, 7000, g.flat) * S.relief;
  const plate = sstep(0, 2500, g.c) * sstep(300, 3000, g.flat);
  if (S.basinW > 0) plain += (S.floorY - plain) * S.basinW;
  return 1 + (plain + plateau(g, top, 0.06, 7500, -0.05) * fade - 1) * plate;
}

/** Red desert land: plain + terraced table land + mesas + buttes − canyons; salt basins, mine pits, craters; faded
 *  near seas and the flat zones. */
export function desertHeight(g: GenSample): number {
  const n = g.n;
  const S = desertSitesAt(g.ax, g.az, g.seed, n);
  const plain = plainOf(g);
  const plTop = 560 + 200 * n.n(g.ax / 11000 + 5.5, g.az / 11000 - 2.2);
  const pl = plateau(g, plTop, 0.06, 7500, -0.05);
  // mesas on the plain and the table land: islands of +170–350 m
  const ms = n.fbm(g.wx / 2100 + 9.1, g.wz / 2100 - 4.4, 3);
  const mesa = sstep(0.3, 0.36, ms) * (170 + 180 * (0.5 + 0.5 * n.n(g.ax / 3000 + 1.1, g.az / 3000 - 7.3)));
  // B05: salt basins, mine pads and craters keep the land around them low and open (no mesas / canyons)
  const fade = sstep(300, 5000, g.c) * sstep(1200, 7000, g.flat) * S.relief;
  let top = plain + terraces((pl + mesa) * fade, 45, 0.85);
  // buttes: flat-topped towers 120–320 m on the plain (fewer on the table land)
  top += buttes(g, 1700, 0.22, 120, 320, 70, 190) * fade * (1 - 0.6 * sstep(80, 300, pl));
  // low dunes on the open sand
  const open = 1 - sstep(5, 60, pl + mesa);
  if (open > 0) top += open * 9 * Math.max(0, n.fbm(g.ax / 160 + 2.7, g.az / 90 - 1.9, 2) + 0.25);
  // canyons: 0.8–1 km deep (≤ the table-land height), floors 250–700 m wide, walls 0.85
  const ref = plain + pl * fade;
  const cut = canyon(g, 1000, 520, 0.85, top, undefined, ref) * fade;
  let h = top - cut;
  // B05 salt basin: a constant floor, ±0.3 m crust (dead flat along the road)
  let base = plain;
  if (S.basinW > 0) {
    const crust = 0.3 * n.n(g.ax / 55 + 1.7, g.az / 55 - 3.3) * sstep(BC.roadHalf + 4, BC.roadHalf + 30, S.roadD);
    h += (S.floorY + crust - h) * S.basinW;
    base += (S.floorY - base) * S.basinW;
  }
  // B05 open-pit mine: a flat pad 260 m round the rim, then 7 benches down (spiral haul ramp)
  if (S.mine) {
    const M = S.mine;
    const padW = 1 - sstep(M.R + MC.pad, M.R + MC.pad + MC.padFade, S.mineD);
    if (padW > 0) h += (base - h) * padW;
    if (S.mineD < M.R) h = Math.min(h, base - minePitDepth(M, S.mineD, S.mineA));
  }
  // B05 meteor crater: bowl + raised rim
  if (S.crater) h += craterOffset(S.crater, S.craterD);
  // near seas / the city: back to low, gentle ground
  const plate = sstep(0, 2500, g.c) * sstep(300, 3000, g.flat);
  return 1 + (h - 1) * plate;
}

/** Orange sand, sage flats, banded strata on every wall, desert varnish streaks, dark canyon depths; white salt
 *  basins with a dark straight road, the mine's dusty pad and grey benches, the crater's scorched bowl. */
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
  const S = desertSitesAt(ax, az, g.seed, n); // after desertRef (same scratch, same point)
  const raised = sstep(20, 80, h - plainOf(g)) * (1 - S.basinW);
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
  const deep = sstep(60, 900, ref - h) * (S.mine ? sstep(S.mine.R * 0.6, S.mine.R + 200, S.mineD) : 1);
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
  let cover: number = rockW > 0.5 ? BIOME.rock : BIOME.desert;
  let surf: number = rockW > 0.5 ? SURF.rock : SURF.sand;
  let style = -1;
  // B05 salt basin: blinding white crust (polygons in the ground shader), a dusty rim, the dark road down the middle
  if (S.basinW > 0.01) {
    const w = sstep(0.0, 0.6, S.basinW);
    const crust = 0.92 + 0.08 * n.n(ax / 140 + 3.1, az / 140 - 0.7) + 0.04 * (s.jit - 0.5);
    r = mix(r, mix(P.saltDust[0], P.salt[0] * crust, S.basinW), w);
    gg = mix(gg, mix(P.saltDust[1], P.salt[1] * crust, S.basinW), w);
    b = mix(b, mix(P.saltDust[2], P.salt[2] * crust, S.basinW), w);
    if (S.basinW > 0.5) {
      cover = BIOME.salt;
      surf = SURF.sand;
      style = SALT_STYLE;
    }
    // the salt highway: asphalt with a dusty shoulder (the live module draws its lines + the stop)
    if (S.roadD < BC.roadHalf + 6 && S.basinW > 0.3) {
      const k = (1 - sstep(BC.roadHalf - 1, BC.roadHalf + 1.5, S.roadD)) * sstep(0.3, 0.6, S.basinW);
      const sh = (1 - sstep(BC.roadHalf + 1, BC.roadHalf + 6, S.roadD)) * sstep(0.3, 0.6, S.basinW) * 0.5;
      r = mix(mix(r, P.saltDust[0], sh), P.road[0], k);
      gg = mix(mix(gg, P.saltDust[1], sh), P.road[1], k);
      b = mix(mix(b, P.saltDust[2], sh), P.road[2], k);
      if (k > 0.5) {
        cover = BIOME.road;
        surf = SURF.asphalt;
        style = 0;
      }
    }
  }
  // B05 mine: a dusty pad, grey-ochre benches, haul ramps darker
  if (S.mine && S.mineD < S.mine.R + MC.pad + MC.padFade) {
    const M = S.mine;
    const pad = 1 - sstep(M.R + MC.pad * 0.6, M.R + MC.pad + MC.padFade * 0.5, S.mineD);
    const pit = 1 - sstep(M.R - 30, M.R + 10, S.mineD);
    const benchT = n.n(ax / 60 + 0.3, az / 60 - 4.4) * 0.5 + 0.5;
    r = mix(r, mix(0xb8, 0x9a, benchT), pad * 0.7);
    gg = mix(gg, mix(0x9a, 0x84, benchT), pad * 0.7);
    b = mix(b, mix(0x84, 0x74, benchT), pad * 0.7);
    if (pit > 0) {
      // fresh-cut benches: banded grey / ochre / copper-green strata
      const band = (h % 86) / 86;
      const cu = sstep(0.62, 0.8, n.n(ax / 90 - 6.6, az / 90 + 2.5)) * 0.5;
      r = mix(r, mix(mix(0x9b, 0xb2, band), 0x6f, cu), pit * 0.85);
      gg = mix(gg, mix(mix(0x8e, 0x92, band), 0x9a, cu), pit * 0.85);
      b = mix(b, mix(mix(0x86, 0x76, band), 0x88, cu), pit * 0.85);
      cover = BIOME.rockyHills;
      surf = SURF.gravel;
    } else if (pad > 0.5) {
      cover = BIOME.rockyHills;
      surf = SURF.gravel;
    }
  }
  // B05 crater: scorched glassy bowl, ejecta lighter on the rim
  if (S.crater && S.craterD < S.crater.R * 1.6) {
    const C = S.crater;
    const x = S.craterD / C.R;
    const bowl = 1 - sstep(0.8, 1.0, x);
    const ej = sstep(0.85, 1.05, x) * (1 - sstep(1.1, 1.6, x));
    r = mix(mix(r, 0x7a, bowl * 0.55), 0xe0, ej * 0.3);
    gg = mix(mix(gg, 0x5c, bowl * 0.55), 0xb4, ej * 0.3);
    b = mix(mix(b, 0x4c, bowl * 0.55), 0x90, ej * 0.3);
  }
  out.r = r;
  out.g = gg;
  out.b = b;
  out.cover = cover;
  out.surf = surf;
  if (style >= 0) out.style = style;
}

// ─────────────────────────────── scatter masks (pure) ───────────────────────────────

/** 0..1: open desert ground (not a salt basin, not the mine's pad / pit, not the crater bowl). */
function openGround(g: GenSample): number {
  const S = desertSitesAt(g.ax, g.az, g.seed, g.n);
  let m = 1 - sstep(0.02, 0.25, S.basinW);
  if (S.mine) m *= sstep(S.mine.R + MC.pad, S.mine.R + MC.pad + MC.padFade, S.mineD);
  if (S.crater) m *= sstep(S.crater.R * 0.9, S.crater.R * 1.2, S.craterD);
  return m;
}
/** Low sand (the plain, canyon floors, mesa tops) vs. rock: the shade's own rock weight, roughly. */
const sandy = (g: GenSample, h: number, ny: number): number => sstep(0.86, 0.95, ny) * (1 - 0.7 * sstep(30, 90, h - plainOf(g)) * (1 - sstep(0.95, 0.99, ny)));
function sageMask(g: GenSample, h: number, ny: number): number {
  const p = sstep(-0.35, 0.35, g.n.n(g.ax / 260 + 6.6, g.az / 260 - 2.1));
  return p * sandy(g, h, ny) * openGround(g);
}
function cactusMask(g: GenSample, h: number, ny: number): number {
  // stands of saguaros on the plain + canyon floors, thinner on the table land
  const p = sstep(-0.1, 0.45, g.n.n(g.ax / 700 - 1.3, g.az / 700 + 4.2));
  return p * sandy(g, h, ny) * openGround(g) * (1 - 0.6 * sstep(120, 260, h - plainOf(g)));
}
function yuccaMask(g: GenSample, h: number, ny: number): number {
  const p = sstep(0.05, 0.5, g.n.n(g.ax / 340 + 2.9, g.az / 340 + 7.7));
  return p * sandy(g, h, ny) * openGround(g);
}
/** Talus at the feet of the walls (moderate slopes) and scattered on the plain. */
const boulderMask = (g: GenSample, _h: number, ny: number): number => (0.25 + 0.75 * (1 - sstep(0.8, 0.95, ny))) * openGround(g);
function hoodooMask(g: GenSample, h: number, ny: number): number {
  // hoodoo fields: badlands patches on the plain and the lower steps
  const p = sstep(0.32, 0.55, g.n.fbm(g.ax / 1400 + 3.7, g.az / 1400 - 8.3, 2));
  return p * sstep(0.84, 0.93, ny) * openGround(g) * (1 - sstep(200, 420, h - plainOf(g)));
}
/** Mesa-top observatories: high on the table land, on open flat rock. */
const obsAccept = (g: GenSample, h: number): boolean => h - plainOf(g) > 150 && openGround(g) > 0.9;
function pumpAccept(g: GenSample, h: number): boolean {
  return openGround(g) > 0.9 && h - plainOf(g) < 40 && g.n.n(g.ax / 2400 - 9.9, g.az / 2400 + 1.2) > 0.1;
}

const CACTUS = 0x6f8a4c;
const SAGE = 0x9aa57a;

/** Spike yucca: a short shaggy trunk, a ball of stiff blades, a cream flower stalk. */
function yuccaParts(): ModelPart[] {
  const parts: ModelPart[] = [{ prim: 'cyl', size: [0.16, 0.22, 0.9], color: 0x6e5a44, seg: 6, jitter: 0.2 }];
  for (let k = 0; k < 12; k++) {
    const a = (k / 12) * Math.PI * 2 + (k % 2) * 0.26;
    const tilt = 0.35 + (k % 3) * 0.32;
    parts.push({ prim: 'cone', size: [0.07, 1.25], at: [0, 0.85, 0], rot: [Math.sin(a) * tilt, 0, -Math.cos(a) * tilt], color: k % 2 ? 0x7d9256 : 0x8aa05e, seg: 3, minor: k >= 8 });
  }
  parts.push({ prim: 'cyl', size: [0.03, 0.04, 1.6], at: [0, 1.1, 0], color: 0x8a7a52, seg: 4, minor: true });
  parts.push({ prim: 'blob', size: [0.16, 0.45, 0.16], at: [0, 2.55, 0], color: 0xf0e8c8, minor: true });
  return parts;
}

/** A wind pump: four splayed steel legs, a platform, the vane wheel and its tail. */
function windpumpParts(): ModelPart[] {
  const parts: ModelPart[] = [];
  const H = 9;
  for (let k = 0; k < 4; k++) {
    const sx = k & 1 ? 1 : -1;
    const sz = k & 2 ? 1 : -1;
    parts.push({ prim: 'cyl', size: [0.06, 0.08, H + 0.4], at: [sx * 1.3, 0, sz * 1.3], rot: [sz * 0.13, 0, -sx * 0.13], color: 0x8a8e92, seg: 4 });
  }
  for (const y of [2.6, 5.4]) parts.push({ prim: 'box', size: [2.4 - y * 0.17, 0.08, 2.4 - y * 0.17], at: [0, y, 0], color: 0x7a7e82, minor: true });
  parts.push({ prim: 'box', size: [0.9, 0.2, 0.9], at: [0, H, 0], color: 0x6a6e72 });
  parts.push({ prim: 'torus', size: [1.5, 0.07], at: [0, H + 0.6, 0.55], color: 0xc8ccd0, seg: 14 });
  for (let k = 0; k < 6; k++) parts.push({ prim: 'box', size: [0.34, 1.45, 0.04], at: [Math.sin((k / 6) * Math.PI * 2) * 0.75, H + 0.6 + Math.cos((k / 6) * Math.PI * 2) * 0.75, 0.55], rot: [0, 0, -(k / 6) * Math.PI * 2], color: 0xd8dce0, minor: k % 2 === 1 });
  parts.push({ prim: 'box', size: [0.05, 0.9, 1.6], at: [0, H + 0.6, -1.3], color: 0xb84a32 });
  parts.push({ prim: 'cyl', size: [0.05, 0.05, H], at: [0.2, 0, 0], color: 0x5a5e62, seg: 3, minor: true });
  return parts;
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
  palette: {
    rock: 0x9c4423,
    sand: 0xd98a4e,
    wetSand: 0xb9703c,
    redRock: 0xb5532f,
    rust: 0x9c4423,
    maroon: 0x6e3424,
    cream: 0xe8b98a,
    dune: 0xe3a066,
    sage: SAGE,
    salt: 0xece6da,
    varnish: 0x4a2f25,
    cactus: CACTUS,
    asphalt: 0x6a625c,
    dirtTrack: 0xb06a42,
  },
  height: desertHeight,
  shade: desertShade,
  snowLine: null,
  shore: 'salt',
  rivers: 1.5,
  lakes: 0.2,
  seas: 0.4,
  water: { shallow: 0x4aa6a0, mid: 0x2d7e86, deep: 0x1b5a66, foam: 0xf3e6d2, waves: 0.8 },
  models: {
    // pillar cactus 4–12 m: a ribbed column, three arms (builders/cactus.ts); topples, stiff (rock material: no sway)
    cactus: { builder: 'cactus', mat: 'rock', lods: 3, height: 9, breaks: 'topple', collider: 'trunk', tough: 1.2 },
    // sagebrush: a low silver-green mound
    sage: {
      mat: 'foliage',
      height: 1.1,
      breaks: 'pop',
      parts: [
        { prim: 'blob', size: [0.85, 0.55, 0.8], at: [0, 0.45, 0], color: SAGE, jitter: 0.45 },
        { prim: 'blob', size: [0.6, 0.45, 0.55], at: [0.55, 0.4, 0.3], color: 0x8a9670, jitter: 0.45 },
        { prim: 'blob', size: [0.5, 0.4, 0.5], at: [-0.45, 0.35, -0.35], color: 0xa8b088, jitter: 0.4, minor: true },
      ],
    },
    yucca: { mat: 'foliage', height: 2.6, breaks: 'pop', parts: yuccaParts() },
    // hoodoo 10–40 m: soft stacked strata pinched under a dark caprock (builders/hoodoo.ts); collapses in 3 blocks
    hoodoo: { builder: 'hoodoo', mat: 'rock', height: 20, breaks: 'collapse', collider: 'hull', tough: 3 },
    windpump: { mat: 'solid', height: 11, breaks: 'squash', collider: 'box', tough: 1.5, parts: windpumpParts() },
    // a mesa-top observatory: white dome on a drum, the shutter slit, an annex and a mast
    observatory: {
      mat: 'solid',
      height: 12,
      breaks: 'squash',
      collider: 'box',
      tough: 2.5,
      parts: [
        { prim: 'cyl', size: [5.6, 5.8, 5], color: 0xe8e2d4, seg: 16 },
        { prim: 'sphere', size: [5.6, 5.6, 5.6], at: [0, 5, 0], color: 0xf4f2ee, seg: 14 },
        { prim: 'box', size: [1.5, 5.6, 0.5], at: [0, 7.4, 4.6], rot: [-0.55, 0, 0], color: 0x2a2e36 },
        { prim: 'box', size: [7, 3.2, 5], at: [8.2, 1.6, 0], color: 0xd8d0c0 },
        { prim: 'box', size: [7.4, 0.3, 5.4], at: [8.2, 3.3, 0], color: 0x9c4423, minor: true },
        { prim: 'cyl', size: [0.08, 0.1, 6], at: [10.5, 3.3, 1.5], color: 0x8c9096, seg: 4, minor: true },
      ],
    },
    trough: {
      mat: 'solid',
      height: 1,
      breaks: 'shatter',
      parts: [
        { prim: 'cyl', size: [1.4, 1.4, 0.8], color: 0x8a8e92, seg: 12 },
        { prim: 'cyl', size: [1.3, 1.3, 0.05], at: [0, 0.68, 0], color: 0x3a6a78, seg: 12 },
      ],
    },
  },
  scatter: [
    // 0 · sagebrush on the sand (fine, 300 m)
    { model: 'sage', density: 30, mask: sageMask, scale: [0.6, 1.5], yScale: [0.8, 1.2], tints: [0xffffff, 0xe8f0e0, 0xf4ecd8, 0xd8e0c8], radius: 300, breaks: 'pop', slope: [0.86, 1.01] },
    // 1 · pillar cacti 4–12 m (three LODs: they stand out against the sky)
    { model: 'cactus', density: 1.6, mask: cactusMask, scale: [0.45, 1.35], yScale: [0.9, 1.15], tints: [0xffffff, 0xe8f0dc, 0xd8e4c8, 0xf0ecd0], radius: 1500, breaks: 'topple', collider: 'trunk', shadow: true, slope: [0.88, 1.01], clear: 9 },
    // 2 · spike yuccas
    { model: 'yucca', density: 4, mask: yuccaMask, scale: [0.7, 1.4], tints: [0xffffff, 0xeef2e0, 0xf8f0d8], radius: 420, breaks: 'pop', slope: [0.86, 1.01] },
    // 3 · red boulders: talus under the walls, a few on the plain
    { model: 'boulder', density: 2.2, grid: 'coarse', mask: boulderMask, scale: [0.6, 2.8], yScale: [0.6, 1.0], tints: [0xffb08a, 0xf09a78, 0xffc8a0, 0xd88a6a], radius: 1100, breaks: 'shatter', collider: 'hull', slope: [0.5, 1.01], sink: 0.4, tilt: 0.3 },
    // 4 · hoodoo fields (10–40 m stone chimneys)
    { model: 'hoodoo', density: 0.9, grid: 'coarse', mask: hoodooMask, scale: [0.5, 2], yScale: [0.85, 1.2], tints: [0xffffff, 0xf8e4d4, 0xffeedc, 0xe8d0c0], radius: 2600, breaks: 'collapse', collider: 'hull', shadow: true, slope: [0.84, 1.01], sink: 0.8, clear: 14 },
  ],
  clusters: [
    // wind pumps over a stock trough on the open plain
    { id: 'windpump', chance: 0.012, footprint: 7, flatTol: 2, accept: pumpAccept, parts: [{ model: 'windpump', at: [0, 0] }, { model: 'trough', at: [3.6, 1.2] }] },
    // mesa-top observatories (W05 data names it; a cluster stands in)
    { id: 'observatory', chance: 0.006, footprint: 14, flatTol: 2.5, accept: obsAccept, parts: [{ model: 'observatory', at: [0, 0] }] },
  ],
  // W05: + BIOME_LANDMARKS' rock arches / needles / radio masts: the radio telescope "Ear of the Plain", Balanced Rock
  landmarks: [
    { type: 'radioDish', weight: 2 },
    { type: 'balancedRock', weight: 1 },
  ],
  structures: [
    { id: 'desert.basin', family: 'B05', note: 'gen/desertSites.ts: salt basins (30 km cells, 70 %), the straight salt highway + its gas station (S07 chain site), diner and motel: src/features/biome-desert' },
    { id: 'desert.mine', family: 'B05', note: 'open-pit mine (18 km cells, 65 %): 1.4 km, 7 benches × 43 m, spiral haul ramp, crusher, conveyor, explosives store, haul trucks; blast lines every 5 game minutes' },
    { id: 'desert.crater', family: 'B05', note: 'meteor crater (36 km cells, 45 %): 0.9–1.5 km bowl with a raised rim' },
    { id: 'desert.launchSite', family: 'B05', note: 'S12 rocket launch site (T5: place.rocket biomes include desert; asked B05-b), weight 3 here', weight: 3 },
    { id: 'desert.ghostTown', family: 'B05', note: 'B05-b ghost town on 75 % of the salt highways (src/features/biome-desert/ghosttown.ts, ±0.45 a along the road, opposite the stop)' },
  ],
  fauna: [{ species: 'hawk', herdsPerKm2: 0.05, size: [1, 3] }, { species: 'coyote', herdsPerKm2: 0.1, size: [1, 4] }],
  // R02 (T5): sun-bleached asphalt, white edge lines, red dirt tracks, cattle guards, wooden power poles, no guardrails
  road: { id: 'desert', name: 'Desert highway', icon: '🏜️', surface: 0x6a625c, centre: 'yellow', edge: 'white', barrier: 'none', bridge: 'girder', structure: 0xb06a42, lamps: 'none', dirt: 0xb06a42, cattleGuards: true, poles: 'wood', shimmer: true },
  // W07: deep blue zenith, warm peach horizon, crimson sunsets, blazing stars (the Milky Way shows whenever it's clear)
  sky: { zenith: 0x2f6fc4, horizon: 0xf3c9a0, haze: 0xe2b48a, sun: 0xfff0d0, glow: 0xff6a3d, tintStrength: 0.5, fogFarMul: 1.3, starsMul: 1.5, nightDim: 0.16, edge: 0.6 },
  fog: { color: 0xe2b48a, distanceMul: 1.3, ground: 0 },
  // drifting dust motes
  particles: { kind: 'dust', density: 0.3 },
  weather: { clear: 55, fewClouds: 20, cloudy: 6, overcast: 2, lightRain: 1, storm: 3, fog: 0, snow: 0, sandstorm: 8 },
  ambience: { bed: ['desertWind'], birds: 0.2, insects: 0.3, night: 'crickets', wind: 0.7, music: 'red-horizon' },
  explosionStyle: 'default',
  live: 'biome-desert',
});
