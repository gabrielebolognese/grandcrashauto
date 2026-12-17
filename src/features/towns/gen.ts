import type { CorridorSegment } from '../../core/genTypes';
import { CONFIG } from '../../config';
import { hash32, hashString } from '../../core/rng';
import { cEdgeByKey, countryEdgesNearRect, isCountryNode, nodeAny, presentIncidentC, presentIncidentCCached, teeLinksCached } from '../../highway/net/country';
import { nearHome, parseIJ, type EdgeRef } from '../../highway/net/lattice';
import { K_ROAD, getRoute, halfPavedAt, peekRoute, type EdgeRoute } from '../../highway/net/route';
import { H, checkSeed, onSeedChange } from '../../highway/net/terrainSample';
import { TOWN_HOOK } from '../../highway/net/townHook';
import { nearTableObstacle } from '../../highway/net/tableObstacles';
import { BIOMES } from '../../terrain/biomes/registry';
import { newBiomeMix, ringAt, sampleBiome } from '../../terrain/gen/field';
import { lakeLevelAt } from '../../terrain/gen/height';
import { STEMS, styleForBiome, townStyle, type TownStyle } from './styles';
import { insidePortPad } from '../ports/gen';

/**
 * S05 · Towns & villages: the PURE part (worker-safe: no three.js, no DOM, no main-thread state). ABSOLUTE metres.
 *
 * Placement: every R01 COUNTRY edge (lattice edges + T-links) may carry one settlement on a seeded hash: a town
 * (main street 500–900 m, 30–80 buildings, cross streets, a square) or a village (200–350 m, 8–20 buildings). The
 * candidate sits on the node-to-node chord (cheap: no route); candidates closer than `SPACING` keep the better rank
 * (towns beat villages). Rings 0–3 only, never within 1.5 km of the start city, never on water.
 *
 * Layout (`layoutTown(site, route)`): the REAL road (the R01 route of the edge, computed by the same pure code on every
 * thread) is the main street. A window of the route (only plain road: no bridge, crossing, steep grade, sharp bend)
 * near the chord point holds lots on both sides (frontage 10–24 m, depth 10–30 m), landmark lots first (gas station,
 * diner, motel, water tower, chapel, square), then shops downtown and houses outward; towns add 1–3 cross streets
 * (short spurs). Output: facade boxes + gable roofs (pooled renderer, one D02 lot each), kit parts (water tower,
 * spire, domes, fountain, benches, trees, lamp posts, signs, piles…), lamp heads, ground quads (parking lane,
 * sidewalks, square, forecourt, spurs, lawns), labels, the gas station spec (S07 chain), ambient spots, parked cars
 * and the terrain pads (`townPadSegments`: level strips beside the street, cut / fill to the road height, no trees).
 *
 * Names: a 19 × 19-cell period of the 1.6 km country lattice (= 30.4 km) × 3 edge directions = 1083 slots, scrambled
 * by the seed onto 57 stems × 19 style suffixes: no two towns within 30 km share a name.
 */

export const SPACING = 1500;
const SALT = 0x70776e;
const P_TOWN = 0.2;
const P_VILLAGE = 0.36;
/** m kept clear of each junction end of the edge (+ its trims). */
const END_MARGIN = 170;

export type TownSize = 'village' | 'town';
export type Landmark = 'gas' | 'diner' | 'motel' | 'tower' | 'chapel' | 'square';
export const LANDMARKS: Landmark[] = ['gas', 'diner', 'motel', 'tower', 'chapel', 'square'];

export interface TownSite {
  /** 'town-<id>' (places, commands, D02 set names). */
  key: string;
  id: string;
  /** R01 country edge key. */
  edge: string;
  size: TownSize;
  style: string;
  name: string;
  /** Chord-based centre (ABSOLUTE; the layout's square is within ~150 m). */
  ax: number;
  az: number;
  ring: number;
  biome: string;
  seed: number;
  /** Spacing tie-break (lower wins: towns < 1 ≤ villages). */
  rank: number;
  /** Planned main street length (m). */
  len: number;
  landmarks: Landmark[];
}

export type LotKind = 'house' | 'shop' | 'diner' | 'motel' | 'motelWing' | 'chapel' | 'bell' | 'gasShop' | 'hall' | 'garage';

/** One facade box (the world facade shader's BoxPart fields, ABSOLUTE). */
export interface TownBox {
  x: number;
  z: number;
  y: number;
  w: number;
  h: number;
  d: number;
  yaw: number;
  style: number;
  color: number;
  accent: number;
  seed: number;
  floorH: number;
  baseOff: number;
  groundH: number;
  lit: number;
}

/** Gable roof (ridge along local X, base y). */
export interface TownRoof {
  x: number;
  z: number;
  y: number;
  w: number;
  d: number;
  h: number;
  yaw: number;
  color: number;
}

/** One building = one D02 lot = one collider. Extra boxes (awnings, neon fins) ride with it (hidden together). */
export interface TownLot {
  kind: LotKind;
  box: TownBox;
  roof: TownRoof | null;
  extra: TownBox[];
  /** Ground height at the front (m, absolute) and the lot's street side (+1 / −1). */
  gy: number;
  side: number;
  /** Shop sign word (label on the storefront) or null. */
  sign: string | null;
}

export type KitShape = 'box' | 'cyl' | 'cone' | 'pyr' | 'dome' | 'sphere';

/** A kit part (unit shape, base at y = 0, scaled sx · sy · sz, ABSOLUTE base point). */
export interface KitPart {
  shape: KitShape;
  x: number;
  y: number;
  z: number;
  yaw: number;
  sx: number;
  sy: number;
  sz: number;
  color: number;
  /** Glow: 0 none, (0, 2) × night, ≥ 2 always (2 + level). */
  glow: number;
  /** Owner lot index (hidden with it) or −1; `group` = −2 the water tower. */
  lot: number;
  /** Tilt about the local X axis (rad; water tower legs lean in). */
  tilt: number;
  /** Tilt about the local Z axis (rad). */
  roll: number;
}

export interface TownLabel {
  text: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** Height of the text line (m); width follows the text. */
  h: number;
  color: number;
  /** Glow (same code as KitPart.glow). */
  glow: number;
  lot: number;
}

/** Flat ground quad (4 corners x,z + y) with a surface: 1 asphalt · 2 sidewalk · 3 grass · 5 paint · 6 concrete · 9 pavers. */
export interface GroundQuad {
  p: number[]; // x0 z0 x1 z1 x2 z2 x3 z3 (counter-clockwise seen from above)
  y: number[]; // 4 heights
  mat: number;
  color: number;
}

export interface TownLamp {
  x: number;
  y: number;
  z: number;
  gy: number;
  /** S05-b: glow / light colour (hex): the neon tube or lollipop colour, else the style's lamp colour. */
  c: number;
}

export interface TownParked {
  x: number;
  y: number;
  z: number;
  yaw: number;
  seed: number;
}

export interface TownStreet {
  s: number;
  side: number;
  x: number;
  z: number;
  y: number;
  len: number;
}

export interface AmbientSpec {
  x: number;
  y: number;
  z: number;
  r: number;
  count: number;
  benches: { x: number; y: number; z: number; yaw: number }[];
}

export interface GasSpec {
  x: number;
  y: number;
  z: number;
  fx: number;
  fz: number;
  ox: number;
  oz: number;
  name: string;
}

export interface WaterTower {
  /** Base centre (ground), height to the tank bottom, tank radius / height, leg spread (half), yaw. */
  x: number;
  y: number;
  z: number;
  legH: number;
  r: number;
  tankH: number;
  spread: number;
  yaw: number;
  /** Unit street direction at the tower (the flood runs along it, both ways from the nearest street point). */
  sx: number;
  sz: number;
  /** Nearest main-street point (ABSOLUTE). */
  stx: number;
  stz: number;
  sty: number;
}

/**
 * ASK-T8 (C04 crowd areas): a busy patch of people for `npcs.addCrowdArea` — the square (plaza: a ring round the
 * fountain, even-odd keyhole polygon) or a shop front's sidewalk (street: window shoppers facing the shop).
 * ABSOLUTE x, z pairs; surface y; facing yaw (street: toward the shop).
 */
export interface TownCrowd {
  kind: 'plaza' | 'street';
  pts: number[];
  y: number;
  facing?: number;
}

export interface TownLayout {
  site: TownSite;
  style: TownStyle;
  /** Route window (stations) and the road's half paved width. */
  s0: number;
  s1: number;
  sc: number;
  half: number;
  lots: TownLot[];
  kit: KitPart[];
  labels: TownLabel[];
  ground: GroundQuad[];
  lamps: TownLamp[];
  parked: TownParked[];
  ambient: AmbientSpec[];
  gas: GasSpec | null;
  tower: WaterTower | null;
  /** The square (or the street centre): place anchor, arrival pose on the street facing along it. */
  square: { x: number; y: number; z: number };
  arrive: { x: number; y: number; z: number; heading: number };
  /** Centre + radius of everything (m). */
  cx: number;
  cz: number;
  radius: number;
  pads: CorridorSegment[];
  /** Cross streets: [x0, z0, x1, z1, y] (ABSOLUTE) for the map / nav. */
  spurs: number[][];
  /**
   * S05-b: the same cross streets for the nav graph and R04 traffic: junction station `s` on the route (the street
   * leaves the main street's centreline there), side, the cul-de-sac centre (ABSOLUTE x / z), surface y, length (m).
   */
  streets: TownStreet[];
  /** ASK-T8: crowd areas (square + busy shop fronts) for C04's static crowds. */
  crowd: TownCrowd[];
  /** Main street centreline every ~10 m from s0 − 30 to s1 + 30: x, z, y triplets (ABSOLUTE): the flood runs on it. */
  street: Float64Array;
  buildings: number;
}

// ─────────────────────────────── memo ───────────────────────────────
const cand = new Map<string, TownSite | null>();
const kept = new Map<string, boolean>();
const byKey = new Map<string, TownSite>();
const layouts = new Map<string, TownLayout | null>();
const MIX = newBiomeMix();
const winMemo = new Map<string, [number, number] | null>();
/** S05-b: route key → its town (with a window), highway junction key → the nearest town through its T-links. */
const siteOfRoute = new Map<string, TownSite>();
const nearJ = new Map<string, TownSite | null>();
const streetsMemo = new Map<string, TownStreet[] | null>();
onSeedChange(() => {
  cand.clear();
  kept.clear();
  byKey.clear();
  layouts.clear();
  winMemo.clear();
  siteOfRoute.clear();
  nearJ.clear();
  streetsMemo.clear();
});
function trim(): void {
  if (cand.size > 20000) {
    cand.clear();
    kept.clear();
  }
  if (byKey.size > 4000) byKey.clear();
}

