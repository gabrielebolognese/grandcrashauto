/**
 * S08 · Bridges that fall (slice A: breakable highway / country bridges and viaducts through D03 `ctx.collapse`).
 * Every bridge you can see is built of deck pieces on piers: blow a pier and both spans on it swing down about their
 * other support (cars and trucks ride them down), shoot a hole in a deck and the span folds; a falling span can crush
 * the next pier (dominoes). Pieces plunging into the sea throw spray. Restore: Tab ▸ World ▸ Restore destruction,
 * `bridges reset`. The damage outlives streaming (FR-0006, Memory.ts); `damage <target | X Z>` = query.ts.
 * Code: pure plan src/highway/net/bridgePlan.ts (pieces, piers, tags), chunk tags in src/highway/build/chunkBuild.ts,
 * the Highways ↔ feature hook src/highway/bridgeHook.ts, BridgeSystem.ts (D03 sections), StandIns.ts (one BatchedMesh).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerTargetProvider } from '../../game/registry';
import type { CommandTarget } from '../../game/commands';
import type { Highways } from '../../highway/Highways';
import { bridgePlanOf } from '../../highway/net/bridgePlan';
import type { EdgeRoute } from '../../highway/net/route';
import { playerPose } from '../../game/coreCommands';
import { placeOn } from '../roads/place';
import { BridgeSystem, type Section } from './BridgeSystem';
import { damageQuery } from './query';
import './config';
import { len2 } from '../../core/math';
import { flatHint } from '../../world/flat';

declare module '../../core/events' {
  interface GameEvents {
    /** S08: a bridge span (pieces = deck pieces in the falling block) starts to fall. LOCAL position. */
    'bridges.fall': { position: THREE.Vector3; pieces: number; height: number; water: boolean };
    /** T6 hook (FR-0012): deck rows of a route went down or came back this frame (its bounds, ABSOLUTE; reused object). */
    'bridges.deck': { minX: number; maxX: number; minZ: number; maxZ: number };
    /** S08-b / SH05: a ship rammed a bridge pier (LOCAL point of the hit). */
    'bridges.ram': { position: THREE.Vector3; shipId: string; bridge: string };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    /** FR-0006: `damage <target | X Z>` → "broken: …" / "whole: …" / "unknown: …", null = names nothing. */
    bridges: { query(words: string[]): string | null };
  }
}

const NAME = 'bridges';
let sys: BridgeSystem | null = null;
let ctxRef: GameContext | null = null;
const ctxOf = () => ctxRef;
const hwOf = (ctx: GameContext): Highways | null => (ctx.highways as unknown as Highways | undefined) ?? null;
const _p = new THREE.Vector3();

registerFeature({
  name: NAME,
  ids: ['S08'],
  slot: 'postVehicle',
  order: 5, // after D03 (collapse, −5)
  create(ctx) {
    ctxRef = ctx;
    sys = new BridgeSystem(ctx);
    const s = sys;
    return Object.assign(s, {
      uiUpdate: (realDt: number) => s.ui(realDt),
      query: (words: string[]) => damageQuery(ctx, s, words, lastBridge),
    });
  },
});

/** The player (or the camera when nothing is driven): LOCAL position + horizontal forward. */
function viewer(ctx: GameContext): { p: THREE.Vector3; fx: number; fz: number } {
  const pose = playerPose(ctx);
  _p.set(pose.position.x, pose.position.y, pose.position.z);
  return { p: _p, fx: Math.sin(pose.yaw), fz: Math.cos(pose.yaw) };
}

/** One line per bridge run (its loaded sections merged), nearest first. */
function listRuns(ctx: GameContext, max = 8): { key: string; secs: Section[]; d: number }[] {
  if (!sys) return [];
  const { p } = viewer(ctx);
  const o = ctx.origin.offset;
  const runs = new Map<string, { key: string; secs: Section[]; d: number }>();
  for (const s of sys.sections) {
    if (!s.alive) continue;
    const key = `${s.bc.r.key}#${s.run}`;
    let e = runs.get(key);
    if (!e) runs.set(key, (e = { key, secs: [], d: Infinity }));
    e.secs.push(s);
    e.d = Math.min(e.d, len2(s.ax - o.x - p.x, s.az - o.z - p.z));
  }
  return [...runs.values()].sort((a, b) => a.d - b.d).slice(0, max);
}

