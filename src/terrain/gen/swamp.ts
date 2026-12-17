import { hash2, mix, sstep, type Noise2 } from './noise';

/**
 * B10 · Swamp & bayou: the land (PURE + def-safe: noise only, no registry). ABSOLUTE coordinates.
 *
 * A drowned plain around sea level: hummocks (fbm × 1.6 m) over broad swells, so ~a quarter of the ground lies a
 * hand's depth under the water (the flooded cypress forest); wide meandering BAYOUS (zero-lines of a warped noise,
 * 28–88 m wide, beds at −1.25 m), narrow SLOUGHS between them (8–20 m, −0.7 m, only where a mask allows), and round
 * PONDS / lagoons (one per 380 m cell at 50 %, R 32–105 m, beds at −1.55 m). The def's `wetland: true` turns every
 * point of this biome below y = 0 into sea-level water (O01: waterInfo / oceanDistance / the ocean grid's filter), so
 * the water level is exactly 0 everywhere and needs no rivers or lakes (W01 rivers sit at their own levels ≤ 9 m,
 * which would float above a 1 m plain: the def turns them off, these channels replace them).
 */

export const SWAMP = {
  /** Mean plain level (m) and the hummock / swell amplitudes. */
  plain: 0.35,
  hum: 1.6,
  humScale: 210,
  swell: 0.7,
  swellScale: 1900,
  /** Bayous: noise scale (m), warp (m), half-width range (m), bed (m), bank reach (× half-width). */
  chan: { scale: 1300, warp: 260, wMin: 14, wMax: 44, bed: -1.25, bank: 2.4 },
  /** Sloughs: narrow side channels (where their mask > 0). */
  slough: { scale: 480, warp: 90, wMin: 4, wMax: 10, bed: -0.7, bank: 2.2 },
  /** Ponds / lagoons on a Worley lattice. */
  pond: { cell: 380, chance: 0.5, rMin: 32, rMax: 105, bed: -1.55 },
} as const;

/** What the last `swampLand` call saw (shade / scatter masks read it right after; REUSED). */
export const SWAMP_LAST = {
  /** Metres from the nearest bayou centreline (1e9 = none near) and its half-width. */
  chan: 1e9,
  chanW: 0,
  /** Metres from the nearest slough centreline (1e9 = none). */
  slough: 1e9,
  /** Pond: normalised radius (r / R, < 1 inside, 9 = none near). */
  pond: 9,
  /** The hummock fbm (−0.7..0.7). */
  hum: 0,
};

/** Bayou centreline pseudo-distance (m) at a point (fills SWAMP_LAST.chan / chanW). */
function bayou(n: Noise2, ax: number, az: number): void {
  const C = SWAMP.chan;
  const wx = ax + C.warp * n.n(ax / 900 + 3.3, az / 900 - 7.1);
  const wz = az + C.warp * n.n(ax / 900 - 9.4, az / 900 + 1.7);
  const v = n.nd(wx / C.scale + 17.7, wz / C.scale - 3.9);
  const gl = Math.sqrt(n.gx * n.gx + n.gy * n.gy + 0.09);
  const d = (C.scale * v) / gl;
  SWAMP_LAST.chan = d < 0 ? -d : d;
  SWAMP_LAST.chanW = mix(C.wMin, C.wMax, 0.5 + 0.5 * n.n(ax / 2400 + 5.1, az / 2400 - 6.6));
}

/** Slough centreline pseudo-distance (m), 1e9 where its mask is off. */
function slough(n: Noise2, ax: number, az: number): number {
  const S = SWAMP.slough;
  const m = n.n(ax / 1700 - 12.2, az / 1700 + 4.4);
  if (m < -0.15) return 1e9;
  const wx = ax + S.warp * n.n(ax / 300 + 8.1, az / 300 + 2.2);
  const wz = az + S.warp * n.n(ax / 300 - 1.9, az / 300 - 6.3);
  const v = n.nd(wx / S.scale - 31.3, wz / S.scale + 11.9);
  const gl = Math.sqrt(n.gx * n.gx + n.gy * n.gy + 0.09);
  const d = (S.scale * v) / gl;
  return d < 0 ? -d : d;
}

