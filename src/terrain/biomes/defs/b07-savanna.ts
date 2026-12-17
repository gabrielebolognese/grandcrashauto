import { BIOME, SURF } from '../../gen/codes';
import { hash2, mix, sstep } from '../../gen/noise';
import { rgb, type RGB } from '../../gen/relief';
import { defineBiome } from '../define';
import type { GenSample, ModelPart, ShadeIn, ShadeOut } from '../types';

/**
 * B07 · Savanna · ring 1 (dramatic), south-east. An ocean of golden grass on a flat plain (60–180 m, 25 m swells)
 * under the biggest sky in the game: lone flat-topped acacias and loose groves, fat baobabs on the rises, red termite
 * chimneys, granite KOPJES (piles of 3–9 rounded boulders 6–20 m, one per ~1.5 km²) and the ESCARPMENT (a 300 m step
 * along a seeded line per 20 km cell, a ~70° face). One wide shallow river per ~10 km (rivers × 0.8), waterholes (lakes
 * × 1.5, muddy green water), green flush along the water, red earth patches. Safari lodges (thatched hall + 8 huts + a
 * deck on stilts), ranger stations with a 25 m water tower. Live module: src/features/biome-savanna (dust devils, the
 * great crossing at the ford, Lion Rock, waterhole herds via C05).
 * Pure helpers exported for the live module: `kopjeAt`, `escarpmentAt`, `savannaPlain`, `herdZonesInRect`.
 */

const PAL = {
  gold: 0xd9b45a,
  dry: 0xc9a24a,
  pale: 0xe6cf8a,
  flush: 0x9fae4f,
  redEarth: 0xb5653a,
  acaciaLeaf: 0x6f8f3e,
  acaciaBark: 0x5a4632,
  baobab: 0xa08a74,
  termite: 0xb0703f,
  granite: 0xa8998a,
  thatch: 0xc8a46a,
};

// ─────────────────────────────── shapes (pure) ───────────────────────────────

export const SAVANNA = {
  kopje: { cell: 1225, chance: 0.55, salt: 7101, reach: 75 },
  esc: { cell: 20000, chance: 0.75, salt: 7121, height: 300, half: 55, len: 7000, fade: 2500 },
  lion: { cell: 24000, chance: 0.85, salt: 7141, R: 130, H: 140 },
} as const;

/** Lion Rock site of a 24 km cell (ABSOLUTE centre, summit height above the plain) or null. Pure. */
export function lionRockCell(i: number, j: number, seed: number): { x: number; z: number; H: number; R: number } | null {
  const L = SAVANNA.lion;
  if (hash2(seed, i, j, L.salt) >= L.chance) return null;
  return {
    x: (i + 0.25 + 0.5 * hash2(seed, i, j, L.salt + 1)) * L.cell,
    z: (j + 0.25 + 0.5 * hash2(seed, i, j, L.salt + 2)) * L.cell,
    H: L.H * (0.9 + 0.2 * hash2(seed, i, j, L.salt + 3)),
    R: L.R,
  };
}

/** Last `lionRockAt` call: 0..1 on the rock. */
export const LION = { on: 0 };

/**
 * Lion Rock (m added): per 24 km cell a 140 m granite dome (R 130 m, lobed) with three shoulder boulders, the kopje
 * of kopjes. The live module balances a Y03 giant boulder on its shoulder.
 */
export function lionRockAt(ax: number, az: number, seed: number): number {
  const L = SAVANNA.lion;
  const s = lionRockCell(Math.floor(ax / L.cell), Math.floor(az / L.cell), seed);
  LION.on = 0;
  if (!s) return 0;
  const dx = ax - s.x;
  const dz = az - s.z;
  const d2 = dx * dx + dz * dz;
  if (d2 > 260 * 260) return 0;
  const a = Math.atan2(dz, dx);
  const R = s.R * (1 + 0.12 * Math.sin(a * 3 + 1.1) + 0.06 * Math.sin(a * 7 - 0.4));
  const q = Math.sqrt(d2) / R;
  let h = q < 1 ? s.H * Math.pow(1 - q * q, 0.62) : 0;
  for (let b = 0; b < 3; b++) {
    const ba = hash2(seed, b, 0, L.salt + 9) * Math.PI * 2;
    const br = R * (0.95 + 0.25 * hash2(seed, b, 1, L.salt + 9));
    const bR = 45 + 25 * hash2(seed, b, 2, L.salt + 9);
    const ex = dx - Math.cos(ba) * br;
    const ez = dz - Math.sin(ba) * br;
    const bq = (ex * ex + ez * ez) / (bR * bR);
    if (bq < 1) h = Math.max(h, bR * 1.1 * Math.sqrt(1 - bq));
  }
  LION.on = sstep(2, 10, h);
  return h;
}

