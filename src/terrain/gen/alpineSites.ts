import { hash2 } from './noise';

/**
 * B04 · Alpine sites (PURE, worker-safe, ABSOLUTE metres, deterministic from the seed). One SKI RESORT per 12 km cell
 * (85 %): a village street of chalets on a flat valley floor (650–2,050 m) with a hotel at each end, a car SKI JUMP
 * built on the valley wall above it (gate platform → 35° in-run → 170 m transition → a 22° lip, the landing hill falls
 * toward the village) and a CABLE CAR from the village to a peak 1.5–2.5 km away (valley + peak stations, 3 pylons
 * 40–70 m, the cable sagging over the gaps). AVALANCHE ZONES per 2 km cell: snow slopes 28–45° above the snow line
 * with a fall line ≥ 300 m.
 * Everything a resort uses stays within ~2.6 km of its centre and the centre keeps to the middle half of its cell, so a
 * point only checks its own cell (`alpineClear`, the scatter masks). Memoized per cell; `*Steps` generators let the
 * main thread slice the work (≈ 600 terrain samples per resort).
 *
 * NO imports beyond noise: the alpine def imports this file while the biome registry is still initialising. The
 * terrain queries come through a sampler that `alpineSitesSampler.ts` installs (gen/scatter.ts in the workers, the
 * live module src/features/biome-alpine on the main thread); without one every cell is empty.
 */

export interface AlpProbe {
  /** Natural ground height (m). */
  h: number;
  /** The alpine biome dominates here (≥ ~0.7 of the mix). */
  alpine: boolean;
  /** Sea / lake / river under or right next to the point. */
  wet: boolean;
  /** Distance to the city / airport flat zones (m). */
  flat: number;
}
export type AlpSampler = (ax: number, az: number, out: AlpProbe) => void;

let SAMPLER: AlpSampler | null = null;
export function setAlpineSiteSampler(fn: AlpSampler | null): void {
  SAMPLER = fn;
  resetAlpineSites();
}
export const hasAlpineSiteSampler = (): boolean => SAMPLER !== null;
/** Forget every computed site (height caches reset: a forced biome / new generation moves the alps). */
export function resetAlpineSites(): void {
  RES.clear();
  ZONES.clear();
}

export const ALPINE_SITES = {
  resort: { cell: 12000, chance: 0.85, salt: 5301, minH: 650, maxH: 2050, maxSlope: 0.17, reach: 2700 },
  street: { spacing: 30, side: 25, endGap: 40 },
  jump: {
    /** gate platform (flat, m), top arc radius, straight in-run (slope m) at `inrunDeg`, bottom arc radius, lip angle */
    platform: 16,
    topR: 30,
    inrunDeg: 35,
    inrunLen: 100,
    botR: 170,
    lipDeg: 22,
    /** deck clearance over the ground (m), lip height range above its ground, max gate tower height */
    clear: 3,
    minLip: 5,
    maxLip: 28,
    maxTower: 74,
    width: 9,
  },
  cable: { rMin: 1500, rMax: 2500, stationH: 14, pylonMin: 40, pylonMax: 70, sag: 0.035, clear: 12, track: 5 },
  zone: { cell: 2000, step: 250, minDeg: 28, maxDeg: 45, fallMin: 300, salt: 5321, snowLine: 2200, max: 3 },
} as const;

export interface Chalet {
  /** Centre (ABSOLUTE x/z); yaw: the front (door, balcony) faces (sin yaw, cos yaw). */
  x: number;
  z: number;
  yaw: number;
  /** Width along the front, depth, floors (2–3 for chalets, 5 for hotels). */
  w: number;
  d: number;
  floors: number;
  /** 0..3 wood tone / shutter colour pick. */
  tone: number;
  hotel: boolean;
}

export interface SkiJump {
  /** Travel direction down the in-run (unit, horizontal). */
  dx: number;
  dz: number;
  /** Start of the gate platform (ABSOLUTE x/z) and the platform's deck-top height. */
  gx: number;
  gz: number;
  gy: number;
  /** Lip (end of the deck) and its height. */
  lx: number;
  lz: number;
  ly: number;
  /** Horizontal length gate → lip (m). */
  len: number;
  /** Gate tower height above the ground, lip height above its ground, landing-hill fall (m, lip → 250 m on). */
  tower: number;
  lipH: number;
  fall: number;
}

