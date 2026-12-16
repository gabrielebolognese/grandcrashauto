import type { WaterInfo } from '../../terrain/gen/water';

/**
 * S08-b · the valley flood raises the water: `Terrain.waterInfo` (T5 hook, src/terrain/Terrain.ts) hands every LOCAL
 * query to `fn` after its own answer (sea / lake / river + dips); the dams feature installs it while a flood runs and
 * raises `out` to the flood surface (kind 'river', bodyId 'flood', the wave's current) wherever the water is deeper:
 * cars, ships, bodies with buoyancy float and get carried down the valley. No imports (Terrain stays feature-free).
 */
export const FLOOD_HOOK: { fn: ((x: number, z: number, out: WaterInfo) => void) | null } = { fn: null };
