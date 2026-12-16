import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { emitClods, emitPuff } from './fxkit';
import { TRACTOR } from './geo';
import { BoxProbe, TOUCH } from './probe';
import type { TrackedRig } from './TrackedRig';

const X = new THREE.Vector3(1, 0, 0);
const _q = new THREE.Quaternion();
const _wq = new THREE.Quaternion();
const _c = new THREE.Vector3();
const _w = new THREE.Vector3();
const _f = new THREE.Vector3();
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _rp = { x: 0, y: 0, z: 0 };
const _rr = { x: 0, y: 0, z: 0, w: 1 };
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const ZERO_Q = { x: 0, y: 0, z: 0, w: 1 };

/**
 * V04 · The tractor's plough (PART.bumperR, on the 3-point hitch): V / FIRE lowers it, V / ALT lifts it. Lowered and
 * moving it bites the ground: heavy drag (the tractor crawls), a 4 m wide furrow strip (fx.gouge), clods and dust
 * thrown off the mouldboards, event 'heavy.plough' { a, b, width } every 0.25 s (S03 flattens crops along it). Its box
 * collider moves with it and knocks hay bales, props and people over; D01 'impact' on props it runs into.
 */
export class Plough {
  /** 0 = down (working), 1 = up (transport). */
  lift = 1;
  want = 1;
  readonly ploughM = new THREE.Matrix4();
  private col: RAPIER.Collider | null;
  private probe: BoxProbe;
  private tickT = 0;
  private last = new THREE.Vector3();
  private hasLast = false;
  private rest = new THREE.Vector3(0, 0.62, TRACTOR.plough.z);
  private pivot = new THREE.Vector3(0, TRACTOR.hitch.y, TRACTOR.hitch.z);
  /** Metres of furrow ploughed (stats). */
  furrow = 0;

  constructor(
    private ctx: GameContext,
    private fv: FleetVehicle,
    private rig: TrackedRig,
  ) {
    this.col = fv.extraColliders[2] ?? null;
    this.probe = new BoxProbe(ctx, TRACTOR.plough.width / 2 + 0.1, 0.4, 0.9);
  }

  toggle(): boolean {
    this.want = this.want > 0.5 ? 0 : 1;
    return this.want < 0.5;
  }

  set(down: boolean): void {
    this.want = down ? 0 : 1;
  }

  get down(): boolean {
    return this.lift < 0.3;
  }

  fixedUpdate(dt: number, fire: boolean, alt: boolean, furrowed: (a: THREE.Vector3, b: THREE.Vector3) => void): void {
    if (fire) this.want = 0;
    else if (alt) this.want = 1;
    const prev = this.lift;
    this.lift = this.want > this.lift ? Math.min(this.want, this.lift + dt * 1.4) : Math.max(this.want, this.lift - dt * 1.8);
    // drag while it bites: the servo's top speed shrinks
    this.rig.dragK = this.down ? 0.42 : 1;
    _q.setFromAxisAngle(X, this.lift * TRACTOR.plough.liftRad); // + lifts the rear (the plough hangs behind the hitch)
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
    if (this.tickT < 0.25) return;
    this.tickT = 0.0001;
    const b = this.fv.body;
    if (!b || this.fv.dead) return;
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    _wq.set(r.x, r.y, r.z, r.w);
    _w.copy(_c).applyQuaternion(_wq).add(_v.set(t.x, t.y, t.z));
    if (!this.down || Math.abs(this.rig.speed) < 0.4) {
      this.hasLast = false;
      return;
    }
    // the furrow strip on the ground under the plough
    let g = _w.y - 0.6;
    try {
      const gy = this.ctx.world.groundHeightAt(_w.x, _w.z);
      if (Number.isFinite(gy)) g = gy;
    } catch {
      /* keep */
    }
    _w.y = g + 0.03;
    if (this.hasLast && this.last.distanceToSquared(_w) < 400) {
      this.ctx.fx.gouge?.(this.last, _w, TRACTOR.plough.width);
      furrowed(this.last, _w);
      this.furrow += this.last.distanceTo(_w);
    }
    this.last.copy(_w);
    this.hasLast = true;
    // clods off the mouldboards (thrown to the right, like a real plough) + a little dust
    _f.set(-1.5, 1.2, -0.6).applyQuaternion(_wq).multiplyScalar(1.5 + Math.abs(this.rig.speed) * 0.4);
    emitClods(this.ctx, _w, _f, 7, 0x5b4632);
    if (Math.random() < 0.5) emitPuff(this.ctx, _w, _f.set(0, 0.3, 0), 0.5, 0.6, 1.6);
    // props in the way (hay bales, fences): knocked by the collider, a bit of damage too
    _wq.multiply(_q);
    _v.copy(_w);
    _v.y += 0.4;
    const touch = this.probe.test(_v, _wq, b);
    if (touch & (TOUCH.prop | TOUCH.debris)) this.ctx.damage?.apply({ position: _v, radius: 2.4, impulse: 4, damage: 30, kind: 'impact', source: 'heavy.plough', sourceRef: this.fv, push: false });
  }

  compose(hullM: THREE.Matrix4): void {
    _q.setFromAxisAngle(X, this.lift * TRACTOR.plough.liftRad);
    _m.compose(this.pivot, _q, _s);
    this.ploughM.copy(hullM).multiply(_m);
    _m.makeTranslation(-this.pivot.x, -this.pivot.y, -this.pivot.z);
    this.ploughM.multiply(_m);
  }

  reset(): void {
    const col = this.col;
    this.rig.dragK = 1;
    if (!col) return;
    _c.copy(this.rest).multiplyScalar(this.fv.scale);
    _rp.x = _c.x;
    _rp.y = _c.y;
    _rp.z = _c.z;
    col.setTranslationWrtParent(_rp);
    col.setRotationWrtParent(ZERO_Q);
  }
}
