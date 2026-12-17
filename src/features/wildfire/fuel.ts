import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle, DestructibleKind } from '../damage/types';

/**
 * D05 · what a 16 m cell burns like, sampled once (lazily, when a burning neighbour first threatens it).
 * fuel 0..1 (burn time, flame height, spread chance), ease (fine fuels catch faster: grass and wheat run, forests
 * roar), kind (look), tint (B14 magenta flames), the D01 building standing in it.
 */
export const K_NONE = 0;
export const K_FOREST = 1;
export const K_FIELD = 2;
export const K_GRASS = 3;
export const K_DIRT = 4;
export const K_PARK = 5;
export const K_BUILDING = 6;
export const K_BRUSH = 7;
export const KIND_NAMES = ['none', 'forest', 'field', 'grass', 'dirt', 'park', 'building', 'brush'];

/** Highest `ease` of any kind (rejection sampling bound in the spread step). */
export const EASE_MAX = 1.5;

/** Building box (ABSOLUTE centre x/z, LOCAL-free) for facade flames and directed D01 hits. */
export interface BldInfo {
  handle: DestructibleHandle;
  ax: number;
  az: number;
  hw: number;
  hd: number;
  yaw: number;
  base: number;
  top: number;
}

export interface CellSample {
  fuel: number;
  ease: number;
  kind: number;
  /** Ground height at the centre (m, absolute = local: Y is never shifted). */
  y: number;
  tint: number;
  bld: BldInfo | null;
}

const FOREST: ReadonlySet<string> = new Set(['forest', 'pine', 'jungle', 'violet', 'fungus']);
/** Grass fuel by biome (cover name from terrain.biomeAt); unknown → 0.5. */
const GRASS: Readonly<Record<string, number>> = {
  meadow: 0.6, savanna: 1.2 /* T2 hook (B07): dry savanna grass burns fast */, suburbs: 0.5, farmland: 0.6, cliffs: 0.45, rockyHills: 0.45, alpine: 0.4, tundra: 0.35,
  dunes: 0.12, beach: 0.04, mud: 0.08, candy: 0.55, voxel: 0.5, bone: 0.1, desert: 0.06, neon: 0.25, airport: 0.4,
  ocean: 0, lake: 0, river: 0, road: 0, salt: 0, ice: 0, lava: 0, crystal: 0, ash: 0, glass: 0, metal: 0, cloud: 0,
  snow: 0, rock: 0, grid: 0,
};
const BUILDING_KINDS: readonly DestructibleKind[] = ['building'];
const _hs: DestructibleHandle[] = [];
const _p = new THREE.Vector3();

function biomeOf(ctx: GameContext, lx: number, lz: number): string {
  try {
    return ctx.terrain ? ctx.terrain.biomeAt(lx, lz) : 'meadow';
  } catch {
    return 'meadow';
  }
}

