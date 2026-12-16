/**
 * T3 · O01 · Seas, lakes & rivers — how water LOOKS, is QUERIED and BEHAVES.
 *  - queries: `terrain.waterInfo / waterAt` (sea, lakes at any height, rivers), pure `src/terrain/gen/water.ts`
 *  - looks: the ocean grid moves to the active body (env), lakes wear the ocean palette, river strips (Slice C)
 *  - behaviour: car skips / floats / sinks (WaterSystem), `waterEntry`, `applyBuoyancy` (buoyancy.ts) for everyone
 *  - god menu / video maker: `water`, `shore`, Teleport lakes + river, Codex O01, gca.json().features.water
 */
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, type PlaceDef } from '../../game/registry';
import { newWaterInfo, waterBodiesNear, type WaterBody } from '../../terrain/gen/water';
import { lakesInRect } from '../../terrain/gen/height';
import { WATER_CFG } from './config';
import { lakeShore, pickLake, riverShore, seaShore, type ShorePose } from './shore';
import { WaterSystem } from './WaterSystem';
import '../../terrain/api';
import '../../world/env/api';

const NAME = 'water';
let sys: WaterSystem | null = null;

registerFeature({ name: NAME, ids: ['O01'], slot: 'preVehicle', create: (ctx) => (sys = new WaterSystem(ctx, WATER_CFG)) });

// ─────────────────────────────── helpers ───────────────────────────────

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
function compass(dx: number, dz: number): string {
  const deg = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(deg / 45) % 8];
}
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
const fmtLevel = (l: number) => `${Math.round(l).toLocaleString('en-US')} m`;

function playerAbs(ctx: GameContext): { x: number; z: number; y: number } {
  const p = playerPose(ctx).position;
  const o = ctx.origin.offset;
  return { x: p.x + o.x, z: p.z + o.z, y: p.y };
}

const WI = newWaterInfo();

function describe(b: WaterBody, p: { x: number; z: number }): string {
  const where = b.dist < 1 ? 'here' : `${km(b.dist)} ${compass(b.x - p.x, b.z - p.z)}`;
  if (b.kind === 'sea') return `${b.name} (sea, level ${fmtLevel(b.level)}) ${where}`;
  if (b.kind === 'lake') return `${b.name} (lake, ${fmtLevel(b.level)}) ${where}`;
  return `river (${Math.round(b.size)} m wide, ${b.level.toFixed(1)} m) ${where}`;
}

// ─────────────────────────────── commands ───────────────────────────────

function waterCmd(args: string[], _raw: string, ctx: GameContext): string {
  const p = playerAbs(ctx);
  const radius = Math.max(2000, Math.min(60000, Number(args[0]) * 1000 || 20000));
  const bodies = waterBodiesNear(p.x, p.z, radius);
  const lines: string[] = [];
  const o = ctx.origin.offset;
  const here = ctx.terrain?.waterInfo?.(p.x - o.x, p.z - o.z, WI);
  if (here && here.kind !== 'none') lines.push(`you are on ${here.kind === 'lake' ? 'a lake' : here.kind === 'river' ? 'a river' : 'the sea'} · level ${here.level.toFixed(1)} m · ${here.depth.toFixed(1)} m deep${here.kind === 'river' ? ` · current ${Math.hypot(here.flowX, here.flowZ).toFixed(1)} m/s ${compass(here.flowX, here.flowZ)}` : ''}`);
  const seas = bodies.filter((b) => b.kind === 'sea').slice(0, 2);
  const lakes = bodies.filter((b) => b.kind === 'lake').slice(0, 5);
  const rivers = bodies.filter((b) => b.kind === 'river').slice(0, 1);
  const list = [...seas, ...lakes, ...rivers].sort((a, b) => a.dist - b.dist);
  if (!list.length) return [...lines, `no water within ${km(radius)}`].join('\n');
  lines.push(`water: ${list.map((b) => describe(b, p)).join(' · ')}`);
  const aw = ctx.env.activeWater;
  if (aw) lines.push(`ocean grid shows: ${aw.name} (${aw.id}, ${fmtLevel(aw.level)})`);
  return lines.join('\n');
}

