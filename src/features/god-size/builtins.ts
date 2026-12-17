import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { SizedSpawn } from '../spawn/builtins/DumbCars';
import type { FleetVehicleHandle } from '../fleet/types';
import { missileSystem } from '../weapons/compat';
import type { SkyPlane } from '../../missiles/AirTraffic';
import { registerScalable } from './registry';
import type { AnimalGrip } from '../gravitygun/AnimalGrip';

/**
 * T2-N10 · built-in scalables: my G04 crates + dumb cars (live re-size in place), V01 fleet cars (their own
 * `editorRescale`: body, wheels, suspension and mass rebuilt at the new size, velocity carried over), and sky planes
 * when P04 exposes `skyTraffic.setScale?` (else they go through the generic path: colliders + visual).
 */

// ── G04 spawned crates / dumb cars ──
registerScalable<SizedSpawn>({
  id: 'spawn',
  feature: 'spawn',
  order: 10,
  match: (body, ctx, collider) => {
    const sp = ctx.features.spawn;
    if (!sp?.sizeHandle) return null;
    if (collider !== -1 && Number.isFinite(collider)) {
      const h = sp.sizeHandle(collider);
      if (h) return h;
    }
    const n = body.numColliders();
    for (let i = 0; i < n; i++) {
      const h = sp.sizeHandle(body.collider(i).handle);
      if (h) return h;
    }
    return null;
  },
  scaleOf: (h) => h.scale(),
  setScale: (h, s) => {
    if (!h.alive()) return false;
    const now = h.scale();
    if (now > 0) h.scaleBy(s / now);
    return true;
  },
  alive: (h) => h.alive(),
  despawn: (h) => h.despawn(),
  bodyOf: (h) => h.body(),
  objectOf: (h) => h.object(),
  label: (h) => (h.kind === 'car' ? 'car' : 'crate'),
});

// ── V01 fleet cars, buses, trucks ──
interface FleetLive extends FleetVehicleHandle {
  scale: number;
  editorRescale?(s: number): void;
}

const _near: FleetVehicleHandle[] = [];
const _t = new THREE.Vector3();
const _lv = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _av = { x: 0, y: 0, z: 0 } as RAPIER.Vector;

registerScalable<FleetLive>({
  id: 'fleet',
  feature: 'fleet',
  order: 20,
  anchored: true,
  heavy: true,
  match: (body, ctx) => {
    const fleet = ctx.fleet ?? ctx.features.fleet;
    if (!fleet) return null;
    const p = body.translation();
    _t.set(p.x, p.y, p.z);
    _near.length = 0;
    const n = fleet.near(_t, 40, _near);
    for (let i = 0; i < n; i++) {
      const v = _near[i] as FleetLive;
      if (v.alive && v.body && v.body.handle === body.handle && typeof v.editorRescale === 'function' && typeof v.scale === 'number') {
        _near.length = 0;
        return v;
      }
    }
    _near.length = 0;
    return null;
  },
  scaleOf: (v) => v.scale,
  setScale: (v, s) => {
    if (!v.alive || !v.editorRescale) return false;
    const b0 = v.body;
    let moving = false;
    if (b0 && b0.isValid()) {
      const l = b0.linvel(_lv);
      b0.angvel(_av);
      moving = l.x * l.x + l.y * l.y + l.z * l.z > 0.01;
    }
    v.editorRescale(s);
    const b1 = v.body;
    if (b1 && b1.isValid() && moving) {
      // momentum grows with the mass: the speed is kept
      b1.setLinvel(_lv, true);
      b1.setAngvel(_av, true);
    }
    return !!b1;
  },
  alive: (v) => v.alive,
  despawn: (v) => v.despawn(),
  bodyOf: (v) => v.body,
  label: (v) => {
    const d = v.def as { name?: string; id?: string; kind?: string };
    return String(d.kind ?? d.name ?? d.id ?? 'vehicle').toLowerCase();
  },
});

