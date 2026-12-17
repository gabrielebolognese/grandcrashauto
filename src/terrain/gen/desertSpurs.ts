import { CONFIG } from '../../config';
import { registerSpurSource, type SpurGate, type SpurSource } from '../../highway/net/spurs';
import { biomeIndexOf } from '../biomes/registry';
import { DESERT_SITES, basinAtCell, type SaltBasin } from './desertSites';
import { newBiomeMix, sampleBiome } from './field';

/**
 * B05-b · R01 spur source of the desert's SALT HIGHWAYS (PURE, worker-safe, ABSOLUTE): both ends of the dead-straight
 * road down every salt basin's long axis (u = ±0.7 a, where the painted lines end) are spur gates, so the road network
 * runs a real road into each end and the salt road becomes a through route (keys `g:salt.<basinId>.a|b`, class
 * 'country'). The live desert module (src/features/biome-desert) paints the road across the floor between them.
 * Registered in every thread that builds the network (src/highway/net/net.ts imports this file: T3 hook). Hash + noise
 * only (the basin) + one biome sample per basin centre (memoized): cheap enough for the main thread's `known` asks.
 */

/** Where the painted road ends (share of the semi-axis a; saltstop.ts draws −0.7 a … +0.7 a). */
export const SALT_ROAD_END = 0.7;

const MIX = newBiomeMix();
let desertIdx = -2;
const OK = new Map<string, boolean>();
let okSeed = NaN;

/** The basin's centre is desert-dominant (the live module builds only those; same test as its `siteOk`). */
export function saltRoadLive(B: SaltBasin, seed: number): boolean {
  if (okSeed !== seed || OK.size > 4000) {
    OK.clear();
    okSeed = seed;
  }
  let v = OK.get(B.id);
  if (v === undefined) {
    if (desertIdx === -2) desertIdx = biomeIndexOf('desert');
    if (desertIdx < 0) v = false;
    else {
      const m = sampleBiome(B.cx, B.cz, seed, MIX);
      v = m.a === desertIdx && m.t + m.u < 0.2;
    }
    OK.set(B.id, v);
  }
  return v;
}

/** The two road ends of a basin (ABSOLUTE), outward directions. */
export function saltRoadEnds(B: SaltBasin): { ax: number; az: number; bx: number; bz: number } {
  const L = B.a * SALT_ROAD_END;
  return { ax: B.cx - B.ux * L, az: B.cz - B.uz * L, bx: B.cx + B.ux * L, bz: B.cz + B.uz * L };
}

const SOURCE: SpurSource = (minX, minZ, maxX, maxZ, out: SpurGate[]) => {
  const D = DESERT_SITES.basin;
  const seed = CONFIG.game.seed;
  const R = D.aMax;
  const i0 = Math.floor((minX - R) / D.cell), i1 = Math.floor((maxX + R) / D.cell);
  const j0 = Math.floor((minZ - R) / D.cell), j1 = Math.floor((maxZ + R) / D.cell);
  for (let i = i0; i <= i1; i++)
    for (let j = j0; j <= j1; j++) {
      const B = basinAtCell(i, j, seed);
      if (!B) continue;
      const e = saltRoadEnds(B);
      const inA = e.ax >= minX && e.ax <= maxX && e.az >= minZ && e.az <= maxZ;
      const inB = e.bx >= minX && e.bx <= maxX && e.bz >= minZ && e.bz <= maxZ;
      if (!inA && !inB) continue;
      if (!saltRoadLive(B, seed)) continue;
      const name = 'Salt Highway';
      if (inA) out.push({ key: `g:salt.${B.id}.a`, x: e.ax, z: e.az, y: B.floorY, dirX: -B.ux, dirZ: -B.uz, name, cls: 'country' });
      if (inB) out.push({ key: `g:salt.${B.id}.b`, x: e.bx, z: e.bz, y: B.floorY, dirX: B.ux, dirZ: B.uz, name, cls: 'country' });
    }
};
registerSpurSource(SOURCE);
