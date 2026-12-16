/**
 * V04 · Heavy machines (feature `heavy`): a 60 t battle tank whose shells punch through buildings, and (next slices) a
 * bulldozer, an excavator, a tractor with a plough, a 220 t mining truck and a 20 m monster truck. Tracked machines
 * drive in player mode 'machine' (skid steer, mouse aims the turret / arm). ctx.features.heavy (HeavySystem).
 */
import { registerFeature } from '../../game/features';
import type { GameContext } from '../../game/contracts';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable, registerSpawnable } from '../../game/registry';
import { HEAVY_DOC } from './agent';
import { NAMES } from './defs';
import { HeavySystem } from './HeavySystem';
import { MACHINE_KINDS } from './types';
import './config';

let sys: HeavySystem | null = null;
let live: GameContext | null = null;

registerFeature({
  name: 'heavy',
  ids: ['V04'],
  slot: 'postCamera',
  order: -1,
  create: (ctx) => {
    live = ctx;
    sys = new HeavySystem(ctx);
    return sys;
  },
});

for (const kind of MACHINE_KINDS) {
  if (kind !== 'tank') continue; // slice A: the tank (dozer, excavator, tractor next)
  const [name, icon] = NAMES[kind];
  registerPlayable({
    id: `heavy.${kind}`, name, icon, group: 'Machines', mode: 'machine', feature: 'heavy',
    get: () => {
      if (!sys) throw new Error('heavy machines not created');
      return sys.playable(kind);
    },
  });
}

for (const kind of ['miner', 'behemoth'] as const) {
  const [name, icon] = NAMES[kind];
  registerPlayable({
    id: `heavy.${kind}`, name, icon, group: 'Machines', mode: 'car', feature: 'heavy',
    get: () => {
      if (!sys) throw new Error('heavy machines not created');
      return sys.bigPlayable(kind);
    },
  });
}

// Spawn ▸ Machines: parked machines (shoot them, crush them, or climb into one with `machine <kind>`)
for (const kind of ['tank', 'miner', 'behemoth'] as const) {
  const [name, icon] = NAMES[kind];
  registerSpawnable({
    id: `heavy.${kind}`, name, icon, group: 'Machines', feature: 'heavy', cost: { bodies: 1, draws: 0 },
    footprint: kind === 'behemoth' ? 12 : kind === 'miner' ? 9 : 5,
    spawn: (at) => sys?.spawnParked(kind, at) ?? null,
  });
}

registerCodex({
  id: 'V04', title: 'Heavy machines', category: 'Vehicles', feature: 'heavy',
  pitch: 'A 60-tonne battle tank whose shells punch clean through a building and out the other side in a line of dust and glass, then through the next one, before they go off. The turret follows your aim at 40°/s, the hull rocks back with every shot, the muzzle blast flattens everything in front of it.',
  controls: {
    pc: 'Tab ▸ Become ▸ Machines · WASD drive (pivot on the spot with A / D) · mouse aims the turret (click the screen to grab the mouse) · J / left mouse fire · hold I / right mouse = gunner sight · Space brake · Shift boost · F climb out',
    pad: 'GOD ▸ Become ▸ Machines · left stick drive · right stick aim · FIRE · hold ALT = sight · BOOST',
    phone: '☰ ▸ Become ▸ Machines · drive stick on the left · drag the screen to aim · FIRE · hold ALT = sight',
  },
  actions: ['weapon.fire', 'weapon.alt'],
  tryIt: 'teleport city.downtown; machine tank; wait 1; machine aim tallest; wait 2; slowmo 0.4; machine fire; wait 4; slowmo off',
});

registerCodex({
  id: 'V04-crush', title: 'Monster crush', category: 'Vehicles', feature: 'heavy',
  pitch: 'The Rook Behemoth (a 20 m monster truck on 10 m wheels with 3 m of suspension, 80 t, 110 km/h) and the Ferro Colossus (a 220 t mining truck the size of a house) roll over cars and buses and crush them flat with a crunch: roof down to the sills, glass out, tyres burst. The tank does it too. Jump the Behemoth off a ramp: its landing is a small earthquake that pops windows, dents the ground under every wheel and makes every parked car bounce with its alarm wailing.',
  controls: {
    pc: 'Tab ▸ Become ▸ Machines ▸ Rook Behemoth / Ferro Colossus · drive like a car (WASD, Space, Shift turbo) · Tab ▸ Spawn ▸ Machines for parked ones',
    pad: 'GOD ▸ Become ▸ Machines · the car controls',
    phone: '☰ ▸ Become ▸ Machines · the car layout',
  },
  tryIt: 'teleport highway; fleet spawn sedan x4 ahead 30; machine behemoth; wait 1; gas 6',
});

registerAgentCommand('machine', (args) => (sys ? sys.command(args) : 'error: heavy machines not created'), HEAVY_DOC, { feature: 'heavy', aliases: ['machines', 'heavy'] });

registerAgentState('heavy', () => {
  const s = sys;
  if (!s) return null;
  const m = s.machine;
  return {
    kind: s.kind,
    speedKmh: m ? Math.round(Math.abs(m.rig.speed) * 3.6) : 0,
    alive: m ? m.alive : false,
    turretDeg: m?.turret ? Math.round((m.turret.yaw * 180) / Math.PI) : null,
    reload: m?.turret ? Math.round(m.reloadLeft(s.now) * 10) / 10 : null,
    ...s.stats,
  };
});

registerGodItem({
  id: 'heavy.tank', tab: 'chaos', section: 'Machines', label: 'Become a battle tank', icon: '🛡️', feature: 'heavy', kind: 'button',
  onPress: () => live?.commands.exec('machine tank'), command: 'machine tank',
});
