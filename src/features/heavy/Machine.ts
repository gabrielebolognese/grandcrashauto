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
import { Plough } from './Plough';
import { PART } from '../fleet/types';
import { TurretBlow } from './TurretBlow';
import type { DamageHit } from '../damage/types';

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _imp = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _ring = new THREE.Vector3();
const _trn = new THREE.Vector3();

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
  readonly plough: Plough | null;
  readonly batch: DefBatch;
  private parts: PartSlot[] = [];
  private lastFire = -1e9;
  /** A proxy at the turret ring (X01 host object: weapon mounts are local to it). */
  readonly hostObj = new THREE.Object3D();
  readonly hullM = new THREE.Matrix4();
  attached = false;
  /** The turret blown off its ring (flying / lying there), and the damage its turret took. */
  blow: TurretBlow | null = null;
  private turretDp = 0;
  /** Called when the turret goes (HeavySystem: slow-mo, toast). */
  onTurretLost: ((m: Machine) => void) | null = null;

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
    this.plough = kind === 'tractor' ? new Plough(ctx, fv, this.rig) : null;
    this.rig.wheeled = kind === 'tractor';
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
    // the tank's turret is a part: 600 dp landing on it blows it off the ring (the hull drives on, unarmed)
    if (this.turret) fv.onHitCb = (hit) => this.onHit(hit);
    // a D01 restore repairs the fleet vehicle (and unhides everything): hide the moving parts again, tracks back on
    fv.afterRepairCb = () => this.repaired();
    // graphite road wheels (a tractor: yellow rims)
    const yel = this.kind === 'tractor';
    bt.rim[fv.slot * 3] = yel ? 0.95 : 0.16;
    bt.rim[fv.slot * 3 + 1] = yel ? 0.74 : 0.17;
    bt.rim[fv.slot * 3 + 2] = yel ? 0.16 : 0.18;
  }

  /** Park it: parts back on the hull (default pose), the fleet takes it over. */
  detach(): TurretBlow | null {
    if (!this.attached) return null;
    this.attached = false;
    const fv = this.fv;
    fv.onHitCb = null;
    fv.afterRepairCb = null;
    // a blown-off turret stays where it lies (its slots go with it); the wreck keeps its ring empty
    const blow = this.blow;
    this.blow = null;
    if (blow) {
      const t = this.parts.find((p) => p.part === PART.roof);
      const g = this.parts.find((p) => p.part === PART.box);
      if (t && g) {
        blow.slots = { batch: this.batch, turret: t.slot, gun: g.slot };
        this.parts = this.parts.filter((p) => p !== t && p !== g);
      }
    }
    for (const p of this.parts) {
      this.batch.remove(p.slot);
      fv.hideMask &= ~(1 << p.part);
    }
    this.parts.length = 0;
    this.arm?.detach();
    if (fv.alive) this.blade?.reset();
    if (fv.alive) this.plough?.reset();
    if (fv.alive) {
      this.batch.setHide(fv.slot, fv.hideMask);
      this.rig.detach();
      fv.pinned = false;
      if (!fv.dead) fv.setAi('parked');
    }
    return blow;
  }

  /** D01 damage on the fleet vehicle: hits on the turret add up toward a blow-off. */
  private onHit(hit: DamageHit): void {
    const tur = this.turret;
    if (!tur || tur.dead || !this.alive) return;
    // hit point in hull model space: inside the turret's box?
    _p.copy(hit.point).sub(this.fv.position).applyQuaternion(_q.copy(this.fv.quaternion).invert()).multiplyScalar(1 / this.fv.scale);
    if (_p.y < TANK.hullTop - 0.2 || Math.abs(_p.x) > 1.8 || _p.z < -2.8 || _p.z > 2.4) return;
    this.turretDp += hit.amount;
    if (this.turretDp >= 600) this.blowTurret();
  }

  /** Throw the turret off its ring (12 t, ~20 m up, burning). */
  blowTurret(): void {
    const tur = this.turret;
    if (!tur || this.blow || !this.fv.body) return;
    tur.dead = true;
    const lv = this.fv.body.linvel(_rv);
    _v.set(lv.x, lv.y, lv.z);
    // the turret slot's world matrix right now (composed this frame)
    tur.compose(this.hullM, 0);
    this.blow = new TurretBlow(this.ctx, tur.turretM, _ring.set(0, TANK.ring.y, TANK.ring.z), _trn.set(0, TANK.trunnion.y, TANK.trunnion.z), tur.pitch, this.fv.scale, _v);
    _p.set(0, TANK.ring.y, TANK.ring.z).applyMatrix4(this.hullM);
    try {
      this.ctx.fx.blast?.({ position: _p, radius: 9, fireball: 4, tier: 'medium', damage: false, source: 'heavy.turret', sourceRef: this.fv });
    } catch {
      /* fx */
    }
    this.onTurretLost?.(this);
  }

  private repaired(): void {
    const fv = this.fv;
    let hide = 0;
    for (const p of this.parts) hide |= 1 << p.part;
    fv.hideMask |= hide;
    this.batch.setHide(fv.slot, fv.hideMask);
    this.rig.attach();
    fv.setAi('none');
    if (this.turret) {
      this.turret.dead = false;
      this.turretDp = 0;
      this.blow?.dispose();
      this.blow = null;
    }
  }

  postStep(): void {
    this.blow?.postStep();
  }

  /** The plough cut a furrow a → b (S03 flattens crops along it). */
  private readonly furrowed = (a: THREE.Vector3, b: THREE.Vector3): void => {
    this.ctx.events.emit('heavy.plough', { a, b, width: 4 });
  };

  fixedUpdate(dt: number, inp: DriveInput, tool: ToolInput): void {
    this.blow?.fixedUpdate(dt);
    if (!this.alive) return;
    this.rig.step(dt, inp);
    this.blade?.fixedUpdate(dt, tool.fire, tool.alt);
    this.arm?.fixedUpdate(dt, tool.fire, tool.alt, tool.aim);
    this.plough?.fixedUpdate(dt, tool.fire, tool.alt, this.furrowed);
  }

  /** Per frame after the fleet wrote the hull slot: part slots follow (turret toward `aim`). */
  update(dt: number, aim: THREE.Vector3 | null, alpha = 1): void {
    const fv = this.fv;
    if (!fv.alive) return;
    const bt = this.batch;
    this.hullM.fromArray(bt.mat, fv.slot * 16);
    const char = bt.st[fv.slot * 4];
    const tur = this.turret;
    if (tur) {
      if (aim && this.alive) tur.aimAt(aim, fv.position, fv.quaternion, dt);
      tur.compose(this.hullM, dt);
      const blow = this.blow;
      if (blow) blow.pose(alpha);
      for (const p of this.parts) {
        const turretPart = p.part === MOVING.tank[0];
        bt.set(p.slot, blow ? (turretPart ? blow.turretM : blow.gunM) : turretPart ? tur.turretM : tur.gunM);
        bt.st[p.slot * 4] = blow ? Math.max(char, 0.85) : char;
      }
      // X01 host object: the turret ring, turned with the turret
      tur.turretM.decompose(this.hostObj.position, this.hostObj.quaternion, _s);
      _p.set(0, TANK.ring.y, TANK.ring.z).applyMatrix4(this.hullM);
      this.hostObj.position.copy(_p);
      this.hostObj.updateMatrix();
    } else {
      const blade = this.blade, arm = this.arm, plough = this.plough;
      if (blade) blade.compose(this.hullM);
      if (arm) arm.compose(this.hullM);
      if (plough) plough.compose(this.hullM);
      for (const p of this.parts) {
        let m = this.hullM;
        if (blade) m = blade.bladeM;
        else if (plough) m = plough.ploughM;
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
