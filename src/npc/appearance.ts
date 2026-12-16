import type { Rng } from '../core/rng';
import { EXT, PART, STYLE } from './model';

/** Per-instance look: packed sRGB colours (0xRRGGBB as float), flag bits and body shape. */
export interface Appearance {
  skin: number;
  top: number;
  bottom: number;
  shoes: number;
  hair: number;
  acc: number;
  inner: number;
  flags: number;
  /** Packed shoulder width / hip width / girth (8 bits each over [0.8, 1.3]). */
  shape: number;
  scale: number;
  /** Walking speed multiplier personality (0.85..1.15). */
  pace: number;
  /** 0..1: how jumpy / quick to react this person is. */
  reflex: number;
  /** C02: extra geometry bits (EXT: swept / buzz hair, beanie, helmet, cape, bold brows, freckles); 0 / absent = none. */
  ext?: number;
  /** C02: the hero's base aura colour (sRGB hex) when this look is worn by the hero; absent = his own. */
  aura?: number;
  /** C02: a custom character's name (≤ 12 UTF-8 bytes in share codes). */
  name?: string;
}

export { EXT, EXT_PART_BASE } from './model';

const hex = (s: string) => parseInt(s.slice(1), 16);
const SKIN = ['#f6d7c3', '#f1cfb4', '#efc4a4', '#e3ac85', '#d29b74', '#c08158', '#a86b47', '#8d5537', '#6e3f28', '#56301f'].map(hex);
const HAIR = ['#1f1a17', '#2b211b', '#3b2a20', '#5e3f2a', '#7a3b22', '#a8562b', '#c9a46a', '#e0c48d', '#9a958f', '#d6d2cc'].map(hex);
const HAIR_W = [16, 12, 16, 14, 6, 4, 8, 6, 5, 3];
const TOPS = ['#ff7a6b', '#ffb38a', '#9ee0c8', '#5cc8d6', '#b8a6e8', '#ffe39a', '#fff4e0', '#8fd0ec', '#f4f2ee', '#2f3e66', '#d9534f', '#2a9d8f', '#8a9a5b', '#f4a6c0', '#e0a83a', '#3d3f45', '#ffffff', '#7fb7d9'].map(hex);
const JACKETS = ['#2f3e66', '#46628f', '#6b7350', '#c8b48a', '#2a2a2e', '#8a5a3c', '#b8a6e8', '#d9534f'].map(hex);
const BOTTOMS = ['#46628f', '#2e3f5c', '#7d9cc4', '#c8b48a', '#e6d5b8', '#2a2a2e', '#efeee9', '#6b7350', '#8b8d93', '#2b3550'].map(hex);
const SHORTS = ['#46628f', '#7d9cc4', '#c8b48a', '#e6d5b8', '#f08a7a', '#5cc8d6', '#2b3550', '#efeee9', '#9ee0c8'].map(hex);
const SKIRTS = ['#46628f', '#2a2a2e', '#ff7a6b', '#b8a6e8', '#ffe39a', '#9ee0c8', '#c8b48a', '#f4a6c0', '#2b3550'].map(hex);
const DRESSES = ['#ff7a6b', '#ffb38a', '#9ee0c8', '#5cc8d6', '#b8a6e8', '#ffe39a', '#f4a6c0', '#fff4e0', '#2a9d8f', '#d9534f'].map(hex);
const SHOES = ['#f2f0ea', '#f2f0ea', '#2a2a2e', '#c94a3a', '#2f3e66', '#b98a5a', '#9a9ca2', '#9ee0c8', '#ffb38a'].map(hex);
const ACC = ['#e8cf8f', '#d9534f', '#2f3e66', '#f4f2ee', '#2a2a2e', '#ff7a6b', '#5cc8d6', '#a8714a', '#ffe39a', '#9ee0c8'].map(hex);

const bit = (b: number) => 2 ** b;
const q8 = (v: number) => Math.max(0, Math.min(255, Math.round(((v - 0.8) / 0.5) * 255)));

