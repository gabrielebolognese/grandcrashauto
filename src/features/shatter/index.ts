/**
 * Z06 · Shatter everything: the feature face of the GPU fragments + ribbons (src/fx/GpuDebris.ts, src/fx/Ribbons.ts,
 * owner T8). The systems live in the fx module (they exist even with ?no=shatter: every blast, D01 and the weapons use
 * them); this folder adds the `shatter` and `fx` commands, Spawn → Explosions → Glass shower, gca.json().features.shatter
 * and the Codex entry. Slot fx.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerSpawnable, type SpawnHandle } from '../../game/registry';
import { playerPose } from '../../game/coreCommands';
import { DEBRIS_KINDS, type DebrisKind, type DebrisOpts, type GpuDebris } from '../../fx/GpuDebris';
import type { Ribbons } from '../../fx/Ribbons';

const NAME = 'shatter';

interface FxInside {
  gpuDebris?: GpuDebris | null;
  ribbons?: Ribbons | null;
  debugStats?(): Record<string, number>;
}
const inside = (ctx: GameContext): FxInside => ctx.fx as unknown as FxInside;

function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

class ShatterFeature implements FeatureSystem {
  readonly name = NAME;
  init(): void {
    /* the systems live in ctx.fx (src/fx/GpuDebris.ts, Ribbons.ts) */
  }
}

registerFeature({ name: NAME, ids: ['Z06'], slot: 'fx', create: () => new ShatterFeature() });

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _o: DebrisOpts = { position: _p, velocity: _v, count: 0, speed: 0, spread: 1, size: 0.1, kind: 'glass' };

/** A glass tower's worth of shards raining from `h` m over p (the glitter storm): 4 sheets blown outward. */
function glassStorm(ctx: GameContext, at: THREE.Vector3, n: number, h: number): number {
  const fx = ctx.fx;
  if (!fx.debris) return 0;
  const g = groundAt(ctx, at.x, at.z);
  let total = 0;
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + Math.random() * 0.6;
    _p.set(at.x + Math.cos(a) * 6, g + h * (0.55 + 0.45 * Math.random()), at.z + Math.sin(a) * 6);
    _v.set(Math.cos(a) * 9, 3, Math.sin(a) * 9);
    _o.kind = 'glass';
    _o.count = Math.ceil(n / 4);
    _o.speed = 7;
    _o.spread = 1;
    _o.size = 0.16;
    _o.radius = 5;
    _o.floorY = g;
    _o.color = undefined;
    _o.heat = 0;
    _o.life = undefined;
    _o.delay = i * 0.06;
    total += fx.debris(_o);
  }
  _o.delay = 0;
  return total;
}

// ── Spawn → Explosions → Glass shower ──
const ONE_SHOT: SpawnHandle = { alive: false, position: null, despawn() {} };
registerSpawnable({
  id: 'shatter.glass',
  name: 'Glass shower (6,000 shards)',
  icon: '💎',
  group: 'Explosions',
  feature: NAME,
  cost: { bodies: 0, draws: 1 },
  footprint: 20,
  spawn(at, ctx) {
    if (!ctx.fx.debris) return null;
    glassStorm(ctx, at.position, 6000, 30);
    return ONE_SHOT;
  },
});

// ── video maker ──
const DOC =
  'shatter [glass|concrete|wood|metal|casing] [N] [here | ahead D] [up H] [speed S] [size M] · a burst of N real GPU fragments ' +
  '(default glass 1500, 20 m ahead, 4 m up) that tumble, bounce twice and settle; glass glints on the ground for 60 s · ' +
  'shatter storm [N] [ahead D] [up H] (a glass tower\'s worth raining down, default 6000 from 30 m) · ' +
  'shatter rearm [here | ahead D] [r R] [speed S] (a blast wave relaunches every settled fragment within R; every real blast does it) · ' +
  'shatter clear · shatter stats';

function num(w: string[], k: string): number | undefined {
  const i = w.indexOf(k);
  const v = i >= 0 ? parseFloat(w[i + 1] ?? '') : NaN;
  return Number.isFinite(v) ? v : undefined;
}

function where(ctx: GameContext, w: string[], def: number): { label: string } {
  const me = playerPose(ctx);
  const d = w.includes('here') ? 0 : Math.max(0, num(w, 'ahead') ?? def);
  _p.copy(me.position).addScaledVector(me.forward, d);
  return { label: d === 0 ? 'right here' : `${Math.round(d)} m ahead` };
}

