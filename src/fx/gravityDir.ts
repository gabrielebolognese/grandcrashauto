import { CONFIG } from '../config';

/**
 * ASK-T2 (T2-N11 world tilt): the world's gravity direction (unit vector, default 0,-1,0), written by god-tilt into
 * CONFIG.physics.gravityDir. T8's own movers (fx particles, the walker, the hero, NPC topples) read it here.
 */
const DOWN = { x: 0, y: -1, z: 0 } as const;

/** The gravity direction (unit; never null). */
export const gravityDir = (): { readonly x: number; readonly y: number; readonly z: number } => CONFIG.physics.gravityDir ?? DOWN;

/** True when the world is tilted at all (gravity not straight down). */
export const isTilted = (): boolean => {
  const g = CONFIG.physics.gravityDir;
  return !!g && g.y > -0.99999;
};

/** How hard the world is tilted for a standing person: 0 = straight down, 1 = ≥ topple angle / gravity sideways or up. */
export const toppleAmount = (): number => {
  const g = CONFIG.physics.gravityDir;
  if (!g || g.y <= -0.99999) return 0;
  // sideways part (sin of the tilt angle); gravity pointing up (y > 0) = everybody falls off the ground
  if (g.y >= 0) return 1;
  const h = Math.sqrt(g.x * g.x + g.z * g.z);
  return Math.min(1, h / 0.42); // ~25° = nobody stays standing
};
