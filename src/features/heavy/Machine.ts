import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { F_PART, type DefBatch } from '../fleet/render/FleetRenderer';
import { HEAVY } from './config';
import { MOVING } from './defs';
import { emitDustRing, emitMuzzle } from './fxkit';
import { TANK } from './geo';
import type { Shells } from './Shells';
import { TrackedRig, type DriveInput } from './TrackedRig';
import { Turret } from './Turret';
import type { MachineKind } from './types';
import { Arm } from './Arm';
import { Blade } from './Blade';
import { PART } from '../fleet/types';

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _imp = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };

interface PartSlot {
  part: number;
  slot: number;
}

/**
 * V04 · The machine you drive: its V01 fleet vehicle (pinned, AI off: physics, suspension, D01 damage, dents, death,
 * restore all come from the fleet), the TrackedRig servo on its body, and its moving parts drawn as show-only slots of
 * the same def (hidden on the hull slot): the tank's turret + gun (Turret), later the blade, the arm, the plough.
 * Leaving it (Become, F) parks it: the fleet vehicle stays where it is as a normal parked machine.
 */
export interface ToolInput {
  fire: boolean;
  alt: boolean;
  aim: THREE.Vector3 | null;
}

export class Machine {
  readonly rig: TrackedRig;
  readonly turret: Turret | null;
  readonly blade: Blade | null;
  readonly arm: Arm | null;
  readonly batch: DefBatch;
  private parts: PartSlot[] = [];
  private lastFire = -1e9;
  /** A proxy at the turret ring (X01 host object: weapon mounts are local to it). */
  readonly hostObj = new THREE.Object3D();
  readonly hullM = new THREE.Matrix4();
  attached = false;

  constructor(
    private ctx: GameContext,
    readonly kind: MachineKind,
    readonly fv: FleetVehicle,
  ) {
    this.rig = new TrackedRig(kind, fv);
    this.batch = fv.batch;
    this.turret = kind === 'tank' ? new Turret(TANK.ring, TANK.trunnion, TANK.muzzleZ, fv.scale) : null;
    this.blade = kind === 'dozer' ? new Blade(ctx, fv, this.rig) : null;
    this.arm = kind === 'excavator' ? new Arm(ctx, fv) : null;
  }

  get alive(): boolean {
    return this.fv.alive && !this.fv.dead;
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    const fv = this.fv;
    fv.pinned = true;
    fv.setAi('none');
    this.rig.attach();
    this.arm?.attach();
    // moving parts: hidden on the hull slot, each drawn as a show-only slot of the same def
    const bt = this.batch;
    let hide = 0;
    const c = new THREE.Color().setRGB(bt.col[fv.slot * 3], bt.col[fv.slot * 3 + 1], bt.col[fv.slot * 3 + 2]);
    _m.fromArray(bt.mat, fv.slot * 16);
    for (const part of MOVING[this.kind]) {
      hide |= 1 << part;
      const slot = bt.add(_m, c, 0.15);
      bt.setHide(slot, -(1 << part));
      bt.flags[slot] |= F_PART;
      this.parts.push({ part, slot });
    }
    fv.hideMask |= hide;
    bt.setHide(fv.slot, fv.hideMask);
    // graphite road wheels
    bt.rim[fv.slot * 3] = 0.16;
    bt.rim[fv.slot * 3 + 1] = 0.17;
    bt.rim[fv.slot * 3 + 2] = 0.18;
  }

