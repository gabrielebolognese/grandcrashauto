import * as THREE from 'three';
import RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { FxKit } from '../../fx/kit';
import { CELL, RAMP } from '../../fx/textures';
import { waterWall } from '../../fx/WorldFx';
import type { GameContext } from '../../game/contracts';
import { len2 } from '../../npc/nogc';
import { HB } from './config';

const PATH = 64;
const SEEN = 96;
const RAIN = 96;
const _ball = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _t = { x: 0, y: 0, z: 0 };
const _w = { x: 0, y: 0, z: 0 };
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
const TAU = Math.PI * 2;
const rr = (a: number, b: number) => a + Math.random() * (b - a);

function kitOf(ctx: GameContext): FxKit | null {
  const k = (ctx.fx as unknown as { particleKit?: FxKit | null }).particleKit;
  return k && k.s && k.main && k.glow ? k : null;
}

/**
 * H08 · the corridor of chaos behind the super-speed dash. Every fixed step the hero's position goes into a LOCAL ring
 * (shifted on originShift); segments older than `wakeDelay` are worked through in order, so the wave rolls along
 * BEHIND him: ball queries (r 6, every 6 m, ≤ 5 per step) throw cars / trucks / props up and out with a roll, people are
 * spun off their feet away from the line, facade rays break windows (supersonic: the glass cascades up the tower floor
 * by floor and rains down, denting cars below), a dust wall rolls up behind him on land, spray sheets + a water wall at
 * sea, and small boats near the line capsize.
 */
export class Wake {
  // path samples: LOCAL pos, game time, speed, floor y, water (1/0)
  private readonly px = new Float64Array(PATH);
  private readonly py = new Float64Array(PATH);
  private readonly pz = new Float64Array(PATH);
  private readonly pt = new Float64Array(PATH);
  private readonly ps = new Float32Array(PATH);
  private readonly pg = new Float32Array(PATH);
  private readonly pw = new Uint8Array(PATH);
  private head = 0;
  private n = 0;
  /** Index (absolute count) of the next segment to work through. */
  private done = 0;
  private total = 0;
  private clock = 0;
  // distance accumulators along the processed path
  private qAcc = 0;
  private gAcc = 0;
  private sAcc = 0;
  private dAcc = 0;
  private wAcc = 0;
  // recently hit bodies (Rapier handles = f64) + game time
  private readonly seenH = new Float64Array(SEEN).fill(-1);
  private readonly seenT = new Float64Array(SEEN);
  private seenI = 0;
  // glass rain queue: LOCAL point, due (game time), outward normal x/z, kind (0 shards, 1 dent)
  private readonly rx = new Float64Array(RAIN);
  private readonly ry = new Float32Array(RAIN);
  private readonly rz = new Float64Array(RAIN);
  private readonly rt = new Float64Array(RAIN).fill(-1);
  private readonly rk = new Uint8Array(RAIN);
  private rI = 0;
  private readonly boatT = new Map<string, number>();
  private ball: RAPIER_T.Ball | null = null;
  // per-query state for the callback
  private qx = 0;
  private qy = 0;
  private qz = 0;
  private qdx = 0;
  private qdz = 0;
  private qk = 1;
  private glassT = 0;
  /** Debug counters (hero status). */
  bodies = 0;
  people = 0;
  windows = 0;
  boats = 0;