export function randomAppearance(rng: Rng): Appearance {
  const fem = rng.chance(0.5);
  let flags = 0;
  // hair
  let hairStyle: string;
  if (fem) hairStyle = rng.weighted(['long', 'bun', 'pony', 'short'], [45, 15, 22, 18]);
  else hairStyle = rng.weighted(['short', 'bald', 'long', 'pony'], [74, 12, 8, 6]);
  if (hairStyle === 'short') flags |= bit(PART.hairShort);
  else if (hairStyle === 'long') flags |= bit(PART.hairLong);
  else if (hairStyle === 'bun') flags |= bit(PART.hairShort) | bit(PART.hairBun);
  else if (hairStyle === 'pony') flags |= bit(PART.hairShort) | bit(PART.hairPony);
  const older = rng.chance(0.15);
  let hair = rng.weighted(HAIR, HAIR_W);
  if (older) hair = rng.pick([HAIR[8], HAIR[9], HAIR[8]]);
  if (!fem && rng.chance(0.24)) flags |= bit(PART.beard);
  // headwear / accessories
  const hat = rng.weighted(['none', 'cap', 'sun'], [76, 14, 10]);
  if (hat === 'cap') flags |= bit(PART.cap);
  else if (hat === 'sun') flags |= bit(PART.sunHat);
  if (rng.chance(0.22)) flags |= bit(PART.glasses);
  const carry = rng.weighted(['none', 'bag', 'backpack'], [72, 15, 13]);
  if (carry === 'bag') flags |= bit(PART.bag);
  else if (carry === 'backpack') flags |= bit(PART.backpack);
  // clothes
  let top = rng.pick(TOPS);
  let inner = rng.pick(TOPS);
  const topStyle = rng.weighted(['tee', 'tank', 'long', 'jacket'], [58, 15, 15, 12]);
  if (topStyle === 'tee') flags |= bit(STYLE.sleeves);
  else if (topStyle === 'long') flags |= bit(STYLE.sleeves) | bit(STYLE.longSleeves);
  else if (topStyle === 'jacket') {
    flags |= bit(STYLE.sleeves) | bit(STYLE.longSleeves) | bit(PART.jacket);
    inner = top;
    top = rng.pick(JACKETS);
  }
  let bottom: number;
  const bottomStyle = fem
    ? rng.weighted(['skirt', 'dress', 'shorts', 'trousers'], [24, 16, 24, 36])
    : rng.weighted(['shorts', 'trousers'], [42, 58]);
  if (bottomStyle === 'shorts') bottom = rng.pick(SHORTS);
  else if (bottomStyle === 'trousers') {
    bottom = rng.pick(BOTTOMS);
    flags |= bit(STYLE.trousers);
  } else if (bottomStyle === 'skirt') {
    bottom = rng.pick(SKIRTS);
    flags |= bit(STYLE.skirtLegs) | bit(rng.chance(0.6) ? PART.skirt : PART.longSkirt);
  } else {
    // dress: one colour top + skirt
    top = rng.pick(DRESSES);
    bottom = top;
    flags &= ~(bit(STYLE.longSleeves) | bit(PART.jacket));
    flags = rng.chance(0.5) ? flags | bit(STYLE.sleeves) : flags & ~bit(STYLE.sleeves);
    flags |= bit(STYLE.skirtLegs) | bit(STYLE.dress) | bit(rng.chance(0.5) ? PART.skirt : PART.longSkirt);
  }
  const scale = fem ? rng.range(0.9, 1.0) : rng.range(0.96, 1.1);
  const shoulder = fem ? rng.range(0.9, 0.98) : rng.range(1.0, 1.1);
  const hip = fem ? rng.range(1.0, 1.1) : rng.range(0.95, 1.02);
  const girth = rng.chance(0.25) ? rng.range(1.08, 1.22) : rng.range(0.92, 1.06);
  return {
    skin: rng.pick(SKIN),
    top,
    bottom,
    shoes: rng.pick(SHOES),
    hair,
    acc: rng.pick(ACC),
    inner,
    flags,
    shape: q8(shoulder) * 65536 + q8(hip) * 256 + q8(girth),
    scale,
    pace: (older ? rng.range(0.78, 0.92) : rng.range(0.9, 1.15)) * (fem ? 0.98 : 1.02),
    reflex: older ? rng.range(0.1, 0.5) : rng.range(0.3, 1),
  };
}

export const PHONE_BIT = bit(PART.phone);

// ───────────────────────────── C01: proportion presets + character looks ─────────────────────────────
/** Body proportion presets (no children anywhere: scale stays 0.85–1.18). */
export const PROPORTIONS = {
  everyday: null, // keep the person's own random build
  athletic: { shoulder: 1.18, hip: 0.98, girth: 1.0, scale: 1.03 },
  heroic: { shoulder: 1.27, hip: 1.0, girth: 1.06, scale: 1.08 },
} as const;
export type ProportionPreset = keyof typeof PROPORTIONS;

/** Pack shoulder / hip / girth (each 0.8..1.3) into Appearance.shape. */
export function packShape(shoulder: number, hip: number, girth: number): number {
  return q8(shoulder) * 65536 + q8(hip) * 256 + q8(girth);
}

