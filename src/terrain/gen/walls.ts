import { hash2, sstep } from './noise';

/**
 * B19 · Megastructure wastes: the great-wall lattice (PURE, worker-safe, ABSOLUTE metres; no field / biome imports:
 * the def's height() and the live module src/features/biome-mega share it, the biome check is the caller's `accept`).
 *
 *  - Two FAMILIES of straight great lines, ~60° apart (seeded base angle + a seeded 54–66° turn). Line k of a family
 *    lies at the signed offset `k · spacing ± jitter` along the family normal: neighbours 9–14 km apart. Lines of the
 *    two families cross at junctions, where a 4 km junction tower stands (the panels around it are cut).
 *  - A line is cut into PANELS 500 m long (index p along the family direction, t = p · 500 … (p + 1) · 500), each its
 *    own height (3,000 ± 400 m, a smooth wander along the line, 10 m steps), 120 m thick, a buttress (300 m deep, both
 *    faces) every 4th panel (2 km), a seeded gate (40 × 60 m) on ~7 % of the others, a breach (panel missing, both
 *    neighbours broken stumps) on ~1.2 %. A panel exists only where the caller's `accept` says (B19 dominant): walls
 *    end in broken stumps at the biome border.
 *  - Ground shaping helpers for the def: distance to the nearest wall line (`wallLineDist`), square trenches midway
 *    between walls (`trenchCut`), plateau blocks / drained reservoirs on the wall grid (`gridBlock`).
 *
 * Salts 7100+.
 */

export const WALL = {
  /** Mean line spacing (m) and the seeded jitter (±): neighbours 9–14 km apart. */
  spacing: 11500,
  jitter: 1250,
  /** Panel length along the line (m). */
  panel: 500,
  /** Wall thickness (m). */
  thick: 120,
  /** Mean height and its wander (m). */
  h: 3000,
  hVar: 400,
  /** A buttress every n panels (2 km), its depth out of each face (m) and width along the wall (m). */
  buttressEvery: 4,
  buttressDepth: 300,
  buttressW: 150,
  /** Gate opening (m) and chances per panel. */
  gateW: 40,
  gateH: 60,
  gateChance: 0.07,
  breachChance: 0.012,
  /** Junction tower: half size (m) and height (m). */
  towerHalf: 240,
  towerH: 4000,
} as const;

const SALT = 7100;

export interface WallFamily {
  /** Along-line direction (ABSOLUTE x / z, unit). */
  dx: number;
  dz: number;
  /** Line normal (unit): a line is { P : P·n = offset }. */
  nx: number;
  nz: number;
  /** Heading of the direction (deg, 0 = north = −Z, 90 = east). */
  heading: number;
}

let famSeed = NaN;
const FAM: [WallFamily, WallFamily] = [
  { dx: 1, dz: 0, nx: 0, nz: 1, heading: 90 },
  { dx: 1, dz: 0, nx: 0, nz: 1, heading: 90 },
];

/** The two line families of a seed (cached). */
export function wallFamilies(seed: number): readonly [WallFamily, WallFamily] {
  if (famSeed === seed) return FAM;
  famSeed = seed;
  const a0 = hash2(seed, 0, 0, SALT) * Math.PI;
  const a1 = a0 + ((54 + 12 * hash2(seed, 1, 0, SALT)) * Math.PI) / 180;
  for (let f = 0; f < 2; f++) {
    const a = f ? a1 : a0;
    const F = FAM[f];
    F.dx = Math.cos(a);
    F.dz = Math.sin(a);
    F.nx = -F.dz;
    F.nz = F.dx;
    F.heading = ((((Math.atan2(F.dx, -F.dz) * 180) / Math.PI) % 180) + 180) % 180;
  }
  return FAM;
}

/** Signed offset of line k of family f (m along the family normal). */
export function lineOffset(seed: number, f: number, k: number): number {
  return k * WALL.spacing + (hash2(seed, f, k, SALT + 1) - 0.5) * 2 * WALL.jitter;
}