  private readonly hitFn = (col: RAPIER_T.Collider): boolean => {
    const ctx = this.ctx;
    const tag = ctx.physics.tagOf(col.handle);
    let body = col.parent();
    if (!body) return true;
    if (!body.isDynamic()) {
      if (tag?.kind !== 'parkedCar' || !ctx.features.traffic?.wake(col.handle)) return true;
      body = col.parent();
      if (!body || !body.isDynamic()) return true;
    }
    const h = body.handle;
    for (let i = 0; i < SEEN; i++) if (this.seenH[i] === h && this.clock - this.seenT[i] < 1) return true;
    this.seenH[this.seenI] = h;
    this.seenT[this.seenI] = this.clock;
    this.seenI = (this.seenI + 1) % SEEN;
    const p = body.translation(_t);
    // outward = away from the path line (perpendicular, horizontal)
    const rx = p.x - this.qx, rz = p.z - this.qz;
    const cr = rx * this.qdz - rz * this.qdx;
    const sg = cr >= 0 ? 1 : -1;
    const ox = this.qdz * sg, oz = -this.qdx * sg;
    const d = len2(rx, rz);
    const fall = Math.max(0.35, 1 - d / (HB.wakeR * 1.4));
    const k = this.qk * fall;
    const m = body.mass();
    const car = tag?.kind === 'parkedCar';
    const up = HB.wakeUp * k * (car ? 1 : 0.7);
    const out = HB.wakeOut * k;
    body.wakeUp();
    body.applyImpulse({ x: (ox * out + this.qdx * out * 0.6) * m, y: up * m, z: (oz * out + this.qdz * out * 0.6) * m }, true);
    // the roll: about the travel axis, the top tipping outward (+ a somersault kick for cars)
    const roll = HB.wakeRoll * k * (car ? 1 : 0.6);
    const w = body.angvel(_w);
    const rs = -sg * roll;
    body.setAngvel({ x: w.x + this.qdx * rs + ox * rr(-0.8, 0.8), y: w.y + rr(-1, 1), z: w.z + this.qdz * rs + oz * rr(-0.8, 0.8) }, true);
    this.bodies++;
    return true;
  };

  constructor(private readonly ctx: GameContext) {}

  /** A fixed step of the dash (LOCAL pelvis, game dt, speed, the floor under him and whether it is water). */
  push(x: number, y: number, z: number, dt: number, speed: number, floor: number, water: boolean): void {
    this.clock += dt;
    const i = this.head;
    this.px[i] = x;
    this.py[i] = y;
    this.pz[i] = z;
    this.pt[i] = this.clock;
    this.ps[i] = speed;
    this.pg[i] = floor;
    this.pw[i] = water ? 1 : 0;
    this.head = (this.head + 1) % PATH;
    if (this.n < PATH) this.n++;
    this.total++;
    // a gap in the samples (more than the ring holds): forget the oldest unprocessed ones
    if (this.total - this.done > PATH - 1) this.done = this.total - (PATH - 1);
  }

  /** Not dashing: keep the clock running (the queued segments still finish), drop the path once it is all done. */
  idle(dt: number): void {
    this.clock += dt;
  }

  /** Work through every segment older than the delay (≤ wakeMaxQ ball queries this step), plus the glass rain. */
  step(): void {
    let budget = Math.max(1, HB.wakeMaxQ);
    while (this.done + 1 < this.total) {
      // sample #j (absolute) lives at j % PATH (head starts at 0 and follows total)
      const ia = this.done % PATH;
      const ib = (this.done + 1) % PATH;
      if (this.clock - this.pt[ib] < HB.wakeDelay) break;
      this.segment(ia, ib, budget);
      budget = Math.max(0, budget - this.lastQ);
      this.done++;
    }
    this.rain();
  }

  private lastQ = 0;

