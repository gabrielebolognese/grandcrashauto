/**
 * C08 · Reactions & passengers (owner T8). Feature 'reactions' (slot fx). People dive out of the way of anything big
 * and fast (the NpcSystem threat registry), cower near blasts, drivers bail out of burning traffic cars, jet pilots
 * eject (hold F in a jet), passengers scream in falling planes and tumble out of torn cabins as C03 ragdolls, and one
 * bystander in twenty pulls off the action-movie save. Commands, Codex and gca.json().features.reactions live here.
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import { REACT } from './config';
import { ReactionsSystem } from './system';
import './types';

const NAME = 'reactions';
let sys: ReactionsSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['C08'],
  slot: 'fx',
  create: (ctx) => {
    const s = (sys = new ReactionsSystem(ctx));
    // phone: EJECT chip in the top bar while a damaged jet flies (long-press 0.5 s); PC / pad hold F / INTERACT
    ctx.ui.addButton({
      id: 'reactions.eject', slot: 'chip', label: 'EJECT', icon: '⏏', modes: ['plane'], priority: 8, touchOnly: true,
      visible: () => s.jetDamaged(), longPressMs: 500, onLongPress: () => s.touchEjectNow(), onPress: () => {},
    });
    return s;
  },
});

registerAgentCommand(
  'react',
  (args, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: reactions are off';
    const a0 = args[0] ?? 'status';
    if (a0 === 'bail') return s.bail();
    if (a0 === 'eject') {
      const w = args.slice(1).filter((x) => x !== 'nearest' && x !== 'jet');
      if (ctx.game.mode === 'plane' && ctx.planes.active && !w.length && args[1] !== 'nearest') return s.ejectPlayer() ? 'ejected: seat rocket, then your chute (Space / G)' : 'error: cannot eject now (fly a jet, in the air)';
      const id = w[0] !== undefined ? parseInt(w[0], 10) : NaN;
      return s.ejectSky(Number.isFinite(id) ? id : undefined);
    }
    if (a0 === 'scream') {
      const sec = Math.max(1, Math.min(60, parseFloat(args[1] ?? '') || 8));
      s.forceScream(sec);
      return `cabin scream bed forced for ${sec} s`;
    }
    if (a0 === 'saves') {
      if (args[1] === 'on' || args[1] === 'off') REACT.saves.on = args[1] === 'on';
      return `action-movie saves ${REACT.saves.on ? 'on' : 'off'} (one in ${Math.round(1 / Math.max(1e-3, REACT.saves.chance))} bystanders, ≥ ${REACT.saves.cooldown} s apart)`;
    }
    const st = s.status();
    return Object.entries(st).map(([k, v]) => `${k} ${v}`).join(' · ');
  },
  'react bail | eject [nearest | <sky id>] | scream [s] | saves on|off | status — C08: a driver bails out of the nearest traffic car (set on fire), a jet pilot ejects (yours when flying one), force the cabin scream bed, the action-movie saves',
  { feature: NAME },
);

registerAgentState(NAME, () => (sys ? sys.status() : null));

registerCodex({
  id: 'C08',
  title: 'People react',
  pitch: 'Drivers bail out, pilots eject, passengers scream, bystanders dive out of the way.',
  category: 'People',
  feature: NAME,
  controls: {
    pc: 'Nothing to press for reactions · in a jet: hold F 0.5 s = EJECT (then Space / G for the chute)',
    pad: 'In a jet: hold INTERACT 0.5 s = EJECT',
    phone: 'In a damaged jet: the EJECT chip in the top bar (long-press 0.5 s)',
  },
  tryIt: 'jam here length 300; wait 2; become foot; wait 1; react bail',
});
