import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, type SpawnHandle } from '../../game/registry';
import { AnimalsSystem } from './AnimalsSystem';
import { BIRD_KIND } from './Birds';
import { ANIMALS_DOC, HERD_SIZE, runAnimals } from './commands';
import { ANIMALS } from './config';
import { SPECIES, SPECIES_IDS } from './species';
import type { BirdKindName } from './types';
import './types';

/**
 * C05 · Animals: herds (cows, horses, pigs, sheep, chickens on the farms; deer in the forests; striders, leapers,
 * oxen and wild horses on the plains) that graze, wander, stampede (fences break, people fly) and fly when hit (quad
 * ragdolls), plus the birds (flocks driven in the vertex shader, murmurations, bird strikes).
 * Public API: ctx.features.animals (addHerd, removeHerd, herdCount, herds, stampedeAt, launchAt, ringLaunch,
 * knockFlocks, scatterFlocks, addFlock, removeFlock, flocks, birds, animals).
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
  const H = sys?.herdsSys;
  if (!b) return { total: 0, ragdolls: 0, flocks: 0 };
  return {
    total: H?.total ?? 0,
    ragdolls: H?.ragdolls ?? 0,
    flocks: b.flocks.length,
    herds: H?.herds.length ?? 0,
    birds: b.alive,
    stampedes: H?.stats.stampedes ?? 0,
    launched: H?.stats.launched ?? 0,
    carHits: H?.stats.carHits ?? 0,
    record: H?.stats.record ?? 0,
    knocked: b.stats.knocked,
    strikes: b.stats.strikes,
    engineFires: b.stats.engineFires,
    herdList: H ? H.herds.map((h) => `${h.species}:${h.members.length}${h.stampT > 0 ? ':stampede' : ''}${h.wild ? ':wild' : ''}`) : [],
    list: b.flocks.map((f) => `${f.kind}:${f.alive}/${f.count}${f.state === 'air' ? '' : `:${f.state}`}`),
  };
});

// ── Spawn → Animals: herds ──
for (const id of SPECIES_IDS) {
  const sp = SPECIES[id];
  registerSpawnable({
    id: `animals.herd.${id}`,
    name: `Herd of ${sp.plural} (${HERD_SIZE[id]})`,
    icon: sp.icon,
    group: 'Animals',
    feature: 'animals',
    cost: { bodies: 0, draws: 1 },
    footprint: Math.max(8, Math.sqrt(HERD_SIZE[id]) * (sp.L + sp.depth) * 1.6),
    spawn: (at) => {
      const H = sys?.herdsSys;
      if (!H) return null;
      const p = new THREE.Vector3(at.position.x, H.groundAt(at.position.x, at.position.z), at.position.z);
      const h = H.add({ species: id, count: HERD_SIZE[id], center: p, owner: 'spawn', seed: Math.floor(Math.random() * 1e9) });
      if (!h) return null;
      const hid = h.id;
      return {
        get alive() {
          return !!sys?.herdsSys?.byId(hid);
        },
        get position() {
          const g = sys?.herdsSys?.byId(hid);
          return g ? new THREE.Vector3(g.mx, p.y, g.mz) : null;
        },
        despawn() {
          sys?.removeHerd(hid);
        },
      };
    },
  });
}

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
  id: 'animals.cows',
  tab: 'world',
  section: 'Animals',
  label: 'Herd of 40 cows ahead',
  icon: '🐄',
  feature: 'animals',
  kind: 'button',
  onPress: run('animals herd cows 40 ahead 120'),
  command: 'animals herd cows 40 ahead 120',
});
registerGodItem({
  id: 'animals.horses',
  tab: 'world',
  section: 'Animals',
  label: 'Wild horses ahead',
  icon: '🐎',
  feature: 'animals',
  kind: 'button',
  onPress: run('animals herd horses 18 ahead 120'),
  command: 'animals herd horses 18 ahead 120',
});
registerGodItem({
  id: 'animals.sheep',
  tab: 'world',
  section: 'Animals',
  label: 'Sheep around me (ground-pound them)',
  icon: '🐑',
  feature: 'animals',
  kind: 'button',
  onPress: run('animals herd sheep 40 ahead 15'),
  command: 'animals herd sheep 40 ahead 15',
});
registerGodItem({
  id: 'animals.savanna',
  tab: 'world',
  section: 'Animals',
  label: 'Savanna herd (striders + leapers)',
  icon: '🦓',
  feature: 'animals',
  kind: 'button',
  onPress: run('animals herd striders 24 ahead 140; animals herd leapers 24 ahead 190'),
  command: 'animals herd striders 24 ahead 140; animals herd leapers 24 ahead 190',
});
registerGodItem({
  id: 'animals.stampede',
  tab: 'world',
  section: 'Animals',
  label: 'Stampede!',
  icon: '💨',
  feature: 'animals',
  kind: 'button',
  onPress: run('animals stampede'),
  command: 'animals stampede',
});
registerGodItem({
  id: 'animals.launch',
  tab: 'world',
  section: 'Animals',
  label: 'Launch the nearest herd',
  icon: '🚀',
  feature: 'animals',
  kind: 'button',
  onPress: run('animals launch 18'),
  command: 'animals launch 18',
});
registerGodItem({
  id: 'animals.wild',
  tab: 'world',
  section: 'Animals',
  label: 'Wild herds in the countryside',
  icon: '🦌',
  feature: 'animals',
  kind: 'toggle',
  get: () => ANIMALS.wild,
  set: (v) => {
    ANIMALS.wild = !!v;
  },
  command: 'animals wild on',
});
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
  onPress: run('animals clear birds'),
  command: 'animals clear birds',
});
registerGodItem({
  id: 'animals.clearHerds',
  tab: 'world',
  section: 'Animals',
  label: 'Clear the herds',
  icon: '🧹',
  feature: 'animals',
  kind: 'button',
  onPress: run('animals clear herds'),
  command: 'animals clear herds',
});

registerCodex({
  id: 'C05',
  title: 'Animals',
  pitch: 'Herds that graze, stampede and fly: cows, horses, sheep, pigs, chickens, birds.',
  category: 'World',
  feature: 'animals',
  controls: {
    pc: 'Nothing new to press: spawn herds from the god menu (Tab → Spawn → Animals), honk (H) near a herd to start a stampede, drive through it, fly low over it, blast it. Fly through a flock for a bird strike.',
    pad: 'Same: Spawn → Animals in the god menu, horn near a herd = stampede, drive or fly through it.',
    phone: 'Same: ☰ GOD → Spawn → Animals, HORN near a herd = stampede, drive straight through.',
  },
  tryIt: 'day; truck semi; animals herd cows 40 ahead 200',
});
registerCodex({
  id: 'C05b',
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
