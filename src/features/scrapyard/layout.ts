import { Rng } from '../../core/rng';

/**
 * T6-N01 · Yard layout (pure, seeded). Site frame: u = local X (the main aisle, gates at u = ±W/2), v = local Z,
 * y up from the pad top. North side (v > 0): the crusher bay opening onto the aisle, its conveyor, the tyre mountain,
 * the fuel drums. South side (v < 0): the shredder on its plinth with a ramp up from the aisle, the magnet crane, the
 * cabins. Both sides of the aisle's west half: the canyon of car towers.
 */

export interface ColDef {
  u: number;
  v: number;
  n: number;
}

export interface RectUV {
  u0: number;
  u1: number;
  v0: number;
  v1: number;
}

export interface YardLayout {
  W: number;
  D: number;
  aisle: number;
  cols: ColDef[];
  /** Crusher bed centre (bed 3 × 6 m, long axis along v, opening at v = bed.v − 3 onto the aisle). */
  crusher: { u: number; v: number };
  crusherBox: { u: number; v: number };
  /** Conveyor from the bay's back (v0) to v1 at u = crusher.u, belt top y. */
  belt: { u: number; v0: number; v1: number; y: number };
  /** Shredder hopper centre, plinth top y, hole half sizes. */
  shredder: { u: number; v: number; top: number; hu: number; hv: number; pu: number; pv: number };
  shredBox: { u: number; v: number };
  /** Ramp up to the plinth: from v = foot (y 0) to v = head (y top), width. */
  ramp: { u: number; foot: number; head: number; w: number };
  tyres: { u: number; v: number; r: number; h: number };
  drums: { u: number; v: number }[];
  cabins: { u: number; v: number }[];
  masts: { u: number; v: number }[];
  crane: { u: number; v: number };
  /** Slabs in total (≤ the budget). */
  slabs: number;
}

const SPACING = 4.65;

/** A free-standing tower (Spawn ▸ Props ▸ Car tower): one column, nothing else (the other fields are unused). */
export function towerLayout(n: number): YardLayout {
  const far = { u: 0, v: 0 };
  return {
    W: 8, D: 6, aisle: 0, cols: [{ u: 0, v: 0, n }], crusher: far, crusherBox: far, belt: { u: 0, v0: 0, v1: 0, y: 0 },
    shredder: { u: 0, v: 0, top: 0, hu: 0, hv: 0, pu: 0, pv: 0 }, shredBox: far, ramp: { u: 0, foot: 0, head: 0, w: 0 },
    tyres: { u: 0, v: 0, r: 0, h: 0 }, drums: [], cabins: [], masts: [], crane: far, slabs: n,
  };
}

