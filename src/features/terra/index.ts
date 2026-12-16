/**
 * T3 · Terra — world-core registrations (W01 · Endless world, no coast).
 * The geography itself is pure generation code in src/terrain/gen (geo.ts seas, river.ts rivers); this feature only
 * plugs it into the god menu / video maker: the `sea`, `sea list` and `river` commands, a Teleport provider listing
 * the named seas around the player (shore pose facing the water, arriving 500 m up), the Codex entry and
 * gca.json().features.terra. No per-frame work.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, type PlaceDef } from '../../game/registry';
import { cliffZonesInRect, straitsInRect } from '../../terrain/gen/coastSites';
import { halcyonSea, newSeaInfo, seaAt, seasNear, seaSigned, type SeaPlace } from '../../terrain/gen/geo';
import { riverAt, riverNear } from '../../terrain/gen/river';
import { len2 } from '../../core/math';

const NAME = 'terra';

class TerraSystem implements FeatureSystem {
  readonly name = NAME;
  constructor(readonly ctx: GameContext) {}
  init(): void {}
  update(): void {}
}

registerFeature({ name: NAME, ids: ['W01'], slot: 'postCamera', create: (ctx) => new TerraSystem(ctx) });

// ─────────────────────────────── helpers ───────────────────────────────

const SEA = newSeaInfo();
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

/** Compass word for a direction (dx, dz) in world space (north = −Z). */
function compass(dx: number, dz: number): string {
  const deg = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(deg / 45) % 8];
}

const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

/** Player position, ABSOLUTE. */
function playerAbs(ctx: GameContext): { x: number; z: number; y: number } {
  const p = playerPose(ctx).position;
  const o = ctx.origin.offset;
  return { x: p.x + o.x, z: p.z + o.z, y: p.y };
}

function placeOf(s: SeaPlace): PlaceDef {
  return {
    id: `sea.${s.id}`,
    name: s.name,
    icon: '🌊',
    category: 'site',
    feature: NAME,
    ax: s.shoreX,
    az: s.shoreZ,
    yaw: s.shoreYaw,
    blurb: `~${Math.round(s.size / 1000)} km across · shore facing the water`,
    arrive: { agl: 500 },
  };
}

// ─────────────────────────────── Teleport → Seas ───────────────────────────────

registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  if (!ctx.game || !ctx.origin) return [];
  const p = playerAbs(ctx);
  const out = seasNear(p.x, p.z, 45000, 6).map(placeOf);
  // the home sea is always listed (its far shore, the cliff line across the water)
  if (!out.some((d) => d.id === 'sea.halcyon')) {
    const shore = ctx.terrain?.pois?.find((q) => q.id === 'halcyon-shore');
    const H = halcyonSea();
    if (shore) {
      const o = ctx.origin.offset;
      out.push({ id: 'sea.halcyon', name: H.name, icon: '🌊', category: 'site', feature: NAME, ax: shore.pose.position.x + o.x, az: shore.pose.position.z + o.z, yaw: shore.pose.yaw, blurb: '~28 km across · the far cliffs', arrive: { agl: 500 } });
    }
  }
  return out;
}, { feature: NAME }));

// ─────────────────────────────── video-maker commands ───────────────────────────────

