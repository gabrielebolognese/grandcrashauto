/**
 * T8-N04 · GROUNDBREAKER (owner T8): Kestrel stops throwing cars and starts throwing the ground. Hold T: a ring grows on
 * the ground under the crosshair (30 m → the form's max: Gold 60, Blue 80, Violet 100, Atlas 140); release: he dives
 * fist-first, the earth cracks in a ring and a disc of the world comes up with everything on it (the real ground,
 * up to six buildings, trees, parked cars, the people standing there). Throw it, shatter it into a rock rain, slam it
 * back down as a tilted plateau, set it down, or jump on and SURF it. See docs/part4/T8-N04.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import type { GroundSystem } from './GroundSystem';
import './config';

const NAME = 'heroGround';

declare module '../../game/features' {
  interface FeatureMap {
    /** T8-N04 Groundbreaker (the held slab, thrown slabs, plateaus, pits; `command(args)` = `hero slab …`). */
    heroGround: GroundSystem;
  }
}

let sys: GroundSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['T8-N04'],
  slot: 'postCamera',
  // after the hero (−2), his forms (−1.6), Atlas (−1.55) and beams (−1.5): the hero has stepped when we pose the slab
  order: -1.45,
  load: 'firstUse', // T1 hook (Z12): the heavy code is its own chunk, fetched on first use / in idle time
  group: 'hero',
  module: async () => {
    const { GroundSystem } = await import('./GroundSystem');
    return {
      default: (ctx: GameContext) => {
        sys = new GroundSystem(ctx);
        ctx.features.heroGround = sys;
        return sys;
      },
    };
  },
});

const heroRun = (ctx: GameContext, words: string): string => {
  if (!ctx.hero) return 'error: the hero feature is off';
  return ctx.hero.command(['slab', ...words.split(' ').filter(Boolean)], `hero slab ${words}`);
};

registerGodItem({ id: 'heroGround.tear', tab: 'chaos', section: 'Hero', label: 'Tear out the ground (Groundbreaker)', icon: '⛰', feature: NAME, kind: 'button', onPress: () => sys && void heroRun(sys.ctx, ''), command: 'hero slab' });
registerGodItem({ id: 'heroGround.surf', tab: 'chaos', section: 'Hero', label: 'Slab surf (tear one out and ride it)', icon: '🏄', feature: NAME, kind: 'button', onPress: () => sys && void sys.ctx.commands.run('hero slab; hero slab surf 20'), command: 'hero slab; hero slab surf 20' });
registerGodItem({ id: 'heroGround.clear', tab: 'chaos', section: 'Hero', label: 'Clear slabs and plateaus', icon: '🧹', feature: NAME, kind: 'button', onPress: () => sys?.clearAll(), command: 'hero slab clear' });

registerCodex({
  id: 'T8-N04',
  title: 'Groundbreaker',
  pitch: 'Tear a city block out of the ground, throw it, or ride it.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: 'As the hero: hold T = aim a ring on the ground under the crosshair (it grows: 0.6 s → 30 m, 2 s → your form\'s max: Gold 60, Blue 80, Violet 100, Atlas 140), release = dive and tear it out · holding it: left mouse = throw at the crosshair (hold = harder, end over end) · right mouse = shatter it into a rock rain · Q (or E) = slam it back down (earthquake, a raised plateau) · F = set it down gently · tap Space = jump on and SURF · surfing: W / S speed, A / D bank, Space climb, Ctrl dive, Shift boost, Q ram it down, F hop off',
    pad: 'Hold LT + D-pad ↑ = aim, release D-pad ↑ = lift · RB throw (hold = harder) · LB shatter · D-pad ← slam · X set down · tap RT = surf (stick banks, RT / LT climb / dive, A boost, D-pad ← ram)',
    phone: 'SLAB ⛰ (right column, near the ground) hold = aim at the screen centre, release = lift (or POWER long-press → SLAB petal) · FIRE throw · ⚡ shatter · SLAM (r3) · DROP · 🏄 SURF, then RAM ⬇',
  },
  actions: ['heroGround.lift', 'weapon.fire', 'weapon.alt', 'hero.slam'],
  tryIt: 'become hero; teleport downtown; wait 2; hero form blue quiet; hero slab 80; wait 4; hero slab throw tallest tower',
});

const DOC =
  'hero slab [radius] [here|<place>] (tear a disc of the world out: at the crosshair, or at a place phrase (he flies there); radius default = the form max: base 45, gold 60, blue 80, violet 100, atlas 140) · ' +
  'hero slab throw [<target words>] (crosshair, or a place / "nearest plane|car|person") · hero slab shatter (rock rain forward) · hero slab slam (earthquake + plateau; while surfing = ram) · ' +
  'hero slab drop (gentle) · hero slab surf [seconds] (ride it on autopilot; then you steer) · hero slab clear · hero slab status. Words after a lift still running are queued.';
registerAgentCommand('slab', (args, raw, ctx) => {
  void raw;
  return heroRun(ctx, args.join(' '));
}, DOC, { feature: NAME });

registerAgentState(NAME, () => (sys ? sys.agentState() : null));
