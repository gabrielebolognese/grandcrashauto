import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { HP } from './config';

/**
 * H05 slice D · the hero's adapter over T7's ships (SH01 `ctx.ships` and the hooks asked of T7 on 2026-12-16:
 * `grab` / `split` / `damage` / `ram`, docs in the T8 lane notes). Every hook is optional: without `ctx.ships` the hero
 * has nothing to grab, without `grab` E on a ship reports what is missing.
 * TODO(H05-b): replace these structural types with `import type { IShips, ShipInfo, ShipVisual } from '../ships/types'`
 * once SH01 is on main (the shapes below mirror SH01's types.ts in T7's worktree). Root space = the ship's frame:
 * origin at the centre of mass, bow +Z, port +X, Y up.
 */

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface ShipSpecLike {
  type: string;
  name: string;
  kind?: string;
  L: number;
  B: number;
  T: number;
  deckB?: number;
  airDraft: number;
  /** tonnes */
  displacement: number;
}

export interface ShipPartLike {
  name: string;
  kind: string;
  /** kg */
  mass: number;
  /** root space */
  boxCenter: THREE.Vector3;
  halfExtents: THREE.Vector3;
}

export interface ShipVisualLike {
  readonly type: string;
  readonly spec: ShipSpecLike;
  readonly root: THREE.Object3D;
  readonly parts: readonly ShipPartLike[];
  /** root-space y of the design waterline */
  readonly waterlineY: number;
  setCharred?(part: number, amount: number): void;
}

export interface ShipInfoLike {
  id: string;
  type: string;
  name: string;
  /** ABSOLUTE */
  ax: number;
  az: number;
  heading: number;
  speedKn: number;
  state: string;
  visual: ShipVisualLike | null;
  body: RAPIER_T.RigidBody | null;
}

/** T7's hold handle (asked for): the hero writes the body every fixed step; release() = a free ship again. */
export interface ShipHoldLike {
  readonly id: string;
  readonly visual: ShipVisualLike;
  readonly body: RAPIER_T.RigidBody;
  readonly massT?: number;
  release(linvel: Vec3Like, angvel: Vec3Like): void;
}

export interface ShipsLike {
  list(): readonly ShipInfoLike[];
  get(id: string): ShipInfoLike | null;
  grab?(id: string): ShipHoldLike | null;
  split?(id: string, at: number): string[] | null;
  damage?(id: string, o: { point: THREE.Vector3; area: number; energy?: number }): void;
  ram?(id: string, ax: number, az: number): boolean;
}

/** `ctx.ships` when T7's ships run (SH01), else null. */
export function shipsOf(ctx: GameContext): ShipsLike | null {
  const s = (ctx as unknown as { ships?: ShipsLike | null }).ships;
  return s && typeof s.list === 'function' && typeof s.get === 'function' ? s : null;
}

/** A live real ship by id (visual + body), else null. */
export function realShip(ctx: GameContext, id: string): ShipInfoLike | null {
  const ships = shipsOf(ctx);
  if (!ships) return null;
  try {
    const s = ships.get(id);
    return s && s.visual && s.body && bodyLive(ctx, s.body) ? s : null;
  } catch {
    return null;
  }
}

export function bodyLive(ctx: GameContext, b: RAPIER_T.RigidBody | null | undefined): boolean {
  if (!b) return false;
  try {
    return ctx.physics.world.bodies.contains(b.handle);
  } catch {
    return false;
  }
}

/** The ship id behind a collider (SH01 tags its hull colliders with data.ship), '' = not a ship. */
export function shipOfCollider(ctx: GameContext, handle: number): string {
  const t = ctx.physics.tagOf(handle);
  const d = t?.data as { ship?: unknown } | undefined;
  const s = d?.ship;
  return typeof s === 'string' ? s : typeof s === 'number' ? String(s) : '';
}

// ─────────────────────────────── size, mass, the hero's numbers ───────────────────────────────
/** Root-space hull box of a ship (from its part boxes) + mass; cached per visual. */
export interface ShipDims {
  /** length / beam / height (m) */
  L: number;
  B: number;
  H: number;
  /** root-space extremes */
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  z0: number;
  z1: number;
  /** tonnes */
  massT: number;
}

