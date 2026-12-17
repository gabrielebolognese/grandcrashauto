import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, groups, RAPIER } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle, DestructibleKind } from '../damage/types';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { FleetVehicleHandle } from '../fleet/types';
import { emitDustRing, emitPuff } from '../heavy/fxkit';
import { crunch, rumble } from '../heavy/sfx';
import { COLOSSUS } from './config';
import { DIM, type GroupName } from './geo';
import type { Conveyor } from './Conveyor';

const D2R = Math.PI / 180;
export const G_COLOSSUS = 1 << 12;
const UP = new THREE.Vector3(0, 1, 0);
const XAX = new THREE.Vector3(1, 0, 0);
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _f = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _m = new THREE.Matrix4();
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _imp = { x: 0, y: 0, z: 0 };
const _tt = { x: 0, y: 0, z: 0 };
const _tr = { x: 0, y: 0, z: 0, w: 1 };
const FIT_OFF = [-9, 0, 9];
const GROUP_NAMES: readonly GroupName[] = ['base', 'upper', 'boom', 'wheel'];
const _hs: DestructibleHandle[] = [];
const _fl: FleetVehicleHandle[] = [];
const BITE_KINDS: readonly DestructibleKind[] = ['building', 'structure', 'wonder', 'tree', 'prop', 'misc', 'pipe', 'glass', 'train', 'creature'];
const BLD_KINDS: readonly DestructibleKind[] = ['building', 'structure', 'wonder', 'tree', 'prop', 'misc', 'pipe', 'glass'];
const NBITE = 20;
const MAXF = 24;

export interface MachineInput {
  /** −1..1 crawl (W +1). */
  fwd: number;
  /** −1..1 turn (D +1 = right). */
  turn: number;
  /** −1..1 boom (Space +1). */
  boom: number;
  god: boolean;
}

/** One trench segment I cut (LOCAL start, unit dir, length, half width, the bench level before the cut). */
interface TrenchSeg {
  x: number;
  z: number;
  dx: number;
  dz: number;
  len: number;
  hw: number;
  bench: number;
}

export interface MachineMeshes {
  root: THREE.Group;
  upper: THREE.Group;
  boom: THREE.Group;
  wheel: THREE.Group;
  meshes: Record<GroupName, THREE.Mesh>;
  lights: THREE.Mesh;
  beacon: THREE.Mesh;
  lods: Record<GroupName, THREE.BufferGeometry[]>;
}

/**
 * T6-N03 · Colossus BW-1: ONE kinematic-position body with 11 cuboid / cylinder colliders (3 crawler groups, lower
 * frame, discharge boom; deck, house, mast, counterweight boom ride the slew; the wheel boom and the wheel ride the
 * luff, re-posed with setTranslation/RotationWrtParent). Our controller moves it every fixed step: crawl / turn on
 * the spot, height + tilt fitted to the ground under the three crawler groups, never blocked (static colliders don't
 * touch kinematic bodies: the wheel and the crawlers break what is in the way through D01).
 */
export class Machine {
  readonly pos = new THREE.Vector3();
  yaw = 0;
  slew = 0;
  luff = COLOSSUS.boom.startDeg * D2R;
  pitch = 0;
  roll = 0;
  /** Extra roll / sag while collapsing (visual + body). */
  sagRoll = 0;
  speed = 0;
  spin = 0;
  wheelOn = false;
  wheelGone = false;
  boomDropped = false;
  slewAim: number | null = null;
  luffAim: number | null = null;
  yawAim: number | null = null;
  readonly input: MachineInput = { fwd: 0, turn: 0, boom: 0, god: false };
  /** Agent servo: drive this many seconds (sign = direction). */
  driveT = 0;
  driveDir = 1;
  driveGod = false;
  /** Creep speed m/s while eating (agent), 0 = off. */
  creep = 0;
  // interpolation
  readonly prevPos = new THREE.Vector3();
  private prev = { yaw: 0, slew: 0, luff: 0, pitch: 0, roll: 0, spin: 0, sag: 0 };
  // physics
  body: RAPIER.RigidBody;
  readonly cols: RAPIER.Collider[] = [];
  private upperCols: { c: RAPIER.Collider; x: number; y: number; z: number }[] = [];
  private boomCol: RAPIER.Collider;
  private wheelCol: RAPIER.Collider;
  // fixed-step frames (LOCAL world)
  readonly rootM = new THREE.Matrix4();
  readonly upperM = new THREE.Matrix4();
  readonly boomM = new THREE.Matrix4();
  readonly wheelM = new THREE.Matrix4();
  readonly rootQ = new THREE.Quaternion();
  /** Collapse lean: a hinge applied on top of the root pose (body + drawing). */
  hingeOn = false;
  readonly hingeM = new THREE.Matrix4();
  private readonly bodyPos = new THREE.Vector3();
  // D01
  baseH: DestructibleHandle | null = null;
  upperH: DestructibleHandle | null = null;
  private deadCrawlers = 0;
  onCollapse: ((side: number) => void) | null = null;
  onRunaway: (() => void) | null = null;
  // bites / crush
  private biteI = 0;
  private biteTok = 0;
  private flingI = 0;
  private crawlT = 0;
  private crawlI = 0;
  private sweepT = 0;
  private clankA = 0;
  private fitT = 0;
  private gSample = [0, 0, 0];
  private shape = new RAPIER.Cuboid(7.5, 3.6, 11.5);
  private ball = new RAPIER.Ball(4.5);
  private found = new Float64Array(MAXF);
  private nFound = 0;
  private readonly onFound = (c: RAPIER.Collider): boolean => {
    if (this.nFound < MAXF) this.found[this.nFound++] = c.handle;
    return this.nFound < MAXF;
  };
  private cool = new Map<number, number>();
  time = 0;
  // stats
  eaten = 0;
  crushed = 0;
  trenchM = 0;
  // trench
  readonly trench: TrenchSeg[] = [];
  private cutX = NaN;
  private cutZ = NaN;
  private cutN = 0;
  /** Visual unfold (0 → 1 over 1.5 s after a spawn). */
  unfold = 1;
  /** Shake requests for the camera (0..1). */
  shake = 0;
  disabled = false;
  private moved = true;

