/**
 * B20 · Clockwork plains (T4) — the live module of the def src/terrain/biomes/defs/b20-clockwork.ts (Codex 'B20').
 * North-west in the fantasy ring the ground is a machine: this module draws and drives the mechanisms of the pure
 * layout src/terrain/gen/mechanisms.ts (mechanisms.ts), runs the overclock cascade (overclock.ts), the strike of twelve,
 * signals, vents and sounds (system.ts). Feature `clockwork` = `ctx.features.clockwork`.
 */
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { CW, MK, tipRadius, type Mech } from '../../terrain/gen/mechanisms';
import { CC } from './config';
import { pendDims, pistonDims } from './kit';
import { NAME, type Rec } from './mechanisms';
import { ClockworkSystem } from './system';

declare module '../../game/features' {
  interface FeatureMap {
    clockwork: ClockworkSystem;
  }
}

let sys: ClockworkSystem | null = null;
registerFeature({ name: NAME, ids: ['B20'], slot: 'postVehicle', order: 10, create: (ctx) => (sys = new ClockworkSystem(ctx)) });

// ─────────────────────────────── helpers ───────────────────────────────

const deg = (dx: number, dz: number) => (((Math.atan2(dx, -dz) * 180) / Math.PI) % 360 + 360) % 360;
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

function say(ctx: GameContext, text: string): void {
  ctx.events.emit('toast', { text: text.startsWith('error: ') ? text.slice(7) : text });
}

const isLm = (lm: string) => (_k: number, l: string) => l === lm;
const isKind = (kind: number) => (k: number) => k === kind;

/** Point along / across a mechanism (u forward, v across), ABSOLUTE. */
function along(m: Mech, u: number, v = 0): { x: number; z: number } {
  return { x: m.ax + Math.sin(m.yaw) * u + Math.cos(m.yaw) * v, z: m.az + Math.cos(m.yaw) * u - Math.sin(m.yaw) * v };
}

function asWords(w: string[], def: 'car' | 'air'): string {
  if (w.includes('air') || w.includes('jet') || w.includes('plane') || w.includes('viper')) return 'air';
  if (w.includes('hero')) return 'hero';
  if (w.includes('car') || w.includes('drive')) return 'car';
  return def;
}

