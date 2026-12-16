import { hash2 } from './noise';
import { GROVE_CELL, groveSite } from './violet';

/**
 * B14-b · Violet forest STRUCTURES and LANDMARKS: PURE, deterministic sites (ABSOLUTE coordinates) shared by the
 * def's scatter masks (workers: the woods stay clear under every structure) and the live module
 * (src/features/biome-violet/structures: builds them, places, commands). No imports but noise + violet.ts (the def
 * imports this file while the biome registry initialises); terrain queries come through a sampler that
 * `violetSitesSampler.ts` installs (the worker's scatter builder and the live module import it). Until W05 / S01
 * site slots cover biome structures, this is the local adapter (TODO(W05): move into the tiered site lattice).
 *  - Tree-top walkway: in a Lantern Grove (60 %): a hub tree + up to 5 ring trees with platforms 13–24 m up, rope
 *    bridges between neighbours + 3 spokes to the hub, a spiral ramp around the first ring tree (drive up!).
 *  - Glass lodge: on the shore of a violet lake (70 % of them), facing the water, its deck over it.
 *  - Pollen research dome: one per 4.2 km cell (50 %), dry flat ground.
 *  - Lavender arch (landmark): one per 9 km cell (60 %), 170–260 m span, 95–245 m tall.
 *  - Pillar garden (landmark): one per 7 km cell (60 %), 16–24 lavender stone pillars 28–85 m.
 * Every site is validated (violet dominant, dry, off the highways) and memoized per cell. Salts 4940–4979.
 */

/** What the sampler tells about an ABSOLUTE point (natural ground, no road carving). */
export interface VioletProbe {
  h: number;
  /** The violet forest is the dominant biome here. */
  violet: boolean;
  /** Lake level (NaN when none), normalised lake radius (9 = none), coast distance, river distance + level. */
  lake: number;
  lakeR: number;
  coast: number;
  river: number;
  riverLevel: number;
  /** Distance to the nearest highway corridor edge (m, 1e9 = none or not asked). */
  road: number;
}

export interface VioletLake {
  key: number;
  x: number;
  z: number;
  R: number;
  W: number;
  level: number;
}

export interface VioletSampler {
  probe(ax: number, az: number, out: VioletProbe, wantRoad: boolean): void;
  /** CONFIG.terrain.lake.cell. */
  lakeCell(): number;
  /** The lake of a lake cell (null = none). */
  lake(ci: number, cj: number): VioletLake | null;
  /** r / (R × wobble) of an ABSOLUTE point relative to a lake (< 1.05 = in the water). */
  lakeR(L: VioletLake, ax: number, az: number): number;
}

let SAMPLER: VioletSampler | null = null;
export function setVioletSampler(s: VioletSampler): void {
  SAMPLER = s;
  resetVioletSites();
}
export function hasVioletSampler(): boolean {
  return SAMPLER !== null;
}

/** Tunables (pure data: the workers use the same numbers). */
export const VSITES = {
  walkway: { chance: 0.6, ringMin: 34, ringMax: 46, ringTrees: 5, clearHub: 12, clearRing: 8, clearRamp: 14, clearBridge: 4.5 },
  lodge: { chance: 0.7, setback: 17, clear: 19, deckClear: 12 },
  dome: { cell: 4200, chance: 0.5, rMin: 24, rMax: 32, clear: 9 },
  arch: { cell: 9000, chance: 0.6, spanMin: 170, spanMax: 260, clearFoot: 30 },
  garden: { cell: 7000, chance: 0.6, rMin: 140, rMax: 200, pMin: 16, pMax: 24, clear: 5 },
} as const;

// ─────────────────────────────── memo ───────────────────────────────

class CellMemo<T> {
  private m = new Map<number, T | null>();
  private seed = NaN;
  peek(ci: number, cj: number, seed: number): T | null | undefined {
    if (seed !== this.seed || this.m.size > 4096) {
      this.m.clear();
      this.seed = seed;
    }
    return this.m.get((ci + 32768) * 65536 + (cj + 32768));
  }
  put(ci: number, cj: number, v: T | null): T | null {
    this.m.set((ci + 32768) * 65536 + (cj + 32768), v);
    return v;
  }
  clear(): void {
    this.m.clear();
  }
}

