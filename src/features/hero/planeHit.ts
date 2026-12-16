import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { PlaneVisual, TrackedPlane } from '../../plane/types';

/**
 * H02 / H05 / H06 · hero hits on planes (shared): which plane a collider belongs to, which real sky plane a beam passes
 * through (analytic: a 6 m beam must not miss a jumbo between two thin colliders), the nearest part to a point, and
 * the MissileSystem.hitPlane recipe (joints of the part + within a radius break, engine fire + trail, charring, the sky
 * plane stops flying and falls). LOCAL coordinates. Hits are events (never per frame): small allocations are fine.
 */
export interface PlaneRef {
  tracked: TrackedPlane;
  /** P04 sky plane (null = the player's own tracked plane). */
  sky: SkyPlane | null;
}

const _m = new THREE.Matrix4();
const _l = new THREE.Vector3();
const _w = new THREE.Vector3();
const _c = new THREE.Vector3();

interface TrafficLike {
  planes?: SkyPlane[];
  markHit?(p: SkyPlane): void;
}

function traffic(ctx: GameContext): TrafficLike | null {
  return (ctx.missiles as unknown as { traffic?: TrafficLike } | undefined)?.traffic ?? null;
}

/** Every real sky plane (P04 registry, else the missiles' traffic list). */
export function skyPlanes(ctx: GameContext): readonly SkyPlane[] {
  try {
    const st = ctx.skyTraffic;
    if (st) return st.all();
  } catch {
    /* sky not ready */
  }
  return traffic(ctx)?.planes ?? [];
}

/** The real sky plane with this id (null = gone / not real). */
export function skyPlaneById(ctx: GameContext, id: number): SkyPlane | null {
  try {
    const p = ctx.skyTraffic?.byId(id);
    if (p) return p;
  } catch {
    /* sky not ready */
  }
  const list = traffic(ctx)?.planes;
  if (!list) return null;
  for (const p of list) if (p.id === id && !p.gone) return p;
  return null;
}

/** It was hit: it stops flying and falls with its momentum (P04 markHit, fallback the missiles' traffic). */
export function markSkyHit(ctx: GameContext, p: SkyPlane): void {
  if (p.hit || p.gone) return;
  try {
    if (ctx.skyTraffic) ctx.skyTraffic.markHit(p);
    else traffic(ctx)?.markHit?.(p);
  } catch (err) {
    reportError('[hero] markHit failed', err);
  }
}

/** The plane (and its part) a collider belongs to: a sky plane (tag data.sky) or the player's tracked plane. */
export function planeOfCollider(ctx: GameContext, handle: number): { ref: PlaneRef; part: string } | null {
  const tag = ctx.physics.tagOf(handle);
  if (!tag || tag.kind !== 'plane') return null;
  const data = tag.data as { part?: string; sky?: number } | undefined;
  const part = data?.part ?? 'fuselageCenter';
  if (data?.sky !== undefined) {
    const p = skyPlaneById(ctx, data.sky);
    return p ? { ref: { tracked: p.tracked, sky: p }, part } : null;
  }
  const mine = ctx.planes.currentTracked ?? null;
  if (mine?.body) {
    try {
      const col = ctx.physics.world.getCollider(handle);
      const b = col?.parent();
      if (b && b.handle === mine.body.handle) return { ref: { tracked: mine, sky: null }, part };
    } catch {
      /* world rebuilt */
    }
  }
  return null;
}

/** Half size used for analytic hits (m). */
export function planeRadius(vis: PlaneVisual): number {
  return Math.max(vis.dims.span, vis.dims.length) * 0.5;
}

/**
 * The real sky plane nearest along the LOCAL segment s + d·t (d unit, t ∈ [0, len]) whose centre lies within
 * r + 0.55 × its half size of the segment; out = its centre's foot point on the segment. null = none.
 */
