/**
 * S12 · Rocket launch site (feature `rocket`, slot postVehicle): a desert launch complex with a 110 m three-stage
 * "Aurora" rocket that launches every 4 minutes (countdown chip within 20 km, steam cloud, a column of fire into the
 * sky), mid-air breakups and the pad apocalypse. Placement: gen.ts (S01 type `place.rocket`, pads, layout); flight:
 * trajectory.ts; runtime: RocketSystem.ts + Site.ts. Public API: ctx.features.rocket.
 * Commands: `rocket`, `rocket launch now|in <s>`, `rocket boom`, `rocket reset`, `rocket go [stand|air|pad]`; the
 * moving target `rocket` (`fly wraith target rocket`).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import type { CommandTarget } from '../../game/commands';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { registerStructureBuilder } from '../structures/Streamer';
import { siteByKey } from '../structures/lattice';
import type { StructureSite } from '../structures/types';
import { ROCKET } from './config';
import { LAYOUT, ROCKET_TYPE, siteToAbs } from './gen';
import { RocketSystem, type RocketApi } from './RocketSystem';
import './types';

const NAME = 'rocket';

declare module '../../game/features' {
  interface FeatureMap {
    rocket: RocketApi;
  }
}

let sys: RocketSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['S12'],
  slot: 'postVehicle',
  create(ctx) {
    gctx = ctx;
    sys = new RocketSystem(ctx);
    ctx.features.rocket = sys;
    return sys;
  },
});

function* none(): Generator<void, null, void> {
  return null;
}
registerStructureBuilder(ROCKET_TYPE, {
  viewDistance: () => ROCKET.view * (gctx?.quality.level === 'low' ? ROCKET.lowMul : 1),
  build: (site: StructureSite) => (sys ? sys.build(site) : none()),
});

// ─────────────────────────────── helpers ───────────────────────────────
const fmtKm = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const _o = { x: 0, z: 0 };

function bearing(ctx: GameContext, s: StructureSite): string {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  const dx = s.ax - (f.x + ctx.origin.offset.x), dz = s.az - (f.z + ctx.origin.offset.z);
  const h = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(h / 45) % 8];
}

/** Heading (deg, 0 = north) from ABSOLUTE a to b. */
const headingTo = (ax: number, az: number, bx: number, bz: number) => ((Math.atan2(bx - ax, -(bz - az)) * 180) / Math.PI + 360) % 360;

function resolve(ctx: GameContext, words: readonly string[]): { site: StructureSite; dist: number } | null {
  if (!sys) return null;
  const q = words.join(' ').trim().toLowerCase().replace(/^the /, '').replace(/^nearest /, '');
  const all = sys.known(80000);
  if (!q || q === 'rocket' || q === 'site' || q === 'launch site') return all[0] ?? null;
  const id = q.replace(/^rocket-/, '');
  const exact = all.find((e) => e.site.key === id);
  if (exact) return exact;
  const byName = all.find((e) => e.site.name.toLowerCase().includes(q));
  if (byName) return byName;
  try {
    const s = siteByKey(id);
    if (s && s.type === ROCKET_TYPE) return { site: s, dist: 0 };
  } catch {
    /* not a key */
  }
  return null;
}

function stateOf(s: StructureSite): string {
  if (!sys) return '';
  const live = sys.sites.get(s.key);
  if (live) return live.state();
  const t = sys.tauOf(s);
  if (t < 0) return t >= -ROCKET.chipFrom ? 'countdown' : 'on pad';
  if (t < ROCKET.gone) return 'climbing';
  return 'rollout';
}

function nextLaunch(s: StructureSite): number {
  const t = sys!.tauOf(s);
  return t < 0 ? -t : ROCKET.period - t;
}

/** Arrival poses (ABSOLUTE): the viewing stand (front row, facing the pad), 2 km up beside the pad, the pad apron. */
function arrival(s: StructureSite, where: 'stand' | 'air' | 'pad'): { x: number; z: number; heading: number; agl?: number } {
  const pad = siteToAbs(s, 0, 0, { x: 0, z: 0 });
  if (where === 'air') {
    const p = siteToAbs(s, -1500, -900, { x: 0, z: 0 });
    return { x: p.x, z: p.z, heading: headingTo(p.x, p.z, pad.x, pad.z), agl: 2000 };
  }
  if (where === 'pad') {
    const p = siteToAbs(s, 0, 95, { x: 0, z: 0 });
    return { x: p.x, z: p.z, heading: headingTo(p.x, p.z, pad.x, pad.z) };
  }
  const p = siteToAbs(s, 0, LAYOUT.stands.z - 14, { x: 0, z: 0 });
  return { x: p.x, z: p.z, heading: headingTo(p.x, p.z, pad.x, pad.z) };
}

