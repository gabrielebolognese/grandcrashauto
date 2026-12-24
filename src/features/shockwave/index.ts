/**
 * F02 · Shockwaves: the feature face of the wall of air (owner T8). The system (ShockwaveSystem) is
 * `ctx.features.shockwave`; F01 `fx.blast` calls it for every medium+ blast, legacy car / plane explosions through the
 * fx kit, citydamage collapses (small). This file adds Spawn → Explosions "Shockwave only" (a pure air blast at the
 * crosshair, no fireball), the `shockwave` command, gca.json().features.shockwave and the Codex entry. Slot fx.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerSpawnable, registry, type SpawnHandle } from '../../game/registry';
import { playerPose } from '../../game/coreCommands';
import { SHOCK, SHOCK_TIERS, type ShockTierName } from './config';
import { ShockwaveSystem } from './ShockwaveSystem';
import './types';
import { len2 } from '../../npc/nogc';

const NAME = 'shockwave';
let sys: ShockwaveSystem | null = null;

registerFeature({ name: NAME, ids: ['F02'], slot: 'fx', create: (ctx) => (sys = new ShockwaveSystem(ctx)) });

function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

/** Centre height of a pure wave above the ground (a low air burst: the ring meets the ground at once). */
function lift(tier: ShockTierName): number {
  return tier === 'small' ? 0.8 : tier === 'medium' ? 1.5 : tier === 'huge' ? 6 : 25;
}

// ── Spawn → Explosions: "Shockwave only" (U repeats the last one at the crosshair) ──
const ONE_SHOT: SpawnHandle = { alive: false, position: null, despawn() {} };
const SPAWNS: { id: string; tier: ShockTierName; name: string; icon: string; foot: number }[] = [
  { id: 'shockwave.huge', tier: 'huge', name: 'Shockwave only (pure air blast)', icon: '🌀', foot: 120 },
  { id: 'shockwave.medium', tier: 'medium', name: 'Shockwave only, small (car park)', icon: '💨', foot: 30 },
  { id: 'shockwave.nuke', tier: 'nuke', name: 'Shockwave only, city-sized', icon: '🌪️', foot: 700 },
];
for (const sp of SPAWNS) {
  registerSpawnable({
    id: sp.id,
    name: sp.name,
    icon: sp.icon,
    group: 'Explosions',
    feature: NAME,
    cost: { bodies: 0, draws: 2 },
    footprint: sp.foot,
    spawn(at, ctx) {
      const api = ctx.features.shockwave;
      if (!api) return null;
      const p = at.position.clone();
      if (at.how !== 'sky') p.y = Math.max(p.y, groundAt(ctx, p.x, p.z)) + lift(sp.tier);
      return api.spawn({ position: p, tier: sp.tier, source: 'spawn', pure: true }) ? ONE_SHOT : null;
    },
  });
}

// ── video maker ──
const DOC =
  'shockwave <small|medium|huge|nuke> [here | ahead N | at <place> | at X Z] [air H] [x S] · a pure air blast (no fireball): ' +
  'a bright ring races out over the ground with a dust wall behind it, an air shell (+ a condensation ring for huge / nuke), ' +
  'parked cars slide and tip over in order of distance (their alarms start), people fall in a spreading circle, trees bow ' +
  '(huge / nuke fell them), streetlights blink off, the camera punches when the front passes it · ' +
  'shockwave ring <reach m> [speed <m/s>] [dv <m/s>] [where] · a custom ring · shockwave clear · shockwave stats';

const DEFAULT_AHEAD: Record<ShockTierName, number> = { small: 15, medium: 40, huge: 300, nuke: 1500 };
const _p = new THREE.Vector3();

