import type RAPIER_T from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { C2 } from '../crowds2/config';
import { blastSpeed, RAG_CFG } from '../ragdolls/config';
import { VehicleSweep } from '../ragdolls/sweep';
import { CB } from './config';
import { SRC_BLAST, SRC_CAR, SRC_OTHER, SRC_PLANE, type MemberPose, type PaintedCrowd } from './Crowd';

/**
 * G05 · What knocks painted people over. They are instances, so nothing physical touches them: this module brings
 * every threat to them and hands the hit ones to C03 (Crowd.take):
 *  - the player's car: T8's VehicleSweep (swept, inflated chassis box) every fixed step, the car feels a small bump;
 *  - anything else moving fast (traffic, trucks you drive, spawned cars, wreck pieces, planes): a 20 Hz Rapier query
 *    over the painted strokes for non-fixed bodies, swept box (cuboids) or sphere tests against the people in reach;
 *  - blasts (explosion / planeExplosion / planeImpact / lightning strikes / F02 shock fronts): Crowd.blast;
 *  - the hero, beams, lightning zaps and C03's flying bodies (its domino rule) through ctx.npcs: ragdollHit /
 *    ragdollBlast / ragdollBeam / zap / knockNearest / nearestPerson / shock are wrapped on the instance (own
 *    properties, restored on dispose: T8's code untouched) so painted people count as people;
 *  - C04's reactions through the same wrappers: scare (the panic wave, `people panic`), film (phones up at big
 *    moments), cheerAway (far crowds cheer a blast, `people cheer`): Crowd.scareAt / filmAt / cheerAt;
 *  - anticipation (4 Hz): a stroke a fast threat will reach within 3 s turns its heads to it, then the people in its
 *    path with good reflexes run sideways (the front rows try to run).
 */

const MAXB = 24;
const _pose: MemberPose = { x: 0, y: 0, z: 0, yaw: 0 };
const _p2: MemberPose = { x: 0, y: 0, z: 0, yaw: 0 };
const _c = new THREE.Vector3();
const _he = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _l = new THREE.Vector3();
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };

interface BodyShape {
  box: boolean;
  hx: number;
  hy: number;
  hz: number;
  r: number;
}

/** A fast mover seen by the last scan (anticipation reuses them). */
interface Threat {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  r: number;
}

type Wrapped = { key: string; own: boolean; prev: unknown; mine: unknown };

export class CrowdHits {
  private readonly sweep: VehicleSweep;
  private readonly gath = new Int32Array(4096);
  private step = 0;
  private lookT = 0;
  private impactT = 0;
  /** C04 film rate limit (uNpcTime), like NpcSystem's own. */
  private filmT = -1e9;
  private readonly offs: (() => void)[] = [];
  private readonly wrapped: Wrapped[] = [];
  // scan state
  private readonly found = new Float64Array(MAXB);
  private foundN = 0;
  private cuboid: RAPIER_T.Cuboid | null = null;
  private cubH = { x: 0, y: 0, z: 0 };
  private readonly shapes = new Map<number, BodyShape>();
  /** Previous scan position per body handle: [handle, x, y, z] × 64 (kinematic traffic has no velocity). */
  private readonly prev = new Float64Array(64 * 4);
  private prevN = 0;
  private readonly threats: Threat[] = Array.from({ length: 10 }, () => ({ x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, r: 1 }));
  private threatN = 0;
  hits = 0;

  constructor(private readonly ctx: GameContext, private readonly crowd: PaintedCrowd) {
    this.sweep = new VehicleSweep(ctx);
  }

