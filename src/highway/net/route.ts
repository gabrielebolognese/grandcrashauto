import { CONFIG } from '../../config';
import { Rng, hashString } from '../../core/rng';
import { cfg, edgesNearRect, isMinor, netOf, type EdgeClass, type EdgeDesc, type RoadNet } from './lattice';
import { edgeDescAny } from './net';
import { countryCellKeys, getCNode } from './country';
import { H, WATER, checkSeed, onSeedChange, roadStyleAt, sampleStats, waterLevelAt } from './terrainSample';
import { PARK, placeFeaturesGen, type Features } from './features';
import { planGen, planHull, type PlanOut } from './plan';
import { len2 } from '../../core/math';
import { PASS_HOOK } from './passHook';
import { tubeKinds, tubeProfile } from './seatube';

/**
 * Edge routing (PURE, worker-safe, ABSOLUTE coordinates). For one macro edge:
 *  1. plan: straight/arc lead-ins that leave each node along its tangent, a dynamic-programming search through a
 *     lateral corridor that prefers terrain at the ideal grade line (valleys, passes, contours along the coast), then a
 *     clamped cubic B-spline smoothed until its curvature radius ≥ designRadius; resampled every ~6 m by arc length.
 *  2. profile: ground → G-Lipschitz envelopes (cut vs fill balance) → linear node zones → two box passes (vertical
 *     curves) → water clearance. |grade| ≤ designGrade by construction.
 *  3. structures by road height vs ground: bridge / tunnel / gallery / road (cut & fill).
 *  4. features (rest stops, kickers, mega jumps, gantries, lights) — see features.ts.
 *  5. corridor segments for terrain carving.
 * The computation is a generator so the main thread can time-slice it; workers drain it synchronously.
 */

export const K_ROAD = 0;
export const K_BRIDGE = 1;
export const K_TUNNEL = 2;
export const K_GALLERY = 3;
export const KIND_NAMES = ['road', 'bridge', 'tunnel', 'gallery'] as const;
/** R01-c · viewpoint turning circle at a site spur's gate end (EdgeRef.vista): radius, centre behind the road end. */
export const VISTA_R = 12;
export const VISTA_OFF = 5;

export interface Span {
  s0: number;
  s1: number;
  kind: number;
  /** galleries: +1 = open toward +l (valley on the right), −1 = open toward −l */
  side: number;
}

export interface EdgeRoute {
  key: string;
  desc: EdgeDesc;
  /** intervals: samples 0..n */
  n: number;
  ds: number;
  L: number;
  x: Float64Array;
  z: Float64Array;
  tx: Float32Array;
  tz: Float32Array;
  /** centreline road surface height */
  y: Float64Array;
  /** natural ground */
  g: Float32Array;
  /** R01: water surface under the sample (sea / lake / river), NaN when dry */
  wl: Float32Array;
  /** superelevation: surface height at lateral l (+ = right of +s) is y − bank·l */
  bank: Float32Array;
  kind: Uint8Array;
  spans: Span[];
  forkA: number;
  forkB: number;
  exitA: boolean;
  exitB: boolean;
  lanes: number;
  features: Features;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  /** corridor segments: [ax, az, bx, bz, ya, yb, halfWidth, kind] × nSegs */
  segs: Float64Array;
  nSegs: number;
  stats: { minRadius: number; maxGrade: number; samples: number; ms: number; windows: number };
  /** R01: road class (trunk / branch / link = highway, country, spur) and family */
  cls: EdgeClass;
  net: RoadNet;
  /** R01: m at each end covered by the crossing road (no pavement mesh: T-junctions and side roads) */
  trimA: number;
  trimB: number;
  /** R01: station ranges [s0, s1, …] where a bridge must not stand on piers (over a highway it crosses) */
  noPier: number[];
  /** R01 · biome road style id at the edge midpoint (W03 `BiomeDef.road`, R02 renders it); '' = default */
  style: string;
  /** R02 · style ids at the two junctions (every edge meeting there agrees): colours blend toward them over 200 m */
  styleA?: string;
  styleB?: string;
  /** R01: highway crossings of this (country) edge: station, kind (over / under) */
  crossings: { s: number; over: boolean }[];
  /** R01-b · Narrows: stations of the two cable-stayed pylons (the main span between them has no piers), else [] */
  pylons: number[];
  /** S08 runtime (main thread only, set by the `bridges` feature): 1 = the deck of quad row i is down (fallen / falling
   *  bridge piece): road queries (height, respawn, on-highway) skip it */
  down?: Uint8Array;
  /** FR-0006 runtime: 1 = pylon k (index in `pylons`) is down: the far ribbon leaves it out */
  downPylons?: Uint8Array;
}

// ───────────────────────────── cross-section helpers ─────────────────────────────
/** Lateral offset of the first lane from the centreline (highways: median + inner shoulder; country roads: 0). */
export function laneStart(cls?: EdgeClass): number {
  if (cls && isMinor(cls)) return 0;
  const C = cfg();
  return C.medianHalf + C.innerShoulder;
}
/** Lane width of a road class. */
export function laneWOf(cls?: EdgeClass): number {
  return cls && isMinor(cls) ? CONFIG.highway.country.laneW : cfg().laneW;
}
/** Outer shoulder of a road class. */
export function outerOf(cls?: EdgeClass): number {
  return cls && isMinor(cls) ? CONFIG.highway.country.shoulder : cfg().outerShoulder;
}
/** Lanes per direction at station s (tapers from the 2-lane city stubs at exits). */
export function lanesAt(r: EdgeRoute, s: number): number {
  let n = r.lanes;
  if (r.exitA) n = 2 + (n - 2) * smooth01((s - 60) / 220);
  if (r.exitB) n = Math.min(n, 2 + (r.lanes - 2) * smooth01((r.L - s - 60) / 220));
  return n;
}
export function halfPavedAt(r: EdgeRoute, s: number): number {
  return laneStart(r.cls) + lanesAt(r, s) * laneWOf(r.cls) + outerOf(r.cls);
}
/** R01-b: pylon height above the deck of a Narrows / Halcyon crossing (0 without pylons), m (S08-b: suspension
 *  towers are taller: 0.3 × the main span, ≥ 70 m). */
