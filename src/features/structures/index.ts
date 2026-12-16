/**
 * S01 · Structures: the site contract (types.ts), the minimal pure lattice (lattice.ts, `sitesInRect` until W05
 * ships its own) and the main-thread streamer (Streamer.ts) that builds what stands within view of the focus, all
 * of its heavy work in ONE ctx.tasks job (owner 'structures': 2 ms per frame, 6 ms behind the fade).
 * Wonders (src/features/wonders) register their types + builders; later S08 bridges, B19 arcologies… can too.
 * Public API: ctx.features.structures (the streamer: live instances, stats, poke()). The S01 Codex entry and the
 * endpoint fragment are the wonders' (wonders/index.ts registerCodex({ id: 'S01' }), S01-wonders.md); ids: ['S01']
 * here maps the 'structures' perf owner to T4 in perf hitches / the hitch tour (wonders: 'S01-wonders').
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentState } from '../../game/registry';
import { StructureStreamer } from './Streamer';

const NAME = 'structures';

declare module '../../game/features' {
  interface FeatureMap {
    structures: StructureStreamer;
  }
}

let streamer: StructureStreamer | null = null;

registerFeature({
  name: NAME,
  ids: ['S01'],
  slot: 'postVehicle',
  order: -5,
  create(ctx: GameContext) {
    streamer = new StructureStreamer(ctx);
    ctx.features.structures = streamer;
    return streamer;
  },
});

registerAgentState(NAME, () => (streamer ? { ...streamer.stats } : null));
