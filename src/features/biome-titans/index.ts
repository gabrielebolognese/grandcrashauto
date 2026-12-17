/**
 * B16 · Titan trees (feature `titans`, folder biome-titans = the def's `live` module). Due north at 300–700 km: a
 * forest of 2–4 km trees on buttress roots, limbs a kilometre long, canopy cities on decks around the trunks and along
 * the limbs, a branch airstrip on a flattened limb. Fell one (bombs / nuke at the base, or `titans fell`): 30 s of
 * fall, the city sliding off its decks, a dust wall, and the next titan in its path goes too. Snap a limb (a jumbo,
 * a big missile, `limb snap`). The forest floor is the def (src/terrain/biomes/defs/b16-titans.ts); the pure lattice
 * and geometry kit live in src/terrain/titans. Commands: `titans`, `titan`, `limb`, `canopy`. Places: Canopy City,
 * Branch Airstrip, Titan Floor, The Eldest. Codex B16. State: gca.json().features.titans.
 */
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, type PlaceDef } from '../../game/registry';
import { CONFIG } from '../../config';
import { baseHeight } from '../../terrain/gen/height';
import { titanLayout, titansInRect, titansPossibleInRect, type TitanSite } from '../../terrain/titans/gen';
import { headingOfYaw, RUNWAYS, SITE_SIZE } from '../../world/gen/airportSite';
import { externalSitesInRect, registerAirportSource, type AirportSite } from '../airports/gen';
import { titanRoadKnown, type RoadPath } from '../../terrain/titans/road';
import { compass, TitansSystem } from './Titans';
import { KIND_ICON, KIND_LABEL, kindOfWord } from './lmSystem';
import { KIND_BRIDGE, KIND_GATE, KIND_STUMP, LANDMARK_KINDS, type LandmarkKind } from '../../terrain/titans/landmarks';
import type { TitanLandmarkSite } from '../../terrain/titans/gen';
import { len2 } from '../../core/math';

const NAME = 'titans';

declare module '../../game/features' {
  interface FeatureMap {
    /** B16: the titan system (list / nearestSite / fell / prepare / restoreAll / state). */
    titans: TitansSystem;
  }
}

let sys: TitansSystem | null = null;
let ctxRef: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['B16'],
  slot: 'postVehicle',
  order: 3,
  create(ctx: GameContext) {
    sys = new TitansSystem(ctx);
    ctxRef = ctx;
    return sys;
  },
});

// ─────────────────────────────── helpers ───────────────────────────────
function focusAbs(ctx: GameContext): { x: number; z: number } {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  return { x: f.x + ctx.origin.offset.x, z: f.z + ctx.origin.offset.z };
}

const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
/** Compass heading (deg, 0 = north = −Z, 90 = east) from a to b (ABSOLUTE x/z). */
const headingTo = (ax: number, az: number, bx: number, bz: number) => (((Math.atan2(bx - ax, -(bz - az)) * 180) / Math.PI) + 360) % 360;

const DIRS: Record<string, [number, number]> = {
  n: [0, -1], north: [0, -1], ne: [0.7071, -0.7071], e: [1, 0], east: [1, 0], se: [0.7071, 0.7071], s: [0, 1], south: [0, 1],
  sw: [-0.7071, 0.7071], w: [-1, 0], west: [-1, 0], nw: [-0.7071, -0.7071],
};

/** A fall direction word (n e s w ne …, a compass bearing in deg, 'away' / none = away from the camera). */
function dirOf(word: string | undefined, ctx: GameContext, s: TitanSite): [number, number] {
  if (word && DIRS[word]) return DIRS[word];
  const deg = word !== undefined ? Number(word) : NaN;
  if (Number.isFinite(deg)) {
    const a = (deg * Math.PI) / 180;
    return [Math.sin(a), -Math.cos(a)];
  }
  const c = ctx.engine.camera.position;
  const o = ctx.origin.offset;
  const dx = s.ax - (c.x + o.x), dz = s.az - (c.z + o.z);
  const l = len2(dx, dz);
  return l > 1 ? [dx / l, dz / l] : [1, 0];
}

/** Resolve 'nearest' | 'city' | 'eldest' | a key ('titan-12_-80') to a site near the focus. */
function resolve(word: string | undefined, ctx: GameContext): TitanSite | null {
  if (!sys) return null;
  const p = focusAbs(ctx);
  if (word && word.startsWith('titan-')) return sys.siteByKey(word);
  if (word === 'city' || word === 'canopy') return sys.nearestSite(p.x, p.z, (s) => s.city);
  if (word === 'eldest') return sys.nearestSite(p.x, p.z, (s) => s.eldest, 120);
  return sys.nearestSite(p.x, p.z);
}

const isTarget = (w: string) => w === 'nearest' || w === 'city' || w === 'canopy' || w === 'eldest' || w.startsWith('titan-');