export function pylonHeightOf(r: EdgeRoute): number {
  if (r.pylons.length < 2) return 0;
  const N = CONFIG.highway.narrows;
  const span = r.pylons[1] - r.pylons[0];
  if (isSuspension(r)) return Math.max(70, span * 0.3);
  return Math.max(N.minPylon, span * N.pylonAboveDeck);
}

/**
 * S08-b: a crossing with pylons is a SUSPENSION bridge (portal towers, catenary main cables, hangers every 12 m) when
 * its main span is ≥ 500 m (the Halcyon's navigation span), else on a seeded coin per route key (the rest stay
 * cable-stayed). Pure: chunkBuild, the far ribbon and BridgeSystem agree.
 */
export function isSuspension(r: EdgeRoute): boolean {
  if (r.pylons.length < 2) return false;
  if (r.pylons[1] - r.pylons[0] >= 500) return true;
  let h = 0x811c9dc5;
  for (let i = 0; i < r.key.length; i++) h = Math.imul(h ^ r.key.charCodeAt(i), 0x01000193);
  return ((h >>> 7) & 1) === 0;
}
export function halfPavedMax(lanes: number, cls?: EdgeClass): number {
  return laneStart(cls) + lanes * laneWOf(cls) + outerOf(cls);
}
const smooth01 = (t: number) => {
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return c * c * (3 - 2 * c);
};

// ───────────────────────────── profile ─────────────────────────────
function boxSmooth(y: Float64Array, hw: number, ds: number, gA: number, gB: number): void {
  const n = y.length - 1;
  // padded copy with linear extrapolation at both ends
  const pad = new Float64Array(n + 1 + 2 * hw);
  for (let i = 0; i < pad.length; i++) {
    const k = i - hw;
    if (k < 0) pad[i] = y[0] + gA * k * ds;
    else if (k > n) pad[i] = y[n] - gB * (k - n) * ds;
    else pad[i] = y[k];
  }
  const pre = new Float64Array(pad.length + 1);
  for (let i = 0; i < pad.length; i++) pre[i + 1] = pre[i] + pad[i];
  const w = 2 * hw + 1;
  for (let k = 0; k <= n; k++) y[k] = (pre[k + w] - pre[k]) / w;
}