const P: VioletProbe = { h: 0, violet: false, lake: NaN, lakeR: 9, coast: 1e9, river: 1e9, riverLevel: NaN, road: 1e9 };

/** Dry, violet, off the roads (by `road` m) at an ABSOLUTE point; leaves the probe in P. */
function okAt(ax: number, az: number, road: number): boolean {
  const S = SAMPLER;
  if (!S) return false;
  S.probe(ax, az, P, road > 0);
  if (!P.violet) return false;
  if (P.coast < 120 || P.h < 1.5) return false;
  if (P.lake === P.lake && (P.lakeR < 1.25 || P.h < P.lake + 1.2)) return false;
  if (P.river < 45 || (P.riverLevel === P.riverLevel && P.h < P.riverLevel + 2)) return false;
  return P.road >= road;
}

// ─────────────────────────────── tree-top walkway ───────────────────────────────

export interface WalkTree {
  x: number;
  z: number;
  /** Nominal platform height above the tree's ground (m; the live module levels the decks). */
  h: number;
  /** Platform radius (m). */
  r: number;
  hub: boolean;
  /** The spiral ramp winds up this tree. */
  ramp: boolean;
}

export interface WalkwaySite {
  key: string;
  ci: number;
  cj: number;
  /** Grove centre (= the hub tree) and radius. */
  x: number;
  z: number;
  gr: number;
  trees: WalkTree[];
  /** Bridge pairs, flat: [a0, b0, a1, b1, …] (tree indices). */
  bridges: number[];
}

const walkMemo = new CellMemo<WalkwaySite>();

/** The walkway of a grove cell (null = none). Memoized. */
export function walkwayAt(ci: number, cj: number, seed: number): WalkwaySite | null {
  const hit = walkMemo.peek(ci, cj, seed);
  if (hit !== undefined) return hit;
  if (!SAMPLER) return null;
  const W = VSITES.walkway;
  const g = groveSite(ci, cj, seed);
  if (!g || hash2(seed, ci, cj, 4940) > W.chance) return walkMemo.put(ci, cj, null);
  if (!okAt(g.x, g.z, 16)) return walkMemo.put(ci, cj, null);
  const trees: WalkTree[] = [{ x: g.x, z: g.z, h: 22, r: 7, hub: true, ramp: false }];
  const R0 = W.ringMin + (W.ringMax - W.ringMin) * hash2(seed, ci, cj, 4941);
  const th0 = hash2(seed, ci, cj, 4942) * Math.PI * 2;
  const ring: number[] = [];
  let ramp = false;
  for (let k = 0; k < W.ringTrees; k++) {
    const a = th0 + (k / W.ringTrees) * Math.PI * 2 + (hash2(seed, ci * 7 + k, cj, 4943) - 0.5) * 0.25;
    const rr = R0 * (0.92 + 0.16 * hash2(seed, ci, cj * 7 + k, 4944));
    const x = g.x + Math.cos(a) * rr;
    const z = g.z + Math.sin(a) * rr;
    const wantRamp: boolean = !ramp;
    if (!okAt(x, z, wantRamp ? 16 : 10)) {
      ring.push(-1);
      continue;
    }
    const isRamp: boolean = wantRamp;
    ramp = ramp || isRamp;
    ring.push(trees.length);
    trees.push({ x, z, h: 14 + 5 * hash2(seed, ci * 7 + k, cj, 4945), r: isRamp ? 8 : 4.6, hub: false, ramp: isRamp });
  }
  if (trees.length < 4) return walkMemo.put(ci, cj, null);
  const bridges: number[] = [];
  for (let k = 0; k < ring.length; k++) {
    const a = ring[k];
    const b = ring[(k + 1) % ring.length];
    if (a >= 0 && b >= 0 && a !== b) bridges.push(a, b);
  }
  for (const k of [0, 2, 3]) if (ring[k] >= 0) bridges.push(0, ring[k]);
  return walkMemo.put(ci, cj, { key: `${ci}_${cj}`, ci, cj, x: g.x, z: g.z, gr: g.r, trees, bridges });
}