const DIMS = new WeakMap<object, ShipDims>();

export function shipDims(v: ShipVisualLike): ShipDims {
  let d = DIMS.get(v);
  if (d) return d;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const p of v.parts) {
    const c = p.boxCenter, h = p.halfExtents;
    x0 = Math.min(x0, c.x - h.x);
    x1 = Math.max(x1, c.x + h.x);
    y0 = Math.min(y0, c.y - h.y);
    y1 = Math.max(y1, c.y + h.y);
    z0 = Math.min(z0, c.z - h.z);
    z1 = Math.max(z1, c.z + h.z);
  }
  const sp = v.spec;
  if (!(x1 > x0)) {
    // no part boxes: the spec's box around the centre of mass
    const B = sp.deckB ?? sp.B;
    x0 = -B / 2;
    x1 = B / 2;
    z0 = -sp.L / 2;
    z1 = sp.L / 2;
    y0 = v.waterlineY - sp.T;
    y1 = v.waterlineY + sp.airDraft;
  }
  d = { L: z1 - z0, B: x1 - x0, H: y1 - y0, x0, x1, y0, y1, z0, z1, massT: Math.max(0.1, sp.displacement || 1) };
  DIMS.set(v, d);
  return d;
}

/** What the hero's ki can lift in this form (tonnes): base 600 t, Gold 20 kt, Blue / Violet any (H04 forms: any). */
export function liftCap(form: string): number {
  const C = HP.ships;
  if (form === 'base' || !form) return C.capBase;
  if (form === 'gold') return C.capGold;
  return Infinity;
}

export interface ShipMoves {
  /** m/s up while he lifts it out of the sea */
  lift: number;
  /** carry speed cap (m/s, × form) and turn cap (deg/s) */
  carry: number;
  turn: number;
  /** throw speed (m/s, × √form) */
  throw: number;
}

const MOVES: ShipMoves = { lift: 0, carry: 0, turn: 0, throw: 0 };

/** The hero's numbers for a ship type (SH01 ids from the spec table); unknown types (SH04 mega ships) by mass. */
export function shipMoves(type: string, massT: number): ShipMoves {
  const row = (HP.ships.types as Record<string, ShipMoves | undefined>)[type];
  if (row) {
    MOVES.lift = row.lift;
    MOVES.carry = row.carry;
    MOVES.turn = row.turn;
    MOVES.throw = row.throw;
    return MOVES;
  }
  // log-mass blend speedboat (5.5 t) → tanker (340 kt), clamped beyond
  const T = HP.ships.types;
  const u = Math.min(1.15, Math.max(0, Math.log(Math.max(1, massT) / 5.5) / Math.log(340000 / 5.5)));
  const a = T.speedboat, b = T.tanker;
  const k = Math.min(1, u);
  MOVES.lift = Math.max(2.5, a.lift + (b.lift - a.lift) * k - (u - k) * 4);
  MOVES.carry = Math.max(25, a.carry + (b.carry - a.carry) * k - (u - k) * 40);
  MOVES.turn = Math.max(6, a.turn + (b.turn - a.turn) * k - (u - k) * 10);
  MOVES.throw = Math.max(45, a.throw + (b.throw - a.throw) * k - (u - k) * 30);
  return MOVES;
}

