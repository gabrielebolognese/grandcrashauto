/**
 * S05 · Towns & villages (feature `towns`, slot postVehicle, `ctx.features.towns`): every country road leads somewhere.
 * Small procedural towns (main street 500–900 m, 30–80 buildings, 1–3 cross streets, a square with a fountain and
 * people) and villages (200–350 m, 8–20 buildings, 2 landmarks) strung along the R01 country roads, styled by biome:
 * pastel (ring 0), alpine chalets, adobe desert towns, swamp stilt villages, candy towns, neon towns, voxel villages.
 * Landmarks: an S07 gas station (one hit and the forecourt walks), a chrome diner with its neon pole sign, an L-shaped
 * two-storey motel (MOTEL + VACANCY neon), a 30 m water tower with the town's name, a chapel with an 18 m bell tower,
 * the square. Every building is a D02 lot (floor-by-floor fracture). Lit windows + lamps at dusk.
 * Pure placement + layout: gen.ts · styles: styles.ts · runtime: TownSystem.ts · render: render.ts + the pooled
 * facade renderer (src/world/render/PooledBuildings.ts). Commands: `towns`, `towns go|find|reset|info`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { CommandTarget } from '../../game/commands';
import { registerFeature } from '../../game/features';
import { TOWNS } from './config';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { findBiome } from '../../terrain/gen/field';
import { getRoute } from '../../highway/net/route';
import { len2 } from '../../core/math';
import { TownSystem, type Town } from './TownSystem';
import { layoutCached, layoutTown, rememberTown, townsInRect, type TownLayout, type TownSite } from './gen';
import { STYLE_IDS, townStyle } from './styles';

const NAME = 'towns';

/** Public API (ctx.features.towns). */
export interface TownsApi {
  /** Loaded towns nearest first. */
  nearest(): Town[];
  /** Known town sites (scanned around the player) nearest first. */
  known(limit?: number): { site: TownSite; dist: number }[];
  /** Rebuild every loaded town (or one): buildings, water tower, gas station. */
  reset(t?: Town): number;
  /** S11: cut (on) / restore a town's mains (ax / az ABSOLUTE: where the line comes in); towns cut off now. */
  cutPower?(key: string, on: boolean, ax?: number, az?: number): boolean;
  cutKeys?(): string[];
}

declare module '../../game/features' {
  interface FeatureMap {
    towns: TownsApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** S05: a town / village was built around the player. */
    'towns.loaded': { key: string; name: string };
    /** `down` = lots that lay in ruins when it unloaded (T1 hook, TODO-Z04: the far silhouette keeps the gaps). */
    'towns.unloaded': { key: string; down?: number[] };
    /** S05: a water tower burst; the flood runs down the main street (position LOCAL). */
    'towns.flood': { key: string; name: string; position: THREE.Vector3 };
  }
}

let sys: TownSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['S05'],
  slot: 'postVehicle',
  create(ctx) {
    gctx = ctx;
    sys = new TownSystem(ctx);
    ctx.features.towns = {
      nearest: () => sys!.nearest(),
      known: (n) => sys!.knownNearest(n ?? 12),
      reset: (t) => sys!.reset(t),
      cutPower: (key, on, ax, az) => sys!.cutPower(key, on, ax, az),
      cutKeys: () => sys!.cutKeys(),
    };
    return sys;
  },
});

// ─────────────────────────────── helpers ───────────────────────────────
const compass = (dx: number, dz: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) / 45) % 8];
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);

/** Biome key to search for a style (towns find <style>). */
const STYLE_BIOME: Record<string, string> = { pastel: 'farmland', alpine: 'alpine', adobe: 'desert', stilt: 'swamp', candy: 'candy', neon: 'neon', voxel: 'voxel' };

/** The layout of a site (memo, else route + layout now: commands only). */
function layoutOf(s: TownSite): TownLayout | null {
  const got = layoutCached(s.key);
  if (got !== undefined) return got;
  try {
    const r = getRoute(s.edge);
    return r ? layoutTown(s, r) : null;
  } catch {
    return null;
  }
}