  init(): void {
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('explosion', (e) => this.onBlast(e.position, e.radius, e.force, true)),
      ev.on('planeExplosion', (e) => {
        if (!e.replay) this.onBlast(e.position, e.radius, e.kind === 'secondary' ? 1 : 1.6, true);
      }),
      ev.on('planeImpact', (e) => {
        if (e.replay || e.outcome === 'landing' || this.impactT > 0) return;
        this.impactT = 0.3;
        this.onBlast(e.position, Math.min(40, Math.max(10, 8 + Math.sqrt(Math.max(0, e.energy)) / 800)), 0.9, true);
      }),
      ev.on('strike', (e) => {
        if (!e.deferPeople) this.onBlast(e.position, e.superbolt ? 11 : 7, 1.3, true);
      }),
      ev.on('originShift', (e) => {
        this.sweep.shift(e.delta.x, e.delta.z);
        for (let k = 0; k < this.prevN; k++) {
          this.prev[k * 4 + 1] -= e.delta.x;
          this.prev[k * 4 + 3] -= e.delta.z;
        }
        this.threatN = 0;
      }),
    );
    this.wrapNpcs();
  }

  // ───────────────────────────── blasts ─────────────────────────────
  onBlast(pos: THREE.Vector3, radius: number, force: number, sooty: boolean): void {
    if (!this.crowd.strokes.length || !(radius > 0)) return;
    const sw = this.ctx.features.shockwave;
    const knock = Math.max(radius, sw?.knockReachAt(pos) ?? 0);
    const flee = Math.max(radius * CB.blast.flee, knock * 1.15);
    const fm = Math.min(1.5, Math.max(0.4, force > 0 && force < 5 ? force : 1));
    const speed = (this.ctx.ragdolls && RAG_CFG.enabled ? blastSpeed(radius) : 14) * fm;
    const arrive = (d: number) => sw?.arrivalAt(pos, d) ?? d / 90;
    const n = this.crowd.blast(pos.x, pos.y, pos.z, radius, knock, flee, speed, arrive, sooty);
    if (n > 0) this.ctx.events.emit('npcStartled', { position: pos, count: n, scream: true });
  }

  // ───────────────────────────── fixed step ─────────────────────────────
  fixedUpdate(dt: number): void {
    this.impactT -= dt;
    if (!this.crowd.strokes.length) return;
    this.carSweep();
    const every = Math.max(1, Math.round(60 / Math.max(1, CB.hit.scanHz)));
    if (++this.step % every === 0) this.scan(every / 60);
  }

  /** The player's car: swept chassis box vs every standing painted person near it. */
  private carSweep(): void {
    const sw = this.sweep;
    sw.update();
    if (!sw.active) return;
    const reach = sw.reach();
    const n = this.crowd.gather(sw.pos.x, sw.pos.z, reach + 1, this.gath);
    if (!n) return;
    const now = this.crowd.now;
    const v = sw.vel;
    const hs = Math.sqrt(v.x * v.x + v.z * v.z);
    let bumped = 0;
    for (let k = 0; k < n; k++) {
      const i = this.gath[k];
      const p = this.crowd.evalPos(i, now, _pose);
      if (!sw.test(p.x, p.y + 0.55, p.z, 0.3) && !sw.test(p.x, p.y + 1.25, p.z, 0.25)) continue;
      if (sw.speed * 3.6 > CB.hit.kmh) {
        this.knockFrom(i, p, sw.pos.x, sw.pos.z, v.x, v.z, SRC_CAR);
        bumped++;
      } else {
        // a slow nudge: step out of the way
        const ax = p.x - sw.pos.x;
        const az = p.z - sw.pos.z;
        const l = Math.sqrt(ax * ax + az * az) || 1;
        this.crowd.run(i, ax / l, az / l, 2.2, 1.4, sw.pos.x, sw.pos.z);
      }
    }
    if (bumped && hs > 0.5) {
      // the car feels a bump (momentum share), never a wall: like the NPC system
      const body = this.ctx.vehicle.chassis;
      if (body) {
        const dv = Math.min(CONFIG.npc.carBumpMax, CONFIG.npc.carBump * hs * Math.min(2.5, bumped));
        const m = body.mass();
        _c.set((-v.x / hs) * dv * m, 0, (-v.z / hs) * dv * m);
        body.applyImpulse(_c, true);
      }
      this.ctx.events.emit('vibrate', { pattern: 35 });
      this.ctx.events.emit('npcStartled', { position: _c.copy(sw.pos), count: bumped + 4, scream: true });
    }
  }

  /** Knock person i away from a mover at (cx, cz) travelling (vx, vz): forward with it, off to its side, up, spinning. */
  private knockFrom(i: number, p: MemberPose, cx: number, cz: number, vx: number, vz: number, src: number): void {
    const hs = Math.sqrt(vx * vx + vz * vz) || 1;
    const fx = vx / hs;
    const fz = vz / hs;
    const side = (p.x - cx) * -fz + (p.z - cz) * fx >= 0 ? 1 : -1;
    const k = 0.8 + Math.random() * 0.25;
    const lat = hs * (0.15 + Math.random() * 0.17) * side;
    const slow = Math.max(0, 1 - hs / 6);
    const up = Math.min(7.5, 2.2 + hs * 0.17) + slow * 1.2;
    const pv = Math.max(hs * k, 2.6);
    if (this.crowd.take(i, fx * pv - fz * lat, up, fz * pv + fx * lat, src)) {
      this.hits++;
      this.crowd.hitEvent(p.x, p.y + 1, p.z, hs);
    }
  }

  // ───────────────────────────── other movers ─────────────────────────────
  /** One Rapier query over the painted area near the camera: fast non-fixed bodies → swept tests. */
  private scan(dt: number): void {
    const cam = this.ctx.engine.camera.position;
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    let z0 = Infinity;
    let z1 = -Infinity;
    for (const s of this.crowd.strokes) {
      if (s.gone) continue;
      const cx = (s.x0 + s.x1) / 2;
      const cz = (s.z0 + s.z1) / 2;
      if ((cx - cam.x) ** 2 + (cz - cam.z) ** 2 > 900 * 900) continue;
      x0 = Math.min(x0, s.x0);
      x1 = Math.max(x1, s.x1);
      y0 = Math.min(y0, s.y0);
      y1 = Math.max(y1, s.y1);
      z0 = Math.min(z0, s.z0);
      z1 = Math.max(z1, s.z1);
    }
    this.threatN = 0;
    if (x0 > x1) return;
    const pad = 4;
    const hx = (x1 - x0) / 2 + pad;
    const hy = (y1 - y0) / 2 + pad + 6;
    const hz = (z1 - z0) / 2 + pad;
    if (!this.cuboid || Math.abs(this.cubH.x - hx) > 0.5 || Math.abs(this.cubH.y - hy) > 0.5 || Math.abs(this.cubH.z - hz) > 0.5) {
      this.cuboid = new RAPIER.Cuboid(hx, hy, hz);
      this.cubH.x = hx;
      this.cubH.y = hy;
      this.cubH.z = hz;
    }
    _c.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
    this.foundN = 0;
    const world = this.ctx.physics.world;
    try {
      world.intersectionsWithShape(_c, _rot, this.cuboid, this.onCollider, RAPIER.QueryFilterFlags.EXCLUDE_FIXED | RAPIER.QueryFilterFlags.EXCLUDE_SENSORS);
    } catch {
      return;
    }
    const player = this.ctx.game.mode === 'car' ? this.ctx.vehicle.chassis : null;
    const now = this.crowd.now;
    for (let b = 0; b < this.foundN; b++) {
      const body = world.getRigidBody(this.found[b]);
      if (!body || body === player || body.isSleeping()) continue;
      const t = body.translation(_rt);
      const prev = this.prevOf(body.handle, t.x, t.y, t.z);
      let vx: number;
      let vy: number;
      let vz: number;
      if (body.isDynamic()) {
        const lv = body.linvel(_rv);
        vx = lv.x;
        vy = lv.y;
        vz = lv.z;
      } else if (prev) {
        vx = (t.x - _p2.x) / dt;
        vy = (t.y - _p2.y) / dt;
        vz = (t.z - _p2.z) / dt;
      } else continue;
      const sp = Math.sqrt(vx * vx + vy * vy + vz * vz);
      if (sp < CB.hit.minSpeed || sp > 400) continue;
      const shape = this.shapeOf(body);
      if (this.threatN < this.threats.length) {
        const th = this.threats[this.threatN++];
        th.x = t.x;
        th.y = t.y;
        th.z = t.z;
        th.vx = vx;
        th.vy = vy;
        th.vz = vz;
        th.r = shape.r;
      }
      // swept from where it was one scan ago
      const sx = prev ? _p2.x : t.x - vx * dt;
      const sy = prev ? _p2.y : t.y - vy * dt;
      const sz = prev ? _p2.z : t.z - vz * dt;
      const move = Math.sqrt((t.x - sx) ** 2 + (t.z - sz) ** 2);
      const n = this.crowd.gather(t.x, t.z, shape.r + move + 1.5, this.gath);
      if (!n) continue;
      if (shape.box) {
        const r = body.rotation(_rq);
        _q.set(r.x, r.y, r.z, r.w).invert();
      }
      let hit = 0;
      for (let k = 0; k < n; k++) {
        const i = this.gath[k];
        const p = this.crowd.evalPos(i, now, _pose);
        if (!this.touches(shape, p, sx, sy, sz, t.x, t.y, t.z)) continue;
        const src = body.mass() > 6000 ? SRC_PLANE : SRC_OTHER;
        this.knockFrom(i, p, t.x, t.z, vx, vz, src);
        hit++;
      }
      if (hit) this.ctx.events.emit('npcStartled', { position: _he.set(t.x, t.y, t.z), count: hit + 3, scream: true });
    }
  }

  private readonly onCollider = (c: RAPIER_T.Collider): boolean => {
    if (this.foundN >= MAXB) return false;
    const body = c.parent();
    if (!body || body.isFixed()) return true;
    // pedestrians' knockdown capsules don't bowl people over (C03's own domino rule does, through ragdollHit)
    if ((c.collisionGroups() >>> 16) & G.NPC) return true;
    const h = body.handle;
    for (let k = 0; k < this.foundN; k++) if (this.found[k] === h) return true;
    this.found[this.foundN++] = h;
    return true;
  };

  /** Previous scan position of a body → _p2 (true), and record the current one. */
  private prevOf(h: number, x: number, y: number, z: number): boolean {
    const P = this.prev;
    for (let k = 0; k < this.prevN; k++) {
      if (P[k * 4] !== h) continue;
      _p2.x = P[k * 4 + 1];
      _p2.y = P[k * 4 + 2];
      _p2.z = P[k * 4 + 3];
      P[k * 4 + 1] = x;
      P[k * 4 + 2] = y;
      P[k * 4 + 3] = z;
      return (_p2.x - x) ** 2 + (_p2.z - z) ** 2 < 120 * 120; // teleports are not swept
    }
    const k = this.prevN < 64 ? this.prevN++ : Math.floor(Math.random() * 64);
    P[k * 4] = h;
    P[k * 4 + 1] = x;
    P[k * 4 + 2] = y;
    P[k * 4 + 3] = z;
    return false;
  }

  /** Box (the first cuboid collider: a car chassis) or a sphere from its shapes / mass. Cached per body. */
  private shapeOf(body: RAPIER_T.RigidBody): BodyShape {
    let s = this.shapes.get(body.handle);
    if (s) return s;
    if (this.shapes.size > 256) this.shapes.clear();
    s = { box: false, hx: 1, hy: 1, hz: 1, r: 1 };
    let r = 0;
    const n = body.numColliders();
    for (let k = 0; k < n; k++) {
      const c = body.collider(k);
      if (!c || c.isSensor()) continue;
      const t = c.shapeType();
      if (t === RAPIER.ShapeType.Cuboid) {
        const h = c.halfExtents();
        if (!h) continue;
        if (!s.box) {
          s.box = true;
          s.hx = h.x;
          s.hy = h.y;
          s.hz = h.z;
        }
        r = Math.max(r, Math.sqrt(h.x * h.x + h.z * h.z));
      } else if (t === RAPIER.ShapeType.Ball) r = Math.max(r, c.radius());
      else if (t === RAPIER.ShapeType.Capsule || t === RAPIER.ShapeType.Cylinder) r = Math.max(r, c.radius() + c.halfHeight());
      else r = Math.max(r, 0.28 * Math.cbrt(Math.max(1, body.mass())));
    }
    // several boxes (a truck + trailer, a plane): the sphere is the safer test
    if (n > 2) s.box = false;
    s.r = Math.max(0.5, Math.min(30, r || 1));
    this.shapes.set(body.handle, s);
    return s;
  }

  /** Does a person at p (feet) touch the body moving from s to t? Box: 3 samples of the inflated OBB; else a capsule. */
  private touches(sh: BodyShape, p: MemberPose, sx: number, sy: number, sz: number, tx: number, ty: number, tz: number): boolean {
    const py = p.y + 0.9;
    if (sh.box) {
      for (let k = 0; k < 3; k++) {
        const f = k / 2;
        _l.set(p.x - (sx + (tx - sx) * f), py - (sy + (ty - sy) * f), p.z - (sz + (tz - sz) * f)).applyQuaternion(_q);
        if (Math.abs(_l.x) < sh.hx + 0.35 && Math.abs(_l.y) < sh.hy + 0.9 && Math.abs(_l.z) < sh.hz + 0.35) return true;
      }
      return false;
    }
    // distance from the segment s → t
    const dx = tx - sx;
    const dy = ty - sy;
    const dz = tz - sz;
    const l2 = dx * dx + dy * dy + dz * dz;
    let u = l2 > 1e-6 ? ((p.x - sx) * dx + (py - sy) * dy + (p.z - sz) * dz) / l2 : 1;
    u = u < 0 ? 0 : u > 1 ? 1 : u;
    const ex = p.x - (sx + dx * u);
    const ey = py - (sy + dy * u);
    const ez = p.z - (sz + dz * u);
    const rr = sh.r + 0.35;
    return ex * ex + ez * ez < rr * rr && Math.abs(ey) < sh.r + 0.9;
  }

  // ───────────────────────────── anticipation ─────────────────────────────
  /** Per frame (real dt): 4 Hz heads + dodges of the strokes a fast threat is about to reach. */
  update(realDt: number): void {
    this.lookT -= realDt;
    if (this.lookT > 0 || !this.crowd.strokes.length) return;
    this.lookT = 0.25;
    const ctx = this.ctx;
    // the player's own machine is threat #0 (car / plane), then the movers of the last scan
    let own = false;
    if (ctx.game.mode === 'car' && ctx.vehicle.active && !ctx.vehicle.state.exploded) {
      const s = ctx.vehicle.state;
      this.consider(s.position.x, s.position.y, s.position.z, s.velocity.x, s.velocity.y, s.velocity.z, 1.6);
      own = true;
    } else if (ctx.game.mode === 'plane' && ctx.planes?.active && !ctx.planes.crashed) {
      const s = ctx.planes.state;
      if (s) this.consider(s.position.x, s.position.y, s.position.z, s.velocity.x, s.velocity.y, s.velocity.z, 18);
      own = true;
    }
    void own;
    for (let k = 0; k < this.threatN; k++) {
      const t = this.threats[k];
      this.consider(t.x, t.y, t.z, t.vx, t.vy, t.vz, t.r);
    }
  }

  private consider(x: number, y: number, z: number, vx: number, vy: number, vz: number, halfW: number): void {
    const v2 = vx * vx + vz * vz;
    if (v2 < 36) return; // < 6 m/s
    const look = CB.hit.look;
    for (const s of this.crowd.strokes) {
      if (s.gone) continue;
      const cx = (s.x0 + s.x1) / 2;
      const cz = (s.z0 + s.z1) / 2;
      const R = Math.sqrt((s.x1 - s.x0) ** 2 + (s.z1 - s.z0) ** 2) / 2;
      const px = cx - x;
      const pz = cz - z;
      // time of closest approach of the threat to the stroke centre, and how close it passes
      let tca = (px * vx + pz * vz) / v2;
      const inside = px * px + pz * pz < R * R;
      if (inside) tca = 0;
      if (tca < 0 || tca > look) continue;
      const mx = px - vx * tca;
      const mz = pz - vz * tca;
      if (mx * mx + mz * mz > (R + halfW + CB.hit.corridor) ** 2) continue;
      // can it get down to them? (a plane 300 m up is not a threat)
      const fall = y - (s.y0 + s.y1) / 2 + vy * tca;
      if (fall > 25 + halfW) continue;
      this.crowd.lookAt(s, x, y, z, 1.2);
      this.crowd.dodge(s, x, z, vx, vz, halfW, CB.hit.run, CB.hit.runChance);
    }
  }

  // ───────────────────────────── ctx.npcs wrappers ─────────────────────────────
  /** Painted people as people for every caller of ctx.npcs (hero punches, beams, slams, zaps, C03 dominoes). */
  private wrapNpcs(): void {
    const n = this.ctx.npcs;
    const crowd = this.crowd;
    const set = (key: string, mine: unknown) => {
      const rec = n as unknown as Record<string, unknown>;
      this.wrapped.push({ key, own: Object.prototype.hasOwnProperty.call(n, key), prev: rec[key], mine });
      rec[key] = mine;
    };
    const prevHit = n.ragdollHit?.bind(n);
    set('ragdollHit', (x: number, y: number, z: number, r: number, vx: number, vy: number, vz: number): number => {
      const a = prevHit ? prevHit(x, y, z, r, vx, vy, vz) : 0;
      return a + this.hitAt(x, y, z, r, vx, vy + 1.5, vz);
    });
    const prevBlast = n.ragdollBlast?.bind(n);
    set('ragdollBlast', (center: THREE.Vector3, radius: number, speed: number): number => {
      const a = prevBlast ? prevBlast(center, radius, speed) : 0;
      return a + crowd.blast(center.x, center.y, center.z, radius, radius, radius * 1.6, speed, (d) => d / 140, false);
    });
    const prevBeam = n.ragdollBeam?.bind(n);
    set('ragdollBeam', (sx: number, sy: number, sz: number, ex: number, ey: number, ez: number, r: number, speed: number, max?: number): number => {
      const a = prevBeam ? prevBeam(sx, sy, sz, ex, ey, ez, r, speed, max) : 0;
      return a + this.beam(sx, sy, sz, ex, ey, ez, r, speed, Math.max(0, (max ?? 24) - a));
    });
    const prevZap = n.zap?.bind(n);
    set('zap', (center: THREE.Vector3, radius: number, max: number, out: Float32Array | null): number => {
      const a = prevZap ? prevZap(center, radius, max, out) : 0;
      return a + this.zap(center, radius, Math.max(0, max - a), out, a);
    });
    const prevKnock = n.knockNearest?.bind(n);
    set('knockNearest', (center: THREE.Vector3, count: number, speed: number): number => {
      const a = prevKnock ? prevKnock(center, count, speed) : 0;
      return a + this.knockNearest(center, Math.max(0, count - a), speed);
    });
    const prevNear = n.nearestPerson?.bind(n);
    set('nearestPerson', (x: number, y: number, z: number, r: number, dirX: number, dirZ: number, cosMin: number, out: THREE.Vector3): number => {
      const a = prevNear ? prevNear(x, y, z, r, dirX, dirZ, cosMin, out) : -1;
      const reach = a >= 0 ? Math.min(r, a) : r;
      const i = crowd.nearest(x, y, z, reach, dirX, dirZ, cosMin, _pose);
      if (i < 0) return a;
      const d = Math.sqrt((_pose.x - x) ** 2 + (_pose.z - z) ** 2);
      if (a >= 0 && d >= a) return a;
      out.set(_pose.x, _pose.y, _pose.z);
      return d;
    });
    // C04 reactions: the panic wave, phones up, far crowds cheering
    const prevScare = n.scare?.bind(n);
    set('scare', (pos: THREE.Vector3, radius: number): void => {
      prevScare?.(pos, radius);
      const P = C2.panic;
      crowd.scareAt(pos.x, pos.y, pos.z, Math.min(P.beyond + 60, Math.max(40, radius * P.reach + 70)), Math.max(4, P.speed * 1.5));
    });
    const prevFilm = n.film?.bind(n);
    set('film', (pos: { x: number; y: number; z: number }, force?: boolean, near?: number, far?: number, share?: number): number => {
      const a = prevFilm ? prevFilm(pos, force, near, far, share) : 0;
      const F = C2.film;
      const now = crowd.now;
      if (!force && now - this.filmT < F.every) return a;
      this.filmT = now;
      return a + crowd.filmAt(pos.x, pos.y, pos.z, near ?? F.near, far ?? F.far, share ?? F.share, F.durMin, F.durMax);
    });
    const prevCheer = n.cheerAway?.bind(n);
    set('cheerAway', (pos: { x: number; y: number; z: number }, minDist?: number, seconds?: number, maxDist?: number): number => {
      const a = prevCheer ? prevCheer(pos, minDist, seconds, maxDist) : 0;
      const C = C2.cheer;
      const sec = seconds ?? C.seconds;
      const b = crowd.cheerAt(pos.x, pos.z, minDist ?? C.minDist, maxDist ?? 2500, sec, C.clapShare);
      if (b > 0 && a === 0) this.cheerSound(crowd.reactAt, b, sec); // T8's cheer only roars for its own crowd
      return a + b;
    });
    const prevShock = n.shock?.bind(n);
    set('shock', (pos: THREE.Vector3, nominalRadius: number): void => {
      prevShock?.(pos, nominalRadius);
      this.onBlast(pos, Math.max(1, nominalRadius), 1, false);
    });
  }

  private readonly cheerEv = { position: new THREE.Vector3(), count: 0, seconds: 0 };
  /** The crowd roar (T8's audio crowd bed listens to 'crowds2.cheer'). */
  cheerSound(at: THREE.Vector3, count: number, seconds: number): void {
    const e = this.cheerEv;
    e.position.copy(at);
    e.count = count;
    e.seconds = seconds;
    this.ctx.events.emit('crowds2.cheer', e);
  }

  /** Everyone painted within r of (x, y, z) flies with (vx, vy, vz). */
  private hitAt(x: number, y: number, z: number, r: number, vx: number, vy: number, vz: number): number {
    const n = this.crowd.gather(x, z, r + 1, this.gath);
    let c = 0;
    const now = this.crowd.now;
    for (let k = 0; k < n; k++) {
      const i = this.gath[k];
      const p = this.crowd.evalPos(i, now, _pose);
      if ((p.x - x) ** 2 + (p.z - z) ** 2 > r * r || Math.abs(p.y + 0.9 - y) > r + 1.2) continue;
      if (this.crowd.take(i, vx * (0.85 + Math.random() * 0.3), vy, vz * (0.85 + Math.random() * 0.3), SRC_OTHER)) c++;
    }
    return c;
  }

  private beam(sx: number, sy: number, sz: number, ex: number, ey: number, ez: number, r: number, speed: number, max: number): number {
    if (max <= 0) return 0;
    const dx = ex - sx;
    const dy = ey - sy;
    const dz = ez - sz;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const uz = dz / len;
    const n = this.crowd.gather((sx + ex) / 2, (sz + ez) / 2, len / 2 + r + 1, this.gath);
    let c = 0;
    const now = this.crowd.now;
    for (let k = 0; k < n && c < max; k++) {
      const i = this.gath[k];
      const p = this.crowd.evalPos(i, now, _pose);
      const px = p.x - sx;
      const py = p.y + 0.9 - sy;
      const pz = p.z - sz;
      const t = Math.max(0, Math.min(len, px * ux + py * uy + pz * uz));
      const qx = px - ux * t;
      const qy = py - uy * t;
      const qz = pz - uz * t;
      if (qx * qx + qy * qy + qz * qz > (r + 0.4) ** 2) continue;
      if (this.crowd.take(i, ux * speed, Math.max(2, uy * speed + 3), uz * speed, SRC_OTHER, 0.6)) c++;
    }
    return c;
  }

  private zap(center: THREE.Vector3, radius: number, max: number, out: Float32Array | null, used: number): number {
    if (max <= 0) return 0;
    const n = this.crowd.gather(center.x, center.z, radius, this.gath);
    let c = 0;
    const now = this.crowd.now;
    for (let k = 0; k < n && c < max; k++) {
      const i = this.gath[k];
      const p = this.crowd.evalPos(i, now, _pose);
      if ((p.x - center.x) ** 2 + (p.z - center.z) ** 2 > radius * radius) continue;
      const o = (used + c) * 5;
      if (out && o + 4 < out.length) {
        out[o] = p.x;
        out[o + 1] = p.y + 0.95;
        out[o + 2] = p.z;
        out[o + 3] = p.yaw;
        out[o + 4] = 1;
      } else if (out) break;
      const up = 6 + Math.random() * 4;
      if (this.crowd.take(i, (Math.random() - 0.5) * 3, up, (Math.random() - 0.5) * 3, SRC_BLAST, 1)) c++;
    }
    return c;
  }

  private knockNearest(center: THREE.Vector3, count: number, speed: number): number {
    if (count <= 0) return 0;
    let c = 0;
    const now = this.crowd.now;
    // nearest first, a few rings out (each pass takes the nearest left)
    for (let pass = 0; pass < count; pass++) {
      const i = this.crowd.nearest(center.x, center.y + 0.9, center.z, 60, 0, 1, -2, _pose);
      if (i < 0) break;
      const dx = _pose.x - center.x;
      const dz = _pose.z - center.z;
      const l = Math.sqrt(dx * dx + dz * dz) || 1;
      const sp = speed * (0.85 + Math.random() * 0.3);
      if (!this.crowd.take(i, (dx / l) * sp, sp * 0.5 + 2, (dz / l) * sp, SRC_OTHER)) break;
      c++;
    }
    void now;
    return c;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    const rec = this.ctx.npcs as unknown as Record<string, unknown>;
    for (let k = this.wrapped.length - 1; k >= 0; k--) {
      const w = this.wrapped[k];
      if (rec[w.key] !== w.mine) continue; // someone wrapped over us: leave theirs
      if (w.own) rec[w.key] = w.prev;
      else delete rec[w.key];
    }
    this.wrapped.length = 0;
  }
}
