import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { blankHandoff } from '../../game/control/carPlayable';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { CFG } from './config';
import { DECK, FERRY, LINK, type LakeLayout } from './gen';
import { deckCarGeometry, ferryGeometry, linkspanGeometry } from './geom';
import { ferryLane, laneAt, type FerryLane } from './lane';
import { _e3, _m4, _q4, _s3, _v3, type Shared } from './shared';
import { buildFarTerminal, type ColBox } from './waterfront';
import { len2 } from '../../core/math';

/**
 * B01 · The Halcyon ferry line. Every `ferryEveryMin` game minutes a double-ended car ferry (12 cars on its deck)
 * leaves the terminal at the end of the promenade and crosses the Halcyon Sea at 14 kn to the far-shore landing, docks,
 * and comes back keeping to its starboard side. The line is a pure function of the schedule clock: N slots (enough
 * that one departs every interval), each a pose along the lane; only ferries near the camera are drawn (2 instanced
 * draws for all of them), only those near the player get a kinematic body (drive on at the berth, ride across, land on
 * the deck from the linkspan when it lifts as the ferry pulls out) and a D01 hull (ram it, bomb it: it lists, the
 * stern goes down, the cars slide off).
 * TODO(SH01): when T7's ship fleet lands, spawn its `ferry` model through SH01's public API on this lane / schedule
 * instead of the local adapter model + kinematic hull below (keep the terminal, linkspan, schedule and commands).
 */

const KN = 0.514444;
const MAX_VISIBLE = 10;
const CARS = 12;
const BULBS_PER = 4;
const HANDLE_RANGE = 3000;

interface Slot {
  k: number;
  /** Schedule offset (s): this slot runs the cycle shifted by k·interval + off. */
  off: number;
  /** Killed: sinking time (s) or −1. */
  sinkT: number;
  dead: boolean;
  /** Where it died (arc length, side, speed) for the sinking drift. */
  sKill: number;
  vKill: number;
  sideKill: number;
  body: RAPIER_T.RigidBody | null;
  handle: DestructibleHandle | null;
  /** LOCAL pose this frame (render) and at the last physics step. */
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  seen: boolean;
  phase: string;
  s: number;
  /** Signed arc speed (m/s) at the last pose. */
  v: number;
}

interface Timing {
  v: number;
  a: number;
  dc: number;
  df: number;
  tx: number;
  cycle: number;
  interval: number;
  n: number;
}

/**
 * A ferry's wake in its travel frame (z = 0 at the stern, trailing to −len): two Kelvin arms (±19.5°) and the
 * churned centre wash, RGBA vertex colours (alpha fades along the wake and across each strip edge). Additive white.
 */
function wakeGeometry(len: number, half: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const seg = 10;
  const strip = (x0: number, x1: number, w0: number, w1: number, l: number, a0: number) => {
    for (let i = 0; i < seg; i++) {
      const t0 = i / seg;
      const t1 = (i + 1) / seg;
      const z0 = -l * t0;
      const z1 = -l * t1;
      const c0 = x0 + (x1 - x0) * t0;
      const c1 = x0 + (x1 - x0) * t1;
      const h0 = (w0 + (w1 - w0) * t0) / 2;
      const h1 = (w0 + (w1 - w0) * t1) / 2;
      const al0 = a0 * (1 - t0) * (1 - t0);
      const al1 = a0 * (1 - t1) * (1 - t1);
      // three columns across the strip: edge (0) · centre (alpha) · edge (0)
      const P = [
        [c0 - h0, z0, 0],
        [c0, z0, al0],
        [c0 + h0, z0, 0],
        [c1 - h1, z1, 0],
        [c1, z1, al1],
        [c1 + h1, z1, 0],
      ];
      const quad = (a: number, b: number, c: number, d: number) => {
        for (const k of [a, b, c, a, c, d]) {
          pos.push(P[k][0], 0, P[k][1]);
          col.push(1, 1, 1, P[k][2]);
        }
      };
      quad(0, 3, 4, 1);
      quad(1, 4, 5, 2);
    }
  };
  const tan = Math.tan((19.5 * Math.PI) / 180);
  strip(-half * 0.8, -half * 0.8 - len * tan, 2.5, 16, len, 0.75);
  strip(half * 0.8, half * 0.8 + len * tan, 2.5, 16, len, 0.75);
  strip(0, 0, half * 1.4, half * 3.2, len * 0.55, 0.62);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
  g.computeBoundingSphere();
  return g;
}

