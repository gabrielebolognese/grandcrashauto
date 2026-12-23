/**
 * H02 · KI BLASTS & NOVA BEAM (owner T8). A HeroPower of Kestrel (H01): FIRE with nothing to punch = rapid ki blasts
 * (8 per second held, homing on a soft-locked plane / a car in the crosshair); hold ALT = charge the Nova Beam (stance,
 * a ball of light growing at his hip, a dust vortex, pebbles lifting), release = a 1.5–6 m beam, 3 km long, steered at
 * ≤ 45°/s for 1.2–3 s: it carves through towers (above 70 % it pierces to the terrain), tears airliners apart, throws
 * people and cars along it and, at full power, glasses a molten trench. Q / SLAM = the ground pound (every car within
 * 25 m flips); in the air a dive slam whose ring grows with the height. See docs/part4/H02.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentState, registerCodex } from '../../game/registry';
import type { BeamsSystem } from './BeamsSystem';
import './config';
import './types';

const NAME = 'heroBeams';
let sys: BeamsSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['H02'],
  slot: 'postCamera',
  // after the hero (−2: body + camera of this frame are written), before the ragdolls (−1) and the C01 pool (0)
  order: -1.5,
  load: 'firstUse', // T1 hook (Z12): the heavy code is its own chunk, fetched on first use / in idle time
  group: 'hero',
  module: async () => {
    const { BeamsSystem } = await import('./BeamsSystem');
    return {
      default: (ctx: GameContext) => {
        sys = new BeamsSystem(ctx);
        return sys;
      },
    };
  },
});

registerCodex({
  id: 'H02',
  title: 'Ki blasts & Nova Beam',
  pitch: 'Tap for rapid ki shots, hold to charge a beam that cuts a city in half.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: 'Left mouse / J: ki blast at what is beyond punch range (hold: 8 per second, they home on a locked plane / a car) · right mouse / I hold: charge the Nova Beam (0.4–2.5 s), release: fire, move the mouse to sweep it · Q ground pound (in the air: a dive slam, bigger from higher)',
    pad: 'FIRE ki blasts (hold = auto) · ALT hold = charge, release = fire, right stick sweeps the beam · SPECIAL1 ground pound / dive slam',
    phone: 'FIRE (hold = auto blasts) · ⚡ CHARGE hold = charge, release = fire, drag on the screen to sweep · SLAM = ground pound (in the air: dive slam)',
  },
  actions: ['weapon.fire', 'weapon.alt', 'hero.slam', 'hero.grab'],
  tryIt: 'sunset; hero at 480 -48 agl 110; wait 2.5; hero look -35 70 -48; wait 1; hero beam charge 2.5 sweep right 60',
});

registerAgentState(NAME, () => (sys ? sys.agentState() : null));
