import { CONFIG } from '../../config';
import { Rng } from '../../core/rng';
import { cellSiteCached, cellSiteJob, guaranteedStructureSites, PROBE, structureTypes } from '../structures/lattice';
import type { StructureSite } from '../structures/types';
import { LOOP } from './config';
import { PAD_STATE } from '../airports/padHook';

/**
 * Y09 · Hyperloop line generation. PURE (no three.js, no DOM, no ctx): ABSOLUTE metres, a function of the seed only,
 * so line ids and endpoints are stable across sessions.
 *  - The home line ('home'): from a station 1.5 km outside Lake City (the start city) dead straight to the guaranteed
 *    pyramid (else the farthest guaranteed wonder ≥ 12 km, else 26 km north-east).
 *  - Lattice lines: per `LOOP.cell` (60 km) cell, 1–3 straight lines pairing the cell's wonder sites (sorted by key,
 *    each with its nearest unpaired partner 20–60 km away), never over the start city.
 *  - Profile (sliced): the natural ground every section (50 m, sea / lake surface as the floor), the tube = a 400 m
 *    running max of ground + clearance, smoothed twice, pulled down where a pylon would exceed `maxPylon`, levelled at
 *    stations; a section whose axis is (nearly) under the ground is a tunnel (no glass, portal rings at its ends).
 */

export interface LoopLine {
  /** 'home' or 'c<I>_<J>.<k>' (stable). */
  id: string;
  name: string;
  /** Station names at A (s = 0) and B (s = len). */
  endA: string;
  endB: string;
  /** ABSOLUTE A / B (stations) and the unit direction A → B. */
  ax: number;
  az: number;
  bx: number;
  bz: number;
  dx: number;
  dz: number;
  /** Horizontal length (m), section count, section length (≈ 50 m). */
  len: number;
  n: number;
  secLen: number;
  /** Pylon indices (0..n) of the stations, A first. */
  stations: number[];
  stationNames: string[];
  /** Profile (null until `profileJob` ran): tube axis height + ground at every pylon k (s = k·secLen), tunnel flags. */
  y: Float32Array | null;
  g: Float32Array | null;
  tunnel: Uint8Array | null;
}

const ENDPOINTS = new Set(['wonder.arch', 'wonder.pyramid', 'wonder.sentinel', 'wonder.tether', 'wonder.monoliths']);
const STATION_WORDS = ['Gate', 'Halt', 'Junction', 'Cross', 'Field', 'Vale', 'Ridge', 'Hollow'];

function stationOffset(type: string): number {
  const t = structureTypes().find((x) => x.id === type);
  const r = t ? t.radius : 1500;
  return Math.max(600, Math.min(3000, r * 0.8));
}

/** Build the line record (no profile) from two ABSOLUTE stations. */
export function makeLine(id: string, ax: number, az: number, bx: number, bz: number, endA: string, endB: string, seed: number): LoopLine {
  const dx0 = bx - ax, dz0 = bz - az;
  const len = Math.sqrt(dx0 * dx0 + dz0 * dz0);
  const n = Math.max(2, Math.round(len / LOOP.sectionLen));
  const legs = Math.max(1, Math.round(len / LOOP.stationEvery));
  const stations: number[] = [];
  const stationNames: string[] = [];
  const rng = Rng.from(seed, n, 0x10f9);
  for (let i = 0; i <= legs; i++) {
    stations.push(Math.round((i * n) / legs));
    if (i === 0) stationNames.push(endA);
    else if (i === legs) stationNames.push(endB);
    else stationNames.push(`${endA.split(' ')[0]} ${STATION_WORDS[Math.floor(rng.next() * STATION_WORDS.length)]} ${i}`);
  }
  return {
    id, name: `${endA} – ${endB} Hyperloop`, endA, endB, ax, az, bx, bz, dx: dx0 / len, dz: dz0 / len, len, n, secLen: len / n,
    stations, stationNames, y: null, g: null, tunnel: null,
  };
}

/** Distance from (px, pz) to the segment (ax, az)–(bx, bz). */
function segDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const vx = bx - ax, vz = bz - az;
  const l2 = vx * vx + vz * vz;
  let t = l2 > 0 ? ((px - ax) * vx + (pz - az) * vz) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = ax + vx * t - px, ez = az + vz * t - pz;
  return Math.sqrt(ex * ex + ez * ez);
}

