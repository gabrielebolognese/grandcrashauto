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
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import type { CommandTarget, ICommands } from '../../game/commands';
import { flatHint } from '../../world/flat';
import './config';
import { DamSystem } from './DamSystem';
import type { Dam } from './Dam';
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
  return 'error: dam break [nearest|n|id] · dam go [n] · dam watch · dam reset';
}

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
  'dam break [nearest|n|dam-<key>] · crack the crest, the centre gives way, the lake floods the valley (a far dam: teleports there first) · dam go [n] · the valley floor 1.1 km below it, facing it · dam watch (= watch flood) · ride above the wave front · dam reset',
  { feature: NAME },
);

registerAgentState(NAME, () => {
  if (!sys) return null;
  const f = sys.flood;
  const n = sys.list(1)[0];
  return {
    ...sys.stats,
    nearest: n ? { id: n.site.id, name: n.site.name, distance: Math.round(n.d), height: Math.round(n.site.height), width: Math.round(n.site.width), state: n.dam?.state ?? 'far' } : null,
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
god('break', 'Burst the nearest dam', '💥', 'dam break nearest');
god('watch', 'Ride the flood wave', '🌊', 'dam watch');
god('reset', 'Rebuild the dams', '🏗️', 'dams reset');
god('flood', 'Valley flood', '🌊', 'dam break nearest; wait 6; dam watch', 'Floods', 'chaos');

// ─────────────────────────────── `watch flood` + targets ───────────────────────────────
let lastAim: { x: number; y: number; z: number } | null = null;

function wrapAgent(ctx: GameContext): void {
  ctxRef = ctx;
  const cmds = ctx.commands as (ICommands & { __s08d?: boolean }) | undefined;
  if (cmds && !cmds.__s08d) {
    cmds.__s08d = true;
    if (typeof cmds.exec === 'function') {
      const orig = cmds.exec.bind(cmds);
      cmds.exec = (raw: string) => {
        if (/^\s*watch\s+(the\s+)?flood\b/i.test(String(raw ?? ''))) return watchFlood(ctx);
        return orig(raw);
      };
    }
    if (typeof cmds.findTarget === 'function') {
      const of = cmds.findTarget.bind(cmds);
      cmds.findTarget = (words: readonly string[]) => {
        try {
          const t = damTarget(ctx, words);
          if (t) return t;
        } catch {
          /* fall through */
        }
        return of(words);
      };
    }
  }
  const tw = ctx.towers as (NonNullable<GameContext['towers']> & { __s08d?: boolean }) | undefined;
  if (tw && !tw.__s08d && typeof tw.aimAt === 'function') {
    const oa = tw.aimAt.bind(tw);
    tw.aimAt = (ax: number, az: number) => {
      const l = lastAim;
      if (l && Math.abs(l.x - ax) < 40 && Math.abs(l.z - az) < 40) return l.y;
      return oa(ax, az);
    };
    tw.__s08d = true;
  }
}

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

