/**
 * S10 · Theme park (feature `themepark`, slot postVehicle): a funfair on the edge of a town (S01 lattice type
 * `place.themepark`, gen.ts) with a 1.1 km roller coaster (lift hill 60 m, drop, vertical loop, three airtime hills,
 * helix; 6 cars × 4 screaming riders), a 70 m ferris wheel that breaks loose and rolls through town, a 90 m drop
 * tower, a carousel, food stalls and three giant inflatable mascots (Bloop, Sunny, Pip) on their tethers.
 * Engine: ParkSystem.ts (+ Park.ts, Coaster.ts, Wheel.ts, Tower.ts, Carousel.ts, Mascots.ts, parts.ts, sound.ts).
 * Public API: ctx.features.themepark. Commands: `park`, `coaster`, `wheel`, `mascot`, `ride`, `carousel`, `droptower`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { CommandTarget } from '../../game/commands';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { guaranteedStructureSites, siteByKey } from '../structures/lattice';
import { registerStructureBuilder } from '../structures/Streamer';
import type { StructureSite } from '../structures/types';
import { PARK } from './config';
import { LAYOUT, PARK_TYPE, parkSitesInRect } from './gen';
import type { Park } from './Park';
import { ParkSystem, type ThemeParkApi } from './ParkSystem';

const NAME = 'themepark';

declare module '../../game/features' {
  interface FeatureMap {
    themepark: ThemeParkApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** S10: a coaster train left the rails (speed m/s, LOCAL position). */
    'themepark.derail': { key: string; speed: number; position: THREE.Vector3 };
    /** S10: the ferris wheel broke loose / came down (LOCAL position). */
    'themepark.wheel': { key: string; state: 'rolling' | 'fallen'; position: THREE.Vector3 };
    /** S10: a mascot slipped free / deflates / flopped. */
    'themepark.mascot': { key: string; name: string; state: string };
  }
}

let sys: ParkSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['S10'],
  slot: 'postVehicle',
  create(ctx) {
    gctx = ctx;
    sys = new ParkSystem(ctx);
    ctx.features.themepark = sys;
    return sys;
  },
});

registerStructureBuilder(PARK_TYPE, {
  viewDistance: () => (sys ? PARK.view * (gctx?.quality.level === 'low' ? PARK.lowMul : 1) : 0),
  build: (site: StructureSite) => (sys ? sys.build(site) : none()),
});

function* none(): Generator<void, null, void> {
  return null;
}

// ─────────────────────────────── helpers ───────────────────────────────
const focusAbs = (ctx: GameContext) => {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  return { x: f.x + ctx.origin.offset.x, z: f.z + ctx.origin.offset.z };
};
const fmtKm = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

/** Known park sites around the focus (cachedOnly), nearest first. */
function known(ctx: GameContext, r = 80000): { site: StructureSite; dist: number }[] {
  const f = focusAbs(ctx);
  let list: StructureSite[] = [];
  try {
    list = parkSitesInRect(f.x - r, f.z - r, f.x + r, f.z + r, [], true);
    const seen = new Set(list.map((s) => s.key));
    for (const g of guaranteedStructureSites()) if (g.type === PARK_TYPE && !seen.has(g.key)) list.push(g);
  } catch {
    return [];
  }
  return list.map((site) => ({ site, dist: Math.sqrt((site.ax - f.x) ** 2 + (site.az - f.z) ** 2) })).sort((a, b) => a.dist - b.dist);
}

function resolve(ctx: GameContext, words: readonly string[]): { site: StructureSite; dist: number } | null {
  const q = words.join(' ').trim().toLowerCase().replace(/^the /, '').replace(/^nearest /, '');
  const all = known(ctx);
  if (!q || q === 'park' || q === 'theme park' || q === 'funfair') return all[0] ?? null;
  const id = q.replace(/^park-/, '');
  const exact = all.find((e) => e.site.key === id);
  if (exact) return exact;
  const byName = all.find((e) => e.site.name.toLowerCase().includes(q));
  if (byName) return byName;
  try {
    const s = siteByKey(id);
    if (s && s.type === PARK_TYPE) {
      const f = focusAbs(ctx);
      return { site: s, dist: Math.sqrt((s.ax - f.x) ** 2 + (s.az - f.z) ** 2) };
    }
  } catch {
    /* not a key */
  }
  return null;
}