const MAIN_THREAD = typeof window !== 'undefined' && typeof document !== 'undefined';
const h01 = (...v: number[]) => hash32(...v) / 4294967296;
const len = (x: number, z: number) => Math.sqrt(x * x + z * z);
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

/** Short stable id of an edge key. */
function idOf(edge: string): string {
  return (hashString(edge) >>> 0).toString(36);
}

// ─────────────────────────────── names ───────────────────────────────
const P19 = 19;
const SLOTS = 3 * P19 * P19; // 1083 = 57 stems × 19 suffixes
const mod = (a: number, m: number) => ((a % m) + m) % m;

/** Lattice slot of a country edge: (i mod 19, j mod 19, direction). Unique within any 30.4 km window. */
function slotOf(e: EdgeRef): number {
  const b = parseIJ(e.b.slice(1));
  if (!b) return 0;
  let dir = 2; // T-link from a highway junction
  let i = b[0], j = b[1];
  if (isCountryNode(e.a)) {
    const a = parseIJ(e.a.slice(1));
    if (a) {
      i = Math.min(a[0], b[0]);
      j = Math.min(a[1], b[1]);
      dir = a[1] === b[1] ? 0 : 1;
    }
  }
  return (mod(i, P19) + P19 * mod(j, P19)) * 3 + dir;
}

/** Seeded bijection of the slots (a·k + b mod 1083 with gcd(a, 1083) = 1). */
function scramble(k: number, seed: number): number {
  let a = 1 + (hash32(seed, 0x6e616d) % 1000);
  while (a % 3 === 0 || a % 19 === 0) a++;
  const b = hash32(seed, 0x6e616e) % SLOTS;
  return (a * k + b) % SLOTS;
}

export function townName(e: EdgeRef, style: TownStyle, seed: number): string {
  const k = scramble(slotOf(e), seed);
  const stem = STEMS[k % STEMS.length];
  const suf = style.suffixes[Math.floor(k / STEMS.length) % style.suffixes.length];
  return stem + suf;
}

// ─────────────────────────────── placement ───────────────────────────────
function pickLandmarks(size: TownSize, seed: number): Landmark[] {
  if (size === 'town') return LANDMARKS.slice();
  // villages: 2 of the 6 (a seeded pair)
  const a = Math.floor(h01(seed, 11) * 6);
  let b = Math.floor(h01(seed, 12) * 5);
  if (b >= a) b++;
  return [LANDMARKS[a], LANDMARKS[b]];
}

/** The raw candidate of one country edge (own checks only), memoized. */
export function edgeCandidate(e: EdgeRef): TownSite | null {
  const seed = checkSeed();
  const got = cand.get(e.key);
  if (got !== undefined) return got;
  let out: TownSite | null = null;
  try {
    out = buildCandidate(e, seed);
  } catch {
    out = null;
  }
  cand.set(e.key, out);
  trim();
  return out;
}

function buildCandidate(e: EdgeRef, seed: number): TownSite | null {
  if (e.cls !== 'country') return null;
  const eh = hashString(e.key);
  const r0 = h01(seed, eh, SALT);
  let size: TownSize | null = r0 < P_TOWN ? 'town' : r0 < P_TOWN + P_VILLAGE ? 'village' : null;
  if (!size) return null;
  const A = nodeAny(e.a), B = nodeAny(e.b);
  if (!A || !B) return null;
  const L = len(B.x - A.x, B.z - A.z);
  const r1 = h01(seed, eh, SALT + 1);
  let mainLen = size === 'town' ? 500 + 400 * r1 : 200 + 150 * r1;
  const room = L * 0.92 - 2 * (END_MARGIN + 80);
  if (room < mainLen && size === 'town') {
    size = 'village';
    mainLen = 200 + 150 * r1;
  }
  if (room < mainLen) {
    if (room < 180) return null;
    mainLen = room;
  }
  const free = Math.max(0, (L - mainLen - 2 * (END_MARGIN + 80)) / L);
  const t = 0.5 + (h01(seed, eh, SALT + 2) - 0.5) * free * 0.8;
  const ax = A.x + (B.x - A.x) * t, az = A.z + (B.z - A.z) * t;
  if (nearHome(ax, az, 1500)) return null;
  if (insidePortPad(ax, az, mainLen / 2 + 160, seed)) return null; // T5-N03-b: no town across a megaport pad
  const ring = ringAt(ax, az, seed);
  if (ring > 3) return null;
  sampleBiome(ax, az, seed, MIX);
  const def = BIOMES[MIX.a];
  const bkey = def?.key ?? '';
  const style = styleForBiome(bkey, def?.townStyle);
  // dry ground at the centre (stilt villages stand in the swamp)
  if (!style.stilts) {
    if (e.water > 0) return null;
    const h = H(ax, az);
    if (!(h > 2)) return null;
    const lk = lakeLevelAt(ax, az, seed);
    if (lk === lk) return null;
  }
  const tseed = hash32(seed, eh, SALT + 3);
  const id = idOf(e.key);
  return {
    key: `town-${id}`, id, edge: e.key, size, style: style.id, name: townName(e, style, seed), ax, az, ring, biome: bkey,
    seed: tseed, rank: (size === 'town' ? 0 : 1) + h01(seed, eh, SALT + 4) * 0.999, len: mainLen,
    landmarks: pickLandmarks(size, tseed),
  };
}

/** Is a candidate kept (no better candidate within SPACING)? Memoized. */
export function townKept(s: TownSite): boolean {
  checkSeed();
  const got = kept.get(s.edge);
  if (got !== undefined) return got;
  let ok = true;
  const R = SPACING;
  for (const e of countryEdgesNearRect(s.ax - R, s.az - R, s.ax + R, s.az + R, 0)) {
    if (e.key === s.edge) continue;
    const o = edgeCandidate(e);
    if (!o) continue;
    const d = len(o.ax - s.ax, o.az - s.az);
    if (d < R && (o.rank < s.rank || (o.rank === s.rank && o.edge < s.edge))) {
      ok = false;
      break;
    }
  }
  kept.set(s.edge, ok);
  if (ok) byKey.set(s.key, s);
  return ok;
}

/** The kept town of an edge, or null. */
export function townOfEdge(e: EdgeRef): TownSite | null {
  const c = edgeCandidate(e);
  return c && townKept(c) ? c : null;
}

/** A known town by key (memo only: towns a scan / search has seen). */
export function townByKey(key: string): TownSite | null {
  checkSeed();
  return byKey.get(key) ?? null;
}

/** Remember a site found elsewhere (main thread lists). */
export function rememberTown(s: TownSite): void {
  byKey.set(s.key, s);
}

/** Every kept town whose candidate centre lies in the ABSOLUTE rect. `cachedOnly`: memo hits only. */
export function townsInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: TownSite[] = [], cachedOnly = false): TownSite[] {
  checkSeed();
  out.length = 0;
  const pad = 1200;
  const seen = new Set<string>();
  const list = cachedOnly ? cachedEdgesNear(minX - pad, minZ - pad, maxX + pad, maxZ + pad) : countryEdgesNearRect(minX - pad, minZ - pad, maxX + pad, maxZ + pad, 0);
  for (const e of list) {
    if (seen.has(e.key)) continue;
    seen.add(e.key);
    let s: TownSite | null;
    if (cachedOnly) {
      const c = cand.get(e.key);
      s = c && kept.get(e.key) ? c : null;
    } else s = townOfEdge(e);
    if (s && s.ax >= minX && s.ax <= maxX && s.az >= minZ && s.az <= maxZ) out.push(s);
  }
  return out;
}

/** Main thread, cached only: the memo's kept towns near a rect (no junction is built). */
function cachedEdgesNear(minX: number, minZ: number, maxX: number, maxZ: number): EdgeRef[] {
  const out: EdgeRef[] = [];
  for (const s of byKey.values()) {
    if (s.ax < minX || s.ax > maxX || s.az < minZ || s.az > maxZ) continue;
    out.push({ key: s.edge } as EdgeRef);
  }
  return out;
}

/**
 * Sliced scan of one country cell (main thread): the cell junction's edges → candidates → kept verdicts. Yields
 * between edges (each may build neighbour junctions on a cold area). Returns the kept towns of those edges.
 */
export function* townCellJob(i: number, j: number): Generator<void, TownSite[], void> {
  checkSeed();
  const out: TownSite[] = [];
  const key = `c${i},${j}`;
  const edges = presentIncidentC(key);
  yield;
  for (const e of edges) {
    const c = edgeCandidate(e);
    if (!c) continue;
    if (!kept.has(c.edge)) yield;
    if (townKept(c)) out.push(c);
  }
  return out;
}

// ─────────────────────────────── the street window ───────────────────────────────
interface Frame {
  x: number;
  z: number;
  y: number;
  tx: number;
  tz: number;
}
const FR: Frame = { x: 0, z: 0, y: 0, tx: 0, tz: 1 };

function frameAt(r: EdgeRoute, s: number, out: Frame = FR): Frame {
  const f = clamp(s / r.ds, 0, r.n);
  const i = Math.min(r.n - 1, Math.floor(f));
  const u = f - i;
  out.x = r.x[i] + (r.x[i + 1] - r.x[i]) * u;
  out.z = r.z[i] + (r.z[i + 1] - r.z[i]) * u;
  out.y = r.y[i] + (r.y[i + 1] - r.y[i]) * u;
  let tx = r.tx[i] + (r.tx[i + 1] - r.tx[i]) * u, tz = r.tz[i] + (r.tz[i + 1] - r.tz[i]) * u;
  const tl = len(tx, tz) || 1;
  tx /= tl;
  tz /= tl;
  out.tx = tx;
  out.tz = tz;
  return out;
}

/** Window of the route for the main street: stations s0..s1 around sc, or null when the road has no fit. */
export function townWindow(site: TownSite, r: EdgeRoute): { s0: number; s1: number; sc: number } | null {
  const style = townStyle(site.style);
  // nearest sample to the chord point
  let ic = 0, bd = Infinity;
  for (let i = 0; i <= r.n; i += 2) {
    const d = (r.x[i] - site.ax) ** 2 + (r.z[i] - site.az) ** 2;
    if (d < bd) {
      bd = d;
      ic = i;
    }
  }
  const sc0 = ic * r.ds;
  for (const shrink of [1, 0.75, 0.55]) {
    const half = (site.len * shrink) / 2;
    if (half < 85) break;
    const lo = r.trimA + END_MARGIN + half, hi = r.L - r.trimB - END_MARGIN - half;
    if (hi < lo) continue;
    let best = Infinity, bs = -1;
    for (let k = -10; k <= 10; k++) {
      const sc = clamp(sc0 + k * 24, lo, hi);
      if (k && Math.abs(sc - clamp(sc0 + (k - Math.sign(k)) * 24, lo, hi)) < 1) continue; // clamped duplicate
      const c = windowCost(r, sc - half, sc + half, style);
      if (c === Infinity) continue;
      const cost = c + Math.abs(sc - sc0) / 60;
      if (cost < best) {
        best = cost;
        bs = sc;
      }
    }
    if (bs >= 0) return { s0: bs - half, s1: bs + half, sc: bs };
  }
  return null;
}

