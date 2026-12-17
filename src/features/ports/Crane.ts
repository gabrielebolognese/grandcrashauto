import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { PORTS } from './config';
import { CRANE_V, DECK_Y, FACE_V, LIVERIES, type PortSite } from './gen';
import type { PortKit } from './kit';

/**
 * T5-N03 · One ship-to-shore gantry crane: 4 legs on the quay rails (gauge 30.5 m), portal at 46 m, a 118 m boom
 * (65 m out over the water), an A-frame to 82 m, machinery house, trolley + cab + spreader (sometimes with a box).
 * Drawn as ~40 pieces of the shared crane kit (one draw for every crane of every port).
 *
 * Crane frame (x, y, z) = (along the quay, up from the deck, inland); the boom points to −z. A D01 destructible with
 * 5 parts (4 legs, the boom): a dead leg (or boom) TOPPLES the crane ALONG the quay, away from the hit: a scripted
 * rigid fall about the outer rail edge (θ'' = K·(sin θ + 0.12)) on a kinematic body (it shoves cars, containers,
 * people), a domino kick to the neighbour when its apex reaches it, the outer boom slumping over the quay edge into
 * the water (or onto the moored ship) on landing.
 */

export const enum Grp {
  Main = 0,
  Outer = 1,
  Trolley = 2,
  Spreader = 3,
  Cable = 4,
}

interface Piece {
  slot: number;
  grp: Grp;
  local: THREE.Matrix4;
  color: THREE.Color;
  beacon: boolean;
}

const ZERO = new THREE.Matrix4().set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _g = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Color();
const _e = new THREE.Euler();
const Z_AXIS = new THREE.Vector3(0, 0, 1);
const X_AXIS = new THREE.Vector3(1, 0, 0);

const LEG_X = 9;
const LEG_Z = 15.25;
const BOOM_Y = 48.5;
const BOOM_TIP = -78;
const BOOM_BACK = 40;
const APEX = { y: 82, z: 6 };
const FACE_Z = FACE_V - CRANE_V;
/** static collider centres (crane frame), in addColliders order: 4 legs, the boom, the house */
const COL_OFFS: [number, number, number][] = [
  [-LEG_X, 23.5, -LEG_Z], [-LEG_X, 23.5, LEG_Z], [LEG_X, 23.5, -LEG_Z], [LEG_X, 23.5, LEG_Z],
  [0, BOOM_Y, (BOOM_TIP + BOOM_BACK) / 2], [0, 54.5, 27],
];
export const CRANE_DIM = { LEG_X, LEG_Z, BOOM_Y, BOOM_TIP, BOOM_BACK, APEX_Y: APEX.y };

export interface CraneHost {
  ctx: GameContext;
  kit: PortKit;
  P: PortSite;
  /** LOCAL port frame (rotation + the quay centre). */
  frame: THREE.Matrix4;
  /** a crane started to fall (first one of the port → slow-mo) */
  onFall(c: GantryCrane): void;
  /** the falling crane's apex reached its neighbour (domino) */
  onContact(c: GantryCrane, at: THREE.Vector3): void;
  /** landed (LOCAL point mid-length) */
  onLand(c: GantryCrane): void;
  /** the outer boom hit the water / the moored ship (LOCAL tip) */
  onBoomDown(c: GantryCrane, tip: THREE.Vector3): void;
  /** a carried box comes loose (LOCAL world matrix of the box, velocity) */
  dropLoad(c: GantryCrane, m: THREE.Matrix4, v: THREE.Vector3, livery: number): void;
}

export class GantryCrane {
  readonly pieces: Piece[] = [];
  /** rail offset along the quay (playable crane), trolley z, spreader height above the deck */
  du = 0;
  trolleyZ = -30;
  hoistY = 30;
  /** 0 standing · 1 falling · 2 down */
  state = 0;
  theta = 0;
  omega = 0;
  thetaRest = Math.PI / 2;
  dir = 1;
  foldL = 0;
  foldLTarget = 0;
  foldW = 0;
  foldWTarget = 0;
  /** the moored ship under the boom stops its slump (rad) */
  foldLimit = Infinity;
  private foldDone = false;
  contacted = false;
  carrying: boolean;
  loadLivery: number;
  /** a playable crane's grabbed thing hides the carried box */
  operated = false;
  handle: DestructibleHandle | null = null;
  private cols: RAPIER_T.Collider[] = [];
  private body: RAPIER_T.RigidBody | null = null;
  private beaconT = 0;
  private beaconOn = false;
  dirty = true;
  readonly u: number;
  /** LOCAL crane frame (written by pose()) */
  readonly F = new THREE.Matrix4();
  private readonly foldWM = new THREE.Matrix4();
  private readonly loadPiece: Piece;
  /** neighbour cranes (−u, +u), filled by the port */
  prev: GantryCrane | null = null;
  next: GantryCrane | null = null;

