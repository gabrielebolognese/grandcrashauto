import type { TownLayout, TownLot } from '../towns/gen';
import { flatModel, type DeckModel } from './gen';
import { PARKING } from './config';

/**
 * T5-N02 · A parking deck in every S05 town of ≥ 12 lots: `pickTownDeck` (pure, deterministic per layout + ground) puts
 * a 26 × 34 m deck on a frontage (the open side −x toward the main street, ramp lanes at the back) over plain lots (they
 * are not built: TownSystem asks `claimTown` while it builds, like S04's showrooms), never over a street, the square,
 * the gas station, the water tower, a landmark, a showroom lot or a kit part no hidden lot owns; the ground under it may
 * rise ≤ 1.2 m (a plinth hides a drop). Claims are memoised per town key (the build hook and `towns.loaded` agree).
 */

interface ORect {
  x: number;
  z: number;
  hw: number;
  hd: number;
  c: number;
  s: number;
}

function rectOf(x: number, z: number, w: number, d: number, yaw: number, grow = 0): ORect {
  return { x, z, hw: w / 2 + grow, hd: d / 2 + grow, c: Math.cos(yaw), s: Math.sin(yaw) };
}

function inside(r: ORect, px: number, pz: number, grow = 0): boolean {
  const dx = px - r.x, dz = pz - r.z;
  const u = dx * r.c - dz * r.s;
  const v = dx * r.s + dz * r.c;
  return Math.abs(u) <= r.hw + grow && Math.abs(v) <= r.hd + grow;
}

function overlap(a: ORect, b: ORect): boolean {
  const axes = [a.c, -a.s, a.s, a.c, b.c, -b.s, b.s, b.c];
  const dx = b.x - a.x, dz = b.z - a.z;
  for (let k = 0; k < 8; k += 2) {
    const ax = axes[k], az = axes[k + 1];
    const ra = a.hw * Math.abs(a.c * ax - a.s * az) + a.hd * Math.abs(a.s * ax + a.c * az);
    const rb = b.hw * Math.abs(b.c * ax - b.s * az) + b.hd * Math.abs(b.s * ax + b.c * az);
    if (Math.abs(dx * ax + dz * az) > ra + rb) return false;
  }
  return true;
}

const CAN_HIDE = new Set(['garage', 'hall', 'shop', 'house']);
const KIND_RANK: Record<string, number> = { house: 0, garage: 1, hall: 2, shop: 3 };

export type GroundAbs = (ax: number, az: number) => number | null;

export interface TownDeckClaim {
  lots: number[];
  model: DeckModel;
}

const DEPTH = 26, ALONG = 34;

export function pickTownDeck(L: TownLayout, ground: GroundAbs | null, taken: readonly number[]): TownDeckClaim | null {
  if (L.lots.length < 12) return null;
  const tk = new Set(taken);
  const lotRects = L.lots.map((l) => rectOf(l.box.x, l.box.z, l.box.w, l.box.d, l.box.yaw));
  // houses first (outer lots: behind the busy shop fronts), farthest from the square first
  const sq = L.square;
  const order = L.lots
    .map((l, i) => ({ l, i, d: (l.box.x - sq.x) ** 2 + (l.box.z - sq.z) ** 2 }))
    .filter((e) => e.l.kind in KIND_RANK && !tk.has(e.i))
    .sort((a, b) => KIND_RANK[a.l.kind] - KIND_RANK[b.l.kind] || a.d - b.d || a.i - b.i);
  for (const { l, i } of order) {
    const c = tryLot(L, l, i, lotRects, ground, tk);
    if (c) return c;
  }
  return null;
}

function tryLot(L: TownLayout, l: TownLot, i: number, lotRects: ORect[], ground: GroundAbs | null, tk: Set<number>): TownDeckClaim | null {
  const b = l.box;
  const fx = Math.sin(b.yaw), fz = Math.cos(b.yaw);
  const ax = b.x + fx * (b.d / 2), az = b.z + fz * (b.d / 2);
  const cx = ax - fx * (DEPTH / 2), cz = az - fz * (DEPTH / 2);
  // the deck rect in lot axes: w (along the street) = ALONG, d (depth) = DEPTH
  const deck = rectOf(cx, cz, ALONG, DEPTH, b.yaw);
  const deckG = rectOf(cx, cz, ALONG, DEPTH, b.yaw, 1.5);
  const hidden: number[] = [];
  for (let j = 0; j < L.lots.length; j++) {
    if (j !== i && !overlap(deckG, lotRects[j])) continue;
    if (tk.has(j)) return null;
    if (!CAN_HIDE.has(L.lots[j].kind)) return null;
    hidden.push(j);
    if (hidden.length > 6) return null;
  }
  const hid = new Set(hidden);
  for (const p of L.kit) if (!(p.lot >= 0 && hid.has(p.lot)) && inside(deck, p.x, p.z, 0.5)) return null;
  const st = L.street;
  for (let k = 0; k + 2 < st.length; k += 3) if (inside(deck, st[k], st[k + 1], 2)) return null;
  for (const sp of L.spurs) {
    const len = Math.sqrt((sp[2] - sp[0]) ** 2 + (sp[3] - sp[1]) ** 2);
    const n = Math.max(1, Math.ceil(len / 3));
    for (let k = 0; k <= n; k++) if (inside(deck, sp[0] + ((sp[2] - sp[0]) * k) / n, sp[1] + ((sp[3] - sp[1]) * k) / n, 3)) return null;
  }
  for (const s of L.streets) if (inside(deck, s.x, s.z, 7)) return null;
  for (const q of L.ground) {
    if (q.mat !== 1 && q.mat !== 5 && q.mat !== 9) continue;
    const p = q.p;
    if (inside(deck, (p[0] + p[2] + p[4] + p[6]) / 4, (p[1] + p[3] + p[5] + p[7]) / 4, -0.5)) return null;
  }
  if (L.gas && (L.gas.x - cx) ** 2 + (L.gas.z - cz) ** 2 < 36 * 36) return null;
  if (L.tower && inside(deck, L.tower.x, L.tower.z, L.tower.spread + 4)) return null;
  if (inside(deck, L.square.x, L.square.z, 10)) return null;
  for (const a of L.ambient) if (inside(deck, a.x, a.z, a.r)) return null;
  let y = l.gy, lo = l.gy;
  if (ground) {
    const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
    for (let u = -1; u <= 1; u++) {
      for (let v = 0; v <= 2; v++) {
        const lx = (u * ALONG) / 2, lz = -(v * DEPTH) / 2;
        const px = ax + lx * c + lz * fx, pz = az - lx * s + lz * fz;
        const g = ground(px, pz);
        if (g === null || !Number.isFinite(g)) continue;
        y = Math.max(y, g);
        lo = Math.min(lo, g);
      }
    }
  }
  if (y - l.gy > 1.2) return null;
  // deck axes: +x away from the street (lanes at the back), z along the street
  const yaw = b.yaw + Math.PI / 2;
  const seed = (L.site.seed | 0) ^ 0x2c4f;
  const [f0, f1] = PARKING.fillTown;
  const fill = f0 + (f1 - f0) * (((seed >>> 3) & 255) / 255);
  const name = `${L.site.name}`;
  const m = flatModel(`town-${L.site.key}`, name, cx, cz, y + 0.02, yaw, DEPTH, ALONG, seed, fill);
  m.plinth = Math.min(5, y - lo + 0.3);
  return { lots: hidden, model: m };
}
