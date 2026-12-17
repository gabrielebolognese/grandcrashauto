import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import type { AvatarGroupHandle } from '../../game/contracts';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { PARK } from './config';
import { Geo, PAL } from './geo';
import { COASTER_FLAGS, coasterPath, coasterPieces, coasterSupports, sampleAt, wrapS, type CoasterPath } from './gen';
import type { Park } from './Park';
import type { Ride } from './types';

const CARS = 6;
const CAR_GAP = 3.3;
const CAR_LIFT = 0.82;
const _p = new THREE.Vector3();
const _t = new THREE.Vector3();
const _u = new THREE.Vector3();
const _x = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _seat = new THREE.Matrix4();
const _sc = new THREE.Matrix4();
const _lv = { x: 0, y: 0, z: 0 };
const _tr = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
/** Seats (car frame: x left, y up, z forward): 2 rows × 2. Model origin = the rider's feet. */
const SEATS: [number, number][] = [[0.42, 0.55], [-0.42, 0.55], [0.42, -0.75], [-0.42, -0.75]];

interface Wreck {
  body: RAPIER_T.RigidBody;
  id: number;
  lastV: number;
  hitT: number;
}

/**
 * S10 · The roller coaster: a 1.1 km closed track (gen.ts `coasterPath`) cut into ~30 m pieces + support columns,
 * registered as ONE D03 structure (pieces lean on their neighbours and supports; a broken piece drops with its
 * supports and an unsupported run cascades, staged), a 6-car train moving by energy along the spline with 24 riders
 * (one AvatarGroup), and the derail: the lead reaches a dead piece, or the train takes ≥ trainHp damage → every car
 * becomes a dynamic body with its current velocity, the riders fly as ragdolls, slow-mo; a fresh train leaves the
 * station `relaunch` s later. Everything in the parts batch (SITE frame); physics LOCAL.
 */
export class Coaster implements Ride {
  readonly path: CoasterPath;
  private pieces: Int32Array;
  private supports: number[];
  private nP = 0;
  private pieceGeo: number[] = [];
  private pieceId: number[] = [];
  private pieceC: Float32Array = new Float32Array(0);
  private supGeo = -1;
  private supId: number[] = [];
  /** Support: site x, z, height, width. */
  private supDim: Float32Array = new Float32Array(0);
  private supPiece: Int32Array = new Int32Array(0);
  private carGeo: number[] = [];
  private carId: number[] = [];
  private wreckId: number[] = [];
  private segs: SegmentDef[] = [];
  handle: StructureHandle | null = null;
  private trainH: DestructibleHandle | null = null;
  private riders: AvatarGroupHandle | null = null;
  private ridersTried = false;
  private riderShown = false;
  private riderGone = new Uint8Array(24);
  private cheer = false;
  private supCols: RAPIER_T.Collider[] = [];
  private wrecks: Wreck[] = [];
  /** Lead car arc length (m), speed (m/s), dwell left (s). */
  s = 0;
  v = 0;
  private dwell = 0;
  derailed = false;
  private relaunchT = 0;
  laps = 0;
  derails = 0;
  private screamT = 0;
  private hidden = false;
  private restoring = false;
  private readonly carMat: THREE.Matrix4[] = [];

  constructor(readonly park: Park) {
    this.path = coasterPath(PARK.friction, PARK.chain);
    this.pieces = coasterPieces(this.path);
    this.supports = coasterSupports(this.path);
    this.nP = this.pieces.length - 1;
    for (let i = 0; i < CARS; i++) this.carMat.push(new THREE.Matrix4());
    this.s = this.path.sStop;
    this.dwell = 2 + (park.site.seed % 5);
  }

  // ─────────────────────────────── geometry ───────────────────────────────
  *prepare(): Generator<void, void, void> {
    const P = this.path;
    const parts = this.park.parts;
    this.pieceC = new Float32Array(this.nP * 3);
    for (let p = 0; p < this.nP; p++) {
      const k0 = this.pieces[p], k1 = this.pieces[p + 1];
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      for (let k = k0; k <= k1; k++) {
        const q = k % P.n;
        x0 = Math.min(x0, P.px[q]);
        x1 = Math.max(x1, P.px[q]);
        y0 = Math.min(y0, P.py[q]);
        y1 = Math.max(y1, P.py[q]);
        z0 = Math.min(z0, P.pz[q]);
        z1 = Math.max(z1, P.pz[q]);
      }
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
      this.pieceC[p * 3] = cx;
      this.pieceC[p * 3 + 1] = cy;
      this.pieceC[p * 3 + 2] = cz;
      this.pieceGeo.push(parts.geo(this.pieceGeometry(k0, k1, cx, cy, cz)));
      if (p % 4 === 3) yield;
    }
    // supports: a unit column scaled per instance
    const sg = new Geo();
    sg.color(PAL.white).box(0, 0, 0, 0.5, 0.5, 0.5, 0, true);
    sg.color(PAL.steel).box(0, -0.48, 0, 0.9, 0.02, 0.9);
    this.supGeo = parts.geo(sg.toGeometry());
    const ns = this.supports.length;
    this.supDim = new Float32Array(ns * 4);
    this.supPiece = new Int32Array(ns);
    for (let j = 0; j < ns; j++) {
      const k = this.supports[j];
      const top = P.py[k] - P.uy[k] * 0.62 - 0.2;
      this.supDim[j * 4] = P.px[k] - P.ux[k] * 0.62;
      this.supDim[j * 4 + 1] = P.pz[k] - P.uz[k] * 0.62;
      this.supDim[j * 4 + 2] = Math.max(0.5, top);
      this.supDim[j * 4 + 3] = 0.55 + top * 0.012;
      let pc = 0;
      while (pc < this.nP - 1 && this.pieces[pc + 1] <= k) pc++;
      this.supPiece[j] = pc;
    }
    // cars: lead (with a face) + two liveries
    this.carGeo.push(parts.geo(this.carGeometry(PAL.coral, true)), parts.geo(this.carGeometry(PAL.aqua, false)), parts.geo(this.carGeometry(PAL.lilac, false)));
    parts.reserve(this.nP + ns + CARS * 2);
  }

