import type { GameContext } from '../../game/contracts';
import { registry, type PlaceDef } from '../../game/registry';
import type { Nav } from '../../nav/Nav';
import { BIOMES } from '../../terrain/biomes/registry';
import { CATEGORIES, allPlaces, biomeDest, destAt, distanceLabel, hereAbs, randomDest, ringAt } from './places';
import type { AltChoice, TeleportOpts, Teleporter } from './Teleporter';
import { len2 } from '../../core/math';

/** G02 · the `teleport` / `places` commands (they replace core's: the old syntax keeps working). */

export const TELEPORT_DOC =
  'teleport <place id | name> [alt ground|500|3000|10000|meteor] [foot | as <playable>] [speed m/s | roll] [heading deg] [exact] [y Y] [flat] · ' +
  'teleport at <X> <Z> [alt …] (ABSOLUTE coordinates; agl N works too) · teleport biome <key> [alt …] · teleport random [ring N] [alt …] · ' +
  'any place, discovered or not, in whatever you are; takes 1–3 s (in a script, wait N after it counts from the arrival; a meteor ride adds ~7 s): ' +
  'cars arrive standing still on the nearest road (speed 16 = rolling at 16 m/s, roll = 60 km/h, exact = right on the point), planes arrive level at cruise (2 km back facing the place when high up), ' +
  'on foot skydives from altitude, cars dropped from altitude fall (crash-first) · "places" lists every id';

export const PLACES_DOC = 'places [cities|airports|biomes|wonders|islands|towers|sites|roads|custom] · every place you can teleport to, with ids and distances (nothing is locked)';

const num = (s?: string) => (s === undefined || s === '' ? NaN : Number(s));
const isNum = (s?: string) => Number.isFinite(num(s));

/** "ground" / "meteor" / "500" / "3k" / "10km" → an arrival choice (undefined = not an altitude word). */
export function altOf(w?: string): AltChoice | undefined {
  if (!w) return undefined;
  if (w === 'ground' || w === '0') return 'ground';
  if (w === 'meteor' || w === '☄') return 'meteor';
  if (w === 'auto') return 'auto';
  const k = /^(\d+(?:\.\d+)?)(k|km)$/.exec(w);
  if (k) return parseFloat(k[1]) * 1000;
  const m = /^(\d+(?:\.\d+)?)m$/.exec(w);
  if (m) return parseFloat(m[1]);
  const v = num(w);
  return Number.isFinite(v) ? Math.max(0, v) : undefined;
}

/** Pull the option words out of a command; what is left is the place phrase. */
function parseOpts(words: string[]): { opts: TeleportOpts; rest: string[]; ring?: number } {
  const opts: TeleportOpts = { rest: true }; // FR-0019: a car stands on its mark unless a speed / "roll" is given
  const rest: string[] = [];
  let ring: number | undefined;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const nx = words[i + 1];
    if (w === 'alt' || w === 'agl' || w === 'altitude' || w === 'height') {
      const a = altOf(nx);
      if (a !== undefined) {
        opts.alt = a;
        i++;
        continue;
      }
    }
    if (w === 'ground' || w === 'meteor' || w === '☄') {
      opts.alt = w === 'ground' ? 'ground' : 'meteor';
      continue;
    }
    if (w === 'foot' || w === 'onfoot' || w === 'walking') {
      opts.asFoot = true;
      continue;
    }
    if ((w === 'on' || w === 'as') && (nx === 'foot' || nx === 'current' || nx === 'me')) {
      if (nx === 'foot') opts.asFoot = true;
      i++;
      continue;
    }
    // "as plane.jumbo": become any registered playable behind the warp (bookmarks use it)
    if (w === 'as' && nx && registry.playable(nx)) {
      opts.as = nx;
      i++;
      continue;
    }
    if (w === 'jet') {
      opts.jet = true;
      continue;
    }
    if (w === 'quiet') {
      opts.quiet = true;
      continue;
    }
    if (w === 'roll' || w === 'rolling') {
      opts.rest = false;
      continue;
    }
    if (w === 'exact') {
      opts.exact = true;
      continue;
    }
    if (w === 'flat') {
      opts.keepFlat = true; // G07: stay in the flat world (bookmarks saved there)
      continue;
    }
    if (w === 'y' && isNum(nx)) {
      opts.y = num(nx);
      i++;
      continue;
    }
    if ((w === 'speed' || w === 'heading' || w === 'hdg' || w === 'ring') && isNum(nx)) {
      const v = num(nx);
      if (w === 'speed') opts.speed = Math.max(0, v);
      else if (w === 'ring') ring = Math.max(0, Math.min(4, Math.round(v)));
      else opts.heading = ((v % 360) + 360) % 360;
      i++;
      continue;
    }
    rest.push(w);
  }
  // a trailing bare height after a place phrase: "teleport city.downtown 3000"
  if (opts.alt === undefined && rest.length > 1) {
    const a = altOf(rest[rest.length - 1]);
    if (a !== undefined && /^\d/.test(rest[rest.length - 1])) {
      opts.alt = a;
      rest.pop();
    }
  }
  return { opts, rest, ring };
}

