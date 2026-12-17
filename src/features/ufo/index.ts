/**
 * Y04 · UFO MOTHERSHIP (owner T8, feature 'ufo', slot postVehicle). A 420 m disc slides out of the clouds with a chord
 * that rattles the screen and parks 300 m over the city: rim lights crawl, a cyan tractor beam lifts cars, cows and
 * people into the hull, a white-hot laser carves towers in half. Eight rim pods are the weak points (D01): break them
 * and the bay opens on the core; kill the core and it lurches, splits in two and falls on the city, spilling everything
 * it took. Half the pods gone → 6 attack saucers. While it hovers the streetlights below sag and stutter.
 * Spawn → Wild → UFO mothership / over the nearest city · command `ufo` · state `gca.json().features.ufo`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import {
  registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerSpawnable,
  registerTargetProvider, type SpawnHandle,
} from '../../game/registry';
import { registerChaosEvent } from '../chaos/registry';
import { UfoSystem } from './system';

const NAME = 'ufo';

declare module '../../core/events' {
  interface GameEvents {
    /** Y04: the mothership changed state (position = the disc centre, LOCAL, live object). */
    ufo: { state: 'arrive' | 'hover' | 'open' | 'dying' | 'wreck' | 'off'; position: THREE.Vector3 };
    /** Y04: a pod burst (left = pods still up; LOCAL shared temp). */
    'ufo.pod': { left: number; position: THREE.Vector3 };
    /** Y04: something vanished into the hull (LOCAL shared temp). */
    abducted: { kind: 'car' | 'cow' | 'person'; position: THREE.Vector3 };
  }
}

/** Public API (ctx.features.ufo). */
export interface UfoApi {
  /** Run a `ufo …` command (spawn / beam / laser / pods / down / off). */
  command(args: string[]): string;
  /** Spawn over ABSOLUTE x / z. */
  spawn(ax: number, az: number, where: string): string;
  dismiss(): string;
  /** A live mothership (not a wreck). */
  readonly live: boolean;
}

declare module '../../game/features' {
  interface FeatureMap {
    ufo: UfoApi;
  }
}

let sys: UfoSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['Y04'],
  slot: 'postVehicle',
  create: (ctx: GameContext) => {
    const s = new UfoSystem(ctx);
    sys = s;
    const api: UfoApi = {
      command: (a) => s.command(a),
      spawn: (x, z, w) => s.spawn(x, z, w),
      dismiss: () => s.dismiss(),
      get live() {
        return !!s.ship && s.ship.alive;
      },
    };
    ctx.features.ufo = api;
    return s;
  },
});

function handle(): SpawnHandle | null {
  const s = sys;
  const ship = s?.ship;
  if (!s || !ship) return null;
  return {
    get alive() {
      return s.ship === ship && !ship.disposed;
    },
    get position() {
      return s.ship === ship ? ship.group.position : null;
    },
    despawn: () => {
      if (s.ship === ship) s.dismiss();
    },
  };
}

// ── Spawn → Wild: over the chosen point (crosshair / map point / in front = over you) or the nearest city ──
registerSpawnable({
  id: 'ufo.mothership', name: 'UFO mothership (over this point)', icon: '🛸', group: 'Wild', feature: NAME, footprint: 450,
  cost: { bodies: 1, draws: 6 },
  spawn: (at, ctx) => {
    if (!sys) return null;
    const o = ctx.origin.offset;
    const r = sys.spawn(at.position.x + o.x, at.position.z + o.z, at.how === 'map' ? 'the map point' : 'here');
    return r.startsWith('error') ? null : handle();
  },
});
registerSpawnable({
  id: 'ufo.city', name: 'UFO mothership over the nearest city', icon: '🏙️', group: 'Wild', feature: NAME, footprint: 450,
  cost: { bodies: 1, draws: 6 },
  spawn: () => {
    if (!sys) return null;
    const r = sys.command(['over', 'city']);
    return r.startsWith('error') ? null : handle();
  },
});

