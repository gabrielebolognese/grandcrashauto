import type { CorridorSegment } from '../../core/genTypes';
import { CONFIG } from '../../config';
import { countryEdgesNearRect, nodeAny } from '../../highway/net/country';
import { edgesNearRect, getNode, nearHome } from '../../highway/net/lattice';
import { hash2 } from '../../terrain/gen/noise';
import { riverAt } from '../../terrain/gen/river';
import { nameOf, registerStructureType, sitesInRect } from '../structures/lattice';
import type { StructureProbe, StructureSite } from '../structures/types';
import { len2 } from '../../core/math';

/**
 * S07 · Chain-reaction sites: the PURE part (worker-safe: no three.js, no DOM, no main-thread state).
 *  - the node kind table (hp, fuses, blast / ignite radii) shared with S03 silos / S09 ammo dumps / S12 tank farms;
 *  - the four lattice site types (refinery, fuel depot, fireworks factory, power plant) registered with S01's
 *    structure lattice (`sitesInRect`), with their footprints, `accept` rules (dry, flat enough, clear of every road
 *    chord, near water) and a road gate (R01-c spurs reach every site);
 *  - `chainPadSegments`: each site's footprint as flat corridor strips (highway/net/corridors.ts): the terrain workers
 *    carve a level gravel yard under the site and keep the trees off it.
 * Every thread that builds terrain or the road network imports this file (through highway/net/siteGates.ts), so the
 * workers and the main thread see the same sites. ABSOLUTE metres; facing `yaw` (THREE convention): site-local +X →
 * (cos yaw, −sin yaw), local +Z (the front, toward the gate) → (sin yaw, cos yaw).
 */

// ─────────────────────────────── node kinds ───────────────────────────────
export type ChainNodeKind =
  | 'tank' | 'sphere' | 'column' | 'pipe' | 'pump' | 'buriedTank' | 'crate' | 'shed' | 'magazine'
  | 'transformer' | 'boiler' | 'canopy' | 'tower' | 'silo' | 'ammo'
  | 'isotank'; // T5-N03: ISO tank containers of a megaport's hazmat row (fast fuse: the row unzips)

export interface ChainKindDef {
  hp: number;
  /** Burn time before the blast (s), × the site pacing factor. */
  fuse: [number, number];
  /** D01 blast reach (m); 0 = no blast (canopies drop, cooling towers collapse). */
  blastR: number;
  /** A blast lights the intact nodes within igniteR (m) with chance igniteP. */
  igniteR: number;
  igniteP: number;
  /** D01 impulse (Δv m/s at the centre). */
  impulse: number;
  /** Visual fireball radius (F01 R, m). */
  fireball: number;
  /** Counts toward the "3 big blasts per second" cap. */
  big: boolean;
  /** Fire scale while burning (0 = no flames: buried / electric). */
  fire: number;
  /** Burning fuel pool after the blast: size (m) and seconds (0 = none). */
  pool: number;
  poolS: number;
  /** Fireworks: shells launched by this node (crates while burning + on the blast, the magazine's finale). */
  shells: number;
  /** D01 destructible kind (X01 lists 'structure' as a weapon target; props / pipes are not). */
  dkind: 'structure' | 'prop' | 'pipe' | 'misc';
}