/** A copy of `app` with a proportion preset applied. */
export function withProportions(app: Appearance, preset: ProportionPreset): Appearance {
  const p = PROPORTIONS[preset];
  if (!p) return { ...app };
  return { ...app, shape: packShape(p.shoulder, p.hip, p.girth), scale: p.scale };
}

/** Travelling light: no hats, bags, backpacks or phones in hand. */
const STRIP = bit(PART.cap) | bit(PART.sunHat) | bit(PART.bag) | bit(PART.backpack) | bit(PART.phone);

export type LookPreset = 'random' | 'heroic' | 'pilot' | 'passenger' | 'crew';

/** Ready-made looks for the C01 character pool (deterministic per rng). */
export function lookAppearance(look: LookPreset, rng: Rng): Appearance {
  const a = randomAppearance(rng);
  switch (look) {
    case 'heroic': {
      // a bold, clean silhouette: short hair, solid tee, dark trousers, light trainers, heroic build
      a.flags &= ~(STRIP | bit(PART.hairLong) | bit(PART.hairBun) | bit(PART.hairPony) | bit(PART.skirt) | bit(PART.longSkirt) | bit(PART.jacket) | bit(PART.glasses));
      a.flags &= ~(bit(STYLE.skirtLegs) | bit(STYLE.dress) | bit(STYLE.longSleeves));
      a.flags |= bit(PART.hairShort) | bit(STYLE.sleeves) | bit(STYLE.trousers);
      a.top = rng.pick([0xff7a6b, 0x5cc8d6, 0xb8a6e8, 0xffe39a, 0x2a9d8f, 0xf4f2ee]);
      a.bottom = rng.pick([0x2b3550, 0x2a2a2e, 0x46628f]);
      a.shoes = rng.pick([0xf2f0ea, 0xc94a3a, 0x2a2a2e]);
      return withProportions(a, 'heroic');
    }
    case 'pilot':
      a.flags &= ~(STRIP | bit(PART.skirt) | bit(PART.longSkirt) | bit(PART.jacket) | bit(STYLE.skirtLegs) | bit(STYLE.dress));
      a.flags |= bit(STYLE.sleeves) | bit(STYLE.trousers) | bit(PART.cap);
      a.top = 0xf4f2ee;
      a.inner = 0xf4f2ee;
      a.bottom = 0x1f2a44;
      a.shoes = 0x1c1c22;
      a.acc = 0x1f2a44;
      a.scale = Math.max(0.95, a.scale);
      return a;
    case 'crew':
      a.flags &= ~(STRIP | bit(PART.jacket));
      a.top = 0x24407a;
      a.bottom = 0x24407a;
      a.inner = 0xf4f2ee;
      a.shoes = 0x1c1c22;
      a.acc = 0xd23b3b;
      a.scale = Math.max(0.95, a.scale);
      return a;
    case 'passenger':
      a.flags &= ~STRIP;
      return a;
    default:
      return a;
  }
}

// ───────────────────────────── C02: custom looks, share codes ─────────────────────────────
/** Skin tone presets (light → deep) for the customizer swatches. */
export const SKIN_TONES: readonly number[] = SKIN;
/** Hair colour presets. */
export const HAIR_COLOURS: readonly number[] = HAIR;
/** Clothes / accent swatches (the pastel coastal palette + basics). */
export const CLOTH_COLOURS: readonly number[] = [
  0xff7a6b, 0xffb38a, 0xffe39a, 0x9ee0c8, 0x5cc8d6, 0x8fd0ec, 0xb8a6e8, 0xf4a6c0, 0xd9534f, 0x2a9d8f, 0xe0a83a, 0x8a9a5b,
  0x46628f, 0x2f3e66, 0x2b3550, 0xc8b48a, 0xe6d5b8, 0x8b8d93, 0x3d3f45, 0x2a2a2e, 0xf4f2ee, 0xffffff, 0x8a5a3c, 0x1c1d22,
];
/** Aura swatches (the hero's base aura). */
export const AURA_COLOURS: readonly number[] = [0x8ff5ea, 0xff7a6b, 0x9ee0c8, 0xffe39a, 0xb06bff, 0xff4fa3, 0x5cc8ff, 0xffffff, 0x7dff6a, 0xff9a3c];

/** Flag bits a look keeps (runtime bits stripped: phone in hand 10, X-ray 21, ki hair 23). */
export const LOOK_FLAG_MASK = 0xffffff & ~(bit(PART.phone) | bit(21) | bit(23));

