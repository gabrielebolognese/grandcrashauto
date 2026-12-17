import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { JunkHost } from '../../vehicle/junkHook';
import { JUNK } from './config';
import { physicsDef, type JunkBuild, type JunkDef, type JunkLayout } from './Build';
import { JunkVisual } from './Visual';
import { balloonPop, type Loose, type LooseParts, type LooseOpts } from './Loose';
import type { JunkSound } from './sound';
import type { Wrecker } from '../absurd/Wrecker';
import type { ExplodedOverlay } from './Exploded';

/**
 * T6-N15 · One Junkworks machine driven by PlayerVehicle (it is the vehicle's JunkHost). Per physics step, BEFORE the
 * vehicle steps: thrust (jets / rockets on Shift, propellers on the throttle) at each part's own point (asymmetric
 * builds yaw), wing lift ∝ v² with stall, spoiler downforce, balloons, the drag chute (ALT in the air), the magnet
 * (hold ALT), skid steer for builds without a steerable wheel, the horn. Bolts: contact force events on a part's
 * collider accumulate impulse (N·s, 0.3 s decay) + D01 blasts nearby; over the bolt strength the part tears off: its
 * collider disabled, its triangles collapsed, a loose body spawned with its velocity, mass / COM / power recomputed.
 */

export interface MachineShared {
  ctx: GameContext;
  loose: LooseParts;
  sound: JunkSound;
  wrecker: Wrecker;
  overlay: ExplodedOverlay;
  /** the machine is gone (despawn) */
  gone(m: Machine): void;
}

const _q = new THREE.Quaternion();
const _pq = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _r = new THREE.Vector3();
const _n = new THREE.Vector3();
const _f = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rt2 = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _av = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _imp = { x: 0, y: 0, z: 0 };
const _pt = { x: 0, y: 0, z: 0 };
const UP = new THREE.Vector3(0, 1, 0);
const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Y = new THREE.Vector3(0, 1, 0);
const AXIS_Z = new THREE.Vector3(0, 0, 1);
const NEG_Z = new THREE.Vector3(0, 0, -1);
const _cars: unknown[] = [];

export class Machine implements JunkHost {
  readonly visual: JunkVisual;
  readonly def: JunkDef;
  body: RAPIER.RigidBody | null = null;
  private cols: (RAPIER.Collider | null)[] = [];
  private colPart = new Map<number, number>();
  /** 1 = still bolted on */
  readonly on: Uint8Array;
  readonly stress: Float32Array;
  readonly burn: Float32Array;
  private hitCd: Float32Array;
  private wheelPart: Int16Array;
  /** per part: the wheel / track parts bolted to it (they share its contact impulse: wheels have no collider) */
  private wheelNbr: number[][] = [];
  private queue: number[] = [];
  /** T6-N15-b: balloons that touched something (popped next step: contacts arrive inside the physics drain) */
  private pops: number[] = [];
  popped = 0;
  /** skid steer: wheel span along z (m) and mean grip of the wheel rays */
  private skidSpan = 1;
  private skidGrip = 1;
  private hits: { part: number; force: number; other: number }[] = [];
  private enabledCols = 0;
  boosting = false;
  detached = 0;
  /** exploded view: REAL seconds left (−1 = not running) */
  explodeT = -1;
  private allowExplode = false;
  private chuteOpen = false;
  private chuteK = 0;
  private altWas = false;
  private hornOn = false;
  readonly ballPart: number;
  private readonly ballTip = new THREE.Vector3();
  private ballLinks = 2;
  /** thrust actually applied last step (N) */
  thrustNow = 0;
  sawLevel = 0;
  private magnetT = 0;
  private magnetHits: number[] = [];
  readonly name: string;
  /** `junk boost s` (the system sets it), the phone ALT button */
  forceBoost = false;
  touchAlt = false;
  /** the build has an ALT part (ball, chute, magnet) */
  readonly hasAlt: boolean;

