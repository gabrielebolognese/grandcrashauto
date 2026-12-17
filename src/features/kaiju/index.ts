/**
 * Y05 · KAIJU "BRINEHORN" (owner T8, feature 'kaiju', slot postVehicle). A 150 m sea titan: barnacle-crusted, coral
 * plates down its back, a crown of curved horns, teal light pulsing through fissures in its flanks. The water boils, it
 * rises and wades toward the city; every footfall is a slow earthquake (F02 ring, D01 impact, D04 footprint, cars bounce,
 * windows burst). It roars, sweeps houses away with its tail, stomps, grabs cars (and your jet) and throws them, and
 * breathes a teal beam that cuts towers in half. 25 000 HP, a ×3 chest core, two breakable horns, enraged at 50 %; at 0
 * it staggers and falls onto the tallest tower near its heading. Spawn → Wild → Kaiju · command `kaiju` · state
 * `gca.json().features.kaiju`. See docs/part4/Y05.md.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import {
  registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerSpawnable,
  registerTargetProvider, type SpawnHandle,
} from '../../game/registry';
import { registerChaosEvent } from '../chaos/registry';
import { KaijuSystem } from './system';
import type { Kaiju } from './Kaiju';

const NAME = 'kaiju';

declare module '../../core/events' {
  interface GameEvents {
    /** Y05: the kaiju changed state ('rise' | 'walk' | 'action:<name>' | 'enraged' | 'stagger' | 'fall' | 'down' | 'off'); position LOCAL (live). */
    kaiju: { state: string; position: THREE.Vector3 };
    /** Y05: a footfall (LOCAL, own copy), strength 0..1, in water. F11 thuds, Y13 counts. */
    kaijuStep: { position: THREE.Vector3; strength: number; water: boolean };
    /** Y05: Brinehorn hit the ground for good (LOCAL, own copy) · what it fell onto. Y13 "priceless". */
    'kaiju.down': { position: THREE.Vector3; onto: string };
  }
}

/** Public API (ctx.features.kaiju). */
export interface KaijuApi {
  /** Run a `kaiju …` command. */
  command(args: string[]): string;
  dismiss(): string;
  /** A kaiju standing (not falling / down). */
  readonly live: boolean;
  /** LOCAL chest core of a standing kaiju (into out) or null. */
  aim(out: THREE.Vector3): THREE.Vector3 | null;
  /** T8-N01 (Atlas wrestling): the creature itself (grappled / stagger / carry / relocate seams), null = none. */
  creature?(): Kaiju | null;
  /** T8-N01: run `kaiju …` and return the creature it made (Spawn ▸ Kaiju vs Atlas). */
  spawnAt?(ax: number, az: number): Kaiju | null;
}

declare module '../../game/features' {
  interface FeatureMap {
    kaiju: KaijuApi;
  }
}

let sys: KaijuSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['Y05'],
  slot: 'postVehicle',
  create: (ctx: GameContext) => {
    const s = new KaijuSystem(ctx);
    sys = s;
    ctx.features.kaiju = {
      command: (a) => s.command(a),
      dismiss: () => s.dismiss(),
      get live() {
        return !!s.k && s.k.alive;
      },
      aim: (out) => s.aim(out),
      creature: () => (s.k && !s.k.disposed ? s.k : null),
      spawnAt: (ax, az) => {
        const r = s.command(['at', `${Math.round(ax)}`, `${Math.round(az)}`, 'to', 'me']);
        return r.startsWith('error') ? null : s.k;
      },
    };
    return s;
  },
});

function handle(): SpawnHandle | null {
  const s = sys;
  const k = s?.k;
  if (!s || !k) return null;
  return {
    get alive() {
      return s.k === k && !k.disposed;
    },
    get position() {
      return s.k === k ? k.center : null;
    },
    despawn: () => {
      if (s.k === k) s.dismiss();
    },
  };
}

// ── Spawn → Wild ──
registerSpawnable({
  id: 'kaiju.sea', name: 'Kaiju: from the nearest sea toward the city', icon: '🦖', group: 'Wild', feature: NAME, footprint: 200,
  cost: { bodies: 16, draws: 3 },
  spawn: () => {
    if (!sys) return null;
    const r = sys.command(['from', 'sea', 'to', 'city']);
    return r.startsWith('error') ? null : handle();
  },
});
registerSpawnable({
  id: 'kaiju.here', name: 'Kaiju: rise here (comes for you)', icon: '🌊', group: 'Wild', feature: NAME, footprint: 200,
  cost: { bodies: 16, draws: 3 },
  spawn: (at, ctx) => {
    if (!sys) return null;
    const o = ctx.origin.offset;
    const ax = at.position.x + o.x, az = at.position.z + o.z;
    const r = at.how === 'front' ? sys.command(['here', 'to', 'me']) : sys.command(['at', `${Math.round(ax)}`, `${Math.round(az)}`, 'to', 'me']);
    return r.startsWith('error') ? null : handle();
  },
});

