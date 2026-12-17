import { Rng } from '../../core/rng';
import { hash2 } from './noise';

/**
 * B21 · Giant's table: the ROOM-SET lattice (PURE, worker-safe, ABSOLUTE metres; no field / biome imports: the def's
 * height / shade (src/terrain/biomes/defs/b21-table.ts) and the live module src/features/biome-table share it, the
 * biome test is the caller's).
 *
 * The floor is a room without walls scaled 1,300×: one ROOM SET per 6 km lattice cell (jittered ±380 m): a dining
 * table (top 2,500 × 1,400 × 60 m, its surface 1,000 m above the rug), 4–6 chairs (seat 600 m, back 1,200 m), the
 * table-top things (placemat = runway, cup + saucer + coffee lake, plate, cutlery, pencil, book stacks, toy cars,
 * crumbs) and the floor things (book stacks 300–450 m, a 2 km floor lamp, toy cars, a ball, a domino line in 1 set of 3,
 * a house of cards in 1 of 4, a landmark in ~1 of 3: grandfather clock / teapot / book tower). Planks run along X or Z
 * per cell (parquet panels 6 km wide, a walnut frame where two cells meet); rugs are raised rectangles with fringes.
 *
 * Items are ABSOLUTE (x, z) with an ABSOLUTE base height y; their pose is Euler YXZ (yaw, pitch about local X, roll
 * about local Z) and a per-axis scale of the kind's nominal geometry (src/features/biome-table/kit.ts). Groups are what
 * falls together (a chair, a book stack, the table with everything on it, each domino). Salts 7300+.
 */

export const ROOM = {
  cell: 6000,
  /** Floor level (m): dead flat. */
  floor: 40,
  jitter: 380,
  // ── table ──
  tableW: 1400,
  tableL: 2500,
  topT: 60,
  /** Table top SURFACE above the table rug (m). */
  top: 1000,
  leg: 80,
  legIn: 130,
  // ── chairs ──
  seat: 600,
  back: 1200,
  chairW: 520,
  chairD: 500,
  // ── rugs ──
  rugH: 2.2,
  rugEdge: 4,
  fringe: 45,
  // ── planks ──
  plank: 200,
  seamW: 2.6,
  groove: 0.5,
  board: 1700,
  frame: 70,
  // ── cup ──
  cupR: 56,
  cupH: 100,
  lakeY: 90,
  lakeR: 52,
  saucerR: 97,
  saucerH: 14,
  plateR: 160,
  // ── dominoes / cards / lamp ──
  domino: { h: 120, w: 60, t: 20, gap: 40, n: 25 },
  card: { w: 200, h: 142, t: 2, lean: 0.31, stories: 5 },
  lampH: 2000,
  clockH: 2500,
  teapotH: 430,
  mat: { w: 300, l: 1800, t: 1.2, x: -330 },
} as const;

/** Item kinds (geometry ids in the live kit). */
export const RK = {
  top: 0,
  leg: 1,
  chair: 2,
  book: 3,
  cup: 4,
  saucer: 5,
  plate: 6,
  fork: 7,
  knife: 8,
  spoon: 9,
  pencil: 10,
  toyCar: 11,
  ball: 12,
  domino: 13,
  card: 14,
  lamp: 15,
  clock: 16,
  teapot: 17,
  mat: 18,
  crumb: 19,
  coffee: 20,
  pendulum: 21,
  hand: 22,
} as const;
export const RK_COUNT = 23;
export const RK_NAMES = ['table top', 'table leg', 'chair', 'book', 'coffee cup', 'saucer', 'plate', 'fork', 'knife', 'spoon', 'pencil', 'toy car', 'ball', 'domino', 'card', 'floor lamp', 'grandfather clock', 'teapot', 'placemat', 'crumb', 'coffee', 'pendulum', 'clock hand'];

export type GroupKind = 'table' | 'chair' | 'stack' | 'lamp' | 'clock' | 'teapot' | 'toy' | 'ball' | 'domino' | 'cards' | 'tower';

export interface RoomItem {
  k: number;
  /** ABSOLUTE origin (x, z) and base height y (m above sea level). */
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
  /** Scale per axis (× the kind's nominal geometry; boxes: the size in m). */
  sx: number;
  sy: number;
  sz: number;
  /** Variant: books cover colour 0..3, toys 0 red / 1 blue, dominoes pips a·8 + b, cards 0 back-out / 1 face-out, hands 0 hour / 1 minute. */
  v: number;
  /** Group index (set.groups). */
  g: number;
}