export interface CableCar {
  /** Valley station (ABSOLUTE x/z, ground y) and peak station. */
  vx: number;
  vz: number;
  vy: number;
  px: number;
  pz: number;
  py: number;
  /** Unit direction valley → peak (horizontal) and the horizontal span (m). */
  dx: number;
  dz: number;
  span: number;
  /** Supports: valley station top, 3 pylon tops, peak station top: [x, z, groundY, topY] × 5. */
  sup: Float64Array;
  /** Highest clearance of the cable over the ground at a span middle (m): the drop of a cut gondola. */
  drop: number;
}

export interface ResortSite {
  key: string;
  i: number;
  j: number;
  name: string;
  peakName: string;
  /** Village centre (ABSOLUTE x/z, ground y) and the street axis (unit, along the contour). */
  x: number;
  z: number;
  y: number;
  ux: number;
  uz: number;
  /** Half length of the street (m). */
  half: number;
  chalets: Chalet[];
  jump: SkiJump | null;
  cable: CableCar | null;
}

export interface AvalancheZone {
  key: string;
  /** Crown (release line centre, ABSOLUTE x/z, ground y). */
  x: number;
  z: number;
  y: number;
  /** Downhill unit direction, slope (deg), fall line length (m, horizontal), vertical drop, release width (m). */
  dx: number;
  dz: number;
  deg: number;
  len: number;
  drop: number;
  width: number;
}

const P: AlpProbe = { h: 0, alpine: false, wet: false, flat: 0 };
const RES = new Map<number, ResortSite | null>();
const ZONES = new Map<number, AvalancheZone[]>();
const ck = (i: number, j: number) => (i + 32768) * 65536 + (j + 32768);
const D2R = Math.PI / 180;

function probe(ax: number, az: number): AlpProbe {
  SAMPLER!(ax, az, P);
  return P;
}
/** Natural ground (m) through the installed sampler (NaN without one). */
export function alpineGround(ax: number, az: number): number {
  if (!SAMPLER) return NaN;
  return probe(ax, az).h;
}