/** Synchronous search around an ABSOLUTE point (commands): kept towns within r. */
function searchAround(cx: number, cz: number, r: number): TownSite[] {
  const out: TownSite[] = [];
  try {
    for (const s of townsInRect(cx - r, cz - r, cx + r, cz + r)) {
      rememberTown(s);
      sys?.known.set(s.key, s);
      out.push(s);
    }
  } catch {
    /* lattice error */
  }
  return out;
}

interface Entry {
  site: TownSite;
  dist: number;
  town: Town | null;
}

function townList(search: boolean, style?: string): Entry[] {
  if (!sys) return [];
  const f = sys.focusAbs({ x: 0, z: 0 });
  let list = sys.knownNearest(400);
  if (style) list = list.filter((e) => e.site.style === style);
  if (search && (!list.length || list[0].dist > 8000)) {
    if (style && style !== 'pastel') {
      const b = findBiome(STYLE_BIOME[style] ?? style, f.x, f.z);
      if (b) searchAround(b.ax, b.az, 5000);
    } else searchAround(f.x, f.z, 6000);
    list = sys.knownNearest(400);
    if (style) list = list.filter((e) => e.site.style === style);
  }
  return list.slice(0, 40).map((e) => ({ ...e, town: sys!.towns.get(e.site.key) ?? null }));
}

function pick(arg: string | undefined, style?: string): Entry | null {
  if (!sys) return null;
  const list = townList(true, style);
  if (!list.length) return null;
  if (!arg) return list[0];
  if (arg === 'village' || arg === 'villages') return list.find((e) => e.site.size === 'village') ?? null;
  if (arg === 'town' || arg === 'big') return list.find((e) => e.site.size === 'town') ?? null;
  const n = parseInt(arg, 10);
  if (Number.isFinite(n) && String(n) === arg) return list[Math.max(0, Math.min(list.length - 1, n - 1))] ?? null;
  const a = arg.toLowerCase();
  const id = a.startsWith('town-') ? a : `town-${a}`;
  return list.find((e) => e.site.key === id) ?? list.find((e) => e.site.name.toLowerCase() === a) ?? list.find((e) => e.site.name.toLowerCase().includes(a)) ?? null;
}

