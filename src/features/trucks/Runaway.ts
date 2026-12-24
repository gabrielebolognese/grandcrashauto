import * as THREE from 'three';
import { RAPIER, G, groups } from '../../core/Physics';
import { len3 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle, DestructibleKind } from '../damage/types';
import type { FleetSystem } from '../fleet/FleetSystem';
import { audioOut, glide } from '../fleet/special/audio';
import { LIGHT } from '../fleet/types';
import type { AiRig } from './AiRig';
import { TRUCKS } from './config';
import type { RigKind } from './defs';
import { SEMI } from './geo';

/**
 * FR-0023 · A runaway truck: brakes gone, throttle stuck. It drives an AiRig through the tractor's `driveHook`: both
 * bodies are held on the line it started on (heading, lane, upright) with the whole rig's momentum behind it, and a box
 * at the bumper shoves whatever it reaches aside or over: fleet cars (frozen ones are thawed first: a frozen car is a
 * FIXED body, the wall `truck convoy` jams on), R04 traffic, parked cars, the player, props. The rig cannot be
 * worn down on the way (hp topped up, hitch and trailer back hold). It ends in a burst: a wall, something as heavy as
 * itself, a standstill, or after `burst` metres. The line is ABSOLUTE; everything else is read from the bodies.
 */

declare module '../../core/events' {
  interface GameEvents {
    /** FR-0023: a runaway truck starts (go), slams into something heavy / stops (hit), blows up (burst). LOCAL. */
    'trucks.runaway': { phase: 'go' | 'hit' | 'burst'; kind: string; position: THREE.Vector3; shoved: number };
  }
}

export type RunPhase = 'wait' | 'run' | 'hit' | 'burst' | 'far';

const MAXF = 32;
const PROPS: readonly DestructibleKind[] = ['prop', 'tree', 'glass', 'pipe', 'misc'];
const UP = new THREE.Vector3(0, 1, 0);
const _h = new THREE.Vector3();
const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _v = new THREE.Vector3();
const _u = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _lv = { x: 0, y: 0, z: 0 };
const _av = { x: 0, y: 0, z: 0 };
const _bt = { x: 0, y: 0, z: 0 };
const _hs: DestructibleHandle[] = [];
const notProp = (h: DestructibleHandle): boolean => !PROPS.includes(h.spec.kind);
const clamp = THREE.MathUtils.clamp;

export class Runaway {
  phase: RunPhase = 'wait';
  /** Different vehicles thrown aside so far (body handles). */
  private readonly hitSet = new Set<number>();
  get shoved(): number {
    return this.hitSet.size;
  }
  /** Forward speed now (m/s), metres run. */
  v = 0;
  run = 0;
  private readonly hx: number;
  private readonly hz: number;
  private readonly ax: number;
  private readonly az: number;
  private readonly rigMass: number;
  private readonly shape: InstanceType<typeof RAPIER.Cuboid>;
  private found = new Float64Array(MAXF);
  private nFound = 0;
  private cool = new Map<number, number>();
  private age = 0;
  private step = 0;
  private avg = 0;
  private slowT = 0;
  private boomT = 0;
  private side = 1;
  private smokeT = 0;
  private sweepT = 0;
  private readonly onFound = (c: { handle: number }): boolean => {
    this.found[this.nFound++] = c.handle;
    return this.nFound < MAXF;
  };
  private readonly hook = (dt: number): void => this.drive(dt);

  /** `yaw` = the heading it keeps, `limit` = metres after which it bursts by itself (0 = only when it hits / stops). */
  constructor(private ctx: GameContext, private rig: AiRig, readonly kind: RigKind, private yaw: number, private speed: number, private limit: number) {
    const o = ctx.origin.offset;
    const tr = rig.tractor;
    this.hx = Math.sin(yaw);
    this.hz = Math.cos(yaw);
    this.ax = tr.position.x + o.x;
    this.az = tr.position.z + o.z;
    this.rigMass = tr.mass + (rig.trailer?.fv.mass ?? 0);
    // from 0.4 m inside the bumper to where the bumper is in ~2 steps: cars move when they are touched, not before
    this.shape = new RAPIER.Cuboid(1.32 * tr.scale, 1.05 * tr.scale, (0.65 + speed / 30) / 2);
    tr.driveHook = this.hook;
    if (rig.trailer) rig.trailer.armored = true;
    tr.setLights(tr.lights | LIGHT.hazard);
  }