/** Teleport words: in the air facing the trunk at canopy height (a jet), on the floor, or onto a deck. */
function goTo(ctx: GameContext, s: TitanSite, how: string, extra = ''): string {
  if (!sys) return 'error: titans are off';
  const L = sys.recOf(s).layout;
  if (how === 'deck' || how === 'city') {
    const d = L.decks.find((x) => x.kind === 'ring') ?? L.decks.find((x) => x.kind === 'limb');
    if (!d) return `error: ${s.name} has no canopy city (try "canopy go deck": it picks the nearest city titan)`;
    const n = sys.prepare(s, 40);
    if (!n?.ready) return 'error: the titan is still loading, try again in a second';
    const base = sys.recOf(s).baseY;
    let x = s.ax, z = s.az, heading = 0;
    if (d.kind === 'ring') {
      const a = s.yaw + 0.4;
      const r = d.r - 9; // the promenade along the rail, the towers behind you, the forest a kilometre below
      x = s.ax + Math.sin(a) * r;
      z = s.az + Math.cos(a) * r;
      heading = headingTo(x, z, s.ax + Math.sin(a) * (r + 100), s.az + Math.cos(a) * (r + 100));
    } else {
      x = s.ax + d.cx;
      z = s.az + d.cz;
      heading = headingTo(s.ax, s.az, x, z);
    }
    const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} exact y ${(base + d.y + 1.5).toFixed(1)} foot heading ${Math.round(heading)}${extra}`);
    return rep.startsWith('error') ? rep : `${s.name}'s canopy city, ${km(d.y)} up on a ${d.kind} deck · ${rep}`;
  }
  if (how === 'base' || how === 'floor' || how === 'ground') {
    const a = s.yaw + Math.PI / Math.max(3, L.roots.length);
    const r = s.R0 * 3.6;
    const x = s.ax + Math.sin(a) * r, z = s.az + Math.cos(a) * r;
    const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} exact heading ${Math.round(headingTo(x, z, s.ax, s.az))}${extra}`);
    return rep.startsWith('error') ? rep : `the floor at ${s.name}'s roots (${(s.H / 1000).toFixed(1)} km above you) · ${rep}`;
  }
  // air: 2.2 km out at city height, facing the trunk
  const back = Math.max(1600, s.H * 0.75);
  const a = s.yaw + 2.2;
  const x = s.ax + Math.sin(a) * back, z = s.az + Math.cos(a) * back;
  const agl = Math.round(s.H * 0.62);
  const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${agl} heading ${Math.round(headingTo(x, z, s.ax, s.az))} jet${extra}`);
  return rep.startsWith('error') ? rep : `${s.name} (${(s.H / 1000).toFixed(1)} km${s.city ? ', canopy city' : ''}) dead ahead, ${km(back)} out at ${km(agl)} · ${rep}`;
}

// ─────────────────────────────── commands ───────────────────────────────
function listCmd(args: string[], ctx: GameContext): string {
  if (!sys) return 'error: titans are off';
  const n = Math.max(1, Math.min(30, parseInt(args[0] ?? '6', 10) || 6));
  const p = focusAbs(ctx);
  let list = sys.list(n);
  if (!list.length) {
    const s = sys.nearestSite(p.x, p.z);
    if (!s) return 'no titan forest within reach (they grow due north, 300–700 km out: "biome go titans")';
    return `no titan in view · the nearest is ${s.name} (${s.key}) ${km(len2(s.ax - p.x, s.az - p.z))} away, ${compass(Math.atan2(s.ax - p.x, -(s.az - p.z)))} · "titans go nearest"`;
  }
  list = list.slice(0, n);
  const lines = list.map((r) => {
    const w = sys!.wrecked.get(r.site.key);
    const st = r.near?.state ?? (w?.fallen ? 'down' : w?.cut ? `cut ${Math.round(w.cut.y)} m up` : 'standing');
    return `${r.site.key} · ${r.site.name} · ${(r.site.H / 1000).toFixed(1)} km${r.site.city ? ' · city' : ''}${r.site.eldest ? ' · ELDEST' : ''} · ${km(r.d)} ${compass(Math.atan2(r.site.ax - p.x, -(r.site.az - p.z)))} · ${st}`;
  });
  return `${sys.count} titans within ${km(sys.reach)}:\n${lines.join('\n')}`;
}

// `titan` is W04's alias of `giant`: every titan-tree verb lives under `titans`
registerAgentCommand('titans', (args, _raw, ctx) => {
  if (!sys) return 'error: titans are off';
  const sub = args[0];
  if (sub === undefined || /^\d+$/.test(sub) || sub === 'list') return listCmd(sub === 'list' ? args.slice(1) : args, ctx);
  const rest = args.slice(1);
  if (sub === 'fell' || sub === 'fall' || sub === 'down' || sub === 'chop') {
    const target = rest.find(isTarget);
    const s = resolve(target, ctx);
    if (!s) return 'error: no titan within reach ("biome go titans" first)';
    const dw = rest.find((w) => !isTarget(w));
    const [dx, dz] = dirOf(dw, ctx, s);
    return sys.fell(s, dx, dz);
  }
  if (sub === 'cut' || sub === 'behead' || sub === 'split' || sub === 'halve') {
    // D03: blow the trunk out at a height share (low 0.2 · mid 0.33 · high 0.46 · 0.14–0.5 · 30%)
    const s = resolve(rest.find(isTarget), ctx);
    if (!s) return 'error: no titan within reach ("biome go titans" first)';
    const hw = rest.find((w) => w === 'low' || w === 'mid' || w === 'high' || /^(0?\.\d+|\d+%)$/.test(w));
    const share = hw === 'low' ? 0.2 : hw === 'high' ? 0.46 : hw === undefined || hw === 'mid' ? 0.33 : hw.endsWith('%') ? parseFloat(hw) / 100 : parseFloat(hw);
    const dw = rest.find((w) => !isTarget(w) && w !== hw);
    const [dx, dz] = dirOf(dw, ctx, s);
    return sys.cut(s, share, dx, dz);
  }
  if (sub === 'snap' || sub === 'limb') return snapCmd(rest, ctx);
  if (sub === 'tremor' || sub === 'shake' || sub === 'quake' || sub === 'thump') {
    // a big landing beside a titan: its ground wave shakes the canopy city (default: the nearest city titan, 900 m)
    const s = resolve(rest.find(isTarget) ?? 'city', ctx) ?? resolve('nearest', ctx);
    if (!s) return 'error: no titan within reach ("biome go titans" first)';
    const dw = rest.find((w) => /^\d+$/.test(w));
    const dist = dw ? Math.max(100, Math.min(8000, parseInt(dw, 10))) : 900;
    return sys.tremorAt(s, dist, rest.includes('meteor') || rest.includes('rock') ? 'meteor' : 'blast');
  }
  if (sub === 'restore' || sub === 'regrow' || sub === 'reset') {
    const n = sys.restoreAll();
    return n ? `${n} titan${n > 1 ? 's' : ''} standing again` : 'every titan already stands';
  }
  // B16-b landmarks: titans landmarks · titans bridge|arena|gate [go|air|inside] · titans go bridge|arena|gate
  if (sub === 'landmarks' || sub === 'lm' || sub === 'sights') return landmarksCmd(ctx);
  const kSub = kindOfWord(sub);
  if (kSub !== -1) return landmarkGo(ctx, kSub, rest);
  if (sub === 'go' || sub === 'goto' || sub === 'tp') {
    const kGo = kindOfWord(rest[0]);
    if (kGo !== -1) return landmarkGo(ctx, kGo, rest.slice(1));
    const s = resolve(rest.find(isTarget), ctx);
    if (!s) return 'error: no titan within reach ("biome go titans" first)';
    const how = rest.find((w) => w === 'air' || w === 'base' || w === 'floor' || w === 'deck' || w === 'city' || w === 'ground') ?? 'air';
    return goTo(ctx, s, how);
  }
  if (sub === 'info' || sub === 'status') {
    const s = resolve(rest[0], ctx);
    if (!s) return 'error: no titan within reach';
    const r = sys.recOf(s);
    const L = r.layout;
    const w = sys.wrecked.get(s.key);
    return `${s.name} (${s.key}) · ${(s.H / 1000).toFixed(2)} km tall, trunk ${Math.round(s.R0 * 2)} m thick · ${L.limbs.length} limbs, ${L.roots.length} roots · ${s.city ? `canopy city: ${L.decks.length} decks, ${L.buildings.length} buildings${L.strip ? ', branch airstrip' : ''}` : 'no city'} · ${r.near?.state ?? (w?.fallen ? 'down' : w?.cut ? `cut ${Math.round(w.cut.y)} m up` : 'standing')}`;
  }
  return 'error: titans [n] · titans fell [nearest|city|eldest|<key>] [n|e|s|w|ne…|<deg>] · titans cut [nearest|…] [low|mid|high|0.14–0.5] [dir] · titans go [nearest|city|eldest|<key>] [air|deck|base] · titans snap [nearest] · titans tremor [city|nearest|<key>] [m] [meteor] · titans info · titans restore · titans landmarks · titans bridge|arena|gate [go|air|inside] [car type]';
}, 'titans [n] (the nearest titan trees: key, name, height, city, distance, direction, state) · titans fell [nearest|city|eldest|<key>] [n|e|s|w|ne|…|<deg>] (default: away from the camera; the crown lands in ~30 s, the next titan in its path goes too; a cut titan\'s stump topples instead) · titans cut [nearest|city|eldest|<key>] [low|mid|high|0.14–0.5|30%] [n|e|…|<deg>] (D03: a band of the trunk is blown out at that height (default mid = a third up): the top drops onto the stump, then topples that way and lands leaning on it) · titans go [nearest|city|eldest|<key>] [air|deck|base] · titans snap [nearest] (a limb) · titans tremor [city|nearest|<key>] [m] [meteor] (a huge blast, or a giant meteor, m metres (default 900) from the trunk on your side: its ground wave shakes buildings off the canopy decks facing you, leaves rain from the crown, a wounded limb gives way; W04 giants landing, other titans\' crowns and big meteors do the same on their own) · titans info [key] · titans restore (stand them all up again) · titans landmarks (the nearest fallen titan bridge, hollow stump arena and Root Gate) · titans bridge|arena|gate [go|air|inside] [car type] (a car on the bridge deck facing across / on the arena\'s entrance road (inside = on the floor by the wall-ride bowl) / on the road before the Root Gate; air = a jet facing it) · titans bridge|gate break (the span crashes into the gorge / the arch falls across the road) · titans arena break [n] (n wall sections topple, nearest first, default 3)', { feature: NAME });

// ─────────────────────────────── B16-b: landmarks ───────────────────────────────
function landmarksCmd(ctx: GameContext): string {
  if (!sys) return 'error: titans are off';
  const p = focusAbs(ctx);
  const lines: string[] = [];
  for (const k of [KIND_BRIDGE, KIND_STUMP, KIND_GATE] as LandmarkKind[]) {
    const L = sys.landmarks.nearest(k, p.x, p.z);
    if (!L) {
      lines.push(`${KIND_ICON[k]} ${KIND_LABEL[k]}: none within 40 km`);
      continue;
    }
    const d = len2(L.ax - p.x, L.az - p.z);
    lines.push(`${KIND_ICON[k]} ${KIND_LABEL[k]} · ${L.name} (${L.key}) · ${km(d)} ${compass(Math.atan2(L.ax - p.x, -(L.az - p.z)))} · ${sys.landmarks.describe(L)} · "titans ${LANDMARK_KINDS[k] === 'stump' ? 'arena' : LANDMARK_KINDS[k]} go"`);
  }
  return `titan forest landmarks near you:\n${lines.join('\n')}`;
}

/** titans bridge|arena|gate [go|air|inside] [car type] */
function landmarkGo(ctx: GameContext, kind: LandmarkKind, rest: string[]): string {
  if (!sys) return 'error: titans are off';
  const p = focusAbs(ctx);
  const L = sys.landmarks.nearest(kind, p.x, p.z);
  if (!L) return `error: no ${KIND_LABEL[kind].toLowerCase()} within 40 km (they stand in the titan forest's empty cells: "biome go titans" first)`;
  if (rest.some((w) => w === 'break' || w === 'smash' || w === 'collapse' || w === 'down' || w === 'blast' || w === 'topple')) {
    const nw = rest.find((w) => /^\d+$/.test(w));
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const rep = sys.landmarks.smash(L, nw ? Math.max(1, Math.min(27, parseInt(nw, 10))) : 3, f);
    if (rep.startsWith('error')) return rep;
    const d = len2(L.ax - p.x, L.az - p.z);
    const what = kind === KIND_BRIDGE ? 'the span snaps at the gorge centre: both halves sag, tear free and crash 150 m into the gorge (whatever is on the deck goes with them)'
      : kind === KIND_GATE ? 'the root snaps at its crown: both halves topple across the road'
      : 'the wall sections nearest you topple (out or in), dust walls';
    return `${L.name} (${km(d)} away): ${rep === 'broken' ? what : rep}`;
  }
  const how = rest.includes('air') ? 'air' : rest.includes('inside') || rest.includes('floor') || rest.includes('bowl') ? 'inside' : 'car';
  const car = rest.find((w) => w !== 'go' && w !== 'air' && w !== 'inside' && w !== 'floor' && w !== 'bowl' && w !== 'car' && /^[a-z]+$/.test(w));
  return goLandmark(ctx, L, how, car);
}