function teleportTo(ctx: GameContext, e: Entry, air: boolean): string {
  const L = layoutOf(e.site);
  if (L && !air) {
    const r = ctx.commands.exec(`teleport at ${Math.round(L.arrive.x)} ${Math.round(L.arrive.z)} heading ${Math.round(L.arrive.heading)}`);
    if (r.startsWith('error')) return r;
  } else {
    const x = L ? L.square.x : e.site.ax, z = L ? L.square.z : e.site.az;
    const h = L ? Math.round(L.arrive.heading) : 0;
    const r = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${air ? 90 : 150} heading ${h}`);
    if (r.startsWith('error')) return r;
  }
  sys?.poke();
  const st = townStyle(e.site.style);
  const marks = e.site.landmarks.map((m) => LANDMARK_WORD[m]).join(', ');
  return `🏘️ ${air ? 'above' : 'driving into'} ${e.site.name} (${e.site.key}) · ${st.name.toLowerCase()} ${e.site.size}${L ? ` · ${L.buildings} buildings` : ''} · ${marks}`;
}

const LANDMARK_WORD: Record<string, string> = { gas: '⛽ gas station', diner: '🍔 diner', motel: '🛏️ motel', tower: '💧 water tower', chapel: '⛪ chapel', square: '⛲ square' };

// ─────────────────────────────── command ───────────────────────────────
const DOC =
  `towns [go [n|id|name] [air] | find <style> | crane [id] | flood [id] | pop [n] | reset [id] | info [id]] · towns and villages along the country roads (styles: ${STYLE_IDS.join(', ')}): nearest first with id, name, style, size, distance, bearing, buildings · ` +
  'towns go [n|name] = drive into town n on its main street (air = 90 m above the square) · towns crane = stand at the gate of the construction site of the nearest town (wrecking-ball crawler + tower crane; crane go climbs in) · towns find neon = nearest town of a style (searches that biome) · towns flood = snap a leg of the nearest water tower: it tips over, bursts and a wave runs down the main street · towns pop [n] = break the n buildings nearest you (voxel towns pop into cubes, others fracture shops first: storefront glass) · towns reset = rebuild the loaded towns (buildings, water tower, gas station) · ' +
  'targets for fly: target town | target <town name> | target water tower | target motel | target diner | target chapel | target gas station';

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    if (!sys) return 'error: the towns feature is not running';
    const sub = (args[0] ?? '').toLowerCase();
    if (sub === 'reset' || sub === 'restore' || sub === 'rebuild') {
      const e = args[1] ? pick(args[1]) : null;
      if (args[1] && !e?.town) return `error: town "${args[1]}" is not loaded (towns lists them)`;
      const n = sys.reset(e?.town ?? undefined);
      return n ? `♻️ ${n === 1 && e ? e.site.name : `${n} town${n > 1 ? 's' : ''}`} rebuilt: buildings, water tower, gas station` : 'no town loaded';
    }
    if (sub === 'go' || sub === 'tp' || sub === 'drive') {
      const air = args.includes('air');
      const rest = args.slice(1).filter((a) => a !== 'air');
      const style = rest.find((a) => STYLE_IDS.includes(a.toLowerCase()))?.toLowerCase();
      const which = rest.filter((a) => a.toLowerCase() !== style).join(' ') || undefined;
      const e = pick(which, style);
      if (!e) return `error: no ${style ?? ''} town found${style ? ' (towns find ' + style + ')' : ''}`;
      return teleportTo(ctx, e, air);
    }
    if (sub === 'crane' || sub === 'cranes' || sub === 'site' || sub === 'construction') {
      // ASK-T6 (Y06): every town has a construction site (wrecking-ball crawler + tower crane) on a free lot
      const e = args[1] ? pick(args.slice(1).join(' ')) : null;
      if (args[1] && !e?.town) return `error: town "${args[1]}" is not loaded (towns go ${args[1]} first)`;
      const t = e?.town ?? sys.nearest().find((x) => x.craneSpot || (x.site.size === 'town' && x.craneSpot === undefined)) ?? null;
      if (!t) return 'error: no town with a construction site loaded nearby (towns go first; villages have none)';
      const sp = t.craneSpot;
      if (!sp) {
        if (sp === null) return `error: ${t.site.name} has no free flat lot for a construction site`;
        ctx.commands.exec(`teleport at ${Math.round(t.L.arrive.x)} ${Math.round(t.L.arrive.z)} heading ${Math.round(t.L.arrive.heading)}`);
        sys.poke();
        return `🏗️ ${t.site.name}: the site is being laid out · run towns crane again in a moment`;
      }
      // in front of the gate, facing the yard
      const gx = Math.sin(sp.yaw), gz = Math.cos(sp.yaw);
      const x = sp.ax + gx * (sp.d / 2 + 22), z = sp.az + gz * (sp.d / 2 + 22);
      const h = ((Math.atan2(-gx, gz) * 180) / Math.PI + 360) % 360;
      const r = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} heading ${Math.round(h)}`);
      if (r.startsWith('error')) return r;
      sys.poke();
      return `🏗️ ${t.site.name} Heights: ${sp.w} × ${sp.d} m construction site ${sp.kind === 'street' ? 'at the end of a cross street' : 'beside the main street'} · crane go = climb into the wrecking-ball crawler, crane tower = the tower crane`;
    }
    if (sub === 'flood' || sub === 'topple' || sub === 'tower') {
      const e = args[1] ? pick(args[1]) : null;
      if (args[1] && !e?.town) return `error: town "${args[1]}" is not loaded (towns go ${args[1]} first)`;
      const t = e?.town ?? sys.nearest().find((x) => x.tower && !x.tower.isDown && x.tower.handle) ?? null;
      if (!t) return 'error: no standing water tower loaded nearby (towns go first; villages may have none)';
      if (!t.tower?.handle) return `error: ${t.site.name} has no breakable water tower (D03 collapse not running)`;
      if (t.tower.isDown) return `error: the ${t.site.name} water tower is already down (towns reset ${t.key.slice(5)})`;
      const focus = ctx.control?.active?.focus;
      if (!t.tower.shootLeg(focus ?? undefined)) return 'error: could not break a leg';
      return `💧 ${t.site.name}: a leg of the water tower snaps · it tips toward you, bursts and floods the main street (${Math.round(t.dist)} m away)`;
    }
    if (sub === 'pop' || sub === 'break' || sub === 'smash') {
      const n = Math.max(1, Math.min(40, parseInt(args[1] ?? '3', 10) || 3));
      const r = sys.popNearest(n);
      if (!r) return 'error: no town loaded nearby (towns go first; towns go voxel for the cube towns)';
      if (!r.popped) return `error: nothing left standing to break near you in ${r.town.site.name} (R restores)`;
      return r.voxel
        ? `🧊 ${r.town.site.name}: ${r.popped} building${r.popped > 1 ? 's' : ''} popped into cubes (R stands them back up)`
        : `🪟 ${r.town.site.name}: ${r.popped} building${r.popped > 1 ? 's' : ''} broken (shops first: the storefront glass bursts)`;
    }
    if (sub === 'find' || sub === 'search') {
      const style = (args[1] ?? '').toLowerCase();
      if (style && !STYLE_IDS.includes(style)) return `error: unknown style "${style}" (${STYLE_IDS.join(', ')})`;
      const list = townList(true, style || undefined);
      if (!list.length) return `error: no ${style} town found near you or around the nearest ${STYLE_BIOME[style] ?? 'land'}`;
      const e = list[0];
      const f0 = sys.focusAbs({ x: 0, z: 0 });
      return `🏘️ nearest ${style || ''} ${e.site.size}: ${e.site.name} (${e.site.key}) · ${km(e.dist)} ${compass(e.site.ax - f0.x, e.site.az - f0.z)} · towns go ${e.site.key.slice(5)}`;
    }
    if (sub === 'info') {
      const e = pick(args[1]);
      if (!e) return 'error: no town found';
      const L = layoutOf(e.site);
      const t = e.town;
      return [
        `🏘️ ${e.site.name} (${e.site.key}) · ${townStyle(e.site.style).name.toLowerCase()} ${e.site.size} · biome ${e.site.biome} · ring ${e.site.ring} · ${km(e.dist)}`,
        L ? `  main street ${Math.round(L.s1 - L.s0)} m on ${e.site.edge} · ${L.buildings} buildings · ${L.spurs.length} cross streets · ${L.lamps.length} lamps · ${L.parked.length} parked cars · gas ${L.gas ? 'yes' : 'no'} · water tower ${L.tower ? 'yes' : 'no'}` : '  no layout yet',
        t ? `  loaded · physics ${t.physics ? 'on' : 'off'} · buildings down / live ${t.stats.hiddenLots} · people spots ${t.ambientIds.filter((i) => i >= 0).length}` : '  not loaded',
        t && t.site.size === 'town' ? `  🏗️ construction site: ${t.craneSpot ? `${t.craneSpot.w} × ${t.craneSpot.d} m (${t.craneSpot.kind})${t.crane >= 0 ? ' · cranes up' : ' · cranes within ' + TOWNS.cranes.radius + ' m'}` : t.craneSpot === null ? 'no free flat lot' : 'not picked yet'}` : '',
      ].filter(Boolean).join('\n');
    }
    const style = STYLE_IDS.includes(sub) ? sub : undefined;
    const list = townList(true, style);
    if (!list.length) return 'error: no towns found near you';
    const f0 = sys.focusAbs({ x: 0, z: 0 });
    const lines = list.slice(0, 10).map((e, i) => {
      const s = e.site;
      const L = layoutCached(s.key);
      const b = L ? `${L.buildings} buildings` : `~${s.size === 'town' ? '30–80' : '8–20'} buildings`;
      return `  ${i + 1}. ${s.name} (${s.key}) · ${townStyle(s.style).name.toLowerCase()} ${s.size} · ${km(e.dist)} ${compass(s.ax - f0.x, s.az - f0.z)} · ${b}${e.town ? ' · loaded' : ''} · at ${Math.round(s.ax)} ${Math.round(s.az)}`;
    });
    const st = sys.stats;
    return [
      `🏘️ ${list.length} town${list.length > 1 ? 's' : ''} / villages known (nearest first) · loaded ${st.loaded} (${st.buildings} buildings, physics ${st.physics}) · floods ${st.floods}`,
      ...lines,
      '(towns go [n] · towns go air · towns find neon · fly airliner agl 40 target <town> in 10)',
    ].join('\n');
  },
  DOC,
  { feature: NAME, aliases: ['town', 'villages'] },
);

