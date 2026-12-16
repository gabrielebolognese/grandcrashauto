/**
 * S09 · Military bases (feature `bases`, slot postVehicle, `ctx.features.bases`): every S02 military airport is a fenced
 * base: 3 km runway, 5 hardened jet shelters, 3 arched hangars with a jet inside (6 roof sections each that fold onto
 * it), 10 parked V04 battle tanks you can climb into (F / INTERACT / TAKE THE TANK), 2 radars (the dish falls off its
 * mast), 4 air-defence turrets (tracking sky traffic, then you once you hit the base), 2 bunkers (20 000 hp), 3 bermed
 * ammo dumps that COOK OFF for 20 s (tracers, mortar shells landing up to 600 m away, then a mushroom fireball whose
 * shock ring flattens the watchtowers), fuel bladders, a gatehouse.
 * Layout: gen.ts (pure) · models.ts / kit.ts (6 instanced draws for every base) · Base.ts · cookoff.ts · BaseSystem.ts.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { headingOfYaw } from '../../world/gen/airportSite';
import { BaseSystem } from './BaseSystem';
import type { BaseLayout } from './gen';
import { len2 } from '../../core/math';
import { BASES } from './config';

const NAME = 'bases';

declare module '../../core/events' {
  interface GameEvents {
    /** An ammo dump started cooking off / went up in the final blast. */
    'bases.cookoff': { base: string; phase: 'start' | 'final' };
    /** A base was built around its military airport. */
    'bases.loaded': { id: string; name: string };
    /** S09-b: a base turret launched a SAM (target 'player' or the sky plane's label). */
    'bases.sam': { base: string; target: string };
  }
}

/** Public API (ctx.features.bases). */
export interface BasesApi {
  /** Climb into the parked base tank next to you (the foot / car F hooks call it). */
  boardFrom(from: 'car' | 'foot' | 'button'): boolean;
  /** Loaded bases. */
  readonly loaded: number;
}

declare module '../../game/features' {
  interface FeatureMap {
    bases: BasesApi;
  }
}

let sys: BaseSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['S09'],
  slot: 'postVehicle',
  create(ctx) {
    gctx = ctx;
    sys = new BaseSystem(ctx);
    const s = sys;
    ctx.features.bases = {
      boardFrom: (from) => s.boardFrom(from),
      get loaded() {
        return s.bases.size;
      },
    };
    return s;
  },
});

// ─────────────────────────────── helpers ───────────────────────────────
const compass = (dx: number, dz: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) / 45) % 8];
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);