export interface RoomGroup {
  kind: GroupKind;
  /** Footprint centre (ABSOLUTE), radius (m), height (m), base y (ABSOLUTE). */
  x: number;
  z: number;
  r: number;
  h: number;
  y: number;
  /** Items [i0, i0 + n). */
  i0: number;
  n: number;
  /** Stands on the table top (rides the table in a collapse). */
  onTable: boolean;
  /** Facing / long axis (rad). */
  yaw: number;
}

export interface RoomRug {
  cx: number;
  cz: number;
  yaw: number;
  /** Half width (local x) / half length (local z, fringed ends) (m). */
  hw: number;
  hl: number;
  h: number;
  /** 0 medallion · 1 stripes · 2 border-only. */
  pat: number;
  /** Colourway 0 red · 1 blue · 2 gold. */
  col: number;
}

export interface RoomSet {
  key: string;
  i: number;
  j: number;
  seed: number;
  name: string;
  /** Table centre (ABSOLUTE) and long-axis yaw (local +Z = along the table). */
  ax: number;
  az: number;
  yaw: number;
  /** Floor under the table (rug top) and the table-top surface (ABSOLUTE y). */
  base: number;
  topY: number;
  /** Planks run along X (else along Z); seam phase (m). */
  alongX: boolean;
  plankOff: number;
  rugs: RoomRug[];
  items: RoomItem[];
  groups: RoomGroup[];
  /** Group index of domino 0 (the line = groups dom0 … dom0 + domN − 1), −1 = none; the crushed toy's group. */
  dom0: number;
  domN: number;
  domToy: number;
  /** Card-house group, −1. */
  cards: number;
  /** Item indices: cup, saucer, coffee, placemat (−1 = none). */
  cup: number;
  saucer: number;
  coffee: number;
  mat: number;
  /** Landmark kind and its group (−1). */
  landmark: '' | 'clock' | 'teapot' | 'tower';
  lm: number;
  /** Placemat runway centre (ABSOLUTE), along the table (yaw), its surface height. */
  runway: { ax: number; az: number; yaw: number; y: number };
}

const SALT = 7300;
/** Grandfather clock (clock frame, +Z = its face): pendulum pivot [y, z] and dial centre [y, z] (kit.ts draws to these). */
export const CLOCK_PIVOT = [1480, 186] as const;
export const CLOCK_DIAL = [1900, 221] as const;
const TAU = Math.PI * 2;

// ─────────────────────────────── memo ───────────────────────────────

const memo = new Map<number, RoomSet>();
let memoSeed = NaN;
const keyOf = (i: number, j: number) => (i + 32768) * 65536 + (j + 32768);
let lastI = NaN;
let lastJ = NaN;
let lastSet: RoomSet | null = null;

/** The room set of lattice cell (i, j) (memoized per thread). */
export function roomSet(i: number, j: number, seed: number): RoomSet {
  if (i === lastI && j === lastJ && lastSet && lastSet.seed === seed) return lastSet;
  if (seed !== memoSeed) {
    memo.clear();
    memoSeed = seed;
  }
  const k = keyOf(i, j);
  let s = memo.get(k);
  if (!s) {
    if (memo.size > 1500) memo.clear();
    s = genSet(i, j, seed);
    memo.set(k, s);
  }
  lastI = i;
  lastJ = j;
  lastSet = s;
  return s;
}

/** Every room set whose table centre lies in the ABSOLUTE rectangle (pad it yourself for footprints). */
export function roomSetsInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed: number, out: RoomSet[] = []): RoomSet[] {
  const C = ROOM.cell;
  const i0 = Math.floor((minX - ROOM.jitter) / C);
  const i1 = Math.floor((maxX + ROOM.jitter) / C);
  const j0 = Math.floor((minZ - ROOM.jitter) / C);
  const j1 = Math.floor((maxZ + ROOM.jitter) / C);
  for (let i = i0; i <= i1; i++) {
    for (let j = j0; j <= j1; j++) {
      const s = roomSet(i, j, seed);
      if (s.ax >= minX && s.ax <= maxX && s.az >= minZ && s.az <= maxZ) out.push(s);
    }
  }
  return out;
}

