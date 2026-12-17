import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { G, groups } from '../../core/Physics';
import { len2, len3 } from '../../core/math';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { PK_HAIRPIN, passPointAt, type Pass } from '../../highway/net/pass';
import { GeoB } from '../works/geo';
import { PASSCFG } from './config';
import { PC, passKit } from './kit';
import type { PassRec, PassSystem } from './PassSystem';

/**
 * T5-N09 · pass trucks. Crawlers (logging trucks, fuel tankers, gravel trucks, the yellow mountain bus) ride the pass
 * KINEMATICALLY (a kinematic body only within 450 m of you: cars hit them), 25 km/h up, 35 km/h down with brake smoke.
 * A brake failure (god, 🛑 CUT BRAKES, or every ~failEvery s on a descending truck near you) turns one DYNAMIC: brakes
 * at 10 %, hazards, a stuck horn (echoing round the valley), wheel smoke + sparks, a "⚠ RUNAWAY TRUCK · BEND n" toast,
 * the R04 cars ahead panic. It steers with a TYRE-LIMITED model: the lateral change it needs to follow the road is
 * capped at `grip` g, so at 110 km/h a 12 m hairpin is a straight line: it smashes the parapet and drops through the
 * legs below (ordinary Rapier physics). Tanker: cooks off on its 2nd hard landing. Logger: its 12 logs spill as dynamic
 * bodies on the first hard hit. Reaching the bottom on the road, it takes the runaway ramp (gravel, 0.6 g) into the
 * sand barrels. Positions of crawlers are ABSOLUTE (station + lane); dynamic ones are Rapier (core shifts them).
 */

export type TruckType = 'tanker' | 'logger' | 'bus' | 'gravel';
const TYPES: TruckType[] = ['tanker', 'logger', 'bus', 'gravel'];
const MASS: Record<TruckType, number> = { tanker: 30000, logger: 26000, bus: 13000, gravel: 24000 };
const NAMES: Record<TruckType, string> = { tanker: 'fuel tanker', logger: 'logging truck', bus: 'mountain bus', gravel: 'gravel truck' };
const HALF = { x: 1.25, y: 1.6, z: 5.9 };
const CAP = 6;
const LOGS = 12;

interface Truck {
  type: TruckType;
  rec: PassRec;
  s: number;
  dir: number;
  v: number;
  /** 0 crawl, 1 runaway, 2 ramp, 3 wreck */
  mode: number;
  body: RAPIER.RigidBody | null;
  slot: number;
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  smokeT: number;
  hornT: number;
  air: number;
  vyPrev: number;
  landings: number;
  exploded: boolean;
  logsOut: boolean;
  still: number;
  life: number;
  i: number;
  failCheck: number;
  toastDone: boolean;
  /** left the road once: real friction from then on (it tumbles, scrapes, stops) */
  offRoad: boolean;
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _pt = { x: 0, y: 0, z: 0, tx: 0, tz: 1 };
const _tt = { x: 0, y: 0, z: 0 };
const _tv = { x: 0, y: 0, z: 0 };
const _tr = { x: 0, y: 0, z: 0, w: 1 };
const _imp = { x: 0, y: 0, z: 0 };
const _kq = { x: 0, y: 0, z: 0, w: 1 };
const _kt = { x: 0, y: 0, z: 0 };

function truckGeometry(type: TruckType): THREE.BufferGeometry {
  const b = new GeoB();
  const cab = type === 'tanker' ? [0.86, 0.18, 0.14] : type === 'logger' ? [0.18, 0.42, 0.24] : type === 'gravel' ? [0.95, 0.6, 0.1] : [0.98, 0.78, 0.08];
  // wheels (6 or 4) as dark boxes
  const wz = type === 'bus' ? [3.6, -3.4] : [4.2, -1.6, -3.2];
  for (const z of wz) for (const x of [-1.15, 1.15]) b.box(x, 0.55, z, 0.32, 0.55, 0.55, PC.black);
  if (type === 'bus') {
    b.box(0, 1.85, 0, 1.27, 1.35, 5.95, [0.98, 0.78, 0.08], [0.95, 0.95, 0.92]);
    // window band (glows faintly at night: the works light colour)
    b.box(0, 2.2, 0.2, 1.29, 0.5, 5.2, PC.window);
    b.box(0, 2.2, 5.96, 1.1, 0.55, 0.02, PC.window);
    b.box(0, 3.25, -1.5, 0.9, 0.12, 2.5, PC.white);
    b.box(0, 1.0, 0, 1.3, 0.12, 6.0, PC.black);
    return b.geometry();
  }
  // chassis + cab
  b.box(0, 0.95, 0, 1.0, 0.18, 5.9, PC.steelDark);
  b.box(0, 1.9, 4.4, 1.25, 1.1, 1.4, cab, cab);
  b.box(0, 2.35, 5.81, 1.05, 0.42, 0.02, PC.window);
  b.box(0, 1.25, 5.85, 1.2, 0.3, 0.08, PC.steel);
  b.box(-0.9, 3.0, 3.6, 0.08, 0.6, 0.08, PC.steel);
  if (type === 'tanker') {
    // the tank: an octagonal prism
    const N = 8, r = 1.2, z0 = -5.8, z1 = 2.6, yc = 2.35;
    for (let k = 0; k < N; k++) {
      const a0 = (k / N) * Math.PI * 2, a1 = ((k + 1) / N) * Math.PI * 2;
      const p0 = [Math.cos(a0) * r, yc + Math.sin(a0) * r], p1 = [Math.cos(a1) * r, yc + Math.sin(a1) * r];
      b.quad([p0[0], p0[1], z0], [p1[0], p1[1], z0], [p1[0], p1[1], z1], [p0[0], p0[1], z1], [0.86, 0.86, 0.84]);
      b.tri([0, yc, z1], [p0[0], p0[1], z1], [p1[0], p1[1], z1], [0.8, 0.8, 0.78]);
      b.tri([0, yc, z0], [p1[0], p1[1], z0], [p0[0], p0[1], z0], [0.8, 0.8, 0.78]);
    }
    b.box(0, 2.36, -1.6, 1.22, 0.18, 2.2, PC.red);
    b.box(0, 3.6, -1.6, 0.25, 0.1, 0.6, PC.steel);
  } else if (type === 'logger') {
    // bolsters + stakes (the logs are their own instances: they can spill)
    for (const z of [-4.6, -1.2, 2.1]) {
      b.box(0, 1.2, z, 1.25, 0.12, 0.15, PC.steelDark);
      for (const x of [-1.2, 1.2]) b.box(x, 2.1, z, 0.07, 1.0, 0.07, PC.steelDark);
    }
  } else {
    // gravel tipper body
    b.box(0, 2.0, -1.6, 1.25, 0.95, 4.2, [0.62, 0.62, 0.6], PC.gravel);
  }
  return b.geometry();
}

function logGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  const N = 7, r = 0.32, L = 7.6;
  for (let k = 0; k < N; k++) {
    const a0 = (k / N) * Math.PI * 2, a1 = ((k + 1) / N) * Math.PI * 2;
    const x0 = Math.cos(a0) * r, y0 = Math.sin(a0) * r, x1 = Math.cos(a1) * r, y1 = Math.sin(a1) * r;
    b.quad([x0, y0, -L / 2], [x1, y1, -L / 2], [x1, y1, L / 2], [x0, y0, L / 2], PC.wood);
    b.tri([0, 0, L / 2], [x0, y0, L / 2], [x1, y1, L / 2], [0.86, 0.72, 0.5]);
    b.tri([0, 0, -L / 2], [x1, y1, -L / 2], [x0, y0, -L / 2], [0.86, 0.72, 0.5]);
  }
  return b.geometry();
}

