import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registry } from '../../game/registry';
import { blankHandoff } from '../../game/control/carPlayable';
import { ALL_PLANE_TYPES, isJet, type PlaneTypeId, type PlaneVisual } from '../../plane/types';
import { cloneBuild } from '../../vehicle/CarBuild';
import { len2 } from '../../core/math';
import { leaveWreck, twinDef } from '../become/cars';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { FleetVehicleHandle, VehicleDef } from '../fleet/types';
import { setNextBecome } from '../fleet/playable';
import { FLEET_FINISHES } from '../fleet/render/FleetMaterial';
import { BOARD } from './config';

/**
 * FR-0004 · what stands around him that he can get into: your own car, generated vehicles (fleet), the parked city cars
 * (props), the planes on their stands. `claim()` makes a car / truck THE player's vehicle where it stands, so its real
 * doors open; planes are claimed only when he sits in them (`take`).
 */
export type BoardKind = 'car' | 'truck' | 'plane';

export interface BoardTarget {
  kind: BoardKind;
  jet: boolean;
  /** 'own' = your car as it is. */
  src: 'own' | 'fleet' | 'city' | 'plane';
  /** Def id / model / plane type. */
  id: string;
  name: string;
  /** LOCAL, when it was found. */
  x: number;
  y: number;
  z: number;
  /** From him to its middle, and to its side / door. */
  d: number;
  gap: number;
  fleet?: FleetVehicle;
  city?: number;
  yaw?: number;
  color?: number;
  plane?: { type: PlaneTypeId; visual: PlaneVisual; take: () => boolean; ok: () => boolean };
}

interface CityCars {
  nearestCar?(x: number, z: number, r: number, out: { i: number; x: number; y: number; z: number; yaw: number; model: string; color: number }): boolean;
  takeCar?(i: number): void;
}

const TRUCKS = new Set(['truck', 'bus', 'pickup']);
const NEVER = new Set(['bike', 'trailer', 'machine']);
const _near: FleetVehicleHandle[] = [];
const _v = new THREE.Vector3();
const _city = { i: -1, x: 0, y: 0, z: 0, yaw: 0, model: '', color: 0 };

/** Fire engines and ambulances are trucks, taxis and police cars are cars. */
export const kindOf = (def: VehicleDef): BoardKind => (TRUCKS.has(def.cls) || (def.cls === 'service' && def.body.height > 2) ? 'truck' : 'car');

export const groundAt = (ctx: GameContext, x: number, z: number): number => {
  const g = ctx.world.groundHeightAt(x, z);
  return Number.isFinite(g) ? g : 0;
};