// ── P04 sky planes: T7's X08-c `AirTraffic.rescale` (part colliders × s, mass × s³ within 50 kg–400 t, root scale; the
// breakup system follows the root scale: a giant airliner breaks into giant pieces) ──
registerScalable<SkyPlane>({
  id: 'skyplane',
  feature: 'skytraffic',
  order: 30,
  anchored: true,
  heavy: true,
  match: (body, ctx) => {
    const tr = missileSystem(ctx)?.traffic as { rescale?: unknown } | undefined;
    if (!tr || typeof tr.rescale !== 'function') return null;
    const p = skyPlaneOf(ctx, body.handle);
    return p && !p.hit && p.tracked.brokenJoints.size === 0 ? p : null;
  },
  scaleOf: (p) => p.visual.root.scale.x || 1,
  setScale: (p, s) => {
    const tr = curCtx ? missileSystem(curCtx)?.traffic : null;
    if (!tr || p.gone) return false;
    return typeof tr.rescale(p, s) === 'number';
  },
  alive: (p) => !p.gone && !p.hit,
  despawn: (p) => {
    curCtx?.skyTraffic?.remove(p.id);
  },
  bodyOf: (p) => p.tracked?.body ?? null,
  objectOf: (p) => p.visual.root,
  label: (p) => String(p.type ?? 'plane'),
});

// ── C05 animals (verlet herds: the herd's per-animal scale; mass × s³ in C05's car contact) ──
export interface AnimalRef {
  i: number;
  herd: number;
  grip: AnimalGrip;
}

registerScalable<AnimalRef>({
  id: 'animals',
  feature: 'animals',
  order: 40,
  maxScale: 24,
  match: () => null, // picked by the size ray's own animal ray (they are not Rapier bodies)
  scaleOf: (a) => a.grip.herds()?.scl[a.i] ?? 1,
  setScale: (a, s) => {
    const H = a.grip.herds();
    if (!H || !H.used[a.i] || H.hd[a.i] !== a.herd) return false;
    H.scl[a.i] = s;
    return true;
  },
  alive: (a) => {
    const H = a.grip.herds();
    return !!H && !!H.used[a.i] && H.hd[a.i] === a.herd;
  },
  positionOf: (a, out) => {
    const H = a.grip.herds();
    if (!H || !H.used[a.i] || H.hd[a.i] !== a.herd) return false;
    const info = a.grip.info(a.i);
    out.set(H.x[a.i], H.y[a.i] + (info ? info.height * 0.5 : 0.8), H.z[a.i]);
    return true;
  },
  radiusOf: (a) => {
    const H = a.grip.herds();
    const info = a.grip.info(a.i);
    const s = H?.scl[a.i] || 1;
    return info ? Math.max(info.height, info.radius * 2) * 0.6 / s : 1;
  },
  label: (a) => a.grip.info(a.i)?.name?.toLowerCase() ?? 'animal',
});

// ── C03 people (ragdolls: T7's X08 `ragdolls.rescale`; walking people are knocked loose first by the ray) ──
export interface PersonRef {
  id: number;
  s: number;
}

registerScalable<PersonRef>({
  id: 'people',
  feature: 'ragdolls',
  order: 50,
  maxScale: 12,
  match: () => null, // picked by the size ray's own person ray
  scaleOf: (p) => p.s,
  setScale: (p, s) => {
    const R = curCtx?.ragdolls;
    if (!R?.rescale || !R.alive(p.id)) return false;
    if (!R.rescale(p.id, s)) return false;
    p.s = s;
    return true;
  },
  alive: (p) => !!curCtx?.ragdolls?.alive(p.id),
  positionOf: (p, out) => !!curCtx?.ragdolls?.pelvisOf(p.id, out),
  radiusOf: () => 1,
  label: () => 'person',
});

let curCtx: GameContext | null = null;
/** The size feature hands its context over at create() (the sky hook needs it outside match). */
export function bindBuiltins(ctx: GameContext | null): void {
  curCtx = ctx;
}

/** The real sky plane whose body this is, or null. */
export function skyPlaneOf(ctx: GameContext, handle: number): SkyPlane | null {
  const tr = missileSystem(ctx)?.traffic;
  if (!tr) return null;
  for (const p of tr.planes) if (!p.gone && p.tracked?.body?.handle === handle) return p;
  return null;
}
