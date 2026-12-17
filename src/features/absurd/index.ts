import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable, registerSpawnable, type SpawnAt, type SpawnHandle } from '../../game/registry';
import { ABSURD_DOC, absurdCommand } from './agent';
import { AbsurdSystem, type AbsurdKind } from './AbsurdSystem';
import { DEF_IDS, type AbsurdCar } from './defs';
import './config';

const _sv = new THREE.Vector3();

/**
 * V07 · Absurd vehicles: Comet Sled (rocket sled, Mach 1 sonic boom, brake chute), Ferro Thrust (roof turbojet, jet
 * blast), Bramble Swing (wrecking-ball truck), Lumo Plow 30 (30 m blade), Orbit Ball (giant hamster ball), Couch
 * Rocket (racing sofa). Tab ▸ Become ▸ Other, Spawn ▸ Absurd, `absurd …`.
 */

let sys: AbsurdSystem | null = null;
let live: GameContext | null = null;

registerFeature({
  name: 'absurd',
  ids: ['V07'],
  slot: 'fx',
  create: (ctx) => {
    live = ctx;
    sys = new AbsurdSystem(ctx);
    return sys;
  },
});

interface Entry {
  kind: AbsurdKind;
  name: string;
  icon: string;
  footprint: number;
}

const ENTRIES: Entry[] = [
  { kind: 'sled', name: 'Comet Sled (rocket sled)', icon: '🚀', footprint: 3.5 },
  { kind: 'jetcar', name: 'Ferro Thrust (jet car)', icon: '✈️', footprint: 3.5 },
  { kind: 'balltruck', name: 'Bramble Swing (wrecking-ball truck)', icon: '🏗️', footprint: 7 },
  { kind: 'plow', name: 'Lumo Plow 30 (30 m snowplough)', icon: '🚜', footprint: 16 },
  { kind: 'ball', name: 'Orbit Ball (giant hamster ball)', icon: '⚪', footprint: 7 },
  { kind: 'sofa', name: 'Couch Rocket (racing sofa)', icon: '🛋️', footprint: 2.5 },
];

for (const e of ENTRIES) {
  registerPlayable({
    id: `absurd.${e.kind}`, name: e.name, icon: e.icon, group: 'Other', mode: e.kind === 'ball' ? 'ball' : 'car', feature: 'absurd',
    get: () => {
      if (!sys) throw new Error('absurd not created');
      return sys.playable(e.kind);
    },
  });
  if (e.kind === 'ball') {
    // V07-b: a riderless ball, rolling off along the spawn heading (or falling with the sky spawn's velocity)
    registerSpawnable({
      id: 'absurd.ball', name: 'Orbit Ball (riderless, free-rolling)', icon: e.icon, group: 'Absurd', feature: 'absurd', cost: { bodies: 1, draws: 0 }, footprint: e.footprint,
      spawn: (at: SpawnAt): SpawnHandle | null => {
        if (!sys) return null;
        const v = at.velocity && at.velocity.lengthSq() > 0.01 ? _sv.copy(at.velocity) : _sv.set(Math.sin(at.yaw) * 4, 0, Math.cos(at.yaw) * 4);
        const b = sys.freeBalls.spawn(at.position.x, at.position.y, at.position.z, v);
        return b ? sys.freeBalls.handleOf(b) : null;
      },
    });
  } else {
    const defId = DEF_IDS[e.kind as AbsurdCar];
    registerSpawnable({
      id: `absurd.${e.kind}`, name: e.name, icon: e.icon, group: 'Absurd', feature: 'absurd', cost: { bodies: 1, draws: 0 }, footprint: e.footprint,
      spawn: (at: SpawnAt, ctx: GameContext): SpawnHandle | null => {
        const v = ctx.fleet?.spawn(defId, { position: { x: at.position.x, y: at.position.y, z: at.position.z }, yaw: at.yaw }, { ai: 'parked', velocity: at.velocity as THREE.Vector3 | undefined });
        if (!v) return null;
        return {
          get alive() {
            return v.alive;
          },
          get position() {
            return v.alive ? v.position : null;
          },
          despawn: () => v.despawn(),
        };
      },
    });
  }
}

