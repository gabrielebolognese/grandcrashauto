import { CONFIG } from '../../config';
import { baseHeight } from '../gen/height';
import { rootAzimuth, trunkRadius } from './lattice';
import { titanMemoGen, type TitanLayout, type TitanSite } from './gen';

/**
 * B16 · The spiral road's PATH (PURE, worker-safe: no three.js, no physics). A 12 m helix ramp around a city titan's
 * trunk from the forest floor to its lowest ring deck at a 12 % grade: a radial ramp up the gap between roots 0 and 1
 * (from where its 12 % line meets the ground), a turn onto the helix just outside the buttress flare, the helix
 * flaring out over its last 1.4 turns to clear the deck's rim, then level onto the deck. Titan frame: relative to the
 * titan's base (ABSOLUTE axis x/z, base height = `baseHeight` at the axis), world axes.
 *
 * B16-b: shared by the live road (src/features/biome-titans/spiralRoad.ts: meshes + colliders), the places list and
 * the R01 spur source (spurs.ts here: the road network's spur ends at the ramp's foot). `roadPathJob` is SLICED (yields
 * every `every` terrain probes: a cold path costs ~150 probes, 1–4 ms); `titanRoad` memoizes per titan (seed-keyed).
 */

export const ROAD = { width: 12, grade: 0.12, bankRad: (4 * Math.PI) / 180, step: 6, chunk: 50, rail: 1.1 };

export interface RoadPath {
  n: number;
  /** Centre (titan frame). */
  px: Float32Array;
  py: Float32Array;
  pz: Float32Array;
  /** Horizontal lateral unit (outward / right of travel). */
  lx: Float32Array;
  lz: Float32Array;
  /** Trunk envelope radius at each point (brackets), 0 on the ramp. */
  tr: Float32Array;
  /** Index where the helix starts (after the ramp) and where the deck bridge starts. */
  helix0: number;
  bridge0: number;
  /** Deck reached (index into layout.decks). */
  deck: number;
}

/** The trunk + buttress flare envelope (m) at height y. */
export function trunkEnvelope(site: TitanSite, y: number): number {
  return trunkRadius(site.R0, site.H, y) * (1 + 0.42 * Math.exp(-Math.max(0, y) / (0.035 * site.H))) * 1.08 + 2;
}

/** The titan's base height (m): the natural ground at its axis (same probe as the live module's records). */
export function titanBaseY(site: TitanSite, seed = CONFIG.game.seed): number {
  try {
    return baseHeight(site.ax, site.az, seed);
  } catch {
    return 200;
  }
}

/**
 * Build the road path of a city titan (null when it has no ring deck) as a sliced job: yields after every `every`
 * terrain probes (~150 probes in all).
 */