/** Log slots on a logger's bed (truck frame): 3 rows of 4. */
function logLocal(k: number, out: THREE.Vector3): THREE.Vector3 {
  const row = Math.floor(k / 4), col = k % 4;
  return out.set(-0.98 + col * 0.65 + (row % 2) * 0.3, 1.65 + row * 0.6, -1.3);
}

export class Runaway {
  readonly trucks: Truck[] = [];
  private meshes = new Map<TruckType, THREE.InstancedMesh>();
  private free = new Map<TruckType, number[]>();
  private logMesh: THREE.InstancedMesh | null = null;
  private logs: { body: RAPIER.RigidBody | null; slot: number }[] = [];
  private moundMesh: THREE.InstancedMesh | null = null;
  private moundFree: number[] = [];
  private hornOsc: { o: OscillatorNode[]; g: GainNode; t: Truck } | null = null;
  readonly stats = { crawlers: 0, runaways: 0, crashes: 0, rampSaves: 0, cookOffs: 0, logs: 0 };

  constructor(private ctx: GameContext, private sys: PassSystem) {}

  init(): void {
    const kit = passKit(this.ctx);
    for (const t of TYPES) {
      const im = new THREE.InstancedMesh(truckGeometry(t), kit.mat, CAP);
      im.count = CAP;
      im.frustumCulled = false;
      im.castShadow = !!this.ctx.quality.current.shadows;
      im.userData.owner = 'pass';
      im.userData.noOriginShift = true; // LOCAL matrices written every frame
      im.name = `pass.truck.${t}`;
      for (let k = 0; k < CAP; k++) im.setMatrixAt(k, _m.makeScale(0, 0, 0));
      this.meshes.set(t, im);
      this.free.set(t, [5, 4, 3, 2, 1, 0]);
      this.ctx.engine.scene.add(im);
    }
    const lm = new THREE.InstancedMesh(logGeometry(), kit.mat, LOGS * 4);
    lm.count = 0;
    lm.frustumCulled = false;
    lm.userData.owner = 'pass';
    lm.userData.noOriginShift = true;
    lm.name = 'pass.logs';
    this.logMesh = lm;
    this.ctx.engine.scene.add(lm);
    const mm = new THREE.InstancedMesh(kit.block, kit.snow, 8);
    mm.count = 8;
    mm.frustumCulled = false;
    mm.userData.owner = 'pass';
    mm.name = 'pass.mounds'; // LOCAL matrices at creation: core shifts the mesh
    for (let k = 0; k < 8; k++) mm.setMatrixAt(k, _m.makeScale(0, 0, 0));
    mm.visible = false; // T1 hook (HEALTH-1103): no draw call while no mound is up (unculled mesh)
    this.moundMesh = mm;
    this.moundFree = [7, 6, 5, 4, 3, 2, 1, 0];
    this.ctx.engine.scene.add(mm);
  }