  get live(): boolean {
    return this.phase === 'wait' || this.phase === 'run' || this.phase === 'hit';
  }

  /** The rig is no longer ours (let go, evicted, burst): the ordinary AI and damage rules again. */
  release(): void {
    const tr = this.rig.tractor;
    if (tr.driveHook === this.hook) tr.driveHook = null;
    if (this.rig.trailer) this.rig.trailer.armored = false;
    if (tr.alive && !tr.dead) tr.setLights(tr.lights & ~LIGHT.hazard);
    if (!this.live) return;
    this.toughen(0);
    this.phase = 'far';
  }

  // ─────────────────────────────── fixed step ───────────────────────────────
  private drive(dt: number): void {
    const tr = this.rig.tractor;
    const b = tr.body, c = tr.controller;
    if (!b || !c) return;
    const n = c.numWheels();
    let ground = false;
    for (let i = 0; i < n; i++) {
      c.setWheelSteering(i, 0);
      c.setWheelEngineForce(i, 0);
      c.setWheelBrake(i, 0);
      if (c.wheelIsInContact(i)) ground = true;
    }
    const trailer = this.rig.trailer;
    const tb = trailer?.hitched && trailer.alive && !trailer.fv.frozen ? trailer.fv.body : null;
    if (this.phase === 'wait') {
      this.phase = 'run';
      this.avg = this.v = this.speed;
      _lv.x = this.hx * this.speed;
      _lv.y = 0;
      _lv.z = this.hz * this.speed;
      b.setLinvel(_lv, true);
      tb?.setLinvel(_lv, true);
      this.emit('go');
      return;
    }
    if (this.phase !== 'run') return;
    this.age += dt;
    this.step++;
    // nothing on the way wears it down
    this.toughen(TRUCKS.runawayHp);
    tr.wheelDp.fill(0);
    if (trailer && trailer.fv.dp > 60) trailer.fv.dp = 60; // (a tanker leaks and burns past FLEET.tankerRupture)
    const lv = b.linvel(_lv);
    this.v = lv.x * this.hx + lv.z * this.hz;
    this.run += Math.max(0, this.v) * dt;
    this.hold(b, dt, ground);
    if (tb) this.hold(tb, dt, ground);
    this.shove(b, tb);
    if ((this.sweepT -= dt) <= 0) {
      this.sweepT = 0.1;
      this.sweepAhead(b);
    }
    // the end: a wall, a sudden loss of half its speed (something heavy), a standstill, the asked distance
    if (this.v < this.avg * 0.45 && this.avg > this.speed * 0.5) return this.hit();
    this.avg += (this.v - this.avg) * Math.min(1, dt * 5);
    if (this.step % 3 === 0 && this.wallAhead(b)) return this.hit();
    this.slowT = this.v < Math.max(1, this.speed * 0.22) ? this.slowT + dt : 0;
    if (this.slowT > 0.5 || (this.limit > 0 && this.run >= this.limit)) this.hit();
  }

  /** Both bodies' hp at least `min` (a car blowing up beside the tanker costs 144 of its 150); 0 = their own again. */
  private toughen(min: number): void {
    const a = this.rig.tractor.destructible, b = this.rig.trailer?.fv.destructible;
    if (a && !a.dead) a.hp = Math.max(a.spec.hp, min);
    if (b && !b.dead) b.hp = Math.max(b.spec.hp, min);
  }

