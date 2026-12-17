/**
 * T6-N01 · Scrapyard: canyons of crushed-car towers that topple like dominoes, a crusher that cubes your car (the
 * cube car still drives and turbos; R = your car back), a shredder that eats buses, jams over 30 t and explodes, a
 * tyre mountain that burns for minutes, chain-reacting fuel drums. The start city's huge yard stands east of the city,
 * every S05 town gets one. Slot postVehicle (after the fleet / damage cores).
 */
import * as THREE from 'three';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerPlayable, registerSpawnable, type PlaceDef, type SpawnHandle } from '../../game/registry';
import { carPlayable } from '../../game/control/carPlayable';
import { cubeBuild } from '../../vehicle/CubeBuild';
import './config';
import './types';
import { YARD_DOC } from './agent';
import { YardSystem } from './YardSystem';

let sys: YardSystem | null = null;

registerFeature({
  name: 'scrapyard',
  ids: ['T6-N01'],
  slot: 'postVehicle',
  order: 7,
  create(ctx) {
    sys = new YardSystem(ctx);
    // the phone's context button at a control box (CRUSH / SHRED); car mode also takes F / pad INTERACT
    const btn = ctx.ui.addButton({
      id: 'scrapyard.use', slot: 'context', label: 'CRUSH', icon: '🗜️', modes: ['car', 'foot'], priority: 6, touchOnly: true,
      visible: () => !!sys && sys.useTarget() !== null,
      onPress: () => sys?.useNow(),
    });
    sys.button = btn;
    return sys;
  },
});

registerAgentCommand('yard', (_a, raw) => (sys ? sys.command(raw) : 'error: scrapyard not ready'), YARD_DOC, { feature: 'scrapyard', aliases: ['scrapyard', 'scrapyards'] });
registerAgentState('scrapyard', () => sys?.stateJson() ?? null);

const _g = new THREE.Vector3();
registerPlace((ctx) => {
  if (!sys) return [];
  const out: PlaceDef[] = [];
  for (const s of sys.list) {
    if (!s.full) continue;
    const u = -s.W / 2 - 30;
    void _g;
    out.push({
      id: `scrapyard.${s.size === 'city' ? 'city' : s.id}`, name: s.name, icon: '🏭', category: 'site', feature: 'scrapyard',
      ax: s.ax + u * s.c, az: s.az - u * s.s, arrive: { heading: (Math.atan2(s.c, s.s) * 180) / Math.PI },
      blurb: 'Car towers to topple, a crusher that cubes your car, a shredder that eats buses',
    });
  }
  void ctx;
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
  id: 'scrapyard.tower', name: 'Car tower', icon: '🗼', group: 'Props', feature: 'scrapyard', footprint: 4, cost: { bodies: 10, draws: 0 },
  spawn: (at) => {
    if (!sys) return null;
    const id = sys.addSite({ position: at.position.clone(), yaw: at.yaw + Math.PI / 2, size: 'tower', seed: (Math.random() * 1e9) >>> 0, name: 'Car tower' });
    return siteHandle(id);
  },
});
registerSpawnable({
  id: 'scrapyard.yard', name: 'Scrapyard (crusher + shredder)', icon: '🏭', group: 'Props', feature: 'scrapyard', footprint: 75, cost: { bodies: 0, draws: 6 },
  spawn: (at) => {
    if (!sys) return null;
    // the aisle starts at the crosshair and runs away from you
    const yaw = at.yaw - Math.PI / 2;
    const fx = Math.sin(at.yaw), fz = Math.cos(at.yaw);
    const id = sys.addSite({ position: at.position.clone().add(_g.set(fx * 62, 0, fz * 62)), yaw, size: 'town', seed: (Math.random() * 1e9) >>> 0 });
    return siteHandle(id);
  },
});

registerPlayable({
  id: 'car.cube', name: 'Cube car', icon: '🧊', group: 'Cars', mode: 'car', feature: 'scrapyard',
  get: (ctx) => {
    const base = carPlayable(ctx);
    const cube = () => {
      const b = ctx.vehicle.build;
      if (!b || b.body === 'cube' || !ctx.vehicle.active) return;
      const s = ctx.vehicle.state;
      ctx.vehicle.spawn(cubeBuild(b), { position: { x: s.position.x, y: s.position.y - 0.5, z: s.position.z }, yaw: Math.atan2(s.forward.x, s.forward.z) });
    };
    return {
      id: 'car.cube',
      mode: 'car',
      enter(h) {
        base.enter(h);
        cube();
      },
      exit: () => base.exit(),
      place(h) {
        base.place(h);
        cube();
      },
      handoff: (out) => base.handoff(out),
      get focus() {
        return base.focus;
      },
      get crashed() {
        return base.crashed;
      },
    };
  },
});

registerPlayable({
  id: 'scrapyard.crane', name: 'Yard magnet crane', icon: '🧲', group: 'Machines', mode: 'yardcrane', feature: 'scrapyard',
  get: () => {
    if (!sys) throw new Error('scrapyard not created');
    return sys.crane.playable();
  },
});

registerGodItem({
  id: 'scrapyard.topple', tab: 'world', section: 'Destruction', label: 'Topple every stack in sight', icon: '🏭', feature: 'scrapyard', kind: 'button',
  onPress: () => {
    if (!sys) return;
    sys.command('topple all');
  },
  command: 'yard topple all',
});
registerGodItem({
  id: 'scrapyard.jam', tab: 'chaos', section: 'Vehicles', label: 'Jam the shredder (bus + truck)', icon: '⚙️', feature: 'scrapyard', kind: 'button',
  onPress: () => sys?.command('shred jam'), command: 'yard shred jam',
});
registerGodItem({
  id: 'scrapyard.crush', tab: 'chaos', section: 'Vehicles', label: 'Crush my car into a cube', icon: '🧊', feature: 'scrapyard', kind: 'button',
  onPress: () => sys?.command('crush'), command: 'yard crush',
});

registerCodex({
  id: 'T6-N01',
  title: 'Scrapyard',
  pitch: 'Towers of crushed cars, a crusher that cubes yours, a shredder that eats buses.',
  category: 'Places',
  feature: 'scrapyard',
  controls: {
    pc: 'Drive into the stacks (faster than 15 km/h topples them). Park on the crusher bed (or F at its yellow box) → 3 strokes → the CUBE car; R = your car back. F at the shredder box toggles it; drive up the ramp into the hopper. X near the drums / the tyre mountain. F at the crane foot = the magnet crane: A/D slew, W/S trolley, V/T (or Space/Ctrl) winch, M magnet, Shift supermagnet, F out. Tab ▸ Teleport ▸ Sites.',
    pad: 'Drive into the stacks. INTERACT at a control box (crusher / shredder) or the crane foot. Crane: left stick slew / trolley, SPECIAL1 magnet, SPECIAL2 / SPECIAL3 winch, BOOST supermagnet, right stick camera. GOD ▸ Teleport ▸ Sites.',
    phone: 'The CRUSH / SHRED button appears beside a control box. Crane (Become ▸ Machines ▸ Yard magnet crane): stick slew / trolley, MAGNET, UP / DOWN, drag = camera. ☰ GOD ▸ Teleport ▸ Sites.',
  },
  actions: ['interact', 'scrapyard.magnet', 'scrapyard.winchDown', 'scrapyard.winchUp'],
  tryIt: 'yard go city; wait 2; gas 8; turbo 2',
});
