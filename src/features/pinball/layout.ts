/**
 * T6-N06 · the "Crash Valley" table layout in DECK space: X across (+X = the player's LEFT when looking up the table,
 * the game's car convention), Y = playfield normal (surface at 0), Z up the slope (flippers near 0, backbox at 1 640).
 * Written in u = screen-right metres (X = −u) so it reads like a pinball sketch. Pure data, no three / Rapier.
 */

export const HALF_W = 350;
export const Z0 = -90; // bottom wall
export const Z_TOP = 1640; // top of the arc
export const ARC_Z = 1290; // arc centre
export const LANE_U0 = 300; // plunger lane divider (screen right)
export const LANE_U1 = 350;
export const PIT = { u0: -40, u1: 40, z0: Z0, z1: 30 } as const;
/** Section edges along Z (6 sections). */
export const SEC_EDGES = [Z0, 200, 490, 780, 1070, 1360, Z_TOP + 20] as const;
export const NSEC = 6;

export const X = (u: number): number => -u;

export function secOf(z: number): number {
  for (let k = NSEC - 1; k >= 0; k--) if (z >= SEC_EDGES[k]) return k;
  return 0;
}
export const secMid = (k: number): number => (SEC_EDGES[k] + SEC_EDGES[k + 1]) / 2;

export interface WallDef { ax: number; az: number; bx: number; bz: number; h: number; t: number; chrome: boolean }
export interface BumperDef { x: number; z: number; r: number }
export interface SlingDef { ax: number; az: number; bx: number; bz: number; cx: number; cz: number; nx: number; nz: number }
export interface FlipperDef { px: number; pz: number; len: number; rest: number; up: number; side: 'left' | 'right'; color: number }
export interface TargetDef { x: number; z: number; w: number }
export interface Pt { x: number; y: number; z: number }
export interface RampDef { pts: Pt[]; width: number; top: number }
export interface LoopDef { x: number; z: number; r: number; shift: number; width: number }
export interface SpinnerDef { x: number; z: number; w: number }

const D = Math.PI / 180;
const w = (au: number, az: number, bu: number, bz: number, h = 14, t = 6, chrome = true): WallDef => ({ ax: X(au), az, bx: X(bu), bz, h, t, chrome });

export function walls(): WallDef[] {
  const out: WallDef[] = [
    w(-HALF_W, Z0, -HALF_W, ARC_Z), // left outer rail
    w(HALF_W, Z0, HALF_W, ARC_Z), // right outer rail (plunger lane outside)
    w(-HALF_W, Z0, HALF_W, Z0, 14, 8), // bottom
    w(LANE_U0, Z0, LANE_U0, 1230, 10, 5), // plunger lane divider
    w(-96, 108, -312, 330, 9, 5), // left inlane guide
    w(96, 108, 282, 330, 9, 5), // right inlane guide
    w(-HALF_W, 120, -322, 90, 9, 5, false), // left outlane kink
    w(LANE_U0, 120, 290, 100, 9, 5, false),
  ];
  // N06-b: rollover lane guides at the top (4 short chrome posts-walls between the 3 lanes)
  for (const u of LANES.guides) out.push(w(u, LANES.z0, u, LANES.z1, 9, 4));
  // top arc: 18 segments from the right rail over the top to the left rail
  const R = HALF_W, N = 18;
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * Math.PI, a1 = ((i + 1) / N) * Math.PI;
    out.push(w(Math.cos(a0) * R, ARC_Z + Math.sin(a0) * R, Math.cos(a1) * R, ARC_Z + Math.sin(a1) * R));
  }
  return out;
}

export function flippers(): FlipperDef[] {
  const A = 50 * D;
  return [
    // left: pivot at u −86 (deck X +86), rest pointing to the centre and down (Ry 150°), up = +50°
    { px: X(-86), pz: 100, len: 90, rest: 150 * D, up: 150 * D + A, side: 'left', color: 0x5cc8d6 },
    { px: X(86), pz: 100, len: 90, rest: 30 * D, up: 30 * D - A, side: 'right', color: 0xff7a6b },
    // upper right (60 m) on the right flank
    { px: X(238), pz: 760, len: 60, rest: 30 * D, up: 30 * D - A, side: 'right', color: 0xffb38a },
  ];
}

export function bumpers(r: number): BumperDef[] {
  return [
    { x: X(-70), z: 1240, r }, { x: X(70), z: 1240, r }, { x: X(0), z: 1135, r },
    { x: X(-205), z: 965, r }, { x: X(120), z: 950, r },
  ];
}