  constructor(private S: MachineShared, readonly build: JunkBuild, readonly L: JunkLayout) {
    this.name = build.name;
    this.visual = new JunkVisual(L);
    this.def = physicsDef(L);
    const n = L.parts.length;
    this.on = new Uint8Array(n).fill(1);
    this.stress = new Float32Array(n);
    this.burn = new Float32Array(n);
    this.hitCd = new Float32Array(n);
    this.wheelPart = new Int16Array(L.wheels.length).fill(-1);
    for (let i = 0; i < n; i++) for (const w of L.parts[i].wheels) this.wheelPart[w] = i;
    for (let i = 0; i < n; i++) {
      const a = L.parts[i].placed;
      const list: number[] = [];
      if (L.parts[i].collider >= 0)
        for (let j = 0; j < n; j++) {
          if (!L.parts[j].wheels.length) continue;
          const b = L.parts[j].placed;
          let ok = true;
          for (let k = 0; k < 3 && ok; k++) if (a.min[k] > b.min[k] + b.ext[k] || b.min[k] > a.min[k] + a.ext[k]) ok = false;
          if (ok) list.push(j);
        }
      this.wheelNbr.push(list);
    }
    this.refill();
    let z0 = Infinity, z1 = -Infinity, g = 0;
    for (const w of L.wheels) (z0 = Math.min(z0, w.pos.z)), (z1 = Math.max(z1, w.pos.z)), (g += w.grip);
    this.skidSpan = Number.isFinite(z0) ? Math.max(1, z1 - z0 + 0.6) : 1;
    this.skidGrip = L.wheels.length ? g / L.wheels.length : 1;
    this.hasAlt = L.parts.some((lp) => lp.placed.def.kind === 'ball' || lp.placed.def.kind === 'chute' || lp.placed.def.kind === 'magnet');
    // the wrecking ball hangs from the farthest boom tip (else the first mast's top, a little forward)
    let ball = -1;
    for (let i = 0; i < n; i++) if (L.parts[i].placed.def.kind === 'ball') (ball = ball < 0 ? i : ball);
    this.ballPart = ball;
    if (ball >= 0) {
      const mp = L.parts[ball];
      this.ballTip.set(mp.pos.x, mp.pos.y + mp.half.y, mp.pos.z + mp.half.z + 0.6);
      let far = -1;
      for (const lp of L.parts) {
        if (lp.placed.def.kind !== 'boom') continue;
        for (const s of [-1, 1]) {
          _a.set(lp.half.x * (lp.half.x > lp.half.z ? s : 0), 0, lp.half.z * (lp.half.z >= lp.half.x ? s : 0)).add(lp.pos);
          const d = _a.x * _a.x + _a.z * _a.z;
          if (d > far) {
            far = d;
            this.ballTip.set(_a.x, lp.pos.y - lp.half.y, _a.z);
          }
        }
      }
      const B = configBall();
      this.ballLinks = Math.max(2, Math.min(JUNK.ballLinks, Math.floor((this.ballTip.y - B.radius - 0.5) / B.linkLen)));
    }
  }

  private refill(): void {
    for (let i = 0; i < this.L.parts.length; i++) this.burn[i] = this.L.parts[i].placed.def.kind === 'rocket' ? JUNK.rocketBurn : 0;
  }

  get alive(): boolean {
    return !!this.body && (this.S.ctx.vehicle as { junk?: unknown }).junk === this;
  }

  // ─────────────────────────── JunkHost ───────────────────────────
  attached(body: RAPIER.RigidBody, colliders: RAPIER.Collider[]): void {
    this.body = body;
    this.cols = colliders.slice();
    this.colPart.clear();
    this.enabledCols = 0;
    for (let i = 0; i < this.L.parts.length; i++) {
      const lp = this.L.parts[i];
      if (lp.collider < 0) continue;
      const c = this.cols[lp.collider];
      if (!c) continue;
      this.colPart.set(c.handle, i);
      this.enabledCols++;
      // T6-N15-b: balloons report (almost) every touch: they pop
      if (lp.placed.def.kind === 'balloon') c.setContactForceEventThreshold(JUNK.balloonPopForce);
    }
    if (this.ballPart >= 0) this.S.wrecker.attach(body, 1, this.ballTip, this.ballLinks);
    this.S.ctx.events.emit('junkworks.built', { parts: this.L.parts.length, mass: Math.round(this.L.mass) });
  }

  explode(): boolean {
    if (this.allowExplode) return false;
    if (this.explodeT >= 0) return true;
    this.startExplodedView();
    return true;
  }

  repair(): void {
    const ctx = this.S.ctx;
    this.on.fill(1);
    this.stress.fill(0);
    this.hitCd.fill(0);
    this.queue.length = 0;
    this.pops.length = 0;
    this.popped = 0;
    this.hits.length = 0;
    this.refill();
    this.detached = 0;
    this.enabledCols = 0;
    for (let k = 0; k < this.cols.length; k++) {
      const c = this.cols[k];
      if (c && ctx.physics.world.getCollider(c.handle)) {
        c.setEnabled(true);
        this.enabledCols++;
      }
    }
    this.visual.showAll();
    this.recompute();
    this.endExplodedView(false);
    this.S.overlay.clear();
    this.allowExplode = false;
    this.chuteOpen = false;
    this.chuteK = 0;
    this.S.loose.clear();
    if (this.ballPart >= 0 && this.body) this.S.wrecker.attach(this.body, 1, this.ballTip, this.ballLinks);
  }

  wheelOff(i: number, velocity: THREE.Vector3 | null): void {
    const part = this.wheelPart[i] ?? -1;
    if (part >= 0) this.detach(part, velocity, null, true);
  }

  despawn(): void {
    this.endExplodedView(false);
    this.S.wrecker.remove();
    this.S.sound.stopAll();
    this.body = null;
    this.S.gone(this);
  }

