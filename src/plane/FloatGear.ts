import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { PlaneVisual } from './types';

/**
 * P07 · FLOAT GEAR (seaplane floats, flying-boat hull + tip floats). The keel points of `visual.floats` ride the water
 * surface (`terrain.waterAt`, no collider): a spring-damper per submerged point (stiffness share × weight / sag), a
 * hydrodynamic drag that grows with speed² up to the hump (humpG at planeKmh) then drops to planing (planeG), both ×
 * the share of the weight the water carries (wings unload the hull as it speeds up), a keel that resists sliding
 * sideways, a water rudder and roll / pitch damping. `sample()` reads the body before the flight model runs (forces of
 * this step), `apply()` adds them after it (FlightModel.step resets the body's forces). On land the raycast gear wheels
 * in the float keels / hull carry the plane as usual.
 */

export interface FloatCfg {
  sag: number;
  humpG: number;
  planeG: number;
  planeKmh: number;
  latK: number;
  rudder: number;
  landVs: number;
  zeta: number;
}

const G = 9.81;
const _t: RAPIER.Vector = { x: 0, y: 0, z: 0 };
const _rq: RAPIER.Rotation = { x: 0, y: 0, z: 0, w: 1 };
const _lv: RAPIER.Vector = { x: 0, y: 0, z: 0 };
const _av: RAPIER.Vector = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();
const _r = new THREE.Vector3();
const _f = new THREE.Vector3();
const _s = new THREE.Vector3();
const _F = { x: 0, y: 0, z: 0 };
const _M = { x: 0, y: 0, z: 0 };

export class FloatGear {
  private readonly pts: THREE.Vector3[];
  private readonly k: Float64Array;
  private readonly c: Float64Array;
  private readonly mass: number;
  private readonly inertia: THREE.Vector3;
  /** Submerged points this step, share of the weight the water carries (0..~1.5), deepest point. */
  wet = 0;
  load = 0;
  depthMax = 0;
  /** Water surface under the plane this step (null = no water here). */
  waterY: number | null = null;
  /** World point of the first submerged point (touchdown fx), and the wet points' mean per side (spray). */
  readonly contact = new THREE.Vector3();
  readonly sprayL = new THREE.Vector3();
  readonly sprayR = new THREE.Vector3();
  sprayLn = 0;
  sprayRn = 0;
  /** Horizontal speed through the water (m/s). */
  speed = 0;
  /** False after a water crash (the breakup's water model takes the wreck). */
  alive = true;
  private fx = 0;
  private fy = 0;
  private fz = 0;
  private mx = 0;
  private my = 0;
  private mz = 0;

  constructor(visual: PlaneVisual, mass: number, private cfg: FloatCfg) {
    const F = visual.floats!;
    this.pts = F.points.map((p) => p.clone());
    this.mass = mass;
    this.inertia = visual.inertia.clone();
    const n = this.pts.length;
    this.k = new Float64Array(n);
    this.c = new Float64Array(n);
    const sag = Math.max(0.05, F.sag);
    for (let i = 0; i < n; i++) {
      const w = F.weight[i] ?? 1 / n;
      this.k[i] = (w * mass * G) / sag;
      this.c[i] = 2 * cfg.zeta * Math.sqrt(this.k[i] * mass * w);
    }
  }

