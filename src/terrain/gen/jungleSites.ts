import { FALLS_LAST, fallsCarve, fallsClear } from './jungleFalls';
import { hash2, sstep } from './noise';

/**
 * B06-rope · Jungle RAVINES and their ROPE BRIDGES: PURE, deterministic (ABSOLUTE coordinates). No imports but noise:
 * the B06 def imports this file while the biome registry initialises (its height carves the ravines), the scatter
 * keeps a clear strip under every bridge (workers), the live module (src/features/biome-jungle) builds the bridges.
 *
 *  - RAVINE: at most one per 1.5 km cell (analytic: hashed centre / bearing / size, a gentle S-bend, organic rims,
 *    a flat creek floor and steep upper walls, tapering out at both ends). 520–840 m long, 70–190 m across at the
 *    rims, 34–72 m deep; never within ~250 m of a river, near a coast or the city flats; the floor stays ≥ 4 m.
 *    Carved by `jungleHeight` (the B06 def's land = temperate hills − the ravine).
 *  - ROPE BRIDGE: across most ravines, at the best of three cross-sections near the middle (the real ground is
 *    sampled through the sampler `jungleSitesSampler.ts` installs: the rims, a deck that keeps `airMin` m of air
 *    in its middle third under a car's weight, rims within a 12 % grade).
 * Memoized per cell (~1–3 ms per ravine cell on a miss). Salts 5110–5139. TODO(W05): hand the sites to W05's lattice.
 */

/** What the sampler tells about an ABSOLUTE point (natural ground, no road carving). */
export interface JungleProbe {
  h: number;
  /** The jungle is the dominant biome here. */
  jungle: boolean;
  coast: number;
  /** Lake level (NaN when none) and normalised lake radius (9 = none). */
  lake: number;
  lakeR: number;
  river: number;
  riverLevel: number;
}

export interface JungleSampler {
  probe(ax: number, az: number, out: JungleProbe): void;
  /** Natural ground height only (profiles). */
  height(ax: number, az: number): number;
  /** Jungle weight 0..1 from the biome field alone (no terrain): the cheap gate. */
  weight(ax: number, az: number): number;
}

let SAMPLER: JungleSampler | null = null;
export function setJungleSampler(s: JungleSampler): void {
  SAMPLER = s;
  bridgeMemo.clear();
}
export function hasJungleSampler(): boolean {
  return SAMPLER !== null;
}
/** B06: the installed sampler (null before `installJungleSites`): the live falls / temples sample through it. */
export function jungleSampler(): JungleSampler | null {
  return SAMPLER;
}

/** Tunables (pure data: the workers use the same numbers). */
export const JSITES = {
  ravine: {
    cell: 1500,
    chance: 0.7,
    halfLen: [260, 420],
    halfWidth: [36, 92],
    depth: [34, 72],
    /** Lateral S-bend amplitude (m) and the flat floor's share of the half width. */
    bend: 45,
    floor: 0.22,
    /** The floor never drops below this height (m). */
    minFloorH: 4,
    /** Fade-outs: river centreline distance, coast distance, city / airport flats (m). */
    riverFade: [170, 330],
    coastFade: [300, 700],
    flatFade: [700, 1500],
  },
  bridge: {
    chance: 0.9,
    /** Profile sample step (m). */
    step: 6,
    /** Rest length × the span: 1.025 ≈ 9.7 % sag (rope.ts sagEstimate). */
    slack: 1.025,
    /** Extra sag a car's weight adds in the middle (× span), and the air the deck must keep over the ground there. */
    loadSag: 0.035,
    airMin: 8,
    spanMin: 50,
    spanMax: 230,
    grade: 0.16,
    /** The land 6 m behind an anchor may rise this much (m: a way in), the loaded deck may dip this far into the lip. */
    behind: 5,
    endDip: 2,
    width: 3.4,
    /** Scatter clear strip: half width beyond the deck edge and how far it continues past each anchor (m). */
    clear: 7,
    approach: 28,
    coast: 150,
  },
} as const;