function seaCmd(args: string[], _raw: string, ctx: GameContext): string {
  const p = playerAbs(ctx);
  if (args[0] === 'list') {
    const list = seasNear(p.x, p.z, 60000, 6);
    if (!list.length) return 'no seas within 60 km';
    return [
      'seas near you (teleport sea.<id> → 500 m above its shore, facing the water):',
      ...list.map((s, i) => `${i + 1}. ${s.name} · sea.${s.id} · shore ${km(s.dist)} ${compass(s.shoreX - p.x, s.shoreZ - p.z)} · ~${Math.round(s.size / 1000)} km across`),
    ].join('\n');
  }
  if (args[0] === 'cliffs') {
    const zones = cliffZonesInRect(p.x - 3000, p.z - 3000, p.x + 3000, p.z + 3000);
    if (!zones.length) return 'no crumbling sea cliffs within 3 km (cliff ≥ 0.6 and ≥ 25 m high)';
    zones.sort((a, b) => len2(a.x - p.x, a.z - p.z) - len2(b.x - p.x, b.z - p.z));
    return [`${zones.length} cliff collapse zones within 3 km; nearest:`, ...zones.slice(0, 5).map((z) => `· ${Math.round(z.height)} m cliff ${km(len2(z.x - p.x, z.z - p.z))} ${compass(z.x - p.x, z.z - p.z)} (abs ${Math.round(z.x)} ${Math.round(z.z)})`)].join('\n');
  }
  if (args[0] === 'straits' || args[0] === 'narrows') {
    const st = straitsInRect(p.x - 15000, p.z - 15000, p.x + 15000, p.z + 15000);
    if (!st.length) return 'no narrows within 15 km';
    st.sort((a, b) => len2(a.x - p.x, a.z - p.z) - len2(b.x - p.x, b.z - p.z));
    return [`narrows within 15 km (two stretches of water ≤ 600 m apart):`, ...st.slice(0, 6).map((s) => `· ${s.kind} ${Math.round(s.width)} m wide · ${km(len2(s.x - p.x, s.z - p.z))} ${compass(s.x - p.x, s.z - p.z)} (abs ${Math.round(s.x)} ${Math.round(s.z)})`)].join('\n');
  }
  const S = seaSigned(p.x, p.z, undefined, SEA);
  if (S.c < 0) {
    const here = seaAt(p.x, p.z);
    // nearest shore: up the distance gradient
    const e = 40;
    const gx = seaSigned(p.x + e, p.z).c - seaSigned(p.x - e, p.z).c;
    const gz = seaSigned(p.x, p.z + e).c - seaSigned(p.x, p.z - e).c;
    const depth = Math.max(0, -(ctx.terrain?.heightAt?.(p.x - ctx.origin.offset.x, p.z - ctx.origin.offset.z) ?? 0));
    return `you are on the ${here?.name ?? 'sea'}${here ? ` (sea.${here.id})` : ''} · ${km(-S.c)} offshore, nearest shore ${compass(gx, gz)} · ~${Math.round((here?.size ?? 0) / 1000)} km across · depth ~${Math.round(depth)} m`;
  }
  const list = seasNear(p.x, p.z, 60000, 1);
  const s = list[0];
  if (!s) return 'no sea within 60 km · you are over land';
  return `nearest sea: ${s.name} (sea.${s.id}) · shore ${km(s.dist)} ${compass(s.shoreX - p.x, s.shoreZ - p.z)} · ~${Math.round(s.size / 1000)} km across · you are over land`;
}

function riverCmd(_args: string[], _raw: string, ctx: GameContext): string {
  const p = playerAbs(ctx);
  const here = riverAt(p.x, p.z);
  const r = here.d < here.halfWidth && here.weight > 0.35 ? { x: p.x, z: p.z, dist: 0, info: here } : riverNear(p.x, p.z, 12000);
  if (!r) return 'no river within 12 km';
  const I = r.info;
  const flow = compass(I.flowX, I.flowZ);
  const where = r.dist < 1 ? 'you are on it' : `${km(r.dist)} ${compass(r.x - p.x, r.z - p.z)} (abs ${Math.round(r.x)} ${Math.round(r.z)})`;
  return `nearest river: ${where} · ${Math.round(I.halfWidth * 2)} m wide · water level ${I.level.toFixed(1)} m · flows ${flow}`;
}

const _tc = new THREE.Vector3();
const _to = new THREE.Vector3();

/** `trees [radius]`: the tallest standing tree around you (terrain.treesNear, the lightning target finder). */
function treesCmd(args: string[], _raw: string, ctx: GameContext): string {
  const t = ctx.terrain;
  if (!t?.treesNear) return 'error: terrain not ready';
  const r = Math.max(5, Math.min(600, Number(args[0]) || 150));
  const p = playerPose(ctx).position;
  _tc.copy(p);
  const h = t.treesNear(_tc, r, _to);
  if (h <= 0) return `no standing trees within ${r} m (forests grow outside the city; trees past the draw distance don't count)`;
  const dx = _to.x - _tc.x, dz = _to.z - _tc.z;
  return `tallest tree within ${r} m: ${h.toFixed(1)} m tall · ${km(len2(dx, dz))} ${compass(dx, dz)} · top at y ${Math.round(_to.y + h)} m · a bolt finds it: lightning strike tree`;
}

