import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { BodyInterpolator, G, groups, RAPIER } from '../../core/Physics';
import { Rng } from '../../core/rng';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable } from '../../game/registry';
import type { DestructibleHandle } from '../damage/types';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { FleetBatch } from '../fleet/types';
import { emitDustRing, emitPuff } from '../heavy/fxkit';
import { LooseContainers } from '../rails/Loose';
import { railMaterial, railMesh } from '../rails/material';
import { WagonRenderer } from '../rails/Render';
import { RailSound, type RailSoundIn } from '../rails/sfx';
import { Car } from '../rails/Train';
import type { RailLine, WagonKind } from '../rails/types';
import { WAGONS } from '../rails/wagonGeo';
import { BreakerCamera, CAM_VIEWS } from './Cam';
import { RB } from './config';
import { ARM_Z, armsGeo, BOOM_Y, LOCO, locoGeo } from './geo';
import { F_BROKEN, F_NOTCH, F_PONTOON, F_START, F_TRESTLE, newPathPoint, Path } from './Path';
import { TrackMesh } from './TrackMesh';
import type { BreakerCam, BreakerPreset, IRailbreaker } from './types';

/**
 * T6-N04 · Railbreaker: the system. A 24-wagon freight behind an armoured loco whose gantry lays track 14 m ahead of
 * the nose wherever you steer (ABSOLUTE ring-buffer path, TrackMesh draws it). Every unit is a pair of bogie arc
 * lengths on the path (O(1) samples), a kinematic body moved along it each fixed step. Derails per unit (lateral g
 * over its kind's limit for 0.3 s, a blast gap under a bogie, the end of a CUT line): the unit goes dynamic with its
 * velocity, coupled to its neighbour by a breakable spherical joint; the units behind it roll on with their momentum
 * (kinematic, braking) and leave the rails one by one at the same spot = the concertina / the cliff pour. Tankers
 * cook off (D01 explodes, fire river, the first one = F02 large shockwave), hoppers dump gravel piles, car flats throw
 * live V01 cars, container flats lose real containers (R03 LooseContainers).
 */

const GRAV = 9.81;
const COUPLER = 1.2;
const ON = 0;
const ROLL = 1;
const DYN = 2;

type UnitKind = WagonKind | 'engine';

interface CarSlot {
  def: string;
  color: THREE.Color;
  batch: FleetBatch | null;
  slot: number;
  z: number;
}

interface Unit {
  i: number;
  kind: UnitKind;
  /** Car-flat (fleet cars) or container flat. */
  cars: CarSlot[];
  car: Car;
  len: number;
  w: number;
  h: number;
  mass: number;
  bogie: number;
  state: number;
  /** Front arc length (ABSOLUTE path s), previous fixed step's, speed (m/s), the s where it leaves the rails. */
  s: number;
  sPrev: number;
  v: number;
  jam: number;
  latT: number;
  thr: number;
  /** Curvature magnitude under its bogies (last pose). */
  kAbs: number;
  kSigned: number;
  body: RAPIER.RigidBody | null;
  interp: BodyInterpolator | null;
  handle: DestructibleHandle | null;
  joint: RAPIER.ImpulseJoint | null;
  jointLife: number;
  cook: number;
  spill: number;
  still: number;
  dead: boolean;
  blown: boolean;
  /** Sway (rad) + its rate: the visual roll from lateral acceleration. */
  sway: number;
  swayV: number;
}

const CAR_DEFS = ['sedan', 'sports', 'wagon', 'taxi', 'coupe2', 'cabrio', 'muscle2', 'super', 'rally', 'hatch', 'police', 'hyper'];

const _a = newPathPoint();
const _b = newPathPoint();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _s1 = new THREE.Vector3(1, 1, 1);
const _tv = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _tq = { x: 0, y: 0, z: 0, w: 1 };
const _scratch = new THREE.Object3D();
const _half = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const _shapePos = { x: 0, y: 0, z: 0 };
const _shapeRot = { x: 0, y: 0, z: 0, w: 1 };
let _cube: RAPIER.Cuboid | null = null;
const SCAN_GROUPS = groups(G.ALL, G.PARKED | G.PLAYER | G.PROP | G.DEBRIS | G.NPC);
const HIT_KINDS = ['building', 'structure', 'wonder', 'prop', 'tree', 'vehicle', 'trailer'] as const;

export class Breaker implements FeatureSystem, IRailbreaker {
  readonly name = 'railbreaker';
  readonly path: Path;
  private mesh: TrackMesh | null = null;
  private renderer: WagonRenderer | null = null;
  private loose: LooseContainers | null = null;
  private locoMesh: THREE.InstancedMesh | null = null;
  private armsMesh: THREE.InstancedMesh | null = null;
  readonly cam: BreakerCamera;
  private sound: RailSound;
  units: Unit[] = [];
  /** Derailed units of earlier consists (still lying around), oldest first. */
  private old: Unit[] = [];
  alive = false;
  /** The player drives it (Become). */
  controlled = false;
  /** Spawned driverless (Spawn menu): rolls on at part throttle. */
  autopilot = false;
  private now = 0;
  private rng = Rng.from(7, 4404);
  // ── controls (player / agent / autopilot)
  private steerFrac = 0;
  private steerIn = 0;
  private gasIn = 0;
  private brakeIn = 0;
  private cutting = false;
  private over = false;
  private hornOn = false;
  private agentSteer: number | null = null;
  private agentSteerT = 0;
  private agentGas: number | null = null;
  private agentCut: boolean | null = null;
  private agentOver: boolean | null = null;
  private touchCut = false;
  private touchOver = false;
  /** Laying state. */
  private grade = 0;
  private pendingStart = false;
  private notchFrom = -1;
  private notchMax = 0;
  private notchT = 0;
  private notches = 0;
  private laidNodes = 0;
  private kmMark = 0;
  private thunkN = 0;
  private dustT = 0;
  private sparkT = 0;
  // ── the line's start pose (reset): ABSOLUTE
  private startX = 0;
  private startZ = 0;
  private startYaw = 0;
  preset_: BreakerPreset = 'freight';
  wagonCount = RB.wagons;
  // ── moments
  private burst = 0;
  private burstT = 0;
  private slowT = 0;
  private firstTanker = true;
  private offEndT = 0;
  private leftT = -1;
  private ghostDone = false;
  private hitT = 0;
  private scanN = 0;
  private treeT = 0;
  private readonly hitList: DestructibleHandle[] = [];
  private readonly hitBody: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  private readonly hitMass = new Float64Array(12);
  private hitN = 0;
  private off: (() => void)[] = [];
  private playableObj: Playable | null = null;
  readonly stats = { speedKmh: 0, laidKm: 0, wagons: 0, derailed: 0, tankersBlown: 0, cut: false, ghostTrains: 0 };
  private readonly soundIn: RailSoundIn = { dist: Infinity, speed: 0, hornDist: Infinity, squeal: 0, drive: null };
  private readonly driveIn = { lever: 0, speed: 0 };
  private readonly focusV = new THREE.Vector3();

  constructor(readonly ctx: GameContext) {
    this.path = new Path(8000, RB.nodeStep);
    this.cam = new BreakerCamera(ctx);
    this.sound = new RailSound(ctx);
    const M = ['breaker'] as const;
    const inp = ctx.input;
    inp.registerAction('railbreaker.cut', { label: 'CUT: stop laying track (hold; keyboard: Space)', pad: ['BRAKE'], touch: 'r1', modes: M, kind: 'hold' });
    inp.registerAction('railbreaker.gas', { label: 'Throttle (pad RT; keyboard W)', pad: ['UP'], modes: M, kind: 'hold' });
    inp.registerAction('railbreaker.brake', { label: 'Brake (pad LT; keyboard S)', pad: ['DOWN'], modes: M, kind: 'hold' });
    inp.registerAction('railbreaker.wagons', { label: '+6 wagons at the tail', keys: ['KeyG'], pad: ['SPECIAL1'], touch: 'r3', modes: M });
    inp.registerAction('railbreaker.horn', { label: 'Horn (hold)', keys: ['KeyH'], pad: ['HORN'], modes: M, kind: 'hold' });
    const ui = ctx.ui;
    ui.addButton({ id: 'railbreaker.cut', slot: 'r1', label: 'CUT', icon: '✂️', modes: M, touchOnly: true, onHold: (d) => (this.touchCut = d), active: () => this.cutting });
    ui.addButton({ id: 'railbreaker.over', slot: 'r2', label: 'OVERDRIVE', icon: '🔥', modes: M, touchOnly: true, onHold: (d) => (this.touchOver = d), active: () => this.over });
    ui.addButton({ id: 'railbreaker.wagons', slot: 'r3', label: '+WAGONS', icon: '🚃', modes: M, action: 'railbreaker.wagons', touchOnly: true });
    ui.setModeCard('breaker', () => {
      if (!this.alive) return null;
      const L = this.units[0];
      return {
        big: String(Math.round(L && L.state !== DYN ? L.v * 3.6 : 0)),
        unit: 'km/h',
        line: `${this.stats.wagons} wagons · ${this.stats.laidKm.toFixed(2)} km laid${this.cutting ? ' · ✂️ CUT' : ''}${this.over ? ' · 🔥' : ''}`,
        meter: L ? Math.min(1, (L.v * 3.6) / RB.overKmh) : 0,
      };
    });
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const ctx = this.ctx;
    this.mesh = new TrackMesh(ctx, this.path);
    this.renderer = new WagonRenderer(ctx);
    this.renderer.group.name = 'railbreaker.wagons';
    this.renderer.group.userData.owner = 'railbreaker';
    ctx.engine.scene.add(this.renderer.group);
    this.loose = new LooseContainers(ctx);
    const shadows = !!ctx.quality.current.shadows;
    this.locoMesh = railMesh(locoGeo(), 1, 'railbreaker.loco');
    this.armsMesh = railMesh(armsGeo(), 1, 'railbreaker.arms');
    for (const m of [this.locoMesh, this.armsMesh]) {
      m.userData.owner = 'railbreaker';
      m.castShadow = shadows;
      m.receiveShadow = shadows;
      ctx.engine.scene.add(m);
    }
    try {
      warmMaterials(ctx, [{ material: railMaterial(), instanced: true, shadow: true, geometry: this.locoMesh.geometry }, ...this.mesh.warmItems()]);
    } catch {
      /* best effort */
    }
    this.off.push(
      ctx.events.on('originShift', (e) => {
        this.cam.shift(e.delta.x, e.delta.z);
        const pp = this.pinPending;
        if (pp) {
          pp.x -= e.delta.x;
          pp.z -= e.delta.z;
        }
      }),
    );
    this.off.push(
      ctx.events.on('qualityChanged', () => {
        const on = !!ctx.quality.current.shadows;
        this.renderer?.setShadows(on);
        this.mesh?.setShadows(on);
        if (this.locoMesh) this.locoMesh.castShadow = on;
        if (this.armsMesh) this.armsMesh.castShadow = on;
      }),
    );
    // a blast on the laid line tears a gap (6–20 nodes): sleepers fly, rails curl
    this.off.push(ctx.events.on('explosion', (e) => this.blastLine(e.position, e.radius)));
    this.off.push(ctx.events.on('physicsBudget.cleanup', () => this.clearOld()));
  }