  constructor(private ctx: GameContext, private belt: Conveyor, readonly vis: MachineMeshes) {
    const world = ctx.physics.world;
    this.body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, -500, 0));
    const grp = groups(G_COLOSSUS, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);
    const mk = (desc: RAPIER.ColliderDesc, g = grp) => {
      const c = world.createCollider(desc.setCollisionGroups(g).setFriction(0.9), this.body);
      ctx.physics.tag(c, { kind: 'misc', material: 'metal', data: { colossus: 1 } });
      this.cols.push(c);
      return c;
    };
    const H = DIM.crawlerHalf;
    for (const c of DIM.crawlers) mk(RAPIER.ColliderDesc.cuboid(H.x, H.y, H.z).setTranslation(c.x, H.y, c.z));
    mk(RAPIER.ColliderDesc.cuboid(12, 3, 12).setTranslation(0, 12.5, 0));
    {
      const ds = DIM.disStart, de = DIM.disEnd;
      const dy = ds.y - de.y, dz = ds.z - de.z; // toward +z
      const len = Math.sqrt(dy * dy + dz * dz);
      _q.setFromAxisAngle(XAX, -Math.atan2(dy, dz));
      mk(RAPIER.ColliderDesc.cuboid(3, 2.5, len / 2).setTranslation(0, (ds.y + de.y) / 2, (ds.z + de.z) / 2).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
    }
    const up = (hx: number, hy: number, hz: number, x: number, y: number, z: number) => {
      const c = mk(RAPIER.ColliderDesc.cuboid(hx, hy, hz));
      this.upperCols.push({ c, x, y, z });
    };
    up(13, 2.2, 19, 0, 2.2, -3);
    up(9, 4.8, 8, 0, 9.2, -10);
    up(6, 33, 3, 0, 37, -1);
    up(9, 5, 26, 0, 15, -46);
    this.boomCol = mk(RAPIER.ColliderDesc.cuboid(4, 3.5, DIM.boomLen / 2));
    this.wheelCol = mk(RAPIER.ColliderDesc.cylinder(DIM.wheelW / 2, DIM.wheelR), groups(G_COLOSSUS, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.PLANE));
    this.setEnabled(false);
  }

  get alive(): boolean {
    return !this.disabled;
  }

  groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Ground for the crawlers: my own trench is bridged (they ride the bench level it was cut from). */
  private crawlGround(x: number, z: number): number {
    let g = this.groundAt(x, z);
    for (let i = this.trench.length - 1; i >= 0; i--) {
      const t = this.trench[i];
      const rx = x - t.x, rz = z - t.z;
      const along = rx * t.dx + rz * t.dz;
      if (along < -t.hw || along > t.len + t.hw) continue;
      const side = Math.abs(rx * t.dz - rz * t.dx);
      if (side > t.hw + 2) continue;
      if (t.bench > g) g = t.bench;
    }
    return g;
  }

  setEnabled(on: boolean): void {
    this.body.setEnabled(on);
    this.disabled = !on;
  }

  // ─────────────────────────────── placement ───────────────────────────────
  place(x: number, z: number, yaw: number): void {
    this.pos.set(x, 0, z);
    this.yaw = yaw;
    this.speed = 0;
    this.sagRoll = 0;
    this.fitGround(1, true);
    this.composeFrames();
    this.poseBody(true);
    this.snapPrev();
    this.moved = true;
    this.cutX = NaN;
  }

  snapPrev(): void {
    this.prevPos.copy(this.pos);
    const p = this.prev;
    p.yaw = this.yaw;
    p.slew = this.slew;
    p.luff = this.luff;
    p.pitch = this.pitch;
    p.roll = this.roll;
    p.spin = this.spin;
    p.sag = this.sagRoll;
  }

  /** Height + tilt from the ground under the three crawler groups (plane fit), eased. */
  private fitGround(dt: number, snap = false): void {
    const C = COLOSSUS.drive;
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    for (let i = 0; i < 3; i++) {
      const c = DIM.crawlers[i];
      // group centre + its front / back ends (max: it climbs onto what it meets)
      let best = -Infinity, sum = 0;
      for (const o of FIT_OFF) {
        const lz = c.z + o;
        const wx = this.pos.x + c.x * cy + lz * sy, wz = this.pos.z - c.x * sy + lz * cy;
        const g = this.crawlGround(wx, wz);
        sum += g;
        if (g > best) best = g;
      }
      this.gSample[i] = sum / 3 * 0.5 + best * 0.5;
    }
    const [hl, hr, hb] = this.gSample;
    const b = (hl - hr) / (DIM.crawlers[0].x - DIM.crawlers[1].x);
    const hf = (hl + hr) / 2;
    const c = (hf - hb) / (DIM.crawlers[0].z - DIM.crawlers[2].z);
    const a = hb - c * DIM.crawlers[2].z;
    const maxT = C.maxTiltDeg * D2R;
    const wantP = THREE.MathUtils.clamp(Math.atan(c), -maxT, maxT);
    const wantR = THREE.MathUtils.clamp(Math.atan(b), -maxT, maxT);
    if (snap) {
      this.pitch = wantP;
      this.roll = wantR;
      this.pos.y = a;
      return;
    }
    const r = C.tiltRate * dt;
    this.pitch += THREE.MathUtils.clamp(wantP - this.pitch, -r, r);
    this.roll += THREE.MathUtils.clamp(wantR - this.roll, -r, r);
    const v = C.climbRate * dt;
    this.pos.y += THREE.MathUtils.clamp(a - this.pos.y, -v * 2, v);
  }

  /** rootM / upperM / boomM / wheelM from the current (fixed-step) state. */
  composeFrames(): void {
    _e.set(-this.pitch, this.yaw, this.roll + this.sagRoll, 'YXZ');
    this.rootQ.setFromEuler(_e);
    this.rootM.compose(this.pos, this.rootQ, _p.set(1, 1, 1));
    if (this.hingeOn) {
      this.rootM.premultiply(this.hingeM);
      this.rootM.decompose(this.bodyPos, this.rootQ, _p);
    } else this.bodyPos.copy(this.pos);
    frames(this.rootM, this.slew, this.luff, this.upperM, this.boomM, this.wheelM);
  }

  private poseBody(teleport: boolean): void {
    _tt.x = this.bodyPos.x;
    _tt.y = this.bodyPos.y;
    _tt.z = this.bodyPos.z;
    setQ(_tr, this.rootQ);
    if (teleport) {
      this.body.setTranslation(_tt, true);
      this.body.setRotation(_tr, true);
    } else {
      this.body.setNextKinematicTranslation(_tt);
      this.body.setNextKinematicRotation(_tr);
    }
    // the slewing colliders ride the body (base frame)
    _q.setFromAxisAngle(UP, this.slew);
    setQ(_tr, _q);
    for (const u of this.upperCols) {
      _p.set(u.x, u.y, u.z).applyQuaternion(_q);
      _tt.x = _p.x;
      _tt.y = _p.y + DIM.pivotY;
      _tt.z = _p.z;
      u.c.setTranslationWrtParent(_tt);
      u.c.setRotationWrtParent(_tr);
    }
    _q2.setFromAxisAngle(XAX, -this.luff);
    _q2.premultiply(_q);
    _p.set(0, 0, DIM.boomLen / 2).applyQuaternion(_q2);
    _d.set(0, DIM.footY, DIM.footZ).applyQuaternion(_q);
    _tt.x = _p.x + _d.x;
    _tt.y = _p.y + _d.y + DIM.pivotY;
    _tt.z = _p.z + _d.z;
    this.boomCol.setTranslationWrtParent(_tt);
    setQ(_tr, _q2);
    this.boomCol.setRotationWrtParent(_tr);
    _p.set(DIM.wheelX, 0, DIM.wheelZ).applyQuaternion(_q2);
    _tt.x = _p.x + _d.x;
    _tt.y = _p.y + _d.y + DIM.pivotY;
    _tt.z = _p.z + _d.z;
    this.wheelCol.setTranslationWrtParent(_tt);
    _q.setFromAxisAngle(_f.set(0, 0, 1), Math.PI / 2);
    _q2.multiply(_q);
    setQ(_tr, _q2);
    this.wheelCol.setRotationWrtParent(_tr);
    if (this.wheelCol.isEnabled() === this.wheelGone) this.wheelCol.setEnabled(!this.wheelGone);
  }

  // ─────────────────────────────── simulation ───────────────────────────────
  /** collapsing: the collapse drives the pose (sag / lean), no driving. */
  fixedUpdate(dt: number, collapsing: boolean): void {
    this.snapPrev();
    if (this.disabled) return;
    this.time += dt;
    const C = COLOSSUS;
    const inp = this.input;
    const god = inp.god || (this.driveT > 0 && this.driveGod);
    if (!collapsing) {
      // crawl
      let want = inp.fwd;
      if (this.driveT > 0) {
        this.driveT -= dt;
        want = this.driveDir;
      } else if (this.creep > 0 && Math.abs(inp.fwd) < 0.05) want = 0;
      let vWant = (want * (god ? C.drive.godKmh : C.drive.kmh)) / 3.6;
      if (this.creep > 0 && Math.abs(inp.fwd) < 0.05 && this.driveT <= 0) vWant = this.creep;
      const acc = Math.max(0.3, Math.abs(vWant - this.speed) / C.drive.ramp + 0.2);
      this.speed += THREE.MathUtils.clamp(vWant - this.speed, -acc * dt * 2, acc * dt);
      if (Math.abs(this.speed) < 1e-3 && Math.abs(vWant) < 1e-3) this.speed = 0;
      // turn on the spot (D = right = yaw decreasing)
      const rate = (god ? C.drive.godTurnDeg : C.drive.turnDeg) * D2R;
      if (Math.abs(inp.turn) > 0.05) this.yawAim = null;
      if (this.yawAim !== null) {
        const err = wrap(this.yawAim - this.yaw);
        this.yaw += THREE.MathUtils.clamp(err, -rate * 2.5 * dt, rate * 2.5 * dt);
        if (Math.abs(err) < 0.003) this.yawAim = null;
      } else this.yaw -= inp.turn * rate * dt * (this.speed < -0.05 ? -1 : 1);
      this.yaw = wrap(this.yaw);
      if (this.speed !== 0) {
        this.pos.x += Math.sin(this.yaw) * this.speed * dt;
        this.pos.z += Math.cos(this.yaw) * this.speed * dt;
      }
      // boom luff / slew
      const lrate = (god ? C.boom.godRateDeg : C.boom.rateDeg) * D2R;
      if (this.boomDropped) {
        this.luff = Math.max(C.boom.minDeg * D2R - 0.05, this.luff - 0.25 * dt);
      } else {
        if (Math.abs(inp.boom) > 0.05) this.luffAim = null;
        if (this.luffAim !== null) this.luff += THREE.MathUtils.clamp(this.luffAim - this.luff, -lrate * dt, lrate * dt);
        else this.luff += inp.boom * lrate * dt;
        this.luff = THREE.MathUtils.clamp(this.luff, C.boom.minDeg * D2R, C.boom.maxDeg * D2R);
      }
      if (this.slewAim !== null) {
        const lim = C.boom.slewMaxDeg * D2R;
        const aim = THREE.MathUtils.clamp(wrap(this.slewAim), -lim, lim);
        const srate = (god ? C.boom.godSlewDeg : C.boom.slewDeg) * D2R;
        this.slew += THREE.MathUtils.clamp(aim - this.slew, -srate * dt, srate * dt);
      }
      // ground fit (20 Hz)
      if ((this.fitT -= dt) <= 0) {
        this.fitT = 0.05;
        this.fitGround(0.05 + dt);
      }
    }
    if (this.wheelOn && !this.wheelGone) this.spin += (C.wheel.rpm / 60) * Math.PI * 2 * dt;
    this.composeFrames();
    this.poseBody(false);
    this.moved = true;
    if (collapsing) return;
    this.bites(dt);
    this.crawlers(dt);
    this.sweep(dt);
    this.trenchStep();
    if (this.cool.size > 96) for (const [h, t] of this.cool) if (t < this.time) this.cool.delete(h);
  }

  // ─────────────────────────────── the bucket wheel ───────────────────────────────
  /** Bite point i (LOCAL world) on the lower-front arc of the rim (from below-behind to front-up). */
  bitePoint(i: number, out: THREE.Vector3): THREE.Vector3 {
    const a = (-105 + (i / (NBITE - 1)) * 140) * D2R;
    const R = DIM.wheelR + 0.6;
    const x = (i & 1 ? 1 : -1) * 1.2;
    return out.set(x, Math.sin(a) * R, Math.cos(a) * R).applyMatrix4(this.wheelM);
  }

  private bites(dt: number): void {
    if (!this.wheelOn || this.wheelGone) return;
    const C = COLOSSUS.wheel;
    const ctx = this.ctx;
    this.biteTok = Math.min(3, this.biteTok + C.bitesPerS * dt);
    // bucket clank cadence: 20 per turn
    this.clankA += (C.rpm / 60) * NBITE * dt;
    const dmg = ctx.damage;
    if ((this.flingI = (this.flingI + 1) % 3) === 0) {
      // people the buckets touch are flung 20–30 m up (never gore)
      const fp = this.bitePoint((this.biteI * 7) % NBITE, _d);
      _f.set(0, 1, 0).transformDirection(this.wheelM);
      const up = 20 + Math.random() * 6;
      try {
        ctx.npcs.ragdollHit?.(fp.x, fp.y, fp.z, 5, _f.x * 6, up, _f.z * 6);
        ctx.ragdolls?.throwAt(fp, 5, _f.x * 6, up, _f.z * 6);
      } catch {
        /* people optional */
      }
    }
    for (let k = 0; k < C.pointsPerStep; k++) {
      if (this.biteTok < 1) break;
      const i = this.biteI;
      this.biteI = (this.biteI + 1) % NBITE;
      const p = this.bitePoint(i, _p);
      // 1 · soil: the point is under the ground
      const g = this.groundAt(p.x, p.z);
      if (p.y < g - 0.4) {
        this.biteTok -= 1;
        this.belt.add(1 + (Math.random() < 0.4 ? 1 : 0), 'soil');
        this.eaten++;
        if (Math.random() < 0.35) emitPuff(ctx, _d.set(p.x, g + 0.5, p.z), UP, 2.5, 0.62, 3.2, 4);
        if (Math.random() < 0.2) ctx.events.emit('colossus.bite', { position: p, what: 'soil' });
        continue;
      }
      // 2 · vehicles: lifted into a bucket and onto the belt
      if (this.grabVehicle(p)) {
        this.biteTok -= 1;
        continue;
      }
      // 3 · D01 destructibles (D02 buildings, structures, trees, props…)
      if (!dmg) continue;
      const n = dmg.query(p, C.biteR, _hs, BITE_KINDS);
      let hit = false, glass = false, mat = 0;
      for (let j = 0; j < n; j++) {
        const h = _hs[j];
        if (h.dead || h.spec.owner === this) continue;
        hit = true;
        if (h.spec.material === 'glass') glass = true;
        if (h.spec.material === 'wood' || h.spec.material === 'foliage') mat = 1;
      }
      _hs.length = 0;
      if (!hit) continue;
      this.biteTok -= 1;
      _f.set(0, 1, 0).transformDirection(this.wheelM);
      dmg.apply({ position: p, radius: C.biteR, impulse: C.biteImpulse, kind: 'impact', source: 'colossus.wheel', sourceRef: this, dir: _f, noDedupe: true, falloff: 'smooth' });
      const nEat = 1 + ((Math.random() * 3) | 0);
      this.belt.add(nEat, glass ? 'glass' : mat ? 'soil' : 'concrete');
      this.eaten += nEat;
      emitPuff(ctx, p, _f, 3, 0.8, 3.6, 4.5);
      if (Math.random() < 0.5) {
        try {
          ctx.fx.dust(p, 1.4, '#cfc6b8');
        } catch {
          /* fx */
        }
      }
      if (Math.random() < 0.3) crunch(ctx, p, 0.5);
      this.shake = Math.max(this.shake, 0.08);
      ctx.events.emit('colossus.bite', { position: p, what: 'building' });
    }
  }

  /** A fleet / traffic vehicle at the rim → into a bucket. */
  private grabVehicle(p: THREE.Vector3): boolean {
    const ctx = this.ctx;
    const fleet = ctx.fleet as FleetSystem | undefined;
    if (fleet) {
      const n = fleet.near(p, 5.5, _fl);
      for (let j = 0; j < n; j++) {
        const v = _fl[j] as unknown as FleetVehicle;
        if (!v.alive || v.pinned || v.editor || !v.body) continue;
        _fl.length = 0;
        this.belt.grab(v, p, this.wheelM);
        this.eaten++;
        ctx.events.emit('colossus.bite', { position: p, what: 'vehicle' });
        crunch(ctx, p, 0.9);
        return true;
      }
      _fl.length = 0;
    }
    // R04 traffic cars: folded and thrown on the belt as a slab
    const traffic = ctx.features.traffic;
    if (!traffic) return false;
    this.nFound = 0;
    try {
      ctx.physics.world.intersectionsWithShape(p, _q.identity(), this.ball, this.onFound, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups(G.ALL, G.PARKED), undefined, this.body);
    } catch {
      return false;
    }
    for (let k = 0; k < this.nFound; k++) {
      const h = this.found[k];
      if (fleet?.colliders.has(h)) continue;
      const until = this.cool.get(h);
      if (until !== undefined && until > this.time) continue;
      this.cool.set(h, this.time + 60);
      if (traffic.crush(h, 1e9)) {
        const col = ctx.physics.world.getCollider(h);
        const b = col?.parent();
        if (b && b.isDynamic()) {
          _imp.x = 0;
          _imp.y = b.mass() * 9;
          _imp.z = 0;
          b.applyImpulse(_imp, true);
        }
        this.belt.add(1, 'car');
        this.eaten++;
        crunch(ctx, p, 0.8);
        return true;
      }
    }
    return false;
  }

  /** Bucket clank count since the last call (the sound reads it). */
  takeClanks(): number {
    const n = Math.floor(this.clankA);
    this.clankA -= n;
    return n;
  }

  // ─────────────────────────────── crawlers ───────────────────────────────
  private crawlers(dt: number): void {
    const C = COLOSSUS.crawler;
    if ((this.crawlT -= dt) > 0) return;
    this.crawlT = C.period / 3;
    const moving = Math.abs(this.speed) > 0.05 || (this.yawAim !== null) || Math.abs(this.input.turn) > 0.05;
    if (!moving) return;
    const i = this.crawlI;
    this.crawlI = (this.crawlI + 1) % 3;
    const c = DIM.crawlers[i];
    const ctx = this.ctx;
    const world = ctx.physics.world;
    _p.set(c.x, DIM.crawlerHalf.y, c.z).applyMatrix4(this.rootM);
    try {
      ctx.physicsBudget.thawNear(_p.x, _p.y, _p.z, 16, 8);
    } catch {
      /* budget */
    }
    this.nFound = 0;
    try {
      world.intersectionsWithShape(_p, this.rootQ, this.shape, this.onFound, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups(G.ALL, G.PARKED | G.PROP), undefined, this.body);
    } catch {
      return;
    }
    {
      const rx = Math.cos(this.yaw) * (c.x >= 0 ? -1 : 1), rz = -Math.sin(this.yaw) * (c.x >= 0 ? -1 : 1);
      try {
        ctx.npcs.ragdollHit?.(_p.x, _p.y, _p.z, 13, -rx * 9, 7, -rz * 9);
        ctx.ragdolls?.throwAt(_p, 13, -rx * 9, 7, -rz * 9);
      } catch {
        /* people optional */
      }
    }
    const fleet = ctx.fleet as FleetSystem | undefined;
    const traffic = ctx.features.traffic;
    for (let k = 0; k < this.nFound; k++) {
      const h = this.found[k];
      const until = this.cool.get(h);
      if (until !== undefined && until > this.time) continue;
      const col = world.getCollider(h);
      const b = col?.parent();
      const v = fleet?.colliders.get(h) as FleetVehicle | undefined;
      if (v) {
        if (!v.alive || v.pinned) continue;
        this.cool.set(h, this.time + 30);
        if (!v.dead) v.crush();
        this.crushHit(v.position, b ?? null, _p);
        continue;
      }
      if (traffic && traffic.crush(h, 1e9)) {
        this.cool.set(h, this.time + 30);
        const t = col?.translation(_rv);
        this.crushHit(t ? _d.set(t.x, t.y, t.z) : _p, b ?? null, _p);
        continue;
      }
      // a prop / props parked car: stamped down and out
      if (b && b.isDynamic()) {
        this.cool.set(h, this.time + 4);
        this.pushOut(b, _p, 0.6);
      }
    }
    // buildings at the leading end of this group
    const dmg = ctx.damage;
    if (!dmg || Math.abs(this.speed) < 0.05) return;
    const dir = this.speed >= 0 ? 1 : -1;
    _d.set(c.x, 3, c.z + dir * (DIM.crawlerHalf.z + 2)).applyMatrix4(this.rootM);
    const n = dmg.query(_d, C.bldR, _hs, BLD_KINDS);
    let hit = false;
    for (let j = 0; j < n; j++) if (!_hs[j].dead && _hs[j].spec.owner !== this) hit = true;
    _hs.length = 0;
    if (!hit) return;
    _f.set(Math.sin(this.yaw) * dir, 0, Math.cos(this.yaw) * dir);
    dmg.apply({ position: _d, radius: C.bldR, impulse: C.bldImpulse, kind: 'impact', source: 'colossus.crawler', sourceRef: this, dir: _f, noDedupe: true, falloff: 'smooth' });
    emitDustRing(ctx, _d, 6, 6, 4, 0.75, 2.2);
    this.shake = Math.max(this.shake, C.shake);
  }

  private crushHit(at: THREE.Vector3, b: RAPIER.RigidBody | null, groupC: THREE.Vector3): void {
    const ctx = this.ctx;
    this.crushed++;
    if (b) this.pushOut(b, groupC, 1);
    try {
      ctx.fx.glassShards(at, 14);
      ctx.fx.dust(at, 1.1);
      ctx.fx.sparks(at, UP, 0.7);
    } catch {
      /* fx */
    }
    crunch(ctx, at, 1.1);
    ctx.damage?.apply({ position: at, radius: 2.4, impulse: 2, damage: 400, kind: 'crush', source: 'colossus.crawler', sourceRef: this, falloff: 'smooth', noDedupe: true });
    ctx.events.emit('colossus.crush', { position: at });
    ctx.events.emit('vibrate', { pattern: [40, 20, 60] });
    this.shake = Math.max(this.shake, COLOSSUS.crawler.shake);
  }

  /** Squash down + shove sideways out from under the group. */
  private pushOut(b: RAPIER.RigidBody, groupC: THREE.Vector3, k: number): void {
    const t = b.translation(_rv);
    let sx = t.x - groupC.x, sz = t.z - groupC.z;
    // sideways = perpendicular to the heading
    const rx = Math.cos(this.yaw), rz = -Math.sin(this.yaw);
    const side = sx * rx + sz * rz >= 0 ? 1 : -1;
    sx = rx * side;
    sz = rz * side;
    const m = b.mass();
    const v = COLOSSUS.crawler.pushOut * k;
    _imp.x = sx * m * v;
    _imp.y = -m * 2 * k;
    _imp.z = sz * m * v;
    b.applyImpulse(_imp, true);
  }

  // ─────────────────────────────── boom / mast through buildings ───────────────────────────────
  private sweep(dt: number): void {
    const C = COLOSSUS.sweep;
    if ((this.sweepT -= dt) > 0) return;
    this.sweepT = C.period;
    const dmg = this.ctx.damage;
    if (!dmg) return;
    // boom stations, the counterweight end, the discharge boom
    for (let k = 0; k < 6; k++) {
      if (k < 4) _p.set(0, 0, 18 + k * 24).applyMatrix4(this.boomM);
      else if (k === 4) _p.set(0, DIM.cwEnd.y - 3, DIM.cwEnd.z - 6).applyMatrix4(this.upperM);
      else _p.set(0, (DIM.disStart.y + DIM.disEnd.y) / 2, (DIM.disStart.z + DIM.disEnd.z) / 2).applyMatrix4(this.rootM);
      const n = dmg.query(_p, C.r, _hs, BLD_KINDS);
      let hit = false;
      for (let j = 0; j < n; j++) if (!_hs[j].dead && _hs[j].spec.owner !== this) hit = true;
      _hs.length = 0;
      if (!hit) continue;
      dmg.apply({ position: _p, radius: C.r, impulse: C.impulse, kind: 'impact', source: 'colossus.boom', sourceRef: this, noDedupe: true, falloff: 'smooth' });
      emitPuff(this.ctx, _p, UP, 1.5, 0.78, 3, 4);
    }
  }

  // ─────────────────────────────── trench ───────────────────────────────
  private trenchStep(): void {
    if (!this.wheelOn || this.wheelGone) return;
    const C = COLOSSUS.trench;
    _p.set(0, 0, 0).applyMatrix4(this.wheelM);
    const g = this.groundAt(_p.x, _p.z);
    const bottom = _p.y - DIM.wheelR;
    if (bottom > g - 1) {
      this.cutX = NaN;
      return;
    }
    if (!Number.isFinite(this.cutX)) {
      this.cutX = _p.x;
      this.cutZ = _p.z;
      return;
    }
    const dx = _p.x - this.cutX, dz = _p.z - this.cutZ;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d < C.seg) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const ax = this.cutX + o.x, az = this.cutZ + o.z;
    const depth = Math.min(C.maxDepth, g - bottom);
    const bench = this.groundAt(this.cutX, this.cutZ);
    const flat = inFlat(ax, az) || inFlat(_p.x + o.x, _p.z + o.z);
    const terr = ctx.terrain as unknown as { addModifier?(m: Record<string, unknown>): number } | undefined;
    if (!flat && terr?.addModifier && this.cutN < C.cap) {
      this.cutN++;
      try {
        terr.addModifier({ kind: 'trench', ax, az, r: C.halfWidth, depth, dirX: dx / d, dirZ: dz / d, len: d, rim: Math.min(4, depth * 0.2), source: 'colossus' });
      } catch {
        /* terrain */
      }
      this.trench.push({ x: this.cutX, z: this.cutZ, dx: dx / d, dz: dz / d, len: d, hw: C.halfWidth, bench });
      if (this.trench.length > C.cap) this.trench.shift();
    } else {
      // in the cities (or past the cap): the road gets a scar, the bites still throw soil
      try {
        ctx.craters?.mark(_d.set((this.cutX + _p.x) / 2, g, (this.cutZ + _p.z) / 2), C.halfWidth * 0.8, 'dirt', 900);
      } catch {
        /* craters */
      }
    }
    this.trenchM += d;
    this.cutX = _p.x;
    this.cutZ = _p.z;
  }

  // ─────────────────────────────── visuals ───────────────────────────────
  /** Per frame: interpolated pose into the mesh groups, LODs, lights. */
  render(alpha: number, camPos: THREE.Vector3, realT: number): void {
    const v = this.vis;
    if (this.disabled) return;
    const a = alpha;
    const p = this.prev;
    const px = this.prevPos.x + (this.pos.x - this.prevPos.x) * a;
    const py = this.prevPos.y + (this.pos.y - this.prevPos.y) * a;
    const pz = this.prevPos.z + (this.pos.z - this.prevPos.z) * a;
    const yaw = p.yaw + wrap(this.yaw - p.yaw) * a;
    const pitch = p.pitch + (this.pitch - p.pitch) * a;
    const roll = p.roll + (this.roll - p.roll) * a + p.sag + (this.sagRoll - p.sag) * a;
    v.root.position.set(px, py, pz);
    v.root.quaternion.setFromEuler(_e.set(-pitch, yaw, roll, 'YXZ'));
    const s = this.unfold < 1 ? easeOutBack(this.unfold) : 1;
    v.root.scale.set(1, Math.max(0.02, s), 1);
    if (this.hingeOn) {
      v.root.updateMatrix();
      v.root.matrix.premultiply(this.hingeM);
      v.root.matrix.decompose(v.root.position, v.root.quaternion, v.root.scale);
    }
    v.upper.rotation.set(0, p.slew + (this.slew - p.slew) * a, 0);
    v.boom.rotation.set(-(p.luff + (this.luff - p.luff) * a), 0, 0);
    v.wheel.rotation.set(-(p.spin + (this.spin - p.spin) * a), 0, 0);
    v.wheel.visible = !this.wheelGone;
    // LOD by camera distance
    const d = camPos.distanceTo(v.root.position);
    const lod = d > 2500 ? 2 : d > 600 ? 1 : 0;
    const shadows = !!this.ctx.quality.current.shadows && lod < 2;
    for (const k of GROUP_NAMES) {
      const m = v.meshes[k];
      const g = v.lods[k][lod];
      if (m.geometry !== g) m.geometry = g;
      m.castShadow = shadows && k !== 'wheel';
    }
    const night = GLOBAL_UNIFORMS.uNight.value;
    v.lights.visible = night > 0.2 && lod < 2;
    v.beacon.visible = night > 0.15 && Math.sin(realT * 5) > 0.2;
  }

  /** D01: two handles (base: crawlers, frame, discharge boom · upper: the slewing parts). */
  registerDamage(): void {
    const dmg = this.ctx.damage;
    if (!dmg || this.baseH) return;
    const H = COLOSSUS.hp;
    const resist = { explosion: 0.35, impact: 0.15, bullet: 0.04, crush: 0.1, shake: 0.05, fire: 0.05, lava: 0.2, beam: 0.4, electric: 0.2 };
    const P = (x: number, y: number, z: number, hx: number, hy: number, hz: number, hp: number) => ({ offset: new THREE.Vector3(x, y, z), half: new THREE.Vector3(hx, hy, hz), hp, material: 'metal' as const });
    const baseParts = [
      P(19, -7, 26, 7, 3, 11, H.crawler),
      P(-19, -7, 26, 7, 3, 11, H.crawler),
      P(0, -7, -16, 7, 3, 11, H.crawler),
      P(0, 3, 10, 12, 4, 12, H.frame),
      P(0, 22, -72, 3, 13, 42, H.discharge),
    ];
    this.baseH = dmg.register({
      kind: 'misc', material: 'metal', center: this.baseCenter(_p), half: new THREE.Vector3(27, 24, 75), yaw: this.yaw,
      hp: baseParts.reduce((s, x) => s + x.hp, 0), parts: baseParts, colliders: this.cols.slice(0, 5).map((c) => c.handle),
      resist, owner: this, noTarget: false,
      onHit: () => undefined,
      onPartDestroyed: (_h, part) => this.basePartDown(part),
      onDestroyed: () => this.onCollapse?.(0),
    });
    const upperParts = [
      P(0, 6, -5, 13, 9, 19, H.superstructure),
      P(0, 38, -1, 8, 33, 4, H.mast),
      P(2.8, 38, 42, 2, 8, 10, H.cables),
      P(-2.8, 38, 42, 2, 8, 10, H.cables),
      P(0, 6, 67, 4.5, 4, 55, H.boom),
      P(DIM.wheelX, 6, 125, 2.5, 12, 12, H.wheel),
      P(DIM.cabX, 6, 106, 2.6, 2.2, 3.2, H.cab),
      P(0, 15, -46, 9, 7, 28, H.cwBoom),
    ];
    this.upperH = dmg.register({
      kind: 'misc', material: 'metal', center: this.upperCenter(_p), half: new THREE.Vector3(14, 40, 140), yaw: this.yaw + this.slew,
      hp: upperParts.reduce((s, x) => s + x.hp, 0), parts: upperParts, colliders: this.cols.slice(5).map((c) => c.handle),
      resist, owner: this,
      onHit: () => undefined,
      onPartDestroyed: (_h, part) => this.upperPartDown(part),
      onDestroyed: () => this.onCollapse?.(0),
    });
  }

  baseCenter(out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.pos.x + Math.sin(this.yaw) * -10, this.pos.y + 10, this.pos.z + Math.cos(this.yaw) * -10);
  }

  upperCenter(out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.pos.x, this.pos.y + DIM.pivotY, this.pos.z);
  }

  /** ≤ 1× per frame: D01 poses follow. */
  syncDamage(): void {
    if (!this.moved || this.disabled) return;
    this.moved = false;
    this.baseH?.setPose(this.baseCenter(_p), this.yaw);
    this.upperH?.setPose(this.upperCenter(_p), this.yaw + this.slew);
  }

  partsHp(): Record<string, number> {
    const out: Record<string, number> = {};
    const names = [['crawlerFL', 'crawlerFR', 'crawlerR', 'frame', 'discharge'], ['superstructure', 'mast', 'cablesL', 'cablesR', 'boom', 'wheel', 'cab', 'cwBoom']];
    [this.baseH, this.upperH].forEach((h, k) => {
      const hp = h?.partHp;
      if (!hp) return;
      names[k].forEach((n, i) => (out[n] = Math.max(0, Math.round(hp[i] ?? 0))));
    });
    return out;
  }

  private basePartDown(part: number): void {
    const ctx = this.ctx;
    if (part <= 2) {
      this.deadCrawlers++;
      const c = DIM.crawlers[part];
      _p.set(c.x, 3, c.z).applyMatrix4(this.rootM);
      emitDustRing(ctx, _p, 10, 10, 6, 0.7, 3);
      rumble(ctx, _p, 0.8);
      this.sagRoll += (c.x > 0 ? 1 : c.x < 0 ? -1 : 0) * 2.5 * D2R;
      ctx.events.emit('toast', { text: this.deadCrawlers >= 2 ? '💥 TWO CRAWLERS GONE: THE COLOSSUS GOES OVER' : '⚠️ A crawler group gives way', ms: 2400 });
      if (this.deadCrawlers >= 2) this.onCollapse?.(c.x >= 0 ? 1 : -1);
    } else if (part === 4) {
      _p.set(0, DIM.disEnd.y, DIM.disEnd.z).applyMatrix4(this.rootM);
      try {
        ctx.fx.sparks(_p, UP, 1.5);
      } catch {
        /* fx */
      }
    }
  }

  private upperPartDown(part: number): void {
    const ctx = this.ctx;
    if (part === 2 || part === 3 || part === 4 || part === 5) {
      // cables / boom / wheel: the boom drops and the wheel comes off
      if (!this.wheelGone) this.onRunaway?.();
    } else if (part === 6) {
      _p.set(DIM.cabX, 0, DIM.cabZ).applyMatrix4(this.boomM);
      try {
        ctx.fx.glassShards(_p, 30);
        ctx.fx.explosionEx?.({ position: _p, radius: 6, kind: 'secondary', light: false });
      } catch {
        /* fx */
      }
    } else if (part === 1 || part === 7) {
      this.onCollapse?.(0);
    }
  }

  get crawlersDown(): number {
    return this.deadCrawlers;
  }

  /** The collapse took over: the standing machine's handles go quiet (restoreDamage brings them back). */
  killSilent(): void {
    for (const h of [this.baseH, this.upperH]) if (h && !h.dead) h.kill(undefined, { silent: true });
  }

  restoreDamage(): void {
    this.deadCrawlers = 0;
    this.sagRoll = 0;
    this.baseH?.restore();
    this.upperH?.restore();
  }

  originShift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.prevPos.x -= dx;
    this.prevPos.z -= dz;
    if (Number.isFinite(this.cutX)) {
      this.cutX -= dx;
      this.cutZ -= dz;
    }
    for (const t of this.trench) {
      t.x -= dx;
      t.z -= dz;
    }
    this.composeFrames();
  }

  dispose(): void {
    this.baseH?.unregister();
    this.upperH?.unregister();
    this.baseH = this.upperH = null;
    if (this.ctx.physics.world.getRigidBody(this.body.handle)) this.ctx.physics.removeBody(this.body);
  }

  /** Belt path in the BASE frame (wheel → boom → slew centre → discharge end): 5 points, xyz. */
  beltPath(out: Float32Array): void {
    _q.setFromAxisAngle(UP, this.slew);
    _q2.setFromAxisAngle(XAX, -this.luff);
    const put = (i: number, v: THREE.Vector3) => {
      out[i * 3] = v.x;
      out[i * 3 + 1] = v.y;
      out[i * 3 + 2] = v.z;
    };
    // boom-frame point → base frame
    const fromBoom = (x: number, y: number, z: number) => _p.set(x, y, z).applyQuaternion(_q2).add(_d.set(0, DIM.footY, DIM.footZ)).applyQuaternion(_q).add(_f.set(0, DIM.pivotY, 0));
    put(0, fromBoom(DIM.wheelX - 1.5, DIM.wheelR * 0.55, DIM.wheelZ - 3));
    put(1, fromBoom(0, 3.6, DIM.boomLen - 6));
    put(2, fromBoom(0, 5.2, 0));
    put(3, _p.set(0, DIM.disStart.y + 2.9, DIM.disStart.z));
    put(4, _p.set(0, DIM.disEnd.y + 2.2, DIM.disEnd.z));
  }
}

