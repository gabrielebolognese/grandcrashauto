import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { BodyInterpolator, G, groups } from '../../core/Physics';
import type { StructureHandle } from '../collapse/types';
import type { FleetVehicleHandle } from '../fleet/types';
import { clankSound, thudSound } from '../absurd/sound';
import { G_CRANE, setRopeLength } from './Ball';
import type { Crane, CraneInput } from './Crane';
import { wrap } from './CrawlerCrane';
import type { CraneDraw } from './Draw';
import { CRANES } from './config';

const D2R = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _o = new THREE.Object3D();
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const ZERO = { x: 0, y: 0, z: 0 };
const CROWN_R = 2.5;
/** Jib bottom chord height above the mast top (the trolley runs under it). */
const TROLLEY_Y = 0.9;
const HOOK_BOTTOM = 1.9;

export interface TowerGeos {
  seg: THREE.BufferGeometry;
  top: THREE.BufferGeometry;
  trolley: THREE.BufferGeometry;
  footing: THREE.BufferGeometry;
  block: THREE.BufferGeometry;
  bundle: THREE.BufferGeometry;
  mat: THREE.Material;
}

/** Something on the slings: a site load (own body + mesh) or a fleet car. */
export interface Load {
  kind: 'block' | 'bundle' | 'car';
  body: RAPIER.RigidBody;
  mesh: THREE.Mesh | null;
  fleet: FleetVehicleHandle | null;
  interp: BodyInterpolator | null;
  /** Sling anchor on the load (body frame). */
  top: number;
  /** Released: watching for the landing. */
  dropT: number;
  prevVy: number;
  fallFrom: number;
}

export interface TowerHost {
  /** A site load (block / bundle) at a LOCAL point; null over the cap. */
  makeLoad(kind: 'block' | 'bundle', x: number, y: number, z: number, yaw: number): Load | null;
  loadsNear(x: number, y: number, z: number, r: number): Load | null;
  dropped(l: Load): void;
}

/**
 * Y06 · tower crane "Skyhook T-60": a 60 m lattice mast of 12 segments registered as a D03 `column` (a plane / blast
 * through it fells everything above, the slewing top = the column's crown: the 50 m jib swings round with the fall
 * and crushes along its length where it lands), a kinematic trolley on the jib, a 1.2 t hook on a rope joint (0–58 m
 * drop), loads on a 3 m sling rope: a concrete block, a beam bundle, or any fleet car within 4 m of the hook. V
 * releases; a load landing faster than dropKill m/s is a D01 crush (cars explode). 2 bodies, ≤ 2 joints.
 */
export class TowerCrane implements Crane {
  readonly kind = 'tower' as const;
  readonly position = new THREE.Vector3();
  readonly input: CraneInput = { slew: 0, luff: 0, cable: 0, pump: false, aim: new THREE.Vector3(0, 0, 1) };
  operated = false;
  sim = true;
  yaw0: number;
  slew = 0;
  trolley = 25;
  drop = 12;
  private prevSlew = 0;
  private prevTrolley = 25;
  private aimYaw: number | null = null;
  private trolleyTarget: number | null = null;
  private dropTarget: number | null = null;
  private fast = false;
  private col: StructureHandle | null = null;
  private readonly segCols: RAPIER.Collider[] = [];
  /** The crown frame (LOCAL, no scale) as D03 last wrote it; null = gone. */
  private readonly crownM = new THREE.Matrix4();
  private crownOn = true;
  private readonly prevCrown = new THREE.Vector3();
  private crushT = 0;
  private falling = false;
  private trolleyBody: RAPIER.RigidBody;
  private hook: RAPIER.RigidBody | null = null;
  private hookJoint: RAPIER.ImpulseJoint | null = null;
  private readonly hookInterp = new BodyInterpolator();
  private sling: RAPIER.ImpulseJoint | null = null;
  load: Load | null = null;
  private readonly mast: THREE.InstancedMesh;
  private readonly topMesh: THREE.Mesh;
  private readonly trolleyMesh: THREE.Mesh;
  private readonly footing: THREE.Mesh;
  private readonly trolleyPos = new THREE.Vector3();
  private readonly hookPos = new THREE.Vector3();
  lifts = 0;
  drops = 0;

