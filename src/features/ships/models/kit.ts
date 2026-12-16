import * as THREE from 'three';
import { GeoBuilder, NO_WIN, PAINT, curve, type Curve, type Mat, type RGB } from '../../../plane/models/builder';
import type { ShipPartKind } from '../types';
import type { ShipGlow } from './material';

export { rgb, mix, scale, v3, PAINT, MATTE, GLASS, METAL, DARK, RUBBER, type RGB, type Mat } from '../../../plane/models/builder';

/**
 * SH01 · the ship construction kit. A design function (designs/*.ts) runs once per LOD (0 near, 1 mid, 2 merged far)
 * against a `ShipKit`: it lofts the hull (`hull()`: stations every ~L/40, flat bottom + bilge (superellipse) + flare,
 * raked stem, bulbous bow, transom, sheer, camber, boot-top stripe; split into the named hull sections) and stacks
 * prisms (tiers with procedural windows), cylinders, boxes, lights, cargo slots on it. Design space: keel baseline
 * y = 0, waterline y = T, stern −L/2 … stem +L/2, port +X. Every part is its own GeoBuilder (part id in aFx.w) so the
 * template can merge them in part order (contiguous triangle ranges per part: SH03 pieces).
 */

export type Pt = readonly [number, number];

/** Window styles (models/material.ts WIN_STYLES). */
export const WIN = { none: 0, cabin: 1, balcony: 2, band: 3, bridge: 4, porthole: 5, ferry: 6, island: 7 } as const;
/** Emissive codes (aFx.z): warm self-lit at night, pool water, bright lamp. */
export const EM = { none: 0, warm: 1, pool: 2, lamp: 3 } as const;
/** Animated surfaces (aFx.x): 1–2 radar scanners, 3 bow visor, 4 stern ramp. */
export const SURF = { none: 0, radar1: 1, radar2: 2, visor: 3, ramp: 4 } as const;

export interface PartSpec {
  name: string;
  kind: ShipPartKind;
  compartments?: number;
  fuelKg?: number;
  oilKg?: number;
  /** relative mass weight (default: by box volume × kind density) */
  massW?: number;
}

export interface ColliderSpec {
  part: string;
  /** design-space convex hull points (x, y, z …) or a box */
  points?: number[];
  box?: { c: [number, number, number]; h: [number, number, number] };
}

export interface CargoSlot {
  part: string;
  x: number;
  y: number;
  z: number;
  /** half sizes */
  hx: number;
  hy: number;
  hz: number;
  yaw: number;
  color: number;
  tier: number;
}

export interface Spot {
  x: number;
  y: number;
  z: number;
  yaw: number;
}

export interface HullDef {
  L: number;
  B: number;
  T: number;
  /** deck-edge height along u (0 = transom, 1 = stem) */
  sheer: Pt[];
  /** keel / bottom centreline height along u */
  keel: Pt[];
  /** half-breadth as a fraction of B/2 along u: at the deck edge, at the waterline, of the flat bottom */
  deckHB: Pt[];
  wlHB: Pt[];
  botHB: Pt[];
  /** bilge superellipse exponent along u (1 = straight V, 2 = round, 6 = boxy) */
  bilge: Pt[];
  /** bottom rise per metre outward (V hulls) */
  deadrise?: number;
  /** flare curve exponent above the waterline (1 straight, 2 = flares out near the deck) */
  flare?: number;
  /** deck crown at the centreline (m) */
  camber?: number;
  /** bulwark height above the deck edge (m), u range */
  bulwark?: { h: number; u0: number; u1: number };
  /** bulbous bow (design space): tip z, centre y, radius, length */
  bulb?: { z: number; y: number; r: number; len: number };
  /** boot-top band: m below / above the waterline */
  boot: [number, number];
  colors: { top: RGB; boot: RGB; bottom: RGB; deck: RGB; bulwarkIn?: RGB };
  topMat?: Mat;
  deckMat?: Mat;
  /** station counts per LOD */
  stations: [number, number, number];
}

export interface HullPart {
  name: string;
  u0: number;
  u1: number;
}

/** One lofted station (design space, one side). */
interface Station {
  u: number;
  z: number;
  yk: number;
  yd: number;
  hw: number;
  hd: number;
  bands: { x: number[]; y: number[]; color: RGB; mat: Mat }[];
}

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _n = new THREE.Vector3();

function superG(s: number, n: number): number {
  if (s <= 0) return 0;
  if (s >= 1) return 1;
  return Math.pow(1 - Math.pow(1 - s, n), 1 / n);
}