// ─────────────────────────────── W06 Slice C · scars in the ground ───────────────────────────────

const num = (s: string | undefined, d: number, lo: number, hi: number) => {
  const v = parseFloat(s ?? '');
  return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d;
};

/** Where a command cuts: in front of you on the ground (so you can drive in), straight below when flying. */
function cutPoint(ctx: GameContext, ahead: number): { x: number; z: number; fx: number; fz: number; flying: boolean } {
  const P = playerPose(ctx);
  const o = ctx.origin.offset;
  const g = ctx.terrain?.heightAt?.(P.position.x, P.position.z) ?? P.position.y;
  const flying = P.position.y - g > 30;
  const d = flying ? 0 : ahead;
  return { x: P.position.x + o.x + P.forward.x * d, z: P.position.z + o.z + P.forward.z * d, fx: P.forward.x, fz: P.forward.z, flying };
}

const _cp = new THREE.Vector3();

/** The blow that makes it: a blast + dust (visual only, the D01 damage is the caller's business). */
function cutFx(ctx: GameContext, ax: number, az: number, r: number): void {
  const o = ctx.origin.offset;
  const y = ctx.terrain?.heightAt?.(ax - o.x, az - o.z) ?? 0;
  _cp.set(ax - o.x, y + 2, az - o.z);
  try {
    ctx.fx.explosionEx?.({ position: _cp, radius: Math.min(90, 8 + r * 0.5), kind: 'secondary', nearSurface: 'ground', light: true });
    ctx.fx.dust(_cp, Math.min(4, 1 + r / 30));
    ctx.cameraRig.shake(Math.min(1, 0.3 + r / 150), 0.8);
  } catch {
    /* fx not ready */
  }
}

function craterCmd(args: string[], _raw: string, ctx: GameContext): string {
  // T6 hook (D04): with D04 loaded the verb is D04's (scorched bowl, rim, molten / glass floors, rain ponds; `crater 70 28`
  // keeps its meaning: r depth, just ahead). Terra's plain cut below stays the fallback.
  const d04 = (ctx as unknown as { craters?: { command?(a: string[]): string } }).craters;
  if (d04?.command) return d04.command(args);
  const t = ctx.terrain;
  if (!t?.addModifier) return 'error: terrain not ready';
  const r = num(args[0], 60, 3, 1500);
  const depth = num(args[1], Math.min(25, r * 0.42), 0.5, 600);
  const c = cutPoint(ctx, r * 1.4 + 12);
  t.addModifier({ kind: 'crater', ax: c.x, az: c.z, r, depth, rim: depth * 0.22, source: 'command' });
  cutFx(ctx, c.x, c.z, r);
  return `💥 crater ${Math.round(r * 2)} m wide, ${Math.round(depth)} m deep ${c.flying ? 'below you' : 'just ahead'} (abs ${Math.round(c.x)} ${Math.round(c.z)}) · drive in: the ground and its colliders are cut for real · stays until Restore destruction`;
}

function trenchCmd(args: string[], _raw: string, ctx: GameContext): string {
  const t = ctx.terrain;
  if (!t?.addModifier) return 'error: terrain not ready';
  const len = num(args[0], 400, 10, 6000);
  const r = num(args[1], 22, 2, 400);
  const depth = num(args[2], Math.min(14, r * 0.5), 0.5, 300);
  const c = cutPoint(ctx, r + 12);
  t.addModifier({ kind: 'trench', ax: c.x, az: c.z, dirX: c.fx, dirZ: c.fz, len, r, depth, rim: depth * 0.3, source: 'command' });
  cutFx(ctx, c.x, c.z, r);
  cutFx(ctx, c.x + c.fx * len, c.z + c.fz * len, r);
  return `⛏️ trench ${Math.round(len)} m long, ${Math.round(r * 2)} m wide, ${Math.round(depth)} m deep, running ${compass(c.fx, c.fz)} from ${c.flying ? 'below you' : 'just ahead'}`;
}