/** Body height (m) of a look: the rig is 1.78 m tall at scale 1. */
export const lookHeight = (a: Appearance): number => a.scale * 1.78;

/** Unpack Appearance.shape → [shoulder, hip, girth] (each 0.8..1.3). */
export function unpackShape(shape: number): [number, number, number] {
  const s = Math.round(shape);
  return [Math.floor(s / 65536) / 255 * 0.5 + 0.8, (Math.floor(s / 256) % 256) / 255 * 0.5 + 0.8, (s % 256) / 255 * 0.5 + 0.8];
}

/** Copy every field of `src` into `dst` (in place: pool handles keep their object). */
export function copyLook(dst: Appearance, src: Appearance): Appearance {
  dst.skin = src.skin;
  dst.top = src.top;
  dst.bottom = src.bottom;
  dst.shoes = src.shoes;
  dst.hair = src.hair;
  dst.acc = src.acc;
  dst.inner = src.inner;
  dst.flags = src.flags;
  dst.shape = src.shape;
  dst.scale = src.scale;
  dst.pace = src.pace;
  dst.reflex = src.reflex;
  dst.ext = src.ext ?? 0;
  dst.aura = src.aura;
  dst.name = src.name;
  return dst;
}

export const cloneLook = (a: Appearance): Appearance => copyLook({} as Appearance, a);

const NAME_SYL = ['ka', 'ri', 'mo', 'lu', 'ne', 'so', 'ta', 'vi', 'ze', 'ro', 'mi', 'ja', 'ko', 'le', 'fa', 'no', 'sa', 'el', 'an', 'is', 'or', 'by', 'da', 'ki'];
/** An original short name from syllables (seeded). */
export function randomName(rng: Rng): string {
  const n = rng.chance(0.7) ? 2 : 3;
  let s = '';
  for (let i = 0; i < n; i++) s += rng.pick(NAME_SYL);
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * C02 · a random CUSTOM look (Randomize): a pedestrian look plus the editor's extras (cape, beanie, helmet, swept /
 * buzz hair, bold brows, freckles, martial wraps), a name and an aura colour. Deterministic per rng.
 */
export function randomLook(rng: Rng): Appearance {
  const a = randomAppearance(rng);
  a.flags &= LOOK_FLAG_MASK;
  let ext = 0;
  const hairBits = bit(PART.hairShort) | bit(PART.hairLong) | bit(PART.hairBun) | bit(PART.hairPony);
  const hr = rng.next();
  if (hr < 0.14) {
    a.flags &= ~hairBits;
    ext |= bit(EXT.hairSwept);
  } else if (hr < 0.22) {
    a.flags &= ~hairBits;
    ext |= bit(EXT.hairBuzz);
  }
  const hat = rng.next();
  if (hat < 0.12) {
    a.flags &= ~(bit(PART.cap) | bit(PART.sunHat));
    ext |= bit(EXT.beanie);
  } else if (hat < 0.2) {
    a.flags &= ~(bit(PART.cap) | bit(PART.sunHat));
    ext |= bit(EXT.helmet);
  }
  if (rng.chance(0.3)) {
    ext |= bit(EXT.cape);
    a.flags &= ~bit(PART.backpack);
  }
  if (rng.chance(0.2)) ext |= bit(EXT.boldBrows);
  if (rng.chance(0.18)) ext |= bit(EXT.freckles);
  if (rng.chance(0.12)) a.flags |= bit(STYLE.wraps);
  a.ext = ext;
  a.aura = rng.pick(AURA_COLOURS);
  a.name = randomName(rng);
  a.pace = 1;
  a.reflex = 0.6;
  return a;
}

// ── share codes: "GCAC1-" + base64url(bytes) ──
// v1 bytes: [0] version · [1..24] 8 colours × RGB (skin top bottom shoes hair acc inner aura) · [25..27] flags (24 bits,
// big-endian) · [28] ext · [29..31] shape (shoulder hip girth q8) · [32] scale q8 over 0.80..1.20 · [33] opts (bit 0 =
// has aura) · [34] name byte length n ≤ 12 · [35..34+n] name UTF-8 · [last] checksum. The version byte keeps old codes
// decodable forever: a later layout bumps it and keeps the v1 reader.
export const LOOK_CODE_PREFIX = 'GCAC1-';
const LOOK_VERSION = 1;
const NAME_MAX = 12;
const SCALE_MIN = 0.8;
const SCALE_SPAN = 0.4;

function checksum(b: Uint8Array, n: number): number {
  let c = 0x5a;
  for (let i = 0; i < n; i++) c = (c * 31 + b[i] + 7) & 0xff;
  return c;
}