  /** One track piece: two rails, the spine, ties, the chain on the lift, running lights (site frame − centre). */
  private pieceGeometry(k0: number, k1: number, cx: number, cy: number, cz: number): THREE.BufferGeometry {
    const P = this.path;
    const g = new Geo();
    const ring = (q: number, off: number, ofU: number, r: number, sides: number, out: number[]) => {
      out.length = 0;
      const ux = P.ux[q], uy = P.uy[q], uz = P.uz[q], tx = P.tx[q], ty = P.ty[q], tz = P.tz[q];
      const rx = ty * uz - tz * uy, ry = tz * ux - tx * uz, rz = tx * uy - ty * ux;
      const bx = P.px[q] + rx * off + ux * ofU - cx, by = P.py[q] + ry * off + uy * ofU - cy, bz = P.pz[q] + rz * off + uz * ofU - cz;
      for (let j = 0; j < sides; j++) {
        const a = (j / sides) * Math.PI * 2 + Math.PI / sides;
        const c = Math.cos(a) * r, s = Math.sin(a) * r;
        out.push(bx + rx * c + ux * s, by + ry * c + uy * s, bz + rz * c + uz * s);
      }
    };
    const A: number[] = [], B: number[] = [];
    const strip = (off: number, ofU: number, r: number, sides: number, hex: number | ((q: number) => number), glow = 0) => {
      for (let k = k0; k < k1; k++) {
        const qa = k % P.n, qb = (k + 1) % P.n;
        g.color(typeof hex === 'number' ? hex : hex(qa), glow);
        ring(qa, off, ofU, r, sides, A);
        ring(qb, off, ofU, r, sides, B);
        for (let j = 0; j < sides; j++) {
          const j1 = (j + 1) % sides;
          g.quad(A[j * 3], A[j * 3 + 1], A[j * 3 + 2], B[j * 3], B[j * 3 + 1], B[j * 3 + 2], B[j1 * 3], B[j1 * 3 + 1], B[j1 * 3 + 2], A[j1 * 3], A[j1 * 3 + 1], A[j1 * 3 + 2]);
        }
      }
    };
    strip(0.58, 0, 0.11, 5, PAL.coral);
    strip(-0.58, 0, 0.11, 5, PAL.coral);
    strip(0, -0.6, 0.3, 4, (q) => (P.flags[q] & COASTER_FLAGS.chain ? PAL.dark : PAL.white));
    // ties every 2 m, a strut to the spine, running lights every 3 m
    for (let k = k0; k < k1; k++) {
      const q = k % P.n;
      if (k % 2) continue;
      const ux = P.ux[q], uy = P.uy[q], uz = P.uz[q], tx = P.tx[q], ty = P.ty[q], tz = P.tz[q];
      const rx = ty * uz - tz * uy, ry = tz * ux - tx * uz, rz = tx * uy - ty * ux;
      const x = P.px[q] - cx, y = P.py[q] - cy, z = P.pz[q] - cz;
      g.color(PAL.steel);
      g.beam(x + rx * 0.62 - ux * 0.12, y + ry * 0.62 - uy * 0.12, z + rz * 0.62 - uz * 0.12, x - rx * 0.62 - ux * 0.12, y - ry * 0.62 - uy * 0.12, z - rz * 0.62 - uz * 0.12, 0.14, 0.1, ux, uy, uz);
      g.beam(x - ux * 0.12, y - uy * 0.12, z - uz * 0.12, x - ux * 0.45, y - uy * 0.45, z - uz * 0.45, 0.12, 0.12, tx, ty, tz);
      if (k % 6 === 0) {
        g.color(PAL.bulb, 2);
        g.beam(x + rx * 0.33 - ux * 0.6, y + ry * 0.33 - uy * 0.6, z + rz * 0.33 - uz * 0.6, x + rx * 0.33 - ux * 0.6 + tx * 0.2, y + ry * 0.33 - uy * 0.6 + ty * 0.2, z + rz * 0.33 - uz * 0.6 + tz * 0.2, 0.1, 0.1, ux, uy, uz);
        g.beam(x - rx * 0.33 - ux * 0.6, y - ry * 0.33 - uy * 0.6, z - rz * 0.33 - uz * 0.6, x - rx * 0.33 - ux * 0.6 + tx * 0.2, y - ry * 0.33 - uy * 0.6 + ty * 0.2, z - rz * 0.33 - uz * 0.6 + tz * 0.2, 0.1, 0.1, ux, uy, uz);
      }
    }
    return g.toGeometry();
  }

