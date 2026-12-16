import type { PhysicsExtras, PresetId, SliderKey, SliderValues } from './types';

/** G09 · presets: one tap turns the game into a different movie (spec table + Rubber World). */

export const SLIDER_KEYS: readonly SliderKey[] = ['gravity', 'time', 'explosion', 'floppy', 'debris', 'chaos', 'bounce'];

export const EARTH: Readonly<SliderValues> = { gravity: 1, time: 1, explosion: 1, floppy: 0.5, debris: 8, chaos: 1, bounce: 0 };
export const NO_EXTRAS: Readonly<PhysicsExtras> = { buildingHealth: 1, glassBreak: 1, drag: 1, bodyCaps: 1 };

export interface PresetDef {
  id: PresetId;
  name: string;
  icon: string;
  /** HUD badge text (short: phones). */
  badge: string;
  blurb: string;
  values: SliderValues;
  extras: PhysicsExtras;
  /** Extra words that pick it (`physics preset glass city`). */
  aliases: string[];
  /** Card / chip accent. */
  color: string;
}

const P = (id: PresetId, name: string, icon: string, badge: string, color: string, values: SliderValues, extras: Partial<PhysicsExtras>, aliases: string[], blurb: string): PresetDef => ({
  id, name, icon, badge, color, values, extras: { ...NO_EXTRAS, ...extras }, aliases, blurb,
});

export const PRESETS: readonly PresetDef[] = [
  P('earth', 'Earth', '🌍', 'Earth', '#8fd0ec', { ...EARTH }, {}, ['normal', 'reset', 'default', 'stock', 'off'],
    'The world as it was built: 1 g, real time, stock explosions.'),
  P('moon', 'Moon', '🌙', '0.17 g', '#b8a6e8', { gravity: 0.17, time: 1, explosion: 1.5, floppy: 0.6, debris: 24, chaos: 1, bounce: 0 }, {}, ['lunar', 'lowg', 'low'],
    'Slow floaty arcs: a Mega Jump becomes twelve seconds of air, wrecks tumble forever.'),
  P('blockbuster', 'Blockbuster', '🎬', 'Blockbuster', '#ff7a6b', { gravity: 1, time: 1, explosion: 2.5, floppy: 0.7, debris: 16, chaos: 1.5, bounce: 0 }, {}, ['movie', 'action', 'hollywood', 'boom'],
    'Explosions 2.5×, cars cartwheel twice as high, debris rains for a minute.'),
  P('glass', 'Glass City', '🪟', 'Glass City', '#5cc8d6', { gravity: 1, time: 1, explosion: 1.2, floppy: 0.5, debris: 12, chaos: 1, bounce: 0 }, { buildingHealth: 0.3, glassBreak: 2 }, ['glasscity', 'sugar', 'fragile'],
    'Buildings shatter like sugar glass: 30 % health, windows burst twice as far.'),
  P('feather', 'Feather World', '🪶', 'Feather', '#9ee0c8', { gravity: 0.35, time: 1, explosion: 2, floppy: 1, debris: 16, chaos: 1, bounce: 0.3 }, { drag: 3 }, ['featherworld', 'float', 'floaty', 'light'],
    'Everything drifts: a third of gravity, triple air drag, blasts send things far.'),
  P('heavy', 'Heavy Metal', '🏋️', '2 g', '#ffb38a', { gravity: 2, time: 1, explosion: 0.7, floppy: 0.2, debris: 32, chaos: 1, bounce: 0 }, { bodyCaps: 1.5 }, ['heavymetal', 'metal', 'crush', 'highg', 'high'],
    'Crushing gravity, short brutal impacts, wrecks that stay.'),
  P('rubber', 'Rubber World', '🏀', 'Rubber', '#ffe39a', { gravity: 1, time: 1, explosion: 1, floppy: 0.8, debris: 16, chaos: 1, bounce: 0.85 }, {}, ['rubberworld', 'bouncy', 'bounce', 'superball'],
    'Restitution 0.85: fuselage halves bounce across the field, people bounce down the street like superballs.'),
];

export function presetDef(id: string): PresetDef | null {
  return PRESETS.find((p) => p.id === id) ?? null;
}

/** id, name or alias ('glass city', 'heavy-metal', 'Moon') → preset. */
export function findPreset(q: string): PresetDef | null {
  const w = q.toLowerCase().replace(/[\s_-]+/g, '');
  if (!w) return null;
  for (const p of PRESETS) if (p.id === w || p.name.toLowerCase().replace(/\s+/g, '') === w || p.aliases.includes(w)) return p;
  for (const p of PRESETS) if (p.id.startsWith(w) || p.name.toLowerCase().startsWith(w)) return p;
  return null;
}

/** Same values (within each slider's half step)? */
export function sameValues(a: Readonly<SliderValues>, b: Readonly<SliderValues>): boolean {
  for (const k of SLIDER_KEYS) if (Math.abs(a[k] - b[k]) > 1e-4) return false;
  return true;
}

export function sameExtras(a: Readonly<PhysicsExtras>, b: Readonly<PhysicsExtras>): boolean {
  return a.buildingHealth === b.buildingHealth && a.glassBreak === b.glassBreak && a.drag === b.drag && a.bodyCaps === b.bodyCaps;
}
