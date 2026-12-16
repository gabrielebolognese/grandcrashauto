/**
 * V03 · Trucks (feature `trucks`): the Ferro Hauler semi with real trailers on a real hitch. The semi drives on
 * PlayerVehicle's N-wheel path (3 axles, twin tyres); trailers are V01 fleet vehicles coupled with a spherical joint
 * (TrailerRig), braking at 70 % of the pedal, jackknifing, tearing off; the tanker dies in two stages and pours a
 * burning fuel river downhill. ctx.trucks (TruckSystem).
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlayable, registerSpawnable } from '../../game/registry';
import type { Playable } from '../../game/registry';
import { AI_KINDS, RIG_KINDS, TRUCK_DOC, truckCommand } from './agent';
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
  carrier: ['Car carrier rig', '🚗'],
  logs: ['Log truck', '🪵'],
  container: ['Container rig', '📦'],
  roadtrain: ['Road train (53 m)', '🚂'],
  mixer: ['Cement mixer', '🌀'],
  dump: ['Dump truck', '🪨'],
};

for (const kind of RIG_KINDS) {
  let p: Playable | null = null;
  const [name, icon] = NAMES[kind] ?? [kind, '🚛'];
  registerPlayable({
    id: `trucks.${kind}`, name, icon, group: 'Trucks', mode: 'car', feature: 'trucks',
    get: (ctx) => (p ??= rigPlayable(ctx, kind, () => sys)),
  });
}

// Spawn ▸ Trucks: an AI rig cruising along the nearest road (the convoy one at a time)
for (const kind of AI_KINDS) {
  const [name, icon] = NAMES[kind] ?? [kind, '🚛'];
  registerSpawnable({
    id: `trucks.ai.${kind}`, name: `${name} (AI)`, icon, group: 'Trucks', feature: 'trucks', cost: { bodies: 2, draws: 0 }, footprint: 9,
    spawn: (at) => {
      const r = sys?.spawnAi(kind, at.position, at.yaw, at.how === 'sky' ? 0 : 18);
      const fv = r?.tractor;
      return fv ? { get alive() { return fv.alive; }, get position() { return fv.alive ? fv.position : null; }, despawn: () => fv.despawn() } : null;
    },
  });
}

registerCodex({
  id: 'V03', title: 'Trucks', category: 'Vehicles', feature: 'trucks',
  pitch: 'Semis with real trailers: jackknife them, tear them off the hitch, light the tanker (a 45 m fireball and a river of burning fuel), spill eight cars off the carrier, roll twelve logs down the road, burst a container open, fold a 53 m road train across every lane, tip 60 t of rubble, roll a mixer and watch its drum roll away.',
  controls: {
    pc: 'Tab ▸ Become ▸ Trucks (tanker, car carrier, logs, container, road train, dump truck, cement mixer) · drive as a car (WASD, Space, Shift) · G hitch / unhitch (reverse the fifth wheel under a loose kingpin) · V truck function (ramps, log stakes, container doors, tip the bed, pour) · brake hard in a bend at speed to jackknife',
    pad: 'GOD ▸ Become ▸ Trucks · SPECIAL1 hitch / unhitch · SPECIAL2 truck function · the rest like the car',
    phone: '☰ ▸ Become ▸ Trucks · car layout + HITCH and DUMP / RAMP / LOGS / DOORS / POUR (each only when it applies)',
  },
  actions: ['fleet.special2', 'fleet.special'],
  tryIt: 'teleport highway; truck carrier; gas 6',
});

registerAgentCommand('truck', (args, _raw, ctx) => (sys ? truckCommand(sys, args, ctx) : 'error: trucks not created'), TRUCK_DOC, { feature: 'trucks', aliases: ['trucks'] });

registerAgentState('trucks', () => {
  const s = sys;
  if (!s) return null;
  const r = s.player;
  return { kind: s.kind, hitched: !!r?.hitched, angle: r ? Math.round((r.angle * 180) / Math.PI) : 0, rigs: s.rigs.length, river: s.river.burning, ...s.stats };
});
