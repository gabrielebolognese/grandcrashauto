/**
 * F09 · Huge water impacts (feature 'waterfx', slot postVehicle). The classes, spray curtains, cataclysm column +
 * dome, fish, steam and ring waves live in the fx module (src/fx/water: every `fx.splash` caller gets them); this
 * folder adds the event dispatch (meteors, nukes, planes), the water hammer, plane / loose-body skipping, sinking, the
 * nuke hole, shore spray, the `splash` / `skip` commands, gca.json().features.waterfx and the Codex entry.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import { playerPose } from '../../game/coreCommands';
import { WATER_CLASSES, type WaterClass } from '../../fx/water/types';
import { lakeShore, pickLake, seaShore } from '../water/shore';
import { lakeName } from '../../terrain/gen/water';
import { WaterFxSystem } from './WaterFxSystem';
import '../../terrain/api';

const NAME = 'waterfx';

let sys: WaterFxSystem | null = null;
registerFeature({ name: NAME, ids: ['F09'], slot: 'postVehicle', create: (ctx) => (sys = new WaterFxSystem(ctx)) });

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();

const DEFAULT_AHEAD: Record<WaterClass, number> = { splash: 25, big: 60, huge: 250, cataclysm: 1500 };
const SIZE: Record<WaterClass, number> = { splash: 1.5, big: 5, huge: 18, cataclysm: 90 };

function waterAt(ctx: GameContext, x: number, z: number): number | null {
  try {
    const w = ctx.terrain?.waterAt?.(x, z);
    if (w !== null && w !== undefined) return w;
    if (ctx.world.isDeepWater(x, z)) return 0;
  } catch {
    /* not ready */
  }
  return null;
}

function compass(dx: number, dz: number): string {
  const d = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  return ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'][Math.round(d / 45) % 8];
}

const SPLASH_DOC =
  'splash <small|big|huge|cataclysm> [here | ahead N | in lake | at sea | at <place> | at X Z] [hot] · effects only (set dressing): ' +
  'small = a plume + one ring, big = a 20 m spray arc + 2 ring waves, huge = a 120 m spray curtain + 3 rings + flying fish, ' +
  'cataclysm = a 300–900 m water column, a spray dome, 5 ring waves racing out (6 m) + fish; hot adds a steam column. ' +
  'Default: N m ahead of you where there is water (else the nearest lake). Effects only: nothing is damaged, no events. ' +
  'splash clear = every ring wave on the water ends now.';

function splashCmd(args: string[], _raw: string, ctx: GameContext): string {
  if (!ctx.fx.waterImpact) return 'error: water fx not ready (particle path down)';
  const w = args;
  if (w[0] === 'clear') return `ok: ${sys?.calm() ?? 0} ring wave(s) ended, the water is calm`;
  let cls: WaterClass = 'big';
  const c0 = w[0] === 'small' ? 'splash' : w[0];
  if (c0 && (WATER_CLASSES as readonly string[]).includes(c0)) cls = c0 as WaterClass;
  else if (c0 && !['here', 'ahead', 'in', 'at', 'hot'].includes(c0)) return `error: ${SPLASH_DOC}`;
  const o = ctx.origin.offset;
  const me = playerPose(ctx);
  let where = '';
  let y: number | null = null;
  const iAt = w.indexOf('at');
  const lake = w.includes('lake');
  if (lake || (iAt >= 0 && w[iAt + 1] === 'lake')) {
    const L = pickLake(me.position.x + o.x, me.position.z + o.z, 0);
    if (!L) return 'error: no lake within 30 km';
    _p.set(L.x - o.x, L.level, L.z - o.z);
    y = L.level;
    const d = Math.round(me.position.distanceTo(_p));
    where = `in ${lakeName(L)} (water at ${Math.round(L.level)} m, ${d} m ${compass(_p.x - me.position.x, _p.z - me.position.z)})`;
  } else if (iAt >= 0 && w[iAt + 1] === 'sea') {
    const s = seaShore(me.position.x + o.x, me.position.z + o.z, 0);
    if (!s) return 'error: no sea shore found';
    // 300 m offshore from the nearest shore point
    _p.set(s.x + s.dx * 300 - o.x, 0, s.z + s.dz * 300 - o.z);
    where = `off ${s.name}`;
  } else if (iAt >= 0) {
    const t = ctx.commands.findTarget(w.slice(iAt + 1).filter((x) => x !== 'hot'));
    if (!t) return `error: unknown place "${w.slice(iAt + 1).join(' ')}" (try: places)`;
    _p.set(t.x - o.x, 0, t.z - o.z);
    where = `at ${t.name}`;
  } else if (w.includes('here')) {
    _p.copy(me.position);
    where = 'right here';
  } else {
    const ia = w.indexOf('ahead');
    const n = ia >= 0 ? parseFloat(w[ia + 1] ?? '') : NaN;
    const d = Number.isFinite(n) ? Math.max(0, n) : DEFAULT_AHEAD[cls];
    _p.copy(me.position).addScaledVector(me.forward, d);
    where = `${Math.round(d)} m ahead`;
    if (waterAt(ctx, _p.x, _p.z) === null) {
      const L = pickLake(me.position.x + o.x, me.position.z + o.z, 0);
      if (!L) return `error: no water ${Math.round(d)} m ahead and no lake within 30 km (try: splash ${cls} at sea)`;
      _p.set(L.x - o.x, L.level, L.z - o.z);
      y = L.level;
      where = `in ${lakeName(L)} (no water ahead; water at ${Math.round(L.level)} m)`;
    }
  }
  if (y === null) y = waterAt(ctx, _p.x, _p.z);
  if (y === null) return `error: no water ${where} (try: splash ${cls} in lake / at sea)`;
  _p.y = y;
  const hot = w.includes('hot');
  const got = ctx.fx.waterImpact({ position: _p, velocity: _v.set(me.forward.x * 4, -1, me.forward.z * 4), size: SIZE[cls], cls, hot, waterY: y, events: false, source: 'command' });
  const d = Math.round(ctx.engine.camera.position.distanceTo(_p));
  return `splash ${cls === 'splash' ? 'small' : cls}${hot ? ' (hot: steam)' : ''} ${where}, ${d} m from the camera → ${got ?? 'nothing (fx down)'}`;
}