/** Walkway clear weight (1 = no structure) at an ABSOLUTE point inside a walkway site. */
function walkClear(w: WalkwaySite, ax: number, az: number): number {
  const W = VSITES.walkway;
  let v = 1;
  for (let k = 0; k < w.trees.length; k++) {
    const t = w.trees[k];
    const c = t.hub ? W.clearHub : t.ramp ? W.clearRamp : W.clearRing;
    const dx = ax - t.x;
    const dz = az - t.z;
    const d2 = dx * dx + dz * dz;
    if (d2 < (c + 5) * (c + 5)) v = Math.min(v, Math.max(0, (Math.sqrt(d2) - c) / 5));
  }
  for (let k = 0; k + 1 < w.bridges.length; k += 2) {
    const a = w.trees[w.bridges[k]];
    const b = w.trees[w.bridges[k + 1]];
    const ex = b.x - a.x;
    const ez = b.z - a.z;
    const L2 = ex * ex + ez * ez;
    if (L2 < 1) continue;
    const t = Math.max(0, Math.min(1, ((ax - a.x) * ex + (az - a.z) * ez) / L2));
    const px = a.x + ex * t - ax;
    const pz = a.z + ez * t - az;
    const d = Math.sqrt(px * px + pz * pz);
    if (d < W.clearBridge + 4) v = Math.min(v, Math.max(0, (d - W.clearBridge) / 4));
  }
  return v;
}

// ─────────────────────────────── glass lodge ───────────────────────────────

export interface LodgeSite {
  key: string;
  lake: VioletLake;
  /** Lodge centre (ABSOLUTE) and facing (rad, about +Y, 0 = +Z): its front (+Z) looks at the lake. */
  x: number;
  z: number;
  yaw: number;
  /** Distance from the lodge centre to the waterline along the facing (m). */
  shore: number;
}

const lodgeMemo = new CellMemo<LodgeSite>();

/** The lodge of a lake cell (null = none). Memoized. */
export function lodgeAt(ci: number, cj: number, seed: number): LodgeSite | null {
  const hit = lodgeMemo.peek(ci, cj, seed);
  if (hit !== undefined) return hit;
  const S = SAMPLER;
  if (!S) return null;
  const L = S.lake(ci, cj);
  if (!L || hash2(seed, ci, cj, 4946) > VSITES.lodge.chance) return lodgeMemo.put(ci, cj, null);
  const th0 = hash2(seed, ci, cj, 4947) * Math.PI * 2;
  for (let k = 0; k < 4; k++) {
    const a = th0 + k * Math.PI * 0.5;
    const dx = Math.sin(a);
    const dz = Math.cos(a);
    // the waterline along this bearing
    let rs = -1;
    for (let r = L.R * 0.6; r < L.R * 1.9; r += 3) {
      if (S.lakeR(L, L.x + dx * r, L.z + dz * r) >= 1.05) {
        rs = r;
        break;
      }
    }
    if (rs < 0) continue;
    const rc = rs + VSITES.lodge.setback;
    const x = L.x + dx * rc;
    const z = L.z + dz * rc;
    if (!lodgeGround(L, x, z, dx, dz)) continue;
    return lodgeMemo.put(ci, cj, { key: `${ci}_${cj}`, lake: L, x, z, yaw: Math.atan2(-dx, -dz), shore: rc - rs });
  }
  return lodgeMemo.put(ci, cj, null);
}

/** The lodge footprint (centre + 4 corners, 20 × 13 m) is violet, above the water and off the roads. */
function lodgeGround(L: VioletLake, x: number, z: number, dx: number, dz: number): boolean {
  const S = SAMPLER!;
  for (let k = 0; k < 5; k++) {
    const u = k === 0 ? 0 : k < 3 ? 10 : -10; // along the shore
    const v = k === 0 ? 0 : k % 2 ? 7 : -7; // toward (−) / away from (+) the lake
    const px = x - dz * u + dx * v;
    const pz = z + dx * u + dz * v;
    S.probe(px, pz, P, k === 0);
    if (!P.violet || P.coast < 120) return false;
    if (S.lakeR(L, px, pz) < 1.08 || P.h < L.level + 0.6) return false;
    if (P.river < 40) return false;
    if (k === 0 && P.road < 40) return false;
  }
  return true;
}