export function yardLayout(size: 'city' | 'town', seed: number, budget: number): YardLayout {
  const R = Rng.from(seed, 0x5c7a);
  const city = size === 'city';
  const W = city ? 260 : 120;
  const D = city ? 160 : 80;
  const w = W / 2, d = D / 2;
  const aisle = 5;
  const crusher = { u: Math.round(W * 0.2), v: aisle + 3.6 };
  const belt = { u: crusher.u, v0: crusher.v + 3.9, v1: crusher.v + 15.9, y: 1.0 };
  const sh = { u: w - 25, v: -30, top: 6, hu: 2.5, hv: 2, pu: 7, pv: 7 };
  const ramp = { u: sh.u, foot: -aisle - 0.5, head: sh.v + sh.pv, w: 6 };
  const tyres = { u: -w + 24, v: d - 17, r: 12, h: 9 };
  const crane = { u: sh.u - 15, v: -15 };
  const drums: { u: number; v: number }[] = [];
  for (let i = 0; i < 12; i++) for (let k = 0; k < 2; k++) drums.push({ u: w - 21 + i * 1.05 + (k ? 0.5 : 0), v: d - 2.4 - k * 1.0 });
  const cabins = [{ u: -w + 12, v: -d + 6 }, { u: -w + 21, v: -d + 6 }];
  const masts: { u: number; v: number }[] = [
    { u: -w + 3, v: -d + 3 }, { u: w - 3, v: -d + 3 }, { u: -w + 3, v: d - 3 }, { u: w - 3, v: d - 3 },
  ];
  if (city) masts.push({ u: 0, v: -d + 3 }, { u: 0, v: d - 3 }, { u: -w * 0.5, v: aisle + 1.2 }, { u: w * 0.5, v: -aisle - 1.2 });

  // ── reserved areas (no stacks) ──
  const reserved: RectUV[] = [
    { u0: crusher.u - 6, u1: crusher.u + 6, v0: aisle, v1: belt.v1 + 6 },
    { u0: sh.u - sh.pu - 4, u1: sh.u + sh.pu + 4, v0: sh.v - sh.pv - 4, v1: aisle },
    { u0: crane.u - 6, u1: crane.u + 6, v0: crane.v - 6, v1: crane.v + 6 },
    { u0: -w, u1: -w + 28, v0: -d, v1: -d + 12 },
    { u0: w - 24, u1: w, v0: d - 6, v1: d },
  ];
  const free = (u: number, v: number, pad: number) => {
    if (Math.abs(u) > w - 5 || Math.abs(v) > d - 5) return false;
    for (const r of reserved) if (u > r.u0 - pad && u < r.u1 + pad && v > r.v0 - pad && v < r.v1 + pad) return false;
    const tu = u - tyres.u, tv = v - tyres.v;
    return tu * tu + tv * tv > (tyres.r + 4) ** 2;
  };

  // ── the canyon: one row on each side of the aisle, from the crusher end westward (phones get a shorter one) ──
  const cols: ColDef[] = [];
  let left = budget;
  const uEnd = Math.round(W * 0.1);
  const rowV = aisle + 0.25 + 0.8;
  const canyon: ColDef[] = [];
  for (let u = uEnd; u > -w + 8; u -= SPACING) {
    for (const sv of [1, -1]) {
      // heights swell and dip along the aisle (towers of 6–14, a few gaps)
      const k = 0.5 + 0.5 * Math.sin(u * 0.09 + seed * 0.37 + (sv > 0 ? 0 : 1.9));
      const n = R.chance(0.06) ? 0 : Math.round((city ? 6 : 5) + k * (city ? 8 : 6) + R.range(-1.4, 1.4));
      if (n > 0) canyon.push({ u: u + R.range(-0.15, 0.15), v: sv * (rowV + R.range(0, 0.25)), n: Math.max(3, Math.min(14, n)) });
    }
  }
  for (const c of canyon) {
    if (left < 3) break;
    c.n = Math.min(c.n, left);
    left -= c.n;
    cols.push(c);
  }
  // ── scattered blocks behind the canyon (aisles every 2 rows) ──
  const extra: ColDef[] = [];
  for (const side of [1, -1]) {
    for (let row = 0; row < 8; row++) {
      const v = side * (rowV + 9 + row * 2.1 + Math.floor(row / 2) * 6);
      for (let u = -w + 10; u < uEnd + 30; u += SPACING) {
        if (!free(u, v, 3)) continue;
        if (!R.chance(city ? 0.42 : 0.5)) continue;
        extra.push({ u: u + R.range(-0.2, 0.2), v: v + R.range(-0.1, 0.1), n: Math.round(R.range(3, city ? 9 : 7)) });
      }
    }
  }
  // a seeded shuffle, then as many as the budget and the column cap allow
  for (let i = extra.length - 1; i > 0; i--) {
    const j = Math.floor(R.next() * (i + 1));
    const t = extra[i];
    extra[i] = extra[j];
    extra[j] = t;
  }
  const maxCols = city ? 96 : 36;
  for (const c of extra) {
    if (left < 3 || cols.length >= maxCols) break;
    c.n = Math.min(c.n, left);
    left -= c.n;
    cols.push(c);
  }
  return {
    W, D, aisle, cols, crusher, crusherBox: { u: crusher.u + 3.6, v: aisle + 0.9 }, belt,
    shredder: sh, shredBox: { u: sh.u + 4.6, v: -aisle - 1.4 }, ramp, tyres, drums, cabins, masts, crane,
    slabs: budget - left,
  };
}
