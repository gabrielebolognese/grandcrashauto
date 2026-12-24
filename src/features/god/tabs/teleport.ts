import { registry, type PlaceDef } from '../../../game/registry';
import type { Nav } from '../../../nav/Nav';
import { RING_WORDS } from '../../../terrain/biomes/types';
import { destAt, distanceLabel, parseCoords, ringAt } from '../../teleport/places';
import type { BookmarkEntry, BookmarksApi } from '../../bookmarks/Bookmarks';
import type { WonderEntry } from '../../wonders-ui/Catalog';
import type { WondersUiApi } from '../../wonders-ui/WondersUi';
import { accentOf, hayOf, type BuildEnv, type Card, type CardExtra } from '../model';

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
  if (p.feature === 'flatworld') return ['Flat worlds', 4]; // G07: empty endless floors, right under the bookmarks
  if (p.feature === 'landmarks') return ['Landmarks', 42]; // T3 hook (W05): one landmark per 3 km cell, ruins too
  if (p.feature === 'arenas') return ['Arenas', 52];
  if (p.feature === 'giants') return CAT_GROUP.wonder; // G12: W04's giants are wonders too // T5 hook (S06): stadiums, racetracks, derby bowls (spec: Teleport ▸ Arenas)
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
  // T5 hook (Y07): the 🚀 Space chip = a space jump over the place (on foot: skydive, a plane keeps flying)
  if (env.opt('tpAlt') === 'space' && env.ctx.features.spacejump) return `space over ${target === 'pin' ? `at ${Math.round(ax)} ${Math.round(az)}` : t}`;
  return `teleport ${t}${alt}${foot} roll`; // T4 hook (FR-0019): from the menu you arrive moving, the bare command at rest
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
  // G12: the wonder catalog (thumbnails, ✓ seen, wreck counts, jet / jumbo buttons)
  const wui = ctx.features.wondersUi;
  if (wui && !wui.catalog.list.length) {
    try {
      wui.catalog.refresh();
    } catch {
      /* sources not ready */
    }
  }
  for (const p of list) {
    if (!p || !p.id || seen.has(p.id) || !Number.isFinite(p.ax) || !Number.isFinite(p.az)) continue;
    if (p.feature === 'bookmarks') continue; // G14's map pins: the Bookmarks group below lists them (Open moment)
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
    const we = wui?.catalog.byId.get(p.id);
    if (wui && we) decorateWonder(card, we, wui, ring);
    // T7 hook (T7-N09-b): Places ▸ a city ▸ Air raid here (night raid there; teleports you first when far)
    const sl = ctx.features.searchlight;
    if (sl && p.category === 'city') {
      (card.extra ??= []).push({ id: 'raid', icon: '🚨', label: 'Air raid here', danger: true, run: () => sl.raidPlace(p.ax, p.az, p.name || p.id, p.id) });
      card.hay += ' air raid';
    }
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
            if (pt && env.opt('tpAlt') === 'space' && ctx.features.spacejump) ctx.commands.run(`space over at ${Math.round(pt.ax)} ${Math.round(pt.az)}`); // T5 hook (Y07)
            else if (pt) ctx.commands.run(`teleport at ${Math.round(pt.ax)} ${Math.round(pt.az)}${alt}${foot} roll`);
          },
          { title: 'Pick where you teleport', icon: '🌍' },
        );
        return ok ? 'pick a point on the map' : 'error: the map cannot open now';
      },
    });
  }
  out.push(...bookmarkCards(env));
  if (ctx.features.teleport) {
    const card: Card = {
      key: 'teleport:random', tab: 'teleport', id: 'random', group: 'Anywhere', groupRank: 1, rank: 2, icon: '🎲', name: 'Random place',
      hint: 'anywhere you have never been', kind: 'go', feature: 'teleport', hay: hayOf('random anywhere dice place teleport'), accent: '#ffe39a',
      detail: 'A random place of the whole list: a far biome, a wonder, an airport, a bridge…',
      command: () => {
        const alt = altArg(env.opt('tpAlt'), true);
        return `teleport random${alt}${env.opt('tpAs') === 'foot' ? ' foot' : ''} roll`;
      },
      run: () => ctx.commands.run(card.command()),
    };
    out.push(card);
  }
  return out;
}

/**
 * G12 · a landmark card: nearest first inside its group (rank = km), a painted / captured thumbnail for wonders, ✓ once
 * seen, "destroyed N×", and the detail strip's Take me there in a jet (pad X) · Crash a jumbo into it.
 */