const _P = { x: 0, z: 0, tx: 0, tz: 0 };
const _P2 = { x: 0, z: 0, tx: 0, tz: 0 };
const _pa = new THREE.Vector3();
const _qa = new THREE.Quaternion();
const _ma = new THREE.Matrix4();
const _mb = new THREE.Matrix4();
const _cc = new THREE.Color();
const CAR_SPOTS: [number, number][] = [];
for (const x of [-6.4, -2.4]) for (const z of [-34, -21, -8, 5, 18, 31]) CAR_SPOTS.push([x, z]);
const CAR_COLORS = [0xff7a6b, 0x5cc8d6, 0xffe39a, 0x9ee0c8, 0xf6f4ef, 0x2b4a6f, 0xb8a6e8, 0x3a3d44, 0xffb38a, 0xc8664f];

export class Ferries {
  lane: FerryLane | null = null;
  readonly slots: Slot[] = [];
  private T: Timing | null = null;
  /** Schedule clock (s, game time, physics steps) and its previous value (render interpolation). */
  clk = 0;
  private clkPrev = 0;
  private hull: THREE.InstancedMesh | null = null;
  private cars: THREE.InstancedMesh | null = null;
  private wake: THREE.InstancedMesh | null = null;
  private wakeMat: THREE.MeshBasicMaterial | null = null;
  private bulbIds: number[] = [];
  private link = { inst: -1, body: null as RAPIER_T.RigidBody | null, deg: 0, target: 0 };
  private far: { mesh: THREE.Mesh; boxes: ColBox[]; cols: RAPIER_T.Collider[]; yaw: number; ax: number; az: number } | null = null;
  readonly stats = { departures: 0, sunk: 0, rammed: 0 };
  private lastDocked = -1;

  constructor(private S: Shared) {}

  private get L(): LakeLayout {
    return this.S.L;
  }

  contribute(): void {
    this.S.addGeometry('link', linkspanGeometry(LINK.len, LINK.width));
  }

