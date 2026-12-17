import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { newWaterInfo, type WaterInfo } from '../../terrain/gen/water';
import '../../terrain/api';
import '../../world/env/api';

/**
 * O01 · Buoyancy helper (cars, containers, debris, ships' fallback, E04 surge riders…).
 *
 * `applyBuoyancy(body, points, volume, dt, opts)` samples the water ONCE at the body (terrain.waterInfo: level, depth,
 * current) and the active body's waves at each hull point (env.waveHeightAt), then applies per-point lift impulses
 * (Archimedes × `float`, each point carries volume / n, smooth over its own height), linear drag relative to the
 * current (rivers push 2–6 m/s downstream) and angular damping. Returns the submerged fraction (0..1) in a REUSED
 * result. Points are LOCAL to the body (e.g. 4–8 hull corners). No allocations; ~3–6 µs per body.
 */

export interface BuoyancyOpts {
  /** lift multiplier (1 = Archimedes for `volume`; cars ramp 1.1 → 0.6 to float, then sink) */
  float?: number;
  /** linear drag in water (1/s) on the velocity relative to the current (vertical × 1.6) */
  drag?: number;
  /** angular damping in water (1/s) */
  angDrag?: number;
  /** per-point share of the volume (normalised; default even) */
  weights?: ArrayLike<number>;
  /** a waterInfo already sampled at the body this step (skips the lookup) */
  info?: WaterInfo;
  /** water density (kg/m³), default 1000 */
  density?: number;
}

export interface BuoyancyResult {
  /** 0..1 volume-weighted submersion */
  submerged: number;
  /** still level (NaN when dry) */
  level: number;
  depth: number;
  kind: WaterInfo['kind'];
  /** surface height above the body centre (level + waves), NaN when dry */
  surfaceY: number;
}

let CTX: GameContext | null = null;
/** The water feature binds the context once (create) — the helper is a plain function for every lane. */
export function bindBuoyancy(ctx: GameContext | null): void {
  CTX = ctx;
}

import { SEA_ICE } from '../../world/env/seaIce';

const WI = newWaterInfo();
const RES: BuoyancyResult = { submerged: 0, level: NaN, depth: 0, kind: 'none', surfaceY: NaN };
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _imp = { x: 0, y: 0, z: 0 };
const _at = { x: 0, y: 0, z: 0 };
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _v = { x: 0, y: 0, z: 0 };
const _w = { x: 0, y: 0, z: 0 };
const G = 9.81;

export function applyBuoyancy(body: RAPIER.RigidBody, points: ArrayLike<THREE.Vector3>, volume: number, dt: number, opts?: BuoyancyOpts): BuoyancyResult {
  const R = RES;
  R.submerged = 0;
  R.level = NaN;
  R.depth = 0;
  R.kind = 'none';
  R.surfaceY = NaN;
  const ctx = CTX;
  if (!ctx || !body.isDynamic() || dt <= 0) return R;
  const t = body.translation(_t as RAPIER.Vector);
  const I = opts?.info ?? ctx.terrain?.waterInfo?.(t.x, t.z, WI);
  if (!I || I.kind === 'none') return R;
  // B08: on intact sea ice there is no water to float in (the ice tiles carry the body)
  if (t.y > I.level - 0.3 && SEA_ICE.solidAt?.(t.x, t.z)) return R;
  R.level = I.level;
  R.depth = I.depth;
  R.kind = I.kind;
  const env = ctx.env;
  R.surfaceY = I.level + (env.waveHeightAt?.(t.x, t.z, I.level) ?? 0);
  const n = points.length;
  if (!n) return R;
  const rot = body.rotation(_r as RAPIER.Rotation);
  _q.set(rot.x, rot.y, rot.z, rot.w);
  const rho = opts?.density ?? 1000;
  const lift = rho * G * volume * (opts?.float ?? 1);
  const wts = opts?.weights;
  let wsum = 0;
  for (let i = 0; i < n; i++) wsum += wts ? wts[i] : 1;
  if (wsum <= 0) return R;
  const pr = Math.max(0.25, 0.5 * Math.cbrt(volume / n)); // half height each point's volume spans
  let sub = 0;
  for (let i = 0; i < n; i++) {
    const share = (wts ? wts[i] : 1) / wsum;
    _p.copy(points[i]).applyQuaternion(_q);
    const px = t.x + _p.x;
    const py = t.y + _p.y;
    const pz = t.z + _p.z;
    const surf = I.level + (env.waveHeightAt?.(px, pz, I.level) ?? 0);
    const s = Math.min(1, Math.max(0, (surf - (py - pr)) / (2 * pr)));
    if (s <= 0) continue;
    sub += s * share;
    _imp.x = 0;
    _imp.y = lift * share * s * dt;
    _imp.z = 0;
    _at.x = px;
    _at.y = py;
    _at.z = pz;
    body.applyImpulseAtPoint(_imp, _at, true);
  }
  R.submerged = sub;
  if (sub <= 0) return R;
  // water drag on the velocity relative to the current + angular damping (scaled by how wet the body is)
  const m = body.mass();
  const v = body.linvel(_v as RAPIER.Vector);
  const k = 1 - Math.exp(-(opts?.drag ?? 1.2) * dt * sub);
  const kv = 1 - Math.exp(-(opts?.drag ?? 1.2) * 1.6 * dt * sub);
  _imp.x = -(v.x - I.flowX) * k * m;
  _imp.y = -v.y * kv * m;
  _imp.z = -(v.z - I.flowZ) * k * m;
  body.applyImpulse(_imp, true);
  const w = body.angvel(_w as RAPIER.Vector);
  const ka = Math.exp(-(opts?.angDrag ?? 1.5) * dt * sub);
  _w.x = w.x * ka;
  _w.y = w.y * ka;
  _w.z = w.z * ka;
  body.setAngvel(_w, true);
  return R;
}
