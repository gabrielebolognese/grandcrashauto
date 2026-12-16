import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import type { Pose } from '../../world/types';
import { BEHEMOTH_SCALE, DEF_ID } from './defs';

const _at = new THREE.Vector3();

/**
 * V04 · Become the mining truck / the 20 m monster truck: the player car respawns as the V01 def (PlayerVehicle
 * spawnDef, the N-wheel car path: car HUD, chase camera, R, X) at its true size, keeping the speed. The heavy feature
 * adds the wheel crush and the behemoth's landing quake while you drive them. `machine miner|behemoth` puts it on the
 * nearest road (snap()).
 */
export function bigTruckPlayable(ctx: GameContext, kind: 'miner' | 'behemoth', snap: () => boolean, clearSpot: (at: THREE.Vector3, r: number) => void): Playable {
  const focus = new THREE.Vector3();
  const defId = DEF_ID[kind];
  const scale = kind === 'behemoth' ? BEHEMOTH_SCALE : 1;
  const groundAt = (x: number, z: number) => {
    try {
      const g = ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  };
  const poseOf = (h: Handoff): Pose => {
    if (snap()) {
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
    id: `heavy.${kind}`,
    mode: 'car',
    enter(h: Handoff) {
      const v = ctx.vehicle;
      const def = ctx.fleet?.def(defId);
      const pal = def?.body.palette ?? ['#f2b705'];
      const pose = poseOf(h);
      // the machine you just climbed out of would be inside this one
      clearSpot(_at.set(pose.position.x, pose.position.y, pose.position.z), kind === 'behemoth' ? 14 : 10);
      const ok = v.spawnDef?.(defId, pose, { scale, color: pal[Math.floor(Math.random() * pal.length)] }, self);
      if (!ok) throw new Error(`no ${defId} def`);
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
      // parked where it is (the input holds its handbrake in every other mode)
      return self.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    },
    place(h: Handoff) {
      const v = ctx.vehicle;
      if (!v.active || v.defId !== defId) {
        self.enter(h);
        return;
      }
      v.reset(poseOf(h));
      const b = v.chassis;
      if (b && h.velocity.lengthSq() > 0.01) b.setLinvel({ x: h.velocity.x, y: h.velocity.y, z: h.velocity.z }, true);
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
