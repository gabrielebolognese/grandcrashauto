import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { registerPlayable, registry, type Handoff, type Playable } from '../../game/registry';
import { cloneBuild, stockBuild, type CarBuild, type CarModelId } from '../../vehicle/CarBuild';
import type { FleetVehicleHandle, VehicleDef } from '../fleet/types';
import { BECOME } from './config';

/**
 * G03 · `car.<model>`: the four garage models (stock parts, YOUR paint) as Become entries. A thin parameterisation of
 * Z00's core car adapter: same vehicle (ctx.vehicle), a different build (applyBuild + reset at the hand-off pose, then
 * the hand-off velocity). `become car` gives your garage build back (Swap.ts). And the car LEAVE-BEHIND: a car-mode
 * swap at speed (or high up) would teleport the one vehicle you drive, so the car you leave is replaced by its V01
 * fleet twin (same pose, spin and velocity, your paint) a few metres back along its path: it rolls on, empty, and
 * crashes on its own. Every other swap leaves the real car where it is (it keeps its momentum by itself). An EXPLODED
 * car you leave for a car stays a wreck: its V01 burnt-out twin takes its exact pose (`leaveWreck`) and the fresh car
 * is put on a free spot beside it (`spotBeside`).
 */

const MODELS: { id: CarModelId; name: string; icon: string }[] = [
  { id: 'coupe', name: 'Coupe', icon: '🏎️' },
  { id: 'muscle', name: 'Muscle car', icon: '🚗' },
  { id: 'hatch', name: 'Hatchback', icon: '🚙' },
  { id: 'suv', name: 'SUV', icon: '🚙' },
];

/** Fleet look-alikes of the garage models (twins), first that exists wins. */
const TWIN_DEFS: Record<CarModelId, string[]> = {
  coupe: ['coupe2', 'sports', 'sedan'],
  muscle: ['muscle2', 'sports', 'sedan'],
  hatch: ['hatch', 'sedan'],
  suv: ['suv', 'suv2', 'sedan'],
};

const groundAt = (ctx: GameContext, x: number, z: number): number => {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
};

/** The player's garage build with another model (stock parts, the player's paint). */
export function modelBuild(ctx: GameContext, model: CarModelId): CarBuild {
  const b = stockBuild(model);
  const cur = ctx.save.data.garage?.current;
  if (cur?.paint) b.paint = cloneBuild(cur).paint;
  return b;
}

/** Register car.coupe / car.muscle / car.hatch / car.suv (names from the car factory when it has them). */
export function registerGarageCars(ctx: GameContext, onEnter: (model: CarModelId) => void): void {
  const named = new Map<string, string>();
  try {
    for (const m of ctx.cars?.models ?? []) named.set(m.id, m.name);
  } catch {
    /* factory not ready: our names */
  }
  for (const m of MODELS) {
    if (registry.playable(`car.${m.id}`)) continue;
    let p: Playable | null = null;
    const fancy = named.get(m.id);
    registerPlayable({
      id: `car.${m.id}`, name: fancy && fancy.toLowerCase() !== m.name.toLowerCase() ? `${m.name} (${fancy})` : m.name, icon: m.icon,
      group: 'Cars', mode: 'car', feature: 'become',
      get: (c) => (p ??= carModelPlayable(c, m.id, onEnter)),
    });
  }
}

function carModelPlayable(ctx: GameContext, model: CarModelId, onEnter: (model: CarModelId) => void): Playable {
  const focus = new THREE.Vector3();
  const poseOf = (h: Handoff) => ({ position: { x: h.position.x, y: h.grounded ? groundAt(ctx, h.position.x, h.position.z) : h.position.y, z: h.position.z }, yaw: h.yaw });
  const put = (h: Handoff, fresh: boolean) => {
    const v = ctx.vehicle;
    const build = modelBuild(ctx, model);
    if (!v.active || v.playable) {
      // nothing driven, or a generated fleet car: a fresh garage-path car
      if (v.active) v.despawn();
      v.spawn(build, poseOf(h));
    } else {
      if (fresh || v.build?.model !== model) v.applyBuild(build);
      v.reset(poseOf(h));
    }
    const b = v.chassis;
    if (b && h.velocity.lengthSq() > 0.01) b.setLinvel({ x: h.velocity.x, y: h.velocity.y, z: h.velocity.z }, true);
  };
  const self: Playable = {
    id: `car.${model}`,
    mode: 'car',
    enter(h) {
      put(h, true);
      onEnter(model);
      try {
        ctx.cameraRig.setMode('chase');
        ctx.cameraRig.snap();
      } catch {
        /* camera not ready */
      }
    },
    exit() {
      return self.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    },
    place(h) {
      put(h, false);
      try {
        ctx.cameraRig.snap();
      } catch {
        /* camera */
      }
    },
    handoff(out) {
      const s = ctx.vehicle.state;
      out.position.copy(s.position);
      out.velocity.copy(s.velocity);
      const f = s.forward;
      out.yaw = Math.atan2(f.x, f.z);
      out.pitch = Math.asin(Math.max(-1, Math.min(1, f.y)));
      out.agl = Math.max(0, s.position.y - groundAt(ctx, s.position.x, s.position.z));
      out.grounded = !s.airborne;
      return out;
    },
    get focus() {
      return ctx.vehicle.active && ctx.vehicle.object ? focus.copy(ctx.vehicle.state.position) : null;
    },
    get crashed() {
      return ctx.vehicle.state.exploded;
    },
    explode() {
      ctx.vehicle.explode();
    },
    reset() {
      ctx.vehicle.reset();
    },
  };
  return self;
}