/** Last `kopjeAt` call: 0..1 how much the point is on boulder rock; ABSOLUTE centre of that kopje. */
export const KOPJE = { on: 0, cx: 0, cz: 0, size: 0 };

/**
 * Kopje height (m) at an ABSOLUTE point: per 1225 m cell (chance 0.55) a pile of 3–9 rounded granite boulders
 * (domes 6–20 m radius, some stacked on their neighbours), within ~75 m of the jittered centre.
 */
export function kopjeAt(ax: number, az: number, seed: number): number {
  const K = SAVANNA.kopje;
  const ci = Math.floor(ax / K.cell);
  const cj = Math.floor(az / K.cell);
  let best = 0;
  KOPJE.on = 0;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const i = ci + di;
      const j = cj + dj;
      if (hash2(seed, i, j, K.salt) >= K.chance) continue;
      const cx = (i + 0.2 + 0.6 * hash2(seed, i, j, K.salt + 1)) * K.cell;
      const cz = (j + 0.2 + 0.6 * hash2(seed, i, j, K.salt + 2)) * K.cell;
      const dx0 = ax - cx;
      const dz0 = az - cz;
      if (dx0 * dx0 + dz0 * dz0 > K.reach * K.reach) continue;
      const n = 3 + Math.floor(hash2(seed, i, j, K.salt + 3) * 7);
      let h = 0;
      for (let b = 0; b < n; b++) {
        const a = hash2(seed, i, j, K.salt + 10 + b) * Math.PI * 2;
        const rr = b === 0 ? 0 : 8 + 26 * hash2(seed, i, j, K.salt + 30 + b);
        const R = 6 + 14 * hash2(seed, i, j, K.salt + 50 + b) * (b === 0 ? 1 : 0.85);
        const bx = cx + Math.cos(a) * rr;
        const bz = cz + Math.sin(a) * rr;
        const dx = ax - bx;
        const dz = az - bz;
        const q = (dx * dx + dz * dz) / (R * R);
        if (q >= 1) continue;
        // a dome a little taller than wide, stacked boulders sit on a third of the first one's height
        const lift = b > 0 && b % 3 === 0 ? R * 0.55 : 0;
        const d = R * (0.8 + 0.3 * hash2(seed, i, j, K.salt + 70 + b)) * Math.sqrt(1 - q) + lift * (1 - q);
        if (d > h) h = d;
      }
      if (h > best) {
        best = h;
        KOPJE.on = sstep(1.5, 5, h);
        KOPJE.cx = cx;
        KOPJE.cz = cz;
        KOPJE.size = n;
      }
    }
  }
  return best;
}

/** Last `escarpmentAt` call: 0..1 on the step's face; signed distance across the line (m, > 0 = the high side). */
export const ESC = { face: 0, v: 0, top: 0 };

/** The escarpment step (m added) at an ABSOLUTE point: a 300 m rise along a seeded 14 km line per 20 km cell. */
export function escarpmentAt(ax: number, az: number, seed: number, n: { n(x: number, y: number): number }): number {
  const E = SAVANNA.esc;
  const ci = Math.floor(ax / E.cell);
  const cj = Math.floor(az / E.cell);
  let best = 0;
  ESC.face = 0;
  ESC.v = -1e9;
  ESC.top = 0;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const i = ci + di;
      const j = cj + dj;
      if (hash2(seed, i, j, E.salt) >= E.chance) continue;
      const px = (i + 0.25 + 0.5 * hash2(seed, i, j, E.salt + 1)) * E.cell;
      const pz = (j + 0.25 + 0.5 * hash2(seed, i, j, E.salt + 2)) * E.cell;
      const th = hash2(seed, i, j, E.salt + 3) * Math.PI;
      const c = Math.cos(th);
      const s = Math.sin(th);
      const dx = ax - px;
      const dz = az - pz;
      const u = dx * c + dz * s;
      const au = Math.abs(u);
      if (au > E.len) continue;
      const along = 1 - sstep(E.len - E.fade, E.len, au);
      // the line wobbles (bays and spurs), the face is ~110 m wide
      const v = -dx * s + dz * c + 160 * n.n(u / 1800 + i * 3.1, j * 1.7) + 40 * n.n(u / 300 + 5.5, i - j);
      if (v < -E.half * 1.2) continue;
      const H = E.height * (0.8 + 0.4 * hash2(seed, i, j, E.salt + 4)) * along;
      const step = H * sstep(-E.half, E.half, v);
      if (step > best) {
        best = step;
        ESC.face = (1 - sstep(E.half * 0.6, E.half * 1.1, Math.abs(v))) * along;
        ESC.v = v;
        ESC.top = H;
      }
    }
  }
  return best;
}

/** The plain's floor (m): 50–140 m, broad 25 m swells. */
export function savannaPlain(g: GenSample): number {
  const n = g.n;
  return 95 + 45 * n.fbm(g.wx / 9000 + 3.7, g.wz / 9000 - 8.1, 3) + 25 * n.fbm(g.ax / 1400 + 1.3, g.az / 1400 + 6.2, 3);
}