/** Run a step generator to completion. */
function run<T>(g: Generator<void, T, void>): T {
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

// ─────────────────────────────── ski-jump profile (pure geometry) ───────────────────────────────

const J = ALPINE_SITES.jump;
const SA = Math.sin(J.inrunDeg * D2R);
const CA = Math.cos(J.inrunDeg * D2R);
const SB = Math.sin(J.lipDeg * D2R);
const CB = Math.cos(J.lipDeg * D2R);
const X0 = J.platform;
const X1 = X0 + J.topR * SA;
const Y1 = -J.topR * (1 - CA);
const X2 = X1 + J.inrunLen * CA;
const Y2 = Y1 - J.inrunLen * SA;
/** Horizontal length of the whole deck (gate platform start → lip). */
export const JUMP_LEN = X2 + J.botR * (SB + SA);
/** Deck-top height at the lip relative to the gate platform. */
export const JUMP_LIP_Y = Y2 + J.botR * (CA - CB);

/**
 * Deck profile at horizontal distance s from the gate platform's start: out[0] = height relative to the platform,
 * out[1] = pitch (rad, + = climbing in the travel direction). Clamped to [0, JUMP_LEN].
 */
export function jumpDeck(s: number, out: Float64Array | number[]): void {
  if (s <= X0) {
    out[0] = 0;
    out[1] = 0;
  } else if (s <= X1) {
    const sp = Math.min(1, (s - X0) / J.topR);
    const ph = Math.asin(sp);
    out[0] = -J.topR * (1 - Math.cos(ph));
    out[1] = -ph;
  } else if (s <= X2) {
    out[0] = Y1 - (s - X1) * (SA / CA);
    out[1] = -J.inrunDeg * D2R;
  } else {
    const sp = (Math.min(s, JUMP_LEN) - X2) / J.botR - SA;
    const ps = Math.asin(Math.max(-1, Math.min(1, sp)));
    out[0] = Y2 + J.botR * (CA - Math.cos(ps));
    out[1] = ps;
  }
}
const _dk = [0, 0];

// ─────────────────────────────── resorts ───────────────────────────────

const NAME_A = ['Alder', 'Kestrel', 'Silverlark', 'Frostmere', 'Cobalt', 'Granite', 'Larchwood', 'Marmot', 'Chough', 'Ibex', 'Cloudrest', 'Bellwether', 'Whitefold', 'Stonepine', 'Edgewind', 'Hollowell'];
const NAME_B = ['Valley', 'Hollow', 'Meadows', 'Basin', 'Glen', 'Heights', 'Vale', 'Fold'];
const PEAK_A = ['Grey', 'Kestrel', 'White', 'Storm', 'Crown', 'Needle', 'Raven', 'Glacier', 'Iron', 'Lantern', 'Sabre', 'Owl'];
const PEAK_B = ['Horn', 'Peak', 'Spire', 'Tooth', 'Summit', 'Crest'];

/** Already computed? undefined = not yet (the main thread slices new cells), else the site or null. */
export function peekResort(i: number, j: number): ResortSite | null | undefined {
  return SAMPLER ? RES.get(ck(i, j)) : null;
}
/** Cell of an ABSOLUTE point. */
export const resortCell = (ax: number): number => Math.floor(ax / ALPINE_SITES.resort.cell);

/** The resort of cell (i, j), or null (computed synchronously: workers, or a cell the main thread must have now). */
export function resortSite(i: number, j: number, seed: number): ResortSite | null {
  const have = RES.get(ck(i, j));
  if (have !== undefined) return have;
  return run(resortSteps(i, j, seed));
}

/** The resort of cell (i, j) as a step generator (yields every few samples; memoizes the result). */
export function* resortSteps(i: number, j: number, seed: number): Generator<void, ResortSite | null, void> {
  const k = ck(i, j);
  const have = RES.get(k);
  if (have !== undefined) return have;
  if (!SAMPLER) return null;
  const site = yield* computeResort(i, j, seed);
  if (RES.size > 2048) RES.clear();
  RES.set(k, site);
  return site;
}

function* computeResort(i: number, j: number, seed: number): Generator<void, ResortSite | null, void> {
  const C = ALPINE_SITES.resort;
  if (hash2(seed, i, j, C.salt) >= C.chance) return null;
  // ── 1 · a flat valley floor: 6×6 jittered grid over the middle half of the cell
  const cand: number[] = []; // x, z, h, slope, score
  for (let v = 0; v < 6; v++) {
    for (let u = 0; u < 6; u++) {
      const ax = (i + 0.25 + 0.5 * ((u + hash2(seed, i * 6 + u, j * 6 + v, C.salt + 1)) / 6)) * C.cell;
      const az = (j + 0.25 + 0.5 * ((v + hash2(seed, i * 6 + u, j * 6 + v, C.salt + 2)) / 6)) * C.cell;
      const p = probe(ax, az);
      if (!p.alpine || p.wet || p.flat < 4000 || p.h < C.minH || p.h > C.maxH) continue;
      const h = p.h;
      const hx = probe(ax + 50, az).h;
      const hz = probe(ax, az + 50).h;
      const sl = Math.sqrt((hx - h) * (hx - h) + (hz - h) * (hz - h)) / 50;
      if (sl > C.maxSlope * 1.6) continue;
      cand.push(ax, az, h, sl, -sl * 12 - Math.abs(h - 1350) / 700);
    }
    yield;
  }
  if (!cand.length) return null;
  // ── 2 · the best few by flatness, then the one with a mountain to climb (8 bearings at 1.9 km)
  const order: number[] = [];
  for (let c = 0; c < cand.length; c += 5) order.push(c);
  order.sort((a, b) => cand[b + 4] - cand[a + 4]);
  let best = -1;
  let bestS = -1e9;
  for (let n = 0; n < Math.min(4, order.length); n++) {
    const c = order[n];
    let top = -1e9;
    for (let d = 0; d < 8; d++) {
      const a = (d / 8) * Math.PI * 2;
      const p = probe(cand[c] + Math.sin(a) * 1900, cand[c + 1] - Math.cos(a) * 1900);
      if (p.alpine && p.h > top) top = p.h;
    }
    const gain = top - cand[c + 2];
    const s = cand[c + 4] + Math.min(gain, 1600) / 900;
    if (gain > 380 && s > bestS) {
      bestS = s;
      best = c;
    }
    yield;
  }
  if (best < 0) return null;
  // ── 3 · refine: the flattest point of a 3×3 at 110 m
  let cx = cand[best], cz = cand[best + 1];
  {
    let bx = cx, bz = cz, bsl = 1e9, bh = cand[best + 2];
    for (let v = -1; v <= 1; v++) {
      for (let u = -1; u <= 1; u++) {
        const ax = cx + u * 110;
        const az = cz + v * 110;
        const p = probe(ax, az);
        if (!p.alpine || p.wet) continue;
        const h = p.h;
        const a = probe(ax + 45, az).h, b = probe(ax - 45, az).h, c = probe(ax, az + 45).h, d = probe(ax, az - 45).h;
        const sl = Math.max(Math.abs(a - b), Math.abs(c - d)) / 90;
        if (sl < bsl) {
          bsl = sl;
          bx = ax;
          bz = az;
          bh = h;
        }
      }
    }
    if (bsl > C.maxSlope) return null;
    cx = bx;
    cz = bz;
    cand[best + 2] = bh;
    yield;
  }
  const cy = cand[best + 2];
  // the street follows the contour (perpendicular to the gradient)
  const gx = probe(cx + 60, cz).h - probe(cx - 60, cz).h;
  const gz = probe(cx, cz + 60).h - probe(cx, cz - 60).h;
  const gl = Math.sqrt(gx * gx + gz * gz);
  let ux: number, uz: number;
  if (gl > 1) {
    ux = -gz / gl;
    uz = gx / gl;
  } else {
    const a = hash2(seed, i, j, C.salt + 3) * Math.PI;
    ux = Math.cos(a);
    uz = Math.sin(a);
  }
  // ── 4 · chalets + hotels
  const S = ALPINE_SITES.street;
  const n = 12 + Math.floor(hash2(seed, i, j, C.salt + 4) * 9);
  const chalets: Chalet[] = [];
  const vx = -uz, vz = ux; // the street's left
  let half = 0;
  for (let side = -1; side <= 1; side += 2) {
    const m = side < 0 ? Math.ceil(n / 2) : Math.floor(n / 2);
    for (let q = 0; q < m; q++) {
      const r1 = hash2(seed, i * 64 + q, j * 64 + side, C.salt + 5);
      const r2 = hash2(seed, i * 64 + q, j * 64 + side, C.salt + 6);
      const t = (q - (m - 1) / 2) * S.spacing + (r1 - 0.5) * 6;
      const v = side * (S.side + (r2 - 0.5) * 5);
      half = Math.max(half, Math.abs(t) + 8);
      chalets.push({
        x: cx + ux * t + vx * v,
        z: cz + uz * t + vz * v,
        // the front faces the street (−side · v̂) with a small jitter
        yaw: Math.atan2(-side * vx, -side * vz) + (r1 - 0.5) * 0.16,
        w: 10 + r2 * 3.5,
        d: 9 + r1 * 3,
        floors: r1 > 0.62 ? 3 : 2,
        tone: Math.floor(r2 * 4) & 3,
        hotel: false,
      });
    }
  }
  for (let e = -1; e <= 1; e += 2) {
    const t = e * (half + S.endGap);
    chalets.push({ x: cx + ux * t, z: cz + uz * t, yaw: Math.atan2(-e * ux, -e * uz), w: 34, d: 16, floors: 5, tone: e < 0 ? 0 : 2, hotel: true });
  }
  half += S.endGap + 18;
  yield;
  // ── 5 · the ski jump on the valley wall, the lip ≥ 220 m out, the landing hill falling toward the village
  const jump = yield* findJump(cx, cz, cy, seed, i, j);
  // ── 6 · the cable car to a peak 1.5–2.5 km away (away from the jump)
  const cable = yield* findCable(cx, cz, ux, uz, half, jump, seed, i, j);
  const nm = `${NAME_A[Math.floor(hash2(seed, i, j, C.salt + 7) * NAME_A.length)]} ${NAME_B[Math.floor(hash2(seed, i, j, C.salt + 8) * NAME_B.length)]}`;
  const pk = `${PEAK_A[Math.floor(hash2(seed, i, j, C.salt + 9) * PEAK_A.length)]} ${PEAK_B[Math.floor(hash2(seed, i, j, C.salt + 10) * PEAK_B.length)]}`;
  return { key: `${i}_${j}`, i, j, name: nm, peakName: pk, x: cx, z: cz, y: cy, ux, uz, half, chalets, jump, cable };
}

const RAY_N = 15; // ground along a bearing at r = 0, 100 … 1400

function rayH(RAY: Float64Array, b: number, r: number): number {
  const f = Math.max(0, Math.min(RAY_N - 1.0001, r / 100));
  const k = Math.floor(f);
  const t = f - k;
  return RAY[b * RAY_N + k] * (1 - t) + RAY[b * RAY_N + k + 1] * t;
}

function* findJump(cx: number, cz: number, cy: number, seed: number, i: number, j: number): Generator<void, SkiJump | null, void> {
  const L = JUMP_LEN;
  // ground along 16 bearings (own array: two resorts may be computed interleaved on the main thread)
  const RAY = new Float64Array(16 * RAY_N);
  for (let b = 0; b < 16; b++) {
    const a = (b / 16) * Math.PI * 2 + hash2(seed, i, j, 5311) * 0.3;
    const sx = Math.sin(a), sz = -Math.cos(a);
    RAY[b * RAY_N] = cy;
    for (let k = 1; k < RAY_N; k++) {
      const p = probe(cx + sx * k * 100, cz + sz * k * 100);
      RAY[b * RAY_N + k] = p.wet ? p.h - 400 : p.alpine ? p.h : p.h + 2000; // not alpine: never the deck's ground
    }
    if (b & 1) yield;
  }
  // candidates: bearing × lip distance
  const cands: number[] = []; // b, rl, score
  for (let b = 0; b < 16; b++) {
    for (let rl = 240; rl <= 860; rl += 60) {
      if (rl + L > (RAY_N - 1) * 100) break;
      let gate = -1e9;
      for (let s = 0; s <= L; s += 18) {
        jumpDeck(s, _dk);
        const r = rl + L - s;
        gate = Math.max(gate, rayH(RAY, b, r) + J.clear - _dk[0]);
      }
      gate = Math.max(gate, rayH(RAY, b, rl) + J.minLip - JUMP_LIP_Y);
      const lipY = gate + JUMP_LIP_Y;
      const lipH = lipY - rayH(RAY, b, rl);
      const tower = gate - rayH(RAY, b, rl + L);
      if (lipH > J.maxLip || tower > J.maxTower) continue;
      const fall = lipY - Math.min(rayH(RAY, b, Math.max(0, rl - 250)), rayH(RAY, b, Math.max(0, rl - 150)));
      if (fall < 20) continue;
      cands.push(b, rl, Math.min(fall, 220) - 0.45 * tower - 0.7 * lipH - 0.03 * Math.abs(rl - 380));
    }
  }
  if (!cands.length) return null;
  const order: number[] = [];
  for (let c = 0; c < cands.length; c += 3) order.push(c);
  order.sort((a, b) => cands[b + 2] - cands[a + 2]);
  // verify the best few with exact samples every 20 m
  for (let n = 0; n < Math.min(3, order.length); n++) {
    const c = order[n];
    const b = cands[c];
    const rl = cands[c + 1];
    const a = (b / 16) * Math.PI * 2 + hash2(seed, i, j, 5311) * 0.3;
    const ox = Math.sin(a), oz = -Math.cos(a);
    let gate = -1e9;
    let ok = true;
    for (let s = 0; s <= L + 0.1; s += 20) {
      jumpDeck(s, _dk);
      const r = rl + L - s;
      const p = probe(cx + ox * r, cz + oz * r);
      if (p.wet || !p.alpine) ok = false;
      gate = Math.max(gate, p.h + J.clear - _dk[0]);
    }
    yield;
    if (!ok) continue;
    const gG = probe(cx + ox * (rl + L), cz + oz * (rl + L)).h;
    const gL = probe(cx + ox * rl, cz + oz * rl).h;
    gate = Math.max(gate, gL + J.minLip - JUMP_LIP_Y);
    const lipY = gate + JUMP_LIP_Y;
    const tower = gate - gG;
    const lipH = lipY - gL;
    if (tower > J.maxTower + 8 || lipH > J.maxLip + 6) continue;
    const far = probe(cx + ox * Math.max(0, rl - 250), cz + oz * Math.max(0, rl - 250)).h;
    return {
      dx: -ox,
      dz: -oz,
      gx: cx + ox * (rl + L),
      gz: cz + oz * (rl + L),
      gy: gate,
      lx: cx + ox * rl,
      lz: cz + oz * rl,
      ly: lipY,
      len: L,
      tower,
      lipH,
      fall: lipY - far,
    };
  }
  return null;
}

function* findCable(cx: number, cz: number, ux: number, uz: number, half: number, jump: SkiJump | null, seed: number, i: number, j: number): Generator<void, CableCar | null, void> {
  const K = ALPINE_SITES.cable;
  const peaks: number[] = []; // bearing angle, r, h
  const off = hash2(seed, i, j, 5331) * 0.26;
  for (let b = 0; b < 24; b++) {
    const a = (b / 24) * Math.PI * 2 + off;
    const sx = Math.sin(a), sz = -Math.cos(a);
    // keep away from the ski jump's bearing (its landing hill)
    if (jump && -jump.dx * sx - jump.dz * sz > Math.cos(40 * D2R)) continue;
    for (let r = K.rMin; r <= K.rMax; r += 500) {
      const p = probe(cx + sx * r, cz + sz * r);
      if (p.alpine && !p.wet) peaks.push(a, r, p.h);
    }
    if (b % 4 === 3) yield;
  }
  if (!peaks.length) return null;
  const order: number[] = [];
  for (let c = 0; c < peaks.length; c += 3) order.push(c);
  order.sort((x, y) => peaks[y + 2] - peaks[x + 2]);
  const N = 24; // profile samples along the line (t = k / N)
  const G = new Float64Array(N + 1);
  let best: CableCar | null = null;
  let bestS = -1e9;
  let tried = 0;
  for (let n = 0; n < order.length && tried < 8; n++) {
    const c = order[n];
    const a = peaks[c];
    const dx = Math.sin(a), dz = -Math.cos(a);
    // the valley station sits beside the village, clear of the street and its hotels
    const along = Math.abs(dx * ux + dz * uz);
    const ds = along > 0.6 ? half + 70 : 150;
    const vx = cx + dx * ds, vz = cz + dz * ds;
    const v = probe(vx, vz);
    if (v.wet || !v.alpine) continue;
    const vy = v.h;
    const pr = peaks[c + 1];
    const py = peaks[c + 2];
    if (py - vy < 400) continue;
    tried++;
    const px = cx + dx * pr, pz = cz + dz * pr;
    const span = pr - ds;
    // the ground profile along the line
    G[0] = vy;
    G[N] = py;
    for (let k = 1; k < N; k++) G[k] = probe(vx + dx * span * (k / N), vz + dz * span * (k / N)).h;
    yield;
    const y0 = vy + K.stationH, y1 = py + K.stationH;
    // pylons on the bumps: the 3 samples where the ground rises most toward the chord (≥ 4 samples apart)
    const pick: number[] = [];
    for (let q = 0; q < 3; q++) {
      let bk = -1, be = -1e9;
      for (let k = 2; k <= N - 2; k++) {
        if (pick.some((o) => Math.abs(o - k) < 4)) continue;
        const e = G[k] - (y0 + (y1 - y0) * (k / N)) + q * 0; // excess over the chord
        if (e > be) {
          be = e;
          bk = k;
        }
      }
      if (bk < 0) break;
      pick.push(bk);
    }
    if (pick.length < 3) continue;
    pick.sort((x, y) => x - y);
    const sup = new Float64Array(20);
    sup[0] = vx;
    sup[1] = vz;
    sup[2] = vy;
    sup[3] = y0;
    sup[16] = px;
    sup[17] = pz;
    sup[18] = py;
    sup[19] = y1;
    const at = [0, pick[0], pick[1], pick[2], N];
    for (let q = 1; q <= 3; q++) {
      const k = at[q];
      const t = k / N;
      const chord = y0 + (y1 - y0) * t;
      sup[q * 4] = vx + dx * span * t;
      sup[q * 4 + 1] = vz + dz * span * t;
      sup[q * 4 + 2] = G[k];
      sup[q * 4 + 3] = Math.min(G[k] + K.pylonMax, Math.max(G[k] + K.pylonMin, chord - span * K.sag * 0.35));
    }
    // clearance of each span (parabolic sag) over every profile sample between its supports
    let ok = true;
    let drop = 0;
    for (let q = 0; q < 4 && ok; q++) {
      const ka = at[q], kb = at[q + 1];
      const ay = sup[q * 4 + 3], by = sup[q * 4 + 7];
      const sag = ((kb - ka) / N) * span * K.sag;
      for (let k = ka + 1; k < kb; k++) {
        const t = (k - ka) / (kb - ka);
        const y = ay + (by - ay) * t - 4 * sag * t * (1 - t);
        if (y - G[k] < K.clear) {
          ok = false;
          break;
        }
        drop = Math.max(drop, y - G[k]);
      }
    }
    if (!ok) continue;
    const s = (py - vy) / 400 + Math.min(drop, 500) / 150;
    if (s > bestS) {
      bestS = s;
      best = { vx, vz, vy, px, pz, py, dx, dz, span, sup, drop };
    }
  }
  return best;
}

/** Resorts whose cells touch the rect (ABSOLUTE); `cachedOnly` = never compute (main thread peeks). */
export function resortsInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed: number, cachedOnly = false, out: ResortSite[] = []): ResortSite[] {
  const c = ALPINE_SITES.resort.cell;
  for (let j = Math.floor(minZ / c); j <= Math.floor(maxZ / c); j++) {
    for (let i = Math.floor(minX / c); i <= Math.floor(maxX / c); i++) {
      const s = cachedOnly ? peekResort(i, j) : resortSite(i, j, seed);
      if (s) out.push(s);
    }
  }
  return out;
}