function windowCost(r: EdgeRoute, s0: number, s1: number, style: TownStyle): number {
  const i0 = Math.max(1, Math.floor(s0 / r.ds)), i1 = Math.min(r.n - 1, Math.ceil(s1 / r.ds));
  let turn = 0, emb = 0, maxG = 0;
  for (let i = i0; i <= i1; i++) {
    if (r.kind[i] !== K_ROAD) return Infinity;
    if (!style.stilts && r.wl[i] === r.wl[i]) return Infinity;
    const g = Math.abs(r.y[i + 1] - r.y[i]) / r.ds;
    if (g > maxG) maxG = g;
    emb += Math.abs(r.y[i] - r.g[i]);
    const cr = r.tx[i - 1] * r.tz[i + 1] - r.tz[i - 1] * r.tx[i + 1];
    turn += Math.abs(Math.asin(clamp(cr, -1, 1)));
  }
  if (maxG > 0.075) return Infinity;
  for (const c of r.crossings) if (c.s > s0 - 90 && c.s < s1 + 90) return Infinity;
  const n = i1 - i0 + 1;
  // a gentle bend is fine (curved main streets), a hairpin is not
  if (turn > 1.2) return Infinity;
  return turn * 60 + maxG * 120 + (emb / n) * 3;
}

// ─────────────────────────────── layout ───────────────────────────────
/** Seeded [0, 1) of a town part. */
const rnd = (s: TownSite, a: number, b = 0) => h01(s.seed, a, b, SALT + 200);
const pick = <T>(arr: T[], r: number): T => arr[Math.min(arr.length - 1, Math.floor(r * arr.length))];

/** Rotated rectangle for overlap tests. */
interface Rect {
  x: number;
  z: number;
  hw: number;
  hd: number;
  c: number;
  s: number;
}

function rectOverlap(a: Rect, b: Rect, m: number): boolean {
  const dx = b.x - a.x, dz = b.z - a.z;
  if (dx * dx + dz * dz > (a.hw + a.hd + b.hw + b.hd + 2 * m) ** 2) return false;
  // SAT on the 4 axes (local X / Z of each)
  const axes = [a.c, -a.s, a.s, a.c, b.c, -b.s, b.s, b.c];
  for (let k = 0; k < 8; k += 2) {
    const ux = axes[k], uz = axes[k + 1];
    const pa = Math.abs((a.c * ux - a.s * uz) * a.hw) + Math.abs((a.s * ux + a.c * uz) * a.hd);
    const pb = Math.abs((b.c * ux - b.s * uz) * b.hw) + Math.abs((b.s * ux + b.c * uz) * b.hd);
    if (Math.abs(dx * ux + dz * uz) > pa + pb + m) return false;
  }
  return true;
}

/** Layouts are memoized per town (workers: pads; main thread: the build). Needs the edge's route. */
export function layoutTown(site: TownSite, r: EdgeRoute): TownLayout | null {
  checkSeed();
  const got = layouts.get(site.key);
  if (got !== undefined) return got;
  let L: TownLayout | null = null;
  try {
    L = buildLayout(site, r);
  } catch (err) {
    if (MAIN_THREAD) console.warn('[towns] layout failed', site.key, err);
    L = null;
  }
  layouts.set(site.key, L);
  // (ASK-T1 Z08-e leak: 64 → 28 layouts, each ~100 kB: the towns being built keep their own reference)
  if (layouts.size > 28) {
    for (const k of layouts.keys()) {
      layouts.delete(k);
      if (layouts.size <= 20) break;
    }
  }
  return L;
}

/** Memo only (main thread: never routes). */
export function layoutCached(key: string): TownLayout | null | undefined {
  return layouts.get(key);
}

