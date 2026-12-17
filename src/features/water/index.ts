/**
 * T3 · O01 · Seas, lakes & rivers — how water LOOKS, is QUERIED and BEHAVES.
 *  - queries: `terrain.waterInfo / waterAt` (sea, lakes at any height, rivers), pure `src/terrain/gen/water.ts`
 *  - looks: the ocean grid moves to the active body (env), lakes wear the ocean palette, river strips (Slice C)
 *  - behaviour: car skips / floats / sinks (WaterSystem), `waterEntry`, `applyBuoyancy` (buoyancy.ts) for everyone
 *  - god menu / video maker: `water`, `shore`, Teleport lakes + river, Codex O01, gca.json().features.water
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { riverNear } from '../../terrain/gen/river';
import { playerPose } from '../../game/coreCommands';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, type PlaceDef } from '../../game/registry';
import { newWaterInfo, shippingInRect, shippingInRectSteps, waterBodiesNear, type WaterBody } from '../../terrain/gen/water';
import { lakesInRectSteps } from '../../terrain/gen/height';
import { lazyPlaces } from '../structures/lazyPlaces';
import { WATER_CFG } from './config';
import { lakeShore, lakeShoreSteps, pickLake, riverShore, riverShoreSteps, seaShore, type ShorePose } from './shore';
import { WaterSystem } from './WaterSystem';
import '../../terrain/api';
import '../../world/env/api';
import { len2 } from '../../core/math';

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
const headingOf = (dx: number, dz: number) => Math.round(((((Math.atan2(dx, -dz) * 180) / Math.PI) % 360) + 360) % 360);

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
  if (here && here.kind !== 'none') lines.push(`you are on ${here.kind === 'lake' ? 'a lake' : here.kind === 'river' ? 'a river' : 'the sea'} · level ${here.level.toFixed(1)} m · ${here.depth.toFixed(1)} m deep${here.kind === 'river' ? ` · current ${len2(here.flowX, here.flowZ).toFixed(1)} m/s ${compass(here.flowX, here.flowZ)}` : ''}`);
  const seas = bodies.filter((b) => b.kind === 'sea').slice(0, 2);
  const lakes = bodies.filter((b) => b.kind === 'lake').slice(0, 5);
  const rivers = bodies.filter((b) => b.kind === 'river').slice(0, 1);
  const list = [...seas, ...lakes, ...rivers].sort((a, b) => a.dist - b.dist);
  if (!list.length) return [...lines, `no water within ${km(radius)}`].join('\n');
  lines.push(`water: ${list.map((b) => describe(b, p)).join(' · ')}`);
  const aw = ctx.env.activeWater;
  if (aw) lines.push(`ocean grid shows: ${aw.name} (${aw.id}, ${fmtLevel(aw.level)})`);
  // ASK-T4 B26: liquid light (BiomeDef.water.glow) of the biome you are in
  const wg = ctx.env.waterGlow;
  if (wg && wg.level > 0.01) {
    const night = ctx.env.nightFactor;
    lines.push(`liquid light: rivers and lakes here glow ×${wg.level.toFixed(1)} ${night > 0.6 ? '(glowing now)' : `at night (night ${night.toFixed(2)}: try \`night\`)`}`);
  }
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

/** Distance from a point to a segment (ABSOLUTE). */
function segDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2));
  return len2(ax + dx * t - px, az + dz * t - pz);
}

function lanesCmd(args: string[], _raw: string, ctx: GameContext): string {
  const p = playerAbs(ctx);
  const r = Math.max(2000, Math.min(40000, Number(args[0]) * 1000 || 20000));
  const S = shippingInRect(p.x - r, p.z - r, p.x + r, p.z + r);
  const lanes = S.lanes
    .map((L) => ({ L, d: segDist(p.x, p.z, L.ax0, L.az0, L.ax1, L.az1) }))
    .filter((e) => e.d <= r)
    .sort((a, b) => a.d - b.d);
  const anc = S.anchorages.map((A) => ({ A, d: len2(A.ax - p.x, A.az - p.z) })).filter((e) => e.d <= r).sort((a, b) => a.d - b.d);
  const hb = S.harbours.map((H) => ({ H, d: len2(H.ax - p.x, H.az - p.z) })).filter((e) => e.d <= r).sort((a, b) => a.d - b.d);
  const lines = [`shipping within ${km(r)}: ${lanes.length} lanes · ${hb.length} harbours · ${anc.length} anchorages`];
  for (const { L, d } of lanes.slice(0, 10)) {
    const hd = Math.round(((Math.atan2(L.ax1 - L.ax0, -(L.az1 - L.az0)) * 180) / Math.PI + 360) % 180);
    lines.push(`· ${L.id} (${L.class}) ${km(L.length)} long, heading ${hd}°/${hd + 180}°, ≥ ${Math.round(L.minDepth)} m deep · ${km(d)} ${compass((L.ax0 + L.ax1) / 2 - p.x, (L.az0 + L.az1) / 2 - p.z)} (abs ${Math.round(L.ax0)} ${Math.round(L.az0)} → ${Math.round(L.ax1)} ${Math.round(L.az1)})`);
  }
  for (const { H, d } of hb.slice(0, 5)) lines.push(`· ${H.name} (${H.id}) ${H.berths.length} berths, ${H.depth} m at the quay · ${km(d)} ${compass(H.ax - p.x, H.az - p.z)} (abs ${Math.round(H.ax)} ${Math.round(H.az)})`);
  for (const { A, d } of anc.slice(0, 5)) lines.push(`· ${A.name} (${A.id}) ${A.depth} m deep, ${km(A.offshore)} offshore${A.carrier ? ' · carrier anchorage' : ''} · ${km(d)} ${compass(A.ax - p.x, A.az - p.z)} (abs ${Math.round(A.ax)} ${Math.round(A.az)})`);
  return lines.join('\n');
}

