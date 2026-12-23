/**
 * H08 · BLINK & SPEED MOVES (owner T8). Speed as a weapon: V blinks Kestrel to the crosshair (≤ 600 m × form) leaving
 * afterimages along the line; double-tap A / D (a stick flicked twice) = an afterimage dodge; BOOST held low = the
 * super-speed dash (supersonic over a highway: cars somersault out of his wake, people spin off their feet, windows
 * burst, a dust wall rolls after him; past Mach 1 glass towers shatter floor by floor and rain down); V on a target =
 * the blink barrage (5 stops round it with the world frozen, then every hit lands at once). See docs/part4/H08.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentState, registerCodex } from '../../game/registry';
import type { BlinkSystem } from './BlinkSystem';
import './config';
import './types';

const NAME = 'heroBlink';
let sys: BlinkSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['H08'],
  slot: 'postCamera',
  // after the hero (−2), H04 (−1.6), H02 (−1.5), H03 (−1.4); before the ragdolls (−1): wake throws land in their step
  order: -1.3,
  load: 'firstUse', // T1 hook (Z12): the heavy code is its own chunk, fetched on first use / in idle time
  group: 'hero',
  module: async () => {
    const { BlinkSystem } = await import('./BlinkSystem');
    return {
      default: (ctx: GameContext) => {
        sys = new BlinkSystem(ctx);
        return sys;
      },
    };
  },
});

registerCodex({
  id: 'H08',
  title: 'Blink & speed',
  pitch: 'Teleport where you look, dodge with afterimages, and dash supersonic through traffic.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: 'V: blink to the crosshair (600 m, afterimages) · V on a car / person within 60 m: blink barrage (V or left mouse at each stop, 5 stops, then every hit at once) · double-tap A / D (or A / D + Shift on foot): afterimage dodge · hold Shift below 15 m: super-speed dash (release to brake, look down to hug the street)',
    pad: 'D-pad → (SPECIAL2): blink · SPECIAL2 on a target + FIRE in rhythm: barrage · flick the left stick sideways twice: dodge · hold BOOST low: dash',
    phone: 'BLINK: blink to the screen centre (on a target: barrage, tap BLINK / FIRE at each stop) · swipe the walk stick sideways twice: dodge · hold BOOST near the ground: dash',
  },
  actions: ['hero.blink', 'weapon.fire'],
  tryIt: 'day; hero at highway agl 3; hero look e; wait 1; hero dash e 6 speed 500',
});

registerAgentState(NAME, () => (sys ? sys.agentState() : null));
