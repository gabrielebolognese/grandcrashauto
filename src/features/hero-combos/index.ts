/**
 * H03 · RUSH COMBOS (owner T8). Rush combat that works on anything: tap FIRE near a target and Kestrel lunges to it
 * and chains jab, jab, hook and an uppercut that launches it skyward; V blinks him above-behind it (slow-mo), FIRE
 * again = a two-handed hammer-fist that drives it into the street (crater, cars hop). Hold FIRE 0.6 s = the Storm
 * Rush: 30 punches in 1.5 s, ghost fists, a final punch that sends it flying. People, cars, trucks, planes, ships,
 * towers, volcanoes. The uppercut's shock juggles everything within 6 m. See docs/part4/H03.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentState, registerCodex } from '../../game/registry';
import type { ComboSystem } from './Combo';
import './config';
import './types';

const NAME = 'heroCombos';
let sys: ComboSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['H03'],
  slot: 'postCamera',
  // after the hero (−2: his step has run when we write his pose) and H02 (−1.5), before the ragdolls (−1: our throws
  // land in their step)
  order: -1.4,
  load: 'firstUse', // T1 hook (Z12): the heavy code is its own chunk, fetched on first use / in idle time
  group: 'hero',
  module: async () => {
    const { ComboSystem } = await import('./Combo');
    return {
      default: (ctx: GameContext) => {
        sys = new ComboSystem(ctx);
        return sys;
      },
    };
  },
});

registerCodex({
  id: 'H03',
  title: 'Rush combos',
  pitch: 'Chain punches on anything, launch it, blink behind it and smash it into the ground.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: 'Left mouse / J near a target: lunge + combo (tap in rhythm: jab, jab, hook, uppercut launches it) · Shift + click: uppercut at once · V right after a launch: blink above-behind it (slow-mo) · click again from above: hammer-fist into the street · hold left mouse 0.6 s on a target: Storm Rush (30 hits, then it flies)',
    pad: 'FIRE taps in rhythm (lunge + chain) · BOOST + FIRE: uppercut · D-pad → (SPECIAL2) after a launch: blink behind it · FIRE from above: hammer-fist · hold FIRE: Storm Rush',
    phone: 'FIRE taps chain (auto-lunge to the nearest target in view) · BLINK after a launch · FIRE again from above: hammer-fist · hold FIRE: Storm Rush · the ×N counter sits next to FIRE',
  },
  actions: ['weapon.fire', 'hero.blink'],
  tryIt: 'day; hero at park; wait 2; slowmo 0.6; hero combo nearest car',
});

registerAgentState(NAME, () => (sys ? sys.agentState() : null));
