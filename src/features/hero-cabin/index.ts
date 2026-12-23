/**
 * H06 · HERO INSIDE PLANES (owner T8). Kestrel boards a flying plane through a window (F within 40 m, or H05's punch
 * through the roof), walks its cabin (the walker's hero mode), and leaves it the loud way: smash out through the hull,
 * burst up through the roof, rip a wing off from a window seat, take the controls and shove the yoke, blink out.
 * See docs/part4/H06.md and HeroCabin.ts.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentState, registerCodex } from '../../game/registry';
import type { HeroCabinSystem } from './HeroCabin';
import './types';

const NAME = 'heroCabin';
let sys: HeroCabinSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['H06'],
  // before the vehicle / planes: the jammed nosedive's flight path is written each step before the plane steps
  // (after the agent clears it), and the walker (after the rig) reads this frame's decisions
  slot: 'preVehicle',
  load: 'firstUse', // T1 hook (Z12): the heavy code is its own chunk, fetched on first use / in idle time
  group: 'hero',
  module: async () => {
    const { HeroCabinSystem } = await import('./HeroCabin');
    return {
      default: (ctx: GameContext) => {
        sys = new HeroCabinSystem(ctx);
        return sys;
      },
    };
  },
});

registerCodex({
  id: 'H06',
  title: 'Inside the plane',
  pitch: 'Board any flying plane, smash out, rip a wing off from inside, or take the controls.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: 'As Kestrel: F near a flying airliner / jumbo / private jet (≤ 40 m) = swoop to a window and crash in (or punch through its roof while riding it) · inside: WASD walk, mouse look, Space jump, Shift run (double-tap = shoulder dash: along an aisle it tears the seat rows loose, piles them on the front bulkhead and snaps the nose off) · C view · left click / J punch (a passenger flies out of the seat; a wall within reach = SMASH OUT: the hull bursts and the decompression sucks you out) · Q burst up through the roof · hold E facing a window over the wing = rip the whole wing off and ride it down · F at the cockpit door = take the controls (there: Q shoves the yoke into a dive, F gets up again) · V blink out · R = out beside it, hovering · while it breaks up: hold E on a passenger = carry them out and set them down on the ground',
    pad: 'INTERACT (X) board / take the controls · RB punch · D-pad ← burst up · hold B at a wing window = rip it · D-pad → blink out · double-tap A shoulder dash · at the controls: L3 nosedive · hold B on a passenger while it breaks = rescue',
    phone: 'BOARD THE PLANE (context) near a plane · inside: walk stick + drag to look · PUNCH · JUMP · ⏫ BURST UP · ⚡ DASH · 🪽 RIP WING (at a window over the wing) · ✦ BLINK OUT · ✈ CONTROLS (at the cockpit) · 🫂 RESCUE (while it breaks) · 👁 VIEW · at the controls: 🛬 NOSEDIVE, ✦ BLINK OUT',
  },
  actions: ['heroCabin.blink', 'heroCabin.dive', 'weapon.fire'],
  tryIt: 'hero; wait 1; hero board new airliner',
});

registerAgentState(NAME, () => (sys ? sys.status() : null));