/** Sample the cell whose centre is the LOCAL point (lx, lz) into `out` (returned). ~10–40 µs. */
export function sampleCell(ctx: GameContext, lx: number, lz: number, out: CellSample): CellSample {
  out.fuel = 0;
  out.ease = 1;
  out.kind = K_NONE;
  out.tint = 0;
  out.bld = null;
  const w = ctx.world;
  let y = 0;
  try {
    y = w.groundHeightAt(lx, lz);
  } catch {
    /* keep 0 */
  }
  out.y = Number.isFinite(y) ? y : 0;
  let surf = 'grass';
  try {
    surf = w.surfaceAt(lx, lz);
  } catch {
    /* grass */
  }
  if (surf === 'water') return out;

  // a building standing in the cell (D01 handle; D02 city lots, towns): the lot burns through D01 'fire'
  const dmg = ctx.damage;
  if (dmg) {
    const n = dmg.query(_p.set(lx, out.y + 2.5, lz), 3, _hs, BUILDING_KINDS);
    for (let i = 0; i < n; i++) {
      const h = _hs[i];
      if (h.dead) continue;
      const s = h.spec;
      const off = ctx.origin.offset;
      const hw = s.half ? s.half.x : (s.radius ?? 6);
      const hd = s.half ? s.half.z : (s.radius ?? 6);
      const hh = s.half ? s.half.y : (s.height ?? 10) / 2;
      out.bld = { handle: h, ax: s.center.x + off.x, az: s.center.z + off.z, hw, hd, yaw: s.yaw ?? 0, base: s.center.y - hh, top: s.center.y + hh };
      out.kind = K_BUILDING;
      out.fuel = s.material === 'wood' ? 0.9 : s.material === 'glass' ? 0.55 : 0.7;
      out.ease = 1;
      break;
    }
    if (out.bld) return out;
  }

  switch (surf) {
    case 'foliage':
      out.fuel = 1;
      out.kind = K_FOREST;
      break;
    case 'wood':
      out.fuel = 0.8;
      out.kind = K_BRUSH;
      break;
    case 'dirt':
      out.fuel = 0.2;
      out.kind = K_DIRT;
      out.ease = 0.6;
      break;
    case 'gravel':
      out.fuel = 0.06;
      out.kind = K_DIRT;
      out.ease = 0.4;
      break;
    case 'grass': {
      const b = biomeOf(ctx, lx, lz);
      if (FOREST.has(b)) {
        out.fuel = 1;
        out.kind = K_FOREST;
      } else if (b === 'farmland') {
        const ff = ctx.terrain?.fieldFuel?.(lx, lz) ?? -1;
        if (ff >= 0) {
          // wheat / fallow 1, canola 0.8, pasture 0.5, green crops 0.3, ploughed 0
          out.fuel = 0.8 * Math.max(0.08, ff);
          out.kind = K_FIELD;
          out.ease = 1.5;
        } else {
          out.fuel = 0.6;
          out.kind = K_GRASS;
          out.ease = 1.3;
        }
      } else if (b === 'city') {
        let park = false;
        try {
          park = w.districtAt(lx, lz) === 'park';
        } catch {
          /* no */
        }
        out.fuel = park ? 0.5 : 0.35;
        out.kind = K_PARK;
        out.ease = 1.1;
      } else {
        out.fuel = GRASS[b] ?? 0.5;
        out.kind = out.fuel > 0 ? K_GRASS : K_NONE;
        out.ease = 1.3;
      }
      break;
    }
    default:
      return out; // asphalt, concrete, rock, sand, snow, metal, glass, plastic: nothing to burn
  }

  // standing trees (loaded scatter only) make any ground burn longer and taller: a stand = a crown fire
  const T = ctx.terrain;
  if (out.fuel > 0 && T?.fuelNear) {
    let trees = 0;
    try {
      trees = T.fuelNear(_p.set(lx, out.y, lz), 9, 10);
    } catch {
      trees = 0;
    }
    if (trees > 0) {
      out.fuel = Math.max(out.fuel, Math.min(1, 0.5 + 0.08 * trees));
      if (trees >= 3 && out.kind !== K_FIELD) {
        out.kind = K_FOREST;
        out.ease = 1;
      }
    } else if (out.kind === K_FOREST) {
      // a clearing (or charred already): the undergrowth only
      out.fuel = 0.55;
      out.kind = K_GRASS;
      out.ease = 1.2;
    }
  }
  if (out.fuel > 0) {
    try {
      out.tint = T?.biomeDefAt?.(lx, lz)?.palette?.fire !== undefined ? 1 : 0;
    } catch {
      out.tint = 0;
    }
  }
  return out;
}

/** Surfaces between two cells that stop a front (roads, rivers; hard ground unless a building burns on one side). */
export function isBreak(surf: string, buildingSide: boolean): boolean {
  if (surf === 'asphalt' || surf === 'water') return true;
  if (buildingSide) return false;
  return surf === 'concrete' || surf === 'rock' || surf === 'sand' || surf === 'snow' || surf === 'glass' || surf === 'metal' || surf === 'plastic';
}