function pickRun(ctx: GameContext, arg: string | undefined): { key: string; secs: Section[]; d: number } | null {
  const runs = listRuns(ctx, 32);
  if (!runs.length) return null;
  const n = arg ? parseInt(arg, 10) : NaN;
  if (Number.isFinite(n) && n >= 1 && n <= runs.length) return runs[n - 1];
  return runs[0];
}

function cmdBridges(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: bridges not ready';
  if (args[0] === 'reset' || args[0] === 'restore') return cmdBridge(['reset'], '', ctx);
  const runs = listRuns(ctx, 8);
  const st = sys.stats;
  if (!runs.length) return `no breakable bridge streamed near you (bridges load with the road within ~1 km; "bridge go" drives you onto the nearest one) · ${st.falls} falls so far`;
  const lines = runs.map((r, k) => `${k + 1}. ${sys!.describe(r.secs[0])}${r.secs.length > 1 ? ` (+${r.secs.length - 1} chunk${r.secs.length > 2 ? 's' : ''})` : ''}`);
  return `🌉 ${runs.length} breakable bridge${runs.length > 1 ? 's' : ''} near you (piers ${st.piers}, deck pieces ${st.pieces}, down ${st.down}):\n${lines.join('\n')}\nbridge break [ahead|nearest|n] · bridge unzip [n] · bridge go · bridges reset`;
}

function cmdBridge(args: string[], _raw: string, ctx: GameContext): string {
  // T7 hook (B15): over the floating isles `bridge drop|break` drops the nearest chain bridge (its traffic rides it down)
  if (/^(drop|break|blow)$/.test(args[0] ?? '') && !/^(pylon|tower)$/.test(args[1] ?? '') && (ctx.features.isles?.here ?? 0) > 0.5 && ctx.commands.has('isles')) return ctx.commands.exec(`isles bridge drop${args.includes('now') ? ' now' : ''}`);
  if (!sys) return 'error: bridges not ready';
  const sub = args[0] ?? 'break';
  const { p, fx, fz } = viewer(ctx);
  if (sub === 'reset' || sub === 'restore') {
    const n = sys.resetAll();
    return n ? `🌉 ${n} bridge section${n > 1 ? 's' : ''} rebuilt` : 'every bridge is standing';
  }
  if (sub === 'go' || sub === 'drive') return bridgeGo(ctx, args.slice(1));
  if (sub === 'ram' || sub === 'ship') return bridgeRam(ctx, args.slice(1));
  if (sub === 'unzip' || sub === 'all') {
    const run = pickRun(ctx, args[1]);
    if (!run) return 'error: no breakable bridge streamed near you ("bridge go" first)';
    const n = sys.unzip(run.secs[0], p);
    lastBridge = { x: run.secs[0].ax, z: run.secs[0].az };
    return n ? `🌉 ${run.secs[0].name}: ${n} piers blow one after another (0.35 s apart)` : `${run.secs[0].name} has no pier left`;
  }
  if (sub === 'break' || sub === 'blow' || sub === 'drop') {
    const how = args[1] ?? 'ahead';
    if (how === 'pylon' || how === 'tower') {
      const t = sys.nearestPylon(p);
      if (!t) return `error: no breakable cable-stayed pylon streamed near you ("drive road narrows" puts you on a sky-high crossing)${flatHint(ctx)}`;
      sys.blow(t.sec, t.i);
      lastBridge = { x: t.sec.ax, z: t.sec.az };
      return `🌉 ${t.sec.name}: the pylon ${Math.round(t.d)} m away blown · its stays and the main span go into the sea`;
    }
    if (how === 'ahead') {
      const a = sys.pierAhead(p, fx, fz);
      if (a) {
        sys.blow(a.sec, a.i);
        lastBridge = { x: a.sec.ax, z: a.sec.az };
        return `🌉 ${a.sec.name}: the pier ${Math.round(a.d)} m ahead blown`;
      }
      // nothing in front: the nearest one
    }
    const run = pickRun(ctx, how === 'ahead' || how === 'nearest' ? undefined : how);
    if (!run) return 'error: no breakable bridge streamed near you ("bridge go" drives you onto one)';
    let best: Section = run.secs[0];
    const o = ctx.origin.offset;
    for (const s of run.secs) if (len2(s.ax - o.x - p.x, s.az - o.z - p.z) < len2(best.ax - o.x - p.x, best.az - o.z - p.z)) best = s;
    lastBridge = { x: best.ax, z: best.az };
    return sys.breakAt(best, p);
  }
  if (sub === 'info' || sub === 'list') return cmdBridges([], '', ctx);
  return 'error: bridge break [ahead|nearest|n] · bridge unzip [n] · bridge go [speed N] · bridges reset';
}

