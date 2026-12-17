import { Vector4 } from 'three';
import type { WaterInfo } from '../../terrain/gen/water';

/**
 * T4-N02 · The Maw: tiny hooks read by T3's ocean + terrain (no other imports: safe from src/world + src/terrain).
 *  - `OCEAN_HOLE` (x, z LOCAL, radius, on > 0): the ocean grid discards its fragments inside this disc, so the Maw's
 *    own funnel mesh (which goes 90–300 m below the sea) is not covered by the flat dipped sea surface.
 *  - `MAW_WATER.fn(x, z, out)`: last word on `terrain.waterInfo` inside a live funnel (the water surface follows the
 *    funnel wall, the current is the vortex flow), so ships / buoyancy / planes / the car see the funnel as the water.
 */
export const OCEAN_HOLE = new Vector4(0, 0, 0, 0);

export const MAW_WATER: { fn: ((x: number, z: number, out: WaterInfo) => void) | null } = { fn: null };
