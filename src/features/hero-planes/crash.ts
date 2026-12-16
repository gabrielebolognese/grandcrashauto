import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { CrashOutcome, ImpactSurface } from '../../plane/types';

/**
 * H05 · the analytic crash of a sky plane the hero threw / dragged / snapped (where no colliders are streamed, or to
 * make a far throw connect): D01 first (its plane-event bridges skip what was just applied), the `planeImpact` event
 * (D02 buildings, towers, NPCs react), then the total breakup (fireball, burning pieces carrying the momentum) unless
 * the crash already tore everything apart; a splash on water. Rare (events): small allocations are fine.
 */
export function planeAftermath(
  ctx: GameContext, p: SkyPlane, pos: THREE.Vector3, vel: THREE.Vector3, surface: ImpactSurface, outcome: CrashOutcome, source: string, radiusK = 0.8,
): void {
  const speed = vel.length();
  const massT = Math.max(1, p.visual.mass / 1000);
  const span = Math.max(8, p.visual.dims.span);
  if (!p.hit) {
    try {
      ctx.skyTraffic?.markHit(p);
    } catch {
      /* sky gone */
    }
  }
  if (surface !== 'other') {
    try {
      ctx.damage?.apply({
        position: pos, radius: Math.max(12, span * radiusK), impulse: speed * Math.sqrt(Math.min(600, massT)),
        kind: 'impact', source, velocity: vel, dir: speed > 1 ? new THREE.Vector3().copy(vel).multiplyScalar(1 / speed) : undefined, falloff: 'smooth',
      });
    } catch (err) {
      reportError('[heroPlanes] damage.apply failed', err);
    }
    ctx.events.emit('planeImpact', { position: pos, velocity: vel, outcome, surface, energy: 0.5 * p.visual.mass * speed * speed, normalSpeed: speed, tracked: p.tracked });
  }
  const tr = p.tracked;
  if (tr && tr.brokenJoints.size < p.visual.joints.length) {
    try {
      ctx.breakup.explodeTotal(tr);
    } catch {
      /* already in pieces */
    }
  }
  if (surface === 'water') ctx.fx.splash?.({ position: pos, velocity: vel, size: Math.max(20, span) });
}

/** Ground or water surface (whichever is higher) at a LOCAL point, and whether it is water. */
export function floorOf(ctx: GameContext, x: number, z: number): { y: number; water: boolean } {
  let g = 0;
  try {
    const h = ctx.world.groundHeightAt(x, z);
    if (Number.isFinite(h)) g = h;
  } catch {
    /* no ground */
  }
  let w = NaN;
  try {
    const v = ctx.terrain?.waterAt?.(x, z);
    if (v !== null && v !== undefined && Number.isFinite(v)) w = v;
  } catch {
    /* no water */
  }
  FLOOR.water = w === w && w > g;
  FLOOR.y = FLOOR.water ? w : g;
  return FLOOR;
}
const FLOOR = { y: 0, water: false };
