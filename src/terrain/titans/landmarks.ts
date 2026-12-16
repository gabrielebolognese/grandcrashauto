import { hash2, noiseFor, sstep } from '../gen/noise';
import { TITAN, titanCandidate, titanName, trunkRadius, type TitanCand } from './lattice';

/**
 * B16-b · The titan forest's landmarks (PURE: imports only noise + the titan lattice, because the biome def's height /
 * shade / scatter masks import it while the biome registry is still initialising). ABSOLUTE metres.
 *
 * They live in the titan lattice's EMPTY cells (no titan candidate there: the standing titans never move), one roll
 * per cell (chance 0.45 → ~1 cell in 7):
 *  - **Fallen titan bridge** (KIND_BRIDGE): a gorge 300–430 m wide and 140–190 m deep runs across the cell; a broken
 *    segment of a fallen titan's trunk spans it, buried in the benches on both rims, its spine carrying a 12 m road
 *    (the live module poses the segment with the titans' `fallMatrix`, lying, and gives it a lying-trunk collider);
 *  - **Hollow stump arena** (KIND_STUMP): the hollow stump of a long-dead titan, 400 m across inside, walls 45–150 m
 *    with a broken top, an entrance cut through the wall at ground level, a flat floor with a wall-ride bowl;
 *  - **Root Gate** (KIND_GATE): a 300 m root arch, 150–185 m high, over a road through the forest.
 * The terrain is shaped here (`landmarkGround`: absolute design levels from the same noise as the forest floor, blended
 * into the natural ground) and cleared of scatter (`landmarkClear`), so every thread agrees on the ground; the main
 * thread (src/terrain/titans/gen.ts `titanLandmarkCell`) adds the biome / water test that decides which candidates
 * are built. A rejected candidate keeps its harmless ground (a ravine, a clearing).
 */

export const KIND_BRIDGE = 0;
export const KIND_STUMP = 1;
export const KIND_GATE = 2;
export type LandmarkKind = 0 | 1 | 2;
export const LANDMARK_KINDS = ['bridge', 'stump', 'gate'] as const;

export const TL = {
  salt: 4650,
  /** Chance that an empty titan cell holds a landmark. */
  chance: 0.45,
  /** Kind weights: bridge, stump, gate. */
  weights: [0.4, 0.3, 0.3],
  /** Centre jitter (share of the cell, ±half). */
  jitter: 0.24,
};

/** Fallen titan bridge: the fallen titan (H, R0 = 0.045 H), the gorge, the bench, the deck. */
export const BRIDGE = {
  hMin: 2000,
  hMax: 2800,
  /** The gorge's centre lies this share of H along the trunk from its (broken-off) base. */
  uG: 0.4,
  /** Gorge half width at the rim (m) and the wall's horizontal run (m). */
  wgMin: 150,
  wgMax: 215,
  wall: 80,
  /** Gorge depth below the bench (m). */
  dMin: 140,
  dMax: 190,
  /** Gorge half length across the trunk line (m). */
  glMin: 1300,
  glMax: 1800,
  /** Trunk buried this far into each rim (m) and the deck's run past each trunk end (m). */
  bury: 170,
  deckOut: 25,
  /** Flat bench half width (m) and the blend into the natural ground (m). */
  bench: 70,
  blend: 240,
  /** The trunk's spine stands this far proud of the bench near the rims (m), flush at the deck ends. */
  expose: 9,
};

export const STUMP = {
  /** Inner radius (m): 400 m across. */
  ri: 200,
  /** Wall thickness at the base (m). */
  wallMin: 70,
  wallMax: 92,
  /** Broken top: wall height range (m above the floor). */
  hMin: 45,
  hMax: 150,
  /** Entrance tunnel width / height (m). */
  doorW: 38,
  doorH: 30,
  /** Wall-ride bowl: radius of its quarter-pipe (m). */
  bowl: 26,
  /** Flat apron outside the wall (m), the entrance road's flat run (m), the blend (m). */
  apron: 40,
  keyhole: 230,
  blend: 260,
};

export const ROOTGATE = {
  /** Foot to foot (m). */
  span: 300,
  apexMin: 150,
  apexMax: 185,
  /** Root radius at the feet / the apex (m). */
  rFoot: 27,
  rApex: 16,
  /** Road half length through the gate (m), flat half width (m), blend (m). */
  road: 140,
  flat: 38,
  blend: 220,
};

