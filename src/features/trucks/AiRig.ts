import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { SEMI } from './geo';
import type { Runaway } from './Runaway';
import type { TowLink, TrailerRig } from './TrailerRig';
import { len2 } from '../../core/math';

/**
 * V03-b · An AI rig: a fleet "semi" on the fleet cruise AI (holds a speed, steers to a heading) towing a real trailer
 * rig. Lane keeping = pure pursuit: every 0.4 s the road pose ~25 m ahead (world.findRespawn: the right lane, along the
 * travel direction) becomes the aim point. Far from the player (> 450 m) the tractor freezes (a FIXED body) and the
 * trailer rig freezes with it (the joint is remade when it wakes). It jackknifes, spills and burns like the player's.
 */

const _p = new THREE.Vector3();
const _f = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };

export class AiRig {
  readonly link: TowLink;
  trailer: TrailerRig | null = null;
  private steerT = Math.random() * 0.4;
  private braking = 0;
  /** Seconds the tractor has been dead / stuck (the rig is let go after a while). */
  deadT = 0;
  /** T6-N05 ice road convoys: hold the spawn heading (no road under the ice to pursue). */
  holdHeading = false;
  /** FR-0023: brakes gone, throttle stuck: it drives instead of the lane pursuit (null = an ordinary AI rig). */
  runaway: Runaway | null = null;

  constructor(
    private ctx: GameContext,
    readonly tractor: FleetVehicle,
    public speed: number,
  ) {
    const s = tractor.scale;
    this.link = {
      body: () => (tractor.alive ? tractor.body : null),
      hitch: new THREE.Vector3(0, SEMI.hitch.y * s, SEMI.hitch.z * s),
      pedal: () => this.braking,
      handbrake: () => tractor.dead || tractor.ai === 'parked',
      dead: () => tractor.dead,
      setLoad: (kg, z) => tractor.setLoad(kg, z),
    };
  }

  get alive(): boolean {
    return this.tractor.alive && !!this.tractor.body;
  }

  /** Per frame: lane pursuit, brake pedal for the trailer, freeze when far. */
  update(dt: number, focus: THREE.Vector3): void {
    const tr = this.tractor;
    if (!this.alive) return;
    this.runaway?.update(dt, focus);
    if (tr.dead) {
      this.deadT += dt;
      return;
    }
    if (this.runaway?.live) return;
    const d2 = tr.position.distanceToSquared(focus);
    if (d2 > 450 * 450) {
      if (!tr.frozen) tr.freeze();
      return;
    }
    if (tr.frozen && d2 < 380 * 380) {
      tr.awaitGround = false;
      tr.unfreeze();
      tr.setAi('cruise', this.speed);
    }
    if (tr.frozen || tr.ai !== 'cruise') return;
    const lv = tr.body!.linvel(_rv);
    const v = len2(lv.x, lv.z);
    this.braking = v > this.speed + 2 ? Math.min(1, (v - this.speed) / 6) : 0;
    this.steerT -= dt;
    if (this.steerT > 0 || this.holdHeading) return;
    this.steerT = 0.4;
    // pure pursuit: the lane ~25 m ahead
    _f.set(0, 0, 1).applyQuaternion(tr.quaternion);
    const yaw = Math.atan2(_f.x, _f.z);
    const look = 18 + v * 0.8;
    _p.copy(tr.position).addScaledVector(_f, look);
    try {
      const pose = this.ctx.world.findRespawn(_p, yaw);
      const dx = pose.position.x - tr.position.x;
      const dz = pose.position.z - tr.position.z;
      if (dx * dx + dz * dz > 4) {
        let want = Math.atan2(dx, dz);
        // never U-turn onto the other carriageway: stay within 70° of the road's own direction
        let rel = want - pose.yaw;
        rel = Math.atan2(Math.sin(rel), Math.cos(rel));
        if (Math.abs(rel) > 1.2) want = pose.yaw;
        tr.heading = want;
      }
    } catch {
      /* no road here: hold the heading */
    }
  }
}