  // ─────────────────────────── bolts ───────────────────────────
  /** contact on one of OUR part colliders (from the system's contact listener: queued, handled next step) */
  onContact(handle: number, force: number, other: number): boolean {
    const i = this.colPart.get(handle);
    if (i === undefined || !this.on[i]) return false;
    const dt = this.S.ctx.physics.dt;
    const k = this.L.parts[i].placed.def.kind;
    if (k === 'balloon') {
      if (force >= JUNK.balloonPopForce && this.pops.length < 16) this.pops.push(i);
      return true;
    }
    this.stress[i] += force * dt;
    if ((k === 'ram' || k === 'saw' || k === 'spikes' || k === 'plow') && this.hits.length < 16) this.hits.push({ part: i, force, other });
    if (this.stress[i] > this.boltOf(i)) this.queue.push(i);
    for (const w of this.wheelNbr[i]) {
      if (!this.on[w]) continue;
      this.stress[w] += force * dt * 0.6;
      if (this.stress[w] > this.boltOf(w)) this.queue.push(w);
    }
    return true;
  }

  private boltOf(i: number): number {
    return this.L.parts[i].placed.def.bolt * JUNK.boltScale;
  }

  /** A D01 blast near the machine: every part gets its share (falloff by distance). */
  onBlast(at: THREE.Vector3, radius: number, impulse: number): void {
    const b = this.body;
    if (!b || this.explodeT >= 0) return;
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    for (let i = 0; i < this.L.parts.length; i++) {
      if (!this.on[i]) continue;
      _p.copy(this.L.parts[i].pos).applyQuaternion(_q);
      _p.x += t.x;
      _p.y += t.y;
      _p.z += t.z;
      const d = _p.distanceTo(at);
      if (d > radius * 1.2) continue;
      const f = 1 - d / (radius * 1.2);
      if (this.L.parts[i].placed.def.kind === 'balloon') {
        if (this.pops.length < 16) this.pops.push(i);
        continue;
      }
      this.stress[i] += impulse * f * JUNK.blastToBolt * 1000;
      if (this.stress[i] > this.boltOf(i)) this.queue.push(i);
    }
  }

  /** World pose of part i (LOCAL scene coords) from the chassis. */
  partPose(i: number, pos: THREE.Vector3, quat?: THREE.Quaternion): boolean {
    const b = this.body;
    if (!b) return false;
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    _pq.set(r.x, r.y, r.z, r.w);
    pos.copy(this.L.parts[i].pos).applyQuaternion(_pq);
    pos.x += t.x;
    pos.y += t.y;
    pos.z += t.z;
    if (quat) quat.copy(_pq).multiply(this.L.parts[i].quat);
    return true;
  }

  /**
   * Tear part i off. `vel` / `ang` = its start velocity (else the chassis velocity at that point + a kick). `force` =
   * even the last collider (the exploded view). Wheels go through PlayerVehicle.wheelOff (it stubs the raycast wheel).
   */
  detach(i: number, vel: THREE.Vector3 | null = null, ang: THREE.Vector3 | null = null, force = false, burnOverride = -1, fuseOverride = -1): Loose | null {
    const ctx = this.S.ctx;
    const b = this.body;
    if (!b || !this.on[i]) return null;
    const lp = this.L.parts[i];
    const d = lp.placed.def;
    if (lp.collider >= 0 && this.enabledCols <= 1 && !force) return null; // the last bolt holds the frame
    this.on[i] = 0;
    this.detached++;
    if (lp.wheels.length) {
      const pv = ctx.vehicle as unknown as { wheelOff?(i: number): boolean };
      for (const w of lp.wheels) pv.wheelOff?.(w);
    }
    if (lp.collider >= 0) {
      const c = this.cols[lp.collider];
      if (c && ctx.physics.world.getCollider(c.handle)) c.setEnabled(false);
      this.enabledCols--;
    }
    this.visual.hidePart(i);
    // pose + velocity
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    this.partPose(i, pos, quat);
    const t = b.translation(_rt);
    const lv = b.linvel(_lv);
    const av = b.angvel(_av);
    _w.set(av.x, av.y, av.z);
    _r.set(pos.x - t.x, pos.y - t.y, pos.z - t.z);
    const v = vel ? vel.clone() : new THREE.Vector3(lv.x, lv.y, lv.z).add(_v.crossVectors(_w, _r));
    if (!vel) {
      _a.copy(_r).setY(0);
      if (_a.lengthSq() < 1e-3) _a.set(Math.random() - 0.5, 0, Math.random() - 0.5);
      v.addScaledVector(_a.normalize(), 1.5 + Math.random() * 2.5);
      v.y += 1 + Math.random() * 2;
    }
    const w = ang ? ang.clone() : _w.clone().add(new THREE.Vector3((Math.random() - 0.5) * 4, (Math.random() - 0.5) * 4, (Math.random() - 0.5) * 4));
    if (d.kind === 'wheel') {
      // it keeps rolling: spin about its axle with the ground speed
      _a.copy(AXIS_X).applyQuaternion(quat);
      w.addScaledVector(_a, (v.length() / Math.max(0.2, d.radius ?? 0.4)) * (v.dot(_b.set(0, 0, 1).applyQuaternion(quat)) >= 0 ? 1 : -1));
    }
    const burn = burnOverride >= 0 ? burnOverride : d.kind === 'rocket' ? Math.min(5, this.burn[i]) : d.kind === 'jet' ? (this.boosting ? 3 + Math.random() * 3 : 0) : 0;
    const o: LooseOpts = { def: d, pos, quat, vel: v, ang: w, burn, fuse: fuseOverride >= 0 ? fuseOverride : d.kind === 'tank' ? 0.6 : -1 };
    const loose = this.S.loose.spawn(o);
    this.burn[i] = 0;
    if (i === this.ballPart) this.S.wrecker.cutChain();
    this.recompute();
    const speed = v.length();
    ctx.events.emit('junkworks.detach', { part: d.id, speed });
    ctx.events.emit('partDetached', { part: `junk.${d.id}`, position: pos });
    if (this.explodeT < 0) {
      this.S.sound.tear(Math.min(1.4, 0.5 + d.mass / 800));
      try {
        ctx.fx.sparks(pos, _n.set(0, 1, 0), Math.min(1.5, 0.5 + d.mass / 600));
        if (d.mass > 300) ctx.cameraRig.shake(Math.min(0.5, d.mass / 3000), 0.3);
      } catch {
        /* fx / camera not ready */
      }
    }
    return loose;
  }