export class ShipKit {
  readonly geo: GeoBuilder[] = [];
  readonly specs: PartSpec[];
  private index = new Map<string, number>();
  g: GeoBuilder;
  glows: ShipGlow[] = [];
  cargo: CargoSlot[] = [];
  vehicles: CargoSlot[] = [];
  colliders: ColliderSpec[] = [];
  party: Spot[] = [];
  boards: THREE.Vector3[] = [];
  /** SH03: lifeboats in davits (design space; filled by design.lifeboat at LOD 0): x, y, z, length, radius */
  boats: { x: number; y: number; z: number; l: number; r: number }[] = [];
  props: { x: number; y: number; z: number; r: number; side: -1 | 0 | 1 }[] = [];
  rudders: THREE.Vector3[] = [];
  funnels: THREE.Vector3[] = [];
  regions: { name: string; c: [number, number, number]; h: [number, number, number] }[] = [];
  helm = new THREE.Vector3();
  bowThruster: THREE.Vector3 | null = null;
  /** animated surface pivots (design space): radar scanners spin about Y, the visor / ramp hinge about X */
  pivots: { surf: number; p: [number, number, number]; axis: [number, number, number] }[] = [];
  gullAt: THREE.Vector3 | null = null;
  /** hull stations (design space), filled by hull() */
  table: { z: number[]; hw: number[]; yk: number[]; yd: number[]; cb: number[] } = { z: [], hw: [], yk: [], yd: [], cb: [] };
  private sheerC: Curve = () => 0;
  private deckC: Curve = () => 0;
  private camberC = 0;
  private L = 1;
  private B = 1;

  constructor(readonly lod: 0 | 1 | 2, parts: PartSpec[]) {
    this.specs = parts;
    parts.forEach((p, i) => {
      const g = new GeoBuilder();
      g.part = i;
      this.geo.push(g);
      this.index.set(p.name, i);
    });
    this.g = this.geo[0];
  }

  /** Switch the current part (every primitive below writes into it). */
  part(name: string): GeoBuilder {
    const i = this.index.get(name);
    if (i === undefined) throw new Error(`[ships] unknown part ${name}`);
    this.g = this.geo[i];
    return this.g;
  }

  partIndex(name: string): number {
    return this.index.get(name) ?? 0;
  }

  /** Detail switch: LOD ≤ max. */
  at(max: 0 | 1 | 2): boolean {
    return this.lod <= max;
  }

  /** Centreline deck height at design z (after hull()). */
  deckY(z: number): number {
    const u = (z + this.L / 2) / this.L;
    return this.sheerC(u) + this.camberC;
  }

  /** Deck-edge half-breadth at design z. */
  deckHalf(z: number): number {
    const u = (z + this.L / 2) / this.L;
    return Math.max(0, this.deckC(u)) * this.B * 0.5;
  }

  private reset(o: { color: RGB; mat?: Mat; style?: number; em?: number; surf?: number }): GeoBuilder {
    const g = this.g;
    g.color = o.color;
    g.mat = o.mat ?? PAINT;
    g.variant = o.style ?? 0;
    g.sway = o.em ?? 0;
    g.surf = o.surf ?? 0;
    g.winS = 0;
    g.winT = NO_WIN;
    return g;
  }

  // ─────────────────────────────── primitives ───────────────────────────────

