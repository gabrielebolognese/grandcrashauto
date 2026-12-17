import type { TownLayout } from './gen';

/**
 * ASK-T6 (Y06 cranes) · where a town's construction site goes. Deterministic per layout + ground: first the end of a
 * cross street (the site continues past the cul-de-sac, gate facing it: the street leads into the yard), then free
 * ground behind / between the lots along the main street (gate facing the street), nearest the square first. A lot
 * is rejected when it covers a building (incl. S04's claimed showroom lots + their hall margin), a kit part, the main
 * street, a cross street, a paved quad, the water tower, the gas station, another road, deep water, or ground that
 * rises more than `MAX_RISE` across it. Sizes shrink 60 × 45 → 28 × 22 before a spot is given up.
 */

export interface TownCraneSite {
  /** ABSOLUTE ground centre, yaw (+Z = gate side), lot size. */
  ax: number;
  az: number;
  yaw: number;
  w: number;
  d: number;
  /** 'street' = past a cul-de-sac, 'lot' = beside the main street. */
  kind: 'street' | 'lot';
}

export interface CraneSiteEnv {
  /** ABSOLUTE ground height (null = unknown → the spot is skipped). */
  ground(ax: number, az: number): number | null;
  /** Deep water at an ABSOLUTE point. */
  water(ax: number, az: number): boolean;
  /** Another road (not this town's main street) within r of an ABSOLUTE point. */
  road(ax: number, az: number, r: number): boolean;
  /** Lots S04 claimed (no building: the showroom hall stands there, keep a wide margin). */
  claimed: readonly number[];
}

const SIZES: readonly [number, number][] = [
  [60, 45],
  [48, 36],
  [38, 28],
  [28, 22],
];
const MAX_RISE = 1.8;
/** Work units since the last yield (1 per candidate, 2 per ground sample: terrain sampling is the costly part). */
let work = 0;

interface ORect {
  x: number;
  z: number;
  hw: number;
  hd: number;
  c: number;
  s: number;
}

/** Local axes: x = (c, −s), z = (s, c) (towns/gen addLot, cranes Site.world). */
function rect(x: number, z: number, w: number, d: number, yaw: number, grow = 0): ORect {
  return { x, z, hw: w / 2 + grow, hd: d / 2 + grow, c: Math.cos(yaw), s: Math.sin(yaw) };
}

function inside(r: ORect, px: number, pz: number, grow = 0): boolean {
  const dx = px - r.x, dz = pz - r.z;
  return Math.abs(dx * r.c - dz * r.s) <= r.hw + grow && Math.abs(dx * r.s + dz * r.c) <= r.hd + grow;
}

function overlap(a: ORect, b: ORect): boolean {
  const dx = b.x - a.x, dz = b.z - a.z;
  for (let k = 0; k < 4; k++) {
    const r = k < 2 ? a : b;
    const ax = k & 1 ? r.s : r.c, az = k & 1 ? r.c : -r.s;
    const ra = a.hw * Math.abs(a.c * ax - a.s * az) + a.hd * Math.abs(a.s * ax + a.c * az);
    const rb = b.hw * Math.abs(b.c * ax - b.s * az) + b.hd * Math.abs(b.s * ax + b.c * az);
    if (Math.abs(dx * ax + dz * az) > ra + rb) return false;
  }
  return true;
}

interface Cand {
  /** Point the gate faces (ABSOLUTE) and the unit direction from it into the site. */
  px: number;
  pz: number;
  nx: number;
  nz: number;
  /** Gap between the facing point and the gate (m). */
  gap: number;
  kind: 'street' | 'lot';
}

