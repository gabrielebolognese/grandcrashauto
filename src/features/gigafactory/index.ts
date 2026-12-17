/**
 * T6-N09 · Gigafactory: a 640 m robot car plant on the edge of the start city (smaller ones beside big towns). Drive
 * onto the glowing entry plate and the line rebuilds your car around you in a 40 s cinematic ride (robots tear the
 * panels off, weld, three paint booths, wheels, the swap) and rolls you out onto the roof track as something else
 * (the LINE ORDER or a surprise). Break it (a crash > 60 km/h, a rocket, the control room) and it goes HAYWIRE:
 * robots grab, weld FRANKENCARS (drivable, saved), throw and spray, presses stamp, the conveyor races; the paint
 * booths blow in coloured fireballs, the glass roof lifts off pane by pane, the 60 m glass car silo pours 80 cars.
 */
import * as THREE from 'three';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerPlayable, registerSpawnable, type PlaceDef, type SpawnHandle } from '../../game/registry';
import { fleetPlayable } from '../fleet/playable';
import './config';
import './types';
import { GIGA_DOC } from './agent';
import { GigaSystem } from './GigaSystem';

let sys: GigaSystem | null = null;

registerFeature({
  name: 'gigafactory',
  ids: ['T6-N09'],
  slot: 'postVehicle',
  order: 8,
  create(ctx) {
    sys = new GigaSystem(ctx);
    // phone: BUILD beside the entry plate (PC / pad: F / INTERACT through the carInteract chain, or just drive onto it)
    sys.button = ctx.ui.addButton({
      id: 'giga.build', slot: 'context', label: 'BUILD', icon: '🏭', modes: ['car'], priority: 6, touchOnly: true,
      visible: () => !!sys && sys.plateTarget(),
      onPress: () => sys?.useNow(),
    });
    return sys;
  },
});

registerAgentCommand('giga', (_a, raw) => (sys ? sys.command(raw) : 'error: gigafactory not ready'), GIGA_DOC, { feature: 'gigafactory', aliases: ['gigafactory', 'factory'] });
registerAgentState('gigafactory', () => sys?.stateJson() ?? null);

registerPlace(() => {
  if (!sys) return [];
  const out: PlaceDef[] = [];
  for (const p of sys.list) {
    const L = p.layout;
    const u = L.plate.u - 45, v = L.plate.v;
    out.push({
      id: `gigafactory.${p.size === 'city' ? 'city' : p.id}`, name: p.name, icon: '🏭', category: 'site', feature: 'gigafactory',
      ax: p.ax + u * p.c + v * p.s, az: p.az - u * p.s + v * p.c, arrive: { heading: (Math.atan2(p.c, p.s) * 180) / Math.PI },
      blurb: 'A robot car plant: drive onto the plate and it rebuilds your car; break it and the robots go haywire',
    });
  }
  return out;
});

function siteHandle(id: number): SpawnHandle {
  return {
    get alive() {
      return !!sys && !!sys.byId(id);
    },
    get position() {
      return sys?.byId(id)?.position ?? null;
    },
    despawn: () => sys?.removeSite(id),
  };
}

registerSpawnable({
  id: 'gigafactory.plant', name: 'Gigafactory (town size)', icon: '🏭', group: 'Props', feature: 'gigafactory', footprint: 160, cost: { bodies: 0, draws: 14 },
  spawn: (at) => {
    if (!sys) return null;
    const fx = Math.sin(at.yaw), fz = Math.cos(at.yaw);
    // the line runs away from you; the entry plate faces you
    const id = sys.addSite({ position: at.position.clone().add(new THREE.Vector3(fx * 175, 0, fz * 175)), yaw: at.yaw - Math.PI / 2, size: 'town', seed: (Math.random() * 1e9) >>> 0 });
    return siteHandle(id);
  },
});

