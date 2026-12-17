import * as THREE from 'three';
import type { GameContext } from '../contracts';
import type { Handoff, Playable } from '../registry';

/**
 * Z00 · Thin core adapter: the player car as a Playable (Become, teleport, spawn positions). It wraps the existing
 * vehicle API (spawn / reset / chassis velocity); the car's own driving stays in src/vehicle. Owner: T1.
 */
export function carPlayable(ctx: GameContext): Playable {
  const focus = new THREE.Vector3();
  const groundAt = (x: number, z: number) => {
    try {
      return ctx.world.groundHeightAt(x, z);
    } catch {
      return 0;
    }
  };
  const put = (h: Handoff) => {
    const v = ctx.vehicle;
    const pose = { position: { x: h.position.x, y: h.grounded ? groundAt(h.position.x, h.position.z) : h.position.y, z: h.position.z }, yaw: h.yaw };
    if (!v.active) v.spawn(ctx.save.data.garage.current, pose);
    else v.reset(pose);
    const b = v.chassis;
    if (b && h.velocity.lengthSq() > 0.01) b.setLinvel({ x: h.velocity.x, y: h.velocity.y, z: h.velocity.z }, true);
  };
  return {
    id: 'car',
    mode: 'car',
    enter(h) {
      if (ctx.vehicle.playable) ctx.vehicle.despawn(); // T6 hook (V01): from a generated fleet car back to your own car
      put(h);
      try {
        ctx.cameraRig.setMode('chase');
        ctx.cameraRig.snap();
      } catch {
        /* camera not ready */
      }
    },
    exit() {
      // the car stays where it is, parked (input holds its handbrake in every other mode)
      return this.handoff(blankHandoff());
    },
    place(h) {
      put(h);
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
      out.agl = Math.max(0, s.position.y - groundAt(s.position.x, s.position.z));
      out.grounded = !s.airborne;
      return out;
    },
    get focus() {
      return ctx.vehicle.active && ctx.vehicle.object ? focus.copy(ctx.vehicle.state.position) : null;
    },
    get crashed() {
      return ctx.vehicle.state.exploded;
    },
    // T6 hook (ASK-T2 · T2-N05): the rewind restores the car's damage / panels / tyres / turbo / gear exactly
    get rewindable() {
      return ctx.vehicle.rewindable;
    },
  };
}

export function blankHandoff(): Handoff {
  return { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
}