export const CHAIN_KINDS: Record<ChainNodeKind, ChainKindDef> = {
  tank: { hp: 800, fuse: [2, 6], blastR: 35, igniteR: 60, igniteP: 0.9, impulse: 24, fireball: 20, big: true, fire: 2.4, pool: 13, poolS: 40, shells: 0, dkind: 'structure' },
  sphere: { hp: 700, fuse: [1.5, 4], blastR: 45, igniteR: 70, igniteP: 0.95, impulse: 30, fireball: 27, big: true, fire: 1.6, pool: 0, poolS: 0, shells: 0, dkind: 'structure' },
  column: { hp: 1200, fuse: [3, 7], blastR: 30, igniteR: 50, igniteP: 0.85, impulse: 20, fireball: 14, big: true, fire: 2, pool: 7, poolS: 30, shells: 0, dkind: 'structure' },
  pipe: { hp: 300, fuse: [0.5, 1.5], blastR: 8, igniteR: 45, igniteP: 0.9, impulse: 8, fireball: 4, big: false, fire: 0.9, pool: 0, poolS: 0, shells: 0, dkind: 'pipe' },
  pump: { hp: 150, fuse: [0.8, 2], blastR: 10, igniteR: 14, igniteP: 0.95, impulse: 9, fireball: 5, big: false, fire: 1, pool: 4, poolS: 25, shells: 0, dkind: 'prop' },
  buriedTank: { hp: 2400, fuse: [6, 9], blastR: 25, igniteR: 30, igniteP: 1, impulse: 22, fireball: 16, big: true, fire: 0, pool: 11, poolS: 45, shells: 0, dkind: 'misc' },
  crate: { hp: 120, fuse: [1, 3], blastR: 6, igniteR: 30, igniteP: 0.85, impulse: 6, fireball: 3.5, big: false, fire: 0.8, pool: 0, poolS: 0, shells: 20, dkind: 'prop' },
  shed: { hp: 500, fuse: [2, 4], blastR: 14, igniteR: 26, igniteP: 0.9, impulse: 10, fireball: 8, big: false, fire: 2.2, pool: 0, poolS: 0, shells: 10, dkind: 'structure' },
  magazine: { hp: 2000, fuse: [4, 6], blastR: 60, igniteR: 45, igniteP: 1, impulse: 34, fireball: 34, big: true, fire: 0, pool: 0, poolS: 0, shells: 60, dkind: 'structure' },
  transformer: { hp: 400, fuse: [1, 3], blastR: 12, igniteR: 22, igniteP: 0.9, impulse: 10, fireball: 6, big: false, fire: 1, pool: 3, poolS: 20, shells: 0, dkind: 'structure' },
  boiler: { hp: 1500, fuse: [3, 5], blastR: 50, igniteR: 260, igniteP: 0.9, impulse: 28, fireball: 28, big: true, fire: 2.4, pool: 0, poolS: 0, shells: 0, dkind: 'structure' },
  canopy: { hp: 250, fuse: [0.4, 1.2], blastR: 0, igniteR: 0, igniteP: 0, impulse: 0, fireball: 0, big: false, fire: 1.2, pool: 0, poolS: 0, shells: 0, dkind: 'misc' },
  tower: { hp: 6000, fuse: [1.5, 3], blastR: 0, igniteR: 0, igniteP: 0, impulse: 0, fireball: 0, big: false, fire: 0, pool: 0, poolS: 0, shells: 0, dkind: 'structure' },
  silo: { hp: 900, fuse: [3, 8], blastR: 30, igniteR: 40, igniteP: 0.8, impulse: 18, fireball: 15, big: true, fire: 1.8, pool: 0, poolS: 0, shells: 0, dkind: 'structure' },
  ammo: { hp: 600, fuse: [2, 4], blastR: 20, igniteR: 35, igniteP: 0.9, impulse: 16, fireball: 10, big: true, fire: 1.2, pool: 0, poolS: 0, shells: 0, dkind: 'structure' },
  isotank: { hp: 420, fuse: [0.3, 0.9], blastR: 22, igniteR: 24, igniteP: 1, impulse: 17, fireball: 12, big: true, fire: 1.4, pool: 6, poolS: 30, shells: 0, dkind: 'structure' },
};

// ─────────────────────────────── site kinds ───────────────────────────────
export type ChainSiteKind = 'refinery' | 'depot' | 'fireworks' | 'power' | 'gas' | 'custom';
export const LATTICE_KINDS = ['refinery', 'depot', 'fireworks', 'power'] as const;
export type LatticeKind = (typeof LATTICE_KINDS)[number];

/** Footprint half extents (m, site frame), terrain tolerance, road clearances, the chain's target length (s). */
export const SITE_SIZE: Record<ChainSiteKind, { hx: number; hz: number; maxRange: number; target: number }> = {
  refinery: { hx: 290, hz: 210, maxRange: 16, target: 40 },
  depot: { hx: 170, hz: 125, maxRange: 12, target: 30 },
  fireworks: { hx: 120, hz: 95, maxRange: 10, target: 30 },
  power: { hx: 260, hz: 190, maxRange: 14, target: 30 },
  gas: { hx: 14, hz: 18, maxRange: 99, target: 14 },
  custom: { hx: 60, hz: 60, maxRange: 99, target: 20 },
};