  /** Queue every attached balloon to pop (next step). */
  popAllBalloons(): number {
    let n = 0;
    for (let i = 0; i < this.L.parts.length; i++) if (this.on[i] && this.L.parts[i].placed.def.kind === 'balloon' && this.pops.length < 16) (this.pops.push(i), n++);
    return n;
  }

  /** T6-N15-b · A balloon pops: gone (no loose body), its lift with it, shreds + a bang. */
  private pop(i: number): void {
    const ctx = this.S.ctx;
    const b = this.body;
    if (!b || !this.on[i]) return;
    const lp = this.L.parts[i];
    if (lp.collider >= 0 && this.enabledCols <= 1) return; // a balloon-only build keeps its last one
    this.on[i] = 0;
    this.detached++;
    this.popped++;
    if (lp.collider >= 0) {
      const c = this.cols[lp.collider];
      if (c && ctx.physics.world.getCollider(c.handle)) c.setEnabled(false);
      this.enabledCols--;
    }
    this.visual.hidePart(i);
    this.recompute();
    this.partPose(i, _p);
    _p.y += lp.half.y * 0.3;
    const lv = b.linvel(_lv);
    balloonPop(ctx, _p, _v.set(lv.x, lv.y, lv.z), this.S.sound);
  }

  /** Mass, COM and power of what is still bolted on (PlayerVehicle re-resolves its params every step). */
  private recompute(): void {
    let m = 0, torque = 0, top = 0;
    _a.set(0, 0, 0);
    for (let i = 0; i < this.L.parts.length; i++) {
      if (!this.on[i]) continue;
      const lp = this.L.parts[i];
      m += lp.mass;
      _a.addScaledVector(lp.pos, lp.mass);
      if (lp.placed.def.kind === 'engine') (torque += lp.placed.def.torque ?? 0), (top += lp.placed.def.topKmh ?? 0);
    }
    const d = this.def;
    const mass = Math.max(150, m);
    if (m > 0) _a.multiplyScalar(1 / m);
    d.mass = mass;
    d.handling.comH = Math.max(0.2, _a.y);
    d.comZ = _a.z;
    const tons = mass / 1000;
    d.engine.torquePerT = JUNK.baseTorquePerT + torque / tons;
    d.engine.topKmh = Math.min(330, JUNK.baseTopKmh + top);
  }

