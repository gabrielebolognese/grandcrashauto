import { CONFIG } from '../../config';
import type { CorridorSegment } from '../../core/genTypes';
import { harbourOfCell, type HarbourSite } from '../../terrain/gen/harbour';
import { hash2 } from '../../terrain/gen/noise';

/**
 * T5-N03 · Megaports: PURE + worker-safe, ABSOLUTE. Every O01 mainland harbour (`harbourOfCell`, not Lake City's, not
 * the O02-b island ferry quays) becomes a container terminal laid out along its quay.
 *
 * Port frame (u, y, v): u along the quay tangent (tx, tz), v INLAND (= −normal), origin at the quay centre on the
 * waterline, y absolute. world = (ax + tx·u − nx·v, y, az + tz·u − nz·v). As a three.js frame: rotationY(yaw + π)
 * at the quay centre maps local (x, y, z) = (u, y, v) (yaw = the harbour's sea-facing yaw).
 *
 * The terminal is a level pad at DECK_Y (terrain corridor 'road' strips, `portPadSegments` → highway/net/corridors.ts:
 * reclaimed land over the shallows, a cut into the hills behind), an R01 spur gate at the back (`portGateOf`,
 * highway/net/portGates.ts). The yard itself (blocks, columns, boxes) is `portYard` (main thread, on demand).
 */

export const DECK_Y = 4;
/** quay face (v of the sea edge), crane rails (v), crane gauge */
export const FACE_V = -6;
export const RAIL_V0 = -2;
/** m of quay apron (from the face inland) standing over the pad's fill slope: a strip collider carries it */
export const APRON_STRIP = 8;
export const GAUGE = 30.5;
export const CRANE_V = RAIL_V0 + GAUGE / 2;
/** ISO box (m): 20 ft length, 40 ft length, width, height; slot pitch along a block (20 ft), row pitch, tier height */
export const BOX = { l20: 6.06, l40: 12.19, w: 2.44, h: 2.59, slot: 6.4, row: 2.74 } as const;

export interface PortSite {
  id: string;
  harbourId: string;
  name: string;
  short: string;
  /** quay centre on the waterline (ABSOLUTE) */
  ax: number;
  az: number;
  /** sea-facing yaw of the harbour; the port frame's three.js yaw is yaw + π */
  yaw: number;
  tx: number;
  tz: number;
  nx: number;
  nz: number;
  /** terminal length along the quay, depth inland (m) */
  L: number;
  D: number;
  quayLen: number;
  seed: number;
  /** crane positions along the quay (u) */
  craneU: number[];
  /** crane paint (hex) */
  craneColor: number;
  /** gate (u, v) at the back + the spur gate point just outside it (ABSOLUTE) */
  gateU: number;
  gate: { ax: number; az: number; dirX: number; dirZ: number };
  berths: { u: number; len: number }[];
}

const CRANE_COLORS = [0xe8604f, 0x3f9fc4, 0xf2c14e, 0x5b6bd6, 0xe8604f, 0x2f8f7a];

/** ABSOLUTE x / z of a port-frame point. */
export function portX(P: PortSite, u: number, v: number): number {
  return P.ax + P.tx * u - P.nx * v;
}
export function portZ(P: PortSite, u: number, v: number): number {
  return P.az + P.tz * u - P.nz * v;
}
/** Port-frame u / v of an ABSOLUTE point. */
export function portU(P: PortSite, ax: number, az: number): number {
  return (ax - P.ax) * P.tx + (az - P.az) * P.tz;
}
export function portV(P: PortSite, ax: number, az: number): number {
  return -((ax - P.ax) * P.nx + (az - P.az) * P.nz);
}

const memo = new Map<string, PortSite | null>();
let memoSeed = NaN;

/** The terminal of an O01 harbour (null: Lake City, island quays, or a quay too short). Memoized. */
export function portOfHarbour(H: HarbourSite, seed = CONFIG.game.seed): PortSite | null {
  if (memoSeed !== seed || memo.size > 2000) {
    memo.clear();
    memoSeed = seed;
  }
  const hit = memo.get(H.id);
  if (hit !== undefined) return hit;
  const P = makePort(H, seed);
  memo.set(H.id, P);
  return P;
}