let homeMemo: { seed: number; line: LoopLine } | null = null;

/** The guaranteed line from Lake City (cheap after the first call: the guaranteed sites are memoized by S01). */
export function homeLine(seed = CONFIG.game.seed): LoopLine {
  if (homeMemo && homeMemo.seed === seed) return homeMemo.line;
  const g = guaranteedStructureSites(seed);
  let target: StructureSite | null = g.find((s) => s.type === 'wonder.pyramid') ?? null;
  if (!target) {
    let best = -1;
    for (const s of g) {
      if (!ENDPOINTS.has(s.type)) continue;
      const d = Math.sqrt(s.ax * s.ax + s.az * s.az);
      if (d >= 12000 && d > best) {
        best = d;
        target = s;
      }
    }
  }
  const tx = target ? target.ax : 18400, tz = target ? target.az : -18400;
  const d = Math.sqrt(tx * tx + tz * tz);
  const ux = tx / d, uz = tz / d;
  const off = target ? stationOffset(target.type) : 0;
  const line = makeLine('home', ux * 1500, uz * 1500, tx - ux * off, tz - uz * off, 'Lake City', target ? target.name : 'Far Point', seed);
  homeMemo = { seed, line };
  return line;
}

/**
 * The lines of one lattice cell (sliced: yields after every unsettled S01 cell, ~1–3 ms each). Same seed → same lines,
 * same ids, whatever was cached before.
 */
export function* cellLinesJob(I: number, J: number, seed = CONFIG.game.seed): Generator<void, LoopLine[], void> {
  const C = LOOP.cell;
  const x0 = I * C, z0 = J * C, x1 = x0 + C, z1 = z0 + C;
  const sites: StructureSite[] = [];
  const inside = (s: StructureSite) => s.ax >= x0 && s.ax < x1 && s.az >= z0 && s.az < z1;
  for (const s of guaranteedStructureSites(seed)) if (ENDPOINTS.has(s.type) && inside(s)) sites.push(s);
  for (const t of structureTypes()) {
    if (!ENDPOINTS.has(t.id)) continue;
    const S = t.spacing;
    for (let i = Math.floor(x0 / S); i <= Math.floor((x1 - 1) / S); i++) {
      for (let j = Math.floor(z0 / S); j <= Math.floor((z1 - 1) / S); j++) {
        const c = cellSiteCached(t, i, j, seed);
        let s: StructureSite | null;
        if (c === undefined) {
          s = yield* cellSiteJob(t, i, j, seed);
          yield;
        } else s = c;
        if (s && inside(s) && !sites.some((x) => x.key === s!.key)) sites.push(s);
      }
    }
  }
  sites.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const rng = Rng.from(seed, I, J, 0x10f);
  const max = 1 + Math.floor(rng.next() * 3);
  const used = new Set<number>();
  const out: LoopLine[] = [];
  const home = homeLine(seed);
  for (let a = 0; a < sites.length && out.length < max; a++) {
    if (used.has(a)) continue;
    const A = sites[a];
    let best = -1, bd = Infinity;
    for (let b = 0; b < sites.length; b++) {
      if (b === a || used.has(b)) continue;
      const B = sites[b];
      const d = Math.sqrt((B.ax - A.ax) ** 2 + (B.az - A.az) ** 2);
      if (d < LOOP.minLen || d > LOOP.maxLen || d >= bd) continue;
      // never over the start city, never along the home line
      if (segDist(0, 0, A.ax, A.az, B.ax, B.az) < 3000) continue;
      if (segDist(home.ax, home.az, A.ax, A.az, B.ax, B.az) < 1500 && segDist(home.bx, home.bz, A.ax, A.az, B.ax, B.az) < 1500) continue;
      bd = d;
      best = b;
    }
    if (best < 0) continue;
    used.add(a);
    used.add(best);
    const B = sites[best];
    const ux = (B.ax - A.ax) / bd, uz = (B.az - A.az) / bd;
    const oa = stationOffset(A.type), ob = stationOffset(B.type);
    out.push(makeLine(`c${I}_${J}.${out.length}`, A.ax + ux * oa, A.az + uz * oa, B.ax - ux * ob, B.az - uz * ob, A.name, B.name, A.seed ^ B.seed));
  }
  return out;
}

