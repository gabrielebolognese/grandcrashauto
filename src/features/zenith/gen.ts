/**
 * T5-N12 · Zenith: PURE model (no three.js, no DOM). ABSOLUTE metres, tower-local frame = the axis at the plaza
 * (x east, z south, y up from the plaza top). Y-plan: three glass lobes round a concrete core, stepping in at 8
 * setbacks, 20 modules of 51 m (200 floors of 5.1 m) to the roof at 1 020 m, a 180 m steel needle on top.
 */
import * as L from '../../world/gen/layout';

export const H_ROOF = 1020;
export const H_NEEDLE = 180;
export const H_TOTAL = H_ROOF + H_NEEDLE;
export const MOD_H = 51;
/** Body modules (0..19); index 20 = the needle. */
export const N_BODY = 20;
export const NEEDLE = 20;
export const N_MOD = 21;
export const FLOOR_H = 5.1;
export const SECTION_H = H_ROOF / 8;
export const CORE_R = 12;
/** Lobe directions (rad, x = cos, z = sin): east (the elevator), south-west (the lake), north-west. */
export const LOBE_A = [0, (2 * Math.PI) / 3, (4 * Math.PI) / 3];
/** Damper band (the glass atrium): module 18 (918..969 m). */
export const ATRIUM_MOD = 18;
export const ATRIUM_Y0 = ATRIUM_MOD * MOD_H;
export const ATRIUM_Y1 = ATRIUM_Y0 + MOD_H;
/** Damper: anchors ring (radius, height), cable length (11 s pendulum), ball radius. */
export const DAMPER = { anchorR: 13, anchorY: ATRIUM_Y1 - 4, cable: 30, ballR: 9, massT: 900 };
/** Elevator mast: cab centre x (tower-local), cab half size, deck heights. */
export const LIFT = { x: 56, half: 6.5, lower: 560, top: H_ROOF };
/** Top deck (crown disc), lower café deck, ramp, glass cantilever (tower-local). */
export const CROWN = { r: 36, thick: 2.2, armX0: 28, armX1: LIFT.x - LIFT.half, armHalfZ: 8 };
export const CAFE = { x0: 26, x1: LIFT.x - LIFT.half, halfZ: 18, thick: 2 };
/** Launch ramp on the crown's south edge (pointing +z, at the lake). */
export const RAMP = { z0: 16, len: 26, lip: 5, halfW: 6 };
/** Glass-floored cantilever on the crown's west edge. */
export const GLASS = { x0: -CROWN.r, x1: -CROWN.r - 24, halfZ: 8, pane: 4 };

/** Tip radius / lobe width of section s (0..7). */
export const tipR = (s: number): number => 46 - 3.5 * s;
export const lobeW = (s: number): number => 28 - 1 * s;
export const sectionOf = (h: number): number => Math.max(0, Math.min(7, Math.floor(h / SECTION_H)));
export const modOf = (h: number): number => Math.max(0, Math.min(N_BODY - 1, Math.floor(h / MOD_H)));

export interface ZenithSite {
  id: string;
  name: string;
  /** ABSOLUTE axis at the plaza. */
  ax: number;
  az: number;
  /** Plaza top (m). */
  y0: number;
  /** Beacon colour (hex). */
  beacon: number;
  neon: boolean;
}

type Source = () => ZenithSite[];
const sources: Source[] = [];

/** Other city-scale generators (B27 neon cores) can add towers: PURE, ABSOLUTE, deterministic. */
export function registerZenithSource(fn: Source): void {
  sources.push(fn);
}

let home: ZenithSite | null = null;
/** Lake City's Zenith: the merged plaza cells ZENITH_CELLS (CityGen reserves them), the axis a little north of centre. */
export function homeSite(): ZenithSite {
  if (home) return home;
  const c = L.ZENITH_CELLS;
  const minX = L.X_LINES[c.i0] + L.halfW(L.X_PROF[c.i0]), maxX = L.X_LINES[c.i1 + 1] - L.halfW(L.X_PROF[c.i1 + 1]);
  const minZ = L.Z_LINES[c.j0] + L.halfW(L.Z_PROF[c.j0]), maxZ = L.Z_LINES[c.j1 + 1] - L.halfW(L.Z_PROF[c.j1 + 1]);
  home = { id: 'home', name: 'Zenith', ax: (minX + maxX) / 2 - 6, az: (minZ + maxZ) / 2 - 2, y0: L.ISLAND_TOP, beacon: 0xff2a2a, neon: false };
  return home;
}

export function zenithSites(): ZenithSite[] {
  const out = [homeSite()];
  for (const s of sources) {
    try {
      out.push(...s());
    } catch {
      /* a broken source never kills the list */
    }
  }
  return out;
}

/** Lobe outline of section s in tower-local x/z (closed, CCW seen from above), from the core out to a rounded tip. */
export function lobeOutline(s: number, lobe: number, arcSeg = 8): number[] {
  const a = LOBE_A[lobe], ca = Math.cos(a), sa = Math.sin(a);
  const t = tipR(s), w = lobeW(s) / 2;
  const r0 = CORE_R * 0.4;
  const rc = t - w;
  const pts: number[] = [];
  // lobe frame: u = out along the axis, v = left; world = u·(ca, sa) + v·(−sa, ca)
  const push = (u: number, v: number) => pts.push(u * ca - v * sa, u * sa + v * ca);
  push(r0, -w);
  push(rc, -w);
  for (let i = 1; i < arcSeg; i++) {
    const th = -Math.PI / 2 + (Math.PI * i) / arcSeg;
    push(rc + Math.cos(th) * w, Math.sin(th) * w);
  }
  push(rc, w);
  push(r0, w);
  return pts;
}

/** Height of the setback ledges (top of section s = 0..6, where the lobes step in). */
export const ledgeY = (s: number): number => (s + 1) * SECTION_H;

/** Radial wall distance of the tower outline along direction ang (rad) at height h (tower-local, analytic). */
export function wallR(ang: number, h: number): number {
  if (h < 0 || h > H_ROOF) return 0;
  const s = sectionOf(h);
  const t = tipR(s), w = lobeW(s) / 2;
  let best = CORE_R;
  for (let k = 0; k < 3; k++) {
    let d = ang - LOBE_A[k];
    d = Math.atan2(Math.sin(d), Math.cos(d));
    const off = Math.abs(Math.sin(d));
    if (Math.cos(d) <= 0) continue;
    // ray from the axis at angle d off the lobe axis: hits the side (v = w) or the rounded tip
    const rSide = off > 1e-4 ? w / off : Infinity;
    const rc = t - w;
    // tip circle: |p − rc·e| = w with p = r·(cos d, sin d)
    const b = rc * Math.cos(d), disc = b * b - (rc * rc - w * w);
    const rTip = disc >= 0 ? b + Math.sqrt(disc) : 0;
    const r = rSide * Math.cos(d) <= rc ? rSide : Math.max(0, rTip);
    if (r > best) best = r;
  }
  return best;
}

/** Mass share of module k (t): heavier at the base. */
export function moduleMassT(k: number): number {
  if (k === NEEDLE) return 1800;
  return 52000 * (1.25 - 0.6 * (k / N_BODY));
}

/** Displayed floor of a height. */
export const floorAt = (h: number): number => Math.max(0, Math.round(h / FLOOR_H));