function command(args: string[], _raw: string, ctx: GameContext): string {
  const api = ctx.features.shockwave;
  if (!api || !sys) return 'error: shockwave feature is off';
  const w = args;
  if (!w.length) return DOC;
  if (w[0] === 'clear') {
    api.clear();
    (ctx.fx as unknown as { waterFx?: { clear(): void } | null }).waterFx?.clear(); // FR-0026: the ring waves on the water too
    return 'shockwave: every wave ended (ring waves on water too)';
  }
  if (w[0] === 'stats' || w[0] === 'state') return JSON.stringify(sys.state());
  const ring = w[0] === 'ring';
  const num = (k: string): number | undefined => {
    const i = w.indexOf(k);
    const v = i >= 0 ? parseFloat(w[i + 1] ?? '') : NaN;
    return Number.isFinite(v) ? v : undefined;
  };
  let tier: ShockTierName = SHOCK_TIERS.includes(w[0] as ShockTierName) ? (w[0] as ShockTierName) : 'huge';
  let reach: number | undefined;
  if (ring) {
    const r = parseFloat(w[1] ?? '');
    if (!Number.isFinite(r) || r <= 1) return 'error: shockwave ring <reach m> [speed <m/s>] [dv <m/s>] [here | ahead N | at <place> | at X Z]';
    reach = Math.min(20000, r);
    tier = reach < 60 ? 'small' : reach < 300 ? 'medium' : reach < 2000 ? 'huge' : 'nuke';
  }
  const me = playerPose(ctx);
  const o = ctx.origin.offset;
  let where = '';
  const iAt = w.indexOf('at');
  if (w.includes('here')) {
    _p.copy(me.position);
    where = 'right here';
  } else if (iAt >= 0) {
    const ax = parseFloat(w[iAt + 1] ?? '');
    const az = parseFloat(w[iAt + 2] ?? '');
    if (Number.isFinite(ax) && Number.isFinite(az)) {
      _p.set(ax - o.x, 0, az - o.z);
      where = `at ${Math.round(ax)} ${Math.round(az)}`;
    } else {
      const q = (w[iAt + 1] ?? '').toLowerCase();
      const place = registry.places(ctx).find((pl) => pl.id === q || pl.id.endsWith('.' + q) || pl.name.toLowerCase().includes(q));
      const poi = place ? null : ctx.nav?.pois.find((pp) => pp.id === q || pp.name.toLowerCase().includes(q));
      if (place) _p.set(place.ax - o.x, 0, place.az - o.z);
      else if (poi) _p.set(poi.pose.position.x, 0, poi.pose.position.z);
      else return `error: unknown place "${q}" (try: places)`;
      where = `at ${place?.name ?? poi?.name ?? q}`;
    }
  } else {
    const d = Math.max(0, num('ahead') ?? (reach !== undefined ? Math.min(reach * 0.5, 2000) : DEFAULT_AHEAD[tier]));
    _p.copy(me.position).addScaledVector(me.forward, d);
    where = `${Math.round(d)} m ahead`;
  }
  const g = groundAt(ctx, _p.x, _p.z);
  const air = num('air');
  _p.y = g + (air !== undefined ? Math.max(0, air) : lift(tier));
  const id = api.spawn({
    position: _p, tier, reach, speed: num('speed'), dv: num('dv'), strength: num('x'), source: 'agent', pure: true,
  });
  if (!id) return 'error: shockwave refused (bad position)';
  const tc = SHOCK.tiers[tier];
  const R = reach ?? tc.reach;
  const sp = num('speed') ?? tc.speed;
  const cd = ctx.engine.camera.position.distanceTo(_p);
  const arrive = api.arrivalAt(_p, len2(ctx.engine.camera.position.x - _p.x, ctx.engine.camera.position.z - _p.z));
  return `shockwave ${ring ? `ring ${Math.round(R)} m` : tier} ${where}${air !== undefined ? ` ${Math.round(air)} m up` : ''}: reach ${Math.round(R)} m at ${Math.round(sp)} m/s, ` +
    `${Math.round(cd)} m from the camera${cd < R && arrive !== null ? `, the front reaches it in ${arrive.toFixed(1)} s` : ' (outside the reach)'} · ` +
    'film it wide or high: director shot wide';
}

registerAgentCommand(NAME, command, DOC, { feature: NAME });
registerAgentState(NAME, () => sys?.state() ?? null);

registerCodex({
  id: 'F02',
  title: 'Shockwaves',
  pitch: 'The air hits harder than the fire.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'Comes with every big blast (medium and up: your car exploding, rockets, airliners, nukes). Tab → Spawn → Explosions → Shockwave only places a pure air blast at the crosshair; U repeats it.',
    pad: 'GOD → Spawn → Explosions → Shockwave only, FIRE places it at the crosshair.',
    phone: '☰ GOD → Spawn → Explosions → Shockwave only, then tap the screen. No HUD button.',
  },
  actions: ['explode'],
  tryIt: 'sunset; weather clear; teleport downtown; wait 3; shockwave huge ahead 300; director shot wide for 6; wait 7; shockwave medium ahead 50',
});