function buildLayout(site: TownSite, r: EdgeRoute): TownLayout | null {
  const win = townWindow(site, r);
  if (!win) return null;
  const st = townStyle(site.style);
  const town = site.size === 'town';
  const { s0, s1, sc } = win;
  const hp = halfPavedAt(r, sc);
  // cross-section: road edge → parking lane (2.6) → curb → sidewalk (3) → lots
  const PARK = 2.6, WALK = 3.0;
  const front = hp + PARK + WALK; // first metre of a lot (|l|)
  const lots: TownLot[] = [];
  const kit: KitPart[] = [];
  const labels: TownLabel[] = [];
  const ground: GroundQuad[] = [];
  const lamps: TownLamp[] = [];
  const parked: TownParked[] = [];
  const ambient: AmbientSpec[] = [];
  const pads: CorridorSegment[] = [];
  const spurs: number[][] = [];
  const streets: TownStreet[] = [];
  const rects: Rect[] = [];
  const crowd: TownCrowd[] = [];
  const shopFronts: { s: number; side: number; w: number }[] = [];
  let gas: GasSpec | null = null;
  let tower: WaterTower | null = null;
  const F = { x: 0, z: 0, y: 0, tx: 0, tz: 1 };
  const P = (s: number, l: number) => {
    frameAt(r, s, F);
    return { x: F.x - F.tz * l, z: F.z + F.tx * l, y: F.y, tx: F.tx, tz: F.tz };
  };
  // ── station reservations per side: [s0, s1, what] ──
  const sideA = rnd(site, 1) < 0.5 ? 1 : -1; // the square's side
  const sideB = -sideA;
  const res: { s0: number; s1: number; side: number; what: string }[] = [];
  const free = (a: number, b: number, side: number) => a >= s0 + 6 && b <= s1 - 6 && !res.some((q) => q.side === side && q.s1 > a - 3 && q.s0 < b + 3);
  const reserve = (a: number, b: number, side: number, what: string) => {
    res.push({ s0: a, s1: b, side, what });
  };
  const has = (m: Landmark) => site.landmarks.includes(m);
  const W = s1 - s0;
  const sq = { x: 0, y: 0, z: 0 };
  // square: centre of the window, side A (town 44 m, village 30 m)
  if (has('square')) {
    const fw = town ? 44 : 30;
    reserve(sc - fw / 2, sc + fw / 2, sideA, 'square');
  }
  // gas station near the entrance end, side B
  if (has('gas')) {
    const a = s0 + 18 + rnd(site, 2) * Math.min(60, W * 0.15);
    reserve(a, a + 36, sideB, 'gas');
  }
  // motel near the far end (side A when the square is not there, else B)
  if (has('motel')) {
    const b = s1 - 18 - rnd(site, 3) * Math.min(50, W * 0.12);
    const side = rnd(site, 4) < 0.5 ? sideA : sideB;
    if (free(b - 46, b, side)) reserve(b - 46, b, side, 'motel');
    else if (free(b - 46, b, -side)) reserve(b - 46, b, -side, 'motel');
  }
  // diner: between the gas station and the centre, side B (or A)
  if (has('diner')) {
    const a = s0 + W * (0.25 + rnd(site, 5) * 0.15);
    for (const side of [sideB, sideA]) {
      if (free(a, a + 26, side)) {
        reserve(a, a + 26, side, 'diner');
        break;
      }
    }
  }
  // chapel: behind the square (towns) or on its own lot (villages)
  if (has('chapel') && !(has('square') && town)) {
    const a = s0 + W * (0.55 + rnd(site, 6) * 0.2);
    for (const side of [sideA, sideB]) {
      if (free(a, a + 26, side)) {
        reserve(a, a + 26, side, 'chapel');
        break;
      }
    }
  }
  // water tower: towns put it behind the lots across from the square; villages on a lot
  if (has('tower') && !town) {
    const a = s0 + W * (0.6 + rnd(site, 7) * 0.25) - 12;
    for (const side of [sideB, sideA]) {
      if (free(a, a + 22, side)) {
        reserve(a, a + 22, side, 'tower');
        break;
      }
    }
  }
  // cross streets (towns: 1–3)
  if (town) {
    const n = 1 + Math.floor(rnd(site, 8) * 3);
    for (let k = 0; k < n; k++) {
      const at = s0 + W * (0.2 + 0.6 * ((k + 0.5) / n) + (rnd(site, 9, k) - 0.5) * 0.12);
      const side = rnd(site, 10, k) < 0.5 ? 1 : -1;
      if (free(at - 7, at + 7, side)) reserve(at - 7, at + 7, side, 'spur');
    }
  }
  // ── helpers ──
  const SINK = 1.2;
  const baseY = (s: number) => frameAt(r, s, FR).y - 0.22;
  const facing = (tx: number, tz: number, side: number) => Math.atan2(side * tz, -side * tx);
  const nearRoad = (x: number, z: number, m: number): boolean => {
    const i0 = Math.max(0, Math.floor((s0 - 120) / r.ds)), i1 = Math.min(r.n, Math.ceil((s1 + 120) / r.ds));
    for (let i = i0; i <= i1; i++) if ((r.x[i] - x) ** 2 + (r.z[i] - z) ** 2 < m * m) return true;
    return false;
  };
  let lotSeed = 0;
  /** A building box at (x, z) facing yaw; returns null if it overlaps something. */
  const addLot = (kind: LotKind, x: number, z: number, yaw: number, w: number, d: number, h: number, gy: number, side: number, o: {
    style: number; color: number; accent: number; floorH: number; groundH: number; roof?: TownRoof | null; sign?: string | null; extra?: TownBox[]; stilts?: boolean; lit?: number;
  }, checkRoad = true): TownLot | null => {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const rc: Rect = { x, z, hw: w / 2, hd: d / 2, c, s };
    for (const q of rects) if (rectOverlap(rc, q, 1.2)) return null;
    if (nearTableObstacle(x, z, Math.max(w, d) * 0.71 + 6)) return null; // ASK-T4 (B21): no house inside a chair leg
    if (checkRoad) {
      // corners stay off the road (curves): hp + parking + 1 m
      for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        const px = x + c * u * (w / 2) + s * v * (d / 2);
        const pz = z - s * u * (w / 2) + c * v * (d / 2);
        if (nearRoad(px, pz, hp + PARK + 1)) return null;
      }
    }
    rects.push(rc);
    const lift = o.stilts ? 2.6 : 0;
    const by = gy + lift - (o.stilts ? 0 : SINK);
    const box: TownBox = {
      x, z, y: by, w, d, h: h + (o.stilts ? 0 : SINK), yaw, style: o.style, color: o.color, accent: o.accent,
      seed: (lotSeed++ * 7.31 + site.seed * 1e-6) % 97, floorH: o.floorH, baseOff: o.stilts ? 0 : -SINK, groundH: o.groundH,
      lit: o.lit ?? st.lit,
    };
    const lot: TownLot = { kind, box, roof: o.roof ?? null, extra: o.extra ?? [], gy, side, sign: o.sign ?? null };
    lots.push(lot);
    if (o.stilts) {
      // piles under the corners + the middle of the long sides
      const li = lots.length - 1;
      for (const [u, v] of [[-0.42, -0.42], [0.42, -0.42], [0.42, 0.42], [-0.42, 0.42], [0, -0.42], [0, 0.42]]) {
        const px = x + c * u * w + s * v * d, pz = z - s * u * w + c * v * d;
        kit.push(part('cyl', px, gy - 2.5, pz, 0, 0.22, lift + 2.6, 0.22, 0x5a4a3a, 0, li));
      }
    }
    return lot;
  };
  const part = (shape: KitShape, x: number, y: number, z: number, yaw: number, sx: number, sy: number, sz: number, color: number, glow = 0, lot = -1, tilt = 0, roll = 0): KitPart => ({ shape, x, y, z, yaw, sx, sy, sz, color, glow, lot, tilt, roll });
  const roofOf = (kind: 'house' | 'shop', x: number, z: number, top: number, yaw: number, w: number, d: number, color: number, li: number): TownRoof | null => {
    const rk = kind === 'house' ? st.roof : st.shopRoof;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    if (rk === 'gable' || rk === 'steep' || rk === 'frosting') {
      const sideGable = rnd(site, 40, li) < 0.55 || w > d * 1.4;
      const span = sideGable ? d : w;
      const pitch = rk === 'steep' ? 0.62 : rk === 'frosting' ? 0.48 : 0.38;
      const ry = sideGable ? yaw : yaw + Math.PI / 2;
      const rw = (sideGable ? w : d) + 0.8, rd = span + 0.9;
      if (rk === 'frosting') {
        // icing rim round the top of the walls
        kit.push(part('box', x, top - 0.55, z, yaw, w + 0.5, 0.7, d + 0.5, color, 0, li));
      }
      return { x, z, y: top, w: rw, d: rd, h: span * pitch, yaw: ry, color };
    }
    if (rk === 'dome') {
      if (rnd(site, 41, li) < 0.4) kit.push(part('dome', x + s * 0, top, z, yaw, Math.min(w, d) * 0.32, Math.min(w, d) * 0.3, Math.min(w, d) * 0.32, color, 0, li));
      // parapet + rafters (vigas) poking out of adobe walls
      for (let k = -2; k <= 2; k++) {
        const u = (k / 2.5) * (w / 2);
        kit.push(part('cyl', x + c * u + s * (d / 2 + 0.3), top - 0.9, z - s * u + c * (d / 2 + 0.3), yaw, 0.13, 0.26, 0.13, 0x6a4a2a, 0, li, Math.PI / 2));
      }
      return null;
    }
    if (rk === 'cube') {
      // a smaller cube on top (voxel)
      const k = 0.5 + rnd(site, 42, li) * 0.2;
      kit.push(part('box', x, top, z, yaw, w * k, st.floorH, d * k, color, 0, li));
      return null;
    }
    return null; // flat
  };
  const chimney = (x: number, z: number, top: number, yaw: number, w: number, d: number, li: number) => {
    if (st.roof === 'flat' || st.roof === 'cube' || rnd(site, 43, li) > 0.45) return;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const u = (rnd(site, 44, li) - 0.5) * w * 0.6, v = -d * 0.2;
    kit.push(part('box', x + c * u + s * v, top - 0.5, z - s * u + c * v, yaw, 0.8, 3.2, 0.8, 0x8a6a5a, 0, li));
  };
  // a house / shop on a street lot (frame: centre station s on side `side`, lateral front lf)
  const houseAt = (s: number, side: number, w: number, d: number, setback: number, shop: boolean): boolean => {
    const fr = P(s, side * (front + setback + d / 2));
    const yaw = facing(fr.tx, fr.tz, side);
    const gy = baseY(s);
    const li = lots.length;
    const r2 = rnd(site, 50, li);
    const floors = shop ? st.shopFloors[0] + Math.floor(r2 * (st.shopFloors[1] - st.shopFloors[0] + 1)) : st.floors[0] + Math.floor(r2 * (st.floors[1] - st.floors[0] + 1));
    const groundH = shop ? 4.4 : 0;
    const h = shop ? groundH + (floors - 1) * st.floorH + 0.9 : floors * st.floorH + 0.6;
    const color = shop ? pick(st.shops, rnd(site, 51, li)) : pick(st.walls, rnd(site, 51, li));
    const accent = pick(st.accents, rnd(site, 52, li));
    const roofC = pick(st.roofs, rnd(site, 53, li));
    const stilts = !!st.stilts && !shop;
    const lift = stilts ? 2.6 : 0;
    const top = gy + lift + h;
    const roof = roofOf(shop ? 'shop' : 'house', fr.x, fr.z, top, yaw, w, d, roofC, li);
    const extra: TownBox[] = [];
    const c = Math.cos(yaw), sn = Math.sin(yaw);
    if (shop) {
      // striped awning over the storefront (facade style 5) + neon fins on neon streets
      if (rnd(site, 54, li) < 0.6) extra.push({ x: fr.x + sn * (d / 2 + 0.9), z: fr.z + c * (d / 2 + 0.9), y: gy + groundH - 1.35, w: w * 0.86, h: 0.45, d: 1.8, yaw, style: 5, color: 0xffffff, accent, seed: li, floorH: 3, baseOff: 0, groundH: 0, lit: 0 });
    }
    if (st.glow) {
      for (const u of [-1, 1]) extra.push({ x: fr.x + c * u * (w / 2 - 0.2) + sn * (d / 2 + 0.25), z: fr.z - sn * u * (w / 2 - 0.2) + c * (d / 2 + 0.25), y: gy + 0.8, w: 0.35, h: h - 1.2, d: 0.35, yaw, style: 6, color: 0x222233, accent, seed: li + u, floorH: 3, baseOff: 0, groundH: 0, lit: 0 });
    }
    const lot = addLot(shop ? 'shop' : 'house', fr.x, fr.z, yaw, w, d, h, gy, side, {
      style: shop ? st.shopFacade : st.houseFacade, color, accent, floorH: st.floorH, groundH, roof, extra, stilts,
      sign: shop ? pick(st.signs, rnd(site, 55, li)) : null,
    });
    if (!lot) {
      // undo kit parts added for this lot index (roof dome / rim / rafters)
      for (let k = kit.length - 1; k >= 0; k--) if (kit[k].lot === li) kit.splice(k, 1);
      return false;
    }
    chimney(fr.x, fr.z, top + (roof ? roof.h * 0.5 : 0), yaw, w, d, li);
    if (shop) shopFronts.push({ s, side, w });
    // front lawn / forecourt
    if (!shop && setback > 1.5 && !st.stilts) {
      const a = P(s - w / 2, side * front), b = P(s + w / 2, side * front), b2 = P(s + w / 2, side * (front + setback)), a2 = P(s - w / 2, side * (front + setback));
      quad([a, b, b2, a2], [gy + 0.24, gy + 0.24, gy + 0.24, gy + 0.24], 3, st.lawn, side);
    }
    return true;
  };
  /** Ground quad from 4 points (any winding: normalised to CCW from above). */
  const quad = (pts: { x: number; z: number }[], ys: number[], mat: number, color: number, _side = 1) => {
    const p = [pts[0].x, pts[0].z, pts[1].x, pts[1].z, pts[2].x, pts[2].z, pts[3].x, pts[3].z];
    let area = 0;
    for (let k = 0; k < 4; k++) {
      const k2 = (k + 1) % 4;
      area += p[k * 2] * p[k2 * 2 + 1] - p[k2 * 2] * p[k * 2 + 1];
    }
    if (area < 0) {
      // reverse to CCW (seen from +Y, x right, z down → "area < 0" means clockwise in x/z)
      ground.push({ p: [p[6], p[7], p[4], p[5], p[2], p[3], p[0], p[1]], y: [ys[3], ys[2], ys[1], ys[0]], mat, color });
    } else ground.push({ p, y: ys.slice(), mat, color });
  };
  /** A strip beside the street (stations a..b, lateral la..lb, both signed by side) as ground quads every ~18 m. */
  const strip = (a: number, b: number, la: number, lb: number, mat: number, color: number, dy: number) => {
    const n = Math.max(1, Math.ceil((b - a) / 18));
    for (let k = 0; k < n; k++) {
      const sa = a + ((b - a) * k) / n, sb = a + ((b - a) * (k + 1)) / n;
      const p0 = P(sa, la), p1 = P(sb, la), p2 = P(sb, lb), p3 = P(sa, lb);
      const ya = baseY(sa) + 0.22 + dy, yb = baseY(sb) + 0.22 + dy;
      quad([p0, p1, p2, p3], [ya, yb, yb, ya], mat, color);
    }
  };
  /** Pad strip (terrain): level to the road at stations a..b, lateral centre l, half width hw. */
  const padStrip = (a: number, b: number, l: number, hw: number) => {
    const n = Math.max(1, Math.ceil((b - a) / 20));
    for (let k = 0; k < n; k++) {
      const sa = a + ((b - a) * k) / n, sb = a + ((b - a) * (k + 1)) / n;
      const pa = P(sa, l), pb = P(sb, l);
      pads.push({ ax: pa.x, az: pa.z, bx: pb.x, bz: pb.z, ya: pa.y, yb: pb.y, halfWidth: hw, kind: 'road' });
    }
  };

  // ── main street dressing: parking lanes, sidewalks, lamps (both sides, outside the reservations that need it) ──
  const lampStep = 30;
  for (const side of [1, -1]) {
    // parking lane + sidewalk (the gas forecourt replaces them; S05-b: open at the cross-street mouths)
    let a = s0;
    const cuts = res.filter((q) => q.side === side && (q.what === 'gas' || q.what === 'spur')).sort((p, q) => p.s0 - q.s0);
    for (const q of [...cuts, { s0: s1, s1: s1 }]) {
      const b = q.s0;
      if (b - a > 4) {
        strip(a, b, side * (hp + 0.15), side * (hp + PARK), 1, 0x56595f, 0.03);
        strip(a, b, side * (hp + PARK), side * front, 2, st.sidewalk, 0.16);
      }
      a = q.s1;
    }
    // lamps (offset by half a step on the other side)
    for (let s = s0 + 8 + (side < 0 ? lampStep / 2 : 0); s < s1 - 4; s += lampStep) {
      if (res.some((q) => q.side === side && (q.what === 'gas' || q.what === 'spur') && s > q.s0 - 2 && s < q.s1 + 2)) continue;
      const p = P(s, side * (hp + PARK + 0.6));
      lampPost(p.x, baseY(s) + 0.38, p.z, facing(p.tx, p.tz, side) + Math.PI);
    }
    // parked cars along the parking lane (gaps by hash)
    for (let s = s0 + 12; s < s1 - 12; s += 7.5) {
      if (rnd(site, 60, Math.round(s)) > (town ? 0.36 : 0.22)) continue;
      if (res.some((q) => q.side === side && (q.what === 'gas' || q.what === 'spur') && s > q.s0 - 4 && s < q.s1 + 4)) continue;
      const p = P(s, side * (hp + PARK * 0.5 + 0.1));
      parked.push({ x: p.x, y: baseY(s) + 0.22, z: p.z, yaw: Math.atan2(side * p.tx, side * p.tz), seed: Math.floor(rnd(site, 61, Math.round(s)) * 1e6) });
    }
    // pads: a level strip beside the street (front 0..34 m); stilt villages keep their swamp
    if (!st.stilts) padStrip(s0 - 10, s1 + 10, side * (hp + 18), 16);
  }
  function lampPost(x: number, y: number, z: number, yaw: number) {
    const k = st.lamp;
    const pole = k === 'lollipop' ? 0xffffff : k === 'neon' ? 0x2a2a3a : k === 'post' || k === 'lantern' ? 0x5a4030 : k === 'block' ? 0x6a4a2a : 0x2e4a3e;
    const hgt = k === 'lantern' || k === 'post' ? 4.2 : k === 'block' ? 4 : 5.6;
    if (k === 'block') {
      for (let q = 0; q < 3; q++) kit.push(part('box', x, y + q * 1.33, z, 0, 0.5, 1.33, 0.5, pole));
    } else kit.push(part('cyl', x, y, z, 0, 0.09, hgt, 0.09, pole));
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const hx = x + s * 0.0, hz = z + c * 0.0;
    let gy = y + hgt;
    let lc = st.lampColor;
    switch (k) {
      case 'lollipop':
        lc = pick(st.accents, rnd(site, 70, Math.round(x)));
        kit.push(part('sphere', hx, gy - 0.2, hz, 0, 0.55, 1.1, 0.55, lc, 1.2));
        gy += 0.35;
        break;
      case 'neon':
        lc = pick(st.accents, rnd(site, 71, Math.round(x)));
        kit.push(part('cyl', hx, gy - 1.6, hz, 0, 0.12, 1.8, 0.12, lc, 3.4));
        gy -= 0.6;
        break;
      case 'block':
        kit.push(part('box', hx, gy, hz, 0, 0.6, 0.6, 0.6, 0xffe0a0, 1.6));
        gy += 0.3;
        break;
      case 'lantern':
      case 'post':
        kit.push(part('box', hx, gy - 0.1, hz, 0, 0.42, 0.55, 0.42, 0xffe2b0, 1.3));
        kit.push(part('pyr', hx, gy + 0.45, hz, 0, 0.6, 0.35, 0.6, pole));
        gy += 0.18;
        break;
      default:
        // classic: arm + lantern head
        kit.push(part('box', hx + s * 0.6, gy - 0.1, hz + c * 0.6, yaw, 0.08, 0.08, 1.3, pole));
        kit.push(part('box', hx + s * 1.2, gy - 0.55, hz + c * 1.2, yaw, 0.5, 0.45, 0.5, 0xfff0c8, 1.3));
        kit.push(part('cone', hx + s * 1.2, gy - 0.12, hz + c * 1.2, 0, 0.42, 0.3, 0.42, pole));
        lamps.push({ x: hx + s * 1.2, y: gy - 0.35, z: hz + c * 1.2, gy: y, c: lc });
        return;
    }
    lamps.push({ x: hx, y: gy, z: hz, gy: y, c: lc });
  }

  // ── landmarks ──
  for (const q of res) {
    const side = q.side;
    const sm = (q.s0 + q.s1) / 2;
    const gy = baseY(sm);
    const fr = P(sm, side * front);
    const yaw = facing(fr.tx, fr.tz, side);
    const c = Math.cos(yaw), sn = Math.sin(yaw);
    // into the lot: −(sn, c) is away from the road? front dir = (sn, c) toward the road → back = −(sn, c)
    const back = (k: number) => ({ x: fr.x - sn * k, z: fr.z - c * k });
    const along = (p: { x: number; z: number }, u: number) => ({ x: p.x + c * u, z: p.z - sn * u });
    if (q.what === 'square') {
      const fw = q.s1 - q.s0, dep = town ? 36 : 26;
      // paving
      for (let k = 0; k < 2; k++) {
        const a = q.s0 + (fw * k) / 2, b = q.s0 + (fw * (k + 1)) / 2;
        const p0 = P(a, side * front), p1 = P(b, side * front), p2 = P(b, side * (front + dep)), p3 = P(a, side * (front + dep));
        quad([p0, p1, p2, p3], [gy + 0.25, gy + 0.25, gy + 0.25, gy + 0.25], 9, st.paving);
      }
      const m = back(dep / 2);
      sq.x = m.x;
      sq.y = gy + 0.25;
      sq.z = m.z;
      // fountain: basin, water, pedestal, bowl
      kit.push(part('cyl', m.x, gy, m.z, 0, 3.4, 0.75, 3.4, 0xd8d2c4));
      kit.push(part('cyl', m.x, gy + 0.05, m.z, 0, 3.0, 0.74, 3.0, 0x5cc8d6, st.glow ? 2.6 : 0));
      kit.push(part('cyl', m.x, gy, m.z, 0, 0.45, 2.3, 0.45, 0xd8d2c4));
      kit.push(part('cyl', m.x, gy + 2.2, m.z, 0, 1.5, 0.35, 1.5, 0xd8d2c4));
      kit.push(part('sphere', m.x, gy + 2.5, m.z, 0, 0.55, 0.9, 0.55, 0x9be4ee, st.glow ? 2.8 : 0));
      // benches round it + trees in the corners
      const benches: { x: number; y: number; z: number; yaw: number }[] = [];
      for (let k = 0; k < 4; k++) {
        const a = (k / 4) * Math.PI * 2 + Math.PI / 4;
        const bx = m.x + Math.cos(a) * 7.5, bz = m.z + Math.sin(a) * 7.5;
        const byaw = Math.atan2(m.x - bx, m.z - bz);
        bench(bx, gy + 0.25, bz, byaw);
        benches.push({ x: bx, y: gy + 0.25, z: bz, yaw: byaw });
      }
      for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        const p = along(back(dep / 2 + v * (dep / 2 - 3.5)), u * (fw / 2 - 3.5));
        tree(p.x, gy + 0.25, p.z, 1 + rnd(site, 80, u * 3 + v) * 0.4);
      }
      // lamps on the square
      for (const u of [-1, 1]) {
        const p = along(back(4), u * (fw / 2 - 1.5));
        lampPost(p.x, gy + 0.25, p.z, yaw);
      }
      ambient.push({ x: m.x, y: gy + 0.3, z: m.z, r: 25, count: town ? 24 : 12, benches });
      const padDep = town && has('chapel') ? dep + 46 : dep + 8;
      padStrip(q.s0 - 4, q.s1 + 4, side * (front + padDep / 2 - 2), padDep / 2 + 2);
      rects.push({ x: m.x, z: m.z, hw: fw / 2, hd: dep / 2, c, s: sn });
      // ASK-T8: the square's crowd: the paving inset 1 m, minus a ring round the fountain (keyhole polygon, even-odd)
      {
        const o = [P(q.s0 + 1, side * (front + 1)), P(q.s1 - 1, side * (front + 1)), P(q.s1 - 1, side * (front + dep - 1)), P(q.s0 + 1, side * (front + dep - 1))];
        const pts: number[] = [];
        for (const p of o) pts.push(p.x, p.z);
        pts.push(o[0].x, o[0].z);
        for (let k = 0; k <= 10; k++) {
          const a = ((k % 10) / 10) * Math.PI * 2;
          pts.push(m.x + Math.cos(a) * 4.6, m.z + Math.sin(a) * 4.6);
        }
        crowd.push({ kind: 'plaza', pts, y: gy + 0.25 });
      }
      // town: the chapel faces the square from its back + the water tower across the street behind the lots
      if (town && has('chapel')) chapelAt(back(dep + 14), gy, yaw, side, true);
      continue;
    }
    if (q.what === 'gas') {
      const ctr = P(sm, side * (hp + 9));
      const ox = -fr.tz * side, oz = fr.tx * side; // away from the road (side · right)
      gas = { x: ctr.x, y: gy + 0.22, z: ctr.z, fx: fr.tx, fz: fr.tz, ox, oz, name: site.name };
      // concrete forecourt
      const p0 = P(q.s0, side * (hp + 0.2)), p1 = P(q.s1, side * (hp + 0.2)), p2 = P(q.s1, side * (hp + 28)), p3 = P(q.s0, side * (hp + 28));
      quad([p0, p1, p2, p3], [gy + 0.25, gy + 0.25, gy + 0.25, gy + 0.25], 6, 0xc9c6bf);
      // the shop behind the canopy and the buried tank
      const sp = P(sm + 4, side * (hp + 29));
      const sy = facing(sp.tx, sp.tz, side);
      addLot('gasShop', sp.x, sp.z, sy, 14, 10, 4.6, gy, side, { style: 9, color: 0xfff4e0, accent: 0xff7a6b, floorH: 3.2, groundH: 4.4, sign: 'SNACKS' }, false);
      ambient.push({ x: ctr.x, y: gy + 0.3, z: ctr.z, r: 18, count: town ? 10 : 6, benches: [] });
      rects.push({ x: ctr.x, z: ctr.z, hw: 18, hd: 11, c, s: sn });
      padStrip(q.s0 - 4, q.s1 + 4, side * (hp + 20), 19);
      continue;
    }
    if (q.what === 'diner') {
      const d = 12, w = 22;
      const p = back(1.5 + d / 2);
      const li = lots.length;
      const lot = addLot('diner', p.x, p.z, yaw, w, d, 5.2, gy, side, {
        style: 9, color: st.glow ? 0x1a1a2e : 0xeef1f4, accent: pick(st.accents, rnd(site, 90)), floorH: 3.2, groundH: 4.4, sign: 'DINER', lit: 0.9,
        extra: [{ x: p.x, z: p.z, y: gy + 4.55, w: w + 0.4, h: 0.5, d: d + 0.4, yaw, style: 4, color: 0xd8dde3, accent: 0xd8dde3, seed: 3, floorH: 3, baseOff: 0, groundH: 0, lit: 0 }],
      });
      if (lot) {
        // the pole sign out front: DINER in neon
        const ps = along(fr, (w / 2 + 3) * (rnd(site, 91) < 0.5 ? 1 : -1));
        kit.push(part('cyl', ps.x, gy, ps.z, 0, 0.18, 7.5, 0.18, 0xb8bec6, 0, li));
        kit.push(part('box', ps.x, gy + 7.2, ps.z, yaw + Math.PI / 2, 4.4, 1.7, 0.5, pick(st.accents, rnd(site, 92)), 1.6, li));
        labels.push({ text: 'DINER', x: ps.x + sn * 0.27, y: gy + 7.6, z: ps.z + c * 0.27, yaw, h: 1.1, color: 0xffffff, glow: 1.8, lot: li });
        labels.push({ text: 'DINER', x: ps.x - sn * 0.27, y: gy + 7.6, z: ps.z - c * 0.27, yaw: yaw + Math.PI, h: 1.1, color: 0xffffff, glow: 1.8, lot: li });
        ambient.push({ x: fr.x, y: gy + 0.3, z: fr.z, r: 14, count: 6, benches: [] });
      }
      continue;
    }
    if (q.what === 'motel') {
      // L: the long wing along the street (set back behind its car park) + a short wing at one end
      const setback = 15;
      const w = 34, d = 11;
      const p = back(setback + d / 2);
      const col = pick(st.walls, rnd(site, 93));
      const acc = pick(st.accents, rnd(site, 94));
      const roofC = pick(st.roofs, rnd(site, 95));
      const li = lots.length;
      const hh = 2 * 3.1 + 0.8;
      const lot = addLot('motel', p.x, p.z, yaw, w, d, hh, gy, side, { style: 3, color: col, accent: acc, floorH: 3.1, groundH: 0, roof: st.shopRoof === 'flat' || st.shopRoof === 'cube' || st.shopRoof === 'dome' ? null : { x: p.x, z: p.z, y: gy + hh, w: w + 0.8, d: d + 0.9, h: d * 0.3, yaw, color: roofC }, lit: 0.7 });
      if (lot) {
        const wingU = (w / 2 - d / 2) * (rnd(site, 96) < 0.5 ? 1 : -1);
        const wp = along(back(setback - 7), wingU);
        addLot('motelWing', wp.x, wp.z, yaw + Math.PI / 2, 14, d, hh, gy, side, { style: 3, color: col, accent: acc, floorH: 3.1, groundH: 0, roof: null, lit: 0.7 });
        // car park (asphalt) + its parked cars, the sign pole with MOTEL + VACANCY
        const pa = P(q.s0 + 1, side * front), pb = P(q.s1 - 1, side * front), pc = P(q.s1 - 1, side * (front + setback - 1)), pd = P(q.s0 + 1, side * (front + setback - 1));
        quad([pa, pb, pc, pd], [gy + 0.24, gy + 0.24, gy + 0.24, gy + 0.24], 1, 0x5a5d63);
        for (let k = 0; k < 5; k++) {
          if (rnd(site, 97, k) < 0.4) continue;
          const pp = along(back(setback - 4), (k - 2) * 5.5);
          parked.push({ x: pp.x, y: gy + 0.24, z: pp.z, yaw: yaw + Math.PI, seed: Math.floor(rnd(site, 98, k) * 1e6) });
        }
        const ps = along(fr, -wingU * 0.9);
        kit.push(part('cyl', ps.x, gy, ps.z, 0, 0.22, 9, 0.22, 0xb8bec6, 0, li));
        kit.push(part('box', ps.x, gy + 8.4, ps.z, yaw + Math.PI / 2, 5.2, 2.0, 0.5, acc, 1.5, li));
        kit.push(part('box', ps.x, gy + 7.0, ps.z, yaw + Math.PI / 2, 4.2, 1.0, 0.4, 0x1a1a22, 0, li));
        for (const f of [1, -1]) {
          const yy = f > 0 ? yaw : yaw + Math.PI;
          labels.push({ text: 'MOTEL', x: ps.x + f * sn * 0.27, y: gy + 9.4, z: ps.z + f * c * 0.27, yaw: yy, h: 1.3, color: 0xffffff, glow: 1.8, lot: li });
          labels.push({ text: 'VACANCY', x: ps.x + f * sn * 0.22, y: gy + 7.5, z: ps.z + f * c * 0.22, yaw: yy, h: 0.6, color: 0xff4040, glow: 12.6, lot: li }); // flickers
        }
      }
      continue;
    }
    if (q.what === 'chapel') {
      chapelAt(back(16), gy, yaw, side, false);
      continue;
    }
    if (q.what === 'tower') {
      const p = back(12);
      towerAt(p.x, gy, p.z, yaw, sm);
      rects.push({ x: p.x, z: p.z, hw: 6, hd: 6, c, s: sn });
      continue;
    }
    if (q.what === 'spur') {
      // a cross street: straight out from the main street, perpendicular to it, with houses both sides
      const lenS = 60 + rnd(site, 100, Math.round(sm)) * 60;
      const a = P(sm, side * (hp + 0.2)), b = P(sm, side * (front + lenS));
      const dx = (b.x - a.x) / lenS, dz = (b.z - a.z) / lenS;
      // asphalt ribbon (7 m) + sidewalks
      const nx = -dz, nz = dx;
      const ribbon = (h0: number, h1: number, mat: number, color: number, dy: number, cut = 0) => {
        const bx = b.x - dx * cut, bz = b.z - dz * cut;
        quad(
          [{ x: a.x + nx * h0, z: a.z + nz * h0 }, { x: bx + nx * h0, z: bz + nz * h0 }, { x: bx + nx * h1, z: bz + nz * h1 }, { x: a.x + nx * h1, z: a.z + nz * h1 }],
          [gy + 0.22 + dy, gy + 0.22 + dy, gy + 0.22 + dy, gy + 0.22 + dy], mat, color,
        );
      };
      ribbon(-3.5, 3.5, 1, 0x56595f, 0.04);
      ribbon(3.5, 5.5, 2, st.sidewalk, 0.14, 5); // (the sidewalks stop where the cul-de-sac's ring takes over)
      ribbon(-5.5, -3.5, 2, st.sidewalk, 0.14, 5);
      // S05-b: a cul-de-sac at the end (town traffic turns round in it): asphalt bulb + a sidewalk ring
      const BULB = 7.5, RING = 9.3, SEG = 12;
      const ex = b.x + dx * 2, ez = b.z + dz * 2;
      for (let k = 0; k < SEG; k++) {
        const a0 = (k / SEG) * Math.PI * 2, a1 = ((k + 1) / SEG) * Math.PI * 2;
        const c0 = Math.cos(a0), s0b = Math.sin(a0), c1 = Math.cos(a1), s1b = Math.sin(a1);
        const yA = gy + 0.26, yW = gy + 0.36;
        quad([{ x: ex, z: ez }, { x: ex + c0 * BULB, z: ez + s0b * BULB }, { x: ex + c1 * BULB, z: ez + s1b * BULB }, { x: ex + c1 * 0.01, z: ez + s1b * 0.01 }], [yA, yA, yA, yA], 1, 0x56595f);
        quad([{ x: ex + c0 * BULB, z: ez + s0b * BULB }, { x: ex + c0 * RING, z: ez + s0b * RING }, { x: ex + c1 * RING, z: ez + s1b * RING }, { x: ex + c1 * BULB, z: ez + s1b * BULB }], [yW, yW, yW, yW], 2, st.sidewalk);
      }
      spurs.push([a.x, a.z, b.x, b.z, gy]);
      const jc = P(sm, 0);
      streets.push({ s: sm, side, x: ex, z: ez, y: gy + 0.26, len: len(ex - jc.x, ez - jc.z) });
      pads.push({ ax: a.x, az: a.z, bx: b.x, bz: b.z, ya: gy + 0.22, yb: gy + 0.22, halfWidth: 22, kind: 'road' });
      pads.push({ ax: ex - dx, az: ez - dz, bx: ex + dx * 3, bz: ez + dz * 3, ya: gy + 0.22, yb: gy + 0.22, halfWidth: RING + 4, kind: 'road' });
      const sYaw = Math.atan2(dx, dz);
      rects.push({ x: (a.x + b.x) / 2, z: (a.z + b.z) / 2, hw: 5.5, hd: lenS / 2 + 3, c: Math.cos(sYaw), s: Math.sin(sYaw) });
      rects.push({ x: ex, z: ez, hw: RING, hd: RING, c: Math.cos(sYaw), s: Math.sin(sYaw) });
      // houses along it (both sides), facing the spur
      for (const ss of [1, -1]) {
        let u = front + 4;
        let k = 0;
        while (u < front + lenS - 6 && k < 6) {
          const w = 9 + rnd(site, 101, Math.round(sm) * 16 + k * 2 + (ss > 0 ? 1 : 0)) * 6;
          const d = 9 + rnd(site, 102, Math.round(sm) * 16 + k) * 5;
          const set = 2.5 + rnd(site, 103, k) * 3;
          const cx = a.x + dx * (u + w / 2) + nx * ss * (5.5 + set + d / 2), cz = a.z + dz * (u + w / 2) + nz * ss * (5.5 + set + d / 2);
          const yawH = Math.atan2(-nx * ss, -nz * ss);
          const li = lots.length;
          const floors = st.floors[0] + Math.floor(rnd(site, 104, li) * (st.floors[1] - st.floors[0] + 1));
          const h = floors * st.floorH + 0.6;
          const lift = st.stilts ? 2.6 : 0;
          const roof = roofOf('house', cx, cz, gy + lift + h, yawH, w, d, pick(st.roofs, rnd(site, 105, li)), li);
          const lot = addLot('house', cx, cz, yawH, w, d, h, gy, ss, { style: st.houseFacade, color: pick(st.walls, rnd(site, 106, li)), accent: pick(st.accents, rnd(site, 107, li)), floorH: st.floorH, groundH: 0, roof, stilts: !!st.stilts }, false);
          if (!lot) for (let q2 = kit.length - 1; q2 >= 0; q2--) if (kit[q2].lot === li) kit.splice(q2, 1);
          u += w + 3 + rnd(site, 108, k) * 4;
          k++;
        }
      }
      // two lamps along it
      for (const u of [front + lenS * 0.35, front + lenS * 0.8]) lampPost(a.x + dx * u + nx * 4.4, gy + 0.36, a.z + dz * u + nz * 4.4, 0);
      continue;
    }
  }

  function bench(x: number, y: number, z: number, yaw: number) {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    kit.push(part('box', x, y + 0.42, z, yaw, 1.8, 0.08, 0.5, 0x8a6a4a));
    kit.push(part('box', x - s * 0.24, y + 0.5, z - c * 0.24, yaw, 1.8, 0.45, 0.07, 0x8a6a4a));
    for (const u of [-0.75, 0.75]) kit.push(part('box', x + c * u, y, z - s * u, yaw, 0.08, 0.42, 0.45, 0x3a3a3e));
  }
  function tree(x: number, y: number, z: number, k: number) {
    if (!st.tree.crown) return;
    kit.push(part('cyl', x, y, z, 0, 0.22 * k, 2.6 * k, 0.22 * k, st.tree.trunk));
    if (st.id === 'voxel') kit.push(part('box', x, y + 2.4 * k, z, 0, 2.8 * k, 2.8 * k, 2.8 * k, st.tree.crown));
    else if (st.id === 'alpine') kit.push(part('cone', x, y + 1.6 * k, z, 0, 1.8 * k, 5.5 * k, 1.8 * k, st.tree.crown));
    else kit.push(part('sphere', x, y + 2.0 * k, z, 0, 1.9 * k, 3.4 * k, 1.9 * k, st.tree.crown));
  }
  function chapelAt(p: { x: number; z: number }, gy: number, yaw: number, side: number, onSquare: boolean) {
    const c = Math.cos(yaw), sn = Math.sin(yaw);
    const w = 12, d = 22, h = 9;
    const nave = { x: p.x - sn * (d / 2 - 2), z: p.z - c * (d / 2 - 2) };
    const li = lots.length;
    const lot = addLot('chapel', nave.x, nave.z, yaw, w, d, h, gy, side, {
      style: 0, color: st.chapel.wall, accent: st.chapel.spire, floorH: 4.5, groundH: 0, lit: 0.8,
      roof: { x: nave.x, z: nave.z, y: gy + h, w: d + 0.8, d: w + 1.2, h: w * 0.62, yaw: yaw + Math.PI / 2, color: st.chapel.roof },
    }, !onSquare);
    if (!lot) return;
    // the bell tower at the front, + its spire
    const bt = { x: p.x + sn * 2.5, z: p.z + c * 2.5 };
    const bi = lots.length;
    const bl = addLot('bell', bt.x, bt.z, yaw, 5.6, 5.6, 18, gy, side, { style: 4, color: st.chapel.wall, accent: st.chapel.spire, floorH: 4.5, groundH: 0, lit: 0.3 }, false);
    if (bl) {
      kit.push(part('pyr', bt.x, gy + 18, bt.z, yaw, 6.4, 7.5, 6.4, st.chapel.spire, 0, bi));
      kit.push(part('box', bt.x, gy + 25.3, bt.z, yaw, 0.18, 2.2, 0.18, 0xd8c070, 0, bi));
      kit.push(part('box', bt.x, gy + 26.4, bt.z, yaw, 1.2, 0.18, 0.18, 0xd8c070, 0, bi));
      // the bell + a lit opening
      kit.push(part('cone', bt.x, gy + 14.6, bt.z, 0, 1.1, 1.4, 1.1, 0xc8a040, 0, bi));
    }
    void li;
  }
  function towerAt(x: number, gy: number, z: number, yaw: number, s: number) {
    const legH = 22, r2 = 5.6, tankH = 7.5, spread = 4.6;
    const fr = frameAt(r, s, { x: 0, z: 0, y: 0, tx: 0, tz: 1 });
    tower = { x, y: gy, z, legH, r: r2, tankH, spread, yaw, sx: fr.tx, sz: fr.tz, stx: fr.x, stz: fr.z, sty: fr.y };
    const c = Math.cos(yaw), sn = Math.sin(yaw);
    const lean = Math.atan2(spread - r2 * 0.55, legH);
    // legs (lot −2 = the tower group): base corners, leaning in toward the tank rim
    for (let k = 0; k < 4; k++) {
      const u = k === 0 || k === 3 ? -1 : 1, v = k < 2 ? -1 : 1;
      const bx = x + c * u * spread + sn * v * spread, bz = z - sn * u * spread + c * v * spread;
      const ly = Math.atan2(bx - x, bz - z);
      kit.push(part('box', bx, gy, bz, ly, 0.55, legH / Math.cos(lean) + 0.4, 0.55, st.tower.leg, 0, -2 - k, -lean));
    }
    // cross braces (two rings)
    for (const fy of [0.33, 0.66]) {
      const sp = spread - (spread - r2 * 0.55) * fy;
      for (let k = 0; k < 4; k++) {
        const a = yaw + (k * Math.PI) / 2;
        const bx = x + Math.sin(a) * sp, bz = z + Math.cos(a) * sp;
        kit.push(part('box', bx, gy + legH * fy, bz, a, sp * 2, 0.22, 0.22, st.tower.leg, 0, -6));
      }
    }
    // tank, catwalk, cap, ladder
    kit.push(part('cyl', x, gy + legH - 0.3, z, 0, r2 + 0.7, 0.25, r2 + 0.7, 0x6a6a70, 0, -6));
    kit.push(part('cyl', x, gy + legH, z, 0, r2, tankH, r2, st.tower.tank, 0, -6));
    kit.push(part('cyl', x, gy + legH + tankH * 0.38, z, 0, r2 + 0.04, tankH * 0.3, r2 + 0.04, st.tower.band, 0, -6));
    kit.push(part('cone', x, gy + legH + tankH, z, 0, r2 + 0.35, 2.6, r2 + 0.35, st.tower.cap, 0, -6));
    kit.push(part('sphere', x, gy + legH + tankH + 2.4, z, 0, 0.35, 0.7, 0.35, 0xff3030, 12.4, -6)); // blinking beacon
    // the town's name on the band, both faces
    for (const f of [0, 1]) {
      const a = yaw + f * Math.PI;
      labels.push({ text: site.name.toUpperCase(), x: x + Math.sin(a) * (r2 + 0.08), y: gy + legH + tankH * 0.53, z: z + Math.cos(a) * (r2 + 0.08), yaw: a, h: tankH * 0.22, color: 0xffffff, glow: 0, lot: -6 });
    }
    pads.push({ ax: x - 1, az: z, bx: x + 1, bz: z, ya: gy + 0.22, yb: gy + 0.22, halfWidth: spread + 4, kind: 'road' });
  }
  // the town's water tower: behind the lots across from the square (towns)
  if (town && has('tower')) {
    const sAt = sc + (rnd(site, 110) - 0.5) * W * 0.3;
    const p = P(sAt, sideB * (front + 44));
    const ok = !rects.some((q) => rectOverlap({ x: p.x, z: p.z, hw: 6, hd: 6, c: 1, s: 0 }, q, 2));
    if (ok) {
      towerAt(p.x, baseY(sAt), p.z, facing(p.tx, p.tz, sideB), sAt);
      rects.push({ x: p.x, z: p.z, hw: 6, hd: 6, c: 1, s: 0 });
      padStrip(sAt - 12, sAt + 12, sideB * (front + 44), 12);
    }
  }

  // ── fill the street: shops downtown, houses outward ──
  const downtown = town ? W * 0.28 : W * 0.12;
  for (const side of [1, -1]) {
    let s = s0 + 6 + rnd(site, 120, side + 2) * 6;
    let k = 0;
    while (s < s1 - 10 && k < 80) {
      k++;
      const shop = Math.abs(s - sc) < downtown && !st.stilts ? true : st.stilts ? false : Math.abs(s - sc) < downtown * 1.6 && rnd(site, 121, k * 2 + side) < 0.35;
      const w = shop ? 11 + rnd(site, 122, k * 2 + side) * 10 : 9 + rnd(site, 123, k * 2 + side) * 7;
      const d = shop ? 14 + rnd(site, 124, k * 2 + side) * 8 : 9 + rnd(site, 125, k * 2 + side) * 6;
      const a = s, b = s + w;
      const blocked = res.find((q) => q.side === side && q.s1 > a - 2 && q.s0 < b + 2);
      if (blocked) {
        s = blocked.s1 + 3;
        continue;
      }
      if (b > s1 - 4) break;
      const setback = shop ? 0.4 : 3 + rnd(site, 126, k * 2 + side) * 4;
      // villages leave gaps (gardens, a field gate)
      if (!town && rnd(site, 127, k * 2 + side) < 0.18) {
        s += 8 + rnd(site, 128, k) * 12;
        continue;
      }
      const ok = houseAt((a + b) / 2, side, w, d, setback, shop);
      s = b + (ok ? (shop ? 0.6 + rnd(site, 129, k) * 1.5 : 3 + rnd(site, 130, k) * 5) : 4);
    }
  }
  // street trees between lamps on house stretches (towns)
  if (town && st.tree.crown) {
    for (let s = s0 + 20; s < s1 - 20; s += 45) {
      if (Math.abs(s - sc) < downtown) continue;
      const side = rnd(site, 140, Math.round(s)) < 0.5 ? 1 : -1;
      if (res.some((q) => q.side === side && s > q.s0 - 4 && s < q.s1 + 4)) continue;
      const p = P(s, side * (hp + PARK + WALK - 0.8));
      tree(p.x, baseY(s) + 0.38, p.z, 0.8 + rnd(site, 141, Math.round(s)) * 0.3);
    }
  }
  // welcome boards at both ends (on the right of an arriving driver)
  for (const [s, dir] of [[s0 - 14, 1], [s1 + 14, -1]] as [number, number][]) {
    const side = dir; // arriving along +s: the right side is +1; arriving along −s: −1
    const p = P(s, side * (hp + 3.2));
    const gy = baseY(s);
    const yaw = Math.atan2(-dir * p.tx, -dir * p.tz); // facing the arriving driver
    const c = Math.cos(yaw), sn = Math.sin(yaw);
    for (const u of [-1.6, 1.6]) kit.push(part('box', p.x + c * u, gy, p.z - sn * u, yaw, 0.16, 2.6, 0.16, 0x5a4a3a));
    kit.push(part('box', p.x, gy + 1.5, p.z, yaw, 4.2, 1.7, 0.18, pick(st.accents, rnd(site, 150)), st.glow ? 2.5 : 0));
    labels.push({ text: 'WELCOME TO', x: p.x + sn * 0.1, y: gy + 2.6, z: p.z + c * 0.1, yaw, h: 0.34, color: 0xffffff, glow: st.glow ? 2.4 : 0, lot: -1 });
    labels.push({ text: site.name.toUpperCase(), x: p.x + sn * 0.1, y: gy + 1.95, z: p.z + c * 0.1, yaw, h: 0.62, color: 0xffffff, glow: st.glow ? 2.4 : 0, lot: -1 });
  }
  // shop signs on the storefront sign band (white words over the accent band)
  for (let li = 0; li < lots.length; li++) {
    const lot = lots[li];
    if (!lot.sign || lot.kind === 'diner') continue;
    const b = lot.box;
    const c = Math.cos(b.yaw), sn = Math.sin(b.yaw);
    const yS = b.y - b.baseOff + 4.4 - 0.6;
    labels.push({ text: lot.sign, x: b.x + sn * (b.d / 2 + 0.06), y: yS, z: b.z + c * (b.d / 2 + 0.06), yaw: b.yaw, h: 0.55, color: 0xffffff, glow: st.glow ? 2.6 : 1.0, lot: li });
  }

  // ── ASK-T8: busy shop fronts: window shoppers on the sidewalk in front of ~60 % of the shops (one area per shop:
  //    its own surface y, so sloped streets keep everyone on the pavement) ──
  for (const f of shopFronts) {
    if (rnd(site, 90, Math.round(f.s * 7 + f.side)) > 0.6) continue;
    const a = f.s - f.w / 2 + 0.6, b = f.s + f.w / 2 - 0.6;
    if (b - a < 3) continue;
    const p0 = P(a, f.side * (hp + PARK + 0.3)), p1 = P(b, f.side * (hp + PARK + 0.3)), p2 = P(b, f.side * (front - 0.2)), p3 = P(a, f.side * (front - 0.2));
    // the lot faces the road (facing()): shoppers face the other way, at the window
    crowd.push({ kind: 'street', pts: [p0.x, p0.z, p1.x, p1.z, p2.x, p2.z, p3.x, p3.z], y: baseY(f.s) + 0.38, facing: facing(p0.tx, p0.tz, f.side) + Math.PI });
  }

  // ── centre / arrival ──
  const mid = P(sc, 0);
  if (!(sq.x || sq.z)) {
    sq.x = mid.x;
    sq.y = mid.y;
    sq.z = mid.z;
  }
  // arrive on the main street ~120 m before the centre, driving in
  const back0 = Math.max(s0 - 60, sc - Math.min(140, W * 0.5 + 40));
  const apR = P(back0, 1.7); // right-hand traffic: the lane travelling +s is at l = +1.7
  const heading = ((Math.atan2(apR.tx, -apR.tz) * 180) / Math.PI + 360) % 360;
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (const l of lots) {
    minX = Math.min(minX, l.box.x);
    maxX = Math.max(maxX, l.box.x);
    minZ = Math.min(minZ, l.box.z);
    maxZ = Math.max(maxZ, l.box.z);
  }
  for (const p of [P(s0, 0), P(s1, 0)]) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minZ = Math.min(minZ, p.z);
    maxZ = Math.max(maxZ, p.z);
  }
  const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
  const street: number[] = [];
  for (let sS = Math.max(0, s0 - 30); sS <= Math.min(r.L, s1 + 30); sS += 10) {
    const fp = frameAt(r, sS, FR);
    street.push(fp.x, fp.z, fp.y);
  }
  return {
    site, style: st, s0, s1, sc, half: hp, lots, kit, labels, ground, lamps, parked, ambient, gas, tower,
    square: sq, arrive: { x: apR.x, y: apR.y, z: apR.z, heading }, cx, cz, radius: len(maxX - minX, maxZ - minZ) / 2 + 60,
    pads, spurs, streets, crowd, buildings: lots.length, street: Float64Array.from(street),
  };
}