  /** Axis-aligned box (design space). */
  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, color: RGB, o: { mat?: Mat; em?: number; surf?: number } = {}): void {
    this.reset({ color, mat: o.mat, em: o.em, surf: o.surf }).box(cx, cy, cz, hx, hy, hz);
  }

  /** Box rotated about Y (yaw rad) — vents, deck boxes at an angle. */
  boxYaw(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, yaw: number, color: RGB, o: { mat?: Mat; em?: number } = {}): void {
    const g = this.reset({ color, mat: o.mat, em: o.em });
    g.push(new THREE.Matrix4().makeRotationY(yaw).setPosition(cx, cy, cz));
    g.box(0, 0, 0, hx, hy, hz);
    g.pop();
  }

  /** Horizontal plate facing up (deck patches, markings: lift them 2–5 cm). */
  plate(x0: number, x1: number, z0: number, z1: number, y: number, color: RGB, o: { mat?: Mat; em?: number } = {}): void {
    const g = this.reset({ color, mat: o.mat, em: o.em });
    const a = g.vtx(x0, y, z0, 0, 1, 0);
    g.vtx(x1, y, z0, 0, 1, 0);
    g.vtx(x1, y, z1, 0, 1, 0);
    g.vtx(x0, y, z1, 0, 1, 0);
    // (x0,z0) → (x1,z0) → (x1,z1): (+x) × (+x,+z) = up when x1 > x0, z1 > z0
    if ((x1 - x0) * (z1 - z0) > 0) g.quad(a, a + 3, a + 2, a + 1);
    else g.quad(a, a + 1, a + 2, a + 3);
  }

  /** A horizontal plate rotated about Y around (cx, cz) (angled deck lines). */
  plateYaw(cx: number, cz: number, hx: number, hz: number, y: number, yaw: number, color: RGB, o: { mat?: Mat; em?: number } = {}): void {
    const g = this.reset({ color, mat: o.mat, em: o.em });
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    const P = (x: number, z: number) => g.vtx(cx + x * c + z * s, y, cz - x * s + z * c, 0, 1, 0);
    const a = P(-hx, -hz);
    P(-hx, hz);
    P(hx, hz);
    P(hx, -hz);
    g.quad(a, a + 1, a + 2, a + 3);
  }

  /** Cylinder / cone between two points. */
  cyl(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, r0: number, r1: number, seg: number, color: RGB, o: { mat?: Mat; em?: number; caps?: boolean; surf?: number } = {}): void {
    this.reset({ color, mat: o.mat, em: o.em, surf: o.surf }).cylinder(_a.set(x0, y0, z0).clone(), _b.set(x1, y1, z1).clone(), r0, r1, seg, o.caps ?? true);
  }

  /** Surface of revolution around a vertical axis at (cx, cz): profile [r, y][] (y ascending), outward normals. */
  latheY(cx: number, y0: number, cz: number, profile: Pt[], seg: number, color: RGB, o: { mat?: Mat; em?: number; sx?: number } = {}): void {
    const g = this.reset({ color, mat: o.mat, em: o.em });
    // lathe() revolves around local Z: rotate local Z → +Y (x stays x)
    const m = new THREE.Matrix4().makeRotationX(-Math.PI / 2).premultiply(new THREE.Matrix4().makeScale(o.sx ?? 1, 1, 1)).setPosition(cx, y0, cz);
    g.push(m);
    g.lathe(profile.map(([r, y]) => [r, y] as [number, number]), seg);
    g.pop();
  }

  /** Thin double-sided strip along a polyline at height y..y+h (railings, nets, screens). */
  rail(pts: Pt[], y: number, h: number, color: RGB, o: { mat?: Mat } = {}): void {
    const g = this.reset({ color, mat: o.mat });
    for (let i = 0; i < pts.length - 1; i++) {
      const [x0, z0] = pts[i];
      const [x1, z1] = pts[i + 1];
      const dx = x1 - x0;
      const dz = z1 - z0;
      const l = Math.sqrt(dx * dx + dz * dz) || 1;
      const nx = dz / l;
      const nz = -dx / l;
      for (const sgn of [1, -1]) {
        const a = g.vtx(x0, y, z0, nx * sgn, 0, nz * sgn);
        g.vtx(x1, y, z1, nx * sgn, 0, nz * sgn);
        g.vtx(x1, y + h, z1, nx * sgn, 0, nz * sgn);
        g.vtx(x0, y + h, z0, nx * sgn, 0, nz * sgn);
        // facing (nx, nz) · sgn
        _a.set(x1 - x0, 0, z1 - z0);
        _b.set(0, h, 0);
        _n.crossVectors(_a, _b);
        if (_n.x * nx * sgn + _n.z * nz * sgn > 0) g.quad(a, a + 1, a + 2, a + 3);
        else g.quad(a, a + 3, a + 2, a + 1);
      }
    }
  }

  /**
   * Vertical prism from a plan polygon (x, z; any winding) between y0 and y1: walls with window coordinates
   * (s = metres along the perimeter + sOff, t = metres above y0), a top cap (optional bottom). `taper` scales the top
   * around the plan centroid, `shiftZ` moves it (raked funnels / masts). Front / back walls can use `frontStyle`.
   */
  prism(plan: Pt[], y0: number, y1: number, o: {
    color: RGB; mat?: Mat; style?: number; frontStyle?: number; sideStyle?: number; topColor?: RGB; topMat?: Mat; top?: boolean; bottom?: boolean;
    taper?: number; shiftZ?: number; em?: number; sOff?: number; topEm?: number;
  }): void {
    const n = plan.length;
    if (n < 3) return;
    let area = 0;
    let cx = 0;
    let cz = 0;
    for (let i = 0; i < n; i++) {
      const [x0, z0] = plan[i];
      const [x1, z1] = plan[(i + 1) % n];
      area += x0 * z1 - x1 * z0;
      cx += x0;
      cz += z0;
    }
    cx /= n;
    cz /= n;
    const ccw = area > 0;
    const k = o.taper ?? 1;
    const sh = o.shiftZ ?? 0;
    const top = (x: number, z: number): [number, number] => [cx + (x - cx) * k, cz + (z - cz) * k + sh];
    const g = this.reset({ color: o.color, mat: o.mat, em: o.em });
    let s = o.sOff ?? 0;
    const h = y1 - y0;
    for (let i = 0; i < n; i++) {
      const [x0, z0] = plan[i];
      const [x1, z1] = plan[(i + 1) % n];
      const dx = x1 - x0;
      const dz = z1 - z0;
      const len = Math.sqrt(dx * dx + dz * dz);
      if (len < 1e-4) continue;
      const nx = (ccw ? dz : -dz) / len;
      const nz = (ccw ? -dx : dx) / len;
      const front = Math.abs(nz) > 0.72;
      const style = h < 1.2 || len < 1.0 ? 0 : front ? (o.frontStyle ?? o.style ?? 0) : (o.sideStyle ?? o.style ?? 0);
      g.variant = style;
      const [tx0, tz0] = top(x0, z0);
      const [tx1, tz1] = top(x1, z1);
      // wall normal from the quad (handles taper / rake)
      _a.set(x1 - x0, 0, z1 - z0);
      _b.set(tx0 - x0, h, tz0 - z0);
      _n.crossVectors(_a, _b).normalize();
      if (_n.x * nx + _n.z * nz < 0) _n.negate();
      const wt = style ? 0 : NO_WIN;
      g.winS = s;
      g.winT = style ? 0 : NO_WIN;
      const a = g.vtx(x0, y0, z0, _n.x, _n.y, _n.z);
      g.winS = s + len;
      g.vtx(x1, y0, z1, _n.x, _n.y, _n.z);
      g.winT = style ? h : NO_WIN;
      g.vtx(tx1, y1, tz1, _n.x, _n.y, _n.z);
      g.winS = s;
      g.vtx(tx0, y1, tz0, _n.x, _n.y, _n.z);
      void wt;
      // outward: (b − a) × (top − a) along the outward normal?
      _a.set(x1 - x0, 0, z1 - z0);
      _b.set(tx0 - x0, h, tz0 - z0);
      const cr = _n.copy(_a).cross(_b);
      if (cr.x * nx + cr.z * nz > 0) g.quad(a, a + 1, a + 2, a + 3);
      else g.quad(a, a + 3, a + 2, a + 1);
      s += len;
    }
    g.variant = 0;
    g.winT = NO_WIN;
    const caps: [number, number, number][] = [];
    if (o.top !== false) caps.push([y1, 1, 1]);
    if (o.bottom) caps.push([y0, -1, 0]);
    if (!caps.length) return;
    const contour = plan.map(([x, z]) => new THREE.Vector2(x, z));
    const tris = THREE.ShapeUtils.triangulateShape(contour, []);
    for (const [y, ny, isTop] of caps) {
      g.color = isTop ? (o.topColor ?? o.color) : o.color;
      g.mat = isTop ? (o.topMat ?? o.mat ?? PAINT) : (o.mat ?? PAINT);
      g.sway = isTop ? (o.topEm ?? 0) : 0;
      const base = g.count;
      for (const [x, z] of plan) {
        const [px, pz] = isTop ? top(x, z) : [x, z];
        g.vtx(px, y, pz, 0, ny, 0);
      }
      for (const t of tris) {
        const [i0, i1, i2] = t;
        const p0 = plan[i0], p1 = plan[i1], p2 = plan[i2];
        // normal y of (p1 − p0) × (p2 − p0) in (x, y=0, z): = (z1−z0)(x2−x0) − (x1−x0)(z2−z0)
        const cyv = (p1[1] - p0[1]) * (p2[0] - p0[0]) - (p1[0] - p0[0]) * (p2[1] - p0[1]);
        if ((cyv > 0) === (ny > 0)) g.tri(base + i0, base + i1, base + i2);
        else g.tri(base + i0, base + i2, base + i1);
      }
    }
    g.sway = 0;
  }

  /** A tier block: rounded-rectangle plan (half width hx, z0..z1, front / back corner radii), centred at x = dx. */
  tier(hx: number, z0: number, z1: number, y0: number, y1: number, o: Parameters<ShipKit['prism']>[3] & { rf?: number; rb?: number; seg?: number; dx?: number }): void {
    let plan = rrect(hx, z0, z1, o.rf ?? 0, o.rb ?? 0, o.seg ?? (this.lod === 0 ? 4 : this.lod === 1 ? 2 : 1));
    const dx = o.dx ?? 0;
    if (dx) plan = plan.map(([x, z]) => [x + dx, z] as Pt);
    this.prism(plan, y0, y1, o);
  }

  /** Nav / deck light (design space). */
  glow(x: number, y: number, z: number, color: readonly [number, number, number], kind: 0 | 1 | 2 | 3, size: number, dir: [number, number, number] = [0, 1, 0], phase = 0): void {
    if (this.lod !== 0) return;
    this.glows.push({ pos: new THREE.Vector3(x, y, z), color, kind, size, phase, dir: new THREE.Vector3(...dir).normalize() });
  }

  /** Standard nav set: masthead(s) white forward, port red (+x), starboard green (−x), stern white. */
  navLights(o: { mast: [number, number, number]; mast2?: [number, number, number]; sideZ: number; sideY: number; sideX: number; sternZ: number; sternY: number; size: number }): void {
    const W: [number, number, number] = [1, 0.97, 0.9];
    this.glow(o.mast[0], o.mast[1], o.mast[2], W, 0, o.size, [0, 0, 1]);
    if (o.mast2) this.glow(o.mast2[0], o.mast2[1], o.mast2[2], W, 0, o.size, [0, 0, 1]);
    this.glow(o.sideX, o.sideY, o.sideZ, [1, 0.12, 0.08], 0, o.size, [0.8, 0, 0.6]);
    this.glow(-o.sideX, o.sideY, o.sideZ, [0.1, 1, 0.35], 0, o.size, [-0.8, 0, 0.6]);
    this.glow(0, o.sternY, o.sternZ, W, 0, o.size * 0.9, [0, 0, -1]);
  }

  /** Pivot of an animated surface (radar spin about axis Y, visor / ramp hinge about X). */
  pivot(surf: number, x: number, y: number, z: number, ax = 0, ay = 1, az = 0): void {
    if (this.pivots.some((p) => p.surf === surf)) return;
    this.pivots.push({ surf, p: [x, y, z], axis: [ax, ay, az] });
  }

  /** Box collider (design space), recorded on the LOD-2 pass only. */
  solid(part: string, cx: number, cy: number, cz: number, hx: number, hy: number, hz: number): void {
    if (this.lod !== 2) return;
    this.colliders.push({ part, box: { c: [cx, cy, cz], h: [hx, hy, hz] } });
  }

  // ─────────────────────────────── the hull loft ───────────────────────────────

  /**
   * Loft the hull and split it into sections (parts with u ranges, stern → bow). Fills `table`, the hull colliders
   * (LOD 2) and `deckY()` / `deckHalf()` for the superstructure.
   */
  hull(def: HullDef, parts: HullPart[]): void {
    const { L, B, T } = def;
    this.L = L;
    this.B = B;
    const sheer = curve(def.sheer);
    const keel = curve(def.keel);
    const dHB = curve(def.deckHB);
    const wHB = curve(def.wlHB);
    const bHB = curve(def.botHB);
    const bil = curve(def.bilge);
    this.sheerC = sheer;
    this.deckC = dHB;
    const camber = def.camber ?? B / 60;
    this.camberC = camber;
    const dr = def.deadrise ?? 0;
    const flareP = def.flare ?? 1.4;
    const lod = this.lod;
    // stations: cosine-clustered (dense at both ends) + part boundaries + a few extra at the stem
    const N = def.stations[lod];
    const us: number[] = [];
    for (let i = 0; i <= N; i++) us.push(0.5 - 0.5 * Math.cos((Math.PI * i) / N));
    for (const p of parts) us.push(p.u0, p.u1);
    if (lod === 0) us.push(0.965, 0.98, 0.99, 0.996);
    us.sort((a, b) => a - b);
    const U: number[] = [];
    const isEdge = (u: number) => parts.some((p) => Math.abs(p.u0 - u) < 1e-9 || Math.abs(p.u1 - u) < 1e-9);
    for (const u of us) {
      const c = Math.min(1, Math.max(0, u));
      const last = U[U.length - 1];
      if (last !== undefined && c - last < (lod === 0 ? 0.003 : 0.01)) {
        if (isEdge(c) && !isEdge(last)) U[U.length - 1] = c;
        continue;
      }
      U.push(c);
    }
    // bands sampled per station (same counts everywhere)
    const NB = lod === 0 ? 6 : lod === 1 ? 4 : 2;
    const NT = lod === 0 ? 3 : 2;
    const bw = def.bulwark;
    const C = def.colors;
    const topMat = def.topMat ?? PAINT;
    const stations: Station[] = U.map((u) => {
      const z = -L / 2 + u * L;
      const yk = keel(u);
      const yd = Math.max(yk + 0.05, sheer(u));
      const hw = Math.max(0, wHB(u)) * B * 0.5;
      const hd = Math.max(0, dHB(u)) * B * 0.5;
      const hb = Math.min(Math.max(0, bHB(u)) * B * 0.5, hw);
      const nB = Math.max(1, bil(u));
      const ybe = yk + dr * hb;
      const yWL = Math.max(T, ybe + 0.02);
      const xAt = (y: number): number => {
        if (y <= yWL) return hb + (hw - hb) * superG((y - ybe) / Math.max(1e-3, yWL - ybe), nB);
        const t = Math.min(1, (y - yWL) / Math.max(1e-3, yd - yWL));
        return hw + (hd - hw) * Math.pow(t, flareP);
      };
      const clampY = (y: number) => Math.min(yd, Math.max(ybe, y));
      const yBotTop = clampY(T - def.boot[0]);
      const yBootTop = Math.max(yBotTop, clampY(T + def.boot[1]));
      const bands: Station['bands'] = [];
      // bottom: keel centre, bottom edge, bilge samples (dense near the keel)
      const bx = [0, hb];
      const by = [yk, ybe];
      for (let k = 1; k <= NB; k++) {
        const y = ybe + (yBotTop - ybe) * Math.pow(k / NB, 1.6);
        bx.push(xAt(y));
        by.push(y);
      }
      bands.push({ x: bx, y: by, color: C.bottom, mat: { r: 0.62, m: 0.1 } });
      bands.push({ x: [xAt(yBotTop), xAt(yBootTop)], y: [yBotTop, yBootTop], color: C.boot, mat: { r: 0.45, m: 0.15 } });
      const tx: number[] = [];
      const ty: number[] = [];
      for (let k = 0; k <= NT; k++) {
        const y = yBootTop + (yd - yBootTop) * (k / NT);
        tx.push(xAt(y));
        ty.push(y);
      }
      if (bw && lod < 2 && u >= bw.u0 && u <= bw.u1) {
        tx.push(xAt(yd) + 0.02);
        ty.push(yd + bw.h);
      } else if (bw && lod < 2) {
        tx.push(xAt(yd));
        ty.push(yd + 0.001);
      }
      bands.push({ x: tx, y: ty, color: C.top, mat: topMat });
      return { u, z, yk, yd, hw, hd, bands };
    });
    // hull table + section fullness
    this.table = { z: [], hw: [], yk: [], yd: [], cb: [] };
    for (const s of stations) {
      let area = 0;
      const b0 = s.bands[0];
      const pts: [number, number][] = [];
      for (let k = 0; k < b0.x.length; k++) pts.push([b0.x[k], b0.y[k]]);
      pts.push([s.bands[1].x[1], s.bands[1].y[1]]);
      for (let k = 0; k < pts.length - 1; k++) {
        const y0 = Math.min(T, pts[k][1]);
        const y1 = Math.min(T, pts[k + 1][1]);
        area += ((pts[k][0] + pts[k + 1][0]) / 2) * Math.max(0, y1 - y0);
      }
      const box = Math.max(1e-3, s.hw * Math.max(1e-3, T - s.yk));
      this.table.z.push(s.z);
      this.table.hw.push(s.hw);
      this.table.yk.push(s.yk);
      this.table.yd.push(s.yd);
      this.table.cb.push(Math.min(1, area / box));
    }
    // loft per part
    const g0 = this.g;
    for (const p of parts) {
      const ids: number[] = [];
      for (let i = 0; i < stations.length; i++) if (stations[i].u >= p.u0 - 1e-9 && stations[i].u <= p.u1 + 1e-9) ids.push(i);
      if (ids.length < 2) continue;
      this.part(p.name);
      const g = this.g;
      g.surf = 0;
      g.variant = 0;
      g.sway = 0;
      g.winT = NO_WIN;
      for (let bi = 0; bi < stations[0].bands.length; bi++) {
        const nP = stations[0].bands[bi].x.length;
        for (const side of [1, -1] as const) {
          const base = g.count;
          for (const i of ids) {
            const st = stations[i];
            const bd = st.bands[bi];
            const prev = stations[Math.max(0, i - 1)];
            const next = stations[Math.min(stations.length - 1, i + 1)];
            g.color = bd.color;
            g.mat = bd.mat;
            for (let j = 0; j < nP; j++) {
              const x = bd.x[j];
              const y = bd.y[j];
              // section tangent (within the band) and the longitudinal tangent
              const j0 = Math.max(0, j - 1);
              const j1 = Math.min(nP - 1, j + 1);
              let sx = bd.x[j1] - bd.x[j0];
              let sy = bd.y[j1] - bd.y[j0];
              if (sx * sx + sy * sy < 1e-10) {
                sx = 0;
                sy = 1;
              }
              const lx = next.bands[bi].x[j] - prev.bands[bi].x[j];
              const ly = next.bands[bi].y[j] - prev.bands[bi].y[j];
              const lz = next.z - prev.z || 1;
              // N = Ts × Tz (port), mirrored for starboard
              _a.set(sx, sy, 0);
              _b.set(lx, ly, lz);
              _n.crossVectors(_a, _b);
              if (_n.lengthSq() < 1e-12) _n.set(1, 0, 0);
              _n.normalize();
              g.vtx(x * side, y, st.z, _n.x * side, _n.y, _n.z);
            }
          }
          for (let k = 0; k < ids.length - 1; k++) {
            for (let j = 0; j < nP - 1; j++) {
              const A = base + k * nP + j;
              const Bv = A + nP;
              const Cv = Bv + 1;
              const D = A + 1;
              if (side > 0) g.quad(A, D, Cv, Bv);
              else g.quad(A, Bv, Cv, D);
            }
          }
        }
      }
      // deck (centre crown) + bulwark inner faces / caps
      g.color = C.deck;
      g.mat = def.deckMat ?? { r: 0.7, m: 0.05 };
      for (let k = 0; k < ids.length - 1; k++) {
        const s0 = stations[ids[k]];
        const s1 = stations[ids[k + 1]];
        const e0 = g.vtx(s0.hd, s0.yd, s0.z, 0, 1, 0);
        g.vtx(0, s0.yd + camber, s0.z, 0, 1, 0);
        g.vtx(0, s1.yd + camber, s1.z, 0, 1, 0);
        g.vtx(s1.hd, s1.yd, s1.z, 0, 1, 0);
        g.quad(e0, e0 + 1, e0 + 2, e0 + 3);
        const q0 = g.vtx(-s0.hd, s0.yd, s0.z, 0, 1, 0);
        g.vtx(-s1.hd, s1.yd, s1.z, 0, 1, 0);
        g.vtx(0, s1.yd + camber, s1.z, 0, 1, 0);
        g.vtx(0, s0.yd + camber, s0.z, 0, 1, 0);
        g.quad(q0, q0 + 1, q0 + 2, q0 + 3);
      }
      if (bw && lod < 2) {
        g.color = C.bulwarkIn ?? C.top;
        g.mat = topMat;
        for (const side of [1, -1] as const) {
          for (let k = 0; k < ids.length - 1; k++) {
            const s0 = stations[ids[k]];
            const s1 = stations[ids[k + 1]];
            if (s0.u < bw.u0 - 1e-6 || s1.u > bw.u1 + 1e-6) continue;
            const x0 = (s0.hd - 0.12) * side;
            const x1 = (s1.hd - 0.12) * side;
            const a = g.vtx(x0, s0.yd, s0.z, -side, 0, 0);
            g.vtx(x1, s1.yd, s1.z, -side, 0, 0);
            g.vtx(x1, s1.yd + bw.h, s1.z, -side, 0, 0);
            g.vtx(x0, s0.yd + bw.h, s0.z, -side, 0, 0);
            if (side > 0) g.quad(a, a + 1, a + 2, a + 3);
            else g.quad(a, a + 3, a + 2, a + 1);
            const c = g.vtx(x0, s0.yd + bw.h, s0.z, 0, 1, 0);
            g.vtx(x1, s1.yd + bw.h, s1.z, 0, 1, 0);
            g.vtx((s1.hd + 0.02) * side, s1.yd + bw.h, s1.z, 0, 1, 0);
            g.vtx((s0.hd + 0.02) * side, s0.yd + bw.h, s0.z, 0, 1, 0);
            if (side > 0) g.quad(c, c + 1, c + 2, c + 3);
            else g.quad(c, c + 3, c + 2, c + 1);
          }
        }
      }
      // transom (first part) / bow cap (last part): close the ends
      for (const end of [0, 1] as const) {
        const i = end === 0 ? ids[0] : ids[ids.length - 1];
        if (end === 0 && i !== 0) continue;
        if (end === 1 && i !== stations.length - 1) continue;
        const st = stations[i];
        if (st.hd < 0.05 && st.hw < 0.05) continue;
        const nz = end === 0 ? -1 : 1;
        for (const bd of st.bands) {
          g.color = bd.color === C.bottom ? C.bottom : bd.color;
          g.mat = bd.mat;
          for (let j = 0; j < bd.x.length - 1; j++) {
            const a = g.vtx(bd.x[j], bd.y[j], st.z, 0, 0, nz);
            g.vtx(-bd.x[j], bd.y[j], st.z, 0, 0, nz);
            g.vtx(-bd.x[j + 1], bd.y[j + 1], st.z, 0, 0, nz);
            g.vtx(bd.x[j + 1], bd.y[j + 1], st.z, 0, 0, nz);
            if (end === 0) g.quad(a, a + 1, a + 2, a + 3);
            else g.quad(a, a + 3, a + 2, a + 1);
          }
        }
        g.color = C.top;
        const t0 = g.vtx(st.hd, st.yd, st.z, 0, 0, nz);
        g.vtx(-st.hd, st.yd, st.z, 0, 0, nz);
        g.vtx(0, st.yd + camber, st.z, 0, 0, nz);
        if (end === 0) g.tri(t0, t0 + 1, t0 + 2);
        else g.tri(t0, t0 + 2, t0 + 1);
      }
      // hull colliders (LOD 2 pass): convex hull of the stations' keel / bilge / waterline / deck points
      if (lod === 2) {
        const pts: number[] = [];
        for (const i of ids) {
          const st = stations[i];
          const b0 = st.bands[0];
          const top = st.bands[2];
          const xb = b0.x[1];
          const xw = st.bands[1].x[0];
          const xd = top.x[top.x.length - 1];
          const yd = st.yd;
          pts.push(0, st.yk, st.z, xb, b0.y[1], st.z, -xb, b0.y[1], st.z, xw, st.bands[1].y[0], st.z, -xw, st.bands[1].y[0], st.z, xd, yd, st.z, -xd, yd, st.z);
        }
        this.colliders.push({ part: p.name, points: pts });
      }
    }
    // bulbous bow (bow part = the last hull part)
    if (def.bulb && parts.length) {
      this.part(parts[parts.length - 1].name);
      const bb = def.bulb;
      const g = this.reset({ color: C.bottom, mat: { r: 0.62, m: 0.1 } });
      const seg = lod === 0 ? 14 : lod === 1 ? 8 : 6;
      g.push(new THREE.Matrix4().makeScale(0.82, 1, 1).setPosition(0, bb.y, bb.z - bb.len));
      const r = bb.r;
      const l = bb.len;
      g.lathe([[0.02, 0], [r * 0.82, l * 0.12], [r, l * 0.42], [r * 0.96, l * 0.7], [r * 0.72, l * 0.88], [r * 0.32, l * 0.97], [0.02, l]], seg);
      g.pop();
    }
    this.g = g0;
  }
}

