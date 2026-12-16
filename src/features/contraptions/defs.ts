import type { ParamDef } from '../spawn/params';

/** G08 · The 12 prefabs (spawnable ids `kit.<type>`, lowercase: the command language lowercases every word). */
export type KitType =
  | 'dominowall'
  | 'towerrow'
  | 'ramp'
  | 'loop'
  | 'halfpipe'
  | 'carwall'
  | 'barrelpyramid'
  | 'pins'
  | 'cannon'
  | 'boostpad'
  | 'trampoline'
  | 'crate';

export interface KitDef {
  type: KitType;
  name: string;
  icon: string;
  blurb: string;
  /** Radius (m) it needs (G04 front distance, formations). */
  footprint: number;
  cost: { bodies: number; draws: number };
  params: ParamDef[];
  /** Word aliases for `kit <word>`. */
  aliases: string[];
}

const COLORS = ['rainbow', 'ivory', 'coral', 'neon', 'gold', 'ebony'] as const;

export const KIT_DEFS: KitDef[] = [
  {
    type: 'dominowall', name: 'Domino wall', icon: '🁢', footprint: 14, cost: { bodies: 6, draws: 0 }, aliases: ['domino', 'dominoes', 'dominos', 'dominowall'],
    blurb: 'Up to 200 dominoes, 2–14 m tall, in a line, an arc or an inward spiral: tip the first one.',
    params: [
      { key: 'count', label: 'Count', min: 10, max: 200, step: 1, default: 60 },
      { key: 'height', label: 'Height', min: 2, max: 14, step: 0.5, default: 4, unit: 'm' },
      { key: 'path', label: 'Path', options: ['straight', 'arc', 'spiral'], default: 'straight' },
      { key: 'color', label: 'Colour', options: COLORS, default: 'rainbow' },
    ],
  },
  {
    type: 'towerrow', name: 'Row of skyscrapers', icon: '🏙️', footprint: 60, cost: { bodies: 0, draws: 0 }, aliases: ['tower', 'towers', 'skyscrapers', 'towerrow'],
    blurb: '3–20 skyscrapers, 40–220 m tall, close enough to fall like dominoes: nudge the first one.',
    params: [
      { key: 'count', label: 'Count', min: 3, max: 20, step: 1, default: 8 },
      { key: 'height', label: 'Height', min: 40, max: 220, step: 5, default: 120, unit: 'm' },
      { key: 'color', label: 'Glass', options: ['sky', 'gold', 'mint', 'night', 'rose'], default: 'sky' },
    ],
  },
  {
    type: 'ramp', name: 'Ramp', icon: '🛹', footprint: 10, cost: { bodies: 0, draws: 1 }, aliases: ['ramp', 'kicker', 'jump'],
    blurb: 'A kicker, a long mega ramp or a curved launcher: lip 10–35°, 1–20 m tall.',
    params: [
      { key: 'kind', label: 'Kind', options: ['kicker', 'mega', 'curved'], default: 'kicker' },
      { key: 'lip', label: 'Lip angle', min: 10, max: 35, step: 1, default: 20, unit: '°' },
      { key: 'height', label: 'Height', min: 1, max: 20, step: 0.5, default: 3, unit: 'm' },
    ],
  },
  {
    type: 'loop', name: 'Loop', icon: '➰', footprint: 16, cost: { bodies: 0, draws: 1 }, aliases: ['loop', 'looping'],
    blurb: 'A full vertical loop (radius 8–30 m) with a grip assist: hit it at speed.',
    params: [{ key: 'radius', label: 'Radius', min: 8, max: 30, step: 1, default: 12, unit: 'm' }],
  },
  {
    type: 'halfpipe', name: 'Half-pipe', icon: '🛷', footprint: 24, cost: { bodies: 0, draws: 1 }, aliases: ['halfpipe', 'pipe', 'half-pipe'],
    blurb: 'A 20–120 m half-pipe with 4–12 m walls: ride the walls, fly out of the top.',
    params: [
      { key: 'length', label: 'Length', min: 20, max: 120, step: 5, default: 60, unit: 'm' },
      { key: 'height', label: 'Wall height', min: 4, max: 12, step: 0.5, default: 8, unit: 'm' },
    ],
  },
  {
    type: 'carwall', name: 'Wall of parked cars', icon: '🚗', footprint: 18, cost: { bodies: 20, draws: 0 }, aliases: ['carwall', 'cars', 'carstack', 'wall'],
    blurb: '1–4 rows × 5–40 parked cars, bumper to bumper: plough through.',
    params: [
      { key: 'rows', label: 'Rows', min: 1, max: 4, step: 1, default: 2 },
      { key: 'cols', label: 'Cars per row', min: 5, max: 40, step: 1, default: 12 },
      { key: 'mix', label: 'Mix', options: ['random', 'sedan', 'taxi', 'police', 'van', 'bus', 'suv'], default: 'random' },
    ],
  },
  {
    type: 'barrelpyramid', name: 'Barrel pyramid', icon: '🛢️', footprint: 5, cost: { bodies: 8, draws: 0 }, aliases: ['barrels', 'barrel', 'barrelpyramid', 'pyramid'],
    blurb: 'A stacked pyramid of 10–220 barrels, any share of them explosive.',
    params: [
      { key: 'levels', label: 'Levels', min: 3, max: 10, step: 1, default: 6 },
      { key: 'explosive', label: 'Explosive', min: 0, max: 100, step: 5, default: 30, unit: '%' },
    ],
  },
  {
    type: 'pins', name: '10 bowling pins', icon: '🎳', footprint: 12, cost: { bodies: 10, draws: 0 }, aliases: ['pins', 'pin', 'bowling'],
    blurb: 'Ten bowling pins 2–20 m tall in a triangle: you are the ball.',
    params: [
      { key: 'height', label: 'Height', min: 2, max: 20, step: 0.5, default: 10, unit: 'm' },
      { key: 'color', label: 'Colour', options: ['classic', 'gold', 'neon', 'rainbow'], default: 'classic' },
    ],
  },
  {
    type: 'cannon', name: 'Car cannon', icon: '💥', footprint: 6, cost: { bodies: 2, draws: 2 }, aliases: ['cannon', 'carcannon', 'gun'],
    blurb: 'Fires cars (or barrels, cows, people) at a target point, 1–60 a minute.',
    params: [
      { key: 'range', label: 'Target distance', min: 30, max: 600, step: 10, default: 120, unit: 'm' },
      { key: 'rate', label: 'Rate', min: 1, max: 60, step: 1, default: 20, unit: '/min' },
      { key: 'ammo', label: 'Ammo', options: ['car', 'barrel', 'cow', 'person'], default: 'car' },
    ],
  },
  {
    type: 'boostpad', name: 'Boost pad', icon: '⏩', footprint: 6, cost: { bodies: 0, draws: 0 }, aliases: ['boost', 'boostpad', 'pad', 'booster'],
    blurb: 'Drive over it: shot forward at 20–120 m/s along its arrows.',
    params: [{ key: 'strength', label: 'Strength', min: 20, max: 120, step: 5, default: 55, unit: 'm/s' }],
  },
  {
    type: 'trampoline', name: 'Trampoline', icon: '🤸', footprint: 8, cost: { bodies: 0, draws: 0 }, aliases: ['trampoline', 'tramp', 'bouncer'],
    blurb: 'A 6–60 m trampoline: cars bounce 20 m up, a jumbo on a big one goes back to the sky.',
    params: [
      { key: 'size', label: 'Size', min: 6, max: 60, step: 1, default: 12, unit: 'm' },
      { key: 'bounce', label: 'Bounce', min: 0.6, max: 1.6, step: 0.05, default: 1, unit: '×' },
    ],
  },
  {
    type: 'crate', name: 'Explosive crate', icon: '🧨', footprint: 2, cost: { bodies: 1, draws: 0 }, aliases: ['crate', 'tntcrate', 'explosivecrate', 'bomb'],
    blurb: 'A hazard crate: a hard knock or any damage lights a 0–5 s fuse, then a 5–60 m blast.',
    params: [
      { key: 'blast', label: 'Blast radius', min: 5, max: 60, step: 1, default: 18, unit: 'm' },
      { key: 'fuse', label: 'Fuse', min: 0, max: 5, step: 0.25, default: 1.5, unit: 's' },
    ],
  },
];

export const kitDef = (t: string): KitDef | undefined => KIT_DEFS.find((d) => d.type === t);

/** `kit <word>`: type, spawnable id (kit.x), or an alias / prefix. */
export function resolveKit(word: string): KitDef | undefined {
  const w = word.toLowerCase().replace(/^kit\./, '').replace(/[-_\s]/g, '');
  return KIT_DEFS.find((d) => d.type === w) ?? KIT_DEFS.find((d) => d.aliases.includes(w)) ?? KIT_DEFS.find((d) => d.type.startsWith(w) && w.length >= 3);
}
