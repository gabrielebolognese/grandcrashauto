import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { emitClods, emitPuff } from './fxkit';
import { DOZER } from './geo';
import { BoxProbe, TOUCH } from './probe';
import type { TrackedRig } from './TrackedRig';

const X = new THREE.Vector3(1, 0, 0);
const _q = new THREE.Quaternion();
const _wq = new THREE.Quaternion();
const _c = new THREE.Vector3();
const _w = new THREE.Vector3();
const _f = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _rp = { x: 0, y: 0, z: 0 };
const _rr = { x: 0, y: 0, z: 0, w: 1 };
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const notVehicle = (h: DestructibleHandle) => h.spec.kind === 'vehicle' || h.spec.kind === 'trailer';
const onlyVehicle = (h: DestructibleHandle) => !(h.spec.kind === 'vehicle' || h.spec.kind === 'trailer');

/**
 * V04 · The dozer blade: the blade group (moldboard + push arms + rams, PART.bumperF) turns about the push-arm
 * trunnions, 1.2 m of lift at the edge. Its box collider (the def's 4th chassis box) is moved with the blade
 * (setTranslationWrtParent / setRotationWrtParent), so it shoves cars, props and debris for real. Every 0.2 s with the
 * blade down and touching something solid, D01 'crush' at the blade face: impulse = push speed × √(mass t) (a wall
 * that stops the dozer still feels the tracks pushing: the commanded speed counts) → building chunks crumble in front
 * of the blade, cars are shoved and dented (a gentler share). Lowered while moving, the blade cuts the ground: clods
 * and dust spill over its ends.
 */
export class Blade {
  /** 0 = down (cutting edge on the ground), 1 = up (1.2 m). */
  lift = 0;
  want = 0;
  readonly bladeM = new THREE.Matrix4();
  private col: RAPIER.Collider | null;
  private probe: BoxProbe;
  private tickT = 0;
  private dirtT = 0;
  /** Blade rest centre (model) and its pivot. */
  private rest = new THREE.Vector3(0, DOZER.blade.y + 0.15, DOZER.blade.z);
  private pivot = new THREE.Vector3(0, DOZER.pivot.y, DOZER.pivot.z);
  /** Crushes dealt (stats). */
  hits = 0;

  constructor(
    private ctx: GameContext,
    private fv: FleetVehicle,
    private rig: TrackedRig,
  ) {
    this.col = fv.extraColliders[2] ?? null;
    const B = DOZER.blade;
    this.probe = new BoxProbe(ctx, B.hx + 0.15, B.hy + 0.1, B.hz + 0.45);
  }

  toggle(): boolean {
    this.want = this.want > 0.5 ? 0 : 1;
    return this.want < 0.5;
  }

  set(down: boolean): void {
    this.want = down ? 0 : 1;
  }

  fixedUpdate(dt: number, fire: boolean, alt: boolean): void {
    if (fire) this.want = 0;
    else if (alt) this.want = 1;
    const prev = this.lift;
    this.lift = this.want > this.lift ? Math.min(this.want, this.lift + dt * 1.1) : Math.max(this.want, this.lift - dt * 1.4);
    const th = this.lift * DOZER.liftRad;
    _q.setFromAxisAngle(X, -th);
    // collider centre: pivot + R(rest − pivot)
    _c.copy(this.rest).sub(this.pivot).applyQuaternion(_q).add(this.pivot).multiplyScalar(this.fv.scale);
    const col = this.col;
    if (col && (this.lift !== prev || this.tickT === 0)) {
      _rp.x = _c.x;
      _rp.y = _c.y;
      _rp.z = _c.z;
      _rr.x = _q.x;
      _rr.y = _q.y;
      _rr.z = _q.z;
      _rr.w = _q.w;
      col.setTranslationWrtParent(_rp);
      col.setRotationWrtParent(_rr);
    }
    this.tickT += dt;
    if (this.tickT < 0.2) return;
    this.tickT = 0.0001;
    if (this.lift > 0.45) return;
    const b = this.fv.body;
    if (!b || this.fv.dead) return;
    // blade box in the world
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    _wq.set(r.x, r.y, r.z, r.w);
    _w.copy(_c).applyQuaternion(_wq).add(_f.set(t.x, t.y, t.z));
    _f.set(0, 0, 1).applyQuaternion(_wq);
    _w.addScaledVector(_f, 0.3);
    const touch = this.probe.test(_w, _wq.multiply(_q), b);
    const push = Math.max(Math.abs(this.rig.speed), this.rig.blocked * Math.abs(this.rig.vCmd));
    const ctx = this.ctx;
    // grading: the blade cuts the ground while moving
    if (touch & TOUCH.ground && Math.abs(this.rig.speed) > 0.6) {
      this.dirtT += 0.2;
      _c.copy(_w).addScaledVector(_f, 0.6);
      _c.y -= 0.6;
      _f.multiplyScalar(this.rig.speed * 0.8);
      emitClods(ctx, _c, _f, 5);
      if (this.dirtT > 0.6) {
        this.dirtT = 0;
        emitPuff(ctx, _c, _f.set(0, 0.4, 0), 1, 0.66, 1.4);
      }
      _f.set(0, 0, 1).applyQuaternion(_wq);
    }
    if (!(touch & (TOUCH.building | TOUCH.prop | TOUCH.vehicle | TOUCH.debris)) || push < 0.25) return;
    const massT = this.fv.mass / 1000;
    const imp = Math.max(0.6, push) * Math.sqrt(massT);
    _c.copy(_w).addScaledVector(_f, 0.35);
    const dmg = ctx.damage;
    if (dmg) {
      dmg.apply({ position: _c, radius: 2.8, impulse: imp, kind: 'crush', source: 'heavy.blade', sourceRef: this.fv, dir: _f, push: false, skip: notVehicle });
      if (touch & TOUCH.vehicle) dmg.apply({ position: _c, radius: 2.6, impulse: 0, damage: 6 + push * 4, kind: 'impact', source: 'heavy.blade', sourceRef: this.fv, dir: _f, push: false, skip: onlyVehicle });
    }
    this.hits++;
    if (touch & TOUCH.building) {
      emitPuff(ctx, _c, _f, 1.5, 0.8, 2.2);
      try {
        ctx.fx.dust(_c, 0.7, '#cfc6b8');
      } catch {
        /* fx */
      }
    }
  }

  /** Blade group matrix from the hull's (root × scale). */
  compose(hullM: THREE.Matrix4): void {
    const th = this.lift * DOZER.liftRad;
    _q.setFromAxisAngle(X, -th);
    _m.compose(this.pivot, _q, _s);
    this.bladeM.copy(hullM).multiply(_m);
    _m.makeTranslation(-this.pivot.x, -this.pivot.y, -this.pivot.z);
    this.bladeM.multiply(_m);
  }

  /** Back to the def pose (parked): the collider where the def put it. */
  reset(): void {
    const col = this.col;
    if (!col) return;
    _c.copy(this.rest).multiplyScalar(this.fv.scale);
    _rp.x = _c.x;
    _rp.y = _c.y;
    _rp.z = _c.z;
    col.setTranslationWrtParent(_rp);
    col.setRotationWrtParent({ x: 0, y: 0, z: 0, w: 1 });
  }
}