  /** Park it: parts back on the hull (default pose), the fleet takes it over. */
  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    const fv = this.fv;
    for (const p of this.parts) {
      this.batch.remove(p.slot);
      fv.hideMask &= ~(1 << p.part);
    }
    this.parts.length = 0;
    this.arm?.detach();
    if (fv.alive) this.blade?.reset();
    if (fv.alive) {
      this.batch.setHide(fv.slot, fv.hideMask);
      this.rig.detach();
      fv.pinned = false;
      if (!fv.dead) fv.setAi('parked');
    }
  }

  fixedUpdate(dt: number, inp: DriveInput, tool: ToolInput): void {
    if (!this.alive) return;
    this.rig.step(dt, inp);
    this.blade?.fixedUpdate(dt, tool.fire, tool.alt);
    this.arm?.fixedUpdate(dt, tool.fire, tool.alt, tool.aim);
  }

  /** Per frame after the fleet wrote the hull slot: part slots follow (turret toward `aim`). */
  update(dt: number, aim: THREE.Vector3 | null): void {
    const fv = this.fv;
    if (!fv.alive) return;
    const bt = this.batch;
    this.hullM.fromArray(bt.mat, fv.slot * 16);
    const char = bt.st[fv.slot * 4];
    const tur = this.turret;
    if (tur) {
      if (aim && this.alive) tur.aimAt(aim, fv.position, fv.quaternion, dt);
      tur.compose(this.hullM, dt);
      for (const p of this.parts) {
        bt.set(p.slot, p.part === MOVING.tank[0] ? tur.turretM : tur.gunM);
        bt.st[p.slot * 4] = char;
      }
      // X01 host object: the turret ring, turned with the turret
      tur.turretM.decompose(this.hostObj.position, this.hostObj.quaternion, _s);
      _p.set(0, TANK.ring.y, TANK.ring.z).applyMatrix4(this.hullM);
      this.hostObj.position.copy(_p);
      this.hostObj.updateMatrix();
    } else {
      const blade = this.blade, arm = this.arm;
      if (blade) blade.compose(this.hullM);
      if (arm) arm.compose(this.hullM);
      for (const p of this.parts) {
        let m = this.hullM;
        if (blade) m = blade.bladeM;
        else if (arm) m = p.part === PART.roof ? arm.world.house : p.part === PART.box ? arm.world.boom : p.part === PART.trunk ? arm.world.stick : arm.world.bucket;
        bt.set(p.slot, m);
        bt.st[p.slot * 4] = char;
      }
      // X01 host object: the cab (tools fire nothing; FIRE / ALT dig, push, lift)
      this.hostObj.position.copy(fv.position);
      this.hostObj.quaternion.copy(fv.quaternion);
      this.hostObj.updateMatrix();
    }
  }

  /** Tank cannon: one round (reload enforced here too, for agent shots). Returns false while reloading. */
  fireCannon(shells: Shells, now: number): boolean {
    const tur = this.turret;
    const fv = this.fv;
    const b = fv.body;
    if (!tur || tur.dead || !this.alive || !b) return false;
    const C = HEAVY.cannon;
    if (now - this.lastFire < C.reload * 0.95) return false;
    this.lastFire = now;
    const ctx = this.ctx;
    const lv = b.linvel(_rv);
    _v.set(lv.x, lv.y, lv.z);
    shells.fire(tur.muzzle, tur.dir, _v, fv, b);
    tur.kick();
    // recoil: the hull rocks back against the shot (and its nose lifts a touch)
    const m = fv.mass;
    _imp.x = -tur.dir.x * C.recoil * m;
    _imp.y = 0;
    _imp.z = -tur.dir.z * C.recoil * m;
    b.applyImpulse(_imp, true);
    _q.copy(fv.quaternion);
    _p.set(1, 0, 0).applyQuaternion(_q);
    const I = (m / 12) * (fv.half.y * fv.half.y * 4 + fv.half.z * fv.half.z * 4);
    const kickRad = 0.12;
    // pitch the hull nose up about its own left axis, a share of the gun's direction along the hull
    _s.set(0, 0, 1).applyQuaternion(_q);
    const along = _s.dot(tur.dir);
    _imp.x = -_p.x * I * kickRad * along;
    _imp.y = -_p.y * I * kickRad * along;
    _imp.z = -_p.z * I * kickRad * along;
    b.applyTorqueImpulse(_imp, true);
    // muzzle flame + smoke, a dust ring blown off the ground, props flattened in front of the muzzle (not us)
    _p.copy(tur.muzzle);
    emitMuzzle(ctx, _p, tur.dir, 1.6);
    _s.copy(fv.position);
    emitDustRing(ctx, _s.addScaledVector(tur.dir, 4), 7, 18, 9);
    _p.addScaledVector(tur.dir, 2.5);
    ctx.damage?.apply({ position: _p, radius: C.muzzleRadius, impulse: C.muzzleImpulse, kind: 'explosion', source: 'heavy.muzzle', sourceRef: fv, legacyEvent: true, damage: 6 });
    ctx.events.emit('weaponFired', { weapon: 'heavy.cannon', host: 'turret', position: tur.muzzle, dir: tur.dir, mount: 'gun', team: 'player' });
    ctx.events.emit('heavy.fire', { position: tur.muzzle, dir: tur.dir });
    ctx.events.emit('vibrate', { pattern: [60, 30, 120] });
    return true;
  }

  /** Seconds until the gun is loaded again (0 = ready). */
  reloadLeft(now: number): number {
    return Math.max(0, HEAVY.cannon.reload * 0.95 - (now - this.lastFire));
  }
}