  dispose(): void {
    for (const o of this.off) o();
    this.off.length = 0;
    this.despawn();
    this.clearOld();
    this.mesh?.dispose();
    this.mesh = null;
    this.renderer?.dispose();
    this.renderer = null;
    this.loose?.dispose();
    this.loose = null;
    for (const m of [this.locoMesh, this.armsMesh]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
    }
    this.locoMesh = this.armsMesh = null;
    this.sound.stop();
    this.ctx.game.holdTimeScale('railbreaker', null);
    this.ctx.features.rails?.removeExternalLine?.('railbreaker');
  }

  // ─────────────────────────────── consist ───────────────────────────────
  private kinds(preset: BreakerPreset, n: number): UnitKind[] {
    const out: UnitKind[] = [];
    const r = this.rng;
    if (preset === 'tankers') for (let i = 0; i < n; i++) out.push('tank');
    else if (preset === 'cars') for (let i = 0; i < n; i++) out.push('flat');
    else {
      // the spec mix per 24: 6 tankers, 6 hoppers, 6 boxcars, 3 car flats, 3 container flats, in short blocks
      const pool: UnitKind[] = ['tank', 'hopper', 'boxcar', 'flat', 'container'];
      const w = [6, 6, 6, 3, 3];
      while (out.length < n) {
        const k = r.weighted(pool, w);
        const run = 1 + Math.floor(r.next() * 3);
        for (let j = 0; j < run && out.length < n; j++) out.push(k);
      }
    }
    return out;
  }

  private makeUnit(kind: UnitKind, i: number, carFlat: boolean): Unit {
    const wk: WagonKind = kind === 'engine' ? 'loco' : kind === 'container' ? 'flat' : kind;
    const car = new Car(wk, i);
    const sp = WAGONS[wk];
    const eng = kind === 'engine';
    const u: Unit = {
      i, kind, cars: [], car,
      len: eng ? LOCO.len : sp.len, w: eng ? LOCO.w : sp.w, h: eng ? LOCO.h : sp.h,
      mass: (eng ? LOCO.mass : sp.mass) * 1000, bogie: eng ? LOCO.bogie : sp.bogie,
      state: ON, s: 0, sPrev: 0, v: 0, jam: Infinity, latT: 0, thr: 0.5, kAbs: 0, kSigned: 0,
      body: null, interp: null, handle: null, joint: null, jointLife: 0, cook: -1, spill: -1, still: 0, dead: false, blown: false,
      sway: 0, swayV: 0,
    };
    const pal = sp.liveries;
    car.color.setHex(pal[Math.floor(this.rng.next() * pal.length)]);
    const D = RB.derailG;
    const jit = 0.9 + this.rng.next() * 0.2;
    if (eng) u.thr = D.loco;
    else if (kind === 'tank' || kind === 'container') u.thr = D.heavy * jit;
    else if (kind === 'flat') u.thr = D.cars * jit;
    else u.thr = D.empty * jit;
    if (kind === 'container') {
      car.containers = 2;
      const cp = WAGONS.container.liveries;
      car.cColors[0].setHex(cp[Math.floor(this.rng.next() * cp.length)]);
      car.cColors[1].setHex(cp[Math.floor(this.rng.next() * cp.length)]);
      u.mass += 2 * WAGONS.container.mass * 1000;
    } else if (kind === 'flat' && carFlat) {
      const fleet = this.ctx.fleet;
      for (const z of [3.4, -3.4]) {
        const def = fleet?.def(CAR_DEFS[Math.floor(this.rng.next() * CAR_DEFS.length)]) ?? fleet?.def('sedan') ?? null;
        if (!def || !fleet) continue;
        const color = new THREE.Color(def.body.palette[Math.floor(this.rng.next() * def.body.palette.length)] ?? '#ff7a6b');
        let batch: FleetBatch | null = null, slot = -1;
        try {
          batch = fleet.batch(def.id);
          slot = batch.add(_m.identity(), color, this.rng.next());
        } catch {
          batch = null;
        }
        u.cars.push({ def: def.id, color, batch, slot, z });
      }
      u.mass += u.cars.length * 1500;
    }
    return u;
  }

  /** Total consist length (m) for n wagons of the current preset (estimate before building). */
  private consistLen(kinds: UnitKind[]): number {
    let L = LOCO.len;
    for (const k of kinds) L += COUPLER + WAGONS[k === 'container' ? 'flat' : k === 'engine' ? 'loco' : k].len;
    return L;
  }

  /** Spawn (or respawn) at LOCAL position heading yaw: lifts the old line, lays a straight run under the consist. */
  spawnAt(pos: THREE.Vector3, yaw: number, v0 = 0): void {
    const ctx = this.ctx;
    this.despawn();
    this.liftAll();
    const n = Math.max(1, Math.min(RB.maxWagons, Math.round(this.wagonCount)));
    const kinds = this.kinds(this.preset_, n);
    const total = this.consistLen(kinds);
    const off = ctx.origin.offset;
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    const back = total + 30;
    this.startX = pos.x + off.x - fx * back;
    this.startZ = pos.z + off.z - fz * back;
    this.startYaw = yaw;
    this.layStraight(this.startX, this.startZ, yaw, back + RB.layAhead + 4);
    // units: loco front at the spawn point
    const units: Unit[] = [this.makeUnit('engine', 0, false)];
    let carFlats = 0;
    for (let i = 0; i < kinds.length; i++) {
      const k = kinds[i];
      const carFlat = k === 'flat' && (this.preset_ === 'cars' || carFlats++ < 3 * Math.ceil(n / 24));
      units.push(this.makeUnit(k, i + 1, carFlat));
    }
    let s = this.path.s0 + back;
    for (const u of units) {
      u.s = u.sPrev = s;
      u.v = Math.max(0, v0);
      s -= u.len + COUPLER;
    }
    this.units = units;
    this.alive = true;
    this.steerFrac = 0;
    this.cutting = false;
    this.offEndT = 0;
    this.firstTanker = true;
    this.cam.pin = null;
    this.cam.snap();
    this.leftT = -1;
    this.ghostDone = false;
    for (const u of units) {
      this.makeBody(u);
      this.register(u);
    }
    const off2 = ctx.origin.offset;
    for (const u of units) {
      this.poseUnit(u, u.s, off2.x, off2.z);
      if (u.body) {
        u.body.setTranslation(u.car.pos, true);
        u.body.setRotation(u.car.quat, true);
      }
    }
    ctx.events.emit('perf.prewarm', { key: 'railbreaker' });
  }

  /** Lay a straight run from ABSOLUTE (x, z) along yaw for `len` m (fresh line). */
  private layStraight(x: number, z: number, yaw: number, len: number): void {
    const P = this.path;
    const off = this.ctx.origin.offset;
    const g = this.ground(x - off.x, z - off.z);
    const y0 = Math.max(g.g, g.w + RB.waterClear - RB.railAbove) + RB.railAbove;
    this.grade = 0;
    P.push(x, y0, z, yaw, 0, g.g, F_START);
    const nodes = Math.ceil(len / P.step);
    for (let i = 0; i < nodes; i++) this.layNode(0);
  }

  private readonly gOut = { g: 0, w: -Infinity };
  /** Ground (+ water surface or −∞) at LOCAL x, z. */
  private ground(x: number, z: number): { g: number; w: number } {
    const o = this.gOut;
    try {
      o.g = this.ctx.world.groundHeightAt(x, z);
      if (!Number.isFinite(o.g)) o.g = 0;
    } catch {
      o.g = 0;
    }
    o.w = -Infinity;
    try {
      const w = this.ctx.terrain?.waterAt(x, z);
      if (w !== null && w !== undefined && Number.isFinite(w)) o.w = w;
    } catch {
      /* none */
    }
    return o;
  }

  /** Append one node: heading += κ·step, grade-limited height, trestle / pontoon / notch flags. */
  private layNode(kappa: number): void {
    const P = this.path;
    const ctx = this.ctx;
    const st = P.step;
    const j = P.last % P.cap;
    const h = P.h[j] + kappa * st;
    const x = P.x[j] + Math.sin(h) * st, z = P.z[j] + Math.cos(h) * st;
    const off = ctx.origin.offset;
    const gr = this.ground(x - off.x, z - off.z);
    const wet = gr.w > gr.g;
    const target = (wet ? Math.max(gr.g + RB.railAbove, gr.w + RB.waterClear) : gr.g + RB.railAbove);
    const prevY = P.y[j];
    const want = THREE.MathUtils.clamp((target - prevY) / 12, -RB.grade, RB.grade);
    this.grade += THREE.MathUtils.clamp(want - this.grade, -RB.gradeRate, RB.gradeRate);
    const y = prevY + this.grade * st;
    let fl = 0;
    if (this.pendingStart) {
      fl |= F_START;
      this.pendingStart = false;
    }
    const below = y - RB.railAbove - gr.g;
    if (wet && gr.w - gr.g > RB.pontoonDepth && y - gr.w < 6) fl |= F_PONTOON;
    else if (below > RB.trestleDrop) fl |= F_TRESTLE;
    const rise = gr.g - (y - RB.railAbove);
    if (rise > RB.notchRise) fl |= F_NOTCH;
    const dropped = P.push(x, y, z, h, kappa, gr.g, fl);
    if (dropped >= 0) this.mesh?.dropNode(dropped);
    this.mesh?.writeSegment(P.last - 1);
    this.laidNodes++;
    // notch runs → one terrain trench per run (bounded: the terrain keeps ≤ 96 modifiers for everyone)
    if (fl & F_NOTCH) {
      if (this.notchFrom < 0) {
        this.notchFrom = P.last;
        this.notchMax = 0;
      }
      if (rise > this.notchMax) this.notchMax = rise;
      if (P.last - this.notchFrom >= 50) this.flushNotch(P.last);
    } else if (this.notchFrom >= 0) this.flushNotch(P.last - 1);
  }