/** Savanna land: the flat plain + kopjes + the escarpment, eased down to the coasts and the city flats. */
export function savannaHeight(g: GenSample): number {
  const n = g.n;
  let h = savannaPlain(g) + 2.2 * n.fbm(g.ax / 90 + 7.7, g.az / 90 - 2.2, 2);
  const fade = sstep(200, 2500, g.c) * sstep(1500, 5000, g.flat);
  if (fade > 0) {
    const esc = escarpmentAt(g.ax, g.az, g.seed, n);
    // the high side carries its own gentle relief
    h += esc * fade + (esc > 1 ? sstep(SAVANNA.esc.half, SAVANNA.esc.half * 4, ESC.v) * 12 * n.n(g.ax / 700, g.az / 700) : 0);
    h += Math.max(kopjeAt(g.ax, g.az, g.seed), lionRockAt(g.ax, g.az, g.seed)) * fade;
  } else {
    KOPJE.on = 0;
    ESC.face = 0;
  }
  const plate = sstep(0, 2000, g.c) * sstep(300, 3000, g.flat);
  return 1 + (h - 1) * plate;
}

// ─────────────────────────────── ground ───────────────────────────────

const C = {
  gold: rgb(PAL.gold),
  dry: rgb(PAL.dry),
  pale: rgb(PAL.pale),
  flush: rgb(PAL.flush),
  red: rgb(PAL.redEarth),
  granite: rgb(PAL.granite),
  graniteDark: rgb(0x8a7c70),
  scarp: rgb(0x9a6a4a),
  scarpDark: rgb(0x7a5038),
  mud: rgb(0x7a6040),
};
let cr = 0;
let cg = 0;
let cb = 0;
function blend(c: RGB, t: number): void {
  if (t <= 0) return;
  const k = t > 1 ? 1 : t;
  cr += (c[0] - cr) * k;
  cg += (c[1] - cg) * k;
  cb += (c[2] - cb) * k;
}

/** Golden / dry / pale grass, green flush by the water, red earth patches, granite kopjes, the escarpment's red rock. */
export function savannaShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  const ax = g.ax;
  const az = g.az;
  const t = n.n(ax / 380 + 2.1, az / 380 - 4.4);
  cr = mix(C.gold[0], C.dry[0], 0.5 + 0.5 * t);
  cg = mix(C.gold[1], C.dry[1], 0.5 + 0.5 * t);
  cb = mix(C.gold[2], C.dry[2], 0.5 + 0.5 * t);
  blend(C.pale, sstep(0.2, 0.6, n.n(ax / 120 - 1.7, az / 120 + 3.9)) * 0.45);
  // a faint streak of wind-combed grass
  blend(C.dry, sstep(0.55, 0.85, n.n(ax / 40 + 9.1, az / 14 - 2.2)) * 0.25);
  let cover: number = BIOME.savanna;
  let surf: number = SURF.grass;
  // green flush along the rivers and round the waterholes
  const riv = 1 - sstep(25, 260, g.river);
  const lk = Number.isFinite(s.lake) ? 1 - sstep(1, 6, s.h - s.lake) : 0;
  const wet = Math.max(riv, lk);
  if (wet > 0.02) {
    blend(C.flush, wet * 0.75);
    blend(C.mud, (1 - sstep(0.5, 2.5, Number.isFinite(s.lake) ? s.h - s.lake : 9)) * 0.7);
  }
  // red earth: bare patches, game trails
  const red = sstep(0.38, 0.62, n.n(ax / 210 + 6.6, az / 210 - 0.9)) * 0.6 + sstep(0.82, 0.92, n.n(ax / 25 + 1.1, az / 25 + 4.4)) * 0.4;
  if (red > 0.02) {
    blend(C.red, red * (1 - wet));
    if (red > 0.55) surf = SURF.dirt;
  }
  // kopjes: rounded granite, darker in the cracks
  const kop = Math.max(kopjeAt(ax, az, g.seed), lionRockAt(ax, az, g.seed));
  if (kop > 0.5) {
    const k = sstep(0.5, 3.5, kop) * (0.55 + 0.45 * (1 - sstep(0.75, 0.97, s.ny)));
    const crack = sstep(0.6, 0.9, n.n(ax / 6 + 3.3, az / 6 - 7.1));
    const gr = mix(C.granite[0], C.graniteDark[0], crack * 0.6);
    const gg = mix(C.granite[1], C.graniteDark[1], crack * 0.6);
    const gb = mix(C.granite[2], C.graniteDark[2], crack * 0.6);
    cr += (gr - cr) * k;
    cg += (gg - cg) * k;
    cb += (gb - cb) * k;
    if (k > 0.5) {
      cover = BIOME.rock;
      surf = SURF.rock;
    }
  }
  // the escarpment face and any steep ground: banded red-brown rock
  const steep = 1 - sstep(0.55, 0.82, s.ny);
  if (steep > 0.02 && kop <= 0.5) {
    const band = 0.5 + 0.5 * Math.cos(s.h / 22 + 1.3 * n.n(ax / 400, az / 400));
    const rr = mix(C.scarp[0], C.scarpDark[0], band * 0.6);
    const rg = mix(C.scarp[1], C.scarpDark[1], band * 0.6);
    const rb = mix(C.scarp[2], C.scarpDark[2], band * 0.6);
    cr += (rr - cr) * steep;
    cg += (rg - cg) * steep;
    cb += (rb - cb) * steep;
    if (steep > 0.55) {
      cover = BIOME.rock;
      surf = SURF.rock;
    }
  }
  out.r = cr;
  out.g = cg;
  out.b = cb;
  out.cover = cover;
  out.surf = surf;
}