// ─────────────────────────────── targets (fly … target <town> | water tower | motel …) ───────────────────────────────
let lastAim: { x: number; y: number; z: number } | null = null;
const _a = new THREE.Vector3();

function townTarget(ctx: GameContext, words: readonly string[]): CommandTarget | null {
  if (!sys) return null;
  const q = words.join(' ').trim().toLowerCase().replace(/^the /, '').replace(/^nearest /, '');
  if (!q) return null;
  const kinds: Record<string, string> = { 'water tower': 'tower', watertower: 'tower', tower: 'tower', motel: 'motel', diner: 'diner', chapel: 'chapel', church: 'chapel', 'bell tower': 'chapel', square: 'square', 'town square': 'square', fountain: 'square' };
  const kind = kinds[q];
  const isTown = q === 'town' || q === 'towns' || q === 'village' || q === 'main street' || q === 'small town';
  void _a;
  const f = sys.focusAbs({ x: 0, z: 0 });
  // a town by name / id (known ones; a search when nothing matches nearby)
  if (!kind && !isTown) {
    const id = q.startsWith('town-') ? q : '';
    const hit = sys.knownNearest(400).find((e) => e.site.key === id || e.site.name.toLowerCase() === q);
    if (!hit) return null;
    const L = layoutOf(hit.site);
    const p = L ? streetAim(L) : { x: hit.site.ax, y: 0, z: hit.site.az };
    lastAim = { x: p.x, y: p.y + 3, z: p.z };
    return { x: p.x, z: p.z, name: hit.site.name };
  }
  // loaded towns first (exact aim), then any known one
  for (const t of sys.nearest()) {
    if (t.dist > 12000) break;
    const L = t.L;
    if (isTown) {
      if (q === 'village' && t.site.size !== 'village') continue;
      const p = streetAim(L);
      lastAim = { x: p.x, y: p.y + 3, z: p.z };
      return { x: p.x, z: p.z, name: `the main street of ${t.site.name}` };
    }
    const tw = L.tower;
    if (kind === 'tower' && tw) {
      lastAim = { x: tw.x, y: tw.y + tw.legH + tw.tankH * 0.5, z: tw.z };
      return { x: tw.x, z: tw.z, name: `the water tower of ${t.site.name}` };
    }
    if (kind === 'square' && t.site.landmarks.includes('square')) {
      lastAim = { x: L.square.x, y: L.square.y + 2, z: L.square.z };
      return { x: L.square.x, z: L.square.z, name: `the square of ${t.site.name}` };
    }
    if (kind === 'motel' || kind === 'diner' || kind === 'chapel') {
      const lot = L.lots.find((l) => l.kind === (kind === 'chapel' ? 'bell' : kind));
      if (lot) {
        lastAim = { x: lot.box.x, y: lot.box.y - lot.box.baseOff + 3, z: lot.box.z };
        return { x: lot.box.x, z: lot.box.z, name: `the ${kind} of ${t.site.name}` };
      }
    }
  }
  if (!isTown) return null;
  const e = townList(true).find((x) => q !== 'village' || x.site.size === 'village');
  if (!e) return null;
  const L = layoutOf(e.site);
  const p = L ? streetAim(L) : { x: e.site.ax, y: 0, z: e.site.az };
  lastAim = { x: p.x, y: p.y + 3, z: p.z };
  void f;
  return { x: p.x, z: p.z, name: e.site.name };
}