function command(args: string[], _raw: string, ctx: GameContext): string {
  const fx = ctx.fx;
  const gd = inside(ctx).gpuDebris;
  const w = args.map((a) => a.toLowerCase());
  if (w[0] === 'stats') return JSON.stringify(state(ctx));
  if (!fx.debris || !gd) return 'error: GPU fragments are off (shader failed on this device or fx not ready)';
  if (w[0] === 'clear') {
    gd.clear();
    return 'shatter clear: every fragment gone';
  }
  if (w[0] === 'rearm') {
    const at = where(ctx, w, 15);
    _p.y = groundAt(ctx, _p.x, _p.z);
    const r = Math.max(1, num(w, 'r') ?? num(w, 'radius') ?? 20);
    const s = Math.max(1, num(w, 'speed') ?? 16);
    fx.rearmDebris?.(_p, r, s);
    return `shatter rearm ${at.label}: settled fragments within ${Math.round(r)} m fly again (up to ${Math.round(s)} m/s)`;
  }
  if (w[0] === 'storm') {
    const at = where(ctx, w, 25);
    const n = Math.max(1, Math.round(parseFloat(w[1] ?? '') || 6000));
    const h = Math.max(2, num(w, 'up') ?? 30);
    _v.copy(_p);
    const k = glassStorm(ctx, _v, n, h);
    return `shatter storm ${at.label}: ${k} glass shards raining from ${Math.round(h)} m (cap ${gd.capacity} total fragments on this quality)`;
  }
  const kind = (DEBRIS_KINDS.includes(w[0] as DebrisKind) ? w[0] : 'glass') as DebrisKind;
  const nArg = w.find((x) => /^\d+$/.test(x) && w[w.indexOf(x) - 1] !== 'ahead' && w[w.indexOf(x) - 1] !== 'up' && w[w.indexOf(x) - 1] !== 'speed');
  const n = Math.max(1, nArg ? parseInt(nArg, 10) : kind === 'glass' ? 1500 : 400);
  const at = where(ctx, w, 20);
  const g = groundAt(ctx, _p.x, _p.z);
  _p.y = g + Math.max(0, num(w, 'up') ?? 4);
  _v.set(0, 0, 0);
  _o.kind = kind;
  _o.count = n;
  _o.speed = Math.max(0, num(w, 'speed') ?? (kind === 'casing' ? 6 : 14));
  _o.spread = kind === 'casing' ? 0.4 : 0.85;
  _o.size = Math.max(0.02, num(w, 'size') ?? (kind === 'glass' ? 0.16 : kind === 'casing' ? 0.05 : 0.4));
  _o.radius = 1;
  _o.floorY = g;
  _o.color = undefined;
  _o.heat = kind === 'metal' || kind === 'concrete' ? 0.3 : 0;
  _o.life = undefined;
  _o.delay = 0;
  const k = fx.debris(_o);
  return `shatter ${kind} ${at.label}: ${k} fragments (live ${gd.live}/${gd.capacity}, ${gd.drawn} draw call${gd.drawn === 1 ? '' : 's'})`;
}

function state(ctx: GameContext) {
  const { gpuDebris: gd, ribbons: rb } = inside(ctx);
  return {
    /** Fragment slots in use (ring high-water marks) / quality cap; bursts and re-arms since boot. */
    debris: gd ? gd.live : -1,
    cap: gd ? gd.capacity : 0,
    spawned: gd ? gd.spawned : 0,
    bursts: gd ? gd.bursts : 0,
    rearms: gd ? gd.rearms : 0,
    draws: gd ? gd.drawn : 0,
    /** Ribbon trails in use / cap, opened since boot, refused (all busy). */
    ribbons: rb ? rb.live : -1,
    ribbonCap: rb ? rb.n : 0,
    ribbonsOpened: rb ? rb.opened : 0,
    ribbonsRefused: rb ? rb.refused : 0,
  };
}

registerAgentCommand(NAME, command, DOC, { feature: NAME });
registerAgentState(NAME, (ctx) => state(ctx));

// `fx stats`: pools / debris / ribbon usage (the spec's debug command)
registerAgentCommand(
  'fx',
  (args, _raw, ctx) => {
    if ((args[0] ?? 'stats').toLowerCase() !== 'stats') return 'fx stats · particle pools, GPU fragments and ribbon usage';
    const s = inside(ctx).debugStats?.() ?? {};
    return JSON.stringify({ ...s, ...state(ctx) });
  },
  'fx stats · particle pools (main / glow / decals), fires, emitters, lights, blasts, GPU fragments (live / cap / bursts / re-arms) and ribbon trails',
  { feature: NAME },
);

registerCodex({
  id: 'Z06',
  title: 'Shatter everything',
  pitch: 'Glass, concrete and metal burst into thousands of tumbling fragments.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'Blow anything up: every blast throws real chunks, panels and glass that bounce and settle; glass keeps glinting on the ground for a minute and the next blast nearby throws it all up again. Tab → Spawn → Explosions → Glass shower.',
    pad: 'Blow anything up (GOD → Spawn → Explosions → Glass shower for 6,000 shards at the crosshair).',
    phone: 'Blow anything up (☰ GOD → Spawn → Explosions → Glass shower). No HUD button.',
  },
  actions: ['explode'],
  tryIt: 'teleport city.downtown; wait 2; shatter storm 6000 ahead 30; wait 4; blast small ahead 30; wait 1; slowmo 0.2 3',
});