/**
 * SH05 · `bridge ram [ship type]`: the nearest ship (≤ 3 km, or a new one of that type ~400 m off the bridge, broadside
 * to it) steams at OVERDRIVE into the nearest pier standing in water; the pier goes over, the spans above follow.
 */
function bridgeRam(ctx: GameContext, rest: string[]): string {
  const ships = ctx.ships;
  if (!sys) return 'error: bridges not ready';
  if (!ships?.ram) return 'error: no ships in this build';
  const { p } = viewer(ctx);
  const t = sys.waterPier(p);
  if (!t) return `error: no breakable bridge pier standing in water streamed near you ("drive road narrows" or "bridge go" near a lake / the sea)${flatHint(ctx)}`;
  const o = ctx.origin.offset;
  const ax = t.c.x + o.x, az = t.c.z + o.z;
  const want = rest.find((w) => w in ships.specs) as keyof typeof ships.specs | undefined;
  let info = want ? null : ships.nearest(ax, az, 3000);
  if (info && (info.state === 'sinking' || info.state === 'beached' || info.state === 'held')) info = null;
  if (!info) {
    const type = want ?? 'container';
    const spec = ships.specs[type];
    // broadside to the bridge, from the deeper side
    let nx = -t.tz, nz = t.tx;
    const back = (spec?.L ?? 200) * 0.5 + 380;
    const depth = (sx: number, sz: number): number => {
      const I = ctx.terrain?.waterInfo?.(t.c.x + sx * back, t.c.z + sz * back);
      return I && I.kind !== 'none' ? I.depth : -1;
    };
    if (depth(-nx, -nz) > depth(nx, nz)) {
      nx = -nx;
      nz = -nz;
    }
    const at = new THREE.Vector3(t.c.x + nx * back, 0, t.c.z + nz * back);
    info = ships.spawn(type, { position: at, yaw: Math.atan2(-nx, -nz), speedKn: (spec?.topSpeed ?? 40) * 0.54 });
    if (!info) return `error: could not put a ${type} on the water there (${ships.lastError || 'no water'})`;
  }
  const id = info.id;
  if (!ships.ram(id, ax, az)) return `error: #${id} won't answer the helm`;
  const d = len2(info.ax - ax, info.az - az);
  return `🚢 #${id} ${info.name} rams the pier of ${t.sec.name} at OVERDRIVE · ${Math.round(d)} m to go ("cam" it from the bridge: "watch" / "target bridge")`;
}

