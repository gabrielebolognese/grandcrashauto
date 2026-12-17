import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { registerPlace, registry, type PlaceDef } from '../../game/registry';
import { compassOf, formatDistance } from '../../nav/format';
import type { Nav } from '../../nav/Nav';
import { iconFor, type NavPoi } from '../../nav/pois';
import { BIOMES } from '../../terrain/biomes/registry';
import { RING_WORDS } from '../../terrain/biomes/types';
import { biomeSearchKm, findBiome as findBiomeSite, sampleBiome } from '../../terrain/gen/field';
import { halcyonAnchorage, shippingInRect } from '../../terrain/gen/water';
import { ISLAND_ICONS, islandByKey, islandHarbourSite, QUAY_IN } from '../../terrain/gen/islands';
import { len2 } from '../../core/math';

/**
 * G02 · Teleport places. Adapters that put what exists today into the Z00 places registry (ABSOLUTE coordinates,
 * computed by provider functions at query time: the lists grow as the world streams): the start city's POIs
 * (`city.*`), towers (`tower.*`), air-defence sites + terrain features (`site.*`), highway POIs (`road.*`). They carry
 * `feature: 'nav'`: the map lists these POIs itself, so Nav skips the mirrors. Plus the resolver every teleport entry
 * point uses (ids, old map ids, names, biome keys, coordinates) and the distance label of the menu cards.
 */

/** Places whose pose is a real road / deck pose: cars arrive ON it, rolling (city POIs, highway POIs). */
const ROAD_POSE = new Set<string>();

/** Category order + labels (Teleport menu, `places`). */
export const CATEGORIES: { id: PlaceDef['category']; label: string; icon: string }[] = [
  { id: 'city', label: 'Cities', icon: '🏙️' },
  { id: 'airport', label: 'Airports', icon: '✈️' },
  { id: 'biome', label: 'Biomes', icon: '🌍' },
  { id: 'wonder', label: 'Wonders', icon: '🗿' },
  { id: 'island', label: 'Islands', icon: '🏝️' },
  { id: 'egg', label: 'Easter eggs', icon: '🥚' }, // T4 hook (O03)
  { id: 'tower', label: 'Towers', icon: '🗼' },
  { id: 'site', label: 'Sites', icon: '📡' },
  { id: 'road', label: 'Roads', icon: '🛣️' },
  { id: 'custom', label: 'Custom', icon: '📍' },
];

const strip = (id: string, prefix: string) => id.replace(new RegExp(`^${prefix}[-._]`), '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-');

function cityCat(id: string): PlaceDef['category'] {
  if (id === 'airport') return 'airport';
  if (id === 'highway' || id === 'jump') return 'road';
  return 'city';
}

const NATURE = /🗼|🎣|🏔|🌊|🏞|⛰/;