/** One landmark candidate (pure). Frame: forward f = (sin yaw, cos yaw), right r = (cos yaw, −sin yaw); local
 * s = (p − c)·f, q = (p − c)·r. Bridge: f = the trunk's axis (base → crown); stump: f = out of the entrance;
 * gate: f = along the road (the arch stands across it, its feet at q = ±span/2). */
export interface TitanLandmark {
  /** 'tl-i_j'. */
  key: string;
  kind: LandmarkKind;
  i: number;
  j: number;
  ax: number;
  az: number;
  yaw: number;
  fx: number;
  fz: number;
  rx: number;
  rz: number;
  seed: number;
  /** Design level (m): bridge = the spine at the gorge centre, stump = the floor, gate = the road. */
  y0: number;
  name: string;
  /** Bridge: the fallen titan's height / base radius, gorge half width / depth / half length, deck half length. */
  H: number;
  R0: number;
  wg: number;
  dg: number;
  gl: number;
  sD: number;
  /** Stump: outer radius at the base, mean wall height. */
  ro: number;
  hw: number;
  /** Gate: apex height above the road. */
  apex: number;
  /** Terrain influence radius from the centre (m). */
  reach: number;
}

const memo = new Map<number, TitanLandmark | null>();
let memoSeed = NaN;
const cellKey = (i: number, j: number) => (i + 400000) * 1000000 + (j + 400000);

/** Design level of a site: the forest floor's slow terms at its centre (same noise as the B16 def's height). */
export function designLevel(ax: number, az: number, seed: number): number {
  const n = noiseFor(seed);
  return 185 + 80 * n.fbm(ax / 9000 + 7.1, az / 9000 - 3.3, 3) + 24 * n.fbm(ax / 1500 - 2.2, az / 1500 + 5.5, 2) - 14;
}

/** The landmark candidate of titan lattice cell (i, j), or null (memoized; pure hashes + noise only). */
export function landmarkCandidate(i: number, j: number, seed: number): TitanLandmark | null {
  if (seed !== memoSeed || memo.size > 60000) {
    memo.clear();
    memoSeed = seed;
  }
  const mk = cellKey(i, j);
  const got = memo.get(mk);
  if (got !== undefined) return got;
  let out: TitanLandmark | null = null;
  const S = TL.salt;
  const C = TITAN.cell;
  if (!titanCandidate(i, j, seed) && hash2(seed, i, j, S) < TL.chance) {
    const ax = (i + 0.5 + TL.jitter * (hash2(seed, i, j, S + 1) - 0.5)) * C;
    const az = (j + 0.5 + TL.jitter * (hash2(seed, i, j, S + 2) - 0.5)) * C;
    if (ax * ax + az * az > TITAN.minR * TITAN.minR) {
      const pk = hash2(seed, i, j, S + 3);
      const W = TL.weights;
      const kind: LandmarkKind = pk < W[0] ? KIND_BRIDGE : pk < W[0] + W[1] ? KIND_STUMP : KIND_GATE;
      const yaw = hash2(seed, i, j, S + 4) * Math.PI * 2;
      const seedL = Math.floor(hash2(seed, i, j, S + 5) * 2147483647);
      const h1 = hash2(seed, i, j, S + 6), h2 = hash2(seed, i, j, S + 7), h3 = hash2(seed, i, j, S + 8);
      const L: TitanLandmark = {
        key: `tl-${i}_${j}`, kind, i, j, ax, az, yaw, fx: Math.sin(yaw), fz: Math.cos(yaw), rx: Math.cos(yaw), rz: -Math.sin(yaw),
        seed: seedL, y0: designLevel(ax, az, seed), name: '', H: 0, R0: 0, wg: 0, dg: 0, gl: 0, sD: 0, ro: 0, hw: 0, apex: 0, reach: 0,
      };
      const nm = titanName(seedL);
      if (kind === KIND_BRIDGE) {
        const B = BRIDGE;
        L.H = B.hMin + (B.hMax - B.hMin) * h1;
        L.R0 = TITAN.rK * L.H;
        L.wg = B.wgMin + (B.wgMax - B.wgMin) * h2;
        L.dg = B.dMin + (B.dMax - B.dMin) * h3;
        L.gl = B.glMin + (B.glMax - B.glMin) * hash2(seed, i, j, S + 9);
        L.sD = L.wg + B.bury + B.deckOut;
        L.reach = Math.max(L.gl, L.sD + 60 + B.blend) + 60;
        L.name = `${nm}'s Fall`;
      } else if (kind === KIND_STUMP) {
        const T = STUMP;
        L.ro = T.ri + T.wallMin + (T.wallMax - T.wallMin) * h1;
        L.hw = T.hMin + (T.hMax - T.hMin) * (0.35 + 0.4 * h2);
        L.reach = Math.max(L.ro + T.apron + T.blend, L.ro + T.keyhole + 150 + 40) + 40;
        L.name = `Hollow of ${nm}`;
      } else {
        const G = ROOTGATE;
        L.apex = G.apexMin + (G.apexMax - G.apexMin) * h1;
        L.reach = Math.max(G.span / 2 + 120, G.road + 60 + G.blend) + 40;
        L.name = `${nm} Root Gate`;
      }
      out = L;
    }
  }
  memo.set(mk, out);
  return out;
}