function goLandmark(ctx: GameContext, L: TitanLandmarkSite, how: 'car' | 'air' | 'inside', car?: string): string {
  if (!sys) return 'error: titans are off';
  const lm = sys.landmarks;
  if (how === 'air') {
    lm.prepare(L, 30);
    const a = lm.airPose(L);
    const rep = ctx.commands.exec(`teleport at ${Math.round(a.x)} ${Math.round(a.z)} agl ${a.agl} heading ${Math.round(a.heading)} jet`);
    return rep.startsWith('error') ? rep : `${L.name} dead ahead: ${lm.describe(L)} · ${rep}`;
  }
  // the model + colliders now (behind the teleport fade): the car lands on them
  lm.prepare(L, 40);
  const c = lm.carPose(L, how === 'inside');
  const rep = ctx.commands.exec(`teleport at ${Math.round(c.x)} ${Math.round(c.z)} exact y ${c.y.toFixed(1)} heading ${Math.round(c.heading)} as ${car ? `car.${car}` : 'car'}`);
  if (rep.startsWith('error')) return rep;
  const where = L.kind === KIND_BRIDGE ? 'on the deck at one end of the span, facing across the gorge' : L.kind === KIND_STUMP ? (how === 'inside' ? 'on the arena floor by the wall-ride bowl' : 'on the entrance road, facing the tunnel into the stump') : 'on the forest road, the arch ahead';
  return `${L.name} (${KIND_LABEL[L.kind].toLowerCase()}): ${lm.describe(L)} · ${where} · ${rep}`;
}