// ── God menu (Chaos tab): dismiss + the fights' shortcuts ──
registerGodItem({ id: 'ufo.dismiss', tab: 'chaos', section: 'UFO mothership', label: 'Dismiss the UFO', icon: '🛸', feature: NAME, kind: 'button', onPress: () => sys?.dismiss(), command: 'ufo off' });
registerGodItem({ id: 'ufo.pods', tab: 'chaos', section: 'UFO mothership', label: 'Burst its pods', icon: '💥', feature: NAME, kind: 'button', onPress: () => sys?.command(['pods']), command: 'ufo pods' });
registerGodItem({ id: 'ufo.down', tab: 'chaos', section: 'UFO mothership', label: 'Bring it down', icon: '☄️', feature: NAME, kind: 'button', hold: 0.6, onPress: () => sys?.command(['down']), command: 'ufo down' });

registerCodex({
  id: 'Y04',
  title: 'UFO mothership',
  pitch: 'A 420 m saucer steals the city\'s cars. Take it down.',
  category: 'Chaos',
  feature: NAME,
  controls: {
    pc: 'Tab → Spawn → Wild → UFO mothership (over the crosshair / the map point) or "over the nearest city"; fight it with any weapon, a jet, a tank or the hero: 8 glowing rim pods, then the core. Tab → Chaos → UFO → Dismiss',
    pad: 'GOD → Spawn → Wild → UFO, FIRE confirms; then any weapon (pods first, then the core)',
    phone: '☰ GOD → Spawn → Wild → UFO → tap a place; a slim boss bar shows at the top while it lives',
  },
  tryIt: 'teleport downtown; ufo over city; wait 14; ufo beam nearest car; wait 6; ufo laser nearest tower',
});

const DOC =
  'ufo [over city | over me | at <place> | X Z] (a 420 m mothership descends from 3 km in 10 s and hovers 300 m up) · ' +
  'ufo beam <nearest car | me | at <place> | auto | off> (tractor beam: cars, cows, people float up and vanish; you escape with turbo or by leaving the cone) · ' +
  'ufo laser <nearest tower | me | <place>> (1.5 s charge, 2.5 s burn carving a 40 m line: D01 beam damage + 3 medium blasts) · ' +
  'ufo pods (the 8 rim pods burst one by one: the bay opens on the core) · ufo down (the core blows: 18 s fall, splits in two, huge impact, the abductees rain back) · ' +
  'ufo drones (6 attack saucers ram you) · ufo status · ufo off';
registerAgentCommand('ufo', (args) => sys?.command(args) ?? 'error: ufo not ready', DOC, { feature: NAME, aliases: ['mothership'] });

registerAgentState(NAME, () => sys?.state() ?? { state: 'off' });

// `target ufo` / `fly viper target ufo`: the pods / the core
const _v = new THREE.Vector3();
registerTargetProvider((words, ctx) => {
  if (!sys || !words.length) return null;
  const w = words[0];
  if (w !== 'ufo' && w !== 'mothership' && w !== 'saucer' && w !== 'core') return null;
  const p = sys.aim(_v);
  if (!p) return null;
  return { x: p.x + ctx.origin.offset.x, z: p.z + ctx.origin.offset.z, name: 'the mothership' };
}, NAME);

registerAimProvider((ax, az, ctx) => {
  const s = sys?.ship;
  if (!s || !s.alive) return null;
  const lx = ax - ctx.origin.offset.x, lz = az - ctx.origin.offset.z;
  const p = s.aimPoint(_v);
  return (p.x - lx) ** 2 + (p.z - lz) ** 2 < 260 * 260 ? p.y : null;
}, NAME);

// F06 chaos director: an Apocalypse event (T4's ask)
registerChaosEvent({
  id: 'ufo',
  title: 'UFO mothership',
  icon: '🛸',
  feature: NAME,
  weight: 1.5,
  minLevel: 4,
  cooldown: 90,
  place: 'land',
  range: [150, 700],
  needs: (ctx) => !!ctx.features.ufo,
  headline: (w) => `A mothership over the city ${w.label}`,
  run(ctx, w) {
    const s = sys;
    if (!s || (s.ship && s.ship.alive)) return null;
    const off = ctx.origin.offset;
    const r = s.spawn(w.position.x + off.x, w.position.z + off.z, 'the chaos');
    if (r.startsWith('error')) return null;
    const ship = s.ship;
    try {
      ctx.audio.cineSirens?.onChaosEvent(w.position, 4);
    } catch {
      /* sirens optional */
    }
    return {
      duration: 120,
      position: ship ? ship.group.position : null,
      alive: () => !!ship && s.ship === ship && ship.alive,
      cancel: () => {
        if (s.ship === ship) s.dismiss();
      },
    };
  },
});
