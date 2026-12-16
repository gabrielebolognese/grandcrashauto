/**
 * V03 · Trucks (feature `trucks`): the Ferro Hauler semi with real trailers on a real hitch. The semi drives on
 * PlayerVehicle's N-wheel path (3 axles, twin tyres); trailers are V01 fleet vehicles coupled with a spherical joint
 * (TrailerRig), braking at 70 % of the pedal, jackknifing, tearing off; the tanker dies in two stages and pours a
 * burning fuel river downhill. ctx.trucks (TruckSystem).
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlayable } from '../../game/registry';
import type { Playable } from '../../game/registry';
import { RIG_KINDS, TRUCK_DOC, truckCommand } from './agent';
import { rigPlayable } from './playable';
import { TruckSystem } from './TruckSystem';
import './config';

let sys: TruckSystem | null = null;

registerFeature({
  name: 'trucks',
  ids: ['V03'],
  slot: 'postVehicle',
  create: (ctx) => {
    sys = new TruckSystem(ctx);
    ctx.trucks = sys;
    return sys;
  },
});

const NAMES: Record<string, [string, string]> = {
  tanker: ['Fuel tanker rig', '⛽'],
};

for (const kind of RIG_KINDS) {
  let p: Playable | null = null;
  const [name, icon] = NAMES[kind] ?? [kind, '🚛'];
  registerPlayable({
    id: `trucks.${kind}`, name, icon, group: 'Trucks', mode: 'car', feature: 'trucks',
    get: (ctx) => (p ??= rigPlayable(ctx, kind, () => sys)),
  });
}

registerCodex({
  id: 'V03', title: 'Trucks', category: 'Vehicles', feature: 'trucks',
  pitch: 'Semis with real trailers: jackknife them, tear them off the hitch, light the tanker: a rupture, a 45 m fireball, then a river of burning fuel runs downhill along the road and cooks off every car it reaches.',
  controls: {
    pc: 'Tab ▸ Become ▸ Trucks ▸ Fuel tanker rig · drive as a car (WASD, Space, Shift) · G hitch / unhitch (reverse the fifth wheel under a loose kingpin) · V truck function · brake hard in a bend at speed to jackknife',
    pad: 'GOD ▸ Become ▸ Trucks · SPECIAL1 hitch / unhitch · SPECIAL2 truck function · the rest like the car',
    phone: '☰ ▸ Become ▸ Trucks · car layout + HITCH (and DUMP when the trailer has one)',
  },
  actions: ['fleet.special2', 'fleet.special'],
  tryIt: 'teleport highway; truck tanker; gas 7; wait 6; steer left 1 0.8; brake 2; wait 4; truck ignite',
});

registerAgentCommand('truck', (args, _raw, ctx) => (sys ? truckCommand(sys, args, ctx) : 'error: trucks not created'), TRUCK_DOC, { feature: 'trucks', aliases: ['trucks'] });

registerAgentState('trucks', () => {
  const s = sys;
  if (!s) return null;
  const r = s.player;
  return { kind: s.kind, hitched: !!r?.hitched, angle: r ? Math.round((r.angle * 180) / Math.PI) : 0, rigs: s.rigs.length, river: s.river.burning, ...s.stats };
});