function snapCmd(args: string[], ctx: GameContext): string {
  if (!sys) return 'error: titans are off';
  const s = resolve(args.find(isTarget), ctx);
  if (!s) return 'error: no titan within reach';
  const n = sys.prepare(s, 40);
  if (!n?.ready) return 'error: the titan is still loading, try again in a second';
  if (n.falling || n.down) return `error: ${s.name} is ${n.state}`;
  const idxWord = args.find((w) => /^\d+$/.test(w));
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  const i = idxWord !== undefined ? parseInt(idxWord, 10) : n.nearestLimb(f);
  if (i < 0 || !n.snap(i)) return `error: no limb to snap on ${s.name}`;
  const L = n.layout.limbs[i];
  return `limb ${i} of ${s.name} snaps at the trunk: ${km(L.len)} of wood ${km(L.y)} up comes down${n.layout.decks.some((d) => d.limb === i) ? ' with its houses' : ''}`;
}

registerAgentCommand('limb', (args, _raw, ctx) => {
  const sub = args[0] ?? 'snap';
  if (sub === 'snap' || sub === 'break' || sub === 'drop') return snapCmd(args.slice(1), ctx);
  return 'error: limb snap [nearest|<titan key>] [limb index]';
}, 'limb snap [nearest|<titan key>] [index] · snap a titan limb at the trunk (the one nearest to you): it drops a kilometre with its deck and houses and may tear the limbs below off', { feature: NAME });