function lodgeClear(s: LodgeSite, ax: number, az: number): number {
  const C = VSITES.lodge;
  const dx = ax - s.x;
  const dz = az - s.z;
  const d2 = dx * dx + dz * dz;
  let v = 1;
  if (d2 < (C.clear + 6) * (C.clear + 6)) v = Math.max(0, (Math.sqrt(d2) - C.clear) / 6);
  // the deck / jetty strip toward the water
  const fx = Math.sin(s.yaw);
  const fz = Math.cos(s.yaw);
  const along = dx * fx + dz * fz;
  const side = Math.abs(-dx * fz + dz * fx);
  if (along > 0 && along < s.shore + 30 && side < C.deckClear + 4) v = Math.min(v, Math.max(0, (side - C.deckClear) / 4));
  // the drive-in lane behind it (a car starts 52 m back, climbs the back ramp, crosses the living room)
  const lane = Math.abs(-dx * fz + dz * fx - 2);
  if (along < 0 && along > -62 && lane < 9) v = Math.min(v, Math.max(0, (lane - 5) / 4));
  return v;
}

// ─────────────────────────────── pollen research dome ───────────────────────────────

export interface DomeSite {
  key: string;
  x: number;
  z: number;
  /** Dome radius (m). */
  r: number;
  yaw: number;
}

const domeMemo = new CellMemo<DomeSite>();

function domeCentre(ci: number, cj: number, seed: number, out: { x: number; z: number; r: number }): boolean {
  const D = VSITES.dome;
  if (hash2(seed, ci, cj, 4950) > D.chance) return false;
  out.x = (ci + 0.22 + 0.56 * hash2(seed, ci, cj, 4951)) * D.cell;
  out.z = (cj + 0.22 + 0.56 * hash2(seed, ci, cj, 4952)) * D.cell;
  out.r = D.rMin + (D.rMax - D.rMin) * hash2(seed, ci, cj, 4953);
  return true;
}
const DC = { x: 0, z: 0, r: 0 };

/** The dome of a dome cell (null = none). Memoized. */
export function domeAt(ci: number, cj: number, seed: number): DomeSite | null {
  const hit = domeMemo.peek(ci, cj, seed);
  if (hit !== undefined) return hit;
  if (!SAMPLER || !domeCentre(ci, cj, seed, DC)) return domeMemo.put(ci, cj, null);
  const { x, z, r } = DC;
  if (!okAt(x, z, r + 25)) return domeMemo.put(ci, cj, null);
  let lo = P.h;
  let hi = P.h;
  for (let k = 0; k < 4; k++) {
    const a = k * Math.PI * 0.5 + 0.4;
    if (!okAt(x + Math.cos(a) * (r + 4), z + Math.sin(a) * (r + 4), 0)) return domeMemo.put(ci, cj, null);
    lo = Math.min(lo, P.h);
    hi = Math.max(hi, P.h);
  }
  if (hi - lo > r * 0.35) return domeMemo.put(ci, cj, null);
  return domeMemo.put(ci, cj, { key: `${ci}_${cj}`, x, z, r, yaw: hash2(seed, ci, cj, 4954) * Math.PI * 2 });
}

// ─────────────────────────────── lavender arch ───────────────────────────────

export interface ArchSite {
  key: string;
  /** Centre (ABSOLUTE, between the feet), span axis yaw (the feet lie along (cos yaw, 0, −sin yaw)). */
  x: number;
  z: number;
  yaw: number;
  span: number;
  height: number;
}

const archMemo = new CellMemo<ArchSite>();