function siteAbs(s: StructureSite, x: number, z: number): { x: number; z: number } {
  const c = Math.cos(s.yaw), n = Math.sin(s.yaw);
  return { x: s.ax + x * c + z * n, z: s.az - x * n + z * c };
}

function siteHeading(s: StructureSite, dx: number, dz: number): number {
  const c = Math.cos(s.yaw), n = Math.sin(s.yaw);
  const wx = dx * c + dz * n, wz = -dx * n + dz * c;
  return ((Math.atan2(wx, -wz) * 180) / Math.PI + 360) % 360;
}

/** Arrival spots (site frame point + facing). */
const ARRIVE: Record<string, { x: number; z: number; dx: number; dz: number }> = {
  gate: { x: 0, z: 128, dx: 0, dz: -1 },
  coaster: { x: 4, z: -8, dx: 0, dz: -1 },
  wheel: { x: -40, z: 92, dx: -1, dz: 0 },
  tower: { x: 60, z: 92, dx: 1, dz: -0.6 },
  carousel: { x: 0, z: 88, dx: 0, dz: -1 },
  loop: { x: -20, z: -95, dx: -0.6, dz: -1 },
};

const nearestPark = (): Park | null => sys?.live()[0]?.park ?? null;

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'park — theme parks near you: id, distance, coaster (lap, speed), wheel (attached / rolling + metres travelled), mascots · ' +
  'park go [id] [coaster|wheel|tower|carousel|loop|air] — teleport (default: inside the gate; wait ~4 s for it to build) · park reset · park info · ' +
  'coaster [derail now|loop] — loop: the train at 120 km/h, the track before the loop breaks, cars + riders fly · ' +
  'ride coaster|wheel|off — on-board camera (F at the station / the wheel; F again steps off) · ' +
  'wheel [free|watch] — free: it breaks off its axle and rolls out of the park, through town · watch: follow it for 40 s · ' +
  'mascot [free|pop] <1-3|Bloop|Sunny|Pip|all> — free: slips its tethers and drifts up with the wind · pop: a 4 s squealing deflate flight onto the carousel · ' +
  'carousel mad — spin it up until the horses fly · droptower topple — shoot its base section · ' +
  'targets: target park / coaster / loop / ferris wheel / drop tower / carousel / mascot / bloop / sunny / pip';

function listParks(ctx: GameContext): string {
  const all = known(ctx);
  if (!all.length) return 'no theme park known yet within 80 km (the scan is still settling: try again in a few seconds)';
  return all
    .slice(0, 4)
    .map((e) => {
      const live = sys?.parks.get(e.site.key);
      return `🎡 park-${e.site.key} · ${e.site.name} · ${fmtKm(e.dist)} · ${live ? live.state() : 'not loaded'}`;
    })
    .join('\n');
}

function goPark(ctx: GameContext, words: string[]): string {
  const tp = ctx.features.teleport;
  if (!tp) return 'error: teleport is off (?no=teleport)';
  const air = words.includes('air') || words.includes('sky');
  const spot = words.find((w) => ARRIVE[w] && w !== 'gate') ?? 'gate';
  const rest = words.filter((w) => w !== 'air' && w !== 'sky' && !ARRIVE[w]);
  const e = resolve(ctx, rest);
  if (!e) return `error: no theme park known within 80 km (park)`;
  const s = e.site;
  if (air) {
    const a = s.yaw + 0.5;
    const x = s.ax + Math.sin(a) * 650, z = s.az + Math.cos(a) * 650;
    const heading = ((Math.atan2(s.ax - x, -(s.az - z)) * 180) / Math.PI + 360) % 360;
    return tp.go({ name: s.name, icon: '🎡', ax: x, az: z, heading }, { alt: 220, heading });
  }
  const A = ARRIVE[spot];
  const p = siteAbs(s, A.x, A.z);
  const heading = siteHeading(s, A.dx, A.dz);
  return tp.go({ name: s.name, icon: '🎡', ax: p.x, az: p.z, ay: s.ay, heading }, { alt: 'ground', heading, exact: true, y: s.ay });
}

function needPark(): Park | string {
  const p = nearestPark();
  if (!p) return 'error: no theme park loaded near you (park go, then wait ~4 s)';
  return p;
}