export function skyPlaneOnSegment(ctx: GameContext, s: THREE.Vector3, d: THREE.Vector3, len: number, r: number, out: THREE.Vector3): SkyPlane | null {
  const list = skyPlanes(ctx);
  let best: SkyPlane | null = null;
  let bestT = Infinity;
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (p.gone || p.down) continue;
    const c = p.pos;
    const t = (c.x - s.x) * d.x + (c.y - s.y) * d.y + (c.z - s.z) * d.z;
    if (t < 0 || t > len || t >= bestT) continue;
    const fx = s.x + d.x * t - c.x, fy = s.y + d.y * t - c.y, fz = s.z + d.z * t - c.z;
    const reach = r + planeRadius(p.visual) * 0.55;
    if (fx * fx + fy * fy + fz * fz > reach * reach) continue;
    best = p;
    bestT = t;
  }
  if (best) out.copy(s).addScaledVector(d, bestT);
  return best;
}

/** The part of a plane whose (attached) object is nearest to a LOCAL point. */
export function nearestPart(vis: PlaneVisual, p: THREE.Vector3): string {
  let best = 'fuselageCenter';
  let bd = Infinity;
  for (const info of vis.parts) {
    const o = info.object;
    if (!o.parent) continue;
    o.updateWorldMatrix(true, false);
    _w.setFromMatrixPosition(o.matrixWorld);
    const d = _w.distanceToSquared(p);
    if (d < bd) {
      bd = d;
      best = info.name;
    }
  }
  return best;
}

/**
 * The MissileSystem.hitPlane recipe at a LOCAL point: every unbroken joint of `part` and within `radius` m of the hit
 * breaks (`middle`: the fuselage's middle split too: a full-charge beam through it), an engine catches fire, the part
 * is charred and trails fire + smoke, a sky plane is marked hit (it falls). Returns the joints broken.
 */
export function breakAt(ctx: GameContext, ref: PlaneRef, point: THREE.Vector3, part: string, radius: number, energy: number, o?: { middle?: boolean; trail?: boolean }): number {
  const { tracked, sky } = ref;
  if (sky?.gone) return 0;
  const vis = tracked.visual;
  const info = vis.partByName[part];
  if (tracked.body) {
    vis.root.updateMatrixWorld(true);
    _l.copy(point).applyMatrix4(_m.copy(vis.root.matrixWorld).invert());
  } else if (info) _l.copy(info.com);
  else _l.set(0, 0, 0);
  const ids: string[] = [];
  for (const j of vis.joints) {
    if (tracked.brokenJoints.has(j.id)) continue;
    if (j.a === part || j.b === part || j.position.distanceTo(_l) < radius) ids.push(j.id);
  }
  if (o?.middle) for (const id of vis.breakModes.middle) if (!tracked.brokenJoints.has(id) && !ids.includes(id)) ids.push(id);
  if (sky) markSkyHit(ctx, sky);
  try {
    if (ids.length) ctx.breakup.breakJoints(tracked, ids, { center: point, energy, kind: 'impact' });
  } catch {
    /* already in pieces */
  }
  try {
    if (info?.kind === 'engine') {
      const n = parseInt(part.slice(6), 10);
      if (n > 0) vis.setEngineDamaged(n, true);
    }
    vis.setCharred(part, 0.9);
    if (info && o?.trail !== false && ctx.fx.attachTrail) {
      const off = new THREE.Vector3().copy(_l).sub(info.com).clampLength(0, 3);
      ctx.fx.attachTrail(info.object, off, { fire: 1, smoke: 1, size: THREE.MathUtils.clamp(vis.dims.span * 0.03, 0.6, 2.2) });
    }
  } catch (err) {
    reportError('[hero] plane hit fx failed', err);
  }
  return ids.length;
}

/** World centre of a plane part (LOCAL) → out (the plane root when the part is unknown). */
export function partCentre(vis: PlaneVisual, part: string, out: THREE.Vector3): THREE.Vector3 {
  const info = vis.partByName[part];
  const o = info?.object.parent ? info.object : vis.root;
  o.updateWorldMatrix(true, false);
  return out.setFromMatrixPosition(o.matrixWorld);
}

void _c;
