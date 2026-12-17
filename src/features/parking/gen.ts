import * as L from '../../world/gen/layout';
import { Rng, hash32 } from '../../core/rng';

/**
 * T5-N02 · PURE deck models (no three.js). Everything is in DECK-LOCAL coordinates (origin = the deck centre at street
 * level, axes = the deck's own; the deck stands at ABSOLUTE (ax, y0, az) rotated by three's rotY(yaw)). Angles of the
 * helix: my angle a → (r cos a, r sin a) in (x, z); three's rotY(β) maps a → a − β.
 *
 * Segments (D03): slab k (k = 0 … floors; 0 = the street level, floors = the roof) and rings (k, s) (k = 1 … floors,
 * s = 0 … 3: the columns of one side between slab k − 1 and slab k). Slab k's top is at y = k × floorH (deck-local).
 */

export const DEG = Math.PI / 180;
export const TAU = Math.PI * 2;

/** Vertigo's helix (deck-local). */
export const HX = {
  floors: 40,
  floorH: 3.35,
  slabT: 0.35,
  /** core shaft (glass) radius, parking disc outer radius, ramp inner / outer radius */
  rHole: 6,
  rDisc: 18.3,
  rIn: 19.0,
  rOut: 25.5,
  /** one floor = 2/3 of a turn of the helix */
  sweep: 240 * DEG,
  /** curb opening (± rad) where the ramp meets a floor */
  open: 12 * DEG,
  bays: 39,
  bayR: 15.65,
  bayGap: 15 * DEG,
  colIn: 18.65,
  colOut: 25.85,
  col: 0.6,
  /** elevator doors (deck angle): street side, roof side (the ski jump points the same way) */
  doorG: 300 * DEG,
  doorR: 120 * DEG,
  /** roof ski jump: starts at r = s0, `len` m long, `w` wide, lip slope 18° */
  jumpS0: 6.5,
  jumpLen: 26,
  jumpW: 6,
  rail: { r: 25.3, h: 1.1, n: 8 },
  /** the cars leave the floor beyond this radius */
  edgeR: 26.1,
} as const;

/** Floor k of the helix is rotated by k × 240° (my angle): three rotY(−k·sweep). */
export const helixRot = (k: number): number => -((k * HX.sweep) % TAU);

/** Roof ski-jump height (m above the roof) at s m from the deck axis along the jump. */
export function jumpH(s: number): number {
  const u = s - HX.jumpS0;
  if (u <= 3) return 0;
  if (u <= 14) return (u - 3) * 0.07;
  const w = u - 14;
  return 0.77 + 0.07 * w + ((Math.tan(18 * DEG) - 0.07) / (2 * (HX.jumpLen - 14))) * w * w;
}
export const JUMP_LIP_S = HX.jumpS0 + HX.jumpLen;

export type DeckKind = 'helix' | 'flat';

export interface RingDef {
  /** box centre (deck-local x, z) and half extents (x, z) */
  cx: number;
  cz: number;
  hx: number;
  hz: number;
  /** columns of this side: deck-local x, z pairs (the first `solid` get colliders) */
  cols: number[];
  solid: number;
}

export interface DeckModel {
  id: string;
  name: string;
  short: string;
  kind: DeckKind;
  /** ABSOLUTE centre at street level + three rotY */
  ax: number;
  az: number;
  y0: number;
  yaw: number;
  floors: number;
  floorH: number;
  slabT: number;
  /** slab box half extents (deck-local) */
  hx: number;
  hz: number;
  /** ring boxes (same for every floor) */
  rings: RingDef[];
  /** bays of every floor: [floor, x, z, yaw (three: forward = (sin, cos))] × n, deck-local */
  bays: Float32Array;
  nBays: number;
  /** car seed per bay (kind / paint / filled) */
  fill: number;
  seed: number;
  elevator: boolean;
  jump: boolean;
  /** plinth under floor 0 (m): hides a drop of the ground under a town deck */
  plinth: number;
  /** ABSOLUTE point the roof jump aims at (NaN = none) */
  tx: number;
  ty: number;
  tz: number;
  /** flat decks: W (x) × D (z), lanes on +x */
  W: number;
  D: number;
}