registerAgentCommand('absurd', (args) => (sys ? absurdCommand(sys, args) : 'error: absurd not created'), ABSURD_DOC, { feature: 'absurd' });
registerAgentState('absurd', () => (sys ? sys.stats() : null));

registerCodex({
  id: 'V07', title: 'Absurd vehicles', category: 'Vehicles', feature: 'absurd',
  pitch: 'Rocket sleds, jet cars, wrecking balls, a 30 m plough, a hamster ball and a racing sofa. Break the sound barrier on the highway and every window behind you goes; rev the jet car and the street behind it takes off. Drop riderless hamster balls and watch them bowl down the street (shoot one: it pops, and the pop can burst the next).',
  controls: {
    pc: 'Tab ▸ Become ▸ Other · drive like a car · Shift rocket / afterburner · V special (sled: brake chute · jet car: JET BLAST, or hold Space / Shift alone at a standstill to rev in place · ball truck: SWING toward where you look · plough: blade up / down · sofa: LAUNCH the couch potatoes) · G special 2 (ball truck: CUT the chain, again = a new ball) · Orbit Ball: WASD rolls it where the camera looks, Space hops, Shift sprints, mouse drag orbits, X pops it, F steps out · riderless balls: Spawn ▸ Absurd ▸ Orbit Ball, or God ▸ Chaos ▸ Hamster-ball avalanche',
    pad: 'GOD ▸ Become ▸ Other · BOOST rocket / afterburner · SPECIAL2 special · SPECIAL1 special 2 · ball: left stick rolls, UP hops, BOOST sprints',
    phone: '☰ ▸ Become ▸ Other · car layout · BOOST · SPECIAL / SPECIAL 2 (labels change per vehicle) · ball: walk stick + UP',
  },
  actions: ['fleet.special', 'fleet.special2'],
  tryIt: 'teleport highway; absurd sled; turbo 12; wait 10; absurd special',
});

registerGodItem({
  id: 'absurd.sled', tab: 'chaos', section: 'Vehicles', label: 'Ride the Comet Sled (Mach 1)', icon: '🚀', feature: 'absurd', kind: 'button',
  onPress: () => live?.commands.exec('absurd sled'), command: 'absurd sled',
});
registerGodItem({
  id: 'absurd.jetcar', tab: 'chaos', section: 'Vehicles', label: 'Drive the jet car', icon: '✈️', feature: 'absurd', kind: 'button',
  onPress: () => live?.commands.exec('absurd jetcar'), command: 'absurd jetcar',
});
registerGodItem({
  id: 'absurd.balltruck', tab: 'chaos', section: 'Vehicles', label: 'Drive the wrecking-ball truck', icon: '🏗️', feature: 'absurd', kind: 'button',
  onPress: () => live?.commands.exec('absurd balltruck'), command: 'absurd balltruck',
});
registerGodItem({
  id: 'absurd.plow', tab: 'chaos', section: 'Vehicles', label: 'Drive the 30 m plough', icon: '🚜', feature: 'absurd', kind: 'button',
  onPress: () => live?.commands.exec('absurd plow'), command: 'absurd plow',
});
registerGodItem({
  id: 'absurd.ball', tab: 'chaos', section: 'Vehicles', label: 'Roll the giant hamster ball', icon: '⚪', feature: 'absurd', kind: 'button',
  onPress: () => live?.commands.exec('absurd ball'), command: 'absurd ball',
});
registerGodItem({
  id: 'absurd.sofa', tab: 'chaos', section: 'Vehicles', label: 'Drive the racing sofa', icon: '🛋️', feature: 'absurd', kind: 'button',
  onPress: () => live?.commands.exec('absurd sofa'), command: 'absurd sofa',
});
registerGodItem({
  id: 'absurd.balls', tab: 'chaos', section: 'Vehicles', label: 'Hamster-ball avalanche (5 balls ahead)', icon: '⚪', feature: 'absurd', kind: 'button',
  onPress: () => live?.commands.exec('absurd balls 5'), command: 'absurd balls 5',
});
registerGodItem({
  id: 'absurd.boom', tab: 'chaos', section: 'Vehicles', label: 'Sonic boom here', icon: '💥', feature: 'absurd', kind: 'button',
  onPress: () => live?.commands.exec('absurd boom'), command: 'absurd boom',
});
