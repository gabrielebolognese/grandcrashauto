import type { PlantSize } from './types';

/**
 * T6-N09 · Plant layout (PURE, seeded): everything in the site frame — u along the line (entry west at −u, the roof
 * track east at +u), v across (+v = south side, where the customer lane and the silo are), y up from the pad top.
 *
 *   press shop (NW) ─┐   ┌──────────── assembly hall (glass roof) ────────────┐  lift ┌ roof track deck ┐
 *                    │   │ line A (v −7): hanging bodies, 20 stations × 20 m  │   ▲   │  banked oval     │
 *   entry plate ──▶  │   │ line B (v +7): the customer lane (your car)        │   ▲   └──── exit ramp ───┘
 *                        └── paint booths (coral · mint · lilac) mid-hall ─────┘          car silo (SE)
 */

export type StationKind = 'hook' | 'strip' | 'weld' | 'paint' | 'wheels' | 'swap' | 'test' | 'lift';

export interface ArmSpot {
  /** Index (0..arms-1), station, line (0 = A production, 1 = B customer). */
  i: number;
  station: number;
  line: 0 | 1;
  u: number;
  v: number;
  /** +1 = the arm faces +v, −1 = faces −v (toward its line). */
  side: 1 | -1;
}

export interface Booth {
  station: number;
  u: number;
  len: number;
  color: number;
  name: string;
}

export interface Press {
  u: number;
  v: number;
}

export interface PlantLayout {
  size: PlantSize;
  W: number;
  D: number;
  /** Stations: count, length, first station's start u, line rail v (A, B), hook height of line A bodies. */
  N: number;
  S: number;
  lineU0: number;
  lineU1: number;
  lineV: [number, number];
  hangY: number;
  railY: number;
  kinds: StationKind[];
  hall: { u0: number; u1: number; v0: number; v1: number; h: number };
  /** Door gaps in the south wall (u centre, width). */
  doors: { u: number; w: number }[];
  arms: ArmSpot[];
  booths: Booth[];
  plate: { u: number; v: number; len: number; wid: number };
  lift: { u: number; top: number };
  deck: { u0: number; u1: number; v0: number; v1: number; h: number; cu: number; cv: number; straight: number; r: number; tw: number };
  /** Exit: a plateau at the deck's south-east corner, then a ramp down along +v side heading −u. */
  exit: { u0: number; u1: number; v0: number; v1: number; plateau: number };
  silo: { u: number; v: number; r: number; h: number; levels: number; perLevel: number } | null;
  pressShop: { u0: number; u1: number; v0: number; v1: number; h: number };
  presses: Press[];
  control: { u: number; v: number; y: number; w: number; d: number; h: number };
  yard: { u0: number; u1: number; v0: number; v1: number; trucks: { u: number; v: number }[] };
  /** Fleet defs of the bodies on the line / in the silo (3 batches), their paint palette. */
  lineDefs: string[];
  palette: string[];
}

export const BOOTH_COLORS: [number, string][] = [
  [0xff7a6b, 'coral'],
  [0x9ee0c8, 'mint'],
  [0xb8a6e8, 'lilac'],
];