  /** A car (car frame: x left, y up, z forward; centre CAR_LIFT above the rails). */
  private carGeometry(hex: number, lead: boolean): THREE.BufferGeometry {
    const g = new Geo();
    g.color(hex).box(0, -0.15, 0, 0.95, 0.38, 1.5, 0, true);
    g.color(PAL.white).box(0.97, -0.05, 0, 0.04, 0.12, 1.4);
    g.box(-0.97, -0.05, 0, 0.04, 0.12, 1.4);
    // seat backs + lap bars
    for (const z of [0.25, -1.05]) {
      g.color(PAL.dark).box(0, 0.45, z, 0.88, 0.42, 0.08);
      g.color(PAL.butter).box(0, 0.32, z + 0.72, 0.85, 0.05, 0.05);
    }
    // bogies
    g.color(PAL.dark);
    for (const z of [1.1, -1.1]) for (const x of [0.58, -0.58]) g.box(x, -0.62, z, 0.12, 0.16, 0.22);
    // side bulbs
    g.color(PAL.bulb, 2);
    for (let z = -1.3; z <= 1.31; z += 0.65) {
      g.box(0.99, -0.3, z, 0.04, 0.06, 0.06);
      g.box(-0.99, -0.3, z, 0.04, 0.06, 0.06);
    }
    if (lead) {
      // a rounded nose with two big eyes (the park's mascot style)
      g.color(hex).box(0, -0.05, 1.75, 0.9, 0.3, 0.3);
      g.color(PAL.white).ellipsoid(0.42, 0.05, 2.02, 0.22, 0.22, 0.08, 8, 5);
      g.ellipsoid(-0.42, 0.05, 2.02, 0.22, 0.22, 0.08, 8, 5);
      g.color(PAL.dark).ellipsoid(0.42, 0.05, 2.09, 0.1, 0.1, 0.04, 6, 4);
      g.ellipsoid(-0.42, 0.05, 2.09, 0.1, 0.1, 0.04, 6, 4);
      g.color(PAL.bulb, 1).box(0, 0.32, 1.85, 0.6, 0.05, 0.05);
    }
    return g.toGeometry();
  }

  // ─────────────────────────────── place ───────────────────────────────
  place(): void {
    const park = this.park;
    const parts = park.parts;
    for (let p = 0; p < this.nP; p++) {
      _m.makeTranslation(this.pieceC[p * 3], this.pieceC[p * 3 + 1], this.pieceC[p * 3 + 2]);
      this.pieceId.push(parts.add(this.pieceGeo[p], _m));
    }
    for (let j = 0; j < this.supports.length; j++) {
      this.supportMatrix(j, _m);
      this.supId.push(parts.add(this.supGeo, _m));
    }
    for (let i = 0; i < CARS; i++) this.carId.push(parts.add(this.carGeo[i === 0 ? 0 : 1 + (i % 2)], _m.identity()));
    for (let i = 0; i < CARS; i++) {
      const id = parts.add(this.carGeo[i === 0 ? 0 : 1 + (i % 2)], _m.identity());
      parts.visible(id, false);
      this.wreckId.push(id);
    }
    this.register();
    this.registerTrain();
    this.poseTrain();
  }

  private supportMatrix(j: number, out: THREE.Matrix4): THREE.Matrix4 {
    const d = this.supDim;
    const h = d[j * 4 + 2], w = d[j * 4 + 3];
    return out.makeScale(w, h, w).setPosition(d[j * 4], h / 2, d[j * 4 + 1]);
  }