/** The car on the road 300 m before the nearest breakable bridge (routed within 6 km), driving onto it. */
function bridgeGo(ctx: GameContext, rest: string[]): string {
  const hw = hwOf(ctx);
  if (!hw) return 'error: no road network';
  let speed = 26;
  const si = rest.indexOf('speed');
  if (si >= 0 && Number.isFinite(parseFloat(rest[si + 1] ?? ''))) speed = Math.max(0, Math.min(120, parseFloat(rest[si + 1])));
  const pose = playerPose(ctx);
  const o = ctx.origin.offset;
  const ax = pose.position.x + o.x, az = pose.position.z + o.z;
  let pick: { r: EdgeRoute; a: number; b: number; d: number } | null = null;
  for (const r of hw.trafficRoutes()) {
    const plan = bridgePlanOf(r);
    if (!plan.any) continue;
    for (const run of plan.runs) {
      if (!run.breakable) continue;
      const m = (run.a + run.b) >> 1;
      const d = len2(r.x[m] - ax, r.z[m] - az);
      // prefer real crossings (≥ 120 m long, 12 m up) over little underpass decks
      const big = (run.b - run.a) * r.ds >= 120 && r.y[m] - r.g[m] > 12 ? 0 : 2500;
      if (d + big < 6000 && (!pick || d + big < pick.d)) pick = { r, a: run.a, b: run.b, d: d + big };
    }
  }
  if (!pick) return `error: no breakable bridge routed within 6 km (try "drive road bridge" or teleport toward the mountains / a lake)${flatHint(ctx)}`;
  if (ctx.game.state !== 'driving') ctx.game.play();
  if (ctx.game.mode === 'plane') ctx.planes.backToCar();
  else if (ctx.game.mode !== 'car') void ctx.control.become('car');
  const { r, a, b } = pick;
  lastBridge = { x: r.x[(a + b) >> 1], z: r.z[(a + b) >> 1] };
  const fromA = a * r.ds >= r.L - b * r.ds; // approach from the end with more road before the bridge
  const s = fromA ? Math.max(0, a * r.ds - 300) : Math.min(r.L, b * r.ds + 300);
  let done = false;
  const go = () => {
    if (done) return;
    done = true;
    try {
      placeOn(ctx, hw, r, s, fromA ? 1 : -1, speed);
    } catch (err) {
      console.error('[bridges] bridge go failed', err);
    }
  };
  ctx.ui.fade(go);
  window.setTimeout(go, 1500);
  const m = (a + b) >> 1;
  return `driving onto a ${Math.round((b - a) * r.ds)} m bridge (${Math.round(r.y[m] - r.g[m])} m up) · 300 m to go at ${Math.round(speed * 3.6)} km/h · "bridge break ahead" drops the span in front of you`;
}

registerAgentCommand('bridges', cmdBridges, 'bridges · the breakable bridges near you (kind, length, height, distance, state) · bridges reset · rebuild every broken bridge', { feature: NAME });
registerAgentCommand(
  'bridge',
  cmdBridge,
  'bridge break [ahead|nearest|pylon|n] · blow a pier (pylon: the nearest Narrows / Halcyon cable-stayed tower): both spans on it swing down (cars ride them) · bridge unzip [n] · every pier of that bridge, one after another · bridge ram [ship type] · the nearest ship (or a new container ship) rams the nearest pier in the water at OVERDRIVE · bridge go [speed N] · the car 300 m before the nearest breakable bridge, driving onto it · bridge reset',
  { feature: NAME },
);

registerAgentState(NAME, () => (sys ? { ...sys.stats } : null));

registerCodex({
  id: 'S08',
  title: 'Bridges that fall',
  pitch: 'Blow a pier: the spans swing down into the valley, traffic and all.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'Every highway and country bridge is built of spans on piers. Shoot a pier (J / left mouse with missiles, X beside it, crash a plane into it): both spans on it swing down about their other pier, cars riding them. Shoot a deck: the span folds. The towers of the sky-high sea crossings break too: the tower topples, its main span unzips piece by piece into the sea and the cut cables of a suspension bridge whip. Ships can ram the piers. Tab ▸ World ▸ Bridges: drive onto one, drop the span ahead, unzip a whole viaduct, topple a tower, ram a pier with a ship, rebuild.',
    pad: 'FIRE at a pier (or EXPLODE next to it). GOD ▸ World ▸ Bridges: drive onto one, drop the span ahead, unzip, topple a tower, ram a pier with a ship, rebuild.',
    phone: 'FIRE at a pier, or 💥 next to it. ☰ ▸ World ▸ Bridges: drive onto one, drop the span ahead, unzip, topple a tower, ram a pier with a ship, rebuild.',
  },
  tryIt: 'bridge go speed 22; wait 5; bridge break ahead; wait 8; damage bridge',
});

