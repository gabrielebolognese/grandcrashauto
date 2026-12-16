import * as THREE from 'three';
import { RAPIER } from '../../../core/Physics';
import type { GameContext } from '../../../game/contracts';
import { specialPoint } from '../gen/build';
import type { FleetVehicle } from '../FleetVehicle';
import { GenVisual } from '../GenVisual';
import type { SpecialHook, VehicleDef } from '../types';
import { len3 } from '../../../core/math';

/**
 * V02 · Tow truck: G (`fleet.special2`) hooks the nearest fleet car within 6 m behind the boom with a real Rapier rope
 * joint (`JointData.rope`, ~4.5 m) and lets it roll free; G again unhooks. The rope snaps above 60 m/s of relative
 * speed, when the towed car blows up, or past 15 m (teleports). Tow a burning wreck through traffic: its fire spreads
 * to what it hits (FleetSystem contact → D01 'fire'). A dark cable mesh hangs between hook and bumper (1 draw call).
 */

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _lv = { x: 0, y: 0, z: 0 };
const _tv = { x: 0, y: 0, z: 0 };
const _tr = { x: 0, y: 0, z: 0 };
const UP = new THREE.Vector3(0, 1, 0);

export interface TowHost {
  readonly vehicles: readonly FleetVehicle[];
}

export class TowHook {
  joint: RAPIER.ImpulseJoint | null = null;
  target: FleetVehicle | null = null;
  private targetEnd = 1;
  private wasDead = false;
  private hookLocal = new THREE.Vector3();
  private cable: THREE.Mesh | null = null;
  private def: VehicleDef | null = null;
  towed = 0;

  constructor(private readonly ctx: GameContext, private readonly host: TowHost) {}

  hook(def: VehicleDef): SpecialHook {
    this.def = def;
    specialPoint(def, 'hook', this.hookLocal);
    return {
      label: ['Special', 'Hook'],
      icon: ['✦', '🪝'],
      onSpecial2: () => {
        const r = this.toggle();
        this.ctx.events.emit('toast', { text: r, ms: 1600 });
      },
      fixedUpdate: () => this.check(),
      update: () => this.drawCable(),
      dispose: () => {
        this.detach('');
        this.def = null;
        if (this.cable) {
          this.cable.removeFromParent();
          this.cable.geometry.dispose();
          (this.cable.material as THREE.Material).dispose();
          this.cable = null;
        }
      },
    };
  }

  private scale(): number {
    const vis = this.ctx.vehicle.visual;
    return vis instanceof GenVisual ? vis.scale : 1;
  }

  /** Hook world position (LOCAL scene coords) from the chassis body (physics) or the visual root (render). */
  private hookWorld(out: THREE.Vector3, visual: boolean): THREE.Vector3 | null {
    const v = this.ctx.vehicle;
    out.copy(this.hookLocal).multiplyScalar(this.scale());
    if (visual) {
      const o = v.object;
      if (!o) return null;
      o.updateMatrixWorld();
      return out.applyMatrix4(o.matrixWorld);
    }
    const ch = v.chassis;
    if (!ch) return null;
    const t = ch.translation();
    const r = ch.rotation();
    return out.applyQuaternion(_q.set(r.x, r.y, r.z, r.w)).add(_c.set(t.x, t.y, t.z));
  }