registerSpawnable({
  id: 'gigafactory.frankencar', name: 'Frankencar (2–4 bodies welded)', icon: '🧟', group: 'Vehicles', feature: 'gigafactory', footprint: 6, cost: { bodies: 1, draws: 1 },
  spawn: (at, ctx) => {
    if (!sys || !ctx.fleet) return null;
    const id = sys.frankens.random();
    if (!id) return null;
    const h = ctx.fleet.spawn(id, { position: { x: at.position.x, y: at.position.y + 0.4, z: at.position.z }, yaw: at.yaw + Math.PI / 2 }, { ai: 'parked', physics: true, velocity: at.velocity });
    if (!h) return null;
    return {
      get alive() {
        return h.alive;
      },
      get position() {
        return h.alive ? h.position : null;
      },
      despawn: () => h.despawn(),
    };
  },
});

registerPlayable({
  id: 'gigafactory.frankencar', name: 'Frankencar', icon: '🧟', group: 'Cars', mode: 'car', feature: 'gigafactory',
  get: (ctx) => {
    if (!sys) throw new Error('gigafactory not created');
    const id = sys.frankens.pending ?? sys.frankens.latest() ?? sys.frankens.random();
    sys.frankens.pending = null;
    if (!id) throw new Error('no fleet defs');
    return fleetPlayable(ctx, id, 'gigafactory.frankencar');
  },
});

const item = (id: string, label: string, icon: string, command: string, tab: 'world' | 'chaos' = 'world', hold?: number) =>
  registerGodItem({ id, tab, section: 'Gigafactory', label, icon, feature: 'gigafactory', kind: 'button', hold, onPress: () => void sys?.command(command), command: `giga ${command}` });
item('gigafactory.go', 'Go to the gigafactory', '🏭', 'go');
item('gigafactory.build', 'Build me a new car (the line)', '🦾', 'build');
registerGodItem({
  id: 'gigafactory.order', tab: 'world', section: 'Gigafactory', label: 'Line order (garage)', icon: '📋', feature: 'gigafactory', kind: 'button',
  onPress: () => sys?.openOrder(), command: 'giga order <share code>',
});
registerGodItem({
  id: 'gigafactory.haywire', tab: 'world', section: 'Gigafactory', label: 'HAYWIRE', icon: '🚨', feature: 'gigafactory', kind: 'toggle',
  get: () => {
    const p = sys?.builtNear();
    return !!p && !!sys?.isHaywire(p);
  },
  set: (v) => void sys?.haywire(!!v),
  command: 'giga haywire on',
});
item('gigafactory.silo', 'Open the silo (80 cars roll out)', '🗼', 'silo open');
item('gigafactory.restore', 'Restore the plant', '🔧', 'restore');
item('gigafactory.ram', 'Ram the car silo at 200 km/h', '🚗', 'silo ram', 'chaos');
item('gigafactory.booths', 'Blow the paint shop', '🎨', 'booth 1', 'chaos');
item('gigafactory.franken', 'Spawn 3 Frankencars', '🧟', 'franken 3', 'chaos');

registerCodex({
  id: 'T6-N09',
  title: 'Gigafactory',
  pitch: 'A robot car plant. Drive onto the line and it rebuilds your car around you; break it and the robots start welding cars together.',
  category: 'Places',
  feature: 'gigafactory',
  controls: {
    pc: 'Drive onto the glowing entry plate (any speed), or F beside it: the 40 s build ride (any key = fast-forward after 3 s). You roll out on the roof track as something else. Crash into the line > 60 km/h, fire a rocket inside or smash the control room = HAYWIRE. Tab ▸ World ▸ Gigafactory: line order (the garage), haywire, open the silo, restore. Become ▸ Cars ▸ Frankencar.',
    pad: 'Drive onto the plate, or INTERACT beside it. Weapons into the hall / the paint booths / the silo. GOD ▸ World ▸ Gigafactory.',
    phone: 'Drive onto the plate or tap BUILD beside it; tap the screen to fast-forward the ride. ☰ GOD ▸ World ▸ Gigafactory (line order, haywire, silo); Spawn ▸ Vehicles ▸ Frankencar.',
  },
  actions: ['interact'],
  tryIt: 'giga go; wait 3; giga build surprise',
});