/** Everything he could get into within r of `at` (LOCAL), unsorted. */
export function findTargets(ctx: GameContext, at: THREE.Vector3, r: number, out: BoardTarget[]): BoardTarget[] {
  out.length = 0;
  const v = ctx.vehicle;
  if (v.active && !v.state.exploded && v.state.speedKmh < 2 && !v.state.upsideDown) {
    const p = v.state.position, d = len2(p.x - at.x, p.z - at.z);
    const def = v.defId ? ctx.fleet?.def(v.defId) : null;
    if (d < r && !(def && NEVER.has(def.cls))) {
      out.push({ kind: def ? kindOf(def) : 'car', jet: false, src: 'own', id: v.defId ?? v.build?.model ?? 'car', name: def?.name ?? 'your car', x: p.x, y: p.y, z: p.z, d, gap: Math.max(0, d - 1) });
    }
  }
  const fl = ctx.fleet;
  if (fl) {
    _near.length = 0;
    fl.near(at, r, _near);
    for (const h of _near) {
      const f = h as unknown as FleetVehicle;
      if (!h.alive || f.dead || f.pinned || NEVER.has(h.def.cls) || f.scale > 4 || f.scale < 0.5) continue;
      const b = h.body, q = f.quaternion;
      if (b) {
        const lv = b.linvel(_v);
        if (lv.x * lv.x + lv.y * lv.y + lv.z * lv.z > 0.25) continue;
      }
      if (1 - 2 * (q.x * q.x + q.z * q.z) < 0.8) continue; // on its side
      if (!registry.playable(`fleet.${h.def.id}`)) continue;
      const p = h.position, d = len2(p.x - at.x, p.z - at.z);
      out.push({ kind: kindOf(h.def), jet: false, src: 'fleet', id: h.def.id, name: h.def.name, x: p.x, y: p.y, z: p.z, d, gap: Math.max(0, d - h.def.body.width * 0.5 * f.scale), fleet: f });
    }
    _near.length = 0;
  }
  const props = ctx.props as unknown as CityCars;
  if (props.nearestCar?.(at.x, at.z, r, _city) && registry.playable(`car.${_city.model}`)) {
    const c = _city, d = len2(c.x - at.x, c.z - at.z);
    out.push({ kind: 'car', jet: false, src: 'city', id: c.model, name: `parked ${c.model}`, x: c.x, y: c.y, z: c.z, d, gap: Math.max(0, d - 1), city: c.i, yaw: c.yaw, color: c.color });
  }
  const addPlane = (type: PlaneTypeId, visual: PlaneVisual, take: () => boolean, ok: () => boolean): void => {
    const p = visual.root.position, d = len2(p.x - at.x, p.z - at.z);
    if (d > r) return;
    // to the cockpit side / the door, whichever side is nearer
    const jet = isJet(type), bx = jet ? 1.2 : visual.boardPoint.x, bz = jet && visual.seat ? visual.seat.z : visual.boardPoint.z;
    _v.set(bx, 0, bz).applyQuaternion(visual.root.quaternion).add(p);
    const g1 = len2(_v.x - at.x, _v.z - at.z);
    _v.set(-bx, 0, bz).applyQuaternion(visual.root.quaternion).add(p);
    const gap = Math.min(g1, len2(_v.x - at.x, _v.z - at.z));
    out.push({ kind: 'plane', jet, src: 'plane', id: type, name: visual.name, x: p.x, y: p.y, z: p.z, d, gap, plane: { type, visual, take, ok } });
  };
  const ps = ctx.planes;
  if (ps.parkedPlane)
    for (const t of ALL_PLANE_TYPES) {
      const vis = ps.parkedPlane(t);
      if (vis) addPlane(t, vis, () => ps.boardParked?.(t) ?? false, () => ps.parkedPlane?.(t) === vis);
    }
  ctx.airports?.forEachParked?.(addPlane);
  return out;
}

/** The car you leave for another one stays where it is (its fleet look-alike); a wreck stays a wreck. */
function leaveOwn(ctx: GameContext, at: THREE.Vector3): void {
  const v = ctx.vehicle, fl = ctx.fleet;
  if (!v.active || !fl || v.state.position.distanceTo(at) > 400) return;
  if (v.state.exploded) {
    leaveWreck(ctx);
    return;
  }
  const t = twinDef(ctx);
  if (!t) return;
  const p = v.state.position, f = v.state.forward, yaw = Math.atan2(f.x, f.z);
  const g = groundAt(ctx, p.x, p.z);
  const h = fl.spawn(t.def.id, { position: { x: p.x, y: p.y - g > 2.5 ? p.y - 0.6 : g, z: p.z }, yaw }, { scale: t.scale, color: v.defId ? undefined : v.build?.paint?.color, ai: 'parked' });
  if (h) ctx.features.spawn?.adopt(`fleet.${t.def.id}`, h, { name: `${t.def.name} (left behind)`, yaw });
}

