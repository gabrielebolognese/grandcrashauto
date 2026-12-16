import * as THREE from 'three';

/**
 * Missile guidance law (pure, allocation-free), shared by the air-defence missiles (MissileSystem) and every homing
 * projectile of the weapon system (X01), so all homing weapons behave alike:
 *  - lead pursuit: aim where the target will be after the time-to-go (dist / speed) × `lead`;
 *  - a turn-rate limit that tightens as the missile closes in (turnRate far, + closeTurn inside closeRange);
 *  - a terminal basket: inside `terminal` metres it flies straight at the (led) aim point and never misses.
 */
export interface GuidanceCfg {
  /** m: inside this the missile points straight at the aim point. */
  terminal: number;
  /** rad/s turn rate far from the target. */
  turnRate: number;
  /** Extra rad/s at point-blank range (fades in inside closeRange). Default 6. */
  closeTurn?: number;
  /** m over which closeTurn fades in. Default 900. */
  closeRange?: number;
  /** Share of the time-to-go used for the lead. Default 0.9. */
  lead?: number;
  /** m/s floor of the speed used for the time-to-go. Default 60. */
  minSpeed?: number;
}

const _lead = new THREE.Vector3();

/**
 * Turn `dir` (unit, mutated and returned) toward the target. `aim` = the aim point (LOCAL), `aimVel` = its velocity
 * (null for a fixed point), `dist` = |aim − pos| (the caller usually has it already).
 */
export function steer(
  dir: THREE.Vector3, pos: THREE.Vector3, speed: number, aim: THREE.Vector3, aimVel: THREE.Vector3 | null,
  dist: number, dt: number, cfg: GuidanceCfg,
): THREE.Vector3 {
  const tgo = dist / Math.max(cfg.minSpeed ?? 60, speed);
  const want = _lead.copy(aim);
  if (aimVel) want.addScaledVector(aimVel, tgo * (cfg.lead ?? 0.9));
  want.sub(pos);
  const wl = want.length();
  if (wl < 1e-6) return dir;
  want.multiplyScalar(1 / wl);
  if (dist < cfg.terminal) return dir.copy(want);
  const range = cfg.closeRange ?? 900;
  const close = Math.min(1, Math.max(0, 1 - dist / range));
  const maxTurn = (cfg.turnRate + (cfg.closeTurn ?? 6) * close) * dt;
  const ang = dir.angleTo(want);
  if (ang <= maxTurn) dir.copy(want);
  else dir.lerp(want, maxTurn / ang).normalize();
  return dir;
}