  private flushNotch(to: number): void {
    const from = this.notchFrom;
    this.notchFrom = -1;
    const P = this.path;
    const terr = this.ctx.terrain;
    if (!terr?.addModifier || to - from < 2 || !P.has(from) || !P.has(to) || this.notches >= 30) return;
    if (this.now - this.notchT < RB.notchGapS && to - from < 40) return;
    this.notchT = this.now;
    this.notches++;
    const a = from % P.cap, b = to % P.cap;
    const dx = P.x[b] - P.x[a], dz = P.z[b] - P.z[a];
    const L = Math.sqrt(dx * dx + dz * dz) || 1;
    try {
      terr.addModifier({ kind: 'trench', ax: P.x[a], az: P.z[a], dirX: dx / L, dirZ: dz / L, len: L, r: 4.4, depth: this.notchMax + 1.2, rim: 0.8, source: 'railbreaker' });
    } catch (err) {
      reportError('[railbreaker] notch', err);
    }
    // rock + dust at the gantry
    const off = this.ctx.origin.offset;
    _p.set(P.x[b] - off.x, P.y[b], P.z[b] - off.z);
    this.ctx.damage?.debris.burst(_p, { count: 8, size: 0.5, look: 'stone', speed: 6 });
    emitDustRing(this.ctx, _p, 4, 8, 6, 0.62, 2);
  }

