import type * as THREE from 'three';
import { G, RAPIER, groups, type ColliderKind } from '../../core/Physics';
import { CONFIG } from '../../config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';

/**
 * FR-0026 · What a blast over water really hit. The water queries only know x / z, so a roof, a wall or a deck that stands
 * over a pond used to count as "water". `onStructure` asks the physics world; `mostlyLand` asks how big the water is.
 */

/** Collider kinds a building / deck / pier is made of (ships are 'misc': their hits still splash). */
const SOLID: Partial<Record<ColliderKind, true>> = { building: true, staticProp: true, road: true, ground: true };
const WALL: Partial<Record<ColliderKind, true>> = { building: true, staticProp: true };
const FILTER = groups(G.ALL, G.WORLD);
const ROT = { x: 0, y: 0, z: 0, w: 1 };

// answers of this frame: the blast destroys what it hit, so everyone who asks after the damage must get the first answer
const MEMO = 16;
const mx = new Float64Array(MEMO);
const my = new Float64Array(MEMO);
const mz = new Float64Array(MEMO);
const mt = new Float64Array(MEMO).fill(-1);
const mv = new Uint8Array(MEMO);
let head = 0;
// structures hit over water this session (ABSOLUTE): a replay shows the blast again when the roof is long gone
const PAST = 48;
const px = new Float64Array(PAST).fill(1e12);
const py = new Float64Array(PAST);
const pz = new Float64Array(PAST);
let past = 0;

let ray: RAPIER.Ray | null = null;
let ball: RAPIER.Ball | null = null;

/** Water level under a LOCAL x / z, NaN on land. */
export function waterUnder(ctx: GameContext, x: number, z: number): number {
  try {
    const w = ctx.terrain?.waterAt?.(x, z);
    if (w !== null && w !== undefined) return w;
    if (ctx.world.isDeepWater(x, z)) return CONFIG.world.waterLevel ?? 0;
  } catch {
    /* world not ready */
  }
  return NaN;
}

/**
 * True when a blast at LOCAL `p` with water under it hit something that stands over that water: a solid roof / slab /
 * deck below it, or a wall within 1.5 m. Ask BEFORE the damage is applied (the answer is kept for this frame).
 */
export function onStructure(ctx: GameContext, p: THREE.Vector3): boolean {
  const t = GLOBAL_UNIFORMS.uTime.value;
  for (let i = 0; i < MEMO; i++) if (mt[i] === t && mx[i] === p.x && my[i] === p.y && mz[i] === p.z) return mv[i] === 1;
  const wl = waterUnder(ctx, p.x, p.z);
  const hit = wl === wl && p.y > wl + 0.4 && probe(ctx, p, wl);
  mx[head] = p.x;
  my[head] = p.y;
  mz[head] = p.z;
  mt[head] = t;
  mv[head] = hit ? 1 : 0;
  head = (head + 1) % MEMO;
  if (hit) {
    const o = ctx.origin.offset;
    px[past] = p.x + o.x;
    py[past] = p.y;
    pz[past] = p.z + o.z;
    past = (past + 1) % PAST;
  }
  return hit;
}

/** The same question for a blast shown again in a replay: was a structure hit here (LOCAL, within 2 m)? */
export function wasStructure(ctx: GameContext, p: THREE.Vector3): boolean {
  const o = ctx.origin.offset;
  for (let i = 0; i < PAST; i++) if (Math.abs(px[i] - p.x - o.x) < 2 && Math.abs(py[i] - p.y) < 2 && Math.abs(pz[i] - p.z - o.z) < 2) return true;
  return false;
}

function probe(ctx: GameContext, p: THREE.Vector3, wl: number): boolean {
  const world = ctx.physics?.world;
  if (!world) return false;
  try {
    ray ??= new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
    ray.origin.x = p.x;
    ray.origin.y = p.y + 0.6;
    ray.origin.z = p.z;
    // the water itself starts at wl: a pond bed or a sea floor is never reached
    const down = world.castRay(ray, p.y + 0.6 - (wl + 0.3), true, undefined, FILTER, undefined, undefined, (c) => {
      const tag = ctx.physics.tagOf(c.handle);
      return !!tag && SOLID[tag.kind] === true;
    });
    if (down) return true;
    if (p.y < wl + 1.2) return false; // at the waterline: beside a pier is still the water
    ball ??= new RAPIER.Ball(1.5);
    let wall = false;
    world.intersectionsWithShape(p, ROT, ball, (c) => {
      const tag = ctx.physics.tagOf(c.handle);
      if (tag && WALL[tag.kind]) wall = true;
      return !wall;
    }, undefined, FILTER);
    return wall;
  } catch {
    return false;
  }
}

/** True when most of the circle of radius `r` around a LOCAL x / z is land: a pond or a river, small for a blast of that size. */
export function mostlyLand(ctx: GameContext, x: number, z: number, r: number): boolean {
  let dry = 0;
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2;
    const w = waterUnder(ctx, x + Math.cos(a) * r, z + Math.sin(a) * r);
    if (w !== w) dry++;
  }
  return dry >= 5;
}