function go(ctx: GameContext, words: string[]): string {
  const tp = ctx.features.teleport;
  if (!tp) return 'error: teleport is off (?no=teleport)';
  const where: 'stand' | 'air' | 'pad' = words.includes('air') || words.includes('sky') || words.includes('up') ? 'air' : words.includes('pad') ? 'pad' : 'stand';
  const w = words.filter((x) => !['air', 'sky', 'up', 'pad', 'stand', 'stands', 'viewing'].includes(x));
  const e = resolve(ctx, w);
  if (!e) return 'error: no launch site known yet (the scan is still settling: try again in a few seconds)';
  const s = e.site;
  const A = arrival(s, where);
  if (where === 'air') return tp.go({ name: s.name, icon: '🚀', ax: A.x, az: A.z, heading: A.heading }, { alt: A.agl, heading: A.heading });
  return tp.go({ name: s.name, icon: '🚀', ax: A.x, az: A.z, ay: s.ay, heading: A.heading }, { alt: 'ground', heading: A.heading, exact: true, y: s.ay + 0.4 });
}

function liveSite(ctx: GameContext, words: string[]) {
  if (!sys) return null;
  const e = words.length ? resolve(ctx, words) : null;
  if (e) return sys.sites.get(e.site.key) ?? null;
  return sys.live()[0]?.site ?? null;
}

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'rocket — the nearest launch sites: distance, next launch, state · rocket launch now — the nearest site counts down from T-10 · ' +
  'rocket launch in <s> · rocket boom — blow the rocket up on the pad (the pad apocalypse: 450 m fireball, tower collapse, tank farm chain, a burning stage 2 skidding across the desert) · ' +
  'rocket boom air — blow up the rocket in flight · rocket reset — rebuild a destroyed pad (the cycle restarts on the pad) · ' +
  'rocket go [stand|air|pad] [site] — teleport to the viewing stand / 2 km up beside the pad / the pad apron · ' +
  'targets: fly <type> target rocket [in s] homes on the MOVING rocket (lead intercept) · target rocket';

function list(ctx: GameContext): string {
  if (!sys) return 'error: rocket is off';
  const all = sys.known(80000);
  if (!all.length) return 'no launch site known yet within 80 km (the scan is still settling: try again in a few seconds)';
  return all
    .slice(0, 3)
    .map((e) => `🚀 rocket-${e.site.key} · ${e.site.name} ${fmtKm(e.dist)} ${bearing(ctx, e.site)} · next launch in ${Math.ceil(nextLaunch(e.site))} s · state ${stateOf(e.site)}${sys!.sites.has(e.site.key) ? '' : ' (not loaded)'}`)
    .join('\n');
}