  /** Throttle, lane, heading and balance of one body. */
  private hold(b: RAPIER.RigidBody, dt: number, ground: boolean): void {
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    _u.copy(UP).applyQuaternion(_q);
    if (!ground || _u.y < 0.55) return; // in the air or going over: physics only
    const o = this.ctx.origin.offset;
    const t = b.translation(_rt);
    const lv = b.linvel(_lv);
    const rx = -this.hz, rz = this.hx; // right of the heading
    const vF = lv.x * this.hx + lv.z * this.hz;
    const vR = lv.x * rx + lv.z * rz;
    const off = (t.x + o.x - this.ax) * rx + (t.z + o.z - this.az) * rz;
    const f = clamp((this.speed - vF) * 4, 0, TRUCKS.runawayAccel) * dt;
    const s = clamp(clamp(-0.9 * off, -2.5, 2.5) - vR, -12 * dt, 12 * dt);
    lv.x += this.hx * f + rx * s;
    lv.z += this.hz * f + rz * s;
    b.setLinvel(lv, true);
    _v.set(0, 0, 1).applyQuaternion(_q);
    let err = this.yaw - Math.atan2(_v.x, _v.z);
    err = Math.atan2(Math.sin(err), Math.cos(err));
    const av = b.angvel(_av);
    av.y += clamp(clamp(err * 2.5, -1.2, 1.2) - av.y, -6 * dt, 6 * dt);
    // upright: gentle on a slope, firm once a wheel climbs a car (up × Y = (−u.z, 0, u.x))
    const k = (_u.y < 0.985 ? 16 : 5) * dt;
    av.x = av.x * (1 - dt) - _u.z * k;
    av.z = av.z * (1 - dt) + _u.x * k;
    b.setAngvel(av, true);
  }

  /** A point of the tractor (model m) in LOCAL world space. */
  private at(b: RAPIER.RigidBody, x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const s = this.rig.tractor.scale;
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    return out.set(x * s, y * s, z * s).applyQuaternion(_q).add(_p2.set(t.x, t.y, t.z));
  }

