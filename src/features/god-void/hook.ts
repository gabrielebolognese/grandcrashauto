/**
 * T2-N16 · The Void: the tiny shared state other lanes' hooks read (pure: no imports, safe in any module).
 *  - `falling`: Rapier body handles currently falling through a void (their colliders lost the G.WORLD bit). Raycast
 *    vehicles (fleet) skip WORLD colliders for these bodies' wheel rays (T6 hook in FleetVehicle).
 *  - `insideLocal(x, z)`: true when a LOCAL x/z is inside an open void (C03 ragdolls: no ground there, T8 hook).
 * Everything stays inert (n = 0) while no void exists.
 */
export const VOID_HOOK = {
  /** Open voids right now (0 = every check is a single compare). */
  n: 0,
  falling: new Set<number>(),
  insideLocal: (_x: number, _z: number): boolean => false,
};