// ─────────────────────────────── scatter masks (pure) ───────────────────────────────

const notKopje = (g: GenSample): number => {
  kopjeAt(g.ax, g.az, g.seed);
  lionRockAt(g.ax, g.az, g.seed);
  return (1 - KOPJE.on) * (1 - LION.on);
};
const dryLand = (g: GenSample): number => sstep(15, 60, g.river);
/** Acacias: loose groves (fbm 500 m) + lone trees everywhere. */
const acaciaMask = (g: GenSample, _h: number, _ny: number) => (0.22 + 0.78 * sstep(0.12, 0.45, g.n.n(g.ax / 500 + 4.4, g.az / 500 - 1.7))) * notKopje(g) * dryLand(g);
/** Baobabs on the rises (above the local plain). */
const baobabMask = (g: GenSample, h: number, _ny: number) => sstep(4, 18, h - savannaPlain(g)) * notKopje(g) * dryLand(g) + 0.15;
const grassMask = (g: GenSample, _h: number, _ny: number) => (0.55 + 0.45 * sstep(-0.3, 0.3, g.n.n(g.ax / 160 - 2.2, g.az / 160 + 8.8))) * notKopje(g);
const thornMask = (g: GenSample, _h: number, _ny: number) => (0.3 + 0.7 * sstep(0.1, 0.5, g.n.n(g.ax / 260 + 7.3, g.az / 260 + 1.1))) * notKopje(g);
const termiteMask = (g: GenSample, _h: number, _ny: number) => sstep(-0.2, 0.3, g.n.n(g.ax / 600 - 3.1, g.az / 600 + 2.4)) * notKopje(g) * dryLand(g);
/** Boulders on and around the kopjes, a few loose ones under the escarpment. */
const boulderMask = (g: GenSample, _h: number, ny: number) => {
  const k = kopjeAt(g.ax, g.az, g.seed);
  const near = k > 0.2 ? 1 : 0;
  return Math.max(near * 0.9, (1 - sstep(0.75, 0.92, ny)) * 0.5);
};
const flushMask = (g: GenSample, _h: number, _ny: number) => (1 - sstep(30, 180, g.river)) * notKopje(g);
const lodgeAccept = (g: GenSample, h: number) => g.river > 120 && g.river < 900 && notKopje(g) > 0.99 && h > 8;
const rangerAccept = (g: GenSample, h: number) => g.river > 200 && notKopje(g) > 0.99 && h > 8 && g.n.n(g.ax / 3000 + 2.2, g.az / 3000 - 6.6) > 0;

// ─────────────────────────────── models ───────────────────────────────

/** Tall grass clump: a fan of thin golden blades with seed heads. */
function grassParts(): ModelPart[] {
  const parts: ModelPart[] = [];
  const N = 9;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2 + 0.4 * Math.sin(i * 2.3);
    const tilt = 0.12 + 0.22 * ((i * 7) % 5) / 5;
    const L = 1.1 + 0.5 * Math.cos(i * 1.9);
    parts.push({ prim: 'cone', size: [0.05, L], at: [Math.cos(a) * 0.12, 0, Math.sin(a) * 0.12], rot: [Math.sin(a) * tilt, 0, -Math.cos(a) * tilt], color: i % 3 === 0 ? 0xe6cf8a : i % 3 === 1 ? 0xd9b45a : 0xc9a24a, seg: 3, minor: i >= 6 });
  }
  parts.push({ prim: 'blob', size: [0.3, 0.2, 0.3], at: [0, 0.12, 0], color: 0xb8964a });
  return parts;
}

function thornParts(): ModelPart[] {
  return [
    { prim: 'blob', size: [1.2, 0.75, 1.1], at: [0, 0.75, 0], color: 0x7a8248, jitter: 0.45 },
    { prim: 'blob', size: [0.85, 0.6, 0.8], at: [0.75, 0.55, 0.3], color: 0x6a7440, jitter: 0.45 },
    { prim: 'blob', size: [0.7, 0.5, 0.7], at: [-0.6, 0.5, -0.4], color: 0x8a8e54, jitter: 0.4, minor: true },
    { prim: 'cyl', size: [0.05, 0.08, 0.6], color: 0x4a3a2a, seg: 3 },
  ];
}