/** The ABSOLUTE footprint of Vertigo's city block (the same island CityGen leaves empty). */
export function vertigoLot(): { cx: number; cz: number; w: number; d: number } {
  const c = L.VERTIGO_CELL;
  const minX = L.X_LINES[c.i] + L.halfW(L.X_PROF[c.i]);
  const maxX = L.X_LINES[c.i + 1] - L.halfW(L.X_PROF[c.i + 1]);
  const minZ = L.Z_LINES[c.j] + L.halfW(L.Z_PROF[c.j]);
  const maxZ = L.Z_LINES[c.j + 1] - L.halfW(L.Z_PROF[c.j + 1]);
  return { cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2, w: maxX - minX, d: maxZ - minZ };
}

/**
 * Vertigo. `targetAx/Az` = ABSOLUTE point the roof jump aims at (the tallest downtown building): the whole tower turns
 * so its roof door + ski jump (deck angle doorR) face it.
 */
export function vertigoModel(seed: number, fill: number, targetAx: number, targetAz: number, targetY: number): DeckModel {
  const lot = vertigoLot();
  const at = Math.atan2(targetAz - lot.cz, targetAx - lot.cx);
  const yaw = HX.doorR - at; // three rotY: deck angle doorR → world angle `at`
  const rings = helixRings();
  const bays: number[] = [];
  for (let k = 0; k < HX.floors; k++) {
    const rot = -helixRot(k); // my-angle offset of floor k
    for (let j = 0; j < HX.bays; j++) {
      const t = ((j + 0.5) / HX.bays) * TAU; // floor-frame angle
      const tt = t > Math.PI ? t - TAU : t;
      if (Math.abs(tt) < HX.bayGap) continue; // the ramp opening
      const a = t + rot;
      if (k === 0) {
        // street level: keep the elevator lane (doorG) and the first ramp's foot clear
        if (angDist(a, HX.doorG) < 40 * DEG || angDist(a, 0) < 22 * DEG) continue;
      }
      bays.push(k, Math.cos(a) * HX.bayR, Math.sin(a) * HX.bayR, Math.PI / 2 - a);
    }
  }
  // a few cars on the roof (parked along the band's parapet, away from the jump)
  for (let j = 0; j < 9; j++) {
    const a = (250 + j * 11) * DEG;
    const r = 22.2;
    bays.push(HX.floors, Math.cos(a) * r, Math.sin(a) * r, Math.PI / 2 - a);
  }
  return {
    id: 'vertigo', name: 'Vertigo', short: 'Vertigo', kind: 'helix',
    ax: lot.cx, az: lot.cz, y0: L.ISLAND_TOP, yaw,
    floors: HX.floors, floorH: HX.floorH, slabT: HX.slabT,
    // D03 box of a round floor: a square of the disc's area (its corners still reach past the rim: see Cars.release)
    hx: HX.rOut * 0.9, hz: HX.rOut * 0.9,
    rings,
    bays: new Float32Array(bays), nBays: bays.length / 4,
    fill, seed: hash32(seed, 0x7e27, 1),
    elevator: true, jump: true, plinth: 0, tx: targetAx, ty: targetY, tz: targetAz,
    W: 2 * HX.rOut, D: 2 * HX.rOut,
  };
}

export function angDist(a: number, b: number): number {
  let d = (a - b) % TAU;
  if (d < -Math.PI) d += TAU;
  if (d > Math.PI) d -= TAU;
  return Math.abs(d);
}

/** 4 quadrant rings: deck angles [90s, 90s + 90), columns at 15° + 30j (inner + outer). */
function helixRings(): RingDef[] {
  const out: RingDef[] = [];
  const h = HX.rOut / 2;
  for (let s = 0; s < 4; s++) {
    const am = (90 * s + 45) * DEG;
    const cx = Math.sign(Math.round(Math.cos(am) * 1000)) * h, cz = Math.sign(Math.round(Math.sin(am) * 1000)) * h;
    const cols: number[] = [];
    for (let j = 0; j < 3; j++) {
      const a = (90 * s + 15 + 30 * j) * DEG;
      cols.push(Math.cos(a) * HX.colIn, Math.sin(a) * HX.colIn);
    }
    for (let j = 0; j < 3; j++) {
      const a = (90 * s + 15 + 30 * j) * DEG;
      cols.push(Math.cos(a) * HX.colOut, Math.sin(a) * HX.colOut);
    }
    out.push({ cx, cz, hx: h, hz: h, cols, solid: 3 });
  }
  return out;
}

// ─────────────────────────────── flat (town) decks ───────────────────────────────

/** Flat deck constants: two ramp lanes on +x (even floors rise along lane E from −z to +z, odd along lane O back). */
export const FL = {
  floorH: 3.0,
  slabT: 0.3,
  lane: 4.2,
  landing: 6.5,
  bayW: 2.6,
  bayD: 4.8,
  aisle: 6.4,
} as const;