/** Aim point: the main street's centre (ABSOLUTE). */
function streetAim(L: TownLayout): { x: number; y: number; z: number } {
  // the arrival point is on the lane ~120 m before the centre; the street centre is between it and the square
  const x = (L.arrive.x + L.square.x) / 2, z = (L.arrive.z + L.square.z) / 2;
  return { x, y: L.square.y, z };
}

/** `target <town words>` + its aim height (Z00 registries; were findTarget / towers.aimAt wrappers). */
registerTargetProvider((words, ctx) => {
  try {
    return townTarget(ctx, words);
  } catch {
    return null;
  }
}, NAME);
registerAimProvider((ax, az) => {
  const l = lastAim;
  return l && Math.abs(l.x - ax) < 30 && Math.abs(l.z - az) < 30 ? l.y : null;
}, NAME);

// ─────────────────────────────── places ───────────────────────────────
const placeCache = { t: -1e9, n: -1, list: [] as PlaceDef[] };

registerPlace(
  Object.assign(
    (ctx: GameContext): PlaceDef[] => {
      if (!sys || !ctx.origin) return [];
      const now = performance.now();
      if (now - placeCache.t < 2000 && placeCache.n === sys.known.size + sys.stats.builds) return placeCache.list;
      const out: PlaceDef[] = [];
      for (const e of sys.knownNearest(10)) {
        const s = e.site;
        const L = layoutCached(s.key);
        const st = townStyle(s.style);
        const blurb = `${st.name} ${s.size} · ${s.landmarks.map((m) => LANDMARK_WORD[m].split(' ')[0]).join('')}${L ? ` · ${L.buildings} buildings` : ''}`;
        if (L) out.push({ id: s.key, name: s.name, icon: '🏘️', category: 'city', feature: NAME, ax: L.arrive.x, az: L.arrive.z, ring: s.ring, arrive: { heading: L.arrive.heading }, blurb });
        else out.push({ id: s.key, name: s.name, icon: '🏘️', category: 'city', feature: NAME, ax: s.ax, az: s.az, ring: s.ring, arrive: { agl: 150 }, blurb });
      }
      placeCache.t = now;
      placeCache.n = sys.known.size + sys.stats.builds;
      placeCache.list = out;
      return out;
    },
    { feature: NAME },
  ),
);

