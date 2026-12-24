/**
 * S08 slice C · Dams & valley floods (feature `dams`). Mountain lakes above a valley are held back by huge concrete
 * arch dams (300–900 m wide, crest = lake level + 3, down to the valley floor). Blow a block (missiles, a jumbo, a
 * nuke, `dam break`): the crest cracks, water jets through, pressure fails the neighbouring columns, the centre gives
 * way and the lake drains through the gap as a 25 m foaming wall racing down the valley (pushes cars / debris, fells
 * trees in a 60 m swathe, D01 'flood' hits, launches animals), the lake visibly dropping behind the dam.
 * Code: gen.ts (PURE sites + flood path), Dam.ts (blocks / colliders / D03), Flood.ts (sheet + front + camera),
 * DamSystem.ts (scan, build, breach, drain).
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, type PlaceDef, registerTargetProvider } from '../../game/registry';
import type { CommandTarget, ICommands } from '../../game/commands';
import { flatHint } from '../../world/flat';
import { DamSystem } from './DamSystem';
import * as THREE from 'three';
import type { Dam } from './Dam';
import { DAMS } from './config';
import { STAGES } from './Wounds';
import type { DamSite } from './gen';

const NAME = 'dams';
let sys: DamSystem | null = null;
let ctxRef: GameContext | null = null;

registerFeature({
  name: NAME,
  slot: 'postVehicle',
  order: 6, // after D03 (collapse) and bridges
  create(ctx) {
    ctxRef = ctx;
    sys = new DamSystem(ctx);
    const s = sys;
    return Object.assign(s, {
      uiUpdate: () => wrapAgent(ctx),
    });
  },
});

const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
const compass = (dx: number, dz: number): string => {
  const a = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(a / 45) % 8];
};
/** heading (deg, 0 = north) looking from the viewpoint up the valley at the dam */
const headingTo = (s: DamSite) => ((Math.atan2(-s.dx, s.dz) * 180) / Math.PI + 360) % 360;

function describe(s: DamSite, d: number, dam: Dam | null): string {
  const f = sys!.focus();
  return `${s.name} · ${Math.round(s.width)} m wide, ${Math.round(s.height)} m tall, valley drops ${Math.round(s.drop)} m · ${km(d)} ${compass(s.ax - f.ax, s.az - f.az)} · ${sys!.stateOf(dam)}`;
}

function pick(arg: string | undefined): { site: DamSite; d: number; dam: Dam | null } | null {
  if (!sys) return null;
  const L = sys.list(32);
  if (!L.length) return null;
  if (arg && /^dam-\d+$/.test(arg)) return L.find((e) => e.site.id === arg) ?? null;
  const n = arg ? parseInt(arg, 10) : NaN;
  if (Number.isFinite(n) && n >= 1 && n <= L.length) return L[n - 1];
  return L[0];
}

function cmdDams(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: dams not ready';
  if (args[0] === 'reset' || args[0] === 'restore') return cmdDam(['reset'], '', ctx);
  const L = sys.list(8);
  if (!L.length) return `no dam found within ${km(22000)} yet (dams hold mountain lakes above a valley; the scan is still running or this area has none — teleport toward the mountains)${flatHint(ctx)}`;
  return `🏞️ ${L.length} dam${L.length > 1 ? 's' : ''} near you (${sys.stats.known} known, ${sys.built.size} built):\n${L.map((e, k) => `${k + 1}. ${describe(e.site, e.d, e.dam)} · ${e.site.id}`).join('\n')}\ndam break [nearest|n|id] · dam go [n] · watch flood · dams reset`;
}

function cmdDam(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: dams not ready';
  const sub = (args[0] ?? 'info').toLowerCase();
  if (sub === 'reset' || sub === 'restore') {
    const n = sys.resetAll();
    return n ? `🏗️ ${n} dam${n > 1 ? 's' : ''} rebuilt · the lake${n > 1 ? 's refill' : ' refills'} over 20 s` : 'every dam is standing';
  }
  if (sub === 'watch') return watchFlood(ctx);
  if (sub === 'list' || sub === 'info') return cmdDams([], '', ctx);
  if (sub in WALL) return WALL[sub](ctx, args.slice(1));
  const e = pick(args[1]);
  if (!e) return `error: no dam found near you yet (try again in a few seconds, or teleport toward the mountains)${flatHint(ctx)}`;
  if (sub === 'go') return damGo(ctx, e.site);
  if (sub === 'break' || sub === 'burst' || sub === 'blow') {
    if (e.dam && e.dam.h) {
      if (e.dam.state === 'breached') return `${e.site.name} is already breached ("dams reset" rebuilds it)`;
      return sys.breakDam(e.dam);
    }
    // far: go there first, break it once it is built
    sys.pendingBreak = e.site.lakeKey;
    const r = damGo(ctx, e.site);
    return r.startsWith('error') ? r : `${r} · it bursts as soon as it streams in`;
  }
  return 'error: dam hit [N] [small|big] [over S] · dam stage 0..4 · dam damage · dam strength <x> · dam expect … · dam view [close|wide|crest] · dam break [nearest|n|id] · dam go [n] · dam watch · dam reset';
}