function cmd(args: string[], raw: string, ctx: GameContext): string {
  if (!sys) return 'error: the theme park is off (?no=themepark)';
  const head = (raw.trim().split(/\s+/)[0] ?? '').toLowerCase();
  const a0 = (args[0] ?? '').toLowerCase();
  const rest = args.slice(1);
  if (head === 'coaster') {
    const p = needPark();
    if (typeof p === 'string') return p;
    if (a0 === 'derail' || a0 === 'crash') return p.coaster.derailCmd(rest[0] === 'loop' ? 'loop' : 'now');
    if (a0 === 'ride' || a0 === 'board') return sys.ride('coaster', p);
    if (a0 === 'relaunch') {
      p.coaster.relaunch();
      return `🎢 a fresh train leaves the ${p.name} station`;
    }
    return `🎢 ${p.name} coaster: ${p.coaster.state()} · ${JSON.stringify(p.coaster.info())}`;
  }
  if (head === 'wheel') {
    const p = needPark();
    if (typeof p === 'string') return p;
    if (a0 === 'free' || a0 === 'roll' || a0 === 'loose') {
      if (!p.wheel.free(null)) return `the ${p.name} wheel is already ${p.wheel.phase} (park reset)`;
      return `🎡 ${p.name}: the ferris wheel broke off its axle and is rolling${rest.includes('watch') ? ` · ${sys.watchWheel(p)}` : ' (wheel watch to follow it)'}`;
    }
    if (a0 === 'watch' || a0 === 'follow') return sys.watchWheel(p, parseFloat(rest[0] ?? '') || 40);
    if (a0 === 'ride' || a0 === 'board') return sys.ride('wheel', p);
    return `🎡 ${p.name} wheel: ${p.wheel.state()} · ${JSON.stringify(p.wheel.info())}`;
  }
  if (head === 'mascot' || head === 'mascots') {
    const p = needPark();
    if (typeof p === 'string') return p;
    const act = a0 === 'free' || a0 === 'release' ? 'free' : a0 === 'pop' || a0 === 'shoot' || a0 === 'deflate' ? 'pop' : '';
    if (!act) return `🎈 ${p.name}: ${p.mascots.state()} (mascot free|pop <1-3|name|all>)`;
    const list = p.mascots.find(rest.join(' ') || '1');
    if (!list.length) return 'error: no such mascot (1-3, Bloop, Sunny, Pip, all)';
    let n = 0;
    for (const m of list) if (act === 'free' ? p.mascots.free(m) : p.mascots.deflate(m)) n++;
    return n ? `🎈 ${list.map((m) => m.def.name).join(', ')}: ${act === 'free' ? 'tethers snapped, drifting up with the wind' : 'punctured: squealing deflate flight (it lands on the carousel)'}` : 'nothing to do (already free / deflated: park reset)';
  }
  if (head === 'ride') {
    if (a0 === 'off' || a0 === 'stop' || a0 === 'exit') return sys.leaveRide() ? 'stepped off the ride' : 'not riding';
    const p = needPark();
    if (typeof p === 'string') return p;
    return sys.ride(a0 === 'wheel' || a0 === 'ferris' ? 'wheel' : 'coaster', p);
  }
  if (head === 'carousel') {
    const p = needPark();
    if (typeof p === 'string') return p;
    if (a0 === 'mad' || a0 === 'spin' || a0 === 'fast') {
      p.carousel.goMad(1);
      return `🎠 ${p.name}: the carousel spins up (the horses will fly)`;
    }
    return `🎠 ${p.name} carousel: ${p.carousel.state()}`;
  }
  if (head === 'droptower') {
    const p = needPark();
    if (typeof p === 'string') return p;
    if (a0 === 'topple' || a0 === 'break' || a0 === 'fall') {
      const T = LAYOUT.tower;
      const pos = p.toLocal(T.x, 6, T.z, new THREE.Vector3());
      ctx.damage?.apply({ position: pos, radius: 5, impulse: 3e6, kind: 'explosion', damage: 4000, source: 'themepark.command', legacyEvent: true });
      ctx.fx.explosion(pos, 1.2);
      return `🗼 ${p.name}: a charge at the base of the drop tower`;
    }
    return `🗼 ${p.name} drop tower: ${p.tower.state()}`;
  }
  // park
  switch (a0) {
    case '':
    case 'list':
      return listParks(ctx);
    case 'go':
    case 'teleport':
      return goPark(ctx, rest);
    case 'reset':
    case 'restore':
      return `♻️ ${sys.reset()} park${sys.parks.size === 1 ? '' : 's'} rebuilt (track, wheel, tower, carousel, mascots, stalls)`;
    case 'info': {
      const e = resolve(ctx, rest);
      if (!e) return 'error: no such park (park)';
      const live = sys.parks.get(e.site.key);
      return `🎡 park-${e.site.key} · ${e.site.name} · ${fmtKm(e.dist)} · ring ${e.site.ring} · ${e.site.biome}${live ? ` · ${JSON.stringify(live.stats())}` : ' · not loaded'}`;
    }
    default: {
      const e = resolve(ctx, args);
      if (e) return goPark(ctx, args);
      return `error: ${DOC}`;
    }
  }
}