function modsCmd(args: string[], _raw: string, ctx: GameContext): string {
  const t = ctx.terrain;
  if (!t?.modifiers) return 'error: terrain not ready';
  if ((args[0] ?? '').toLowerCase() === 'clear') {
    const n = t.modifiers().length;
    t.clearModifiers?.();
    return `the ground heals: ${n} crater(s) / trench(es) removed (tiles and colliders regenerate)`;
  }
  const list = t.modifiers();
  if (!list.length) return 'no scars in the ground (crater [r] [depth], trench [len] [r] [depth]; felled giants cut trenches)';
  const p = playerAbs(ctx);
  const lines = list.slice(-12).reverse().map((m) => `· ${m.kind} r ${Math.round(m.r)} m, ${Math.round(m.depth)} m deep${m.kind === 'trench' ? `, ${km(m.len ?? 0)} long` : ''} · ${km(len2(m.ax - p.x, m.az - p.z))} ${compass(m.ax - p.x, m.az - p.z)} · ${m.source ?? ''}`);
  return [`${list.length} scar(s) in the ground (newest first, max 96):`, ...lines].join('\n');
}

registerAgentCommand('crater', craterCmd, 'crater [r=60] [depth=25] · cuts a real crater (heightfield + colliders) just ahead of you, or below you when flying: drive into it, film D04 scenes. Stays until Restore destruction', { feature: NAME });
registerAgentCommand('trench', trenchCmd, 'trench [len=400] [r=22] [depth=11] · cuts a trench from just ahead of you along your heading (felled giants cut one along their trunk)', { feature: NAME });
registerAgentCommand('mods', modsCmd, 'mods [clear] · the scars cut into the ground (craters, trenches, giant impacts) / heal them all', { feature: NAME, aliases: ['scars'] });

registerAgentCommand('sea', seaCmd, 'sea [list|cliffs|straits] · the water around you: nearest named sea, the 6 nearest (teleport sea.<id>), crumbling cliffs, narrows', { feature: NAME, aliases: ['seas'] });
registerAgentCommand('river', riverCmd, 'river · nearest river: distance, width, water level, flow direction', { feature: NAME, aliases: ['rivers'] });
registerAgentCommand('trees', treesCmd, 'trees [radius=150] · the tallest standing tree around you: height, distance, direction (lightning targets the tallest)', { feature: NAME, aliases: ['tree'] });

registerAgentState(NAME, (ctx) => {
  if (!ctx.origin) return null;
  const p = playerAbs(ctx);
  const S = seaSigned(p.x, p.z, undefined, SEA);
  return { seaDistance: Math.round(S.c), overSea: S.c < 0, sea: S.c < 0 ? seaAt(p.x, p.z)?.id ?? null : null, worldLimit: false, scars: ctx.terrain?.modifiers?.().length ?? 0 };
});

registerCodex({
  id: 'W06',
  title: 'Scars in the ground',
  pitch: 'The ground can be wounded and stays wounded: a felled giant digs a trench as long as its trunk (it lands IN it), and craters and trenches cut by the video-maker commands are real terrain: the heightfield and its colliders change, you can drive down into them. Every scar stays until Restore destruction.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys · fell a giant (bombs, missiles, a jumbo) · Tab → World → Restore destruction heals the ground',
    pad: 'No new buttons · GOD → World → Restore destruction heals the ground',
    phone: 'No new buttons · ☰ GOD → World → Restore destruction heals the ground',
  },
  tryIt: 'crater 70 28; wait 2; trench 300 18 9',
});

// ─────────────────────────────── Codex ───────────────────────────────

registerCodex({
  id: 'W01',
  title: 'The endless world',
  pitch: 'No edge, no limit: seas are giant lakes, land goes on forever. Fly any distance in any direction — far shores, cliffs, rivers and deltas, the same every time for a seed.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys · drive or fly anywhere · Tab → Teleport → Seas',
    pad: 'No new buttons · GOD → Teleport → Seas',
    phone: 'No new buttons · ☰ GOD → Teleport → Seas · MAP shows the seas',
  },
  tryIt: 'day; weather clear; fly jumbo at 0 2000 agl 300 speed 230 heading s',
});
