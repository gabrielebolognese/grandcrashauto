/**
 * Y01 · THE SKYSHOT CANNON (feature 'carcannon', slot postVehicle; `ctx.features.carcannon`). A 40 m brass-and-steel
 * car cannon on a turntable: drive up its ramp into the breech (or F / LOAD), pick a target on the map up to 15 km away,
 * FIRE → 3-2-1 → BOOM, and you are the cannonball (CANNON CAM: chase, slow-mo apex side shot, ground cam at the
 * target). Ammo: me / random car / bus / cow / fuel tanker; hold FIRE = car rain (6 cars on a 60 m circle).
 * Two fixed cannons (city park, airport) + spawnable ones (Spawn ▸ Machines). Files: Cannon (model + colliders),
 * Ballistics (pure), Shot (the flights: trajectory keeper + impacts), CannonCam, CarCannon (state machine + input), Hud.
 */
import type * as THREE from 'three';
import type { FeatureSystem } from '../../game/features';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerSpawnable } from '../../game/registry';
import type { GameContext } from '../../game/contracts';
import { CarCannon } from './CarCannon';
import type { Ammo } from './Shot';
import { CC } from './config';
import { flightTime } from './Ballistics';

const NAME = 'carcannon';

declare module '../../game/features' {
  interface FeatureMap {
    carcannon: CarCannon;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** Y01: you're in a cannon (breech shut). */
    'carcannon.loaded': { cannon: string };
    /** Y01: the barrel is on target. */
    'carcannon.aimed': { cannon: string };
    /** Y01: BOOM (one per shot; a salvo fires 6). */
    'carcannon.fired': { cannon: string; ammo: string; speed: number; flightS: number; salvo: boolean };
    /** Y01: a projectile came down (LOCAL point; how = contact | ground | end; miss = m from its target). */
    'carcannon.impact': { position: THREE.Vector3; ammo: string; how: string; miss: number; radius: number };
  }
}

let sys: CarCannon | null = null;
let live: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['Y01'],
  slot: 'postVehicle',
  create: (ctx) => {
    live = ctx;
    sys = new CarCannon(ctx);
    return sys;
  },
});

// CANNON CAM composes after everything drove the camera (the director feature does it too; this keeps it alive with ?no=director)
class CamLate implements FeatureSystem {
  readonly name = 'carcannon-cam';
  constructor(private ctx: GameContext) {}
  init(): void {}
  update(): void {
    if (sys?.cam.active) this.ctx.cameraRig.lateUpdate?.();
  }
}
registerFeature({ name: 'carcannon-cam', ids: [], slot: 'postCamera', create: (ctx) => new CamLate(ctx) });

// ───────────────────────────── places + spawn ─────────────────────────────
registerPlace((ctx) => (ctx.features.carcannon ? ctx.features.carcannon.places() : []));

registerSpawnable({
  id: 'carcannon.skyshot', name: 'Skyshot Cannon (car cannon)', icon: '💥', group: 'Machines', feature: NAME,
  cost: { bodies: 0, draws: 5 }, footprint: 30,
  spawn: (at, ctx) => {
    const s = sys;
    if (!s) return null;
    const r = s.spawnAt(at.position, at.yaw);
    if (typeof r === 'string') {
      ctx.events.emit('toast', { text: `💥 ${r}` });
      return null;
    }
    const c = r;
    return {
      get alive() {
        return s.cannons.includes(c);
      },
      get position() {
        return s.cannons.includes(c) ? c.group.position : null;
      },
      despawn: () => s.removeCannon(c),
    };
  },
});

// ───────────────────────────── commands ─────────────────────────────
const AMMO_WORDS: Record<string, Ammo> = { me: 'me', myself: 'me', car: 'car', cars: 'car', random: 'car', bus: 'bus', cow: 'cow', tanker: 'tanker', fuel: 'tanker' };
const KEYS = new Set(['ammo', 'flat', 'high', 'salvo', 'rain', 'absurd', ...Object.keys(AMMO_WORDS)]);