/**
 * 0 inside a resort footprint (chalets, hotels, the street, the stations, the pylons, under the ski jump), 1 elsewhere:
 * the scatter masks multiply by it so trees / rocks keep clear. Cheap away from a resort (one memo lookup + distance).
 */
export function alpineClear(ax: number, az: number, seed: number): number {
  if (!SAMPLER) return 1;
  const C = ALPINE_SITES.resort;
  const s = resortSite(Math.floor(ax / C.cell), Math.floor(az / C.cell), seed);
  if (!s) return 1;
  const rx = ax - s.x, rz = az - s.z;
  const d2 = rx * rx + rz * rz;
  if (d2 > C.reach * C.reach) return 1;
  // the village: street strip + every building with a margin
  const u = rx * s.ux + rz * s.uz;
  const v = -rx * s.uz + rz * s.ux;
  if (Math.abs(u) < s.half && Math.abs(v) < 11) return 0;
  for (let k = 0; k < s.chalets.length; k++) {
    const c = s.chalets[k];
    const qx = ax - c.x, qz = az - c.z;
    const sn = Math.sin(c.yaw), cs = Math.cos(c.yaw);
    const f = qx * sn + qz * cs; // along the front direction
    const l = qx * cs - qz * sn;
    const m = c.hotel ? 9 : 6;
    if (Math.abs(f) < c.d / 2 + m && Math.abs(l) < c.w / 2 + m) return 0;
  }
  const J2 = s.jump;
  if (J2) {
    const qx = ax - J2.gx, qz = az - J2.gz;
    const t = qx * J2.dx + qz * J2.dz;
    const l = Math.abs(-qx * J2.dz + qz * J2.dx);
    if (t > -18 && t < J2.len + 10 && l < ALPINE_SITES.jump.width / 2 + 9) return 0;
    // the landing hill: a cleared strip 380 m beyond the lip (its distance lines stand at ±19 m)
    if (t >= J2.len + 10 && t < J2.len + 380 && l < 24) return 0;
  }
  const K = s.cable;
  if (K) {
    for (let q = 0; q < 5; q++) {
      const ex = ax - K.sup[q * 4], ez = az - K.sup[q * 4 + 1];
      const r = q === 0 || q === 4 ? 32 : 12;
      if (ex * ex + ez * ez < r * r) return 0;
    }
  }
  return 1;
}

