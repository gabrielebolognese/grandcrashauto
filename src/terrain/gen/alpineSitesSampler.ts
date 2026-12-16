import { CONFIG } from '../../config';
import { biomeIndexOf, mixOn } from '../biomes/registry';
import { hasAlpineSiteSampler, setAlpineSiteSampler } from './alpineSites';
import { newInfo, sampleTerrain } from './height';

/**
 * B04 · installs the terrain sampler of `alpineSites.ts` (ski resorts, ski jumps, cable cars, avalanche zones).
 * Imported by the worker's scatter builder and by the alpine live module (main thread): this file pulls in height /
 * field, so the biome registry is ready by the time it runs. Natural ground (no road carving). Idempotent.
 */
const INFO = newInfo();
let alpineIndex = -2;

export function installAlpineSites(): void {
  if (hasAlpineSiteSampler()) return;
  setAlpineSiteSampler((ax, az, out) => {
    if (alpineIndex === -2) alpineIndex = biomeIndexOf('alpine');
    const h = sampleTerrain(ax, az, INFO, CONFIG.game.seed);
    out.h = h;
    out.alpine = alpineIndex >= 0 && mixOn() && INFO.ba === alpineIndex && INFO.bt + INFO.bu < 0.3;
    out.wet =
      h < 1.5 ||
      INFO.coast < 120 ||
      INFO.river < 60 ||
      (INFO.lake === INFO.lake && h < INFO.lake + 3) ||
      (INFO.riverLevel === INFO.riverLevel && h < INFO.riverLevel + 3);
    out.flat = INFO.flat;
  });
}