// ─────────────────────────────── state, god menu, codex ───────────────────────────────
registerAgentState(NAME, () => {
  if (!sys) return null;
  const towns = sys.nearest().slice(0, 6).map((t) => ({
    id: t.key, name: t.site.name, style: t.site.style, size: t.site.size, dist: Math.round(t.dist), buildings: t.L.buildings,
    physics: t.physics, down: t.stats.hiddenLots, gas: !!t.gasKey, tower: !!t.L.tower,
    crowdAreas: t.crowdIds.filter((i) => i >= 0).length,
    craneSite: t.crane >= 0 ? t.crane : t.craneSpot === null ? 'none' : t.craneSpot ? 'far' : 'pending',
  }));
  return { ...sys.stats, known: sys.known.size, pool: { ...sys.pool.stats }, towns };
});

const godGo = (cmd: string) => () => gctx && gctx.events.emit('toast', { text: gctx.commands.exec(cmd).replace(/^error: /, '⚠️ ').slice(0, 150), ms: 2600 });
registerGodItem({ id: 'towns.go', tab: 'world', section: 'Towns', label: 'Drive into the nearest town', icon: '🏘️', feature: NAME, kind: 'button', onPress: godGo('towns go'), command: 'towns go' });
registerGodItem({ id: 'towns.village', tab: 'world', section: 'Towns', label: 'Nearest village', icon: '🏡', feature: NAME, kind: 'button', onPress: godGo('towns go village'), command: 'towns go village' });
registerGodItem({ id: 'towns.air', tab: 'world', section: 'Towns', label: 'Above the nearest town', icon: '🪂', feature: NAME, kind: 'button', onPress: godGo('towns go air'), command: 'towns go air' });
registerGodItem({ id: 'towns.crane', tab: 'world', section: 'Towns', label: 'Town construction site (wrecking ball)', icon: '🏗️', feature: NAME, kind: 'button', onPress: godGo('towns crane'), command: 'towns crane' });
registerGodItem({ id: 'towns.reset', tab: 'world', section: 'Towns', label: 'Rebuild the towns', icon: '♻️', feature: NAME, kind: 'button', onPress: () => sys?.reset(), command: 'towns reset' });
registerGodItem({
  id: 'towns.pop', tab: 'chaos', section: 'Towns', label: 'Break the nearest buildings (voxel towns pop into cubes)', icon: '🧊', feature: NAME, kind: 'button',
  onPress: godGo('towns pop 4'), command: 'towns pop 4',
});
registerGodItem({
  id: 'towns.flood', tab: 'chaos', section: 'Towns', label: 'Topple the nearest water tower (flood)', icon: '🌊', feature: NAME, kind: 'button',
  onPress: godGo('towns flood'), command: 'towns flood',
});
registerGodItem({
  id: 'towns.landing', tab: 'chaos', section: 'Towns', label: 'Jumbo down main street (dusk)', icon: '✈️', feature: NAME, kind: 'button',
  onPress: () => gctx && gctx.commands.run('sunset; towns go air; wait 3; fly airliner agl 40 target town in 10'),
  command: 'sunset; towns go air; wait 3; fly airliner agl 40 target town in 10',
});