/** Distance (m) to the nearest resort centre in this point's cell (1e9 = none): piste markers / snow fences. */
export function alpineResortDist(ax: number, az: number, seed: number): number {
  if (!SAMPLER) return 1e9;
  const C = ALPINE_SITES.resort;
  const s = resortSite(Math.floor(ax / C.cell), Math.floor(az / C.cell), seed);
  if (!s) return 1e9;
  return Math.sqrt((ax - s.x) * (ax - s.x) + (az - s.z) * (az - s.z));
}

// ─────────────────────────────── avalanche zones ───────────────────────────────

/** Already computed? undefined = not yet. */
export function peekZones(i: number, j: number): AvalancheZone[] | undefined {
  return SAMPLER ? ZONES.get(ck(i, j)) : [];
}

/** The avalanche zones of a 2 km cell as a step generator (memoized). */
export function* zoneSteps(i: number, j: number, seed: number): Generator<void, AvalancheZone[], void> {
  const k = ck(i, j);
  const have = ZONES.get(k);
  if (have) return have;
  if (!SAMPLER) return [];
  const Z = ALPINE_SITES.zone;
  const found: AvalancheZone[] = [];
  const n = Math.round(Z.cell / Z.step);
  const tanMin = Math.tan(Z.minDeg * D2R), tanMax = Math.tan(Z.maxDeg * D2R);
  for (let v = 0; v < n; v++) {
    for (let u = 0; u < n; u++) {
      const ax = (i * n + u + 0.2 + 0.6 * hash2(seed, i * n + u, j * n + v, Z.salt)) * Z.step;
      const az = (j * n + v + 0.2 + 0.6 * hash2(seed, i * n + u, j * n + v, Z.salt + 1)) * Z.step;
      const p = probe(ax, az);
      if (!p.alpine || p.wet) continue;
      const h = p.h;
      const line = Z.snowLine + (hash2(seed, i * n + u, j * n + v, Z.salt + 2) - 0.5) * 300;
      if (h < line) continue;
      const gx = (probe(ax + 25, az).h - probe(ax - 25, az).h) / 50;
      const gz = (probe(ax, az + 25).h - probe(ax, az - 25).h) / 50;
      const g = Math.sqrt(gx * gx + gz * gz);
      if (g < tanMin || g > tanMax) continue;
      // the fall line: straight down the gradient while it keeps dropping (> 12°)
      const dx = -gx / g, dz = -gz / g;
      let len = 0, prev = h, drop = 0;
      for (let st = 1; st <= 8; st++) {
        const y = probe(ax + dx * st * 60, az + dz * st * 60).h;
        if (prev - y < 60 * 0.21) break;
        drop += prev - y;
        prev = y;
        len = st * 60;
      }
      if (len < Z.fallMin) continue;
      found.push({ key: `${Math.round(ax)}_${Math.round(az)}`, x: ax, z: az, y: h, dx, dz, deg: Math.atan(g) / D2R, len, drop, width: 90 + 150 * hash2(seed, i * n + u, j * n + v, Z.salt + 3) });
    }
    yield;
  }
  // the longest falls, ≥ 500 m apart
  found.sort((a, b) => Math.min(b.drop, 600) + 0.2 * b.len - Math.min(a.drop, 600) - 0.2 * a.len);
  const out: AvalancheZone[] = [];
  for (const z of found) {
    if (out.length >= Z.max) break;
    if (out.some((o) => (o.x - z.x) * (o.x - z.x) + (o.z - z.z) * (o.z - z.z) < 500 * 500)) continue;
    out.push(z);
  }
  if (ZONES.size > 4096) ZONES.clear();
  ZONES.set(k, out);
  return out;
}

/** Zones of the 2 km cells touching the rect (ABSOLUTE); computes missing cells synchronously unless `cachedOnly`. */
export function avalancheZonesInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed: number, cachedOnly = false, out: AvalancheZone[] = []): AvalancheZone[] {
  const c = ALPINE_SITES.zone.cell;
  for (let j = Math.floor(minZ / c); j <= Math.floor(maxZ / c); j++) {
    for (let i = Math.floor(minX / c); i <= Math.floor(maxX / c); i++) {
      const z = cachedOnly ? peekZones(i, j) : run(zoneSteps(i, j, seed));
      if (z) for (const q of z) out.push(q);
    }
  }
  return out;
}
