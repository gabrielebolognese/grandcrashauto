import { PROPORTIONS, packShape, unpackShape, type Appearance } from '../../npc/appearance';
import { EXT, PART, STYLE } from '../../npc/model';

/** C02 · the editor's choices as pure edits of a look (flags = iCol1.w part / style bits, ext = the C02 part byte). */

const b = (n: number) => 2 ** n;
const has = (v: number, n: number) => Math.floor(v / b(n)) % 2 === 1;
const setBit = (v: number, n: number, on: boolean) => (has(v, n) === on ? v : on ? v + b(n) : v - b(n));
const ext = (a: Appearance) => a.ext ?? 0;
const setExt = (a: Appearance, n: number, on: boolean) => (a.ext = on ? ext(a) | (1 << n) : ext(a) & ~(1 << n));
const hasExt = (a: Appearance, n: number) => (ext(a) & (1 << n)) !== 0;

export type HairStyle = 'bald' | 'short' | 'long' | 'bun' | 'pony' | 'swept' | 'buzz';
export const HAIR_STYLES: { id: HairStyle; label: string; icon: string }[] = [
  { id: 'bald', label: 'Bald', icon: '○' },
  { id: 'buzz', label: 'Buzz', icon: '◌' },
  { id: 'short', label: 'Short', icon: '◔' },
  { id: 'swept', label: 'Swept back', icon: '◗' },
  { id: 'long', label: 'Long', icon: '◖' },
  { id: 'bun', label: 'Bun', icon: '◉' },
  { id: 'pony', label: 'Ponytail', icon: '◐' },
];

export function hairOf(a: Appearance): HairStyle {
  if (hasExt(a, EXT.hairSwept)) return 'swept';
  if (hasExt(a, EXT.hairBuzz)) return 'buzz';
  const f = a.flags;
  if (has(f, PART.hairLong)) return 'long';
  if (has(f, PART.hairBun)) return 'bun';
  if (has(f, PART.hairPony)) return 'pony';
  if (has(f, PART.hairShort)) return 'short';
  return 'bald';
}

export function setHair(a: Appearance, s: HairStyle): void {
  let f = a.flags;
  for (const p of [PART.hairShort, PART.hairLong, PART.hairBun, PART.hairPony]) f = setBit(f, p, false);
  if (s === 'short' || s === 'bun' || s === 'pony') f = setBit(f, PART.hairShort, true);
  if (s === 'long') f = setBit(f, PART.hairLong, true);
  if (s === 'bun') f = setBit(f, PART.hairBun, true);
  if (s === 'pony') f = setBit(f, PART.hairPony, true);
  a.flags = f;
  setExt(a, EXT.hairSwept, s === 'swept');
  setExt(a, EXT.hairBuzz, s === 'buzz');
}

export type HatStyle = 'none' | 'cap' | 'sun' | 'beanie' | 'helmet';
export const HATS: { id: HatStyle; label: string; icon: string }[] = [
  { id: 'none', label: 'No hat', icon: '∅' },
  { id: 'cap', label: 'Cap', icon: '🧢' },
  { id: 'sun', label: 'Sun hat', icon: '👒' },
  { id: 'beanie', label: 'Beanie', icon: '🧶' },
  { id: 'helmet', label: 'Crash helmet', icon: '⛑' },
];
export function hatOf(a: Appearance): HatStyle {
  if (hasExt(a, EXT.helmet)) return 'helmet';
  if (hasExt(a, EXT.beanie)) return 'beanie';
  if (has(a.flags, PART.cap)) return 'cap';
  if (has(a.flags, PART.sunHat)) return 'sun';
  return 'none';
}
export function setHat(a: Appearance, h: HatStyle): void {
  a.flags = setBit(setBit(a.flags, PART.cap, h === 'cap'), PART.sunHat, h === 'sun');
  setExt(a, EXT.beanie, h === 'beanie');
  setExt(a, EXT.helmet, h === 'helmet');
}

