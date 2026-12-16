import { CONFIG } from '../../config';
import { biomeIndexOf, mixOn } from '../biomes/registry';
import { CorridorSet } from './carve';
import { hasForestSiteSampler, setForestSiteSampler } from './forestSites';
import { newInfo, sampleTerrain } from './height';

/**
 * B03 · installs the terrain sampler of `forestSites.ts` (lookouts, logging camps). Imported by the worker's scatter
 * builder and by the forest's live module (main thread): this file pulls in height / field / carve, so the biome
 * registry is ready by the time it runs. Idempotent.
 */
const INFO = newInfo();
let forestIndex = -2;

export function installForestSites(): void {
  if (hasForestSiteSampler()) return;
  setForestSiteSampler((ax, az, out, wantRoad) => {
    if (forestIndex === -2) forestIndex = biomeIndexOf('forest');
    let h = sampleTerrain(ax, az, INFO, CONFIG.game.seed);
    out.forest = forestIndex >= 0 && mixOn() && INFO.ba === forestIndex && INFO.bt + INFO.bu < 0.45;
    out.wet =
      h < 1.5 ||
      INFO.coast < 80 ||
      INFO.river < 45 ||
      (INFO.lake === INFO.lake && h < INFO.lake + 2.5) ||
      (INFO.riverLevel === INFO.riverLevel && h < INFO.riverLevel + 2.5);
    out.flat = INFO.flat;
    out.road = 1e9;
    if (wantRoad) {
      const corr = CorridorSet.forRect(ax - 300, az - 300, ax + 300, az + 300);
      if (!corr.empty) {
        out.road = corr.edgeDistance(ax, az);
        if (INFO.flat >= 0) h = corr.carve(h, ax, az);
      }
    }
    out.h = h;
  });
}