/** sag / span of a rope with this slack (parabola approximation, same as RopeBridge.sagEstimate). */
export function sagRatio(slack: number = JSITES.bridge.slack): number {
  return Math.sqrt(Math.max(0, (3 * (slack - 1)) / 8));
}

// ─────────────────────────────── memo ───────────────────────────────

class CellMemo<T> {
  private m = new Map<number, T | null>();
  private seed = NaN;
  peek(ci: number, cj: number, seed: number): T | null | undefined {
    if (seed !== this.seed || this.m.size > 8192) {
      this.m.clear();
      this.seed = seed;
    }
    return this.m.get((ci + 32768) * 65536 + (cj + 32768));
  }
  put(ci: number, cj: number, v: T | null): T | null {
    this.m.set((ci + 32768) * 65536 + (cj + 32768), v);
    return v;
  }
  clear(): void {
    this.m.clear();
  }
}

// ─────────────────────────────── ravines ───────────────────────────────

export interface Ravine {
  ci: number;
  cj: number;
  /** ABSOLUTE centre and the unit direction along the ravine. */
  x: number;
  z: number;
  ux: number;
  uz: number;
  /** Half length, half width at the rims (middle), depth (m), lateral S-bend amplitude (m, signed). */
  L: number;
  hw: number;
  D: number;
  bend: number;
  /** Rim wobble phases. */
  p1: number;
  p2: number;
}

const ravMemo = new CellMemo<Ravine>();

/** The ravine of a cell (null = none). Hash-only (no terrain): ~0.1 µs memoized. */
export function ravineOf(ci: number, cj: number, seed: number): Ravine | null {
  const hit = ravMemo.peek(ci, cj, seed);
  if (hit !== undefined) return hit;
  const R = JSITES.ravine;
  if (hash2(seed, ci, cj, 5110) > R.chance) return ravMemo.put(ci, cj, null);
  const C = R.cell;
  // centre 600+ m from the cell edges: the whole ravine (≤ 557 m from it) stays inside its cell
  const x = (ci + 0.4 + 0.2 * hash2(seed, ci, cj, 5111)) * C;
  const z = (cj + 0.4 + 0.2 * hash2(seed, ci, cj, 5112)) * C;
  const a = hash2(seed, ci, cj, 5113) * Math.PI;
  const L = R.halfLen[0] + (R.halfLen[1] - R.halfLen[0]) * hash2(seed, ci, cj, 5114);
  const hw = R.halfWidth[0] + (R.halfWidth[1] - R.halfWidth[0]) * hash2(seed, ci, cj, 5115);
  const D = R.depth[0] + (R.depth[1] - R.depth[0]) * hash2(seed, ci, cj, 5116);
  const bend = (2 * hash2(seed, ci, cj, 5117) - 1) * R.bend;
  return ravMemo.put(ci, cj, { ci, cj, x, z, ux: Math.cos(a), uz: Math.sin(a), L, hw, D, bend, p1: hash2(seed, ci, cj, 5118) * 6.283, p2: hash2(seed, ci, cj, 5119) * 6.283 });
}

/** Lateral offset of the ravine's axis at `s` m along it (the S-bend). */
export function ravineOffset(r: Ravine, s: number): number {
  return r.bend * Math.sin((Math.PI * s) / r.L);
}

/** Half width at the rims `s` m along (taper toward the ends, organic wobble). */
function rimHalfWidth(r: Ravine, s: number, taper: number): number {
  return r.hw * (0.45 + 0.55 * taper) * (1 + 0.12 * Math.sin(s / 37 + r.p1) + 0.07 * Math.sin(s / 13 + r.p2));
}