export function* roadPathJob(site: TitanSite, L: TitanLayout, baseY: number, every = 24): Generator<void, RoadPath | null, void> {
  let di = -1;
  for (let k = 0; k < L.decks.length; k++) if (L.decks[k].kind === 'ring' && (di < 0 || L.decks[k].y < L.decks[di].y)) di = k;
  if (di < 0) return null;
  const deck = L.decks[di];
  const seed = CONFIG.game.seed;
  const W2 = ROAD.width / 2;
  let probes = 0;
  const ground = (x: number, z: number) => {
    probes++;
    try {
      return baseHeight(site.ax + x, site.az + z, seed) - baseY;
    } catch {
      return 0;
    }
  };
  // the helix starts above whatever ground rings the trunk (root ridges, the mound)
  const rho0 = trunkEnvelope(site, 0) + W2 + 2;
  let y0 = 0;
  for (let k = 0; k < 48; k++) {
    const a = (k / 48) * Math.PI * 2;
    y0 = Math.max(y0, ground(Math.sin(a) * rho0, Math.cos(a) * rho0));
    if (probes >= every) {
      probes = 0;
      yield;
    }
  }
  y0 += 6;
  const rhoAt = (y: number) => trunkEnvelope(site, y) + W2 + 2;
  // foot azimuth: the middle of the gap between roots 0 and 1
  const n = L.roots.length || 6;
  const phi0 = (rootAzimuth(site, 0, n) + rootAzimuth(site, 1, n)) / 2;
  const pts: number[] = []; // x, y, z, trunk envelope
  // 1. the ramp up the root gap: radial, from where its 12 % line meets the ground, ending in a turn onto the helix
  const sx = Math.sin(phi0), sz = Math.cos(phi0);
  const turnR = 40;
  const ramp: number[] = [];
  for (let d = rhoAt(y0) + turnR; d < rhoAt(y0) + turnR + 2500; d += ROAD.step) {
    const yl = y0 - ROAD.grade * (d - rhoAt(y0) - turnR) - turnR * 0.6 * ROAD.grade;
    const g = ground(sx * d, sz * d) + 0.6;
    ramp.push(sx * d, Math.max(yl, g), sz * d);
    if (yl <= g) break;
    if (probes >= every) {
      probes = 0;
      yield;
    }
  }
  for (let k = ramp.length - 3; k >= 0; k -= 3) pts.push(ramp[k], ramp[k + 1], ramp[k + 2], 0);
  // the turn: a quadratic curve from the radial line into the helix tangent
  const r0 = rhoAt(y0);
  const phiB = phi0 + turnR / r0;
  const A = [sx * (r0 + turnR), sz * (r0 + turnR)];
  const C = [sx * r0, sz * r0];
  const B = [Math.sin(phiB) * r0, Math.cos(phiB) * r0];
  const yA = y0 - turnR * 0.6 * ROAD.grade;
  for (let k = 1; k <= 8; k++) {
    const t = k / 8;
    const a = (1 - t) * (1 - t), b = 2 * t * (1 - t), c = t * t;
    pts.push(a * A[0] + b * C[0] + c * B[0], yA + (y0 - yA) * t, a * A[1] + b * C[1] + c * B[1], 0);
  }
  const helix0 = pts.length / 4;
  // 2. the helix, flaring out over its last 1.4 turns to clear the deck's rim, ending level with the deck top
  const yD = deck.y + 0.05;
  const rOut = deck.r + W2 + 4;
  const flare = 1.4 * Math.PI * 2 * rOut * ROAD.grade;
  let phi = phiB;
  let y = y0;
  for (let guard = 0; guard < 8000 && y < yD; guard++) {
    const rIn = rhoAt(y);
    const k = Math.min(1, Math.max(0, (y - (yD - flare)) / flare));
    const rho = rIn + (Math.max(rOut, rIn) - rIn) * k * k * (3 - 2 * k);
    pts.push(Math.sin(phi) * rho, y, Math.cos(phi) * rho, trunkEnvelope(site, y) / 1.08);
    phi += ROAD.step / rho;
    y = Math.min(yD, y + ROAD.grade * ROAD.step);
  }
  // 3. onto the deck: level, radially inward across the rim
  const bridge0 = pts.length / 4;
  for (let d = rOut; d >= deck.r - 14; d -= ROAD.step) pts.push(Math.sin(phi) * d, yD, Math.cos(phi) * d, 0);
  const N = pts.length / 4;
  const P: RoadPath = {
    n: N, px: new Float32Array(N), py: new Float32Array(N), pz: new Float32Array(N), lx: new Float32Array(N), lz: new Float32Array(N),
    tr: new Float32Array(N), helix0, bridge0, deck: di,
  };
  for (let i = 0; i < N; i++) {
    P.px[i] = pts[i * 4];
    P.py[i] = pts[i * 4 + 1];
    P.pz[i] = pts[i * 4 + 2];
    P.tr[i] = pts[i * 4 + 3];
  }
  // lateral = right of travel (outward on the helix: the helix runs with the trunk on its left)
  for (let i = 0; i < N; i++) {
    const a = Math.max(0, i - 1), b = Math.min(N - 1, i + 1);
    let tx = P.px[b] - P.px[a], tz = P.pz[b] - P.pz[a];
    const l = Math.sqrt(tx * tx + tz * tz) || 1;
    tx /= l;
    tz /= l;
    // right of the direction (tx, tz) in this game's yaw convention: right = (−cos yaw, sin yaw) = (−tz, tx)
    P.lx[i] = -tz;
    P.lz[i] = tx;
  }
  // (φ grows along the helix: travel (cos φ, −sin φ), so "right" = (sin φ, cos φ) = outward, the trunk on the left;
  // every winding below assumes it)
  return P;
}