/** Smooth 1D value noise along a line (0..1). */
function along(seed: number, f: number, k: number, t: number, cell: number, salt: number): number {
  const q = t / cell;
  const i = Math.floor(q);
  const u = q - i;
  const a = hash2(seed, f * 977 + k, i, salt);
  const b = hash2(seed, f * 977 + k, i + 1, salt);
  return a + (b - a) * u * u * (3 - 2 * u);
}

/** Height of the wall top at along-position t (m above its base), 10 m steps per panel centre. */
export function wallHeightAt(seed: number, f: number, k: number, t: number): number {
  const v = 0.65 * along(seed, f, k, t, 7000, SALT + 2) + 0.35 * along(seed, f, k, t, 2300, SALT + 3);
  return Math.round((WALL.h + WALL.hVar * (2 * v - 1)) / 10) * 10;
}

/** A panel is a breach (missing) by the seed. */
export function panelBreach(seed: number, f: number, k: number, p: number): boolean {
  return p % WALL.buttressEvery !== 0 && hash2(seed, f * 977 + k, p, SALT + 4) < WALL.breachChance;
}

/** One wall panel (ABSOLUTE). REUSE the object (panelAt fills it). */
export interface WallPanel {
  f: number;
  k: number;
  p: number;
  /** Centre of the panel's base line (ABSOLUTE x / z). */
  ax: number;
  az: number;
  /** Along-line position of the centre (m) and the line offset. */
  t: number;
  off: number;
  dx: number;
  dz: number;
  nx: number;
  nz: number;
  /** Rotation about +Y mapping local +X (the panel's length) onto (dx, dz): atan2(−dz, dx). */
  yaw: number;
  len: number;
  h: number;
  buttress: boolean;
  /** Seeded gate: centre along the panel (m from its centre), NaN = none. */
  gate: number;
  breach: boolean;
  /** Junction-tower cut along the panel (m from its centre): nothing drawn in [cut0, cut1]; NaN = none. */
  cut0: number;
  cut1: number;
  /** ABSOLUTE centre of that junction (NaN = none). */
  jx: number;
  jz: number;
}

export function newPanel(): WallPanel {
  return { f: 0, k: 0, p: 0, ax: 0, az: 0, t: 0, off: 0, dx: 1, dz: 0, nx: 0, nz: 1, yaw: 0, len: WALL.panel, h: WALL.h, buttress: false, gate: NaN, breach: false, cut0: NaN, cut1: NaN, jx: NaN, jz: NaN };
}

/** Fill `out` with panel p of line k of family f. */
export function panelAt(seed: number, f: number, k: number, p: number, out: WallPanel): WallPanel {
  const F = wallFamilies(seed)[f];
  const L = WALL.panel;
  const off = lineOffset(seed, f, k);
  const t = (p + 0.5) * L;
  out.f = f;
  out.k = k;
  out.p = p;
  out.t = t;
  out.off = off;
  out.dx = F.dx;
  out.dz = F.dz;
  out.nx = F.nx;
  out.nz = F.nz;
  out.ax = F.nx * off + F.dx * t;
  out.az = F.nz * off + F.dz * t;
  out.yaw = Math.atan2(-F.dz, F.dx);
  out.len = L;
  out.h = wallHeightAt(seed, f, k, t);
  out.buttress = p % WALL.buttressEvery === 0;
  out.breach = panelBreach(seed, f, k, p);
  const gh = hash2(seed, f * 977 + k, p, SALT + 5);
  out.gate = !out.buttress && gh < WALL.gateChance ? (gh / WALL.gateChance - 0.5) * (L - 160) : NaN;
  // junction with the other family's lines crossing this panel (± the tower half size)
  out.cut0 = out.cut1 = out.jx = out.jz = NaN;
  const g = 1 - f;
  const G = wallFamilies(seed)[g];
  // P(t) · n_g = off·(n_f · n_g) + t·(d_f · n_g)
  const nn = F.nx * G.nx + F.nz * G.nz;
  const dn = F.dx * G.nx + F.dz * G.nz;
  if (Math.abs(dn) > 1e-3) {
    const th = WALL.towerHalf / Math.abs(dn) + WALL.thick;
    const v0 = off * nn + (t - L / 2 - th) * dn;
    const v1 = off * nn + (t + L / 2 + th) * dn;
    const lo = Math.min(v0, v1);
    const hi = Math.max(v0, v1);
    const k0 = Math.floor((lo - WALL.jitter) / WALL.spacing);
    const k1 = Math.ceil((hi + WALL.jitter) / WALL.spacing);
    for (let kk = k0; kk <= k1; kk++) {
      const o = lineOffset(seed, g, kk);
      if (o < lo || o > hi) continue;
      const tc = (o - off * nn) / dn;
      out.cut0 = tc - th - t;
      out.cut1 = tc + th - t;
      out.jx = F.nx * off + F.dx * tc;
      out.jz = F.nz * off + F.dz * tc;
      break;
    }
  }
  if (Number.isFinite(out.cut0)) out.gate = NaN;
  return out;
}

