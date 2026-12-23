/**
 * H04 · ASCEND FORMS (owner T8): Kestrel's three original aura forms, Gold (warm, fast), Blue (cold, faster, heavier
 * hits) and Violet (crackling, lightning dancing around him, everything bigger). Press a number and the world holds
 * its breath: a slow-mo low orbit shot, the street splits in glowing cracks, chunks rise and hang, the aura shell
 * ignites and his hair floats with glowing tips, then the burst: a shock ring that pushes cars back, ragdolls the
 * crowd and shatters windows (Violet: six bolts and the trees flattened). His hair stays dark teal: only the glow
 * changes. The world answers each form (gold motes rising, blue ripples, a violet cloud vortex). See docs/part4/H04.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentState, registerCodex } from '../../game/registry';
import './config';
import type { FormsSystem } from './FormsSystem';
import './types';

const NAME = 'heroForms';
let sys: FormsSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['H04'],
  slot: 'postCamera',
  // after the hero (−2: his step and camera ran, our override is read next frame), before H02 (−1.5) / H03 (−1.4)
  order: -1.6,
  load: 'firstUse', // T1 hook (Z12): the heavy code is its own chunk, fetched on first use / in idle time
  group: 'hero',
  module: async () => {
    const { FormsSystem } = await import('./FormsSystem');
    return {
      default: (ctx: GameContext) => {
        sys = new FormsSystem(ctx);
        return sys;
      },
    };
  },
});

registerCodex({
  id: 'H04',
  title: 'Ascend forms',
  pitch: 'Three aura forms (gold, blue, violet): faster, stronger, and a transformation that cracks the street.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: '1 Gold · 2 Blue · 3 Violet (the same key again = back to base) · X aura burst (no form change) · any move / attack key after 0.5 s skips the transformation to its burst · a second form key during one chains into it',
    pad: 'SPECIAL3 (D-pad ↑) tap = next form (base → gold → blue → violet → base; hold = Sky Orb) · Y aura burst · any stick / FIRE after 0.5 s skips to the burst',
    phone: 'POWER tap = next form · POWER long-press = the radial: GOLD / BLUE / VIOLET / BASE by colour (+ PUPPET) · 💥 aura burst',
  },
  actions: ['hero.form1', 'hero.form2', 'hero.form3', 'hero.formNext'],
  tryIt: 'dusk; hero at downtown; wait 2; hero cam orbit; wait 1; hero form gold; wait 3; hero form blue; wait 3; hero form violet',
});

registerAgentState(NAME, () => (sys ? sys.agentState() : null));
