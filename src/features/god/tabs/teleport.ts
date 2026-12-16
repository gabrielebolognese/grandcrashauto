import { registry, type PlaceDef } from '../../../game/registry';
import type { Nav } from '../../../nav/Nav';
import { RING_WORDS } from '../../../terrain/biomes/types';
import { destAt, distanceLabel, parseCoords, ringAt } from '../../teleport/places';
import { accentOf, hayOf, type BuildEnv, type Card } from '../model';

/**
 * G02 · Teleport tab: every registry place (cities, airports, biomes by ring, wonders, islands, towers, sites, roads:
 * W02 / S01 / S02 / T5 / the G02 adapters) + the map pin + Pick on map + a random place, each card with its icon,
 * ring badge and distance ("42 km NE", recomputed per open). One tap = `teleport <id> [alt …] [foot]` with the
 * tab's chips (Arrive: Auto · Ground · 500 m · 3 km · 10 km · ☄ · As: you / on foot). Without the teleport feature
 * (?no=teleport) the cards fall back to U02's `map go`.
 */

const CAT_GROUP: Record<string, [string, number]> = {
  city: ['Cities', 10],
  airport: ['Airports', 20],
  wonder: ['Wonders', 40],
  island: ['Islands', 45],
  tower: ['Towers', 50],
  site: ['Sites & seas', 55],
  road: ['Roads & bridges', 60],
  custom: ['Custom', 80],
  bookmark: ['Bookmarks', 3],
};

const RING_ACCENT = ['#9ee0c8', '#ffb38a', '#b8a6e8', '#ff7a6b', '#ff5fb4'];

function groupOf(p: PlaceDef, ring: number): [string, number] {
  if (p.category === 'biome') return [`Biomes · ring ${ring} ${RING_WORDS[ring]}`, 30 + ring];
  return CAT_GROUP[p.category] ?? ['Other places', 90];
}

/** The arrival chip → command words. */
function altArg(v: string, g02: boolean): string {
  if (!g02) return v === 'ground' ? ' ground' : v === '500' || v === '3000' || v === '10000' ? ` ${v}` : '';
  if (v === 'ground' || v === 'meteor' || v === '500' || v === '3000' || v === '10000') return ` alt ${v}`;
  return '';
}

/** The words that send you to a place / a point with the tab's chips. */
function goCommand(env: BuildEnv, target: string, ax: number, az: number): string {
  const g02 = !!env.ctx.features.teleport;
  const alt = altArg(env.opt('tpAlt'), g02);
  if (!g02) return `map go ${/^[a-z0-9._-]+$/.test(target) ? target : `${Math.round(ax)} ${Math.round(az)}`}${alt}`;
  const foot = env.opt('tpAs') === 'foot' ? ' foot' : '';
  // the command language lowercases every word: odd ids go by their ABSOLUTE coordinates instead
  const t = /^[a-z0-9._-]+$/.test(target) ? target : `at ${Math.round(ax)} ${Math.round(az)}`;
  return `teleport ${t}${alt}${foot}`;
}

