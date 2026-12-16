import type { Nav } from '../../../nav/Nav';
import type { NavPoi } from '../../../nav/pois';
import { compassOf, formatDistance } from '../../../nav/format';
import { RING_WORDS } from '../../../terrain/biomes/types';
import { accentOf, hayOf, type BuildEnv, type Card } from '../model';

/**
 * G01 · Teleport tab: every map entry (city POIs, roads and nature POIs, registry places: biomes by ring, airports,
 * seas…, the map pin). One tap = `map go <id> [height]` (U02's teleport-anything: any mode, any height; in a car a
 * height means "fly in" by jet). TODO(G02): richer arrivals (moving on a road, meteor arrival, warp cover).
 */

const CAT_GROUP: Record<string, [string, number]> = {
  city: ['Cities', 10],
  airport: ['Airports', 20],
  wonder: ['Wonders', 40],
  island: ['Islands', 45],
  tower: ['Towers', 50],
  site: ['Seas & sites', 55],
  road: ['Roads', 60],
  custom: ['Custom', 80],
};

function groupOf(p: NavPoi): [string, number] {
  if (p.source === 'pin') return ['Map pin', 0];
  if (p.cat === 'biome') {
    const r = Math.max(0, Math.min(4, p.ring ?? 0));
    return [`Biomes · ring ${r} ${RING_WORDS[r]}`, 30 + r];
  }
  if (p.cat && CAT_GROUP[p.cat]) return CAT_GROUP[p.cat];
  if (p.source === 'city') return ['The start city', 5];
  if (p.source === 'highway') return ['Roads', 60];
  if (p.source === 'terrain') return ['Nature', 62];
  if (p.source === 'saved') return ['Discovered', 70];
  return ['Other places', 90];
}

/** Option chip → the `map go` height word ('' = the place's own arrival). */
export function altWord(v: string): string {
  if (v === 'ground') return ' ground';
  if (v === '500' || v === '3000' || v === '10000') return ` ${v}`;
  return '';
}

export function teleportCards(env: BuildEnv): Card[] {
  const { ctx } = env;
  const nav = ctx.nav as unknown as Nav;
  try {
    nav.refreshPois();
    nav.refreshPlaces();
  } catch {
    /* nav not ready */
  }
  let list: readonly NavPoi[] = [];
  try {
    list = nav.entries();
  } catch {
    list = [];
  }
  const out: Card[] = [];
  const seen = new Set<string>();
  for (const p of list) {
    if (!p || !p.id || seen.has(p.id)) continue;
    if (!Number.isFinite(p.ax) || !Number.isFinite(p.az)) continue;
    seen.add(p.id);
    const [group, rank] = groupOf(p);
    const dx = p.ax - env.here.x;
    const dz = p.az - env.here.z;
    const d = Math.hypot(dx, dz);
    const where = d < 60 ? 'you are here' : `${formatDistance(d, env.units)} ${compassOf(dx, dz)}`;
    const id = p.id;
    // the command language lowercases every word: odd ids go by their ABSOLUTE coordinates instead
    const target = /^[a-z0-9._-]+$/.test(id) ? id : `${Math.round(p.ax)} ${Math.round(p.az)}`;
    const card: Card = {
      key: `teleport:${id}`,
      tab: 'teleport',
      id,
      group,
      groupRank: rank,
      icon: p.icon || '📍',
      name: p.name || id,
      hint: where,
      kind: 'go',
      feature: p.source === 'place' ? 'registry' : 'nav',
      hay: hayOf(p.name, id, group, p.blurb, 'teleport go place'),
      badge: p.cat === 'biome' && p.ring !== undefined ? `R${p.ring}` : undefined,
      at: { ax: p.ax, az: p.az },
      accent: p.cat === 'biome' ? RING_ACCENT[Math.max(0, Math.min(4, p.ring ?? 0))] : accentOf(group),
      command: () => `map go ${target}${altWord(env.opt('tpAlt'))}`,
      run: () => ctx.commands.run(card.command()),
    };
    if (p.blurb) card.detail = p.blurb;
    out.push(card);
  }
  return out;
}

const RING_ACCENT = ['#9ee0c8', '#ffb38a', '#b8a6e8', '#ff7a6b', '#ff5fb4'];
