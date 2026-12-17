import { CONFIG } from '../../config';
import { Rng, hashString } from '../../core/rng';
import { cfg, getNode, isMinor, nodeFrame, otherEnd, presentIncident } from './lattice';
import { K_BRIDGE, K_GALLERY, K_ROAD, K_TUNNEL, halfPavedMax, laneStart, type EdgeRoute } from './route';
import { len2 } from '../../core/math';
import { TOWN_HOOK } from './townHook';
import { TOLL_HOOK } from './tollHook';
import { H, waterLevelAt } from './terrainSample';

/**
 * Roadside features of one edge (PURE): rest stops, highway kickers (with the landing-zone SAFETY CHECK), mega
 * jumps (big kicker + gap/canyon + landing ramp in a dedicated jump lane), overhead gantries with destination names,
 * streetlight zones. Placed in this order so later features avoid earlier ones.
 *
 * Side convention: side +1 = the carriageway at lateral l > 0 (right of +s), traffic travels +s; side −1 = l < 0,
 * traffic travels −s.
 */

export interface RestStop {
  id: string;
  s0: number;
  s1: number;
  side: 1 | -1;
  /** inner edge of the pad (|l|, m from the centreline) */
  lOff: number;
  /** pad width (m) */
  w: number;
  name: string;
}

export interface Kicker {
  /** toe station (where the ramp starts); the lip is `len` further along the travel direction */
  s: number;
  side: 1 | -1;
  /** signed lateral centre */
  l: number;
  len: number;
  h: number;
  w: number;
  lipDeg: number;
  /** 0 concrete, 1 steel, 2 dirt, 3 plank */
  variant: number;
  /** expected landing range at turbo speed (m past the lip) — kept clear */
  range: number;
  /** R05: a country-road kicker standing in its own shoulder pocket (a `kick` lay-by): no lane chevrons */
  pocket?: boolean;
}

/**
 * R05 · a stunt park beside a country road (the layout itself lives in src/features/stunts/gen.ts). Frame in
 * ABSOLUTE metres: origin at the paved edge beside station `s`, u = (ux, uz) the travel direction of that side, v =
 * (−uz, ux) away from the road; the pad (u ∈ ±PARK.halfU, v ∈ [0, PARK.depth]) is flattened at `y` by the corridor.
 */
export interface StuntPark {
  id: string;
  s: number;
  side: 1 | -1;
  y: number;
  ox: number;
  oz: number;
  ux: number;
  uz: number;
}
export const PARK = { halfU: 112, depth: 118, gap: 0.6, every: 26000 };
/** R05 country kicker / park counters (debug: every candidate is rejected once at most, then placed or dropped). */
export const countryStuntStats = { cand: 0, busy: 0, structure: 0, lateral: 0, climb: 0, placed: 0, parkCand: 0, parkTerrain: 0, parks: 0 };
/** R05: design take-off speed of a country kicker's landing check (m/s, ≈ 200 km/h). */
const KC_SPEED = 55;

export interface MegaJump {
  side: 1 | -1;
  /** stations in TRAVEL order: approach start, kicker toe, lip, landing-ramp start (gap end), landing-ramp end, runout end */
  sA: number;
  sKick: number;
  sLip: number;
  sLand0: number;
  sLand1: number;
  sEnd: number;
  laneL: number;
  laneW: number;
  kickH: number;
  landH: number;
  lipDeg: number;
  canyon: boolean;
  pitDepth: number;
}

export interface Gantry {
  s: number;
  side: 1 | -1;
  /** destination panels: [name, arrow] (arrow: 0 up, 1 up-right, −1 up-left) */
  panels: [string, number][];
}

/** R01: a country-road lay-by (a parking pocket beside the lane, side as RestStop). */
export interface Layby {
  s0: number;
  s1: number;
  side: 1 | -1;
  /** pocket width beyond the shoulder (m) */
  w: number;
  /** R05: the pocket of a country kicker (no bench / bin / P sign) */
  kick?: boolean;
}

export interface Features {
  rest: RestStop[];
  laybys: Layby[];
  kickers: Kicker[];
  megas: MegaJump[];
  gantries: Gantry[];
  /** R05: stunt parks beside country roads */
  parks?: StuntPark[];
  /** streetlights near node a / b (junctions and city exits) */
  lightsA: boolean;
  lightsB: boolean;
}