/** Rounded rectangle plan (x, z), counter-clockwise. rf / rb = front (z1) / back (z0) corner radii. */
export function rrect(hx: number, z0: number, z1: number, rf = 0, rb = 0, seg = 4): Pt[] {
  const out: [number, number][] = [];
  const f = Math.min(rf, hx, (z1 - z0) / 2);
  const b = Math.min(rb, hx, (z1 - z0) / 2);
  const arc = (cx: number, cz: number, r: number, a0: number, a1: number) => {
    if (r < 1e-3) {
      out.push([cx + Math.cos(a0) * r, cz + Math.sin(a0) * r]);
      return;
    }
    for (let i = 0; i <= seg; i++) {
      const a = a0 + ((a1 - a0) * i) / seg;
      out.push([cx + Math.cos(a) * r, cz + Math.sin(a) * r]);
    }
  };
  arc(hx - f, z1 - f, f, 0, Math.PI / 2);
  arc(-hx + f, z1 - f, f, Math.PI / 2, Math.PI);
  arc(-hx + b, z0 + b, b, Math.PI, Math.PI * 1.5);
  arc(hx - b, z0 + b, b, Math.PI * 1.5, Math.PI * 2);
  // dedupe consecutive duplicates
  const res: Pt[] = [];
  for (const p of out) {
    const l = res[res.length - 1];
    if (l && Math.abs(l[0] - p[0]) < 1e-4 && Math.abs(l[1] - p[1]) < 1e-4) continue;
    res.push(p);
  }
  const f0 = res[0];
  const lz = res[res.length - 1];
  if (res.length > 3 && Math.abs(f0[0] - lz[0]) < 1e-4 && Math.abs(f0[1] - lz[1]) < 1e-4) res.pop();
  return res;
}

/** Ellipse plan (x, z), counter-clockwise. */
export function ellipse(cx: number, cz: number, rx: number, rz: number, seg: number): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    out.push([cx + Math.cos(a) * rx, cz + Math.sin(a) * rz]);
  }
  return out;
}

/** Plan of a pointed-front block (a bridge front / bow-shaped deckhouse): back corners square, front a V of `point` m. */
export function pointed(hx: number, z0: number, z1: number, point: number): Pt[] {
  return [
    [hx, z1 - point],
    [0, z1],
    [-hx, z1 - point],
    [-hx, z0],
    [hx, z0],
  ];
}