/** Sliced: yields every 24 candidates (run it from a ctx.tasks job). */
export function* pickTownCraneSite(L: TownLayout, env: CraneSiteEnv): Generator<void, TownCraneSite | null, void> {
  if (L.site.size !== 'town' || L.site.style === 'stilt') return null;
  const claimed = new Set(env.claimed);
  const lots = L.lots.map((l, i) => rect(l.box.x, l.box.z, l.box.w, l.box.d, l.box.yaw, claimed.has(i) ? 14 : 2));
  const cands: Cand[] = [];
  // 1) past the end of every cross street (bulb r 7.5 + its sidewalk ring)
  for (const sp of L.spurs) {
    const dx = sp[2] - sp[0], dz = sp[3] - sp[1], l = Math.sqrt(dx * dx + dz * dz);
    if (l < 1) continue;
    cands.push({ px: sp[2], pz: sp[3], nx: dx / l, nz: dz / l, gap: 12, kind: 'street' });
  }
  // 2) along the main street, both sides, nearest the square first
  const st = L.street;
  const n = Math.floor(st.length / 3);
  const lat: Cand[] = [];
  for (let k = 2; k < n - 2; k += 4) {
    const x0 = st[(k - 1) * 3], z0 = st[(k - 1) * 3 + 1], x1 = st[(k + 1) * 3], z1 = st[(k + 1) * 3 + 1];
    const tx = x1 - x0, tz = z1 - z0, tl = Math.sqrt(tx * tx + tz * tz);
    if (tl < 1) continue;
    for (const side of [1, -1]) for (const gap of [14, 24, 36, 50]) lat.push({ px: st[k * 3], pz: st[k * 3 + 1], nx: (-tz / tl) * side, nz: (tx / tl) * side, gap, kind: 'lot' });
  }
  const sq = L.square;
  lat.sort((a, b) => (a.px - sq.x) ** 2 + (a.pz - sq.z) ** 2 + a.gap * 30 - ((b.px - sq.x) ** 2 + (b.pz - sq.z) ** 2 + b.gap * 30));
  cands.push(...lat);
  work = 0;
  for (const [w, d] of SIZES) {
    for (const c of cands) {
      if (++work > 60) {
        work = 0;
        yield;
      }
      const off = c.gap + d / 2;
      const cx = c.px + c.nx * off, cz = c.pz + c.nz * off;
      // gate (+Z) faces back toward the street
      const yaw = Math.atan2(-c.nx, -c.nz);
      if (fits(L, lots, cx, cz, yaw, w, d, env)) return { ax: cx, az: cz, yaw, w, d, kind: c.kind };
    }
  }
  return null;
}

function fits(L: TownLayout, lots: ORect[], cx: number, cz: number, yaw: number, w: number, d: number, env: CraneSiteEnv): boolean {
  const r = rect(cx, cz, w, d, yaw);
  const rg = rect(cx, cz, w, d, yaw, 2);
  for (const l of lots) if (overlap(rg, l)) return false;
  for (const p of L.kit) if (inside(r, p.x, p.z, 1.5)) return false;
  const st = L.street;
  for (let k = 0; k + 2 < st.length; k += 3) if (inside(r, st[k], st[k + 1], 9)) return false;
  for (const sp of L.spurs) {
    const len = Math.sqrt((sp[2] - sp[0]) ** 2 + (sp[3] - sp[1]) ** 2);
    const m = Math.max(1, Math.ceil(len / 4));
    for (let k = 0; k <= m; k++) if (inside(r, sp[0] + ((sp[2] - sp[0]) * k) / m, sp[1] + ((sp[3] - sp[1]) * k) / m, 6)) return false;
  }
  for (const s of L.streets) if (inside(r, s.x, s.z, 10)) return false;
  for (const q of L.ground) {
    const p = q.p;
    if (inside(r, (p[0] + p[2] + p[4] + p[6]) / 4, (p[1] + p[3] + p[5] + p[7]) / 4, 0.5)) return false;
    for (let k = 0; k < 8; k += 2) if (inside(r, p[k], p[k + 1], 0.5)) return false;
  }
  if (L.tower && inside(r, L.tower.x, L.tower.z, L.tower.spread + 8)) return false;
  if (L.gas && inside(r, L.gas.x, L.gas.z, 16)) return false;
  if (inside(r, L.square.x, L.square.z, 16)) return false;
  // ground: flat enough, dry, no other road
  const c = r.c, s = r.s;
  let lo = Infinity, hi = -Infinity;
  for (let iz = -2; iz <= 2; iz++)
    for (let ix = -2; ix <= 2; ix++) {
      const lx = (ix / 2) * (w / 2), lz = (iz / 2) * (d / 2);
      const ax = cx + lx * c + lz * s, az = cz - lx * s + lz * c;
      if ((ix & 1) === 0 && (iz & 1) === 0 && env.water(ax, az)) return false;
      work += 2;
      const g = env.ground(ax, az);
      if (g === null || !Number.isFinite(g)) return false;
      if (g < lo) lo = g;
      if (g > hi) hi = g;
      if (hi - lo > MAX_RISE) return false;
    }
  if (env.road(cx, cz, Math.sqrt(w * w + d * d) / 2 + 8)) return false;
  return true;
}
