/**
 * R03 · Railways & trains (feature `rails`): long freight / passenger / express trains on rail lines (the Lakeside
 * Loop until R01 streams real lines as `ctx.rails`), 1D dynamics along the line, kinematic bodies that shove whatever
 * is on the rails, a drivable locomotive (player mode 'train'), runaways, obstacles, broken rails and derailments
 * where the cars concertina on breakable couplers and the tank wagons go off. ctx.features.rails (RailSystem).
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import {
  registerAgentCommand,
  registerAgentState,
  registerCodex,
  registerGodItem,
  registerPlace,
  registerPlayable,
  registerSpawnable,
  type PlaceDef,
} from '../../game/registry';
import { lineSpot, TRAIN_DOC } from './agent';
import { RailSystem } from './RailSystem';
import type { ConsistKind } from './types';
import './config';

let sys: RailSystem | null = null;
let live: GameContext | null = null;

registerFeature({
  name: 'rails',
  ids: ['R03'],
  slot: 'postCamera',
  order: -1,
  create: (ctx) => {
    live = ctx;
    sys = new RailSystem(ctx);
    return sys;
  },
});

registerPlayable({
  id: 'rails.loco', name: 'Locomotive', icon: '🚂', group: 'Other', mode: 'train', feature: 'rails',
  get: () => {
    if (!sys) throw new Error('railways not created');
    return sys.driver.playable();
  },
});

const SPAWN: [ConsistKind, string, string, number, number][] = [
  ['freight', 'Freight train (20 cars)', '🚂', 20, 100],
  ['passenger', 'Passenger train', '🚃', 6, 120],
  ['express', 'Express (8 cars)', '🚄', 8, 220],
  ['container', 'Container train', '📦', 16, 95],
  ['tanker', 'Tank train', '🛢️', 14, 90],
];
for (const [kind, name, icon, cars, kmh] of SPAWN) {
  registerSpawnable({
    id: `rails.${kind}`, name, icon, group: 'Trains', feature: 'rails', cost: { bodies: cars + 1, draws: 0 }, footprint: 30,
    spawn: () => {
      const t = sys?.spawnNear(kind, cars, kmh);
      if (!t) return null;
      return {
        get alive() {
          return !!sys && sys.trains.includes(t);
        },
        get position() {
          return sys && sys.trains.includes(t) ? t.loco.pos : null;
        },
        despawn: () => sys?.despawn(t),
      };
    },
  });
}

registerCodex({
  id: 'R03', title: 'Railways & trains', category: 'Vehicles', feature: 'rails',
  pitch: 'Drive a locomotive, block the crossing, break the rail: carriages concertina and roll. Freight trains of 30 boxcars, tank wagons, container flats and hoppers, passenger trains and a streamlined express run the 9 km Lakeside Loop, the dead-straight 13 km Express Line (300 km/h over long viaducts) and the Summit Railway spiralling up the mountain at 4 %. Blow a viaduct pier and the spans swing down with the wagons on them. Too fast into a curve, a truck on the rails or a blown rail and the train leaves the line: the loco digs in, the cars pile up behind it in a zigzag, couplers snap, containers tumble like dice and the tank wagons go off one after another. Cut the brakes (V) and it is a runaway: lever jammed, horn stuck on, sparks from every wheel.',
  controls: {
    pc: 'Tab ▸ Become ▸ Other ▸ Locomotive · W / S lever (below zero = brake) · Space emergency brake · H horn · V runaway · C camera (chase / cab / wheel-side) · F get off when stopped · X blow the loco · R back on the rails · Tab ▸ Spawn ▸ Trains · Tab ▸ Chaos ▸ Trains (Express at 300 km/h, Mountain runaway, Viaduct collapse)',
    pad: 'GOD ▸ Become ▸ Other ▸ Locomotive · left stick up / down = lever · B (BRAKE) or RT = emergency brake · L3 (HORN) · D-pad → (SPECIAL2) runaway · INTERACT get off',
    phone: '☰ ▸ Become ▸ Other ▸ Locomotive · left stick up / down = lever · HORN · RUNAWAY · E-BRAKE · GET OFF (when stopped)',
  },
  actions: ['rails.horn', 'rails.runaway'],
  tryIt: 'train viaduct; wait 12',
});

registerAgentCommand('train', (args) => (sys ? sys.command(args) : 'error: railways not created'), TRAIN_DOC, { feature: 'rails', aliases: ['trains', 'rail'] });

registerAgentState('rails', () => {
  const s = sys;
  if (!s) return null;
  const t = s.focusTrain();
  return {
    lines: s.tracks.length,
    ...s.stats,
    nearest: t ? { kind: t.kind, cars: t.length, kmh: Math.round(t.v * 3.6), derailed: t.derailed, runaway: t.runaway, you: t.player } : null,
  };
});

const god = (cmd: string) => () => {
  if (!live) return;
  live.events.emit('toast', { text: live.commands.exec(cmd).replace(/^error: /, '⚠️ ').slice(0, 150), ms: 2600 });
};
registerGodItem({ id: 'rails.drive', tab: 'chaos', section: 'Trains', label: 'Drive a locomotive', icon: '🚂', feature: 'rails', kind: 'button', onPress: god('become rails.loco'), command: 'become rails.loco' });
registerGodItem({ id: 'rails.block', tab: 'chaos', section: 'Trains', label: 'Freight vs tanker truck', icon: '🛢️', feature: 'rails', kind: 'button', onPress: god('train go; wait 2; train spawn freight cars 24 speed 110; wait 1; train block 600'), command: 'train spawn freight cars 24 speed 110; train block 600' });
registerGodItem({ id: 'rails.runaway', tab: 'chaos', section: 'Trains', label: 'Runaway train', icon: '🔥', feature: 'rails', kind: 'button', onPress: god('train runaway'), command: 'train runaway' });
registerGodItem({ id: 'rails.break', tab: 'chaos', section: 'Trains', label: 'Break the rail ahead of a train', icon: '⚡', feature: 'rails', kind: 'button', onPress: god('train break 300'), command: 'train break 300' });
registerGodItem({ id: 'rails.express300', tab: 'chaos', section: 'Trains', label: 'Express at 300 km/h', icon: '🚄', feature: 'rails', kind: 'button', onPress: god('train express'), command: 'train express' });
registerGodItem({ id: 'rails.mountain', tab: 'chaos', section: 'Trains', label: 'Mountain runaway (watch)', icon: '⛰️', feature: 'rails', kind: 'button', onPress: god('train mountain'), command: 'train mountain' });
registerGodItem({ id: 'rails.mountainRide', tab: 'chaos', section: 'Trains', label: 'Mountain runaway (ride it)', icon: '🎢', feature: 'rails', kind: 'button', onPress: god('train mountain ride'), command: 'train mountain ride' });
registerGodItem({ id: 'rails.viaduct', tab: 'chaos', section: 'Trains', label: 'Viaduct collapse under a train', icon: '🌉', feature: 'rails', kind: 'button', onPress: god('train viaduct'), command: 'train viaduct' });
registerGodItem({ id: 'rails.derail', tab: 'chaos', section: 'Trains', label: 'Derail the nearest train', icon: '💥', feature: 'rails', kind: 'button', onPress: god('train derail'), command: 'train derail' });

const PLACE: Record<string, [string, string, string]> = {
  lakeside: ['rails.lakeside', 'Lakeside Loop (railway)', '9 km rail loop · freight, passenger and express trains'],
  express: ['rails.express', 'Express Line (300 km/h)', '13 km dead-straight high-speed line on long viaducts · the express at 300 km/h'],
  summit: ['rails.summit', 'Summit Railway', 'mountain line spiralling up the Summit at 4 % · gravity runaways'],
};
registerPlace(
  Object.assign(
    (): PlaceDef[] => {
      if (!sys || !sys.tracks.length) return [];
      const out: PlaceDef[] = [];
      for (const T of sys.tracks) {
        const p = PLACE[T.line.id];
        if (!p) continue;
        const g = lineSpot(sys, T);
        out.push({ id: p[0], name: p[1], icon: T.line.id === 'summit' ? '⛰️' : T.line.id === 'express' ? '🚄' : '🚂', category: 'site', feature: 'rails', ax: g.ax, az: g.az, arrive: { heading: g.heading }, blurb: p[2] });
      }
      return out;
    },
    { feature: 'rails' },
  ),
);