/** Every landmark candidate whose centre lies in the ABSOLUTE rectangle (appends to `out`). */
export function landmarkCandidatesInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed: number, out: TitanLandmark[] = []): TitanLandmark[] {
  const C = TITAN.cell;
  const i0 = Math.floor(minX / C), i1 = Math.floor(maxX / C);
  const j0 = Math.floor(minZ / C), j1 = Math.floor(maxZ / C);
  for (let i = i0; i <= i1; i++)
    for (let j = j0; j <= j1; j++) {
      const L = landmarkCandidate(i, j, seed);
      if (L && L.ax >= minX && L.ax <= maxX && L.az >= minZ && L.az <= maxZ) out.push(L);
    }
  return out;
}

// ─────────────────────────────── bridge profile (pure: def + live module agree) ───────────────────────────────
/** The fallen titan's trunk radius (m) at distance s (m) along the trunk from the gorge centre. */
export function bridgeRadius(L: TitanLandmark, s: number): number {
  return trunkRadius(L.R0, L.H, (BRIDGE.uG * L.H) + s);
}

/** Height (m, ABSOLUTE) of the spine (the trunk's crest line) at s: level axis, so it follows the trunk's taper. */
export function bridgeCrest(L: TitanLandmark, s: number): number {
  return L.y0 + bridgeRadius(L, s) - bridgeRadius(L, 0);
}

/** How far the spine stands proud of the bench at s (m): `expose` near the rims, 0 at the deck ends. */
export function bridgeExpose(L: TitanLandmark, s: number): number {
  return BRIDGE.expose * (1 - sstep(L.wg + 20, L.sD - 50, Math.abs(s)));
}

/** Bench level at s (m, ABSOLUTE): the ground on both rims along the trunk. */
export function bridgeBench(L: TitanLandmark, s: number): number {
  return bridgeCrest(L, s) - 0.4 - bridgeExpose(L, s);
}

/** Road deck surface (m, ABSOLUTE) at s: on the spine, then on the bench past the trunk's ends. */
export function bridgeDeck(L: TitanLandmark, s: number): number {
  return bridgeCrest(L, s) + 0.3;
}

/**
 * The fallen titan's broken-off root end: it lies beside the base-side approach, its root plate standing up. Local
 * position of its base (s, q), the unit direction its trunk points (world x/z), its break height on the trunk (m) and
 * the radius of its clearing (m).
 */
export function bridgeRootEnd(L: TitanLandmark): { s: number; q: number; dx: number; dz: number; yBreak: number; r: number } {
  const side = L.seed & 1 ? 1 : -1;
  const s = -(L.sD + 120 + 0.6 * L.R0);
  const q = side * (BRIDGE.bench + 80 + 2.6 * L.R0); // its roots (≤ 2.3 R0) stay ~150 m off the approach road
  const a = L.yaw + side * 0.35; // toward the gorge, skewed away from the road
  return { s, q, dx: Math.sin(a), dz: Math.cos(a), yBreak: 0.12 * L.H, r: 2.3 * L.R0 + 40 };
}

/** Gorge centreline offset (m, along s) at lateral q: straight under the trunk, meandering away from it. */
function gorgeCentre(L: TitanLandmark, q: number, seed: number): number {
  const k = sstep(150, 600, Math.abs(q));
  if (k <= 0) return 0;
  return k * 140 * noiseFor(seed).n(q / 1100 + (L.seed % 997) * 0.013, 4.7);
}