export function teleportCommand(tp: Teleporter, args: string[], ctx: GameContext): string {
  if (!args.length) return `error: ${TELEPORT_DOC}`;
  const sub = args[0];
  // coordinates: "teleport at X Z …" or just "teleport X Z …"
  if (sub === 'at' || (isNum(args[0]) && isNum(args[1]))) {
    const i = sub === 'at' ? 1 : 0;
    const x = num(args[i]);
    const z = num(args[i + 1]);
    if (!Number.isFinite(x) || !Number.isFinite(z)) return 'error: teleport at <X> <Z> [alt ground|500|3000|10000|meteor] (ABSOLUTE coordinates)';
    const { opts } = parseOpts(args.slice(i + 2));
    return tp.go(destAt(x, z), opts);
  }
  if (sub === 'biome') {
    const { opts, rest } = parseOpts(args.slice(1));
    const q = rest.join(' ');
    if (!q) return `error: teleport biome <key>: ${BIOMES.filter((b) => !b.centre).map((b) => b.key).join(' ')}`;
    const d = biomeDest(ctx, q);
    if (!d) return `error: no biome "${q}" within reach. Keys: ${BIOMES.map((b) => b.key).join(' ')}`;
    return tp.go(d, opts);
  }
  if (sub === 'random' || sub === 'anywhere') {
    const { opts, ring } = parseOpts(args.slice(1));
    const d = randomDest(ctx, ring);
    if (!d) return ring !== undefined ? `error: nothing to teleport to in ring ${ring}` : 'error: no places yet';
    return tp.go(d, opts);
  }
  const { opts, rest } = parseOpts(args);
  const q = rest.join(' ');
  if (!q) return `error: ${TELEPORT_DOC}`;
  const d = tp.resolve(q);
  if (!d) return `error: unknown place "${q}" — "places" lists every id (or: teleport at X Z, teleport biome <key>, teleport random)`;
  return tp.go(d, opts);
}

const CAT_WORDS: Record<string, PlaceDef['category']> = {
  city: 'city', cities: 'city', town: 'city', towns: 'city',
  airport: 'airport', airports: 'airport',
  biome: 'biome', biomes: 'biome', ring: 'biome', rings: 'biome',
  wonder: 'wonder', wonders: 'wonder',
  island: 'island', islands: 'island',
  egg: 'egg', eggs: 'egg', // T4 hook (O03)
  tower: 'tower', towers: 'tower',
  site: 'site', sites: 'site', sea: 'site', seas: 'site',
  road: 'road', roads: 'road', bridge: 'road', bridges: 'road',
  custom: 'custom',
};

export function placesCommand(args: string[], ctx: GameContext): string {
  const want = args[0] ? CAT_WORDS[args[0]] : undefined;
  if (args[0] && !want) return `error: places [${Object.keys(CAT_WORDS).filter((k, i, a) => a.indexOf(k) === i).join('|')}]`;
  const all = allPlaces(ctx);
  const here = hereAbs(ctx);
  const per = want ? 400 : 14;
  const lines = [
    `places you can teleport to (anything you are, nothing locked) · teleport <id> [alt ground|500|3000|10000|meteor] [foot] · teleport at X Z · teleport biome <key> · teleport random [ring N]`,
  ];
  for (const c of CATEGORIES) {
    if (want && c.id !== want) continue;
    const list = all
      .filter((p) => p.category === c.id && (want === 'airport' || !p.id.endsWith('-rwy')))
      .map((p) => ({ p, d: len2(p.ax - here.x, p.az - here.z) }))
      .sort((a, b) => a.d - b.d);
    if (!list.length) continue;
    const shown = list.slice(0, per).map(({ p }) => {
      const ring = c.id === 'biome' ? ` · ring ${p.ring ?? ringAt(p.ax, p.az)}` : '';
      return `${p.id} = ${p.name} (${distanceLabel(ctx, p.ax, p.az, here)}${ring})`;
    });
    lines.push(`${c.icon} ${c.label} (${list.length}): ${shown.join(' · ')}${list.length > per ? ` · … "places ${c.id}" for all` : ''}`);
  }
  try {
    const pin = (ctx.nav as unknown as Nav).entry?.('pin');
    if (pin && !want) lines.push(`📍 Map pin: pin = ${pin.name} (${distanceLabel(ctx, pin.ax, pin.az, here)})`);
  } catch {
    /* nav */
  }
  if (lines.length === 1) lines.push(want ? `no ${want} places known yet` : 'no places yet');
  return lines.join('\n');
}