  /** D03: pieces (0..nP−1) + supports (nP..). */
  private register(): void {
    const C = this.park.host.ctx.collapse;
    if (!C) return;
    const park = this.park;
    const P = this.path;
    _q.setFromAxisAngle(_u.set(0, 1, 0), park.site.yaw);
    const segs: SegmentDef[] = [];
    const links: LinkDef[] = [];
    for (let p = 0; p < this.nP; p++) {
      const k0 = this.pieces[p], k1 = this.pieces[p + 1];
      let hx = 1, hy = 1, hz = 1, minY = Infinity;
      for (let k = k0; k <= k1; k++) {
        const q = k % P.n;
        hx = Math.max(hx, Math.abs(P.px[q] - this.pieceC[p * 3]) + 0.8);
        hy = Math.max(hy, Math.abs(P.py[q] - this.pieceC[p * 3 + 1]) + 0.8);
        hz = Math.max(hz, Math.abs(P.pz[q] - this.pieceC[p * 3 + 2]) + 0.8);
        minY = Math.min(minY, P.py[q]);
      }
      segs.push({
        center: park.toLocal(this.pieceC[p * 3], this.pieceC[p * 3 + 1], this.pieceC[p * 3 + 2], new THREE.Vector3()),
        half: new THREE.Vector3(hx, hy, hz), quat: _q.clone(), mass: 1500 * (k1 - k0) * P.ds, hp: PARK.pieceHp, material: 'metal',
        write: (i, m) => this.write(i, m),
      });
      links.push({ a: (p - 1 + this.nP) % this.nP, b: p, strength: 0.25 }, { a: (p + 1) % this.nP, b: p, strength: 0.25 });
      if (minY < 3.2) links.push({ a: -1, b: p, strength: 1 });
    }
    for (let j = 0; j < this.supports.length; j++) {
      const d = this.supDim;
      const h = d[j * 4 + 2], w = d[j * 4 + 3];
      segs.push({
        center: park.toLocal(d[j * 4], h / 2, d[j * 4 + 1], new THREE.Vector3()),
        half: new THREE.Vector3(w / 2, h / 2, w / 2), quat: _q.clone(), mass: 900 * h, hp: PARK.supportHp, material: 'metal',
        write: (i, m) => this.write(i, m),
      });
      const si = this.nP + j, pc = this.supPiece[j];
      links.push({ a: -1, b: si, strength: 0.4 }, { a: si, b: pc, strength: 0.35 }, { a: pc, b: si, strength: 0.6 });
    }
    this.segs = segs;
    try {
      this.handle = C.register({
        name: `${park.name} roller coaster`, kind: 'misc', segments: segs, links, stageDelay: [0.08, 0.45], damageKind: 'structure', color: PAL.coral,
        onFall: (list) => this.onFall(list),
        onLand: (p, e) => this.onLand(p, e),
        onRestore: () => {},
      });
    } catch (err) {
      reportError('[themepark] coaster register failed', err);
      this.handle = null;
    }
  }

  /** D03 → the parts batch (LOCAL segment frame → site; supports keep their scale). */
  private write(i: number, m: THREE.Matrix4 | null): void {
    const parts = this.park.parts;
    const id = i < this.nP ? this.pieceId[i] : this.supId[i - this.nP];
    if (id === undefined) return;
    if (!m) {
      parts.visible(id, false);
      return;
    }
    parts.visible(id, true);
    this.park.fromLocal(m, _m);
    if (i >= this.nP) {
      const j = i - this.nP;
      const h = this.supDim[j * 4 + 2], w = this.supDim[j * 4 + 3];
      _m.multiply(_sc.makeScale(w, h, w));
    }
    parts.set(id, _m);
  }

  private onFall(list: number[]): void {
    let pieces = 0;
    for (const i of list) if (i < this.nP) pieces++;
    if (!pieces) return;
    const park = this.park;
    const i0 = list[0];
    const c = i0 < this.nP ? this.pieceC.subarray(i0 * 3, i0 * 3 + 3) : null;
    if (c) {
      park.toLocal(c[0], c[1], c[2], _v);
      park.host.sound?.metal(_v, 1);
    }
  }

  private onLand(p: THREE.Vector3, energy: number): void {
    const ctx = this.park.host.ctx;
    ctx.fx.dust(p, Math.min(3, 0.6 + energy * 0.05), 0xd9c4a5);
    this.park.host.sound?.metal(p, 0.8);
    if (ctx.engine.camera.position.distanceTo(p) < 220) ctx.cameraRig.shake(Math.min(0.6, 0.15 + energy * 0.01), 0.5);
  }

  private registerTrain(): void {
    const D = this.park.host.ctx.damage;
    if (!D) return;
    try {
      this.trainH = D.register({
        kind: 'train', material: 'metal', center: this.park.toLocal(0, 0, 0, new THREE.Vector3()), radius: 10, hp: PARK.trainHp, owner: this,
        onHit: (_h, hit) => {
          if (hit.amount >= PARK.trainHp) this.derail(hit);
        },
        onDestroyed: (_h, hit) => this.derail(hit),
        onRestore: () => {},
      });
    } catch (err) {
      reportError('[themepark] train register failed', err);
    }
  }

