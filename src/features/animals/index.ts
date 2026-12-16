import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, type SpawnHandle } from '../../game/registry';
import { AnimalsSystem } from './AnimalsSystem';
import { BIRD_KIND } from './Birds';
import { ANIMALS_DOC, runAnimals } from './commands';
import { ANIMALS } from './config';
import type { BirdKindName } from './types';
import './types';

/**
 * C05 · Animals: the birds slice (flocks driven in the vertex shader, knocked out of the sky by blasts and F02
 * shockwaves, scattered by planes / the hero, bird strikes, pigeons and beach gulls that take off when you come).
 * Public API: ctx.features.animals (knockFlocks, scatterFlocks, addFlock, removeFlock, flocks, birds).
 * Herds (cows, horses, sheep, pigs, deer…) are the rest of C05 (docs/part4/C05.md).
 */

let sys: AnimalsSystem | null = null;
let ctxRef: GameContext | null = null;
const run = (cmd: string) => () => void ctxRef?.commands.run(cmd);

registerFeature({
  name: 'animals',
  ids: ['C05'],
  slot: 'postVehicle',
  create(ctx: GameContext) {
    sys = new AnimalsSystem(ctx);
    ctxRef = ctx;
    ctx.features.animals = sys;
    return sys;
  },
});

registerAgentCommand('animals', (args, _raw, ctx) => runAnimals(sys, args, ctx), ANIMALS_DOC, { feature: 'animals', aliases: ['birds'] });

registerAgentState('animals', () => {
  const b = sys?.birdsSys;
  if (!b) return { total: 0, ragdolls: 0, flocks: 0 };
  return {
    total: b.alive,
    birds: b.alive,
    ragdolls: 0,
    flocks: b.flocks.length,
    knocked: b.stats.knocked,
    strikes: b.stats.strikes,
    engineFires: b.stats.engineFires,
    list: b.flocks.map((f) => `${f.kind}:${f.alive}/${f.count}${f.state === 'air' ? '' : `:${f.state}`}`),
  };
});

// ── Spawn → Animals ──
const handle = (id: number): SpawnHandle => ({
  get alive() {
    return !!sys?.birdsSys?.byId(id);
  },
  get position() {
    const f = sys?.birdsSys?.byId(id);
    return f ? new THREE.Vector3(f.p.cx, f.p.cy, f.p.cz) : null;
  },
  despawn() {
    sys?.removeFlock(id);
  },
});

const SPAWNS: [string, BirdKindName, string, string, number][] = [
  ['animals.murmuration', 'starling', 'Starling murmuration', '🐦‍⬛', 1200],
  ['animals.gulls', 'gull', 'Gulls (circling)', '🕊️', 26],
  ['animals.geese', 'goose', 'Geese V', '🪿', 21],
  ['animals.pigeons', 'pigeon', 'Pigeons (on the ground)', '🐦', 30],
];
for (const [id, kind, name, icon, count] of SPAWNS) {
  registerSpawnable({
    id,
    name,
    icon,
    group: 'Animals',
    feature: 'animals',
    cost: { bodies: 0, draws: 0 },
    footprint: kind === 'starling' ? 150 : kind === 'pigeon' ? 10 : 50,
    spawn: (at) => {
      const b = sys?.birdsSys;
      if (!b) return null;
      const K = BIRD_KIND[kind];
      const g = b.groundAt(at.position.x, at.position.z);
      const air = at.how === 'sky' ? Math.max(at.position.y, g + K.alt) : g + K.alt;
      const p = new THREE.Vector3(at.position.x, kind === 'pigeon' ? g : air, at.position.z);
      const f = b.add({ kind, position: p, count, heading: at.yaw });
      return f ? handle(f.id) : null;
    },
  });
}

// ── God menu: World → Animals ──
registerGodItem({
  id: 'animals.ambient',
  tab: 'world',
  section: 'Animals',
  label: 'Bird life',
  icon: '🐦',
  feature: 'animals',
  kind: 'toggle',
  get: () => ANIMALS.ambient,
  set: (v) => {
    ANIMALS.ambient = !!v;
    if (!v) sys?.birdsSys?.flocks.filter((f) => f.ambient).forEach((f) => sys?.birdsSys?.remove(f));
  },
  command: 'animals ambient on',
});
registerGodItem({
  id: 'animals.murmuration',
  tab: 'world',
  section: 'Animals',
  label: 'Murmuration ahead',
  icon: '🐦‍⬛',
  feature: 'animals',
  kind: 'button',
  onPress: run('animals flock 1500'),
  command: 'animals flock 1500',
});
registerGodItem({
  id: 'animals.pigeons',
  tab: 'world',
  section: 'Animals',
  label: 'Pigeons on the road',
  icon: '🐦',
  feature: 'animals',
  kind: 'button',
  onPress: run('animals pigeons 40'),
  command: 'animals pigeons 40',
});
registerGodItem({
  id: 'animals.clear',
  tab: 'world',
  section: 'Animals',
  label: 'Clear the birds',
  icon: '🧹',
  feature: 'animals',
  kind: 'button',
  onPress: run('animals clear'),
  command: 'animals clear',
});

registerCodex({
  id: 'C05',
  title: 'Birds',
  pitch: 'Murmurations, gulls, geese and pigeons: fly through them, drive through them, blast them out of the sky.',
  category: 'World',
  feature: 'animals',
  controls: {
    pc: 'Nothing to press: drive into pigeons, fly through a flock (bird strike!), honk (H) to flush them · Spawn → Animals',
    pad: 'Nothing to press: drive / fly through flocks, horn flushes them · Spawn → Animals',
    phone: 'Nothing to press: drive / fly through flocks · ☰ GOD → Spawn → Animals',
  },
  tryIt: 'sunset; animals flock 1500 ahead 320; wait 1; shockwave huge ahead 380 air 80',
});