function pick(arg: string | undefined): { L: BaseLayout; dist: number } | null {
  if (!sys) return null;
  const list = sys.list(true);
  if (!list.length) return null;
  if (!arg || arg === 'nearest' || arg === 'base') return list[0];
  const n = parseInt(arg, 10);
  if (Number.isFinite(n) && String(n) === arg) return list[Math.max(0, Math.min(list.length - 1, n - 1))] ?? null;
  const id = arg.replace(/^base-/, '');
  const hit = list.find((e) => e.L.id === id || e.L.name.toLowerCase().includes(arg));
  if (hit) return hit;
  const L = sys.layoutOf(id);
  return L ? { L, dist: len2(L.ax - sys.focusAbs.x, L.az - sys.focusAbs.z) } : null;
}

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'bases [go [n|id] | ignite [all] | reset | alert on|off | sam on|off|you] · military bases (one around every military airport): nearest first with id, distance, bearing and what still stands (hangars, ammo dumps, tanks, radars, bunkers) · ' +
  'bases go [n] = teleport inside the gate · bases ignite = light the nearest ammo dump (20 s cook-off: tracers, mortar shells up to 600 m away, then a mushroom fireball whose ring flattens the watchtowers), ignite all = every dump · ' +
  'bases reset = rebuild hangars, radars, bunkers, dumps, put the tanks back · tank at nearest|<base> = climb into a parked tank by the gate, turret on the ammo dump · targets: target ammo dump | hangar | radar | bunker | military base';

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    if (!sys) return 'error: the bases feature is not running';
    const sub = args[0] ?? '';
    if (sub === 'reset' || sub === 'restore' || sub === 'rebuild') {
      const n = sys.reset();
      return n ? `♻️ ${n} base${n > 1 ? 's' : ''} rebuilt: hangars, radars, bunkers, ammo dumps, watchtowers, tanks back on their spots` : 'no base loaded (bases go first)';
    }
    if (sub === 'go' || sub === 'tp' || sub === 'view') {
      const e = pick(args[1]);
      if (!e) return 'error: no military base within 40 km';
      const g = e.L.gate;
      const air = args.includes('air');
      const r = ctx.commands.exec(`teleport at ${Math.round(g.ax)} ${Math.round(g.az)}${air ? ' agl 120' : ''} heading ${Math.round(headingOfYaw(g.yaw))}`);
      if (r.startsWith('error')) return r;
      return `⭐ inside the gate of ${e.L.name} (base-${e.L.id}): tank park on your right, hangars + shelters down the apron, ammo dumps to the east`;
    }
    if (sub === 'ignite' || sub === 'cook' || sub === 'light') {
      const b = sys.nearestBase();
      if (!b) return 'error: no base loaded nearby (bases go first)';
      const n = args[1] === 'all' ? b.igniteAll() : b.igniteNext() ? 1 : 0;
      return n ? `🔥 ${b.L.name}: ${n} ammo dump${n > 1 ? 's' : ''} cooking off · the big one in 20 s` : `error: every ammo dump of ${b.L.name} already went up (bases reset)`;
    }
    if (sub === 'sam' || sub === 'sams' || sub === 'airdefence' || sub === 'airdefense') {
      const v = args[1];
      if (v === 'on' || v === 'off') BASES.turret.skyFire = v === 'on';
      const b = sys.nearestBase();
      if (v === 'you' || v === 'me') {
        if (!b) return 'error: no base loaded nearby';
        b.alerted = true;
      }
      const st = sys.sam.stats;
      return `🚀 base air defence: sky traffic ${BASES.turret.skyFire ? 'shot at within ' + km(BASES.turret.skyRange) : 'tracked only'} · you: ${BASES.hostile ? `once a base is on alert, within ${km(BASES.turret.playerRange)}` : 'never'}${b ? ` · ${b.L.name} ${b.alerted ? '🚨 on alert' : 'calm'}, ${b.stats.turretsUp} turrets up` : ''} · launched ${st.launched} (${st.atSky} at planes, ${st.atPlayer} at you)`;
    }
    if (sub === 'alert') {
      const b = sys.nearestBase();
      if (!b) return 'error: no base loaded nearby';
      b.alerted = args[1] !== 'off';
      return `${b.L.name}: ${b.alerted ? '🚨 on alert (turrets track you)' : 'stood down (turrets track sky traffic)'}`;
    }
    const list = sys.list(true);
    if (!list.length) return 'error: no military base within 40 km';
    const f = sys.focusAbs;
    const lines = list.slice(0, 8).map((e, i) => {
      const b = e.base;
      const st = b ? b.stats : null;
      const what = st
        ? `hangars ${st.hangarsIntact}/${st.hangars} · ammo dumps ${st.ammoIntact}/${st.ammo}${st.cooking ? ` (${st.cooking} cooking off)` : ''} · tanks ${st.tanksParked}/${st.tanks} · radars ${st.radarsUp} · bunkers ${st.bunkersIntact} · watchtowers ${st.towersUp} · turrets ${st.turretsUp}${b!.alerted ? ' · 🚨 alert' : ''}`
        : 'not loaded';
      return `  ${i + 1}. ${e.L.name} (base-${e.L.id}) · ${km(e.dist)} ${compass(e.L.ax - f.x, e.L.az - f.z)} · ${what}`;
    });
    return [`⭐ ${list.length} military base${list.length > 1 ? 's' : ''} known (nearest first), ${sys.bases.size} loaded`, ...lines, '(bases go [n] · tank at nearest · bases ignite · fly hammerhead agl 300 target ammo dump in 12)'].join('\n');
  },
  DOC,
  { feature: NAME, aliases: ['base', 'fort'] },
);

registerAgentCommand(
  'tank',
  (args) => {
    if (!sys) return 'error: the bases feature is not running';
    if (args[0] !== 'at') return 'error: tank at nearest|<base> (machine tank = a tank on the nearest road)';
    const e = pick(args[1]);
    if (!e) return 'error: no military base within 40 km';
    return sys.tankAt(e.L);
  },
  'tank at nearest|<base id|n> · teleport to the tank park of a military base and climb into a parked battle tank (V04), its turret swung onto the nearest ammo dump',
  { feature: NAME },
);

// ─────────────────────────────── targets (fly … target ammo dump | hangar | radar | bunker) ───────────────────────────────
let lastAim: { x: number; y: number; z: number } | null = null;

registerTargetProvider((words) => {
  if (!sys) return null;
  const q = words.join(' ').trim().replace(/^the /, '').replace(/^nearest /, '');
  const kind =
    q === 'ammo dump' || q === 'ammo' || q === 'dump' || q === 'ammo dumps' || q === 'munitions' ? 'dump'
    : q === 'hangar' || q === 'hangars' || q === 'base hangar' ? 'hangar'
    : q === 'radar' || q === 'radar dish' || q === 'radars' ? 'radar'
    : q === 'bunker' || q === 'bunkers' ? 'bunker'
    : q === 'watchtower' || q === 'watch tower' ? 'tower'
    : q === 'base' || q === 'military base' || q === 'fort' || q === 'army base' || q === 'air base' ? 'base'
    : null;
  if (!kind) return null;
  const bases = [...sys.bases.values()].sort((a, b) => a.dist - b.dist);
  for (const b of bases) {
    if (b.dist > 15000) break;
    if (kind === 'base') {
      lastAim = { x: b.L.ax, y: b.L.E + 4, z: b.L.az };
      return { x: b.L.ax, z: b.L.az, name: b.L.name };
    }
    const a = b.aim(kind);
    if (!a) continue;
    lastAim = a;
    const label = kind === 'dump' ? 'an ammo dump' : kind === 'tower' ? 'a watchtower' : `a ${kind}`;
    return { x: a.x, z: a.z, name: `${label} of ${b.L.name}` };
  }
  if (kind !== 'base' && kind !== 'dump') return null;
  // not loaded yet: the nearest known base (its first ammo dump)
  const e = sys.list(false)[0];
  if (!e) return null;
  const d = kind === 'dump' ? e.L.dumps[0] : null;
  const x = d ? d.ax : e.L.ax, z = d ? d.az : e.L.az;
  lastAim = { x, y: e.L.E + 3, z };
  return { x, z, name: d ? `an ammo dump of ${e.L.name}` : e.L.name };
}, NAME);