/** `surge [radius]`: a demolition charge on the nearest river (≤ 4 km): the dam-burst touch on demand. */
function surgeCmd(args: string[], _raw: string, ctx: GameContext): string {
  const p = playerAbs(ctx);
  const radius = Math.max(40, Math.min(120, Number(args[0]) || 48));
  const o = ctx.origin.offset;
  const here = ctx.terrain?.waterInfo?.(p.x - o.x, p.z - o.z, WI);
  let ax = p.x;
  let az = p.z;
  if (!here || here.kind !== 'river') {
    const r = riverNear(p.x, p.z, 4000);
    if (!r) return 'error: no river within 4 km — shore river first';
    ax = r.x;
    az = r.z;
  }
  const lx = ax - o.x;
  const lz = az - o.z;
  const level = ctx.terrain?.waterAt(lx, lz) ?? 0;
  const pos = new THREE.Vector3(lx, level + 1, lz);
  if (ctx.damage) ctx.damage.apply({ position: pos, radius, impulse: radius * 900, kind: 'explosion', source: 'water.surge', legacyEvent: true });
  else {
    ctx.fx.explosionEx?.({ position: pos, radius, kind: 'secondary', nearSurface: 'water', light: true });
    ctx.events.emit('explosion', { position: pos, radius, force: radius * 900 });
  }
  const s = ctx.terrain?.riverSurges?.() ?? [];
  return s.length ? `💥 river blast (radius ${radius} m) at abs ${Math.round(ax)} ${Math.round(az)}: 60 m water column, rain on the banks, a ${(s[s.length - 1].peak).toFixed(1)} m surge rolling downstream for ${Math.round(s[s.length - 1].life)} s` : `💥 blast at abs ${Math.round(ax)} ${Math.round(az)} (no surge: not on the river channel)`;
}

/** `tide [height=10] [radius=1500] [seconds=8] | off`: the sea rises around you (the E09 moonfall tides on demand). */
function tideCmd(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: water feature off';
  const off = args[0] === 'off' || args[0] === 'down';
  const h = off ? 0 : Math.max(0, Math.min(30, Number(args[0]) || 10));
  const r = Math.max(200, Math.min(20000, Number(args[1]) || 1500));
  const s = Math.max(0.5, Math.min(60, Number(args[off ? 1 : 2]) || 8));
  const p = playerPose(ctx).position;
  if (!sys.setTide(p.x, p.z, r, h, s)) return 'error: this ocean has no sea rise';
  if (h > 0) ctx.events.emit('toast', { text: `🌊 The sea is rising: +${h} m`, ms: 2400 });
  return h > 0 ? `🌊 the sea rises to +${h} m within ${r} m of you over ${s} s (floods the shore up to ~4 m, then leans on the land as a surge face) · 'tide off' lowers it` : `the sea settles back over ${s} s`;
}

registerAgentCommand('tide', tideCmd, 'tide [height=10] [radius=1500] [seconds=8] | off [seconds] · the sea rises around you (≤ 30 m): floods the low shore, cars float on it', { feature: NAME, aliases: ['sealevel'] });

registerAgentCommand('surge', surgeCmd, 'surge [radius=48] · blow up the nearest river (≤ 4 km): 60 m water column, rain on the banks, a 1.5 m surge rolls downstream 10 s sweeping cars and props', { feature: NAME, aliases: ['damburst'] });

registerAgentCommand('lanes', lanesCmd, 'lanes [km=20] · shipping lanes (id, class, length, min depth, distance), harbours (berths) and carrier anchorages around you — the data SH01–SH05 ships use', { feature: NAME, aliases: ['shipping', 'harbours', 'anchorages'] });