function archCentre(ci: number, cj: number, seed: number, out: { x: number; z: number; r: number }): boolean {
  const A = VSITES.arch;
  if (hash2(seed, ci, cj, 4960) > A.chance) return false;
  out.x = (ci + 0.25 + 0.5 * hash2(seed, ci, cj, 4961)) * A.cell;
  out.z = (cj + 0.25 + 0.5 * hash2(seed, ci, cj, 4962)) * A.cell;
  out.r = A.spanMin + (A.spanMax - A.spanMin) * hash2(seed, ci, cj, 4963);
  return true;
}

/** The arch of an arch cell (null = none). Memoized. */
export function archAt(ci: number, cj: number, seed: number): ArchSite | null {
  const hit = archMemo.peek(ci, cj, seed);
  if (hit !== undefined) return hit;
  if (!SAMPLER || !archCentre(ci, cj, seed, DC)) return archMemo.put(ci, cj, null);
  const { x, z, r: span } = DC;
  const yaw = hash2(seed, ci, cj, 4964) * Math.PI;
  const ux = Math.cos(yaw);
  const uz = -Math.sin(yaw);
  if (!okAt(x, z, 0)) return archMemo.put(ci, cj, null);
  for (const s of [-1, 1]) if (!okAt(x + ux * s * span * 0.5, z + uz * s * span * 0.5, 40)) return archMemo.put(ci, cj, null);
  const height = span * (0.55 + 0.2 * hash2(seed, ci, cj, 4965));
  return archMemo.put(ci, cj, { key: `${ci}_${cj}`, x, z, yaw, span, height });
}

function archClear(s: ArchSite, ax: number, az: number): number {
  const C = VSITES.arch.clearFoot;
  const ux = Math.cos(s.yaw);
  const uz = -Math.sin(s.yaw);
  let v = 1;
  for (const k of [-1, 1]) {
    const dx = ax - (s.x + ux * k * s.span * 0.5);
    const dz = az - (s.z + uz * k * s.span * 0.5);
    const d2 = dx * dx + dz * dz;
    if (d2 < (C + 8) * (C + 8)) v = Math.min(v, Math.max(0, (Math.sqrt(d2) - C) / 8));
  }
  return v;
}

// ─────────────────────────────── pillar garden ───────────────────────────────

export interface GardenPillar {
  x: number;
  z: number;
  /** Base radius and height (m). */
  r: number;
  h: number;
  /** Lean (rad) toward `leanYaw`. */
  lean: number;
  leanYaw: number;
  /** 0 bare · 1 hanging garden (violet crown + glowing veils) · 2 cyan crystal cluster. */
  cap: number;
}

export interface GardenSite {
  key: string;
  x: number;
  z: number;
  R: number;
  pillars: GardenPillar[];
}

const gardenMemo = new CellMemo<GardenSite>();

function gardenCentre(ci: number, cj: number, seed: number, out: { x: number; z: number; r: number }): boolean {
  const G = VSITES.garden;
  if (hash2(seed, ci, cj, 4970) > G.chance) return false;
  out.x = (ci + 0.25 + 0.5 * hash2(seed, ci, cj, 4971)) * G.cell;
  out.z = (cj + 0.25 + 0.5 * hash2(seed, ci, cj, 4972)) * G.cell;
  out.r = G.rMin + (G.rMax - G.rMin) * hash2(seed, ci, cj, 4973);
  return true;
}