  // ─────────────────────────────── train ───────────────────────────────
  /** Interpolated frame at arc length s (site): position _p (rail centre), tangent _t, up _u. */
  private frameAt(s: number): void {
    const P = this.path;
    const w = wrapS(P, s);
    const f = w / P.ds;
    const k = Math.min(P.n - 1, Math.floor(f));
    const t = f - k;
    const j = (k + 1) % P.n;
    _p.set(P.px[k] + (P.px[j] - P.px[k]) * t, P.py[k] + (P.py[j] - P.py[k]) * t, P.pz[k] + (P.pz[j] - P.pz[k]) * t);
    _t.set(P.tx[k] + (P.tx[j] - P.tx[k]) * t, P.ty[k] + (P.ty[j] - P.ty[k]) * t, P.tz[k] + (P.tz[j] - P.tz[k]) * t).normalize();
    _u.set(P.ux[k] + (P.ux[j] - P.ux[k]) * t, P.uy[k] + (P.uy[j] - P.uy[k]) * t, P.uz[k] + (P.uz[j] - P.uz[k]) * t);
    _u.addScaledVector(_t, -_u.dot(_t)).normalize();
  }

  /** Car i's SITE matrix into out. */
  private carMatrix(i: number, out: THREE.Matrix4): THREE.Matrix4 {
    this.frameAt(this.s - i * CAR_GAP);
    _x.crossVectors(_u, _t);
    out.makeBasis(_x, _u, _t);
    out.setPosition(_p.x + _u.x * CAR_LIFT, _p.y + _u.y * CAR_LIFT, _p.z + _u.z * CAR_LIFT);
    return out;
  }

  private poseTrain(): void {
    if (this.derailed) return;
    const parts = this.park.parts;
    for (let i = 0; i < CARS; i++) {
      this.carMatrix(i, this.carMat[i]);
      parts.set(this.carId[i], this.carMat[i]);
    }
  }

  private pieceAt(s: number): number {
    const k = sampleAt(this.path, s);
    let lo = 0, hi = this.nP - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.pieces[mid] <= k) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  private alive(piece: number): boolean {
    return !this.handle || this.handle.alive(piece);
  }

  update(dt: number): void {
    if (this.hidden) return;
    const park = this.park;
    const P = this.path;
    this.screamT -= dt;
    if (this.derailed) {
      this.updateWrecks(dt);
      this.relaunchT -= dt;
      if (this.relaunchT <= 0) this.relaunch();
      return;
    }
    if (this.wrecks.length) this.updateWrecks(dt);
    // move
    if (this.dwell > 0) {
      this.dwell -= dt;
      this.v = 0;
    } else {
      const k = sampleAt(P, this.s);
      const target = P.v[k];
      // ease toward the energy speed (no jumps at chain / brake boundaries)
      this.v += (target - this.v) * Math.min(1, dt * 3);
      const prev = this.s;
      const d = this.v * dt;
      const ahead = wrapS(P, P.sStop - prev);
      if (ahead > 1e-6 && ahead <= d) {
        this.s = P.sStop;
        this.dwell = PARK.dwell;
        this.laps++;
      } else this.s = wrapS(P, prev + d);
    }
    // a dead piece just ahead of the lead (or under any car) → off the rails
    if (this.handle?.broken) {
      for (let i = -1; i < CARS; i++) {
        const pc = this.pieceAt(this.s + 1.6 - Math.max(0, i) * CAR_GAP);
        if (!this.alive(pc)) {
          this.derail(null);
          return;
        }
      }
    }
    this.poseTrain();
    // D01 follows the middle car
    if (this.trainH && !this.trainH.dead) {
      park.siteToLocal(this.carMat[2], _m2);
      _v.setFromMatrixPosition(_m2);
      this.trainH.setPose(_v);
    }
    // screams on the big drops
    const k = sampleAt(P, this.s);
    const dropping = this.v > 17 && P.ty[k] < -0.25;
    if (dropping && this.screamT <= 0 && park.dist < 400) {
      this.screamT = 5;
      park.siteToLocal(this.carMat[0], _m2);
      park.host.sound?.scream(_v.setFromMatrixPosition(_m2), 1);
    }
    this.updateRiders(dropping || (P.flags[k] & COASTER_FLAGS.loop) !== 0);
  }