/** The set whose cell contains the ABSOLUTE point. */
export function roomSetAt(ax: number, az: number, seed: number): RoomSet {
  return roomSet(Math.floor(ax / ROOM.cell), Math.floor(az / ROOM.cell), seed);
}

// ─────────────────────────────── floor (def height / shade) ───────────────────────────────

/** Scratch of `floorProbe` (REUSED: read, never keep). */
export interface FloorProbe {
  /** Rug raise (m, 0 off-rug) and plank groove depth (m, ≥ 0) at the point. */
  raise: number;
  groove: number;
  /** Rug index in the set (−1 none), its pattern / colourway, local coords (m) and distance inside its edge (m). */
  rug: number;
  pat: number;
  col: number;
  ru: number;
  rv: number;
  rhw: number;
  rhl: number;
  edge: number;
  /** 0..1 on the fringe (beyond a short end). */
  fringe: number;
  /** Plank index, coordinate across (0..plank), along (m), distance to the seam (m) and to a board end joint (m). */
  plank: number;
  across: number;
  along: number;
  seam: number;
  joint: number;
  /** Distance to the cell border (m): the walnut frame. */
  border: number;
  set: RoomSet | null;
}

export function newFloorProbe(): FloorProbe {
  return { raise: 0, groove: 0, rug: -1, pat: 0, col: 0, ru: 0, rv: 0, rhw: 0, rhl: 0, edge: 0, fringe: 0, plank: 0, across: 0, along: 0, seam: 99, joint: 99, border: 999, set: null };
}

const smooth = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

/** Rug raise of the set's rugs at an ABSOLUTE point (items standing there). */
export function rugRaiseIn(s: RoomSet, ax: number, az: number): number {
  let best = 0;
  for (const r of s.rugs) {
    const dx = ax - r.cx;
    const dz = az - r.cz;
    const c = Math.cos(r.yaw);
    const sn = Math.sin(r.yaw);
    const lx = dx * c - dz * sn;
    const lz = dx * sn + dz * c;
    const e = Math.min(r.hw - Math.abs(lx), r.hl - Math.abs(lz));
    if (e > 0) best = Math.max(best, r.h * smooth(e / ROOM.rugEdge));
  }
  return best;
}

/** The floor at an ABSOLUTE point: rug, fringe, planks, seams, end joints, the frame between cells. */
export function floorProbe(ax: number, az: number, seed: number, out: FloorProbe): FloorProbe {
  const C = ROOM.cell;
  const i = Math.floor(ax / C);
  const j = Math.floor(az / C);
  const s = roomSet(i, j, seed);
  out.set = s;
  // planks
  const x0 = i * C;
  const z0 = j * C;
  const across = s.alongX ? az - z0 : ax - x0;
  const along = s.alongX ? ax - x0 : az - z0;
  const P = ROOM.plank;
  const u = across + s.plankOff;
  const pi = Math.floor(u / P);
  const f = u - pi * P;
  out.plank = pi;
  out.across = f;
  out.along = along;
  out.seam = Math.min(f, P - f);
  const B = ROOM.board;
  const jo = hash2(seed, i * 977 + pi, j, SALT + 1) * B;
  const g = (along + jo) % B;
  out.joint = Math.min(g, B - g);
  out.border = Math.min(ax - x0, x0 + C - ax, az - z0, z0 + C - az);
  let groove = 0;
  const hw = ROOM.seamW;
  if (out.seam < hw) groove = ROOM.groove * (1 - smooth(out.seam / hw));
  if (out.joint < hw * 0.8) groove = Math.max(groove, ROOM.groove * 0.7 * (1 - smooth(out.joint / (hw * 0.8))));
  const fb = Math.abs(out.border - ROOM.frame);
  if (fb < hw) groove = Math.max(groove, ROOM.groove * (1 - smooth(fb / hw)));
  // rugs
  out.rug = -1;
  out.raise = 0;
  out.fringe = 0;
  out.edge = 0;
  for (let k = 0; k < s.rugs.length; k++) {
    const r = s.rugs[k];
    const dx = ax - r.cx;
    const dz = az - r.cz;
    const c = Math.cos(r.yaw);
    const sn = Math.sin(r.yaw);
    const lx = dx * c - dz * sn;
    const lz = dx * sn + dz * c;
    const ex = r.hw - Math.abs(lx);
    const ez = r.hl - Math.abs(lz);
    const e = Math.min(ex, ez);
    if (e > 0) {
      out.rug = k;
      out.pat = r.pat;
      out.col = r.col;
      out.ru = lx;
      out.rv = lz;
      out.rhw = r.hw;
      out.rhl = r.hl;
      out.edge = e;
      out.raise = r.h * smooth(e / ROOM.rugEdge);
      groove = 0;
      break;
    }
    if (ex > 0 && ez > -ROOM.fringe) {
      out.fringe = 1 - -ez / ROOM.fringe;
      out.raise = Math.max(out.raise, 0.25);
      out.ru = lx;
      out.rv = lz;
      out.col = r.col;
      groove = 0;
    }
  }
  out.groove = groove;
  return out;
}