/** Raw ravine depth at an ABSOLUTE point (m, before the def's fades and floor clamp); 0 outside every ravine. */
export function ravineDepth(ax: number, az: number, seed: number): number {
  const C = JSITES.ravine.cell;
  const r = ravineOf(Math.floor(ax / C), Math.floor(az / C), seed);
  if (!r) return 0;
  const dx = ax - r.x;
  const dz = az - r.z;
  const s = dx * r.ux + dz * r.uz;
  if (s <= -r.L || s >= r.L) return 0;
  const across = Math.abs(-dx * r.uz + dz * r.ux - ravineOffset(r, s));
  if (across > r.hw * 1.2) return 0;
  const taper = 1 - sstep(0.45, 1, Math.abs(s) / r.L);
  const hw = rimHalfWidth(r, s, taper);
  if (across >= hw) return 0;
  const uf = JSITES.ravine.floor;
  const u = across / hw;
  const w = u <= uf ? 0 : (u - uf) / (1 - uf);
  // flat creek floor, then walls that steepen toward a crisp rim
  return r.D * taper * (1 - w * w);
}

/**
 * The B06 def's ravine carve for a land height `h` (fades near rivers / coasts / the city flats; the floor stays
 * ≥ minFloorH). Pure + cheap: one memo lookup outside the ravines.
 */
export function ravineCarve(h: number, ax: number, az: number, seed: number, river: number, coast: number, flat: number): number {
  const d = ravineDepth(ax, az, seed);
  if (d <= 0) return h;
  const R = JSITES.ravine;
  const fade = sstep(R.riverFade[0], R.riverFade[1], river) * sstep(R.coastFade[0], R.coastFade[1], coast) * sstep(R.flatFade[0], R.flatFade[1], flat);
  if (fade <= 0) return h;
  const cut = d * fade;
  const room = h - R.minFloorH;
  return room <= 0 ? h : h - (cut < room ? cut : room);
}

// ─────────────────────────────── rope bridges ───────────────────────────────

export interface RopeBridgeSite {
  /** "ci_cj" (place / command ids: `ropebridge.<key>`). */
  key: string;
  ci: number;
  cj: number;
  /** Deck ends (ABSOLUTE x/z) and their natural ground heights: A → B. */
  ax: number;
  az: number;
  ay: number;
  bx: number;
  bz: number;
  by: number;
  /** Mid point (ABSOLUTE x/z). */
  x: number;
  z: number;
  span: number;
  /** Air under the loaded deck in its middle third (m) and the lowest ground there. */
  air: number;
  floor: number;
  /** Deck width (m). */
  width: number;
}

const bridgeMemo = new CellMemo<RopeBridgeSite>();
/** Search outcomes (debug: `ropebridge stats`, the bench). */
export const JUNGLE_STATS = { searched: 0, gate: 0, noFit: 0, anchor: 0, built: 0 };
const P: JungleProbe = { h: 0, jungle: false, coast: 1e9, lake: NaN, lakeR: 9, river: 1e9, riverLevel: NaN };
/** Profile samples (± HM around the centre). */
const HM_MAX = 40;
const H = new Float64Array(2 * HM_MAX + 1);
let HM = 0;

interface Pick {
  score: number;
  a: number;
  b: number;
  air: number;
  floor: number;
}
const PICK: Pick = { score: -Infinity, a: 0, b: 0, air: 0, floor: 0 };