// ─────────────────────────────── the car twin (leave-behind) ───────────────────────────────
const _q = new THREE.Quaternion();
const _dir = new THREE.Vector3();
const _pos = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _ang = new THREE.Vector3();

export interface CarTwin {
  /** The fleet vehicle (coasting with nobody at the wheel: ai 'none', parked once it stops). */
  handle: FleetVehicleHandle;
  name: string;
  /** Where it was left (LOCAL, origin-shifted by the owner). */
  position: THREE.Vector3;
  /** Its heading when it was left (rad, yaw 0 = +Z). */
  yaw: number;
  /** Half length / half width (m, scaled): how far a fresh car keeps from it. */
  halfLength: number;
  halfWidth: number;
  /** Real seconds it has been nearly still. */
  still: number;
  /** A burnt-out shell (you became a car out of an exploded one): it lies on where it burnt. */
  wreck?: boolean;
}

interface GenInfo {
  gen?: { scale?: number } | null;
}

/** Half length (m) of a car-mode playable before it exists (fleet defs know theirs; garage cars ≈ 2.3 m). */
export function halfLengthOf(ctx: GameContext, id: string): number {
  const fl = ctx.fleet;
  if (fl && id.startsWith('fleet.')) {
    const d = fl.def(id.slice(6));
    if (d) return d.body.length * 0.5;
  }
  if (id.startsWith('trucks.')) return 4.5;
  return 2.4;
}

/** Half width (m) of a car-mode playable before it exists (garage cars ≈ 1 m). */
export function halfWidthOf(ctx: GameContext, id: string): number {
  const fl = ctx.fleet;
  if (fl && id.startsWith('fleet.')) {
    const d = fl.def(id.slice(6));
    if (d) return d.body.width * 0.5;
  }
  if (id.startsWith('trucks.')) return 1.3;
  return 1.0;
}

/** The V01 def that looks like the car you drive (the generated def itself, else your garage model's look-alike) + its scale. */
export function twinDef(ctx: GameContext): { def: VehicleDef; scale: number } | null {
  const fl = ctx.fleet;
  const v = ctx.vehicle;
  if (!fl) return null;
  let defId = v.defId ?? null;
  if (!defId) {
    const model = (v.build?.model ?? 'coupe') as CarModelId;
    defId = (TWIN_DEFS[model] ?? ['sedan']).find((id) => !!fl.def(id)) ?? null;
  }
  const def = defId ? fl.def(defId) : null;
  if (!def || def.cls === 'trailer') return null;
  return { def, scale: Math.max(0.5, Math.min(4, (v as unknown as GenInfo).gen?.scale ?? 1)) };
}

interface Teleportable {
  teleport?(p: THREE.Vector3, q: THREE.Quaternion, vel?: THREE.Vector3): void;
}

/** The twin's body onto an exact pose + motion (V01's own teleport when it has one: no interpolation streak). */
function putTwin(h: FleetVehicleHandle, p: THREE.Vector3, q: THREE.Quaternion, vel: THREE.Vector3, ang: THREE.Vector3): void {
  const tb = h.body;
  if (!tb) return;
  try {
    const tp = (h as unknown as Teleportable).teleport;
    if (typeof tp === 'function') tp.call(h, p, q, vel);
    else {
      tb.setTranslation({ x: p.x, y: p.y, z: p.z }, true);
      tb.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true);
      tb.setLinvel({ x: vel.x, y: vel.y, z: vel.z }, true);
    }
    tb.setAngvel({ x: ang.x, y: ang.y, z: ang.z }, true);
  } catch {
    /* body gone */
  }
}

