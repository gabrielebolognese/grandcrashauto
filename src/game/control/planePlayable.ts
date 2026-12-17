import * as THREE from 'three';
import type { PlaneTypeId } from '../../plane/types';
import type { GameContext } from '../contracts';
import type { Handoff, Playable } from '../registry';
import { blankHandoff } from './carPlayable';

/** Cruise speeds (m/s) the adapter uses when you become a plane from a standstill. */
export const PLANE_CRUISE: Record<PlaneTypeId, number> = { prop: 55, bizjet: 120, airliner: 110, jumbo: 110, viper: 250, hammerhead: 236, wraith: 305, bomber: 200, cargo: 150, seaplane: 60, flyingboat: 140, glider: 31, gyre: 133 }; // T7 hook (P01/P06/P07/N06): jets + bomber + more aircraft
/** Minimum height above the ground when you become a plane (it never appears in the trees). */
export const PLANE_MIN_AGL = 120;

/**
 * Z00 · Thin core adapter: the flyable planes as Playables (one per type). Wraps planes.spawnAir / switchType /
 * backToCar; the flight model stays in src/plane. Owner: T1.
 */
export function planePlayable(ctx: GameContext, type: PlaneTypeId): Playable {
  const focus = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const start = (h: Handoff) => {
    const P = ctx.planes;
    const speed = Math.max(h.velocity.length(), PLANE_CRUISE[type]);
    dir.set(Math.sin(h.yaw), 0, Math.cos(h.yaw));
    if (P.active && !P.crashed && P.currentType === type) return; // already flying it
    if (P.active && !P.crashed && P.switchType && h.agl >= PLANE_MIN_AGL * 0.5) {
      P.switchType(type);
      return;
    }
    P.spawnAir?.(type, h.position.x, h.position.z, Math.max(h.agl, PLANE_MIN_AGL), dir.x, dir.z, speed, { leaveBehind: true }); // T7 hook (G03 ask): a low plane → plane swap leaves the old one flying (no-op from the car)
  };
  return {
    id: `plane.${type}`,
    mode: 'plane',
    enter(h) {
      start(h);
    },
    exit() {
      const h = this.handoff(blankHandoff());
      ctx.planes.backToCar({ leaveBehind: true }); // T7 hook (G03 ask): Become away in the air = the real airframe flies on (ghost)
      return h;
    },
    place(h) {
      const P = ctx.planes;
      dir.set(Math.sin(h.yaw), 0, Math.cos(h.yaw));
      P.spawnAir?.(P.currentType ?? type, h.position.x, h.position.z, Math.max(h.agl, 20), dir.x, dir.z, Math.max(h.velocity.length(), PLANE_CRUISE[type]));
    },
    handoff(out) {
      const s = ctx.planes.state;
      const t = ctx.planes.cameraTarget?.object;
      if (t) t.getWorldPosition(out.position);
      else out.position.copy(s.position);
      out.velocity.copy(s.velocity);
      const f = s.forward;
      out.yaw = f.lengthSq() > 1e-6 ? Math.atan2(f.x, f.z) : Math.PI - (s.heading * Math.PI) / 180;
      out.pitch = (s.pitch * Math.PI) / 180;
      out.agl = Math.max(0, s.altitudeAgl);
      out.grounded = s.onGround;
      return out;
    },
    get focus() {
      const t = ctx.planes.cameraTarget?.object;
      return t ? t.getWorldPosition(focus) : null;
    },
    get crashed() {
      return ctx.planes.crashed;
    },
    // T7 hook (ASK-T2 · T2-N05): the plane's own rewind state (pose, controls, engines, rebuilt whole after a breakup)
    get rewindable() {
      return ctx.planes.rewindable;
    },
  };
}

/** The plane types the adapter offers (Become menu), with names. */
export const PLANE_TYPES: { type: PlaneTypeId; name: string; icon: string }[] = [
  { type: 'prop', name: 'Prop plane', icon: '🛩' },
  { type: 'bizjet', name: 'Private jet', icon: '🛩' },
  { type: 'airliner', name: 'Airliner', icon: '✈' },
  { type: 'jumbo', name: 'Jumbo', icon: '✈' },
];