registerPlace(
  Object.assign(
    (ctx: GameContext): PlaceDef[] => {
      const o = ctx.origin?.offset;
      if (!o) return [];
      const out: PlaceDef[] = [];
      const seen = new Set<string>();
      type P = { position: { x: number; y: number; z: number }; yaw: number };
      const add = (id: string, name: string, icon: string, pose: P | undefined, category: PlaceDef['category'], blurb: string, road: boolean) => {
        if (!pose?.position || seen.has(id) || !Number.isFinite(pose.position.x) || !Number.isFinite(pose.position.z)) return;
        seen.add(id);
        if (road) ROAD_POSE.add(id);
        out.push({ id, name, icon, category, feature: 'nav', ax: pose.position.x + o.x, az: pose.position.z + o.z, ay: pose.position.y, yaw: pose.yaw, ring: 0, blurb });
      };
      try {
        const data = ctx.world?.data;
        for (const p of data?.pois ?? []) add(`city.${strip(p.id, 'city')}`, p.name, iconFor(p.id, p.name), p.pose, cityCat(p.id), p.id === 'airport' ? 'the start city’s airport · car park' : 'the start city', true);
      } catch {
        /* world not ready */
      }
      try {
        for (const p of ctx.towers?.pois ?? []) add(`tower.${strip(p.id, 'tower')}`, p.name, p.icon || '🗼', p.pose, 'tower', 'a tower to climb and topple', false);
      } catch {
        /* towers not ready */
      }
      try {
        for (const p of ctx.missiles?.pois ?? []) add(`site.${strip(p.id, 'site')}`, p.name, p.icon || '📡', p.pose, 'site', 'air-defence site: take the turret', false);
      } catch {
        /* missiles not ready */
      }
      try {
        for (const p of ctx.terrain?.pois ?? []) add(`site.${strip(p.id, 'site')}`, p.name, p.icon || '📍', p.pose, 'site', 'out in the wild', false);
      } catch {
        /* terrain not ready */
      }
      try {
        for (const p of ctx.highways?.pois ?? []) add(`road.${strip(p.id, 'hw')}`, p.name, p.icon || '🛣️', p.pose, 'road', 'on the highway network', true);
      } catch {
        /* highways not ready */
      }
      // POIs discovered earlier, known only from the save (their network has not regenerated yet)
      try {
        for (const p of (ctx.nav as unknown as Nav).pois ?? []) {
          if (p.source !== 'saved') continue;
          const nature = NATURE.test(p.icon);
          add(`${nature ? 'site' : 'road'}.${strip(p.id, 'hw')}`, p.name, p.icon, p.pose, nature ? 'site' : 'road', 'discovered earlier', !nature);
        }
      } catch {
        /* nav not ready */
      }
      return out;
    },
    { feature: 'nav' },
  ),
);

// ─────────────────────────────── destinations ───────────────────────────────
/** Where a teleport goes (ABSOLUTE x/z) and how the place would like you to arrive. */
export interface Dest {
  id?: string;
  name: string;
  icon: string;
  ax: number;
  az: number;
  /** A real surface height to land on (road / deck pose). */
  ay?: number;
  /** LOCAL yaw on arrival (the place's own facing). */
  yaw?: number;
  /** deg, 0 = north (the place's arrival heading). */
  heading?: number;
  /** The place's own arrival height (m AGL), used by the 'auto' altitude. */
  agl?: number;
  /** The place's own arrival speed (m/s). */
  speed?: number;
  ring?: number;
  cat?: string;
  /** Its pose is a road / deck pose: cars arrive on it, rolling. */
  road?: boolean;
  blurb?: string;
}

export function destOfPlace(p: PlaceDef): Dest {
  return {
    id: p.id,
    name: p.name || p.id,
    icon: p.icon || '📍',
    ax: p.ax,
    az: p.az,
    ay: typeof p.ay === 'number' && Number.isFinite(p.ay) ? p.ay : undefined,
    yaw: typeof p.yaw === 'number' && Number.isFinite(p.yaw) ? p.yaw : undefined,
    heading: p.arrive?.heading,
    agl: p.arrive?.agl,
    speed: p.arrive?.speed,
    ring: p.ring ?? ringAt(p.ax, p.az),
    cat: p.category,
    road: ROAD_POSE.has(p.id),
    blurb: p.blurb,
  };
}

function destOfPoi(p: NavPoi): Dest {
  const pin = p.source === 'pin';
  return {
    id: p.id,
    name: p.name,
    icon: p.icon,
    ax: p.ax,
    az: p.az,
    ay: p.hasY && !pin ? p.ay : undefined,
    yaw: p.source === 'place' || pin ? undefined : p.pose.yaw,
    heading: p.arrive?.heading,
    agl: p.arrive?.agl,
    speed: p.arrive?.speed,
    ring: p.ring ?? ringAt(p.ax, p.az),
    cat: p.cat ?? (p.source === 'highway' ? 'road' : p.source === 'city' ? 'city' : 'site'),
    road: p.source === 'city' || p.source === 'highway',
    blurb: p.blurb,
  };
}

/** A point by ABSOLUTE coordinates, named after its biome. */
export function destAt(ax: number, az: number, name?: string): Dest {
  let icon = '📍';
  let nm = name ?? '';
  let ring = 0;
  try {
    const m = sampleBiome(ax, az);
    const d = BIOMES[m.a];
    ring = m.ring;
    if (d) {
      icon = d.icon;
      if (!nm) nm = d.name;
    }
  } catch {
    /* no biome field */
  }
  return { name: nm || `${Math.round(ax)} ${Math.round(az)}`, icon, ax, az, ring, cat: 'custom', blurb: `${Math.round(ax)} ${Math.round(az)}` };
}