  place(): void {
    const S = this.S;
    const ctx = S.ctx;
    const T = this.L.terminal;
    // the linkspan: batch instance + kinematic body hinged at the pier tip
    _m4.makeTranslation(T.ax - S.ax, DECK.terminal, T.zHinge - S.az);
    this.link.inst = S.instance('link', _m4);
    const body = ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(S.rx + T.ax - S.ax, DECK.terminal, S.rz + T.zHinge - S.az));
    const col = ctx.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(LINK.width / 2, 0.3, LINK.len / 2 + 0.7).setTranslation(0, -0.3, LINK.len / 2 + 0.7).setFriction(1).setCollisionGroups(groups(G.WORLD)),
      body,
    );
    ctx.physics.tag(col, { kind: 'road', material: 'metal' });
    this.link.body = body;
    // ferry meshes (LOCAL instance matrices, not origin-shifted)
    const mat = S.mat;
    this.hull = new THREE.InstancedMesh(ferryGeometry(FERRY.len, FERRY.beam, FERRY.deckY, FERRY.draft), mat, MAX_VISIBLE);
    this.hull.name = 'lakecity.ferries';
    this.cars = new THREE.InstancedMesh(deckCarGeometry(), mat, MAX_VISIBLE * CARS);
    this.cars.name = 'lakecity.ferryCars';
    for (const m of [this.hull, this.cars]) {
      m.count = 0;
      m.frustumCulled = false;
      m.userData.noOriginShift = true;
      m.userData.owner = 'lakecity';
      m.castShadow = ctx.quality.current.shadows;
      m.receiveShadow = true;
      ctx.engine.scene.add(m);
    }
    for (let i = 0; i < MAX_VISIBLE * CARS; i++) this.cars.setColorAt(i, _cc.set(CAR_COLORS[i % CAR_COLORS.length]));
    this.cars.castShadow = false; // tiny: no shadow pass draw for them
    this.wakeMat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
    this.wakeMat.name = 'lakecity.wake';
    this.wake = new THREE.InstancedMesh(wakeGeometry(230, FERRY.beam / 2), this.wakeMat, MAX_VISIBLE);
    this.wake.name = 'lakecity.ferryWakes';
    this.wake.count = 0;
    this.wake.frustumCulled = false;
    this.wake.renderOrder = 2;
    this.wake.userData.noOriginShift = true;
    this.wake.userData.owner = 'lakecity';
    ctx.engine.scene.add(this.wake);
    for (let i = 0; i < MAX_VISIBLE; i++) {
      this.bulbIds.push(S.bulb(0, -50, 0, 0, 'white'), S.bulb(0, -50, 0, 0, 'red'), S.bulb(0, -50, 0, 0, 'green'), S.bulb(0, -50, 0, 0, 'lamp'));
    }
  }

  /** Lane + schedule (≈ 20 ms the first time: terrain heights validate the crossing). */
  private ensureLane(): boolean {
    if (this.lane) return true;
    this.lane = ferryLane(this.L.seed);
    this.retime();
    this.buildFar();
    return true;
  }

  /** (Re)compute the timing from the live config: N slots so that one departs every interval. */
  retime(): void {
    const lane = this.lane;
    if (!lane) return;
    const v = Math.max(1, CFG.ferryKn * KN);
    const a = Math.max(0.02, CFG.ferryAccel);
    const interval = Math.max(60, CFG.ferryEveryMin * 60);
    const dc = Math.min(interval - 20, Math.max(30, CFG.ferryDockS));
    const df = Math.min(interval - 20, Math.max(30, CFG.ferryFarDockS));
    const tx0 = this.crossTime(lane.len, v, a);
    // N slots so the cycle (city dock + crossing + far dock + crossing) is a whole number of intervals: the slack goes
    // into a slightly slower cruise (no two ferries ever share a berth)
    const n = Math.max(1, Math.ceil((dc + 2 * tx0 + df) / interval));
    const cycle = n * interval;
    const tx = (cycle - dc - df) / 2;
    const disc = (a * tx) * (a * tx) - 4 * a * lane.len;
    const vc = disc > 0 ? (a * tx - Math.sqrt(disc)) / 2 : v;
    const old = this.slots.length;
    this.T = { v: Math.min(v, vc), a, dc, df, tx, cycle, interval, n };
    for (let k = old; k < n; k++) {
      this.slots.push({ k, off: 0, sinkT: -1, dead: false, sKill: 0, vKill: 0, sideKill: 1, body: null, handle: null, pos: new THREE.Vector3(), quat: new THREE.Quaternion(), seen: false, phase: 'docked', s: 0, v: 0 });
    }
    if (old === 0) {
      // at boot slot 0 is loading at the terminal and leaves in ~70 s
      this.clk = dc - 70;
      this.clkPrev = this.clk;
    }
  }

  private crossTime(len: number, v: number, a: number): number {
    const da = (v * v) / (2 * a);
    if (len < 2 * da) return 2 * Math.sqrt(len / a);
    return len / v + v / a;
  }

  /** Arc length after t s of a crossing (accelerate, cruise, brake). */
  private prof(t: number): number {
    const T = this.T!;
    const len = this.lane!.len;
    const { v, a, tx } = T;
    if (t <= 0) return 0;
    if (t >= tx) return len;
    const ta = Math.min(v / a, tx / 2);
    const vm = a * ta;
    const da = 0.5 * a * ta * ta;
    if (t < ta) return 0.5 * a * t * t;
    if (t < tx - ta) return da + vm * (t - ta);
    const r = tx - t;
    return len - 0.5 * a * r * r;
  }

  /** Slot phase at clock t: u in [0, cycle). */
  private u(s: Slot, t: number): number {
    const T = this.T!;
    const x = (t - s.k * T.interval - s.off) % T.cycle;
    return x < 0 ? x + T.cycle : x;
  }

  /** Pose (ABSOLUTE x/z, yaw) of a slot at clock t; returns false when hidden (sunk). */
  private poseAbs(s: Slot, t: number, out: { x: number; z: number; yaw: number; y: number; roll: number; pitch: number }): boolean {
    const T = this.T!;
    const lane = this.lane!;
    const u = this.u(s, t);
    let arc: number;
    let side = 0;
    let speed = 0;
    if (u < T.dc) {
      arc = 0;
      s.phase = 'loading';
    } else if (u < T.dc + T.tx) {
      arc = this.prof(u - T.dc);
      side = 1;
      speed = (this.prof(u - T.dc + 0.5) - arc) * 2;
      s.phase = 'outbound';
    } else if (u < T.dc + T.tx + T.df) {
      arc = lane.len;
      s.phase = 'far dock';
    } else {
      arc = lane.len - this.prof(u - T.dc - T.tx - T.df);
      side = -1;
      speed = (lane.len - this.prof(u - T.dc - T.tx - T.df + 0.5) - arc) * 2;
      s.phase = 'inbound';
    }
    if (s.dead) {
      // stays dead until it starts back from the far shore (out of sight)
      if (s.phase === 'inbound' && arc > lane.len - 300 && s.sinkT > 60) {
        s.dead = false;
        s.sinkT = -1;
      } else if (s.sinkT < 0 || s.sinkT > 48) return false;
    }
    if (s.sinkT >= 0) {
      // drifts to a stop where it was hit, then lists and goes down by the stern
      const st = s.sinkT;
      arc = s.sKill + s.vKill * 4 * (1 - Math.exp(-st / 4));
      side = s.sideKill;
    }
    s.s = arc;
    if (s.sinkT < 0) s.v = speed;
    laneAt(lane, arc, _P);
    const fade = smooth01(arc / 1200) * smooth01((lane.len - arc) / 1200);
    const off = side * CFG.ferryOffset * fade;
    // starboard normal of the outbound direction: right = (−tz, tx)
    out.x = _P.x - _P.tz * off;
    out.z = _P.z + _P.tx * off;
    // heading along the lateral drift too (from 10 m behind to 10 m ahead, clamped to the lane)
    const a0 = Math.max(0, arc - 10);
    const a1 = Math.min(lane.len, arc + 10);
    laneAt(lane, a0, _P2);
    const o0 = side * CFG.ferryOffset * smooth01(a0 / 1200) * smooth01((lane.len - a0) / 1200);
    const x0 = _P2.x - _P2.tz * o0;
    const z0 = _P2.z + _P2.tx * o0;
    laneAt(lane, a1, _P2);
    const o1 = side * CFG.ferryOffset * smooth01(a1 / 1200) * smooth01((lane.len - a1) / 1200);
    const hx = _P2.x - _P2.tz * o1 - x0;
    const hz = _P2.z + _P2.tx * o1 - z0;
    out.yaw = Math.atan2(hx, hz);
    const ph = s.k * 1.7;
    const sea = 0.6 + 0.4 * Math.min(1, (this.S.ctx.env.weather?.windSpeed ?? 3) / 12);
    out.y = Math.sin(t * 0.7 + ph) * 0.12 * sea;
    out.roll = Math.sin(t * 0.53 + ph) * 0.011 * sea;
    out.pitch = Math.sin(t * 0.61 + ph * 1.3) * 0.006 * sea + Math.abs(speed) * 0.0006;
    if (s.sinkT >= 0) {
      const st = s.sinkT;
      out.roll += 0.36 * smooth01(st / 26) * (s.k % 2 ? 1 : -1);
      out.pitch -= 0.13 * smooth01(st / 30);
      out.y -= Math.min(22, (st / 40) * (st / 40) * 20);
    }
    return true;
  }

  // ───────────────────────────── physics ─────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.lane || !this.T) return;
    this.clkPrev = this.clk;
    this.clk += dt;
    const S = this.S;
    const ctx = S.ctx;
    const o = ctx.origin.offset;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    let bodies = 0;
    for (const s of this.slots) {
      if (s.sinkT >= 0) s.sinkT += dt;
      const ok = this.poseAbs(s, this.clk, POSE);
      const lx = POSE.x - o.x;
      const lz = POSE.z - o.z;
      const d = ok ? len2(lx - f.x, lz - f.z) : Infinity;
      const want = ok && d < CFG.ferryPhys && bodies < 3 && POSE.y > -7;
      if (want) bodies++;
      _e3.set(POSE.pitch, POSE.yaw, POSE.roll, 'YXZ');
      _qa.setFromEuler(_e3);
      if (want && !s.body) s.body = this.makeBody(lx, POSE.y, lz, _qa);
      if (!want && s.body) {
        ctx.physics.removeBody(s.body);
        s.body = null;
      }
      if (s.body) {
        s.body.setNextKinematicTranslation(_pa.set(lx, POSE.y, lz));
        s.body.setNextKinematicRotation(_qa);
      }
    }
    // linkspan: down onto the deck while a ferry is at the berth, lifted (a launch ramp) while the berth is empty
    const docked = this.dockedSlot(this.clk, 160);
    const down = (Math.atan2(FERRY.deckY - DECK.terminal, LINK.len) * 180) / Math.PI;
    this.link.target = docked ? down : CFG.linkLiftDeg;
    const step = (docked ? 6 : 3.2) * dt;
    this.link.deg += Math.max(-step, Math.min(step, this.link.target - this.link.deg));
    if (this.link.body) {
      _q4.setFromAxisAngle(_v3.set(1, 0, 0), (-this.link.deg * Math.PI) / 180);
      const T = this.L.terminal;
      this.link.body.setNextKinematicTranslation(_pa.set(S.rx + T.ax - S.ax, DECK.terminal, S.rz + T.zHinge - S.az));
      this.link.body.setNextKinematicRotation(_q4);
    }
  }

  /** A slot at (or within `approach` s of arriving at) the city berth, else null. */
  private dockedSlot(t: number, approach: number): Slot | null {
    const T = this.T;
    if (!T) return null;
    for (const s of this.slots) {
      if (s.dead || s.sinkT >= 0) continue;
      const u = this.u(s, t);
      if (u < T.dc || u > T.cycle - approach) return s;
    }
    return null;
  }

  private makeBody(lx: number, ly: number, lz: number, q: THREE.Quaternion): RAPIER_T.RigidBody {
    const ctx = this.S.ctx;
    const w = ctx.physics.world;
    const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(lx, ly, lz).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }));
    const hb = FERRY.beam / 2;
    const hl = FERRY.len / 2;
    const add = (hx: number, hy: number, hz: number, x: number, y: number, z: number, kind: 'road' | 'misc') => {
      const c = w.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setFriction(1.1).setCollisionGroups(groups(G.WORLD)), body);
      ctx.physics.tag(c, { kind, material: 'metal', data: { lakecityFerry: true } });
    };
    add(hb * 0.97, 0.4, hl * 0.97, 0, FERRY.deckY - 0.4, 0, 'road');
    add(hb * 0.9, 2.6, hl * 0.95, 0, -0.1, 0, 'misc');
    for (const sx of [-1, 1]) add(0.2, 0.65, hl * 0.68, sx * (hb - 0.2), FERRY.deckY + 0.65, 0, 'misc');
    add(2.9, 4.25, 15, hb * 0.62, FERRY.deckY + 4.25, 0, 'misc');
    add(6, 1.5, 7, hb * 0.33, FERRY.deckY + 10, 0, 'misc');
    for (const [cx, cz] of CAR_SPOTS) add(0.9, 0.75, 2.15, cx, FERRY.deckY + 0.75, cz, 'misc');
    return body;
  }

  // ───────────────────────────── damage ─────────────────────────────
  private handleFor(s: Slot, lx: number, lz: number, yaw: number): void {
    const dmg = this.S.ctx.damage;
    if (!dmg) return;
    if (!s.handle) {
      s.handle = dmg.register({
        kind: 'ship',
        material: 'metal',
        center: _v3.set(lx, 3, lz),
        half: new THREE.Vector3(FERRY.beam / 2, 6, FERRY.len / 2),
        yaw,
        hp: CFG.ferryHp,
        height: 16,
        onHit: (_h, hit) => this.onHit(s, hit),
        onDestroyed: (_h, hit) => this.kill(s, hit),
      });
    } else s.handle.setPose(_v3.set(lx, 3, lz), yaw);
  }

  private onHit(s: Slot, hit: DamageHit): void {
    const ctx = this.S.ctx;
    if (hit.amount < 25) return;
    this.stats.rammed++;
    ctx.fx.sparks(hit.point, _v3.set(0, 1, 0), Math.min(2, hit.amount / 150));
    if (hit.amount > 120) ctx.fx.smoke(hit.point, 0.8);
    void s;
  }

  /** The ferry goes down: blasts along the deck, burning fuel, cars thrown, then it lists and sinks by the stern. */
  kill(s: Slot, hit: DamageHit | null): void {
    if (s.dead || s.sinkT >= 0 || !this.T) return;
    const S = this.S;
    const ctx = S.ctx;
    s.sKill = s.s;
    s.vKill = s.v;
    s.sideKill = s.phase === 'outbound' ? 1 : s.phase === 'inbound' ? -1 : 0;
    s.sinkT = 0;
    s.dead = true;
    this.stats.sunk++;
    const p = s.pos;
    const at = hit ? hit.point.clone() : p.clone().setY(4);
    const blast = ctx.fx.blast;
    if (blast) blast.call(ctx.fx, { position: at, tier: 'huge', radius: 30, impulse: 24, source: 'lakecity.ferry', damage: false });
    else ctx.fx.explosion(at, 2.2);
    for (let k = 1; k <= 3; k++) {
      const q = new THREE.Vector3(0, FERRY.deckY + 1, -30 + 25 * k).applyQuaternion(s.quat).add(p);
      ctx.damage?.schedule({ position: q, radius: 14, impulse: 16, kind: 'explosion', source: 'lakecity.ferry', legacyEvent: true, sourceRef: this }, 0.6 + k * 0.9);
    }
    ctx.fx.fuelFire?.({ position: p.clone().setY(0.1), size: 12, duration: 40, onWater: true });
    // four deck cars are thrown off
    const dmg = ctx.damage;
    for (let k = 0; k < 4; k++) {
      const [cx, cz] = CAR_SPOTS[(s.k * 5 + k * 3) % CAR_SPOTS.length];
      const q = new THREE.Vector3(cx, FERRY.deckY + 1, cz).applyQuaternion(s.quat).add(p);
      const out = new THREE.Vector3(q.x - p.x, 0, q.z - p.z).normalize();
      dmg?.debris.spawn({
        position: q,
        quaternion: s.quat.clone(),
        half: new THREE.Vector3(0.9, 0.7, 2.1),
        shape: 'box',
        look: 'paint',
        color: CAR_COLORS[(s.k * 7 + k) % CAR_COLORS.length],
        velocity: out.multiplyScalar(8 + k * 2).setY(7 + k),
        angular: new THREE.Vector3(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1).multiplyScalar(2),
        mass: 1400,
        life: 10,
        collide: 'full',
        settle: 'fade',
        hot: 0.6,
      });
    }
    ctx.events.emit('toast', { text: '⛴️ The Halcyon ferry is going down!', ms: 2400 });
    ctx.npcs.film?.(p, true, 20, 2000, 0.6); // every beach in sight films the sinking (C04)
  }

  // ───────────────────────────── commands ─────────────────────────────
  /** Next city departure (s) and its slot. */
  nextDeparture(): { slot: Slot | null; inS: number } {
    const T = this.T;
    if (!T) return { slot: null, inS: Infinity };
    let best: Slot | null = null;
    let bt = Infinity;
    for (const s of this.slots) {
      const u = this.u(s, this.clk);
      const dt = u < T.dc ? T.dc - u : T.cycle - u + T.dc;
      if (dt < bt) {
        bt = dt;
        best = s;
      }
    }
    return { slot: best, inS: bt };
  }

  /** `ferry go`: the next departure leaves in `inS` s (it jumps to the berth if it was still out on the sea). */
  go(inS = 3): string {
    if (!this.ensureLane() || !this.T) return 'error: no ferry lane';
    const { slot } = this.nextDeparture();
    if (!slot) return 'error: no ferry slot';
    const T = this.T;
    slot.dead = false;
    slot.sinkT = -1;
    // u(now) = dc − inS  →  off = clk − k·interval − (dc − inS)
    slot.off = this.clk - slot.k * T.interval - (T.dc - inS);
    return `ferry ${slot.k + 1} leaves the terminal in ${inS} s (14 kn to the far shore, ${(this.lane!.len / 1000).toFixed(1)} km)`;
  }

  /** `ferry board`: put the player on the deck of the ferry at the berth (one is called in if the berth is empty). */
  board(): string {
    if (!this.ensureLane() || !this.T) return 'error: no ferry lane';
    const ctx = this.S.ctx;
    if (ctx.game.mode === 'plane') return 'error: board the ferry from the car or on foot ("car" first)';
    let s = this.dockedSlot(this.clk, 0);
    if (!s || this.T.dc - this.u(s, this.clk) < 12) {
      this.go(30);
      s = this.nextDeparture().slot;
    }
    if (!s) return 'error: no ferry';
    if (ctx.game.state !== 'driving') ctx.game.play();
    this.poseAbs(s, this.clk, POSE);
    const o = ctx.origin.offset;
    const h = blankHandoff();
    const yaw = POSE.yaw;
    // on the free starboard lane, aft of the superstructure, facing the way out
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const rx = -Math.cos(yaw);
    const rz = Math.sin(yaw);
    const lx = 1.5;
    const lz = 25;
    h.position.set(POSE.x - o.x - rx * lx + fx * lz, FERRY.deckY + 0.9, POSE.z - o.z - rz * lx + fz * lz);
    h.yaw = yaw;
    h.grounded = true;
    h.agl = 0.5;
    ctx.ui.fade(() => ctx.control.place(h));
    const left = Math.round(this.T.dc - this.u(s, this.clk));
    return `on board ferry ${s.k + 1}: it leaves in ${left} s`;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number, alpha: number): void {
    const S = this.S;
    if (!this.hull || !this.cars) return;
    if (!this.ensureLane() || !this.T) return;
    const ctx = S.ctx;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const t = this.clkPrev + (this.clk - this.clkPrev) * alpha;
    let n = 0;
    let nc = 0;
    let nw = 0;
    const view = CFG.ferryView;
    const vmax = this.T.v;
    for (const s of this.slots) {
      s.seen = false;
      const ok = this.poseAbs(s, t, POSE);
      if (!ok) {
        if (s.handle) {
          s.handle.unregister();
          s.handle = null;
        }
        continue;
      }
      const lx = POSE.x - o.x;
      const lz = POSE.z - o.z;
      _e3.set(POSE.pitch, POSE.yaw, POSE.roll, 'YXZ');
      s.quat.setFromEuler(_e3);
      s.pos.set(lx, POSE.y, lz);
      const d = len2(lx - cam.x, lz - cam.z);
      // D01 hull near the player
      if (d < HANDLE_RANGE && s.sinkT < 0) this.handleFor(s, lx, lz, POSE.yaw);
      else if (s.handle && (d > HANDLE_RANGE * 1.15 || s.sinkT >= 0)) {
        s.handle.unregister();
        s.handle = null;
      }
      if (d > view || n >= MAX_VISIBLE || S.suspended) continue;
      s.seen = true;
      _ma.compose(s.pos, s.quat, _s3.set(1, 1, 1));
      this.hull.setMatrixAt(n, _ma);
      // deck cars only close by (no draw call from afar)
      if (d < 700) {
        for (let c = 0; c < CARS; c++) {
          const i = nc++;
          const [cx, cz] = CAR_SPOTS[c];
          // during the sinking the deck cars slide toward the low side
          const slide = s.sinkT > 2 ? Math.min(9, (s.sinkT - 2) * 0.6) * (s.k % 2 ? 1 : -1) : 0;
          _mb.makeTranslation(cx + slide, FERRY.deckY, cz).premultiply(_ma);
          this.cars.setMatrixAt(i, _mb);
          this.cars.setColorAt(i, _cc.set(CAR_COLORS[(s.k * 7 + c * 3) % CAR_COLORS.length]));
        }
      }
      // the wake: Kelvin arms + churned wash behind the stern, longer with speed
      const sp = Math.abs(s.v);
      if (sp > 0.4 && this.wake && s.sinkT < 0) {
        const back = s.v >= 0 ? 1 : -1; // outbound travels along +yaw, inbound backwards
        const tyaw = POSE.yaw + (back > 0 ? 0 : Math.PI);
        const k = Math.min(1, sp / vmax);
        _q4.setFromAxisAngle(_v3.set(0, 1, 0), tyaw);
        const fx = Math.sin(tyaw);
        const fz = Math.cos(tyaw);
        _mb.compose(_v3.set(lx - fx * FERRY.len * 0.5, 0.24, lz - fz * FERRY.len * 0.5), _q4, _s3.set(1, 1, 0.25 + 0.75 * k));
        this.wake.setMatrixAt(nw, _mb);
        this.wake.setColorAt(nw, _cc.setScalar(0.25 + 0.75 * k));
        nw++;
      }
      // navigation lights: mast top, port red, starboard green, a deck lamp
      const b = n * BULBS_PER;
      const lit = s.sinkT < 0 ? 1 : 0;
      this.bulbAt(b, 6.4, FERRY.deckY + 16.1, 0, 0.32 * lit);
      this.bulbAt(b + 1, -FERRY.beam / 2 + 0.2, FERRY.deckY + 1.6, 0, 0.3 * lit);
      this.bulbAt(b + 2, FERRY.beam / 2 + 0.6, FERRY.deckY + 9.6, 6.9, 0.3 * lit);
      this.bulbAt(b + 3, -4.4, FERRY.deckY + 4.5, 0, 0.45 * lit);
      n++;
    }
    for (let i = n; i < MAX_VISIBLE; i++) for (let k = 0; k < BULBS_PER; k++) S.setBulb(this.bulbIds[i * BULBS_PER + k], 0, -50, 0, 0);
    this.hull.count = n;
    this.hull.visible = n > 0;
    this.cars.count = nc;
    this.cars.visible = nc > 0;
    this.hull.instanceMatrix.needsUpdate = true;
    this.cars.instanceMatrix.needsUpdate = true;
    if (this.cars.instanceColor) this.cars.instanceColor.needsUpdate = true;
    if (this.wake && this.wakeMat) {
      this.wake.count = nw;
      this.wake.visible = nw > 0;
      this.wake.instanceMatrix.needsUpdate = true;
      if (this.wake.instanceColor) this.wake.instanceColor.needsUpdate = true;
      // foam is white by day, faint at night (additive)
      this.wakeMat.color.setScalar(0.18 + 0.42 * (1 - GLOBAL_UNIFORMS.uNight.value));
    }
    // a departure: the horn and a card when you are near the terminal
    const docked = this.dockedSlot(this.clk, 0);
    const di = docked ? docked.k : -1;
    if (this.lastDocked >= 0 && di !== this.lastDocked) {
      this.stats.departures++;
      const T = this.L.terminal;
      const dd = len2(S.rx + T.ax - S.ax - cam.x, S.rz + T.berthZ - S.az - cam.z);
      if (dd < 900) ctx.events.emit('toast', { text: '⛴️ The Halcyon ferry is pulling out: the ramp is up!', ms: 2400 });
    }
    this.lastDocked = di;
    // linkspan instance follows its kinematic angle
    if (S.batch && this.link.inst >= 0) {
      const T = this.L.terminal;
      _q4.setFromAxisAngle(_v3.set(1, 0, 0), (-this.link.deg * Math.PI) / 180);
      _m4.compose(_v3.set(T.ax - S.ax, DECK.terminal, T.zHinge - S.az), _q4, _s3.set(1, 1, 1));
      S.batch.setMatrixAt(this.link.inst, _m4);
    }
    this.updateFar(cam);
    void dt;
  }

  private bulbAt(i: number, x: number, y: number, z: number, size: number): void {
    const S = this.S;
    _pa.set(x, y, z).applyMatrix4(_ma);
    S.setBulb(this.bulbIds[i], _pa.x - S.rx, _pa.y, _pa.z - S.rz, size);
  }

  // ───────────────────────────── the far landing ─────────────────────────────
  private buildFar(): void {
    const F = this.lane?.far;
    if (!F || this.far) return;
    const S = this.S;
    const out = buildFarTerminal(F);
    const mesh = new THREE.Mesh(out.gb.build(), S.mat);
    mesh.name = 'lakecity.farTerminal';
    mesh.userData.owner = 'lakecity';
    const o = S.ctx.origin.offset;
    const yaw = Math.atan2(-F.dx, -F.dz);
    mesh.position.set(F.hingeX - o.x, 0, F.hingeZ - o.z);
    mesh.rotation.y = yaw;
    mesh.castShadow = S.ctx.quality.current.shadows;
    mesh.receiveShadow = true;
    mesh.visible = false;
    S.ctx.engine.scene.add(mesh);
    this.far = { mesh, boxes: out.boxes, cols: [], yaw, ax: F.hingeX, az: F.hingeZ };
  }

  private updateFar(cam: THREE.Vector3): void {
    const far = this.far;
    if (!far) return;
    const S = this.S;
    const ctx = S.ctx;
    const d = len2(far.mesh.position.x - cam.x, far.mesh.position.z - cam.z);
    far.mesh.visible = d < 6000 && !S.suspended;
    const f = ctx.control?.active?.focus ?? cam;
    const df = len2(far.mesh.position.x - f.x, far.mesh.position.z - f.z);
    if (df < 2500 && !far.cols.length) {
      const w = ctx.physics.world;
      const cy = Math.cos(far.yaw);
      const sy = Math.sin(far.yaw);
      for (const b of far.boxes) {
        const x = far.mesh.position.x + b.cx * cy + b.cz * sy;
        const z = far.mesh.position.z - b.cx * sy + b.cz * cy;
        _e3.set(b.rx ?? 0, far.yaw + (b.ry ?? 0), b.rz ?? 0, 'YXZ');
        _q4.setFromEuler(_e3);
        const c = w.createCollider(RAPIER.ColliderDesc.cuboid(b.hx, b.hy, b.hz).setTranslation(x, b.cy, z).setRotation({ x: _q4.x, y: _q4.y, z: _q4.z, w: _q4.w }).setCollisionGroups(groups(G.WORLD)));
        ctx.physics.tag(c, { kind: b.kind, material: b.material });
        far.cols.push(c);
      }
    } else if (df > 3500 && far.cols.length) {
      for (const c of far.cols) ctx.physics.removeCollider(c);
      far.cols.length = 0;
    }
  }

  /** The far landing's place (ABSOLUTE, on the pier, facing the sea). */
  farPlace(): { ax: number; az: number; heading: number } | null {
    this.ensureLane();
    const F = this.lane?.far;
    if (!F) return null;
    return { ax: F.hingeX + F.dx * 30, az: F.hingeZ + F.dz * 30, heading: (F.bearing + 180) % 360 };
  }

  restoreAll(): void {
    for (const s of this.slots) {
      if (s.sinkT >= 0 || s.dead) {
        s.sinkT = -1;
        s.dead = false;
      }
    }
  }

  dispose(): void {
    const ctx = this.S.ctx;
    for (const s of this.slots) {
      if (s.body) ctx.physics.removeBody(s.body);
      s.body = null;
      s.handle?.unregister();
      s.handle = null;
    }
    if (this.link.body) ctx.physics.removeBody(this.link.body);
    for (const m of [this.hull, this.cars, this.wake]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.wakeMat?.dispose();
    if (this.far) {
      this.far.mesh.removeFromParent();
      this.far.mesh.geometry.dispose();
      for (const c of this.far.cols) ctx.physics.removeCollider(c);
      this.far = null;
    }
  }

  /** For the `ferry` command / agent state. */
  info(): { lane: number; slots: number; nextS: number; nearest: { k: number; phase: string; distM: number; arcKm: number } | null; far: string | null; link: number } {
    const cam = this.S.ctx.engine.camera.position;
    let best: Slot | null = null;
    let bd = Infinity;
    for (const s of this.slots) {
      if (s.dead && s.sinkT > 48) continue;
      const d = len2(s.pos.x - cam.x, s.pos.z - cam.z);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    const F = this.lane?.far;
    return {
      lane: Math.round(this.lane?.len ?? 0),
      slots: this.slots.length,
      nextS: Math.round(this.nextDeparture().inS),
      nearest: best ? { k: best.k + 1, phase: best.sinkT >= 0 ? 'sinking' : best.phase, distM: Math.round(bd), arcKm: +(best.s / 1000).toFixed(2) } : null,
      far: F ? `${Math.round(F.hingeX)} ${Math.round(F.hingeZ)} (bearing ${Math.round(F.bearing)}°)` : null,
      link: Math.round(this.link.deg),
    };
  }
}

const POSE = { x: 0, z: 0, yaw: 0, y: 0, roll: 0, pitch: 0 };
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

function smooth01(x: number): number {
  const t = x < 0 ? 0 : x > 1 ? 1 : x;
  return t * t * (3 - 2 * t);
}