/** The rope bridge of a cell (null = none): across its ravine. Memoized; ≤ ~100 terrain samples on a miss. */
export function ropeBridgeAt(ci: number, cj: number, seed: number): RopeBridgeSite | null {
  const hit = bridgeMemo.peek(ci, cj, seed);
  if (hit !== undefined) return hit;
  const S = SAMPLER;
  if (!S) return null;
  const B = JSITES.bridge;
  const r = ravineOf(ci, cj, seed);
  if (!r || hash2(seed, ci, cj, 5120) > B.chance) return bridgeMemo.put(ci, cj, null);
  // cheap gate (biome field only): the jungle holds the ravine
  JUNGLE_STATS.searched++;
  if (S.weight(r.x, r.z) < 0.55) {
    JUNGLE_STATS.gate++;
    return bridgeMemo.put(ci, cj, null);
  }
  let fit = 0;
  let best: RopeBridgeSite | null = null;
  let bestScore = -Infinity;
  const st = B.step;
  for (const f of [0, 0.16, -0.16]) {
    const s = f * r.L;
    const off = ravineOffset(r, s);
    // the axis follows the bend's local tangent; the bridge crosses it at right angles
    const slope = (r.bend * Math.PI * Math.cos((Math.PI * s) / r.L)) / r.L;
    let tx = r.ux - r.uz * slope;
    let tz = r.uz + r.ux * slope;
    const tl = Math.sqrt(tx * tx + tz * tz) || 1;
    tx /= tl;
    tz /= tl;
    const cx = r.x + r.ux * s - r.uz * off;
    const cz = r.z + r.uz * s + r.ux * off;
    const nx = -tz;
    const nz = tx;
    if (!evaluate(S, cx, cz, nx, nz, r.hw) || PICK.score <= bestScore) continue;
    fit++;
    const ax = cx - nx * PICK.a * st;
    const az = cz - nz * PICK.a * st;
    const bx = cx + nx * PICK.b * st;
    const bz = cz + nz * PICK.b * st;
    const ay = H[HM - PICK.a];
    const by = H[HM + PICK.b];
    if (!anchorOk(S, ax, az) || !anchorOk(S, bx, bz)) continue;
    bestScore = PICK.score;
    best = { key: `${ci}_${cj}`, ci, cj, ax, az, ay, bx, bz, by, x: (ax + bx) * 0.5, z: (az + bz) * 0.5, span: (PICK.a + PICK.b) * st, air: PICK.air, floor: PICK.floor, width: B.width };
    break; // the middle (or the first cross-section that fits) wins: ~30–40 samples per ravine
  }
  if (best) JUNGLE_STATS.built++;
  else if (fit) JUNGLE_STATS.anchor++;
  else JUNGLE_STATS.noFit++;
  return bridgeMemo.put(ci, cj, best);
}

/** An anchor's ground: jungle, dry, off the coast. */
function anchorOk(S: JungleSampler, ax: number, az: number): boolean {
  S.probe(ax, az, P);
  if (!P.jungle || P.coast < JSITES.bridge.coast || P.h < 2) return false;
  if (P.lake === P.lake && (P.lakeR < 1.2 || P.h < P.lake + 1.5)) return false;
  if (P.riverLevel === P.riverLevel && P.h < P.riverLevel + 4) return false;
  return true;
}

/**
 * Sample the ground through (cx, cz) along (ux, uz) into H (± a bit more than the rims) and pick the best anchor
 * pair into PICK; false = no span fits. The deck line is the hanging rope's parabola plus a car's extra sag.
 */
function evaluate(S: JungleSampler, cx: number, cz: number, ux: number, uz: number, hw: number): boolean {
  const B = JSITES.bridge;
  const st = B.step;
  HM = Math.min(HM_MAX, Math.ceil((hw * 1.3 + 24) / st));
  for (let k = 0; k <= 2 * HM; k++) {
    const s = (k - HM) * st;
    H[k] = S.height(cx + ux * s, cz + uz * s);
  }
  const sagK = sagRatio(B.slack) + B.loadSag;
  const nMin = Math.ceil(B.spanMin / st);
  const nMax = Math.floor(B.spanMax / st);
  PICK.score = -Infinity;
  for (let a = 3; a < HM - 1; a++) {
    const hA = H[HM - a];
    if (H[HM - a - 1] > hA + B.behind) continue; // a wall behind A: no way in
    for (let b = 3; b < HM - 1; b++) {
      const n = a + b;
      if (n < nMin || n > nMax) continue;
      const hB = H[HM + b];
      if (H[HM + b + 1] > hB + B.behind) continue;
      const span = n * st;
      if (Math.abs(hA - hB) > B.grade * span + 2) continue;
      const sag = sagK * span;
      let ok = true;
      let air = Infinity;
      let floor = Infinity;
      for (let k = HM - a + 1; k < HM + b; k++) {
        const t = (k - (HM - a)) / n;
        const deck = hA + (hB - hA) * t + 0.1 - 4 * sag * t * (1 - t);
        const g = H[k];
        const d = deck - g;
        // near the ends the loaded deck may rest on the lip (the ropes' floor keeps it on top); clear air beyond
        if (d < (t < 0.1 || t > 0.9 ? -B.endDip : 0.4)) {
          ok = false;
          break;
        }
        if (t > 1 / 3 && t < 2 / 3) {
          if (d < air) air = d;
          if (g < floor) floor = g;
        }
      }
      if (!ok || air < B.airMin) continue;
      // deep and short first (a dramatic drop), level rims
      const score = Math.min(air, 70) - 0.06 * span - 0.5 * Math.abs(hA - hB);
      if (score > PICK.score) {
        PICK.score = score;
        PICK.a = a;
        PICK.b = b;
        PICK.air = air;
        PICK.floor = floor;
      }
    }
  }
  return PICK.score > -Infinity;
}