export function ringAt(ax: number, az: number): number {
  try {
    return sampleBiome(ax, az).ring;
  } catch {
    return 0;
  }
}

export const ringWord = (r: number) => RING_WORDS[Math.max(0, Math.min(4, Math.round(r)))] ?? '';

/** The player's ABSOLUTE position. */
export function hereAbs(ctx: GameContext): { x: number; z: number } {
  try {
    const h = ctx.control.handoff();
    return { x: h.position.x + ctx.origin.offset.x, z: h.position.z + ctx.origin.offset.z };
  } catch {
    return { x: ctx.origin.offset.x, z: ctx.origin.offset.z };
  }
}

/** "42 km NE" from the player ("you are here" within 60 m). */
export function distanceLabel(ctx: GameContext, ax: number, az: number, from = hereAbs(ctx)): string {
  const dx = ax - from.x;
  const dz = az - from.z;
  const d = len2(dx, dz);
  return d < 60 ? 'you are here' : `${formatDistance(d, ctx.settings.values.units)} ${compassOf(dx, dz)}`;
}

/** A biome by key / id / name → its nearest site from the player (W03 search), as a destination. */
export function biomeDest(ctx: GameContext, q: string): Dest | null {
  const s = q.toLowerCase().trim().replace(/^biome\./, '');
  if (!s) return null;
  const d = BIOMES.find((b) => b.key === s || b.id.toLowerCase() === s) ?? BIOMES.find((b) => b.name.toLowerCase() === s.replace(/-/g, ' ')) ?? BIOMES.find((b) => b.key.includes(s) || b.name.toLowerCase().includes(s.replace(/-/g, ' ')));
  if (!d) return null;
  const f = hereAbs(ctx);
  const maxKm = biomeSearchKm();
  const site = ctx.terrain?.findBiome ? ctx.terrain.findBiome(d.key, f.x, f.z, maxKm) : findBiomeSite(d.key, f.x, f.z, CONFIG.game.seed, maxKm * 1000);
  if (!site) return null;
  // arrive facing outward (deeper into the weirdness), like the W02 biome places
  const out = ((Math.atan2(site.ax, -site.az) * 180) / Math.PI + 360) % 360;
  return { id: `biome.${d.key}`, name: d.name, icon: d.icon, ax: site.ax, az: site.az, ring: d.ring, cat: 'biome', heading: d.centre ? 0 : Math.round(out), blurb: `${d.id} · ring ${d.ring} ${ringWord(d.ring)}` };
}

// ─────────────── G02-c · places seen this session (dynamic providers only list what is near you) ───────────────

/**
 * Most providers (lakes, harbours, anchorages, islands, sky borders, biome sites…) list only the places around the
 * player, so an id copied from `places` stopped resolving once you moved away ("teleport anchorage.-1_-1" → unknown
 * place). Every place list we read is remembered here (ABSOLUTE poses are deterministic), and the Teleporter samples
 * the registry again whenever you moved a few km: any place listed once this session stays a teleport target.
 */
const SEEN = new Map<string, PlaceDef>();
const SEEN_MAX = 4000;

function remember(list: readonly PlaceDef[]): void {
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (!p || !p.id || p.category === 'custom') continue;
    const k = p.id.toLowerCase();
    if (SEEN.get(k) === p) continue;
    SEEN.delete(k); // re-insert = most recent (the oldest go first past SEEN_MAX)
    SEEN.set(k, p);
  }
  while (SEEN.size > SEEN_MAX) {
    const first = SEEN.keys().next().value;
    if (first === undefined) break;
    SEEN.delete(first);
  }
}

/** registry.places(ctx), remembered (never throws). */
export function allPlaces(ctx: GameContext): readonly PlaceDef[] {
  try {
    const all = registry.places(ctx);
    remember(all);
    return all;
  } catch {
    return [];
  }
}