  private segment(ia: number, ib: number, budget: number): void {
    const ctx = this.ctx;
    const ax = this.px[ia], az = this.pz[ia], bx = this.px[ib], bz = this.pz[ib];
    const L = len2(bx - ax, bz - az);
    this.lastQ = 0;
    if (L < 1e-3 || L > 400) return;
    const dx = (bx - ax) / L, dz = (bz - az) / L;
    const speed = this.ps[ib];
    const g = this.pg[ib];
    const water = this.pw[ib] === 1;
    const k = Math.min(1.8, Math.pow(Math.max(0.3, speed / 340), 0.6));
    const world = ctx.physics.world;
    // ── ball queries every wakeEvery m (dynamic bodies, traffic woken) ──
    const every = Math.max(HB.wakeEvery, L / Math.max(1, budget));
    this.qAcc += L;
    if (world && budget > 0) {
      const R = HB.wakeR;
      if (!this.ball) this.ball = new RAPIER.Ball(R);
      else this.ball.radius = R;
      while (this.qAcc >= every && this.lastQ < budget) {
        this.qAcc -= every;
        const t = 1 - this.qAcc / L;
        this.qx = ax + (bx - ax) * Math.max(0, Math.min(1, t));
        this.qz = az + (bz - az) * Math.max(0, Math.min(1, t));
        this.qy = g + 1.5;
        this.qdx = dx;
        this.qdz = dz;
        this.qk = k;
        _ball.x = this.qx;
        _ball.y = this.qy;
        _ball.z = this.qz;
        try {
          world.intersectionsWithShape(_ball, _rot, this.ball, this.hitFn, undefined, groups(G.ALL, G.PARKED | G.PROP | G.DEBRIS));
        } catch (err) {
          reportError('[heroBlink] wake query failed', err);
        }
        this.lastQ++;
      }
      if (this.qAcc > every * 2) this.qAcc = every; // over budget: skip ahead
    }
    // ── people spun off their feet (one call per segment) ──
    if (!water) {
      try {
        this.people += ctx.npcs.ragdollWake?.(ax, az, bx, bz, g, HB.wakeR + 1, HB.peopleSide * k, 4 + 3 * k, speed * 0.04, 16) ?? 0;
      } catch {
        /* npcs */
      }
    }
    // ── windows: side rays every glassEvery m ──
    this.gAcc += L;
    if (world && !water && this.gAcc >= HB.glassEvery) {
      this.gAcc = 0;
      for (let side = -1; side <= 1; side += 2) this.facade(bx, g + rr(2.5, 6), bz, dz * side, -dx * side, speed);
    }
    // ── D01 shake: trees, props, fences topple ──
    this.sAcc += L;
    if (this.sAcc >= HB.shakeEvery) {
      this.sAcc = 0;
      try {
        ctx.damage?.apply({ position: _a.set(bx, g + 1, bz), radius: HB.wakeR + 2, impulse: 6 * k, kind: 'shake', source: 'hero.wake', dir: _b.set(dx, 0.3, dz), push: true });
      } catch (err) {
        reportError('[heroBlink] wake shake failed', err);
      }
      if (ctx.terrain?.hitTrees && !water) {
        try {
          _a.set(bx, g + 5, bz);
          _v.set(7, 6, 7);
          _b.set(dx * 20 * k, 4, dz * 20 * k);
          ctx.terrain.hitTrees(_a, _q, _v, _b);
        } catch {
          /* terrain */
        }
      }
    }
    // ── dust wall / spray ──
    this.dAcc += L;
    const kit = kitOf(ctx);
    if (kit && this.dAcc >= HB.dustEvery) {
      this.dAcc = 0;
      if (water) this.spray(kit, bx, g, bz, dx, dz, speed);
      else this.dust(kit, bx, g, bz, dx, dz, k);
    }
    if (water) {
      this.wAcc += L;
      if (kit && this.wAcc >= 45) {
        this.wAcc = 0;
        try {
          _a.set(bx, g, bz);
          _b.set(dx, 0, dz);
          _v.set(dx * speed * 0.1, 0, dz * speed * 0.1);
          waterWall(kit, _a, _b, 22, 3, _v, Math.min(40, 8 + speed / 25), g);
        } catch (err) {
          reportError('[heroBlink] water wall failed', err);
        }
      }
      this.capsize(bx, bz, dx, dz, k);
    }
  }