for (const it of [
  { id: 'go', label: 'Drive onto the nearest bridge', icon: '🌉', cmd: 'bridge go' },
  { id: 'ahead', label: 'Drop the span ahead', icon: '💥', cmd: 'bridge break ahead' },
  { id: 'unzip', label: 'Unzip the nearest bridge', icon: '🧨', cmd: 'bridge unzip' },
  { id: 'narrows', label: 'Drive onto a sky-high crossing', icon: '🌁', cmd: 'drive road narrows' },
  { id: 'pylon', label: 'Topple the nearest pylon', icon: '🗼', cmd: 'bridge break pylon' },
  { id: 'ram', label: 'Ram a pier with a ship', icon: '🚢', cmd: 'bridge ram' },
  { id: 'reset', label: 'Rebuild every bridge', icon: '🏗️', cmd: 'bridges reset' },
]) {
  registerGodItem({
    id: `bridges.${it.id}`,
    tab: 'world',
    section: 'Bridges',
    label: it.label,
    icon: it.icon,
    feature: NAME,
    kind: 'button',
    command: it.cmd,
    onPress: () => {
      const ctx = ctxOf();
      if (!ctx) return;
      const parts = it.cmd.split(/\s+/);
      const out = parts[0] === 'drive' ? ctx.commands.run(it.cmd) : parts[0] === 'bridges' ? cmdBridges(parts.slice(1), it.cmd, ctx) : cmdBridge(parts.slice(1), it.cmd, ctx);
      ctx.events.emit('toast', { text: out.split('\n')[0].slice(0, 110), ms: 2600 });
    },
  });
}


// ─────────────────────────────── targets (fly … target bridge) ───────────────────────────────
let lastAim: { x: number; y: number; z: number } | null = null;
/** FR-0006: the bridge last aimed at / blown / driven onto, ABSOLUTE (`damage bridge` answers about that one). */
let lastBridge: { x: number; z: number } | null = null;
const _segT = { center: new THREE.Vector3(), half: new THREE.Vector3(), quat: new THREE.Quaternion() };

registerTargetProvider((words, ctx) => {
  try {
    return bridgeTarget(ctx, words);
  } catch {
    return null;
  }
}, NAME);
registerAimProvider((ax, az) => {
  const l = lastAim;
  return l && Math.abs(l.x - ax) < 30 && Math.abs(l.z - az) < 30 ? l.y : null;
}, NAME);

/** `target bridge` / `fly hammerhead target bridge`: the nearest standing pier of the nearest breakable bridge. */
function bridgeTarget(ctx: GameContext, words: readonly string[]): CommandTarget | null {
  if (!sys) return null;
  const q = words.join(' ').trim().toLowerCase().replace(/^(the |nearest )/, '');
  if (/^(pylon|bridge pylon|bridge tower)s?$/.test(q)) {
    const t = sys.nearestPylon(viewer(ctx).p);
    if (!t || !t.sec.h.segment?.(t.i, _segT)) return null;
    const o = ctx.origin.offset;
    const x = _segT.center.x + o.x, z = _segT.center.z + o.z;
    lastAim = { x, y: _segT.center.y + _segT.half.y * 0.5, z };
    lastBridge = { x, z };
    return { x, z, name: `${t.sec.name} pylon` };
  }
  if (!/^(bridge|viaduct|bridge pier|pier)s?$/.test(q)) return null;
  const run = pickRun(ctx, undefined);
  if (!run) return null;
  const o = ctx.origin.offset;
  const seg = { center: new THREE.Vector3(), half: new THREE.Vector3(), quat: new THREE.Quaternion() };
  for (const s of run.secs) {
    for (let i = 0; i < s.segs.length; i++) {
      if (s.segs[i].kind !== 1 || !s.h.alive(i) || !s.h.segment?.(i, seg)) continue;
      const x = seg.center.x + o.x, z = seg.center.z + o.z;
      lastAim = { x, y: seg.center.y + seg.half.y * 0.6, z };
      lastBridge = { x, z };
      return { x, z, name: s.name };
    }
  }
  return null;
}