  // ─────────────────────────── per step ───────────────────────────
  fixedUpdate(dt: number): void {
    const ctx = this.S.ctx;
    const b = this.body;
    if (!b || !this.alive) return;
    // queued tears / weapon hits (contact events arrive inside the physics drain)
    while (this.pops.length) this.pop(this.pops.pop()!);
    while (this.queue.length) this.detach(this.queue.pop()!);
    for (const h of this.hits) this.weaponHit(h.part, h.force);
    this.hits.length = 0;
    const decay = Math.exp(-dt / Math.max(0.02, JUNK.boltDecay));
    for (let i = 0; i < this.stress.length; i++) {
      this.stress[i] *= decay;
      if (this.hitCd[i] > 0) this.hitCd[i] -= dt;
    }
    const vs = ctx.vehicle.state;
    const inp = ctx.input.state;
    const driven = ctx.game.mode === 'car' && !vs.exploded && this.explodeT < 0;
    this.boosting = driven && (!!inp.turbo || this.forceBoost);
    const throttle = driven ? inp.throttle - inp.brake * 0.4 : 0;
    const alt = driven && (ctx.input.held('weapon.alt') || this.touchAlt);
    const altPress = alt && !this.altWas;
    this.altWas = alt;
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    const lv = b.linvel(_lv);
    _v.set(lv.x, lv.y, lv.z);
    const av = b.angvel(_av);
    _w.set(av.x, av.y, av.z);
    const speed = _v.length();
    let grounded = false;
    for (const w of vs.wheels) if (w.contact) (grounded = true);
    let thrust = 0, rocketOn = 0, jetOn = 0, propLvl = 0, props = 0;
    const fadeV = speed / Math.max(10, JUNK.thrustFadeSpeed);
    const fade = Math.max(0, 1 - fadeV * fadeV);
    const L = this.L;
    const th = this.visual.thrusters;
    for (const x of th) x.power = 0;
    for (let i = 0; i < L.parts.length; i++) {
      if (!this.on[i]) continue;
      const lp = L.parts[i];
      const d = lp.placed.def;
      const k = d.kind;
      if (k !== 'jet' && k !== 'rocket' && k !== 'prop' && k !== 'wing' && k !== 'spoiler' && k !== 'balloon' && k !== 'chute' && k !== 'magnet' && k !== 'horn') continue;
      // part point (world) + its axes
      _p.copy(lp.pos).applyQuaternion(_q);
      _p.x += t.x;
      _p.y += t.y;
      _p.z += t.z;
      _pt.x = _p.x;
      _pt.y = _p.y;
      _pt.z = _p.z;
      _pq.copy(_q).multiply(lp.quat);
      if (k === 'jet' || k === 'rocket' || k === 'prop') {
        let F = 0;
        if (k === 'jet') {
          F = this.boosting ? d.thrust ?? 0 : 0;
          if (F) jetOn++;
          this.setPower(th, i, this.boosting ? 1 : driven ? 0.12 : 0);
        } else if (k === 'rocket') {
          if (this.boosting && this.burn[i] > 0) {
            this.burn[i] -= dt;
            F = d.thrust ?? 0;
            rocketOn++;
            this.setPower(th, i, 1);
          }
        } else {
          const pk = Math.max(-0.5, Math.min(1, throttle + (this.boosting ? 0.5 : 0)));
          F = (d.thrust ?? 0) * pk;
          for (const sp of this.visual.spinners) if (sp.part === i) sp.speed = 8 + Math.abs(pk) * 70;
          if (driven) (props++, (propLvl = Math.max(propLvl, Math.abs(pk))));
        }
        if (F !== 0) {
          F *= JUNK.thrustScale * fade;
          thrust += Math.abs(F);
          _f.copy(AXIS_Z).applyQuaternion(_pq).multiplyScalar(F * dt);
          _imp.x = _f.x;
          _imp.y = _f.y;
          _imp.z = _f.z;
          b.applyImpulseAtPoint(_imp, _pt, true);
        }
      } else if (k === 'wing' || k === 'spoiler') {
        _n.copy(AXIS_Y).applyQuaternion(_pq);
        _f.copy(AXIS_Z).applyQuaternion(_pq);
        const vf = _v.dot(_f), vn = _v.dot(_n);
        if (vf < 3) continue;
        let F: number;
        if (k === 'wing') {
          const aoa = Math.atan2(-vn, vf);
          let cl = Math.max(-1.2, Math.min(1.2, 2 * Math.PI * (aoa + JUNK.wingIncidence)));
          if (Math.abs(aoa) > JUNK.wingStall) cl *= 0.25;
          F = JUNK.wingLift * (d.area ?? 2) * vf * vf * cl;
          // induced drag
          _a.copy(_v).multiplyScalar(-0.05 * Math.abs(F) / Math.max(1, speed) * dt);
          _imp.x = _a.x;
          _imp.y = _a.y;
          _imp.z = _a.z;
          b.applyImpulse(_imp, true);
        } else F = -JUNK.spoilerDown * vf * vf;
        _n.multiplyScalar(F * dt);
        _imp.x = _n.x;
        _imp.y = _n.y;
        _imp.z = _n.z;
        b.applyImpulseAtPoint(_imp, _pt, true);
      } else if (k === 'balloon') {
        _imp.x = 0;
        _imp.y = JUNK.balloonLift * dt;
        _imp.z = 0;
        b.applyImpulseAtPoint(_imp, _pt, true);
      } else if (k === 'chute') {
        if (altPress) this.chuteOpen = !this.chuteOpen && (!grounded || speed > 20);
        if (this.chuteOpen && speed < 3) this.chuteOpen = false;
        this.chuteK += ((this.chuteOpen ? 1 : 0) - this.chuteK) * Math.min(1, dt * (this.chuteOpen ? 3 : 6));
        if (this.chuteK > 0.05 && speed > 1) {
          const F = JUNK.chuteDrag * this.chuteK * speed * speed;
          _a.copy(_v).multiplyScalar(-F / speed * dt);
          _imp.x = _a.x;
          _imp.y = _a.y;
          _imp.z = _a.z;
          b.applyImpulseAtPoint(_imp, _pt, true);
        }
        this.visual.chuteOpen = this.chuteK;
        if (this.chuteK > 0.05 && this.visual.chute && speed > 1) {
          // the canopy (built along −Z) trails down the airflow: −v in the chassis frame
          _pq.copy(_q).invert();
          _a.copy(_v).multiplyScalar(-1 / speed).applyQuaternion(_pq);
          this.visual.chute.quaternion.setFromUnitVectors(NEG_Z, _a);
        }
      } else if (k === 'magnet') {
        if (alt) this.magnet(_p, dt);
      } else if (k === 'horn') {
        const h = driven && inp.horn;
        if (h !== this.hornOn) {
          this.hornOn = h;
          this.S.sound.setHorn(h, (d.pitch ?? 330) * (lp.placed.def.size[2] > 1 ? 1 : 1.4));
        }
      }
    }
    this.thrustNow = thrust;
    // ALT: the wrecking ball swings
    if (altPress && this.ballPart >= 0 && this.on[this.ballPart]) this.S.wrecker.swing();
    // skid steer: no steerable wheel (tracks, monowheels): yaw by torque while something touches the ground
    if (L.skidSteer && driven && grounded) {
      // yaw-rate controller that also beats the tyres' scrub torque (the raycast wheels' side friction fights any
      // spin up to grip × load): impulse = I × Δω (capped at skidSteer) + the scrub share while steering
      _n.copy(UP).applyQuaternion(_q);
      const topV = Math.max(5, (this.def.engine.topKmh ?? 100) / 3.6);
      const want = -inp.steer * JUNK.skidRate * (1 - 0.4 * Math.min(1, speed / topV));
      const now = _w.dot(_n);
      const err = want - now;
      const len = Math.max(1, L.max.z - L.min.z), wid = Math.max(1, L.max.x - L.min.x);
      const I = (this.def.mass * (len * len + wid * wid)) / 12;
      let dL = I * Math.max(-JUNK.skidSteer * dt, Math.min(JUNK.skidSteer * dt, err));
      if (Math.abs(inp.steer) > 0.05) {
        const scrub = JUNK.skidScrub * this.skidGrip * this.def.mass * 9.81 * (this.skidSpan / 4) * dt;
        dL += scrub * Math.max(-1, Math.min(1, err / 0.25));
      }
      _n.multiplyScalar(dL);
      _imp.x = _n.x;
      _imp.y = _n.y;
      _imp.z = _n.z;
      b.applyTorqueImpulse(_imp, true);
    }
    this.sawLevel = 0;
    for (const sp of this.visual.spinners) if (this.L.parts[sp.part].placed.def.kind === 'saw' && this.on[sp.part]) this.sawLevel = Math.max(this.sawLevel, 0.25);
    this.S.sound.levels(jetOn ? 1 : this.hasKind('jet') && driven ? 0.15 : 0, rocketOn ? 1 : 0, this.sawLevel, props ? 0.18 + propLvl * 0.82 : 0, props);
  }