// ─────────────────────────────── generation ───────────────────────────────

const NAMES_A = ['Breakfast', 'Walnut', 'Sunday', 'Dining', 'Kitchen', 'Grandmother\'s', 'Long', 'Card', 'Study', 'Tea', 'Birthday', 'Homework', 'Supper', 'Old Oak', 'Puzzle', 'Lazy'];
const NAMES_B = ['Table', 'Table', 'Table', 'Board', 'Table', 'Table'];

interface Ctx {
  s: RoomSet;
  rng: Rng;
  ca: number;
  sa: number;
  occ: { x: number; z: number; r: number }[];
  x0: number;
  z0: number;
}

/** Table-local (lx across, lz along) → ABSOLUTE. */
function wx(c: Ctx, lx: number, lz: number): number {
  return c.s.ax + lx * c.ca + lz * c.sa;
}
function wz(c: Ctx, lx: number, lz: number): number {
  return c.s.az - lx * c.sa + lz * c.ca;
}

function addGroup(c: Ctx, kind: GroupKind, x: number, z: number, r: number, h: number, y: number, onTable: boolean, yaw: number): number {
  c.s.groups.push({ kind, x, z, r, h, y, i0: c.s.items.length, n: 0, onTable, yaw });
  return c.s.groups.length - 1;
}

function addItem(c: Ctx, g: number, k: number, x: number, y: number, z: number, yaw: number, sx = 1, sy = 1, sz = 1, v = 0, pitch = 0, roll = 0): number {
  const s = c.s;
  s.items.push({ k, x, y, z, yaw, pitch, roll, sx, sy, sz, v, g });
  s.groups[g].n = s.items.length - s.groups[g].i0;
  return s.items.length - 1;
}

/** Floor height where an item stands (rug top or bare floor). */
function floorY(c: Ctx, x: number, z: number): number {
  return ROOM.floor + rugRaiseIn(c.s, x, z);
}

/** Is a disc free (inside the cell, off the table + chairs zone, clear of placed things)? */
function free(c: Ctx, x: number, z: number, r: number): boolean {
  const C = ROOM.cell;
  const m = r + 90;
  if (x < c.x0 + m || x > c.x0 + C - m || z < c.z0 + m || z > c.z0 + C - m) return false;
  const dx = x - c.s.ax;
  const dz = z - c.s.az;
  const lx = dx * c.ca - dz * c.sa;
  const lz = dx * c.sa + dz * c.ca;
  if (Math.abs(lx) < 1330 + r && Math.abs(lz) < 1950 + r) return false;
  for (const o of c.occ) {
    const ex = x - o.x;
    const ez = z - o.z;
    if (ex * ex + ez * ez < (r + o.r) * (r + o.r)) return false;
  }
  return true;
}

function spot(c: Ctx, r: number, tries = 30): { x: number; z: number } | null {
  const C = ROOM.cell;
  for (let t = 0; t < tries; t++) {
    const x = c.x0 + r + 90 + c.rng.next() * (C - 2 * (r + 90));
    const z = c.z0 + r + 90 + c.rng.next() * (C - 2 * (r + 90));
    if (free(c, x, z, r)) {
      c.occ.push({ x, z, r });
      return { x, z };
    }
  }
  return null;
}

/** A stack of n books at (x, z) from height y0 (cover colours mixed); returns the top height. */
function bookStack(c: Ctx, g: number, x: number, z: number, y0: number, n: number, yaw0: number, scale: number): number {
  let y = y0;
  for (let b = 0; b < n; b++) {
    const sx = (0.85 + c.rng.next() * 0.35) * scale;
    const sz = (0.85 + c.rng.next() * 0.3) * scale;
    const sy = (0.75 + c.rng.next() * 0.6) * scale;
    const yaw = yaw0 + (c.rng.next() - 0.5) * 0.5 + (c.rng.next() < 0.25 ? Math.PI / 2 : 0);
    const ox = (c.rng.next() - 0.5) * 30 * scale;
    const oz = (c.rng.next() - 0.5) * 30 * scale;
    addItem(c, g, RK.book, x + ox, y, z + oz, yaw, sx, sy, sz, Math.floor(c.rng.next() * 4));
    y += 44 * sy;
  }
  return y;
}