/** Pond field: the smallest r / R over the 3×3 Worley cells (9 = none near), shore wobbled. */
export function pondQ(n: Noise2, ax: number, az: number, seed: number): number {
  const P = SWAMP.pond;
  const C = P.cell;
  const ci = Math.floor(ax / C);
  const cj = Math.floor(az / C);
  let best = 9;
  for (let i = ci - 1; i <= ci + 1; i++) {
    for (let j = cj - 1; j <= cj + 1; j++) {
      if (hash2(seed, i, j, 5101) > P.chance) continue;
      const px = (i + 0.2 + 0.6 * hash2(seed, i, j, 5102)) * C;
      const pz = (j + 0.2 + 0.6 * hash2(seed, i, j, 5103)) * C;
      const R = mix(P.rMin, P.rMax, hash2(seed, i, j, 5104));
      const dx = ax - px;
      const dz = az - pz;
      const d2 = dx * dx + dz * dz;
      const lim = R * 1.6;
      if (d2 > lim * lim) continue;
      const q = Math.sqrt(d2) / R;
      if (q < best) best = q;
    }
  }
  if (best < 2) best *= 1 + 0.22 * n.n(ax / 45 + 3.1, az / 45 - 8.2);
  return best;
}

/** The swamp's land (m) at an ABSOLUTE point: hummocky plain − bayous − sloughs − ponds. Fills SWAMP_LAST. */
export function swampLand(n: Noise2, ax: number, az: number, seed: number): number {
  const hum = n.fbm(ax / SWAMP.humScale + 31.7, az / SWAMP.humScale - 12.9, 3);
  SWAMP_LAST.hum = hum;
  let h = SWAMP.plain + SWAMP.hum * hum + SWAMP.swell * n.n(ax / SWAMP.swellScale - 4.4, az / SWAMP.swellScale + 8.8);
  // a little micro relief (root mounds, tussocks)
  h += 0.18 * n.n(ax / 23 + 2.7, az / 23 - 5.3);
  // bayous: flat bed across 0.5 w, banks easing up to the plain by `bank` × w
  bayou(n, ax, az);
  const C = SWAMP.chan;
  const w = SWAMP_LAST.chanW;
  if (SWAMP_LAST.chan < w * C.bank) {
    const t = sstep(w * 0.5, w * C.bank, SWAMP_LAST.chan);
    const target = mix(C.bed + 0.15 * n.n(ax / 60, az / 60), h, t * t);
    if (target < h) h = target;
  }
  // sloughs
  const S = SWAMP.slough;
  const ds = slough(n, ax, az);
  SWAMP_LAST.slough = ds;
  if (ds < S.wMax * S.bank) {
    const sw = mix(S.wMin, S.wMax, 0.5 + 0.5 * n.n(ax / 700 - 2.2, az / 700 + 9.9));
    if (ds < sw * S.bank) {
      const t = sstep(sw * 0.45, sw * S.bank, ds);
      const target = mix(S.bed, h, t);
      if (target < h) h = target;
    }
  }
  // ponds / lagoons
  const q = pondQ(n, ax, az, seed);
  SWAMP_LAST.pond = q;
  if (q < 1.3) {
    const t = sstep(0.4, 1.3, q);
    const target = mix(SWAMP.pond.bed, h, t);
    if (target < h) h = target;
  }
  return h;
}

/** 0..1 "still water plants" mask at a point under water: duckweed / lily pads (not in the bayou's open middle). */
export function stillWater(depth: number): number {
  if (depth <= 0.03) return 0;
  const open = SWAMP_LAST.chan < SWAMP_LAST.chanW * 0.6 ? 0.25 : 1;
  return sstep(0.03, 0.12, depth) * (1 - sstep(0.9, 1.4, depth)) * open;
}
