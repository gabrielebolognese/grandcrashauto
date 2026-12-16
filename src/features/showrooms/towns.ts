import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { TownLayout, TownLot } from '../towns/gen';
import { layoutCached } from '../towns/gen';
import type { ShowroomSiteSpec } from './types';

/**
 * S04-b · A car showroom in every S05 town (not villages). `pickTownShowroom` (pure, deterministic per layout + ground)
 * picks a frontage on the main street: a garage / hall / shop lot (else a house), the hall grown to ≥ 24 × 18 m over its
 * neighbours (they are not built: the towns system asks `claimTown` while it builds, T6 hook (S04-b) in TownSystem),
 * rejected when the hall would cover a street, the square, the gas station, the water tower, a landmark building or a
 * kit part that no hidden lot owns, or when the ground under it rises > 0.6 m above the front. The claim is memoised
 * per town key so the build hook and the `towns.loaded` handler agree; `towns.unloaded` removes the site.
 */

export interface TownShowroomClaim {
  /** Lot indices not built (the hall stands on them). */
  lots: number[];
  /** ABSOLUTE front-centre on the floor, glass facing (sin yaw, cos yaw). */
  ax: number;
  az: number;
  y: number;
  yaw: number;
  w: number;
  d: number;
  /** Plinth under the floor (m): hides the slope, the floor collider sits on it. */
  plinth: number;
  /** Service door side (+1 = the hall's local +X). */
  door: number;
  /** Floor height above the street at the glass (ramps). */
  step: number;
  name: string;
}

interface ORect {
  x: number;
  z: number;
  hw: number;
  hd: number;
  c: number;
  s: number;
}

/** Local axes of a lot box: x = (c, −s), z = (s, c) (towns/gen addLot). */
function rectOf(x: number, z: number, w: number, d: number, yaw: number, grow = 0): ORect {
  return { x, z, hw: w / 2 + grow, hd: d / 2 + grow, c: Math.cos(yaw), s: Math.sin(yaw) };
}

function inside(r: ORect, px: number, pz: number, grow = 0): boolean {
  const dx = px - r.x, dz = pz - r.z;
  const u = dx * r.c - dz * r.s;
  const v = dx * r.s + dz * r.c;
  return Math.abs(u) <= r.hw + grow && Math.abs(v) <= r.hd + grow;
}

/** Separating-axis test of two oriented rectangles. */
function overlap(a: ORect, b: ORect): boolean {
  const axes = [a.c, -a.s, a.s, a.c, b.c, -b.s, b.s, b.c];
  const dx = b.x - a.x, dz = b.z - a.z;
  for (let k = 0; k < 8; k += 2) {
    const ax = axes[k], az = axes[k + 1];
    const ra = a.hw * Math.abs(a.c * ax - a.s * az) + a.hd * Math.abs(a.s * ax + a.c * az);
    const rb = b.hw * Math.abs(b.c * ax - b.s * az) + b.hd * Math.abs(b.s * ax + b.c * az);
    if (Math.abs(dx * ax + dz * az) > ra + rb) return false;
  }
  return true;
}

const KIND_RANK: Record<string, number> = { garage: 0, hall: 1, shop: 2, house: 3 };
const CAN_HIDE = new Set(['garage', 'hall', 'shop', 'house']);

/** ABSOLUTE ground height (null = unknown → flat at the lot's front). */
export type GroundAbs = (ax: number, az: number) => number | null;

export function pickTownShowroom(L: TownLayout, groundAbs: GroundAbs | null): TownShowroomClaim | null {
  if (L.site.size !== 'town' || L.lots.length < 8) return null;
  const order = L.lots
    .map((l, i) => ({ l, i }))
    .filter((e) => e.l.kind in KIND_RANK)
    .sort((a, b) => KIND_RANK[a.l.kind] - KIND_RANK[b.l.kind] || b.l.box.w - a.l.box.w || a.i - b.i);
  const lotRects = L.lots.map((l) => rectOf(l.box.x, l.box.z, l.box.w, l.box.d, l.box.yaw));
  for (const { l, i } of order) {
    const c = tryLot(L, l, i, lotRects, groundAbs);
    if (c) return c;
  }
  return null;
}