function ensureLoaded(s: CarCannon, ctx: GameContext, which = 'nearest'): string {
  if (s.op) return '';
  const c = s.byName(which);
  if (!c) return 'error: no cannon (the city has not been built yet)';
  if (ctx.game.mode !== 'car' && ctx.game.mode !== 'foot') return 'error: drive a car (or walk) first: `become car`';
  const a = c.abs({ x: 0, z: 0 });
  void ctx.streaming?.prepare(a.x, a.z, { radius: 300, prefetch: true });
  if (!s.load(c, 'command')) return `error: can't load ${c.name} now`;
  return '';
}

registerAgentCommand(
  'cannon',
  (args, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: carcannon feature off';
    const a0 = args[0] ?? 'info';
    if (a0 === 'info' || a0 === 'log' || a0 === 'status') return JSON.stringify(s.info());
    if (a0 === 'park' || a0 === 'airport' || a0 === 'nearest') {
      if (s.op && !s.op.meFired) s.unload('command');
      const e = ensureLoaded(s, ctx, a0);
      return e || `💥 loaded in ${s.op?.c.name} (ammo: me). Next: cannon fire at <place | x z>`;
    }
    if (a0 === 'off' || a0 === 'exit' || a0 === 'unload') {
      if (!s.op) return 'not loaded';
      s.unload('interact');
      return 'out of the cannon';
    }
    if (a0 === 'ammo') {
      const e = ensureLoaded(s, ctx);
      if (e) return e;
      const am = AMMO_WORDS[args[1] ?? ''];
      if (!am) return 'error: cannon ammo me|car|bus|cow|tanker';
      if (!s.ammoAvailable(am)) return `error: no ${am} available (feature off)`;
      s.setAmmo(am);
      return `ammo: ${am}`;
    }
    if (a0 === 'arc') {
      const e = ensureLoaded(s, ctx);
      if (e) return e;
      s.setArc(args[1] !== 'flat');
      return `arc: ${args[1] === 'flat' ? 'flat' : 'high'}`;
    }
    if (a0 === 'fire' || a0 === 'target' || a0 === 'aim') {
      const e = ensureLoaded(s, ctx);
      if (e) return e;
      const op = s.op!;
      if (op.meFired) return 'error: you are already flying';
      const rest = args.slice(1);
      if (rest[0] === 'at') rest.shift();
      const words: string[] = [];
      let i = 0;
      for (; i < rest.length && !KEYS.has(rest[i]); i++) words.push(rest[i]);
      let salvo = false;
      for (; i < rest.length; i++) {
        const w = rest[i];
        if (w === 'ammo') continue;
        if (AMMO_WORDS[w]) {
          if (s.ammoAvailable(AMMO_WORDS[w])) s.setAmmo(AMMO_WORDS[w]);
        } else if (w === 'flat') s.setArc(false);
        else if (w === 'high') s.setArc(true);
        else if (w === 'salvo' || w === 'rain') salvo = true;
        else if (w === 'absurd') op.absurd = true;
      }
      let note = '';
      if (words.length) {
        const t = ctx.commands.findTarget(words);
        if (!t) return `error: no place "${words.join(' ')}" (try: concert, downtown, airport, x z, or \`places\`)`;
        note = s.setTarget(t.x, t.z, t.name);
        if (note.startsWith('no ')) return `error: ${note}`;
      } else if (!op.hasTarget) return 'error: cannon fire at <place | x z> [ammo me|car|bus|cow|tanker] [flat|high] [salvo] [absurd]';
      if (a0 === 'fire') s.autoFire(salvo);
      const g = Math.abs(ctx.physics.world.gravity.y) || 14;
      const v = Math.sqrt(op.plan.vh ** 2 + op.plan.vy ** 2);
      const deg = (op.plan.theta * 180) / Math.PI;
      return `${a0 === 'fire' ? '💥 firing' : '🎯 aimed'} ${op.ammo === 'me' && salvo ? 'car rain' : op.ammo} at ${op.name}${note} · ${op.absurd ? 'absurd' : op.high ? 'high' : 'flat'} ${deg.toFixed(0)}° · ${Math.round(v)} m/s · flight ≈ ${Math.round(op.plan.T)} s (2·v·sinθ/g ≈ ${Math.round(flightTime(v, deg, g))} s) + aim ${Math.round(Math.max(CC.highDeg / CC.pitchRate, 2))} s + 3-2-1`;
    }
    return 'cannon [park|airport|nearest] · cannon fire at <place | x z> [ammo me|car|bus|cow|tanker] [flat|high] [salvo] [absurd] · cannon target <place> · cannon ammo <x> · cannon arc flat|high · cannon off · cannon info';
  },
  'cannon [park|airport|nearest] · cannon fire at <place | x z> [ammo me|car|bus|cow|tanker] [flat|high] [salvo] [absurd] · cannon target|ammo|arc|off|info — Y01 Skyshot Cannon',
  { feature: NAME, aliases: ['skyshot', 'carcannon'] },
);