// ─────────────────────────────── FR-0020 · damage before the break ───────────────────────────────
const SHELL: Record<string, { dp: number; r: number; name: string }> = {
  small: { dp: 120, r: 7, name: 'small shell' },
  normal: { dp: 260, r: 14, name: 'shell' },
  big: { dp: 900, r: 22, name: 'big shell' },
};
const NO_DAM = 'error: no dam is loaded near you: "dam go; wait loaded" first';

/** `dam <word> …` about the wall of the nearest loaded dam. */
const WALL: Record<string, (ctx: GameContext, a: string[]) => string> = {
  damage() {
    const d = sys!.nearestBuilt();
    return d ? `${d.site.name}: ${sys!.stateOf(d)}${DAMS.strength !== 1 ? ` · strength ×${DAMS.strength}` : ''}` : NO_DAM;
  },
  hit(_ctx, a) {
    const d = sys!.nearestBuilt();
    if (!d) return NO_DAM;
    if (d.state !== 'standing') return `error: ${d.site.name} is already breaking ("dam reset" rebuilds it)`;
    const kind = SHELL[a.find((w) => w in SHELL) ?? 'normal'];
    const o = a.indexOf('over');
    const n = a.findIndex((w, i) => Number.isFinite(Number(w)) && a[i - 1] !== 'over');
    const N = n >= 0 ? Math.round(Number(a[n])) : 1;
    if (!(N >= 1 && N <= 100)) return 'error: dam hit <1..100> [small|big] [over S]';
    const s = o >= 0 ? Number(a[o + 1]) : N > 1 ? Math.min(6, 0.2 * (N - 1)) : 0;
    if (!(s >= 0 && s <= 120)) return 'error: dam hit N over <seconds 0..120>';
    sys!.shell(d, N, s, kind.dp, kind.r);
    return `💥 ${N} ${kind.name}${N > 1 ? 's' : ''} into ${d.site.name}: the first in 0.3 s${N > 1 ? `, the last in ${(0.3 + s).toFixed(1)} s` : ''} · "dam damage" tells the stage`;
  },
  stage(_ctx, a) {
    const d = sys!.nearestBuilt();
    if (!d) return NO_DAM;
    const n = Number(a[0]);
    if (!a.length || !Number.isInteger(n) || n < 0 || n > 4) return `error: dam stage 0..4 (${STAGES.map((t, i) => `${i} ${t}`).join(' · ')})`;
    if (d.state !== 'standing') return `error: ${d.site.name} is already breaking ("dam reset" rebuilds it)`;
    d.wounds.setStage(n);
    return `🧱 ${d.site.name} now looks like stage ${n} of 4: ${STAGES[n]} (looks only: it holds as much as before)`;
  },
  strength(_ctx, a) {
    if (!a.length) return `dam blocks hold ×${DAMS.strength} of the normal damage (dam strength 0.2..50)`;
    const k = Number(a[0]);
    if (!(k >= 0.2 && k <= 50)) return 'error: dam strength <0.2..50> (1 = normal)';
    if (k === DAMS.strength) return `dam strength is ×${k} already`;
    sys!.setStrength(k);
    return `🧱 dam blocks now hold ×${k} of the normal damage · the dams near you are built again, whole (wait 1)`;
  },
  expect(_ctx, a) {
    const d = sys!.nearestBuilt();
    if (!d) return NO_DAM;
    const is = `${d.site.name}: ${sys!.stateOf(d)}`;
    const n = Number(a[1]);
    let ok: boolean;
    if (a[0] === 'standing') ok = d.state === 'standing';
    else if (a[0] === 'broken') ok = d.state !== 'standing';
    else if (a[0] === 'stage' && Number.isInteger(n) && n >= 0 && n <= 4) ok = d.state === 'standing' && d.wounds.stage >= n;
    else return 'error: dam expect standing | broken | stage <0..4> (stage N = it stands and shows stage N or more)';
    return ok ? `✅ ${is}` : `error: expected ${a.join(' ')} · ${is}`;
  },
  view(ctx, a) {
    const d = sys!.nearestBuilt();
    if (!d) return NO_DAM;
    const how = a[0] ?? 'close';
    const s = d.site;
    const H = s.crest - s.base[d.kMax];
    const x = (d.kMax + 0.5) * d.wounds.colW;
    // metres in front of the wall, metres to the side, height and look point (share of the wall over its foot)
    const v = how === 'wide' ? [340, 40, 0.95, 0.5] : how === 'crest' ? [55, 85, 1.35, 0.7] : how === 'close' ? [125, 25, 0.6, 0.55] : null;
    if (!v) return 'error: dam view close | wide | crest';
    const at = d.wounds.face(x, H * (1 - v[3]), new THREE.Vector3(), _n);
    const cx = at.x + _n.x * v[0] + _n.z * v[1], cz = at.z + _n.z * v[0] - _n.x * v[1];
    const cy = Math.max(s.base[d.kMax] + H * v[2], ctx.world.groundHeightAt(cx, cz) + 8);
    const o = ctx.origin.offset;
    const r = (n: number) => Math.round(n * 10) / 10;
    return ctx.commands.exec(`freecam at ${r(cx + o.x)} ${r(cy)} ${r(cz + o.z)} look ${r(at.x + o.x)} ${r(at.y)} ${r(at.z + o.z)} fov 55 snap`);
  },
};
const _n = new THREE.Vector3();