/** A landmark road end (where an R01 spur joins): ABSOLUTE x/z, road height y, unit direction out of the site. */
export interface LandmarkGate {
  tag: string;
  /** Local s of the road end. */
  s: number;
  x: number;
  y: number;
  z: number;
  dirX: number;
  dirZ: number;
}

/** Road surface (m, ABSOLUTE) of the stump's entrance road and the Root Gate's road (just over the flat ground). */
export const roadY = (L: TitanLandmark): number => L.y0 + 0.06;

/** The road ends of a landmark: bridge = both deck ends, stump = the entrance road's end, gate = both road ends. */
export function landmarkGates(L: TitanLandmark, out: LandmarkGate[] = []): LandmarkGate[] {
  out.length = 0;
  const at = (tag: string, s: number, y: number, dir: number) =>
    out.push({ tag, s, x: L.ax + L.fx * s, z: L.az + L.fz * s, y, dirX: L.fx * dir, dirZ: L.fz * dir });
  if (L.kind === KIND_BRIDGE) {
    at('a', -L.sD, bridgeDeck(L, -L.sD), -1);
    at('b', L.sD, bridgeDeck(L, L.sD), 1);
  } else if (L.kind === KIND_STUMP) at('a', L.ro + STUMP.keyhole - 30, roadY(L), 1);
  else {
    at('a', -ROOTGATE.road, roadY(L), -1);
    at('b', ROOTGATE.road, roadY(L), 1);
  }
  return out;
}

// ─────────────────────────────── terrain ───────────────────────────────
// 3×3 neighbourhood cache (consecutive samples of a tile share it): landmarks + titan candidates (gorge clearance)
const LB: TitanLandmark[] = [];
const TB: TitanCand[] = [];
let lbN = 0;
let tbN = 0;
let nbI = NaN;
let nbJ = NaN;
let nbSeed = NaN;

function neighbours(ax: number, az: number, seed: number): void {
  const C = TITAN.cell;
  const ci = Math.floor(ax / C), cj = Math.floor(az / C);
  if (ci === nbI && cj === nbJ && seed === nbSeed) return;
  lbN = 0;
  tbN = 0;
  for (let i = ci - 1; i <= ci + 1; i++)
    for (let j = cj - 1; j <= cj + 1; j++) {
      const L = landmarkCandidate(i, j, seed);
      if (L) LB[lbN++] = L;
      const t = titanCandidate(i, j, seed);
      if (t) TB[tbN++] = t;
    }
  nbI = ci;
  nbJ = cj;
  nbSeed = seed;
}

/** Gorge fade near titan candidates (a gorge never undercuts a trunk or its roots). */
function titanClear(ax: number, az: number): number {
  let k = 1;
  for (let t = 0; t < tbN; t++) {
    const s = TB[t];
    const dx = ax - s.ax, dz = az - s.az;
    const r0 = s.R0 * 3.6;
    const d2 = dx * dx + dz * dz;
    if (d2 > (r0 + 700) * (r0 + 700)) continue;
    k = Math.min(k, sstep(r0, r0 + 700, Math.sqrt(d2)));
  }
  return k;
}

/**
 * The ground (m) at an ABSOLUTE point after the landmarks around it: `hNat` = the natural forest floor there.
 * Absolute design levels inside each landmark's zone, blended out; the bridge's gorge cut into whatever is there.
 * Pure; ~0.2 µs away from landmarks.
 */