// ─────────────────────────────── the scatter mask ───────────────────────────────

/**
 * 0..1 clearing weight at an ABSOLUTE point (0 = a bridge strip: no tree, bush or rock). One cell to check (a bridge
 * stays inside its ravine's cell). Memoized sites; the first query in a cell with a ravine runs its search. Used by
 * gen/scatter.ts (`excluded`) in chunks where the jungle is present.
 */
export function jungleClear(ax: number, az: number, seed: number): number {
  // B06: the falls' creeks, plunge pools, outflows and the great caves stay clear (pure, no sampler needed)
  if (fallsClear(ax, az, seed) < 0.5) return 0;
  if (!SAMPLER) return 1;
  // B06: the temples' footprints (+ their stair runs)
  if (templeClear(ax, az, seed) < 0.5) return 0;
  // B06-b: the research camps' clearings
  if (campClear(ax, az, seed) < 0.5) return 0;
  const C = JSITES.ravine.cell;
  const ci = Math.floor(ax / C);
  const cj = Math.floor(az / C);
  const r = ravineOf(ci, cj, seed);
  if (!r) return 1;
  // quick reject: farther from the ravine centre than any bridge strip reaches
  const reach = JSITES.bridge.spanMax / 2 + JSITES.bridge.approach + JSITES.bridge.clear + 0.2 * r.L + 12;
  if ((ax - r.x) * (ax - r.x) + (az - r.z) * (az - r.z) > reach * reach) return 1;
  const s = ropeBridgeAt(ci, cj, seed);
  return s ? bridgeClear(s, ax, az) : 1;
}

/** Clear weight of one bridge's strip (deck + approach past each anchor). */
export function bridgeClear(s: RopeBridgeSite, ax: number, az: number): number {
  const B = JSITES.bridge;
  const ex = s.bx - s.ax;
  const ez = s.bz - s.az;
  const L = Math.sqrt(ex * ex + ez * ez) || 1;
  const ux = ex / L;
  const uz = ez / L;
  const along = (ax - s.ax) * ux + (az - s.az) * uz;
  if (along < -B.approach - 6 || along > L + B.approach + 6) return 1;
  const t = Math.max(-B.approach, Math.min(L + B.approach, along));
  const px = s.ax + ux * t - ax;
  const pz = s.az + uz * t - az;
  const d = Math.sqrt(px * px + pz * pz);
  const hw = s.width * 0.5 + B.clear;
  return d >= hw + 4 ? 1 : Math.max(0, (d - hw) / 4);
}

/** Forget every memoized bridge site (the biome mapping changed: `biome force`, live def edits). Ravines are pure. */
export function resetJungleSites(): void {
  bridgeMemo.clear();
  templeMemo.clear();
  campMemo.clear();
}

/** True when the cell's bridge site is memoized (no terrain probes needed). */
export function ropeBridgeCached(ci: number, cj: number, seed: number): boolean {
  return bridgeMemo.peek(ci, cj, seed) !== undefined;
}