/** UTF-8 bytes of a name, cut to ≤ 12 bytes on a character boundary. */
function nameBytes(name: string | undefined): Uint8Array {
  if (!name) return new Uint8Array(0);
  const enc = new TextEncoder();
  let s = name.replace(/[\u0000-\u001f]/g, '').trim();
  let b = enc.encode(s);
  while (b.length > NAME_MAX && s.length > 0) {
    s = s.slice(0, -1);
    b = enc.encode(s);
  }
  return b;
}

/** Pack a look into its share bytes (v1). */
export function packLook(a: Appearance): Uint8Array {
  const nb = nameBytes(a.name);
  const out = new Uint8Array(36 + nb.length);
  let o = 0;
  out[o++] = LOOK_VERSION;
  const cols = [a.skin, a.top, a.bottom, a.shoes, a.hair, a.acc, a.inner, a.aura ?? 0];
  for (const c of cols) {
    const v = Math.max(0, Math.min(0xffffff, Math.round(c) || 0));
    out[o++] = (v >> 16) & 0xff;
    out[o++] = (v >> 8) & 0xff;
    out[o++] = v & 0xff;
  }
  const f = Math.round(a.flags) & LOOK_FLAG_MASK;
  out[o++] = (f >> 16) & 0xff;
  out[o++] = (f >> 8) & 0xff;
  out[o++] = f & 0xff;
  out[o++] = (a.ext ?? 0) & 0xff;
  const sh = Math.max(0, Math.min(0xffffff, Math.round(a.shape)));
  out[o++] = (sh >> 16) & 0xff;
  out[o++] = (sh >> 8) & 0xff;
  out[o++] = sh & 0xff;
  out[o++] = Math.max(0, Math.min(255, Math.round(((a.scale - SCALE_MIN) / SCALE_SPAN) * 255)));
  out[o++] = a.aura !== undefined ? 1 : 0;
  out[o++] = nb.length;
  out.set(nb, o);
  o += nb.length;
  out[o] = checksum(out, o);
  return out;
}

/** Unpack share bytes → a look, or null (unknown version, too short, bad checksum). */
export function unpackLook(b: Uint8Array): Appearance | null {
  if (b.length < 36 || b[0] !== LOOK_VERSION) return null;
  const n = b[34];
  if (n > NAME_MAX || b.length < 36 + n) return null;
  const end = 35 + n;
  if (checksum(b, end) !== b[end]) return null;
  let o = 1;
  const col = () => {
    const v = (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];
    o += 3;
    return v;
  };
  const skin = col(), top = col(), bottom = col(), shoes = col(), hair = col(), acc = col(), inner = col(), aura = col();
  const flags = ((b[o] << 16) | (b[o + 1] << 8) | b[o + 2]) & LOOK_FLAG_MASK;
  o += 3;
  const ext = b[o++];
  const shape = (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];
  o += 3;
  const scale = SCALE_MIN + (b[o++] / 255) * SCALE_SPAN;
  const opts = b[o++];
  o++; // name length
  let name = '';
  try {
    name = new TextDecoder('utf-8', { fatal: false }).decode(b.subarray(o, o + n));
  } catch {
    name = '';
  }
  return {
    skin, top, bottom, shoes, hair, acc, inner, flags, shape, scale, pace: 1, reflex: 0.6, ext,
    aura: opts & 1 ? aura : undefined,
    name: name || undefined,
  };
}

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64url(s: string): Uint8Array | null {
  try {
    const t = s.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(t + '==='.slice((t.length + 3) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** The share code of a look: "GCAC1-…" (≈ 50–70 characters). */
export function lookToCode(a: Appearance): string {
  return LOOK_CODE_PREFIX + b64url(packLook(a));
}

/**
 * A share code (or a text / link containing one: "?char=GCAC1-…", a video description) → a look, or null. Whitespace,
 * quotes and a lower-case prefix are forgiven.
 */
export function codeToLook(text: string): Appearance | null {
  if (!text) return null;
  const m = /gcac1-([A-Za-z0-9_-]{40,})/i.exec(text.replace(/\s+/g, ''));
  if (!m) return null;
  const bytes = unb64url(m[1]);
  return bytes ? unpackLook(bytes) : null;
}

/** The player's stock on-foot look (coral top, navy trousers, white trainers: reads well in a crowd and a cabin). */
export function playerStockLook(rng: Rng): Appearance {
  const app = randomAppearance(rng);
  app.top = 0xff7a6b;
  app.bottom = 0x2e3f5c;
  app.shoes = 0xf2f0ea;
  app.scale = 1;
  return app;
}