const SKIP_DOC = 'skip car [speed N=45] · your car 60 m from the nearest lake shore, facing the water at N m/s (it skips, floats, sinks: watch gca.json().features.waterfx.skipping)';

function skipCmd(args: string[], _raw: string, ctx: GameContext): string {
  if (args[0] && args[0] !== 'car') return `error: ${SKIP_DOC}`;
  const si = args.indexOf('speed');
  const sp = si >= 0 ? parseFloat(args[si + 1] ?? '') : NaN;
  const speed = Number.isFinite(sp) ? Math.max(5, Math.min(120, sp)) : 45;
  const o = ctx.origin.offset;
  const me = playerPose(ctx);
  const L = pickLake(me.position.x + o.x, me.position.z + o.z, 0);
  const s = L ? lakeShore(L) : null;
  if (!s) return 'error: no lake shore found within 30 km';
  // 60 m from the waterline along the launch line
  const back = Math.min(s.run, 60);
  const ax = s.x + s.dx * (s.run - back);
  const az = s.z + s.dz * (s.run - back);
  const car = ctx.game.mode !== 'car' || (ctx.control?.active?.id ?? 'car') !== 'car' ? 'become car; ' : '';
  const r = ctx.commands.run(`${car}teleport at ${Math.round(ax)} ${Math.round(az)} heading ${Math.round(s.heading)} speed ${speed}; gas 3`);
  sys?.clear();
  return `car ${Math.round(back)} m from ${s.name} (water at ${Math.round(s.level)} m), facing ${compass(s.dx, s.dz)} at ${speed} m/s, gas held 3 s · ${r.split('\n').filter(Boolean).pop() ?? ''}`;
}

registerAgentCommand('splash', splashCmd, SPLASH_DOC, { feature: NAME });
registerAgentCommand('skip', skipCmd, SKIP_DOC, { feature: NAME });
registerAgentState(NAME, () => sys?.status() ?? null);

registerCodex({
  id: 'F09',
  title: 'Water impacts',
  pitch: 'Seas fight back: spray walls, ring waves, cars that skip like stones.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'Automatic: crash anything into water. Fast and flat (under 12°, over 80 km/h) and it skips; a jumbo throws a 120 m spray curtain; a giant meteor or a nuke on the sea raises a 900 m column, a spray dome and ring waves that roll to the shore.',
    pad: 'Automatic: crash anything into water.',
    phone: 'Automatic: crash anything into water. No buttons.',
  },
  tryIt: 'sunset; weather clear; skip car speed 45; turbo 4; wait 6; splash huge in lake',
});