/**
 * ASK-T1-mxr3fr7a · registry.placesCached(ctx), remembered (never throws): every provider's LAST list (kept fresh by
 * wondersUi's one-provider-a-frame sweep), only never-asked providers are called. For lookups that don't need the
 * exact live list (teleport random): places() after a far jump is seconds of cold regional searches in one frame.
 */
export function cachedPlaces(ctx: GameContext): readonly PlaceDef[] {
  try {
    const all = registry.placesCached(ctx);
    remember(all);
    return all;
  } catch {
    return [];
  }
}

/** Remember one place source's list (the Teleporter's sliced seen sweep). */
export function rememberPlaces(list: readonly PlaceDef[]): void {
  try {
    remember(list);
  } catch {
    /* bad entry */
  }
}

/** One registry place source (0 = fixed places, 1..n = providers), remembered (never throws). */
function askSource(ctx: GameContext, i: number): readonly PlaceDef[] {
  try {
    const list = registry.placeSource(i, ctx);
    remember(list);
    return list;
  } catch {
    return [];
  }
}

/** ASK-T1-mxr31erj: a provider whose last call took less than this (ms) is re-asked for a live pose; slower = its last list. */
const LIVE_ASK_MS = 20;

/** Source i's list for a lookup: its last answer (re-asked only when that call was cheap), never-asked ones asked once. */
function sourceList(ctx: GameContext, i: number, live?: boolean[]): readonly PlaceDef[] {
  const last = registry.placeSourceLast(i);
  if (last && registry.placeSourceMs(i) >= LIVE_ASK_MS) return last;
  if (live) live[i] = true;
  return askSource(ctx, i);
}

/**
 * ASK-T1-mxr2b6jk / ASK-T1-mxr31erj · a place by exact id WITHOUT a cold provider call in the command's frame (cold
 * providers after a jump cost 0.6–3.7 s each: 'teleport colossus.parked' was a 4.4 s frame, T1's 20-hop run still saw
 * 1–3.6 s frames). Order: the fixed places → the id seen earlier (its provider's last list, re-asked only if it answers
 * cheaply) → an id that encodes its cell (decodeId) → every provider's LAST list (the same rule) → live calls ONLY to the
 * providers whose feature prefixes the id. On a miss `sweep` holds the merged cached lists (deduped like
 * registry.places) for the fuzzy matches.
 */
function findById(ctx: GameContext, s: string, sweep: PlaceDef[]): Dest | null {
  const fixed = askSource(ctx, 0);
  for (let k = 0; k < fixed.length; k++) if (fixed[k].id.toLowerCase() === s) return destOfPlace(fixed[k]);
  const n = registry.placeSourceCount();
  const seen = SEEN.get(s);
  if (seen) {
    for (let i = 1; i < n; i++) {
      if (registry.placeSourceName(i) !== seen.feature || !registry.placeSourceLast(i)) continue;
      const live = sourceList(ctx, i).find((p) => p && p.id.toLowerCase() === s);
      if (live) return destOfPlace(live);
    }
    return destOfPlace(seen);
  }
  const coded = decodeId(s);
  if (coded) return coded;
  const lists: (readonly PlaceDef[])[] = [];
  const live: boolean[] = [];
  for (let i = 1; i < n; i++) {
    const list = sourceList(ctx, i, live);
    lists[i] = list;
    const hit = list.find((p) => p && p.id.toLowerCase() === s);
    if (hit) return destOfPlace(hit);
  }
  // not in any cached list: ask live only the providers whose feature starts the id ('colossus.parked' → colossus)
  for (let i = 1; i < n; i++) {
    const f = registry.placeSourceName(i).toLowerCase();
    if (!f || !(s.startsWith(f + '.') || s.startsWith(f + '-'))) continue;
    if (live[i]) continue; // already asked live above
    const list = askSource(ctx, i);
    lists[i] = list;
    const hit = list.find((p) => p && p.id.toLowerCase() === s);
    if (hit) return destOfPlace(hit);
  }
  // a miss: the merged list in registry order (fixed first, then the providers), deduped by id
  const ids = new Set<string>();
  const push = (list: readonly PlaceDef[]) => {
    for (const p of list) {
      if (!p || ids.has(p.id)) continue;
      ids.add(p.id);
      sweep.push(p);
    }
  };
  push(fixed);
  for (let i = 1; i < n; i++) if (lists[i]) push(lists[i]);
  return null;
}