/** Rejection counters (debug / tuning). */
export const featureStats = { cand: 0, busy: 0, lateral: 0, structure: 0, climb: 0, placed: 0 };

const KMAX_SPEED = 92; // m/s ≈ 330 km/h — turbo top speed (+ margin) for the landing-zone check

function sampleAt(r: EdgeRoute, s: number): number {
  return Math.max(0, Math.min(r.n, Math.round(s / r.ds)));
}

function yAt(r: EdgeRoute, s: number): number {
  const f = Math.max(0, Math.min(r.n, s / r.ds));
  const i = Math.min(r.n - 1, Math.floor(f));
  return r.y[i] + (r.y[i + 1] - r.y[i]) * (f - i);
}

/** Max lateral deviation of the centreline from the straight line through station s (along the travel tangent). */
function straightness(r: EdgeRoute, s: number, back: number, ahead: number, side: number): number {
  const i = sampleAt(r, s);
  const px = r.x[i], pz = r.z[i];
  const dx = r.tx[i] * side, dz = r.tz[i] * side;
  let worst = 0;
  const i0 = sampleAt(r, s - back * side), i1 = sampleAt(r, s + ahead * side);
  const lo = Math.min(i0, i1), hi = Math.max(i0, i1);
  for (let k = lo; k <= hi; k += 2) {
    const ex = r.x[k] - px, ez = r.z[k] - pz;
    const lat = Math.abs(ex * -dz + ez * dx);
    if (lat > worst) worst = lat;
  }
  return worst;
}

/**
 * Signed lateral range [min, max] of the road centreline relative to the straight flight line through station s
 * (along the travel tangent); + = to the right of the travel direction.
 */
function lateralRange(r: EdgeRoute, s: number, back: number, ahead: number, side: number): [number, number] {
  const i = sampleAt(r, s);
  const px = r.x[i], pz = r.z[i];
  const dx = r.tx[i] * side, dz = r.tz[i] * side;
  const rx = -dz, rz = dx; // right of travel
  let lo = 0, hi = 0;
  const i0 = sampleAt(r, s - back * side), i1 = sampleAt(r, s + ahead * side);
  for (let k = Math.min(i0, i1); k <= Math.max(i0, i1); k += 2) {
    const lat = (r.x[k] - px) * rx + (r.z[k] - pz) * rz;
    if (lat < lo) lo = lat;
    if (lat > hi) hi = lat;
  }
  return [lo, hi];
}

function kindRange(r: EdgeRoute, s0: number, s1: number): { tunnel: boolean; mixed: boolean; first: number } {
  const a = sampleAt(r, Math.min(s0, s1)), b = sampleAt(r, Math.max(s0, s1));
  const first = r.kind[a];
  let tunnel = false, mixed = false;
  for (let k = a; k <= b; k++) {
    const kk = r.kind[k];
    if (kk === K_TUNNEL || kk === K_GALLERY) tunnel = true;
    if (kk !== first) mixed = true;
  }
  return { tunnel, mixed, first };
}