/** The cell size of the bridge lattice (= the ravine cells). */
export function ropeBridgeCell(): number {
  return JSITES.ravine.cell;
}

// ─────────────────────────────── B06 · temples ───────────────────────────────

/**
 * A stepped temple ruin on a jungle hill top: `n` tiers of `layers` × `b` m blocks, each tier `inset` blocks in from
 * the one below, a `T`-block top platform with the golden shrine, a staircase up the FRONT face (+Z local, rotated by
 * `yaw`: the downhill side). Base `y` = the lowest footprint ground − 1.5 (tier 0 is a plinth down to it), `top` = the
 * highest footprint ground. The great temple (≈ 10 %): b 5, 7 tiers of 3 layers, ~110 m to the shrine.
 */
export interface TempleSite {
  key: string;
  ci: number;
  cj: number;
  name: string;
  great: boolean;
  /** ABSOLUTE centre of tier 0 and the stairs' facing (rad, yaw 0 = +Z). */
  x: number;
  z: number;
  yaw: number;
  /** Lowest / highest footprint ground (m). */
  y: number;
  top: number;
  n: number;
  layers: number;
  b: number;
  T: number;
  inset: number;
  stairW: number;
}

export const JTEMPLE = {
  cell: 3400,
  chance: 0.55,
  great: 0.12,
  /** Footprint ground range allowed: max(min, share × base side) (m). */
  rangeMin: 7,
  rangeShare: 0.12,
} as const;

const TEMPLE_NAMES = ['Temple of the Jaguar', 'Temple of the Rain', 'House of the Sun', 'Temple of Masks', 'Temple of the Serpent', 'Moss Pyramid', 'Temple of the Jade Owl', 'Temple of Echoes', 'Temple of the Monkey King', 'Temple of the Seven Steps'];

const templeMemo = new CellMemo<TempleSite>();
const TP: JungleProbe = { h: 0, jungle: false, coast: 1e9, lake: NaN, lakeR: 9, river: 1e9, riverLevel: NaN };

/** Base side of tier 0 (m) and the stair run in front of it (m). */
export function templeBase(t: { n: number; b: number; T: number; inset: number }): { side: number; run: number } {
  return { side: (t.T + 2 * t.inset * (t.n - 1)) * t.b, run: t.inset * t.b };
}

