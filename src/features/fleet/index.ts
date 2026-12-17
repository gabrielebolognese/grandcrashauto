/**
 * V01 · Vehicle generator (feature `fleet`): one parametric recipe → any car, van, bus or truck, rendered as
 * instances in one material, spawned as physics vehicles that dent, lose panels and blow up, drivable through Become,
 * at any scale ×0.5–×4 (giant mode) with a seeded personality per car. ctx.fleet (types.ts = the frozen API).
 */
import * as THREE from 'three';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable, registerSpawnable, type SpawnAt, type SpawnHandle } from '../../game/registry';
import type { GameContext } from '../../game/contracts';
import { FLEET } from './config';
import { becomeGroup, spawnGroup } from './defs';
import { FleetSystem } from './FleetSystem';
import type { FleetVehicle } from './FleetVehicle';
import { fleetCommand } from './agent';
import { fleetPlayable } from './playable';
import type { Playable } from '../../game/registry';
import type { VehicleDef } from './types';

let sys: FleetSystem | null = null;
const playables = new Map<string, Playable>();
const _vel = new THREE.Vector3();

/** SpawnAt.scale (G06 editor: number | per-axis, 0.1–10) → one uniform size (fleet bodies scale uniformly: per-axis
 *  = the geometric mean, so the volume and mass match). */
function uniformOf(s: number | THREE.Vector3): number {
  const v = typeof s === 'number' ? s : Math.cbrt(Math.abs(s.x * s.y * s.z));
  return Number.isFinite(v) && v > 0 ? THREE.MathUtils.clamp(v, 0.1, 10) : 1;
}

function spawnAt(defId: string, at: SpawnAt, wreck = false): SpawnHandle | null {
  if (!sys) return null;
  const sky = at.how === 'sky';
  // G06: the editor's scale replaces the global spawn scale; its rotation the yaw (not for sky drops)
  const ed = at.owner === 'editor' || !!at.frozen;
  const scale = at.scale !== undefined ? uniformOf(at.scale) : FLEET.spawnScale !== 1 ? FLEET.spawnScale : undefined;
  const v = sys.spawn(defId, { position: at.position, yaw: at.yaw }, {
    velocity: at.velocity ? _vel.copy(at.velocity) : undefined, scale, wreck: wreck || undefined,
    rotation: at.rotation && !sky ? at.rotation : undefined, editor: ed || undefined, frozen: at.frozen || undefined,
  }) as FleetVehicle | null;
  if (!v) return null;
  if (sky && !at.frozen) v.body?.setAngvel({ x: (Math.random() - 0.5) * 1.4, y: (Math.random() - 0.5), z: (Math.random() - 0.5) * 1.4 }, true);
  // G06 editor handle: freeze / move / re-size live, exact bounds (instanced: no single root object)
  return {
    get alive() {
      return v.alive;
    },
    get position() {
      return v.alive ? v.position : null;
    },
    despawn: () => sys?.despawnVehicle(v),
    scaled: true,
    rotated: true,
    setFrozen: (on: boolean) => v.editorHold(on),
    setPose: (p: THREE.Vector3, q: THREE.Quaternion) => v.editorPose(p, q),
    setScale: (s: number | THREE.Vector3) => v.editorRescale(uniformOf(s)),
    bounds: (toFrame: THREE.Matrix4, out: THREE.Box3) => {
      if (v.alive) v.editorBounds(toFrame, out);
    },
  };
}

function registerDefContent(d: VehicleDef): void {
  if (d.hidden) return; // V03 moving parts (tipper bed, mixer drum)
  registerSpawnable({
    id: `fleet.${d.id}`, name: d.name, icon: d.icon, group: spawnGroup(d), feature: 'fleet',
    cost: { bodies: 1, draws: 0 }, footprint: Math.max(2.2, d.body.length * 0.55),
    spawn: (at) => spawnAt(d.id, at),
  });
  if (d.cls === 'trailer') return; // V03: trailers have no engine (the trucks.* rigs drive them)
  if (d.cls === 'machine') return; // V04: heavy machines are driven through their own heavy.* playables
  registerPlayable({
    id: `fleet.${d.id}`, name: d.name, icon: d.icon, group: becomeGroup(d), mode: 'car', feature: 'fleet',
    get: (ctx: GameContext) => {
      let p = playables.get(d.id);
      if (!p) {
        p = fleetPlayable(ctx, d.id);
        playables.set(d.id, p);
      }
      return p;
    },
  });
}

registerFeature({
  name: 'fleet',
  ids: ['V01'],
  slot: 'postVehicle',
  create: (ctx) => {
    sys = new FleetSystem(ctx);
    ctx.fleet = sys;
    for (const d of sys.defs) registerDefContent(d);
    sys.onDef = registerDefContent;
    return sys;
  },
});

registerSpawnable({
  id: 'fleet.random', name: 'Random car', icon: '🎲', group: 'Cars', feature: 'fleet', cost: { bodies: 1, draws: 0 }, footprint: 3,
  spawn: (at) => spawnAt('random', at),
});
// V01-wrecks: a silent burnt-out shell (FleetSpawnOpts.wreck): charred, glass out, crumpled, smoking
registerSpawnable({
  id: 'fleet.wreck', name: 'Burnt-out wreck', icon: '🔥', group: 'Cars', feature: 'fleet', cost: { bodies: 1, draws: 0 }, footprint: 3,
  spawn: (at) => spawnAt('random', at, true),
});