function damGo(ctx: GameContext, s: DamSite): string {
  const tp = ctx.features.teleport;
  if (!tp) return 'error: teleport is off';
  const r = tp.go({ id: s.id, name: s.name, icon: '🏞️', ax: s.vx, az: s.vz, heading: headingTo(s) }, { alt: 'ground', heading: headingTo(s), exact: true });
  return r.startsWith('error') ? r : `🏞️ to the foot of ${s.name} (${Math.round(s.height)} m tall), 1.1 km down the valley, facing it`;
}

function watchFlood(ctx: GameContext): string {
  if (!sys?.flood) return 'error: dams not ready';
  const f = sys.flood;
  if (!f.active) return sys.list(1)[0]?.dam?.state === 'breached' ? 'the flood is still gathering (its path is being traced): try again in a second' : 'error: no flood running ("dam break nearest" first)';
  return f.cam.start(ctx) ? `🎥 riding ${Math.round(150)} m above the flood front for 30 s (C / CAM ends it)` : 'error: camera overrides are off';
}

registerAgentCommand('dams', cmdDams, 'dams · the dams near you (size, valley drop, distance, state) · dams reset · rebuild them, the lakes refill', { feature: NAME });
registerAgentCommand(
  'dam',
  cmdDam,
  'dam break [nearest|n|dam-<key>] · crack the crest, the centre gives way, the lake floods the valley (a far dam: teleports there first) · dam go [n] · the valley floor 1.1 km below it, facing it · dam watch (= watch flood) · ride above the wave front · dam reset · dam hit [N] [small|big] [over S]: N shells into the wall of the nearest dam (it shows soot, cracks, falling chunks, leaks before it breaks) · dam stage 0..4: that look at once · dam damage: which stage, how many hits · dam strength <x>: blocks hold x times as much · dam expect standing|broken|stage N: an error unless so · dam view [close|wide|crest]: the camera in front of the wall',
  { feature: NAME },
);

registerAgentState(NAME, () => {
  if (!sys) return null;
  const f = sys.flood;
  const n = sys.list(1)[0];
  return {
    ...sys.stats,
    nearest: n ? { id: n.site.id, name: n.site.name, distance: Math.round(n.d), height: Math.round(n.site.height), width: Math.round(n.site.width), state: n.dam?.state ?? 'far', stage: n.dam?.wounds.stage ?? 0, hits: n.dam?.wounds.hits ?? 0, worst: Math.round((n.dam?.wounds.worst ?? 0) * 100) / 100 } : null,
    flood: f?.active ? { front: Math.round(f.front), height: Math.round(f.height * 10) / 10, length: Math.round(f.length), lakeDrop: Math.round((sys.floodDam?.drop ?? 0) * 10) / 10, pushes: f.pushes, trees: f.trees } : null,
  };
});

registerPlace((ctx: GameContext): PlaceDef[] => {
  void ctx;
  if (!sys) return [];
  return sys.list(6).map((e) => ({
    id: e.site.id,
    name: e.site.name,
    icon: '🏞️',
    category: 'site' as const,
    feature: NAME,
    ax: e.site.vx,
    az: e.site.vz,
    blurb: `${Math.round(e.site.height)} m arch dam · break it: "dam break"`,
    arrive: { heading: headingTo(e.site) },
  }));
});