function makePort(H: HarbourSite, seed: number): PortSite | null {
  const m = /^harbour\.(-?\d+)_(-?\d+)$/.exec(H.id);
  if (!m || H.quayLen < 170) return null;
  const ci = +m[1], cj = +m[2];
  const r = (salt: number) => hash2(seed, ci, cj, 7300 + salt);
  const L = Math.round(Math.min(1400, Math.max(600, 420 + H.quayLen * 1.2 + r(1) * 380)) / 10) * 10;
  const D = Math.round((320 + r(2) * 200) / 10) * 10;
  // cranes: 4–10 in the middle of the quay, 58–70 m apart
  const n = Math.max(4, Math.min(10, Math.round(H.quayLen / 62) + 2 + Math.floor(r(3) * 2)));
  const gap = 58 + r(4) * 12;
  const craneU: number[] = [];
  for (let k = 0; k < n; k++) craneU.push((k - (n - 1) / 2) * gap);
  const gateU = (r(5) - 0.5) * L * 0.5;
  const gv = D + 16;
  const P: PortSite = {
    id: `${ci}_${cj}`,
    harbourId: H.id,
    name: `${H.name.replace(/ Harbour$/, '')} container terminal`.replace(/^Port (\S+) container/, 'Port $1 container'),
    short: H.name,
    ax: H.ax,
    az: H.az,
    yaw: H.yaw,
    tx: H.tx,
    tz: H.tz,
    nx: H.nx,
    nz: H.nz,
    L,
    D,
    quayLen: H.quayLen,
    seed: (Math.imul(ci, 73856093) ^ Math.imul(cj, 19349663) ^ seed) >>> 0,
    craneU,
    craneColor: CRANE_COLORS[Math.floor(r(6) * CRANE_COLORS.length)],
    gateU,
    gate: { ax: 0, az: 0, dirX: -H.nx, dirZ: -H.nz },
    berths: H.berths.map((b) => ({ u: (b.ax - H.ax) * H.tx + (b.az - H.az) * H.tz, len: b.len })),
  };
  P.gate.ax = portX(P, gateU, gv);
  P.gate.az = portZ(P, gateU, gv);
  return P;
}

/** Ports whose quay centre lies in the ABSOLUTE rect (± reach). Cheap: one cached harbour lookup per 8 km cell. */
export function portsInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: PortSite[] = [], seed = CONFIG.game.seed): PortSite[] {
  out.length = 0;
  const cell = CONFIG.terrain.harbour.cell;
  for (let j = Math.floor(minZ / cell); j <= Math.floor(maxZ / cell); j++) {
    for (let i = Math.floor(minX / cell); i <= Math.floor(maxX / cell); i++) {
      const H = harbourOfCell(i, j, seed);
      if (!H || H.ax < minX || H.ax > maxX || H.az < minZ || H.az > maxZ) continue;
      const P = portOfHarbour(H, seed);
      if (P) out.push(P);
    }
  }
  return out;
}

export function portById(id: string, seed = CONFIG.game.seed): PortSite | null {
  const m = /^(-?\d+)_(-?\d+)$/.exec(id.replace(/^port-/, ''));
  if (!m) return null;
  const H = harbourOfCell(+m[1], +m[2], seed);
  return H ? portOfHarbour(H, seed) : null;
}

const SCRATCH: PortSite[] = [];
let busy = false;

/** Distance-ish test: is the ABSOLUTE point within `margin` m of a terminal pad (quay face → back fence + gate apron)? */
export function onPortPad(P: PortSite, ax: number, az: number, margin: number): boolean {
  const u = portU(P, ax, az), v = portV(P, ax, az);
  return Math.abs(u) < P.L / 2 + margin && v > FACE_V - margin && v < P.D + 30 + margin;
}

/**
 * T5-N03-b: towns / highway planning keep off the terminals. Checks the 3 × 3 harbour cells around the point (cached
 * lookups). Pure + worker-safe.
 */
export function insidePortPad(ax: number, az: number, margin: number, seed = CONFIG.game.seed): boolean {
  if (busy) return false;
  try {
    const cell = CONFIG.terrain.harbour.cell;
    const i = Math.floor(ax / cell), j = Math.floor(az / cell);
    for (let dj = -1; dj <= 1; dj++)
      for (let di = -1; di <= 1; di++) {
        const H = harbourOfCell(i + di, j + dj, seed);
        if (!H) continue;
        const P = portOfHarbour(H, seed);
        if (P && onPortPad(P, ax, az, margin)) return true;
      }
  } catch {
    /* never break generation */
  }
  return false;
}

/**
 * Terrain pads (highway/net/corridors.ts, every terrain worker): the terminal = level 'road' strips at DECK_Y from the
 * quay face to the back fence (+ the gate apron), so the yard is flat, tree-free reclaimed land.
 */
