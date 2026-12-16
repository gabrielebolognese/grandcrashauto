/**
 * X02 · Car missiles (T7): any car is a missile truck. Three X01 launchers (Homing, Salvo, Bunker Buster) fired from
 * a roof rack that unfolds when one is picked; lock box, rear launch (B + fire), salvo carpets, the bunker buster's
 * mark / climb / dive / penetration + MISSILE CAM, a cook-off when the car blows up with the rack raised.
 * Slot postCamera after X01 (order 6): X01 is created first, the defs register in our constructor, and the rack /
 * mark read this frame's aim. See docs/part4/X02.md and CarMissiles.ts.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { CarMissiles } from './CarMissiles';
import { CM } from './config';

const NAME = 'carmissiles';

declare module '../../game/features' {
  interface FeatureMap {
    carmissiles: CarMissiles;
  }
}

let sys: CarMissiles | null = null;
registerFeature({
  name: NAME,
  ids: ['X02'],
  slot: 'postCamera',
  order: 6,
  create: (ctx: GameContext) => {
    sys = new CarMissiles(ctx);
    ctx.features.carmissiles = sys;
    return sys;
  },
});

registerAgentCommand(
  'carmissiles',
  (args) => {
    if (!sys) return 'error: car missiles not ready';
    const k = args[0] ?? 'info';
    if (k === 'setup' || k === 'try') return sys.setup();
    if (k === 'rear' || k === 'rearlaunch') return sys.rearLaunch();
    return JSON.stringify(sys.info());
  },
  'carmissiles setup — the Codex demo: your car at 90 km/h on the road, Homing up, three tanker rigs ahead (run "car; teleport highway; wait 3" first for the highway) · carmissiles info — rack, ammo, mark, the last salvo / bunker buster / rear launch (logs) · weapons: weapon carHoming | carSalvo | bunkerBuster, then aim / trigger (alt = lock or mark, tap = fire)',
  { feature: NAME, aliases: ['cm', 'missiletruck'] },
);

registerAgentCommand(
  'rearlaunch',
  () => (sys ? sys.rearLaunch() : 'error: car missiles not ready'),
  'rearlaunch — Homing: locks the nearest car / truck / anything within 1.5 km behind your car (40° rear cone) and fires one missile backward: it leaves the rack forward, loops 25 m over the car and dives onto it (in game: hold B and fire)',
  { feature: NAME },
);

registerAgentCommand(
  'bustercam',
  (args) => {
    const a = (args[0] ?? '').toLowerCase();
    if (a === 'on' || a === 'off') CM.buster.cam = a === 'on';
    else if (!a) CM.buster.cam = !CM.buster.cam;
    else return 'error: bustercam on|off';
    return `bunker-buster MISSILE CAM ${CM.buster.cam ? 'on' : 'off'}`;
  },
  'bustercam on|off — the automatic 1.5 s MISSILE CAM ride on the bunker buster\'s dive (C skips it in game)',
  { feature: NAME },
);

registerAgentState(NAME, () => sys?.info() ?? null);

registerCodex({
  id: 'X02',
  title: 'Car missiles',
  pitch: 'Lock, fire, drive on: homing missiles, an 8-rocket salvo and a bunker buster on any car.',
  category: 'Weapons',
  feature: NAME,
  controls: {
    pc: 'Pick Homing, Salvo or Bunker Buster with the mouse wheel / [ ] / hold Z: a 4-tube rack unfolds from the roof · Homing: hold I / right mouse on a target until the box goes solid red (1.5 km, planes and ships 4 km), J / left mouse fires (unlocked = straight, then it seeks) · hold B (look back) + J = rear launch: it loops over you onto what is behind · Salvo: J ripples 8 rockets onto the crosshair (or the road ahead) · Bunker Buster: hold I = red mark on a roof / the ground, J = launch (C skips the missile cam)',
    pad: 'WHEEL picks · ALT hold = lock / mark · FIRE launches · look-back + FIRE = rear launch',
    phone: 'WEAPON chip picks · ALT (hold) = LOCK / MARK · FIRE launches · tap the dashed box on a car to lock it at once',
  },
  actions: ['weapon.fire', 'weapon.alt', 'weapon.wheel', 'weapon.next'],
  tryIt: 'car; teleport highway; wait 3; carmissiles setup; gas 8; wait 1.5; aim nearest truck; trigger alt 1; wait 1.1; trigger tap',
});

registerGodItem({
  id: 'carmissiles.try', tab: 'weapons', section: 'Car missiles', label: 'Missile truck: tankers ahead', icon: '🚀', feature: NAME, kind: 'button',
  onPress: () => {
    sys?.setup();
  },
  command: 'carmissiles setup',
});
registerGodItem({
  id: 'carmissiles.rear', tab: 'weapons', section: 'Car missiles', label: 'Rear launch at what follows you', icon: '↩️', feature: NAME, kind: 'button',
  onPress: () => {
    sys?.rearLaunch();
  },
  command: 'rearlaunch',
});
registerGodItem({
  id: 'carmissiles.cam', tab: 'weapons', section: 'Car missiles', label: 'Bunker buster MISSILE CAM', icon: '🎥', feature: NAME, kind: 'toggle',
  get: () => CM.buster.cam,
  set: (v) => (CM.buster.cam = !!v),
  command: 'bustercam off',
});
registerGodItem({
  id: 'carmissiles.cookoff', tab: 'weapons', section: 'Car missiles', label: 'Rack cooks off when the car blows up', icon: '🎇', feature: NAME, kind: 'toggle',
  get: () => CM.cookOff,
  set: (v) => (CM.cookOff = !!v),
});