// ─────────────────────────────── geometry (root space, allocation-free) ───────────────────────────────
/** Nearest point of the ship's part boxes to root-space `p` → out; returns the distance (0 inside a box). */
export function nearestOnShip(v: ShipVisualLike, p: THREE.Vector3, out: THREE.Vector3): number {
  let best = Infinity;
  const list = v.parts;
  if (!list.length) {
    const d = shipDims(v);
    out.set(Math.min(d.x1, Math.max(d.x0, p.x)), Math.min(d.y1, Math.max(d.y0, p.y)), Math.min(d.z1, Math.max(d.z0, p.z)));
    return out.distanceTo(p);
  }
  let bx = 0, by = 0, bz = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i].boxCenter, h = list[i].halfExtents;
    const x = Math.min(c.x + h.x, Math.max(c.x - h.x, p.x));
    const y = Math.min(c.y + h.y, Math.max(c.y - h.y, p.y));
    const z = Math.min(c.z + h.z, Math.max(c.z - h.z, p.z));
    const dx = x - p.x, dy = y - p.y, dz = z - p.z;
    const d = dx * dx + dy * dy + dz * dz;
    if (d < best) {
      best = d;
      bx = x;
      by = y;
      bz = z;
    }
  }
  out.set(bx, by, bz);
  return Math.sqrt(best);
}

const _k = new THREE.Vector3();

/** Lowest world y of the ship's hull box with root at `pos`, orientation `q` (the 8 corners). */
export function lowestShipY(d: ShipDims, pos: THREE.Vector3, q: THREE.Quaternion): number {
  let lo = Infinity;
  for (let i = 0; i < 8; i++) {
    _k.set(i & 1 ? d.x1 : d.x0, i & 2 ? d.y1 : d.y0, i & 4 ? d.z1 : d.z0).applyQuaternion(q);
    if (_k.y < lo) lo = _k.y;
  }
  return pos.y + lo;
}

// ─────────────────────────────── a segment through a hull (H02's Nova Beam cuts ships) ───────────────────────────────
const _so = new THREE.Vector3();
const _sd = new THREE.Vector3();
const _sq = new THREE.Quaternion();
/** REUSED result of shipOnSegment. */
const SEG = { id: '', at: 0.5, t: 0 };

/**
 * The real ship whose hull box (grown by r) the segment o + dir × [0, len] enters first: its id, `at` = where the
 * segment crosses it along the hull (0 stern … 1 bow), `t` = the entry distance; the entry point (LOCAL) → out.
 * null = none. Allocation-free (slab test in each ship's root space; ≤ the few real ships).
 */
export function shipOnSegment(ctx: GameContext, o: THREE.Vector3, dir: THREE.Vector3, len: number, r: number, out: THREE.Vector3): typeof SEG | null {
  const ships = shipsOf(ctx);
  if (!ships) return null;
  let list: readonly ShipInfoLike[];
  try {
    list = ships.list();
  } catch {
    return null;
  }
  let best = Infinity;
  SEG.id = '';
  for (let i = 0; i < list.length; i++) {
    const sh = list[i];
    const vis = sh.visual;
    if (!vis || !sh.body) continue;
    const d = shipDims(vis);
    const root = vis.root;
    _sq.copy(root.quaternion).invert();
    _so.copy(o).sub(root.position).applyQuaternion(_sq);
    _sd.copy(dir).applyQuaternion(_sq);
    let t0 = 0, t1 = len;
    let ok = true;
    for (let a = 0; a < 3 && ok; a++) {
      const p = a === 0 ? _so.x : a === 1 ? _so.y : _so.z;
      const v = a === 0 ? _sd.x : a === 1 ? _sd.y : _sd.z;
      const lo = (a === 0 ? d.x0 : a === 1 ? d.y0 : d.z0) - r;
      const hi = (a === 0 ? d.x1 : a === 1 ? d.y1 : d.z1) + r;
      if (Math.abs(v) < 1e-9) {
        if (p < lo || p > hi) ok = false;
        continue;
      }
      let ta = (lo - p) / v, tb = (hi - p) / v;
      if (ta > tb) {
        const s = ta;
        ta = tb;
        tb = s;
      }
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
      if (t0 > t1) ok = false;
    }
    if (!ok || t0 >= best) continue;
    best = t0;
    SEG.id = sh.id;
    SEG.t = t0;
    const zm = _so.z + _sd.z * (t0 + t1) * 0.5;
    SEG.at = Math.min(0.95, Math.max(0.05, (zm - d.z0) / Math.max(1, d.z1 - d.z0)));
    out.copy(dir).multiplyScalar(t0).add(o);
  }
  return SEG.id ? SEG : null;
}