export function portPadSegments(minX: number, minZ: number, maxX: number, maxZ: number, out: CorridorSegment[]): void {
  if (busy) return;
  busy = true;
  try {
    const reach = 1600;
    const list = portsInRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, SCRATCH);
    for (const P of list) {
      // the formation stops 8 m inside the quay face: its fill slope reaches the water right under the quay wall (the
      // apron over it is the deck mesh + one strip collider, Port.colliderStep)
      const v0 = FACE_V + APRON_STRIP, v1 = P.D + 30;
      const hv = (v1 - v0) / 2;
      const r = Math.sqrt((P.L / 2) * (P.L / 2) + (v1 + 10) * (v1 + 10));
      const cx = portX(P, 0, (v0 + v1) / 2), cz = portZ(P, 0, (v0 + v1) / 2);
      if (cx + r < minX || cx - r > maxX || cz + r < minZ || cz - r > maxZ) continue;
      const N = Math.max(1, Math.ceil(hv / 40));
      const hs = hv / N;
      const u = P.L / 2 - hs;
      for (let q = 0; q < N; q++) {
        const v = v0 + hs * (2 * q + 1);
        // formation 0.22 under ya: the pad ends 5 cm under DECK_Y (the deck mesh sits 3 cm over DECK_Y)
        out.push({ ax: portX(P, -u, v), az: portZ(P, -u, v), bx: portX(P, u, v), bz: portZ(P, u, v), ya: DECK_Y + 0.17, yb: DECK_Y + 0.17, halfWidth: hs, kind: 'road' });
      }
    }
  } catch {
    /* never break terrain generation */
  } finally {
    busy = false;
  }
}

// ─────────────────────────────── the yard (main thread, on demand) ───────────────────────────────
/** Yard block pitch (6 rows + a 22 m aisle) and the u of every aisle centre (same rule as portYard). */
export const BLOCK_PITCH = 6 * BOX.row + 22;
export function portAisles(P: PortSite): number[] {
  const nb = Math.max(2, Math.floor((P.L - 140 + 22) / BLOCK_PITCH));
  const uStart = -((nb - 1) * BLOCK_PITCH) / 2;
  const out: number[] = [];
  for (let k = 0; k < nb - 1; k++) out.push(uStart + k * BLOCK_PITCH + BLOCK_PITCH / 2);
  return out;
}
export const CARGO = ['empty', 'ducks', 'balls', 'sneakers', 'planks', 'tvs', 'fireworks'] as const;
export type CargoKind = (typeof CARGO)[number];

export interface YardBlock {
  /** centre (u, v), half extents (u, v), tiers (max), first column, column count, reefer (powered rack) */
  u: number;
  v: number;
  hu: number;
  hv: number;
  tiers: number;
  c0: number;
  cn: number;
  reefer: boolean;
}

/**
 * Columns are struct-of-arrays: centre (u, v), 40 ft (1) or 20 ft (0), tiers, first box index. Box b of column c is
 * `first[c] + tier`; per box: livery index, cargo kind (CARGO index; 0 = empty).
 */
export interface Yard {
  blocks: YardBlock[];
  colU: Float32Array;
  colV: Float32Array;
  colLong: Uint8Array;
  colTiers: Uint8Array;
  colFirst: Int32Array;
  colBlock: Int16Array;
  boxes: number;
  boxLivery: Uint8Array;
  boxCargo: Uint8Array;
  /** hazmat row frame (u, v of its centre, its length along u), reefer racks (u, v) */
  hazmat: { u: number; v: number; len: number; n: number };
  /** straddle-carrier aisles: u of each aisle centre, v range */
  aisles: number[];
  aisleV0: number;
  aisleV1: number;
}

export const LIVERIES = [0xd9503f, 0x2f6fb0, 0x3f8f5a, 0xe2a33b, 0x8a4f9e, 0x1f8a8f, 0xc9c3b8, 0x6b4a3a, 0xf08a5d, 0x4d5d73, 0xb8a6e8, 0xff7a6b, 0x5cc8d6, 0xffe39a] as const;

