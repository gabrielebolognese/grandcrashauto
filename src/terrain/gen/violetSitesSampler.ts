import { CONFIG } from '../../config';
import { biomeIndexOf, mixOn } from '../biomes/registry';
import { CorridorSet } from './carve';
import { lakeAtCell, lakeWobble, newInfo, sampleTerrain, type Lake } from './height';
import { noiseFor } from './noise';
import { hasVioletSampler, setVioletSampler } from './violetSites';

/**
 * B14-b · installs the terrain sampler of `violetSites.ts` (walkways, lodges, domes, arches, pillar gardens). Imported
 * by the worker's scatter builder and by the violet live module (main thread): this file pulls in height / field /
 * carve, so the biome registry is ready by the time it runs. Idempotent.
 */
const INFO = newInfo();
let violetIndex = -2;

export function installVioletSites(): void {
  if (hasVioletSampler()) return;
  setVioletSampler({
    probe(ax, az, out, wantRoad) {
      if (violetIndex === -2) violetIndex = biomeIndexOf('violet');
      const seed = CONFIG.game.seed;
      const h = sampleTerrain(ax, az, INFO, seed);
      out.h = h;
      out.violet = violetIndex >= 0 && mixOn() && INFO.ba === violetIndex && INFO.bt + INFO.bu < 0.5 && INFO.flat > 400;
      out.lake = INFO.lake;
      out.lakeR = INFO.lakeR;
      out.coast = INFO.coast;
      out.river = INFO.river;
      out.riverLevel = INFO.riverLevel;
      out.road = 1e9;
      if (wantRoad) {
        const corr = CorridorSet.forRect(ax - 300, az - 300, ax + 300, az + 300);
        if (!corr.empty) out.road = corr.edgeDistance(ax, az);
      }
    },
    lakeCell: () => CONFIG.terrain.lake.cell,
    lake: (ci, cj) => lakeAtCell(CONFIG.game.seed, ci, cj),
    lakeR(L, ax, az) {
      const dx = ax - L.x;
      const dz = az - L.z;
      return Math.sqrt(dx * dx + dz * dz) / (L.R * lakeWobble(noiseFor(CONFIG.game.seed), L as Lake, ax, az));
    },
  });
}