// ─────────────────────────────── terrain pads ───────────────────────────────
let busy = false;
const PADS: TownSite[] = [];

/**
 * Town pads as level formation strips for corridorsInRect (terrain workers + the main-thread height fallback): the
 * lots beside the main street, the square, cross streets and the water tower stand on ground cut / filled to the road
 * height (no trees). Huge rects (map tiles > 6 km, far LOD tiles) skip it. The main thread never places or routes
 * here: memo hits only (the towns system's sliced scan + Highways' routes fill them).
 */
export function townPadSegments(minX: number, minZ: number, maxX: number, maxZ: number, out: CorridorSegment[]): void {
  if (busy) return;
  if (Math.max(maxX - minX, maxZ - minZ) > 6000) return;
  busy = true;
  try {
    const reach = 700;
    const list = townsInRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, PADS, MAIN_THREAD);
    for (const s of list) {
      let L: TownLayout | null | undefined = layouts.get(s.key);
      if (L === undefined) {
        const r = MAIN_THREAD ? peekRoute(s.edge) : getRoute(s.edge);
        if (!r) continue;
        L = layoutTown(s, r);
      }
      if (!L) continue;
      if (L.cx + L.radius < minX || L.cx - L.radius > maxX || L.cz + L.radius < minZ || L.cz - L.radius > maxZ) continue;
      for (const p of L.pads) {
        const m = p.halfWidth + 2;
        if (Math.max(p.ax, p.bx) + m < minX || Math.min(p.ax, p.bx) - m > maxX) continue;
        if (Math.max(p.az, p.bz) + m < minZ || Math.min(p.az, p.bz) - m > maxZ) continue;
        out.push(p);
      }
    }
  } catch {
    /* never break terrain generation */
  } finally {
    busy = false;
  }
}

