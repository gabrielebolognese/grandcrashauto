/**
 * F01 · Cinematic explosion kit: the feature face of `ctx.fx.blast` (src/fx/blast, owner T8). The kit itself lives
 * in the fx module (it exists even with ?no=blast, because D01 and X01 call it); this folder adds Spawn → Explosions,
 * the `blast` command, gca.json().features.blast and the Codex entry. Slot fx.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerSpawnable, registry, type SpawnHandle } from '../../game/registry';
import { playerPose } from '../../game/coreCommands';
import type { BlastKit } from '../../fx/blast/Blast';
import { BLAST } from '../../fx/blast/config';
import { BLAST_STYLES, BLAST_TIERS, type BlastStyle, type BlastTier } from '../../fx/blast/types';

const NAME = 'blast';

function kitOf(ctx: GameContext): BlastKit | null {
  return (ctx.fx as unknown as { blastKit?: BlastKit | null }).blastKit ?? null;
}

function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

/** Height of a ground blast's centre above the ground (big ones sit low: a dome, half of it in the dirt). */
function lift(tier: BlastTier): number {
  return tier === 'small' ? 0.8 : tier === 'medium' ? 1.2 : tier === 'huge' ? 4 : 12;
}

class BlastFeature implements FeatureSystem {
  readonly name = NAME;
  init(): void {
    /* the kit lives in ctx.fx (src/fx/blast): nothing to build here */
  }
}

registerFeature({ name: NAME, ids: ['F01'], slot: 'fx', create: () => new BlastFeature() });

// ── Spawn → Explosions (U repeats the last one at the crosshair) ──
const ONE_SHOT: SpawnHandle = { alive: false, position: null, despawn() {} };
const SPAWNS: { id: string; tier: BlastTier; name: string; icon: string; foot: number; style?: BlastStyle }[] = [
  { id: 'blast.small', tier: 'small', name: 'Small blast (barrel)', icon: '💥', foot: 4 },
  { id: 'blast.medium', tier: 'medium', name: 'Medium blast (car, missile)', icon: '🔥', foot: 14 },
  { id: 'blast.huge', tier: 'huge', name: 'Huge blast (airliner, fuel depot)', icon: '🌋', foot: 70 },
  { id: 'blast.nuke', tier: 'nuke', name: 'Nuke', icon: '☢️', foot: 700 },
  { id: 'blast.neon', tier: 'medium', name: 'Neon blast', icon: '🌈', foot: 14, style: 'neon' },
  { id: 'blast.crystal', tier: 'medium', name: 'Crystal blast (glitter shards)', icon: '💎', foot: 14, style: 'crystal' },
  { id: 'blast.voxel', tier: 'medium', name: 'Voxel blast (block chips)', icon: '🧊', foot: 14, style: 'voxel' },
  { id: 'blast.candy', tier: 'medium', name: 'Candy blast (sprinkles)', icon: '🍬', foot: 14, style: 'candy' },
  { id: 'blast.storm', tier: 'medium', name: 'Storm blast (crawling sparks)', icon: '⚡', foot: 14, style: 'storm' },
];
for (const sp of SPAWNS) {
  registerSpawnable({
    id: sp.id,
    name: sp.name,
    icon: sp.icon,
    group: 'Explosions',
    feature: NAME,
    cost: { bodies: 0, draws: 0 },
    footprint: sp.foot,
    spawn(at, ctx) {
      if (!ctx.fx.blast) return null;
      const p = at.position.clone();
      if (at.how !== 'sky') p.y = Math.max(p.y, groundAt(ctx, p.x, p.z)) + lift(sp.tier);
      ctx.fx.blast({ position: p, tier: sp.tier, style: sp.style, source: 'spawn' });
      return ONE_SHOT;
    },
  });
}

// ── video maker: blast <tier> [here | ahead N | at <place> | at X Z] [air H] [r R] [fireball F] [style S] [visual] ──
const DOC =
  'blast <small|medium|huge|nuke> [here | ahead N | at <place> | at X Z] [air H] [r R] [fireball F] [style S] [visual] · a cinematic ' +
  'explosion (flash, shader fireball, heat haze, shock dome, base surge, hot debris, crater fires, smoke column; nukes white the screen out); ' +
  'far away the boom, the camera shake and the lens punch arrive d/343 s late, and a huge one within 250 m bursts your car\'s glass · ' +
  'blast style neon|candy|voxel|ash|crystal|storm|default|auto (session look) · blast douse [here | ahead N] [r R] (water on the fires: ' +
  'crater fires, burning patches, pending cook-offs go out in steam) · blast stats';

const DEFAULT_AHEAD: Record<BlastTier, number> = { small: 25, medium: 60, huge: 400, nuke: 3000 };
const _p = new THREE.Vector3();