function bonesParts(): ModelPart[] {
  const B = 0xf0e8d8;
  return [
    { prim: 'blob', size: [0.32, 0.22, 0.4], at: [0, 0.18, 0], color: B },
    { prim: 'cyl', size: [0.05, 0.05, 0.9], at: [0.3, 0.05, 0.1], rot: [0, 0, 1.45], color: 0xe8dcc8, seg: 4 },
    { prim: 'torus', size: [0.35, 0.04], at: [-0.3, 0.12, -0.25], rot: [1.3, 0.4, 0], color: B, seg: 8 },
    { prim: 'torus', size: [0.33, 0.04], at: [-0.42, 0.12, -0.12], rot: [1.3, 0.4, 0], color: 0xe8dcc8, seg: 8, minor: true },
    // horns
    { prim: 'cone', size: [0.05, 0.5], at: [0.12, 0.3, 0.2], rot: [0.9, 0, -0.5], color: 0x3a3028, seg: 4, minor: true },
  ];
}

function hutParts(): ModelPart[] {
  return [
    { prim: 'cyl', size: [2.3, 2.4, 2.4], color: 0xd8bc94, seg: 10 },
    { prim: 'box', size: [0.9, 1.7, 0.1], at: [0, 0.85, 2.33], color: 0x4a3a2a },
    { prim: 'cone', size: [3.3, 2.9], at: [0, 2.3, 0], color: PAL.thatch, seg: 10 },
    { prim: 'cone', size: [0.5, 0.6], at: [0, 5.1, 0], color: 0xa8864e, seg: 6, minor: true },
  ];
}

function waterTowerParts(): ModelPart[] {
  const parts: ModelPart[] = [];
  for (let k = 0; k < 4; k++) {
    const sx = k & 1 ? 1 : -1;
    const sz = k & 2 ? 1 : -1;
    parts.push({ prim: 'cyl', size: [0.16, 0.22, 20.5], at: [sx * 2.2, 0, sz * 2.2], rot: [sz * 0.05, 0, -sx * 0.05], color: 0x8a6a4a, seg: 4 });
  }
  for (const y of [6, 12, 17]) parts.push({ prim: 'box', size: [4.4 - y * 0.05, 0.12, 4.4 - y * 0.05], at: [0, y, 0], color: 0x7a5a3a, minor: true });
  parts.push({ prim: 'cyl', size: [2.7, 2.7, 4], at: [0, 20, 0], color: 0x9aa0a4, seg: 12 });
  parts.push({ prim: 'cone', size: [2.9, 1.1], at: [0, 24, 0], color: 0x7a8084, seg: 12 });
  parts.push({ prim: 'box', size: [3.2, 1.0, 0.06], at: [0, 22, 2.72], color: 0xb84a32, minor: true });
  return parts;
}

function rangerParts(): ModelPart[] {
  return [
    { prim: 'box', size: [8, 3, 5], at: [0, 1.5, 0], color: 0xd8c8a4 },
    { prim: 'box', size: [9, 0.3, 6], at: [0, 3.15, 0], color: 0x6a7448 },
    { prim: 'box', size: [1, 2, 0.1], at: [-1.8, 1, 2.52], color: 0x3a3028 },
    { prim: 'box', size: [2.2, 1, 0.1], at: [1.8, 1.8, 2.52], color: 0x2e3a40 },
    { prim: 'cyl', size: [0.05, 0.05, 6], at: [3.8, 3.3, -2], color: 0x8c9096, seg: 4, minor: true },
    { prim: 'box', size: [1.2, 0.8, 0.04], at: [3.8, 8.9, -1.98], color: 0x4f7a3a, minor: true },
  ];
}

function fuelTankParts(): ModelPart[] {
  return [
    { prim: 'cyl', size: [1.3, 1.3, 5], at: [-2.5, 1.3, 0], rot: [0, 0, Math.PI / 2], color: 0xd8d4c8, seg: 12 },
    { prim: 'box', size: [0.4, 1.2, 2.2], at: [-1.2, 0.6, 0], color: 0x5a5a5a },
    { prim: 'box', size: [0.4, 1.2, 2.2], at: [-3.8, 0.6, 0], color: 0x5a5a5a },
  ];
}

