import { CONFIG } from '../../config';
import { BIOMES } from '../biomes/registry';
import { newBiomeMix, sampleBiome, weightOf } from '../gen/field';
import { coastDistance, lakeLevelAt } from '../gen/height';
import { sstep } from '../gen/noise';
import { newRiverInfo, riverAt } from '../gen/river';
import { rootAzimuth, TITAN, titanCandidate, titanName, type TitanCand } from './lattice';
import { BRIDGE, bridgeRootEnd, KIND_BRIDGE, KIND_STUMP, landmarkCandidate, ROOTGATE, STUMP, type TitanLandmark } from './landmarks';

export { TITAN, titanGround, titanName, trunkRadius, TRUNK_TOP, rootAzimuth } from './lattice';
import { trunkRadius, TRUNK_TOP } from './lattice';
import { len2 } from '../../core/math';

/**
 * B16 · Titan trees: the titan SITES (the pure lattice of lattice.ts + the W02 biome test) and per-titan layouts.
 * Main thread (it imports the biome field: never import it from a biome def, use lattice.ts there). The live module
 * src/features/biome-titans renders, collides, fells and snaps them from these records and registers the branch
 * airstrips (S02 `registerAirportSource`) from `titanLayout`. ABSOLUTE metres everywhere.
 * TODO(W04): W04's giants can adopt this lattice as the titans' GiantRule source (cell 3,500 m, chance 0.7).
 *
 * Determinism: the lattice uses `hash2(seed, i, j, salt)` (salts 4600–4640, the W04/W05 range); a layout is a pure
 * function of its site (mulberry32 from the site seed).
 */

const KEY = 'titans';
let IDX = -2;
/** The titans biome index (lazy). */
function titansIdx(): number {
  if (IDX === -2) {
    IDX = -1;
    for (let k = 0; k < BIOMES.length; k++) if (BIOMES[k].key === KEY) IDX = k;
  }
  return IDX;
}

export interface TitanSite extends TitanCand {
  city: boolean;
  eldest: boolean;
  /** Biome weight at the site (0.35..1). */
  w: number;
  name: string;
}

const MIX = newBiomeMix();
const memo = new Map<number, TitanSite | null>();
let memoSeed = NaN;
let memoForce = '';
let memoGen = 0;
/** The forced-biome key (`biome force`): the whole world may turn into titans, so the memo follows it. */
const forceKey = (): string => CONFIG.terrain.rings.force ?? '';
/** Bumps whenever the site memo is cleared (seed / forced biome change): live modules rescan. */
export function titanMemoGen(): number {
  return memoGen;
}
const cellKey = (i: number, j: number) => (i + 400000) * 1000000 + (j + 400000);
/** B16-b: accepted landmarks per lattice cell (cleared with the titan memo). */
const lmMemo = new Map<number, TitanLandmarkSite | null>();

function checkMemo(seed: number): void {
  const fk = forceKey();
  if (seed !== memoSeed || fk !== memoForce || memo.size > 60000 || lmMemo.size > 30000) {
    memo.clear();
    lmMemo.clear();
    memoSeed = seed;
    memoForce = fk;
    memoGen++;
  }
}

/** The titan of lattice cell (i, j), or null (memoized): the candidate if the titans biome holds its site. */
export function titanCell(i: number, j: number, seed: number): TitanSite | null {
  checkMemo(seed);
  const mk = cellKey(i, j);
  const got = memo.get(mk);
  if (got !== undefined) return got;
  let out: TitanSite | null = null;
  const c = titanCandidate(i, j, seed);
  const idx = titansIdx();
  if (c && idx >= 0) {
    const w = weightOf(sampleBiome(c.ax, c.az, seed, MIX), idx);
    // ragged forest edge: thinning out through the border band
    if (w > 0.35 && c.edge < sstep(0.35, 0.8, w)) {
      const eldest = c.eldestRoll && w > 0.8;
      out = { ...c, city: c.cityRoll, eldest, w, name: eldest ? 'The Eldest' : titanName(c.seed) };
    }
  }
  memo.set(mk, out);
  return out;
}