registerAgentCommand('canopy', (args, _raw, ctx) => {
  if (!sys) return 'error: titans are off';
  const sub = args[0] ?? 'go';
  if (sub !== 'go' && sub !== 'goto' && sub !== 'tp') return 'error: canopy go [air|deck]';
  const p = focusAbs(ctx);
  const s = sys.nearestSite(p.x, p.z, (x) => x.city);
  if (!s) return 'error: no canopy city within reach';
  const how = args[1] === 'deck' || args[1] === 'city' ? 'deck' : 'air';
  return goTo(ctx, s, how);
}, 'canopy go [air|deck] · the nearest canopy city: air = in a jet 2 km out at city height facing the trunk; deck = on foot on a ring deck among the towers', { feature: NAME });

registerAgentCommand('airstrip', (args, _raw, ctx) => {
  if (!sys) return 'error: titans are off';
  const sub = args[0] ?? 'go';
  if (sub !== 'go' && sub !== 'goto' && sub !== 'tp') return 'error: airstrip go [prop|airliner|jumbo|viper|…]';
  const p = focusAbs(ctx);
  const s = sys.nearestSite(p.x, p.z, (x) => x.city && !sys!.stripDown(x.key));
  if (!s) return 'error: no standing branch airstrip within reach';
  const L = sys.recOf(s).layout;
  if (!L.strip) return 'error: that titan has no airstrip';
  const air = ctx.airports;
  const type = args[1] ?? 'prop';
  // the deck + its colliders first, then S02 knows the site and puts you on its runway
  const n = sys.prepare(s, 60);
  if (!n?.ready) return 'error: the titan is still loading, try again in a second';
  if (!air) return goTo(ctx, s, 'air');
  externalSitesInRect(L.strip.ax - 50, L.strip.az - 50, L.strip.ax + 50, L.strip.az + 50, []);
  const rep = air.flyAt(type, `br.${s.key}`);
  return rep.startsWith('error') ? rep : `${s.name} Branch Airstrip, ${km(L.strip.y)} up on a titan limb · ${rep}`;
}, 'airstrip go [plane type] · start on the nearest titan branch airstrip\'s runway (a 1.2 km runway along a flattened limb, ~1.5 km up), default a prop plane', { feature: NAME });