/** Ground floor for the tube: natural height, the sea surface, a lake surface. */
function floorAt(ax: number, az: number): number {
  // ASK-T1-mxr3fr1o: NATURAL ground (airport pads off): a 20–60 km line would place every cold airport cell along it
  // on the main thread (3–15 ms each); pads only level the ground and the tube clears it by LOOP.clearance anyway
  PAD_STATE.off++;
  let h: number;
  try {
    h = PROBE.height(ax, az);
  } finally {
    PAD_STATE.off--;
  }
  if (!(h > 0)) h = Math.max(h, 0);
  const l = PROBE.lake(ax, az);
  if (l === l && l > h) h = l;
  return h;
}

/** Fill the line's profile (sliced: yields every 6 ground samples: a cold far probe costs up to ~0.5 ms). */
export function* profileJob(line: LoopLine): Generator<void, void, void> {
  const n = line.n;
  const g = new Float32Array(n + 1);
  for (let k = 0; k <= n; k++) {
    const s = k * line.secLen;
    g[k] = floorAt(line.ax + line.dx * s, line.az + line.dz * s);
    if (k % 6 === 5) yield;
  }
  const C = LOOP.clearance;
  const W = 8;
  const m = new Float32Array(n + 1);
  for (let k = 0; k <= n; k++) {
    let mx = -Infinity;
    for (let j = Math.max(0, k - W); j <= Math.min(n, k + W); j++) if (g[j] > mx) mx = g[j];
    m[k] = mx + C;
  }
  const smooth = (src: Float32Array, r: number): Float32Array => {
    const o = new Float32Array(n + 1);
    for (let k = 0; k <= n; k++) {
      let s = 0, c = 0;
      for (let j = Math.max(0, k - r); j <= Math.min(n, k + r); j++) {
        s += src[j];
        c++;
      }
      o[k] = s / c;
    }
    return o;
  };
  let y = smooth(smooth(m, W), W);
  // grade limit (3.5 %): only ever lowers the tube, so mountain ranges are crossed in tunnels
  const step = 0.035 * line.secLen;
  for (let k = 1; k <= n; k++) y[k] = Math.min(y[k], y[k - 1] + step);
  for (let k = n - 1; k >= 0; k--) y[k] = Math.min(y[k], y[k + 1] + step);
  for (let k = 0; k <= n; k++) y[k] = Math.min(y[k], g[k] + LOOP.maxPylon);
  y = smooth(y, 3);
  yield;
  // stations: a level platform 4 sections either side
  for (const ks of line.stations) {
    let s = 0, c = 0;
    for (let j = Math.max(0, ks - 4); j <= Math.min(n, ks + 4); j++) {
      s += Math.max(y[j], g[j] + 14);
      c++;
    }
    const lv = s / c;
    for (let j = Math.max(0, ks - 4); j <= Math.min(n, ks + 4); j++) y[j] = lv;
  }
  const tunnel = new Uint8Array(n);
  const R = LOOP.radius;
  for (let k = 0; k < n; k++) {
    const buried = (i: number) => g[i] > y[i] - R * 0.5;
    tunnel[k] = buried(k) && buried(k + 1) ? 1 : 0;
  }
  // stations are never inside a tunnel
  for (const ks of line.stations) for (let j = Math.max(0, ks - 2); j < Math.min(n, ks + 2); j++) tunnel[j] = 0;
  line.g = g;
  line.y = y;
  line.tunnel = tunnel;
}

/** Tube axis height at arc length s (needs the profile). */
export function lineY(line: LoopLine, s: number): number {
  const y = line.y;
  if (!y) return 0;
  const f = Math.max(0, Math.min(line.n - 1e-6, s / line.secLen));
  const k = Math.floor(f);
  return y[k] + (y[k + 1] - y[k]) * (f - k);
}

/** Arc length (unclamped) of the ABSOLUTE point's projection on the line + its lateral distance (signed: + = right of A→B). */
export function project(line: LoopLine, ax: number, az: number, out: { s: number; lat: number }): { s: number; lat: number } {
  const px = ax - line.ax, pz = az - line.az;
  out.s = px * line.dx + pz * line.dz;
  out.lat = px * -line.dz + pz * line.dx;
  return out;
}

/** The station (index into line.stations) whose hall covers section k, or -1. */
export function stationAtSection(line: LoopLine, k: number): number {
  for (let i = 0; i < line.stations.length; i++) {
    const ks = line.stations[i];
    if (k >= ks - 1 && k <= ks) return i;
  }
  return -1;
}