// ───────────────────────────── main generator ─────────────────────────────
export function* routeGen(key: string): Generator<void, EdgeRoute | null> {
  const seed = checkSeed();
  const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
  const calls0 = sampleStats.calls;
  const d = edgeDescAny(key);
  if (!d) return null;
  // T5-N09: a Switchback Pass is a forced polyline (the hairpin ladder): no plan, no profile, no structures
  if (d.ref.pass) return PASS_HOOK.route ? yield* PASS_HOOK.route(key, d) : null;
  const C = cfg();
  const CC = CONFIG.highway.country;
  const minor = isMinor(d.ref.cls);
  const rng = Rng.from(seed, hashString(key), 0x726f75);
  // R01: country roads keep off the highway formations around them and bridge over the ones they cross;
  // highways steer around the country junctions (one junction per generator step: main-thread time slicing)
  const hwNear: EdgeRoute[] = minor ? yield* highwaysAround(d) : [];
  const plan: PlanOut = yield* planGen(d, rng, minor ? makeAvoid(hwNear) : yield* countryAvoid(d));
  const { n, ds, L, x, z, tx, tz } = plan;
  // (a T-link starts ON its highway junction: that meeting is the T-junction itself, not a crossing)
  const tA = (d.endA.trim ?? 0) + 12, tB = L - (d.endB.trim ?? 0) - 12;
  const crossings = minor ? findCrossings(plan, hwNear).filter((c) => c.s > tA && c.s < tB) : [];
  // ── ground + water (R01: sea, lakes and rivers under the road) ──
  const g = new Float32Array(n + 1);
  const wl = new Float32Array(n + 1).fill(NaN);
  const wk = new Uint8Array(n + 1); // 0 dry, 1 sea / lake, 2 river
  const PS = 3;
  let last = -1;
  const sampleWater = (i: number) => {
    const w = waterLevelAt(x[i], z[i], g[i]);
    if (w === w) {
      wl[i] = w;
      wk[i] = WATER.kind === 2 ? 2 : 1;
    }
  };
  const fillBetween = (a: number, b: number) => {
    for (let k = a + 1; k < b; k++) {
      g[k] = g[a] + ((g[b] - g[a]) * (k - a)) / (b - a);
      // conservative: a sample next to a wet one is wet (bridges start on the bank)
      const wa = wl[a], wb = wl[b];
      if (wa === wa || wb === wb) {
        wl[k] = wa === wa && wb === wb ? Math.max(wa, wb) : wa === wa ? wa : wb;
        wk[k] = Math.max(wk[a], wk[b]);
      }
    }
  };
  for (let i = 0; i <= n; i += PS) {
    g[i] = H(x[i], z[i]);
    sampleWater(i);
    if (last >= 0) fillBetween(last, i);
    last = i;
    if (i % 90 === 0) yield;
  }
  if (last !== n) {
    g[n] = H(x[n], z[n]);
    sampleWater(n);
    fillBetween(last, n);
  }
  // ── profile ──
  const G = minor ? CC.designGrade : C.designGrade;
  const t = new Float64Array(n + 1);
  {
    const hw = Math.max(1, Math.round(42 / ds));
    const pre = new Float64Array(n + 2);
    for (let i = 0; i <= n; i++) pre[i + 1] = pre[i] + g[i];
    for (let i = 0; i <= n; i++) {
      const a = Math.max(0, i - hw), b = Math.min(n, i + hw);
      t[i] = (pre[b + 1] - pre[a]) / (b - a + 1);
      if (d.ref.coastal) t[i] = Math.max(t[i], C.coastMinY * 0.75);
      if (g[i] < 0.3) t[i] = Math.max(t[i], 10);
      if (wl[i] === wl[i]) t[i] = Math.max(t[i], wl[i] + 6);
      t[i] = Math.max(t[i], 2.5);
    }
  }
  const below = new Float64Array(t), above = new Float64Array(t);
  const gs = G * ds;
  for (let i = 1; i <= n; i++) {
    below[i] = Math.min(below[i], below[i - 1] + gs);
    above[i] = Math.max(above[i], above[i - 1] - gs);
  }
  for (let i = n - 1; i >= 0; i--) {
    below[i] = Math.min(below[i], below[i + 1] + gs);
    above[i] = Math.max(above[i], above[i + 1] - gs);
  }
  const y = new Float64Array(n + 1);
  const wBelow = minor ? 0.3 : 0.4; // ride a little high: viaducts over tunnels (country roads: no tunnels at all)
  for (let i = 0; i <= n; i++) y[i] = wBelow * below[i] + (1 - wBelow) * above[i];
  // deck targets over water: seaDeck over sea / lakes, riverDeck over rivers; wide open water (straits, sea
  // channels) climbs to the "sky-high" skyDeck in the middle (ships pass underneath), never steeper than the grade
  const deck = new Float64Array(n + 1).fill(-1e9);
  {
    const seaDeck = C.seaDeck ?? 8.5, riverDeck = C.riverDeck ?? 7, sky = C.skyDeck ?? seaDeck, minSpan = C.skyDeckMinSpan ?? 1e9;
    let a = -1;
    for (let i = 0; i <= n + 1; i++) {
      const on = i <= n && wk[i] === 1;
      if (on && a < 0) a = i;
      if (!on && a >= 0) {
        const b = i - 1;
        const span = (b - a) * ds;
        for (let k = a; k <= b; k++) {
          let dk = seaDeck;
          if (span >= minSpan && !d.ref.sea && !d.ref.causeway) dk = Math.min(sky, seaDeck + 0.9 * G * Math.min(k - a, b - k) * ds);
          deck[k] = wl[k] + dk;
        }
        a = -1;
      }
    }
    for (let i = 0; i <= n; i++) if (wk[i] === 2) deck[i] = Math.max(deck[i], wl[i] + riverDeck);
  }
  // ASK-T3 (O02) · island causeway: a LOW trestle skimming the water (`deck` m) with a humpback navigation arch over
  // the middle of its longest water run (flat top `hump` m ± humpHalf, ramps at 0.9 × the grade)
  const cwy = d.ref.causeway ? CONFIG.highway.causeway : null;
  if (cwy) {
    let ba = -1, bb = -1, a = -1;
    for (let i = 0; i <= n + 1; i++) {
      const on = i <= n && wk[i] === 1;
      if (on && a < 0) a = i;
      if (!on && a >= 0) {
        if (i - 1 - a > bb - ba) {
          ba = a;
          bb = i - 1;
        }
        a = -1;
      }
    }
    for (let i = 0; i <= n; i++) if (wk[i] === 1) deck[i] = wl[i] + cwy.deck;
    const rise = cwy.hump - cwy.deck;
    if (ba >= 0 && (bb - ba) * ds > 2 * (rise / (0.9 * G) + cwy.humpHalf) + 60) {
      const sMid = ((ba + bb) / 2) * ds;
      for (let i = ba; i <= bb; i++) deck[i] = Math.max(deck[i], wl[i] + cwy.hump - 0.9 * G * Math.max(0, Math.abs(i * ds - sMid) - cwy.humpHalf));
    }
  }
  // R01-b · the Narrows: a sky-high tent over the whole edge — flat at skyDeck over the channel (± half), down at
  // 0.9 × the grade both ways (the ramps become viaducts); the main span between the two pylons stands on no piers
  const pylons: number[] = [];
  const skyNoPier: number[] = [];
  if (d.ref.sky) {
    const sk = d.ref.sky;
    let im = 0, bd = Infinity;
    for (let i = 0; i <= n; i++) {
      const dd = (x[i] - sk.x) * (x[i] - sk.x) + (z[i] - sk.z) * (z[i] - sk.z);
      if (dd < bd) {
        bd = dd;
        im = i;
      }
    }
    let wTop = -Infinity;
    for (let i = 0; i <= n; i++) if (wk[i] === 1 && wl[i] > wTop) wTop = wl[i];
    if (wTop === -Infinity) wTop = CONFIG.world.waterLevel;
    const top = wTop + (C.skyDeck ?? 55);
    const sMid = im * ds;
    for (let i = 0; i <= n; i++) {
      const v = top - 0.9 * G * Math.max(0, Math.abs(i * ds - sMid) - sk.half);
      if (v > deck[i]) deck[i] = v;
    }
    const p0 = sMid - sk.main, p1 = sMid + sk.main;
    if (p0 > 60 && p1 < L - 60) {
      pylons.push(p0, p1);
      skyNoPier.push(p0 - 8, p1 + 8);
    }
  } else if (d.ref.mega && L > 4000) {
    // the mega-bridge's navigation span: a cable-stayed 600 m main span in the middle of the sea (the deck is at
    // skyDeck there already)
    const sMid = L / 2, main = 300;
    pylons.push(sMid - main, sMid + main);
    skyNoPier.push(sMid - main - 8, sMid + main + 8);
  }
  // overpasses: a country road crossing a highway climbs over it on a bridge (or ducks under a highway viaduct)
  const forceBridge = new Uint8Array(n + 1);
  const noPier: number[] = skyNoPier;
  const crossOut: { s: number; over: boolean }[] = [];
  for (const c of crossings) {
    if (c.kind === K_TUNNEL) continue;
    const ic = Math.max(0, Math.min(n, Math.round(c.s / ds)));
    if (c.kind === K_BRIDGE && c.yh - 2.6 - y[ic] >= 5.6) {
      crossOut.push({ s: c.s, over: false });
      continue;
    }
    const sin = Math.max(0.25, c.sin);
    const half = Math.min(240, (c.hw + 16) / sin);
    const i0 = Math.max(0, Math.floor((c.s - half) / ds)), i1 = Math.min(n, Math.ceil((c.s + half) / ds));
    const target = c.yh + CC.overpass;
    for (let i = i0; i <= i1; i++) {
      if (target > deck[i]) deck[i] = target;
      forceBridge[i] = 1;
    }
    noPier.push(c.s - (c.hw + 6) / sin, c.s + (c.hw + 6) / sin);
    crossOut.push({ s: c.s, over: true });
  }
  const waterLift = () => {
    const w = new Float64Array(n + 1).fill(-1e9);
    for (let i = 0; i <= n; i++) if (g[i] < 0.3) w[i] = cwy ? cwy.deck : 8.5; // (causeways skim the water)
    for (let i = 0; i <= n; i++) if (deck[i] > w[i]) w[i] = deck[i];
    for (let i = 1; i <= n; i++) w[i] = Math.max(w[i], w[i - 1] - gs);
    for (let i = n - 1; i >= 0; i--) w[i] = Math.max(w[i], w[i + 1] - gs);
    for (let i = 0; i <= n; i++) if (w[i] > y[i]) y[i] = w[i];
  };
  waterLift();
  const HW_S = Math.max(2, Math.round((minor ? 40 : 90) / ds));
  const reach = 2 * HW_S * ds + ds;
  const gA = d.endA.grade, gB = d.endB.grade;
  const clampEnds = (extra: number) => {
    const LeA = d.endA.lin + extra, LeB = d.endB.lin + extra;
    for (let i = 0; i <= n; i++) {
      const s = i * ds;
      const ca = d.ya + gA * Math.min(s, LeA), ea = G * Math.max(0, s - LeA);
      let v = Math.min(ca + ea, Math.max(ca - ea, y[i]));
      const r = L - s;
      const cb = d.yb + gB * Math.min(r, LeB), eb = G * Math.max(0, r - LeB);
      v = Math.min(cb + eb, Math.max(cb - eb, v));
      y[i] = v;
    }
  };
  clampEnds(reach);
  boxSmooth(y, HW_S, ds, gA, gB);
  boxSmooth(y, HW_S, ds, gA, gB);
  waterLift();
  clampEnds(0);
  // T5-N07: a Sea Tube dives UNDER the water instead (ramps, immersed segments 20–45 m down)
  if (d.ref.tube) tubeProfile(n, ds, g, wl, wk, d.ya, d.yb, gA, gB, d.endA.lin, d.endB.lin, y);
  yield;
  let maxGrade = 0;
  for (let i = 0; i < n; i++) maxGrade = Math.max(maxGrade, Math.abs(y[i + 1] - y[i]) / ds);
  // ── structures ──
  const kind = new Uint8Array(n + 1);
  const bridgeDrop = minor ? 14 : C.bridgeDrop;
  const gallerySide = new Int8Array(n + 1);
  if (d.ref.tube) tubeKinds(n, g, wl, wk, y, kind, bridgeDrop); // T5-N07: one covered tube portal to portal
  else for (let i = 0; i <= n; i++) {
    const dd = y[i] - g[i];
    if (forceBridge[i] || dd > bridgeDrop || (g[i] < 0.3 && dd > 2) || (wl[i] === wl[i] && y[i] > wl[i] + 1.5)) kind[i] = K_BRIDGE;
    else if (!minor && dd < -C.tunnelRise) kind[i] = K_TUNNEL;
  }
  const runs = (k: number): [number, number][] => {
    const out: [number, number][] = [];
    let s0 = -1;
    for (let i = 0; i <= n + 1; i++) {
      const on = i <= n && kind[i] === k;
      if (on && s0 < 0) s0 = i;
      if (!on && s0 >= 0) {
        out.push([s0, i - 1]);
        s0 = -1;
      }
    }
    return out;
  };
  const fill = (i0: number, i1: number, k: number) => {
    for (let i = Math.max(0, i0); i <= Math.min(n, i1); i++) kind[i] = k;
  };
  const tidy = (k: number, minLen: number, maxGap: number) => {
    let rs = runs(k);
    for (let r = 1; r < rs.length; r++) if ((rs[r][0] - rs[r - 1][1]) * ds < maxGap) fill(rs[r - 1][1], rs[r][0], k);
    rs = runs(k);
    for (const [a, b] of rs) if ((b - a + 1) * ds < minLen) fill(a, b, K_ROAD);
  };
  if (!d.ref.tube) {
    tidy(K_BRIDGE, 42, 70);
    tidy(K_TUNNEL, 130, 160);
    // no tunnels in fork / exit zones; extend bridges by one sample (abutments)
    const noTunA = Math.ceil((d.endA.fork + (d.endA.exit ? 250 : 120)) / ds);
    const noTunB = Math.ceil((d.endB.fork + (d.endB.exit ? 250 : 120)) / ds);
    for (let i = 0; i <= n; i++) if (kind[i] === K_TUNNEL && (i < noTunA || i > n - noTunB)) kind[i] = K_ROAD;
    tidy(K_TUNNEL, 130, 0);
    for (let i = 0; i <= n; i++) if (forceBridge[i]) kind[i] = K_BRIDGE;
    for (const [a, b] of runs(K_BRIDGE)) {
      if (a > 0 && kind[a - 1] === K_ROAD) kind[a - 1] = K_BRIDGE;
      if (b < n && kind[b + 1] === K_ROAD) kind[b + 1] = K_BRIDGE;
    }
    // galleries on steep side slopes
    if (!minor) {
      const off = halfPavedMax(d.lanes) + 30;
      let i0 = -1, side0 = 0;
      const cand: [number, number, number][] = [];
      for (let i = 0; i <= n; i += 6) {
        let side = 0;
        if (kind[i] === K_ROAD) {
          const rx = -tz[i], rz = tx[i];
          const gr = H(x[i] + rx * off, z[i] + rz * off), gl = H(x[i] - rx * off, z[i] - rz * off);
          const up = Math.max(gr, gl), down = Math.min(gr, gl);
          if (up - y[i] > 9 && (up - down) / (2 * off) > 0.45 && down < y[i] + 4) side = gr > gl ? -1 : 1; // open toward the downhill side
        }
        if (side !== 0 && i0 < 0) {
          i0 = i;
          side0 = side;
        } else if ((side === 0 || side !== side0) && i0 >= 0) {
          cand.push([i0, i - 1, side0]);
          i0 = side !== 0 ? i : -1;
          side0 = side;
        }
        if (i % 120 === 0) yield;
      }
      if (i0 >= 0) cand.push([i0, n, side0]);
      for (const [a, b, side] of cand) {
        if (minor || (b - a) * ds < 120 || !rng.chance(C.galleryChance)) continue;
        const a2 = a + 2, b2 = Math.min(b - 2, a2 + Math.round(420 / ds));
        if (a2 < noTunA || b2 > n - noTunB) continue;
        for (let i = a2; i <= b2; i++) if (kind[i] === K_ROAD) {
          kind[i] = K_GALLERY;
          gallerySide[i] = side;
        }
      }
    }
  }
  const spans: Span[] = [];
  {
    let s0 = 0;
    for (let i = 1; i <= n + 1; i++) {
      if (i > n || kind[i] !== kind[s0] || (kind[i] === K_GALLERY && gallerySide[i] !== gallerySide[s0])) {
        spans.push({ s0: s0 * ds, s1: (i - 1) * ds, kind: kind[s0], side: gallerySide[s0] });
        s0 = i;
      }
    }
  }
  // ── superelevation ──
  const bank = new Float32Array(n + 1);
  {
    const K = C.bankMax * (minor ? CC.designRadius : C.designRadius);
    for (let i = 1; i < n; i++) {
      const cr = tx[i - 1] * tz[i + 1] - tz[i - 1] * tx[i + 1];
      const kap = cr / (2 * ds);
      bank[i] = Math.max(-C.bankMax, Math.min(C.bankMax, kap * K));
    }
    const zA = (d.endA.fork > 0 ? d.endA.fork : d.endA.exit ? d.endA.lin : 0), zB = (d.endB.fork > 0 ? d.endB.fork : d.endB.exit ? d.endB.lin : 0);
    for (let i = 0; i <= n; i++) {
      const s = i * ds;
      const f = Math.min(smooth01((s - zA) / 120), smooth01((L - s - zB) / 120));
      bank[i] *= f;
    }
    const hw = 8;
    const src = Float64Array.from(bank);
    boxSmooth(src, hw, ds, 0, 0);
    for (let i = 0; i <= n; i++) {
      const s = i * ds;
      bank[i] = s < zA || L - s < zB ? 0 : src[i];
    }
  }
  const route: EdgeRoute = {
    key, desc: d, n, ds, L, x, z, tx, tz, y, g, wl, bank, kind, spans,
    forkA: d.endA.fork, forkB: d.endB.fork, exitA: d.endA.exit, exitB: d.endB.exit, lanes: d.lanes,
    features: { rest: [], kickers: [], megas: [], gantries: [], laybys: [], lightsA: false, lightsB: false },
    minX: 0, minZ: 0, maxX: 0, maxZ: 0, segs: new Float64Array(0), nSegs: 0,
    stats: { minRadius: plan.minRadius, maxGrade, samples: 0, ms: 0, windows: plan.windows },
    cls: d.ref.cls, net: netOf(d.ref.cls), trimA: d.endA.trim ?? 0, trimB: d.endB.trim ?? 0, noPier, style: roadStyleAt(x[n >> 1], z[n >> 1]), crossings: crossOut,
    styleA: roadStyleAt(x[0], z[0]), styleB: roadStyleAt(x[n], z[n]),
    pylons,
  };
  yield;
  // ── features ──
  route.features = yield* placeFeaturesGen(route, rng);
  // ── corridor segments + bbox ──
  buildSegments(route);
  route.stats.samples = sampleStats.calls - calls0;
  route.stats.ms = (typeof performance !== 'undefined' ? performance.now() : 0) - t0;
  return route;
}