export type TopStyle = 'tank' | 'tee' | 'long' | 'jacket';
export const TOPS: { id: TopStyle; label: string; icon: string }[] = [
  { id: 'tank', label: 'Tank top', icon: '🎽' },
  { id: 'tee', label: 'T-shirt', icon: '👕' },
  { id: 'long', label: 'Long sleeves', icon: '🥼' },
  { id: 'jacket', label: 'Jacket over shirt', icon: '🧥' },
];
export function topOf(a: Appearance): TopStyle {
  const f = a.flags;
  if (has(f, PART.jacket)) return 'jacket';
  if (has(f, STYLE.longSleeves)) return 'long';
  if (has(f, STYLE.sleeves)) return 'tee';
  return 'tank';
}
export function setTop(a: Appearance, t: TopStyle): void {
  let f = a.flags;
  f = setBit(f, STYLE.sleeves, t !== 'tank');
  f = setBit(f, STYLE.longSleeves, t === 'long' || t === 'jacket');
  f = setBit(f, PART.jacket, t === 'jacket');
  a.flags = f;
}

export type BottomStyle = 'trousers' | 'shorts' | 'skirt' | 'longSkirt' | 'dress' | 'longDress';
export const BOTTOMS: { id: BottomStyle; label: string; icon: string }[] = [
  { id: 'trousers', label: 'Trousers', icon: '👖' },
  { id: 'shorts', label: 'Shorts', icon: '🩳' },
  { id: 'skirt', label: 'Skirt', icon: '◭' },
  { id: 'longSkirt', label: 'Long skirt', icon: '▲' },
  { id: 'dress', label: 'Dress', icon: '👗' },
  { id: 'longDress', label: 'Long dress', icon: '🥻' },
];
export function bottomOf(a: Appearance): BottomStyle {
  const f = a.flags;
  if (has(f, STYLE.dress)) return has(f, PART.longSkirt) ? 'longDress' : 'dress';
  if (has(f, PART.longSkirt)) return 'longSkirt';
  if (has(f, PART.skirt)) return 'skirt';
  if (has(f, STYLE.trousers)) return 'trousers';
  return 'shorts';
}
export function setBottom(a: Appearance, s: BottomStyle): void {
  let f = a.flags;
  const skirtish = s !== 'trousers' && s !== 'shorts';
  f = setBit(f, STYLE.trousers, s === 'trousers');
  f = setBit(f, STYLE.skirtLegs, skirtish);
  f = setBit(f, STYLE.dress, s === 'dress' || s === 'longDress');
  f = setBit(f, PART.skirt, s === 'skirt' || s === 'dress');
  f = setBit(f, PART.longSkirt, s === 'longSkirt' || s === 'longDress');
  a.flags = f;
}

export type CarryStyle = 'none' | 'bag' | 'backpack';
export const CARRY: { id: CarryStyle; label: string; icon: string }[] = [
  { id: 'none', label: 'Nothing', icon: '∅' },
  { id: 'bag', label: 'Shoulder bag', icon: '👜' },
  { id: 'backpack', label: 'Backpack', icon: '🎒' },
];
export function carryOf(a: Appearance): CarryStyle {
  if (has(a.flags, PART.backpack)) return 'backpack';
  if (has(a.flags, PART.bag)) return 'bag';
  return 'none';
}
export function setCarry(a: Appearance, c: CarryStyle): void {
  a.flags = setBit(setBit(a.flags, PART.bag, c === 'bag'), PART.backpack, c === 'backpack');
  if (c === 'backpack') setExt(a, EXT.cape, false); // a cape over a backpack clips: one or the other
}

