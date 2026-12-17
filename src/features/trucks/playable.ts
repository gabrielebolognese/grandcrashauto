import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import { FLEET } from '../fleet/config';
import type { Pose } from '../../world/types';
import { DUMP_ID, MIXER_ID, SEMI_ID, type RigKind } from './defs';
import type { TruckSystem } from './TruckSystem';

/**
 * V03 · Become a rig (trucks.tanker …): the player car respawns as the Ferro Hauler semi (PlayerVehicle.spawnDef, the
 * N-wheel path) with the trailer coupled behind, keeping the speed. Mode 'car' (car HUD, camera, R, X). The `truck
 * <kind>` command sets `snapToRoad` first: the rig appears on the nearest road, along it.
 */
export function rigPlayable(ctx: GameContext, kind: RigKind, sys: () => TruckSystem | null): Playable {
  const focus = new THREE.Vector3();
  // rigid trucks drive their own def (no trailer); everything else is the semi + a trailer
  const defId = kind === 'mixer' ? MIXER_ID : kind === 'dump' ? DUMP_ID : SEMI_ID;
  const rigid = defId !== SEMI_ID;
  const groundAt = (x: number, z: number) => {
    try {
      const g = ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  };
  const poseOf = (h: Handoff): Pose => {
    const s = sys();
    if (s?.snapToRoad) {
      s.snapToRoad = false;
      try {
        const p = ctx.world.findRespawn(h.position, h.yaw);
        return { position: { x: p.position.x, y: p.position.y, z: p.position.z }, yaw: p.yaw };
      } catch {
        /* no road: here */
      }
    }
    return { position: { x: h.position.x, y: h.grounded ? groundAt(h.position.x, h.position.z) : h.position.y, z: h.position.z }, yaw: h.yaw };
  };
  const self: Playable = {
    id: `trucks.${kind}`,
    mode: 'car',
    /** T2-N05 rewind: the tractor's damage / panels / tyres / turbo / gear (PlayerVehicle; the trailer is a body of the ring). */
    get rewindable() {
      return ctx.vehicle.rewindable;
    },
    enter(h: Handoff) {
      const v = ctx.vehicle;
      const s = sys();
      s?.dropPlayer();
      const ok = v.spawnDef?.(defId, poseOf(h), { scale: FLEET.spawnScale }, self);
      if (!ok) throw new Error(`no ${defId} def`);
      const b = v.chassis;
      if (b && h.velocity.lengthSq() > 0.01) b.setLinvel({ x: h.velocity.x, y: h.velocity.y, z: h.velocity.z }, true);
      if (!rigid) s?.attachNew(kind);
      try {
        ctx.cameraRig.setMode('chase');
        ctx.cameraRig.snap();
      } catch {
        /* camera not ready */
      }
    },
    exit() {
      // the rig stays parked where it is (the trailer stays coupled to the parked tractor)
      return self.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    },
    place(h: Handoff) {
      const v = ctx.vehicle;
      const s = sys();
      if (!v.active || v.defId !== defId) {
        self.enter(h);
        return;
      }
      v.reset(poseOf(h));
      const b = v.chassis;
      if (b && h.velocity.lengthSq() > 0.01) b.setLinvel({ x: h.velocity.x, y: h.velocity.y, z: h.velocity.z }, true);
      // the trailer follows (hitched again straight behind; a wreck stays, a new trailer comes)
      if (rigid) s?.rigid?.reload();
      else if (s?.player) s.resetRig();
      else s?.attachNew(kind);
      try {
        ctx.cameraRig.snap();
      } catch {
        /* camera */
      }
    },
    handoff(out: Handoff) {
      const st = ctx.vehicle.state;
      out.position.copy(st.position);
      out.velocity.copy(st.velocity);
      const f = st.forward;
      out.yaw = Math.atan2(f.x, f.z);
      out.pitch = Math.asin(Math.max(-1, Math.min(1, f.y)));
      out.agl = Math.max(0, st.position.y - groundAt(st.position.x, st.position.z));
      out.grounded = !st.airborne;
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