export function buildSegments(r: EdgeRoute): void {
  const segs: number[] = [];
  const hwPave = halfPavedMax(r.lanes, r.cls);
  const hwMain = hwPave + 2.2;
  const STEP = 3;
  // reported height = the LOWEST point of the (banked) formation so terrain never pokes above the low edge
  const yLow = (k: number) => r.y[k] - Math.abs(r.bank[k]) * hwPave - 0.02;
  // T5-N07: the immersed part of a Sea Tube lies in a TRENCH (carved like a road cut, wider than the twin bores);
  // the covered part under dry land keeps the tunnel rule (natural ground with cover over it)
  const tube = !!r.desc.ref.tube;
  const ek = (k: number) => (tube && r.kind[k] === K_TUNNEL && r.wl[k] === r.wl[k] && r.g[k] < r.wl[k] ? 9 : r.kind[k]);
  for (let i = 0; i < r.n; ) {
    let j = Math.min(r.n, i + STEP);
    const ki = ek(i);
    // segments never straddle a structure boundary (portal cuts / bridge abutments stay exact)
    for (let k = i + 1; k <= j; k++) {
      if (ek(k) !== ki) {
        j = k;
        break;
      }
    }
    if (ki === 9) segs.push(r.x[i], r.z[i], r.x[j], r.z[j], r.y[i] - 1.2, r.y[j] - 1.2, hwMain + 5, K_ROAD);
    else segs.push(r.x[i], r.z[i], r.x[j], r.z[j], yLow(i), yLow(j), hwMain, r.kind[i]);
    i = j;
  }
  const lateral = (s: number, l: number, out: number[]) => {
    const f = s / r.ds;
    const i = Math.max(0, Math.min(r.n - 1, Math.floor(f)));
    const u = f - i;
    const px = r.x[i] + (r.x[i + 1] - r.x[i]) * u, pz = r.z[i] + (r.z[i + 1] - r.z[i]) * u;
    const ttx = r.tx[i] + (r.tx[i + 1] - r.tx[i]) * u, ttz = r.tz[i] + (r.tz[i + 1] - r.tz[i]) * u;
    const tl = len2(ttx, ttz) || 1;
    out[0] = px + (-ttz / tl) * l;
    out[1] = pz + (ttx / tl) * l;
    out[2] = r.y[i] + (r.y[i + 1] - r.y[i]) * u - (r.bank[i] + (r.bank[i + 1] - r.bank[i]) * u) * l;
  };
  const a3 = [0, 0, 0], b3 = [0, 0, 0];
  const strip = (s0: number, s1: number, l: number, hw: number, kind: number, dy: number) => {
    const steps = Math.max(1, Math.ceil((s1 - s0) / 18));
    for (let k = 0; k < steps; k++) {
      lateral(s0 + ((s1 - s0) * k) / steps, l, a3);
      lateral(s0 + ((s1 - s0) * (k + 1)) / steps, l, b3);
      segs.push(a3[0], a3[1], b3[0], b3[1], a3[2] + dy, b3[2] + dy, hw, kind);
    }
  };
  for (const rs of r.features.rest) {
    const lc = rs.side * (rs.lOff + rs.w / 2);
    strip(rs.s0 - 30, rs.s1 + 30, lc, rs.w / 2 + 5, K_ROAD, 0);
  }
  for (const lb of r.features.laybys) strip(lb.s0, lb.s1, lb.side * (hwPave + lb.w / 2), lb.w / 2 + 2, K_ROAD, 0);
  // R05: a stunt park's pad = 4 flat strips parallel to the road at the pad height (src/features/stunts builds on it)
  for (const pk of r.features.parks ?? []) {
    const U = PARK.halfU - 6;
    for (const v of [16, 48, 80, 104]) {
      const cx = pk.ox - v * pk.uz, cz = pk.oz + v * pk.ux;
      segs.push(cx - U * pk.ux, cz - U * pk.uz, cx + U * pk.ux, cz + U * pk.uz, pk.y - 0.02, pk.y - 0.02, 17, K_ROAD);
    }
  }
  // R01-c: the viewpoint turning circle behind a site spur's gate end gets a flat formation (no trees on it)
  if (r.desc.ref.vista && r.n > 0) {
    const cx = r.x[0] - r.tx[0] * VISTA_OFF, cz = r.z[0] - r.tz[0] * VISTA_OFF, yv = r.y[0] - 0.05;
    segs.push(cx - r.tx[0], cz - r.tz[0], cx + r.tx[0], cz + r.tz[0], yv, yv, VISTA_R + 2.5, K_ROAD);
  }
  for (const m of r.features.megas) {
    const lo = Math.min(m.sA, m.sEnd), hi = Math.max(m.sA, m.sEnd);
    const gLo = Math.min(m.sLip, m.sLand0), gHi = Math.max(m.sLip, m.sLand0);
    strip(lo, gLo, m.laneL, m.laneW / 2 + 3, K_ROAD, 0);
    strip(gLo, gHi, m.laneL, m.laneW / 2 + 3, m.canyon ? K_BRIDGE : K_ROAD, m.canyon ? 0 : -m.pitDepth);
    strip(gHi, hi, m.laneL, m.laneW / 2 + 3, K_ROAD, 0);
  }
  r.segs = Float64Array.from(segs);
  r.nSegs = segs.length / 8;
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let k = 0; k < r.nSegs; k++) {
    const o = k * 8, hw = r.segs[o + 6];
    minX = Math.min(minX, r.segs[o] - hw, r.segs[o + 2] - hw);
    maxX = Math.max(maxX, r.segs[o] + hw, r.segs[o + 2] + hw);
    minZ = Math.min(minZ, r.segs[o + 1] - hw, r.segs[o + 3] - hw);
    maxZ = Math.max(maxZ, r.segs[o + 1] + hw, r.segs[o + 3] + hw);
  }
  r.minX = minX;
  r.minZ = minZ;
  r.maxX = maxX;
  r.maxZ = maxZ;
}