  // ─────────────────────────────── riders ───────────────────────────────
  private updateRiders(cheer: boolean): void {
    const park = this.park;
    const near = park.dist < 520 && !this.derailed;
    if (!near) {
      if (this.riderShown && this.riders) this.riders.object.visible = false;
      this.riderShown = false;
      return;
    }
    if (!this.riders && !this.ridersTried) {
      this.ridersTried = true;
      const ctx = park.host.ctx;
      try {
        const looks: 'passenger'[] = [];
        for (let i = 0; i < CARS * 4; i++) looks.push('passenger');
        this.riders = ctx.npcs.createAvatarGroup?.(looks, (park.site.seed ^ 0x5c0a) | 0) ?? null;
      } catch {
        this.riders = null;
      }
      if (this.riders) {
        const o = this.riders.object;
        o.userData.noOriginShift = true;
        o.userData.owner = 'themepark';
        ctx.engine.scene.add(o);
        for (let i = 0; i < this.riders.count; i++) this.riders.play(i, 'sit', 0, 1);
      }
    }
    const R = this.riders;
    if (!R) return;
    if (!this.riderShown) {
      R.object.visible = true;
      this.riderShown = true;
    }
    if (cheer !== this.cheer) {
      this.cheer = cheer;
      for (let i = 0; i < R.count; i++) R.play(i, cheer ? 'cheer' : 'sit', 0.25, cheer ? 1.4 + (i % 3) * 0.2 : 1);
    }
    for (let c = 0; c < CARS; c++) {
      park.siteToLocal(this.carMat[c], _m2);
      for (let s = 0; s < 4; s++) {
        const i = c * 4 + s;
        if (i >= R.count) break;
        if (this.riderGone[i]) {
          R.hide(i);
          continue;
        }
        _seat.makeTranslation(SEATS[s][0], -0.62, SEATS[s][1]);
        R.setMatrix(i, _m.multiplyMatrices(_m2, _seat));
      }
    }
    R.update(park.host.ctx.engine.realDt > 0 ? Math.min(0.1, park.host.ctx.engine.realDt) : 0.016);
  }