  /** A towed car's bumper end (body frame): ±half length, 60 % of the collider height. */
  private endLocal(v: FleetVehicle, end: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, v.colY * 0.6, end * (v.half.z - 0.05));
  }

  toggle(): string {
    if (this.joint) {
      this.detach('unhooked');
      return 'Unhooked';
    }
    return this.attach();
  }

  attach(): string {
    const v = this.ctx.vehicle;
    const ch = v.chassis;
    if (!ch || !this.def || v.state.exploded) return 'error: drive the tow truck (become fleet.tow)';
    if (!this.hookWorld(_a, false)) return 'error: no tow truck';
    const fwd = v.state.forward;
    let best: FleetVehicle | null = null;
    let bestEnd = 1;
    let bd = 6;
    for (const f of this.host.vehicles) {
      if (!f.alive || !f.body) continue;
      // behind the truck
      _b.subVectors(f.position, v.state.position);
      if (_b.dot(fwd) > 0) continue;
      for (const end of [1, -1]) {
        this.endLocal(f, end, _b).applyQuaternion(f.quaternion).add(f.position);
        const d = _b.distanceTo(_a);
        if (d < bd) {
          bd = d;
          best = f;
          bestEnd = end;
        }
      }
    }
    if (!best || !best.body) return 'Nothing to hook: back up to a car (within 6 m behind the boom)';
    const s = this.scale();
    const a1 = _a.copy(this.hookLocal).multiplyScalar(s);
    const a2 = this.endLocal(best, bestEnd, _b);
    const len = THREE.MathUtils.clamp(bd + 0.3, 3, 6) * Math.max(1, s * 0.8);
    best.setAi('none');
    best.body.wakeUp();
    const data = RAPIER.JointData.rope(len, { x: a1.x, y: a1.y, z: a1.z }, { x: a2.x, y: a2.y, z: a2.z });
    this.joint = this.ctx.physics.world.createImpulseJoint(data, ch, best.body, true);
    this.target = best;
    this.targetEnd = bestEnd;
    this.wasDead = best.dead;
    this.towed++;
    this.ctx.events.emit('fleet.tow', { on: true, position: best.position });
    this.ctx.events.emit('vibrate', { pattern: [20, 40, 30] });
    return `Hooked: ${best.def.name}${best.dead ? ' (burning wreck)' : ''}`;
  }

  detach(why: string): void {
    const j = this.joint;
    const t = this.target;
    this.joint = null;
    this.target = null;
    if (j) {
      // a despawned body took its joints with it: only remove a joint that still exists
      const w = this.ctx.physics.world;
      if (j.isValid() && w.getImpulseJoint(j.handle)) w.removeImpulseJoint(j, true);
      if (t) this.ctx.events.emit('fleet.tow', { on: false, position: t.position });
      if (why === 'snapped') {
        this.ctx.events.emit('toast', { text: 'The tow rope snapped!', ms: 1500 });
        if (t) this.ctx.fx.sparks(t.position, _c.set(0, 1, 0), 1.2);
      }
    }
    if (this.cable) this.cable.visible = false;
  }

  /** Physics step: rope breaking rules. */
  private check(): void {
    const t = this.target;
    if (!this.joint) return;
    const v = this.ctx.vehicle;
    const ch = v.chassis;
    if (!t || !t.alive || !t.body || !ch || v.state.exploded) {
      this.detach('');
      return;
    }
    if (t.dead && !this.wasDead) {
      // it blew up on the rope
      this.detach('snapped');
      return;
    }
    const lv = ch.linvel(_lv);
    const tv = t.body.linvel(_tv);
    const rel = len3(lv.x - tv.x, lv.y - tv.y, lv.z - tv.z);
    const tr = ch.translation(_tr);
    const far = len3(tr.x - t.position.x, tr.y - t.position.y, tr.z - t.position.z) > 15 + v.state.velocity.length() * 0.1;
    if (rel > 60 || far) this.detach(rel > 60 ? 'snapped' : '');
  }

  /** Render: the cable from the hook to the towed bumper. */
  private drawCable(): void {
    const t = this.target;
    if (!this.joint || !t) return;
    if (!this.cable) {
      const g = new THREE.CylinderGeometry(1, 1, 1, 5, 1);
      const m = new THREE.MeshStandardMaterial({ color: 0x1c1e22, roughness: 0.6, metalness: 0.4 });
      this.cable = new THREE.Mesh(g, m);
      this.cable.name = 'fleet.towCable';
      this.cable.frustumCulled = false;
      this.cable.userData.noOriginShift = true;
      this.cable.userData.perfOwner = 'fleet';
      this.ctx.engine.scene.add(this.cable);
    }
    if (!this.hookWorld(_a, true)) return;
    this.endLocal(t, this.targetEnd, _b).applyQuaternion(t.quaternion).add(t.position);
    const c = this.cable;
    _c.subVectors(_b, _a);
    const len = _c.length();
    if (len < 1e-3) return;
    c.visible = true;
    c.position.addVectors(_a, _b).multiplyScalar(0.5);
    c.quaternion.setFromUnitVectors(UP, _c.multiplyScalar(1 / len));
    const r = 0.028 * Math.max(1, this.scale());
    c.scale.set(r, len, r);
  }
}