/** Panel key (stable string): `f.k.p`. */
export const panelKey = (f: number, k: number, p: number): string => `${f}.${k}.${p}`;

/**
 * Every (family, line, panel) whose base segment touches an ABSOLUTE rectangle: pushes [f, k, p] triples into `out`
 * (flat number array, cleared first). Cheap (no accept): the caller filters by biome.
 */
export function panelsInRect(seed: number, minX: number, minZ: number, maxX: number, maxZ: number, out: number[]): number[] {
  out.length = 0;
  const fams = wallFamilies(seed);
  const L = WALL.panel;
  const S = WALL.spacing;
  const pad = WALL.thick;
  for (let f = 0; f < 2; f++) {
    const F = fams[f];
    // offsets range: project the rectangle corners on the normal
    let vmin = Infinity;
    let vmax = -Infinity;
    let tmin = Infinity;
    let tmax = -Infinity;
    for (let c = 0; c < 4; c++) {
      const x = c & 1 ? maxX : minX;
      const z = c & 2 ? maxZ : minZ;
      const v = x * F.nx + z * F.nz;
      const u = x * F.dx + z * F.dz;
      if (v < vmin) vmin = v;
      if (v > vmax) vmax = v;
      if (u < tmin) tmin = u;
      if (u > tmax) tmax = u;
    }
    const k0 = Math.floor((vmin - pad - WALL.jitter) / S);
    const k1 = Math.ceil((vmax + pad + WALL.jitter) / S);
    for (let k = k0; k <= k1; k++) {
      const o = lineOffset(seed, f, k);
      if (o < vmin - pad || o > vmax + pad) continue;
      // clip the line { n·P = o } to the rectangle: t range (Liang–Barsky on the parametrisation P = n·o + d·t)
      let t0 = tmin - L;
      let t1 = tmax + L;
      const px = F.nx * o;
      const pz = F.nz * o;
      if (Math.abs(F.dx) > 1e-9) {
        const a = (minX - pad - px) / F.dx;
        const b = (maxX + pad - px) / F.dx;
        t0 = Math.max(t0, Math.min(a, b));
        t1 = Math.min(t1, Math.max(a, b));
      } else if (px < minX - pad || px > maxX + pad) continue;
      if (Math.abs(F.dz) > 1e-9) {
        const a = (minZ - pad - pz) / F.dz;
        const b = (maxZ + pad - pz) / F.dz;
        t0 = Math.max(t0, Math.min(a, b));
        t1 = Math.min(t1, Math.max(a, b));
      } else if (pz < minZ - pad || pz > maxZ + pad) continue;
      if (t1 < t0) continue;
      const p0 = Math.floor(t0 / L);
      const p1 = Math.floor(t1 / L);
      for (let p = p0; p <= p1; p++) out.push(f, k, p);
    }
  }
  return out;
}

/** A junction of two great lines (ABSOLUTE). */
export interface WallJunction {
  ax: number;
  az: number;
  k0: number;
  k1: number;
}