function cmd(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: rocket is off (?no=rocket)';
  const a0 = (args[0] ?? '').toLowerCase();
  switch (a0) {
    case '':
    case 'list':
    case 'status':
      return list(ctx);
    case 'launch': {
      const e = resolve(ctx, args.slice(args[1] === 'in' ? 3 : 2));
      if (!e) return 'error: no launch site known yet';
      const s = args[1] === 'in' ? Math.max(4, Math.min(600, parseFloat(args[2] ?? '') || 10)) : 10;
      sys.launchIn(e.site, s);
      return `🚀 ${e.site.name} (${fmtKm(e.dist)} ${bearing(ctx, e.site)}): lift-off in ${s} s${sys.sites.has(e.site.key) ? '' : ' (not loaded: rocket go to watch)'}`;
    }
    case 'boom':
    case 'explode':
    case 'destroy': {
      const air = args.includes('air') || args.includes('flight');
      const s = liveSite(ctx, args.slice(1).filter((x) => x !== 'air' && x !== 'flight' && x !== 'pad'));
      if (!s) return 'error: no launch site loaded near you (rocket go, then rocket boom)';
      if (air) {
        if (!s.flying) return `error: nothing in flight at ${s.name} (state ${s.state()}: rocket launch now)`;
        s.boom('air', null);
        return `🚀💥 ${s.name}: the rocket breaks up in flight`;
      }
      if (s.deadPad) return `the pad of ${s.name} is already gone (rocket reset)`;
      if (!s.padRocket) {
        if (s.flying) {
          s.boom('air', null);
          return `🚀💥 ${s.name}: the rocket was in flight: it breaks up (rocket boom pad needs a rocket on the pad)`;
        }
        return `error: no rocket on the pad of ${s.name} right now (state ${s.state()})`;
      }
      s.boom('pad', null);
      return `💥 ${s.name}: PAD APOCALYPSE (450 m fireball, the tower falls, the tank farm chains, stage 2 skids off burning)`;
    }
    case 'reset':
    case 'restore':
    case 'rebuild': {
      let n = 0;
      for (const s of sys.sites.values()) {
        s.restore(sys.clock);
        n++;
      }
      try {
        for (const s of sys.sites.values()) ctx.damage?.restoreAll({ near: s.root.position.clone(), radius: 900 });
      } catch {
        /* D01 off */
      }
      return n ? `♻️ ${n} launch site${n === 1 ? '' : 's'} rebuilt: the cycle restarts on the pad` : 'no launch site loaded (destroyed sites also rebuild when they unload)';
    }
    case 'go':
    case 'teleport':
      return go(ctx, args.slice(1));
    case 'info': {
      const e = resolve(ctx, args.slice(1));
      if (!e) return 'error: no such launch site';
      const live = sys.sites.get(e.site.key);
      return `🚀 rocket-${e.site.key} · ${e.site.name} · ${fmtKm(e.dist)} · ring ${e.site.ring} · ${e.site.biome} · τ ${sys.tauOf(e.site).toFixed(1)} s · ${stateOf(e.site)}${live ? ` · ${JSON.stringify(live.stats)}` : ''}`;
    }
    default:
      return `error: ${DOC}`;
  }
}

registerAgentCommand('rocket', cmd, DOC, { feature: NAME, aliases: ['rockets', 'launch'] });

// ─────────────────────────────── targets (moving) ───────────────────────────────
const WORDS = new Set(['rocket', 'the rocket', 'aurora', 'launch', 'rocket launch', 'launch pad', 'launchpad', 'rocket pad']);
const _from = new THREE.Vector3();
const _out = new THREE.Vector3();
let lastAim: { x: number; y: number; z: number } | null = null;

function track(): { x: number; y: number; z: number } | null {
  const ctx = gctx;
  if (!ctx || !sys) return null;
  const plane = ctx.game.mode === 'plane' && ctx.planes.active;
  const f = plane ? ctx.planes.state.position : ctx.control?.active?.focus ?? ctx.engine.camera.position;
  _from.copy(f);
  const v = plane ? ctx.planes.state.velocity.length() : 120;
  const p = sys.intercept(_from, v, _out);
  if (!p) return null;
  lastAim = { x: p.x, y: p.y, z: p.z };
  return lastAim;
}

registerTargetProvider((words, ctx): CommandTarget | null => {
  if (!sys) return null;
  const q = words.join(' ').trim().toLowerCase();
  if (!WORDS.has(q) && !q.startsWith('rocket-')) return null;
  const t = sys.target();
  if (t && !q.startsWith('rocket-')) {
    const o = ctx.origin.offset;
    lastAim = { x: t.p.x + o.x, y: t.p.y, z: t.p.z + o.z };
    return { x: lastAim.x, z: lastAim.z, name: t.s.flying ? `the ${t.s.name} rocket (in flight)` : `the ${t.s.name} rocket`, track };
  }
  const e = resolve(ctx, [q]);
  if (!e) return null;
  const p = siteToAbs(e.site, 0, 0, _o);
  lastAim = { x: p.x, y: e.site.ay + 60, z: p.z };
  return { x: p.x, z: p.z, name: `${e.site.name} pad` };
}, NAME);

registerAimProvider((ax, az) => {
  const l = lastAim;
  return l && Math.abs(l.x - ax) < 40 && Math.abs(l.z - az) < 40 ? l.y : null;
}, NAME);