/**
 * The main-street window [s0, s1] of a routed country edge (or null): the chunk builder keeps guard posts and curve
 * chevrons off the town's sidewalks. Pure + memoized per route key (same window as the layout).
 */
export function townWindowForRoute(r: EdgeRoute): [number, number] | null {
  if (r.cls !== 'country') return null;
  checkSeed();
  const got = winMemo.get(r.key);
  if (got !== undefined) return got;
  let out: [number, number] | null = null;
  try {
    const e = cEdgeByKey(r.key);
    const s = e ? townOfEdge(e) : null;
    if (s) {
      const L = layouts.get(s.key);
      if (L) out = [L.s0, L.s1];
      else {
        const w = townWindow(s, r);
        if (w) out = [w.s0, w.s1];
      }
      if (out) siteOfRoute.set(r.key, s);
    }
  } catch {
    out = null;
  }
  winMemo.set(r.key, out);
  if (winMemo.size > 4000) {
    winMemo.clear();
    siteOfRoute.clear();
  }
  return out;
}

/** S05-b: the town on a routed country edge with its main-street window (road signs), or null. */
export function townSiteForRoute(r: EdgeRoute): { site: TownSite; s0: number; s1: number } | null {
  const w = townWindowForRoute(r);
  if (!w) return null;
  const site = siteOfRoute.get(r.key);
  return site ? { site, s0: w[0], s1: w[1] } : null;
}