/** Upper / boom / wheel world matrices from a root matrix + slew + luff (shared with the camera and the collapse). */
export function frames(root: THREE.Matrix4, slew: number, luff: number, upper: THREE.Matrix4, boom: THREE.Matrix4, wheel: THREE.Matrix4): void {
  _q.setFromAxisAngle(UP, slew);
  _m.compose(_p.set(0, DIM.pivotY, 0), _q, _d.set(1, 1, 1));
  upper.multiplyMatrices(root, _m);
  _q.setFromAxisAngle(XAX, -luff);
  _m.compose(_p.set(0, DIM.footY, DIM.footZ), _q, _d.set(1, 1, 1));
  boom.multiplyMatrices(upper, _m);
  _m.makeTranslation(DIM.wheelX, 0, DIM.wheelZ);
  wheel.multiplyMatrices(boom, _m);
}

function setQ(o: { x: number; y: number; z: number; w: number }, q: THREE.Quaternion): void {
  o.x = q.x;
  o.y = q.y;
  o.z = q.z;
  o.w = q.w;
}

export function inFlat(ax: number, az: number): boolean {
  const cb = CONFIG.world.cityBounds;
  if (ax >= cb.minX - 40 && ax <= cb.maxX + 40 && az >= cb.minZ - 40 && az <= cb.maxZ + 40) return true;
  const ab = CONFIG.world.airportBounds;
  return ax >= ab.minX && ax <= ab.maxX && az >= ab.minZ && az <= ab.maxZ;
}

export function wrap(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function easeOutBack(t: number): number {
  const c1 = 1.4, c3 = c1 + 1;
  const x = t - 1;
  return 1 + c3 * x * x * x + c1 * x * x;
}

/** The shared material of the machine (vertex colours, flat). */
export function machineMaterial(ctx: GameContext): THREE.Material {
  return libMaterial('vc.flat', ctx);
}

