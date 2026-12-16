/**
 * G04 · Spawn anything (T2): drop anything registered (cars, trucks, planes, people, explosives, meteors… and the
 * built-ins below) in front of you, on the crosshair, on a map point or out of the sky; one, five, ten or twenty-five
 * at a time, in a line, a grid, a ring or scattered, standing still or already driving at you (ONCOMING). The cap,
 * the body budget, the log (`spawned`, `despawn`, G14 bookmarks) and U / pad View+X / the phone ↻ AGAIN chip.
 * Spawner.ts (placement, formations, budget, log), resolve.ts (command words + the id resolver), layout.ts
 * (formation math), builtins/* (crates + TNT, dumb cars, ramps), Markers.ts (sky-drop target rings), sound.ts.
 * The god menu's Spawn tab (src/features/god/tabs/spawn.ts) builds its cards and chips on this.
 */
import * as THREE from 'three';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerSpawnable, type SpawnHandle } from '../../game/registry';
import type { CarModelId } from '../../vehicle/CarBuild';
import { DUMB_MODELS } from './builtins/DumbCars';
import './config';
import { AGAIN_ACTION, Spawner, type SpawnApi } from './Spawner';

const NAME = 'spawn';

declare module '../../game/features' {
  interface FeatureMap {
    spawn: SpawnApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** A spawn batch finished (position LOCAL = the first item). */
    'spawn.spawned': { id: string; count: number; position: THREE.Vector3; sky: boolean; batch: number };
    /** `despawn all` / Clear spawned. */
    'spawn.cleared': { count: number };
  }
}

let sys: Spawner | null = null;

const SPAWN_DOC =
  'spawn <id|name> [xN] [line|grid|ring|scatter] [ahead M | crosshair | at X Z | map] [sky [H]] [moving [toward]] [speed V [kmh]] · ' +
  'spawn anything (car, truck.tanker, plane, god.crate-stack…), x25 ring = around you, sky = rain it (80–160 m; sky 300 = a long drop), ' +
  'moving toward = ONCOMING (150 m out, driving at you at 100 km/h) · spawn again = U · "spawn" alone lists them';

registerFeature({
  name: NAME,
  ids: ['G04'],
  slot: 'postCamera',
  create: (ctx) => {
    sys = new Spawner(ctx);
    // override core's minimal spawn (installed before features are created: register here, not at import)
    registerAgentCommand('spawn', (args) => (sys ? sys.command(args) : 'error: the spawn feature is off (?no=spawn)'), SPAWN_DOC, { feature: NAME, override: true });
    return sys;
  },
});

// ─────────────────────────────── built-in spawnables (ids under god.*) ───────────────────────────────
registerSpawnable({
  id: 'god.crate', name: 'Crate', icon: '📦', group: 'Crates & ramps', feature: NAME, cost: { bodies: 1, draws: 0 }, footprint: 0.9,
  spawn: (at) => sys?.crates.spawn('crate', at) ?? null,
});
registerSpawnable({
  id: 'god.crate-tnt', name: 'TNT crate (goes off on a hard knock)', icon: '🧨', group: 'Crates & ramps', feature: NAME, cost: { bodies: 1, draws: 0 }, footprint: 0.9,
  spawn: (at) => sys?.crates.spawn('tnt', at) ?? null,
});
registerSpawnable({
  id: 'god.crate-stack', name: 'Crate stack (pyramid of 15)', icon: '🏗️', group: 'Crates & ramps', feature: NAME, cost: { bodies: 15, draws: 0 }, footprint: 5.5,
  spawn: (at) => sys?.crates.spawn('stack', at) ?? null,
});
registerSpawnable({
  id: 'god.tnt-stack', name: 'TNT stack (15, chain reaction)', icon: '💣', group: 'Crates & ramps', feature: NAME, cost: { bodies: 15, draws: 0 }, footprint: 5.5,
  spawn: (at) => sys?.crates.spawn('tnt-stack', at) ?? null,
});
registerSpawnable({
  id: 'god.ramp', name: 'Kicker ramp', icon: '🛹', group: 'Crates & ramps', feature: NAME, cost: { bodies: 0, draws: 1 }, footprint: 7,
  spawn: (at) => sys?.ramps.spawn(false, at) ?? null,
});
registerSpawnable({
  id: 'god.ramp.mega', name: 'Mega ramp (36 m launch)', icon: '⛰️', group: 'Crates & ramps', feature: NAME, cost: { bodies: 0, draws: 1 }, footprint: 18,
  spawn: (at) => sys?.ramps.spawn(true, at) ?? null,
});