/** Places remembered this session (`places seen`). */
export const seenCount = () => SEEN.size;

const headingOfDir = (dx: number, dz: number) => Math.round(((((Math.atan2(dx, -dz) * 180) / Math.PI) % 360) + 360) % 360);

/**
 * Ids that encode where they are, rebuilt from the pure generators wherever you stand: `anchorage.<ci>_<cj>`,
 * `anchorage.halcyon`, `island.<ci>_<cj>` (its centre: the crater of a volcano) and `island.<ci>_<cj>.ferry`.
 */
function decodeId(s: string): Dest | null {
  try {
    if (s === 'anchorage.halcyon') {
      const A = halcyonAnchorage();
      return A ? { id: A.id, name: A.name, icon: '⚓', ax: A.ax, az: A.az, agl: 150, cat: 'site', blurb: `open-water anchorage · ${A.depth} m deep` } : null;
    }
    const am = /^anchorage\.(-?\d+)_(-?\d+)$/.exec(s);
    if (am) {
      const cell = CONFIG.terrain.shipping.cell;
      const ci = Number(am[1]);
      const cj = Number(am[2]);
      const A = shippingInRect(ci * cell, cj * cell, (ci + 1) * cell, (cj + 1) * cell).anchorages.find((a) => a.id === s);
      return A ? { id: A.id, name: A.name, icon: '⚓', ax: A.ax, az: A.az, agl: 150, cat: 'site', blurb: `open-water anchorage · ${A.depth} m deep` } : null;
    }
    const im = /^island\.(-?\d+_-?\d+)(\.ferry)?$/.exec(s);
    if (im) {
      const I = islandByKey(im[1]);
      if (!I) return null;
      if (im[2]) {
        const Q = I.harbour;
        if (!Q || !islandHarbourSite(I)) return null;
        const a = QUAY_IN + 4; // on the deck, like the islands feature's own ferry place
        return { id: s, name: `${I.name} ferry quay`, icon: '⛴️', ax: Q.ax + Q.nx * a, az: Q.az + Q.nz * a, yaw: Math.atan2(Q.nx, Q.nz), heading: headingOfDir(Q.nx, Q.nz), ring: I.ring, cat: 'island', blurb: `${I.type} island ferry quay` };
      }
      return { id: s, name: I.name, icon: ISLAND_ICONS[I.type] ?? '🏝️', ax: I.ax, az: I.az, ring: I.ring, cat: 'island', blurb: `${I.type} island` };
    }
  } catch {
    /* generation not ready */
  }
  return null;
}

/** Bare words meaning the start city (resolved to city.downtown before the name-fragment match). */
const START_CITY_WORDS = new Set(['city', 'town', 'the city', 'start city', 'city centre', 'city center', 'downtown city']);

/**
 * Resolve a place phrase: a registry id (city.downtown, wonder.stone-arch, biome.violet-forest), an old map id
 * (beach, garage, pin), an id tail (downtown → city.downtown), a biome key / name, or a name fragment.
 */