  private hasKind(kind: string): boolean {
    for (let i = 0; i < this.L.parts.length; i++) if (this.on[i] && this.L.parts[i].placed.def.kind === kind) return true;
    return false;
  }

  private setPower(th: JunkVisual['thrusters'], part: number, p: number): void {
    for (const x of th) if (x.part === part) x.power = Math.max(x.power, p);
  }

  /** Ram / saw / spikes / plough contact: D01 damage at the part's face, rate-limited per part. */
  private weaponHit(i: number, force: number): void {
    const ctx = this.S.ctx;
    if (this.hitCd[i] > 0 || !this.on[i]) return;
    const lp = this.L.parts[i];
    const d = lp.placed.def;
    const mass = Math.max(150, this.def.mass);
    const dv = (force * ctx.physics.dt) / mass;
    const at = new THREE.Vector3();
    const q = new THREE.Quaternion();
    if (!this.partPose(i, at, q)) return;
    _f.copy(AXIS_Z).applyQuaternion(q);
    at.addScaledVector(_f, lp.half.z);
    const lv = this.body!.linvel(_lv);
    const vel = new THREE.Vector3(lv.x, lv.y, lv.z);
    const speed = vel.length();
    this.hitCd[i] = d.kind === 'saw' ? 0.1 : 0.15;
    if (d.kind === 'saw') {
      if (speed < 2) return;
      ctx.damage?.apply({ position: at, radius: 2.2, impulse: 30, damage: JUNK.sawDamage * (speed > JUNK.sawSplitSpeed ? 2 : 1), kind: 'impact', source: 'junkworks.saw', sourceRef: ctx.vehicle, velocity: vel, falloff: 'smooth' });
      if (speed > JUNK.sawSplitSpeed) this.sawSplit(at, vel);
      this.sawLevel = 1;
      try {
        ctx.fx.sparks(at, _f, 1.4);
      } catch {
        /* fx */
      }
      return;
    }
    const k = d.kind === 'ram' ? JUNK.ramK : d.kind === 'plow' ? 1.2 : 1;
    const imp = Math.min(160, dv * 8 * k + speed * k);
    if (imp < 6) return;
    ctx.damage?.apply({ position: at, radius: d.kind === 'plow' ? 3 : 2.2, impulse: imp, kind: 'impact', source: `junkworks.${d.id}`, sourceRef: ctx.vehicle, velocity: vel, falloff: 'smooth' });
    if (d.kind === 'ram' && imp > 30) {
      try {
        ctx.cameraRig.shake(Math.min(0.6, imp / 200), 0.35);
        ctx.fx.sparks(at, _f, 1.2);
      } catch {
        /* fx */
      }
    }
  }