function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function plantLayout(size: PlantSize, seed: number): PlantLayout {
  const city = size === 'city';
  const r = mulberry(seed ^ 0x61a7);
  const S = 20;
  const N = city ? 20 : 10;
  const lineU0 = city ? -200 : -110;
  const lineU1 = lineU0 + N * S;
  const kinds: StationKind[] = city
    ? ['hook', 'hook', 'strip', 'strip', 'strip', 'strip', 'weld', 'weld', 'weld', 'weld', 'paint', 'paint', 'paint', 'wheels', 'wheels', 'wheels', 'swap', 'test', 'test', 'lift']
    : ['hook', 'strip', 'weld', 'paint', 'paint', 'paint', 'wheels', 'swap', 'test', 'lift'];
  const halfW = city ? 30 : 22;
  const hall = { u0: lineU0 - (city ? 40 : 20), u1: lineU1, v0: -halfW, v1: halfW, h: city ? 16 : 12 };
  const lineV: [number, number] = [-7, 7];
  // arms: 4 per arm station (2 per line, facing each other), staggered ±3 m along u
  const arms: ArmSpot[] = [];
  const armKinds = city ? new Set<StationKind>(['strip', 'weld', 'wheels', 'swap']) : new Set<StationKind>(['strip', 'weld', 'wheels']);
  for (let i = 0; i < N; i++) {
    if (!armKinds.has(kinds[i])) continue;
    const su = lineU0 + S * (i + 0.5);
    for (const line of [0, 1] as const) {
      const lv = lineV[line];
      arms.push({ i: arms.length, station: i, line, u: su - 3.5, v: lv - 6, side: 1 });
      arms.push({ i: arms.length, station: i, line, u: su + 3.5, v: lv + 6, side: -1 });
    }
  }
  // paint booths (one per paint station, colours in a seeded order)
  const order = [0, 1, 2];
  if (r() < 0.5) order.reverse();
  const booths: Booth[] = [];
  let k = 0;
  for (let i = 0; i < N; i++) {
    if (kinds[i] !== 'paint') continue;
    const [color, name] = BOOTH_COLORS[order[k++ % 3]];
    booths.push({ station: i, u: lineU0 + S * (i + 0.5), len: S - 2, color, name });
  }
  const W = city ? 640 : 300;
  const D = city ? 260 : 130;
  const plate = { u: hall.u0 - 14, v: lineV[1], len: 10, wid: 6 };
  const deckH = city ? 12 : 8;
  const deckU0 = lineU1 + 10;
  const deckU1 = city ? deckU0 + 100 : W / 2 - 2;
  const deckV = city ? 40 : 30;
  const deckLen = deckU1 - deckU0;
  const ovalR = city ? 18 : 11;
  const tw = city ? 9 : 7;
  const deck = {
    u0: deckU0, u1: deckU1, v0: -deckV, v1: deckV, h: deckH,
    cu: (deckU0 + deckU1) / 2, cv: 0, straight: Math.max(6, deckLen - 2 * (ovalR + tw / 2) - 6), r: ovalR, tw,
  };
  const plateau = city ? 20 : 16;
  const exit = { u0: city ? deckU0 : deckU0 - 8, u1: deckU1, v0: deckV, v1: deckV + 11, plateau };
  const silo = city ? { u: deck.cu + 6, v: deckV + 52, r: 12, h: 60, levels: 20, perLevel: 4 } : null;
  const pressShop = city
    ? { u0: hall.u0 - 70, u1: hall.u0 + 40, v0: -112, v1: -50, h: 18 }
    : { u0: hall.u0 - 14, u1: hall.u0 + 46, v0: -62, v1: -32, h: 14 };
  const presses: Press[] = [];
  const np = city ? 4 : 2;
  for (let i = 0; i < np; i++) presses.push({ u: pressShop.u0 + ((pressShop.u1 - pressShop.u0) * (i + 0.5)) / np, v: (pressShop.v0 + pressShop.v1) / 2 });
  const control = { u: lineU0 + S * (city ? 6 : 2), v: 0, y: hall.h - 5.5, w: 14, d: 7, h: 3.4 };
  const trucks: { u: number; v: number }[] = [];
  const yard = city ? { u0: deckU0, u1: deckU1, v0: -120, v1: -58, trucks } : { u0: 0, u1: 0, v0: 0, v1: 0, trucks };
  if (city) for (let i = 0; i < 4; i++) trucks.push({ u: deckU0 + 14 + i * 22, v: -90 + (r() - 0.5) * 8 });
  const doors = city ? [{ u: lineU0 + 40, w: 12 }, { u: lineU0 + 330, w: 12 }] : [{ u: lineU0 + 50, w: 10 }];
  const pal = ['#ff7a6b', '#9ee0c8', '#b8a6e8', '#ffe39a', '#5cc8d6', '#fff4e0', '#ffb38a', '#2f3640'];
  return {
    size, W, D, N, S, lineU0, lineU1, lineV, hangY: 0.9, railY: city ? 7.5 : 6.5, kinds, hall, doors, arms, booths, plate,
    lift: { u: lineU1 + 6, top: deckH }, deck, exit, silo, pressShop, presses, control, yard,
    lineDefs: ['sedan', 'hatch', 'coupe2'],
    palette: pal,
  };
}

/** Station i's centre u. */
export function stationU(L: PlantLayout, i: number): number {
  return L.lineU0 + L.S * (i + 0.5);
}

/** Point on the roof-track oval centre line (site frame) at arc distance s (wraps), heading along +u on the v = −r side. */
export function ovalAt(L: PlantLayout, s: number, out: { u: number; v: number; yaw: number }): { u: number; v: number; yaw: number } {
  const d = L.deck;
  const half = d.straight / 2;
  const R = d.r;
  const per = 2 * d.straight + 2 * Math.PI * R;
  let t = ((s % per) + per) % per;
  if (t < d.straight) {
    out.u = d.cu - half + t;
    out.v = d.cv - R;
    out.yaw = 0;
    return out;
  }
  t -= d.straight;
  const arc = Math.PI * R;
  if (t < arc) {
    const a = -Math.PI / 2 + t / R;
    out.u = d.cu + half + Math.cos(a) * R;
    out.v = d.cv + Math.sin(a) * R;
    out.yaw = a + Math.PI / 2;
    return out;
  }
  t -= arc;
  if (t < d.straight) {
    out.u = d.cu + half - t;
    out.v = d.cv + R;
    out.yaw = Math.PI;
    return out;
  }
  t -= d.straight;
  const a = Math.PI / 2 + t / R;
  out.u = d.cu - half + Math.cos(a) * R;
  out.v = d.cv + Math.sin(a) * R;
  out.yaw = a + Math.PI / 2;
  return out;
}

export function ovalLength(L: PlantLayout): number {
  return 2 * L.deck.straight + 2 * Math.PI * L.deck.r;
}