  /** Bodies for a unit: kinematic cuboid on the rails (R03's recipe). */
  private makeBody(u: Unit): void {
    const ph = this.ctx.physics;
    const w = ph.world;
    try {
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, -500, 0));
      const top = u.kind === 'flat' || u.kind === 'container' ? 1.55 : u.h;
      const hh = (top - 0.2) / 2;
      const cd = RAPIER.ColliderDesc.cuboid(u.w / 2, hh, u.len / 2)
        .setTranslation(0, 0.2 + hh, 0)
        .setMass(u.mass)
        .setFriction(0.6)
        .setRestitution(0.05)
        .setCollisionGroups(groups(G.PARKED, G.ALL));
      const col = w.createCollider(cd, body);
      ph.tag(col, { kind: 'misc', material: 'metal', data: { breaker: u.i } });
      u.body = body;
    } catch (err) {
      reportError('[railbreaker] body', err);
    }
  }

  private register(u: Unit): void {
    const dmg = this.ctx.damage;
    if (!dmg || u.handle || !u.body) return;
    const tank = u.kind === 'tank';
    try {
      const cols: number[] = [];
      for (let k = 0; k < u.body.numColliders(); k++) cols.push(u.body.collider(k).handle);
      u.handle = dmg.register({
        kind: 'train', material: 'metal', center: _p.set(0, -500, 0), half: new THREE.Vector3(u.w / 2, u.h / 2, u.len / 2), yaw: 0,
        hp: u.kind === 'engine' ? LOCO.hp : WAGONS[u.car.kind].hp, colliders: cols, owner: u, height: u.h,
        explodes: tank ? { radius: 34, impulse: 26, delay: [0.4, 1.2], ignite: 14 } : undefined,
        onHit: (_h, hit) => {
          u.car.char = Math.min(0.85, u.car.char + (hit.amount / (u.kind === 'engine' ? LOCO.hp : 400)) * 0.7);
          if ((u.state === ON || u.state === ROLL) && (hit.input.kind === 'explosion' || hit.input.kind === 'beam') && hit.amount > 120) this.derail(u, 'blast');
        },
        onDestroyed: () => {
          u.dead = true;
          u.car.char = 1;
          if (u.kind === 'tank' && !u.blown) this.tankerBlown(u);
          if (u.state === ON || u.state === ROLL) this.derail(u, 'wreck');
        },
        onRestore: () => {
          u.dead = false;
          u.car.char = 0;
        },
      });
    } catch (err) {
      reportError('[railbreaker] D01 register', err);
    }
  }

  private freeUnit(u: Unit): void {
    const ph = this.ctx.physics;
    if (u.joint) this.dropJoint(u);
    if (u.handle) {
      try {
        u.handle.unregister();
      } catch {
        /* gone */
      }
      u.handle = null;
    }
    if (u.body) {
      try {
        ph.removeBody(u.body);
      } catch {
        /* gone with the world */
      }
      u.body = null;
    }
    for (const c of u.cars) if (c.batch && c.slot >= 0) c.batch.remove(c.slot);
    u.cars.length = 0;
  }

  private dropJoint(u: Unit): void {
    const j = u.joint;
    u.joint = null;
    if (!j) return;
    try {
      const w = this.ctx.physics.world;
      if (j.isValid() && w.getImpulseJoint(j.handle)) w.removeImpulseJoint(j, true);
    } catch {
      /* gone */
    }
  }

  /** The current consist goes: derailed wrecks stay (old list), on-track units vanish. */
  despawn(): void {
    for (const u of this.units) {
      if (u.state === DYN && u.body) this.old.push(u);
      else this.freeUnit(u);
    }
    this.units = [];
    this.alive = false;
    this.trimOld();
  }

  private trimOld(): void {
    const cap = RB.maxWrecks[this.phone ? 1 : 0] ?? 30;
    let dyn = 0;
    for (const u of this.units) if (u.state === DYN) dyn++;
    while (this.old.length && this.old.length + dyn > cap) this.freeUnit(this.old.shift()!);
  }

  private clearOld(): void {
    for (const u of this.old) this.freeUnit(u);
    this.old.length = 0;
  }

  private get phone(): boolean {
    return this.ctx.quality.isMobile || this.ctx.quality.level === 'low';
  }

  /** The whole line goes (meshes, ghost line); the path restarts. */
  private liftAll(): void {
    this.mesh?.clear();
    this.path.reset(this.path.n + 1);
    this.notchFrom = -1;
    this.laidNodes = 0;
    this.kmMark = 0;
    this.ctx.features.rails?.removeExternalLine?.('railbreaker');
  }

  // ─────────────────────────────── per fixed step ───────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.alive || !this.units.length) return;
    this.now += dt;
    const L = this.units[0];
    this.readInput(dt);
    const P = this.path;
    // the loco: throttle / overdrive / brakes / drag
    if (L.state === ON) {
      const top = (this.over ? RB.overKmh : RB.topKmh) / 3.6;
      let a = 0;
      if (this.gasIn > 0) a += this.gasIn * (this.over ? RB.overAccel : RB.accel) * Math.max(0, Math.min(1, (top - L.v) / 5));
      if (L.v > top) a -= 1.2;
      a -= this.brakeIn * RB.brake;
      a -= RB.coastDrag + 0.00012 * L.v * L.v;
      L.v = Math.max(0, L.v + a * dt);
      L.sPrev = L.s;
      L.s += L.v * dt;
      // laying: the path always reaches layAhead past the nose (unless CUT)
      if (!this.cutting) {
        const rMin = this.rMin(L.v);
        const kappa = (-this.steerFrac / rMin);
        for (let g = 0; g < 8 && P.s1 < L.s + RB.layAhead; g++) {
          this.layNode(kappa);
          if (++this.thunkN >= 12) {
            this.thunkN = 0;
            if (this.controlled && L.v > 2) this.sound.crunch(0.07);
          }
        }
        const km = Math.floor(((P.n - P.first) * P.step) / 1000);
        if (km > this.kmMark) {
          this.kmMark = km;
          this.ctx.events.emit('railbreaker.lay', { km });
        }
      }
    }
    // every unit: coupled chain, rolling tails, derail checks
    const units = this.units;
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u.state === DYN) continue;
      if (i > 0) u.sPrev = u.s;
      const prev = i > 0 ? units[i - 1] : null;
      if (u.state === ON && prev) {
        if (prev.state !== ON) {
          u.state = ROLL;
        } else {
          u.s = prev.s - prev.len - COUPLER;
          u.v = prev.v;
        }
      }
      if (u.state === ROLL) {
        u.v = Math.max(0, u.v - RB.tailBrake * dt);
        u.s += u.v * dt;
        if (u.s >= u.jam) {
          if (u.v > 1.2) {
            this.derail(u, 'pile');
            if ((u.state as number) === DYN) continue;
          } else {
            u.s = u.jam;
            u.v = 0;
          }
        }
        if (prev && prev.state !== DYN) {
          const maxS = prev.s - prev.len - COUPLER;
          if (u.s > maxS) {
            u.s = maxS;
            u.v = Math.min(u.v, prev.v);
          }
        }
      }
      this.checkUnit(u, dt);
    }
    // kinematic bodies follow the rails
    const off = this.ctx.origin.offset;
    for (const u of units) {
      if (u.state === DYN || !u.body) continue;
      this.poseUnit(u, u.s, off.x, off.z);
      u.body.setNextKinematicTranslation(u.car.pos);
      u.body.setNextKinematicRotation(u.car.quat);
    }
    // a loop drawn back across your own line: the nose T-bones your own wagons
    if (L.state === ON && L.v > 0.5 && units.length > 4) this.selfHit(L);
    // the gantry vs what stands on the line ahead
    if (L.state === ON && L.v > 1) {
      if (++this.scanN % 3 === 0) this.scanGantry(L);
      this.hitT -= dt;
      if (this.hitT <= 0) {
        this.hitT = RB.hitEvery;
        this.hitAhead(L);
      }
      this.treeT -= dt;
      if (this.treeT <= 0) {
        this.treeT = 0.2;
        this.mowTrees(L);
      }
    }
  }

  private stepN = 0;
  /** The surprise: steer a full circle and the loco rams its own train broadside (a horn blast first). */
  private selfHit(L: Unit): void {
    const units = this.units;
    _p.set(0, 1.5, L.len / 2 + 0.6).applyQuaternion(L.car.quat).add(L.car.pos);
    for (let i = 3; i < units.length; i++) {
      const u = units[i];
      if (u.state === DYN) continue;
      const c = u.car.pos;
      const dx = _p.x - c.x, dz = _p.z - c.z, dy = _p.y - c.y - 1.5;
      if (dy * dy > 16 || dx * dx + dz * dz > (u.len / 2 + 4) ** 2) continue;
      _z.set(0, 0, 1).applyQuaternion(u.car.quat);
      const along = dx * _z.x + dz * _z.z;
      const side = dx * _z.z - dz * _z.x;
      if (Math.abs(along) > u.len / 2 + 0.6 || Math.abs(side) > u.w / 2 + 1.2) continue;
      const v = L.v;
      if (v < 3) {
        L.v = 0;
        L.s = L.sPrev;
        return;
      }
      this.derail(u, 'tbone');
      if (u.body && u.state === DYN) {
        _v.set(0, 0, 1).applyQuaternion(L.car.quat).multiplyScalar(v * 0.7 * u.mass);
        u.body.applyImpulse({ x: _v.x, y: u.mass * (2 + v * 0.1), z: _v.z }, true);
        u.body.applyTorqueImpulse({ x: 0, y: (this.rng.next() - 0.5) * u.mass * 6, z: u.mass * 4 }, true);
      }
      this.derail(L, 'tbone');
      const ctx = this.ctx;
      ctx.events.emit('bigMoment', { position: c.clone(), score: 3, kind: 'collision', radius: 40, subject: null });
      ctx.events.emit('toast', { text: `🐍 OUROBOROS · you rammed your own train at ${Math.round(v * 3.6)} km/h`, ms: 3000 });
      if (this.camNear(c, 600)) {
        ctx.game.holdTimeScale('railbreaker', 0.3);
        this.slowT = 1.8;
        this.sound.crunch(1.3);
      }
      this.cam.shake(1.1);
      return;
    }
  }

  postStep(dt: number): void {
    this.stepN++;
    this.loose?.postStep(dt);
    const list = this.units;
    for (let i = 0; i < list.length; i++) this.wreckStep(list[i], dt);
    for (let i = 0; i < this.old.length; i++) this.wreckStep(this.old[i], dt);
  }

  private rMin(v: number): number {
    const t = THREE.MathUtils.clamp((v * 3.6 - 30) / (RB.overKmh - 30), 0, 1);
    return RB.rMinSlow + (RB.rMinFast - RB.rMinSlow) * t;
  }

  private readInput(dt: number): void {
    const ctx = this.ctx;
    const inp = ctx.input;
    const mine = this.controlled && ctx.game.mode === 'breaker';
    let steer = 0, gas = 0, brake = 0, cut = false, over = false;
    if (mine) {
      const st = inp.state;
      steer = st.moveX || 0;
      const y = st.moveY || 0;
      gas = Math.max(0, y) + (inp.held('railbreaker.gas') ? 1 : 0);
      brake = Math.max(0, -y) + (inp.held('railbreaker.brake') ? 1 : 0) + (st.down || 0);
      cut = st.up > 0.5 || inp.held('railbreaker.cut') || this.touchCut;
      over = !!st.boost || this.touchOver;
      if (inp.pressed('railbreaker.wagons')) this.addWagons(6);
      this.hornOn = inp.held('railbreaker.horn');
    } else if (!this.controlled) {
      if (this.autopilot) gas = 0.6; // driverless (spawned): it rolls on, laying straight
      this.hornOn = false;
    }
    if (this.agentSteer !== null) {
      steer = this.agentSteer;
      if (this.agentSteerT > 0 && (this.agentSteerT -= dt) <= 0) {
        this.agentSteer = null;
        this.agentSteerT = 0;
      }
    }
    if (this.agentGas !== null) {
      gas = Math.max(0, this.agentGas);
      brake = Math.max(brake, -this.agentGas);
    }
    if (this.agentCut !== null) cut = cut || this.agentCut;
    if (this.agentOver !== null) over = over || this.agentOver;
    this.steerIn = THREE.MathUtils.clamp(steer, -1, 1);
    this.gasIn = THREE.MathUtils.clamp(gas, 0, 1);
    this.brakeIn = THREE.MathUtils.clamp(brake, 0, 1);
    this.over = over;
    const rate = RB.steerRate * dt;
    this.steerFrac += THREE.MathUtils.clamp(this.steerIn - this.steerFrac, -rate, rate);
    if (cut !== this.cutting) this.cut(cut);
  }

  /** Lateral g / gaps / the end of the line under a unit's bogies. */
  private checkUnit(u: Unit, dt: number): void {
    const P = this.path;
    const sf = u.s - u.bogie;
    if (P.brokenAt(sf) || P.brokenAt(u.s - u.len + u.bogie)) {
      const end = sf >= P.s1 || u.s - u.len + u.bogie >= P.s1;
      // over the end at speed, or any speed into a blast gap (it drops in): off the rails
      if (u.v > (end ? 2.5 : 0.3)) {
        this.derail(u, end ? 'end' : 'gap');
        return;
      }
      // too slow to go over: it stops at the edge (the whole coupled train with it)
      u.s = u.sPrev;
      u.v = 0;
      if (u.state === ON) {
        const L = this.units[0];
        if (L.state === ON) L.v = 0;
      }
      return;
    }
    const v2 = u.v * u.v;
    const aLat = v2 * u.kAbs;
    if (aLat > u.thr * GRAV) {
      u.latT += dt;
      if (u.latT > RB.derailHold) this.derail(u, 'curve');
    } else u.latT = Math.max(0, u.latT - dt * 0.5);
    // sway spring toward the lateral acceleration (visual roll)
    const want = THREE.MathUtils.clamp(-u.kSigned * v2 * 0.006, -0.12, 0.12);
    u.swayV += ((want - u.sway) * 40 - u.swayV * 6) * dt;
    u.sway += u.swayV * dt;
  }


  /**
   * Pose of unit u with front at s (ABSOLUTE in, LOCAL out): bogie samples → position, heading, grade, sway roll.
   * Also caches the curvature under it.
   */
  private poseUnit(u: Unit, s: number, ox: number, oz: number): void {
    const cs = s - u.len / 2;
    const hb = u.len / 2 - u.bogie;
    const A = this.sampleExt(cs + hb, _a);
    const B = this.sampleExt(cs - hb, _b);
    _z.set(A.x - B.x, A.y - B.y, A.z - B.z);
    const l = _z.length();
    if (l < 1e-6) _z.set(A.tx, 0, A.tz);
    else _z.multiplyScalar(1 / l);
    _x.copy(UP).cross(_z).normalize();
    _y.copy(_z).cross(_x);
    if (u.sway !== 0) {
      _q.setFromAxisAngle(_z, u.sway);
      _x.applyQuaternion(_q);
      _y.applyQuaternion(_q);
    }
    _m.makeBasis(_x, _y, _z);
    const c = u.car;
    c.quat.setFromRotationMatrix(_m);
    c.pos.set((A.x + B.x) / 2 - ox, (A.y + B.y) / 2, (A.z + B.z) / 2 - oz);
    c.bogA.set(A.x - ox, A.y, A.z - oz);
    c.bogB.set(B.x - ox, B.y, B.z - oz);
    c.qA.copy(c.quat);
    c.qB.copy(c.quat);
    const ka = Math.abs(A.k), kb = Math.abs(B.k);
    u.kAbs = ka > kb ? ka : kb;
    u.kSigned = (A.k + B.k) * 0.5;
  }

  /** Path sample, extrapolated straight back before the first node (wagons added at the tail). */
  private sampleExt(s: number, out: typeof _a): typeof _a {
    const P = this.path;
    if (s >= P.s0 || P.count < 2) return P.sample(s, out);
    P.sample(P.s0, out);
    const d = P.s0 - s;
    out.x -= out.tx * d;
    out.z -= out.tz * d;
    out.y -= out.gy * d;
    out.k = 0;
    return out;
  }

  // ─────────────────────────────── derailment ───────────────────────────────
  private dynCount(): number {
    let n = this.old.length;
    for (const u of this.units) if (u.state === DYN) n++;
    return n;
  }

  /** Unit u leaves the rails (cause: curve · gap · end · pile · blast · wreck · stop · explode). */
  derail(u: Unit, cause: string): void {
    if (u.state === DYN) return;
    const units = this.units;
    const i = units.indexOf(u);
    if (i < 0) return;
    const v = u.v;
    // the units behind keep their momentum and leave the rails at this same spot, one after another
    const jamS = u.s;
    for (let j = i + 1; j < units.length; j++) {
      const w = units[j];
      if (w.state === ON) {
        w.state = ROLL;
        w.v = v;
        w.jam = jamS;
      } else if (w.state === ROLL && jamS < w.jam) w.jam = jamS;
    }
    // over the wreck budget: this one just stops on the rails (the rest stack up behind it)
    const cap = RB.maxWrecks[this.phone ? 1 : 0] ?? 30;
    if (this.dynCount() >= cap) {
      while (this.old.length && this.dynCount() >= cap) this.freeUnit(this.old.shift()!);
      if (this.dynCount() >= cap) {
        u.state = ROLL;
        u.v = 0;
        u.jam = Infinity;
        return;
      }
    }
    const prev = i > 0 ? units[i - 1] : null;
    if (prev && prev.state === ON) {
      // the yank: the front part keeps going, a little slower
      const L = units[0];
      if (L.state === ON) L.v *= 0.9;
    }
    u.state = DYN;
    this.makeDynamic(u, prev, cause);
    this.stats.derailed++;
    // moments: ≥ 5 wagons within 3 s = a big moment + slow-mo
    if (this.now - this.burstT > 3) this.burst = 0;
    this.burstT = this.now;
    this.burst++;
    const ctx = this.ctx;
    const pos = u.car.pos;
    if (this.burst === 1) {
      ctx.events.emit('railbreaker.derail', { position: _p.copy(pos), speed: v, cars: 1, cause });
      if (this.camNear(pos, 500)) this.sound.crunch(1.1);
      emitDustRing(ctx, pos, 5, 14, 8, 0.7, 2.2);
      if (u.i === 0 && this.controlled) ctx.events.emit('toast', { text: `💥 OFF THE RAILS at ${Math.round(v * 3.6)} km/h (${cause}) · R = back to the start`, ms: 3000 });
    } else if (this.burst === 5) {
      ctx.events.emit('railbreaker.derail', { position: _p.copy(pos), speed: v, cars: 5, cause });
      ctx.events.emit('bigMoment', { position: pos.clone(), score: 2 + Math.min(1.5, v / 30), kind: 'derail', radius: 60, subject: null });
      if (this.camNear(pos, 700) && v > 8) {
        ctx.game.holdTimeScale('railbreaker', 0.3);
        this.slowT = 1.5;
      }
      this.cam.shake(0.8);
    } else if (this.burst % 3 === 0 && this.camNear(pos, 400)) this.sound.crunch(0.6);
    // off the end of a CUT line: the camera pins on the lip
    if (cause === 'end' && u.i === 0) {
      const P = this.path;
      const j = P.last % P.cap;
      const off = ctx.origin.offset;
      _p.set(P.x[j] - off.x, P.y[j], P.z[j] - off.z);
      this.offEndT = 0.001;
      this.pinPending = { x: _p.x, y: _p.y, z: _p.z, dx: Math.sin(P.h[j]), dz: Math.cos(P.h[j]) };
    }
  }

  private pinPending: { x: number; y: number; z: number; dx: number; dz: number } | null = null;

  private camNear(p: THREE.Vector3, r: number): boolean {
    return this.ctx.engine.camera.position.distanceToSquared(p) < r * r;
  }

  private makeDynamic(u: Unit, prev: Unit | null, cause: string): void {
    const b = u.body;
    const ctx = this.ctx;
    if (!b) return;
    const off = ctx.origin.offset;
    this.poseUnit(u, u.s, off.x, off.z);
    const v = u.v;
    try {
      b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      b.setTranslation(u.car.pos, true);
      b.setRotation(u.car.quat, true);
      b.setLinearDamping(0.04);
      b.setAngularDamping(0.25);
      b.enableCcd(v > 20);
      _z.set(0, 0, 1).applyQuaternion(u.car.quat);
      _x.set(1, 0, 0).applyQuaternion(u.car.quat); // left
      // outward of the curve (+k turns left → outward = right = −x); piles zig-zag
      const k = u.kSigned;
      const out = k > 0.0005 ? -1 : k < -0.0005 ? 1 : u.i % 2 ? 1 : -1;
      let lat = 0, up = 0.4;
      if (cause === 'curve') lat = 1.5 + v * 0.09;
      else if (cause === 'pile') lat = (0.8 + this.rng.next() * 1.6) * (u.i % 2 ? 1 : -1) * (Math.abs(k) > 0.0005 ? 1.4 : 1) + out * 0.8;
      else if (cause === 'gap' || cause === 'blast') {
        lat = (this.rng.next() - 0.5) * 4;
        up = 2 + this.rng.next() * 3;
      } else if (cause === 'end') up = 0.2;
      _v.copy(_z).multiplyScalar(v).addScaledVector(_x, cause === 'pile' ? lat : out * lat);
      _v.y += up;
      b.setLinvel(_v, true);
      const tw = cause === 'end' ? 0.05 : 0.35;
      b.setAngvel({ x: (this.rng.next() - 0.5) * tw, y: out * (this.rng.next() * 0.4) * (cause === 'curve' ? 1 : 0.5), z: out * (0.2 + this.rng.next() * 0.5) * (cause === 'curve' ? 1 : 0.3) }, true);
      u.interp = new BodyInterpolator();
      u.interp.reset(b);
      u.still = 0;
      if (u.handle) u.handle.spec.pushBody = b;
      // the coupler to the unit ahead (on the rails: a short yank, then it snaps)
      if (prev && prev.body) {
        const life = prev.state === DYN ? RB.couplerLife : RB.yankLife;
        const data = RAPIER.JointData.spherical({ x: 0, y: 0.95, z: -(prev.len / 2 + COUPLER / 2) }, { x: 0, y: 0.95, z: u.len / 2 + COUPLER / 2 });
        const j = ctx.physics.world.createImpulseJoint(data, prev.body, b, true);
        j.setContactsEnabled(true);
        u.joint = j;
        u.jointLife = life[0] + this.rng.next() * (life[1] - life[0]);
      }
    } catch (err) {
      reportError('[railbreaker] derail', err);
    }
    // cargo
    if (u.kind === 'tank' && v > 7) u.cook = this.now + 0.4 + this.rng.next() * 0.8;
    if (u.kind === 'hopper' && v > 5) u.spill = this.now + 0.7 + this.rng.next() * 0.6;
    if (u.cars.length) this.throwCars(u);
    if (u.car.containers > 0 && v > 6) this.freeContainers(u);
  }

  /** Car flat: its two fleet cars become live physics cars with the wagon's velocity + a somersault. */
  private throwCars(u: Unit): void {
    const fleet = this.ctx.fleet;
    const b = u.body;
    for (const c of u.cars) {
      if (c.batch && c.slot >= 0) c.batch.remove(c.slot);
      c.slot = -1;
      if (!fleet || !b) continue;
      _p.set(0, 1.6, c.z).applyQuaternion(u.car.quat).add(u.car.pos);
      const lv = b.linvel();
      _v.set(lv.x, lv.y + 2 + this.rng.next() * 4, lv.z);
      _x.set(1, 0, 0).applyQuaternion(u.car.quat).multiplyScalar((this.rng.next() - 0.5) * 8);
      _v.add(_x);
      _z.set(0, 0, 1).applyQuaternion(u.car.quat);
      const yaw = Math.atan2(_z.x, _z.z);
      try {
        const h = fleet.spawn(c.def, { position: { x: _p.x, y: _p.y, z: _p.z }, yaw }, { color: `#${c.color.getHexString()}`, ai: 'none', velocity: _v.clone() });
        const car = h as FleetVehicle | null;
        if (!car || !car.body) continue;
        if (car.frozen) {
          car.awaitGround = false;
          car.unfreeze();
        }
        _q.setFromAxisAngle(UP, yaw);
        car.teleport(_p, _q, _v);
        car.body.setAngvel({ x: (this.rng.next() - 0.5) * 6, y: (this.rng.next() - 0.5) * 3, z: (this.rng.next() - 0.5) * 8 }, true);
        car.body.enableCcd(_v.lengthSq() > 100);
      } catch (err) {
        reportError('[railbreaker] car spill', err);
      }
    }
    u.cars.length = 0;
  }

  private freeContainers(u: Unit): void {
    const b = u.body;
    if (!b || !this.loose) return;
    const C = WAGONS.container;
    const lv = b.linvel();
    for (let k = 0; k < u.car.containers; k++) {
      _p.set(0, 1.52 + C.h / 2, k === 0 ? 3.12 : -3.12).applyQuaternion(u.car.quat).add(u.car.pos);
      _x.set(this.rng.next() < 0.5 ? -1 : 1, 0, 0).applyQuaternion(u.car.quat);
      const kick = 3 + this.rng.next() * 5;
      _v.set(lv.x + _x.x * kick, lv.y + 2.5 + this.rng.next() * 3.5, lv.z + _x.z * kick);
      _w.set((this.rng.next() - 0.5) * 5, (this.rng.next() - 0.5) * 5, (this.rng.next() - 0.5) * 7);
      this.loose.spawn(_p, u.car.quat, _v, _w, u.car.cColors[k], u.car.char * 0.8);
      if (this.rng.next() < 0.4) this.ctx.damage?.debris.burst(_p, { count: 10, size: 0.55, look: 'wood', velocity: _v, speed: 5 });
    }
    u.car.containers = 0;
  }

  private tankerBlown(u: Unit): void {
    u.blown = true;
    this.stats.tankersBlown++;
    const ctx = this.ctx;
    _p.set(0, u.h * 0.6, 0).applyQuaternion(u.car.quat).add(u.car.pos);
    ctx.events.emit('railbreaker.tanker', { position: _p.clone(), index: u.i });
    if (this.firstTanker) {
      this.firstTanker = false;
      ctx.features.shockwave?.spawn({ position: _p.clone(), tier: 'huge', strength: 0.75, source: 'railbreaker', damage: false });
      ctx.events.emit('bigMoment', { position: _p.clone(), score: 3, kind: 'explosion', radius: 45, subject: null });
    }
    // the fire river (V03) from the burst tank, downhill
    const river = (ctx.trucks as unknown as { river?: { start(at: THREE.Vector3, dir: THREE.Vector3): number } } | undefined)?.river;
    try {
      _z.set(0, 0, 1).applyQuaternion(u.car.quat);
      river?.start(_p, _z);
    } catch {
      /* trucks not running */
    }
    // the chain: derailed tankers within 14 m go 0.4–1.2 s later
    for (const w of this.units) {
      if (w === u || w.kind !== 'tank' || w.blown || w.cook >= 0 || w.state !== DYN) continue;
      if (w.car.pos.distanceToSquared(u.car.pos) < 14 * 14) w.cook = this.now + 0.4 + this.rng.next() * 0.8;
    }
    if (this.camNear(_p, 600)) this.cam.shake(0.7);
  }

  /** Dynamic wreck per step: interpolation, couplers, cook-offs, spills, falls through the world. */
  private wreckStep(u: Unit, dt: number): void {
    if (u.state !== DYN || !u.body) return;
    const b = u.body;
    u.interp?.capture(b);
    if (u.joint) {
      u.jointLife -= dt;
      let snap = u.jointLife <= 0;
      if (!snap) {
        const j = u.joint;
        try {
          const r2 = b.rotation(_tq);
          _q2.set(r2.x, r2.y, r2.z, r2.w);
          const r1 = j.body1().rotation(_tq);
          _q.set(r1.x, r1.y, r1.z, r1.w);
          _v.set(0, 0, 1).applyQuaternion(_q);
          _w.set(0, 0, 1).applyQuaternion(_q2);
          if (_v.dot(_w) < Math.cos((RB.couplerDeg * Math.PI) / 180)) snap = true;
        } catch {
          snap = true;
        }
      }
      if (snap) this.dropJoint(u);
    }
    if (u.cook >= 0 && this.now >= u.cook) {
      u.cook = -1;
      if (u.handle && !u.handle.dead) u.handle.kill();
      else if (!u.blown) {
        this.tankerBlown(u);
        _p.set(0, u.h / 2, 0).applyQuaternion(u.car.quat).add(u.car.pos);
        this.ctx.damage?.apply({ position: _p, radius: 30, impulse: 24, kind: 'explosion', source: 'railbreaker.tanker', legacyEvent: true });
      }
    }
    if (u.spill >= 0 && this.now >= u.spill) {
      u.spill = -1;
      const dmg = this.ctx.damage;
      if (dmg) {
        _p.copy(u.car.pos);
        try {
          _p.y = this.ctx.world.groundHeightAt(_p.x, _p.z);
        } catch {
          /* keep */
        }
        _z.set(0, 0, 1).applyQuaternion(u.car.quat);
        dmg.rubble.addPile({ center: _p, halfX: 3.2, halfZ: 6.5, height: 2.4, yaw: Math.atan2(_z.x, _z.z), look: 'stone', color: 0x77736c, smoke: 0.4 });
        dmg.debris.burst(_p.setY(_p.y + 2), { count: 14, size: 0.45, look: 'stone', color: 0x6d6a66, speed: 6 });
        emitDustRing(this.ctx, _p, 4, 10, 5, 0.6, 2.4);
      }
    }
    const lv = b.linvel(_lv);
    const sp = lv.x * lv.x + lv.y * lv.y + lv.z * lv.z;
    u.still = sp < 0.3 ? u.still + dt : 0;
    // never through the world (a few times a second, awake bodies only)
    if (b.isSleeping() || (this.stepN + u.i) % 8 !== 0) return;
    const p = b.translation(_tv);
    let g = -1e9;
    try {
      g = this.ctx.world.groundHeightAt(p.x, p.z);
    } catch {
      /* none */
    }
    if (Number.isFinite(g) && p.y < g - 8) {
      b.setTranslation({ x: p.x, y: g + 1, z: p.z }, true);
      b.setLinvel({ x: lv.x * 0.3, y: 0, z: lv.z * 0.3 }, true);
    }
  }

  // ─────────────────────────────── the gantry vs the world ───────────────────────────────
  private layPoint(L: Unit, out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, 2.2, L.len / 2 + RB.layAhead).applyQuaternion(L.car.quat).add(L.car.pos);
  }

  private readonly onScanHit = (col: RAPIER.Collider): boolean => {
    if (this.hitN >= 12) return false;
    const tag = this.ctx.physics.tagOf(col.handle);
    const d = tag?.data as { breaker?: number } | undefined;
    if (d && typeof d.breaker === 'number') return true;
    const k = tag?.kind;
    if (k === 'ground' || k === 'road' || k === 'building' || k === 'water' || k === 'staticProp') return true;
    const body = col.parent();
    if (!body || body.isFixed() || body.isKinematic()) return true;
    for (let i = 0; i < this.hitN; i++) if (this.hitBody[i] === body.handle) return true;
    const n = this.hitN++;
    this.hitBody[n] = body.handle;
    this.hitMass[n] = body.mass();
    return true;
  };

  /** Dynamic things in the gantry's box: shoved aside at the loco's speed (+ a D01 impact). */
  private scanGantry(L: Unit): void {
    const ctx = this.ctx;
    this.layPoint(L, _p);
    _shapePos.x = _p.x;
    _shapePos.y = _p.y;
    _shapePos.z = _p.z;
    const cube = (_cube ??= new RAPIER.Cuboid(3, 2.5, 6));
    _shapeRot.x = L.car.quat.x;
    _shapeRot.y = L.car.quat.y;
    _shapeRot.z = L.car.quat.z;
    _shapeRot.w = L.car.quat.w;
    this.hitN = 0;
    try {
      ctx.physics.world.intersectionsWithShape(_shapePos, _shapeRot, cube, this.onScanHit, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, SCAN_GROUPS);
    } catch {
      return;
    }
    const w = ctx.physics.world;
    const v = L.v;
    _z.set(0, 0, 1).applyQuaternion(L.car.quat);
    _x.set(1, 0, 0).applyQuaternion(L.car.quat);
    for (let i = 0; i < this.hitN; i++) {
      const body = w.getRigidBody(this.hitBody[i]);
      if (!body || body.numColliders() < 1) continue;
      const m = this.hitMass[i];
      const bp = body.translation();
      const side = (bp.x - _p.x) * _x.x + (bp.z - _p.z) * _x.z >= 0 ? 1 : -1;
      const lv = body.linvel();
      _v.copy(_z).multiplyScalar(v * 0.9).addScaledVector(_x, side * (3 + v * 0.35));
      _v.y = 2.5 + v * 0.22;
      body.applyImpulse({ x: (_v.x - lv.x * 0.5) * m, y: _v.y * m, z: (_v.z - lv.z * 0.5) * m }, true);
      body.applyTorqueImpulse({ x: (Math.random() - 0.5) * m * 2.5, y: (Math.random() - 0.5) * m * 2, z: side * m * 3 }, true);
      const dmg = ctx.damage;
      if (dmg && v > 8) {
        const h = dmg.byCollider(body.collider(0).handle);
        if (h && !(h.spec.owner && this.units.includes(h.spec.owner as Unit))) {
          _w.set(bp.x, bp.y, bp.z);
          dmg.apply({ position: _w, radius: 2.5, impulse: v * Math.sqrt(m / 1000), kind: 'impact', source: 'railbreaker', target: h, velocity: _v, push: false });
        }
      }
    }
  }

  /** D01 destructibles at the lay point: buildings, structures, props, trees, cars take the gantry's impact. */
  private hitAhead(L: Unit): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    this.layPoint(L, _p);
    const out = this.hitList;
    let n = 0;
    try {
      n = dmg.query(_p, 7, out, HIT_KINDS);
    } catch {
      return;
    }
    const v = L.v;
    _z.set(0, 0, 1).applyQuaternion(L.car.quat).multiplyScalar(v);
    let stop = false;
    for (let i = 0; i < n; i++) {
      const h = out[i];
      if (!h || h.dead) continue;
      const own = h.spec.owner;
      if (own && this.units.includes(own as Unit)) continue;
      if (h.spec.kind === 'building' && (h.spec.height ?? 0) > RB.stopTowerH && v * 3.6 < RB.stopKmh) stop = true;
      dmg.apply({ position: _p, radius: 4, impulse: v * RB.hitPushK, damage: v * v * RB.hitDamageK, kind: 'impact', source: 'railbreaker', target: h, velocity: _z, sourceRef: L });
    }
    out.length = 0;
    if (n > 0 && v > 6) {
      this.cam.shake(Math.min(0.5, v / 120));
      this.ctx.fx.sparks(_p, UP, Math.min(1, v / 40));
    }
    if (stop && v > 4) {
      // a tower base: the loco stops dead, the wagons behind pile into it
      const was = v;
      for (let i = 1; i < this.units.length; i++) {
        const w = this.units[i];
        if (w.state !== ON) continue;
        w.state = ROLL;
        w.v = was;
        w.jam = L.s - L.len - COUPLER;
      }
      L.v = 0;
      this.cam.shake(1);
      this.sound.crunch(1.2);
      this.ctx.events.emit('toast', { text: '🧱 STOPPED DEAD by the tower · the wagons keep coming', ms: 2400 });
    }
  }

  private mowTrees(L: Unit): void {
    const tr = this.ctx.terrain;
    if (!tr?.hitTrees) return;
    _p.set(0, 3, L.len / 2 + RB.layAhead / 2).applyQuaternion(L.car.quat).add(L.car.pos);
    _half.set(3.4, 3, RB.layAhead / 2 + 2);
    _v.set(0, 0, 1).applyQuaternion(L.car.quat).multiplyScalar(L.v);
    try {
      tr.hitTrees(_p, L.car.quat, _half, _v);
    } catch {
      /* terrain busy */
    }
  }

  /** An explosion on / next to the laid line: 6–20 nodes torn out (sleepers fly, two rails curl up). */
  private blastLine(pos: THREE.Vector3, radius: number): void {
    const P = this.path;
    if (!this.mesh || P.count < 4 || radius < 3) return;
    const off = this.ctx.origin.offset;
    const ax = pos.x + off.x, az = pos.z + off.z;
    // coarse: every 8th node, then refine
    let best = -1, bd = Infinity;
    for (let i = P.first; i < P.n; i += 8) {
      const j = i % P.cap;
      const dx = P.x[j] - ax, dz = P.z[j] - az;
      const d = dx * dx + dz * dz;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (best < 0 || bd > (radius + 30) ** 2) return;
    for (let i = Math.max(P.first, best - 8); i < Math.min(P.n, best + 9); i++) {
      const j = i % P.cap;
      const dx = P.x[j] - ax, dz = P.z[j] - az;
      const d = dx * dx + dz * dz;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    const reach = Math.min(radius, 12) * 0.5 + 3;
    if (Math.sqrt(bd) > reach || Math.abs(P.y[best % P.cap] - pos.y) > radius + 6) return;
    const half = Math.max(3, Math.min(10, Math.round(radius * 0.35)));
    const i0 = Math.max(P.first, best - half), i1 = Math.min(P.n - 1, best + half);
    for (let i = i0; i <= i1; i++) P.flags[i % P.cap] |= F_BROKEN;
    for (let i = Math.max(P.first, i0 - 1); i <= i1; i++) this.mesh.writeSegment(i);
    P.version++;
    // sleepers fly, the rail ends curl up
    const dmg = this.ctx.damage;
    const j = best % P.cap;
    _p.set(P.x[j] - off.x, P.y[j] + 0.4, P.z[j] - off.z);
    if (dmg) {
      dmg.debris.burst(_p, { count: 12, size: 0.6, look: 'wood', speed: 10 });
      const h = P.h[j];
      for (const e of [-1, 1]) {
        _w.set(_p.x + Math.cos(h) * 0.75 * e, _p.y + 0.5, _p.z - Math.sin(h) * 0.75 * e);
        _q.setFromAxisAngle(UP, h);
        _v.set((Math.random() - 0.5) * 6, 9 + Math.random() * 6, (Math.random() - 0.5) * 6);
        dmg.debris.spawn({ position: _w, quaternion: _q, half: _half.set(0.08, 0.1, 4 + Math.random() * 2), shape: 'box', look: 'metal', color: 0x6a6460, velocity: _v.clone(), angular: _x.set(Math.random() * 6 - 3, Math.random() * 4 - 2, Math.random() * 6 - 3).clone(), mass: 400, life: 40 });
      }
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    const r = this.renderer;
    if (!r || !this.mesh) return;
    const off = ctx.origin.offset;
    const realDt = ctx.engine.realDt;
    if (this.slowT > 0 && (this.slowT -= realDt) <= 0) ctx.game.holdTimeScale('railbreaker', null);
    this.mesh.update();
    const low = this.phone;
    r.lodDist = low ? 300 : 700;
    r.bogieDist = low ? 150 : 320;
    r.begin();
    const units = this.units;
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u.state === DYN) this.poseDyn(u, alpha);
      else this.poseUnit(u, u.sPrev + (u.s - u.sPrev) * alpha, off.x, off.z);
      if (i > 0) r.car(u.car);
      this.syncHandle(u);
      if (u.cars.length) this.drawCars(u);
    }
    for (const u of this.old) {
      this.poseDyn(u, alpha);
      r.car(u.car);
    }
    this.loose?.render(r, alpha);
    r.end();
    // the loco + its swinging arms
    const lm = this.locoMesh, am = this.armsMesh;
    const L = units[0];
    if (lm && am) {
      lm.visible = am.visible = !!L;
      if (L) {
        _m.compose(L.car.pos, L.car.quat, _s1);
        lm.setMatrixAt(0, _m);
        lm.count = 1;
        lm.instanceMatrix.needsUpdate = true;
        writeChar(lm, L.car.char);
        const laying = L.state === ON && !this.cutting;
        const swing = laying ? Math.sin(this.now * Math.min(14, 2 + L.v * 0.35)) * 0.16 - 0.05 : -0.55;
        _q.setFromAxisAngle(_x.set(1, 0, 0), swing);
        _m2.compose(_p.set(0, BOOM_Y, ARM_Z), _q, _s1);
        _m.multiply(_m2);
        am.setMatrixAt(0, _m);
        am.count = 1;
        am.instanceMatrix.needsUpdate = true;
        writeChar(am, L.car.char);
      }
    }
    if (!L) return;
    // dust at the gantry, sparks in overdrive
    if (L.state === ON && L.v > 4) {
      this.dustT -= dt;
      if (this.dustT <= 0) {
        this.dustT = this.cutting ? 0.4 : 0.12;
        this.layPoint(L, _p);
        _p.y -= 1.8;
        _v.set(0, 0, 1).applyQuaternion(L.car.quat).multiplyScalar(-1);
        emitPuff(ctx, _p, _v, 2 + L.v * 0.05, 0.7, 1.4 + L.v * 0.02, 1.6);
      }
      if (this.over) {
        this.sparkT -= dt;
        if (this.sparkT <= 0) {
          this.sparkT = 0.05;
          _p.copy(L.car.bogA);
          _p.x += (Math.random() - 0.5) * 2.4;
          ctx.fx.sparks(_p, UP, Math.min(1, L.v / 60));
          this.layPoint(L, _w);
          _w.y -= 1.8;
          ctx.fx.sparks(_w, UP, 0.6);
        }
      }
    }
    // off the end: pin the camera on the lip once the loco has flown 1.5 s
    if (this.offEndT > 0) {
      this.offEndT += realDt;
      const pp = this.pinPending;
      if (pp && this.offEndT > 0.25) {
        this.cam.pinAt(_p.set(pp.x, pp.y, pp.z), pp.dx, pp.dz);
        this.pinPending = null;
      }
    }
    // stats
    const P = this.path;
    let on = 0;
    for (const u of units) if (u.state !== DYN && u.i > 0) on++;
    this.stats.speedKmh = Math.round((L.state === DYN ? 0 : L.v) * 3.6);
    this.stats.laidKm = (P.count * P.step) / 1000;
    this.stats.wagons = on;
    this.stats.cut = this.cutting;
    this.stats.ghostTrains = ctx.features.rails?.trainsOn?.('railbreaker') ?? 0;
    // sound
    const cam = ctx.engine.camera.position;
    const d = Math.sqrt(cam.distanceToSquared(L.car.pos));
    const si = this.soundIn;
    si.dist = L.state === DYN ? Infinity : d;
    si.speed = L.state === DYN ? 0 : L.v;
    si.hornDist = this.hornOn ? d : Infinity;
    si.squeal = L.state === ON && L.v > 12 ? (this.brakeIn > 0.5 ? 0.8 : this.over ? 0.35 : 0) : 0;
    if (this.controlled && ctx.game.mode === 'breaker' && L.state === ON) {
      this.driveIn.lever = this.over ? 1 : this.gasIn - this.brakeIn;
      this.driveIn.speed = L.v;
      si.drive = this.driveIn;
    } else si.drive = null;
    this.sound.update(dt, si);
    // the ghost freight 20 s after you leave the train
    if (!this.controlled && this.leftT >= 0 && !this.ghostDone) {
      this.leftT += realDt;
      if (this.leftT > RB.ghostAfter) {
        this.ghostDone = true;
        if ((P.count - 1) * P.step >= RB.ghostMinLen) {
          const rep = this.ghost();
          if (!rep.startsWith('error')) ctx.events.emit('toast', { text: '👻 a freight rolls onto YOUR line…', ms: 2600 });
        }
      }
    }
    // the camera (postCamera slot)
    if (this.controlled && ctx.game.mode === 'breaker') {
      let tail = L;
      for (let i = units.length - 1; i > 0; i--) {
        if (units[i].state !== DYN) {
          tail = units[i];
          break;
        }
      }
      this.cam.update(realDt, L.car.pos, L.car.quat, tail.car.pos, tail.car.quat, L.state === DYN ? 0 : L.v);
      try {
        ctx.cameraRig.lateUpdate?.();
      } catch {
        /* override */
      }
    }
  }

  private poseDyn(u: Unit, alpha: number): void {
    const b = u.body;
    const c = u.car;
    if (!b || !u.interp) return;
    if (b.isSleeping()) {
      const t = b.translation(_tv);
      const q = b.rotation(_tq);
      c.pos.set(t.x, t.y, t.z);
      c.quat.set(q.x, q.y, q.z, q.w);
    } else {
      u.interp.apply(_scratch, alpha);
      c.pos.copy(_scratch.position);
      c.quat.copy(_scratch.quaternion);
    }
    const hb = u.len / 2 - u.bogie;
    c.bogA.set(0, 0, hb).applyQuaternion(c.quat).add(c.pos);
    c.bogB.set(0, 0, -hb).applyQuaternion(c.quat).add(c.pos);
    c.qA.copy(c.quat);
    c.qB.copy(c.quat);
  }

  private syncHandle(u: Unit): void {
    const h = u.handle;
    if (!h) return;
    _p.set(0, u.h / 2, 0).applyQuaternion(u.car.quat).add(u.car.pos);
    _w.set(0, 0, 1).applyQuaternion(u.car.quat);
    h.setPose(_p, Math.atan2(_w.x, _w.z));
  }

  private drawCars(u: Unit): void {
    for (const c of u.cars) {
      if (!c.batch || c.slot < 0) continue;
      _m.compose(u.car.pos, u.car.quat, _s1);
      _m2.makeTranslation(0, 1.55, c.z);
      _m.multiply(_m2);
      c.batch.set(c.slot, _m);
    }
  }

  // ─────────────────────────────── API ───────────────────────────────
  spawn(at?: THREE.Vector3, yaw?: number): string {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    let y = yaw;
    if (y === undefined) {
      cam.getWorldDirection(_v);
      y = Math.atan2(_v.x, _v.z);
    }
    const p = at ? _w.copy(at) : _w.copy(cam.position).addScaledVector(_v.set(Math.sin(y), 0, Math.cos(y)), 40);
    this.spawnAt(p, y, 0);
    return `railbreaker: ${this.units.length - 1} wagons (${this.preset_}) at ${Math.round(p.x + ctx.origin.offset.x)} ${Math.round(p.z + ctx.origin.offset.z)}`;
  }

  cut(on: boolean): void {
    if (on === this.cutting) return;
    this.cutting = on;
    if (!on) this.pendingStart = true;
    this.ctx.events.emit('railbreaker.cut', { on });
    if (this.controlled && on) this.ctx.events.emit('toast', { text: '✂️ CUT · the line ends here', ms: 1200 });
  }

  steer(v: number, forS = 0): void {
    this.agentSteer = THREE.MathUtils.clamp(v, -1, 1);
    this.agentSteerT = forS;
  }

  throttle(v: number): void {
    this.agentGas = THREE.MathUtils.clamp(v, -1, 1);
  }

  setAgentCut(on: boolean | null): void {
    this.agentCut = on;
  }

  setOverdrive(on: boolean | null): void {
    this.agentOver = on;
  }

  preset(id: BreakerPreset): string {
    this.preset_ = id;
    this.wagonCount = id === 'monster' ? 60 : RB.wagons;
    if (this.alive) return this.respawnHere();
    return `preset ${id}`;
  }

  /** +n wagons at the tail (max RB.maxWagons). */
  addWagons(n: number): string {
    if (!this.alive) return 'error: no railbreaker';
    const units = this.units;
    let tail = units[units.length - 1];
    let added = 0;
    for (let k = 0; k < n && units.length - 1 < RB.maxWagons; k++) {
      const kind = this.kinds(this.preset_ === 'monster' ? 'freight' : this.preset_, 1)[0];
      const u = this.makeUnit(kind, units.length, kind === 'flat');
      u.state = tail.state === ON ? ON : ROLL;
      u.v = tail.state === DYN ? 0 : tail.v;
      u.s = u.sPrev = (tail.state === DYN ? tail.s : tail.s) - tail.len - COUPLER;
      u.jam = tail.state === ROLL ? tail.jam : Infinity;
      units.push(u);
      this.makeBody(u);
      this.register(u);
      tail = u;
      added++;
    }
    this.wagonCount = Math.min(RB.maxWagons, this.wagonCount + added);
    if (added && this.controlled) this.ctx.events.emit('toast', { text: `🚃 +${added} wagons (${units.length - 1})`, ms: 1200 });
    return `+${added} wagons (${units.length - 1})`;
  }

  /** Same place, same heading, fresh consist + fresh line. */
  respawnHere(): string {
    const L = this.units[0];
    if (!L) return this.spawn();
    _v.set(0, 0, 1).applyQuaternion(L.car.quat);
    _p.copy(L.car.pos);
    try {
      _p.y = this.ctx.world.groundHeightAt(_p.x, _p.z);
    } catch {
      /* keep */
    }
    _p.addScaledVector(_v, L.len / 2);
    return this.spawn(_w.copy(_p), Math.atan2(_v.x, _v.z));
  }

  /** R: back to where this line started, consist rebuilt, the line lifted. */
  reset(): void {
    const off = this.ctx.origin.offset;
    const back = this.consistLen(this.kinds(this.preset_, Math.round(this.wagonCount))) + 30;
    _p.set(this.startX - off.x + Math.sin(this.startYaw) * back, 0, this.startZ - off.z + Math.cos(this.startYaw) * back);
    try {
      _p.y = this.ctx.world.groundHeightAt(_p.x, _p.z);
    } catch {
      /* keep */
    }
    this.spawnAt(_p, this.startYaw, 0);
  }

  lift(): string {
    if (!this.alive) {
      this.liftAll();
      return 'line lifted';
    }
    // keep only the stretch under the train
    const P = this.path;
    let tail = this.units[0];
    for (const u of this.units) if (u.state !== DYN) tail = u;
    const keepFrom = Math.max(P.first, Math.floor((tail.s - tail.len - 10) / P.step));
    const n = keepFrom - P.first;
    this.mesh?.clear();
    P.first = keepFrom;
    P.version++;
    for (let i = P.first; i < P.n - 1; i++) this.mesh?.writeSegment(i);
    this.ctx.features.rails?.removeExternalLine?.('railbreaker');
    return `lifted ${((n * P.step) / 1000).toFixed(2)} km of track`;
  }

  /** The ghost: an ordinary R03 freight on a snapshot of YOUR line, running off its end. */
  ghost(): string {
    const rails = this.ctx.features.rails;
    if (!rails?.addExternalLine) return 'error: railways not running';
    const P = this.path;
    const len = (P.count - 1) * P.step;
    if (len < RB.ghostMinLen) return `error: lay at least ${RB.ghostMinLen} m of line first (${Math.round(len)} m)`;
    const every = 5;
    const m = Math.floor((P.count - 1) / every) + 1;
    const pts = new Float64Array(m * 3);
    for (let k = 0; k < m; k++) {
      const j = Math.min(P.last, P.first + k * every) % P.cap;
      pts[k * 3] = P.x[j];
      pts[k * 3 + 1] = P.y[j];
      pts[k * 3 + 2] = P.z[j];
    }
    const line: RailLine = { id: 'railbreaker', name: 'Your Railbreaker line', points: pts, length: len, closed: false, bridges: [], tunnels: [], crossings: [], openEnd: true, style: 'loop' };
    const broken = rails.addExternalLine(line, RB.ghostKmh, 20, RB.ghostLead);
    if (!broken) return 'error: no ghost';
    for (let i = P.first; i < P.n; i++) if (P.flags[i % P.cap] & F_BROKEN) {
      const b = Math.floor(((i - P.first) * P.step) / 50);
      if (b < broken.length) broken[b] = 1;
    }
    this.ghostDone = true;
    return `ghost freight on your line (${(len / 1000).toFixed(2)} km): it runs off the end`;
  }

  command(args: string[]): string {
    return this.cmd(args);
  }

  cmd: (args: string[]) => string = () => 'error: not ready';

  setView(v: BreakerCam): void {
    this.cam.set(v);
  }

  get views(): readonly BreakerCam[] {
    return CAM_VIEWS;
  }

  // ─────────────────────────────── playable ───────────────────────────────
  playable(): Playable {
    if (this.playableObj) return this.playableObj;
    const self = this;
    const ctx = this.ctx;
    this.playableObj = {
      id: 'railbreaker',
      mode: 'breaker',
      enter(h: Handoff) {
        if (!self.alive) {
          const cam = ctx.engine.camera;
          cam.getWorldDirection(_v);
          const yaw = Math.atan2(_v.x, _v.z);
          const sp = Math.min(30, Math.max(0, h.velocity.x * Math.sin(yaw) + h.velocity.z * Math.cos(yaw)));
          _p.copy(h.position);
          try {
            _p.y = ctx.world.groundHeightAt(_p.x, _p.z);
          } catch {
            /* keep */
          }
          self.spawnAt(_p, yaw, sp);
        }
        self.controlled = true;
        self.autopilot = false;
        self.leftT = -1;
        self.cam.snap();
        const v = ctx.vehicle;
        if (v.active && self.units[0] && v.state.position.distanceTo(self.units[0].car.pos) < 40) v.despawn();
        ctx.events.emit('toast', { text: '🛤️ RAILBREAKER · W/S gas · A/D steer the gantry · hold Space = CUT · Shift = OVERDRIVE · C camera · G +wagons', ms: 4200 });
      },
      exit(): Handoff {
        const out = self.handoffInto({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true }, true);
        self.controlled = false;
        self.autopilot = false;
        self.agentGas = self.agentSteer = null;
        self.agentCut = self.agentOver = null;
        self.leftT = 0;
        self.ghostDone = false;
        self.touchCut = self.touchOver = false;
        if (self.cutting) self.cut(false);
        self.cam.pin = null;
        return out;
      },
      place(h: Handoff) {
        _v.set(Math.sin(h.yaw), 0, Math.cos(h.yaw));
        _p.copy(h.position);
        try {
          _p.y = ctx.world.groundHeightAt(_p.x, _p.z);
        } catch {
          /* keep */
        }
        self.spawnAt(_p, h.yaw, 0);
        self.cam.snap();
      },
      handoff(out: Handoff) {
        return self.handoffInto(out, false);
      },
      get focus() {
        const L = self.units[0];
        return L ? self.focusV.copy(L.car.pos) : null;
      },
      explode() {
        self.explodeLoco();
      },
      reset() {
        ctx.ui.fade(() => {
          self.reset();
          self.cam.snap();
        });
      },
      interact() {
        // jump out at the cab door with the train's velocity (the walker tumbles)
        void ctx.control.become('foot');
        return true;
      },
      get crashed() {
        return !!self.units[0] && self.units[0].state === DYN;
      },
    };
    return this.playableObj;
  }

  private handoffInto(out: Handoff, door: boolean): Handoff {
    const L = this.units[0];
    if (!L) {
      out.position.copy(this.ctx.engine.camera.position);
      out.velocity.set(0, 0, 0);
      out.yaw = 0;
      out.pitch = 0;
      out.agl = 0;
      out.grounded = true;
      return out;
    }
    _z.set(0, 0, 1).applyQuaternion(L.car.quat);
    out.position.copy(L.car.pos);
    if (door) out.position.add(_x.set(2.4, 2.2, LOCO.len / 2 - 7.5).applyQuaternion(L.car.quat));
    if (L.state === DYN && L.body) {
      const lv = L.body.linvel();
      out.velocity.set(lv.x, lv.y, lv.z);
    } else out.velocity.copy(_z).multiplyScalar(L.v);
    out.yaw = Math.atan2(_z.x, _z.z);
    out.pitch = 0;
    out.agl = door ? 2.2 : 0;
    out.grounded = !door;
    return out;
  }

  explodeLoco(): void {
    const L = this.units[0];
    if (!L) return;
    _p.set(0, L.h / 2, 0).applyQuaternion(L.car.quat).add(L.car.pos);
    L.car.char = 1;
    const dmg = this.ctx.damage;
    if (dmg) dmg.apply({ position: _p, radius: 20, impulse: 26, kind: 'explosion', source: 'railbreaker.loco', sourceRef: L, legacyEvent: true });
    else this.ctx.events.emit('explosion', { position: _p.clone(), radius: 20, force: 26 });
    if (L.state !== DYN && L.v > 2) this.derail(L, 'explode');
    this.cam.shake(1);
  }

  /** Agent state. */
  state(): Record<string, unknown> {
    return { ...this.stats, alive: this.alive, controlled: this.controlled, preset: this.preset_, view: this.cam.view };
  }

  get cutOn(): boolean {
    return this.cutting;
  }
}

function writeChar(mesh: THREE.InstancedMesh, char: number): void {
  const a = mesh.geometry.getAttribute('aLive') as THREE.InstancedBufferAttribute;
  const arr = a.array as Float32Array;
  if (Math.abs(arr[3] - char) < 0.004) return;
  arr[0] = arr[1] = arr[2] = 1;
  arr[3] = char;
  a.needsUpdate = true;
}