  constructor(private host: CraneHost, readonly index: number) {
    const P = host.P;
    this.u = P.craneU[index];
    const paint = P.craneColor;
    const dark = 0x3a3d44, white = 0xf4f1ea, yellow = 0xf2c14e, aqua = 0x5cc8d6;
    const h = (P.seed ^ (index * 2654435761)) >>> 0;
    this.carrying = h % 3 !== 0;
    this.loadLivery = h % LIVERIES.length;
    this.trolleyZ = -24 - (h % 37);
    this.hoistY = 14 + ((h >>> 5) % 24);
    const box = (x: number, y: number, z: number, sx: number, sy: number, sz: number, color: number, grp = Grp.Main, beacon = false): Piece => {
      const local = new THREE.Matrix4().compose(_p.set(x, y, z), _q.identity(), _s.set(sx, sy, sz));
      const pc: Piece = { slot: -1, grp, local, color: new THREE.Color(color), beacon };
      this.pieces.push(pc);
      return pc;
    };
    const beam = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, w: number, color: number, grp = Grp.Main): void => {
      _a.set(ax, ay, az);
      _b.set(bx, by, bz);
      const L = _a.distanceTo(_b);
      _p.copy(_a).add(_b).multiplyScalar(0.5);
      _q.setFromUnitVectors(Z_AXIS, _b.sub(_a).normalize());
      const local = new THREE.Matrix4().compose(_p, _q, _s.set(w, w, L));
      this.pieces.push({ slot: -1, grp, local, color: new THREE.Color(color), beacon: false });
    };
    for (const sx of [-LEG_X, LEG_X]) {
      for (const sz of [-LEG_Z, LEG_Z]) {
        box(sx, 23.5, sz, 1.8, 45, 1.8, paint);
        box(sx, 0.7, sz, 2.6, 1.4, 6.2, dark);
      }
      box(sx, 2.4, 0, 2.2, 2.2, 2 * LEG_Z + 2, paint);
      beam(sx, 5, -LEG_Z, sx, 44, LEG_Z, 0.9, paint);
      box(sx, 46, 0, 2.4, 2.6, 2 * LEG_Z + 2.4, paint);
    }
    for (const sz of [-LEG_Z, LEG_Z]) box(0, 46, sz, 2 * LEG_X + 2.4, 2.6, 2.4, paint);
    // boom: inner (over the quay, + backreach) and outer (over the water) girders, ties
    const innerL = BOOM_BACK - FACE_Z, outerL = FACE_Z - BOOM_TIP;
    for (const sx of [-4.5, 4.5]) {
      box(sx, BOOM_Y, (BOOM_BACK + FACE_Z) / 2, 1.4, 3.4, innerL, paint);
      box(sx, BOOM_Y, (FACE_Z + BOOM_TIP) / 2, 1.4, 3.4, outerL, paint, Grp.Outer);
    }
    for (const z of [-10, 5, 20, 35]) box(0, BOOM_Y + 1.6, z, 9, 0.5, 0.8, white);
    for (const z of [-74, -60, -46, -32]) box(0, BOOM_Y + 1.6, z, 9, 0.5, 0.8, white, Grp.Outer);
    // A-frame, apex, stays
    for (const sx of [-8, 8]) beam(sx, BOOM_Y + 1, 14, sx * 0.19, APEX.y, APEX.z, 1.5, paint);
    box(0, APEX.y, APEX.z, 4.5, 1.6, 2.6, paint);
    for (const sx of [-4.5, 4.5]) {
      beam(0, APEX.y, APEX.z, sx, BOOM_Y + 1.6, BOOM_TIP + 2, 0.35, white, Grp.Outer);
      beam(0, APEX.y, APEX.z, sx, BOOM_Y + 1.6, -40, 0.35, white, Grp.Outer);
      beam(0, APEX.y, APEX.z, sx, BOOM_Y + 1.6, BOOM_BACK - 2, 0.4, white);
    }
    // machinery house with a painted band
    box(0, 54.5, 27, 11, 7, 15, white);
    box(0, 56.5, 27, 11.1, 1.1, 15.1, paint);
    // trolley + cab
    box(0, BOOM_Y - 1.8, 0, 7, 2.2, 7, yellow, Grp.Trolley);
    box(3.6, BOOM_Y - 4.6, 1.5, 2.8, 3, 3.6, white, Grp.Trolley);
    box(3.6, BOOM_Y - 4.3, -0.32, 2.6, 1.6, 0.1, aqua, Grp.Trolley);
    // spreader (+ the carried box) and cables
    box(0, 0, 0, 2.6, 0.7, 12.4, yellow, Grp.Spreader);
    this.loadPiece = box(0, -1.65, 0, 2.44, 2.59, 12.19, LIVERIES[this.loadLivery], Grp.Spreader);
    for (const cx of [-1, 1]) for (const cz of [-5, 5]) box(cx, 0, cz, 0.12, 1, 0.12, 0x2a2c30, Grp.Cable);
    // beacons: apex and boom tip
    box(0, APEX.y + 1.3, APEX.z, 1, 1, 1, 0xff2a1a, Grp.Main, true);
    box(0, BOOM_Y + 2.4, BOOM_TIP + 1, 1, 1, 1, 0xff2a1a, Grp.Outer, true);
  }

  /** Base point (LOCAL) of the crane frame. */
  base(out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, 0, 0).applyMatrix4(this.F);
  }

  /** ABSOLUTE u of the crane now (rails). */
  get uNow(): number {
    return this.u + this.du;
  }

  add(): void {
    const K = this.host.kit;
    this.pose();
    for (const pc of this.pieces) {
      if (pc.slot >= 0) continue;
      const pool = pc.beacon ? K.beacons : K.crane;
      pc.slot = pool.add(this.matrixOf(pc, _m), pc.color);
    }
    this.dirty = false;
  }

  remove(): void {
    const K = this.host.kit;
    for (const pc of this.pieces) {
      if (pc.slot >= 0) (pc.beacon ? K.beacons : K.crane).remove(pc.slot);
      pc.slot = -1;
    }
    this.dropColliders();
    this.dropBody();
    if (this.handle) {
      this.handle.unregister();
      this.handle = null;
    }
  }

  /** The crane frame from the port frame, the rail offset and the fall. */
  pose(): void {
    const F = this.F;
    F.copy(this.host.frame);
    _m.makeTranslation(this.uNow, DECK_Y, CRANE_V);
    F.multiply(_m);
    if (this.theta !== 0) {
      const px = this.dir * LEG_X;
      _m.makeTranslation(px, 0, 0);
      F.multiply(_m);
      _m.makeRotationAxis(Z_AXIS, -this.dir * this.theta);
      F.multiply(_m);
      _m.makeTranslation(-px, 0, 0);
      F.multiply(_m);
    }
    if (this.foldW !== 0) {
      // the slump over the quay edge: about the port's u axis through the quay face at the lying boom's height
      _b.set(1, 0, 0).transformDirection(this.host.frame);
      const pivot = _p.set(this.uNow, DECK_Y + 12, FACE_V).applyMatrix4(this.host.frame);
      this.foldWM.makeTranslation(pivot.x, pivot.y, pivot.z);
      _m.makeRotationAxis(_b, -this.foldW);
      this.foldWM.multiply(_m);
      _m.makeTranslation(-pivot.x, -pivot.y, -pivot.z);
      this.foldWM.multiply(_m);
    }
  }

  private matrixOf(pc: Piece, out: THREE.Matrix4): THREE.Matrix4 {
    if (pc === this.loadPiece && (!this.carrying || this.operated)) return out.copy(ZERO);
    switch (pc.grp) {
      case Grp.Main:
        return out.multiplyMatrices(this.F, pc.local);
      case Grp.Outer: {
        _g.makeTranslation(0, BOOM_Y, FACE_Z);
        _m2.makeRotationAxis(X_AXIS, -this.foldL);
        _g.multiply(_m2);
        _m2.makeTranslation(0, -BOOM_Y, -FACE_Z);
        _g.multiply(_m2);
        out.multiplyMatrices(this.F, _g).multiply(pc.local);
        if (this.foldW !== 0) out.premultiply(this.foldWM);
        return out;
      }
      case Grp.Trolley:
        _g.makeTranslation(0, 0, this.trolleyZ);
        return out.multiplyMatrices(this.F, _g).multiply(pc.local);
      case Grp.Spreader:
        _g.makeTranslation(0, this.hoistY, this.trolleyZ);
        return out.multiplyMatrices(this.F, _g).multiply(pc.local);
      case Grp.Cable: {
        const top = BOOM_Y - 2.9, bot = this.hoistY + 0.35;
        const L = Math.max(0.1, top - bot);
        _p.setFromMatrixPosition(pc.local);
        _g.compose(_a.set(_p.x, (top + bot) / 2, _p.z + this.trolleyZ), _q.identity(), _s.set(0.12, L, 0.12));
        return out.multiplyMatrices(this.F, _g);
      }
    }
    return out;
  }

  /** Write every piece (after a pose change). */
  write(): void {
    const K = this.host.kit;
    this.pose();
    for (const pc of this.pieces) {
      if (pc.slot < 0) continue;
      (pc.beacon ? K.beacons : K.crane).set(pc.slot, this.matrixOf(pc, _m));
    }
    this.dirty = false;
  }

  /** World matrix of the spreader (LOCAL) and of the carried box. */
  spreaderMatrix(out: THREE.Matrix4): THREE.Matrix4 {
    _g.makeTranslation(0, this.hoistY, this.trolleyZ);
    return out.multiplyMatrices(this.F, _g);
  }

  /** LOCAL world matrix of the carried box. */
  loadMatrix(out: THREE.Matrix4): THREE.Matrix4 {
    _g.makeTranslation(0, this.hoistY, this.trolleyZ);
    return out.multiplyMatrices(this.F, _g).multiply(this.loadPiece.local);
  }

  setCarrying(on: boolean, livery = this.loadLivery): void {
    this.carrying = on;
    this.loadLivery = livery;
    this.loadPiece.color.setHex(LIVERIES[livery % LIVERIES.length]);
    if (this.loadPiece.slot >= 0) this.host.kit.crane.setColor(this.loadPiece.slot, this.loadPiece.color);
    this.dirty = true;
  }

  // ─────────────────────────────── D01 + colliders ───────────────────────────────
  register(): void {
    const ctx = this.host.ctx;
    const dmg = ctx.damage;
    if (!dmg || this.handle) return;
    this.pose();
    const center = new THREE.Vector3(0, 42, -15).applyMatrix4(this.F);
    const parts = [];
    for (const sx of [-LEG_X, LEG_X]) for (const sz of [-LEG_Z, LEG_Z]) parts.push({ offset: new THREE.Vector3(sx, 23.5 - 42, sz + 15), half: new THREE.Vector3(1.6, 23, 1.6), hp: PORTS.crane.legHp, material: 'metal' as const });
    parts.push({ offset: new THREE.Vector3(0, BOOM_Y - 42, (BOOM_TIP + BOOM_BACK) / 2 + 15), half: new THREE.Vector3(5.5, 2.6, (BOOM_BACK - BOOM_TIP) / 2), hp: PORTS.crane.boomHp, material: 'metal' as const });
    this.handle = dmg.register({
      kind: 'structure', material: 'metal', center, half: new THREE.Vector3(12, 42, 62), yaw: this.host.P.yaw + Math.PI, hp: Infinity, parts,
      owner: this, height: 84,
      onHit: () => {},
      onPartDestroyed: (_h, part, hit) => this.partDown(part, hit),
      onRestore: () => this.restore(true),
    });
  }

  private partDown(part: number, hit: DamageHit): void {
    if (this.state !== 0) return;
    let d = hit.dir.x * this.host.P.tx + hit.dir.z * this.host.P.tz;
    if (part < 4 && Math.abs(d) < 0.25) d = (part < 2 ? -1 : 1) * -1; // a leg on the −u side gone: it leans that way
    if (part === 4) this.foldLTarget = PORTS.crane.fold;
    this.topple(d >= 0 ? 1 : -1, PORTS.crane.omega0 + Math.min(0.25, hit.amount / 20000));
  }

  /** Static colliders (within the collider radius of the player): 4 legs, the boom, the house. */
  addColliders(): void {
    if (this.cols.length || this.state !== 0) return;
    const ctx = this.host.ctx;
    const w = ctx.physics.world;
    this.pose();
    _q.setFromRotationMatrix(this.F);
    const grp = groups(G.WORLD, G.ALL);
    const add = (x: number, y: number, z: number, hx: number, hy: number, hz: number): void => {
      _p.set(x, y, z).applyMatrix4(this.F);
      const c = w.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(_p.x, _p.y, _p.z).setRotation(_q).setCollisionGroups(grp).setFriction(0.6));
      ctx.physics.tag(c, { kind: 'building', material: 'metal' });
      this.cols.push(c);
      this.handle?.bindCollider(c.handle);
    };
    for (const sx of [-LEG_X, LEG_X]) for (const sz of [-LEG_Z, LEG_Z]) add(sx, 23.5, sz, 1, 23.5, 1);
    add(0, BOOM_Y, (BOOM_TIP + BOOM_BACK) / 2, 5.4, 1.8, (BOOM_BACK - BOOM_TIP) / 2);
    add(0, 54.5, 27, 5.5, 3.5, 7.5);
  }

  /** Playable: roll along the rails (static colliders + the D01 box follow). */
  moveTo(du: number): void {
    if (du === this.du) return;
    this.du = du;
    this.dirty = true;
    if (this.state !== 0) return;
    this.pose();
    if (this.cols.length) {
      const offs = COL_OFFS;
      for (let k = 0; k < this.cols.length && k < offs.length; k++) {
        _p.set(offs[k][0], offs[k][1], offs[k][2]).applyMatrix4(this.F);
        try {
          this.cols[k].setTranslation(_p);
        } catch {
          /* gone */
        }
      }
    }
    if (this.handle) {
      _p.set(0, 42, -15).applyMatrix4(this.F);
      this.handle.setPose(_p, this.host.P.yaw + Math.PI);
    }
  }

  /** LOCAL point in the crane frame (x, y, z) → out. */
  toWorld(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x, y, z).applyMatrix4(this.F);
  }

  dropColliders(): void {
    const w = this.host.ctx.physics.world;
    for (const c of this.cols) {
      try {
        if (w.getCollider(c.handle)) w.removeCollider(c, false);
      } catch {
        /* gone */
      }
    }
    this.cols.length = 0;
  }

  get hasColliders(): boolean {
    return this.cols.length > 0 || !!this.body;
  }

  private dropBody(): void {
    const b = this.body;
    this.body = null;
    if (!b) return;
    try {
      const w = this.host.ctx.physics.world;
      if (w.getRigidBody(b.handle)) w.removeRigidBody(b);
    } catch {
      /* gone */
    }
  }

  /** The falling / fallen crane's body (kinematic while it falls, fixed once down). */
  private makeBody(): void {
    if (this.body) return;
    const ctx = this.host.ctx;
    const w = ctx.physics.world;
    _p.setFromMatrixPosition(this.F);
    _q.setFromRotationMatrix(this.F);
    const b = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(_p.x, _p.y, _p.z).setRotation(_q));
    const grp = groups(G.WORLD, G.ALL);
    const add = (x: number, y: number, z: number, hx: number, hy: number, hz: number): void => {
      const c = w.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setCollisionGroups(grp).setFriction(0.7), b);
      ctx.physics.tag(c, { kind: 'building', material: 'metal' });
    };
    add(0, 24, 0, LEG_X + 1, 23, LEG_Z + 1);
    add(0, BOOM_Y, (FACE_Z + BOOM_BACK) / 2, 5.4, 1.8, (BOOM_BACK - FACE_Z) / 2);
    add(0, APEX.y - 14, APEX.z + 4, 2, 15, 4);
    this.body = b;
  }

  // ─────────────────────────────── the fall ───────────────────────────────
  /** Start toppling toward ±u (dir), with an initial angular speed. */
  topple(dir: number, omega0: number): boolean {
    if (this.state !== 0) return false;
    this.state = 1;
    this.dir = dir >= 0 ? 1 : -1;
    this.omega = Math.max(0.05, omega0);
    this.theta = 0.002;
    this.contacted = false;
    this.dropColliders();
    this.makeBody();
    this.host.onFall(this);
    // a carried box comes loose off the spreader
    if (this.carrying && !this.operated) {
      this.pose();
      this.loadMatrix(_m);
      _p.set(this.dir * 3, -1, 0).transformDirection(this.host.frame).multiplyScalar(2);
      this.carrying = false;
      this.dirty = true;
      this.host.dropLoad(this, _m, _p, this.loadLivery);
    }
    return true;
  }

  /** Neighbour in the fall direction. */
  ahead(): GantryCrane | null {
    return this.dir > 0 ? this.next : this.prev;
  }

  private restAngle(): number {
    const n = this.ahead();
    if (n && n.state !== 0) {
      const gap = Math.abs(n.uNow - this.uNow);
      return Math.PI / 2 - Math.atan2(18, Math.max(20, gap - LEG_X));
    }
    return Math.PI / 2 - 0.015;
  }

  /** Fixed-rate fall (game dt). Returns true while it moves. */
  step(dt: number): boolean {
    if (this.state === 1) {
      const C = PORTS.crane;
      this.omega += C.K * (Math.sin(this.theta) + C.lean) * dt;
      this.theta += this.omega * dt;
      this.thetaRest = this.restAngle();
      // the apex reaches the neighbour: domino
      const n = this.ahead();
      if (!this.contacted && n && n.state === 0) {
        const gap = Math.abs(n.uNow - this.uNow);
        const reach = LEG_X - LEG_X * Math.cos(this.theta) + APEX.y * Math.sin(this.theta);
        if (reach >= gap - LEG_X - 1.5) {
          this.contacted = true;
          _p.set(this.dir * reach, APEX.y * Math.cos(this.theta), APEX.z).applyMatrix4(this.F);
          n.topple(this.dir, this.omega * PORTS.crane.dominoKick + 0.08);
          this.host.onContact(this, _p);
          this.omega *= PORTS.crane.contactDamp;
        }
      }
      if (this.theta >= this.thetaRest) {
        this.theta = this.thetaRest;
        this.omega = 0;
        this.state = 2;
        if (this.foldLTarget === 0) this.foldLTarget = 0.06;
        this.foldWTarget = Math.min(PORTS.crane.fold, this.foldLimit);
        this.landed();
      }
      this.moveBody();
      this.dirty = true;
    }
    if (this.foldL !== this.foldLTarget) {
      this.foldL = Math.min(this.foldLTarget, this.foldL + dt * 0.5);
      this.dirty = true;
    }
    if (this.state === 2 && this.foldW < this.foldWTarget) {
      this.foldW = Math.min(this.foldWTarget, this.foldW + dt * 0.9);
      this.dirty = true;
      if (this.foldW >= this.foldWTarget && !this.foldDone) {
        this.foldDone = true;
        this.pose();
        _p.set(0, BOOM_Y, BOOM_TIP).applyMatrix4(this.F).applyMatrix4(this.foldWM);
        this.host.onBoomDown(this, _p);
      }
    }
    return this.state === 1;
  }

  /** The outer boom stops where it meets the ship deck (the port sets this when a ship is moored under it). */
  limitFold(rad: number): void {
    this.foldLimit = rad;
  }

  private moveBody(): void {
    const b = this.body;
    if (!b) return;
    this.pose();
    _p.setFromMatrixPosition(this.F);
    _q.setFromRotationMatrix(this.F);
    b.setNextKinematicTranslation(_p);
    b.setNextKinematicRotation(_q);
  }

  private landed(): void {
    const b = this.body;
    if (b) {
      this.pose();
      _p.setFromMatrixPosition(this.F);
      _q.setFromRotationMatrix(this.F);
      b.setTranslation(_p, false);
      b.setRotation(_q, false);
      b.setBodyType(RAPIER.RigidBodyType.Fixed, false);
    }
    this.host.onLand(this);
  }

  /** LOCAL point along the lying crane (t 0 = base, 1 = apex end). */
  pointAlong(t: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, APEX.y * t, -10).applyMatrix4(this.F);
  }

  /** Beacons blink (1 Hz) — also while it falls. */
  blink(rdt: number): void {
    this.beaconT += rdt;
    const on = this.beaconT % 1.1 < 0.35;
    if (on === this.beaconOn) return;
    this.beaconOn = on;
    _c.setHex(on ? 0xff3020 : 0x401010);
    if (on) _c.multiplyScalar(3);
    for (const pc of this.pieces) if (pc.beacon && pc.slot >= 0) this.host.kit.beacons.setColor(pc.slot, _c);
  }

  /** Stand it up again (D01 restore / port reset). */
  restore(fromD01 = false): void {
    this.dropBody();
    this.state = 0;
    this.theta = this.omega = 0;
    this.foldL = this.foldLTarget = this.foldW = this.foldWTarget = 0;
    this.foldDone = false;
    this.contacted = false;
    this.dirty = true;
    if (!fromD01) this.handle?.restore();
  }

  /** Is the crane standing? */
  get up(): boolean {
    return this.state === 0;
  }

  /** Euler of the frame (debug). */
  yawDeg(): number {
    _e.setFromRotationMatrix(this.F);
    return (_e.y * 180) / Math.PI;
  }
}
