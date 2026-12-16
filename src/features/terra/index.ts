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
    zones.sort((a, b) => Math.hypot(a.x - p.x, a.z - p.z) - Math.hypot(b.x - p.x, b.z - p.z));
    return [`${zones.length} cliff collapse zones within 3 km; nearest:`, ...zones.slice(0, 5).map((z) => `· ${Math.round(z.height)} m cliff ${km(Math.hypot(z.x - p.x, z.z - p.z))} ${compass(z.x - p.x, z.z - p.z)} (abs ${Math.round(z.x)} ${Math.round(z.z)})`)].join('\n');
  }
  if (args[0] === 'straits' || args[0] === 'narrows') {
    const st = straitsInRect(p.x - 15000, p.z - 15000, p.x + 15000, p.z + 15000);
    if (!st.length) return 'no narrows within 15 km';
    st.sort((a, b) => Math.hypot(a.x - p.x, a.z - p.z) - Math.hypot(b.x - p.x, b.z - p.z));
    return [`narrows within 15 km (two stretches of water ≤ 600 m apart):`, ...st.slice(0, 6).map((s) => `· ${s.kind} ${Math.round(s.width)} m wide · ${km(Math.hypot(s.x - p.x, s.z - p.z))} ${compass(s.x - p.x, s.z - p.z)} (abs ${Math.round(s.x)} ${Math.round(s.z)})`)].join('\n');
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
  return `tallest tree within ${r} m: ${h.toFixed(1)} m tall · ${km(Math.hypot(dx, dz))} ${compass(dx, dz)} · top at y ${Math.round(_to.y + h)} m · a bolt finds it: lightning strike tree`;
}

registerAgentCommand('sea', seaCmd, 'sea [list|cliffs|straits] · the water around you: nearest named sea, the 6 nearest (teleport sea.<id>), crumbling cliffs, narrows', { feature: NAME, aliases: ['seas'] });
registerAgentCommand('river', riverCmd, 'river · nearest river: distance, width, water level, flow direction', { feature: NAME, aliases: ['rivers'] });
registerAgentCommand('trees', treesCmd, 'trees [radius=150] · the tallest standing tree around you: height, distance, direction (lightning targets the tallest)', { feature: NAME, aliases: ['tree'] });

registerAgentState(NAME, (ctx) => {
  if (!ctx.origin) return null;
  const p = playerAbs(ctx);
  const S = seaSigned(p.x, p.z, undefined, SEA);
  return { seaDistance: Math.round(S.c), overSea: S.c < 0, sea: S.c < 0 ? seaAt(p.x, p.z)?.id ?? null : null, worldLimit: false };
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
