/**
 * H07 · SKY ORB (owner T8). A HeroPower of Kestrel (H01): hold 4 (pad: hold D-pad ↑; phone: POWER long-press → SKY ORB,
 * then hold FIRE) and the light drains out of the world while threads of light pour in from the ground, the sea and
 * the clouds into a ball above his palms that swells from a spark to a 100 m sun (Violet: 220 m). Release to throw it
 * along the crosshair (ALT / right mouse while holding: drop it straight down). It drifts down, dragging cars, people
 * and planes into orbit, and where it touches a dome of white light swallows the block: towers fall, a shock ring
 * rolls out for 400 m, and a smoking crater bowl is left with embers rising out of it. See docs/part4/H07.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import './config';
import type { OrbSystem } from './OrbSystem';
import './types';

const NAME = 'heroOrb';
let sys: OrbSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['H07'],
  slot: 'postCamera',
  // after the hero (−2), H04 (−1.6) and H02 (−1.5): the hands of this frame are written; before the C01 pool (0)
  order: -1.45,
  load: 'firstUse', // T1 hook (Z12): the heavy code is its own chunk, fetched on first use / in idle time
  group: 'hero',
  module: async () => {
    const { OrbSystem } = await import('./OrbSystem');
    return {
      default: (ctx: GameContext) => {
        sys = new OrbSystem(ctx);
        return sys;
      },
    };
  },
});

registerCodex({
  id: 'H07',
  title: 'Sky Orb',
  pitch: 'Gather the light of the whole sky into a 100 m orb and wipe out a city block.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: 'Hold 4: gather the light (at least 1 s, full at 4 s; the sky dims, threads of light pour in) · aim with the mouse · release 4: throw it at the crosshair · right mouse while holding: drop it straight down below you',
    pad: 'Hold D-pad ↑ (SPECIAL3): gather · right stick: aim · release: throw · ALT while holding: drop it below you',
    phone: 'POWER long-press → SKY ORB · then hold FIRE to gather, drag on the screen to aim, release FIRE to throw · ⚡ ALT while holding: drop it below you',
  },
  actions: ['hero.orb', 'hero.formNext', 'weapon.fire', 'weapon.alt'],
  tryIt: 'dusk; hero at downtown agl 500; wait 2; hero look downtown; wait 1; hero orb charge 4 at downtown',
});

registerGodItem({
  id: 'heroOrb.cast',
  tab: 'chaos',
  section: 'Hero',
  label: 'Sky Orb at the crosshair (as Kestrel)',
  icon: '☀',
  feature: NAME,
  kind: 'button',
  onPress: () => {
    const ctx = sys?.ctx;
    if (!ctx) return;
    ctx.commands.run('hero orb charge 4');
  },
  command: 'hero orb charge 4',
});

registerAgentState(NAME, () => (sys ? sys.agentState() : null));