function command(args: string[], _raw: string, ctx: GameContext): string {
  const kit = kitOf(ctx);
  if (!kit || !ctx.fx.blast) return 'error: the blast kit is not ready';
  const w = args;
  if (!w.length) return DOC;
  if (w[0] === 'style') {
    const s = w[1] as BlastStyle | 'auto' | undefined;
    if (s === 'auto') {
      kit.forcedStyle = null;
      return 'blast style auto (each biome picks its own look; default elsewhere)';
    }
    if (!s || !BLAST_STYLES.includes(s)) return `error: blast style ${BLAST_STYLES.join('|')}|auto`;
    kit.forcedStyle = s === 'default' ? null : s;
    return `blast style ${s} (every blast from now on)`;
  }
  if (w[0] === 'stats') return JSON.stringify(state(ctx));
  if (w[0] === 'douse' || w[0] === 'extinguish') {
    // the firefighters' water (fx.extinguish): crater fires, burning patches, attached fires, pending cook-offs
    const i = w.indexOf('ahead');
    const ahead = i >= 0 ? parseFloat(w[i + 1] ?? '') : NaN;
    const ri = Math.max(w.indexOf('r'), w.indexOf('radius'));
    const rr = ri >= 0 ? parseFloat(w[ri + 1] ?? '') : NaN;
    const me = playerPose(ctx);
    const d = w.includes('here') ? 0 : Number.isFinite(ahead) ? Math.max(0, ahead) : 40;
    _p.copy(me.position).addScaledVector(me.forward, d);
    const r = Number.isFinite(rr) ? Math.max(1, rr) : 40;
    const n = ctx.fx.extinguish?.(_p, r) ?? 0;
    return `douse ${Math.round(d)} m ahead, r ${Math.round(r)} m: ${n} fire${n === 1 ? '' : 's'} out (steam + hiss)`;
  }
  const tier = (BLAST_TIERS.includes(w[0] as BlastTier) ? w[0] : 'medium') as BlastTier;
  const num = (k: string): number | undefined => {
    const i = w.indexOf(k);
    const v = i >= 0 ? parseFloat(w[i + 1] ?? '') : NaN;
    return Number.isFinite(v) ? v : undefined;
  };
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
    const d = Math.max(0, num('ahead') ?? DEFAULT_AHEAD[tier]);
    _p.copy(me.position).addScaledVector(me.forward, d);
    where = `${Math.round(d)} m ahead`;
  }
  const g = groundAt(ctx, _p.x, _p.z);
  const air = num('air');
  _p.y = air !== undefined ? g + Math.max(0, air) : g + lift(tier);
  const sIdx = w.indexOf('style');
  const style = sIdx >= 0 && BLAST_STYLES.includes(w[sIdx + 1] as BlastStyle) ? (w[sIdx + 1] as BlastStyle) : undefined;
  const visual = w.includes('visual') || w.includes('nodamage');
  // T7 hook (FR-0025): "here" while you fly = on the plane itself (a blast in the air is 100 m behind a second later)
  if (visual && w.includes('here') && air === undefined && tier !== 'nuke') {
    const onPlane = ctx.features.planehit?.fromBlast(tier);
    if (onPlane) return onPlane;
  }
  const h = ctx.fx.blast({
    position: _p, tier, radius: num('r') ?? num('radius'), fireball: num('fireball'), style,
    damage: !visual, legacy: !visual, source: 'agent',
  });
  if (!h.id) return 'error: blast refused (bad position)';
  const d = ctx.engine.camera.position.distanceTo(_p);
  const late = d < BLAST.instantShake ? 'now' : `in ${(d / BLAST.speedOfSound).toFixed(1)} s`;
  return `blast ${tier} ${where}${air !== undefined ? ` ${Math.round(air)} m up` : ''}: reach ${Math.round(h.radius)} m, fireball ${Math.round(h.fireball)} m, ` +
    `style ${h.style}${visual ? ', visual only' : `, ${h.reached} destructibles hit`} · ${Math.round(d)} m from the camera, boom + shake arrive ${late}`;
}

function state(ctx: GameContext) {
  const kit = kitOf(ctx);
  if (!kit) return null;
  const L = kit.last;
  return {
    live: kit.live,
    fireballs: kit.fireballsLive,
    total: kit.total,
    pendingShakes: kit.pendingShakes,
    queued: kit.queued,
    style: kit.forcedStyle ?? 'auto',
    /** Seconds since the last blast / the last shake that landed (real time; -1 = never). */
    sinceBlast: L.t < 0 ? -1 : +(kit.clock - L.t).toFixed(2),
    sinceShake: kit.lastShakeAt < 0 ? -1 : +(kit.clock - kit.lastShakeAt).toFixed(2),
    /** Seconds until the next queued shake lands (-1 = none travelling); how late the last one landed after its blast. */
    nextShakeIn: +kit.nextShakeIn.toFixed(2),
    lastShakeLate: +kit.lastShakeLate.toFixed(2),
    /** Heat sources alive / drawn this frame (0 on Low), the lens punch (chromatic split) and the white-out now. */
    haze: kit.haze.live,
    hazeDrawn: kit.haze.drawn,
    punch: +kit.haze.chroma.toFixed(2),
    whiteout: +kit.whiteout.amount.toFixed(2),
    last: L.t < 0 ? null : { tier: L.tier, x: Math.round(L.x), z: Math.round(L.z), t: +L.t.toFixed(2), radius: Math.round(L.radius), fireball: Math.round(L.fireball), style: L.style, source: L.source },
  };
}

// No 'boom' alias (T1, HEALTH-30): 'boom' is a built-in agent word (= explode, Agent.ts BUILTIN_COMMANDS) and
// built-ins win without { override }, so it never reached blast; registry.ts now reports such shadowed names at boot.
registerAgentCommand(NAME, command, DOC, { feature: NAME });
registerAgentState(NAME, (ctx) => state(ctx));

registerCodex({
  id: 'F01',
  title: 'Explosions',
  pitch: 'Four sizes of boom, from barrel to nuke, and the far ones hit you late.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'Automatic for every blast (X on your vehicle, weapons, crashes, chain reactions). Tab → Spawn → Explosions places small / medium / huge / nuke (or a neon, crystal, voxel, candy or storm one) at the crosshair; U repeats it.',
    pad: 'GOD → Spawn → Explosions → pick a size, FIRE places it at the crosshair.',
    phone: '☰ GOD → Spawn → Explosions → tap a size, then tap the screen (default: the crosshair, 80 m ahead). No HUD button.',
  },
  actions: ['explode'],
  tryIt: 'sunset; weather clear; car; teleport highway; wait 2; blast huge ahead 700; wait 8; blast medium ahead 120',
});