  // ─────────────────────────────── derail ───────────────────────────────
  /** Off the rails now: cars → dynamic bodies with their velocity, riders → ragdolls. */
  derail(hit: DamageHit | null): boolean {
    if (this.derailed || this.restoring) return false;
    const park = this.park;
    const ctx = park.host.ctx;
    const w = ctx.physics?.world;
    if (!w || !park.physOn) return false;
    this.derailed = true;
    this.derails++;
    this.relaunchT = PARK.relaunch;
    this.clearWrecks();
    const kick = hit ? Math.min(22, hit.amount / 30) : 0;
    const hd = hit ? _w.copy(hit.dir) : _w.set(0, 0, 0);
    let flung = 0;
    const cap = ctx.quality.level === 'low' ? PARK.ridersLow : PARK.riders;
    for (let i = 0; i < CARS; i++) {
      this.carMatrix(i, this.carMat[i]);
      park.siteToLocal(this.carMat[i], _m2);
      _v.setFromMatrixPosition(_m2);
      _q.setFromRotationMatrix(_m2);
      // velocity: along the track (LOCAL) + the hit's push + a little chaos
      this.frameAt(this.s - i * CAR_GAP);
      park.dirToLocal(_t.x, _t.y, _t.z, _x);
      const sp = Math.max(this.v, 2);
      const vx = _x.x * sp + hd.x * kick + (Math.random() - 0.5) * 3;
      const vy = _x.y * sp + hd.y * kick + 2 + Math.random() * 3 + kick * 0.3;
      const vz = _x.z * sp + hd.z * kick + (Math.random() - 0.5) * 3;
      let body: RAPIER_T.RigidBody | null = null;
      try {
        body = w.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic().setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
            .setLinvel(vx, vy, vz).setAngvel({ x: (Math.random() - 0.5) * 3, y: (Math.random() - 0.5) * 2, z: (Math.random() - 0.5) * 4 }).setCcdEnabled(true),
        );
        const col = w.createCollider(RAPIER.ColliderDesc.cuboid(1, 0.7, 1.5).setMass(PARK.carMass).setFriction(0.6).setRestitution(0.15).setCollisionGroups(groups(G.DEBRIS, G.ALL)), body);
        ctx.physics.tag(col, { kind: 'debris', material: 'metal' });
      } catch (err) {
        reportError('[themepark] derail body failed', err);
        body = null;
      }
      this.park.parts.visible(this.carId[i], false);
      if (body) {
        const rec: Wreck = { body, id: this.wreckId[i], lastV: sp, hitT: 0.3 };
        this.wrecks.push(rec);
        this.park.parts.visible(rec.id, true);
        this.park.parts.set(rec.id, this.carMat[i]);
        try {
          ctx.physicsBudget?.track(body, {
            owner: 'themepark', priority: 4,
            onRemove: () => {
              const k = this.wrecks.indexOf(rec);
              if (k >= 0) this.wrecks.splice(k, 1);
              this.park.parts.visible(rec.id, false);
            },
          });
        } catch {
          /* budget off */
        }
      }
      // riders
      for (let s = 0; s < 4; s++) {
        const ri = i * 4 + s;
        if (this.riderGone[ri]) continue;
        this.riderGone[ri] = 1;
        if (flung >= cap || !ctx.ragdolls || !park.host.takeRagdoll()) continue;
        _seat.makeTranslation(SEATS[s][0], -0.62, SEATS[s][1]);
        _m.multiplyMatrices(_m2, _seat);
        try {
          const id = ctx.ragdolls.launch({
            look: 'passenger', seed: (park.site.seed * 31 + ri * 7919 + this.derails * 131) | 0,
            from: { matrix: _m.clone(), clip: 'sit', t: 0 },
            velocity: { x: vx * 1.05 + (Math.random() - 0.5) * 7, y: vy + 3 + Math.random() * 6, z: vz * 1.05 + (Math.random() - 0.5) * 7 },
            spin: { x: (Math.random() - 0.5) * 14, y: (Math.random() - 0.5) * 6, z: (Math.random() - 0.5) * 14 },
            source: 'other', owner: { kind: 'none', lieTime: 35 + Math.random() * 25 },
          });
          if (id >= 0) {
            park.host.noteRagdoll(id);
            flung++;
          }
        } catch {
          /* ragdolls off */
        }
      }
    }
    if (this.riders) {
      for (let i = 0; i < this.riders.count; i++) this.riders.hide(i);
      this.riders.object.visible = false;
      this.riderShown = false;
    }
    park.siteToLocal(this.carMat[0], _m2);
    _v.setFromMatrixPosition(_m2);
    park.host.sound?.scream(_v, 1.4);
    park.host.sound?.metal(_v, 1.2);
    ctx.fx.sparks(_v, _x.set(0, 1, 0), 1);
    park.host.moment(`🎢 ${park.name}: the train left the rails at ${Math.round(this.v * 3.6)} km/h!`, 0.35, _v);
    ctx.events.emit('themepark.derail', { key: park.key, speed: this.v, position: _v.clone() });
    return true;
  }

  private updateWrecks(dt: number): void {
    const park = this.park;
    const ctx = park.host.ctx;
    for (let i = this.wrecks.length - 1; i >= 0; i--) {
      const r = this.wrecks[i];
      const b = r.body;
      let t: { x: number; y: number; z: number }, rot: { x: number; y: number; z: number; w: number }, lv: { x: number; y: number; z: number };
      try {
        t = b.translation(_tr);
        rot = b.rotation(_rot);
        lv = b.linvel(_lv);
      } catch {
        this.wrecks.splice(i, 1);
        park.parts.visible(r.id, false);
        continue;
      }
      _v.set(t.x, t.y, t.z);
      _q.set(rot.x, rot.y, rot.z, rot.w);
      _m.compose(_v, _q, _u.set(1, 1, 1));
      park.fromLocal(_m, _m2);
      park.parts.set(r.id, _m2);
      // hard landings: a D01 impact where it hits (crushes what it lands on), sparks, dust, a shake
      const sp = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
      r.hitT -= dt;
      if (r.lastV - sp > 8 && r.hitT <= 0) {
        r.hitT = 0.25;
        const e = r.lastV - sp;
        try {
          ctx.damage?.apply({ position: _v.clone(), radius: 4.5, impulse: 4e4 * e, kind: 'impact', source: 'themepark.car', sourceRef: this, damage: 40 * e });
        } catch {
          /* D01 off */
        }
        ctx.fx.sparks(_v, _u.set(0, 1, 0), Math.min(1, e / 20));
        ctx.fx.dust(_v, Math.min(1.5, e / 15), 0xcdb89a);
        park.host.sound?.metal(_v, Math.min(1, e / 18));
        if (ctx.engine.camera.position.distanceTo(_v) < 120) ctx.cameraRig.shake(Math.min(0.45, e / 50), 0.35);
      }
      r.lastV = sp;
      // fell through the world (no ground colliders out there): rest on the ground
      park.toSite(_v.x, _v.y, _v.z, _x);
      const gy = park.groundAt(_x.x, _x.z) + park.root.position.y;
      if (_v.y < gy - 3) {
        try {
          b.setTranslation({ x: _v.x, y: gy + 1, z: _v.z }, true);
          b.setLinvel({ x: 0, y: 0, z: 0 }, true);
        } catch {
          /* gone */
        }
      }
    }
  }

  private clearWrecks(): void {
    const ctx = this.park.host.ctx;
    for (const r of this.wrecks) {
      try {
        ctx.physicsBudget?.untrack(r.body);
      } catch {
        /* off */
      }
      try {
        ctx.physics.removeBody(r.body);
      } catch {
        /* gone */
      }
      this.park.parts.visible(r.id, false);
    }
    this.wrecks.length = 0;
  }

  /** A fresh train rolls out of the station. */
  relaunch(): void {
    this.derailed = false;
    this.s = this.path.sStop;
    this.v = 0;
    this.dwell = PARK.dwell;
    this.riderGone.fill(0);
    this.cheer = false;
    for (const id of this.carId) this.park.parts.visible(id, true);
    this.restoring = true;
    try {
      if (this.trainH?.dead) this.trainH.restore();
    } finally {
      this.restoring = false;
    }
    this.poseTrain();
  }

  /** Move the train so the lead is `ahead` m before arc length s, at the energy speed there. */
  placeTrain(s: number): void {
    if (this.derailed) this.relaunch();
    this.s = wrapS(this.path, s);
    this.v = this.path.v[sampleAt(this.path, this.s)];
    this.dwell = 0;
    this.poseTrain();
  }

  /**
   * `coaster derail [now|loop]`: now = off the rails where it is; loop = the train at full speed 70 m before the
   * loop and the piece at the loop entry shot out (it flies off at ~120 km/h, the loop folds after it).
   */
  derailCmd(mode: 'now' | 'loop'): string {
    const park = this.park;
    if (!park.physOn) return `error: ${park.name} is ${Math.round(park.dist)} m away: go there first (park go)`;
    if (mode === 'now') {
      if (this.derailed) return 'the train is already off the rails (wait for the relaunch, or park reset)';
      return this.derail(null) ? `🎢 ${park.name}: the train is off the rails at ${Math.round(this.v * 3.6)} km/h` : 'error: derail failed';
    }
    const sl = this.path.sLoop;
    const pc = this.pieceAt(sl - 4);
    this.placeTrain(sl - 70);
    if (this.handle && this.alive(pc)) this.handle.breakSegment(pc);
    else if (!this.handle) setTimeout(() => this.derail(null), 1200);
    return `🎢 ${park.name}: the train is 70 m from the loop at ${Math.round(this.v * 3.6)} km/h and the track ahead just broke`;
  }

  /** On-board camera: LOCAL eye position + orientation of the front seat. */
  seatPose(pos: THREE.Vector3, quat: THREE.Quaternion): boolean {
    if (this.derailed) return false;
    this.park.siteToLocal(this.carMat[0], _m2);
    _seat.makeTranslation(0, 0.55, 0.9);
    _m.multiplyMatrices(_m2, _seat);
    _m.decompose(pos, quat, _u);
    return true;
  }

  /** The lead car (LOCAL) for aiming / boarding checks. */
  leadPos(out: THREE.Vector3): THREE.Vector3 {
    this.park.siteToLocal(this.carMat[0], _m2);
    return out.setFromMatrixPosition(_m2);
  }

  /** The station platform centre (LOCAL). */
  stationPos(out: THREE.Vector3): THREE.Vector3 {
    return this.park.toLocal(10, 1, -16, out);
  }

  /** Aim point just before the loop (LOCAL). */
  loopPos(out: THREE.Vector3): THREE.Vector3 {
    this.frameAt(this.path.sLoop - 8);
    return this.park.toLocal(_p.x, _p.y, _p.z, out);
  }

  state(): string {
    if (this.derailed) return `derailed (fresh train in ${Math.max(0, Math.ceil(this.relaunchT))} s)`;
    const k = sampleAt(this.path, this.s);
    const where = this.dwell > 0 ? 'in the station' : this.path.flags[k] & COASTER_FLAGS.chain ? 'on the lift hill' : this.path.flags[k] & COASTER_FLAGS.loop ? 'in the loop' : 'running';
    return `${where} · ${Math.round(this.v * 3.6)} km/h · lap ${this.laps + 1}`;
  }

  info(): Record<string, unknown> {
    let down = 0;
    if (this.handle) for (let p = 0; p < this.nP; p++) if (!this.handle.alive(p)) down++;
    return { state: this.derailed ? 'derailed' : 'running', kmh: Math.round(this.v * 3.6), lap: this.laps + 1, derails: this.derails, piecesDown: down, wrecks: this.wrecks.length, length: Math.round(this.path.length) };
  }

  physics(on: boolean): void {
    const ctx = this.park.host.ctx;
    const w = ctx.physics?.world;
    if (!on || !w || this.supCols.length) return;
    // support colliders: created once, live with the park (D03 disables them while they fall)
    _q.setFromAxisAngle(_u.set(0, 1, 0), this.park.site.yaw);
    for (let j = 0; j < this.supports.length; j++) {
      const d = this.supDim;
      const h = d[j * 4 + 2], wd = d[j * 4 + 3];
      this.park.toLocal(d[j * 4], h / 2, d[j * 4 + 1], _v);
      try {
        const c = w.createCollider(RAPIER.ColliderDesc.cuboid(wd / 2, h / 2, wd / 2).setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(groups(G.WORLD, G.ALL)));
        ctx.physics.tag(c, { kind: 'staticProp', material: 'metal' });
        this.supCols.push(c);
        this.handle?.bindColliders?.(this.nP + j, [c.handle]);
      } catch {
        /* world gone */
      }
    }
  }

  restore(): void {
    this.clearWrecks();
    if (this.derailed) this.relaunch();
    this.laps = 0;
  }

  setHidden(on: boolean): void {
    this.hidden = on;
    if (on && this.riders) {
      this.riders.object.visible = false;
      this.riderShown = false;
    }
  }

  dispose(): void {
    this.clearWrecks();
    const ph = this.park.host.ctx.physics;
    for (const c of this.supCols) {
      try {
        ph.removeCollider(c);
      } catch {
        /* gone */
      }
    }
    this.supCols.length = 0;
    try {
      this.handle?.unregister();
    } catch {
      /* D03 gone */
    }
    this.handle = null;
    this.trainH?.unregister();
    this.trainH = null;
    if (this.riders) {
      this.riders.object.removeFromParent();
      this.riders.dispose();
      this.riders = null;
    }
  }
}