/**
 * Replace the car you leave by its fleet twin: same rotation, velocity and spin, `back` metres back along its path
 * (the new car takes your exact pose). Null when there is no fleet / no look-alike (the car is then simply reused).
 */
export function leaveCarTwin(ctx: GameContext, nextHalf: number): CarTwin | null {
  const fl = ctx.fleet;
  const v = ctx.vehicle;
  const b = v.chassis;
  if (!fl || !v.active || !b || !b.isEnabled()) return null;
  const pick = twinDef(ctx);
  if (!pick) return null;
  const { def, scale } = pick;
  const s = v.state;
  const halfOld = def.body.length * 0.5 * scale;
  const back = halfOld + nextHalf + BECOME.carGap;
  // back along the velocity (falling: up the fall line), else along the nose
  const lv = b.linvel();
  _vel.set(lv.x, lv.y, lv.z);
  if (_vel.lengthSq() > 4) _dir.copy(_vel).normalize();
  else _dir.copy(s.forward).normalize();
  const t = b.translation();
  _pos.set(t.x, t.y, t.z).addScaledVector(_dir, -back);
  const g = groundAt(ctx, _pos.x, _pos.z);
  if (_pos.y < g + 0.4) _pos.y = g + 0.4;
  const r = b.rotation();
  _q.set(r.x, r.y, r.z, r.w);
  const av = b.angvel();
  _ang.set(av.x, av.y, av.z);
  const yaw = Math.atan2(s.forward.x, s.forward.z);
  const color = v.defId ? undefined : v.build?.paint?.color;
  const h = fl.spawn(def.id, { position: { x: _pos.x, y: _pos.y, z: _pos.z }, yaw }, { velocity: _vel, scale, color, ai: 'none' });
  if (!h) return null;
  // G04: the twin counts toward the spawn cap; `despawn all` / Clear spawned removes it too
  ctx.features.spawn?.adopt(`fleet.${def.id}`, h, { name: `${def.name} (left behind)`, yaw });
  putTwin(h, _pos, _q, _vel, _ang);
  return { handle: h, name: def.name, position: _pos.clone(), yaw, halfLength: halfOld, halfWidth: def.body.width * 0.5 * scale, still: 0 };
}

/**
 * G03 "wreck stays": you become a car (or anything that later becomes a car) out of an EXPLODED one. Its V01 silent
 * burnt-out twin (`FleetSpawnOpts.wreck`: charred, glass out, crumpled, hood gone, tyres flat, smouldering; no blast,
 * no death event) takes the wreck's EXACT pose, spin and velocity, so the player vehicle can turn into the fresh car
 * while the wreck lies on where it burnt (a tumbling one tumbles on). Null: no fleet / no look-alike (the wreck is
 * then reused, as before).
 */
export function leaveWreck(ctx: GameContext): CarTwin | null {
  const fl = ctx.fleet;
  const v = ctx.vehicle;
  const b = v.chassis;
  if (!fl || !v.active || !b || !v.state.exploded) return null;
  const pick = twinDef(ctx);
  if (!pick) return null;
  const { def, scale } = pick;
  const t = b.translation();
  const r = b.rotation();
  _pos.set(t.x, t.y, t.z);
  _q.set(r.x, r.y, r.z, r.w);
  if (b.isEnabled()) {
    const lv = b.linvel();
    const av = b.angvel();
    _vel.set(lv.x, lv.y, lv.z);
    _ang.set(av.x, av.y, av.z);
  } else {
    // frozen far away until its ground streams in again: it lies still
    _vel.set(0, 0, 0);
    _ang.set(0, 0, 0);
  }
  // heading of the nose (a wreck on its roof or side still points somewhere)
  _dir.set(0, 0, 1).applyQuaternion(_q);
  const yaw = _dir.x * _dir.x + _dir.z * _dir.z > 0.01 ? Math.atan2(_dir.x, _dir.z) : Math.atan2(v.state.forward.x, v.state.forward.z);
  const color = v.defId ? undefined : v.build?.paint?.color;
  const h = fl.spawn(def.id, { position: { x: _pos.x, y: _pos.y, z: _pos.z }, yaw }, { wreck: true, smoulder: BECOME.wreckSmoulder, velocity: _vel, scale, color, ai: 'none' });
  if (!h) return null;
  // G04: counts toward the spawn cap, `despawn all` clears it, a bookmark brings a burnt-out wreck back
  ctx.features.spawn?.adopt('fleet.wreck', h, { name: `${def.name} (your wreck)`, icon: '🔥', yaw });
  putTwin(h, _pos, _q, _vel, _ang);
  return { handle: h, name: def.name, position: _pos.clone(), yaw, halfLength: def.body.length * 0.5 * scale, halfWidth: def.body.width * 0.5 * scale, still: 0, wreck: true };
}