/**
 * B16-b · The memoized titan of lattice cell (i, j) WITHOUT testing it: the site, null (no titan) or undefined (not
 * tested on this thread yet). Never probes the biome field (the main thread's R01 spur source, `known` queries).
 */
export function titanCellKnown(i: number, j: number, seed: number): TitanSite | null | undefined {
  if (seed !== memoSeed || forceKey() !== memoForce) return undefined;
  return memo.get(cellKey(i, j));
}

// ─────────────────────────────── B16-b: landmarks ───────────────────────────────
/** A landmark the forest holds (src/terrain/titans/landmarks.ts candidate + the biome / water test). */
export interface TitanLandmarkSite extends TitanLandmark {
  /** Lowest titans-biome weight over its footprint (≥ 0.85: its ground is shaped at full strength). */
  w: number;
}

const RIV = newRiverInfo();
/** Dry land: no sea, lake or river channel near. */
function dryAt(x: number, z: number, seed: number): boolean {
  if (coastDistance(x, z, seed) < 400) return false;
  const l = lakeLevelAt(x, z, seed);
  if (l === l) return false;
  const r = riverAt(x, z, seed, RIV);
  return !(r.d < r.halfWidth + 140);
}

const PTS: number[] = [];
function acceptLandmark(c: TitanLandmark, idx: number, seed: number): TitanLandmarkSite | null {
  // the footprint's extremes (local s along f, q along r): deep in the forest, on dry land
  PTS.length = 0;
  if (c.kind === KIND_BRIDGE) {
    const re = bridgeRootEnd(c);
    PTS.push(0, 0, c.sD + 60, 0, -c.sD - 60, 0, 0, BRIDGE.bench + 140, 0, -BRIDGE.bench - 140, re.s, re.q);
  }
  else if (c.kind === KIND_STUMP) {
    const R = c.ro + 60;
    PTS.push(0, 0, R, 0, -R, 0, 0, R, 0, -R, c.ro + STUMP.keyhole, 0);
  } else PTS.push(0, 0, ROOTGATE.road + 40, 0, -ROOTGATE.road - 40, 0, 0, ROOTGATE.span / 2, 0, -ROOTGATE.span / 2);
  let wMin = 1;
  for (let k = 0; k < PTS.length; k += 2) {
    const sx = PTS[k], q = PTS[k + 1];
    const x = c.ax + c.fx * sx + c.rx * q, z = c.az + c.fz * sx + c.rz * q;
    const w = weightOf(sampleBiome(x, z, seed, MIX), idx);
    if (w < 0.85) return null;
    if (w < wMin) wMin = w;
    if (!dryAt(x, z, seed)) return null;
  }
  return { ...c, w: wMin };
}

/** The landmark of titan lattice cell (i, j), or null (memoized; worker-safe): the candidate if the forest holds it. */
export function titanLandmarkCell(i: number, j: number, seed: number): TitanLandmarkSite | null {
  checkMemo(seed);
  const mk = cellKey(i, j);
  const got = lmMemo.get(mk);
  if (got !== undefined) return got;
  let out: TitanLandmarkSite | null = null;
  const c = landmarkCandidate(i, j, seed);
  const idx = titansIdx();
  if (c && idx >= 0) out = acceptLandmark(c, idx, seed);
  lmMemo.set(mk, out);
  return out;
}

/** The memoized landmark of cell (i, j) WITHOUT testing it (undefined = not tested on this thread yet). */
export function titanLandmarkCellKnown(i: number, j: number, seed: number): TitanLandmarkSite | null | undefined {
  if (seed !== memoSeed || forceKey() !== memoForce) return undefined;
  return lmMemo.get(cellKey(i, j));
}

/** A landmark by key ('tl-i_j'), or null. */
export function titanLandmarkByKey(key: string, seed: number): TitanLandmarkSite | null {
  const m = /^tl-(-?\d+)_(-?\d+)$/.exec(key);
  return m ? titanLandmarkCell(parseInt(m[1], 10), parseInt(m[2], 10), seed) : null;
}

