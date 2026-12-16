import { CONFIG } from '../../config';
import { biomeIndexOf, mixOn } from '../biomes/registry';
import { sampleBiome } from './field';
import { newInfo, sampleTerrain } from './height';
import { hasJungleSampler, setJungleSampler } from './jungleSites';

/**
 * B06-rope · installs the terrain sampler of `jungleSites.ts` (rope bridges over the ravines). Imported by the
 * worker's scatter builder and by the jungle live module (main thread): this file pulls in height / field, so the
 * biome registry is ready by the time it runs. Idempotent.
 */
const INFO = newInfo();
let jungleIndex = -2;

function ji(): number {
  if (jungleIndex === -2) jungleIndex = biomeIndexOf('jungle');
  return jungleIndex;
}

export function installJungleSites(): void {
  if (hasJungleSampler()) return;
  setJungleSampler({
    probe(ax, az, out) {
      const h = sampleTerrain(ax, az, INFO, CONFIG.game.seed);
      const J = ji();
      out.h = h;
      out.jungle = J >= 0 && mixOn() && INFO.ba === J && INFO.bt + INFO.bu < 0.5 && INFO.flat > 400;
      out.coast = INFO.coast;
      out.lake = INFO.lake;
      out.lakeR = INFO.lakeR;
      out.river = INFO.river;
      out.riverLevel = INFO.riverLevel;
    },
    height(ax, az) {
      return sampleTerrain(ax, az, INFO, CONFIG.game.seed);
    },
    weight(ax, az) {
      const J = ji();
      if (J < 0 || !mixOn()) return 0;
      const m = sampleBiome(ax, az, CONFIG.game.seed);
      return (m.a === J ? 1 - m.t - m.u : 0) + (m.b === J && m.b !== m.a ? m.t : 0) + (m.c === J && m.c !== m.b && m.c !== m.a ? m.u : 0);
    },
  });
}