  /** V05: a fleet car the blade meets fast enough is cut in two (FleetSystem.damage2.split, duck-typed). */
  private sawSplit(at: THREE.Vector3, vel: THREE.Vector3): void {
    const fs = this.S.ctx.fleet as unknown as { near?(c: THREE.Vector3, r: number, out: unknown[]): number; damage2?: { split(v: unknown, away: THREE.Vector3 | null): boolean } } | undefined;
    if (!fs?.near || !fs.damage2) return;
    const n = fs.near(at, 2.8, _cars);
    for (let k = 0; k < n; k++) {
      const v = _cars[k] as { alive?: boolean };
      if (!v?.alive) continue;
      try {
        if (fs.damage2.split(v, _a.copy(vel).normalize())) {
          this.S.sound.tear(1.3);
          this.S.ctx.cameraRig.shake(0.3, 0.3);
          break;
        }
      } catch {
        /* a car that cannot split */
      }
    }
    _cars.length = 0;
  }

  /** Hold ALT: pull dynamic things near the magnet toward it (10 Hz query, impulses every step). */
  private magnet(at: THREE.Vector3, dt: number): void {
    const ctx = this.S.ctx;
    const world = ctx.physics.world;
    this.magnetT -= dt;
    if (this.magnetT <= 0) {
      this.magnetT = 0.1;
      this.magnetHits.length = 0;
      const R = JUNK.magnetRadius;
      ctx.physicsBudget.thawNear(at.x, at.y, at.z, R);
      const hits = this.magnetHits;
      const self = this.body;
      world.intersectionsWithShape({ x: at.x, y: at.y, z: at.z }, { x: 0, y: 0, z: 0, w: 1 }, ballShape(R), (c) => {
        const pb = c.parent();
        if (pb && pb !== self && pb.isDynamic() && hits.length < 12) hits.push(pb.handle);
        return true;
      });
    }
    for (const h of this.magnetHits) {
      const pb = world.getRigidBody(h);
      if (!pb) continue;
      const pt = pb.translation(_rt2);
      _a.set(at.x - pt.x, at.y - 0.6 - pt.y, at.z - pt.z);
      const d = _a.length();
      if (d < 0.5) continue;
      const m = Math.min(pb.mass(), 4000);
      const F = Math.min(JUNK.magnetForce, (JUNK.magnetForce * m) / 2000) / Math.max(1, d * 0.5);
      _a.multiplyScalar((F * dt) / d);
      _imp.x = _a.x;
      _imp.y = _a.y;
      _imp.z = _a.z;
      pb.applyImpulse(_imp, true);
    }
  }