/** Teleport to an ABSOLUTE point facing a heading: car on the ground, air = a jet at agl, hero = flying hero. */
function go(ctx: GameContext, x: number, z: number, heading: number, how: string, agl = 260, y?: number): string {
  if (how === 'air') return ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${Math.round(agl)} heading ${Math.round(heading)} speed 120 as plane.viper`);
  if (how === 'hero') return ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl 40 heading ${Math.round(heading)} as hero`);
  const ys = y !== undefined ? ` y ${y.toFixed(1)}` : '';
  return ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} exact${ys} heading ${Math.round(heading)} as car`);
}

// ─────────────────────────────── commands ───────────────────────────────

const DOC_CLOCKWORK =
  "clockwork [status | go [air|car] | tower | orrery | gearbridge | cogwheel | fell [toward] | strike | restore] — B20 Clockwork plains (ring 3, north-west): status; go = above the nearest landmark (air, default) or beside it (car); tower / orrery / gearbridge / cogwheel = fly to that landmark (car = drive up to it); fell = the nearest clock tower topples (away from you; toward = at you), lands with a clang and spills rolling brass gears (weapons bring towers down too); strike = the strike of twelve now (every bell rings, every piston fires, the ground shakes, loose cars hop, a ring of steam); restore = seized / broken mechanisms run again, the runaway wheel back in its slot";

function clockworkCmd(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the clockwork plains are not running';
  const sub = args[0] ?? 'status';
  const w = args.slice(1);
  if (sub === 'status' || sub === 'info') return JSON.stringify(S.status());
  if (sub === 'restore' || sub === 'repair') {
    S.restore();
    return '⚙️ every gear has its teeth back, every piston and bridge runs, the runaway wheel is back in its slot';
  }
  if (sub === 'fell' || sub === 'topple' || sub === 'collapse') {
    if (!S.mech.isActive) return 'error: no clockwork plains near (clockwork tower car first)';
    return S.fellNearest(w.includes('toward') || w.includes('towards') || w.includes('me'));
  }
  if (sub === 'strike' || sub === 'twelve' || sub === 'noon' || sub === 'midnight') {
    if (!S.near) return 'error: no clockwork plains near (clockwork go first)';
    const h = ctx.env.clockHours ?? 12;
    const r = S.strike(h > 6 && h < 18 ? 12 : 0);
    return `🕛 the strike of twelve: ${r.towers} clock towers chime, ${r.pistons} pistons fire at once, the ground shakes`;
  }
  const how = asWords(w, sub === 'go' ? 'air' : 'air');
  const lmOf: Record<string, string> = { tower: 'clock', clock: 'clock', orrery: 'orrery', gearbridge: 'gearbridge', bridge: 'gearbridge', mainspring: 'mainspring', pendulumroad: 'pendulumroad' };
  if (sub === 'go' || sub === 'goto' || lmOf[sub]) {
    const want = lmOf[sub];
    const r = want ? S.find((q) => q.m.lm === want, true, isLm(want)) : S.find((q) => q.m.lm !== '' && q.m.kind !== MK.road, true, (k, lm) => lm !== '' && k !== MK.road);
    if (!r) return `error: no ${want ?? 'clockwork landmark'} within reach (biome go clockwork)`;
    const m = r.m;
    const back = how === 'air' ? 1600 : 380;
    const p = along(m, -back, back * 0.35);
    const rep = go(ctx, p.x, p.z, deg(m.ax - p.x, m.az - p.z), how, m.kind === MK.clock ? m.r * 0.7 : 260);
    return rep.startsWith('error') ? rep : `⚙️ ${m.name || 'the clockwork'}: ${describe(m)} · ${rep}`;
  }
  if (sub === 'cogwheel' || sub === 'wheel') {
    const r = S.find((q) => q.m.kind === MK.cogwheel && q.m.r > 100, false, (k) => k === MK.cogwheel);
    if (!r) return 'error: no upright cogwheel within reach';
    const m = r.m;
    const p = along(m, 0, -(m.r * 2.2 + 200));
    const rep = go(ctx, p.x, p.z, deg(m.ax - p.x, m.az - p.z), how, m.r * 0.8);
    return rep.startsWith('error') ? rep : `⚙️ an upright cogwheel ${Math.round(m.r * 2)} m across, half out of its slot, teeth rolling through · ${rep}`;
  }
  return `error: clockwork ${sub}? (${DOC_CLOCKWORK})`;
}

function describe(m: Mech): string {
  switch (m.lm) {
    case 'clock':
      return `a ${Math.round(m.r)} m clock tower whose hands show the game time; at 12:00 every tower strikes`;
    case 'mainspring':
      return 'a 200 m coiled spring: shoot it and every mechanism within 5 km overclocks × 3';
    case 'orrery':
      return 'brass planets on arms 400 m wide, turning over the plain';
    case 'gearbridge':
      return 'a steel road across five meshing 140 m turntables';
    case 'pendulumroad':
      return 'a 1.6 km steel road under six swinging 200–280 m pendulums';
    default:
      return 'giant gears, pistons and pendulums';
  }
}

const DOC_PENDULUM = 'pendulum go [car|air|hero] — the nearest Pendulum Road (else a lone pendulum gate): a car (default) on its steel road 200 m before the first gate, facing along it: six bobs 30–45 m across swing over the lane at up to 45 m/s; the signal lamps on the arches go green when the gap is safe. Time it or get swatted (gas; turbo on).';

function pendulumCmd(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the clockwork plains are not running';
  const w = args[0] === 'go' || args[0] === 'goto' ? args.slice(1) : args;
  const how = asWords(w, 'car');
  // the road of a Pendulum Road landmark first, else a regular pendulum's road
  let road = S.find((q) => q.m.kind === MK.road && q.m.lm === 'pendulumroad', true, (k, lm) => k === MK.road && lm === 'pendulumroad');
  let start = -800;
  if (!road) {
    road = S.find((q) => q.m.kind === MK.road && !!q.m.marks && q.m.marks.length === 1, false, (k) => k === MK.road);
    start = -300;
  }
  if (!road) return 'error: no pendulum within reach (biome go clockwork)';
  const m = road.m;
  S.mech.setActive(true);
  const p = along(m, start, -CW.roadHalf * 0.4);
  const rep = go(ctx, p.x, p.z, deg(Math.sin(m.yaw), Math.cos(m.yaw)), how, 160);
  if (rep.startsWith('error')) return rep;
  const nd = S.mech.nextDown(along(m, start + 260).x, along(m, start + 260).z);
  return `⚙️ ${m.lm === 'pendulumroad' ? 'Pendulum Road: six gates over 1.6 km' : 'a pendulum gate ahead'}${nd ? ` · the first bob sweeps the lane in ${nd.s.toFixed(1)} s` : ''} · ${rep}`;
}

const DOC_MAINSPRING = 'mainspring go [car|air|hero] — the nearest Mainspring (a 200 m coiled steel spring on a brass drum): a car 420 m out facing it (default). Shoot it (any weapon) or run `overclock`: every mechanism within 5 km speeds up × 3 for 30 s, then the cascade failure.';

function mainspringCmd(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the clockwork plains are not running';
  const w = args[0] === 'go' || args[0] === 'goto' ? args.slice(1) : args;
  const how = asWords(w, 'car');
  const r = S.find((q) => q.m.kind === MK.mainspring, true, isLm('mainspring'));
  if (!r) return 'error: no Mainspring within reach (biome go clockwork)';
  const m = r.m;
  const back = how === 'air' ? 1400 : 420;
  const p = along(m, -back);
  const rep = go(ctx, p.x, p.z, deg(m.ax - p.x, m.az - p.z), how, 180);
  return rep.startsWith('error') ? rep : `⚙️ the Mainspring, 200 m of coiled steel: shoot it (or 'overclock') · ${rep}`;
}

const DOC_OVERCLOCK = 'overclock [here] — the Mainspring snaps loose (the nearest within 8 km, else right here): every mechanism within 5 km speeds up × 3 over 3 s, glows red-hot and screams; at +30 s the cascade failure races outward: gears shed their teeth (flying debris), pistons jam and burst in steam, drawbridges slam, one upright cogwheel jumps its axle and rolls away across the plain for 60 s; then everything seizes until `clockwork restore`.';

function overclockCmd(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the clockwork plains are not running';
  if (!S.near && !S.mech.isActive) return 'error: no clockwork plains near (clockwork go / biome go clockwork)';
  const f = S.mech.focusAbs();
  let x = f.x;
  let z = f.z;
  let where = 'right here';
  if (!args.includes('here')) {
    const r = S.mech.nearest(f.x, f.z, 8000, (q) => q.m.kind === MK.mainspring);
    if (r) {
      x = r.m.ax;
      z = r.m.az;
      where = `at the Mainspring ${km(len2(x - f.x, z - f.z))} away`;
    }
  }
  const n = S.overclockAt(x, z, where !== 'right here');
  void ctx;
  return `⚙️ OVERCLOCK ${where}: ${n} mechanisms × ${CC.overclockMul}, the cascade failure at +${CC.overclockTime} s (status: clockwork status)`;
}

const DOC_GEARS = 'gears [0..3] — every mechanism of the clockwork plains runs × this (0 = frozen in place, 1 = normal, 3 = triple; god menu → World → Gear speed); no number = the current speed';

function gearsCmd(args: string[]): string {
  const v = parseFloat(args[0] ?? '');
  if (!Number.isFinite(v)) return `⚙️ gear speed × ${CC.gearSpeed}`;
  CC.gearSpeed = Math.max(0, Math.min(3, v));
  return `⚙️ gear speed × ${CC.gearSpeed}${CC.gearSpeed === 0 ? ' (frozen)' : ''}`;
}

const DOC_PHASE = 'phase — seconds until the nearest pendulum bob sweeps the road / the nearest piston head hits its anvil (for timing shots), with its distance';

function phaseCmd(): string {
  const S = sys;
  if (!S) return 'error: the clockwork plains are not running';
  const f = S.mech.focusAbs();
  const r = S.mech.nextDown(f.x, f.z);
  if (!r) return 'error: no pendulum or piston within 3 km';
  return `⏱️ ${r.kind} ${km(r.d)} away: down in ${r.s.toFixed(2)} s`;
}

const DOC_PISTON = 'piston [go [car|air]] | piston bus — go = a car 160 m from the nearest piston press facing it (default); bus = a city bus parked right under the nearest press head (it comes down: the bus is flattened, the piston hisses back up)';

function pistonCmd(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the clockwork plains are not running';
  const r = S.find((q) => q.m.kind === MK.piston, false, isKind(MK.piston));
  if (!r) return 'error: no piston press within reach';
  const m = r.m;
  const D = pistonDims(m.vi);
  if (args[0] === 'bus' || args.includes('bus') || args.includes('car') && args[0] === 'under') {
    const rep = ctx.commands.exec(`spawn ${args.includes('car') ? 'fleet.random' : 'fleet.bus'} at ${Math.round(m.ax)} ${Math.round(m.az)}`);
    const t = S.mech.nextDown(m.ax, m.az);
    return rep.startsWith('error') ? rep : `⚙️ a bus under a ${Math.round(D.r * 2)} m press head${t ? `: it comes down in ${t.s.toFixed(1)} s` : ''} · ${rep}`;
  }
  const w = args[0] === 'go' || args[0] === 'goto' ? args.slice(1) : args;
  const how = asWords(w, 'car');
  const p = along(m, -(D.leg + 140));
  const rep = go(ctx, p.x, p.z, deg(m.ax - p.x, m.az - p.z), how, 140);
  return rep.startsWith('error') ? rep : `⚙️ a piston press: a ${Math.round(D.r * 2)} m head slamming down ${D.stroke} m every ${m.period.toFixed(1)} s ('piston bus' parks a bus under it) · ${rep}`;
}

const DOC_TURNTABLE = 'turntable [go] [car|air] — a car (default) parked on the rim of the nearest big turntable gear (Ø 120–300 m): it turns with the gear; drive off the edge at speed and get flung';

function turntableCmd(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the clockwork plains are not running';
  const w = args[0] === 'go' || args[0] === 'goto' ? args.slice(1) : args;
  const how = asWords(w, 'car');
  const r = S.find((q) => q.m.kind === MK.turntable && q.m.r > 55 && q.m.lm === '', false, isKind(MK.turntable)) ?? S.find((q) => q.m.kind === MK.turntable, false, isKind(MK.turntable));
  if (!r) return 'error: no turntable gear within reach';
  const m = r.m;
  S.mech.prepare(r);
  const rr = m.r * 0.8;
  const x = m.ax + Math.cos(m.yaw) * rr;
  const z = m.az - Math.sin(m.yaw) * rr;
  const rep = how === 'car' ? go(ctx, x, z, deg(Math.sin(m.yaw), Math.cos(m.yaw)), how, 0, r.y + 1.2) : go(ctx, m.ax - Math.sin(m.yaw) * 900, m.az - Math.cos(m.yaw) * 900, deg(Math.sin(m.yaw), Math.cos(m.yaw)), how, 200);
  const rim = Math.abs(m.speed) * tipRadius(m);
  return rep.startsWith('error') ? rep : `⚙️ on a ${Math.round(m.r * 2)} m turntable gear (rim ${rim.toFixed(0)} m/s, meshing ${m.master ? 'with its neighbour' : 'alone'}) · ${rep}`;
}

registerAgentCommand('clockwork', (a, _r, ctx) => clockworkCmd(a, ctx), DOC_CLOCKWORK, { feature: NAME, aliases: ['clockworks'] });
registerAgentCommand('pendulum', (a, _r, ctx) => pendulumCmd(a, ctx), DOC_PENDULUM, { feature: NAME, aliases: ['pendulums'] });
registerAgentCommand('mainspring', (a, _r, ctx) => mainspringCmd(a, ctx), DOC_MAINSPRING, { feature: NAME });
registerAgentCommand('overclock', (a, _r, ctx) => overclockCmd(a, ctx), DOC_OVERCLOCK, { feature: NAME });
registerAgentCommand('gears', (a) => gearsCmd(a), DOC_GEARS, { feature: NAME, aliases: ['gearspeed'] });
registerAgentCommand('phase', () => phaseCmd(), DOC_PHASE, { feature: NAME });
registerAgentCommand('piston', (a, _r, ctx) => pistonCmd(a, ctx), DOC_PISTON, { feature: NAME, aliases: ['pistons'] });
registerAgentCommand('turntable', (a, _r, ctx) => turntableCmd(a, ctx), DOC_TURNTABLE, { feature: NAME, aliases: ['turntables'] });

registerAgentState('clockwork', () => {
  const S = sys;
  if (!S) return null;
  const o = S.oc;
  return { near: S.near, active: S.mech.isActive, gearSpeed: CC.gearSpeed, shown: S.mech.stats.shown, bodies: S.mech.stats.bodies, crushes: S.mech.stats.crushes, overclock: o.state, mul: Math.round(o.mul * 100) / 100, rolling: !!(o.roll && !o.roll.done) };
});

// ─────────────────────────────── places, targets ───────────────────────────────

// ASK-T1-mxr31e5j: answered from the cache; a new region is searched in ctx.tasks steps after the arrival (lazyPlaces)
function* cwPlaceSteps(_ctx: GameContext, ax: number, az: number): PlaceSteps {
  const S = sys;
  const list: PlaceDef[] = [];
  if (!S) return list;
  const f = { x: ax, z: az };
  const LMS: [string, string, string, string, string, number, number, boolean][] = [
    ['pendulumroad', 'pendulum-road', 'Pendulum Road', '🕰️', 'A 1.6 km steel road under six swinging pendulums 200–280 m long. Watch the signal lamps, floor it, time the gaps.', 0, 2, true],
    ['mainspring', 'mainspring', 'The Mainspring', '🌀', 'A 200 m coiled steel spring. Shoot it: every mechanism within 5 km overclocks × 3, then fails in a cascade.', 600, 120, false],
    ['clock', 'clock-tower', 'Clock Tower', '🕰️', 'A 300 m clock tower whose hands show the game time. At 12:00 every tower strikes and every piston fires.', 900, 220, false],
    ['orrery', 'orrery', 'The Orrery', '🪐', 'Brass planets on arms 400 m wide, turning over the plain. Fly between them.', 900, 140, false],
    ['gearbridge', 'gear-bridge', 'Gear Bridge', '⚙️', 'A steel road across five meshing 140 m turntables: each one turns the other way.', 650, 3, false],
  ];
  for (const [lm, id, label, icon, blurb, back, agl, roadStart] of LMS) {
    let r: ReturnType<typeof S.find> = null;
    try {
      r = yield* S.findJob((q) => q.m.lm === lm && (lm === 'pendulumroad' ? q.m.kind === MK.road : true), true, (k, l) => l === lm && (lm === 'pendulumroad' ? k === MK.road : true), f);
    } catch {
      r = null; // no terrain yet
    }
    if (!r) continue;
    const m = r.m;
    const p = roadStart ? along(m, -800) : along(m, -back, back * 0.3);
    const heading = roadStart ? deg(Math.sin(m.yaw), Math.cos(m.yaw)) : deg(m.ax - p.x, m.az - p.z);
    list.push({ id: `clockwork.${id}`, name: `Clockwork plains · ${label}`, icon, category: 'biome', feature: NAME, ax: p.x, az: p.z, ring: 3, blurb, arrive: { agl, heading: Math.round(heading) } });
  }
  return list;
}
registerPlace(lazyPlaces({ feature: NAME, reuse: 10000, ready: (ctx) => !!sys && !!ctx.terrain?.findBiome, steps: cwPlaceSteps }));

const TARGET_LM: Record<string, string> = { mainspring: 'mainspring', spring: 'mainspring', orrery: 'orrery', clocktower: 'clock', gearbridge: 'gearbridge' };
const TARGET_KIND: Record<string, number> = { pendulum: MK.pendulum, piston: MK.piston, turntable: MK.turntable, cogwheel: MK.cogwheel, drawbridge: MK.drawbridge };

registerTargetProvider((words) => {
  const S = sys;
  if (!S || !words.length) return null;
  let w0 = words[0];
  if (w0 === 'clock' && (words[1] === 'tower' || S.near)) w0 = 'clocktower';
  if (w0 === 'gear' && words[1] === 'bridge') w0 = 'gearbridge';
  const lm = TARGET_LM[w0];
  if (lm) {
    const r = S.find((q) => q.m.lm === lm && q.m.kind !== MK.road, true, (k, l) => l === lm && k !== MK.road);
    return r ? { x: r.m.ax, z: r.m.az, name: r.m.name || lm } : null;
  }
  const k = TARGET_KIND[w0];
  if (k !== undefined && (S.near || S.mech.isActive)) {
    const r = S.find((q) => q.m.kind === k, false, isKind(k));
    return r ? { x: r.m.ax, z: r.m.az, name: `the ${w0}` } : null;
  }
  return null;
}, NAME);

registerAimProvider((ax, az) => {
  const S = sys;
  if (!S || !S.mech.isActive) return null;
  const r = S.mech.nearest(ax, az, 260, (q) => q.m.kind === MK.mainspring || q.m.kind === MK.clock || q.m.kind === MK.orrery || (q.m.kind === MK.cogwheel && q.m.r > 80) || q.m.kind === MK.pendulum);
  if (!r) return null;
  const m = r.m;
  switch (m.kind) {
    case MK.mainspring:
      return r.y + m.r * 0.5;
    case MK.clock:
      return r.y + m.r * 0.81;
    case MK.orrery:
      return r.y + 120;
    case MK.cogwheel:
      return r.y + m.r * 0.6;
    case MK.pendulum:
      return r.y + pendDims(m.vi).pivot * 0.5;
  }
  return null;
}, NAME);

// ─────────────────────────────── god menu, Codex ───────────────────────────────

registerGodItem({
  id: 'clockwork.gearspeed',
  tab: 'world',
  section: 'Clockwork plains',
  label: 'Gear speed',
  icon: '⚙️',
  feature: NAME,
  kind: 'slider',
  min: 0,
  max: 3,
  step: 0.25,
  get: () => CC.gearSpeed,
  set: (v) => {
    CC.gearSpeed = Math.max(0, Math.min(3, Number(v) || 0));
  },
  command: 'gears 2',
});

const GOD: { id: string; label: string; icon: string; command: string }[] = [
  { id: 'clockwork.fly', label: 'Fly over the clockwork plains', icon: '⚙️', command: 'clockwork go air' },
  { id: 'clockwork.pendulum', label: 'Pendulum dash (car)', icon: '🕰️', command: 'pendulum go car' },
  { id: 'clockwork.turntable', label: 'Ride a turntable gear', icon: '🔄', command: 'turntable go car' },
  { id: 'clockwork.piston', label: 'Park a bus under a piston', icon: '🚌', command: 'piston bus' },
  { id: 'clockwork.mainspring', label: 'Drive to the Mainspring', icon: '🌀', command: 'mainspring go car' },
  { id: 'clockwork.overclock', label: 'OVERCLOCK (× 3, then the cascade)', icon: '🔥', command: 'overclock' },
  { id: 'clockwork.strike', label: 'The strike of twelve', icon: '🕛', command: 'clockwork strike' },
  { id: 'clockwork.tower', label: 'Fly to the Clock Tower', icon: '🕰️', command: 'clockwork tower' },
  { id: 'clockwork.orrery', label: 'Fly to the Orrery', icon: '🪐', command: 'clockwork orrery' },
  { id: 'clockwork.fell', label: 'Topple the nearest clock tower', icon: '🕰️', command: 'clockwork fell' },
  { id: 'clockwork.restore', label: 'Restore the clockwork', icon: '♻️', command: 'clockwork restore' },
];
for (const g of GOD) {
  registerGodItem({
    id: g.id,
    tab: 'chaos',
    section: 'Clockwork plains',
    label: g.label,
    icon: g.icon,
    feature: NAME,
    kind: 'button',
    command: g.command,
    onPress: () => {
      const ctx = sys?.ctx;
      if (ctx) say(ctx, ctx.commands.exec(g.command));
    },
  });
}

registerCodex({
  id: 'B20',
  title: 'Clockwork plains',
  pitch:
    "A land of giant turning gears, pistons and pendulums: time it or get crushed. North-west in the fantasy ring the ground is a machine under a golden steam haze. Brass turntable gears up to 300 m across turn in the plain, meshing with a neighbour that turns the other way: park on one and it carries you round, drive off the rim and it flings you. Upright cogwheels up to 400 m tall rise half out of slots in the ground, their teeth grinding anything that falls in. Piston presses as wide as houses slam down on their anvils every few seconds (park a bus under one), pendulums 300 m long swing their 40 m bobs across the steel roads at 45 m/s (signal lamps on the arches go green when the gap is safe), drawbridges lift every minute over mechanical canyons (hit one as it rises: a ramp jump). Clock towers 300 m tall show the real game time, lamps glow at night, steam vents hiss. Everything breaks: blast a gear and its teeth fly, a press bursts and jams, a pendulum rod snaps and its huge brass bob rolls away, a clock tower topples and spills its gears. Shoot the Mainspring, a 200 m coiled spring, and everything within 5 km OVERCLOCKS × 3: gears glow red-hot and scream, pendulums whip, and 30 s later the cascade failure: teeth shear off and fly, pistons burst in steam, drawbridges slam, a giant cogwheel jumps its axle and rolls away across the plain crushing everything in its path, then the whole machine seizes. At 12:00 and 00:00 every clock tower chimes and every piston fires at once: the ground shakes and loose cars hop.",
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Clockwork plains, or Places → Pendulum Road / The Mainspring / Clock Tower / The Orrery / Gear Bridge. Tab → World → Gear speed (0×–3×). Tab → Chaos → Clockwork plains → Pendulum dash / Ride a turntable / OVERCLOCK / The strike of twelve. Shoot the Mainspring with any weapon to overclock.',
    pad: 'GOD → Teleport → Places → Pendulum Road · GOD → World → Gear speed · GOD → Chaos → Clockwork plains.',
    phone: '☰ GOD → Teleport → Places → Pendulum Road · ☰ → World → Gear speed · ☰ → Chaos → Clockwork plains.',
  },
  tryIt: 'time 11:59; mainspring go; overclock',
});

void (null as unknown as Rec);