  /** The bumper box: everything lighter than runawayHeavy in it flies aside or over. */
  private shove(b: RAPIER.RigidBody, tb: RAPIER.RigidBody | null): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const fleet = ctx.fleet as unknown as FleetSystem | undefined;
    this.at(b, 0, 1.5, SEMI.cabFront + 0.15, _p);
    const ahead = this.shape.halfExtents.z - 0.4;
    _p.x += this.hx * ahead;
    _p.z += this.hz * ahead;
    this.nFound = 0;
    world.intersectionsWithShape(_p, _q, this.shape, this.onFound, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups(G.ALL, G.PARKED | G.PROP | G.PLAYER | G.NPC | G.DEBRIS), undefined, b);
    const V = Math.max(this.v, this.speed * 0.5);
    for (let i = 0; i < this.nFound; i++) {
      const h = this.found[i];
      const fv = fleet?.colliders.get(h);
      if (fv) {
        if (fv === this.rig.tractor || fv === this.rig.trailer?.fv) continue;
        if (fv.frozen) fv.unfreeze();
      } else if (!ctx.features.traffic?.wake(h)) {
        const col = world.getCollider(h);
        const cb = col?.parent();
        if (cb?.isFixed()) {
          // a lamp post, a sign, a palm: snapped at its foot
          const tag = ctx.physics.tagOf(h);
          if (typeof tag?.id === 'number') ctx.props.topple?.(tag.id, _h.set(this.hx, 0, this.hz), V);
          continue;
        }
      }
      const o = world.getCollider(h)?.parent();
      if (!o || !o.isDynamic() || (tb && o.handle === tb.handle)) continue;
      const m = o.mass();
      if (m > TRUCKS.runawayHeavy) continue; // its match: the crash decides (hit())
      const lv = o.linvel(_lv);
      const vF = lv.x * this.hx + lv.z * this.hz;
      if ((this.cool.get(o.handle) ?? -1) > this.age) {
        // still at the bumper: carried along, never a brake
        if (vF < V) {
          lv.x += this.hx * (V - vF);
          lv.z += this.hz * (V - vF);
          o.setLinvel(lv, true);
        }
        continue;
      }
      this.cool.set(o.handle, this.age + 0.4);
      const bt = o.translation(_bt);
      const tt = b.translation(_rt);
      const rx = -this.hz, rz = this.hx;
      const lat = (bt.x - tt.x) * rx + (bt.z - tt.z) * rz;
      // dead centre: left and right in turn
      const side = Math.abs(lat) > 0.3 ? Math.sign(lat) : (this.side = -this.side);
      const k = clamp(1.05 - m / 25000, 0.4, 1);
      const over = Math.random() < TRUCKS.runawayOver;
      const vl = side * (3.2 + 0.28 * V) * (0.8 + Math.random() * 0.5) * k;
      const f = Math.max(vF, V * (1.03 + Math.random() * 0.2));
      const was = vF;
      lv.x = this.hx * f + rx * vl;
      lv.z = this.hz * f + rz * vl;
      lv.y = Math.max(lv.y, (1.2 + 0.08 * V + (over ? 2.6 + 0.09 * V : 0)) * k);
      o.setLinvel(lv, true);
      // it rolls away from the truck (ω = up × side) and spins
      const w = side * (over ? 4.6 : 1.6) * (0.7 + Math.random() * 0.6) * k;
      _av.x = rz * w;
      _av.y = -side * (0.8 + Math.random() * 1.8);
      _av.z = -rx * w;
      o.setAngvel(_av, true);
      if (m > 500) {
        this.hitSet.add(o.handle);
        this.crunch(bt, V, fv?.destructible ?? null, lv);
      }
      // the rig pays for it with its own momentum
      const loss = Math.min(this.v * 0.12, (m * Math.max(0, f - was)) / this.rigMass);
      this.slow(b, loss);
      if (tb) this.slow(tb, loss);
    }
    if (this.cool.size > 96) for (const [h, t] of this.cool) if (t < this.age) this.cool.delete(h);
  }

  private slow(b: RAPIER.RigidBody, loss: number): void {
    const lv = b.linvel(_lv);
    lv.x -= this.hx * loss;
    lv.z -= this.hz * loss;
    b.setLinvel(lv, true);
  }

  /** One vehicle thrown: dents on the side that was hit, glass, sparks, a knock on the camera. */
  private crunch(at: { x: number; y: number; z: number }, V: number, d: DestructibleHandle | null, vel: { x: number; y: number; z: number }): void {
    const ctx = this.ctx;
    _p.set(at.x - this.hx * 1.6, at.y + 0.7, at.z - this.hz * 1.6);
    _v.set(vel.x, vel.y + 2, vel.z);
    if (d && !d.dead) ctx.damage?.apply({ position: _p, radius: 0.6, impulse: 0, damage: Math.min(45, 10 + V), kind: 'impact', target: d, source: 'trucks.runaway', sourceRef: this.rig.tractor, push: false, noDedupe: true });
    try {
      ctx.fx.glassShards(_p, 12);
      ctx.fx.sparks(_p, UP, 0.9);
      ctx.fx.debrisBurst?.({ position: _p, velocity: _v, count: 6, size: 0.2, kind: 'metal' });
    } catch {
      /* fx not ready */
    }
    ctx.events.emit('parkedCarHit', { position: _p, speed: V });
    const dist = ctx.engine.camera.position.distanceTo(_p);
    if (dist < 60) ctx.cameraRig.shake(0.25 * (1 - dist / 60), 0.25);
  }

  /** 10 Hz: thaw the fleet cars it is about to reach, bowl people over, flatten props, make traffic panic. */
  private sweepAhead(b: RAPIER.RigidBody): void {
    const ctx = this.ctx;
    this.at(b, 0, 1, SEMI.cabFront + 0.5, _p);
    const fleet = ctx.fleet as unknown as FleetSystem | undefined;
    const look = 14 + this.speed * 0.6;
    if (fleet) {
      for (const v of fleet.vehicles) {
        if (!v.frozen) continue;
        const dx = v.position.x - _p.x, dz = v.position.z - _p.z;
        const f = dx * this.hx + dz * this.hz;
        if (f > -4 && f < look && Math.abs(dz * this.hx - dx * this.hz) < 8) v.unfreeze();
      }
    }
    const V = this.v;
    if (V < 3) return;
    try {
      ctx.npcs.ragdollHit?.(_p.x, _p.y, _p.z, 1.7, this.hx * V * 1.15, 3.5, this.hz * V * 1.15);
      ctx.ragdolls?.throwAt(_p, 1.7, this.hx * V * 1.15, 3.5, this.hz * V * 1.15);
      if (this.step % 30 < 6) ctx.features.traffic?.panic(_v.set(_p.x + this.hx * 25, _p.y, _p.z + this.hz * 25), 40);
    } catch {
      /* people and traffic are optional */
    }
    const dmg = ctx.damage;
    if (!dmg) return;
    const n = dmg.query(_p, 1.8, _hs, PROPS);
    _hs.length = 0;
    if (n) dmg.apply({ position: _p, radius: 1.8, impulse: V, damage: 6 * V, kind: 'impact', source: 'trucks.runaway', sourceRef: this.rig.tractor, dir: _h.set(this.hx, 0, this.hz), skip: notProp, push: false, noDedupe: true });
  }

  /** A steep solid face right in front of the cab (two rays, one above the other: a slope answers them apart). */
  private wallAhead(b: RAPIER.RigidBody): boolean {
    const far = 0.9 + this.v * 0.06;
    const G_W = groups(G.ALL, G.WORLD);
    _h.set(this.hx, 0, this.hz);
    const lo = this.ctx.physics.raycast(this.at(b, 0, 1.3, SEMI.cabFront - 0.5, _p), _h, far, G_W, b);
    if (!lo) return false;
    const hi = this.ctx.physics.raycast(this.at(b, 0, 2.4, SEMI.cabFront - 0.5, _p), _h, far + 0.6, G_W, b);
    return !!hi && Math.abs(hi.toi - lo.toi) < 0.5;
  }

  // ─────────────────────────────── the end ───────────────────────────────
  private hit(): void {
    if (this.phase !== 'run') return;
    this.phase = 'hit';
    this.boomT = TRUCKS.runawayFuse; // one beat: the cab crumples, the load comes forward
    if (this.rig.trailer) this.rig.trailer.armored = false;
    this.toughen(0);
    this.emit('hit');
  }

  /** `truck runaway burst`: now. */
  burst(): void {
    if (!this.live) return;
    const { tractor, trailer } = this.rig;
    this.release();
    this.phase = 'burst';
    this.emit('burst');
    this.ctx.events.emit('toast', { text: `🚛 RUNAWAY · ${this.shoved} vehicles in ${Math.round(this.run)} m`, ms: 3200 });
    this.ctx.events.emit('bigMoment', { position: tractor.position.clone(), score: 3, kind: 'runaway truck', radius: this.kind === 'tanker' ? TRUCKS.tankerRadius : 20 });
    // the trailer first: a tanker ruptures, its fireball (0.4 s later) takes the rest
    if (trailer?.alive && !trailer.fv.dead && trailer.fv.position.distanceToSquared(tractor.position) < 1600) trailer.fv.explode();
    if (tractor.alive && !tractor.dead) tractor.explode();
  }

  private emit(phase: 'go' | 'hit' | 'burst'): void {
    this.ctx.events.emit('trucks.runaway', { phase, kind: this.kind, position: this.rig.tractor.position.clone(), shoved: this.shoved });
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number, focus: THREE.Vector3): void {
    if (!this.live) return;
    const tr = this.rig.tractor;
    if (tr.dead || this.rig.trailer?.fv.dead) return this.burst(); // shot on the way: all of it goes
    if (this.phase === 'hit') {
      if ((this.boomT -= dt) <= 0) this.burst();
      return;
    }
    if (tr.position.distanceToSquared(focus) > TRUCKS.runawayFar * TRUCKS.runawayFar) return this.release();
    if (this.phase !== 'run' || (this.smokeT -= dt) > 0) return;
    // smoking tyres, black diesel from both stacks, sparks off the drums
    this.smokeT = 0.08;
    const s = tr.scale;
    const x = Math.random() < 0.5 ? 1 : -1;
    try {
      _p.set(x * 1.05 * s, 0.3 * s, SEMI.rearZ[1] * s).applyQuaternion(tr.quaternion).add(tr.position);
      this.ctx.fx.smoke(_p, 0.5 + Math.min(0.6, this.v / 40));
      if (Math.random() < 0.35) this.ctx.fx.sparks(_p, UP, 0.5);
      const k = SEMI.stacks[x > 0 ? 0 : 1];
      _p.set(k.x * s, (k.top + 0.1) * s, k.z * s).applyQuaternion(tr.quaternion).add(tr.position);
      this.ctx.fx.dust(_p, 0.5, 0x1c1c1e);
    } catch {
      /* fx */
    }
  }

  get position(): THREE.Vector3 {
    return this.rig.tractor.position;
  }
}