/** Cars and trucks: it becomes ctx.vehicle on the spot (he is still on foot beside it). Null = done, else why not. */
export function claim(ctx: GameContext, t: BoardTarget, at: THREE.Vector3): string | null {
  if (t.src === 'own' || t.src === 'plane') return null;
  const def = registry.playable(t.src === 'fleet' ? `fleet.${t.id}` : `car.${t.id}`);
  if (!def) return 'it cannot be driven';
  const h = blankHandoff();
  const f = t.fleet;
  h.position.set(t.x, t.y, t.z);
  if (f) {
    _v.set(0, 0, 1).applyQuaternion(f.quaternion);
    h.yaw = Math.atan2(_v.x, _v.z);
  } else h.yaw = t.yaw ?? 0;
  h.grounded = Math.abs(t.y - groundAt(ctx, t.x, t.z)) < 0.8;
  const cam = ctx.cameraRig.mode;
  leaveOwn(ctx, at);
  if (f) {
    const paint = `#${f.paintHex().toString(16).padStart(6, '0')}`, finish = FLEET_FINISHES[f.batch.finishOf(f.slot)] ?? 'stock';
    const scale = f.scale;
    f.despawn();
    setNextBecome(scale, paint, finish);
  } else if (t.city !== undefined) (ctx.props as unknown as CityCars).takeCar?.(t.city);
  def.get(ctx).enter(h);
  if (t.src === 'city' && ctx.vehicle.build && t.color !== undefined) {
    const b = cloneBuild(ctx.vehicle.build);
    b.paint.color = `#${t.color.toString(16).padStart(6, '0')}`;
    ctx.vehicle.applyBuild(b);
  }
  if (cam !== 'cinematic') ctx.cameraRig.setMode(cam); // he is still on foot
  return ctx.vehicle.active ? null : 'it cannot be driven now';
}

export interface Wish {
  /** What was asked, for the answer. */
  words: string;
  ok(t: BoardTarget): boolean;
}

const PLANE_WORDS: Record<string, PlaneTypeId> = { fighter: 'viper', stealth: 'wraith', striker: 'hammerhead', '747': 'jumbo' };

/** The words of `board parked …`; null = not a thing one gets into. */
export function wishOf(ctx: GameContext, words: string): Wish | null {
  const w = words.toLowerCase().trim();
  if (!w || w === 'nearest' || w === 'any') return { words: 'vehicle or plane', ok: () => true };
  if (w === 'car' || w === 'truck') return { words: w, ok: (t) => t.kind === w };
  if (w === 'my car' || w === 'mine') return { words: 'car of yours', ok: (t) => t.src === 'own' };
  if (w === 'jet') return { words: 'jet', ok: (t) => t.jet };
  if (w === 'plane') return { words: 'plane', ok: (t) => t.kind === 'plane' };
  const pt = (PLANE_WORDS[w] ?? w) as PlaneTypeId;
  if (ALL_PLANE_TYPES.includes(pt)) return { words: `${pt} plane`, ok: (t) => t.src === 'plane' && t.id === pt };
  const id = w.replace(/^(fleet|car)\./, '');
  const def = ctx.fleet?.def(id) ?? ctx.fleet?.defs.find((d) => d.name.toLowerCase() === w);
  if (def && !NEVER.has(def.cls)) return { words: def.name, ok: (t) => t.kind !== 'plane' && t.id === def.id };
  if (registry.playable(`car.${id}`)) return { words: id, ok: (t) => t.kind !== 'plane' && t.id === id };
  return null;
}

/** What to do when there is none around. */
export function hintFor(w: string): string {
  if (w === 'truck') return 'spawn fleet.boxtruck ahead 15 puts one there';
  if (w === 'jet' || w.endsWith('plane')) return 'jets and planes stand at airports: teleport airport, become foot, then again';
  return 'go near one, or spawn fleet.sedan ahead 12';
}

export const nearestOf = (list: BoardTarget[], ok: (t: BoardTarget) => boolean, max = BOARD.range): BoardTarget | null => {
  let best: BoardTarget | null = null;
  for (const t of list) if (t.gap <= max && ok(t) && (!best || t.gap < best.gap)) best = t;
  return best;
};