export function slings(): SlingDef[] {
  // kicking face A → B, back corner C near the inlane guide, normal toward the centre / up the table
  const n = 1 / Math.sqrt(125 * 125 + 65 * 65);
  return [
    { ax: X(-120), az: 178, bx: X(-185), bz: 302, cx: X(-205), cz: 230, nx: X(125 * n), nz: 65 * n },
    { ax: X(120), az: 178, bx: X(185), bz: 302, cx: X(196), cz: 228, nx: X(-125 * n), nz: 65 * n },
  ];
}

export function targets(): TargetDef[] {
  return [-28, -14, 0, 14, 28].map((u) => ({ x: X(u), z: 820, w: 12 }));
}

const p = (u: number, y: number, z: number): Pt => ({ x: X(u), y, z });

export function ramps(): RampDef[] {
  return [
    {
      width: 16, top: 5,
      pts: [p(-190, 0, 466), p(-190, 5, 540), p(-190, 20, 660), p(-195, 30, 770), p(-215, 33, 850), p(-250, 33, 885), p(-285, 31, 860), p(-295, 26, 780), p(-295, 14, 620), p(-295, 4, 490), p(-295, 0.2, 430)],
    },
    {
      width: 16, top: 5,
      pts: [p(150, 0, 496), p(150, 5, 570), p(150, 20, 690), p(155, 30, 800), p(175, 33, 880), p(210, 33, 915), p(245, 31, 890), p(262, 26, 810), p(265, 14, 640), p(265, 4, 510), p(265, 0.2, 440)],
    },
  ];
}

export function loop(): LoopDef {
  return { x: X(222), z: 1030, r: 35, shift: 16, width: 15 };
}

export function spinner(): SpinnerDef {
  return { x: X(-150), z: 1060, w: 30 };
}

/**
 * N06-b · rollover lanes at the top of the table: 3 lanes between 4 guides; rolling through one lights it, the
 * flippers rotate the lit pattern, all 3 lit = bonus multiplier up. Lamps sit just below the lane mouths.
 */
export const LANES = { u: [-60, 0, 60], guides: [-90, -30, 30, 90], z0: 1500, z1: 1580, sense0: 1515, sense1: 1570, lampZ: 1478 } as const;

/** Plunger lane: car rest point (deck), plunger head z. */
export const PLUNGER = { x: X((LANE_U0 + LANE_U1) / 2), z: Z0 + 32, headZ: Z0 + 16 };

/** Leg pairs (deck z) at u ±330. */
export const LEG_Z = [-60, 260, 580, 900, 1220, 1540] as const;
export const LEG_U = 330;

/** Canopy (upper third), pane size, height above the playfield. */
export const CANOPY = { z0: 1100, z1: 1600, u0: -325, u1: 325, pane: 50, y: 58 } as const;

/** Backbox: centred at u 0, its foot at deck z 1 660. Board 128 × 32 dots. */
export const BACKBOX = { z: Z_TOP + 26, w: 196, h: 74, board: { cols: 128, rows: 32, pitch: 1.4, y0: 14 } } as const;

/** The multiball chute drop point (deck). */
export const CHUTE = { x: 0, y: 46, z: 1420 } as const;

/** Bounds in deck space for "on the table". */
export function inTable(x: number, y: number, z: number): boolean {
  return x > -HALF_W - 12 && x < HALF_W + 12 && z > Z0 - 14 && z < Z_TOP + 30 && y > -45 && y < 95;
}

/** Plunger zone (deck): in the lane, below the divider's open end. */
export function inLane(x: number, z: number): boolean {
  return x < X(LANE_U0) && x > X(LANE_U1) && z < Z0 + 90;
}

/** Outlane / drain zone below the inlane guides (deck x/z), or in the pit hole. */
export function inDrain(x: number, y: number, z: number): 'pit' | 'outlane' | null {
  const u = -x;
  if (u > PIT.u0 && u < PIT.u1 && z < PIT.z1 && y < -6) return 'pit';
  if (u <= -96 && u > -HALF_W) {
    const gz = 108 + ((u + 96) / (-312 + 96)) * (330 - 108);
    if (z < gz - 10 && z < 330) return 'outlane';
  }
  if (u >= 96 && u < LANE_U0) {
    const gz = 108 + ((u - 96) / (282 - 96)) * (330 - 108);
    if (z < gz - 10 && z < 330) return 'outlane';
  }
  return null;
}