// ───────────────────────────── cache ─────────────────────────────
const routeCache = new Map<string, EdgeRoute | null>();
onSeedChange(() => routeCache.clear());
export const ROUTE_CACHE_LIMIT = { value: 220 };

export function peekRoute(key: string): EdgeRoute | null | undefined {
  checkSeed();
  return routeCache.get(key);
}

export function storeRoute(key: string, r: EdgeRoute | null): void {
  routeCache.set(key, r);
  if (routeCache.size > ROUTE_CACHE_LIMIT.value) {
    for (const k of routeCache.keys()) {
      routeCache.delete(k);
      if (routeCache.size <= ROUTE_CACHE_LIMIT.value * 0.85) break;
    }
  }
}

/** Synchronous route (workers / tests). */
export function getRoute(key: string): EdgeRoute | null {
  const c = peekRoute(key);
  if (c !== undefined) {
    // refresh LRU position
    routeCache.delete(key);
    routeCache.set(key, c);
    return c;
  }
  const it = routeGen(key);
  let r = it.next();
  while (!r.done) r = it.next();
  storeRoute(key, r.value);
  return r.value;
}

// ───────────────────────────── ASK-T1 (Z09-d): route hulls ─────────────────────────────
/** m around the hull's centreline bound: formation half widths, rest stops / lay-bys, stunt-park pads, mega lanes. */
const HULL_MARGIN = 320;
const hullCache = new Map<string, Float64Array | null>();
onSeedChange(() => hullCache.clear());
const HULL_TMP = new Float64Array(4);

