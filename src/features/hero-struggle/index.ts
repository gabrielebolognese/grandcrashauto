/**
 * H10 · BEAM STRUGGLE & FINISHERS (owner T8). Two Nova Beams meet head-on and lock: a boiling ball of light where they
 * touch, lightning crawling over it, shock pulses hopping the cars below, cracks and floating rocks, and MASH: your
 * presses push the clash point toward the rival, his push back. Past 4 s raw beam overflows and slices towers and
 * planes. Win = your beam swallows him; lose = you are blown backwards. A nearly beaten rival → FINISH (FIRE + ALT):
 * Meteor Drop, Nova Overdrive or Skyline Breaker, a short cinematic. The registry (registry.ts) is open to C06 giants /
 * Y05 kaiju beams. See docs/part4/H10.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import type { StruggleSystem } from './Clash';
import { STRUGGLE } from './config';
import './types';

const NAME = 'heroStruggle';
let sys: StruggleSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['H10'],
  slot: 'postCamera',
  // after the hero (−2), its beams (−1.5) and the rival (−1.2): both beams have stepped this tick (their origins are
  // fresh); the finisher's setPose lands after the hero's own step
  order: -1.1,
  load: 'firstUse', // T1 hook (Z12): the heavy code is its own chunk, fetched on first use / in idle time
  group: 'hero',
  module: async () => {
    const { StruggleSystem } = await import('./Clash');
    return {
      default: (ctx: GameContext) => {
        const s = new StruggleSystem(ctx);
        sys = s;
        const P = ['hero'] as const;
        // phone: MASH replaces FIRE during a lock (hold = 7 taps/s with "hold to push"), FINISH replaces ALT when offered
        ctx.ui.addButton({
          id: 'heroStruggle.mash', slot: 'fire', label: 'MASH', icon: '👊', modes: P, touchOnly: true, priority: 20,
          visible: () => s.locked,
          onHold: (down) => s.touchHold(down),
        });
        ctx.ui.addButton({
          id: 'heroStruggle.finishTouch', slot: 'alt', label: 'FINISH', icon: '☄', modes: P, touchOnly: true, priority: 20,
          visible: () => s.finishReady(),
          onPress: () => {
            s.finish('auto');
          },
        });
        ctx.ui.addButton({
          id: 'heroStruggle.finish', slot: 'context', label: 'FINISH · LMB + RMB (J + I)', icon: '☄', modes: P, priority: 30,
          visible: () => !ctx.quality.isMobile && s.finishReady(),
          onPress: () => {
            s.finish('auto');
          },
        });
        return s;
      },
    };
  },
});

registerCodex({
  id: 'H10',
  title: 'Beam clash & finishers',
  pitch: 'When beams collide, mash to push; finish the rival with a cinematic strike.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: 'Fire a Nova Beam (hold right mouse / I, release) into the rival\'s beam: they lock. MASH left mouse or J to push the clash point into him, the mouse steers it a little. When he is nearly beaten (< 15 %), FINISH = left + right mouse together (or J + I).',
    pad: 'Nova Beam (LT) into his beam: they lock. Mash RT (FIRE) to push. FINISH = RT + LT together when he is nearly beaten.',
    phone: 'Fire the ⚡ beam into his beam: the FIRE button becomes MASH (tap it fast; setting "hold to push" in the god menu: hold = 7 taps/s). FINISH replaces the ALT button when he is nearly beaten.',
  },
  actions: ['weapon.fire', 'weapon.alt'],
  tryIt: 'day; become hero; hero at downtown agl 200; rival spawn at downtown; wait 3; hero clash; hero mash 10',
});

registerGodItem({
  id: 'heroStruggle.clash',
  tab: 'chaos',
  section: 'Hero',
  label: 'Beam clash with the rival',
  icon: '⚡',
  feature: NAME,
  kind: 'button',
  onPress: () => {
    sys?.ctx.commands.run('hero clash');
  },
  command: 'hero clash',
});

registerGodItem({
  id: 'heroStruggle.finish',
  tab: 'chaos',
  section: 'Hero',
  label: 'Finisher on the rival',
  icon: '☄',
  feature: NAME,
  kind: 'button',
  onPress: () => {
    sys?.ctx.commands.run('hero finish');
  },
  command: 'hero finish',
});

registerGodItem({
  id: 'heroStruggle.holdToPush',
  tab: 'chaos',
  section: 'Hero',
  label: 'Beam clash: hold to push (7 taps/s)',
  icon: '♿',
  feature: NAME,
  kind: 'toggle',
  get: () => STRUGGLE.holdToPush,
  set: (v) => {
    if (sys) sys.setHoldToPush(!!v);
    else STRUGGLE.holdToPush = !!v;
  },
});

registerAgentState(NAME, () => (sys ? sys.agentState() : null));
