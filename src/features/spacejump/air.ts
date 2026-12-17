/**
 * Y07 · the shared air model (PURE, worker-safe): ρ(h) = ρ0 · e^(−h / 8,500). Jets (P01) and the re-entry glow read
 * it; C07's skydive has its own space-jump phase (thin air above 15 km).
 */
export const RHO0 = 1.225;
export const SCALE_H = 8500;

/** Air density (kg/m³) at ABSOLUTE height h (m above sea level). */
export function airDensity(h: number): number {
  return RHO0 * Math.exp(-Math.max(0, h) / SCALE_H);
}

/** ρ(h) / ρ0 (0..1). */
export function airRatio(h: number): number {
  return Math.exp(-Math.max(0, h) / SCALE_H);
}

/** Speed of sound used for Mach numbers (m/s, the game's constant). */
export const MACH1 = 343;