/** Every titan whose axis lies in the ABSOLUTE rectangle (appends to `out`). */
export function titansInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed: number, out: TitanSite[] = []): TitanSite[] {
  const C = TITAN.cell;
  const i0 = Math.floor(minX / C), i1 = Math.floor(maxX / C);
  const j0 = Math.floor(minZ / C), j1 = Math.floor(maxZ / C);
  for (let i = i0; i <= i1; i++)
    for (let j = j0; j <= j1; j++) {
      const s = titanCell(i, j, seed);
      if (s && s.ax >= minX && s.ax <= maxX && s.az >= minZ && s.az <= maxZ) out.push(s);
    }
  return out;
}

/** A site by key ('titan-i_j'), or null. */
export function titanByKey(key: string, seed: number): TitanSite | null {
  const m = /^titan-(-?\d+)_(-?\d+)$/.exec(key);
  return m ? titanCell(parseInt(m[1], 10), parseInt(m[2], 10), seed) : null;
}

// ─────────────────────────────── layout ───────────────────────────────
export type V3 = [number, number, number];

export interface TitanLimb {
  /** Socket height (m above the base) and azimuth (rad, yaw convention: dir = (sin, 0, cos)). */
  y: number;
  az: number;
  len: number;
  /** Centreline: p0 on the trunk axis, p1 the elbow, p2 the tip (relative to the base). */
  p0: V3;
  p1: V3;
  p2: V3;
  /** Radii at p0 / p1 / p2 (m). */
  r0: number;
  r1: number;
  r2: number;
  /** Carries a limb deck / the branch airstrip. */
  deck: boolean;
  strip: boolean;
}

export interface TitanBlob {
  x: number;
  y: number;
  z: number;
  r: number;
  /** Limb index it grows on (-1 = the crown top). */
  limb: number;
  /** Squash (y radius × this). */
  sy: number;
}

export interface TitanRoot {
  az: number;
  /** Attach height on the trunk (m) and ground reach (m from the axis), thickness radius (m). */
  ya: number;
  reach: number;
  r: number;
}

export interface TitanDeck {
  kind: 'ring' | 'limb' | 'strip' | 'top';
  /** Deck top height (m above the base). */
  y: number;
  /** Ring: outer radius. Limb/strip: centre (x, z rel. base), half length along `az`, half width. */
  r: number;
  cx: number;
  cz: number;
  az: number;
  hl: number;
  hw: number;
  /** Limb index carrying it (-1 = the trunk). */
  limb: number;
}

export interface TitanBuilding {
  deck: number;
  /** Base centre (rel. the titan base), yaw, recipe 0..5, scale (m: footprint width), colour 0xRRGGBB. */
  x: number;
  y: number;
  z: number;
  yaw: number;
  recipe: number;
  s: number;
  color: number;
}

export interface TitanLayout {
  site: TitanSite;
  limbs: TitanLimb[];
  blobs: TitanBlob[];
  roots: TitanRoot[];
  decks: TitanDeck[];
  buildings: TitanBuilding[];
  /** Branch airstrip (city titans): S02 pad centre (ABSOLUTE), runway yaw, deck elevation (m, ABSOLUTE height is
   * base + y: the caller adds the base height). */
  strip: { ax: number; az: number; yaw: number; y: number; limb: number } | null;
}

/** Building recipe proportions: height / width (unit footprint 1 × 1 at scale 1). */
export const RECIPE_ASPECT = [3.6, 1.15, 2.4, 2.8, 0.75, 5.2];
const CITY_COLORS = [0xf0e8d8, 0xf6efe2, 0xeadfcf, 0xf3e3d0, 0xe8e2d8, 0xffe9d2, 0xf2dccb, 0xe6efe8];

