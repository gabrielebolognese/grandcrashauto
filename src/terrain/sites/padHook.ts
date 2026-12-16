/**
 * W05-b · dependency-free hand-off between the terrain height function and the landmark pads (no import cycle:
 * terrain/gen/height.ts imports only this file; src/terrain/sites/lattice.ts installs `LM_PAD.fn` when it loads, which
 * the terrain workers and the main thread always do). Pads are ignored while `off` > 0 (the lattice reads NATURAL
 * terrain to place and level its sites) and while the airports' PAD_STATE.off > 0 (highway planning, site placement).
 */
export const LM_PAD: { fn: ((ax: number, az: number, h: number) => number) | null; off: number } = { fn: null, off: 0 };