function genSet(i: number, j: number, seed: number): RoomSet {
  const rng = Rng.from(seed, i, j, SALT);
  const C = ROOM.cell;
  const x0 = i * C;
  const z0 = j * C;
  const ax = x0 + C / 2 + (rng.next() * 2 - 1) * ROOM.jitter;
  const az = z0 + C / 2 + (rng.next() * 2 - 1) * ROOM.jitter;
  const alongX = rng.next() < 0.5;
  const yaw = (alongX ? Math.PI / 2 : 0) + (rng.next() < 0.5 ? Math.PI : 0) + (rng.next() * 2 - 1) * 0.09;
  const name = `${NAMES_A[Math.floor(rng.next() * NAMES_A.length)]} ${NAMES_B[Math.floor(rng.next() * NAMES_B.length)]}`;
  const base = ROOM.floor + ROOM.rugH;
  const s: RoomSet = {
    key: `${i}_${j}`,
    i,
    j,
    seed,
    name,
    ax,
    az,
    yaw,
    base,
    topY: base + ROOM.top,
    alongX,
    plankOff: rng.next() * ROOM.plank,
    rugs: [],
    items: [],
    groups: [],
    dom0: -1,
    domN: 0,
    domToy: -1,
    cards: -1,
    cup: -1,
    saucer: -1,
    coffee: -1,
    mat: -1,
    landmark: '',
    lm: -1,
    runway: { ax, az, yaw, y: base + ROOM.top + ROOM.mat.t },
  };
  const c: Ctx = { s, rng, ca: Math.cos(yaw), sa: Math.sin(yaw), occ: [], x0, z0 };
  // ── the table rug (+ a second rug somewhere on the floor) ──
  s.rugs.push({ cx: ax, cz: az, yaw, hw: 1500, hl: 2080, h: ROOM.rugH, pat: rng.next() < 0.7 ? 0 : 2, col: Math.floor(rng.next() * 3) });
  if (rng.next() < 0.7) {
    const hw = 500 + rng.next() * 400;
    const hl = 800 + rng.next() * 500;
    const sp = spot(c, Math.max(hw, hl) * 0.8, 20);
    if (sp) s.rugs.push({ cx: sp.x, cz: sp.z, yaw: rng.next() * TAU, hw, hl, h: 1.2 + rng.next() * 1.5, pat: 1, col: Math.floor(rng.next() * 3) });
    c.occ.length = 0; // the play rug is floor: things may stand on it
  }
  // ── the table ──
  const T = ROOM;
  const top = s.topY;
  const legH = T.top - T.topT;
  const tg = addGroup(c, 'table', ax, az, 1450, T.top, base, false, yaw);
  addItem(c, tg, RK.top, ax, top - T.topT, az, yaw, T.tableW, T.topT, T.tableL);
  for (const [sxn, szn] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) {
    const lx = sxn * (T.tableW / 2 - T.legIn);
    const lz = szn * (T.tableL / 2 - T.legIn);
    addItem(c, tg, RK.leg, wx(c, lx, lz), base, wz(c, lx, lz), yaw, T.leg, legH, T.leg);
  }
  // placemat (the runway) along the table
  const mx = T.mat.x;
  s.mat = addItem(c, tg, RK.mat, wx(c, mx, 0), top, wz(c, mx, 0), yaw, T.mat.w, T.mat.t, T.mat.l);
  s.runway = { ax: wx(c, mx, 0), az: wz(c, mx, 0), yaw, y: top + T.mat.t };
  // cup + saucer + coffee + spoon
  const cuz = 560 + rng.next() * 200;
  const cux = 300;
  const cupYaw = yaw + rng.next() * TAU;
  s.saucer = addItem(c, tg, RK.saucer, wx(c, cux, cuz), top, wz(c, cux, cuz), cupYaw);
  s.cup = addItem(c, tg, RK.cup, wx(c, cux, cuz), top + T.saucerH * 0.6, wz(c, cux, cuz), cupYaw);
  s.coffee = addItem(c, tg, RK.coffee, wx(c, cux, cuz), top + T.saucerH * 0.6 + T.lakeY, wz(c, cux, cuz), 0, T.lakeR, 1, T.lakeR);
  addItem(c, tg, RK.spoon, wx(c, cux + 140, cuz - 20), top, wz(c, cux + 140, cuz - 20), yaw + 0.25);
  // plate + fork + knife
  const plz = -200 - rng.next() * 200;
  addItem(c, tg, RK.plate, wx(c, 330, plz), top, wz(c, 330, plz), rng.next() * TAU);
  addItem(c, tg, RK.fork, wx(c, 560, plz), top, wz(c, 560, plz), yaw + (rng.next() - 0.5) * 0.1);
  addItem(c, tg, RK.knife, wx(c, 110, plz), top, wz(c, 110, plz), yaw + Math.PI + (rng.next() - 0.5) * 0.1);
  // pencil: loose on the open wood
  const pz = -900 - rng.next() * 200;
  addItem(c, tg, RK.pencil, wx(c, 250 + rng.next() * 250, pz), top, wz(c, 250 + rng.next() * 250, pz), yaw + rng.next() * TAU);
  // crumbs around the plate and the cup
  for (let k = 0; k < 18; k++) {
    const around = k < 10 ? [330, plz] : [cux, cuz];
    const a = rng.next() * TAU;
    const d = (k < 10 ? 190 : 120) + rng.next() * 160;
    const lx = Math.max(-150, Math.min(660, around[0] + Math.cos(a) * d));
    const lz = around[1] + Math.sin(a) * d;
    const sc = 2 + rng.next() * 5;
    addItem(c, tg, RK.crumb, wx(c, lx, lz), top, wz(c, lx, lz), rng.next() * TAU, sc, sc * (0.6 + rng.next() * 0.5), sc);
  }
  // table-top book stacks (2–4) at the corners clear of the mat
  const corners: [number, number][] = [[480, 1030], [480, -1030], [-470, 1080], [-470, -1080]];
  const nTop = 2 + Math.floor(rng.next() * 3);
  for (let b = 0; b < nTop; b++) {
    const [lx, lz] = corners[b];
    const x = wx(c, lx, lz);
    const z = wz(c, lx, lz);
    const g = addGroup(c, 'stack', x, z, 200, 0, top, true, yaw);
    const h = bookStack(c, g, x, z, top, 1 + Math.floor(rng.next() * 4), yaw + Math.PI / 2, 0.8);
    s.groups[g].h = h - top;
  }
  // toy cars on the table (the wave sweeps them off)
  const nToy = 1 + Math.floor(rng.next() * 2);
  for (let t = 0; t < nToy; t++) {
    const lx = 120 + rng.next() * 480;
    const lz = t === 0 ? 150 + rng.next() * 250 : -620 - rng.next() * 150;
    const x = wx(c, lx, lz);
    const z = wz(c, lx, lz);
    const g = addGroup(c, 'toy', x, z, 70, 40, top, true, yaw);
    addItem(c, g, RK.toyCar, x, top, z, rng.next() * TAU, 0.55, 0.55, 0.55, rng.next() < 0.5 ? 0 : 1);
  }
  // ── chairs (4–6) ──
  const nCh = 4 + Math.floor(rng.next() * 3);
  const slots: [number, number, number][] = [
    [T.tableW / 2 + 260, -620, -Math.PI / 2],
    [T.tableW / 2 + 260, 620, -Math.PI / 2],
    [-(T.tableW / 2 + 260), -620, Math.PI / 2],
    [-(T.tableW / 2 + 260), 620, Math.PI / 2],
    [0, T.tableL / 2 + 300, Math.PI],
    [0, -(T.tableL / 2 + 300), 0],
  ];
  const knocked = rng.next() < 0.3 ? Math.floor(rng.next() * nCh) : -1;
  for (let k = 0; k < nCh; k++) {
    const [sx0, sz0, face] = slots[k];
    const lx = sx0 + Math.sign(sx0 || 1) * rng.next() * 140 * (sx0 === 0 ? 0 : 1);
    const lz = sz0 + (rng.next() - 0.5) * 160 + (sx0 === 0 ? Math.sign(sz0) * rng.next() * 120 : 0);
    const x = wx(c, lx, lz);
    const z = wz(c, lx, lz);
    const cy = yaw + face + (rng.next() - 0.5) * 0.35;
    const g = addGroup(c, 'chair', x, z, 380, T.back, base, false, cy);
    if (k === knocked) {
      // tipped over backwards: lying on its back
      const bx = x - Math.sin(cy) * 600;
      const bz = z - Math.cos(cy) * 600;
      s.groups[g].x = bx;
      s.groups[g].z = bz;
      s.groups[g].h = T.chairD;
      addItem(c, g, RK.chair, x, base + T.chairD / 2, z, cy, 1, 1, 1, 0, -Math.PI / 2);
    } else addItem(c, g, RK.chair, x, base, z, cy);
  }
  // ── floor things ──
  // the domino line (1 set in 3): an S-curve of 25, the last falls onto a toy car
  if (rng.next() < 1 / 3) {
    const D = T.domino;
    const len = D.gap * (D.n - 1);
    const sp = spot(c, len * 0.42, 40);
    if (sp) {
      let hd = rng.next() * TAU;
      const bend = (0.4 + rng.next() * 0.5) * (rng.next() < 0.5 ? -1 : 1);
      // start so the line's middle sits on the spot
      let px = sp.x - Math.sin(hd) * len * 0.5;
      let pz = sp.z - Math.cos(hd) * len * 0.5;
      s.dom0 = s.groups.length;
      s.domN = D.n;
      for (let d = 0; d < D.n; d++) {
        const t = d / (D.n - 1);
        const h = hd + bend * Math.sin(t * TAU) * 0.9;
        const y = floorY(c, px, pz);
        const g = addGroup(c, 'domino', px, pz, 40, D.h, y, false, h);
        const a = 1 + Math.floor(rng.next() * 6);
        const b = Math.floor(rng.next() * 7);
        addItem(c, g, RK.domino, px, y, pz, h, 1, 1, 1, a * 8 + b);
        px += Math.sin(h) * D.gap;
        pz += Math.cos(h) * D.gap;
        if (d === D.n - 1) hd = h;
      }
      // the victim: a toy car broadside under the last domino's fall
      const tx = px + Math.sin(hd) * 50;
      const tz = pz + Math.cos(hd) * 50;
      const ty = floorY(c, tx, tz);
      s.domToy = addGroup(c, 'toy', tx, tz, 120, 80, ty, false, hd + Math.PI / 2);
      addItem(c, s.domToy, RK.toyCar, tx, ty, tz, hd + Math.PI / 2, 1, 1, 1, rng.next() < 0.5 ? 0 : 1);
    }
  }
  // the house of cards (1 set in 4): 5 stories, 40 cards, ~690 m
  if (rng.next() < 0.25) {
    const sp = spot(c, 330, 40);
    if (sp) {
      const hy = rng.next() * TAU;
      const K = T.card;
      const y0 = floorY(c, sp.x, sp.z);
      const tentH = K.h * Math.cos(K.lean);
      const half = K.h * Math.sin(K.lean);
      const pitch = 110;
      const g = addGroup(c, 'cards', sp.x, sp.z, 330, K.stories * (tentH + K.t), y0, false, hy);
      s.cards = g;
      const ch = Math.cos(hy);
      const shn = Math.sin(hy);
      for (let st = 0; st < K.stories; st++) {
        const n = K.stories - st;
        const yb = y0 + st * (tentH + K.t);
        for (let t = 0; t < n; t++) {
          const lx = (t - (n - 1) / 2) * pitch;
          for (const sd of [-1, 1]) {
            // a tent card: bottom edge at lx ± half, leaning in (card width along the house's local Z)
            const bx = lx + sd * half;
            addItem(c, g, RK.card, sp.x + bx * ch, yb, sp.z - bx * shn, hy + Math.PI / 2, 1, 1, 1, sd > 0 ? 1 : 0, -sd * K.lean);
          }
        }
        if (st < K.stories - 1) {
          for (let t = 0; t < n - 1; t++) {
            const lx = (t - (n - 2) / 2) * pitch;
            // flat card bridging two apexes: lying, its 142 m side across the tents
            const bx = lx - K.h / 2;
            addItem(c, g, RK.card, sp.x + bx * ch, yb + tentH + K.t / 2, sp.z - bx * shn, hy + Math.PI / 2, 1, 1, 1, 2, Math.PI / 2);
          }
        }
      }
    }
  }
  // a landmark (~1 set in 3)
  const lmR = rng.next();
  if (lmR < 0.36) {
    const kind = lmR < 0.15 ? 'clock' : lmR < 0.26 ? 'teapot' : 'tower';
    const r = kind === 'clock' ? 420 : kind === 'teapot' ? 400 : 260;
    const sp = spot(c, r, 40);
    if (sp) {
      const y0 = floorY(c, sp.x, sp.z);
      // face roughly toward the table
      const fy = Math.atan2(s.ax - sp.x, s.az - sp.z) + (rng.next() - 0.5) * 0.6;
      s.landmark = kind;
      if (kind === 'clock') {
        const g = addGroup(c, 'clock', sp.x, sp.z, r, T.clockH, y0, false, fy);
        s.lm = g;
        addItem(c, g, RK.clock, sp.x, y0, sp.z, fy);
        // pendulum pivot + hands on the dial (positions in the clock's frame: see kit.ts CLOCK)
        const f = (lx: number, ly: number, lz: number, k: number, v: number) => addItem(c, g, k, sp.x + lx * Math.cos(fy) + lz * Math.sin(fy), y0 + ly, sp.z - lx * Math.sin(fy) + lz * Math.cos(fy), fy, 1, 1, 1, v);
        f(0, CLOCK_PIVOT[0], CLOCK_PIVOT[1], RK.pendulum, 0);
        f(0, CLOCK_DIAL[0], CLOCK_DIAL[1] + 3, RK.hand, 0);
        f(0, CLOCK_DIAL[0], CLOCK_DIAL[1] + 6, RK.hand, 1);
      } else if (kind === 'teapot') {
        const g = addGroup(c, 'teapot', sp.x, sp.z, r, T.teapotH, y0, false, fy);
        s.lm = g;
        addItem(c, g, RK.teapot, sp.x, y0, sp.z, fy);
      } else {
        const g = addGroup(c, 'tower', sp.x, sp.z, r, 0, y0, false, fy);
        s.lm = g;
        const h = bookStack(c, g, sp.x, sp.z, y0, 18, fy, 1.15);
        s.groups[g].h = h - y0;
      }
    }
  }
  // the floor lamp (2 km)
  {
    const sp = spot(c, 230, 40);
    if (sp) {
      const y0 = floorY(c, sp.x, sp.z);
      const g = addGroup(c, 'lamp', sp.x, sp.z, 230, T.lampH, y0, false, 0);
      addItem(c, g, RK.lamp, sp.x, y0, sp.z, rng.next() * TAU);
    }
  }
  // floor book stacks (2–3, 300–450 m)
  const nSt = 2 + Math.floor(rng.next() * 2);
  for (let b = 0; b < nSt; b++) {
    const sp = spot(c, 240, 30);
    if (!sp) continue;
    const y0 = floorY(c, sp.x, sp.z);
    const g = addGroup(c, 'stack', sp.x, sp.z, 240, 0, y0, false, 0);
    const h = bookStack(c, g, sp.x, sp.z, y0, 6 + Math.floor(rng.next() * 5), rng.next() * TAU, 1);
    s.groups[g].h = h - y0;
  }
  // toy cars on the floor (1–2; 1 in 4 on its side)
  const nFt = 1 + Math.floor(rng.next() * 2);
  for (let t = 0; t < nFt; t++) {
    const sp = spot(c, 140, 30);
    if (!sp) continue;
    const y0 = floorY(c, sp.x, sp.z);
    const side = rng.next() < 0.25;
    const yw = rng.next() * TAU;
    const g = addGroup(c, 'toy', sp.x, sp.z, 140, 90, y0, false, yw);
    addItem(c, g, RK.toyCar, sp.x, side ? y0 + 46 : y0, sp.z, yw, 1, 1, 1, rng.next() < 0.5 ? 0 : 1, 0, side ? Math.PI / 2 : 0);
  }
  // a ball (90 m)
  if (rng.next() < 0.7) {
    const sp = spot(c, 70, 30);
    if (sp) {
      const y0 = floorY(c, sp.x, sp.z);
      const g = addGroup(c, 'ball', sp.x, sp.z, 46, 90, y0, false, 0);
      addItem(c, g, RK.ball, sp.x, y0, sp.z, rng.next() * TAU, 1, 1, 1, Math.floor(rng.next() * 3));
    }
  }
  return s;
}