/** The stuck horn: one voice for the nearest runaway, louder and higher while it comes at the camera. */
export class RunawayHorn {
  private voice: { oscs: OscillatorNode[]; gain: GainNode; ac: AudioContext } | null = null;
  private last = 0;

  constructor(private ctx: GameContext) {}

  update(dt: number, at: THREE.Vector3 | null): void {
    if (!at) return this.stop();
    if (!this.voice) {
      const out = audioOut(this.ctx);
      if (!out) return;
      const gain = out.ac.createGain();
      gain.gain.value = 0;
      const lp = out.ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 1500;
      lp.connect(gain).connect(out.dest);
      const oscs = [220, 277].map((f) => {
        const o = out.ac.createOscillator();
        o.type = 'sawtooth';
        o.frequency.value = f;
        o.connect(lp);
        o.start();
        return o;
      });
      this.voice = { oscs, gain, ac: out.ac };
      this.last = 0;
    }
    const { oscs, gain, ac } = this.voice;
    const c = this.ctx.engine.camera.position;
    const d = len3(at.x - c.x, at.y - c.y, at.z - c.z);
    const closing = this.last && dt > 1e-4 ? clamp((this.last - d) / dt, -60, 60) : 0; // (a camera cut is clamped)
    this.last = d;
    glide(gain.gain, 0.2 / (1 + d / 30), ac, 0.08);
    for (const o of oscs) glide(o.detune, 1731 * Math.log2(343 / (343 - closing)) * 0.7, ac, 0.12, 2);
  }

