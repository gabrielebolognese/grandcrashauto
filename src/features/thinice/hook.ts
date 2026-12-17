/**
 * T6-N05 · Thin Ice: tiny dependency-free hook the player car reads (no imports: safe from src/vehicle).
 * `gripAt(x, y, z, mass)` = the tyre grip multiplier on ice at a LOCAL contact point (0 = not on ice).
 */
export const ICE_HOOK = {
  gripAt: null as null | ((x: number, y: number, z: number, mass: number) => number),
};
