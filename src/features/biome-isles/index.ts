import * as THREE from 'three';
/**
 * B15 · Floating isles (T7) — the live module of the def src/terrain/biomes/defs/b15-isles.ts (Codex 'B15').
 * North-west in ring 2 the land ends at THE EDGE, an ~800 m cliff into a void full of white cloud. Over it hang
 * islands of rock 30–300 m across, 200–1,500 m up (pure layout layout.ts), anchored into the depths by iron chains,
 * linked by plank chain bridges, waterfalls pouring off their rims into mist. Cut half an isle's chains (weapons,
 * a ram, `isles cut`) and it tilts, drifts into its neighbour in a grinding slow-motion crash and sinks into the
 * clouds. Drive off the Edge and you fall into the cloud sea. Feature `isles` = `ctx.features.isles`.
 */
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { topH } from './geo';
import { ISLE, forIslesInRect, type IsleRec } from './layout';
import { IC, IslesSystem, NAME } from './system';

declare module '../../game/features' {
  interface FeatureMap {
    isles: IslesSystem;
  }
}

let sys: IslesSystem | null = null;
registerFeature({ name: NAME, ids: ['B15'], slot: 'postVehicle', order: 13, create: (ctx) => (sys = new IslesSystem(ctx)) });

// ─────────────────────────────── helpers ───────────────────────────────

const deg = (dx: number, dz: number) => (((Math.atan2(dx, -dz) * 180) / Math.PI) % 360 + 360) % 360;
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

function focusAbs(ctx: GameContext): { x: number; z: number } {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  return { x: f.x + ctx.origin.offset.x, z: f.z + ctx.origin.offset.z };
}

function say(ctx: GameContext, text: string): void {
  ctx.events.emit('toast', { text: text.startsWith('error: ') ? text.slice(7) : text });
}

/** Where to search: the focus when the isles are around, else the nearest isles site (W02). */
function searchFrom(ctx: GameContext): { x: number; z: number; far: boolean } | null {
  const p = focusAbs(ctx);
  if (sys && sys.weightAt(p.x, p.z) > 0.5) return { x: p.x, z: p.z, far: false };
  const s = ctx.terrain?.findBiome?.('isles', p.x, p.z);
  return s ? { x: s.ax, z: s.az, far: true } : null;
}

type How = 'car' | 'air' | 'jumbo' | 'hero';
function how(w: string[], def: How): How {
  if (w.includes('jumbo') || w.includes('airliner') || w.includes('747')) return 'jumbo';
  if (w.includes('air') || w.includes('jet') || w.includes('plane') || w.includes('viper') || w.includes('fly')) return 'air';
  if (w.includes('hero') || w.includes('float')) return 'hero';
  if (w.includes('car') || w.includes('drive')) return 'car';
  return def;
}

function numAfter(w: string[], key: string): number {
  const i = w.indexOf(key);
  const v = i >= 0 ? parseFloat(w[i + 1] ?? '') : NaN;
  return Number.isFinite(v) ? v : NaN;
}

/** The isle to visit: the biggest (or highest) within 3 km of the search point, else the nearest. */
function pickIsle(S: IslesSystem, x: number, z: number, w: readonly string[]): IsleRec | null {
  const list = S.islesNear(x, z, 3500);
  if (!list.length) return null;
  if (w.includes('high') || w.includes('highest')) return list.reduce((a, b) => (b.top > a.top ? b : a));
  if (w.includes('cathedral')) return list.find((I) => I.kind === 1) ?? null;
  if (w.includes('pyramid')) return list.find((I) => I.kind === 2) ?? null;
  if (w.includes('arch')) return list.find((I) => I.kind === 3) ?? null;
  if (w.includes('nearest') || w.includes('near')) return list[0];
  // a big one with neighbours (bridges), close by
  let best: IsleRec | null = null;
  let bv = -Infinity;
  for (const I of list.slice(0, 24)) {
    const v = I.R * 2 + S.neighbours(I).length * 120 - Math.sqrt((I.ax - x) ** 2 + (I.az - z) ** 2) * 0.1;
    if (v > bv) {
      bv = v;
      best = I;
    }
  }
  return best;
}

