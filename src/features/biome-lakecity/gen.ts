import { CONFIG } from '../../config';
import { features, southShoreZ } from '../../terrain/gen/geo';
import { hash2 } from '../../terrain/gen/noise';

/**
 * B01 · Lake City waterfront layout. PURE (no three.js, no DOM): ABSOLUTE metres, a function of the seed only, so
 * the same seed rebuilds the same marina, harbour and ferry terminal anywhere (main thread, workers, node benches).
 *
 * Along the city's south shore (the Halcyon Sea, W01), west → east:
 *  - the FERRY TERMINAL right where the city promenade ends (x ≈ seaWallEnd + 130): a plaza + a 24 m pier with a
 *    lifting linkspan at its tip (turbo down the promenade, launch off the ramp as the ferry pulls out);
 *  - the part-3 Fishing Pier (features().pierX, untouched);
 *  - the MARINA just east of the pier: a floating main walkway + 4 fingers 90 m long, 24 boats (3 recipes), and the
 *    FUEL DOCK pier with 8 tanks next to the last finger (the S07-style chain site);
 *  - the HARBOUR: a 240 m concrete quay on piles, 3 gantry cranes 70 m apart on its seaward rails (crane dominoes),
 *    120 containers in 6 blocks behind them, 3 berths (O01 harbour record).
 * The ferry lane (lane.ts, needs terrain heights) runs from the terminal across the sea to the far shore.
 * Local frame of a structure: +x east, +z south (out to sea), y up; yaw 0 = facing +z (CLAUDE.md conventions).
 */

export type BoatKind = 0 | 1 | 2;
/** Runabout 7 m · sail yacht 12 m (14 m mast) · motor yacht 18 m. */
export const BOAT_NAMES = ['runabout', 'sail yacht', 'motor yacht'] as const;
export const BOAT_LEN = [7, 12, 18] as const;
export const BOAT_BEAM = [2.5, 3.8, 5] as const;
/** Colour variants per recipe (separate BatchedMesh geometries: one draw call for all). */
export const BOAT_VARIANTS = 3;

/** Deck heights (m, scene y): floating docks, the fixed fuel pier, the harbour quay, the ferry terminal. */
export const DECK = { dock: 0.75, fuel: 1.7, quay: 2.4, terminal: 1.6 } as const;
/** Gantry crane: rail gauge (z), leg spacing (x), apex height above the quay, boom height, sea / land reach. */
export const CRANE = { gauge: 30, legX: 16, apex: 60, boomY: 44, outreach: 46, backreach: 16, spacing: 70 } as const;
/** ISO 40 ft container (m). */
export const BOX = { len: 12.2, h: 2.6, w: 2.44, pitch: 2.62 } as const;
/** The double-ended car ferry (local adapter until SH01; see ferry.ts). */
export const FERRY = { len: 86, beam: 18, deckY: 3.0, draft: 3.4 } as const;
/** Linkspan (the terminal's lifting car ramp). */
export const LINK = { len: 18, width: 8, liftDeg: 15 } as const;

export interface DockPiece {
  /** Index in the layout's docks list. */
  i: number;
  /** Centre (ABSOLUTE) at deck height. */
  ax: number;
  az: number;
  /** Along +z (fingers) or +x (the main walkway). */
  alongX: boolean;
  len: number;
  wid: number;
  finger: number; // -1 = the main walkway
}

export interface BoatSpot {
  i: number;
  ax: number;
  az: number;
  yaw: number;
  kind: BoatKind;
  variant: number;
  finger: number;
  /** Bobbing phase (rad). */
  phase: number;
  /** Kept on low quality (12 of 24). */
  low: boolean;
}

export interface StackSpot {
  block: number;
  ax: number;
  az: number;
  /** Containers in the stack (3–5). */
  h: number;
  /** Colour index (0..9) per tier. */
  colors: number[];
}

export interface BlockSpot {
  i: number;
  ax: number;
  az: number;
  /** Half extents of the block (m, x/z) and its tallest stack height (m). */
  hx: number;
  hz: number;
  top: number;
  stacks: number[];
}

export interface Berth {
  id: string;
  ax: number;
  az: number;
  /** Ship heading at the berth (rad, THREE yaw). */
  yaw: number;
  len: number;
  depth: number;
}