function mulberry(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const layouts = new Map<string, TitanLayout>();
const LP: V3 = [0, 0, 0];

/** Strip pad half sizes (S02 SITE_SIZE.branch) and the deck margin around them. */
export const STRIP = { hl: 700, hw: 120, margin: 30 };

/** The full layout of a titan (memoized per key; pure function of the site). */
export function titanLayout(site: TitanSite): TitanLayout {
  const got = layouts.get(site.key);
  if (got && got.site === site) return got;
  if (layouts.size > 400) layouts.delete(layouts.keys().next().value!);
  const L = buildLayout(site);
  layouts.set(site.key, L);
  return L;
}

function buildLayout(site: TitanSite): TitanLayout {
  const rand = mulberry(site.seed ^ 0x5bd1e995);
  const H = site.H;
  const k = H / 3000;
  const limbs: TitanLimb[] = [];
  const blobs: TitanBlob[] = [];
  const n = site.eldest ? 13 : 6 + Math.floor(rand() * 7);
  const golden = 2.39996;
  const a0 = site.yaw;
  // which limbs carry decks / the strip (city titans): low, flat, long ones
  const deckCount = site.city ? (site.eldest ? 4 : 2 + Math.floor(rand() * 3)) : 0;
  const stripIdx = site.city ? Math.min(n - 1, Math.floor(n * 0.3)) : -1;
  for (let i = 0; i < n; i++) {
    const u = 0.45 + (0.4 * (i + 0.3 + 0.4 * rand())) / n;
    const y = u * H;
    const az = a0 + i * golden + (rand() - 0.5) * 0.4;
    const strip = i === stripIdx;
    const deck = site.city && i > stripIdx && i <= stripIdx + deckCount && u < 0.74;
    let len = (0.25 + 0.2 * rand()) * H * (1 - 0.45 * ((u - 0.45) / 0.4));
    let thick = (30 + 50 * rand()) * k;
    let pitch1 = 0.35 + 0.35 * rand();
    let pitch2 = pitch1 * (0.1 + 0.4 * rand());
    if (deck) {
      pitch1 = 0.02 + 0.05 * rand();
      pitch2 = 0.25 + 0.2 * rand();
      thick = Math.max(thick, 55 * k);
    }
    if (strip) {
      len = Math.max(len, (STRIP.hl + STRIP.margin) * 2 + trunkRadius(site.R0, H, y) + 140);
      thick = Math.max(thick, 70 * k, 55);
      pitch1 = 0.012;
      pitch2 = -0.01;
    }
    const dx = Math.sin(az), dz = Math.cos(az);
    const h1 = len * (strip ? 0.62 : 0.5);
    const h2 = len - h1;
    const p0: V3 = [0, y, 0];
    const p1: V3 = [dx * h1 * Math.cos(pitch1), y + h1 * Math.sin(pitch1), dz * h1 * Math.cos(pitch1)];
    const p2: V3 = [p1[0] + dx * h2 * Math.cos(pitch2), p1[1] + h2 * Math.sin(pitch2), p1[2] + dz * h2 * Math.cos(pitch2)];
    const r0 = thick / 2;
    limbs.push({ y, az, len, p0, p1, p2, r0, r1: r0 * (strip ? 0.8 : 0.66), r2: r0 * (strip ? 0.45 : 0.3), deck, strip });
    // crown clusters on the limb: one big at the tip (lifted), one at the elbow for long limbs
    const rb = Math.max(95 * k, Math.min(260 * k, len * (0.16 + 0.06 * rand())));
    blobs.push({ x: p2[0], y: p2[1] + rb * 0.3, z: p2[2], r: rb, limb: i, sy: 0.62 + 0.15 * rand() });
    if (len > 700 * k && !strip) blobs.push({ x: p1[0] * 0.95, y: p1[1] + rb * 0.55, z: p1[2] * 0.95, r: rb * (0.6 + 0.2 * rand()), limb: i, sy: 0.6 + 0.15 * rand() });
  }
  // the crown top: a cap and three clusters around the trunk top
  const top = TRUNK_TOP * H;
  const rc = (200 + 60 * rand()) * k;
  blobs.push({ x: 0, y: top + rc * 0.25, z: 0, r: rc, limb: -1, sy: 0.7 });
  for (let c = 0; c < 3; c++) {
    const a = a0 + 0.9 + (c / 3) * Math.PI * 2 + rand() * 0.5;
    const d = rc * (0.75 + 0.25 * rand());
    const r = rc * (0.6 + 0.2 * rand());
    blobs.push({ x: Math.sin(a) * d, y: top - rc * (0.15 + 0.3 * rand()), z: Math.cos(a) * d, r, limb: -1, sy: 0.65 + 0.1 * rand() });
  }

  // buttress roots: arches from the trunk down to the ground
  const roots: TitanRoot[] = [];
  const nr = site.ridges;
  for (let r = 0; r < nr; r++) {
    const az = rootAzimuth(site, r, nr);
    roots.push({ az, ya: (0.045 + 0.04 * rand()) * H, reach: site.R0 * (2.3 + 0.9 * rand()), r: (16 + 12 * rand()) * k });
  }

  // canopy city: ring decks around the trunk + decks on the flat limbs + the branch airstrip
  const decks: TitanDeck[] = [];
  const buildings: TitanBuilding[] = [];
  let strip: TitanLayout['strip'] = null;
  if (site.city) {
    const rings = site.eldest ? 3 : 1 + Math.floor(rand() * 2);
    for (let d = 0; d < rings; d++) {
      const u = 0.56 + ((0.22 * (d + 0.5)) / rings) + (rand() - 0.5) * 0.04;
      const y = u * H;
      const r = trunkRadius(site.R0, H, y) + (70 + 70 * rand()) * Math.max(0.8, k);
      decks.push({ kind: 'ring', y, r, cx: 0, cz: 0, az: 0, hl: 0, hw: 0, limb: -1 });
    }
    // the crown platform: the cargo lift's top station (no buildings)
    {
      const y = 0.84 * H;
      decks.push({ kind: 'top', y, r: trunkRadius(site.R0, H, y) + 45, cx: 0, cz: 0, az: 0, hl: 0, hw: 0, limb: -1 });
    }
    limbs.forEach((l, i) => {
      if (l.deck) {
        const tr = trunkRadius(site.R0, H, l.y);
        const hl = Math.min(170, 0.22 * l.len);
        const c = tr + 8 + hl;
        const dx = Math.sin(l.az), dz = Math.cos(l.az);
        // deck top over the limb's top surface at the deck centre (the first segment is nearly straight)
        const rr = limbPoint(l, Math.min(0.45, c / l.len), LP);
        decks.push({ kind: 'limb', y: LP[1] + rr * 0.92 + 3, r: 0, cx: dx * c, cz: dz * c, az: l.az, hl, hw: 24 + 14 * rand(), limb: i });
      }
      if (l.strip) {
        const tr = trunkRadius(site.R0, H, l.y);
        const hl = STRIP.hl + STRIP.margin;
        const c = tr + 20 + hl;
        const dx = Math.sin(l.az), dz = Math.cos(l.az);
        const y = l.y + l.r0 * 0.85 + 4;
        // the deck sits 0.35 m under S02's pad surface (its runway / apron meshes and slab collider: no z-fighting)
        decks.push({ kind: 'strip', y: y - 0.35, r: 0, cx: dx * c, cz: dz * c, az: l.az, hl, hw: STRIP.hw + STRIP.margin, limb: i });
        strip = { ax: site.ax + dx * c, az: site.az + dz * c, yaw: l.az, y, limb: i };
      }
    });
    // buildings: rows around the ring decks, rows along the limb decks
    const cap = site.eldest ? 160 : 40 + Math.floor(rand() * 80);
    const per = Math.ceil(cap / Math.max(1, decks.filter((d) => d.kind === 'ring' || d.kind === 'limb').length));
    decks.forEach((dk, di) => {
      if (dk.kind === 'strip' || dk.kind === 'top') return;
      let placed = 0;
      if (dk.kind === 'ring') {
        const tr = trunkRadius(site.R0, H, dk.y);
        // rows of towers around the trunk; the outer 26 m stay a promenade along the rail
        for (let rad = tr + 22; rad < dk.r - 40 && placed < per; rad += 38 + 10 * rand()) {
          let a = rand() * Math.PI * 2;
          const end = a + Math.PI * 2 - 0.05;
          while (a < end && placed < per) {
            const recipe = Math.floor(rand() * 6);
            const s = (14 + 14 * rand()) * (recipe === 5 ? 0.55 : recipe === 4 ? 1.4 : 1);
            const h = s * RECIPE_ASPECT[recipe];
            if (h > 125) {
              a += 0.05;
              continue;
            }
            buildings.push({ deck: di, x: Math.sin(a) * rad, y: dk.y, z: Math.cos(a) * rad, yaw: a + Math.PI, recipe, s, color: CITY_COLORS[Math.floor(rand() * CITY_COLORS.length)] });
            placed++;
            a += (s + 10 + 14 * rand()) / rad;
          }
        }
      } else {
        const dx = Math.sin(dk.az), dz = Math.cos(dk.az);
        const sx = Math.cos(dk.az), sz = -Math.sin(dk.az);
        for (const side of [-1, 1]) {
          for (let t = -dk.hl + 14; t < dk.hl - 10 && placed < per; ) {
            const recipe = Math.floor(rand() * 6);
            const s = Math.min(dk.hw * 0.8, (12 + 12 * rand()) * (recipe === 5 ? 0.55 : recipe === 4 ? 1.3 : 1));
            const h = s * RECIPE_ASPECT[recipe];
            const off = side * (dk.hw * 0.5);
            if (h < 125) {
              buildings.push({ deck: di, x: dk.cx + dx * t + sx * off, y: dk.y, z: dk.cz + dz * t + sz * off, yaw: dk.az + (side > 0 ? Math.PI / 2 : -Math.PI / 2), recipe, s, color: CITY_COLORS[Math.floor(rand() * CITY_COLORS.length)] });
              placed++;
            }
            t += s + 8 + 12 * rand();
          }
        }
      }
    });
  }
  return { site, limbs, blobs, roots, decks, buildings, strip };
}

/** Point on a limb's centreline at t ∈ [0, 1] (quadratic through p0 → p1 → p2), into out; returns the radius. */
export function limbPoint(l: TitanLimb, t: number, out: V3): number {
  // Catmull-like: a quadratic Bézier whose control point makes the curve pass through p1 at t = 0.5
  const cx = 2 * l.p1[0] - 0.5 * (l.p0[0] + l.p2[0]);
  const cy = 2 * l.p1[1] - 0.5 * (l.p0[1] + l.p2[1]);
  const cz = 2 * l.p1[2] - 0.5 * (l.p0[2] + l.p2[2]);
  const a = (1 - t) * (1 - t), b = 2 * t * (1 - t), c = t * t;
  out[0] = a * l.p0[0] + b * cx + c * l.p2[0];
  out[1] = a * l.p0[1] + b * cy + c * l.p2[1];
  out[2] = a * l.p0[2] + b * cz + c * l.p2[2];
  return t < 0.5 ? l.r0 + (l.r1 - l.r0) * (t / 0.5) : l.r1 + (l.r2 - l.r1) * ((t - 0.5) / 0.5);
}

/**
 * Can a titan stand anywhere in this ABSOLUTE rectangle? (ring 3 only, with the warp and border bands; the forced
 * titans biome = everywhere, another forced biome = nowhere). Cheap gate before any lattice work.
 */
export function titansPossibleInRect(minX: number, minZ: number, maxX: number, maxZ: number): boolean {
  const R = CONFIG.terrain.rings;
  const f = (R.force ?? '').toLowerCase();
  if (f) return f === KEY || f === 'b16';
  const nx = Math.max(minX, Math.min(0, maxX)), nz = Math.max(minZ, Math.min(0, maxZ));
  const near = len2(nx, nz);
  const far = len2(Math.max(Math.abs(minX), Math.abs(maxX)), Math.max(Math.abs(minZ), Math.abs(maxZ)));
  return far > R.radii[2] - R.warpMax - R.widths[2] && near < R.radii[3] + R.warpMax + R.widths[3];
}