/** Build the road path at once (≈150 terrain probes: prefer `roadPathJob` / `titanRoad` on the main thread). */
export function roadPath(site: TitanSite, L: TitanLayout, baseY: number): RoadPath | null {
  const job = roadPathJob(site, L, baseY, 1 << 30);
  let r = job.next();
  while (!r.done) r = job.next();
  return r.value;
}

/** Distance (m) from a titan-frame point to the road centreline (coarse: every 2nd point), Infinity if far. */
export function roadDistance(P: RoadPath, x: number, y: number, z: number, within: number): number {
  let best = Infinity;
  const w2 = within * within;
  for (let i = 0; i < P.n; i += 2) {
    const dy = P.py[i] - y;
    if (dy > within || dy < -within) continue;
    const dx = P.px[i] - x, dz = P.pz[i] - z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 < w2 && d2 < best) best = d2;
  }
  return Math.sqrt(best);
}

// ─────────────────────────────── memo (per thread) ───────────────────────────────
/** A titan's road: its base height and path (null = no ring deck). */
export interface TitanRoad {
  baseY: number;
  path: RoadPath | null;
}

const memo = new Map<string, TitanRoad>();
let memoSeed = NaN;
let memoGen = -1;
function checkMemo(): void {
  const seed = CONFIG.game.seed;
  const gen = titanMemoGen(); // a forced biome changes the ground under every titan
  if (seed !== memoSeed || gen !== memoGen || memo.size > 600) {
    memo.clear();
    memoSeed = seed;
    memoGen = gen;
  }
}

/** The memoized road of a titan, or undefined when it was not computed on this thread yet (never probes). */
export function titanRoadKnown(site: TitanSite): TitanRoad | undefined {
  checkMemo();
  return memo.get(site.key);
}

/** Remember a road computed elsewhere on this thread (the live module's sliced job / its near build). */
export function rememberTitanRoad(site: TitanSite, road: TitanRoad): void {
  checkMemo();
  memo.set(site.key, road);
}

/**
 * A titan's road as a sliced job (memoized: a known one returns at once). Non-city titans have none (no probes).
 * `layout` = the site's layout (the caller already has it: titanLayout is memoized too).
 */
export function* titanRoadJob(site: TitanSite, layout: TitanLayout, every = 24): Generator<void, TitanRoad, void> {
  const got = titanRoadKnown(site);
  if (got) return got;
  if (!site.city) {
    const r: TitanRoad = { baseY: NaN, path: null };
    rememberTitanRoad(site, r);
    return r;
  }
  const gen = memoGen;
  const baseY = titanBaseY(site);
  const path = yield* roadPathJob(site, layout, baseY, every);
  const r: TitanRoad = { baseY, path };
  checkMemo();
  if (memoGen === gen) memo.set(site.key, r); // (a forced biome changed the ground meanwhile: stale, not remembered)
  return r;
}

/** A titan's road at once (workers: the spur source; memoized). */
export function titanRoad(site: TitanSite, layout: TitanLayout): TitanRoad {
  const job = titanRoadJob(site, layout, 1 << 30);
  let r = job.next();
  while (!r.done) r = job.next();
  return r.value;
}

/**
 * The foot of a titan's spiral road (ABSOLUTE x/z, height y) and the unit direction out of it (away from the trunk,
 * down the ramp): where the R01 spur from the road network ends. Null without a road.
 */
export function spiralFoot(site: TitanSite, road: TitanRoad): { x: number; y: number; z: number; dirX: number; dirZ: number } | null {
  const P = road.path;
  if (!P || P.n < 2) return null;
  let dx = P.px[0] - P.px[1], dz = P.pz[0] - P.pz[1];
  const l = Math.sqrt(dx * dx + dz * dz) || 1;
  dx /= l;
  dz /= l;
  return { x: site.ax + P.px[0], y: road.baseY + P.py[0], z: site.az + P.pz[0], dirX: dx, dirZ: dz };
}
