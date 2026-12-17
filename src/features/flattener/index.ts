import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable, registerSpawnable } from '../../game/registry';
import './config';
import './types';
import { FLATTENER_DOC } from './agent';
import { FlattenerSystem } from './FlattenerSystem';

/** T6-N10 · Flattener: the 60 m road roller that irons traffic into stickers (src/features/flattener). */
let sys: FlattenerSystem | null = null;

registerFeature({ name: 'flattener', ids: ['T6-N10'], slot: 'postCamera', order: 8, create: (ctx) => (sys = new FlattenerSystem(ctx)) });

const need = (): FlattenerSystem => {
  if (!sys) throw new Error('flattener not created');
  return sys;
};

registerPlayable({ id: 'flattener.tamper', name: 'Tamper roller (12 t)', icon: '🛢️', group: 'Machines', mode: 'roller', feature: 'flattener', get: () => need().playable('tamper') });
registerPlayable({ id: 'flattener.mega', name: 'Flattener (60 m road roller)', icon: '🛢️', group: 'Machines', mode: 'roller', feature: 'flattener', get: () => need().playable('mega') });

const ONE_SHOT = { alive: false, position: null, despawn() {} };

registerSpawnable({
  id: 'flattener.ai', name: 'Flattener (AI, drives forward)', icon: '🛢️', group: 'Machines', feature: 'flattener', footprint: 60, cost: { bodies: 1, draws: 4 },
  spawn: (at) => {
    const s = sys;
    if (!s || !s.spawn('mega', { position: at.position, yaw: at.yaw }, true)) return null;
    const slot = s.slots[s.slots.length - 1];
    return {
      get alive() {
        return slot.m.alive && s.slots.includes(slot);
      },
      get position() {
        return slot.m.alive ? slot.m.pos : null;
      },
      despawn: () => {
        const i = s.slots.indexOf(slot);
        if (i >= 0) {
          slot.drum?.remove();
          slot.m.dispose();
          s.slots.splice(i, 1);
        }
      },
    };
  },
});

registerSpawnable({
  id: 'flattener.runaway', name: 'Runaway drum (on the steepest slope nearby)', icon: '🛢️', group: 'Machines', feature: 'flattener', footprint: 60, cost: { bodies: 2, draws: 4 },
  spawn: (at) => {
    const r = sys?.runawayOnSlope(at.position) ?? 'error';
    return r.startsWith('error') ? null : ONE_SHOT;
  },
});

registerSpawnable({
  id: 'flattener.parade', name: 'Roller parade (Flatteners abreast down the nearest highway)', icon: '🛢️', group: 'Machines', feature: 'flattener', footprint: 260, cost: { bodies: 5, draws: 20 },
  spawn: (at) => {
    if (!sys) return null;
    sys.parade(at.position, at.yaw);
    return ONE_SHOT;
  },
});

registerGodItem({
  id: 'flattener.peel', tab: 'world', section: 'Flattener', label: 'Peel the stickers (a gust lifts every sticker within 300 m)', icon: '🍂', feature: 'flattener', kind: 'button',
  onPress: () => void sys?.ctx.commands.run('flattener peel'),
});
registerGodItem({
  id: 'flattener.clear', tab: 'world', section: 'Flattener', label: 'Clear stickers + the ironed road', icon: '🧽', feature: 'flattener', kind: 'button',
  onPress: () => void sys?.clear(),
});
registerGodItem({
  id: 'flattener.pancake', tab: 'world', section: 'Flattener', label: 'Pancake my car', icon: '🥞', feature: 'flattener', kind: 'button',
  onPress: () => void sys?.pancake(true),
});

registerCodex({
  id: 'T6-N10', title: 'Flattener', pitch: 'A 60 m road roller. Everything under the drum comes out flat.', category: 'Machines', feature: 'flattener',
  controls: {
    pc: 'Tab ▸ Become ▸ Machines ▸ Flattener / Tamper · W/S drive · A/D steer · Shift steam boost · Ctrl brake · hold Space VIBRO · hold G uncouple the drum (G again = winch it back, Enter skips) · T whistle · V swap size · C camera (chase · drum · rear · top) · F exit · in your car when pancaked: H ×3 or R = pump back up',
    pad: 'left stick drive / steer · BOOST steam · DOWN brake · SPECIAL1 VIBRO (hold) · SPECIAL2 drum · HORN whistle · SPECIAL3 size · CAM · INTERACT exit',
    phone: 'move stick · VIBRO (hold) · DRUM · WHISTLE · SIZE',
  },
  actions: ['flattener.vibro', 'flattener.drum', 'flattener.whistle', 'flattener.size'],
  tryIt: 'teleport highway; traffic jam; flattener mega here; flattener gas 1',
});

registerAgentCommand('flattener', (args) => (sys ? sys.command(args) : 'error: flattener not created'), FLATTENER_DOC, { feature: 'flattener', aliases: ['roller'] });
registerAgentState('flattener', () => (sys && (sys.slots.length || sys.stickers.count || sys.pancaked) ? sys.stats : null));

