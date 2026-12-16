import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerPlayable, registry, type Handoff, type Playable } from '../../game/registry';
import { cloneBuild, stockBuild, type CarBuild, type CarModelId } from '../../vehicle/CarBuild';
import type { FleetVehicleHandle } from '../fleet/types';
import { BECOME } from './config';

/**
 * G03 · `car.<model>`: the four garage models (stock parts, YOUR paint) as Become entries. A thin parameterisation of
 * Z00's core car adapter: same vehicle (ctx.vehicle), a different build (applyBuild + reset at the hand-off pose, then
 * the hand-off velocity). `become car` gives your garage build back (Swap.ts). And the car LEAVE-BEHIND: a car-mode
 * swap at speed (or high up) would teleport the one vehicle you drive, so the car you leave is replaced by its V01
 * fleet twin (same pose, spin and velocity, your paint) a few metres back along its path: it rolls on, empty, and
 * crashes on its own. Every other swap leaves the real car where it is (it keeps its momentum by itself).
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

export interface CarTwin {
  /** The fleet vehicle (coasting with nobody at the wheel: ai 'none', parked once it stops). */
  handle: FleetVehicleHandle;
  name: string;
  /** Where it was left (LOCAL, origin-shifted by the owner). */
  position: THREE.Vector3;
  /** Real seconds it has been nearly still. */
  still: number;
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

/**
 * Replace the car you leave by its fleet twin: same rotation, velocity and spin, `back` metres back along its path
 * (the new car takes your exact pose). Null when there is no fleet / no look-alike (the car is then simply reused).
 */
export function leaveCarTwin(ctx: GameContext, nextHalf: number): CarTwin | null {
  const fl = ctx.fleet;
  const v = ctx.vehicle;
  const b = v.chassis;
  if (!fl || !v.active || !b || !b.isEnabled()) return null;
  const s = v.state;
  // which def: the generated car you drive, else the look-alike of your garage model
  let defId = v.defId ?? null;
  if (!defId) {
    const model = (v.build?.model ?? 'coupe') as CarModelId;
    defId = (TWIN_DEFS[model] ?? ['sedan']).find((id) => !!fl.def(id)) ?? null;
  }
  const def = defId ? fl.def(defId) : null;
  if (!def || def.cls === 'trailer') return null;
  const scale = Math.max(0.5, Math.min(4, (v as unknown as GenInfo).gen?.scale ?? 1));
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
  const yaw = Math.atan2(s.forward.x, s.forward.z);
  const color = v.defId ? undefined : v.build?.paint?.color;
  const h = fl.spawn(defId!, { position: { x: _pos.x, y: _pos.y, z: _pos.z }, yaw }, { velocity: _vel, scale, color, ai: 'none' });
  if (!h) return null;
  // G04: the twin counts toward the spawn cap; `despawn all` / Clear spawned removes it too
  ctx.features.spawn?.adopt(`fleet.${def.id}`, h, { name: `${def.name} (left behind)`, yaw });
  const tb = h.body;
  if (tb) {
    try {
      tb.setTranslation({ x: _pos.x, y: _pos.y, z: _pos.z }, true);
      tb.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
      tb.setLinvel({ x: _vel.x, y: _vel.y, z: _vel.z }, true);
      const av = b.angvel();
      tb.setAngvel({ x: av.x, y: av.y, z: av.z }, true);
    } catch {
      /* body gone */
    }
  }
  return { handle: h, name: def.name, position: _pos.clone(), still: 0 };
}