export function resolvePlace(ctx: GameContext, q: string): Dest | null {
  const s = q.toLowerCase().trim();
  if (!s) return null;
  // exact id (G02-c: also an id listed earlier somewhere else, or one that encodes its cell), provider by provider
  const all: PlaceDef[] = [];
  const byId = findById(ctx, s, all);
  if (byId) return byId;
  // N04-d: a bare "city" / "town" is the START city (downtown). It used to fall through to the name match below and
  // hit the first name containing "city" (the titans' "Canopy City", 1.5 km up a tree in another biome).
  if (START_CITY_WORDS.has(s)) {
    const home = all.find((p) => p.id === 'city.downtown') ?? all.find((p) => p.feature === 'nav' && p.category === 'city');
    if (home) return destOfPlace(home);
  }
  // wonders by key / kind / name (S01's resolver: "wonder.stone-arch" = the nearest stone arch)
  const wm = /^wonders?[.\- ](.+)$/.exec(s);
  if (wm) {
    const w = wonderDest(ctx, all, wm[1]);
    if (w) return w;
  }
  const nav = ctx.nav as unknown as Nav;
  let poi: NavPoi | undefined;
  try {
    nav.refreshPois?.();
    poi = nav.entry?.(s);
  } catch {
    poi = undefined;
  }
  // the old map ids (beach, garage, downtown…) resolve to their registry mirror when there is one
  const mirror = all.find((p) => p.feature === 'nav' && (p.id.endsWith('.' + s) || p.id.endsWith('-' + s)));
  if (mirror) return destOfPlace(mirror);
  if (poi) return destOfPoi(poi);
  const tail = all.find((p) => p.id.toLowerCase().endsWith('.' + s) || p.id.toLowerCase().endsWith('-' + s));
  if (tail) return destOfPlace(tail);
  const b = all.find((p) => p.id === `biome.${s}`);
  if (b) return destOfPlace(b);
  const words = s.replace(/[-_.]+/g, ' ');
  const byName = all.find((p) => p.name.toLowerCase() === words) ?? all.find((p) => p.name.toLowerCase().includes(words));
  if (byName) return destOfPlace(byName);
  try {
    const ent = nav.entries?.() ?? [];
    const e = ent.find((p) => p.name.toLowerCase().includes(words));
    if (e) return destOfPoi(e);
  } catch {
    /* nav not ready */
  }
  return biomeDest(ctx, s) ?? wonderDest(ctx, all, s);
}

/** A wonder (S01) by key, kind word or name → its gate, facing it (the registry place when listed). */
function wonderDest(ctx: GameContext, all: readonly PlaceDef[], q: string): Dest | null {
  const W = ctx.features.wonders;
  if (!W) return null;
  let site = null;
  try {
    site = W.resolve([q]) ?? W.resolve([q.replace(/[-_.]+/g, ' ')]);
  } catch {
    site = null;
  }
  if (!site) return null;
  const listed = all.find((p) => p.id === `wonder-${site.key}`);
  if (listed) return destOfPlace(listed);
  const g = site.gate ?? { ax: site.ax, az: site.az, heading: 0 };
  return { id: `wonder-${site.key}`, name: site.name, icon: '🗿', ax: g.ax, az: g.az, heading: g.heading, agl: 0, ring: site.ring, cat: 'wonder', blurb: 'arrive at its gate, facing it' };
}

/** A random place of the registry (optionally one ring), never the one you stand in. */
export function randomDest(ctx: GameContext, ring?: number): Dest | null {
  const all = cachedPlaces(ctx); // ASK-T1-mxr3fr7a: no cold sweep of every provider for a random pick
  const here = hereAbs(ctx);
  const pool = all.filter((p) => !p.id.endsWith('-rwy') && len2(p.ax - here.x, p.az - here.z) > 500 && (ring === undefined || (p.ring ?? ringAt(p.ax, p.az)) === ring));
  if (pool.length) return destOfPlace(pool[Math.floor(Math.random() * pool.length)]);
  // nothing listed in that ring: a biome of that ring
  const bs = BIOMES.filter((d) => !d.centre && (ring === undefined || d.ring === ring));
  for (let i = 0; i < 4 && bs.length; i++) {
    const d = biomeDest(ctx, bs[Math.floor(Math.random() * bs.length)].key);
    if (d) return d;
  }
  return null;
}

/** "12000 -40000" / "12000, -40000" / "x 12000 z -40000" → ABSOLUTE coordinates. */
export function parseCoords(q: string): { ax: number; az: number } | null {
  const m = /^\s*(?:x\s*)?(-?\d+(?:\.\d+)?)\s*[, ]\s*(?:z\s*)?(-?\d+(?:\.\d+)?)\s*$/i.exec(q);
  if (!m) return null;
  const ax = parseFloat(m[1]);
  const az = parseFloat(m[2]);
  return Number.isFinite(ax) && Number.isFinite(az) ? { ax, az } : null;
}