/** Lanes: x range of lane E / O (deck-local). */
export function flatLanes(W: number): { e0: number; e1: number; o0: number; o1: number; plate: number } {
  const o1 = W / 2, o0 = o1 - FL.lane, e1 = o0, e0 = e1 - FL.lane;
  return { e0, e1, o0, o1, plate: e0 - 0.3 };
}

/**
 * A town deck on a lot (ABSOLUTE centre, yaw = three rotY so deck +z runs along the lot depth). 4–8 floors, 12–20
 * bays per floor, kicker on half of them.
 */
export function flatModel(id: string, name: string, ax: number, az: number, y0: number, yaw: number, w: number, d: number, seed: number, fill: number, floorsOverride = 0): DeckModel {
  const rng = Rng.from(seed, hash32(Math.round(ax), Math.round(az)), 0x9a2c);
  const W = Math.max(24, Math.min(30, w));
  const D = Math.max(30, Math.min(48, d));
  const floors = floorsOverride > 0 ? floorsOverride : rng.int(4, 8);
  const ln = flatLanes(W);
  const x0 = -W / 2, x1 = ln.plate;
  const rowA = x0 + FL.bayD / 2; // nose-out toward −x (the open side)
  const rowB = rowA + FL.bayD / 2 + FL.aisle + FL.bayD / 2; // nose toward the lanes
  const bays: number[] = [];
  const n = Math.floor((D - 2) / FL.bayW);
  for (let k = 0; k <= floors; k++) {
    for (let j = 0; j < n; j++) {
      const z = -D / 2 + 1 + (j + 0.5) * FL.bayW;
      if (!(k === 0 && z < -D / 2 + 8)) bays.push(k, rowA, z, -Math.PI / 2); // floor 0: the driveway at the A end
      if (rowB + FL.bayD / 2 <= x1 + 0.01 && k > 0 && Math.abs(z) < D / 2 - FL.landing - 1) bays.push(k, rowB, z, Math.PI / 2);
    }
  }
  const rings: RingDef[] = [];
  const xsNeg = [-W / 2 + 0.3, -W / 2 + FL.bayD + 0.3];
  const xsPos = [ln.plate + 0.12, ln.o0, W / 2 - 0.3];
  for (let s = 0; s < 4; s++) {
    const sx = s === 0 || s === 3 ? 1 : -1, sz = s < 2 ? 1 : -1;
    const cols: number[] = [];
    for (const x of sx > 0 ? xsPos : xsNeg) for (const z of [sz * (D / 2 - 0.3), (sz * D) / 5]) cols.push(x, z);
    rings.push({ cx: (sx * W) / 4, cz: (sz * D) / 4, hx: W / 4, hz: D / 4, cols, solid: cols.length / 2 });
  }
  return {
    id, name, short: name, kind: 'flat', ax, az, y0, yaw,
    floors, floorH: FL.floorH, slabT: FL.slabT,
    hx: W / 2, hz: D / 2, rings,
    bays: new Float32Array(bays), nBays: bays.length / 4,
    fill, seed: hash32(seed, Math.round(ax), Math.round(az)),
    elevator: false, jump: rng.chance(0.5), plinth: 0, tx: NaN, ty: NaN, tz: NaN,
    W, D,
  };
}

/** Is a deck-local point (on slab level) off the floor (the pour: promote / go ballistic)? */
export function offEdge(m: DeckModel, x: number, z: number): boolean {
  if (m.kind === 'helix') return x * x + z * z > HX.edgeR * HX.edgeR;
  return x < -m.W / 2 - 0.4 || x > m.W / 2 + 0.4 || z < -m.D / 2 - 0.4 || z > m.D / 2 + 0.4;
}

/** Inside the deck's core / solid parts a sliding car stops (helix: the glass shaft). */
export function coreBlock(m: DeckModel, x: number, z: number): boolean {
  return m.kind === 'helix' && x * x + z * z < (HX.rHole + 1.1) * (HX.rHole + 1.1);
}

/** Bay kind + paint + filled verdict (stable per deck + bay index). */
export function bayCar(m: DeckModel, b: number): { filled: boolean; kind: number; paint: number } {
  const h = hash32(m.seed, b, 0x51);
  const u = (h & 0xffff) / 65536;
  return { filled: u < m.fill, kind: (h >>> 16) % 8, paint: (h >>> 20) % 12 };
}