registerAgentCommand('leafstorm', (args, _raw, ctx) => {
  if (!sys) return 'error: titans are off';
  const p = focusAbs(ctx);
  const s = sys.nearestSite(p.x, p.z);
  if (args[0] === 'here' || !s) {
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const n = sys.leaves.burst(new THREE.Vector3(f.x, f.y + 160, f.z), 220, 1);
    return `${n} leaves come down around you`;
  }
  const r = sys.recOf(s);
  const o = ctx.origin.offset;
  const c = r.layout.blobs.reduce((a, b) => (b.r > a.r ? b : a));
  const n = sys.leaves.burst(new THREE.Vector3(s.ax - o.x + c.x, r.baseY + c.y, s.az - o.z + c.z), c.r * 1.2, 1);
  return `${s.name}'s crown sheds ${n} house-sized leaves: 60 s of leaf storm`;
}, 'leafstorm [here] · shake 300 house-sized leaves loose from the nearest titan crown (or around you): they spiral down for 60 s; planes flying through get leaf hits and a plastered windscreen', { feature: NAME });

registerAgentCommand('spiral', (args, _raw, ctx) => {
  if (!sys) return 'error: titans are off';
  const sub = args[0] ?? 'go';
  if (sub !== 'go' && sub !== 'goto' && sub !== 'tp') return 'error: spiral go [car type]';
  const p = focusAbs(ctx);
  const s = sys.nearestSite(p.x, p.z, (x) => x.city && !sys!.wrecked.get(x.key)?.fallen);
  if (!s) return 'error: no standing city titan (with a spiral road) within reach';
  const n = sys.prepare(s, 60);
  if (!n?.ready) return 'error: the titan is still loading, try again in a second';
  const foot = new THREE.Vector3();
  const heading = n.roadFoot(foot);
  if (heading === null || !n.road) return `error: ${s.name} has no spiral road`;
  const o = ctx.origin.offset;
  const as = args[1] ? `car.${args[1]}` : 'car';
  const rep = ctx.commands.exec(`teleport at ${Math.round(foot.x + o.x)} ${Math.round(foot.z + o.z)} exact y ${(foot.y + 0.6).toFixed(1)} heading ${Math.round(heading)} as ${as}`);
  const top = n.road.path;
  return rep.startsWith('error') ? rep : `the foot of ${s.name}'s spiral road: ${km(top.py[top.n - 1] - top.py[0])} of climb, ${(top.n * 6 / 1000).toFixed(1)} km of road around the trunk to the canopy city · ${rep}`;
}, 'spiral go [car type] · a car at the foot of the nearest titan\'s spiral road (12 m wide, 12 % grade, banked, lamps), climbing 1–2 km around the trunk to the lowest canopy deck', { feature: NAME });

registerAgentCommand('lift', (args, _raw, ctx) => {
  if (!sys) return 'error: titans are off';
  const sub = args[0] ?? 'go';
  const p = focusAbs(ctx);
  const s = sys.nearestSite(p.x, p.z, (x) => x.city && !sys!.wrecked.get(x.key)?.fallen);
  if (!s) return 'error: no city titan within reach';
  const n = sys.prepare(s, 60);
  if (!n?.ready || !n.lift) return 'error: the titan is still loading, try again in a second';
  const lift = n.lift;
  if (sub === 'cut' || sub === 'drop' || sub === 'snap') return lift.cut() ? `${s.name}'s cargo lift drops: its cables are cut` : 'error: the lift already fell';
  if (sub === 'status' || sub === 'state') return `${s.name}'s cargo lift: ${lift.state}, ${km(lift.y)} up (stations ${km(lift.yBot)} and ${km(lift.yTop)})`;
  if (sub !== 'go' && sub !== 'goto' && sub !== 'tp') return 'error: lift go [car type] · lift cut · lift status';
  const st = new THREE.Vector3();
  const heading = lift.station(st);
  const o = ctx.origin.offset;
  const base = sys.recOf(s).baseY;
  const as = args[1] ? `car.${args[1]}` : 'car';
  const rep = ctx.commands.exec(`teleport at ${Math.round(s.ax + st.x)} ${Math.round(s.az + st.z)} exact y ${(base + st.y + 0.6).toFixed(1)} heading ${Math.round(heading)} as ${as}`);
  void o;
  return rep.startsWith('error') ? rep : `the lift station on ${s.name}'s lowest deck: drive onto the platform and it climbs ${km(lift.yTop - lift.yBot)} to the crown · ${rep}`;
}, 'lift go [car type] · a car at the cargo lift station of the nearest canopy city (drive onto the 60 × 30 m platform: it leaves 4 s later and climbs to the crown at 15 m/s) · lift cut (it drops) · lift status', { feature: NAME });

registerAgentState(NAME, () => sys?.state() ?? null);

