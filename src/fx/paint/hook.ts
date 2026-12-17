/**
 * T8-N05 · the F01 blast kit asks this while it builds a blast: in paint mode the dust, the debris puffs and the far
 * plume take the blast's paint colour (the technicolor feature sets `on` / `pick`; PaintMode reuses `last` so the
 * splat matches the smoke). A nuke's mushroom goes rainbow.
 */
export const PAINT_HOOK = {
  on: false,
  pick: (): number => -1,
  /** The colour picked for the last blast (LOCAL x / z, sRGB hex, fx clock-free serial). */
  last: { x: 0, z: 0, color: -1, serial: 0 },
};

const _dust = [0.8, 0.76, 0.7];

/** Picks (and remembers) a paint colour for a blast at (x, z); -1 when paint mode is off. */
export function paintBlastColor(x: number, z: number): number {
  if (!PAINT_HOOK.on) {
    PAINT_HOOK.last.color = -1;
    return -1;
  }
  const c = PAINT_HOOK.pick();
  const L = PAINT_HOOK.last;
  L.x = x;
  L.z = z;
  L.color = c;
  L.serial++;
  return c;
}

/** The dust colour (0..1 rgb, a shared array) for a paint colour, a little dusty. */
export function paintDust(c: number, fallback: number[]): number[] {
  if (c < 0) return fallback;
  _dust[0] = (((c >> 16) & 255) / 255) * 0.85 + 0.1;
  _dust[1] = (((c >> 8) & 255) / 255) * 0.85 + 0.1;
  _dust[2] = ((c & 255) / 255) * 0.85 + 0.1;
  return _dust;
}

/** The paint colour remembered for a blast near (x, z) (within 2 m), else -1. */
export function paintColorNear(x: number, z: number): number {
  const L = PAINT_HOOK.last;
  if (L.color < 0) return -1;
  const dx = x - L.x, dz = z - L.z;
  return dx * dx + dz * dz < 4 ? L.color : -1;
}