registerAgentCommand('water', waterCmd, 'water [km=20] · the seas, lakes (any height) and the nearest river around you with levels and distances; what the ocean grid shows', { feature: NAME, aliases: ['lakes'] });
registerAgentCommand('shore', shoreCmd, 'shore sea|lake|river [speed N=25] · car on the nearest shore of that kind facing the water at N m/s (lake: a high one, ≥ 300 m when there is one; the best launch bank)', { feature: NAME });

// ─────────────────────────────── Teleport → Seas & sites (lakes, river) ───────────────────────────────

/**
 * ASK-T1-mxr54yp3 (Z09-h: 'water' 689 ms in one teleport hop): the 36 km lake scan, the 12 km river search and the
 * 32 km shipping scan were one synchronous call (0.2–0.9 s cold far from home). Now a lazy provider (T4's
 * lazyPlaces): it answers its last list at once and re-searches in ctx.tasks slices after the arrival settled,
 * yielding per lake-cell row, per lake shore, per river scan row and per 8 km sea cell.
 */
function* waterPlaceSteps(ctx: GameContext, ax: number, az: number): Generator<void, PlaceDef[], void> {
  const out: PlaceDef[] = [];
  // ASK-T1-mxrh7snv (Z09-r): each part is a perf span, so a hitch record names it (`perf hitches`: water.<part>)
  const perf = ctx.perf;
  try {
    const all = yield* spanned(perf, perf.id('water.lakes'), lakesInRectSteps(ax - 18000, az - 18000, ax + 18000, az + 18000));
    const lakes = all
      .map((L) => ({ L, d: len2(L.x - ax, L.z - az) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 5);
    const shoreId = perf.id('water.lakeShore');
    for (const { L } of lakes) {
      yield;
      const s = yield* spanned(perf, shoreId, lakeShoreSteps(L));
      if (!s) continue;
      out.push({ id: s.id, name: s.name, icon: '🏞️', category: 'site', feature: NAME, ax: s.x, az: s.z, blurb: `lake at ${fmtLevel(L.level)} · ~${Math.round(L.R * 2)} m across · on its bank`, arrive: { heading: s.heading } });
    }
    yield;
    const r = yield* spanned(perf, perf.id('water.river'), riverShoreSteps(ax, az));
    if (r) out.push({ id: 'river.near', name: 'Nearest river', icon: '🏞️', category: 'site', feature: NAME, ax: r.x, az: r.z, blurb: 'on the bank, facing the water', arrive: { heading: r.heading } });
    // harbours (on the quay, facing the sea) + anchorages (the carrier spots, seen from 150 m up)
    yield;
    const S = yield* spanned(perf, perf.id('water.shipping'), shippingInRectSteps(ax - 16000, az - 16000, ax + 16000, az + 16000));
    const hbs = S.harbours.slice().sort((a, b) => len2(a.ax - ax, a.az - az) - len2(b.ax - ax, b.az - az)); // O02-b: island quays mixed in
    for (const H of hbs.slice(0, 4)) {
      out.push({ id: H.id, name: H.name, icon: '⚓', category: 'site', feature: NAME, ax: H.ax - H.nx * 25, az: H.az - H.nz * 25, yaw: H.yaw, blurb: `harbour · ${H.berths.length} berths, ${H.depth} m deep at the quay`, arrive: { heading: headingOf(H.nx, H.nz) } });
    }
    for (const A of S.anchorages.slice(0, 4)) {
      out.push({ id: A.id, name: A.name, icon: '⚓', category: 'site', feature: NAME, ax: A.ax, az: A.az, blurb: `open-water anchorage · ${A.depth} m deep, ${km(A.offshore)} offshore (the carrier waits here)`, arrive: { agl: 150 } });
    }
  } catch {
    /* generation not ready */
  }
  return out;
}

/** Drive a step generator, timing every step as the perf span `id` (inclusive; begin/end are no-ops while off). */
function* spanned<T>(perf: GameContext['perf'], id: number, g: Generator<void, T, void>): Generator<void, T, void> {
  for (;;) {
    perf.begin(id);
    let r: IteratorResult<void, T>;
    try {
      r = g.next();
    } finally {
      perf.end(id);
    }
    if (r.done) return r.value;
    yield;
  }
}

registerPlace(lazyPlaces({ feature: NAME, reuse: 3000, steps: waterPlaceSteps }));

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
    bursts: sys?.bursts ?? 0,
    rivers: ctx.terrain?.riverStats?.() ?? null,
    glow: Math.round((ctx.env.waterGlow?.level ?? 0) * 100) / 100,
    tide: Math.round((sys?.tideHeight ?? 0) * 10) / 10,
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