registerCodex({
  id: 'S05',
  title: 'Towns & villages',
  pitch:
    'Every road leads to a town worth crashing into. Country roads run through small towns and villages styled by the land around them: pastel main streets, alpine chalets, adobe desert towns, swamp villages on stilts, candy towns with frosting roofs, neon towns that glow all night, blocky voxel villages. Each has a gas station that goes up in a chain, a chrome diner with a neon sign, a two-storey motel, a 30 m water tower with the town\'s name on it, a chapel with a bell tower and a square with a fountain and people. Every building breaks floor by floor; shoot a leg of the water tower and it tips over and floods the main street. At dusk the windows and the street lamps light up (neon towns in neon colours), and when the gas station goes up the whole town blacks out. Voxel towns pop into tumbling cubes when you ram or blast them, shop windows burst onto the sidewalk, traffic turns into the cross streets and highway gantries point you to the nearest town. Every town is building something: a fenced construction site with a tower crane and a wrecking-ball crawler aimed at the tallest building on the street.',
  category: 'Places',
  feature: NAME,
  controls: {
    pc: 'No new keys: drive, fly, shoot, crash. Tab → Teleport → 🏘️ towns, or Tab → World → Towns.',
    pad: 'No new buttons: GOD → Teleport → 🏘️ towns, or GOD → World → Towns.',
    phone: 'No new buttons: ☰ GOD → Teleport → 🏘️ towns; town names are pinned on the Map.',
  },
  tryIt: 'sunset; towns go air; wait 3; fly airliner agl 40 target town in 10',
});

void len2;