export interface LakeLayout {
  seed: number;
  pierX: number;
  marina: { x0: number; x1: number; walkZ: number; fingerZ0: number; fingerZ1: number; fingers: number[]; shoreMin: number; gangX: number };
  docks: DockPiece[];
  boats: BoatSpot[];
  fuel: { ax: number; z0: number; z1: number; width: number; tanks: { ax: number; az: number }[]; barge: { ax: number; az: number } };
  harbour: {
    x0: number;
    x1: number;
    zLand: number;
    zFace: number;
    cranes: { i: number; ax: number; az: number }[];
    stacks: StackSpot[];
    blocks: BlockSpot[];
    berths: Berth[];
    /** The `harbour` place: on the quay west of crane 1, looking east along the crane row. */
    view: { ax: number; az: number };
  };
  terminal: {
    ax: number;
    /** Pier: land edge, plaza end, linkspan hinge (z ABSOLUTE). */
    zLand: number;
    zPlaza: number;
    zHinge: number;
    pierHalf: number;
    plazaHalf: number;
    /** Ferry centre when docked at the city berth (it lies along z, its north end at the linkspan tip). */
    berthX: number;
    berthZ: number;
    shore: number;
  };
}

/** 10 container colours (pastel art-deco + a few workhorse ones). */
export const BOX_COLORS = [0xff7a6b, 0xffb38a, 0x9ee0c8, 0x5cc8d6, 0xffe39a, 0xb8a6e8, 0x8fd0ec, 0xfff4e0, 0x2aa3c4, 0xc8664f] as const;

let cache: LakeLayout | null = null;

/** Max / min of the part-3 south shoreline z over [x0, x1] (10 m steps). */
function shoreRange(x0: number, x1: number, seed: number): { min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  for (let x = x0; x <= x1 + 1e-6; x += 10) {
    const z = southShoreZ(x, seed);
    if (z < min) min = z;
    if (z > max) max = z;
  }
  return { min, max };
}