export function landmarkGround(ax: number, az: number, seed: number, hNat: number): number {
  neighbours(ax, az, seed);
  let h = hNat;
  for (let k = 0; k < lbN; k++) {
    const L = LB[k];
    const dx = ax - L.ax, dz = az - L.az;
    if (dx * dx + dz * dz > L.reach * L.reach) continue;
    const s = dx * L.fx + dz * L.fz;
    const q = dx * L.rx + dz * L.rz;
    if (L.kind === KIND_BRIDGE) {
      const B = BRIDGE;
      const aq = Math.abs(q), as = Math.abs(s);
      // the bench along the trunk (absolute), blended out
      const mB = (1 - sstep(B.bench, B.bench + B.blend, aq)) * (1 - sstep(L.sD + 60, L.sD + 60 + B.blend, as));
      if (mB > 0) h += (bridgeBench(L, s) - h) * mB;
      // the gorge across it, cut into whatever is there
      if (aq < L.gl) {
        const n = noiseFor(seed);
        const sc = s - gorgeCentre(L, q, seed);
        const wob = aq > 120 ? 14 * n.n(q / 95 + 3.1, sc / 95 - 1.7) : 4 * n.n(q / 60 + 3.1, 0.3);
        const as2 = Math.abs(sc) + wob;
        const prof = 1 - sstep(L.wg - B.wall, L.wg + 10, as2);
        if (prof > 0) {
          const lat = 1 - sstep(L.gl - 500, L.gl, aq);
          const creek = 7 * (1 - sstep(0, 22, Math.abs(sc)));
          const clear = titanClear(ax, az);
          h -= (L.dg + creek) * prof * lat * clear;
        }
      }
    } else if (L.kind === KIND_STUMP) {
      const T = STUMP;
      const d = Math.sqrt(dx * dx + dz * dz);
      let m = 1 - sstep(L.ro + T.apron, L.ro + T.apron + T.blend, d);
      // the entrance road's flat run (the keyhole)
      if (s > 0) {
        const mk = (1 - sstep(L.ro + T.keyhole, L.ro + T.keyhole + 150, s)) * (1 - sstep(40, 40 + 160, Math.abs(q)));
        if (mk > m) m = mk;
      }
      if (m > 0) h += (L.y0 - h) * m;
    } else {
      const G = ROOTGATE;
      const m = (1 - sstep(G.flat, G.flat + G.blend, Math.abs(q))) * (1 - sstep(G.road + 60, G.road + 60 + G.blend, Math.abs(s)));
      if (m > 0) h += (L.y0 - h) * m;
    }
  }
  return h;
}

/**
 * Scatter clearance at an ABSOLUTE point (0 = nothing grows here: the bench and deck, the stump's inside and walls,
 * the Root Gate's road and feet; 1 = untouched). `shroom` = the glowing mushrooms' rule (they grow on the arena floor).
 */
export function landmarkClear(ax: number, az: number, seed: number, shroom = false): number {
  neighbours(ax, az, seed);
  let k = 1;
  for (let n = 0; n < lbN; n++) {
    const L = LB[n];
    const dx = ax - L.ax, dz = az - L.az;
    if (dx * dx + dz * dz > L.reach * L.reach) continue;
    const s = dx * L.fx + dz * L.fz;
    const q = dx * L.rx + dz * L.rz;
    if (L.kind === KIND_BRIDGE) {
      if (Math.abs(q) < BRIDGE.bench + 25 && Math.abs(s) < L.sD + 90) return 0;
      // the broken-off root end and its plate
      const re = bridgeRootEnd(L);
      const ds = s - re.s, dq = q - re.q;
      if (ds * ds + dq * dq < re.r * re.r) return 0;
      const mx = re.dx * L.fx + re.dz * L.fz, mq = re.dx * L.rx + re.dz * L.rz; // its axis in (s, q)
      const cs = s - (re.s + mx * re.yBreak * 0.6), cq = q - (re.q + mq * re.yBreak * 0.6);
      const rm = L.R0 + 50;
      if (cs * cs + cq * cq < rm * rm) return 0;
    } else if (L.kind === KIND_STUMP) {
      const d = Math.sqrt(dx * dx + dz * dz);
      if (shroom) {
        // a glowing ring on the arena floor, clear of the bowl and the entrance
        if (d > L.ro + 30) continue;
        if (d > STUMP.ri - STUMP.bowl - 6) return 0;
        k = Math.min(k, sstep(50, 120, d));
        continue;
      }
      if (d < L.ro + 190) return 0; // the dead giant's clearing (its roots arch out to ~ro + 180)
      if (s > 0 && s < L.ro + STUMP.keyhole && Math.abs(q) < 34) return 0;
    } else {
      const aq = Math.abs(q), as = Math.abs(s);
      if (aq < ROOTGATE.flat + 12 && as < ROOTGATE.road + 70) return 0;
      if (aq > ROOTGATE.span / 2 - 50 && aq < ROOTGATE.span / 2 + 60 && as < 60) return 0;
    }
  }
  return k;
}

/** Shade code at an ABSOLUTE point: 1 = the arena floor (inside a stump), 0 = none. */
export function landmarkShadeCode(ax: number, az: number, seed: number): number {
  neighbours(ax, az, seed);
  for (let n = 0; n < lbN; n++) {
    const L = LB[n];
    if (L.kind !== KIND_STUMP) continue;
    const dx = ax - L.ax, dz = az - L.az;
    if (dx * dx + dz * dz < (STUMP.ri + 4) * (STUMP.ri + 4)) return 1;
  }
  return 0;
}