function shoreCmd(args: string[], _raw: string, ctx: GameContext): string {
  const kind = (args[0] ?? 'lake') as 'sea' | 'lake' | 'river';
  if (kind !== 'sea' && kind !== 'lake' && kind !== 'river') return 'error: shore sea|lake|river [speed N]';
  const si = args.indexOf('speed');
  const speed = si >= 0 ? Math.max(0, Math.min(120, Number(args[si + 1]) || 25)) : 25;
  const p = playerAbs(ctx);
  let s: ShorePose | null = null;
  if (kind === 'sea') s = seaShore(p.x, p.z);
  else if (kind === 'river') s = riverShore(p.x, p.z);
  else {
    const L = pickLake(p.x, p.z, 300);
    s = L ? lakeShore(L) : null;
  }
  if (!s) return `error: no ${kind} shore found near you`;
  const car = ctx.game.mode !== 'car' || (ctx.control?.active?.id ?? 'car') !== 'car' ? 'become car; ' : '';
  const r = ctx.commands.run(`${car}teleport at ${Math.round(s.x)} ${Math.round(s.z)} heading ${Math.round(s.heading)} speed ${speed}`);
  const bank = s.drop > 1 ? `, bank ${Math.round(s.drop)} m above the water` : '';
  return `car on the shore of ${s.name} (${s.kind}, water at ${fmtLevel(s.level)}), ${Math.round(s.run)} m from the water${bank}, facing ${compass(s.dx, s.dz)} at ${speed} m/s · ${r.split('\n').pop()}`;
}

registerAgentCommand('water', waterCmd, 'water [km=20] · the seas, lakes (any height) and the nearest river around you with levels and distances; what the ocean grid shows', { feature: NAME, aliases: ['lakes'] });
registerAgentCommand('shore', shoreCmd, 'shore sea|lake|river [speed N=25] · car on the nearest shore of that kind facing the water at N m/s (lake: a high one, ≥ 300 m when there is one; the best launch bank)', { feature: NAME });

// ─────────────────────────────── Teleport → Seas & sites (lakes, river) ───────────────────────────────

registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  if (!ctx.game || !ctx.origin) return [];
  const p = playerAbs(ctx);
  const out: PlaceDef[] = [];
  try {
    const lakes = lakesInRect(p.x - 18000, p.z - 18000, p.x + 18000, p.z + 18000)
      .map((L) => ({ L, d: Math.hypot(L.x - p.x, L.z - p.z) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 5);
    for (const { L } of lakes) {
      const s = lakeShore(L);
      if (!s) continue;
      out.push({ id: s.id, name: s.name, icon: '🏞️', category: 'site', feature: NAME, ax: s.x, az: s.z, blurb: `lake at ${fmtLevel(L.level)} · ~${Math.round(L.R * 2)} m across · on its bank`, arrive: { heading: s.heading } });
    }
    const r = riverShore(p.x, p.z);
    if (r) out.push({ id: 'river.near', name: 'Nearest river', icon: '🏞️', category: 'site', feature: NAME, ax: r.x, az: r.z, blurb: 'on the bank, facing the water', arrive: { heading: r.heading } });
  } catch {
    /* generation not ready */
  }
  return out;
}, { feature: NAME }));

// ─────────────────────────────── state + Codex ───────────────────────────────

registerAgentState(NAME, (ctx) => {
  if (!ctx.origin) return null;
  const p = playerPose(ctx).position;
  const I = ctx.terrain?.waterInfo?.(p.x, p.z, WI);
  const aw = ctx.env.activeWater;
  return {
    here: I && I.kind !== 'none' ? { kind: I.kind, level: Math.round(I.level * 10) / 10, depth: Math.round(I.depth * 10) / 10, body: I.bodyId } : null,
    grid: aw ? { id: aw.id, level: Math.round(aw.level), name: aw.name } : null,
    car: sys?.phase ?? 'dry',
    entries: sys?.entries ?? 0,
    lastEntry: sys?.lastEntry ?? null,
  };
});

registerCodex({
  id: 'O01',
  title: 'Seas, lakes & rivers',
  pitch: 'Water at every height: ditch planes, skip cars, sink wrecks. Seas, mountain lakes at any altitude and winding rivers — hit them fast and the car skips like a stone, floats nose-up, then sinks in a trail of bubbles.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys · drive, fly or walk into water · R resets · Tab → Teleport → Seas & sites',
    pad: 'No new buttons · GOD → Teleport → Seas & sites',
    phone: 'No new buttons · ☰ GOD → Teleport → Seas & sites · water is a place, not a mode',
  },
  tryIt: 'day; weather clear; shore lake speed 45',
});
