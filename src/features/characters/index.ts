import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerSpawnable, type SpawnHandle } from '../../game/registry';
import './config';
import { CharactersSystem } from './system';
import type { ICharacters } from './types';

/**
 * C01 · Character system: one family of pooled procedural humans (14-bone rig, GPU-skinned baked clips, a live CPU
 * pose path near the camera), rubberneck + soot + X-ray reactions, the `char` video-maker commands and Spawn → People.
 * Public API: ctx.characters (= ctx.features.characters), see ./types.ts.
 */

declare module '../../game/features' {
  interface FeatureMap {
    characters: ICharacters;
  }
}

const NAME = 'characters';
let sys: CharactersSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['C01'],
  slot: 'postCamera',
  create(ctx: GameContext) {
    sys = new CharactersSystem(ctx);
    ctx.characters = sys;
    ctx.features.characters = sys;
    return sys;
  },
});

// ── Spawn → People: one person per spawn (multi-spawns spread by the footprint); `sky` drops them flailing ──
const PEOPLE: { id: string; name: string; icon: string; clip: string }[] = [
  { id: 'person.idle', name: 'Person', icon: '🧍', clip: 'idle' },
  { id: 'person.dancer', name: 'Dancer', icon: '💃', clip: 'dance' },
  { id: 'person.fighter', name: 'Street fighter', icon: '🥊', clip: 'fight' },
  { id: 'person.marcher', name: 'Marcher', icon: '🥁', clip: 'march' },
  { id: 'person.filmer', name: 'Phone filmer', icon: '📱', clip: 'phoneFilm' },
  { id: 'person.waver', name: 'Waving fan', icon: '👋', clip: 'wave' },
  { id: 'person.cheerer', name: 'Cheering fan', icon: '🙌', clip: 'cheer' },
];
for (const p of PEOPLE) {
  registerSpawnable({
    id: p.id,
    name: p.name,
    icon: p.icon,
    group: 'People',
    feature: NAME,
    cost: { draws: 0 },
    footprint: 1.2,
    spawn(at): SpawnHandle | null {
      const h = sys?.director.spawnOne(p.clip, at.position, at.how === 'sky');
      if (!h) return null;
      const pos = new THREE.Vector3();
      return {
        get alive() {
          return h.alive;
        },
        get position() {
          return h.alive ? pos.setFromMatrixPosition(h.matrix) : null;
        },
        despawn() {
          h.dispose();
        },
      };
    },
  });
}

registerCodex({
  id: 'C01',
  title: 'People of the world',
  pitch: 'Everyone is a real little person: watch them react, then send them flying.',
  category: 'People',
  feature: NAME,
  controls: {
    pc: 'Nothing to press: people come with the city, crowds, Become and Spawn (Tab → Spawn → People). Blow something up near them: every head turns to the flash, the boom makes them flinch, the close ones fly.',
    pad: 'Nothing to press: GOD → Spawn → People, then blow something up near them.',
    phone: 'Nothing to press: ☰ GOD → Spawn → People, then blow something up near them.',
  },
  tryIt: 'char lineup; wait 3; char blast 60',
});

registerAgentCommand(
  'char',
  (args) => (sys ? sys.command(args) : 'error: the characters feature is off'),
  'char lineup (every C01 move side by side, 12 m ahead, facing the camera) · char spawn N [clip] [at X Z] (a group playing a clip, ahead or at absolute X Z) · char play <clip> (all of them) · char aim [s] (the nearest one points a fist at the nearest sky plane) · char blast [m] [radius] (a small blast m metres from them: heads turn, the boom makes them flinch, the close ones fly) · char clear · char clips · char stats',
  { feature: NAME },
);

registerAgentState('characters', () => {
  if (!sys) return null;
  const s = sys.stats;
  return { live: s.live, rows: s.rows, frozenRows: s.frozenRows, instances: s.instances, drawn: [...s.drawn], drawCalls: s.drawCalls, actors: sys.director.count };
});