  /** A side ray from the path: a building within glassR → windows burst (supersonic: the facade cascades + rains). */
  private facade(x: number, y: number, z: number, nx: number, nz: number, speed: number): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    _ray.origin.x = x;
    _ray.origin.y = y;
    _ray.origin.z = z;
    _ray.dir.x = nx;
    _ray.dir.y = 0;
    _ray.dir.z = nz;
    let hit: RAPIER_T.RayColliderHit | null = null;
    try {
      hit = world.castRay(_ray, HB.glassR, true, undefined, groups(G.PLAYER, G.WORLD));
    } catch {
      return;
    }
    if (!hit) return;
    const tag = ctx.physics.tagOf(hit.collider.handle);
    if (!tag || (tag.kind !== 'building' && tag.material !== 'glass')) return;
    const d = hit.timeOfImpact;
    const hx = x + nx * d, hz = z + nz * d;
    _a.set(hx - nx * 0.4, y, hz - nz * 0.4);
    ctx.fx.glassShards(_a, 14);
    this.windows++;
    try {
      ctx.damage?.apply({ position: _a, radius: 4, impulse: 4, kind: 'shake', source: 'hero.wake.glass', dir: _b.set(nx, 0, nz), push: false });
    } catch {
      /* damage */
    }
    this.glassT -= 1;
    if (this.glassT <= 0) {
      this.glassT = 3; // the glassBreak sound every 3rd window (audio has its own caps)
      ctx.events.emit('glassBreak', { position: _a, shattered: true });
    }
    // the surprise: past Mach 1 the facade goes floor by floor up the tower, and the glass rains down behind him
    if (speed > 343) {
      const floors = Math.max(1, Math.round(HB.rainFloors));
      for (let f = 1; f <= floors; f++) this.queue(hx - nx * 0.4, y + f * 4, hz - nz * 0.4, this.clock + f * HB.rainStep, 0);
      // the cars at the foot of the facade get dented by the falling glass (~1.2 s later)
      this.queue(hx - nx * 4, 0, hz - nz * 4, this.clock + 1.2 + rr(0, 0.4), 1);
    }
  }

  private queue(x: number, y: number, z: number, due: number, kind: number): void {
    const i = this.rI;
    this.rI = (this.rI + 1) % RAIN;
    this.rx[i] = x;
    this.ry[i] = y;
    this.rz[i] = z;
    this.rt[i] = due;
    this.rk[i] = kind;
  }

  private rain(): void {
    const ctx = this.ctx;
    for (let i = 0; i < RAIN; i++) {
      const due = this.rt[i];
      if (due < 0 || this.clock < due) continue;
      this.rt[i] = -1;
      if (this.rk[i] === 0) {
        _a.set(this.rx[i], this.ry[i], this.rz[i]);
        ctx.fx.glassShards(_a, 18);
        this.windows++;
      } else {
        let g = 0;
        try {
          g = ctx.world.groundHeightAt(this.rx[i], this.rz[i]);
        } catch {
          /* world */
        }
        _a.set(this.rx[i], (Number.isFinite(g) ? g : 0) + 1, this.rz[i]);
        try {
          ctx.damage?.apply({ position: _a, radius: 5, impulse: 3, kind: 'impact', source: 'hero.glassRain', dir: _b.set(0, -1, 0), push: false });
        } catch {
          /* damage */
        }
        ctx.fx.glassShards(_a, 10);
      }
    }
  }

  /** The dust wall: tall billows thrown sideways off the line and up, rolling after him. */
  private dust(kit: FxKit, x: number, g: number, z: number, dx: number, dz: number, k: number): void {
    const s = kit.s;
    const n = Math.max(1, Math.round(3 * kit.q));
    for (let i = 0; i < n; i++) {
      const side = i & 1 ? 1 : -1;
      s.reset();
      s.x = x + dz * side * rr(1, 5);
      s.y = g + rr(0.5, 2);
      s.z = z - dx * side * rr(1, 5);
      s.vx = dz * side * rr(6, 18) * k + dx * rr(4, 20);
      s.vy = rr(5, 14) * k;
      s.vz = -dx * side * rr(6, 18) * k + dz * rr(4, 20);
      s.air(1.6, kit.wind, -0.4);
      s.floor = g;
      s.life = rr(2.5, 4.5);
      s.size0 = rr(2, 4);
      s.size1 = rr(9, 16) * Math.min(1.5, k);
      s.rot = rr(0, TAU);
      s.turb = 0.4;
      s.cell = i & 2 ? CELL.DUST : CELL.BILLOW;
      s.ramp = RAMP.DUST;
      s.tint(0.78, 0.72, 0.62, 0.75);
      kit.main.emit(s, kit.time);
    }
  }

  private spray(kit: FxKit, x: number, w: number, z: number, dx: number, dz: number, speed: number): void {
    const fx = this.ctx.fx;
    if (fx.spraySheet) {
      _a.set(x, w, z);
      _v.set(dx * speed * 0.15, 0, dz * speed * 0.15);
      fx.spraySheet(_a, _v, Math.min(1, speed / 400));
      return;
    }
    const s = kit.s;
    for (let i = 0; i < 4; i++) {
      const side = i & 1 ? 1 : -1;
      s.reset();
      s.x = x;
      s.y = w + 0.3;
      s.z = z;
      s.vx = dz * side * rr(10, 25);
      s.vy = rr(10, 24);
      s.vz = -dx * side * rr(10, 25);
      s.air(0.8, kit.wind, kit.gravity);
      s.floor = w;
      s.life = rr(1.2, 2);
      s.size0 = 1;
      s.size1 = rr(4, 8);
      s.rot = rr(0, TAU);
      s.cell = CELL.WISP;
      s.ramp = RAMP.VAPOR;
      s.tint(0.95, 0.98, 1, 0.7);
      kit.main.emit(s, kit.time);
    }
  }

  /** Small boats within boatR of the line heel over away from it (SH03 grab → release for rail ships). */
  private capsize(x: number, z: number, dx: number, dz: number, k: number): void {
    const ships = this.ctx.ships;
    if (!ships) return;
    try {
      for (const s of ships.list()) {
        const b0 = s.body;
        if (!s.visual || !b0 || s.state === 'held' || s.state === 'sinking') continue;
        const p = b0.translation(_t);
        const rx = p.x - x, rz = p.z - z;
        if (rx * rx + rz * rz > HB.boatR * HB.boatR * 4) continue;
        const along = rx * dx + rz * dz;
        const perp = rx * dz - rz * dx;
        if (Math.abs(along) > HB.boatR * 1.5 || Math.abs(perp) > HB.boatR) continue;
        const last = this.boatT.get(s.id);
        if (last !== undefined && this.clock - last < 2) continue;
        this.boatT.set(s.id, this.clock);
        const spec = ships.specs[s.type];
        const mT = spec ? spec.displacement : 2000;
        const heavy = 1 / (1 + Math.sqrt(mT) / 12);
        const sg = perp >= 0 ? 1 : -1;
        const ox = dz * sg, oz = -dx * sg;
        const push = 9 * k * (0.35 + 0.65 * heavy);
        const w = 2.6 * k * heavy;
        // the deck tips away from the line: axis = up × outward
        const axx = oz, axz = -ox;
        let body = b0;
        if (!b0.isDynamic()) {
          const h = ships.grab?.(s.id);
          if (!h) continue;
          body = h.body;
          const v = body.linvel(_t);
          h.release({ x: v.x + ox * push, y: 2.5 * k, z: v.z + oz * push }, { x: axx * w, y: 0, z: axz * w });
        } else {
          const v = body.linvel(_t);
          const a = body.angvel(_w);
          body.setLinvel({ x: v.x + ox * push, y: v.y + 2.5 * k, z: v.z + oz * push }, true);
          body.setAngvel({ x: a.x + axx * w, y: a.y, z: a.z + axz * w }, true);
        }
        this.boats++;
      }
    } catch (err) {
      reportError('[heroBlink] capsize failed', err);
    }
  }

  /** The path / queues / counters stay; only positions move with the origin. */
  shift(dx: number, dz: number): void {
    for (let i = 0; i < PATH; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
    for (let i = 0; i < RAIN; i++) {
      this.rx[i] -= dx;
      this.rz[i] -= dz;
    }
  }

  clear(): void {
    this.done = this.total;
    this.rt.fill(-1);
    this.boatT.clear();
    this.qAcc = this.gAcc = this.sAcc = this.dAcc = this.wAcc = 0;
  }

  /** Nothing queued: the step can be skipped. */
  get busy(): boolean {
    if (this.done + 1 < this.total) return true;
    for (let i = 0; i < RAIN; i++) if (this.rt[i] >= 0) return true;
    return false;
  }
}

const _q = new THREE.Quaternion();