  constructor(private ctx: GameContext, readonly id: number, readonly site: number, x: number, z: number, yaw: number, private host: TowerHost, g: TowerGeos) {
    const T = CRANES.tower;
    const y = this.groundAt(x, z);
    this.position.set(x, y, z);
    this.yaw0 = yaw;
    const world = ctx.physics.world;
    const scene = ctx.engine.scene;
    // meshes
    this.mast = new THREE.InstancedMesh(g.seg, g.mat, T.segs);
    this.mast.name = 'cranes.mast';
    this.mast.userData.owner = 'cranes';
    this.mast.castShadow = true;
    this.mast.frustumCulled = true; // T1 hook (HEALTH-923-b): culled; sphere refreshed in write()
    const mesh = (geo: THREE.BufferGeometry, name: string) => {
      const m = new THREE.Mesh(geo, g.mat);
      m.name = name;
      m.userData.owner = 'cranes';
      m.castShadow = true;
      scene.add(m);
      return m;
    };
    scene.add(this.mast);
    this.topMesh = mesh(g.top, 'cranes.towerTop');
    this.trolleyMesh = mesh(g.trolley, 'cranes.trolley');
    this.footing = mesh(g.footing, 'cranes.footing');
    this.footing.position.set(x, y, z);
    this.footing.rotation.y = yaw;
    // mast colliders (parentless fixed: core shifts them), one per segment
    const segH = T.mastH / T.segs;
    for (let i = 0; i < T.segs; i++) {
      const c = world.createCollider(
        RAPIER.ColliderDesc.cuboid(1.1, segH / 2, 1.1).setTranslation(x, y + (i + 0.5) * segH, z).setCollisionGroups(groups(G_CRANE, G.ALL)),
      );
      ctx.physics.tag(c, { kind: 'misc', material: 'metal', data: { cranes: id } });
      this.segCols.push(c);
    }
    this.crownFallback();
    const collapse = ctx.collapse;
    if (collapse) {
      this.col = collapse.column({
        base: new THREE.Vector3(x, y, z), height: T.mastH, radius: 1.1, segments: T.segs, material: 'metal', massPerM: 2500,
        crown: { radius: CROWN_R, mass: 40000 }, name: 'tower crane', kind: 'crane', color: 0xffd45c,
        colliders: this.segCols.map((c) => [c.handle]),
        write: (i, m) => this.write(i, m),
        onFall: () => this.onFall(),
        onLand: (p) => this.jibCrush(p, true),
        onRestore: () => this.onRestored(),
      });
    }
    this.trolleyBody = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased());
    this.poseTrolley(true);
    this.makeHook();
    this.prevSlew = this.slew;
    this.prevTrolley = this.trolley;
  }

  get alive(): boolean {
    return !this.col || !this.col.broken;
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** No D03: the mast + crown frames are ours. */
  private crownFallback(): void {
    const T = CRANES.tower;
    const segH = T.mastH / T.segs;
    for (let i = 0; i < T.segs; i++) {
      _m.makeTranslation(this.position.x, this.position.y + (i + 0.5) * segH, this.position.z);
      this.write(i, _m);
    }
    _m.makeTranslation(this.position.x, this.position.y + T.mastH + CROWN_R * 0.55, this.position.z);
    this.write(T.segs, _m);
  }

  /** D03 segment frames (LOCAL): mast instances (relative to the shifted mesh root) or the crown. */
  private write(i: number, m: THREE.Matrix4 | null): void {
    const T = CRANES.tower;
    if (i < T.segs) {
      if (!m) _m2.makeScale(0, 0, 0);
      else {
        const r = this.mast.position;
        _m2.copy(m);
        _m2.elements[12] -= r.x;
        _m2.elements[13] -= r.y;
        _m2.elements[14] -= r.z;
      }
      this.mast.setMatrixAt(i, _m2);
      this.mast.instanceMatrix.needsUpdate = true;
      this.mast.computeBoundingSphere(); // T1 hook (HEALTH-923-b)
      return;
    }
    if (!m) {
      this.crownOn = false;
      return;
    }
    this.crownOn = true;
    this.crownM.copy(m);
  }

  // ─────────────────────────────── poses ───────────────────────────────
  /** The slewing top's world matrix (mast top on the axis, jib along +Z) for a slew angle. */
  private topMatrix(slew: number, out: THREE.Matrix4): THREE.Matrix4 {
    _q.setFromAxisAngle(UP, this.yaw0 + slew);
    _m2.makeRotationFromQuaternion(_q);
    _m2.elements[13] = -CROWN_R * 0.55;
    // crown frame × T(0, −0.55 r, 0) × R(yaw0 + slew): apply the offset before the yaw (it is along the axis)
    return out.multiplyMatrices(this.crownM, _m2);
  }

  private poseTrolley(teleport: boolean): void {
    this.topMatrix(this.slew, _m);
    this.trolleyPos.set(0, TROLLEY_Y, this.trolley).applyMatrix4(_m);
    const p = { x: this.trolleyPos.x, y: this.trolleyPos.y, z: this.trolleyPos.z };
    if (teleport) this.trolleyBody.setTranslation(p, true);
    else this.trolleyBody.setNextKinematicTranslation(p);
  }

  private makeHook(): void {
    const T = CRANES.tower;
    const world = this.ctx.physics.world;
    const t = this.trolleyPos;
    const hook = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(t.x, t.y - this.drop, t.z).setLinearDamping(0.15).setAngularDamping(2).setCanSleep(true).setAdditionalSolverIterations(4),
    );
    const c = world.createCollider(RAPIER.ColliderDesc.ball(0.6).setMass(T.hookMass).setCollisionGroups(groups(G.DEBRIS, G.ALL & ~G_CRANE)), hook);
    this.ctx.physics.tag(c, { kind: 'debris', material: 'metal', data: { cranes: 'hook' } });
    this.hook = hook;
    this.hookJoint = world.createImpulseJoint(RAPIER.JointData.rope(this.drop, ZERO, ZERO), this.trolleyBody, hook, true);
    this.hookInterp.reset(hook);
  }

  // ─────────────────────────────── simulation ───────────────────────────────
  fixedUpdate(dt: number): void {
    this.prevSlew = this.slew;
    this.prevTrolley = this.trolley;
    if (!this.sim) return;
    const T = CRANES.tower;
    const inp = this.input;
    const intact = this.alive;
    if (intact) {
      if (Math.abs(inp.slew) > 0.05) this.aimYaw = null;
      const rate = T.slewDeg * D2R;
      if (this.aimYaw !== null) {
        const err = wrap(this.aimYaw - (this.yaw0 + this.slew));
        this.slew += THREE.MathUtils.clamp(err, -rate * dt, rate * dt);
        if (Math.abs(err) < 0.002) this.aimYaw = null;
      } else this.slew -= inp.slew * rate * dt;
      this.slew = wrap(this.slew);
      if (Math.abs(inp.luff) > 0.05) this.trolleyTarget = null;
      const tr = T.trolley * (this.fast ? 3 : 1);
      if (this.trolleyTarget !== null) this.trolley += THREE.MathUtils.clamp(this.trolleyTarget - this.trolley, -tr * dt, tr * dt);
      else this.trolley += inp.luff * T.trolley * dt;
      this.trolley = THREE.MathUtils.clamp(this.trolley, T.trolleyMin, T.jib - 2);
      // hook
      if (Math.abs(inp.cable) > 0.05) {
        this.dropTarget = null;
        this.fast = false;
      }
      const hr = T.hookRate * (this.fast ? 3 : 1);
      let drop = this.drop;
      if (this.dropTarget !== null) {
        drop += THREE.MathUtils.clamp(this.dropTarget - drop, -hr * dt, hr * dt);
        if (Math.abs(this.dropTarget - drop) < 0.01) {
          this.dropTarget = null;
          this.fast = false;
        }
      } else drop -= inp.cable * T.hookRate * dt;
      this.setDrop(drop);
    } else this.falling = true;
    this.poseTrolley(false);
    // hook / load sanity
    const hook = this.hook;
    if (hook && !this.ctx.physics.world.getRigidBody(hook.handle)) {
      this.hook = null;
      this.hookJoint = null;
    }
    if (!this.hook) this.makeHook();
    if (this.load && !this.ctx.physics.world.getRigidBody(this.load.body.handle)) this.load = null;
    if (this.load && this.load.fleet && !this.load.fleet.alive) this.release(false);
    // a broken mast: the load goes, the jib sweeps what it passes
    if (!intact && this.load) this.release(false);
    if (this.falling && this.crownOn) {
      this.crushT -= dt;
      _d.setFromMatrixPosition(this.crownM);
      const moved = _d.distanceToSquared(this.prevCrown) > 0.0025;
      this.prevCrown.copy(_d);
      if (moved && this.crushT <= 0) {
        this.crushT = 0.12;
        this.jibCrush(null, false);
      }
    }
  }

  private setDrop(d: number): void {
    const T = CRANES.tower;
    d = THREE.MathUtils.clamp(d, T.hookMin, T.hookMax);
    if (Math.abs(d - this.drop) < 1e-4 || !this.hook || !this.hookJoint) {
      this.drop = d;
      return;
    }
    this.drop = d;
    this.hookJoint = setRopeLength(this.ctx, this.hookJoint, d, this.trolleyBody, this.hook, ZERO, ZERO);
    this.hook.wakeUp();
  }

  /** Points along the jib → D01 crush (falling: what it sweeps; landed: the whole length, harder). */
  private jibCrush(_at: THREE.Vector3 | null, landed: boolean): void {
    const T = CRANES.tower;
    if (!this.crownOn) return;
    this.topMatrix(this.slew, _m);
    const dmg = this.ctx.damage;
    for (let i = 1; i <= 8; i++) {
      _p.set(0, 1.5, (i / 8) * T.jib).applyMatrix4(_m);
      if (!landed && _p.y > this.groundAt(_p.x, _p.z) + 40) continue;
      try {
        dmg?.apply({ position: _p, radius: 3.5, impulse: landed ? 70 : 40, kind: 'crush', source: 'cranes.jib', sourceRef: this, noDedupe: true });
      } catch {
        /* damage optional */
      }
      if (landed && i % 2 === 0) this.ctx.fx.dust(_p, 2.4, 0xd9d2c5);
    }
    if (landed) {
      thudSound(this.ctx, 1);
      this.ctx.cameraRig.shake(1, 0.8);
    }
  }

  private onFall(): void {
    this.falling = true;
    this.ctx.events.emit('toast', { text: '🏗️ The tower crane is coming down!' });
  }

  private onRestored(): void {
    this.falling = false;
    this.crushT = 0;
    this.poseTrolley(true);
    const h = this.hook;
    if (h) {
      h.setTranslation({ x: this.trolleyPos.x, y: this.trolleyPos.y - this.drop, z: this.trolleyPos.z }, true);
      h.setLinvel(ZERO, true);
      this.hookInterp.reset(h);
    }
  }

  postStep(): void {
    if (this.hook && this.sim) this.hookInterp.capture(this.hook);
  }

  update(_dt: number, alpha: number, draw: CraneDraw): void {
    const a = this.sim ? alpha : 1;
    const slew = this.prevSlew + wrap(this.slew - this.prevSlew) * a;
    const trolley = this.prevTrolley + (this.trolley - this.prevTrolley) * a;
    this.topMesh.visible = this.trolleyMesh.visible = this.crownOn;
    if (!this.crownOn) return;
    this.topMatrix(slew, _m);
    _m.decompose(this.topMesh.position, this.topMesh.quaternion, _s);
    _p.set(0, TROLLEY_Y, trolley).applyMatrix4(_m);
    this.trolleyMesh.position.copy(_p);
    this.trolleyMesh.quaternion.copy(this.topMesh.quaternion);
    const hook = this.hook;
    if (!hook) return;
    this.hookInterp.apply(_o, a);
    this.hookPos.copy(_o.position);
    _d.subVectors(this.hookPos, _p);
    const len = _d.length();
    if (len > 1e-3) _d.multiplyScalar(1 / len);
    else _d.set(0, -1, 0);
    // two falls of rope from the trolley to the hook block
    _p2.copy(_p).addScaledVector(_s.set(-_d.z, 0, _d.x).normalize(), 0.18);
    draw.cable(_p2, this.hookPos, 0.035);
    _p2.copy(_p).addScaledVector(_s, -0.18);
    draw.cable(_p2, this.hookPos, 0.035);
    draw.hook(this.hookPos, _d);
    // slings to the load
    const l = this.load;
    if (l && this.sling) {
      _p2.copy(this.hookPos).addScaledVector(_d, HOOK_BOTTOM);
      if (l.fleet) _o.position.copy(l.fleet.position);
      else l.interp?.apply(_o, a);
      const lb = _o.position;
      for (const k of [-1, 1]) {
        _s.set(k * 0.9, l.top - 0.3, 0).applyQuaternion(l.fleet ? _q.set(0, 0, 0, 1) : _o.quaternion).add(lb);
        draw.cable(_p2, _s, 0.03);
      }
    }
  }

  camPivot(out: THREE.Vector3): THREE.Vector3 {
    out.copy(this.trolleyMesh.position).lerp(this.hookPos, 0.5);
    out.y = Math.max(out.y, this.position.y + 12);
    return out.lerp(this.topMesh.position, 0.25);
  }

  viewYaw(): number {
    return this.yaw0 + this.slew;
  }

  camDist(): number {
    return CRANES.cam.towerDist;
  }

  // ─────────────────────────────── loads ───────────────────────────────
  /** V: release the load, or hook what is right under the hook. */
  primary(): string {
    if (this.load) return this.release(true);
    if (!this.alive) return 'error: the crane is down (damage restore)';
    const h = this.hook;
    if (!h) return 'error: no hook';
    const t = h.translation(_rt);
    const T = CRANES.tower;
    const l = this.host.loadsNear(t.x, t.y - HOOK_BOTTOM, t.z, T.grabR + 1) ?? this.carNear(t.x, t.y - HOOK_BOTTOM, t.z, T.grabR);
    if (!l) return 'error: nothing within 4 m of the hook (lower it onto a car, a block or a beam bundle)';
    this.attach(l);
    return `hooked the ${l.kind === 'car' ? l.fleet?.def.name ?? 'car' : l.kind === 'block' ? 'concrete block' : 'beam bundle'}`;
  }

  private carNear(x: number, y: number, z: number, r: number): Load | null {
    const fleet = this.ctx.fleet;
    if (!fleet) return null;
    const list: FleetVehicleHandle[] = [];
    fleet.near(_p.set(x, y, z), r + 2, list);
    let best: FleetVehicleHandle | null = null;
    let bd = Infinity;
    for (const v of list) {
      if (!v.body || !v.alive) continue;
      const d = v.position.distanceToSquared(_p);
      if (d < bd) {
        bd = d;
        best = v;
      }
    }
    return best ? this.carLoad(best) : null;
  }

  private carLoad(v: FleetVehicleHandle): Load | null {
    const fv = v as unknown as { unfreeze?(): void; pinned?: boolean };
    fv.unfreeze?.();
    if (!v.body) return null;
    return { kind: 'car', body: v.body, mesh: null, fleet: v, interp: null, top: 1.6, dropT: 0, prevVy: 0, fallFrom: 0 };
  }

  private attach(l: Load): void {
    const h = this.hook;
    if (!h) return;
    const T = CRANES.tower;
    const world = this.ctx.physics.world;
    if (l.fleet) (l.fleet as unknown as { pinned?: boolean }).pinned = true;
    l.dropT = 0;
    l.body.wakeUp();
    this.sling = world.createImpulseJoint(RAPIER.JointData.rope(T.sling, { x: 0, y: -HOOK_BOTTOM, z: 0 }, { x: 0, y: l.top, z: 0 }), h, l.body, true);
    this.load = l;
    this.lifts++;
    clankSound(this.ctx, 0.9);
  }

  private release(report: boolean): string {
    const l = this.load;
    const world = this.ctx.physics.world;
    if (this.sling && world.getImpulseJoint(this.sling.handle)) world.removeImpulseJoint(this.sling, true);
    this.sling = null;
    this.load = null;
    if (!l) return 'error: nothing on the hook';
    if (l.fleet) (l.fleet as unknown as { pinned?: boolean }).pinned = false;
    if (!world.getRigidBody(l.body.handle)) return 'released';
    const t = l.body.translation(_rt);
    l.fallFrom = t.y;
    l.dropT = 12;
    l.prevVy = 0;
    l.body.wakeUp();
    this.host.dropped(l);
    this.drops++;
    clankSound(this.ctx, 1.3);
    this.ctx.events.emit('cranes.cut', { position: new THREE.Vector3(t.x, t.y, t.z), speed: 0, kind: 'load' });
    const agl = t.y - this.groundAt(t.x, t.z);
    return report ? `released the ${l.kind} ${Math.round(agl)} m up` : 'released';
  }

  /** Agent: hook a car / block / bundle (spawned under the hook if none near) and hoist it to the top. */
  lift(what: string): string {
    if (!this.alive) return 'error: the crane is down (damage restore)';
    if (this.load) this.release(false);
    const ctx = this.ctx;
    const T = CRANES.tower;
    this.poseTrolley(true);
    const tx = this.trolleyPos.x, tz = this.trolleyPos.z;
    const g = this.groundAt(tx, tz);
    let l: Load | null = null;
    if (what === 'block' || what === 'bundle') {
      l = this.host.loadsNear(tx, g + 1, tz, 30) ?? this.host.makeLoad(what, tx, g + 1.2, tz, this.yaw0 + this.slew);
    } else {
      const list: FleetVehicleHandle[] = [];
      ctx.fleet?.near(_p.set(tx, g, tz), 45, list);
      let best: FleetVehicleHandle | null = null;
      let bd = Infinity;
      for (const v of list) {
        if (!v.body || !v.alive || v.def.cls === 'bike') continue;
        const d = v.position.distanceToSquared(_p);
        if (d < bd) {
          bd = d;
          best = v;
        }
      }
      best ??= ctx.fleet?.spawn('sedan', { position: { x: tx, y: g + 0.6, z: tz }, yaw: this.yaw0 + this.slew }, { ai: 'none' }) ?? null;
      if (best) l = this.carLoad(best);
    }
    if (!l) return `error: no ${what} to lift`;
    // bring the load under the hook (on the ground), the hook down onto it
    const lb = l.body;
    lb.setTranslation({ x: tx, y: g + (l.kind === 'car' ? 0.4 : 1.0), z: tz }, true);
    lb.setLinvel(ZERO, true);
    lb.setAngvel(ZERO, true);
    l.interp?.reset(lb);
    const hookY = g + (l.kind === 'car' ? 0.4 : 1.0) + l.top + T.sling - 0.4 + HOOK_BOTTOM;
    this.setDrop(this.trolleyPos.y - hookY);
    const h = this.hook;
    if (h) {
      h.setTranslation({ x: tx, y: hookY, z: tz }, true);
      h.setLinvel(ZERO, true);
      this.hookInterp.reset(h);
    }
    this.attach(l);
    this.dropTarget = T.hookMin;
    this.fast = true;
    return `hooked the ${l.kind === 'car' ? l.fleet?.def.name ?? 'car' : l.kind}: hoisting it ${Math.round(this.trolleyPos.y - g - T.hookMin - 5)} m up (≈ ${Math.round((this.drop - T.hookMin) / (T.hookRate * 3))} s), then crane drop`;
  }

  setSim(on: boolean): void {
    if (this.sim === on) return;
    this.sim = on;
    const w = this.ctx.physics.world;
    if (this.hook && w.getRigidBody(this.hook.handle)) this.hook.setEnabled(on);
  }

  originShift(dx: number, dz: number): void {
    this.position.x -= dx;
    this.position.z -= dz;
    const e = this.crownM.elements;
    e[12] -= dx;
    e[14] -= dz;
    this.prevCrown.x -= dx;
    this.prevCrown.z -= dz;
    this.trolleyPos.x -= dx;
    this.trolleyPos.z -= dz;
    this.hookPos.x -= dx;
    this.hookPos.z -= dz;
  }

  aimAt(x: number, _y: number, z: number): void {
    const T = CRANES.tower;
    const dx = x - this.position.x, dz = z - this.position.z;
    this.aimYaw = Math.atan2(dx, dz);
    this.trolleyTarget = THREE.MathUtils.clamp(Math.sqrt(dx * dx + dz * dz), T.trolleyMin, T.jib - 2);
  }

  cableTo(len: number): void {
    this.dropTarget = len;
  }

  pumpFor(): void {
    /* the tower has no pump */
  }

  explode(): void {
    // a charge at a third of the mast: everything above falls
    this.col?.breakSegment(Math.floor(CRANES.tower.segs / 3));
  }

  restore(): void {
    this.col?.restore();
    if (!this.col) this.crownFallback();
    this.onRestored();
  }

  remove(): void {
    if (this.load) this.release(false);
    const w = this.ctx.physics.world;
    this.col?.unregister();
    this.col = null;
    if (this.hook && w.getRigidBody(this.hook.handle)) this.ctx.physics.removeBody(this.hook);
    this.hook = null;
    if (w.getRigidBody(this.trolleyBody.handle)) this.ctx.physics.removeBody(this.trolleyBody);
    for (const c of this.segCols) if (w.getCollider(c.handle)) w.removeCollider(c, false);
    this.segCols.length = 0;
    for (const m of [this.mast, this.topMesh, this.trolleyMesh, this.footing]) m.removeFromParent();
    this.mast.dispose();
  }

  stats(): Record<string, unknown> {
    return {
      kind: 'tower', id: this.id, alive: this.alive, slewDeg: Math.round(wrap(this.yaw0 + this.slew) / D2R),
      trolley: Math.round(this.trolley), drop: Math.round(this.drop), hookAgl: Math.round(this.hookPos.y - this.groundAt(this.hookPos.x, this.hookPos.z)),
      load: this.load ? this.load.kind : null, lifts: this.lifts, drops: this.drops,
    };
  }

  exitPoint(out: THREE.Vector3): number {
    out.set(this.position.x + Math.cos(this.yaw0) * 5, this.position.y, this.position.z - Math.sin(this.yaw0) * 5);
    return this.yaw0;
  }
}