registerCodex({
  id: 'V01', title: 'Vehicle generator', category: 'Vehicles', feature: 'fleet',
  pitch: 'Every car, van, bus and truck in the world, built from one recipe — spawn any of them, any size. Each one gets its own personality: roof boxes, surfboards, a mismatched door, stickers, sun-faded paint.',
  controls: {
    pc: 'Tab ▸ Spawn ▸ Cars / Big (spawn scale slider: Tab ▸ World ▸ Vehicles), U repeats · Tab ▸ Become ▸ Cars to drive one (WASD, Space, Shift as always) · V / G vehicle specials when the car has one',
    pad: 'GOD ▸ Spawn / Become · car controls unchanged · D-pad →/← vehicle specials',
    phone: '☰ ▸ Spawn / Become · the car layout is unchanged',
  },
  actions: ['fleet.special', 'fleet.special2'],
  tryIt: 'teleport downtown; fleet rain 20; wait 3; fleet spawn taxi scale 3 ahead 25',
});

registerCodex({
  id: 'V02', title: '28 cars', category: 'Vehicles', feature: 'fleet',
  pitch: 'Microcars to double-deckers, police to ice-cream vans: spawn them, drive them, wreck them. A bubble car, a hypercar, a stretched limo, a kart, a rally car, a monster truck on 1.6 m wheels, a 6×6, a school bus, a fire truck with a water cannon, a tow truck that really tows.',
  controls: {
    pc: 'Tab ▸ Become ▸ Cars / Trucks · Tab ▸ Spawn ▸ Cars / Service / Big · V siren (police, ambulance, fire truck) · G tow hook (tow truck) · J / left mouse water cannon (fire truck)',
    pad: 'GOD ▸ Become / Spawn · SPECIAL2 siren · SPECIAL1 tow hook · FIRE water cannon',
    phone: '☰ ▸ Become / Spawn · SIREN / HOOK buttons in those vehicles · the big FIRE button sprays',
  },
  tryIt: 'teleport downtown; fleet lineup',
});

registerCodex({
  id: 'V01-wrecks', title: 'Burnt-out wrecks', category: 'Vehicles', feature: 'fleet',
  pitch: 'The aftermath, on demand: charred shells with the glass gone, crumpled roofs, hoods blown off, tyres burnt flat, some on their roofs or sides, the freshest still smoking. Real bodies: ram them, or blast them across the street.',
  controls: {
    pc: 'Tab ▸ Chaos ▸ Vehicles ▸ Aftermath · Tab ▸ Spawn ▸ Cars ▸ Burnt-out wreck (U repeats)',
    pad: 'GOD ▸ Chaos ▸ Vehicles ▸ Aftermath · GOD ▸ Spawn ▸ Cars ▸ Burnt-out wreck',
    phone: '☰ ▸ Chaos ▸ Vehicles ▸ Aftermath · ☰ ▸ Spawn ▸ Cars ▸ Burnt-out wreck',
  },
  tryIt: 'teleport downtown; fleet wrecks 10; wait 3; damage blast ahead 40 r 8 power 10',
});

registerAgentCommand('fleet', (args, raw, ctx) => (sys ? fleetCommand(sys, args, raw, ctx) : 'error: fleet not created'),
  'fleet list · fleet spawn <id|random> [xN] [ahead M | behind M | sky | at X Z] [scale 0.5–4] [color #hex] [ai cruise speed V] [wreck [smoulder S]] · fleet rain [N] [id] [wreck] · fleet wrecks [N] [id] [ahead M] (the aftermath: burnt-out wrecks along the road) · fleet drive <id> [scale S] (= become fleet.<id>) · fleet lineup (every vehicle in 3 rows facing the camera) · fleet siren [on|off] · fleet tow (tow truck: hook / unhook) · fleet spray [s] (water cannon at the crosshair) · fleet sprinkle (sprinkle bomb ahead) · fleet explode [all|N] · fleet ai cruise [speed] · fleet goto <place | me | X Z> [speed V] (every spawned vehicle drives there, re-aiming every step, backing up when stuck) · fleet chase [speed V] (they hunt you down and ram you) · fleet stop (brake and hold) · fleet repair · fleet clear · fleet stats · fleet scale S',
  { feature: 'fleet' });

registerAgentState('fleet', () => (sys ? { ...sys.stats, ...sys.extraStats, spawnScale: FLEET.spawnScale, ...(sys.jobs?.stats ?? {}) } : null));

registerGodItem({
  id: 'fleet.scale', tab: 'world', section: 'Vehicles', label: 'Spawn / Become scale (giant mode)', icon: '📏', feature: 'fleet', kind: 'slider',
  min: 0.5, max: 4, step: 0.25, get: () => FLEET.spawnScale, set: (v) => (FLEET.spawnScale = THREE.MathUtils.clamp(Number(v) || 1, 0.5, 4)), command: 'fleet scale 3',
});
registerGodItem({
  id: 'fleet.rain', tab: 'chaos', section: 'Vehicles', label: 'Rain 20 cars', icon: '🌧️', feature: 'fleet', kind: 'button',
  onPress: () => sys?.ctx.commands.exec('fleet rain 20'), command: 'fleet rain 20',
});
registerGodItem({
  id: 'fleet.wrecks', tab: 'chaos', section: 'Vehicles', label: 'Aftermath: 8 burnt-out wrecks', icon: '🔥', feature: 'fleet', kind: 'button',
  onPress: () => sys?.ctx.commands.exec('fleet wrecks 8'), command: 'fleet wrecks 8',
});
registerGodItem({
  id: 'fleet.lineup', tab: 'world', section: 'Vehicles', label: 'Line up every vehicle', icon: '🚘', feature: 'fleet', kind: 'button',
  onPress: () => sys?.ctx.commands.exec('fleet lineup'), command: 'fleet lineup',
});
registerGodItem({
  id: 'fleet.clear', tab: 'world', section: 'Vehicles', label: 'Clear spawned vehicles', icon: '🧹', feature: 'fleet', kind: 'button',
  onPress: () => sys?.clear(), command: 'fleet clear',
});