export const SITE_LABEL: Record<ChainSiteKind, string> = {
  refinery: 'Refinery', depot: 'Fuel depot', fireworks: 'Fireworks factory', power: 'Power plant', gas: 'Gas station', custom: 'Fuel dump',
};
export const SITE_ICON: Record<ChainSiteKind, string> = {
  refinery: '🏭', depot: '🛢️', fireworks: '🎆', power: '⚡', gas: '⛽', custom: '🛢️',
};

export const typeId = (k: LatticeKind) => `chain.${k}`;
export const CHAIN_TYPE_IDS: readonly string[] = LATTICE_KINDS.map(typeId);
export function kindOfType(type: string): LatticeKind | null {
  const k = type.startsWith('chain.') ? type.slice(6) : '';
  return (LATTICE_KINDS as readonly string[]).includes(k) ? (k as LatticeKind) : null;
}

// ─────────────────────────────── accept ───────────────────────────────
const SEG_DIST = (px: number, pz: number, ax: number, az: number, bx: number, bz: number): number => {
  const vx = bx - ax, vz = bz - az;
  const vv = vx * vx + vz * vz;
  const t = vv > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / vv)) : 0;
  const dx = ax + vx * t - px, dz = az + vz * t - pz;
  return Math.sqrt(dx * dx + dz * dz);
};

/** No highway chord within `hwClear` m and no country-road chord within `cClear` m of the site centre. */
function clearOfRoads(ax: number, az: number, hwClear: number, cClear: number): boolean {
  try {
    const R = hwClear + 400;
    for (const e of edgesNearRect(ax - R, az - R, ax + R, az + R, 0)) {
      const A = getNode(e.a), B = getNode(e.b);
      if (A && B && SEG_DIST(ax, az, A.x, A.z, B.x, B.z) < hwClear) return false;
    }
    const C = cClear + 300;
    for (const e of countryEdgesNearRect(ax - C, az - C, ax + C, az + C, 0)) {
      const A = nodeAny(e.a), B = nodeAny(e.b);
      if (A && B && SEG_DIST(ax, az, A.x, A.z, B.x, B.z) < cClear) return false;
    }
  } catch {
    return false;
  }
  return true;
}

const H9: number[] = [];

/** The site's floor height (m), or NaN: dry + flat enough over the footprint, clear of roads, the right water nearby. */
function acceptSite(kind: LatticeKind, ax: number, az: number, yaw: number, p: StructureProbe): number {
  const S = SITE_SIZE[kind];
  const R = len2(S.hx, S.hz);
  if (nearHome(ax, az, R + 1800)) return NaN;
  const cs = Math.cos(yaw), sn = Math.sin(yaw);
  H9.length = 0;
  let lo = Infinity, hi = -Infinity;
  for (let a = -1; a <= 1; a++)
    for (let b = -1; b <= 1; b++) {
      const u = a * S.hx, v = b * S.hz;
      const x = ax + u * cs + v * sn, z = az - u * sn + v * cs;
      if (!p.dry(x, z, 140)) return NaN;
      const h = p.height(x, z);
      if (!(h > 1.5)) return NaN;
      H9.push(h);
      if (h < lo) lo = h;
      if (h > hi) hi = h;
    }
  if (hi - lo > S.maxRange) return NaN;
  // water nearby: refineries and depots by a shore (O01 harbours), power plants beside a river (some inland anyway)
  const salt = kind.charCodeAt(0) * 131 + kind.length;
  const roll = hash2(CONFIG.game.seed, Math.round(ax), Math.round(az), 7700 + salt);
  if (kind === 'refinery' || kind === 'depot') {
    const c = p.coast(ax, az);
    if (!(c < 4500) && roll > 0.3) return NaN;
  } else if (kind === 'power') {
    let river = false;
    try {
      for (let k = 0; k < 5 && !river; k++) {
        const x = ax + (k === 1 ? R : k === 2 ? -R : 0), z = az + (k === 3 ? R : k === 4 ? -R : 0);
        if (riverAt(x, z).d < 900) river = true;
      }
    } catch {
      /* rivers off */
    }
    if (!river && roll > 0.3) return NaN;
  }
  if (!clearOfRoads(ax, az, R + 330, R + 170)) return NaN;
  // the floor sits a touch under the mean: the pad cuts more than it fills
  return Math.round(((lo + hi) / 2 - 0.4) * 10) / 10;
}

