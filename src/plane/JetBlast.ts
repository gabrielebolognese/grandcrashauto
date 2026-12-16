import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../config';
import { RAPIER, G, groups } from '../core/Physics';
import { reportError } from '../core/debugOverlay';
import type { GameContext } from '../game/contracts';
import type { PlaneEngineInfo, PlaneEngineState } from './types';
import { len3 } from '../core/math';

/**
 * P01 · Jet blast: near the ground the exhaust of a working jet is a hurricane. A cone behind the thrust-weighted
 * nozzle (length grows with √thrust) throws loose bodies (debris, knocked props, wreck pieces, the car you left behind
 * it), wakes traffic cars into physics so they tumble too, makes the traffic around it panic and kicks up dust (spray
 * over water). Runs at 20 Hz from PlaneSystem.fixedUpdate while a plane is flown; one Rapier ball query per tick.
 * Civil jets blow too (a jumbo at take-off power reaches ~95 m); props stay under the threshold.
 */

const TICK = 1 / 20;
const IDENT = { x: 0, y: 0, z: 0, w: 1 };
const FILTER = groups(G.ALL, G.PROP | G.PARKED | G.DEBRIS | G.NPC | G.PLAYER | G.PLANE);
const _q = new THREE.Quaternion();
const _nozzle = new THREE.Vector3();
const _axis = new THREE.Vector3();
const _p = new THREE.Vector3();
const _vel = new THREE.Vector3();
/** Reused Rapier getter targets (no target = a new object per call); read at once, never kept across calls. */
const _rt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _rr: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };

type BlastEngine = { info: PlaneEngineInfo; st: PlaneEngineState };

export class JetBlast {
  private acc = 0;
  private panicT = 0;
  private ball: RAPIER_T.Ball | null = null;
  private readonly seen = new Set<number>();
  // per-tick state read by the query callback (no closure allocation per tick)
  private own = -1;
  private len = 0;
  private w0 = 0;
  private k = 0;
  private dtTick = 0;
  /** Bodies thrown in the last tick (agent state / debug). */
  thrown = 0;
  /** Current cone length (m), 0 when idle. */
  reach = 0;

  constructor(private ctx: GameContext) {}

  reset(): void {
    this.acc = 0;
    this.reach = 0;
    this.thrown = 0;
  }