registerAgentCommand('park', cmd, DOC, { feature: NAME, aliases: ['themepark', 'funfair', 'coaster', 'wheel', 'mascot', 'mascots', 'ride', 'carousel', 'droptower'] });

// ─────────────────────────────── targets ───────────────────────────────
let lastAim: { x: number; y: number; z: number } | null = null;

const TARGET_WORDS: Record<string, string> = {
  park: 'park', 'theme park': 'park', themepark: 'park', funfair: 'park', fairground: 'park', 'amusement park': 'park',
  coaster: 'coaster', 'roller coaster': 'coaster', rollercoaster: 'coaster', 'coaster train': 'coaster',
  loop: 'loop', 'coaster loop': 'loop', 'the loop': 'loop',
  wheel: 'wheel', 'ferris wheel': 'wheel', 'big wheel': 'wheel', ferris: 'wheel',
  'drop tower': 'tower', droptower: 'tower', 'drop-tower': 'tower',
  carousel: 'carousel', 'merry-go-round': 'carousel',
  mascot: 'mascot', 'giant mascot': 'mascot', bloop: 'Bloop', sunny: 'Sunny', pip: 'Pip',
};
/** Generic words: only claimed while a park is loaded near you (other features use them too). */
const GENERIC = new Set(['park', 'wheel', 'loop', 'coaster', 'mascot', 'ferris', 'carousel', 'pip', 'sunny']);

function parkTarget(words: readonly string[], ctx: GameContext): CommandTarget | null {
  const q = words.join(' ').trim().toLowerCase().replace(/^the /, '').replace(/^nearest /, '');
  const what = TARGET_WORDS[q] ?? (q.startsWith('park-') ? 'park' : null);
  if (!what) return null;
  const o = ctx.origin.offset;
  const p = nearestPark();
  if (GENERIC.has(q) && (!p || p.dist > 5000)) return null;
  const v = new THREE.Vector3();
  if (p) {
    let name = p.name;
    if (what === 'coaster') {
      p.coaster.leadPos(v);
      name = `${p.name} coaster train`;
    } else if (what === 'loop') {
      p.coaster.loopPos(v);
      name = `${p.name} coaster loop`;
    } else if (what === 'wheel') {
      p.wheel.hubPos(v);
      name = `${p.name} ferris wheel`;
    } else if (what === 'tower') {
      p.tower.ringPos(v);
      name = `${p.name} drop tower`;
    } else if (what === 'carousel') {
      p.toLocal(LAYOUT.carousel.x, 5, LAYOUT.carousel.z, v);
      name = `${p.name} carousel`;
    } else if (what === 'park') {
      p.toLocal(0, 20, 30, v);
    } else {
      const m = what === 'mascot' ? p.mascots.list.find((x) => x.mode === 'tethered' || x.mode === 'free') : p.mascots.list.find((x) => x.def.name === what);
      if (!m) return null;
      p.mascots.posOf(m, v);
      name = `${m.def.name} (${p.name})`;
    }
    lastAim = { x: v.x + o.x, y: v.y, z: v.z + o.z };
    return { x: lastAim.x, z: lastAim.z, name };
  }
  // not loaded: the site centre of the nearest park
  const e = q.startsWith('park-') ? resolve(ctx, [q]) : known(ctx)[0];
  if (!e) return null;
  lastAim = { x: e.site.ax, y: e.site.ay + (what === 'wheel' ? LAYOUT.wheel.hubY : 15), z: e.site.az };
  const w = what === 'wheel' ? siteAbs(e.site, LAYOUT.wheel.x, LAYOUT.wheel.z) : { x: e.site.ax, z: e.site.az };
  lastAim.x = w.x;
  lastAim.z = w.z;
  return { x: w.x, z: w.z, name: e.site.name };
}

registerTargetProvider((words, ctx) => {
  try {
    return parkTarget(words, ctx);
  } catch {
    return null;
  }
}, NAME);