/**
 * S05-b: the cross streets of a routed country edge's town, sorted by station (the nav graph splits the road there and
 * R04 traffic turns into them), or null. Pure: the first call per route lays the town out (~1–2 ms, memoized; the
 * towns system shares the layout memo).
 */
export function townStreetsForRoute(r: EdgeRoute): TownStreet[] | null {
  if (r.cls !== 'country') return null;
  checkSeed();
  const got = streetsMemo.get(r.key);
  if (got !== undefined) return got;
  let out: TownStreet[] | null = null;
  try {
    const t = townSiteForRoute(r);
    const L = t ? layoutTown(t.site, r) : null;
    if (L && L.streets.length) out = L.streets.slice().sort((a, b) => a.s - b.s);
  } catch {
    out = null;
  }
  streetsMemo.set(r.key, out);
  if (streetsMemo.size > 1500) streetsMemo.clear(); // (ASK-T1 leak: was 4000)
  return out;
}

/** Memo-only verdict of a country edge: the kept town, null = none, undefined = not decided yet. */
function townOfEdgeCached(key: string): TownSite | null | undefined {
  const c = cand.get(key);
  if (c === undefined) return undefined;
  if (!c) return null;
  const k = kept.get(c.edge);
  if (k === undefined) return undefined;
  return k ? c : null;
}