registerAgentCommand(
  'cannoncam',
  (args) => {
    if (!sys) return 'error: carcannon feature off';
    const on = args[0] ? args[0] !== 'off' : !sys.camOn;
    sys.setCam(on);
    return `CANNON CAM ${on ? 'on' : 'off'}`;
  },
  'cannoncam on|off — Y01: the cannon flight camera (chase, apex slow-mo, ground cam)',
  { feature: NAME },
);

registerAgentState(NAME, () => sys?.info() ?? null);

// ───────────────────────────── Codex + god menu ─────────────────────────────
registerCodex({
  id: 'Y01',
  title: 'Car cannon',
  pitch: 'Drive into a giant cannon, pick any place on the map, and become the cannonball.',
  category: 'Machines',
  feature: NAME,
  controls: {
    pc: 'Drive up the ramp into the breech (or F near a cannon) · click a target on the map (Esc = aim by hand: A/D swing, W/S range) · J / left mouse = fire (hold through the 3-2-1 = CAR RAIN) · I / right mouse = flat / high arc · [ ] = ammo (me, random car, bus, cow, fuel tanker) · F = get out · CANNON CAM chip',
    pad: 'INTERACT = load · map cursor with the left stick, FIRE = pick · FIRE = fire (hold = car rain) · ALT = arc · WHEEL = ammo',
    phone: 'LOAD CANNON (or F) · tap the target on the map · FIRE (hold = car rain) · WEAPON chip = ammo · ALT = flat / high arc · 🎯 chip = re-pick',
  },
  actions: ['weapon.fire', 'weapon.alt', 'weapon.next', 'weapon.prev'],
  tryIt: 'become car; cannon park; cannon target concert',
});

const god = (id: string, label: string, icon: string, cmd: string) =>
  registerGodItem({ id: `carcannon.${id}`, tab: 'chaos', section: 'Skyshot Cannon', label, icon, feature: NAME, kind: 'button', onPress: () => live?.commands.run(cmd), command: cmd });
god('park', 'Into the park cannon', '💥', 'cannon park');
god('concert', 'Fire me at the concert', '🎸', 'cannon park; cannon fire at concert high');
god('rain', 'Car rain on downtown', '🌧️', 'cannon park; cannon fire at downtown salvo');
god('tanker', 'Tanker into the airport', '⛽', 'cannon park; cannon fire at airport ammo tanker');
god('absurd', 'Absurd shot (30 km up)', '🚀', 'cannon nearest; cannon fire at airport absurd');
registerGodItem({
  id: 'carcannon.cam', tab: 'chaos', section: 'Skyshot Cannon', label: 'CANNON CAM', icon: '🎥', feature: NAME, kind: 'toggle',
  get: () => sys?.camOn ?? true,
  set: (v) => sys?.setCam(!!v),
  command: 'cannoncam on|off',
});