/**
 * A CONSERVATIVE ABSOLUTE bbox [minX, minZ, maxX, maxZ] of an edge's route (segments, features) without routing it
 * (no terrain samples: plan.ts planHull), memoized; null when the edge does not exist or its hull fails (callers
 * route it then). A cached route's real bbox is tighter: `routeMayMeet` uses it first.
 */
export function routeHull(key: string): Float64Array | null {
  checkSeed();
  const c = hullCache.get(key);
  if (c !== undefined) return c;
  let h: Float64Array | null = null;
  try {
    const d = edgeDescAny(key);
    const pb = d?.ref.pass; // T5-N09: a pass's bbox comes with its edge (the ladder is nowhere near the a → b chord)
    if (pb) h = Float64Array.of(pb.minX - 60, pb.minZ - 60, pb.maxX + 60, pb.maxZ + 60);
    else if (d) h = Float64Array.from(planHull(d, HULL_MARGIN, HULL_TMP));
  } catch {
    h = null;
  }
  hullCache.set(key, h);
  if (hullCache.size > 6000) {
    let n = 1500;
    for (const k of hullCache.keys()) {
      hullCache.delete(k);
      if (--n <= 0) break;
    }
  }
  return h;
}

/** False only when the edge's route surely misses the ABSOLUTE rectangle (cached route bbox, else its hull): such an
 * edge needs no routing for a rect query. Never wrong the other way (true when unsure). */