/** The yard of a port: blocks of 6 rows, 20 / 40 ft columns 2–6 high; `maxBoxes` trims the top tiers to fit. */
export function portYard(P: PortSite, maxBoxes: number): Yard {
  const r = (a: number, b: number, salt: number) => hash2(P.seed, a, b, salt);
  const rows = 6;
  const blockW = rows * BOX.row;
  const aisle = 22;
  const pitch = blockW + aisle;
  const vA = 82, vB = P.D - 64;
  const span = vB - vA;
  const split = span > 230;
  const halves = split ? 2 : 1;
  const halfLen = split ? (span - aisle) / 2 : span;
  const slots = Math.max(8, Math.min(40, Math.floor(halfLen / BOX.slot)));
  const u0 = -P.L / 2 + 70, u1 = P.L / 2 - 70;
  const nb = Math.max(2, Math.floor((u1 - u0 + aisle) / pitch));
  const uStart = -((nb - 1) * pitch) / 2;
  // hazmat row: the block slot at the +u end; reefer racks: the −u end
  const hazK = nb - 1;
  const cols = nb * halves * rows * Math.ceil(slots / 1);
  const colU = new Float32Array(cols), colV = new Float32Array(cols);
  const colLong = new Uint8Array(cols), colTiers = new Uint8Array(cols), colBlock = new Int16Array(cols);
  const colFirst = new Int32Array(cols);
  const blocks: YardBlock[] = [];
  const target = 2000 + r(1, 1, 1) * 7000;
  const avgT = Math.max(1.5, Math.min(5.4, target / Math.max(1, (nb - 1) * halves * rows * slots * 0.72)));
  let nc = 0;
  let boxes = 0;
  for (let k = 0; k < nb; k++) {
    if (k === hazK) continue;
    const u = uStart + k * pitch;
    for (let h = 0; h < halves; h++) {
      const vc = vA + halfLen / 2 + h * (halfLen + aisle);
      const tiers = Math.max(2, Math.min(6, Math.round(avgT + (r(k, h, 2) - 0.5) * 2.2)));
      const b: YardBlock = { u, v: vc, hu: blockW / 2, hv: (slots * BOX.slot) / 2, tiers, c0: nc, cn: 0, reefer: k === 0 };
      for (let row = 0; row < rows; row++) {
        const cu = u - blockW / 2 + BOX.row * (row + 0.5);
        let s = 0;
        while (s < slots) {
          const long = s + 1 < slots && r(k * 64 + row, h * 64 + s, 3) < 0.7;
          const len = long ? 2 : 1;
          const cv = vc - b.hv + BOX.slot * (s + len / 2);
          const q = r(k * 64 + row, h * 64 + s, 4);
          // the aisle-side rows and ends run a little lower (a stepped profile reads better than a wall)
          const edge = row === 0 || row === rows - 1 || s === 0 || s + len >= slots ? 1 : 0;
          let t = q < 0.04 ? 0 : Math.max(1, tiers - Math.floor(r(k * 64 + row, h * 64 + s, 5) * 2.2) - (edge && q < 0.5 ? 1 : 0));
          if (b.reefer) t = Math.min(t, 4);
          colU[nc] = cu;
          colV[nc] = cv;
          colLong[nc] = long ? 1 : 0;
          colTiers[nc] = t;
          colBlock[nc] = blocks.length;
          nc++;
          boxes += t;
          s += len;
        }
      }
      b.cn = nc - b.c0;
      blocks.push(b);
    }
  }
  // fit the pool: lower the tallest columns first
  let cap = 6;
  while (boxes > maxBoxes && cap > 1) {
    cap--;
    boxes = 0;
    for (let c = 0; c < nc; c++) {
      if (colTiers[c] > cap) colTiers[c] = cap;
      boxes += colTiers[c];
    }
  }
  const boxLivery = new Uint8Array(boxes), boxCargo = new Uint8Array(boxes);
  let bi = 0;
  for (let c = 0; c < nc; c++) {
    colFirst[c] = bi;
    for (let t = 0; t < colTiers[c]; t++) {
      const q = r(c, t, 9);
      boxLivery[bi] = Math.floor(q * LIVERIES.length) % LIVERIES.length;
      const w = r(c, t, 10);
      // empty 22 % · ducks 15 · balls 13 · sneakers 15 · planks 15 · tvs 17.5 · fireworks 2.5 (1 in 40)
      boxCargo[bi] = w < 0.22 ? 0 : w < 0.37 ? 1 : w < 0.5 ? 2 : w < 0.65 ? 3 : w < 0.8 ? 4 : w < 0.975 ? 5 : 6;
      bi++;
    }
  }
  const aisles: number[] = [];
  for (let k = 0; k < nb - 1; k++) aisles.push(uStart + k * pitch + pitch / 2);
  return {
    blocks,
    colU: colU.subarray(0, nc),
    colV: colV.subarray(0, nc),
    colLong: colLong.subarray(0, nc),
    colTiers: colTiers.subarray(0, nc),
    colFirst: colFirst.subarray(0, nc),
    colBlock: colBlock.subarray(0, nc),
    boxes,
    boxLivery,
    boxCargo,
    hazmat: (() => {
      const n = 12 + Math.floor(r(2, 2, 11) * 13);
      const len = Math.min(span - 10, Math.ceil(n / 2) * 13.5);
      return { u: uStart + hazK * pitch, v: vA + 6 + len / 2, len, n: Math.min(n, Math.floor(len / 13.5) * 2) };
    })(),
    aisles,
    aisleV0: vA - 6,
    aisleV1: vB + 6,
  };
}
