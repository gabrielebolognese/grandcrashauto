/**
 * T8-N08 · MAELSTROM (owner T8): Kestrel spins up a ki cyclone (30 × 160 m, × form: Gold 1.25, Blue 1.5, Violet 1.8,
 * Atlas 3.5) that sucks up cars, traffic, people, debris, sky planes and (over water, through a whirlpool) ships, walks
 * it through the city from its eye, then Burst / Spear / Drop. Hold still 2 s: THE EYE. See docs/part4/T8-N08.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import type { VortexSystem } from './VortexSystem';
import './config';

const NAME = 'heroVortex';

declare module '../../game/features' {
  interface FeatureMap {
    /** T8-N08 Maelstrom (`command(args)` = `hero vortex …`; spin / burst / spear / drop / enterEye). */
    heroVortex: VortexSystem;
  }
}

let sys: VortexSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['T8-N08'],
  slot: 'postCamera',
  // after the hero (−2), forms (−1.6), Atlas (−1.55), beams (−1.5), Groundbreaker (−1.45): the hero has stepped
  order: -1.42,
  load: 'firstUse', // T1 hook (Z12): the heavy code is its own chunk, fetched on first use / in idle time
  group: 'hero',
  module: async () => {
    const { VortexSystem } = await import('./VortexSystem');
    return {
      default: (ctx: GameContext) => {
        sys = new VortexSystem(ctx);
        ctx.features.heroVortex = sys;
        return sys;
      },
    };
  },
});

const heroRun = (ctx: GameContext, words: string): string => {
  if (!ctx.hero) return 'error: the hero feature is off';
  return ctx.hero.command(['vortex', ...words.split(' ').filter(Boolean)], `hero vortex ${words}`);
};

registerGodItem({ id: 'heroVortex.on', tab: 'chaos', section: 'Hero', label: 'Maelstrom (spin up a ki cyclone)', icon: '🌀', feature: NAME, kind: 'button', onPress: () => sys && void heroRun(sys.ctx, 'on'), command: 'hero vortex on' });
registerGodItem({ id: 'heroVortex.burst', tab: 'chaos', section: 'Hero', label: 'Maelstrom: Burst', icon: '💥', feature: NAME, kind: 'button', onPress: () => sys && void heroRun(sys.ctx, 'burst'), command: 'hero vortex burst' });

registerCodex({
  id: 'T8-N08',
  title: 'Maelstrom',
  pitch: "Spin up a ki cyclone, walk it through the city, then throw a block's worth of cars.",
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: 'As the hero: hold M = spin up the cyclone and keep it (WASD walks it, Shift faster, Space / Ctrl raise / lower him in the eye, mouse aims) · left mouse = SPEAR (the funnel tips over and fires toward the crosshair) · right mouse (or X) = BURST (everything thrown out in a ring) · let go of M (or F) = DROP · tap M = a little dust devil · hold still 2 s = THE EYE',
    pad: 'Hold D-pad ↑ and D-pad → together = spin up (left stick walks it, RT / LT raise / lower) · RB = Spear · LB = Burst · let go = Drop · stay still 2 s = the eye',
    phone: 'VORTEX 🌀 (right column, when he hovers or stands) hold = spin up, let go = Drop (or POWER long-press → MAELSTROM: it stays until DROP) · SPEAR (r1) · BURST (r2) · the move stick walks it',
  },
  actions: ['heroVortex.spin', 'weapon.fire', 'weapon.alt'],
  tryIt: 'become hero; teleport downtown; wait 2; hero form blue quiet; hero vortex on; wait 4; hero vortex walk tallest; wait 8; hero vortex burst',
});

const DOC =
  'hero vortex [on] (spin up the Maelstrom: 30 × 160 m, × form Gold 1.25 / Blue 1.5 / Violet 1.8 / Atlas 3.5; it stays until a release) · ' +
  'hero vortex walk <place> (the base walks there) · hero vortex eye (the camera slides into the calm eye: sky hole, muffled roar, slow-mo; any input ends it) · ' +
  'hero vortex burst (everything thrown out in a ring + blast + shockwave + slow-mo) · hero vortex spear [at <place>] (the funnel tips over and fires as a 600 m drill: Atlas 1.8 km) · ' +
  'hero vortex drop (off: everything falls round him) · hero vortex status. Words given while it spins up are queued until it stands.';
registerAgentCommand('vortex', (args, raw, ctx) => {
  void raw;
  return heroRun(ctx, args.join(' '));
}, DOC, { feature: NAME, aliases: ['maelstrom'] });

registerAgentState(NAME, () => (sys ? sys.agentState() : null));
