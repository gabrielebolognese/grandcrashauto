/**
 * V03 · Trucks (feature `trucks`): the Ferro Hauler semi with real trailers on a real hitch. The semi drives on
 * PlayerVehicle's N-wheel path (3 axles, twin tyres); trailers are V01 fleet vehicles coupled with a spherical joint
 * (TrailerRig), braking at 70 % of the pedal, jackknifing, tearing off; the tanker dies in two stages and pours a
 * burning fuel river downhill. ctx.trucks (TruckSystem).
 */
import { registerFeature } from '../../game/features';
import type { GameContext } from '../../game/contracts';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable, registerSpawnable, registerTargetProvider } from '../../game/registry';
import type { Playable } from '../../game/registry';
import { AI_KINDS, RIG_KINDS, TRUCK_DOC, truckCommand } from './agent';
import { rigPlayable } from './playable';
import { TruckSystem } from './TruckSystem';
import './config';

let sys: TruckSystem | null = null;
let live: GameContext | null = null;

registerFeature({
  name: 'trucks',
  ids: ['V03'],
  slot: 'postVehicle',
  create: (ctx) => {
    live = ctx;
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
  flatbed: ['Flatbed rig (steel coils)', '⛓️'],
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
  pitch: 'Semis with real trailers: jackknife them, tear them off the hitch, light the tanker (a 45 m fireball and a river of burning fuel), spill eight cars off the carrier, roll twelve logs down the road, burst a container open, send four steel coils rolling off a flatbed, fold a 53 m road train across every lane, tip 60 t of rubble, roll a mixer and watch its drum roll away.',
  controls: {
    pc: 'Tab ▸ Become ▸ Trucks (tanker, car carrier, logs, container, flatbed, road train, dump truck, cement mixer) · drive as a car (WASD, Space, Shift) · G hitch / unhitch (reverse the fifth wheel under a loose kingpin) · V truck function (ramps, log stakes, container doors, flatbed chains, tip the bed, pour) · brake hard in a bend at speed to jackknife',
    pad: 'GOD ▸ Become ▸ Trucks · SPECIAL1 hitch / unhitch · SPECIAL2 truck function · the rest like the car',
    phone: '☰ ▸ Become ▸ Trucks · car layout + HITCH and DUMP / RAMP / LOGS / DOORS / POUR (each only when it applies)',
  },
  actions: ['fleet.special2', 'fleet.special'],
  tryIt: 'teleport highway; truck carrier; gas 6',
});

registerAgentCommand('truck', (args, _raw, ctx) => (sys ? truckCommand(sys, args, ctx) : 'error: trucks not created'), TRUCK_DOC, { feature: 'trucks', aliases: ['trucks'] });

// V05-b/c · the trailers that break their back
registerCodex({
  id: 'V05-buckle', title: 'Trailer buckle', category: 'Destruction', feature: 'trucks',
  pitch: 'Crash a container, flatbed or log rig hard (or hit its trailer with a rocket) and the trailer breaks its back: it folds at the middle on a groaning hinge, the container\'s roof tears open and the cargo erupts out of the gap, the logs leap out of the stakes, the steel coils are flung off and ROLL down the road. A second later the hinge snaps: the front half drags its torn end behind your cab in sparks, the rear half rolls on alone (shoot it: it dents, burns and blows up on its own). On the road train the rear half takes the rest of the train with it.',
  controls: {
    pc: 'Tab ▸ Become ▸ Trucks ▸ Container / Flatbed / Log rig, then slam into a wall above ~55 km/h (or Tab ▸ Chaos ▸ Vehicles ▸ Buckle a trailer). V on the flatbed drops the chains. R brings a fresh trailer.',
    pad: 'GOD ▸ Become ▸ Trucks ▸ Container / Flatbed / Log rig, then crash it at speed (or GOD ▸ Chaos ▸ Vehicles ▸ Buckle a trailer). SPECIAL2 on the flatbed drops the chains. RESET brings a fresh one.',
    phone: '☰ ▸ Become ▸ Trucks ▸ Container / Flatbed / Log rig, then crash it at speed (or ☰ ▸ Chaos ▸ Vehicles ▸ Buckle a trailer). CHAINS on the flatbed. ↺ brings a fresh one.',
  },
  tryIt: 'teleport highway; truck flatbed; wait 2; gas 6; wait 4; truck buckle; wait 4',
});

registerGodItem({
  id: 'trucks.buckle', tab: 'chaos', section: 'Vehicles', label: 'Buckle a trailer (breaks its back)', icon: '📦', feature: 'trucks', kind: 'button',
  onPress: () => {
    const c = live;
    if (!c) return;
    // yours (or the nearest trailer that can fold); none around: an AI rig rolls in and folds
    const k = ['container', 'flatbed', 'logs'][Math.floor(Math.random() * 3)];
    if (c.commands.exec('truck buckle').startsWith('error')) c.commands.run(`truck convoy 1 ${k} speed 20; wait 3; truck buckle`);
  },
  command: 'truck buckle',
});

// FR-0023 · the runaway truck
registerCodex({
  id: 'FR-0023', title: 'Runaway truck', category: 'Chaos', feature: 'trucks',
  pitch: 'A 40 t truck with no brakes and a jammed throttle. The horn is stuck, the tyres smoke, and it holds its line straight through the traffic queue: cars fly aside, roll over each other, lamps snap. It only stops at a wall or something as heavy as itself, and then the load goes up: the tanker in a 45 m fireball and a river of burning fuel.',
  controls: {
    pc: 'Tab ▸ Chaos ▸ Vehicles ▸ Runaway tanker / Runaway log truck (it starts ahead of you with a queue in front of it). Stand in its way, or shoot it: the load goes up at once.',
    pad: 'GOD ▸ Chaos ▸ Vehicles ▸ Runaway tanker / Runaway log truck',
    phone: '☰ ▸ Chaos ▸ Vehicles ▸ Runaway tanker / Runaway log truck',
  },
  tryIt: 'teleport highway; wait 3; truck runaway tanker ahead 30 speed 18 queue 8 burst 160',
});

for (const [kind, label, icon] of [['tanker', 'Runaway tanker into a queue', '⛽'], ['logs', 'Runaway log truck into a queue', '🪵']] as const) {
  const command = `truck runaway ${kind} ahead 30 speed 18 queue 8 burst 160`;
  registerGodItem({ id: `trucks.runaway.${kind}`, tab: 'chaos', section: 'Vehicles', label, icon, feature: 'trucks', kind: 'button', onPress: () => void live?.commands.exec(command), command });
}

// `target runaway`, `freecam … look runaway`, bombs and planes on it: the live truck
registerTargetProvider((words, ctx) => {
  if (words[0] !== 'runaway' || words.length > 2) return null;
  const r = sys?.runaway;
  if (!r) return null;
  const at = () => ({ x: r.position.x + ctx.origin.offset.x, y: r.position.y + 1.5, z: r.position.z + ctx.origin.offset.z });
  const p = at();
  return { x: p.x, z: p.z, name: `runaway ${r.kind}`, track: () => (r.live ? at() : null) };
}, 'trucks');

registerAgentState('trucks', () => {
  const s = sys;
  if (!s) return null;
  const r = s.player;
  const w = s.runaway;
  const o = live?.origin.offset;
  const runaway = w && o ? { kind: w.kind, phase: w.phase, x: Math.round(w.position.x + o.x), z: Math.round(w.position.z + o.z), speedKmh: Math.round(w.v * 3.6), metres: Math.round(w.run), shoved: w.shoved } : null;
  return { runaway, kind: s.kind, hitched: !!r?.hitched, angle: r ? Math.round((r.angle * 180) / Math.PI) : 0, rigs: s.rigs.length, river: s.river.burning, ...s.stats };
});