function tryLot(L: TownLayout, l: TownLot, i: number, lotRects: ORect[], groundAbs: GroundAbs | null): TownShowroomClaim | null {
  const b = l.box;
  const W = THREE.MathUtils.clamp(Math.max(b.w + 4, 24), 24, 30);
  const D = THREE.MathUtils.clamp(Math.max(b.d + 2, 18), 18, 24);
  const fx = Math.sin(b.yaw), fz = Math.cos(b.yaw);
  // front face of the lot = the glass line; the hall reaches D back from it
  const ax = b.x + fx * (b.d / 2), az = b.z + fz * (b.d / 2);
  const cx = ax - fx * (D / 2), cz = az - fz * (D / 2);
  const hall = rectOf(cx, cz, W, D, b.yaw);
  const hallG = rectOf(cx, cz, W, D, b.yaw, 1);
  // lots under the hall: only plain buildings, at most 4
  const hidden: number[] = [];
  for (let j = 0; j < L.lots.length; j++) {
    if (j !== i && !overlap(hallG, lotRects[j])) continue;
    if (!CAN_HIDE.has(L.lots[j].kind)) return null;
    hidden.push(j);
    if (hidden.length > 4) return null;
  }
  const hid = new Set(hidden);
  // kit parts nobody hidden owns (trees, fences, the water tower legs, pumps)
  for (const p of L.kit) if (!(p.lot >= 0 && hid.has(p.lot)) && inside(hall, p.x, p.z, 0.5)) return null;
  // streets: the main street + the cross streets
  const st = L.street;
  for (let k = 0; k + 2 < st.length; k += 3) if (inside(hall, st[k], st[k + 1], 2)) return null;
  for (const sp of L.spurs) {
    const len = Math.sqrt((sp[2] - sp[0]) ** 2 + (sp[3] - sp[1]) ** 2);
    const n = Math.max(1, Math.ceil(len / 3));
    for (let k = 0; k <= n; k++) if (inside(hall, sp[0] + ((sp[2] - sp[0]) * k) / n, sp[1] + ((sp[3] - sp[1]) * k) / n, 3)) return null;
  }
  for (const s of L.streets) if (inside(hall, s.x, s.z, 6)) return null;
  // paved quads (asphalt, paint, pavers: parking, the square)
  for (const q of L.ground) {
    if (q.mat !== 1 && q.mat !== 5 && q.mat !== 9) continue;
    const p = q.p;
    if (inside(hall, (p[0] + p[2] + p[4] + p[6]) / 4, (p[1] + p[3] + p[5] + p[7]) / 4, -0.5)) return null;
  }
  if (L.gas && (L.gas.x - cx) ** 2 + (L.gas.z - cz) ** 2 < 32 * 32) return null;
  if (L.tower && inside(hall, L.tower.x, L.tower.z, L.tower.spread + 3)) return null;
  if (inside(hall, L.square.x, L.square.z, 8)) return null;
  for (const a of L.ambient) if (inside(hall, a.x, a.z, a.r)) return null;
  // the ground under the hall: the floor sits on the front unless the back rises (≤ 0.6 m, else no showroom here)
  let y = l.gy, lo = l.gy;
  if (groundAbs) {
    for (let u = -1; u <= 1; u++) {
      for (let v = 0; v <= 2; v++) {
        const lx = (u * W) / 2, lz = -(v * D) / 2;
        const px = ax + lx * Math.cos(b.yaw) + lz * fx, pz = az - lx * Math.sin(b.yaw) + lz * fz;
        const g = groundAbs(px, pz);
        if (g === null || !Number.isFinite(g)) continue;
        y = Math.max(y, g);
        lo = Math.min(lo, g);
      }
    }
  }
  if (y - l.gy > 0.6) return null;
  // the service door: a side with a clear 4 m lane from the street to the back (lots left standing, kit parts)
  const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
  const clear = (side: number) => {
    for (let lz = -1; lz > -D + 1; lz -= 2) {
      const px = ax + side * (W / 2 + 3) * c + lz * fx, pz = az - side * (W / 2 + 3) * s + lz * fz;
      for (let j = 0; j < L.lots.length; j++) if (!hid.has(j) && inside(lotRects[j], px, pz, 1.5)) return false;
      for (const p of L.kit) if (!(p.lot >= 0 && hid.has(p.lot)) && (p.x - px) ** 2 + (p.z - pz) ** 2 < 4) return false;
    }
    return true;
  };
  const door = clear(1) ? 1 : clear(-1) ? -1 : 0;
  if (!door) return null;
  const nm = `${L.site.name} Motors`;
  return { lots: hidden, ax, az, y: y + 0.02, yaw: b.yaw, w: W, d: D, plinth: Math.min(4, y - lo + 0.4), door, step: y + 0.08 - l.gy, name: nm.length <= 18 ? nm : `${L.site.name}` };
}

/** Claims memoised per town key (the build hook and the loaded handler must agree). */
export class TownShowrooms {
  private claims = new Map<string, TownShowroomClaim | null>();
  private sites = new Map<string, number>();

  constructor(
    private ctx: GameContext,
    private add: (spec: ShowroomSiteSpec, door: number) => { id: number } | null,
    private remove: (id: number) => void,
  ) {}

  private ground: GroundAbs = (ax, az) => {
    const o = this.ctx.origin.offset;
    try {
      const g = this.ctx.world.groundHeightAt(ax - o.x, az - o.z);
      return Number.isFinite(g) ? g : null;
    } catch {
      return null;
    }
  };

  /** T6 hook (S04-b) in TownSystem.build: the lots the town must not build (empty = no showroom here). */
  claim(L: TownLayout): number[] {
    const key = L.site.key;
    let c = this.claims.get(key);
    if (c === undefined) {
      try {
        c = pickTownShowroom(L, this.ground);
      } catch {
        c = null;
      }
      this.claims.set(key, c);
    }
    return c ? c.lots : [];
  }

  loaded(key: string): void {
    if (this.sites.has(key)) return;
    const L = layoutCached(key);
    const c = this.claims.get(key);
    if (!L || !c) return;
    const o = this.ctx.origin.offset;
    const seed = (L.site.seed | 0) ^ 0x5a17;
    const s = this.add({ position: new THREE.Vector3(c.ax - o.x, c.y, c.az - o.z), yaw: c.yaw, name: c.name, seed, w: c.w, d: c.d, plinth: c.plinth, step: c.step }, c.door);
    if (s) this.sites.set(key, s.id);
  }

  unloaded(key: string): void {
    const id = this.sites.get(key);
    this.claims.delete(key);
    if (id === undefined) return;
    this.sites.delete(key);
    this.remove(id);
  }

  clear(): void {
    for (const id of this.sites.values()) this.remove(id);
    this.sites.clear();
    this.claims.clear();
  }

  get count(): number {
    return this.sites.size;
  }
}