  // ───────────────────────────── spawning ─────────────────────────────
  /** A truck on the pass: `brakes` false = runaway at once, from high up on a descending leg. */
  spawnOn(rec: PassRec, type: TruckType, brakes: boolean): string {
    const p = rec.p;
    const fr = this.free.get(type);
    if (!fr?.length) return `error: too many ${NAMES[type]}s on the pass ("pass reset")`;
    // runaway: high on face A, coming down (dir −1) toward the stack; crawler: random
    let s: number, dir: number;
    if (!brakes) {
      const legsA = p.legs.filter((l) => l.face === 0);
      const L = legsA[Math.max(0, legsA.length - 3)] ?? p.legs[0];
      s = (L.s0 + L.s1) / 2;
      dir = -1;
    } else {
      s = p.L * (0.1 + Math.random() * 0.8);
      dir = Math.random() < 0.5 ? 1 : -1;
    }
    const t = this.add(rec, type, s, dir);
    if (!t) return 'error: no slot';
    if (!brakes) this.fail(t, 26);
    return brakes ? `🚚 a ${NAMES[type]} crawls up ${p.name}` : `⚠ RUNAWAY ${NAMES[type].toUpperCase()} coming down ${p.name}`;
  }

  /** Several crawlers in a row climbing the pass from foot A (the convoy). */
  convoy(rec: PassRec, n: number): string {
    const kinds: TruckType[] = ['logger', 'tanker', 'gravel', 'bus'];
    let k = 0;
    for (let q = 0; q < n; q++) if (this.add(rec, kinds[q % kinds.length], 80 + q * 28, 1)) k++;
    return `🚚 a convoy of ${k} trucks starts up ${rec.p.name}`;
  }

  private add(rec: PassRec, type: TruckType, s: number, dir: number): Truck | null {
    const fr = this.free.get(type);
    if (!fr?.length) return null;
    const slot = fr.pop()!;
    const t: Truck = {
      type, rec, s, dir, v: 0, mode: 0, body: null, slot, ax: 0, ay: 0, az: 0, yaw: 0, smokeT: 0, hornT: 0, air: 0, vyPrev: 0,
      landings: 0, exploded: false, logsOut: false, still: 0, life: 0, i: Math.round(s / rec.p.ds), failCheck: 0, toastDone: false, offRoad: false,
    };
    this.pose(t);
    this.trucks.push(t);
    return t;
  }

  /** Crawler pose from its station (ABSOLUTE): right-hand lane of its direction. */
  private pose(t: Truck): void {
    const p = t.rec.p;
    passPointAt(p, t.s, _pt);
    const dx = _pt.tx * t.dir, dz = _pt.tz * t.dir;
    t.ax = _pt.x - dz * 1.75;
    t.az = _pt.z + dx * 1.75;
    t.ay = _pt.y;
    t.yaw = Math.atan2(dx, dz);
  }