/** Teleport to an isle: car on its top (primed colliders), air / jumbo flying at it, hero floating beside it. */
function goIsle(ctx: GameContext, S: IslesSystem, I: IsleRec, h: How, w: string[]): string {
  if (h === 'car') {
    S.prime(I, 20);
    const nb = S.neighbours(I)[0];
    const heading = nb ? deg(nb.ax - I.ax, nb.az - I.az) : deg(Math.cos(I.yaw), Math.sin(I.yaw));
    const y = I.top + topH(I, 0, 0) + 0.6;
    return ctx.commands.exec(`teleport at ${Math.round(I.ax)} ${Math.round(I.az)} exact y ${y.toFixed(1)} heading ${Math.round(heading)} as car`);
  }
  const back = h === 'hero' ? I.R + 120 : I.R + 1400;
  const a = I.yaw + 0.9;
  const x = I.ax + Math.cos(a) * back;
  const z = I.az + Math.sin(a) * back;
  const aglW = numAfter(w, 'agl');
  const ground = ISLE.floor; // under an isle: the abyss
  const y = Number.isFinite(aglW) ? ground + aglW : I.top + (h === 'hero' ? 20 : 60);
  const agl = Math.round(Math.max(150, y - ground));
  const as = h === 'jumbo' ? 'plane.jumbo' : h === 'hero' ? 'hero' : 'plane.viper';
  const spd = numAfter(w, 'speed');
  const speed = h === 'hero' ? '' : ` speed ${Math.round(Number.isFinite(spd) ? spd : 130)}`;
  return ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${agl} heading ${Math.round(deg(I.ax - x, I.az - z))}${speed} as ${as}`);
}

/** The Edge: walk from the isles site toward the world centre until the def weight drops under the Edge. */
function findEdge(S: IslesSystem, sx: number, sz: number): { x: number; z: number; heading: number } | null {
  // try the direction back toward the centre first, then 7 others
  const base = Math.atan2(-sz, -sx);
  for (let k = 0; k < 8; k++) {
    const a = base + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * (Math.PI / 4);
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    let lastIn = 0;
    for (let s = 200; s < 40000; s += 200) {
      const w = S.weightAt(sx + dx * s, sz + dz * s);
      if (w >= ISLE.edgeW + ISLE.edgeBand) {
        lastIn = s;
        continue;
      }
      if (w < ISLE.edgeW - ISLE.edgeBand) {
        // refine between lastIn and s, then stand 140 m on the plateau side
        let lo = lastIn;
        let hi = s;
        for (let i = 0; i < 10; i++) {
          const m = (lo + hi) / 2;
          if (S.weightAt(sx + dx * m, sz + dz * m) >= ISLE.edgeW) lo = m;
          else hi = m;
        }
        const d = hi + 160;
        return { x: sx + dx * d, z: sz + dz * d, heading: deg(-dx, -dz) };
      }
    }
  }
  return null;
}

// ─────────────────────────────── commands ───────────────────────────────

const DOC_ISLES =
  'isles [status | go [car|air|jumbo|hero] [high|cathedral|pyramid|arch|nearest] | cut [nearest] | bridge drop | restore] — B15 Floating isles (ring 2, north-west): status; go = onto an isle by car (on its top: drive its road onto a chain bridge) or flying at it (air default: a jet; jumbo; hero = floating beside it); cut = half the anchor chains of the nearest isle snap: it tilts toward the cut side, drifts into its neighbour (a grinding slow-motion collision that frees that one too) and sinks into the cloud sea; bridge drop [now] = the nearest chain bridge splits, both halves swing down like pendulums (cars roll onto it first and ride the halves down into the clouds, 2.5 s later; now = at once, with whatever is on it); traffic [fill | on | off] = the cars driving the isle roads and chain bridges (fill = 4 onto the nearest bridge now); scatter = every swift flock near you bursts away; restore = every isle hangs again. Weapons / rams cut chains too (hp 6,000 each). See also: edge';

function islesCmd(args: string[], _raw: string, ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the floating isles are not running';
  const sub = args[0] ?? 'status';
  const w = args.slice(1);
  if (sub === 'status' || sub === 'info') return JSON.stringify(S.status());
  if (sub === 'restore' || sub === 'repair') {
    S.restore();
    return '☁️ every isle hangs on its chains again';
  }
  if (sub === 'go' || sub === 'goto' || sub === 'fly' || sub === 'drive') {
    const from = searchFrom(ctx);
    if (!from) return 'error: no floating isles within reach';
    const I = pickIsle(S, from.x, from.z, w);
    if (!I) return 'error: no isle found there (biome go isles)';
    const h = how(w, sub === 'drive' ? 'car' : 'air');
    const rep = goIsle(ctx, S, I, h, w);
    const what = I.kind === 1 ? 'the Chain Cathedral' : I.kind === 2 ? 'an inverted-pyramid isle' : I.kind === 3 ? 'a stone-arch isle' : I.top >= 1380 ? 'High Isle' : 'a floating isle';
    return rep.startsWith('error') ? rep : `☁️ ${what}: ${km(I.R * 2)} across, ${km(I.top - ISLE.sea)} over the cloud sea, ${I.chains} chains, ${I.falls} waterfall${I.falls === 1 ? '' : 's'}, ${S.neighbours(I).length} chain bridge${S.neighbours(I).length === 1 ? '' : 's'} · ${rep}`;
  }
  if (sub === 'cut' || sub === 'snap' || sub === 'free') {
    const run = (): string => {
      const L = S.nearestLive((l) => !l.fate.drift && l.fate.tc.some((v) => v < 0));
      if (!L) return 'error: no anchored isle loaded near you (isles go first)';
      const n = S.cutIsle(L);
      return `⛓️ ${n} of ${L.I.chains} chains snap: the isle tilts toward the cut side and drifts (${L.I.chains >= 12 ? 'the Chain Cathedral' : 'watch it hit its neighbour'})`;
    };
    if (!S.active || S.live.size === 0) {
      S.whenLoaded(() => say(ctx, run()), 4);
      return '⛓️ the nearest isle will be cut loose as soon as the isles are loaded (isles go first)';
    }
    return run();
  }
  if (sub === 'traffic' || sub === 'cars') {
    const v = w[0] ?? 'status';
    if (v === 'off' || v === 'on') {
      IC.traffic = v === 'on';
      if (!IC.traffic) S.traffic.clear();
      return `🚗 isle traffic ${v}`;
    }
    if (v === 'fill' || v === 'jam') {
      const B = S.nearestBridge();
      if (!B) return 'error: no intact chain bridge loaded near you (isles go car first)';
      const n = S.traffic.fill(B, Math.max(1, Math.min(8, parseInt(w[1] ?? '4', 10) || 4)));
      return `🚗 ${n} cars roll onto the nearest chain bridge (${km(B.len)}) · isles bridge drop now`;
    }
    return JSON.stringify(S.traffic.stats);
  }
  if (sub === 'scatter' || sub === 'swifts' || sub === 'birds') {
    const f = S.focus(new THREE.Vector3());
    const o = ctx.origin.offset;
    S.swifts.scatter({ pickIsle: (ax, az, r, not, out) => S.pickSwiftIsle(ax, az, r, not, out) }, f.x + o.x, f.y, f.z + o.z, 3000);
    return `🐦 ${Math.round(S.swifts.mesh.count)} swifts scatter between the isles`;
  }
  if (sub === 'bridge' || sub === 'bridges') {
    const run = (): string => {
      const B = S.nearestBridge();
      if (!B) return 'error: no intact chain bridge loaded near you (isles go first)';
      const t = 0.35 + Math.random() * 0.3;
      // the falling sky road: traffic rolls onto the deck first (unless `now`)
      const cars = w.includes('now') || !IC.traffic ? 0 : S.traffic.fill(B, 4);
      if (cars > 0) {
        window.setTimeout(() => {
          if (S.bridges.get(B.key) === B) S.breakBridge(B, t);
        }, 2500);
        return `🌉 ${cars} cars roll onto the chain bridge (${km(B.len)}): in 2.5 s it splits and both halves swing them down into the clouds`;
      }
      S.breakBridge(B, t);
      return `🌉 the chain bridge (${km(B.len)}) splits: both halves swing down into the clouds`;
    };
    if (!S.active || S.bridges.size === 0) {
      S.whenLoaded(() => say(ctx, run()), 4);
      return '🌉 the nearest chain bridge will drop as soon as the isles are loaded';
    }
    return run();
  }
  return `error: isles ${sub}? (${DOC_ISLES})`;
}

const DOC_EDGE = 'edge [go] [car|air|hero] — B15: the Edge, where the land of the floating isles ends in an 800 m cliff over the cloud sea: a car 160 m from the drop facing the void (default; then `gas`), a jet or the hero over it. Fall below the cloud sea in a car or on foot and the reset runs.';

function edgeCmd(args: string[], _raw: string, ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the floating isles are not running';
  const w = args[0] === 'go' ? args.slice(1) : args;
  const from = searchFrom(ctx);
  if (!from) return 'error: no floating isles within reach';
  const s = ctx.terrain?.findBiome?.('isles', from.x, from.z);
  const E = findEdge(S, s?.ax ?? from.x, s?.az ?? from.z);
  if (!E) return 'error: the Edge was not found around the isles site';
  const h = how(w, 'car');
  if (h === 'car') {
    const rep = ctx.commands.exec(`teleport at ${Math.round(E.x)} ${Math.round(E.z)} alt ground heading ${Math.round(E.heading)} as car`);
    return rep.startsWith('error') ? rep : `☁️ the Edge: the land ends 160 m ahead in an 800 m cliff, the cloud sea below, isles hanging beyond (gas!) · ${rep}`;
  }
  const rep = ctx.commands.exec(`teleport at ${Math.round(E.x)} ${Math.round(E.z)} agl ${h === 'hero' ? 40 : 200} heading ${Math.round(E.heading)}${h === 'hero' ? ' as hero' : ' speed 120 as plane.viper'}`);
  return rep.startsWith('error') ? rep : `☁️ over the Edge · ${rep}`;
}

registerAgentCommand('isles', islesCmd, DOC_ISLES, { feature: NAME, aliases: ['skyisles', 'floatingisles'] });
registerAgentCommand('edge', edgeCmd, DOC_EDGE, { feature: NAME });
registerAgentState('isles', () => (sys ? sys.status() : null));

// ─────────────────────────────── places, targets ───────────────────────────────

registerPlace(
  lazyPlaces({
    feature: NAME,
    reuse: 12000,
    ready: (ctx) => !!sys && !!ctx.terrain?.findBiome,
    steps: function* (ctx: GameContext): PlaceSteps {
      const S = sys!;
      const list: PlaceDef[] = [];
      const from = searchFrom(ctx);
      if (!from) return list;
      yield;
      const s = ctx.terrain?.findBiome?.('isles', from.x, from.z);
      const sx = s?.ax ?? from.x;
      const sz = s?.az ?? from.z;
      const E = findEdge(S, sx, sz);
      if (E) list.push({ id: 'isles.edge', name: 'Floating isles · The Edge', icon: '☁️', category: 'biome', feature: NAME, ax: E.x, az: E.z, ring: 2, blurb: 'The land ends in an 800 m cliff over a sea of white cloud; islands hang in the sky beyond. Drive off it.', arrive: { agl: 0, speed: 0, heading: E.heading } });
      yield;
      // isles around the site: High Isle (the highest), the Chain Cathedral, a bridged isle (Isle Road)
      const all: IsleRec[] = [];
      forIslesInRect(CONFIG.game.seed, sx - 5000, sz - 5000, sx + 5000, sz + 5000, (I) => {
        all.push(I);
      });
      const ok: IsleRec[] = [];
      for (let i = 0; i < all.length; i++) {
        if (S.isValid(all[i])) ok.push(all[i]);
        if (i % 40 === 39) yield;
      }
      const ground = ISLE.floor;
      if (ok.length) {
        const high = ok.reduce((a, b) => (b.top > a.top ? b : a));
        list.push({ id: 'isles.high', name: 'Floating isles · High Isle', icon: '🗼', category: 'biome', feature: NAME, ax: high.ax + high.R + 1200, az: high.az, ring: 2, blurb: `The highest isle around: ${Math.round(high.top)} m up, ${Math.round(high.R * 2)} m across, a lighthouse on its rim.`, arrive: { agl: Math.round(high.top + 40 - ground), speed: 130, heading: 270 } });
        const cat = ok.find((I) => I.kind === 1);
        if (cat) list.push({ id: 'isles.cathedral', name: 'Floating isles · Chain Cathedral', icon: '⛪', category: 'biome', feature: NAME, ax: cat.ax + cat.R + 1200, az: cat.az, ring: 2, blurb: 'An isle held by twelve chains, a chapel on top. Cut six and watch it go.', arrive: { agl: Math.round(cat.top + 40 - ground), speed: 130, heading: 270 } });
        yield;
        const road = ok.find((I) => I.R > 120 && S.neighbours(I).length >= 2) ?? ok.find((I) => S.neighbours(I).length > 0);
        if (road) list.push({ id: 'isles.road', name: 'Floating isles · Isle Road', icon: '🌉', category: 'biome', feature: NAME, ax: road.ax - road.R - 1200, az: road.az, ring: 2, blurb: 'Chain bridges with plank decks swing from isle to isle over the clouds (isles go car to drive them).', arrive: { agl: Math.round(road.top + 30 - ground), speed: 130, heading: 90 } });
      }
      return list;
    },
  }),
);

registerTargetProvider((words, ctx) => {
  if (!sys || !words.length) return null;
  const w0 = words[0];
  if (w0 === 'isle' || w0 === 'isles' || w0 === 'floating' || w0 === 'cathedral' || (w0 === 'high' && words[1] === 'isle')) {
    const from = searchFrom(ctx);
    if (!from) return null;
    const I = pickIsle(sys, from.x, from.z, words);
    return I ? { x: I.ax, z: I.az, name: I.kind === 1 ? 'the Chain Cathedral' : 'a floating isle' } : null;
  }
  return null;
}, NAME);

// ─────────────────────────────── god menu, Codex ───────────────────────────────

const GOD: { id: string; label: string; icon: string; command: string }[] = [
  { id: 'isles.go', label: 'Fly between the floating isles', icon: '☁️', command: 'isles go air' },
  { id: 'isles.drive', label: 'Drive on an isle', icon: '🚗', command: 'isles go car' },
  { id: 'isles.edge', label: 'Drive off the Edge', icon: '🧗', command: 'edge go car' },
  { id: 'isles.cut', label: 'Cut the nearest isle loose', icon: '⛓️', command: 'isles cut nearest' },
  { id: 'isles.bridge', label: 'Drop the nearest chain bridge (with traffic)', icon: '🌉', command: 'isles bridge drop' },
  { id: 'isles.traffic', label: 'Send cars onto the nearest chain bridge', icon: '🚗', command: 'isles traffic fill' },
  { id: 'isles.restore', label: 'Hang every isle again', icon: '🔗', command: 'isles restore' },
];
for (const g of GOD) {
  registerGodItem({
    id: g.id,
    tab: 'chaos',
    section: 'Floating isles',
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
  id: 'B15',
  title: 'Floating isles',
  pitch:
    'Islands hanging over a cloud abyss: cut their chains and watch them collide. North-west in the uncanny ring the land ends at the Edge, an 800 m cliff dropping into a void filled with a sea of white cloud. Out over it hang islands of rock 60 to 600 m across, 200 to 1,500 m up: meadows, woods and cottages on top, raw stone and dangling roots below, waterfalls pouring off their rims and unravelling into mist before they reach the clouds. Iron chains as thick as a car anchor them into the depths; plank chain bridges swing from isle to isle. Shoot or ram the chains and they snap with a whip of links (real iron links tumbling into the void): with half of them gone the isle tilts (trees and cottages slide off its meadows and tumble over the rim), drifts into its neighbour in a grinding slow-motion crash that throws boulders off both rims and tears that one loose too, and sinks into the cloud sea, waterfalls still pouring. Cars potter along the dirt roads of the isles and over the chain bridges, queueing behind wrecks and behind you: bomb a bridge with traffic on it and both halves swing down like pendulums, the cars sliding off the planks and raining into the clouds, each vanishing with a puff. Cars heading for a bridge that is gone stop at the edge, nose over the void. Flocks of swifts dart between the isles, diving under the rims, and scatter at every blast. Drive off the Edge and you fall, and fall, into the clouds.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Floating isles, or Places → The Edge / High Isle / Isle Road / Chain Cathedral. Tab → Chaos → Floating isles → Cut the nearest isle loose, Drop the nearest chain bridge (with traffic), Send cars onto the nearest chain bridge, Drive off the Edge. Ram the isle cars, shoot them (they stall and skid), or blow up the bridge under them.',
    pad: 'GOD → Teleport → Places → The Edge · GOD → Chaos → Floating isles.',
    phone: '☰ GOD → Teleport → Places → The Edge · ☰ → Chaos → Floating isles.',
  },
  tryIt: 'time 17:30; isles go air; wait 6; isles cut nearest',
});