export function* placeFeaturesGen(r: EdgeRoute, rng: Rng): Generator<void, Features> {
  const C = cfg();
  const f: Features = { rest: [], kickers: [], megas: [], gantries: [], laybys: [], lightsA: false, lightsB: false };
  const d = r.desc;
  const L = r.L;
  if (isMinor(d.ref.cls)) {
    // R01: country roads / spurs get lay-bys (~every laybyEvery m), nothing else
    const every = CONFIG.highway.country.laybyEvery;
    const stuntBusy: [number, number][] = [];
    if (r.cls === 'country') yield* countryStunts(r, f, stuntBusy);
    if (L > 400 && rng.chance(Math.min(0.9, L / every))) {
      const target = rng.range(0.25, 0.75) * L;
      const side: 1 | -1 = rng.chance(0.5) ? 1 : -1;
      const gr = (s: number) => (yAt(r, s + 6) - yAt(r, s - 6)) / 12;
      // S05-b: never inside a town's main street (parking lanes, sidewalks, welcome boards: ± 60 m)
      let win: [number, number] | null = null;
      try {
        win = TOWN_HOOK.window?.(r) ?? null;
      } catch {
        win = null;
      }
      let best = -1, bestD = Infinity;
      for (let sc = 140; sc < L - 140; sc += 20) {
        if (Math.abs(sc - target) >= bestD) continue;
        if (win && sc + 36 > win[0] - 60 && sc - 36 < win[1] + 60) continue;
        if (stuntBusy.some(([a, b]) => sc + 40 > a && sc - 40 < b)) continue; // R05 parks / kicker pockets
        const kr = kindRange(r, sc - 50, sc + 50);
        if (kr.mixed || kr.first !== K_ROAD || Math.abs(gr(sc)) > 0.06 || straightness(r, sc, 50, 50, 1) > 6) continue;
        best = sc;
        bestD = Math.abs(sc - target);
      }
      if (best >= 0) f.laybys.push({ s0: best - 36, s1: best + 36, side, w: 3.6 });
    }
    yield;
    return f;
  }
  const a2 = halfPavedMax(r.lanes);
  const zoneA = Math.max(r.forkA, r.exitA ? 250 : 0) + 150;
  const zoneB = Math.max(r.forkB, r.exitB ? 250 : 0) + 150;
  const busy: [number, number][] = []; // station ranges already used
  const free = (s0: number, s1: number, pad: number) => {
    const lo = Math.min(s0, s1) - pad, hi = Math.max(s0, s1) + pad;
    if (lo < zoneA || hi > L - zoneB) return false;
    for (const [a, b] of busy) if (hi > a && lo < b) return false;
    return true;
  };
  const occupy = (s0: number, s1: number) => busy.push([Math.min(s0, s1), Math.max(s0, s1)]);
  const grade = (s: number) => (yAt(r, s + 6) - yAt(r, s - 6)) / 12;
  // T5-N08: a Gridlock Gate toll plaza claims its window first (computed from the route alone, memoized on it)
  try {
    const tw = TOLL_HOOK.window?.(r) ?? null;
    if (tw) occupy(tw[0] - 60, tw[1] + 60);
  } catch {
    /* no plaza */
  }

  // ── mega jumps ──
  const g = Math.abs(CONFIG.physics.gravity);
  const forcedMega = r.key === '0,1>0,2';
  const megaP = forcedMega ? 1 : Math.min(0.95, (1.6 * L) / C.megaEvery);
  // (R01-b: no mega jump beside the deck of a mega-bridge 55 m over the sea)
  if (L > 2000 && d.ref.cls !== 'link' && !d.ref.mega && rng.chance(megaP)) {
    const laneW = 8;
    const laneL0 = a2 + 1.6 + laneW / 2;
    const lipDeg = rng.range(19, 24);
    const kickLen = 42;
    const kickH = (kickLen * Math.tan((lipDeg * Math.PI) / 180)) / 2;
    const gap = rng.range(70, 110);
    const landLen = 46;
    const runout = 520;
    const appr = 280;
    const target = rng.range(0.3, 0.7) * L;
    const side0: 1 | -1 = rng.chance(0.5) ? 1 : -1;
    // systematic scan (both carriageways); the valid spot nearest a seeded target wins
    let best: MegaJump | null = null, bestD = Infinity;
    for (let sLip = zoneA + 400; sLip < L - zoneB - 400; sLip += 60) {
      if (Math.abs(sLip - target) >= bestD) continue;
      for (const side of [side0, -side0 as 1 | -1]) {
        const sKick = sLip - kickLen * side;
        const sA = sKick - appr * side;
        const sLand0 = sLip + gap * side, sLand1 = sLand0 + landLen * side;
        const sEnd = sLand1 + runout * side;
        if (!free(sA, sEnd, 120)) continue;
        // drift toward the carriageway is acceptable (barrier / lanes), drift off the outer edge is not
        const [mLo, mHi] = lateralRange(r, sLip, appr + kickLen + 40, gap + landLen + runout, side);
        if (mLo < -2.6 || mHi > 12) continue;
        if (kindRange(r, sA - 60 * side, sEnd).tunnel) continue;
        // landing zone flat or downhill (≤ 1.5 m above the lip)
        let ok = true;
        const yLip = yAt(r, sLip);
        for (let k = 30; k <= gap + landLen + runout && ok; k += 18) if (yAt(r, sLip + k * side) > yLip + 1.5) ok = false;
        if (!ok) continue;
        // canyon (road on a bridge under the gap) or a carved pit
        const gk = kindRange(r, sLip, sLand0);
        const canyon = gk.first === K_BRIDGE && !gk.mixed;
        const landH = Math.max(3, kickH * 0.62);
        best = { side, sA, sKick, sLip, sLand0, sLand1, sEnd, laneL: side * laneL0, laneW, kickH, landH, lipDeg, canyon, pitDepth: 5.5 };
        bestD = Math.abs(sLip - target);
        break;
      }
    }
    if (best) {
      f.megas.push(best);
      occupy(best.sA - 150 * best.side, best.sEnd + 150 * best.side);
    }
  }

  yield;
  // ── rest stops ──
  if (L > 2200 && d.ref.cls !== 'link' && rng.chance(C.restStopChance)) {
    // systematic scan; the valid spot nearest a seeded target wins (deterministic). Full pad first, compact second.
    const target = rng.range(0.3, 0.7) * L;
    const side: 1 | -1 = rng.chance(0.5) ? 1 : -1;
    for (const half of [130, 90]) {
      let best = -1, bestD = Infinity;
      for (let sc = zoneA + half + 90; sc < L - zoneB - half - 90; sc += 45) {
        const s0 = sc - half, s1 = sc + half;
        if (Math.abs(sc - target) >= bestD || !free(s0, s1, 60)) continue;
        const kr = kindRange(r, s0 - 40, s1 + 40);
        if (kr.mixed || kr.first !== K_ROAD) continue;
        let ok = true;
        for (let q = s0; q <= s1 && ok; q += 30) if (Math.abs(grade(q)) > 0.05) ok = false;
        if (!ok || straightness(r, sc, half + 20, half + 20, 1) > 40) continue;
        best = sc;
        bestD = Math.abs(sc - target);
      }
      if (best >= 0) {
        const s0 = best - half, s1 = best + half;
        const near = side === 1 ? d.b : d.a;
        f.rest.push({ id: `rest:${r.key}`, s0, s1, side, lOff: a2 + 0.4, w: 40, name: near.name });
        occupy(s0 - 80, s1 + 80);
        break;
      }
    }
  }

  yield;
  // ── highway kickers: scan for safe straight zones, then pick with seeded spacing ──
  {
    const [gMin, gMax] = C.kickerGap as number[];
    let s = zoneA + rng.range(150, 900);
    for (let slot = 0; slot < 8 && s < L - zoneB; slot++) {
      const variant = rng.int(0, 3);
      const [lenLo, lenHi, degLo, degHi] = variant === 0 ? [18, 24, 12, 14] : variant === 1 ? [14, 20, 12, 15] : variant === 2 ? [12, 16, 13, 17] : [16, 22, 12, 14];
      const len = rng.range(lenLo, lenHi);
      const lipDeg = rng.range(degLo, degHi);
      const th = (lipDeg * Math.PI) / 180;
      const h = (len * Math.tan(th)) / 2;
      const vy = KMAX_SPEED * Math.sin(th);
      const tFly = (vy + Math.sqrt(vy * vy + 2 * g * h)) / g;
      const range = KMAX_SPEED * Math.cos(th) * tFly * 1.08 + 30;
      const side0: 1 | -1 = rng.chance(0.5) ? 1 : -1;
      let found = false;
      const sMax = Math.min(L - zoneB, s + (gMax - gMin) + 700);
      for (let toe = s; toe < sMax && !found; toe += 30) {
        for (const side of [side0, -side0 as 1 | -1]) {
          const lip = toe + len * side;
          featureStats.cand++;
          if (!free(toe - 120 * side, lip + range * side, 30)) {
            featureStats.busy++;
            continue;
          }
          // SAFETY: straight landing zone at turbo range, flat or downhill, no tunnel portals / galleries
          // the car flies straight from the outer lane: the road may bend toward the inner lanes (≈10 m of room to the
          // median) but only a little toward the shoulder / guardrail
          const [latLo, latHi] = lateralRange(r, lip, len + 120, range, side);
          if (latLo < -2.4 || latHi > 7.5) {
            featureStats.lateral++;
            continue;
          }
          if (kindRange(r, toe - 60 * side, lip + range * side).tunnel) {
            featureStats.structure++;
            continue;
          }
          let ok = true;
          const yl = yAt(r, lip);
          for (let k = 20; k <= range && ok; k += 15) if (yAt(r, lip + k * side) > yl + 1.0 + 0.01 * k) ok = false; // flat / downhill (≤ 1 % rise)
          if (!ok) {
            featureStats.climb++;
            continue;
          }
          featureStats.placed++;
          const l = side * (laneStart() + (r.lanes - 0.5) * C.laneW);
          f.kickers.push({ s: toe, side, l, len, h, w: 4.2, lipDeg, variant, range });
          occupy(toe - 120 * side, lip + range * side);
          s = toe + rng.range(gMin, gMax);
          found = true;
          break;
        }
      }
      if (!found) s = sMax;
      yield;
    }
  }

  // ── gantries (destination signs) ──
  {
    const destNames = (nodeKey: string, viaEdge: string): [string, number][] => {
      const node = getNode(nodeKey)!;
      const inc = presentIncident(nodeKey).filter((e) => e.key !== viaEdge);
      if (inc.length === 0) return [[node.name, 0]];
      const frame = nodeFrame(nodeKey);
      const arrive = frame.get(viaEdge)!.dir; // departure dir of our edge at the node = −travel direction
      const out: [string, number][] = [];
      for (const e of inc.slice(0, 2)) {
        const end = frame.get(e.key);
        const far = getNode(otherEnd(e, nodeKey));
        if (!end || !far) continue;
        // turn sign: cross of travel dir (−arrive) and the far node direction
        const tdx = -arrive.x, tdz = -arrive.z;
        const fx = far.x - node.x, fz = far.z - node.z;
        const cr = tdx * fz - tdz * fx;
        const dot = (tdx * fx + tdz * fz) / (len2(fx, fz) || 1);
        const arrow = dot > 0.8 || inc.length === 1 ? 0 : cr > 0 ? 1 : -1;
        out.push([far.name, arrow]);
      }
      if (out.length === 0) out.push([node.name, 0]);
      return out;
    };
    const tryGantry = (s: number, side: 1 | -1, panels: [string, number][]) => {
      for (const dsTry of [0, 60, -60, 140, -140]) {
        const ss = s + dsTry;
        if (ss < 80 || ss > L - 80) continue;
        const kr = kindRange(r, ss - 20, ss + 20);
        if (kr.tunnel) continue;
        let clash = false;
        for (const k of f.kickers) {
          const lo = Math.min(k.s - 60 * k.side, k.s + (k.len + k.range) * k.side), hi = Math.max(k.s - 60 * k.side, k.s + (k.len + k.range) * k.side);
          if (ss > lo && ss < hi) clash = true;
        }
        for (const m of f.megas) {
          const lo = Math.min(m.sA, m.sEnd) - 40, hi = Math.max(m.sA, m.sEnd) + 40;
          if (ss > lo && ss < hi) clash = true;
        }
        if (clash) continue;
        f.gantries.push({ s: ss, side, panels });
        return;
      }
    };
    if (L > 1400) {
      tryGantry(L - 950, 1, destNames(d.b.key, r.key));
      tryGantry(950, -1, destNames(d.a.key, r.key));
    }
    if (L > 4200) {
      tryGantry(L * 0.5 - 300, 1, [[d.b.name, 0]]);
      tryGantry(L * 0.5 + 300, -1, [[d.a.name, 0]]);
    }
  }
  f.lightsA = d.a.kind === 'exit' || r.forkA > 0;
  f.lightsB = d.b.kind === 'exit' || r.forkB > 0;
  void K_ROAD;
  return f;
}