/** The whole waterfront for a seed (cached; pure). */
export function lakeLayout(seed = CONFIG.game.seed): LakeLayout {
  if (cache && cache.seed === seed) return cache;
  const F = features(seed);
  const px = F.pierX;
  const rnd = (i: number, salt: number) => hash2(seed, i, 7177, 4400 + salt);

  // ── marina (east of the pier) ──
  const fingers = [0, 1, 2, 3].map((k) => px + 112 + 32 * k);
  const mx0 = px + 96;
  const mx1 = fingers[3] + 10;
  const ms = shoreRange(mx0, mx1, seed);
  const walkZ = ms.max + 11; // main walkway centre (4 m wide), always over water
  const fingerZ0 = walkZ + 2;
  const fingerZ1 = fingerZ0 + 90;
  const docks: DockPiece[] = [];
  // main walkway: 4 sections along x
  const wl = (mx1 - mx0) / 4;
  for (let k = 0; k < 4; k++) docks.push({ i: docks.length, ax: mx0 + wl * (k + 0.5), az: walkZ, alongX: true, len: wl, wid: 4, finger: -1 });
  // fingers: 6 sections of 15 m each
  for (let f = 0; f < 4; f++) {
    for (let k = 0; k < 6; k++) docks.push({ i: docks.length, ax: fingers[f], az: fingerZ0 + 15 * (k + 0.5), alongX: false, len: 15, wid: 3, finger: f });
  }
  // boats: 3 per side per finger, moored alongside, bows out to sea (or in, seeded)
  const boats: BoatSpot[] = [];
  for (let f = 0; f < 4; f++) {
    for (const side of [-1, 1]) {
      for (let k = 0; k < 3; k++) {
        const i = boats.length;
        const r = rnd(i, 1);
        // bigger boats toward the outer ends of the fingers (deeper water)
        const kind = (r < 0.36 - 0.12 * k ? 0 : r < 0.78 - 0.08 * k ? 1 : 2) as BoatKind;
        const beam = BOAT_BEAM[kind];
        const zc = fingerZ0 + 14 + 29 * k + (rnd(i, 2) - 0.5) * 3;
        boats.push({
          i,
          ax: fingers[f] + side * (1.5 + 0.7 + beam / 2),
          az: zc,
          yaw: rnd(i, 3) < 0.7 ? 0 : Math.PI, // most bows point out to sea
          kind,
          variant: Math.floor(rnd(i, 4) * BOAT_VARIANTS) % BOAT_VARIANTS,
          finger: f,
          phase: rnd(i, 5) * Math.PI * 2,
          low: (f + k + (side > 0 ? 1 : 0)) % 2 === 0,
        });
      }
    }
  }

  // ── fuel dock: a fixed pier next to the last finger, 8 tanks on its east half, a fuel barge at its end ──
  const fx = fingers[3] + 24;
  const fz0 = ms.min - 4;
  const fz1 = walkZ + 72;
  const tanks: { ax: number; az: number }[] = [];
  for (let k = 0; k < 8; k++) tanks.push({ ax: fx + 2.2, az: walkZ + 6 + k * 8.2 });
  const fuel = { ax: fx, z0: fz0, z1: fz1, width: 8, tanks, barge: { ax: fx + 1, az: fz1 + 9 } };

  // ── harbour quay ──
  const hx0 = px + 300;
  const hx1 = hx0 + 240;
  const hs = shoreRange(hx0, hx1, seed);
  const zLand = hs.min - 8;
  const zFace = hs.max + 64;
  const railSea = zFace - 4;
  const cranes = [0, 1, 2].map((i) => ({ i, ax: hx0 + 50 + CRANE.spacing * i, az: railSea - CRANE.gauge / 2 }));
  // container yard behind the cranes: 2 rows × 3 blocks × 5 stacks (heights 3–5, 120 boxes total)
  const stacks: StackSpot[] = [];
  const blocks: BlockSpot[] = [];
  const yardZ1 = railSea - CRANE.gauge - 6; // landward rail − 6 m lane
  const rowZ = [yardZ1 - 5 * BOX.pitch * 0.5, yardZ1 - 5 * BOX.pitch * 1.5 - 7];
  const blockX = [hx0 + 85, hx0 + 155, hx0 + 210];
  const heights: number[] = [];
  for (let s = 0; s < 30; s++) heights.push(3 + Math.floor(rnd(s, 11) * 3));
  // nudge to exactly 120 boxes, deterministic
  let sum = heights.reduce((a, b) => a + b, 0);
  for (let s = 0; sum !== 120 && s < 300; s++) {
    const k = s % 30;
    if (sum > 120 && heights[k] > 3) {
      heights[k]--;
      sum--;
    } else if (sum < 120 && heights[k] < 5) {
      heights[k]++;
      sum++;
    }
  }
  for (let r = 0; r < 2; r++) {
    for (let b = 0; b < 3; b++) {
      const bi = blocks.length;
      const bx = blockX[b] + (r ? -26 : 0);
      const bz = rowZ[r];
      const ids: number[] = [];
      let top = 0;
      for (let s = 0; s < 5; s++) {
        const si = stacks.length;
        const h = heights[si];
        const colors: number[] = [];
        for (let t = 0; t < h; t++) colors.push(Math.floor(rnd(si * 8 + t, 12) * BOX_COLORS.length) % BOX_COLORS.length);
        stacks.push({ block: bi, ax: bx, az: bz + (s - 2) * BOX.pitch, h, colors });
        ids.push(si);
        top = Math.max(top, h * BOX.h);
      }
      blocks.push({ i: bi, ax: bx, az: bz, hx: BOX.len / 2 + 0.3, hz: (5 * BOX.pitch) / 2 + 0.2, top, stacks: ids });
    }
  }
  const berths: Berth[] = [0, 1, 2].map((k) => ({ id: `lakecity-${k + 1}`, ax: hx0 + 45 + 75 * k, az: zFace + 22, yaw: Math.PI / 2, len: 150, depth: 18 }));

  // ── ferry terminal at the end of the promenade ──
  const tx = CONFIG.terrain.seaWallEndX + 130;
  const ts = shoreRange(tx - 40, tx + 40, seed);
  const tLand = ts.min - 26;
  const tPlaza = ts.max + 14;
  const tHinge = ts.max + 118;
  const terminal = {
    ax: tx,
    zLand: tLand,
    zPlaza: tPlaza,
    zHinge: tHinge,
    pierHalf: 12,
    plazaHalf: 40,
    berthX: tx,
    berthZ: tHinge + LINK.len + FERRY.len / 2 + 0.6,
    shore: ts.max,
  };

  cache = {
    seed,
    pierX: px,
    marina: { x0: mx0, x1: mx1, walkZ, fingerZ0, fingerZ1, fingers, shoreMin: ms.min, gangX: mx0 + 8 },
    docks,
    boats,
    fuel,
    harbour: { x0: hx0, x1: hx1, zLand, zFace, cranes, stacks, blocks, berths, view: { ax: hx0 + 12, az: zFace - 18 } },
    terminal,
  };
  return cache;
}

