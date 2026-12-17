import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import { FLEET } from './config';

/**
 * V01 Slice C · Become a generated vehicle: the player car (src/vehicle/PlayerVehicle) respawns as the def
 * (`spawnDef`) at the hand-off pose and keeps its speed. Mode 'car': the normal car HUD, camera, controls, R reset,
 * X explode. `become car` gives the garage car back (ControlManager / carPlayable hooks read vehicle.playable).
 */

const opts = { scale: 0, color: '', finish: '' };

/** One-shot overrides for the next become (fleet drive taxi scale 3 color #ff7a6b finish chrome). */
export function setNextBecome(scale: number, color: string, finish = ''): void {
  opts.scale = scale;
  opts.color = color;
  opts.finish = finish;
}

/** `id` (V07): a playable id other than `fleet.<defId>` (absurd.sled drives the hidden def 'cometsled'). */
export function fleetPlayable(ctx: GameContext, defId: string, id = `fleet.${defId}`): Playable {
  const focus = new THREE.Vector3();
  const groundAt = (x: number, z: number) => {
    try {
      const g = ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  };
  const self: Playable = {
    id,
    mode: 'car',
    enter(h: Handoff) {
      const v = ctx.vehicle;
      const scale = opts.scale > 0 ? opts.scale : FLEET.spawnScale;
      const color = opts.color || undefined;
      const finish = opts.finish || undefined;
      opts.scale = 0;
      opts.color = '';
      opts.finish = '';
      const pose = { position: { x: h.position.x, y: h.grounded ? groundAt(h.position.x, h.position.z) : h.position.y, z: h.position.z }, yaw: h.yaw };
      const ok = v.spawnDef?.(defId, pose, { scale, color, finish }, self);
      if (!ok) throw new Error(`no vehicle def "${defId}"`);
      const b = v.chassis;
      if (b && h.velocity.lengthSq() > 0.01) b.setLinvel({ x: h.velocity.x, y: h.velocity.y, z: h.velocity.z }, true);
      try {
        ctx.cameraRig.setMode('chase');
        ctx.cameraRig.snap();
      } catch {
        /* camera not ready */
      }
    },
    exit() {
      // the generated car stays parked where it is (input holds its handbrake in every other mode)
      return self.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    },
    place(h: Handoff) {
      const v = ctx.vehicle;
      const pose = { position: { x: h.position.x, y: h.grounded ? groundAt(h.position.x, h.position.z) : h.position.y, z: h.position.z }, yaw: h.yaw };
      if (!v.active || (v as { defId?: string | null }).defId !== defId) v.spawnDef?.(defId, pose, {}, self);
      else v.reset(pose);
      const b = v.chassis;
      if (b && h.velocity.lengthSq() > 0.01) b.setLinvel({ x: h.velocity.x, y: h.velocity.y, z: h.velocity.z }, true);
      try {
        ctx.cameraRig.snap();
      } catch {
        /* camera */
      }
    },
    handoff(out: Handoff) {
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
    /** T2-N05 rewind: the driven car's damage / panels / tyres / turbo / gear (PlayerVehicle). */
    get rewindable() {
      return ctx.vehicle.rewindable;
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