export function routeMayMeet(key: string, minX: number, minZ: number, maxX: number, maxZ: number): boolean {
  const r = peekRoute(key);
  if (r !== undefined) return !!r && !(r.maxX < minX || r.minX > maxX || r.maxZ < minZ || r.minZ > maxZ);
  const h = routeHull(key);
  return !h || !(h[2] < minX || h[0] > maxX || h[3] < minZ || h[1] > maxZ);
}

// ───────────────────────────── R01: country roads vs highways ─────────────────────────────
/** Highway routes whose bounding box may meet a country edge (routed inline, time-sliced, when not cached yet). */
function* highwaysAround(d: EdgeDesc): Generator<void, EdgeRoute[]> {
  const pad = len2(d.b.x - d.a.x, d.b.z - d.a.z) * 0.3 + 500;
  let minX = Math.min(d.a.x, d.b.x) - pad, maxX = Math.max(d.a.x, d.b.x) + pad;
  let minZ = Math.min(d.a.z, d.b.z) - pad, maxZ = Math.max(d.a.z, d.b.z) + pad;
  // ASK-T1 (Z09-d): only highways that can reach this edge's own plan hull matter (the avoid cost is sampled at its
  // DP stations, crossings lie on its polyline; + 100 m > the widest highway formation + avoid band) → fewer
  // neighbouring highways routed on a region's first touch
  try {
    const h = planHull(d, 100, HULL_TMP);
    minX = Math.max(minX, h[0]);
    minZ = Math.max(minZ, h[1]);
    maxX = Math.min(maxX, h[2]);
    maxZ = Math.min(maxZ, h[3]);
  } catch {
    /* keep the chord box */
  }
  const out: EdgeRoute[] = [];
  for (const e of edgesNearRect(minX, minZ, maxX, maxZ, 0)) {
    let r = peekRoute(e.key);
    if (r === undefined) {
      if (!routeMayMeet(e.key, minX, minZ, maxX, maxZ)) continue; // ASK-T1 (Z09-d): its hull misses: never routed

      r = yield* routeGen(e.key);
      storeRoute(e.key, r);
    }
    if (r && !(r.maxX < minX || r.minX > maxX || r.maxZ < minZ || r.minZ > maxZ)) out.push(r);
  }
  return out;
}

const AV_CELL = 64;
const avKey = (cx: number, cz: number) => (cx + 1e5) * 2e5 + (cz + 1e5);

