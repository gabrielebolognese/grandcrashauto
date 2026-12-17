import * as THREE from 'three';
import { RAPIER } from '../../core/Physics';
import { len3 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { FleetVehicleHandle } from '../fleet/types';
import { WHIP } from './config';
import type { WhipSound } from './sound';

/**
 * T6-N14 · One whip: a head body (the player's car / ridden fleet vehicle, or an AI snake's cruising fleet car) and
 * a list of coupled fleet cars, each hanging on a real Rapier rope joint (front hitch of link N ↔ rear hitch of link
 * N−1, max length = WHIP.cable): the chain slackens, bunches, snaps taut, and swings out wide on low-grip tyres.
 * Links keep their wheels (free rolling, front wheels steered along the cable like a towbar), lose their AI, weigh
 * massScale × their mass, are pinned (fleet budget) and never slept / frozen (Z05 priority ∞). A dead / despawned
 * link or a joint gone breaks the chain there (everything behind it is cut loose).
 */

export interface Head {
  body: RAPIER.RigidBody;
  /** Body-local rear hitch point, box centre and half extents (touch tests). */
  readonly rear: THREE.Vector3;
  readonly centre: THREE.Vector3;
  readonly half: THREE.Vector3;
  /** The fleet vehicle when the head is one (bikes, machines, snakes), else null (PlayerVehicle). */
  fv: FleetVehicle | null;
}

export interface Link {
  fv: FleetVehicle;
  body: RAPIER.RigidBody;
  joint: RAPIER.ImpulseJoint | null;
  /** Body-local hitch points. */
  readonly front: THREE.Vector3;
  readonly rear: THREE.Vector3;
  /** fv.mass before coupling (restored on release), real mass in t (damage). */
  mass0: number;
  massT: number;
  len: number;
  taut: boolean;
  /** Cable glow 0..1 (snap-taut flash), decays in the render. */
  glow: number;
  /** World speed (m/s) and velocity at the last step / last sweep. */
  speed: number;
  vx: number;
  vy: number;
  vz: number;
  sx: number;
  sy: number;
  sz: number;
  ccd: boolean;
  /** Controller wheel is a front (steered) wheel. */
  front1: Uint8Array;
  hook: (dt: number) => void;
  idx: number;
}

/** Every fleet vehicle coupled into any chain (heads of snakes too: they can't be grabbed by another chain). */
export const LINKED = new Set<FleetVehicleHandle>();

const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _lv = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _hp = new THREE.Vector3();

/** World (LOCAL scene) position of a body-local point, from the body's physics pose. */
export function anchorWorld(body: RAPIER.RigidBody, local: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
  const t = body.translation(_t as RAPIER.Vector);
  const r = body.rotation(_r as RAPIER.Rotation);
  _q.set(r.x, r.y, r.z, r.w);
  return out.copy(local).applyQuaternion(_q).add(_c.set(t.x, t.y, t.z));
}

type MassFix = { applyMass?: () => void };

export class Chain {
  readonly links: Link[] = [];
  head: Head | null = null;
  /** Set by the owner each step: throttle 0..1 (links roll with you), reel in, whip assist (signed, m/s² at the tip). */
  throttle = 0;
  reel = false;
  swing = 0;
  /** Results of the last step. */
  tipSpeed = 0;
  lengthM = 0;
  readonly centroid = new THREE.Vector3();
  readonly tipPos = new THREE.Vector3();
  readonly tipVel = new THREE.Vector3();
  /** Scaled mass of all links (kg). */
  mass = 0;
  /** Coupled cars that hit something hard enough to take damage (sweep). */
  hardHits = 0;

  constructor(
    private ctx: GameContext,
    readonly kind: 'player' | 'snake',
    private sound: WhipSound | null,
  ) {}

  get count(): number {
    return this.links.length;
  }

  get last(): Link | null {
    return this.links.length ? this.links[this.links.length - 1] : null;
  }

  /** Can this fleet vehicle be coupled at all? */
  static eligible(fv: FleetVehicle, headBody: RAPIER.RigidBody | null): boolean {
    if (!fv.alive || fv.dead || !fv.body || !fv.controller || fv.body === headBody) return false;
    if (LINKED.has(fv) || fv.pinned || fv.editor || fv.held || fv.driveHook || fv.awaitGround) return false;
    const cls = fv.def.cls as string;
    return cls !== 'trailer' && cls !== 'bike';
  }

  /** Couple `fv` at the end of the chain (spawned = our own fresh car: it may still wait for streamed ground). */
  add(fv: FleetVehicle, spawned = false): boolean {
    const head = this.head;
    if (!head) return false;
    if (spawned && fv.awaitGround) fv.awaitGround = false; // the cable holds it; the ground under the trail streams in
    if (!Chain.eligible(fv, head.body)) return false;
    const world = this.ctx.physics.world;
    if (fv.frozen) fv.unfreeze();
    const body = fv.body!;
    const prev = this.last;
    const pBody = prev ? prev.body : head.body;
    const pRear = prev ? prev.rear : head.rear;
    const hy = fv.colY;
    const hz = Math.max(0.6, fv.half.z - 0.05);
    const front = new THREE.Vector3(0, hy, hz);
    const rear = new THREE.Vector3(0, hy, -hz);
    fv.setAi('none');
    fv.pinned = true;
    const mass0 = fv.mass;
    const link: Link = {
      fv, body, joint: null, front, rear, mass0, massT: fv.def.mass * fv.scale * fv.scale * fv.scale / 1000, len: WHIP.cable,
      taut: false, glow: 1, speed: 0, vx: 0, vy: 0, vz: 0, sx: 0, sy: 0, sz: 0, ccd: false,
      front1: new Uint8Array(fv.controller!.numWheels()), hook: () => {}, idx: this.links.length,
    };
    const c = fv.controller!;
    for (let i = 0; i < link.front1.length; i++) link.front1[i] = (c.wheelChassisConnectionPointCs(i, _rv as RAPIER.Vector)?.z ?? 0) > 0 ? 1 : 0;
    this.setMass(link, mass0 * WHIP.massScale);
    this.setGrip(link, WHIP.linkGrip, WHIP.linkSideGrip);
    try {
      link.joint = world.createImpulseJoint(RAPIER.JointData.rope(link.len, { x: pRear.x, y: pRear.y, z: pRear.z }, { x: front.x, y: front.y, z: front.z }), pBody, body, true);
    } catch {
      link.joint = null;
    }
    if (!link.joint) {
      this.restore(link, false);
      return false;
    }
    body.wakeUp();
    this.ctx.physicsBudget?.track(body, { owner: 'whiplash', priority: Infinity });
    link.hook = (dt) => this.drive(link, dt);
    fv.driveHook = link.hook;
    const lv = body.linvel(_lv as RAPIER.Vector);
    link.vx = link.sx = lv.x;
    link.vy = link.sy = lv.y;
    link.vz = link.sz = lv.z;
    LINKED.add(fv);
    this.links.push(link);
    this.mass += fv.mass;
    this.updateCcd();
    return true;
  }

  private setMass(l: Link, m: number): void {
    l.fv.mass = m;
    try {
      (l.fv as unknown as MassFix).applyMass?.();
    } catch {
      /* body gone */
    }
  }

  private setGrip(l: Link, grip: number, side: number): void {
    const c = l.fv.controller;
    if (!c) return;
    const h = l.fv.def.handling;
    const n = c.numWheels();
    for (let i = 0; i < n; i++) {
      const f = l.front1[i] === 1;
      c.setWheelFrictionSlip(i, (f ? h.gripF : h.gripR) * grip);
      c.setWheelSideFrictionStiffness(i, (f ? h.sideF : h.sideR) * side);
    }
  }

  private updateCcd(): void {
    const n = this.links.length;
    const from = n - Math.max(0, Math.floor(WHIP.ccdLast));
    for (let i = 0; i < n; i++) {
      const l = this.links[i];
      const want = i >= from;
      if (want !== l.ccd) {
        l.ccd = want;
        try {
          l.body.enableCcd(want);
        } catch {
          /* body gone */
        }
      }
    }
  }

  /** FleetVehicle.driveHook of a link: a free-rolling trailer, front wheels steered along the cable. */
  private drive(l: Link, _dt: number): void {
    const c = l.fv.controller;
    const head = this.head;
    if (!c || !head) return;
    const prevBody = l.idx > 0 ? this.links[l.idx - 1]?.body : head.body;
    const prevRear = l.idx > 0 ? this.links[l.idx - 1]?.rear : head.rear;
    let steer = 0;
    if (prevBody && prevRear) {
      anchorWorld(prevBody, prevRear, _a);
      anchorWorld(l.body, l.front, _b);
      // into the link's frame (_q = its rotation after anchorWorld)
      _a.sub(_b).applyQuaternion(_q.invert());
      steer = THREE.MathUtils.clamp(Math.atan2(_a.x, Math.max(0.5, _a.z)), -0.5, 0.5);
    }
    const n = c.numWheels();
    const F = this.kind === 'player' && !this.reel ? (this.throttle * WHIP.linkDrive * l.fv.mass) / Math.max(1, n) : 0;
    for (let w = 0; w < n; w++) {
      c.setWheelSteering(w, l.front1[w] ? steer : 0);
      c.setWheelEngineForce(w, F);
      c.setWheelBrake(w, 0);
    }
  }

  /** Per fixed step (before the physics step): validity, taut clanks, reel, whip assist, speed cap, stats. */
  step(dt: number): void {
    const head = this.head;
    const n0 = this.links.length;
    if (!n0) {
      this.tipSpeed = 0;
      this.lengthM = 0;
      return;
    }
    if (!head) {
      this.cutFrom(0, false);
      return;
    }
    const world = this.ctx.physics.world;
    anchorWorld(head.body, head.centre, _hp);
    let len = head.half.z;
    this.centroid.set(0, 0, 0);
    const n = this.links.length;
    for (let i = 0; i < n; i++) {
      const l = this.links[i];
      const fv = l.fv;
      if (!fv.alive || fv.dead || fv.body !== l.body || !l.joint || !l.joint.isValid() || !world.getImpulseJoint(l.joint.handle)) {
        this.cutFrom(i, true);
        break;
      }
      const pBody = i > 0 ? this.links[i - 1].body : head.body;
      const pRear = i > 0 ? this.links[i - 1].rear : head.rear;
      anchorWorld(pBody, pRear, _a);
      anchorWorld(l.body, l.front, _b);
      const dx = _a.x - _b.x, dy = _a.y - _b.y, dz = _a.z - _b.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > 40) {
        this.cutFrom(i, false);
        break;
      }
      len += d + fv.half.z * 2;
      const lv = l.body.linvel(_lv as RAPIER.Vector);
      // snap taut: the hitches separating fast as the cable reaches its length
      const taut = d >= l.len * 0.96;
      if (taut && !l.taut && d > 1e-3) {
        const pv = i > 0 ? this.links[i - 1] : null;
        const ax = pv ? pv.vx : head.body.linvel(_rv as RAPIER.Vector).x;
        const ay = pv ? pv.vy : _rv.y;
        const az = pv ? pv.vz : _rv.z;
        const rel = ((lv.x - ax) * -dx + (lv.y - ay) * -dy + (lv.z - az) * -dz) / d;
        if (rel > WHIP.clankSpeed) {
          l.glow = Math.min(1, 0.4 + rel / 25);
          if (this.kind === 'player') this.sound?.clank(rel / 20);
        }
      }
      l.taut = taut;
      // reel in: every link pulled toward the hitch ahead (the chain bunches up behind you)
      if (this.reel && d > 0.6) {
        const k = (fv.mass * WHIP.reelPull * dt) / d;
        _imp.x = dx * k;
        _imp.y = dy * k * 0.2;
        _imp.z = dz * k;
        l.body.applyImpulse(_imp as RAPIER.Vector, true);
      }
      // whip assist: tangential push about the head, ∝ (i/n)², the last 3 links × crackAssist
      if (this.swing !== 0) {
        const t = l.body.translation(_t as RAPIER.Vector);
        const rx = t.x - _hp.x, rz = t.z - _hp.z;
        const r = Math.sqrt(rx * rx + rz * rz);
        if (r > 2) {
          const w = ((i + 1) / n) * ((i + 1) / n) * (i >= n - 3 ? WHIP.crackAssist : 1);
          const k = (fv.mass * Math.abs(this.swing) * w * dt) / r;
          const s = this.swing > 0 ? 1 : -1;
          _imp.x = s * rz * k;
          _imp.y = 0;
          _imp.z = -s * rx * k;
          l.body.applyImpulse(_imp as RAPIER.Vector, true);
        }
      }
      let sp = len3(lv.x, lv.y, lv.z);
      if (sp > WHIP.maxSpeed) {
        const k = WHIP.maxSpeed / sp;
        _imp.x = lv.x * k;
        _imp.y = lv.y * k;
        _imp.z = lv.z * k;
        l.body.setLinvel(_imp as RAPIER.Vector, true);
        sp = WHIP.maxSpeed;
      }
      l.speed = sp;
      l.vx = lv.x;
      l.vy = lv.y;
      l.vz = lv.z;
      const p = l.body.translation(_t as RAPIER.Vector);
      this.centroid.x += p.x;
      this.centroid.y += p.y;
      this.centroid.z += p.z;
    }
    const m = this.links.length;
    if (!m) {
      this.tipSpeed = 0;
      this.lengthM = 0;
      return;
    }
    this.centroid.multiplyScalar(1 / m);
    const tip = this.links[m - 1];
    this.tipSpeed = tip.speed;
    const tp = tip.body.translation(_t as RAPIER.Vector);
    this.tipPos.set(tp.x, tp.y, tp.z);
    this.tipVel.set(tip.vx, tip.vy, tip.vz);
    this.lengthM = len;
  }

  /** Release links i..end. fling = CUT: each keeps its velocity + an outward roll. Returns how many went. */
  cutFrom(i: number, fling: boolean): number {
    let n = 0;
    for (let k = this.links.length - 1; k >= i && k >= 0; k--) {
      const l = this.links[k];
      this.links.splice(k, 1);
      this.restore(l, fling);
      n++;
    }
    this.mass = 0;
    for (const l of this.links) this.mass += l.fv.mass;
    this.updateCcd();
    return n;
  }

  private restore(l: Link, fling: boolean): void {
    const world = this.ctx.physics.world;
    const j = l.joint;
    l.joint = null;
    try {
      if (j && j.isValid() && world.getImpulseJoint(j.handle)) world.removeImpulseJoint(j, true);
    } catch {
      /* gone with its body */
    }
    const fv = l.fv;
    LINKED.delete(fv);
    if (fv.driveHook === l.hook) fv.driveHook = null;
    fv.pinned = false;
    if (!fv.alive || !fv.body || fv.body !== l.body) return;
    this.setMass(l, l.mass0);
    this.setGrip(l, 1, 1);
    if (l.ccd) {
      l.ccd = false;
      l.body.enableCcd(l.speed > 30);
    }
    this.ctx.physicsBudget?.track(l.body, { owner: 'fleet', priority: 6 });
    if (fling && !fv.dead) {
      // a broken necklace: each bead keeps its velocity, rolls outward
      const r = l.body.rotation(_r as RAPIER.Rotation);
      _q.set(r.x, r.y, r.z, r.w);
      _b.set(0, 0, 1).applyQuaternion(_q);
      const m = l.mass0 * WHIP.cutRoll * (Math.random() < 0.5 ? -1 : 1) * Math.min(1.5, 0.3 + l.speed / 30);
      _imp.x = _b.x * m;
      _imp.y = _b.y * m;
      _imp.z = _b.z * m;
      l.body.applyTorqueImpulse(_imp as RAPIER.Vector, true);
      _imp.x = 0;
      _imp.y = l.mass0 * Math.min(4, l.speed * 0.06);
      _imp.z = 0;
      l.body.applyImpulse(_imp as RAPIER.Vector, true);
    }
  }

  /** Hand the links' D01 handles to a skip set (their own sweep doesn't hit them). */
  isLinkHandle(h: DestructibleHandle): boolean {
    return LINKED.has(h.spec.owner as FleetVehicleHandle);
  }
}