/** The pillar garden of a garden cell (null = none). Memoized (~40 terrain probes on a miss). */
export function gardenAt(ci: number, cj: number, seed: number): GardenSite | null {
  const hit = gardenMemo.peek(ci, cj, seed);
  if (hit !== undefined) return hit;
  if (!SAMPLER || !gardenCentre(ci, cj, seed, DC)) return gardenMemo.put(ci, cj, null);
  const { x, z, r: R } = DC;
  if (!okAt(x, z, 60)) return gardenMemo.put(ci, cj, null);
  const G = VSITES.garden;
  const want = G.pMin + Math.floor((G.pMax - G.pMin + 1) * hash2(seed, ci, cj, 4974));
  const pillars: GardenPillar[] = [];
  for (let i = 0; i < want * 3 && pillars.length < want; i++) {
    const a = hash2(seed, ci * 97 + i, cj, 4975) * Math.PI * 2;
    const rad = R * Math.sqrt(hash2(seed, ci, cj * 97 + i, 4976));
    const px = x + Math.cos(a) * rad;
    const pz = z + Math.sin(a) * rad;
    const hr = hash2(seed, ci * 31 + i, cj * 17, 4977);
    const r = 3.5 + 4.5 * hr;
    let clash = false;
    for (const q of pillars) {
      const dx = q.x - px;
      const dz = q.z - pz;
      const m = q.r + r + 9;
      if (dx * dx + dz * dz < m * m) {
        clash = true;
        break;
      }
    }
    if (clash || !okAt(px, pz, r + 12)) continue;
    const hh = hash2(seed, ci * 17 + i, cj * 31, 4978);
    const capH = hash2(seed, ci + i * 13, cj - i * 7, 4979);
    pillars.push({
      x: px,
      z: pz,
      r,
      h: (28 + 57 * hh) * (1 - 0.35 * (rad / R)) + r * 2,
      lean: 0.07 * hash2(seed, ci - i, cj + i, 4975),
      leanYaw: hash2(seed, ci + i, cj - i, 4976) * Math.PI * 2,
      cap: capH < 0.45 ? 1 : capH < 0.7 ? 2 : 0,
    });
  }
  if (pillars.length < 8) return gardenMemo.put(ci, cj, null);
  return gardenMemo.put(ci, cj, { key: `${ci}_${cj}`, x, z, R, pillars });
}

function gardenClear(s: GardenSite, ax: number, az: number): number {
  const C = VSITES.garden.clear;
  let v = 1;
  for (const p of s.pillars) {
    const dx = ax - p.x;
    const dz = az - p.z;
    const m = p.r + C + 4;
    const d2 = dx * dx + dz * dz;
    if (d2 < m * m) v = Math.min(v, Math.max(0, (Math.sqrt(d2) - p.r - C) / 4));
  }
  return v;
}

// ─────────────────────────────── the scatter mask ───────────────────────────────

/**
 * 0..1 clearing weight at an ABSOLUTE point (0 = a structure stands here: no tree, tuft or boulder). Cheap early-outs
 * from the hashed centres; the memoized site functions only run near a site. Used by the B14 def's masks.
 */
export function violetClear(ax: number, az: number, seed: number): number {
  const S = SAMPLER;
  if (!S) return 1;
  let v = 1;
  // walkway in this grove cell
  {
    const ci = Math.floor(ax / GROVE_CELL);
    const cj = Math.floor(az / GROVE_CELL);
    const g = groveSite(ci, cj, seed);
    if (g && (ax - g.x) * (ax - g.x) + (az - g.z) * (az - g.z) < 75 * 75) {
      const w = walkwayAt(ci, cj, seed);
      if (w) v = Math.min(v, walkClear(w, ax, az));
    }
  }
  // lodges on the lakes of the 3×3 lake cells around
  {
    const cell = S.lakeCell();
    const ci = Math.floor(ax / cell);
    const cj = Math.floor(az / cell);
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        const L = S.lake(ci + di, cj + dj);
        if (!L) continue;
        const m = L.R * 1.9 + 60;
        if ((ax - L.x) * (ax - L.x) + (az - L.z) * (az - L.z) > m * m) continue;
        const s = lodgeAt(ci + di, cj + dj, seed);
        if (s) v = Math.min(v, lodgeClear(s, ax, az));
      }
    }
  }
  // dome
  {
    const D = VSITES.dome;
    const ci = Math.floor(ax / D.cell);
    const cj = Math.floor(az / D.cell);
    if (domeCentre(ci, cj, seed, DC)) {
      const m = DC.r + D.clear + 6;
      const dx = ax - DC.x;
      const dz = az - DC.z;
      if (dx * dx + dz * dz < m * m) {
        const s = domeAt(ci, cj, seed);
        if (s) v = Math.min(v, Math.max(0, (Math.sqrt(dx * dx + dz * dz) - s.r - D.clear) / 6));
      }
    }
  }
  // arch feet
  {
    const A = VSITES.arch;
    const ci = Math.floor(ax / A.cell);
    const cj = Math.floor(az / A.cell);
    if (archCentre(ci, cj, seed, DC)) {
      const m = DC.r * 0.5 + A.clearFoot + 10;
      if ((ax - DC.x) * (ax - DC.x) + (az - DC.z) * (az - DC.z) < m * m) {
        const s = archAt(ci, cj, seed);
        if (s) v = Math.min(v, archClear(s, ax, az));
      }
    }
  }
  // garden pillars
  {
    const G = VSITES.garden;
    const ci = Math.floor(ax / G.cell);
    const cj = Math.floor(az / G.cell);
    if (gardenCentre(ci, cj, seed, DC)) {
      const m = DC.r + 20;
      if ((ax - DC.x) * (ax - DC.x) + (az - DC.z) * (az - DC.z) < m * m) {
        const s = gardenAt(ci, cj, seed);
        if (s) v = Math.min(v, gardenClear(s, ax, az));
      }
    }
  }
  return v;
}