const CAR_NAMES: Record<CarModelId, string> = { coupe: 'coupe', muscle: 'muscle car', hatch: 'hatchback', suv: 'SUV' };
for (const m of DUMB_MODELS) {
  registerSpawnable({
    id: `god.dumb-car.${m}`, name: `Dumb ${CAR_NAMES[m]} (no driver, all crumple)`, icon: m === 'suv' ? '🚙' : '🚗', group: 'Cars', feature: NAME,
    cost: { bodies: 1, draws: 3 }, footprint: m === 'suv' ? 2.8 : 2.5,
    spawn: (at) => sys?.dumbCars.spawn(m, at) ?? null,
  });
}

/** A crowd through the NPC system's ambient spots (C04 replaces it with real crowds). */
function crowdSpawnable(id: string, name: string, count: number): void {
  registerSpawnable({
    id, name, icon: '👥', group: 'People', feature: NAME, cost: { bodies: 0, draws: 0 }, footprint: 12,
    spawn: (at, ctx): SpawnHandle | null => {
      const npcs = ctx.npcs;
      if (!npcs.addAmbientSpot) return null;
      const sid = npcs.addAmbientSpot({ position: at.position.clone(), radius: 12, count });
      let alive = true;
      const off = ctx.origin.offset;
      const ax = at.position.x + off.x;
      const az = at.position.z + off.z;
      const y = at.position.y;
      const pos = new THREE.Vector3();
      return {
        get alive() {
          return alive;
        },
        get position() {
          return alive ? pos.set(ax - ctx.origin.offset.x, y, az - ctx.origin.offset.z) : null;
        },
        despawn() {
          if (!alive) return;
          alive = false;
          npcs.removeAmbientSpot?.(sid);
        },
      };
    },
  });
}
crowdSpawnable('god.crowd', 'Crowd (25 people)', 25);
crowdSpawnable('god.crowd.small', 'Small crowd (10)', 10);
crowdSpawnable('god.crowd.big', 'Big crowd (40)', 40);

// ─────────────────────────────── video maker ───────────────────────────────
registerAgentCommand(
  'spawnables',
  (args) => (sys ? sys.listText(args.join(' ') || undefined) : 'error: the spawn feature is off'),
  'spawnables [group] · every spawnable id by group (cars, people, explosions, crates & ramps…)',
  { feature: NAME },
);
registerAgentCommand('spawned', () => (sys ? sys.spawnedText() : 'error: the spawn feature is off'), 'spawned · what you spawned that is still alive (newest first), the cap and the active bodies', { feature: NAME });
registerAgentCommand(
  'despawn',
  (args) => {
    if (!sys) return 'error: the spawn feature is off';
    const w = args.join(' ').trim();
    if (!w) return 'error: despawn all | <n> (the n newest) | <id>';
    const n = /^\d+$/.test(w) ? sys.despawn(parseInt(w, 10)) : sys.despawn(w === 'all' || w === 'everything' ? 'all' : w);
    return `despawned ${n} spawned thing${n === 1 ? '' : 's'}`;
  },
  'despawn all | <n> | <id> · clear what you spawned (all, the n newest, or every one of an id); Reset (R) never clears spawned things',
  { feature: NAME },
);

registerCodex({
  id: 'G04',
  title: 'Spawn anything',
  pitch: 'Drop anything, anywhere, any number: then crash into it.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Tab → Spawn: pick the count (1 · 5 · 10 · 25), formation (line · grid · ring · scatter), where (in front · crosshair · map · sky) and still / moving / ▶ toward me, then click a card · U repeats the last spawn at the crosshair',
    pad: 'View → Spawn: D-pad to the chips, A picks · LT / RT change the count · A on a card spawns · View + X repeats the last spawn at the crosshair',
    phone: '☰ → Spawn: tap the chips, then a card · for 20 s after a spawn the ↻ AGAIN chip (top bar) repeats it at the screen centre',
  },
  actions: [AGAIN_ACTION],
  tryIt: 'spawn god.crate-stack ahead 45; spawn god.ramp ahead 20; gas 5',
  caption: { pc: 'U spawns the last item again at the crosshair', pad: 'View + X spawns it again', phone: '↻ AGAIN (top bar) spawns it again' },
  icon: '📦',
});

registerAgentState(NAME, () => sys?.json() ?? { off: true });

// G14: everything spawned and alive comes back with a bookmark (max 32 lines, ABSOLUTE)
registerBookmarkPart('spawn', () => sys?.bookmarkLines() ?? '');
