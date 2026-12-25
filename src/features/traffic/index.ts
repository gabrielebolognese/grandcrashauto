import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import {
  registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem, registerSpawnable, type SpawnHandle,
} from '../../game/registry';
import { CARS_DOC, CONVOY_DOC, JAM_DOC, PILEUP_DOC, runCars, runConvoy, runJam, runPileup } from './commands';
import { FINALE_DOC } from '../damage/finaleCommand'; // T6 hook (FR-0033)
import { DENSITIES, TRAFFIC, type TrafficDensity } from './config';
import { TrafficSystem, type TrafficApi } from './TrafficSystem';
import './scalable';

/**
 * R04 · Dense traffic. City streets and highways full of cars, vans, buses, semis, tankers and car carriers;
 * instanced far away, kinematic near you, physical when hit; IDM driving, lights, lane changes, panic, pileups.
 * Public API: ctx.features.traffic (wake, queryNear, panic, blast, spawnJam, spawnConvoy, pileupSetup, stats).
 */

declare module '../../game/features' {
  interface FeatureMap {
    traffic: TrafficApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** A traffic crash (virtual or physical) at a LOCAL position; size = the current pileup size. */
    'traffic.crash': { position: THREE.Vector3; size: number };
    /** Honking (a stopped queue honks backwards, panic): F11 / audio may play it. count = horns in the wave. */
    'traffic.honk': { position: THREE.Vector3; count: number };
  }
}

let sys: TrafficSystem | null = null;

registerFeature({
  name: 'traffic',
  ids: ['R04'],
  slot: 'preVehicle',
  create(ctx: GameContext) {
    sys = new TrafficSystem(ctx);
    ctx.features.traffic = sys;
    return sys;
  },
});

// ── god menu: World → Traffic density ──
registerGodItem({
  id: 'traffic.density',
  tab: 'world',
  section: 'Traffic',
  label: 'Traffic density',
  icon: '🚗',
  feature: 'traffic',
  kind: 'choice',
  options: DENSITIES.map((d) => ({ value: d, label: d === 'jam' ? 'Jam' : d[0].toUpperCase() + d.slice(1) })),
  get: () => TRAFFIC.density,
  set: (v) => sys?.setDensity(String(v) as TrafficDensity),
  command: 'cars rush',
});
// R04 crush: the invisible giant's foot (the hero's hammer-fist and V04 monster trucks flatten them too)
registerGodItem({
  id: 'traffic.crush',
  tab: 'world',
  section: 'Traffic',
  label: 'Flatten the cars around you',
  icon: '🥞',
  feature: 'traffic',
  kind: 'button',
  onPress: () => void sys?.crushNear(10, 90),
  command: 'cars crush 10',
});
registerGodItem({
  id: 'traffic.clear',
  tab: 'world',
  section: 'Traffic',
  label: 'Tow every wreck',
  icon: '🛻',
  feature: 'traffic',
  kind: 'button',
  onPress: () => void sys?.clearWrecks(),
  command: 'cars clear',
});

// ── god menu: Spawn → Traffic ──
const timed = (pos: THREE.Vector3, secs: number): SpawnHandle => {
  let alive = true;
  const p = pos.clone();
  window.setTimeout(() => (alive = false), secs * 1000);
  return {
    get alive() {
      return alive;
    },
    get position() {
      return alive ? p : null;
    },
    despawn() {
      alive = false;
    },
  };
};
const absAt = (ctx: GameContext, p: THREE.Vector3) => `at ${Math.round(p.x + ctx.origin.offset.x)} ${Math.round(p.z + ctx.origin.offset.z)}`;

registerSpawnable({
  id: 'traffic.jam',
  name: 'Traffic jam here',
  icon: '🚦',
  group: 'Traffic',
  feature: 'traffic',
  cost: { bodies: 0, draws: 0 },
  footprint: 40,
  spawn: (at, ctx) => {
    if (!sys) return null;
    const r = sys.spawnJam(at.how === 'command' || at.how === 'front' ? 'here' : absAt(ctx, at.position), 1500);
    return r.startsWith('error') ? null : timed(at.position, 120);
  },
});
for (const [id, kind, name, icon] of [
  ['traffic.convoy', 'tanker', 'Tanker convoy', '🛢️'],
  ['traffic.trucks', 'semi', 'Truck convoy', '🚛'],
  ['traffic.carriers', 'carrier', 'Car-carrier convoy', '🚚'],
] as const) {
  registerSpawnable({
    id,
    name,
    icon,
    group: 'Traffic',
    feature: 'traffic',
    cost: { bodies: 0, draws: 0 },
    footprint: 60,
    spawn: (at) => {
      if (!sys) return null;
      const r = sys.spawnConvoy('highway', kind, 6);
      return r.startsWith('error') ? null : timed(at.position, 90);
    },
  });
}
registerSpawnable({
  id: 'traffic.pileup',
  name: 'Pileup setup (fog + tanker)',
  icon: '💥',
  group: 'Traffic',
  feature: 'traffic',
  cost: { bodies: 0, draws: 0 },
  footprint: 100,
  spawn: (at) => {
    if (!sys) return null;
    const r = sys.pileupSetup();
    return r.startsWith('error') ? null : timed(at.position, 60);
  },
});