registerAimProvider((ax, az) => {
  const a = lastAim;
  if (!a) return null;
  const dx = ax - a.x, dz = az - a.z;
  return dx * dx + dz * dz < 40 * 40 ? a.y : null;
}, NAME);

// ─────────────────────────────── places (Teleport ▸ Bases, ⭐ map pins) ───────────────────────────────
registerPlace(
  Object.assign(
    (): PlaceDef[] => {
      if (!sys) return [];
      return sys.list(false).slice(0, 12).map((e) => ({
        id: `base-${e.L.id}`, name: e.L.name, icon: '⭐', category: 'site' as const, feature: NAME,
        ax: e.L.gate.ax, az: e.L.gate.az, ay: e.L.E, yaw: e.L.gate.yaw,
        blurb: 'Military base: parked battle tanks, jets in hangars and shelters, radars, bunkers, ammo dumps that cook off',
        arrive: { heading: headingOfYaw(e.L.gate.yaw) },
      }));
    },
    { feature: NAME },
  ),
);

// ─────────────────────────────── god menu, codex, state ───────────────────────────────
const run = (cmd: string) => gctx?.commands.exec(cmd);
registerGodItem({ id: 'bases.go', tab: 'world', section: 'Military bases', label: 'Go to the nearest military base', icon: '⭐', feature: NAME, kind: 'button', onPress: () => run('bases go'), command: 'bases go' });
registerGodItem({ id: 'bases.tank', tab: 'world', section: 'Military bases', label: 'Take a tank at the nearest base', icon: '🛡️', feature: NAME, kind: 'button', onPress: () => run('tank at nearest'), command: 'tank at nearest' });
registerGodItem({ id: 'bases.cookAll', tab: 'chaos', section: 'Military bases', label: 'Cook off every ammo dump', icon: '🔥', feature: NAME, kind: 'button', hold: 0.6, onPress: () => run('bases ignite all'), command: 'bases ignite all' });
registerGodItem({ id: 'bases.reset', tab: 'world', section: 'Military bases', label: 'Rebuild the bases', icon: '♻️', feature: NAME, kind: 'button', onPress: () => run('bases reset'), command: 'bases reset' });

registerCodex({
  id: 'S09', title: 'Military bases', category: 'Places', feature: NAME,
  pitch: 'Tanks to steal, hangars to flatten, ammo dumps that cook off. Every military airfield is a fenced fort: 3 km runway, jets in hardened shelters and under arched hangars whose roofs fold onto them one section after another, a row of battle tanks by the gate, turning radar dishes that fall off their masts, air-defence turrets that fire real heat-seeking SAMs at passing planes (and at you once you hit the base: pop flares), a breakable perimeter fence and gate boom, 20 000 hp bunkers, and bermed ammo dumps that spray tracers and lob mortar shells for twenty seconds before a mushroom fireball flattens the watchtowers.',
  controls: {
    pc: 'Tab ▸ Teleport ▸ Bases · F next to a parked tank climbs in (then WASD, mouse aims the turret, J fires) · F next to a parked jet boards it',
    pad: 'GOD ▸ Teleport ▸ Bases · INTERACT next to a tank or a jet · tank: left stick drive, right stick aim, FIRE',
    phone: '☰ GOD ▸ Teleport ▸ Bases (⭐ pins on the Map) · TAKE THE TANK button next to a parked tank · FIRE',
  },
  actions: ['interact', 'weapon.fire'],
  tryIt: 'tank at nearest',
});

registerAgentState(NAME, () => {
  const s = sys;
  if (!s) return null;
  return {
    loaded: s.bases.size,
    known: s.known.size,
    cooking: s.cook.active,
    sam: s.sam.stats,
    far: s.far.stats,
    shells: s.cook.shells,
    nearest: (() => {
      const b = s.nearestBase();
      return b ? { id: b.L.id, name: b.L.name, dist: Math.round(b.dist), alert: b.alerted, ...b.stats, fenceBroken: b.fence?.broken ?? 0 } : null;
    })(),
  };
});