export const hasCape = (a: Appearance) => hasExt(a, EXT.cape);
export function setCape(a: Appearance, on: boolean): void {
  setExt(a, EXT.cape, on);
  if (on) a.flags = setBit(a.flags, PART.backpack, false);
}
export const hasGlasses = (a: Appearance) => has(a.flags, PART.glasses);
export const setGlasses = (a: Appearance, on: boolean) => (a.flags = setBit(a.flags, PART.glasses, on));
export const hasWraps = (a: Appearance) => has(a.flags, STYLE.wraps);
export const setWraps = (a: Appearance, on: boolean) => (a.flags = setBit(a.flags, STYLE.wraps, on));
export const hasBeard = (a: Appearance) => has(a.flags, PART.beard);
export const setBeard = (a: Appearance, on: boolean) => (a.flags = setBit(a.flags, PART.beard, on));
export const hasBrows = (a: Appearance) => hasExt(a, EXT.boldBrows);
export const setBrows = (a: Appearance, on: boolean) => setExt(a, EXT.boldBrows, on);
export const hasFreckles = (a: Appearance) => hasExt(a, EXT.freckles);
export const setFreckles = (a: Appearance, on: boolean) => setExt(a, EXT.freckles, on);

export type FacePreset = 'calm' | 'brows' | 'beard' | 'freckles';
export const FACES: { id: FacePreset; label: string; icon: string }[] = [
  { id: 'calm', label: 'Calm', icon: '🙂' },
  { id: 'brows', label: 'Bold brows', icon: '😠' },
  { id: 'beard', label: 'Bearded', icon: '🧔' },
  { id: 'freckles', label: 'Freckled', icon: '🌞' },
];
export function setFace(a: Appearance, f: FacePreset): void {
  setBeard(a, f === 'beard');
  setBrows(a, f === 'brows');
  setFreckles(a, f === 'freckles');
}
export function faceOf(a: Appearance): FacePreset | null {
  const n = (hasBeard(a) ? 1 : 0) + (hasBrows(a) ? 1 : 0) + (hasFreckles(a) ? 1 : 0);
  if (n === 0) return 'calm';
  if (n > 1) return null;
  return hasBeard(a) ? 'beard' : hasBrows(a) ? 'brows' : 'freckles';
}

// ── body ──
export const HEIGHT_MIN = 1.5;
export const HEIGHT_MAX = 2.1;
export const heightOf = (a: Appearance) => a.scale * 1.78;
export const setHeight = (a: Appearance, m: number) => (a.scale = Math.max(HEIGHT_MIN, Math.min(HEIGHT_MAX, m)) / 1.78);
export type ShapeAxis = 0 | 1 | 2;
export const shapeOf = (a: Appearance, i: ShapeAxis) => unpackShape(a.shape)[i];
export function setShape(a: Appearance, i: ShapeAxis, v: number): void {
  const s = unpackShape(a.shape);
  s[i] = Math.max(0.8, Math.min(1.3, v));
  a.shape = packShape(s[0], s[1], s[2]);
}
export type BodyPreset = 'everyday' | 'athletic' | 'heroic';
export const BODIES: { id: BodyPreset; label: string; icon: string }[] = [
  { id: 'everyday', label: 'Everyday', icon: '🚶' },
  { id: 'athletic', label: 'Athletic', icon: '🏃' },
  { id: 'heroic', label: 'Heroic', icon: '🦸' },
];
export function setBody(a: Appearance, p: BodyPreset): void {
  const P = PROPORTIONS[p];
  if (!P) {
    a.shape = packShape(1.0, 1.02, 1.0);
    a.scale = 1;
    return;
  }
  a.shape = packShape(P.shoulder, P.hip, P.girth);
  a.scale = P.scale;
}

// ── colours ──
export type ColourKey = 'skin' | 'top' | 'bottom' | 'shoes' | 'hair' | 'acc' | 'inner';
export const COLOUR_KEYS: { id: ColourKey; label: string; hint: string }[] = [
  { id: 'skin', label: 'Skin', hint: 'skin tone' },
  { id: 'hair', label: 'Hair', hint: 'hair, brows, beard' },
  { id: 'top', label: 'Top', hint: 'shirt, jacket, dress' },
  { id: 'bottom', label: 'Bottom', hint: 'trousers, shorts, skirt' },
  { id: 'shoes', label: 'Shoes', hint: 'trainers (and shin wraps)' },
  { id: 'acc', label: 'Accent', hint: 'hats, bags, cape, sash' },
  { id: 'inner', label: 'Inner', hint: 'shirt under the jacket, forearm wraps, cape lining' },
];