function decorateWonder(card: Card, we: WonderEntry, wui: WondersUiApi, ring: number): void {
  const seen = wui.isSeen(we.id);
  const w = wui.wrecks(we.id);
  card.rank = Math.min(49, Math.round(we.d / 1000));
  card.badge = `R${ring}${seen ? ' ✓' : ''}`;
  card.hint = `${card.hint} · ${we.kindLabel}${w ? ` · destroyed ${w}×` : ''}`;
  card.hay += ' landmark wonder jet jumbo crash';
  if (we.wonder) card.thumb = (el) => wui.thumbs.apply(we, el);
  card.extra = [
    { id: 'jet', icon: '✈', label: 'Take me there in a jet', run: () => wui.jetTo(we) },
    { id: 'jumbo', icon: '🛫', label: 'Crash a jumbo into it', danger: true, run: () => wui.jumboInto(we) },
  ];
  card.detail = `${card.detail ? `${card.detail} · ` : ''}${seen ? '✓ seen' : 'not seen yet'}${w ? ` · destroyed ${w}×` : ''}`;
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

// ─────────────────────────────── G14 · Bookmarks ───────────────────────────────
const BM_GROUP = 'Bookmarks';
const BM_RANK = CAT_GROUP.bookmark[1];

function ago(t: number): string {
  const s = Math.max(0, Date.now() / 1000 - t);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

const coarse = (): boolean => {
  try {
    return matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
};

/**
 * The Bookmarks group (G14, slice A with G02-b): 📌 Save this moment · ⏸ Save on the edge (the menu stays open so the
 * new bookmark shows up with its link), then one card per saved / received bookmark (newest first): Open moment =
 * `bookmark load` (teleport + become + time + weather + every part), extra buttons Copy link (pad X; phones: Share
 * first) and Delete.
 */
function bookmarkCards(env: BuildEnv): Card[] {
  const { ctx } = env;
  const b = ctx.features.bookmarks;
  if (!b) return [];
  const out: Card[] = [];
  const save = (edge: boolean): Card => {
    const card: Card = {
      key: `teleport:bm.save${edge ? '.edge' : ''}`,
      tab: 'teleport',
      id: edge ? 'bm.save.edge' : 'bm.save',
      group: BM_GROUP,
      groupRank: BM_RANK,
      rank: edge ? 2 : 1,
      icon: edge ? '⏸' : '📌',
      name: edge ? 'Save on the edge' : 'Save this moment',
      hint: edge ? 'it reopens frozen · tap to unleash' : 'place, ride, speed, time, weather, chaos…',
      kind: 'go',
      feature: 'bookmarks',
      hay: hayOf('bookmark save moment pin share link', edge ? 'edge freeze frozen unleash' : ''),
      accent: edge ? '#ff7a6b' : '#ffe39a',
      goLabel: edge ? 'Save frozen' : 'Save',
      keepOpen: true,
      detail: edge
        ? 'Saves this instant the same way, but whoever opens it lands FROZEN at 5 % time a breath before your disaster, with a pulsing TAP TO UNLEASH: they press play on it. Best: bullet time (K) right before the impact, then save.'
        : 'Saves where you are, what you are (car, jumbo, on foot…), your speed, height and heading, the time of day, the weather, the chaos level and every other setting that registered itself. Open it again any time, or send the link: they land in your exact scene.',
      command: () => `bookmark save${edge ? ' edge' : ''}`,
      run: () => {
        const r = b.save(undefined, edge);
        if (typeof r === 'string') return r;
        const text = `🔖 Saved "${r.name}"${edge ? ' (on the edge)' : ''}`;
        ctx.events.emit('toast', { text, ms: 2200 });
        return text;
      },
    };
    return card;
  };
  out.push(save(false), save(true));
  const list = b.list();
  for (let i = 0; i < list.length; i++) out.push(bookmarkCard(env, b, list[i], i));
  return out;
}

function bookmarkCard(env: BuildEnv, b: BookmarksApi, e: BookmarkEntry, i: number): Card {
  const { ctx } = env;
  const what = registry.playable(e.as)?.name ?? e.as;
  const height = e.alt > 0 ? (e.alt >= 1000 ? `${(e.alt / 1000).toFixed(1)} km up` : `${Math.round(e.alt)} m up`) : 'on the ground';
  // the command language lowercases words: plain names go by name (find() is case-insensitive), odd ones by number
  const ref = /^[^;\n#]+$/.test(e.name) ? e.name : `#${i + 1}`;
  const share: CardExtra = coarse() && typeof navigator.share === 'function'
    ? { id: 'share', icon: '📤', label: 'Share', run: () => b.share(e) }
    : { id: 'copy', icon: '🔗', label: 'Copy link', run: () => b.copy(e) };
  const extra: CardExtra[] = [share];
  if (share.id === 'share') extra.push({ id: 'copy', icon: '🔗', label: 'Copy link', run: () => b.copy(e) });
  extra.push({ id: 'delete', icon: '🗑', label: 'Delete', danger: true, run: () => b.remove(e) });
  const card: Card = {
    key: `teleport:bm.${e.t}.${e.code.slice(-10)}`,
    tab: 'teleport',
    id: `bm.${i + 1}`,
    group: BM_GROUP,
    groupRank: BM_RANK,
    rank: 10 + i,
    icon: e.icon || '🔖',
    name: e.name,
    hint: `${distanceLabel(ctx, e.ax, e.az, env.here)} · ${ago(e.t)}`,
    kind: 'go',
    feature: 'bookmarks',
    hay: hayOf(e.name, what, 'bookmark saved moment', e.got ? 'received link' : '', e.edge ? 'edge frozen' : ''),
    badge: e.edge ? '⏸' : e.got ? 'link' : undefined,
    at: { ax: e.ax, az: e.az },
    accent: e.edge ? '#ff7a6b' : e.got ? '#5cc8d6' : '#b8a6e8',
    goLabel: 'Open moment',
    detail: `${e.edge ? '⏸ Opens frozen on the edge: tap to unleash. ' : ''}${e.got ? 'Received from a link. ' : ''}${what}, ${height}. Opens the whole moment again: the place, the ride, the speed, the time, the weather and the rest.`,
    extra,
    command: () => `bookmark load ${ref}`,
    run: () => ctx.commands.run(card.command()),
  };
  return card;
}