// ── God menu (Chaos tab) ──
registerGodItem({ id: 'kaiju.roar', tab: 'chaos', section: 'Kaiju', label: 'Roar', icon: '🦖', feature: NAME, kind: 'button', onPress: () => sys?.command(['roar']), command: 'kaiju roar' });
registerGodItem({ id: 'kaiju.breath', tab: 'chaos', section: 'Kaiju', label: 'Tide Breath at the tallest tower', icon: '💠', feature: NAME, kind: 'button', onPress: () => sys?.command(['breath', 'nearest', 'tower']), command: 'kaiju breath nearest tower' });
registerGodItem({ id: 'kaiju.grab', tab: 'chaos', section: 'Kaiju', label: 'Grab me', icon: '✊', feature: NAME, kind: 'button', onPress: () => sys?.command(['grab', 'me']), command: 'kaiju grab me' });
registerGodItem({ id: 'kaiju.down', tab: 'chaos', section: 'Kaiju', label: 'Bring it down', icon: '☄️', feature: NAME, kind: 'button', hold: 0.6, onPress: () => sys?.command(['down']), command: 'kaiju down' });
registerGodItem({ id: 'kaiju.dismiss', tab: 'chaos', section: 'Kaiju', label: 'Dismiss the kaiju', icon: '🧹', feature: NAME, kind: 'button', onPress: () => sys?.dismiss(), command: 'kaiju off' });

registerCodex({
  id: 'Y05',
  title: 'Kaiju',
  pitch: 'Brinehorn wades out of the sea and stomps the city. Stop it, or film it.',
  category: 'Chaos',
  feature: NAME,
  controls: {
    pc: 'Tab → Spawn → Wild → Kaiju ("from the nearest sea" or "rise here"); fight it with any weapon, a jet, a tank or the hero: the glowing chest core takes ×3, the horns break. Tab → Chaos → Kaiju → Dismiss',
    pad: 'GOD → Spawn → Wild → Kaiju, FIRE confirms; then any weapon (aim for the chest core)',
    phone: '☰ GOD → Spawn → Wild → Kaiju → tap; a slim boss bar shows at the top while it lives',
  },
  tryIt: 'sunset; teleport beach; kaiju from sea to me; wait 20; kaiju breath nearest tower',
});

const DOC =
  'kaiju [from n|e|s|w|sea|lake|here] [to me|city|<place>] (Brinehorn, a 150 m sea titan, rises from the nearest deep water (≥ 40 m) within 3 km of the target in 10 s and walks to it at ~6 m/s; no water = out of the ground) · ' +
  'kaiju at <place> (rise there) · kaiju walk to <where> · kaiju roar (crowds flee 800 m, windows crack 150 m) · kaiju stomp (double stomp, huge shockwave) · kaiju tail (120° sweep, 110 m) · ' +
  'kaiju breath <nearest tower | me | place> (3 s charge, 4 s teal beam up to 700 m) · kaiju grab <nearest car | me> (held 2 s, thrown at 60 m/s; your jet: caught and thrown, you bail out) · ' +
  'kaiju hurt <percent> · kaiju down (4 s stagger, 8 s fall onto the tallest tower near its heading) · kaiju status · kaiju off';
registerAgentCommand('kaiju', (args) => sys?.command(args) ?? 'error: kaiju not ready', DOC, { feature: NAME, aliases: ['brinehorn'] });

registerAgentState(NAME, () => sys?.state() ?? { state: 'off' });

// `target kaiju` / `fly viper target kaiju`: the chest core
const _v = new THREE.Vector3();
registerTargetProvider((words, ctx) => {
  if (!sys || !words.length) return null;
  const w = words[0];
  if (w !== 'kaiju' && w !== 'brinehorn' && w !== 'monster') return null;
  const p = sys.aim(_v);
  if (!p) return null;
  return { x: p.x + ctx.origin.offset.x, z: p.z + ctx.origin.offset.z, name: 'Brinehorn' };
}, NAME);

registerAimProvider((ax, az, ctx) => {
  if (!sys) return null;
  const p = sys.aim(_v);
  if (!p) return null;
  const lx = ax - ctx.origin.offset.x, lz = az - ctx.origin.offset.z;
  return (p.x - lx) ** 2 + (p.z - lz) ** 2 < 120 * 120 ? p.y : null;
}, NAME);

// F06 chaos director: an Apocalypse event (T4's ask): it rises from the nearest deep water and comes for you
registerChaosEvent({
  id: 'kaiju',
  title: 'Kaiju',
  icon: '🦖',
  feature: NAME,
  weight: 1.5,
  minLevel: 4,
  cooldown: 90,
  place: 'water',
  range: [400, 1500],
  needs: (ctx) => !!ctx.features.kaiju,
  headline: () => 'A sea titan is wading ashore',
  run(ctx, w, o) {
    const s = sys;
    if (!s || (s.k && s.k.alive)) return null;
    const off = ctx.origin.offset;
    const lx = w.position.x, lz = w.position.z;
    const r = s.command(['at', `${Math.round(lx + off.x)}`, `${Math.round(lz + off.z)}`, 'to', 'me']);
    if (r.startsWith('error')) return null;
    const k = s.k;
    return {
      duration: 150 * Math.max(0.6, o.power),
      position: k ? k.center : null,
      alive: () => !!k && s.k === k && k.alive,
      cancel: () => {
        if (s.k === k) s.dismiss();
      },
    };
  },
});