/**
 * Road path for the places list: the memo only (B16-b: the titans system computes the paths of the city titans near
 * you in a sliced job; a place list never runs ~150 terrain probes in one frame). Undefined = not known yet.
 */
function spiralOf(s: TitanSite): RoadPath | null | undefined {
  return sys?.recs.get(s.key)?.near?.road?.path ?? titanRoadKnown(s)?.path;
}

// ─────────────────────────────── S02: the branch airstrips ───────────────────────────────
/** Base height per titan key (one terrain probe each). */
const stripBase = new Map<string, number>();
const STRIP_TMP: TitanSite[] = [];
registerAirportSource((minX, minZ, maxX, maxZ, out) => {
  const R = 2700;
  if (!titansPossibleInRect(minX - R, minZ - R, maxX + R, maxZ + R)) return;
  const seed = CONFIG.game.seed;
  STRIP_TMP.length = 0;
  for (const s of titansInRect(minX - R, minZ - R, maxX + R, maxZ + R, seed, STRIP_TMP)) {
    if (!s.city) continue;
    const st = titanLayout(s).strip;
    if (!st || st.ax < minX || st.ax > maxX || st.az < minZ || st.az > maxZ) continue;
    if (sys?.stripDown(s.key)) continue;
    let by = stripBase.get(s.key);
    if (by === undefined) {
      by = sys?.recs.get(s.key)?.baseY ?? baseHeight(s.ax, s.az, seed);
      if (stripBase.size > 500) stripBase.clear();
      stripBase.set(s.key, by);
    }
    const size = SITE_SIZE.branch;
    const th = st.yaw - Math.PI / 2, c = Math.cos(th), sn = Math.sin(th);
    const site: AirportSite = {
      id: `br.${s.key}`, kind: 'branch', name: `${s.name} Branch Airstrip`, ax: st.ax, az: st.az, yaw: st.yaw, elevation: by + st.y,
      hl: size.hl, hw: size.hw, ring: 3, seed: s.seed,
      runways: RUNWAYS.branch.map((r) => ({ ax: st.ax + (r.x ?? 0) * c + r.z * sn, az: st.az - (r.x ?? 0) * sn + r.z * c, headingDeg: headingOfYaw(st.yaw), length: r.len, width: r.w })),
      reach: len2(size.hl, size.hw) + 10, blend: 0,
    };
    out.push(site);
  }
});