  private makeBody(t: Truck, dynamic: boolean): void {
    const ctx = this.ctx;
    const w = ctx.physics.world;
    const o = ctx.origin.offset;
    const desc = (dynamic ? RAPIER.RigidBodyDesc.dynamic() : RAPIER.RigidBodyDesc.kinematicPositionBased())
      .setTranslation(t.ax - o.x, t.ay + HALF.y + 0.15, t.az - o.z)
      .setCcdEnabled(dynamic);
    _e.set(0, t.yaw, 0);
    _q.setFromEuler(_e);
    desc.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
    const body = w.createRigidBody(desc);
    const c = w.createCollider(
      // tyres are our own model: the box slides (min-combined friction) until it leaves the road
      RAPIER.ColliderDesc.cuboid(HALF.x, HALF.y, HALF.z).setMass(MASS[t.type]).setFriction(0.02).setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min).setRestitution(0.05).setCollisionGroups(groups(G.NPC)),
      body,
    );
    ctx.physics.tag(c, { kind: 'misc', material: 'metal', data: { passTruck: t.type } });
    t.body = body;
    t.offRoad = false;
  }

  private dropBody(t: Truck): void {
    if (!t.body) return;
    try {
      this.ctx.physics.world.removeRigidBody(t.body);
    } catch {
      /* already gone (budget cleanup) */
    }
    t.body = null;
  }

  /** Brakes gone: the truck turns dynamic and keeps its speed. */
  fail(t: Truck, v0?: number): void {
    if (t.mode !== 0) return;
    const ctx = this.ctx;
    this.dropBody(t);
    t.mode = 1;
    this.makeBody(t, true);
    const sp = v0 ?? Math.max(t.v, 9);
    const dx = Math.sin(t.yaw), dz = Math.cos(t.yaw);
    _tv.x = dx * sp;
    _tv.y = 0;
    _tv.z = dz * sp;
    t.body!.setLinvel(_tv, true);
    t.v = sp;
    try {
      ctx.physicsBudget.track(t.body!, { owner: 'pass', priority: 8 });
    } catch {
      /* budget off */
    }
    this.stats.runaways++;
    this.sys.stats.runaways++;
    // the bend it is heading for
    const p = t.rec.p;
    let bend = p.bends[0]?.num ?? 0;
    let bd = Infinity;
    for (const b of p.bends) {
      const ahead = (b.s - t.s) * t.dir;
      if (ahead > 0 && ahead < bd) {
        bd = ahead;
        bend = b.num;
      }
    }
    ctx.events.emit('toast', { text: `⚠ RUNAWAY ${NAMES[t.type].toUpperCase()} · BEND ${bend}`, ms: 3000 });
    ctx.events.emit('vibrate', { pattern: [120, 60, 120] });
    this.hornStart(t);
  }

  // ───────────────────────────── CUT BRAKES ─────────────────────────────
  /** The crawler within cutR ahead of the player car (or the one you are right behind). */
  cutTarget(): Truck | null {
    const ctx = this.ctx;
    const ch = ctx.game.mode === 'car' ? ctx.vehicle?.chassis : null;
    if (!ch || !this.trucks.length) return null;
    const o = ctx.origin.offset;
    const c = ch.translation(_tt as never) as unknown as { x: number; y: number; z: number };
    const R = PASSCFG.cutR;
    let best: Truck | null = null, bd = R * R;
    for (const t of this.trucks) {
      if (t.mode !== 0) continue;
      const dx = t.ax - (c.x + o.x), dz = t.az - (c.z + o.z);
      const d = dx * dx + dz * dz;
      if (d < bd && Math.abs(t.ay - c.y) < 10) {
        bd = d;
        best = t;
      }
    }
    return best;
  }

  cutNearest(): string {
    const t = this.cutTarget();
    if (!t) return 'no pass truck within 60 m';
    // a climbing truck turns around first (it rolls back down)
    if (!this.descending(t)) {
      t.dir = -t.dir;
      t.yaw += Math.PI;
    }
    this.fail(t, Math.max(8, t.v));
    return `🛑 brakes cut: the ${NAMES[t.type]} is running away`;
  }

  /** Ask a random descending crawler near you to fail (god "Runaway tanker" uses spawnOn). */
  failRandom(): string {
    for (const t of this.trucks) if (t.mode === 0 && this.descending(t)) {
      this.fail(t);
      return `⚠ the ${NAMES[t.type]}'s brakes just failed`;
    }
    return 'no descending truck right now';
  }

  private descending(t: Truck): boolean {
    const p = t.rec.p;
    const i0 = Math.max(0, Math.min(p.n, Math.round(t.s / p.ds)));
    const i1 = Math.max(0, Math.min(p.n, i0 + t.dir * 6));
    return p.y[i1] < p.y[i0] - 0.2;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    this.ambient(dt);
    if (!this.trucks.length) {
      if (this.logs.length || this.playerLogger.body) this.writeLogs();
      return;
    }
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const fx = cam.x + o.x, fz = cam.z + o.z;
    for (let k = this.trucks.length - 1; k >= 0; k--) {
      const t = this.trucks[k];
      if (t.mode === 0 && !t.rec.site) {
        this.remove(k); // its pass was dropped
        continue;
      }
      if (t.mode === 0) this.crawl(t, dt, fx, fz);
      else this.dynamicStep(t, dt);
      if (t.mode === 3) {
        t.life += dt;
        if (t.life > 60) this.remove(k);
      }
    }
    this.write();
    this.hornLevel();
  }

  /** Keep `trucks` crawlers on the nearest built pass; random brake failures. */
  private ambient(dt: number): void {
    const rec = this.sys.near;
    if (!rec?.site?.ready || rec.dist > 600) return;
    let n = 0;
    for (const t of this.trucks) if (t.rec === rec && t.mode === 0) n++;
    if (n < PASSCFG.trucks && Math.random() < dt * 0.5) {
      const type = TYPES[Math.floor(Math.random() * TYPES.length)];
      this.add(rec, type, rec.p.L * (0.08 + Math.random() * 0.84), Math.random() < 0.5 ? 1 : -1);
    }
    // random brake failure on a descending truck within failR of you
    const every = PASSCFG.failEvery;
    if (every > 0 && Math.random() < dt / every) {
      const o = this.ctx.origin.offset, c = this.ctx.engine.camera.position;
      for (const t of this.trucks) {
        if (t.mode !== 0 || t.rec !== rec || !this.descending(t)) continue;
        if (len2(t.ax - c.x - o.x, t.az - c.z - o.z) > PASSCFG.failR) continue;
        this.fail(t);
        break;
      }
    }
  }

  private crawl(t: Truck, dt: number, fx: number, fz: number): void {
    const p = t.rec.p;
    const desc = this.descending(t);
    const i = Math.max(0, Math.min(p.n, Math.round(t.s / p.ds)));
    t.i = i;
    let vt = (desc ? PASSCFG.descendKmh : PASSCFG.climbKmh) / 3.6;
    if (p.kind[i] === PK_HAIRPIN) vt = Math.min(vt, 3.5);
    t.v += Math.max(-2 * dt, Math.min(1.2 * dt, vt - t.v));
    t.s += t.dir * t.v * dt;
    if (t.s < 15 || t.s > p.L - 15) {
      // at a foot: turn around (a fresh trip)
      t.dir = -t.dir;
      t.s = Math.max(15, Math.min(p.L - 15, t.s));
    }
    this.pose(t);
    // brake smoke on long descents
    if (desc) {
      t.smokeT -= dt;
      if (t.smokeT <= 0) {
        t.smokeT = 0.6;
        this.rearLocal(t, _p);
        this.ctx.fx.smoke(_p, 0.25);
      }
    }
    // a kinematic body near you (cars hit it)
    const near = len2(t.ax - fx, t.az - fz) < 450;
    if (near && !t.body) this.makeBody(t, false);
    else if (!near && t.body) this.dropBody(t);
    if (t.body) {
      const o = this.ctx.origin.offset;
      _kt.x = t.ax - o.x;
      _kt.y = t.ay + HALF.y + 0.15;
      _kt.z = t.az - o.z;
      _e.set(0, t.yaw, 0);
      _q.setFromEuler(_e);
      _kq.x = _q.x;
      _kq.y = _q.y;
      _kq.z = _q.z;
      _kq.w = _q.w;
      t.body.setNextKinematicTranslation(_kt);
      t.body.setNextKinematicRotation(_kq);
    }
  }

  private rearLocal(t: Truck, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(t.ax - Math.sin(t.yaw) * 4 - o.x, t.ay + 0.6, t.az - Math.cos(t.yaw) * 4 - o.z);
  }

  /** Runaway / ramp / wreck: the dynamic body. */
  private dynamicStep(t: Truck, dt: number): void {
    const ctx = this.ctx;
    const b = t.body;
    if (!b || !ctx.physics.world.bodies.contains(b.handle)) {
      t.body = null;
      t.mode = 3;
      return;
    }
    const o = ctx.origin.offset;
    const tr = b.translation(_tt as never) as unknown as { x: number; y: number; z: number };
    const lv = b.linvel(_tv as never) as unknown as { x: number; y: number; z: number };
    const rot = b.rotation(_tr as never) as unknown as { x: number; y: number; z: number; w: number };
    t.ax = tr.x + o.x;
    t.az = tr.z + o.z;
    t.ay = tr.y - HALF.y - 0.15;
    _q.set(rot.x, rot.y, rot.z, rot.w);
    _v.set(0, 0, 1).applyQuaternion(_q);
    t.yaw = Math.atan2(_v.x, _v.z);
    const p = t.rec.p;
    const sp = len3(lv.x, lv.y, lv.z);
    const hv = len2(lv.x, lv.z);
    t.v = hv;
    // nearest pass sample around the last one
    let bi = t.i, bd = Infinity;
    for (let i = Math.max(0, t.i - 40); i <= Math.min(p.n, t.i + 40); i++) {
      const dx = p.x[i] - t.ax, dz = p.z[i] - t.az, dy = p.y[i] - t.ay;
      const d = dx * dx + dz * dz + dy * dy * 4;
      if (d < bd) {
        bd = d;
        bi = i;
      }
    }
    if (bd > 400) {
      // lost the local window (it fell): full search
      for (let i = 0; i <= p.n; i += 2) {
        const dx = p.x[i] - t.ax, dz = p.z[i] - t.az, dy = p.y[i] - t.ay;
        const d = dx * dx + dz * dz + dy * dy * 4;
        if (d < bd) {
          bd = d;
          bi = i;
        }
      }
    }
    t.i = bi;
    t.s = bi * p.ds;
    const onRoad = bd < (4.4 + 2) * (4.4 + 2) && Math.abs(p.y[bi] - t.ay) < 1.4;
    const mass = MASS[t.type];
    if (!onRoad && t.mode === 1 && !t.offRoad && t.air > 0.3) {
      t.offRoad = true;
      const c = b.numColliders() ? b.collider(0) : null;
      if (c) {
        c.setFriction(0.7);
        c.setFrictionCombineRule(RAPIER.CoefficientCombineRule.Average);
      }
    }
    // landings (a hard vertical stop after a fall)
    if (t.vyPrev < -9 && lv.y > -3) {
      t.landings++;
      this.landing(t, -t.vyPrev, _p.set(tr.x, tr.y, tr.z));
    }
    t.vyPrev = lv.y;
    if (t.mode === 1 && onRoad && !t.exploded) {
      t.air = 0;
      // the ramp: the bottom of the descent, still on the road → straight on into the gravel
      const ramp = p.ramps.find((r) => Math.abs(r.s - t.s) < 12 && ((r.face === 0 && t.dir < 0) || (r.face === 1 && t.dir > 0)));
      if (ramp) {
        t.mode = 2;
        this.stats.rampSaves++;
        ctx.events.emit('toast', { text: `🟫 the ${NAMES[t.type]} takes the runaway ramp`, ms: 2200 });
      } else {
        // tyre-limited steering toward a look-ahead point on the right-hand lane
        const look = Math.max(10, hv * 0.55);
        passPointAt(p, Math.max(0, Math.min(p.L, t.s + t.dir * look)), _pt);
        const ddx = _pt.tx * t.dir, ddz = _pt.tz * t.dir;
        const gx = _pt.x - ddz * 1.75 - t.ax, gz = _pt.z + ddx * 1.75 - t.az;
        const gl = len2(gx, gz) || 1;
        const wantX = (gx / gl) * hv, wantZ = (gz / gl) * hv;
        let dvx = wantX - lv.x, dvz = wantZ - lv.z;
        const cap = PASSCFG.grip * 9.81 * dt;
        const dl = len2(dvx, dvz);
        if (dl > cap) {
          dvx *= cap / dl;
          dvz *= cap / dl;
        }
        // brakes at 10 %
        const br = PASSCFG.runawayBrake * 9.81 * dt * 0.35;
        _imp.x = (dvx - (lv.x / (hv || 1)) * br) * mass;
        _imp.y = 0;
        _imp.z = (dvz - (lv.z / (hv || 1)) * br) * mass;
        b.applyImpulse(_imp, true);
        // it points where it goes
        const want = Math.atan2(lv.x, lv.z);
        let dy = want - t.yaw;
        while (dy > Math.PI) dy -= Math.PI * 2;
        while (dy < -Math.PI) dy += Math.PI * 2;
        const av = b.angvel(_tv as never) as unknown as { x: number; y: number; z: number };
        _imp.x = av.x * 0.9;
        _imp.y = dy * 3;
        _imp.z = av.z * 0.9;
        b.setAngvel(_imp, true);
      }
    } else if (t.mode === 2) {
      // gravel: 0.6 g of drag, straight up the bed
      const ramp = p.ramps.find((r) => len2(r.x - t.ax, r.z - t.az) < r.len + 20);
      if (ramp && hv > 0.3) {
        const dec = Math.min(hv, 0.6 * 9.81 * dt);
        _imp.x = (-(lv.x / hv) * dec + (ramp.dx * hv - lv.x) * 0.2) * mass;
        _imp.y = 0;
        _imp.z = (-(lv.z / hv) * dec + (ramp.dz * hv - lv.z) * 0.2) * mass;
        b.applyImpulse(_imp, true);
        if (Math.random() < 0.4) ctx.fx.dust(this.rearLocal(t, _p), 1.2, 0xb8a888);
      }
    } else t.air += dt;
    // smashing through parapets / the hairpin's stone ring
    if (t.mode === 1 && hv > PASSCFG.breakSpeed) {
      const n = this.sys.breakNear(t.ax, t.ay + 0.5, t.az, 3.2, hv, lv.x, lv.z, 'truck');
      if (n && !t.toastDone) {
        t.toastDone = true;
        this.stats.crashes++;
        ctx.events.emit('toast', { text: `💥 the ${NAMES[t.type]} goes through the parapet`, ms: 2200 });
        ctx.events.emit('bigMoment', { position: _p.set(tr.x, tr.y, tr.z).clone(), score: 0.9, kind: 'runaway truck', radius: 40 });
      }
    }
    // wheel smoke + sparks + stuck horn (echoing)
    if (t.mode === 1 || t.mode === 2) {
      t.smokeT -= dt;
      if (t.smokeT <= 0) {
        t.smokeT = 0.09;
        this.rearLocal(t, _p);
        ctx.fx.smoke(_p, 0.5 + Math.min(0.8, hv / 40));
        if (Math.random() < 0.25) ctx.fx.sparks(_p, _w.set(0, 1, 0), 0.5);
      }
      t.hornT -= dt;
      if (t.hornT <= 0) {
        t.hornT = 2.2;
        const f = this.sys.near?.p.faces;
        if (f) this.sys.echo.sound('horn', _p.set(tr.x, tr.y, tr.z), 0.8, f);
        ctx.features.traffic?.panic(_p.set(tr.x + lv.x, tr.y, tr.z + lv.z), 70);
      }
    }
    // the end of the run: stopped, or exploded and settled
    if (sp < 1.2) {
      t.still += dt;
      if (t.still > 4 && t.mode !== 3) {
        t.mode = 3;
        this.hornStop(t);
      }
    } else t.still = 0;
    if (t.ay < -200) t.mode = 3;
  }

  private landing(t: Truck, vImpact: number, at: THREE.Vector3): void {
    const ctx = this.ctx;
    ctx.fx.dust(at, Math.min(3, vImpact / 8), 0xa8a090);
    try {
      ctx.damage?.apply({ position: at.clone(), radius: 7, impulse: Math.min(40, vImpact * 1.5), kind: 'impact', source: 'pass.truck', falloff: 'smooth' });
    } catch {
      /* never */
    }
    if (t.type === 'logger' && !t.logsOut) this.spillLogs(t);
    if (t.type === 'tanker' && !t.exploded && t.landings >= 2) this.cookOff(t, at);
  }

  private cookOff(t: Truck, at: THREE.Vector3): void {
    const ctx = this.ctx;
    t.exploded = true;
    this.stats.cookOffs++;
    this.hornStop(t);
    const pos = at.clone();
    try {
      ctx.damage?.apply({ position: pos, radius: 26, impulse: 45, kind: 'explosion', source: 'pass.tanker', legacyEvent: true });
    } catch {
      /* never */
    }
    ctx.fx.explosionEx?.({ position: pos, radius: 16, kind: 'car', nearSurface: 'ground' });
    ctx.fx.fuelFire?.({ position: pos, size: 14, duration: 25, onWater: false });
    ctx.features.traffic?.blast(pos, 40, 1);
    // the burning trailer cartwheels on down the face
    const b = t.body;
    if (b) {
      _imp.x = (Math.random() - 0.5) * 6e5;
      _imp.y = 3.5e5;
      _imp.z = (Math.random() - 0.5) * 6e5;
      b.applyImpulse(_imp, true);
      _imp.x = (Math.random() - 0.5) * 2.5e6;
      _imp.y = (Math.random() - 0.5) * 1e6;
      _imp.z = (Math.random() - 0.5) * 2.5e6;
      b.applyTorqueImpulse(_imp, true);
    }
    const im = this.meshes.get(t.type);
    if (im) {
      im.setColorAt(t.slot, new THREE.Color(0.18, 0.16, 0.15));
      if (im.instanceColor) im.instanceColor.needsUpdate = true;
    }
    ctx.events.emit('toast', { text: '🔥 the tanker cooks off', ms: 2000 });
  }

  // ───────────────────────────── logs ─────────────────────────────
  private spillLogs(t: Truck): void {
    if (!t.body) return;
    t.logsOut = true;
    this.spillFrom(t.body);
  }

  /** The player's logging truck (fleet `passlogger`): its chassis while driven (the logs ride on it until cut). */
  playerLogger: { body: RAPIER.RigidBody | null; out: boolean; seen: number } = { body: null, out: false, seen: 0 };

  /** G / pad SPECIAL / phone r5 in the logging truck: the two chains go, the logs roll. */
  cutPlayerChains(): string {
    const pl = this.playerLogger;
    if (!pl.body || pl.out) return pl.out ? 'the logs are already loose' : 'not in a logging truck';
    pl.out = true;
    this.spillFrom(pl.body);
    return '⛓️ chains cut: 12 logs roll';
  }

  private spillFrom(b: RAPIER.RigidBody): void {
    const ctx = this.ctx;
    const lm = this.logMesh;
    if (!lm) return;
    const w = ctx.physics.world;
    const tr = b.translation(_tt as never) as unknown as { x: number; y: number; z: number };
    const rot = b.rotation(_tr as never) as unknown as { x: number; y: number; z: number; w: number };
    const lv = b.linvel(_tv as never) as unknown as { x: number; y: number; z: number };
    _q.set(rot.x, rot.y, rot.z, rot.w);
    for (let k = 0; k < LOGS; k++) {
      if (this.logs.length >= LOGS * 4) break;
      logLocal(k, _p).applyQuaternion(_q);
      const body = w.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(tr.x + _p.x, tr.y + _p.y - HALF.y, tr.z + _p.z)
          .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
          .setLinvel(lv.x + (Math.random() - 0.5) * 4, lv.y + Math.random() * 3, lv.z + (Math.random() - 0.5) * 4)
          .setAngvel({ x: (Math.random() - 0.5) * 2, y: (Math.random() - 0.5) * 2, z: (Math.random() - 0.5) * 2 }),
      );
      // a capsule along z (the log's axis): rotate the collider so its y axis lies along z
      const c = w.createCollider(RAPIER.ColliderDesc.capsule(3.5, 0.32).setRotation({ x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 }).setMass(900).setFriction(0.6).setCollisionGroups(groups(G.DEBRIS)), body);
      ctx.physics.tag(c, { kind: 'debris', material: 'wood' });
      const rec = { body: body as RAPIER.RigidBody | null, slot: this.logs.length };
      this.logs.push(rec);
      try {
        ctx.physicsBudget.track(body, {
          owner: 'pass', priority: 2,
          onRemove: () => {
            rec.body = null;
          },
        });
      } catch {
        /* budget off */
      }
      this.stats.logs++;
    }
    ctx.events.emit('toast', { text: '🪵 the logs are loose', ms: 1800 });
  }

  /** Logs on loggers (still chained) are drawn by write(); spilled ones follow their bodies. */
  private writeLogs(): void {
    const lm = this.logMesh;
    if (!lm) return;
    const o = this.ctx.origin.offset;
    let n = 0;
    for (const l of this.logs) {
      const b = l.body;
      if (!b || !this.ctx.physics.world.bodies.contains(b.handle)) {
        l.body = null;
        continue;
      }
      const tr = b.translation(_tt as never) as unknown as { x: number; y: number; z: number };
      const rot = b.rotation(_tr as never) as unknown as { x: number; y: number; z: number; w: number };
      _p.set(tr.x, tr.y, tr.z);
      _q.set(rot.x, rot.y, rot.z, rot.w);
      _m.compose(_p, _q, _s.set(1, 1, 1));
      lm.setMatrixAt(n++, _m);
    }
    // chained logs on the player's logging truck
    const pl = this.playerLogger;
    if (pl.body && !pl.out && this.ctx.physics.world.bodies.contains(pl.body.handle) && performance.now() - pl.seen < 500) {
      const tr = pl.body.translation(_tt as never) as unknown as { x: number; y: number; z: number };
      const rot = pl.body.rotation(_tr as never) as unknown as { x: number; y: number; z: number; w: number };
      _q.set(rot.x, rot.y, rot.z, rot.w);
      for (let k = 0; k < LOGS && n < lm.instanceMatrix.count; k++) {
        logLocal(k, _p);
        _p.y -= 0.35;
        _p.applyQuaternion(_q);
        _p.x += tr.x;
        _p.y += tr.y;
        _p.z += tr.z;
        _m.compose(_p, _q, _s.set(1, 1, 1));
        lm.setMatrixAt(n++, _m);
      }
    }
    // chained logs on loggers
    for (const t of this.trucks) {
      if (t.type !== 'logger' || t.logsOut) continue;
      _e.set(0, t.yaw, 0);
      _q.setFromEuler(_e);
      if (t.body && t.mode !== 0) {
        const rot = t.body.rotation(_tr as never) as unknown as { x: number; y: number; z: number; w: number };
        _q.set(rot.x, rot.y, rot.z, rot.w);
      }
      for (let k = 0; k < LOGS && n < lm.instanceMatrix.count; k++) {
        logLocal(k, _p).applyQuaternion(_q);
        _p.x += t.ax - o.x;
        _p.y += t.ay;
        _p.z += t.az - o.z;
        _m.compose(_p, _q, _s.set(1, 1, 1));
        lm.setMatrixAt(n++, _m);
      }
    }
    void o;
    lm.count = n;
    lm.instanceMatrix.needsUpdate = true;
    if (this.logs.length && this.logs.every((l) => !l.body)) this.logs.length = 0;
  }

  // ───────────────────────────── drawing ─────────────────────────────
  private write(): void {
    const o = this.ctx.origin.offset;
    for (const im of this.meshes.values()) {
      im.instanceMatrix.needsUpdate = true;
      im.visible = false;
    }
    for (const t of this.trucks) {
      const im = this.meshes.get(t.type)!;
      if (t.body && t.mode !== 0) {
        const tr = t.body.translation(_tt as never) as unknown as { x: number; y: number; z: number };
        const rot = t.body.rotation(_tr as never) as unknown as { x: number; y: number; z: number; w: number };
        _q.set(rot.x, rot.y, rot.z, rot.w);
        _v.set(0, -HALF.y - 0.15, 0).applyQuaternion(_q);
        _p.set(tr.x + _v.x, tr.y + _v.y, tr.z + _v.z);
      } else {
        _e.set(0, t.yaw, 0);
        _q.setFromEuler(_e);
        _p.set(t.ax - o.x, t.ay, t.az - o.z);
      }
      _m.compose(_p, _q, _s.set(1, 1, 1));
      im.setMatrixAt(t.slot, _m);
      im.visible = true;
    }
    if (this.logMesh) this.writeLogs();
  }

  /** [x, y, z, speed] (ABSOLUTE) of moving trucks (barrel bursts). */
  pushPositions(out: number[]): void {
    for (const t of this.trucks) if (t.mode === 1 || t.mode === 2) out.push(t.ax, t.ay + 1, t.az, t.v);
  }

  private remove(k: number): void {
    const t = this.trucks[k];
    this.dropBody(t);
    this.hornStop(t);
    const im = this.meshes.get(t.type);
    if (im) {
      im.setMatrixAt(t.slot, _m.makeScale(0, 0, 0));
      im.instanceMatrix.needsUpdate = true;
      im.setColorAt(t.slot, new THREE.Color(1, 1, 1));
      if (im.instanceColor) im.instanceColor.needsUpdate = true;
    }
    this.free.get(t.type)!.push(t.slot);
    this.trucks.splice(k, 1);
  }

  /** `pass reset` / cleanup: every truck and log gone. */
  cleanup(): void {
    for (let k = this.trucks.length - 1; k >= 0; k--) this.remove(k);
    const w = this.ctx.physics.world;
    for (const l of this.logs) {
      if (l.body && w.bodies.contains(l.body.handle)) w.removeRigidBody(l.body);
      l.body = null;
    }
    this.logs.length = 0;
    if (this.logMesh) this.logMesh.count = 0;
  }

  // ───────────────────────────── snow mounds (avalanche) ─────────────────────────────
  makeMoundCollider(lx: number, y: number, lz: number, yaw: number): number {
    _e.set(0, yaw, 0);
    _q.setFromEuler(_e);
    const c = this.ctx.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(5.5, 1.1, 9).setTranslation(lx, y + 0.6, lz).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(groups(G.WORLD)).setFriction(0.4),
    );
    this.ctx.physics.tag(c, { kind: 'staticProp', material: 'snow' });
    return c.handle;
  }

  /** Show (ABSOLUTE pose) / hide (inst) a mound; returns its instance. */
  showMound(ax: number, y: number, az: number, yaw: number, on: boolean, inst: number): number {
    const mm = this.moundMesh;
    if (!mm) return -1;
    if (!on) {
      if (inst >= 0) {
        mm.setMatrixAt(inst, _m.makeScale(0, 0, 0));
        mm.instanceMatrix.needsUpdate = true;
        this.moundFree.push(inst);
        mm.visible = this.moundFree.length < 8; // T1 hook (HEALTH-1103)
      }
      return -1;
    }
    const k = this.moundFree.pop();
    if (k === undefined) return -1;
    // (the mesh itself is shifted by core: LOCAL minus its current position)
    const o = this.ctx.origin.offset, mp = mm.position;
    _e.set(0, yaw, 0);
    _q.setFromEuler(_e);
    _p.set(ax - o.x - mp.x, y - 0.4, az - o.z - mp.z);
    _m.compose(_p, _q, _s.set(12, 2.6, 19));
    mm.setMatrixAt(k, _m);
    mm.instanceMatrix.needsUpdate = true;
    mm.visible = true; // T1 hook (HEALTH-1103)
    return k;
  }

  // ───────────────────────────── the stuck horn ─────────────────────────────
  private hornStart(t: Truck): void {
    if (this.hornOsc) return;
    const ac = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!ac || ac.state !== 'running') return;
    try {
      const s = this.ctx.settings.values;
      const g = ac.createGain();
      g.gain.value = s.muted ? 0 : 0.06 * s.masterVolume * s.sfxVolume;
      const f = ac.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 1400;
      f.connect(g).connect(ac.destination);
      const o: OscillatorNode[] = [];
      for (const fr of [233, 294]) {
        const x = ac.createOscillator();
        x.type = 'sawtooth';
        x.frequency.value = fr;
        x.connect(f);
        x.start();
        o.push(x);
      }
      this.hornOsc = { o, g, t };
    } catch (err) {
      reportError('[pass] horn failed', err);
    }
  }

  private hornStop(t: Truck): void {
    const h = this.hornOsc;
    if (!h || h.t !== t) return;
    this.hornOsc = null;
    try {
      for (const o of h.o) o.stop();
      h.g.disconnect();
    } catch {
      /* gone */
    }
  }

  /** The horn's loudness follows the distance (called from update via write: cheap). */
  hornLevel(): void {
    const h = this.hornOsc;
    if (!h) return;
    const cam = this.ctx.engine.camera.position, o = this.ctx.origin.offset;
    const d = len2(h.t.ax - o.x - cam.x, h.t.az - o.z - cam.z);
    const s = this.ctx.settings.values;
    h.g.gain.value = s.muted ? 0 : (0.09 * s.masterVolume * s.sfxVolume * 60) / (60 + d);
  }

  dispose(): void {
    this.cleanup();
    for (const im of this.meshes.values()) {
      im.removeFromParent();
      im.geometry.dispose();
      im.dispose();
    }
    this.meshes.clear();
    if (this.logMesh) {
      this.logMesh.removeFromParent();
      this.logMesh.geometry.dispose();
      this.logMesh.dispose();
    }
    this.moundMesh?.removeFromParent();
    this.moundMesh?.dispose();
  }
}

export { TYPES as TRUCK_TYPES, NAMES as TRUCK_NAMES };
export type { Pass };