const NAMES: Record<LatticeKind, (s: number) => string> = {
  refinery: (s) => `${nameOf(s)} Refinery`,
  depot: (s) => `${nameOf(s)} Fuel Depot`,
  fireworks: (s) => `${nameOf(s)} Fireworks`,
  power: (s) => `${nameOf(s)} Power Station`,
};

registerStructureType({
  id: 'chain.refinery', family: 'place', rings: [0, 2], weight: 0.55, spacing: 10000, radius: 380, priority: 14,
  gate: { dist: SITE_SIZE.refinery.hz + 45 }, guarantee: { minR: 5500, maxR: 13000 },
  accept: (ax, az, yaw, p) => acceptSite('refinery', ax, az, yaw, p),
  name: NAMES.refinery,
});
registerStructureType({
  id: 'chain.depot', family: 'place', rings: [0, 2], weight: 0.55, spacing: 9000, radius: 230, priority: 13,
  gate: { dist: SITE_SIZE.depot.hz + 40 }, guarantee: { minR: 3500, maxR: 11000 },
  accept: (ax, az, yaw, p) => acceptSite('depot', ax, az, yaw, p),
  name: NAMES.depot,
});
registerStructureType({
  id: 'chain.fireworks', family: 'place', rings: [0, 1], weight: 0.45, spacing: 12000, radius: 170, priority: 15,
  gate: { dist: SITE_SIZE.fireworks.hz + 40 }, guarantee: { minR: 2600, maxR: 9000 },
  accept: (ax, az, yaw, p) => acceptSite('fireworks', ax, az, yaw, p),
  name: NAMES.fireworks,
});
registerStructureType({
  id: 'chain.power', family: 'place', rings: [0, 2], weight: 0.5, spacing: 14000, radius: 340, priority: 12,
  gate: { dist: SITE_SIZE.power.hz + 45 }, guarantee: { minR: 8000, maxR: 17000 },
  accept: (ax, az, yaw, p) => acceptSite('power', ax, az, yaw, p),
  name: NAMES.power,
});

// ─────────────────────────────── terrain pads ───────────────────────────────
const SCRATCH: StructureSite[] = [];
const PAD_MARGIN = 25;
let busy = false;

/**
 * Chain sites as flat formation strips (corridorsInRect, terrain workers): the terrain is cut / filled level to the
 * site floor under the footprint (+ a margin) and blends out beyond it; no trees grow on corridor strips.
 */
export function chainPadSegments(minX: number, minZ: number, maxX: number, maxZ: number, out: CorridorSegment[], cachedOnly = false): void {
  if (busy) return; // a site's own placement queried the corridors (never: accept reads chords, not corridors)
  busy = true;
  try {
    const reach = 420;
    const list = sitesInRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, CONFIG.game.seed, SCRATCH, CHAIN_TYPE_IDS, cachedOnly);
    for (const s of list) {
      const k = kindOfType(s.type);
      if (!k) continue;
      const S = SITE_SIZE[k];
      const hx = S.hx + PAD_MARGIN, hz = S.hz + PAD_MARGIN;
      const r = len2(hx, hz);
      if (s.ax + r < minX || s.ax - r > maxX || s.az + r < minZ || s.az - r > maxZ) continue;
      const cs = Math.cos(s.yaw), sn = Math.sin(s.yaw);
      const N = Math.max(1, Math.ceil(hz / 45));
      const hs = hz / N;
      const u = hx - hs; // the strips' round caps reach ±hx
      for (let q = 0; q < N; q++) {
        const v = -hz + hs * (2 * q + 1);
        out.push({
          ax: s.ax - u * cs + v * sn, az: s.az + u * sn + v * cs,
          bx: s.ax + u * cs + v * sn, bz: s.az - u * sn + v * cs,
          ya: s.ay, yb: s.ay, halfWidth: hs, kind: 'road',
        });
      }
    }
  } catch {
    /* never break terrain generation */
  } finally {
    busy = false;
  }
}

/** Chain sites in an ABSOLUTE rect (cachedOnly: never places a cell; menus / place lists). */
export function chainSitesInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: StructureSite[] = [], cachedOnly = false): StructureSite[] {
  return sitesInRect(minX, minZ, maxX, maxZ, CONFIG.game.seed, out, CHAIN_TYPE_IDS, cachedOnly);
}
