import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import { BodyInterpolator } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { len3 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import type { LotRec } from '../citydamage/lots';
import { F_GLASS } from '../citydamage/lots';
import { boxCorners, clipBox, planeDist, type CutPlane } from './clip';
import { SEVER } from './config';
import type { Cap, CapMesh, CutFacades } from './render';

const _corn = new Float64Array(24);
const _mA = new THREE.Matrix4();
const _mB = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _lv = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _rt = { x: 0, y: 0, z: 0 };
const _pts = new Float32Array(14 * 3);

export const ST_HOLD = 0, ST_FREE = 1, ST_GONE = 2;

/** What the system offers a piece (effects, budgets). */
export interface PieceHost {
  readonly ctx: GameContext;
  readonly facades: CutFacades;
  readonly caps: CapMesh;
  onSlide(p: SeveredLot): void;
  onLand(p: SeveredLot, x: number, y: number, z: number, dv: number): void;
  onStumpDown(p: SeveredLot): void;
}

/** One section of the lot as a plain box (sections and rooftop tanks). */
interface SecBox {
  ax: number; az: number; y: number; w: number; h: number; d: number; yaw: number;
  style: number; seed: number; floorH: number; baseOff: number; groundH: number; lit: number; tower: number;
  cr: number; cg: number; cb: number; ar: number; ag: number; ab: number;
}

const _tc = new THREE.Color();

/**
 * A severed D02 building: the part above the plane is ONE rigid body (a convex hull per clipped section, ≤ 48),
 * kinematic for the beat, then dynamic on the stump's cut face (friction SEVER.cutFriction); the stump is a fixed
 * body with the lower hulls. Both draw through the shared CutFacades (discard plane per instance) + CapMesh.
 * The lot itself was taken from D02 (`takeLot`: hidden, collider off, handle killed silently: D01 restore brings it
 * back, and then this goes).
 */
export class SeveredLot {
  state = ST_HOLD;
  t = 0;
  holdS = 1;
  slideT = -1;
  shaveAt = 1;
  shaved = false;
  /** Upper / lower facade slot ranges. */
  upStart = -1;
  nUp = 0;
  loStart = -1;
  nLo = 0;
  /** Upper instances relative to the body rest frame (16 per slot). */
  rest = new Float32Array(0);
  capsUp: Cap[] = [];
  capsLo: Cap[] = [];
  body: RAPIER.RigidBody | null = null;
  stump: RAPIER.RigidBody | null = null;
  readonly interp = new BodyInterpolator();
  readonly anchor = new THREE.Object3D();
  /** Rest pose of the upper body (LOCAL) and its bounds in the body frame. */
  readonly p0 = new THREE.Vector3();
  readonly bmin = new THREE.Vector3();
  readonly bmax = new THREE.Vector3();
  readonly n0 = new THREE.Vector3();
  mass = 0;
  /** Ground y, cut height (m above the ground at the plane point), top of the piece (m above ground). */
  ground = 0;
  cutH = 0;
  topH = 0;
  birth = 0;
  // fall tracking
  prevVy = 0;
  sweepT = 0;
  landT = -9;
  landed = 0;
  maxY = 0;
  creepT = 0;
  readonly creepDir = new THREE.Vector3();
  stillT = 0;
  hUp: DestructibleHandle | null = null;
  hLo: DestructibleHandle | null = null;
  stumpDown = false;
  /** The lot came back (D01 restore): drop everything. */
  dead = false;
  private secs: SecBox[] = [];
  /** Glass along the line: segment endpoints (LOCAL) for the system's pops. */
  readonly lineA = new THREE.Vector3();
  readonly lineB = new THREE.Vector3();

  constructor(private host: PieceHost, readonly lot: LotRec) {
    this.anchor.name = 'sever-piece';
    this.anchor.userData.owner = 'sever';
  }

  /** Build everything: 1 = severed, 0 = the plane misses it / not worth it, -1 = no room (nothing changed). */
  build(plane: CutPlane): number {
    const ctx = this.host.ctx;
    const lot = this.lot;
    const o = ctx.origin.offset;
    this.collectSecs();
    // classify
    const secs = this.secs;
    let nUp = 0, nLo = 0, crossed = 0, maxAbove = 0;
    const side = new Int8Array(secs.length); // 1 up only, -1 low only, 2 crossed
    for (let i = 0; i < secs.length; i++) {
      const s = secs[i];
      boxCorners(s.ax - o.x, s.y, s.az - o.z, s.w, s.h, s.d, s.yaw, _corn);
      const r = clipBox(_corn, plane);
      maxAbove = Math.max(maxAbove, r.maxUp);
      if (r.maxLo <= 1e-3) {
        side[i] = 1;
        nUp++;
      } else if (r.maxUp <= 1e-3) {
        side[i] = -1;
        nLo++;
      } else {
        side[i] = 2;
        nUp++;
        nLo++;
        crossed++;
      }
    }
    if (crossed === 0 || maxAbove < Math.max(0.3, SEVER.minAbove)) return 0;
    const fac = this.host.facades;
    if (this.host.caps.alloc.top + crossed * 24 > this.host.caps.alloc.cap) return -1;
    const up = fac.alloc.alloc(nUp);
    if (up < 0) return -1;
    const lo = nLo > 0 ? fac.alloc.alloc(nLo) : -1;
    if (nLo > 0 && lo < 0) {
      fac.release(up);
      return -1;
    }
    this.upStart = up;
    this.nUp = nUp;
    this.loStart = lo;
    this.nLo = nLo;
    this.rest = new Float32Array(nUp * 16);
    this.n0.set(plane.nx, plane.ny, plane.nz);
    this.birth = GLOBAL_UNIFORMS.uTime.value;
    // body rest frame = centroid of every upper point
    let cx = 0, cy = 0, cz = 0, cn = 0;
    for (let i = 0; i < secs.length; i++) {
      if (side[i] < 0) continue;
      const s = secs[i];
      boxCorners(s.ax - o.x, s.y, s.az - o.z, s.w, s.h, s.d, s.yaw, _corn);
      const r = clipBox(_corn, plane);
      for (let k = 0; k < r.nUp; k++) {
        cx += r.up[k * 3];
        cy += r.up[k * 3 + 1];
        cz += r.up[k * 3 + 2];
        cn++;
      }
    }
    if (cn === 0) {
      fac.release(up);
      if (lo >= 0) fac.release(lo);
      return 0;
    }
    const P0 = this.p0.set(cx / cn, cy / cn, cz / cn);
    this.ground = lot.y;
    this.cutH = Math.max(0, plane.py - lot.y);
    this.topH = lot.top;
    this.bmin.set(1e9, 1e9, 1e9);
    this.bmax.set(-1e9, -1e9, -1e9);
    // physics
    const world = ctx.physics.world;
    let body: RAPIER.RigidBody | null = null, stump: RAPIER.RigidBody | null = null;
    try {
      body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(P0.x, P0.y, P0.z).setCanSleep(true));
      stump = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(P0.x, P0.y, P0.z));
    } catch (err) {
      reportError('[sever] bodies failed', err);
      if (body) ctx.physics.removeBody(body);
      fac.release(up);
      if (lo >= 0) fac.release(lo);
      return -1;
    }
    this.body = body;
    this.stump = stump;
    const maxCol = Math.max(4, SEVER.maxColliders);
    let colsUp = 0, colsLo = 0;
    let ui = 0, li = 0;
    const M = fac.M;
    const caps = this.host.caps;
    let lineLen = -1;
    for (let i = 0; i < secs.length; i++) {
      const s = secs[i];
      const sd = side[i];
      const lx = s.ax - o.x, lz = s.az - o.z;
      boxCorners(lx, s.y, lz, s.w, s.h, s.d, s.yaw, _corn);
      const r = clipBox(_corn, plane);
      const c = Math.cos(s.yaw), sn = Math.sin(s.yaw);
      // the plane in the section frame
      const nlx = c * plane.nx - sn * plane.nz, nly = plane.ny, nlz = sn * plane.nx + c * plane.nz;
      const cc = planeDist(plane, lx, s.y, lz);
      if (sd >= 1) {
        const slot = up + ui;
        this.writeAttrs(slot, s);
        writeSecMatrix(M, slot * 16, lx, s.y, lz, s.w, s.h, s.d, c, sn);
        writeSecMatrix(this.rest, ui * 16, lx - P0.x, s.y - P0.y, lz - P0.z, s.w, s.h, s.d, c, sn);
        const k4 = slot * 4;
        if (sd === 2) {
          fac.CL[k4] = -nlx;
          fac.CL[k4 + 1] = -nly;
          fac.CL[k4 + 2] = -nlz;
          fac.CL[k4 + 3] = -cc;
        } else {
          fac.CL[k4] = fac.CL[k4 + 1] = fac.CL[k4 + 2] = 0;
          fac.CL[k4 + 3] = -1;
        }
        fac.CT[slot * 2] = this.birth;
        fac.CT[slot * 2 + 1] = sd === 2 ? 1 : 0;
        ui++;
        // collider: the upper hull
        const src = sd === 2 ? r.up : _corn;
        const n = sd === 2 ? r.nUp : 8;
        for (let k = 0; k < n; k++) {
          const x = src[k * 3] - P0.x, y = src[k * 3 + 1] - P0.y, z = src[k * 3 + 2] - P0.z;
          _pts[k * 3] = x;
          _pts[k * 3 + 1] = y;
          _pts[k * 3 + 2] = z;
          this.bmin.min(_v.set(x, y, z));
          this.bmax.max(_v);
        }
        if (colsUp < maxCol && this.addHull(body, _pts, n, sd === 2, s.style)) colsUp++;
      }
      if (sd === -1 || sd === 2) {
        const slot = lo + li;
        this.writeAttrs(slot, s);
        writeSecMatrix(M, slot * 16, lx, s.y, lz, s.w, s.h, s.d, c, sn);
        const k4 = slot * 4;
        if (sd === 2) {
          fac.CL[k4] = nlx;
          fac.CL[k4 + 1] = nly;
          fac.CL[k4 + 2] = nlz;
          fac.CL[k4 + 3] = cc;
        } else {
          fac.CL[k4] = fac.CL[k4 + 1] = fac.CL[k4 + 2] = 0;
          fac.CL[k4 + 3] = -1;
        }
        fac.CT[slot * 2] = this.birth;
        fac.CT[slot * 2 + 1] = sd === 2 ? 1 : 0;
        li++;
        const src = sd === 2 ? r.lo : _corn;
        const n = sd === 2 ? r.nLo : 8;
        for (let k = 0; k < n; k++) {
          _pts[k * 3] = src[k * 3] - P0.x;
          _pts[k * 3 + 1] = src[k * 3 + 1] - P0.y;
          _pts[k * 3 + 2] = src[k * 3 + 2] - P0.z;
        }
        if (colsLo < maxCol && this.addHull(stump, _pts, n, sd === 2, s.style)) colsLo++;
      }
      if (sd === 2 && r.nCap >= 3) {
        // the longest cap chord = the glass line
        const len = chord(r.cap, r.nCap, this.lineA, this.lineB, lineLen);
        if (len > lineLen) lineLen = len;
        const cl = caps.add(r.cap, r.nCap, plane.nx, plane.ny, plane.nz, this.birth);
        if (cl) {
          caps.write(cl, null);
          this.capsLo.push(cl);
        }
        // the upper cap in the body frame, facing down (−n), reversed winding is irrelevant (double-sided)
        for (let k = 0; k < r.nCap; k++) {
          r.cap[k * 3] -= P0.x;
          r.cap[k * 3 + 1] -= P0.y;
          r.cap[k * 3 + 2] -= P0.z;
        }
        const cu = caps.add(r.cap, r.nCap, -plane.nx, -plane.ny, -plane.nz, this.birth);
        if (cu) {
          caps.write(cu, null);
          // drawn through the anchor matrix below (rest = identity rotation, translation P0)
          this.capsUp.push(cu);
        }
      }
    }
    fac.sync();
    if (colsUp === 0) {
      this.dispose();
      return 0;
    }
    try {
      this.mass = body.mass();
    } catch {
      this.mass = 0;
    }
    this.anchor.position.copy(P0);
    this.anchor.quaternion.identity();
    this.anchor.updateMatrix();
    ctx.engine.scene.add(this.anchor);
    this.interp.reset(body);
    this.writeUpper(this.anchor.matrix.elements);
    const hgt = Math.max(1, this.bmax.y - this.bmin.y);
    this.holdS = Math.min(SEVER.holdMax, SEVER.holdMin + SEVER.holdPerM * hgt);
    this.maxY = P0.y;
    this.registerDamage();
    return 1;
  }

  /** Sections + rooftop tanks as plain boxes. */
  private collectSecs(): void {
    const lot = this.lot;
    this.secs.length = 0;
    for (const s of lot.secs) this.secs.push(s);
    for (const t of lot.tanks) {
      _tc.setHex(t.color);
      const r = _tc.r, g = _tc.g, b = _tc.b;
      this.secs.push({
        ax: t.ax, az: t.az, y: t.y, w: t.r * 2, h: t.h, d: t.r * 2, yaw: 0, style: 4, seed: 0, floorH: 3, baseOff: 0, groundH: 0, lit: 0, tower: 0,
        cr: r, cg: g, cb: b, ar: r, ag: g, ab: b,
      });
    }
  }

  private writeAttrs(slot: number, s: SecBox): void {
    const f = this.host.facades;
    const o3 = slot * 3, o4 = slot * 4;
    f.C[o3] = s.cr;
    f.C[o3 + 1] = s.cg;
    f.C[o3 + 2] = s.cb;
    f.ST[o4] = s.style;
    f.ST[o4 + 1] = s.seed;
    f.ST[o4 + 2] = s.floorH;
    f.ST[o4 + 3] = s.baseOff;
    f.EX[o4] = s.groundH;
    f.EX[o4 + 1] = s.lit;
    f.EX[o4 + 2] = s.tower;
    f.EX[o4 + 3] = 0;
    f.AC[o3] = s.ar;
    f.AC[o3 + 1] = s.ag;
    f.AC[o3 + 2] = s.ab;
  }

  private addHull(body: RAPIER.RigidBody, pts: Float32Array, n: number, cut: boolean, style: number): boolean {
    const ctx = this.host.ctx;
    try {
      const desc = RAPIER.ColliderDesc.convexHull(pts.subarray(0, n * 3));
      if (!desc) return false;
      desc
        .setDensity(Math.max(20, SEVER.density))
        .setFriction(cut ? SEVER.cutFriction : SEVER.friction)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min)
        .setRestitution(0.02)
        .setCollisionGroups(groups(body.isFixed() ? G.WORLD : G.DEBRIS, G.ALL));
      const col = ctx.physics.world.createCollider(desc, body);
      ctx.physics.tag(col, { kind: 'building', material: style === F_GLASS ? 'glass' : 'concrete', data: { sever: 1 } });
      return true;
    } catch (err) {
      reportError('[sever] hull failed', err);
      return false;
    }
  }

  private registerDamage(): void {
    const dmg = this.host.ctx.damage;
    if (!dmg) return;
    const hx = Math.max(1, (this.bmax.x - this.bmin.x) / 2), hy = Math.max(1, (this.bmax.y - this.bmin.y) / 2), hz = Math.max(1, (this.bmax.z - this.bmin.z) / 2);
    try {
      this.hUp = dmg.register({
        kind: 'structure', material: 'concrete', center: _v.set(this.p0.x + (this.bmin.x + this.bmax.x) / 2, this.p0.y + (this.bmin.y + this.bmax.y) / 2, this.p0.z + (this.bmin.z + this.bmax.z) / 2),
        half: new THREE.Vector3(hx, hy, hz), hp: Infinity, owner: this, height: hy * 2,
        onHit: (_h, hit) => this.onTopHit(hit),
      });
      const lot = this.lot;
      const o = this.host.ctx.origin.offset;
      const sh = Math.max(1, this.cutH);
      this.hLo = dmg.register({
        kind: 'building', material: lot.material, center: _v.set(lot.ax - o.x, lot.y + sh / 2, lot.az - o.z), half: new THREE.Vector3(lot.w / 2, sh / 2, lot.d / 2), yaw: lot.yaw,
        hp: 2500 + 90 * sh, owner: this, height: sh, noTarget: true,
        onHit: () => undefined,
        onDestroyed: () => this.host.onStumpDown(this),
      });
    } catch (err) {
      reportError('[sever] damage registration failed', err);
    }
  }

  /** Rockets / blasts on the top: a push (Δv) + a few seconds of creep along the hit direction. */
  private onTopHit(hit: DamageHit): void {
    const b = this.body;
    if (!b || this.state === ST_GONE) return;
    const inp = hit.input;
    if (inp.kind === 'shake') {
      // quakes / sonic booms: a resting top may start to creep down its cut (the way the slope falls)
      if (this.creepT <= 0 && Math.random() < Math.min(1, SEVER.creepChance * 6)) {
        const hl = Math.sqrt(this.n0.x * this.n0.x + this.n0.z * this.n0.z);
        if (hl > 0.02) this.creepDir.set(this.n0.x / hl, 0, this.n0.z / hl);
        else this.creepDir.set(Math.random() - 0.5, 0, Math.random() - 0.5).normalize();
        this.creepT = SEVER.creepS;
        if (this.state === ST_HOLD) this.holdS = Math.min(this.holdS, this.t + 0.05);
        try {
          b.wakeUp();
        } catch {
          /* body */
        }
      }
      return;
    }
    const imp = Math.max(0, inp.impulse) * Math.max(0, hit.falloff);
    if (imp <= 0) return;
    const dv = Math.min(Math.max(0, SEVER.pushMax), imp * SEVER.pushK * (inp.kind === 'explosion' ? 1 : 0.5));
    if (dv < 0.05) return;
    const d = hit.dir;
    const hl = Math.sqrt(d.x * d.x + d.z * d.z) || 1;
    this.creepDir.set(d.x / hl, 0, d.z / hl);
    this.creepT = Math.max(this.creepT, SEVER.creepS);
    if (this.state === ST_HOLD) this.holdS = Math.min(this.holdS, this.t + 0.05);
    try {
      const m = b.mass();
      _lv.x = this.creepDir.x * dv * m;
      _lv.y = 0;
      _lv.z = this.creepDir.z * dv * m;
      if (this.state === ST_FREE) b.applyImpulse(_lv, true);
    } catch {
      /* body gone */
    }
  }

  /** The beat is over: dynamic on the cut face. */
  release(): void {
    const b = this.body;
    if (!b) return;
    if (this.state === ST_HOLD) {
      try {
        b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
        b.setLinearDamping(0.02);
        b.setAngularDamping(0.1);
        b.wakeUp();
      } catch (err) {
        reportError('[sever] release failed', err);
      }
      this.state = ST_FREE;
      this.slideT = 0;
      this.shaveAt = 0.6 + Math.random() * 1.2;
      this.host.onSlide(this);
    }
  }

  fixedUpdate(dt: number): void {
    const b = this.body;
    if (!b || this.state === ST_GONE) return;
    this.t += dt;
    if (this.state === ST_HOLD) {
      if (this.t >= this.holdS) this.release();
      return;
    }
    this.slideT += dt;
    if (this.creepT > 0) {
      this.creepT -= dt;
      try {
        const m = b.mass();
        _lv.x = this.creepDir.x * m * 9.81 * SEVER.creepG;
        _lv.y = 0;
        _lv.z = this.creepDir.z * m * 9.81 * SEVER.creepG;
        b.resetForces(false);
        if (this.creepT > 0) b.addForce(_lv, true);
      } catch {
        /* body */
      }
    }
  }

  /** After the step: interpolation capture + landing detection. Returns true while it moves. */
  postStep(dt: number): boolean {
    const b = this.body;
    if (!b || this.state !== ST_FREE) return false;
    let sleeping = false;
    try {
      sleeping = b.isSleeping();
    } catch {
      return false;
    }
    if (sleeping) return false;
    this.interp.capture(b);
    const lv = b.linvel(_rv);
    const vy = lv.y;
    const t = b.translation(_rt);
    // a hard stop of a falling body = an impact
    if (this.prevVy < -SEVER.landDv && vy - this.prevVy > SEVER.landDv * 0.6 && this.t - this.landT > 0.6) {
      this.landT = this.t;
      this.landed++;
      const dvy = vy - this.prevVy;
      this.host.onLand(this, t.x, t.y + this.bmin.y * 0.6, t.z, dvy);
    }
    this.prevVy = vy;
    this.sweepT -= dt;
    return len3(lv.x, lv.y, lv.z) > 0.05;
  }

  /** Render: upper instances + caps from the interpolated pose (only while it moves). */
  render(alpha: number): void {
    if (this.state !== ST_FREE || !this.body) return;
    let sleeping = false;
    try {
      sleeping = this.body.isSleeping();
    } catch {
      return;
    }
    if (sleeping && this.stillT > 1) return;
    this.stillT = sleeping ? this.stillT + 0.1 : 0;
    this.interp.apply(this.anchor, alpha);
    this.anchor.updateMatrix();
    this.writeUpper(this.anchor.matrix.elements);
  }

  writeUpper(m: number[]): void {
    const f = this.host.facades;
    _mB.fromArray(m);
    for (let i = 0; i < this.nUp; i++) {
      _mA.fromArray(this.rest, i * 16);
      _mA.premultiply(_mB);
      _mA.toArray(f.M, (this.upStart + i) * 16);
    }
    f.touch();
    for (const c of this.capsUp) this.host.caps.write(c, m);
    // D01 handle follows (≤ 1×/frame)
    const h = this.hUp;
    if (h && !h.dead) {
      _v.set((this.bmin.x + this.bmax.x) / 2, (this.bmin.y + this.bmax.y) / 2, (this.bmin.z + this.bmax.z) / 2).applyMatrix4(_mB);
      _q.setFromRotationMatrix(_mB);
      const yaw = 2 * Math.atan2(_q.y, _q.w);
      try {
        h.setPose(_v, yaw);
      } catch {
        /* D01 */
      }
    }
  }

  /** Floating origin: stumps' static data (the bodies, interpolator, anchor are shifted by core). */
  shift(dx: number, dz: number): void {
    this.p0.x -= dx;
    this.p0.z -= dz;
    for (const c of this.capsLo) {
      this.host.caps.shiftCap(c, dx, dz);
      this.host.caps.write(c, null);
    }
    // upper instances: when not moving they are rewritten from the (shifted) anchor
    if (this.state === ST_HOLD || this.state === ST_FREE) {
      this.anchor.updateMatrix();
      this.writeUpper(this.anchor.matrix.elements);
    }
  }

  /** World-space centre of the upper piece (LOCAL) → out. */
  centre(out: THREE.Vector3): THREE.Vector3 {
    this.anchor.updateMatrix();
    return out.set((this.bmin.x + this.bmax.x) / 2, (this.bmin.y + this.bmax.y) / 2, (this.bmin.z + this.bmax.z) / 2).applyMatrix4(this.anchor.matrix);
  }

  /** Points along the piece's longest body axis (crush sweep): k in 0..n-1 → out. */
  sweepPoint(k: number, n: number, out: THREE.Vector3): THREE.Vector3 {
    const ex = this.bmax.x - this.bmin.x, ey = this.bmax.y - this.bmin.y, ez = this.bmax.z - this.bmin.z;
    const u = n <= 1 ? 0.5 : k / (n - 1);
    out.set((this.bmin.x + this.bmax.x) / 2, (this.bmin.y + this.bmax.y) / 2, (this.bmin.z + this.bmax.z) / 2);
    if (ey >= ex && ey >= ez) out.y = this.bmin.y + ey * (0.15 + 0.7 * u);
    else if (ex >= ez) out.x = this.bmin.x + ex * (0.15 + 0.7 * u);
    else out.z = this.bmin.z + ez * (0.15 + 0.7 * u);
    return out.applyMatrix4(this.anchor.matrix);
  }

  get halfWidth(): number {
    const ex = this.bmax.x - this.bmin.x, ey = this.bmax.y - this.bmin.y, ez = this.bmax.z - this.bmin.z;
    const big = Math.max(ex, ey, ez);
    return Math.max(2, (ex + ey + ez - big) / 4);
  }

  /** Drop the upper piece (body, instances, caps, handle). */
  dropUpper(): void {
    const ctx = this.host.ctx;
    if (this.body) {
      ctx.physics.removeBody(this.body);
      this.body = null;
    }
    if (this.upStart >= 0) {
      this.host.facades.release(this.upStart);
      this.upStart = -1;
      this.nUp = 0;
    }
    for (const c of this.capsUp) this.host.caps.remove(c);
    this.capsUp.length = 0;
    if (this.hUp) {
      try {
        this.hUp.unregister();
      } catch {
        /* D01 */
      }
      this.hUp = null;
    }
    this.anchor.removeFromParent();
    if (this.state !== ST_GONE) this.state = ST_GONE;
  }

  /** Drop the stump (body, instances, caps, handle). */
  dropStump(): void {
    const ctx = this.host.ctx;
    if (this.stump) {
      ctx.physics.removeBody(this.stump);
      this.stump = null;
    }
    if (this.loStart >= 0) {
      this.host.facades.release(this.loStart);
      this.loStart = -1;
      this.nLo = 0;
    }
    for (const c of this.capsLo) this.host.caps.remove(c);
    this.capsLo.length = 0;
    if (this.hLo) {
      try {
        this.hLo.unregister();
      } catch {
        /* D01 */
      }
      this.hLo = null;
    }
    this.stumpDown = true;
  }

  dispose(): void {
    this.dropUpper();
    this.dropStump();
  }
}