/** Junctions (line crossings) inside an ABSOLUTE rectangle (no accept: the caller checks the biome at ax / az). */
export function junctionsInRect(seed: number, minX: number, minZ: number, maxX: number, maxZ: number, out: WallJunction[]): WallJunction[] {
  out.length = 0;
  const [A, B] = wallFamilies(seed);
  const S = WALL.spacing;
  const range = (F: WallFamily): [number, number] => {
    let lo = Infinity;
    let hi = -Infinity;
    for (let c = 0; c < 4; c++) {
      const v = (c & 1 ? maxX : minX) * F.nx + (c & 2 ? maxZ : minZ) * F.nz;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    return [Math.floor((lo - WALL.jitter) / S), Math.ceil((hi + WALL.jitter) / S)];
  };
  const [a0, a1] = range(A);
  const [b0, b1] = range(B);
  const det = A.nx * B.nz - A.nz * B.nx;
  if (Math.abs(det) < 1e-6) return out;
  for (let i = a0; i <= a1; i++) {
    const oa = lineOffset(seed, 0, i);
    for (let j = b0; j <= b1; j++) {
      const ob = lineOffset(seed, 1, j);
      // solve P·nA = oa, P·nB = ob
      const x = (oa * B.nz - ob * A.nz) / det;
      const z = (A.nx * ob - B.nx * oa) / det;
      if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
      out.push({ ax: x, az: z, k0: i, k1: j });
    }
  }
  return out;
}

/** A gate through a wall (ABSOLUTE): centre on the base line, the wall's direction, opening size. For R01 routing. */
export interface WallGate {
  ax: number;
  az: number;
  /** Along the wall (unit) and through it (the normal). */
  dx: number;
  dz: number;
  nx: number;
  nz: number;
  w: number;
  h: number;
  key: string;
}

const _gp = newPanel();
const _gl: number[] = [];

/**
 * R01: the seeded wall gates inside an ABSOLUTE rectangle (roads may route through them: a road crossing a wall
 * anywhere else hits concrete unless the live module cuts a road gate there). `accept(ax, az)` = the wall exists there
 * (B19 dominant; omit to list every lattice gate).
 */
export function wallGatesInRect(seed: number, minX: number, minZ: number, maxX: number, maxZ: number, out: WallGate[], accept?: (ax: number, az: number) => boolean): WallGate[] {
  out.length = 0;
  panelsInRect(seed, minX, minZ, maxX, maxZ, _gl);
  for (let i = 0; i < _gl.length; i += 3) {
    const P = panelAt(seed, _gl[i], _gl[i + 1], _gl[i + 2], _gp);
    if (P.breach || !Number.isFinite(P.gate)) continue;
    const x = P.ax + P.dx * P.gate;
    const z = P.az + P.dz * P.gate;
    if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
    if (accept && !accept(x, z)) continue;
    out.push({ ax: x, az: z, dx: P.dx, dz: P.dz, nx: P.nx, nz: P.nz, w: WALL.gateW, h: WALL.gateH, key: panelKey(P.f, P.k, P.p) });
  }
  return out;
}

// ─────────────────────────────── ground shaping (the def) ───────────────────────────────

/** Last `wallLineDist`: the family / line of the nearest wall line and the along-position there. */
export const WALL_HIT = { f: 0, k: 0, t: 0, signed: 0 };

/** Distance (m) from an ABSOLUTE point to the nearest wall line of either family (lattice only, no biome). O(1). */
export function wallLineDist(seed: number, ax: number, az: number): number {
  const fams = wallFamilies(seed);
  let best = Infinity;
  for (let f = 0; f < 2; f++) {
    const F = fams[f];
    const v = ax * F.nx + az * F.nz;
    const kc = Math.round(v / WALL.spacing);
    for (let k = kc - 1; k <= kc + 1; k++) {
      const s = v - lineOffset(seed, f, k);
      const d = s < 0 ? -s : s;
      if (d < best) {
        best = d;
        WALL_HIT.f = f;
        WALL_HIT.k = k;
        WALL_HIT.signed = s;
        WALL_HIT.t = ax * F.dx + az * F.dz;
      }
    }
  }
  return best;
}

/** Trench of the last `trenchCut`: 0..1 inside (floor), its half width (m). */
export const TRENCH = { inside: 0, half: 0, wall: 0 };

/**
 * Square trenches midway between wall lines (≈ 45 % of the gaps, in 6 km runs with gaps): carve depth (m, ≥ 0) at an
 * ABSOLUTE point. 200 m deep, 150–400 m wide, near-vertical 14 m risers.
 */
export function trenchCut(seed: number, ax: number, az: number, depth = 200): number {
  const fams = wallFamilies(seed);
  TRENCH.inside = 0;
  TRENCH.wall = 0;
  let cut = 0;
  for (let f = 0; f < 2; f++) {
    const F = fams[f];
    const v = ax * F.nx + az * F.nz;
    const k = Math.floor(v / WALL.spacing);
    // midway between line k and k + 1
    const mid = 0.5 * (lineOffset(seed, f, k) + lineOffset(seed, f, k + 1));
    if (hash2(seed, f, k, SALT + 10) > 0.45) continue;
    const half = 75 + 125 * hash2(seed, f, k, SALT + 11);
    const s = v - mid;
    const d = s < 0 ? -s : s;
    if (d > half + 16) continue;
    // runs along the line: 6 km cells, ~60 % dug, square ends
    const t = ax * F.dx + az * F.dz;
    const RUN = 6000;
    const c = Math.floor(t / RUN);
    if (hash2(seed, f * 991 + k, c, SALT + 12) > 0.6) continue;
    const e0 = 300 + 900 * hash2(seed, f * 991 + k, c, SALT + 13);
    const e1 = 300 + 900 * hash2(seed, f * 991 + k, c, SALT + 14);
    const lt = t - c * RUN;
    const endD = Math.min(lt - e0, RUN - e1 - lt);
    if (endD < -16) continue;
    const across = 1 - sstep(half, half + 14, d);
    const ends = sstep(-14, 0, endD);
    const k01 = across * ends;
    if (k01 * depth > cut) {
      cut = k01 * depth;
      TRENCH.inside = k01;
      TRENCH.half = half;
      TRENCH.wall = k01 > 0.02 && k01 < 0.98 ? 1 : 0;
    }
  }
  return cut;
}

/** Last `gridBlock`: kind 0 plain · 1 plateau · 2 reservoir, its 0..1 weight, the cell indices. */
export const BLOCK = { kind: 0, w: 0, i: 0, j: 0, level: 0 };

/**
 * Plateau blocks and drained reservoirs on the wall grid (family 0's frame, 2.4 km cells, 150 m streets between
 * them): height offset (m) at an ABSOLUTE point. Plateaus 60–240 m (dead flat, 30 m risers), reservoirs 36 m deep with
 * 90 m sloped concrete sides.
 */
export function gridBlock(seed: number, ax: number, az: number): number {
  const F = wallFamilies(seed)[0];
  const u = ax * F.dx + az * F.dz;
  const v = ax * F.nx + az * F.nz;
  const B = 2400;
  const i = Math.floor(u / B);
  const j = Math.floor(v / B);
  BLOCK.kind = 0;
  BLOCK.w = 0;
  BLOCK.i = i;
  BLOCK.j = j;
  BLOCK.level = 0;
  const h = hash2(seed, i, j, SALT + 20);
  if (h >= 0.4) return 0;
  const lu = u - i * B;
  const lv = v - j * B;
  const edge = Math.min(lu, B - lu, lv, B - lv) - 150; // m inside the block (streets 150 m each side)
  if (h < 0.33) {
    const level = (1 + Math.floor(hash2(seed, i, j, SALT + 21) * 4)) * 60;
    const w = sstep(0, 30, edge);
    BLOCK.kind = 1;
    BLOCK.w = w;
    BLOCK.level = level;
    return level * w;
  }
  const w = sstep(0, 90, edge);
  BLOCK.kind = 2;
  BLOCK.w = w;
  BLOCK.level = -36;
  return -36 * w;
}

// ─────────────────────────────── arcologies (W04 giant models of the def) ───────────────────────────────

/** Arcology dimensions per W04 model key (the def builds the giant models, the live module the near ones: tiers,
 *  tier-stack height H, base half-size R, model height incl. the antenna crown). */
export const ARCOLOGY: Record<string, { tiers: number; H: number; R: number; height: number }> = {
  megaArcology: { tiers: 8, H: 1500, R: 620, height: 1500 * 1.12 },
  megaArcologyTall: { tiers: 10, H: 2000, R: 700, height: 2000 * 1.12 },
};
/** W04 draws the arcologies only beyond this (m; × 0.75 on low): the live module builds them nearer. */
export const ARCOLOGY_PROXY = 6000;