registerAimProvider((ax, az) => {
  const l = lastAim;
  if (l && Math.abs(l.x - ax) < 30 && Math.abs(l.z - az) < 30) return l.y;
  return null;
}, NAME);

// ─────────────────────────────── places ───────────────────────────────
const placeCache = { t: -1e9, list: [] as PlaceDef[] };
registerPlace((ctx: GameContext): PlaceDef[] => {
  if (!sys || !ctx.origin) return [];
  const now = performance.now();
  if (now - placeCache.t < 2500) return placeCache.list;
  const out: PlaceDef[] = [];
  for (const e of known(ctx).slice(0, 4)) {
    const s = e.site;
    const A = ARRIVE.gate;
    const p = siteAbs(s, A.x, A.z);
    out.push({
      id: `park-${s.key}`, name: s.name, icon: '🎡', category: 'site', feature: NAME,
      ax: p.x, az: p.z, ay: s.ay, yaw: s.yaw, ring: s.ring,
      arrive: { heading: siteHeading(s, A.dx, A.dz) },
      blurb: 'Theme park · roller coaster with a loop · 70 m ferris wheel · drop tower · giant inflatable mascots',
    });
  }
  placeCache.t = now;
  placeCache.list = out;
  return out;
});

// ─────────────────────────────── god menu ───────────────────────────────
const godRun = (script: string) => () => {
  if (gctx) gctx.commands.run(script);
};
const GOD: [string, 'world' | 'chaos', string, string, string][] = [
  ['themepark.go', 'world', 'Theme park: walk in through the gate', '🎡', 'park go'],
  ['themepark.ride', 'world', 'Ride the roller coaster (front seat)', '🎢', 'park go coaster; wait 5; ride coaster'],
  ['themepark.wheelride', 'world', 'Ride the ferris wheel', '🎡', 'park go wheel; wait 5; ride wheel'],
  ['themepark.reset', 'world', 'Rebuild the theme park', '♻️', 'park reset'],
  ['themepark.derail', 'chaos', 'Coaster: derail at the loop', '🎢', 'park go loop; wait 5; coaster derail loop'],
  ['themepark.wheel', 'chaos', 'Runaway ferris wheel (follow it)', '🎡', 'park go wheel; wait 5; wheel free; wheel watch'],
  ['themepark.pop', 'chaos', 'Pop a giant mascot', '🎈', 'park go; wait 5; mascot pop 1'],
  ['themepark.free', 'chaos', 'Let the mascots escape', '🎈', 'park go; wait 5; mascot free all'],
  ['themepark.carousel', 'chaos', 'Carousel goes wild', '🎠', 'park go carousel; wait 5; carousel mad'],
];
for (const [id, tab, label, icon, script] of GOD) registerGodItem({ id, tab, section: 'Theme park', label, icon, feature: NAME, kind: 'button', onPress: godRun(script), command: script });

registerCodex({
  id: 'S10',
  title: 'Theme park',
  pitch:
    'Rides that come off their rails. A colourful funfair on the edge of town: a 1.1 km roller coaster with a 60 m lift hill, a vertical loop and a helix, ' +
    'its train full of screaming riders; a 70 m ferris wheel; a 90 m drop tower; a carousel; and three giant inflatable mascots (Bloop, Sunny and Pip) bobbing on their tethers. ' +
    'Shoot the track before the loop and the train flies off at 120 km/h. Clip the wheel\'s hub and it rolls out of the park, through town, gondolas flying off. ' +
    'Hit a mascot\'s tether and it drifts away; shoot it and it squeals around the park deflating, then flops onto the carousel, which spins up until the horses fly.',
  category: 'Places',
  feature: NAME,
  controls: {
    pc: 'F at the coaster station or the ferris wheel boards it (on-board camera), F again steps off. Tab ▸ Teleport ▸ Theme park · Tab ▸ Chaos ▸ Theme park',
    pad: 'INTERACT at the station / the wheel boards it, INTERACT again steps off · GOD ▸ Teleport ▸ Theme park',
    phone: 'RIDE button at the station / the wheel · ☰ GOD ▸ Teleport ▸ Theme park · 🎡 pin on the Map',
  },
  tryIt: 'park go coaster; wait 5; ride coaster',
});

registerAgentState(NAME, () => {
  if (!sys) return null;
  const live = sys.live().slice(0, 2).map((e) => ({ id: `park-${e.park.key}`, name: e.park.name, ...e.park.stats() }));
  return { ...sys.stats, riding: sys.riding, live };
});
