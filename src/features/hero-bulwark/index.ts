/**
 * T8-N10 · BULWARK (owner T8): Kestrel holds L and a hex ki dome blooms out of him (220 m → violet 600 m, Atlas × 3)
 * that catches meteors, missiles, planes, debris, lightning and blasts on its shell, cracks as it drains, and on
 * RELEASE throws everything back out (slow-mo, rim shockwave, a sky of falling hex glass). Cage mode, the last stand.
 * See docs/part4/T8-N10.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import type { BulwarkSystem } from './BulwarkSystem';
import './config';
import './types';

const NAME = 'heroBulwark';

let sys: BulwarkSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['T8-N10'],
  slot: 'postCamera',
  // after the hero (−2), forms (−1.6), Atlas (−1.55), beams (−1.5), Groundbreaker (−1.45), Maelstrom (−1.42)
  order: -1.4,
  load: 'firstUse', // T1 hook (Z12): the heavy code is its own chunk, fetched on first use / in idle time
  group: 'hero',
  module: async () => {
    const { BulwarkSystem } = await import('./BulwarkSystem');
    return {
      default: (ctx: GameContext) => {
        sys = new BulwarkSystem(ctx);
        ctx.features.heroBulwark = sys;
        return sys;
      },
    };
  },
});

const heroRun = (ctx: GameContext, words: string): string => {
  if (!ctx.hero) return 'error: the hero feature is off';
  return ctx.hero.command(['dome', ...words.split(' ').filter(Boolean)], `hero dome ${words}`);
};

registerGodItem({ id: 'heroBulwark.raise', tab: 'chaos', section: 'Hero', label: 'Bulwark (raise the ki dome round the hero)', icon: '🛡', feature: NAME, kind: 'button', onPress: () => sys && void sys.say(heroRun(sys.ctx, 'on')), command: 'hero dome' });
registerGodItem({ id: 'heroBulwark.release', tab: 'chaos', section: 'Hero', label: 'Bulwark: RELEASE (throw it all back)', icon: '💥', feature: NAME, kind: 'button', onPress: () => sys && void sys.say(heroRun(sys.ctx, 'release')), command: 'hero dome release' });
registerGodItem({ id: 'heroBulwark.siege', tab: 'chaos', section: 'Hero', label: 'Siege the dome (meteors + missiles + an airliner)', icon: '☄️', feature: NAME, kind: 'button', onPress: () => sys && void sys.say(heroRun(sys.ctx, 'siege')), command: 'hero dome siege' });

registerCodex({
  id: 'T8-N10',
  title: 'Bulwark',
  pitch: 'Hold the sky up. Then throw it back.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: 'As the hero: hold L = raise the hex ki dome (it grows to full size in 2.5 s: 220 m, Gold 300, Blue 420, Violet 600, Atlas × 3; in the air a bubble round him) · left mouse = RELEASE (everything it caught is thrown back out, rim shockwave, slow-mo) · right mouse = CAGE (the dome jumps round what you aim at: what is inside stays inside; again = back round you) · mouse wheel = size · let go of L (or F) = drop it softly · C = wide / hero close-up / sky view / inside',
    pad: 'Hold D-pad ↑ and D-pad ← together = raise (let go = drop) · RB = RELEASE · LB = CAGE · Y = release',
    phone: 'POWER long-press → DOME (it stays up) · RELEASE (r1) · CAGE (r2) · DROP · the chip shows 🛡 DOME 72 %',
  },
  actions: ['heroBulwark.hold', 'weapon.fire', 'weapon.alt'],
  tryIt: 'become hero; teleport downtown; wait 2; hero form violet quiet; bulwark; wait 3; meteor shower 30; wait 14; bulwark release',
});

// `dome` is the violet biome's word: ours is `bulwark` (= `hero dome …`)
const DOC =
  'bulwark [r] [gold|blue|violet|atlas] (raise the Bulwark round the hero: base 220 m, Gold 300, Blue 420, Violet 600, Atlas × 3; it stays until a release / drop) · ' +
  'bulwark cage <target> [r] (throw it round a target instead: kaiju 120 m, UFO 220, a point 80; blasts inside stay inside and vent on release) · ' +
  'bulwark release (inhale, then everything caught goes back out at 60–140 m/s + rim shockwave + slow-mo; < 50 % integrity it shatters into hex glass) · ' +
  'bulwark drop (fades; what it held falls) · bulwark size <m> · bulwark siege [meteors] [missiles] [plane] (a scripted bombardment of the dome) · bulwark stats. ' +
  'Same words: `hero dome …`. Under 15 % integrity: the last stand (kneel, held note, white-hot shell).';
registerAgentCommand('bulwark', (args, raw, ctx) => {
  void raw;
  return heroRun(ctx, args.join(' '));
}, DOC, { feature: NAME, aliases: ['kidome'] });

registerAgentState(NAME, () => (sys ? sys.agentState() : null));