/**
 * R05 · country-road stunts (PURE, own seeded stream so lay-bys keep their old picks): one stunt park on some
 * straight, flat stretches (≈ 1 per PARK.every m of road) and kickers in a shoulder pocket every 2–4 km. Kickers
 * pass the same landing-zone safety check as the highway ones (straight, flat or downhill, no bridge ends / portals
 * / galleries / towns within the run-up + landing range at KC_SPEED).
 */
function* countryStunts(r: EdgeRoute, f: Features, busy: [number, number][]): Generator<void> {
  const L = r.L;
  const S = countryStuntStats;
  const rng = Rng.from(CONFIG.game.seed, hashString(r.key), 5051);
  const hw = halfPavedMax(r.lanes, r.cls);
  let win: [number, number] | null = null;
  try {
    win = TOWN_HOOK.window?.(r) ?? null;
  } catch {
    win = null;
  }
  const clear = (a: number, b: number) => {
    const lo = Math.min(a, b), hi = Math.max(a, b);
    if (lo < 170 || hi > L - 170) return false;
    if (win && hi > win[0] - 80 && lo < win[1] + 80) return false;
    for (const [x, y] of busy) if (hi > x && lo < y) return false;
    return true;
  };
  const occupy = (a: number, b: number) => busy.push([Math.min(a, b), Math.max(a, b)]);
  const roadOnly = (a: number, b: number) => {
    const k = kindRange(r, a, b);
    return !k.mixed && k.first === K_ROAD;
  };

  // ── stunt park ──
  if (L >= 900 && rng.chance(Math.min(0.7, L / PARK.every))) {
    const side: 1 | -1 = rng.chance(0.5) ? 1 : -1;
    const target = rng.range(0.3, 0.7) * L;
    const U = PARK.halfU + 20;
    let tries = 0;
    for (let k = 0; k < L && tries < 28; k += 25) {
      for (const sc of k === 0 ? [target] : [target - k, target + k]) {
        if (!clear(sc - U, sc + U) || !roadOnly(sc - U, sc + U)) continue;
        if (straightness(r, sc, U, U, 1) > 3) continue;
        const y = yAt(r, sc);
        if (Math.abs(yAt(r, sc - PARK.halfU) - y) > 1.4 || Math.abs(yAt(r, sc + PARK.halfU) - y) > 1.4) continue;
        tries++;
        S.parkCand++;
        const i = sampleAt(r, sc);
        const tl = len2(r.tx[i], r.tz[i]) || 1;
        const tx = r.tx[i] / tl, tz = r.tz[i] / tl;
        const ux = tx * side, uz = tz * side;
        const l0 = hw + PARK.gap;
        const ox = r.x[i] - tz * side * l0, oz = r.z[i] + tx * side * l0;
        let ok = true;
        for (const u of [-100, 0, 100]) {
          for (const v of [12, 60, 112]) {
            const px = ox + u * ux - v * uz, pz = oz + u * uz + v * ux;
            const g = H(px, pz);
            const wl = Math.abs(g - y) > 9 ? 0 : waterLevelAt(px, pz, g);
            if (wl === wl) ok = false; // too far off the pad height, or wet
            if (!ok) break;
          }
          if (!ok) break;
        }
        if (tries % 4 === 0) yield;
        if (!ok) {
          S.parkTerrain++;
          continue;
        }
        (f.parks ??= []).push({ id: `park:${r.key}`, s: sc, side, y, ox, oz, ux, uz });
        occupy(sc - U, sc + U);
        S.parks++;
        k = L;
        break;
      }
    }
  }

  // ── kickers in shoulder pockets ──
  const g = Math.abs(CONFIG.physics.gravity);
  let s = rng.range(260, 1500);
  while (s < L - 260) {
    const lipDeg = rng.range(12, 22);
    const h = rng.range(1.2, 3);
    const th = (lipDeg * Math.PI) / 180;
    const len = (2 * h) / Math.tan(th);
    const vy = KC_SPEED * Math.sin(th);
    const tFly = (vy + Math.sqrt(vy * vy + 2 * g * h)) / g;
    const range = KC_SPEED * Math.cos(th) * tFly * 1.08 + 30;
    const variant = rng.int(0, 3);
    const side0: 1 | -1 = rng.chance(0.5) ? 1 : -1;
    let found = false;
    const sMax = Math.min(L - 260, s + 900);
    for (let toe = s; toe < sMax && !found; toe += 30) {
      for (const side of [side0, -side0 as 1 | -1]) {
        const lip = toe + len * side;
        const pA = toe - 120 * side, pB = lip + 12 * side;
        S.cand++;
        if (!clear(pA - 40 * side, lip + range * side)) {
          S.busy++;
          continue;
        }
        if (!roadOnly(pA - 40 * side, lip + range * side)) {
          S.structure++;
          continue;
        }
        const [lo, hi] = lateralRange(r, lip, len + 160, range, side);
        if (lo < -5 || hi > 5) {
          S.lateral++;
          continue;
        }
        let ok = true;
        const yl = yAt(r, lip);
        for (let k = 20; k <= range && ok; k += 15) if (yAt(r, lip + k * side) > yl + 1.0 + 0.01 * k) ok = false;
        if (!ok) {
          S.climb++;
          continue;
        }
        S.placed++;
        f.kickers.push({ s: toe, side, l: side * (hw + 2.2), len, h, w: 3.4, lipDeg, variant, range, pocket: true });
        f.laybys.push({ s0: Math.min(pA, pB), s1: Math.max(pA, pB), side, w: 4.4, kick: true });
        occupy(pA - 40 * side, lip + range * side);
        s = toe + rng.range(2000, 4000);
        found = true;
        break;
      }
    }
    if (!found) s = sMax + 30;
    yield;
  }
}