/** Escarpment viewpoint: a thatched deck on stilts with railings, stairs and a pair of coin binoculars. */
function viewDeckParts(): ModelPart[] {
  const parts: ModelPart[] = [];
  for (let k = 0; k < 4; k++) {
    const sx = k & 1 ? 2.6 : -2.6;
    const sz = k & 2 ? 2.6 : -2.6;
    parts.push({ prim: 'cyl', size: [0.18, 0.22, 7.4], at: [sx, 0, sz], color: 0x6a5038, seg: 5 });
  }
  parts.push({ prim: 'box', size: [6.4, 0.3, 6.4], at: [0, 3.6, 0], color: 0x8a6a48 });
  for (const [x, z, w, d] of [[0, 3.1, 6.4, 0.1], [0, -3.1, 6.4, 0.1], [3.1, 0, 0.1, 6.4]] as [number, number, number, number][]) {
    parts.push({ prim: 'box', size: [w, 0.12, d], at: [x, 4.7, z], color: 0x5a4632, minor: true });
  }
  // stairs up the open side, the thatched shade roof, the binoculars
  parts.push({ prim: 'box', size: [1.2, 0.25, 5.2], at: [-4.3, 1.8, 0], rot: [0, 0, 0.62], color: 0x7a5a3e });
  parts.push({ prim: 'cone', size: [4.9, 2.4], at: [0, 7.3, 0], color: PAL.thatch, seg: 8 });
  parts.push({ prim: 'cyl', size: [0.08, 0.08, 1.1], at: [1.8, 3.75, 1.8], color: 0x3a3a3a, seg: 4, minor: true });
  parts.push({ prim: 'box', size: [0.5, 0.25, 0.35], at: [1.8, 5, 1.8], color: 0x2e5a3a, minor: true });
  return parts;
}

/** The rim of the escarpment's high side (50–130 m back from the edge, the full 300 m up): viewpoint decks. */
const rimAccept = (g: GenSample, _h: number) => {
  const step = escarpmentAt(g.ax, g.az, g.seed, g.n);
  return step > 150 && ESC.v > SAVANNA.esc.half * 1.05 && ESC.v < SAVANNA.esc.half * 2.4;
};

// ─────────────────────────────── herd zones (pure, for C05 / the live module) ───────────────────────────────

export interface HerdZone {
  /** ABSOLUTE centre. */
  x: number;
  z: number;
  radius: number;
  species: string[];
  count: number;
  /** ABSOLUTE waterhole point (the zone gathers there; the live module snaps it to a real W01 lake when one is near). */
  waterhole: { x: number; z: number };
  /** ABSOLUTE migration polyline (x, z pairs): from the zone centre along a gentle curve to the waterhole. */
  path: number[];
}

/**
 * Herd zones inside an ABSOLUTE rect: one candidate per 4 km cell (chance 0.7), 40–400 animals of zebra-like
 * (strider), antelope-like (leaper) and buffalo-like (ox) kinds, each with a waterhole 300–900 m off. Pure: whether the
 * savanna owns the point is the caller's call (C05 / the live module test the biome there).
 */
export function herdZonesInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed: number, out: HerdZone[] = []): HerdZone[] {
  out.length = 0;
  const cell = 4000;
  for (let j = Math.floor(minZ / cell); j <= Math.floor(maxZ / cell); j++) {
    for (let i = Math.floor(minX / cell); i <= Math.floor(maxX / cell); i++) {
      if (hash2(seed, i, j, 7151) >= 0.7) continue;
      const x = (i + 0.2 + 0.6 * hash2(seed, i, j, 7152)) * cell;
      const z = (j + 0.2 + 0.6 * hash2(seed, i, j, 7153)) * cell;
      if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
      const a = hash2(seed, i, j, 7154) * Math.PI * 2;
      const d = 300 + 600 * hash2(seed, i, j, 7155);
      const kind = hash2(seed, i, j, 7156);
      const species = kind < 0.4 ? ['strider', 'leaper'] : kind < 0.75 ? ['leaper', 'strider', 'ox'] : ['ox', 'strider'];
      const wx = x + Math.cos(a) * d, wz = z + Math.sin(a) * d;
      const bend = (hash2(seed, i, j, 7159) - 0.5) * d * 0.5;
      const path = [x, z, (x + wx) / 2 - Math.sin(a) * bend, (z + wz) / 2 + Math.cos(a) * bend, wx, wz];
      out.push({ x, z, radius: 250 + 250 * hash2(seed, i, j, 7157), species, count: Math.round(40 + 360 * Math.pow(hash2(seed, i, j, 7158), 1.6)), waterhole: { x: wx, z: wz }, path });
    }
  }
  return out;
}

