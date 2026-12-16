import { Rng } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import { chaosRegistry } from '../chaos/registry';
import { available, clockText, PRESETS, type Preset } from './presets';

/**
 * G13 · Remix: two presets fused into a new one. Place, time and weather (and the place's own scene: the foggy
 * pileup, the meteor on its way) from the FIRST; who you are, what comes with you and the ending from the SECOND;
 * plus one F06 chaos event a few seconds after GO. Seeded: `preset remix 42` is always the same fusion of the same
 * catalogue. The Director's pick is the remix of the day (seed = yyyymmdd).
 */

export interface Fusion {
  seed: number;
  a: Preset;
  b: Preset;
  /** F06 event id ('' = none). */
  chaos: string;
  chaosTitle: string;
  /** a.id + b.id (+ chaos): the "never repeat the last 5" key. */
  key: string;
  title: string;
}

/** Events that work anywhere (place-free), most cinematic first; the ones registered by F06 (and F07 later) only. */
const PORTABLE = ['tornado', 'skyfall', 'storm', 'meteor', 'shower', 'plane', 'quake', 'rain', 'lightning'];
const CHAOS_NAME: Record<string, string> = {
  tornado: 'a tornado', skyfall: 'a skyfall', storm: 'a lightning storm', meteor: 'a meteor', shower: 'a meteor shower',
  plane: 'a falling airliner', quake: 'an earthquake', rain: 'raining cars', lightning: 'a lightning bolt',
};

/** Where a preset's place is, for titles ("in the titan forest"). */
const WHERE: Record<string, string> = {
  titan: 'in the titan forest', pileup: 'in the foggy highway pileup', 'hero-jets': 'over downtown', 'stadium-meteor': 'at the packed concert',
  'violet-dogfight': 'over the violet forest', refinery: 'at the refinery', 'storm-concert': 'at the concert in a thunderstorm',
  'meteor-hunt': 'on the sunset highway', 'neon-rush': 'in the neon realm', fireworks: 'over the fireworks factory', skyfall: 'downtown',
  apocalypse: 'at the end of the world', roadtrain: 'on the rush-hour highway', 'nuke-jam': 'in a 3 km traffic jam',
  'crown-fire': 'in a burning forest', 'silo-chain': 'at a lamp-lit farm',
};

export function whereOf(p: Preset): string {
  return WHERE[p.id] ?? `at "${p.title}"`;
}

export function timeWord(h: number | undefined): string {
  if (h === undefined) return '';
  const x = ((h % 24) + 24) % 24;
  if (x < 4.5 || x >= 23) return 'at midnight';
  if (x < 7) return 'at dawn';
  if (x < 10) return 'in the morning';
  if (x < 14.5) return 'at noon';
  if (x < 17.5) return 'in the afternoon';
  if (x < 19) return 'at golden hour';
  if (x < 20.5) return 'at dusk';
  return `at ${clockText(x)}`;
}

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** Available presets, catalogue order (stable for a seed). */
export function pool(ctx: GameContext): Preset[] {
  return PRESETS.filter((p) => available(ctx, p) && !!p.remix.as && !!p.remix.climax);
}

function chaosPool(ctx: GameContext): string[] {
  if (!ctx.features.chaos) return [];
  let ids: Set<string>;
  try {
    ids = new Set(chaosRegistry.events().map((e) => e.id));
  } catch {
    return [];
  }
  return PORTABLE.filter((id) => ids.has(id));
}

/** The fusion of a seed (null with fewer than two available presets). */
export function fuse(ctx: GameContext, seed: number): Fusion | null {
  const list = pool(ctx);
  if (list.length < 2) return null;
  const rng = Rng.from(seed >>> 0, 0x9e1c);
  const a = rng.pick(list);
  const rest = list.filter((p) => p !== a && p.remix.as !== (a.as ?? ''));
  const b = rng.pick(rest.length ? rest : list.filter((p) => p !== a));
  const ch = chaosPool(ctx);
  const chaos = ch.length ? rng.weighted(ch, ch.map((_, i) => Math.max(1, ch.length - i))) : '';
  const chaosTitle = chaos ? CHAOS_NAME[chaos] ?? chaos : '';
  const when = timeWord(a.time);
  const title = `${cap(b.remix.who)}${chaosTitle ? ` + ${chaosTitle}` : ''}, ${whereOf(a)}${when ? ` ${when}` : ''}`;
  return { seed, a, b, chaos, chaosTitle, key: `${a.id}+${b.id}`, title };
}

/** A fresh seed whose fusion is none of `recent` (keys); gives up after a few tries (tiny catalogues). */
export function freshSeed(ctx: GameContext, recent: readonly string[], salt: number): number {
  let seed = 1 + ((Math.floor(Math.random() * 99991) + salt * 7919) % 99999);
  for (let i = 0; i < 16; i++) {
    const f = fuse(ctx, seed);
    if (!f || !recent.includes(f.key)) return seed;
    seed = 1 + ((seed * 31 + 7) % 99999);
  }
  return seed;
}

/** Today's Director's pick seed (local date: it rotates at midnight). */
export function todaySeed(d = new Date()): number {
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}