// ─────────────────────────────── places ───────────────────────────────
// ASK-T1-mxr31e5j: answered from the cache; a new region is searched in ctx.tasks steps after the arrival (lazyPlaces).
// While a spiral road is still being computed the list is searched again on the next call (invalidate).
function* titanPlaceSteps(_ctx: GameContext, ax: number, az: number): PlaceSteps {
  const list: PlaceDef[] = [];
  if (!sys) return list;
  const p = { x: ax, z: az };
  let complete = true;
  try {
    const city = sys.nearestSite(p.x, p.z, (s) => s.city);
    if (city) {
      const back = Math.max(1600, city.H * 0.75);
      const a = city.yaw + 2.2;
      const x = city.ax + Math.sin(a) * back, z = city.az + Math.cos(a) * back;
      list.push({
        id: 'titans.canopy', name: `Canopy City · ${city.name}`, icon: '🏙️', category: 'biome', feature: NAME, ax: x, az: z, ring: 3,
        blurb: `A city in the crown of a ${(city.H / 1000).toFixed(1)} km titan tree`, arrive: { agl: Math.round(city.H * 0.62), heading: Math.round(headingTo(x, z, city.ax, city.az)) },
      });
      yield;
      const L = sys.recOf(city).layout;
      if (L.strip) {
        // a landing approach: 3.5 km out on the runway line, at deck height
        const yaw = L.strip.yaw;
        const ax = L.strip.ax - Math.sin(yaw) * 3500, az = L.strip.az - Math.cos(yaw) * 3500;
        list.push({
          id: 'titans.airstrip', name: `Branch Airstrip · ${city.name}`, icon: '🛬', category: 'biome', feature: NAME, ax, az, ring: 3,
          blurb: 'A 1.2 km runway along a flattened limb, a kilometre and a half up: line up and land',
          arrive: { agl: Math.round(L.strip.y + 120), heading: Math.round(headingTo(ax, az, L.strip.ax, L.strip.az)), speed: 80 },
        });
      }
      yield;
      const rp = spiralOf(city);
      if (rp === undefined) complete = false; // its road is being computed: list it on the next call
      if (rp) {
        const dx = rp.px[1] - rp.px[0], dz = rp.pz[1] - rp.pz[0];
        list.push({
          id: 'titans.spiral', name: `Spiral Road · ${city.name}`, icon: '🌀', category: 'road', feature: NAME, ax: city.ax + rp.px[0], az: city.az + rp.pz[0],
          ay: sys.recOf(city).baseY + rp.py[0] + 0.6, yaw: Math.atan2(dx, dz), ring: 3,
          blurb: `A road spiralling ${km(rp.py[rp.n - 1] - rp.py[0])} up a titan's trunk to its canopy city`, arrive: { agl: 0, heading: Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360) },
        });
      }
      const a2 = city.yaw + Math.PI / Math.max(3, L.roots.length);
      const fx = city.ax + Math.sin(a2) * city.R0 * 3.6, fz = city.az + Math.cos(a2) * city.R0 * 3.6;
      list.push({
        id: 'titans.floor', name: `Titan Floor · under ${city.name}`, icon: '🌿', category: 'biome', feature: NAME, ax: fx, az: fz, ring: 3,
        blurb: 'Green twilight between buttress roots that arch like bridges', arrive: { agl: 0, heading: Math.round(headingTo(fx, fz, city.ax, city.az)) },
      });
    }
    yield;
    // B16-b landmarks: the nearest fallen titan bridge, hollow stump arena and Root Gate (scanned records only)
    for (const k of [KIND_BRIDGE, KIND_STUMP, KIND_GATE] as LandmarkKind[]) {
      const r = sys.landmarks.list(k, 1)[0];
      if (!r) continue;
      const L = r.site;
      const c = sys.landmarks.carPose(L);
      const id = k === KIND_BRIDGE ? 'titans.bridge' : k === KIND_STUMP ? 'titans.arena' : 'titans.rootgate';
      list.push({
        id, name: `${KIND_LABEL[k]} · ${L.name}`, icon: KIND_ICON[k], category: k === KIND_BRIDGE ? 'road' : 'site', feature: NAME,
        ax: c.x, az: c.z, ay: c.y, ring: 3, blurb: sys.landmarks.describe(L), arrive: { agl: 0, heading: Math.round(c.heading) },
      });
    }
    yield;
    const eld = sys.nearestSite(p.x, p.z, (s) => s.eldest, 120);
    if (eld) {
      const back = 3400;
      const x = eld.ax + Math.sin(eld.yaw) * back, z = eld.az + Math.cos(eld.yaw) * back;
      list.push({
        id: 'titans.eldest', name: 'The Eldest', icon: '🌳', category: 'biome', feature: NAME, ax: x, az: z, ring: 3,
        blurb: 'A 4.5 km titan carrying three canopy cities', arrive: { agl: 2600, heading: Math.round(headingTo(x, z, eld.ax, eld.az)) },
      });
    }
  } catch {
    /* lattice not ready */
  }
  if (!complete) titanPlaces.invalidate();
  return list;
}
const titanPlaces = lazyPlaces({ feature: NAME, reuse: 5000, ready: () => !!sys, steps: titanPlaceSteps });
registerPlace(titanPlaces);

// ─────────────────────────────── codex ───────────────────────────────
registerCodex({
  id: 'B16',
  title: 'Titan trees',
  pitch: '4 km trees with cities in their crowns: fly between them, crash into them, fell them. Bombs or a nuke at a trunk\'s base bring a titan down in 30 s of fall: it ploughs a furrow and a crown crater into the forest floor and takes the next one in its path (the tallest crowns break the sound barrier on the way down). Blow the trunk out higher up (a nuke, three bunker busters, a Nova Beam held 2 s) and the top drops onto the stump, then topples away from you and comes to rest leaning on it. A jumbo or a big missile snaps a kilometre-long limb with its houses. When a giant, another titan or a big meteor lands nearby, the ground wave shakes buildings off the canopy decks. Drive the spiral road up a trunk (the forest roads lead to every ramp), ride the cargo lift to the crown, take off from a branch airstrip, fly through a leaf storm. Between the titans: fallen titan bridges (a road along the spine of a dead giant across a 150 m deep gorge), hollow stump arenas (400 m across, a wall-ride bowl and kickers inside) and Root Gates (a 300 m root arch over the road).',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Titan trees, or Places → Canopy City / Branch Airstrip / Spiral Road / Titan Floor / The Eldest / Fallen titan bridge / Hollow stump arena / Root Gate. Fire big weapons at a trunk\'s base to fell it, or a third of the way up to cut its top off. In a car on the spiral road just drive up; park on the lift platform and it carries you to the crown. In the stump arena, drive round the bowl fast to ride the wall.',
    pad: 'GOD → Teleport → Places → Canopy City. Fire big weapons at a trunk\'s base to fell it, or a third of the way up to cut its top off.',
    phone: '☰ GOD → Teleport → Places → Canopy City. Fire big weapons at a trunk\'s base to fell it, or a third of the way up to cut its top off.',
  },
  tryIt: 'time 17:00; titans bridge go; wait 1; gas; turbo on',
});

export function titansCtx(): GameContext | null {
  return ctxRef;
}