export default defineBiome({
  id: 'B07',
  key: 'savanna',
  name: 'Savanna',
  icon: '🦒',
  ring: 1,
  homeBearingDeg: 145,
  weight: 1,
  relief: { min: 20, max: 500 },
  farColor: 0xc9a768,
  palette: { ...PAL, sand: 0xe0c48a, rock: 0x9a6a4a, wetSand: 0xb89a62 },
  height: savannaHeight,
  shade: savannaShade,
  snowLine: null,
  shore: 'beach',
  rivers: 0.8,
  lakes: 1.5,
  seas: 0.6,
  // muddy waterholes
  water: { shallow: 0x7fa68a, mid: 0x557f6c, deep: 0x3a5c50, foam: 0xe8dcc0, waves: 0.5 },
  models: {
    // flat-topped umbrella acacia 6–14 m (builders/acacia.ts): topples, flares up like a torch in a fire
    acacia: { builder: 'acacia', mat: 'foliage', lods: 3, height: 9, breaks: 'topple', collider: 'trunk', ignite: 50, leafTint: true },
    // the bottle tree 18–28 m (builders/baobab.ts): heavy, collapses
    baobab: { builder: 'baobab', mat: 'foliage', lods: 3, height: 22, breaks: 'topple', collider: 'trunk', ignite: 80, leafTint: true, tough: 4 },
    // red termite chimneys 3–12 m (builders/termite.ts): pop into a red dust burst
    termite: { builder: 'termite', mat: 'rock', height: 6, breaks: 'pop', collider: 'trunk', tough: 1.4 },
    grass: { mat: 'foliage', height: 1.4, breaks: 'burn', parts: grassParts(), lowRadius: 150 },
    thorn: { mat: 'foliage', height: 1.5, breaks: 'pop', parts: thornParts() },
    bones: { mat: 'rock', height: 0.5, breaks: 'pop', parts: bonesParts(), lowRadius: 0 },
    // the safari lodge (builders/lodge.ts) + thatched huts + the ranger station with its 25 m water tower
    lodge: { builder: 'lodge', mat: 'solid', height: 9, breaks: 'burn', collider: 'box', tough: 2.5, ignite: 40 },
    hut: { mat: 'solid', height: 5.7, breaks: 'burn', collider: 'box', tough: 1.2, ignite: 35, parts: hutParts() },
    waterTower: { mat: 'solid', height: 25, breaks: 'topple', collider: 'trunk', tough: 2.2, parts: waterTowerParts() },
    ranger: { mat: 'solid', height: 4, breaks: 'squash', collider: 'box', tough: 2, parts: rangerParts() },
    fuelTank: { mat: 'solid', height: 2.6, breaks: 'shatter', collider: 'box', tough: 1.2, ignite: 20, parts: fuelTankParts() },
    // the escarpment viewpoint deck (thatch burns)
    viewDeck: { mat: 'solid', height: 9.7, breaks: 'burn', collider: 'box', tough: 1.5, ignite: 30, parts: viewDeckParts() },
  },
  scatter: [
    // 0 · acacias: loose groves and lone umbrella trees against the sky (coarse, 3 LODs)
    { model: 'acacia', density: 1.6, grid: 'coarse', mask: acaciaMask, scale: [0.7, 1.5], yScale: [0.85, 1.15], tints: [0xffffff, 0xf0f4d8, 0xe8ecc8, 0xfff4d0], radius: 2200, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 50, slope: [0.82, 1.01], clear: 8 },
    // 1 · baobabs on the rises (rare, seen from far)
    { model: 'baobab', density: 0.07, grid: 'coarse', mask: baobabMask, scale: [0.82, 1.27], yScale: [0.9, 1.1], tints: [0xffffff, 0xf4e8e0, 0xe8e0d8], radius: 3000, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 80, slope: [0.85, 1.01], clear: 12 },
    // 2 · tall grass clumps near the camera (they burn)
    { model: 'grass', density: 46, mask: grassMask, scale: [0.7, 1.5], yScale: [0.8, 1.35], tints: [0xffffff, 0xfff0d0, 0xf0e0b8, 0xffe8c0], radius: 300, breaks: 'burn', collider: 'none', slope: [0.8, 1.01] },
    // 3 · thorn bushes
    { model: 'thorn', density: 3.2, mask: thornMask, scale: [0.6, 1.6], tints: [0xffffff, 0xe8ecd0, 0xf0e8c8], radius: 600, breaks: 'pop', slope: [0.78, 1.01] },
    // 4 · termite mounds 3–12 m
    { model: 'termite', density: 0.55, grid: 'coarse', mask: termiteMask, scale: [0.5, 2], yScale: [0.85, 1.25], tints: [0xffffff, 0xf0d8c8, 0xffe0c8, 0xe8c8b0], radius: 1100, breaks: 'pop', collider: 'trunk', shadow: true, slope: [0.85, 1.01], sink: 0.2 },
    // 5 · granite boulders on the kopjes, talus under the escarpment
    { model: 'boulder', density: 4.5, grid: 'coarse', mask: boulderMask, scale: [0.8, 3.2], yScale: [0.6, 1.0], tints: [0xe8dcd0, 0xd8ccc0, 0xf0e4d8, 0xc8bcb0], radius: 1500, breaks: 'shatter', collider: 'hull', slope: [0.4, 1.01], sink: 0.4, tilt: 0.35 },
    // 6 · bleached bones in the grass
    { model: 'bones', density: 0.25, mask: notKopje, scale: [0.8, 1.6], tints: [0xffffff, 0xf4f0e8], radius: 160, breaks: 'pop', collider: 'none', slope: [0.85, 1.01] },
    // 7 · green flush: lusher grass along the rivers (tinted green)
    { model: 'grass', density: 30, mask: flushMask, scale: [0.8, 1.6], yScale: [0.9, 1.4], tints: [0xb8e0a0, 0xa8d090, 0xc8e8a8], radius: 260, breaks: 'burn', collider: 'none', slope: [0.8, 1.01] },
  ],
  clusters: [
    // the safari lodge: the thatched hall + its deck, 8 huts in a crescent facing the plain
    {
      id: 'lodge',
      chance: 0.006,
      footprint: 34,
      flatTol: 3.5,
      accept: lodgeAccept,
      parts: [
        { model: 'lodge', at: [0, 0] },
        ...Array.from({ length: 8 }, (_, i) => {
          const a = Math.PI * (0.15 + (i / 7) * 1.7) + Math.PI * 0.5;
          const r = 24 + (i % 2) * 4;
          return { model: 'hut', at: [Math.cos(a) * r, Math.sin(a) * r] as [number, number], yaw: -a + Math.PI / 2, scale: 0.9 + (i % 3) * 0.08 };
        }),
      ],
    },
    // ranger station: office, the 25 m water tower, a fuel tank
    { id: 'ranger', chance: 0.004, footprint: 16, flatTol: 2.5, accept: rangerAccept, parts: [{ model: 'ranger', at: [0, 0] }, { model: 'waterTower', at: [9, -4] }, { model: 'fuelTank', at: [-8, 3], yaw: 0.3 }] },
    // escarpment viewpoints along the rim (~3–4 per escarpment): a deck on stilts over the 300 m drop
    { id: 'viewpoint', chance: 0.05, footprint: 9, flatTol: 3, accept: rimAccept, parts: [{ model: 'viewDeck', at: [0, 0] }, { model: 'thorn', at: [7, -5], scale: 0.9 }, { model: 'thorn', at: [-6, 6], scale: 1.1 }] },
  ],
  // W05 (+ BIOME_LANDMARKS: rock arch, water tower, radio mast): the Great Baobab (48 m bottle tree, fells) and the
  // termite cathedral (130 m red chimney, shatters). Lion Rock is terrain (lionRockAt) + the live module's boulder.
  landmarks: [
    { type: 'greatBaobab', weight: 4 },
    { type: 'termiteCathedral', weight: 4 },
    { type: 'waterTower', weight: 1 },
  ],
  structures: [
    { id: 'savanna.lodge', family: 'B07', note: 'safari lodge cluster (thatched hall + deck on stilts + 8 huts): thatch burns' },
    { id: 'savanna.ranger', family: 'B07', note: 'ranger station with a 25 m water tower (topples) + fuel tank' },
    { id: 'savanna.ford', family: 'B07', note: 'the river ford of the great crossing: src/features/biome-savanna (found along the W01 rivers)' },
    { id: 'savanna.viewpoint', family: 'B07', note: 'escarpment viewpoint decks on the rim (cluster viewpoint, rimAccept)' },
    { id: 'savanna.kopje', family: 'B07', note: 'granite kopjes per 1225 m cell (kopjeAt); escarpment per 20 km cell (escarpmentAt)' },
  ],
  // R02 (T5): red dirt tracks with a grass median strip, corrugations, cattle grids, one faded paved highway
  road: { id: 'savanna', name: 'Red dirt track', icon: '🦒', surface: 0x8a7a68, centre: 'none', edge: 'none', barrier: 'none', bridge: 'girder', dirt: 0xb5653a, median: 'grass', ruts: true, cattleGuards: true, lamps: 'none', poles: 'wood', faded: true },
  // W07: big skies, a warm peach horizon, a huge orange sunset sun, a clear star-filled night
  sky: { horizon: 0xf6d8a8, haze: 0xead2a2, glow: 0xff8a3a, tintStrength: 0.45, fogFarMul: 1.2, cloudsMul: 0.85, sunSizeMul: 1.4, starsMul: 1.3, nightDim: 0.12, edge: 0.6 },
  fog: { color: 0xead2a2, distanceMul: 1.2, ground: 0 },
  particles: { kind: 'dust', density: 0.2 },
  weather: { clear: 45, fewClouds: 25, cloudy: 10, overcast: 4, lightRain: 4, heavyRain: 3, storm: 5, fog: 2, snow: 0, sandstorm: 2 },
  ambience: { bed: ['grassWind', 'cicadas'], birds: 0.6, insects: 0.8, night: 'crickets', wind: 0.5, music: 'big-sky' },
  explosionStyle: 'default',
  surface: { grip: 0.95 },
  live: 'biome-savanna',
});