  // ─────────────────────────── exploded view ───────────────────────────
  private startExplodedView(): void {
    const ctx = this.S.ctx;
    const b = this.body;
    if (!b) return;
    this.explodeT = JUNK.explodeHold;
    ctx.game.holdTimeScale('junkworks.explode', JUNK.explodeSlow);
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    const lv = b.linvel(_lv);
    // the frame (first collider) stays: the chassis, the leader lines' anchor
    let frame = -1;
    for (let i = 0; i < this.L.parts.length; i++) if (this.L.parts[i].collider === 0) frame = i;
    const com = this.L.com;
    const items: { obj: THREE.Object3D; anchor: THREE.Vector3; name: string; mass: number }[] = [];
    let charges = 0;
    const slow = Math.max(0.05, JUNK.explodeSlow);
    for (let i = 0; i < this.L.parts.length; i++) {
      if (!this.on[i] || i === frame) continue;
      const lp = this.L.parts[i];
      _a.subVectors(lp.pos, com);
      if (_a.lengthSq() < 0.04) _a.set(Math.random() - 0.5, 0.5, Math.random() - 0.5);
      _a.applyQuaternion(_q).multiplyScalar(JUNK.explodeSpeed);
      _a.y += 1.2;
      const vel = new THREE.Vector3(lv.x + _a.x, lv.y + _a.y, lv.z + _a.z);
      const ang = new THREE.Vector3((Math.random() - 0.5) * 2, (Math.random() - 0.5) * 2, (Math.random() - 0.5) * 2).multiplyScalar(JUNK.explodeSpin);
      const lo = this.detach(i, vel, ang, true, 0, lp.placed.def.kind === 'tank' ? JUNK.explodeHold * slow + 0.25 : -1);
      if (lo) items.push({ obj: lo.obj, anchor: lp.pos.clone(), name: lp.placed.def.name, mass: lp.mass });
      if (charges++ < 24) {
        this.partPose(i, _p);
        try {
          ctx.fx.sparks(_p, _n.copy(_a).normalize(), 0.7);
        } catch {
          /* fx */
        }
      }
    }
    this.S.sound.charges(charges);
    let bolts = 0;
    for (const lp of this.L.parts) bolts += lp.placed.def.bolt;
    this.S.overlay.start(b, items, { name: this.name, parts: this.L.parts.length, mass: this.L.mass, bolts: bolts / 1000 });
    try {
      ctx.cameraRig.shake(0.35, 0.4);
    } catch {
      /* camera */
    }
    ctx.events.emit('junkworks.exploded', { parts: items.length });
  }

  /** Real-time tick of the exploded view (game time is slowed). */
  uiTick(realDt: number): void {
    if (this.explodeT < 0) return;
    this.explodeT -= realDt;
    if (this.explodeT <= 0) this.endExplodedView(true);
  }

  private endExplodedView(blow: boolean): void {
    const ctx = this.S.ctx;
    if (this.explodeT < 0 && !blow) {
      ctx.game.holdTimeScale('junkworks.explode', null);
      return;
    }
    this.explodeT = -1;
    ctx.game.holdTimeScale('junkworks.explode', null);
    if (!blow || !this.body) return;
    // real time again: the frame goes up in one D01 blast (bigger with fuel tanks aboard)
    let tanks = 0;
    for (const lp of this.L.parts) if (lp.placed.def.kind === 'tank') tanks++;
    const at = new THREE.Vector3();
    const t = this.body.translation(_rt);
    at.set(t.x, t.y + 1, t.z);
    this.allowExplode = true;
    ctx.vehicle.explode();
    const fx = ctx.fx as { blast?: (o: { position: THREE.Vector3; tier?: 'small' | 'medium' | 'huge'; radius?: number; source?: string }) => unknown };
    const R = JUNK.frameBlast + tanks * JUNK.tankBlast * 0.5;
    if (fx.blast) fx.blast({ position: at, tier: R > 14 ? 'huge' : 'medium', radius: R, source: 'junkworks.frame' });
    else ctx.damage?.apply({ position: at, radius: R, impulse: R * 4, kind: 'explosion', source: 'junkworks.frame', legacyEvent: true });
  }

  /** Where the ball chain hangs, in LOCAL world coords. */
  ballTipWorld(out: THREE.Vector3): boolean {
    const b = this.body;
    if (!b) return false;
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    out.copy(this.ballTip).applyQuaternion(_pq.set(r.x, r.y, r.z, r.w));
    out.x += t.x;
    out.y += t.y;
    out.z += t.z;
    return true;
  }

  /** `junk detach <part>`: the first attached part of that id (or index). */
  detachByName(word: string): string {
    const n = Number(word);
    if (Number.isInteger(n) && n >= 0 && n < this.L.parts.length) {
      if (!this.on[n]) return `part ${n} is already off`;
      this.detach(n, null, null, false);
      return this.on[n] ? `part ${n} stays (the last bolt holds the frame)` : `tore off part ${n} (${this.L.parts[n].placed.def.name})`;
    }
    for (let i = 0; i < this.L.parts.length; i++) {
      const d = this.L.parts[i].placed.def;
      if (!this.on[i] || (d.id !== word && d.kind !== word)) continue;
      this.detach(i, null, null, false);
      return this.on[i] ? `${d.name} stays (the last bolt holds the frame)` : `tore off ${d.name} (part ${i})`;
    }
    return `no attached part "${word}"`;
  }
}

let _ball: RAPIER.Ball | null = null;
let _ballR = 0;
function ballShape(r: number): RAPIER.Ball {
  if (!_ball || _ballR !== r) {
    _ball = new RAPIER.Ball(r);
    _ballR = r;
  }
  return _ball;
}

function configBall(): { radius: number; linkLen: number } {
  const a = (CONFIG.features as Record<string, unknown>).absurd as { ball?: { radius: number; linkLen: number } } | undefined;
  return a?.ball ?? { radius: 0.8, linkLen: 1.15 };
}