/** Column-major T(x,y,z)·R_y(c,s)·S(w,h,d) into a[o..o+15]. */
function writeSecMatrix(a: Float32Array, o: number, x: number, y: number, z: number, w: number, h: number, d: number, c: number, s: number): void {
  a[o] = c * w;
  a[o + 1] = 0;
  a[o + 2] = -s * w;
  a[o + 3] = 0;
  a[o + 4] = 0;
  a[o + 5] = h;
  a[o + 6] = 0;
  a[o + 7] = 0;
  a[o + 8] = s * d;
  a[o + 9] = 0;
  a[o + 10] = c * d;
  a[o + 11] = 0;
  a[o + 12] = x;
  a[o + 13] = y;
  a[o + 14] = z;
  a[o + 15] = 1;
}

/** Longest chord of a polygon → a/b when longer than `best`; returns its length. */
function chord(pts: Float64Array, n: number, a: THREE.Vector3, b: THREE.Vector3, best: number): number {
  let bl = best;
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const l = len3(pts[i * 3] - pts[j * 3], pts[i * 3 + 1] - pts[j * 3 + 1], pts[i * 3 + 2] - pts[j * 3 + 2]);
      if (l > bl) {
        bl = l;
        a.set(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]);
        b.set(pts[j * 3], pts[j * 3 + 1], pts[j * 3 + 2]);
      }
    }
  return bl;
}