/**
 * O01 harbour record (the single source of harbours / lanes is O01's `shippingInRect`; until it lands this is the
 * B01 part of it): the Coastline harbour, 3 berths 18 m deep, where SH01 container ships and the ferry dock.
 */
export function lakeCityHarbour(seed = CONFIG.game.seed): { id: string; name: string; ax: number; az: number; depth: number; berths: Berth[] } {
  const L = lakeLayout(seed);
  const T = L.terminal;
  return {
    id: 'lakecity',
    name: 'Coastline Harbour',
    ax: (L.harbour.x0 + L.harbour.x1) / 2,
    az: L.harbour.zFace,
    depth: 18,
    berths: [...L.harbour.berths, { id: 'lakecity-ferry', ax: T.berthX, az: T.berthZ, yaw: 0, len: FERRY.len, depth: 8 }],
  };
}

// ─────────────────────────────── dredged water (terrain hook, worker-safe) ───────────────────────────────
interface Dredge {
  x0: number;
  x1: number;
  z0: number;
  z1: number;
  floor: number;
  blend: number;
}
let dredgeSeed = NaN;
let dredges: Dredge[] = [];
const dredgeBox = { x0: 0, x1: 0, z0: 0, z1: 0 };

function dredgeList(seed: number): Dredge[] {
  if (seed === dredgeSeed) return dredges;
  dredgeSeed = seed;
  const L = lakeLayout(seed);
  const H = L.harbour;
  const M = L.marina;
  const T = L.terminal;
  dredges = [
    // the harbour basin in front of the quay: 14 m (container ships at the 3 berths)
    { x0: H.x0 - 30, x1: H.x1 + 30, z0: H.zFace - 2, z1: H.zFace + 150, floor: -14, blend: 70 },
    // the marina basin: 4 m under the boats (keels), out past the finger ends
    { x0: M.x0 - 12, x1: L.fuel.ax + 22, z0: M.walkZ - 3, z1: M.fingerZ1 + 30, floor: -4, blend: 40 },
    // the ferry berth + channel straight out to sea
    { x0: T.ax - 45, x1: T.ax + 45, z0: T.zHinge - 4, z1: T.zHinge + 520, floor: -9, blend: 60 },
  ];
  dredgeBox.x0 = Math.min(...dredges.map((d) => d.x0 - d.blend));
  dredgeBox.x1 = Math.max(...dredges.map((d) => d.x1 + d.blend));
  dredgeBox.z0 = Math.min(...dredges.map((d) => d.z0 - d.blend));
  dredgeBox.z1 = Math.max(...dredges.map((d) => d.z1 + d.blend));
  return dredges;
}

/**
 * B01 · the dredged harbour, marina and ferry channel (terrain/gen/height.ts calls it for sea points, c < 0): the
 * seabed is lowered toward each basin's floor (never raised), faded over `blend` m outside the basin and over the
 * first 30 m offshore (beaches and the quay's land side stay untouched). Pure, ABSOLUTE, a few compares when far.
 */
export function lakeCityDredge(ax: number, az: number, h: number, c: number, seed: number): number {
  const list = dredgeList(seed);
  if (ax < dredgeBox.x0 || ax > dredgeBox.x1 || az < dredgeBox.z0 || az > dredgeBox.z1) return h;
  const shore = c > -5 ? 0 : c < -30 ? 1 : (-5 - c) / 25;
  if (shore <= 0) return h;
  let out = h;
  for (const d of list) {
    const dx = Math.max(d.x0 - ax, ax - d.x1, 0);
    const dz = Math.max(d.z0 - az, az - d.z1, 0);
    const dist = Math.sqrt(dx * dx + dz * dz);
    if (dist >= d.blend) continue;
    const t = dist / d.blend;
    const inside = (1 - t * t * (3 - 2 * t)) * shore * shore * (3 - 2 * shore);
    const v = h + inside * Math.min(0, d.floor - h);
    if (v < out) out = v;
  }
  return out;
}