  stop(): void {
    const v = this.voice;
    this.voice = null;
    if (!v) return;
    try {
      v.gain.gain.setTargetAtTime(0, v.ac.currentTime, 0.05);
      for (const o of v.oscs) o.stop(v.ac.currentTime + 0.4);
      v.oscs[0].onended = () => v.gain.disconnect();
    } catch {
      /* the audio context is gone */
    }
  }
}

/** Rows of stopped cars in front of a runaway (`queue N`): `x, z` LOCAL = the last row's middle, facing `yaw`. */
export function spawnQueue(ctx: GameContext, x: number, z: number, yaw: number, rows: number, lanes: number, groundY: (x: number, z: number) => number): number {
  const fleet = ctx.fleet;
  if (!fleet) return 0;
  const ids = ['sedan', 'taxi', 'suv', 'van', 'hatch'].filter((id) => fleet.def(id));
  if (!ids.length) return 0;
  const hx = Math.sin(yaw), hz = Math.cos(yaw);
  let n = 0;
  for (let r = 0; r < rows; r++) {
    for (let l = 0; l < lanes; l++) {
      const side = (l - (lanes - 1) / 2) * 3.3;
      const along = r * 7.2 + (Math.random() - 0.5) * 0.8;
      const px = x + hx * along - hz * side, pz = z + hz * along + hx * side;
      if (fleet.spawn(ids[Math.floor(Math.random() * ids.length)], { position: { x: px, y: groundY(px, pz), z: pz }, yaw }, { ai: 'parked' })) n++;
    }
  }
  return n;
}