/** The temple of a 3.4 km cell (null = none): the highest acceptable of 5 hashed hill-top candidates. Memoized. */
export function templeAt(ci: number, cj: number, seed: number): TempleSite | null {
  const hit = templeMemo.peek(ci, cj, seed);
  if (hit !== undefined) return hit;
  const S = SAMPLER;
  if (!S) return null;
  const J = JTEMPLE;
  if (hash2(seed, ci, cj, 5190) > J.chance) return templeMemo.put(ci, cj, null);
  const C = J.cell;
  if (S.weight((ci + 0.5) * C, (cj + 0.5) * C) < 0.5) return templeMemo.put(ci, cj, null);
  const great = hash2(seed, ci, cj, 5191) < J.great;
  const n = great ? 7 : 4 + Math.floor(hash2(seed, ci, cj, 5192) * 4);
  const b = great ? 5 : 4;
  const layers = great ? 3 : n >= 6 ? 2 : 2 + Math.floor(hash2(seed, ci, cj, 5193) * 2);
  const T = great ? 5 : 3 + Math.floor(hash2(seed, ci, cj, 5194) * 2);
  const inset = 2;
  const base = templeBase({ n, b, T, inset });
  const half = base.side * 0.5;
  // candidates: highest first
  const cands: { x: number; z: number; h: number }[] = [];
  for (let k = 0; k < 5; k++) {
    const x = (ci + 0.15 + 0.7 * hash2(seed, ci, cj, 5195 + k * 2)) * C;
    const z = (cj + 0.15 + 0.7 * hash2(seed, ci, cj, 5196 + k * 2)) * C;
    S.probe(x, z, TP);
    if (!TP.jungle || TP.coast < 500 || TP.river < half + 160 || (TP.lake === TP.lake && TP.lakeR < 1.6)) continue;
    if (ravineDepth(x, z, seed) > 0) continue;
    fallsCarve(x, z, seed, 1e9, 1e9);
    if (FALLS_LAST.infl > 0) continue;
    cands.push({ x, z, h: TP.h });
  }
  cands.sort((p, q) => q.h - p.h);
  const R = Math.max(J.rangeMin, J.rangeShare * base.side);
  for (const c of cands) {
    // footprint: corners, edge middles, the stair foot; the stairs face the lowest side
    let lo = Infinity;
    let hi = -Infinity;
    let gx = 0;
    let gz = 0;
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        const h = S.height(c.x + i * half, c.z + j * half);
        if (h < lo) lo = h;
        if (h > hi) hi = h;
        gx += i * h;
        gz += j * h;
      }
    }
    if (hi - lo > R) continue;
    // face downhill (the balls roll that way); flat: hashed
    const gl = Math.sqrt(gx * gx + gz * gz);
    const yaw = gl > 1.5 ? Math.atan2(-gx, -gz) : hash2(seed, ci, cj, 5199) * Math.PI * 2;
    const fx = c.x + Math.sin(yaw) * (half + base.run);
    const fz = c.z + Math.cos(yaw) * (half + base.run);
    const hf = S.height(fx, fz);
    if (hf < lo - R || hf > hi + 2) continue;
    lo = Math.min(lo, hf);
    const name = great ? 'The Great Temple' : TEMPLE_NAMES[Math.floor(hash2(seed, ci, cj, 5198) * TEMPLE_NAMES.length) % TEMPLE_NAMES.length];
    return templeMemo.put(ci, cj, { key: `${ci}_${cj}`, ci, cj, name, great, x: c.x, z: c.z, yaw, y: lo - 1.5, top: hi, n, layers, b, T, inset, stairW: great ? 4 : 3 });
  }
  return templeMemo.put(ci, cj, null);
}

/** True when the cell's temple is memoized. */
export function templeCached(ci: number, cj: number, seed: number): boolean {
  return templeMemo.peek(ci, cj, seed) !== undefined;
}

/** Scatter clearance: 0 on a temple's footprint (+ 6 m) and its stair run. Cheap away from the cell's candidates. */
export function templeClear(ax: number, az: number, seed: number): number {
  const C = JTEMPLE.cell;
  const ci = Math.floor(ax / C);
  const cj = Math.floor(az / C);
  if (hash2(seed, ci, cj, 5190) > JTEMPLE.chance) return 1;
  const t = templeAt(ci, cj, seed);
  if (!t) return 1;
  const base = templeBase(t);
  const dx = ax - t.x;
  const dz = az - t.z;
  const c = Math.cos(t.yaw);
  const s = Math.sin(t.yaw);
  // local frame: z along the stairs' facing
  const lx = dx * c - dz * s;
  const lz = dx * s + dz * c;
  const h = base.side * 0.5 + 6;
  if (Math.abs(lx) < h && lz > -h && lz < h + base.run + 4) return 0;
  return 1;
}

// ─────────────────────────────── B06-b · research camps ───────────────────────────────

/** A jungle research camp (ABSOLUTE centre, ground level, yaw: +Z of the camp frame = its front). */
export interface CampSite {
  key: string;
  ci: number;
  cj: number;
  name: string;
  x: number;
  z: number;
  /** Mean ground over the footprint, highest footprint ground (m). */
  y: number;
  top: number;
  yaw: number;
  /** Distance to the nearest river (m, 1e9 = none). */
  river: number;
}

/** Tunables: one camp per 4.6 km cell (55 %), clearing radius (m), flatness (m), river preference. */
export const JCAMP = { cell: 4600, chance: 0.55, clearR: 34, range: 5, riverMin: 60, riverMax: 260 } as const;