// ─────────────────────────────── a free spot beside the wreck ───────────────────────────────
const _ro = new THREE.Vector3();
const _yq = new THREE.Quaternion();
const _spotC = { x: 0, y: 0, z: 0 };
const DOWN = new THREE.Vector3(0, -1, 0);
const UP = new THREE.Vector3(0, 1, 0);
/** What a fresh car must not stand in: buildings, walls, props, cars, people (the ground / roads / water are fine). */
const BLOCKERS = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC);
const SURFACES = new Set<string>(['ground', 'road', 'water']);
/** Candidates around the wreck: [lanes to the right (− = left), car lengths ahead (− = behind)]. Beside first: the
 * chase camera behind the fresh car then frames the smoking shell next to it (ahead would put the lens in its smoke). */
const SPOTS: readonly (readonly [number, number])[] = [[1, 0], [-1, 0], [1, 0.6], [-1, 0.6], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2]];

/** Height of the drivable surface (ground / road / untagged) under (x, z), from `top` down `depth` m; NaN = none. */
function surfaceY(ctx: GameContext, x: number, top: number, z: number, depth: number): number {
  _ro.set(x, top, z);
  const hit = ctx.physics.raycast(_ro, DOWN, depth);
  if (!hit) return NaN;
  const k = hit.tag?.kind;
  if (k && k !== 'ground' && k !== 'road') return NaN; // a roof, a wall, a static prop: not a place to stand a car
  return top - hit.toi;
}

/** Height (m) of `p` over whatever solid is under it (decks, roofs, terrain; ≤ 400 m), Infinity = nothing below. */
export function heightOver(ctx: GameContext, p: THREE.Vector3): number {
  _ro.set(p.x, p.y + 1.5, p.z);
  const hit = ctx.physics.raycast(_ro, DOWN, 400);
  return hit ? Math.max(0, hit.toi - 1.5) : Infinity;
}

/**
 * A free spot for a car (half length hl, half width hw, heading yaw) right next to the wreck `w`: a lane to its right,
 * then left, then ahead / behind, then two lanes out. Each candidate = a ray down onto the drivable surface (within
 * ±1.2 m of the wreck's own ground: decks and bridges work, ledges and roofs don't; never deep water) + one box query
 * at the car's size (buildings, props, cars, people). Writes the ground point (LOCAL) into `out`; false = nothing free
 * (out untouched). Once per swap, not per frame.
 */
export function spotBeside(ctx: GameContext, w: CarTwin, yaw: number, hl: number, hw: number, out: THREE.Vector3): boolean {
  const ph = ctx.physics;
  const c = w.position;
  const under = surfaceY(ctx, c.x, c.y + 1.5, c.z, 60);
  const g0 = Number.isFinite(under) ? under : groundAt(ctx, c.x, c.z);
  const fx = Math.sin(yaw), fz = Math.cos(yaw); // forward
  const rx = -fz, rz = fx; // right
  const side = Math.max(3.2, w.halfWidth + hw + BECOME.wreckGap);
  const long = w.halfLength + hl + BECOME.carGap;
  _yq.setFromAxisAngle(UP, yaw);
  const box = new RAPIER.Cuboid(hw + 0.2, 0.7, hl + 0.3);
  for (const [a, f] of SPOTS) {
    const x = c.x + rx * a * side + fx * f * long;
    const z = c.z + rz * a * side + fz * f * long;
    const gy = surfaceY(ctx, x, g0 + 2.5, z, 5);
    if (!Number.isFinite(gy) || Math.abs(gy - g0) > 1.2) continue;
    let wet = false;
    try {
      wet = ctx.world.isDeepWater(x, z);
    } catch {
      /* no water info */
    }
    if (wet) continue;
    let blocked = false;
    _spotC.x = x;
    _spotC.y = gy + 1.0; // box from 0.3 m (over kerbs) to 1.7 m above the surface
    _spotC.z = z;
    try {
      ph.world.intersectionsWithShape(_spotC, _yq, box, (col) => {
        const k = ph.tagOf(col.handle)?.kind;
        if (k && SURFACES.has(k)) return true; // a slope / deck edge under the box: keep looking
        blocked = true;
        return false;
      }, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, BLOCKERS);
    } catch {
      blocked = false; // no query: trust the surface ray
    }
    if (!blocked) {
      out.set(x, gy, z);
      return true;
    }
  }
  return false;
}