/** DP cost: stay off highway formations (a crossing costs a few stations, running along one costs a lot). */
function makeAvoid(list: EdgeRoute[]): ((x: number, z: number) => number) | undefined {
  if (!list.length) return undefined;
  const grid = new Map<number, number[]>();
  for (const r of list) {
    const hw = halfPavedMax(r.lanes, r.cls) + 30;
    for (let i = 0; i <= r.n; i += 3) {
      if (r.kind[i] === K_TUNNEL) continue;
      const k = avKey(Math.floor(r.x[i] / AV_CELL), Math.floor(r.z[i] / AV_CELL));
      let a = grid.get(k);
      if (!a) grid.set(k, (a = []));
      a.push(r.x[i], r.z[i], hw);
    }
  }
  return (x: number, z: number) => {
    const cx = Math.floor(x / AV_CELL), cz = Math.floor(z / AV_CELL);
    for (let a = -1; a <= 1; a++)
      for (let b = -1; b <= 1; b++) {
        const l = grid.get(avKey(cx + a, cz + b));
        if (!l) continue;
        for (let k = 0; k < l.length; k += 3) if (len2(l[k] - x, l[k + 1] - z) < l[k + 2]) return 60;
      }
    return 0;
  };
}

interface Crossing {
  /** station on the country edge */
  s: number;
  /** highway surface height there (+ banking margin), half width, |sin| of the crossing angle, highway structure kind */
  yh: number;
  hw: number;
  sin: number;
  kind: number;
}

/** Where a planned country edge crosses highway routes (polyline intersections; chunked bounding boxes). */
function findCrossings(p: PlanOut, list: EdgeRoute[]): Crossing[] {
  const out: Crossing[] = [];
  if (!list.length) return out;
  const CH = 16;
  const nCh = Math.ceil(p.n / CH);
  const bb = new Float64Array(nCh * 4);
  let pMinX = Infinity, pMinZ = Infinity, pMaxX = -Infinity, pMaxZ = -Infinity;
  for (let c = 0; c < nCh; c++) {
    let a = Infinity, b = Infinity, e = -Infinity, f = -Infinity;
    for (let i = c * CH; i <= Math.min(p.n, (c + 1) * CH); i++) {
      a = Math.min(a, p.x[i]);
      e = Math.max(e, p.x[i]);
      b = Math.min(b, p.z[i]);
      f = Math.max(f, p.z[i]);
    }
    bb[4 * c] = a;
    bb[4 * c + 1] = b;
    bb[4 * c + 2] = e;
    bb[4 * c + 3] = f;
    pMinX = Math.min(pMinX, a);
    pMinZ = Math.min(pMinZ, b);
    pMaxX = Math.max(pMaxX, e);
    pMaxZ = Math.max(pMaxZ, f);
  }
  for (const r of list) {
    if (r.maxX < pMinX || r.minX > pMaxX || r.maxZ < pMinZ || r.minZ > pMaxZ) continue;
    for (let k = 0; k < r.n; k++) {
      const hx0 = r.x[k], hz0 = r.z[k], hx1 = r.x[k + 1], hz1 = r.z[k + 1];
      const lx = Math.min(hx0, hx1), ux = Math.max(hx0, hx1), lz = Math.min(hz0, hz1), uz = Math.max(hz0, hz1);
      if (ux < pMinX || lx > pMaxX || uz < pMinZ || lz > pMaxZ) continue;
      for (let c = 0; c < nCh; c++) {
        if (ux < bb[4 * c] || lx > bb[4 * c + 2] || uz < bb[4 * c + 1] || lz > bb[4 * c + 3]) continue;
        for (let i = c * CH; i < Math.min(p.n, (c + 1) * CH); i++) {
          const ax = p.x[i], az = p.z[i], bx = p.x[i + 1], bz = p.z[i + 1];
          const dax = bx - ax, daz = bz - az, dhx = hx1 - hx0, dhz = hz1 - hz0;
          const den = dax * dhz - daz * dhx;
          if (Math.abs(den) < 1e-9) continue;
          const t = ((hx0 - ax) * dhz - (hz0 - az) * dhx) / den;
          const u = ((hx0 - ax) * daz - (hz0 - az) * dax) / den;
          if (t < 0 || t >= 1 || u < 0 || u >= 1) continue;
          const la = len2(dax, daz) || 1, lh = len2(dhx, dhz) || 1;
          const sin = Math.abs(den) / (la * lh);
          const sh = (k + u) * r.ds;
          const yh = r.y[k] + (r.y[k + 1] - r.y[k]) * u;
          const hw = halfPavedAt(r, sh) + 2.5;
          const bank = Math.abs(r.bank[k]) * hw;
          out.push({ s: (i + t) * p.ds, yh: yh + bank, hw, sin, kind: r.kind[u < 0.5 ? k : k + 1] });
        }
      }
    }
  }
  out.sort((a, b) => a.s - b.s);
  return out;
}

/** Highway DP cost: keep ≥ ~110 m off the country junctions near the edge (their side roads need the room). */
function* countryAvoid(d: EdgeDesc): Generator<void, ((x: number, z: number) => number) | undefined> {
  if (CONFIG.highway.country.routeRadius <= 0) return undefined;
  const pad = len2(d.b.x - d.a.x, d.b.z - d.a.z) * 0.3 + 400;
  const keys = countryCellKeys(Math.min(d.a.x, d.b.x) - pad, Math.min(d.a.z, d.b.z) - pad, Math.max(d.a.x, d.b.x) + pad, Math.max(d.a.z, d.b.z) + pad);
  const pts: number[] = [];
  for (const k of keys) {
    const n = getCNode(k);
    if (n) pts.push(n.x, n.z);
    yield;
  }
  if (!pts.length) return undefined;
  const R = 110;
  return (x: number, z: number) => {
    for (let k = 0; k < pts.length; k += 2) {
      const dx = pts[k] - x, dz = pts[k + 1] - z;
      if (dx * dx + dz * dz < R * R) return 200;
    }
    return 0;
  };
}