/**
 * S05-b (highway gantries): the nearest town reachable through a highway junction's country T-links (on a T-link
 * itself or on another edge of its country junction), from memoized verdicts only: the main thread never places a
 * junction here. Memoized once decided; null while the scan hasn't seen the area (a later chunk build asks again).
 */
export function townNearJunction(hKey: string, hx: number, hz: number): TownSite | null {
  checkSeed();
  const got = nearJ.get(hKey);
  if (got !== undefined) return got;
  const tees = teeLinksCached(hKey);
  if (!tees) return null;
  let best: TownSite | null = null, bd = Infinity, unknown = false;
  const keys: string[] = [];
  for (const e of tees) {
    keys.push(e.key);
    const inc = presentIncidentCCached(e.b);
    if (!inc) {
      unknown = true;
      continue;
    }
    for (const e2 of inc) if (e2.key !== e.key) keys.push(e2.key);
  }
  for (const k of keys) {
    const s = townOfEdgeCached(k);
    if (s === undefined) {
      unknown = true;
      continue;
    }
    if (!s) continue;
    const d = (s.ax - hx) ** 2 + (s.az - hz) ** 2;
    if (d < bd) {
      bd = d;
      best = s;
    }
  }
  if (best || !unknown) {
    nearJ.set(hKey, best);
    if (nearJ.size > 2000) nearJ.clear();
  }
  return best;
}

// S05-b: R01 places no lay-by inside a main street (features.ts asks through the hook: no import cycle)
TOWN_HOOK.window = townWindowForRoute;

/** Main thread: the layout of a town whose route is cached (null = no fit / no route yet: `undefined`). */
export function layoutIfRouted(s: TownSite): TownLayout | null | undefined {
  const got = layouts.get(s.key);
  if (got !== undefined) return got;
  const r = peekRoute(s.edge);
  if (r === undefined) return undefined;
  if (!r) return null;
  return layoutTown(s, r);
}

/** Debug: memo sizes. */
export function townMemoStats(): { candidates: number; kept: number; known: number; layouts: number } {
  let k = 0;
  for (const v of kept.values()) if (v) k++;
  return { candidates: cand.size, kept: k, known: byKey.size, layouts: layouts.size };
}

/** Pure helper for sizes in lists. */
export function townSizeWord(s: TownSite): string {
  return s.size === 'town' ? 'town' : 'village';
}

void CONFIG;