const CAMP_NAMES = ['Heliconia Station', 'Camp Kingfisher', 'Canopy Station Ixora', 'Base Tamarin', 'Station Morpho', 'Camp Bromeliad', 'Howler Ridge Station', 'Base Ceiba', 'Camp Orchid', 'Station Toucan'];
const campMemo = new CellMemo<CampSite>();
const CP: JungleProbe = { h: 0, jungle: false, coast: 1e9, lake: NaN, lakeR: 9, river: 1e9, riverLevel: NaN };

/** The camp of a 4.6 km cell (null = none): the flattest of 6 hashed candidates (a river 60–260 m off wins). Memoized. */
export function campAt(ci: number, cj: number, seed: number): CampSite | null {
  const hit = campMemo.peek(ci, cj, seed);
  if (hit !== undefined) return hit;
  const S = SAMPLER;
  if (!S) return null;
  const J = JCAMP;
  if (hash2(seed, ci, cj, 5410) > J.chance) return campMemo.put(ci, cj, null);
  const C = J.cell;
  if (S.weight((ci + 0.5) * C, (cj + 0.5) * C) < 0.5) return campMemo.put(ci, cj, null);
  let best: CampSite | null = null;
  let bestScore = Infinity;
  const R = J.clearR - 6;
  for (let k = 0; k < 6; k++) {
    const x = (ci + 0.2 + 0.6 * hash2(seed, ci, cj, 5411 + k * 2)) * C;
    const z = (cj + 0.2 + 0.6 * hash2(seed, ci, cj, 5412 + k * 2)) * C;
    S.probe(x, z, CP);
    if (!CP.jungle || CP.coast < 400 || CP.river < 45 || (CP.lake === CP.lake && CP.lakeR < 1.5)) continue;
    if (ravineDepth(x, z, seed) > 0) continue;
    fallsCarve(x, z, seed, 1e9, 1e9);
    if (FALLS_LAST.infl > 0) continue;
    if (templeClear(x, z, seed) < 1 || templeClear(x + R, z, seed) < 1 || templeClear(x - R, z, seed) < 1) continue;
    let lo = Infinity;
    let hi = -Infinity;
    let sum = 0;
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        const h = S.height(x + i * R * 0.8, z + j * R * 0.8);
        sum += h;
        if (h < lo) lo = h;
        if (h > hi) hi = h;
      }
    }
    const range = hi - lo;
    if (range > J.range) continue;
    const riv = CP.river >= J.riverMin && CP.river <= J.riverMax ? -3 : 0;
    const score = range + riv;
    if (score < bestScore) {
      bestScore = score;
      const name = CAMP_NAMES[Math.floor(hash2(seed, ci, cj, 5425) * CAMP_NAMES.length) % CAMP_NAMES.length];
      best = { key: `${ci}_${cj}`, ci, cj, name, x, z, y: sum / 9, top: hi, yaw: hash2(seed, ci, cj, 5426 + k) * Math.PI * 2, river: CP.river };
    }
  }
  return campMemo.put(ci, cj, best);
}

/** True when the cell's camp is memoized. */
export function campCached(ci: number, cj: number, seed: number): boolean {
  return campMemo.peek(ci, cj, seed) !== undefined;
}

/** Scatter clearance: 0 inside a camp's clearing, a 6 m fade. Cheap away from camp cells. */
export function campClear(ax: number, az: number, seed: number): number {
  const C = JCAMP.cell;
  const ci = Math.floor(ax / C);
  const cj = Math.floor(az / C);
  if (hash2(seed, ci, cj, 5410) > JCAMP.chance) return 1;
  const c = campAt(ci, cj, seed);
  if (!c) return 1;
  const d = Math.sqrt((ax - c.x) ** 2 + (az - c.z) ** 2);
  return d >= JCAMP.clearR + 6 ? 1 : d <= JCAMP.clearR ? 0 : (d - JCAMP.clearR) / 6;
}