  /**
   * Forces of this step from the body's current pose (LOCAL world). waterY = the water surface here (null: none).
   * steer: −1..1 (+ = right), the water rudder.
   */
  sample(body: RAPIER.RigidBody, waterY: number | null, steer: number): void {
    this.waterY = waterY;
    this.fx = this.fy = this.fz = this.mx = this.my = this.mz = 0;
    this.wet = 0;
    this.load = 0;
    this.depthMax = 0;
    this.sprayLn = this.sprayRn = 0;
    this.speed = 0;
    if (waterY === null || !this.alive) return;
    const t = body.translation(_t);
    const rq = body.rotation(_rq);
    const v = body.linvel(_lv);
    const w = body.angvel(_av);
    _q.set(rq.x, rq.y, rq.z, rq.w);
    const C = this.cfg;
    this.sprayL.set(0, 0, 0);
    this.sprayR.set(0, 0, 0);
    let fy = 0, mx = 0, mz = 0;
    for (let i = 0; i < this.pts.length; i++) {
      _r.copy(this.pts[i]).applyQuaternion(_q);
      const py = t.y + _r.y;
      const depth = waterY - py;
      if (depth <= 0) continue;
      if (this.wet === 0) this.contact.set(t.x + _r.x, waterY, t.z + _r.z);
      this.wet++;
      if (depth > this.depthMax) this.depthMax = depth;
      // point velocity (vertical): v + ω × r
      const vpy = v.y + w.z * _r.x - w.x * _r.z;
      let F = this.k[i] * Math.min(depth, C.sag * 4) - this.c[i] * vpy;
      if (F < 0) F = 0;
      fy += F;
      // torque of (0, F, 0) at r: (−r.z F, 0, r.x F)
      mx -= _r.z * F;
      mz += _r.x * F;
      const local = this.pts[i];
      if (local.x > 0.5) {
        this.sprayL.x += t.x + _r.x;
        this.sprayL.z += t.z + _r.z;
        this.sprayLn++;
      } else if (local.x < -0.5) {
        this.sprayR.x += t.x + _r.x;
        this.sprayR.z += t.z + _r.z;
        this.sprayRn++;
      } else {
        // keel points spray both ways (the hull's V)
        this.sprayL.x += t.x + _r.x;
        this.sprayL.z += t.z + _r.z;
        this.sprayLn++;
      }
    }
    if (this.sprayLn) this.sprayL.set(this.sprayL.x / this.sprayLn, waterY + 0.1, this.sprayL.z / this.sprayLn);
    if (this.sprayRn) this.sprayR.set(this.sprayR.x / this.sprayRn, waterY + 0.1, this.sprayR.z / this.sprayRn);
    if (!this.wet) return;
    const m = this.mass;
    const load = Math.min(1.5, fy / (m * G));
    this.load = load;
    // hydrodynamic drag along the hull's forward axis + keel grip sideways (horizontal plane)
    _f.set(0, 0, 1).applyQuaternion(_q).setY(0);
    _s.set(1, 0, 0).applyQuaternion(_q).setY(0);
    if (_f.lengthSq() < 1e-6) _f.set(0, 0, 1);
    if (_s.lengthSq() < 1e-6) _s.set(1, 0, 0);
    _f.normalize();
    _s.normalize();
    const vf = v.x * _f.x + v.z * _f.z;
    const vs = v.x * _s.x + v.z * _s.z;
    const sp = Math.sqrt(v.x * v.x + v.z * v.z);
    this.speed = sp;
    const vPlane = C.planeKmh / 3.6;
    const ld = Math.min(1, load);
    const g = sp < vPlane ? C.humpG * (sp / vPlane) * (sp / vPlane) : C.planeG;
    // never reverse the motion within one step
    const dFwd = Math.min(g * G * ld * m, (m * Math.abs(vf)) / (1 / 60)) * Math.sign(vf);
    const dSide = Math.min(C.latK * ld * m * Math.abs(vs), (m * Math.abs(vs)) / (1 / 60) * 0.8) * Math.sign(vs);
    this.fx = -dFwd * _f.x - dSide * _s.x;
    this.fz = -dFwd * _f.z - dSide * _s.z;
    this.fy = fy;
    // pitch / roll damping on the water, water rudder (yaw), weathervaning comes free with the keel grip
    const I = this.inertia;
    const damp = 1.6 * ld;
    this.mx = mx - w.x * I.x * damp;
    this.mz = mz - w.z * I.z * damp;
    const authority = Math.min(1, 0.35 + sp / 6) * ld;
    this.my = -steer * C.rudder * I.y * authority - w.y * I.y * 0.6 * ld;
  }

  /** Add this step's water forces (after FlightModel.step reset the body's forces). */
  apply(body: RAPIER.RigidBody): void {
    if (!this.wet) return;
    _F.x = this.fx;
    _F.y = this.fy;
    _F.z = this.fz;
    _M.x = this.mx;
    _M.y = this.my;
    _M.z = this.mz;
    body.addForce(_F, true);
    body.addTorque(_M, true);
  }
}