  /** Per physics step while a plane is flown (not crashed). */
  step(dt: number, body: RAPIER_T.RigidBody, engines: readonly BlastEngine[], agl: number, groundY: number): void {
    this.acc += dt;
    if (this.acc < TICK) return;
    const tickDt = Math.min(0.1, this.acc);
    this.acc = 0;
    const B = CONFIG.planes.jetBlast;
    this.reach = 0;
    if (agl > B.maxAgl) return;
    // thrust-weighted nozzle (root space) + lateral spread of the working engines
    let T = 0, ex = 0, ey = 0, ez = 0, wx = 0;
    for (const e of engines) {
      // weighted by spool: idle thrust (a jumbo idles at ~70 kN) stays calm, power is what throws cars
      const th = e.st.status === 'ok' && !e.info.propeller ? e.st.thrust * e.st.spool : 0;
      if (!(th > 0)) continue;
      const p = e.info.exhaustPoint;
      T += th;
      ex += p.x * th;
      ey += p.y * th;
      ez += p.z * th;
      wx = Math.max(wx, Math.abs(p.x));
    }
    const k = T / B.refThrust;
    if (!(k >= B.minK)) return;
    ex /= T;
    ey /= T;
    ez /= T;
    const r = body.rotation(_rr);
    const t = body.translation(_rt);
    _q.set(r.x, r.y, r.z, r.w);
    _nozzle.set(ex, ey, ez).applyQuaternion(_q);
    _nozzle.x += t.x;
    _nozzle.y += t.y;
    _nozzle.z += t.z;
    _axis.set(0, 0, -1).applyQuaternion(_q); // the exhaust leaves through the tail
    const len = Math.min(B.maxLen, B.len * Math.sqrt(k));
    const w0 = B.w0 + wx;
    this.reach = len;
    this.own = body.handle;
    this.len = len;
    this.w0 = w0;
    this.k = Math.min(k, B.maxK);
    this.dtTick = tickDt;
    this.thrown = 0;

    // ── bodies in the cone ──
    const world = this.ctx.physics.world;
    try {
      const ball = this.ball ?? (this.ball = new RAPIER.Ball(1));
      ball.radius = len * 0.5 + w0 + B.spread * len + 2;
      _p.copy(_nozzle).addScaledVector(_axis, len * 0.5);
      this.seen.clear();
      world.intersectionsWithShape(_p, IDENT, ball, this.onCollider, undefined, FILTER);
    } catch (err) {
      reportError('[planes] jet blast query failed', err);
    }

    // ── the ground under the cone: dust over land, spray over water ──
    const fx = this.ctx.fx;
    for (let i = 1; i <= 2; i++) {
      const d = len * (i === 1 ? 0.3 : 0.65);
      _p.copy(_nozzle).addScaledVector(_axis, d);
      const h = _p.y - groundY;
      if (h > 10) continue;
      const s = Math.min(2.2, 0.35 + 0.45 * this.k) * (1 - Math.max(0, h) / 10) * (i === 1 ? 1 : 0.8);
      if (s < 0.15) continue;
      _p.y = groundY + 0.3;
      let wet = false;
      try {
        const w = this.ctx.terrain?.waterAt?.(_p.x, _p.z);
        wet = w !== null && w !== undefined && w >= groundY - 0.4;
      } catch {
        /* terrain not ready */
      }
      if (wet) {
        if (fx.spraySheet) fx.spraySheet(_p, _vel.copy(_axis).multiplyScalar(14 * s).setY(3 + 4 * s), 0.4 + 0.5 * s);
      } else fx.dust(_p, s);
    }

    // ── traffic behind the jet brakes and swerves ──
    this.panicT -= tickDt;
    if (this.panicT <= 0 && this.k > 0.6) {
      this.panicT = 0.6;
      _p.copy(_nozzle).addScaledVector(_axis, len * 0.5);
      try {
        this.ctx.features.traffic?.panic(_p, len * 0.7);
      } catch {
        /* traffic off */
      }
    }
  }

  private readonly onCollider = (collider: RAPIER_T.Collider): boolean => {
    const body = collider.parent();
    if (!body || body.handle === this.own || this.seen.has(body.handle)) return true;
    this.seen.add(body.handle);
    const B = CONFIG.planes.jetBlast;
    const bt = body.translation(_rt);
    const rx = bt.x - _nozzle.x, ry = bt.y - _nozzle.y, rz = bt.z - _nozzle.z;
    const along = rx * _axis.x + ry * _axis.y + rz * _axis.z;
    if (along < -1 || along > this.len) return true;
    const px = rx - _axis.x * along, py = ry - _axis.y * along, pz = rz - _axis.z * along;
    const perp = len3(px, py, pz);
    const w = this.w0 + B.spread * Math.max(0, along);
    if (perp > w) return true;
    const fall = Math.pow(1 - Math.max(0, along) / this.len, 1.2) * (1 - 0.6 * (perp / w));
    const a0 = B.accel * this.k * fall; // m/s² for a ~1.5 t body
    if (body.isKinematic()) {
      // a traffic car turns physical when the blast is strong enough to move it (next tick throws it)
      if (a0 > B.wakeAccel) {
        try {
          this.ctx.features.traffic?.wake(collider.handle);
        } catch {
          /* traffic off */
        }
      }
      return true;
    }
    if (!body.isDynamic() || !body.isEnabled()) return true;
    const m = body.mass();
    if (!(m > 0)) return true;
    const light = Math.sqrt(Math.min(3, Math.max(0.2, 1500 / m))); // light things fly further, buses budge
    const J = m * a0 * light * this.dtTick;
    if (!(J > 0)) return true;
    body.applyImpulse({ x: _axis.x * J, y: (Math.max(0, _axis.y) + B.lift) * J, z: _axis.z * J }, true);
    const s = J * 0.04;
    body.applyTorqueImpulse({ x: (Math.random() - 0.5) * s, y: (Math.random() - 0.5) * s, z: (Math.random() - 0.5) * s }, true);
    this.thrown++;
    return true;
  };

  dispose(): void {
    this.ball = null;
    this.seen.clear();
  }
}