// ─────────────────────────────── places ───────────────────────────────
const placeCache = { t: -1e9, list: [] as PlaceDef[] };
registerPlace((ctx: GameContext): PlaceDef[] => {
  if (!sys || !ctx.origin) return [];
  const now = performance.now();
  if (now - placeCache.t < 3000) return placeCache.list;
  const out: PlaceDef[] = [];
  for (const e of sys.known(80000).slice(0, 3)) {
    const s = e.site;
    const A = arrival(s, 'stand');
    out.push({
      id: `rocket-${s.key}`, name: `${s.name} · viewing stand`, icon: '🚀', category: 'site', feature: NAME,
      ax: A.x, az: A.z, ay: s.ay, yaw: s.yaw, ring: s.ring, arrive: { heading: A.heading },
      blurb: 'A 110 m rocket launches every 4 minutes: countdown, steam cloud, a column of fire. Ram it, or blow it up on the pad.',
    });
    const B = arrival(s, 'air');
    out.push({
      id: `rocket-${s.key}-air`, name: `${s.name} · 2 km up beside the pad`, icon: '🚀', category: 'site', feature: NAME,
      ax: B.x, az: B.z, ring: s.ring, arrive: { agl: B.agl, heading: B.heading },
      blurb: 'Wait at 2 km beside the pad and ram the rocket 20 s after lift-off.',
    });
  }
  placeCache.t = now;
  placeCache.list = out;
  return out;
});

// ─────────────────────────────── god menu + codex ───────────────────────────────
const godRun = (script: string) => () => {
  if (gctx) gctx.commands.run(script);
};
const GOD: [string, string, string, string, 'world' | 'chaos'][] = [
  ['rocket.stand', 'Launch site: the viewing stand', '🚀', 'rocket go stand', 'world'],
  ['rocket.air', 'Launch site: 2 km up beside the pad', '🛩️', 'rocket go air', 'world'],
  ['rocket.now', 'Launch now (T-10)', '⏱️', 'rocket launch now', 'world'],
  ['rocket.reset', 'Rebuild the launch pad', '♻️', 'rocket reset', 'world'],
  ['rocket.boom', 'Pad apocalypse (blow the rocket up on the pad)', '💥', 'rocket boom', 'chaos'],
  ['rocket.intercept', 'Mid-air intercept: a Wraith rams the rocket', '🎯', 'rocket go air; rocket launch now; wait 8; fly wraith agl 1500 target rocket in 20', 'chaos'],
];
for (const [id, label, icon, command, tab] of GOD)
  registerGodItem({ id, tab, section: 'Launch site', label, icon, feature: NAME, kind: 'button', onPress: godRun(command), command });

registerCodex({
  id: 'S12',
  title: 'Rocket launch site',
  pitch:
    'A rocket launches every few minutes. Meet it halfway. In the red desert stands a launch complex: a 140 m service tower with swing arms, a tank farm, a 160 m stacking hall, ' +
    'stands full of people and, on the pad, a 110 m three-stage Aurora rocket venting white vapour. Within 20 km a countdown appears on your HUD; then ignition, a steam cloud ' +
    'that swallows the pad and a column of fire climbing into the sky. Ram it in flight and it breaks into three burning stages. Blow it up on the pad for the biggest ' +
    'fireball in the game: the tower peels apart, the tank farm chains, stage 2 skids across the desert as a spinning torch and burning debris rains for 20 seconds.',
  category: 'Places',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab ▸ Teleport ▸ Launch site (viewing stand / 2 km up beside the pad) · Tab ▸ World ▸ Launch site ▸ Launch now · Tab ▸ Chaos ▸ Launch site ▸ Pad apocalypse · fire at the rocket (J / left mouse): 800 damage blows it up',
    pad: 'GOD ▸ Teleport ▸ Launch site · GOD ▸ Chaos ▸ Launch site · FIRE at the rocket',
    phone: '☰ GOD ▸ Teleport ▸ Launch site · 🚀 pin with the countdown on the Map · tap the 🚀 countdown chip to fly to the stands',
  },
  tryIt: 'rocket go air; rocket launch now; wait 8; fly wraith agl 1200 target rocket in 20',
});

registerAgentState(NAME, () => {
  if (!sys) return null;
  const k = sys.known(60000)[0];
  return {
    ...sys.stats,
    nearest: k ? { id: `rocket-${k.site.key}`, name: k.site.name, dist: Math.round(k.dist), next: Math.ceil(nextLaunch(k.site)), state: stateOf(k.site) } : null,
  };
});