export function teleportCards(env: BuildEnv): Card[] {
  const { ctx } = env;
  const out: Card[] = [];
  const seen = new Set<string>();
  let list: readonly PlaceDef[] = [];
  try {
    list = registry.places(ctx);
  } catch {
    list = [];
  }
  const from = env.here;
  for (const p of list) {
    if (!p || !p.id || seen.has(p.id) || !Number.isFinite(p.ax) || !Number.isFinite(p.az)) continue;
    seen.add(p.id);
    const ring = Math.max(0, Math.min(4, Math.round(p.ring ?? ringAt(p.ax, p.az))));
    const [group, rank] = groupOf(p, ring);
    const card: Card = {
      key: `teleport:${p.id}`,
      tab: 'teleport',
      id: p.id,
      group,
      groupRank: rank,
      icon: p.icon || '📍',
      name: p.name || p.id,
      hint: distanceLabel(ctx, p.ax, p.az, from),
      kind: 'go',
      feature: p.feature || 'registry',
      hay: hayOf(p.name, p.id, group, p.blurb, p.category, 'teleport go place'),
      badge: `R${ring}`,
      at: { ax: p.ax, az: p.az },
      accent: p.category === 'biome' ? RING_ACCENT[ring] : accentOf(group),
      command: () => goCommand(env, p.id, p.ax, p.az),
      run: () => ctx.commands.run(card.command()),
    };
    if (p.blurb) card.detail = p.blurb;
    out.push(card);
  }
  // ── anywhere: the map pin, pick a point on the map, a random place ──
  const nav = ctx.nav as unknown as Nav;
  let pin: { ax: number; az: number; name: string; blurb?: string } | undefined;
  try {
    pin = nav.entry?.('pin');
  } catch {
    pin = undefined;
  }
  if (pin) {
    const pp = pin;
    const card: Card = {
      key: 'teleport:pin', tab: 'teleport', id: 'pin', group: 'Anywhere', groupRank: 1, icon: '📍', name: `Map pin · ${pp.name}`,
      hint: distanceLabel(ctx, pp.ax, pp.az, from), kind: 'go', feature: 'nav', hay: hayOf('pin map point', pp.name, 'teleport'), badge: `R${ringAt(pp.ax, pp.az)}`,
      at: { ax: pp.ax, az: pp.az }, accent: '#ff7a6b', detail: pp.blurb,
      command: () => goCommand(env, 'pin', pp.ax, pp.az),
      run: () => ctx.commands.run(card.command()),
    };
    out.push(card);
  }
  if (ctx.features.map?.pickPoint && ctx.features.teleport) {
    out.push({
      key: 'teleport:pick', tab: 'teleport', id: 'pick', group: 'Anywhere', groupRank: 1, rank: 1, icon: '🗺️', name: 'Pick on map',
      hint: 'tap / click any point of the world', kind: 'go', feature: 'teleport', hay: hayOf('pick map point anywhere click teleport'), accent: '#5cc8d6',
      detail: 'Opens the map in pick mode: click (or tap) any point of the endless world and you go there with the chips below.',
      command: () => '',
      run: () => {
        const alt = altArg(env.opt('tpAlt'), true);
        const foot = env.opt('tpAs') === 'foot' ? ' foot' : '';
        const ok = ctx.features.map?.pickPoint?.(
          (pt) => {
            if (pt) ctx.commands.run(`teleport at ${Math.round(pt.ax)} ${Math.round(pt.az)}${alt}${foot}`);
          },
          { title: 'Pick where you teleport', icon: '🌍' },
        );
        return ok ? 'pick a point on the map' : 'error: the map cannot open now';
      },
    });
  }
  if (ctx.features.teleport) {
    const card: Card = {
      key: 'teleport:random', tab: 'teleport', id: 'random', group: 'Anywhere', groupRank: 1, rank: 2, icon: '🎲', name: 'Random place',
      hint: 'anywhere you have never been', kind: 'go', feature: 'teleport', hay: hayOf('random anywhere dice place teleport'), accent: '#ffe39a',
      detail: 'A random place of the whole list: a far biome, a wonder, an airport, a bridge…',
      command: () => {
        const alt = altArg(env.opt('tpAlt'), true);
        return `teleport random${alt}${env.opt('tpAs') === 'foot' ? ' foot' : ''}`;
      },
      run: () => ctx.commands.run(card.command()),
    };
    out.push(card);
  }
  return out;
}

/** Search "12000 -40000" (or "12000, -40000"): a "Go to X Z" card on top of the Teleport results. */
export function coordCard(env: BuildEnv, q: string): Card | null {
  const c = parseCoords(q);
  if (!c) return null;
  const { ctx } = env;
  const d = destAt(c.ax, c.az);
  const card: Card = {
    key: `teleport:at:${Math.round(c.ax)}:${Math.round(c.az)}`,
    tab: 'teleport',
    id: 'at',
    group: 'Coordinates',
    groupRank: 0,
    icon: '🎯',
    name: `Go to ${Math.round(c.ax)} ${Math.round(c.az)}`,
    hint: `${d.icon} ${d.name} · ${distanceLabel(ctx, c.ax, c.az, env.here)}`,
    kind: 'go',
    feature: 'teleport',
    hay: q.toLowerCase(),
    badge: `R${d.ring ?? 0}`,
    at: { ax: c.ax, az: c.az },
    accent: '#5cc8d6',
    detail: `ABSOLUTE coordinates (x east, z south). ${d.icon} ${d.name}, ring ${d.ring ?? 0} ${RING_WORDS[Math.max(0, Math.min(4, d.ring ?? 0))]}.`,
    command: () => goCommand(env, '', c.ax, c.az),
    run: () => ctx.commands.run(card.command()),
  };
  return card;
}
