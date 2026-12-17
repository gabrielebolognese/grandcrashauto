import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { registerPlace, registry, type PlaceDef } from '../../game/registry';
import { compassOf, formatDistance } from '../../nav/format';
import type { Nav } from '../../nav/Nav';
import { iconFor, type NavPoi } from '../../nav/pois';
import { BIOMES } from '../../terrain/biomes/registry';
import { RING_WORDS } from '../../terrain/biomes/types';
import { biomeSearchKm, findBiome as findBiomeSite, sampleBiome } from '../../terrain/gen/field';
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

/** Bare words meaning the start city (resolved to city.downtown before the name-fragment match). */
const START_CITY_WORDS = new Set(['city', 'town', 'the city', 'start city', 'city centre', 'city center', 'downtown city']);

/**
 * Resolve a place phrase: a registry id (city.downtown, wonder.stone-arch, biome.violet-forest), an old map id
 * (beach, garage, pin), an id tail (downtown → city.downtown), a biome key / name, or a name fragment.
 */
export function resolvePlace(ctx: GameContext, q: string): Dest | null {
  const s = q.toLowerCase().trim();
  if (!s) return null;
  let all: readonly PlaceDef[] = [];
  try {
    all = registry.places(ctx);
  } catch {
    all = [];
  }
  const exact = all.find((p) => p.id.toLowerCase() === s);
  if (exact) return destOfPlace(exact);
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
  let all: readonly PlaceDef[] = [];
  try {
    all = registry.places(ctx);
  } catch {
    all = [];
  }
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