registerCodex({
  id: 'S08b',
  title: 'Dams & valley floods',
  pitch: 'Burst a dam: a 25 m wall of water races down the valley.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'Mountain lakes above valleys are held by huge concrete arch dams. Missile the blocks (or crash a jumbo into them): the crest cracks, water jets out, the centre gives way and the lake floods the valley (real water: cars float and get swept down it). Tab ▸ Teleport ▸ Bridges & dams, or Tab ▸ World ▸ Dams.',
    pad: 'FIRE at the dam wall. GOD ▸ World ▸ Dams: go there, burst it, ride the flood.',
    phone: 'FIRE at the dam wall. ☰ ▸ World ▸ Dams: go there, burst it, ride the flood. 🏞️ pins on the Map.',
  },
  tryIt: 'dam go; wait 6; dam break nearest; wait 5; watch flood',
});

registerCodex({
  id: 'FR-0020',
  title: 'A dam that shows every hit',
  pitch: 'Soot, cracks, falling chunks, leaks: watch the wall give up.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'Hit a dam with anything: a car leaves a gouge, a rocket soot and a hole. More hits: cracks spread, chunks keep falling, water runs through, then it bursts. Tab ▸ World ▸ Dams: 1 or 10 shells into the wall.',
    pad: 'FIRE at the wall. GOD ▸ World ▸ Dams: 1 or 10 shells into the wall.',
    phone: 'FIRE at the wall. ☰ ▸ World ▸ Dams: 1 or 10 shells into the wall.',
  },
  tryIt: 'dam go; wait 6; dam view; wait 1; dam hit 1; wait 3; dam hit 10',
});

const god = (id: string, label: string, icon: string, cmd: string, section = 'Dams', tab: 'world' | 'chaos' = 'world') =>
  registerGodItem({
    id: `dams.${id}`,
    tab,
    section,
    label,
    icon,
    feature: NAME,
    kind: 'button',
    command: cmd,
    onPress: () => {
      const ctx = ctxRef;
      if (!ctx) return;
      const out = ctx.commands.run(cmd);
      if (typeof out === 'string') ctx.events.emit('toast', { text: out.split('\n')[0].slice(0, 110), ms: 2600 });
    },
  });
god('go', 'Go to the nearest dam', '🏞️', 'dam go');
god('hit', 'One shell into the dam', '🎯', 'dam hit 1');
god('hit10', 'Ten shells into the dam', '💥', 'dam hit 10');
god('view', 'Look at the dam wall', '🎥', 'dam view');
god('break', 'Burst the nearest dam', '💥', 'dam break nearest');
god('watch', 'Ride the flood wave', '🌊', 'dam watch');
god('reset', 'Rebuild the dams', '🏗️', 'dams reset');
god('flood', 'Valley flood', '🌊', 'dam break nearest; wait 6; dam watch', 'Floods', 'chaos');

// ─────────────────────────────── `watch flood` + targets ───────────────────────────────
let lastAim: { x: number; y: number; z: number } | null = null;

function wrapAgent(ctx: GameContext): void {
  const cmds = ctx.commands as (ICommands & { __s08d?: boolean }) | undefined;
  if (!cmds || cmds.__s08d || typeof cmds.exec !== 'function') return;
  cmds.__s08d = true;
  ctxRef = ctx;
  const orig = cmds.exec.bind(cmds);
  cmds.exec = (raw: string) => {
    if (/^\s*watch\s+(the\s+)?flood\b/i.test(String(raw ?? ''))) return watchFlood(ctx);
    return orig(raw);
  };
}
registerTargetProvider((words, ctx) => {
  try {
    return damTarget(ctx, words);
  } catch {
    return null;
  }
}, NAME);
registerAimProvider((ax, az) => {
  const l = lastAim;
  return l && Math.abs(l.x - ax) < 40 && Math.abs(l.z - az) < 40 ? l.y : null;
}, NAME);

/** `target dam` / `fly jumbo target dam`: the middle of the tallest column's downstream face. */
function damTarget(ctx: GameContext, words: readonly string[]): CommandTarget | null {
  void ctx;
  if (!sys) return null;
  const q = words.join(' ').trim().toLowerCase().replace(/^(the |nearest )/, '');
  if (!/^(dam|dam wall|reservoir)s?$/.test(q)) return null;
  const e = sys.list(1)[0];
  if (!e) return null;
  const s = e.site;
  const k = e.dam?.kMax ?? s.cols >> 1;
  const th = -s.half + ((k + 0.5) / s.cols) * 2 * s.half;
  const px = s.dz, pz = -s.dx;
  const x = s.ox + s.rArc * (-s.dx * Math.cos(th) + px * Math.sin(th)) + s.dx * s.thick[k] * 0.4;
  const z = s.oz + s.rArc * (-s.dz * Math.cos(th) + pz * Math.sin(th)) + s.dz * s.thick[k] * 0.4;
  lastAim = { x, y: s.base[k] + (s.crest - s.base[k]) * 0.55, z };
  return { x, z, name: s.name };
}

