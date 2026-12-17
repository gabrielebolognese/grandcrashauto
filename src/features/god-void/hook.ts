/**
 * T2-N16 · The Void: the tiny shared state other lanes' hooks read (pure: no imports, safe in any module).
 *  - `falling`: Rapier body handles currently falling through a void (their colliders lost the G.WORLD bit). Raycast
 *    vehicles (fleet) skip WORLD colliders for these bodies' wheel rays (T6 hook in FleetVehicle).
 *  - `insideLocal(x, z)`: true when a LOCAL x/z is inside an open void (C03 ragdolls, the walker, heroes, the bike /
 *    machine cams: no ground there).
 *  - `erased(c, x, z)`: a query hit on this collider at / under LOCAL x/z should be ignored: it is a static WORLD
 *    collider (ground, road, terrain, a building's base) and x/z is inside a void (T2-N16-b: walker roof rays, hero
 *    sweeps, skydive clearance).
 * Everything stays inert (n = 0) while no void exists.
 */
interface ColliderLike {
  parent(): { isDynamic(): boolean } | null;
  collisionGroups(): number;
}

export const VOID_HOOK = {
  /** Open voids right now (0 = every check is a single compare). */
  n: 0,
  falling: new Set<number>(),
  insideLocal: (_x: number, _z: number): boolean => false,
  /** The G.WORLD membership bit (set by the void system; 1 = core's value). */
  worldBit: 1,
  erased(c: ColliderLike, x: number, z: number): boolean {
    if (VOID_HOOK.n === 0) return false;
    if (((c.collisionGroups() >>> 16) & VOID_HOOK.worldBit) === 0) return false;
    const p = c.parent();
    if (p && p.isDynamic()) return false;
    return VOID_HOOK.insideLocal(x, z);
  },
  /** Ground height for a hook: `g`, or a bottomless -1e4 when LOCAL x/z is inside a void. */
  ground(g: number, x: number, z: number): number {
    return VOID_HOOK.n > 0 && VOID_HOOK.insideLocal(x, z) ? -1e4 : g;
  },
};

let kx = 0;
let kz = 0;
const keepFn = (c: ColliderLike): boolean => !VOID_HOOK.erased(c, kx, kz);
/**
 * A shared query filter predicate (no allocation) that drops the colliders a void erased around LOCAL x/z: pass it to
 * a castRay right away (it keeps the last x/z given). Only worth it while `VOID_HOOK.n > 0`.
 */
export function voidKeep(x: number, z: number): (c: ColliderLike) => boolean {
  kx = x;
  kz = z;
  return keepFn;
}