registerCodex({
  id: 'R04',
  title: 'Dense traffic',
  pitch: 'Busy roads, real cars near you, pileups waiting to happen. Hammer a car into the street as the hero, roll a monster truck over it or stamp the street flat from the god menu: it folds to a third of its height, windows burst, tyres flat, lights dead, and the horn sometimes sticks on. In the neon realm the traffic turns to dark glass with glowing outlines in the colour of each district, and pools of light under every car.',
  category: 'World',
  feature: 'traffic',
  controls: {
    pc: 'Automatic. Tab → World → Traffic density (Off / Light / Normal / Rush / Jam) · Tab → World → Traffic → Flatten the cars around you. Tab → Spawn → Traffic: Jam here, convoys, Pileup setup. Ram anything: near you every car is solid and goes flying.',
    pad: 'GOD → World → Traffic density / Flatten the cars around you · GOD → Spawn → Traffic.',
    phone: '☰ GOD → World → Traffic density / Flatten the cars around you · ☰ → Spawn → Traffic.',
  },
  tryIt: 'cars rush; teleport highway; pileup setup; wait 2; gas 8',
});

registerCodex({
  id: 'R04b',
  title: 'Traffic under fire',
  pitch: 'Guns work on traffic. Rake a car and its windows burst, the engine starts smoking and it slows down; keep at it and flames lick out from under the bonnet, the driver pulls over with the hazards blinking and the horn stuck, and a few seconds later it goes up. A low burst into the tyres of a fast car spins it out into the traffic. Tankers are the soft target: a short burst and one starts leaking, drags a burning trail and then takes the whole road with it. It works from far away too: whatever your gun points at turns solid, so a minigun on a rooftop reaches the highway half a kilometre off. Missiles lock onto traffic.',
  category: 'World',
  feature: 'traffic',
  controls: {
    pc: 'Pick a gun (the wheel / number keys) and fire at the traffic: LMB. Aim low at a fast car for its tyres.',
    pad: 'Pick a gun, aim, RT to fire. Aim low at a fast car for its tyres.',
    phone: 'Pick a gun, aim by dragging, hold FIRE. Aim low at a fast car for its tyres.',
  },
  tryIt: 'car; teleport highway; cars rush; convoy tankers 6; wait 4; weapon twinMg; cars aim tanker; trigger 3',
});

registerAgentCommand('cars', (args) => (sys ? runCars(sys, args) : 'error: traffic not ready'), CARS_DOC, { feature: 'traffic' });
registerAgentCommand('jam', (args) => (sys ? runJam(sys, args) : 'error: traffic not ready'), JAM_DOC, { feature: 'traffic' });
registerAgentCommand('convoy', (args) => (sys ? runConvoy(sys, args) : 'error: traffic not ready'), CONVOY_DOC, { feature: 'traffic' });
// T6 hook (FR-0033): `pileup finale …` / `pileup crash …` belong to the destruction core (the pile-up's last, biggest blast)
registerAgentCommand('pileup', (args, _raw, ctx) => {
  const sub = (args[0] ?? '').toLowerCase();
  if (sub === 'finale' || sub === 'crash') return ctx.commands.exec(`damage pileup ${args.join(' ')}`);
  return sys ? runPileup(sys, args, ctx) : 'error: traffic not ready';
}, PILEUP_DOC + ' · ' + FINALE_DOC, { feature: 'traffic' });
registerAgentState('traffic', () => {
  if (!sys) return null;
  const s = sys.stats;
  return {
    cars: s.cars, kinematic: s.kinematic, physical: s.physical, wrecks: s.wrecks, crushed: s.crushed, pileup: { size: s.pileup.size }, density: s.density, near: s.near, simMs: s.simMs, draws: s.draws,
    shot: { ...s.shot }, caps: sys.caps,
  };
});
registerBookmarkPart('traffic', () => (TRAFFIC.density !== 'normal' ? `cars ${TRAFFIC.density}` : ''));