/** Forget every memoized site (the biome mapping changed: `biome force`, live def edits). */
export function resetVioletSites(): void {
  walkMemo.clear();
  lodgeMemo.clear();
  domeMemo.clear();
  archMemo.clear();
  gardenMemo.clear();
}

// ─────────────────────────────── queries for the live module (allocating: commands, the streamer) ───────────────────────────────

export type VioletSiteKind = 'walkway' | 'lodge' | 'dome' | 'arch' | 'garden';

export interface VioletSiteRef {
  kind: VioletSiteKind;
  key: string;
  /** ABSOLUTE centre. */
  x: number;
  z: number;
  site: WalkwaySite | LodgeSite | DomeSite | ArchSite | GardenSite;
}

/** Cell size per kind (the lodge uses the lake cells). */
export function siteCell(kind: VioletSiteKind): number {
  switch (kind) {
    case 'walkway':
      return GROVE_CELL;
    case 'lodge':
      return SAMPLER ? SAMPLER.lakeCell() : 3200;
    case 'dome':
      return VSITES.dome.cell;
    case 'arch':
      return VSITES.arch.cell;
    default:
      return VSITES.garden.cell;
  }
}

/** The site of one cell of a kind (memoized; null = none). */
export function siteOfCell(kind: VioletSiteKind, ci: number, cj: number, seed: number): VioletSiteRef | null {
  switch (kind) {
    case 'walkway': {
      const s = walkwayAt(ci, cj, seed);
      return s ? { kind, key: `walkway.${s.key}`, x: s.x, z: s.z, site: s } : null;
    }
    case 'lodge': {
      const s = lodgeAt(ci, cj, seed);
      return s ? { kind, key: `lodge.${s.key}`, x: s.x, z: s.z, site: s } : null;
    }
    case 'dome': {
      const s = domeAt(ci, cj, seed);
      return s ? { kind, key: `dome.${s.key}`, x: s.x, z: s.z, site: s } : null;
    }
    case 'arch': {
      const s = archAt(ci, cj, seed);
      return s ? { kind, key: `arch.${s.key}`, x: s.x, z: s.z, site: s } : null;
    }
    default: {
      const s = gardenAt(ci, cj, seed);
      return s ? { kind, key: `garden.${s.key}`, x: s.x, z: s.z, site: s } : null;
    }
  }
}

/** True when the cell's site is already memoized (no terrain probes needed to answer). */
export function siteCached(kind: VioletSiteKind, ci: number, cj: number, seed: number): boolean {
  switch (kind) {
    case 'walkway':
      return walkMemo.peek(ci, cj, seed) !== undefined;
    case 'lodge':
      return lodgeMemo.peek(ci, cj, seed) !== undefined;
    case 'dome':
      return domeMemo.peek(ci, cj, seed) !== undefined;
    case 'arch':
      return archMemo.peek(ci, cj, seed) !== undefined;
    default:
      return gardenMemo.peek(ci, cj, seed) !== undefined;
  }
}
