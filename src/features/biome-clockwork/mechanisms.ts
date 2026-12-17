import type RAPIER_T from '@dimforge/rapier3d-compat';
import { arrivalHold, drain } from '../structures/lazyPlaces';
import { warmRegionJob } from '../structures/warmRegion';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { addUpdateRange, type RangedBuffer } from '../../core/nogc';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { CW, MK, ZONE, addendum, bridgeAngle, cellMechs, gearAngle, landmarkAt, mechProbe, newMechProbe, pendulumAngle, pendulumDownIn, pistonDownIn, pistonLift, rootOf, tipRadius, type Mech } from '../../terrain/gen/mechanisms';
import type { DestructibleHandle } from '../damage/types';
import { CC } from './config';
import { CLOCK_FACE, ORRERY_ARMS, ORRERY_SPEED, buildKit, disposeKit, pendDims, pistonDims, vertexCount, type Kit } from './kit';
import { CLOCKWORK_UNIFORMS, createClockworkMaterial } from './material';

/** Cells beyond this (m, cell centre) wait for the arrival hold; warm margin around a cell (pads + groundOf offsets). */
const ARRIVAL_NEAR = 4000;
const WARM_PAD = 700;

/**
 * B20 · the mechanisms of src/terrain/gen/mechanisms.ts drawn, driven and made dangerous:
 *  - a sliced scan ('clockwork' ctx.tasks job) lists the regular 2 km cells and the 6 km landmark cells within the
 *    view and accepts the mechanisms standing on pure B20 ground (5 biome samples: the centre + 4 at its reach);
 *  - TWO BatchedMeshes share one material (material.ts): STATIC frames (piston presses, pendulum arches, gatehouses,
 *    clock towers, the Mainspring / Orrery bases, road lamps, signals, steam vents: matrices written once, texel
 *    ranges only) and MOVING parts (gears, piston heads, pendulum arms, bridge leaves, clock hands, the coil, orrery
 *    arms: every matrix rewritten each frame from the PURE pose of the mechanism clock). Near / far geometry per part,
 *    culled by distance class (big / mid / small) and behind the camera. Matrices relative to an ABSOLUTE anchor;
 *  - within `physDist` of the focus (nearest first, ≤ `maxBodies`): kinematic position-based bodies driven each fixed
 *    step from the same pose (`setNextKinematicTranslation / Rotation`), friction 1 on turntables (cars ride and get
 *    flung), parentless fixed colliders for frames / towers;
 *  - the crush rule: a dynamic body under a piston head in its last metres → D01 impact (radius 4, impulse 6e5) once
 *    per stroke; a pendulum bob sweeping through a body → D01 impact by bob speed; a body in a cogwheel slot near
 *    the turning rim → grinding impacts + sparks.
 * The mechanism clock `T` (s) runs in fixedUpdate × CC.gearSpeed; overclock adds per-root extra time, seizing freezes it.
 */

export const NAME = 'clockwork';
/** Owner of every clockwork D01 handle: the machine's own crushes / swats pass it as sourceRef (a press never breaks
 *  itself on the car it flattens). The runaway wheel and a falling tower do NOT: they wreck what they hit. */
export const CLOCK_OWNER = { clockwork: true };

export interface Part {
  moving: boolean;
  geo: string;
  /** Distance class: 0 big · 1 mid · 2 small. */
  cls: number;
  /** Never drawn while set (a fallen tower's hands, the standing tower's falling twin). */
  hidden: boolean;
  idx: number;
  slot: number;
  band: number;
  /** Instance scale. */
  sx: number;
  sy: number;
  sz: number;
  /** Static parts: ABSOLUTE position and yaw. */
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** Instance data: rgb tint, a = heat. */
  tint: THREE.Vector4;
}

export interface Roll {
  x: number;
  y: number;
  z: number;
  q: THREE.Quaternion;
  speed: number;
}

export interface Rec {
  m: Mech;
  /** The REAL ground level of the mechanism (m): the terrain adds a coast / cliff offset after the def's height, so
   *  the designed plain level (m.y) is sampled once at a flat point of its own pad. */
  y: number;
  /** 0 unknown · 1 accepted · 2 rejected. */
  ok: number;
  parts: Part[];
  shown: boolean;
  /** Camera / focus distances (m). */
  d: number;
  fd: number;
  phys: Phys | null;
  /** Lost teeth (broken geometry). */
  broken: boolean;
  /** Overclock heat 0..1. */
  heat: number;
  /** Piston jammed at the bottom / bridge slammed / pendulum snapped. */
  jam: boolean;
  /** Detached rolling wheel pose (overclock), null = in its slot. */
  roll: Roll | null;
  /** Picked as the overclock's runaway wheel. */
  runaway?: boolean;
  /** A pendulum whose rod was shot through: the bob flew off. */
  snapped?: boolean;
  /** Clock towers: toppling (angle, rate, fall direction ABSOLUTE unit xz) / down for good until restore. */
  fall: { th: number; w: number; fx: number; fz: number; landed: boolean } | null;
  lastLift: number;
  lastAng: number;
  /** Piston stroke counter (one crush per body per stroke). */
  stroke: number;
  hitT: number;
  sig: number;
}

interface Phys {
  bodies: RAPIER_T.RigidBody[];
  fixed: RAPIER_T.Collider[];
  /** Bodies the kinematic pose drives (index → part sub index). */
  drive: number[];
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _qy = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _e = new THREE.Euler();
const UP = new THREE.Vector3(0, 1, 0);
const AX = new THREE.Vector3(1, 0, 0);
const AZ = new THREE.Vector3(0, 0, 1);
const Q_TILT = new THREE.Quaternion().setFromAxisAngle(AZ, -Math.PI / 2);
const Q_FLIP = new THREE.Quaternion().setFromAxisAngle(UP, Math.PI);
const Q_BOB = new THREE.Quaternion().setFromAxisAngle(AX, Math.PI / 2);
const ONE = new THREE.Vector4(1, 1, 1, 0);
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const ROT0 = { x: 0, y: 0, z: 0, w: 1 };
const _c = { x: 0, y: 0, z: 0 };
const _bt = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };

/** Query scratch: dynamic bodies hit (handles as f64), kinematic traffic to wake. */
const QCAP = 32;
const qBody = new Float64Array(QCAP);
let qN = 0;
const qWake = new Float64Array(8);
let qWakeN = 0;
function qVisit(col: RAPIER_T.Collider): boolean {
  const b = col.parent();
  if (!b) return true;
  if (b.isDynamic()) {
    const h = b.handle;
    for (let i = 0; i < qN; i++) if (qBody[i] === h) return true;
    if (qN < QCAP) qBody[qN++] = h;
  } else if (b.isKinematic() && qWakeN < 8) qWake[qWakeN++] = col.handle;
  return true;
}

export class MechSystem {
  kit!: Kit;
  material!: THREE.MeshStandardMaterial;
  staticMesh!: THREE.BatchedMesh;
  movingMesh!: THREE.BatchedMesh;
  /** Built (init ran): nothing draws before. */
  ready = false;
  private geoS = new Map<string, [number, number]>();
  private geoM = new Map<string, [number, number]>();
  readonly recs = new Map<string, Rec>();
  readonly visible: Rec[] = [];
  /** Mechanism clock (s) and per-root overclock extra time / frozen time. */
  T = 0;
  readonly extra = new Map<string, number>();
  readonly frozen = new Map<string, number>();
  /** Clock hands: extra hours raced during an overclock, and the time they froze at when the machine seized. */
  handExtra = 0;
  handFrozen: number | null = null;
  /** Piston slam override (the strike of twelve): game seconds since, < 0 = off. */
  slamT = -1;
  private anchorX = 0;
  private anchorZ = 0;
  private hasAnchor = false;
  private idx = -2;
  private mix = newBiomeMix();
  private probe = newMechProbe();
  private scanX = NaN;
  private scanZ = NaN;
  private scanT = 0;
  private scanBusy = false;
  private scanList: number[] = [];
  private scanPos = 0;
  private refX = NaN;
  private refZ = NaN;
  private refT = 0;
  private physT = 0;
  private active = false;
  private bodyCount = 0;
  private shapes = new Map<string, RAPIER_T.Shape>();
  private crushed = new Map<number, number>();
  readonly stats = { mechs: 0, accepted: 0, shown: 0, moving: 0, statics: 0, bodies: 0, colliders: 0, crushes: 0, hits: 0, scans: 0 };
  /** Callbacks for the show (sound / fx), set by the system. */
  onCrush: ((r: Rec, at: THREE.Vector3, what: string) => void) | null = null;
  onPistonDown: ((r: Rec, at: THREE.Vector3) => void) | null = null;
  onBobPass: ((r: Rec, at: THREE.Vector3, speed: number) => void) | null = null;
  onBridge: ((r: Rec, at: THREE.Vector3, up: boolean) => void) | null = null;

  constructor(private ctx: GameContext) {}

  /** The kit, the material and both meshes (Game init; the constructor stays cheap). */
  init(): void {
    this.kit = buildKit();
    this.material = createClockworkMaterial(this.ctx);
    this.staticMesh = this.makeMesh('clockwork.frames', this.kit.statics, 4096, this.geoS);
    this.movingMesh = this.makeMesh('clockwork.moving', this.kit.moving, 1536, this.geoM);
    const P = this.ctx.perf;
    this.spans.scan = P.id('clockwork.scan');
    this.spans.refresh = P.id('clockwork.refresh');
    this.spans.phys = P.id('clockwork.phys');
    this.spans.towers = P.id('clockwork.towers');
    this.spans.moving = P.id('clockwork.moving');
    this.ready = true;
  }

  private makeMesh(name: string, set: Map<string, [THREE.BufferGeometry, THREE.BufferGeometry]>, cap: number, ids: Map<string, [number, number]>): THREE.BatchedMesh {
    const verts = vertexCount(set);
    const mesh = new THREE.BatchedMesh(cap, verts + 64, 0, this.material);
    mesh.name = name;
    mesh.userData.owner = NAME;
    mesh.perObjectFrustumCulled = false; // the far squash draws past the far plane: refresh() culls
    mesh.sortObjects = false;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const gid = new Map<THREE.BufferGeometry, number>();
    for (const [k, [a, b]] of set) {
      if (!gid.has(a)) gid.set(a, mesh.addGeometry(a));
      if (!gid.has(b)) gid.set(b, mesh.addGeometry(b));
      ids.set(k, [gid.get(a)!, gid.get(b)!]);
    }
    // the colours texture from the start (USE_BATCHING_COLOR is part of the program): a hidden warm-up instance
    const first = ids.values().next().value as [number, number];
    const w = mesh.addInstance(first[1]);
    mesh.setMatrixAt(w, _m.makeScale(0.001, 0.001, 0.001));
    mesh.setColorAt(w, new THREE.Vector4(1, 1, 1, 0));
    mesh.setVisibleAt(w, false);
    return mesh;
  }

  get isActive(): boolean {
    return this.active;
  }

  setActive(on: boolean): void {
    if (on === this.active || !this.ready) return;
    this.active = on;
    if (!on) {
      for (const r of this.visible) {
        this.hideRec(r);
        this.dropPhys(r);
      }
      this.visible.length = 0;
      this.staticMesh.visible = false;
      this.movingMesh.visible = false;
    } else {
      this.staticMesh.visible = true;
      this.movingMesh.visible = true;
      this.scanX = NaN;
      this.refX = NaN;
    }
  }

  private biomeIdx(): number {
    if (this.idx === -2) this.idx = biomeIndexOf(NAME);
    return this.idx;
  }

  /** Pure B20 ground at an ABSOLUTE point. */
  isClock(ax: number, az: number): boolean {
    const idx = this.biomeIdx();
    if (idx < 0) return false;
    const m = sampleBiome(ax, az, CONFIG.game.seed, this.mix);
    return m.a === idx && m.t < 0.12 && m.u < 0.05;
  }

  private accept(m: Mech): boolean {
    if (!this.isClock(m.ax, m.az)) return false;
    const R0 = Math.min(m.reach, 400);
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * Math.PI * 2 + 0.4;
      if (!this.isClock(m.ax + Math.cos(a) * R0, m.az + Math.sin(a) * R0)) return false;
    }
    return true;
  }

  view(): number {
    const lv = this.ctx.quality.level;
    return lv === 'low' ? CC.viewLow : lv === 'medium' ? CC.viewMedium : CC.view;
  }

  private clsView(cls: number): number {
    const V = this.view();
    return cls === 0 ? V : cls === 1 ? Math.min(V, CC.midView) : Math.min(V, CC.smallView);
  }

  /** Focus (ABSOLUTE x / z). */
  focusAbs(): { x: number; y: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return { x: f.x + o.x, y: f.y, z: f.z + o.z };
  }

  // ─────────────────────────────── time ───────────────────────────────

  /** The clock a mechanism runs on (its meshing chain's root: overclock extras, seized = frozen). */
  timeOf(m: Mech): number {
    const root = m.master ? rootOf(m) : m;
    const f = this.frozen.get(root.key);
    if (f !== undefined) return f;
    return this.T + (this.extra.get(root.key) ?? 0);
  }

  /** Piston head bottom above the ground now (strike override, jams). */
  liftOf(r: Rec): number {
    if (r.jam) return 0;
    const m = r.m;
    let l = pistonLift(m, this.timeOf(m));
    if (this.slamT >= 0) {
      // the strike: every head drops in 0.35 s, dwells 1 s, then rejoins its cycle over 2 s
      const s = this.slamT;
      const k = s < 0.35 ? 1 - (s / 0.35) * (s / 0.35) : s < 1.35 ? 0 : Math.min(1, (s - 1.35) / 2);
      l = Math.min(l, m.h * k);
    }
    return l;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number, realDt: number): void {
    CLOCKWORK_UNIFORMS.uCTime.value = (CLOCKWORK_UNIFORMS.uCTime.value + realDt) % 1000;
    if (this.slamT >= 0) {
      this.slamT += dt;
      if (this.slamT > 4) this.slamT = -1;
    }
    if (!this.active) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const cx = cam.x + o.x;
    const cz = cam.z + o.z;
    if (!this.hasAnchor || len2(cx - this.anchorX, cz - this.anchorZ) > 20000) this.rebase(cx, cz);
    this.scanT -= realDt;
    // a jump (teleport) while a scan runs / waits for the arrival hold: that scan is for the old place, drop it
    if (this.scanBusy && Math.max(Math.abs(cx - this.scanX), Math.abs(cz - this.scanZ)) > 4000) {
      this.scanGen = null;
      this.scanBusy = false;
      this.parked = false;
    }
    if (!this.scanBusy && (this.scanT <= 0 || !(len2(cx - this.scanX, cz - this.scanZ) < CC.rescanMove))) this.startScan(cx, cz);
    const P = ctx.perf;
    const S = this.spans;
    this.refT -= realDt;
    if (this.refT <= 0 || !(len2(cx - this.refX, cz - this.refZ) < CC.refreshMove)) {
      this.refT = CC.refresh;
      this.refX = cx;
      this.refZ = cz;
      P.begin(S.refresh);
      this.refresh(cx, cz);
      P.end(S.refresh);
    }
    this.physT -= realDt;
    if (this.physT <= 0) {
      this.physT = 0.5;
      P.begin(S.phys);
      this.selectPhys();
      this.towerDamage();
      P.end(S.phys);
    }
    P.begin(S.towers);
    this.towers(dt);
    P.end(S.towers);
    P.begin(S.moving);
    this.writeMoving();
    P.end(S.moving);
  }

  private rebase(cx: number, cz: number): void {
    this.anchorX = Math.round(cx / 1000) * 1000;
    this.anchorZ = Math.round(cz / 1000) * 1000;
    this.hasAnchor = true;
    const o = this.ctx.origin.offset;
    for (const mesh of [this.staticMesh, this.movingMesh]) {
      mesh.position.set(this.anchorX - o.x, 0, this.anchorZ - o.z);
      mesh.updateMatrixWorld(true);
    }
    for (const r of this.visible) for (const p of r.parts) if (p.slot >= 0 && !p.moving) this.writeStatic(p);
    for (const p of this.free) this.writeStatic(p);
  }

  private startScan(cx: number, cz: number): void {
    this.scanX = cx;
    this.scanZ = cz;
    this.scanT = CC.rescan;
    const V = this.view() + 1000;
    const list = this.scanList;
    list.length = 0;
    const C = CW.cell;
    for (let i = Math.floor((cx - V) / C); i <= Math.floor((cx + V) / C); i++) {
      for (let j = Math.floor((cz - V) / C); j <= Math.floor((cz + V) / C); j++) {
        const d = len2((i + 0.5) * C - cx, (j + 0.5) * C - cz);
        if (d < V + C) list.push(0, i, j, d);
      }
    }
    const L = CW.lmCell;
    for (let I = Math.floor((cx - V) / L); I <= Math.floor((cx + V) / L); I++) {
      for (let J = Math.floor((cz - V) / L); J <= Math.floor((cz + V) / L); J++) {
        list.push(1, I, J, len2((I + 0.5) * L - cx, (J + 0.5) * L - cz) - 3000);
      }
    }
    // nearest first (sort the quadruples by distance)
    const n = list.length / 4;
    const order: number[] = [];
    for (let k = 0; k < n; k++) order.push(k);
    order.sort((a, b) => list[a * 4 + 3] - list[b * 4 + 3]);
    const sorted: number[] = [];
    for (const k of order) sorted.push(list[k * 4], list[k * 4 + 1], list[k * 4 + 2], list[k * 4 + 3]);
    this.scanList = sorted;
    this.scanPos = 0;
    this.stats.scans++;
    this.scanBusy = true;
    const job = (this.scanGen = this.scanJob());
    this.ctx.tasks.enqueue(NAME, () => this.scanStep(job), 1);
  }

  /** Spans (ASK-T1-mxr5wql0): the scan task + the per-frame parts, so `perf hitches` names the step. */
  readonly spans = { scan: -1, refresh: -1, phys: -1, towers: -1, moving: -1 };
  private scanGen: Generator<void, void, void> | null = null;
  private parked = false;

  private scanStep(job: Generator<void, void, void>): boolean {
    if (job !== this.scanGen) return true; // dropped (a jump): a newer scan owns scanBusy
    if (!this.active) {
      this.scanGen = null;
      this.scanBusy = false;
      return true;
    }
    const P = this.ctx.perf;
    P.begin(this.spans.scan);
    try {
      const t0 = performance.now();
      for (;;) {
        if (job.next().done) {
          this.scanGen = null;
          this.scanBusy = false;
          return true;
        }
        if (this.parked) {
          this.parked = false; // far cells wait for the arrival hold: end this slice
          return false;
        }
        if (performance.now() - t0 > 1.5) return false;
      }
    } catch (err) {
      console.warn('[clockwork] scan failed', err);
      this.scanGen = null;
      this.scanBusy = false;
      return true;
    } finally {
      P.end(this.spans.scan);
    }
  }

  /**
   * The scan as steps (ASK-T1-mxr5wql0): a cell with a mechanism to accept first warms its highway region in slices
   * (`groundOf` → `terrain.heightAt` would otherwise route every corridor around a far point in ONE call: the 0.6 s
   * arrival frames), and cells beyond `ARRIVAL_NEAR` wait for the arrival hold (nearest first: the ones you see come
   * first).
   */
  private *scanJob(): Generator<void, void, void> {
    const seed = CONFIG.game.seed;
    const list = this.scanList;
    while (this.scanPos < list.length) {
      const k = this.scanPos;
      const lm = list[k] === 1;
      while (list[k + 3] > ARRIVAL_NEAR && arrivalHold(this.ctx)) {
        this.parked = true;
        yield;
        if (!this.active) return;
      }
      this.scanPos += 4;
      const ci = list[k + 1];
      const cj = list[k + 2];
      const mechs = lm ? landmarkAt(ci, cj, seed).mechs : cellMechs(ci, cj, seed);
      let warmed = false;
      for (const m of mechs) {
        if ((lm || !warmed) && this.wouldAccept(m)) {
          warmed = true;
          yield* this.warmFor(lm, ci, cj, m);
          if (!this.active) return;
        }
        this.consider(m);
      }
      yield;
    }
    // forget records far beyond the view (keep the touched ones: broken, rolling, seized)
    const VF = this.view() + 6000;
    for (const [k, r] of this.recs) {
      if (len2(r.m.ax - this.scanX, r.m.az - this.scanZ) < VF) continue;
      if (r.shown || r.phys || r.broken || r.roll || r.jam || r.fall) continue;
      this.recs.delete(k);
    }
    let a = 0;
    for (const r of this.recs.values()) if (r.ok === 1) a++;
    this.stats.mechs = this.recs.size;
    this.stats.accepted = a;
  }

  /** Warm the highway region a mechanism's ground probe reads: its whole 2 km cell, or around a landmark itself. */
  private *warmFor(lm: boolean, ci: number, cj: number, m: Mech): Generator<void, void, void> {
    if (lm) {
      const R0 = Math.min(m.reach, 400) + WARM_PAD;
      yield* warmRegionJob(m.ax - R0, m.az - R0, m.ax + R0, m.az + R0);
      return;
    }
    const C = CW.cell;
    yield* warmRegionJob(ci * C - WARM_PAD, cj * C - WARM_PAD, (ci + 1) * C + WARM_PAD, (cj + 1) * C + WARM_PAD);
  }

  /** consider() would accept this mechanism now (and probe its ground). */
  private wouldAccept(m: Mech): boolean {
    const r = this.recs.get(m.key);
    if (r && r.ok !== 0) return false;
    const root = m.master ? rootOf(m) : m;
    return this.accept(root) && (root === m || this.accept(m));
  }

  private consider(m: Mech): void {
    let r = this.recs.get(m.key);
    if (!r) {
      r = { m, y: m.y, ok: 0, parts: [], shown: false, d: Infinity, fd: Infinity, phys: null, broken: false, heat: 0, jam: false, roll: null, lastLift: m.h, lastAng: 0, stroke: 0, hitT: 9, sig: -1, fall: null };
      this.recs.set(m.key, r);
    }
    if (r.ok === 0) {
      // a gear chain is accepted as a whole with its root
      const root = m.master ? rootOf(m) : m;
      r.ok = this.accept(root) && (root === m || this.accept(m)) ? 1 : 2;
      if (r.ok === 1) {
        r.y = this.groundOf(m);
        this.initRec(r);
      }
    }
    if (r.ok === 1 && r.parts.length && !this.visible.includes(r)) {
      this.visible.push(r);
      this.refX = NaN;
    }
  }

  /** The real ground at a flat point of a mechanism's own pad (+ the plinth / designed offset of m.y over the plain). */
  groundOf(m: Mech): number {
    const sy = Math.sin(m.yaw);
    const cy = Math.cos(m.yaw);
    let u = 0;
    let v = 0;
    switch (m.kind) {
      case MK.turntable:
        v = tipRadius(m) + 4;
        break;
      case MK.cogwheel:
        v = m.h / 2 + CW.slotPad + 5;
        break;
      case MK.piston:
        v = m.r + 12;
        break;
      case MK.pendulum:
        v = CW.roadHalf + 12;
        break;
      case MK.drawbridge:
        u = m.r + 40;
        break;
    }
    const x = m.ax + sy * u + cy * v;
    const z = m.az + cy * u - sy * v;
    const o = this.ctx.origin.offset;
    try {
      const h = this.ctx.terrain?.heightAt(x - o.x, z - o.z);
      if (h !== undefined && Number.isFinite(h)) return h;
    } catch {
      /* not ready */
    }
    return m.y;
  }

  // ─────────────────────────────── parts ───────────────────────────────

  private part(moving: boolean, geo: string, cls: number, idx: number, sx = 1, sy = sx, sz = sx): Part {
    return { moving, geo, cls, idx, hidden: false, slot: -1, band: -1, sx, sy, sz, x: 0, y: 0, z: 0, yaw: 0, tint: ONE.clone() };
  }

  /** A static part at (u, v) along / across the mechanism (+ height), facing yaw + dyaw. */
  private staticAt(r: Rec, geo: string, cls: number, u: number, v: number, y: number, dyaw = 0, s = 1): Part {
    const m = r.m;
    const sy = Math.sin(m.yaw);
    const cy = Math.cos(m.yaw);
    const p = this.part(false, geo, cls, 0, s);
    p.x = m.ax + sy * u + cy * v;
    p.z = m.az + cy * u - sy * v;
    p.y = y;
    p.yaw = m.yaw + dyaw;
    return p;
  }

  private initRec(r: Rec): void {
    const m = r.m;
    const P = r.parts;
    switch (m.kind) {
      case MK.turntable:
        P.push(this.part(true, `tt${m.vi}`, m.r > 60 ? 1 : 2, 0, m.r, CW.ttThick, m.r));
        break;
      case MK.cogwheel:
        P.push(this.part(true, `cog${m.vi}`, m.r > 90 ? 0 : 1, 0, m.r, m.h, m.r));
        break;
      case MK.piston: {
        P.push(this.staticAt(r, `pframe${m.vi}`, 1, 0, 0, r.y));
        P.push(this.part(true, `phead${m.vi}`, 1, 0));
        break;
      }
      case MK.pendulum: {
        const D = pendDims(m.vi);
        P.push(this.staticAt(r, `pendf${m.vi}`, 0, 0, 0, r.y));
        P.push(this.part(true, `penda${m.vi}`, 0, 0));
        // signal lamps hanging under each crossbeam (both lenses face along the road)
        for (const su of [-1, 1]) P.push(this.staticAt(r, 'signal', 2, su * (D.D + 3.5), 0, r.y + D.pivot - 6));
        break;
      }
      case MK.drawbridge: {
        for (const su of [-1, 1]) {
          P.push(this.staticAt(r, 'gate', 1, su * (m.r + 8), 0, r.y));
          P.push(this.staticAt(r, 'signal', 2, su * (m.r + 8), 0, r.y + 20));
        }
        P.push(this.part(true, 'leaf', 1, 0, 1, 1, m.r));
        P.push(this.part(true, 'leaf', 1, 1, 1, 1, m.r));
        break;
      }
      case MK.clock: {
        P.push(this.staticAt(r, 'clock', 0, 0, 0, r.y, 0, m.r));
        for (let k = 0; k < 8; k++) P.push(this.part(true, 'hand', 2, k, (k & 1 ? 0.062 : 0.042) * m.r));
        const twin = this.part(true, 'clockm', 0, 0, m.r);
        twin.hidden = true;
        P.push(twin);
        break;
      }
      case MK.mainspring: {
        P.push(this.staticAt(r, 'sbase', 0, 0, 0, r.y, 0, m.r));
        P.push(this.part(true, 'scoil', 0, 0, m.r));
        P.push(this.part(true, 'tt24', 0, 1, m.r * 0.27, 5, m.r * 0.27));
        break;
      }
      case MK.orrery: {
        P.push(this.staticAt(r, 'obase', 0, 0, 0, r.y));
        for (let k = 0; k < ORRERY_ARMS.length; k++) P.push(this.part(true, `oarm${k}`, 0, k));
        break;
      }
      case MK.road: {
        // lamp posts on both shoulders every 90 m (not on gear pits / canyons, not at the hazards)
        const seed = CONFIG.game.seed;
        for (let u = -m.r + 30; u <= m.r - 30; u += 90) {
          if (m.marks && m.marks.some((q) => Math.abs(u - q) < 40)) continue;
          for (const sv of [-1, 1]) {
            const v = sv * (CW.roadHalf + 4);
            const ax = m.ax + Math.sin(m.yaw) * u + Math.cos(m.yaw) * v;
            const az = m.az + Math.cos(m.yaw) * u - Math.sin(m.yaw) * v;
            const z = mechProbe(ax, az, seed, CW.plain, this.probe).zone;
            if (z !== ZONE.plain && z !== ZONE.pad) continue;
            P.push(this.staticAt(r, 'lamp', 2, u, v, r.y));
          }
        }
        break;
      }
    }
  }

  // ─────────────────────────────── drawing ───────────────────────────────

  private refresh(cx: number, cz: number): void {
    const cam = this.ctx.engine.camera;
    _v.set(0, 0, -1).applyQuaternion(cam.quaternion);
    let fx = _v.x;
    let fz = _v.z;
    const fl = Math.max(1e-6, len2(fx, fz));
    fx /= fl;
    fz /= fl;
    const near = CC.nearDist;
    let shown = 0;
    let mov = 0;
    let st = 0;
    const V = this.view();
    for (let k = this.visible.length - 1; k >= 0; k--) {
      const r = this.visible[k];
      const m = r.m;
      const x = r.roll ? r.roll.x : m.ax;
      const z = r.roll ? r.roll.z : m.az;
      const dx = x - cx;
      const dz = z - cz;
      const d = len2(dx, dz);
      r.d = d;
      if (d > V + 4000 && !r.roll) {
        this.hideRec(r);
        if (!r.phys) this.visible.splice(k, 1);
        continue;
      }
      // behind the camera (keep the near ones: shadows, the turn-around)
      const behind = d > 2500 + m.reach && (dx * fx + dz * fz) / d < -0.45;
      let any = false;
      for (const p of r.parts) {
        let band = -1;
        if (!behind && !p.hidden) {
          const dp = p.cls === 2 && !p.moving ? len2(p.x - cx, p.z - cz) : d - Math.min(m.reach, 300);
          if (dp < near) band = 0;
          else if (dp < this.clsView(p.cls)) band = 1;
        }
        this.setBand(p, band);
        if (p.slot >= 0) {
          any = true;
          if (p.moving) mov++;
          else st++;
        }
      }
      r.shown = any;
      if (any) shown++;
    }
    this.stats.shown = shown;
    this.stats.moving = mov;
    this.stats.statics = st;
  }

  private setBand(p: Part, band: number): void {
    if (band === p.band) return;
    const M = p.moving ? this.movingMesh : this.staticMesh;
    if (band < 0) {
      if (p.slot >= 0) M.deleteInstance(p.slot);
      p.slot = -1;
      p.band = -1;
      return;
    }
    const ids = (p.moving ? this.geoM : this.geoS).get(p.geo);
    if (!ids) return;
    const geo = ids[band];
    if (p.slot < 0) {
      try {
        p.slot = M.addInstance(geo);
      } catch {
        p.slot = -1;
        return; // full: the next refresh retries
      }
      p.band = band;
      if (p.moving) {
        M.setColorAt(p.slot, p.tint);
        M.setMatrixAt(p.slot, _m.makeScale(0.001, 0.001, 0.001));
      } else {
        this.putColor(p.slot, p.tint);
        this.writeStatic(p);
      }
      return;
    }
    M.setGeometryIdAt(p.slot, geo);
    p.band = band;
  }

  private hideRec(r: Rec): void {
    for (const p of r.parts) this.setBand(p, -1);
    r.shown = false;
  }

  /** Free static parts (vents) shown outside the records: rewritten on rebase. */
  private free = new Set<Part>();

  /** A free static part at an ABSOLUTE pose (show it with showPart). */
  staticPart(geo: string, x: number, y: number, z: number, yaw: number, cls: number): Part {
    const p = this.part(false, geo, cls, 0);
    p.x = x;
    p.y = y;
    p.z = z;
    p.yaw = yaw;
    return p;
  }

  /** Show (band 0 / 1) or hide (−1) a free static part. */
  showPart(p: Part, band: number): void {
    this.setBand(p, band);
    if (p.slot >= 0) this.free.add(p);
    else this.free.delete(p);
  }

  /** Swap a part's geometry key (broken gears); redraws on the next refresh. */
  swapGeo(p: Part, geo: string): void {
    if (p.geo === geo) return;
    p.geo = geo;
    const b = p.band;
    if (b >= 0 && p.slot >= 0) {
      const ids = (p.moving ? this.geoM : this.geoS).get(geo);
      if (ids) (p.moving ? this.movingMesh : this.staticMesh).setGeometryIdAt(p.slot, ids[b]);
    }
  }

  /** Re-tint a part (signals, soot, heat). */
  setTint(p: Part): void {
    if (p.slot < 0) return;
    if (p.moving) this.movingMesh.setColorAt(p.slot, p.tint);
    else this.putColor(p.slot, p.tint);
  }

  private putMatrix(id: number, m: THREE.Matrix4): void {
    this.staticMesh.setMatrixAt(id, m);
    const t = (this.staticMesh as unknown as { _matricesTexture: THREE.DataTexture | null })._matricesTexture;
    if (t) addUpdateRange(t as unknown as RangedBuffer, id * 16, 16);
  }

  private putColor(id: number, c: THREE.Vector4): void {
    this.staticMesh.setColorAt(id, c);
    const t = (this.staticMesh as unknown as { _colorsTexture: THREE.DataTexture | null })._colorsTexture;
    if (t) addUpdateRange(t as unknown as RangedBuffer, id * 4, 4);
  }

  private writeStatic(p: Part): void {
    if (p.slot < 0) return;
    _q.setFromAxisAngle(UP, p.yaw);
    _m.compose(_p.set(p.x - this.anchorX, p.y, p.z - this.anchorZ), _q, _s.set(p.sx, p.sy, p.sz));
    this.putMatrix(p.slot, _m);
  }

  /** Every shown moving part, from the pure pose at the mechanism clock. */
  private writeMoving(): void {
    const M = this.movingMesh;
    const hours = this.handFrozen ?? (this.ctx.env.clockHours ?? 12) + this.handExtra;
    for (const r of this.visible) {
      if (!r.shown) continue;
      const m = r.m;
      for (const p of r.parts) {
        if (!p.moving || p.slot < 0) continue;
        if (m.kind === MK.clock) {
          if (p.geo === 'clockm') this.fallMatrix(r, _m);
          else this.handMatrix(r, p.idx, hours, _m);
        } else {
          this.pose(r, p.idx, _p, _q);
          _p.x -= this.anchorX;
          _p.z -= this.anchorZ;
          _m.compose(_p, _q, _s.set(p.sx, p.sy, p.sz));
        }
        M.setMatrixAt(p.slot, _m);
      }
    }
  }

  /** A toppling clock tower: pivot on the base edge on the fall side, rotated about the horizontal axis. */
  private fallMatrix(r: Rec, out: THREE.Matrix4): void {
    const m = r.m;
    const F = r.fall;
    const H = m.r;
    const fx = F ? F.fx : 0;
    const fz = F ? F.fz : 1;
    const th = F ? F.th : 0;
    const hw = 0.085 * H;
    const p0x = m.ax + fx * hw;
    const p0z = m.az + fz * hw;
    _q.setFromAxisAngle(UP, m.yaw);
    out.compose(_p.set(m.ax - p0x, 0, m.az - p0z), _q, _s.set(H, H, H));
    _w.set(fz, 0, -fx);
    _m2.makeRotationAxis(_w, th);
    out.premultiply(_m2);
    out.elements[12] += p0x - this.anchorX;
    out.elements[13] += r.y;
    out.elements[14] += p0z - this.anchorZ;
  }

  /** Clock towers queued to fall by their D01 handle (never started inside the D01 callback). */
  private toFall: { r: Rec; dx: number; dz: number }[] = [];
  private towerHandles = new Map<string, DestructibleHandle>();
  onTowerLand: ((r: Rec, x: number, z: number, fx: number, fz: number) => void) | null = null;

  /** Start a tower's fall toward (dx, dz) (ABSOLUTE direction, any length). */
  fellTower(r: Rec, dx: number, dz: number): boolean {
    if (r.m.kind !== MK.clock || r.fall) return false;
    let l = len2(dx, dz);
    if (l < 1e-3) {
      dx = Math.sin(r.m.yaw);
      dz = Math.cos(r.m.yaw);
      l = 1;
    }
    r.fall = { th: 0.03, w: 0.06, fx: dx / l, fz: dz / l, landed: false };
    this.dropPhys(r);
    const h = this.towerHandles.get(r.m.key);
    if (h) {
      h.unregister();
      this.towerHandles.delete(r.m.key);
    }
    for (const p of r.parts) {
      if (p.geo === 'clockm') p.hidden = false;
      else if (p.geo === 'clock' || p.geo === 'hand') p.hidden = true;
    }
    this.refX = NaN;
    return true;
  }

  /** Tower falls (rod dynamics, a touch faster than real) + their D01 handles near the focus. */
  private towers(dt: number): void {
    while (this.toFall.length) {
      const q = this.toFall.shift()!;
      this.fellTower(q.r, q.dx, q.dz);
    }
    for (const r of this.visible) {
      const F = r.fall;
      if (!F || F.landed) continue;
      const H = r.m.r;
      F.w += ((3 * 9.81 * 1.7) / (2 * H)) * Math.sin(F.th) * dt;
      F.th += F.w * dt;
      if (F.th >= Math.PI / 2 + 0.015) {
        F.th = Math.PI / 2 + 0.015;
        F.landed = true;
        const hw = 0.085 * H;
        this.onTowerLand?.(r, r.m.ax + F.fx * hw, r.m.az + F.fz * hw, F.fx, F.fz);
        this.refX = NaN;
      }
    }
  }

  private towerDamage(): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const f = this.focusAbs();
    const o = this.ctx.origin.offset;
    for (const r of this.visible) {
      const m = r.m;
      if (m.kind !== MK.clock || r.fall) continue;
      const key = m.key;
      const near = len2(m.ax - f.x, m.az - f.z) < 2500;
      const h = this.towerHandles.get(key);
      if (near && !h) {
        const H = m.r;
        const rr = r;
        this.towerHandles.set(
          key,
          dmg.register({
            kind: 'structure',
            material: 'stone',
            center: new THREE.Vector3(m.ax - o.x, r.y + H * 0.5, m.az - o.z),
            half: new THREE.Vector3(H * 0.085, H * 0.5, H * 0.085),
            yaw: m.yaw,
            hp: CC.towerHp * (H / 300),
            owner: CLOCK_OWNER,
            onHit: () => {
              /* flashes are D01's */
            },
            onDestroyed: (_h, hit) => {
              const d = hit?.dir;
              this.toFall.push({ r: rr, dx: d ? d.x : 0, dz: d ? d.z : 0 });
            },
          }),
        );
      } else if (!near && h) {
        h.unregister();
        this.towerHandles.delete(key);
      }
    }
  }

  /** Every fallen tower stands again (restore). */
  raiseTowers(): void {
    for (const r of this.recs.values()) {
      if (!r.fall) continue;
      r.fall = null;
      this.dropPhys(r);
      for (const p of r.parts) {
        if (p.geo === 'clockm') p.hidden = true;
        else if (p.geo === 'clock' || p.geo === 'hand') p.hidden = false;
      }
    }
    this.toFall.length = 0;
    this.refX = NaN;
  }

  /** Clock hand idx (face = idx >> 1, minute = idx & 1) of a tower at the game clock, relative to the anchor. */
  private handMatrix(r: Rec, idx: number, hours: number, out: THREE.Matrix4): void {
    const m = r.m;
    const H = m.r;
    const face = idx >> 1;
    const minute = (idx & 1) === 1;
    const ang = minute ? (hours % 1) * Math.PI * 2 : ((hours % 12) / 12) * Math.PI * 2;
    _qy.setFromAxisAngle(UP, m.yaw + (face * Math.PI) / 2);
    _q2.setFromAxisAngle(AZ, -ang);
    _q.copy(_qy).multiply(_q2);
    // face centre: tower frame (yaw + face) offset (0, y, off) · H
    _w.set(0, CLOCK_FACE.y * H, (CLOCK_FACE.off + (minute ? 0.0012 : 0.0004)) * H).applyQuaternion(_qy);
    _p.set(m.ax - this.anchorX + _w.x, r.y + _w.y, m.az - this.anchorZ + _w.z);
    const len = (minute ? 0.062 : 0.042) * H;
    out.compose(_p, _q, _s.set(len, len, len));
  }

  /**
   * ABSOLUTE pose of moving part idx of a mechanism at its clock: position + rotation (the instance / the kinematic
   * body share it).
   */
  pose(r: Rec, idx: number, pos: THREE.Vector3, q: THREE.Quaternion): void {
    const m = r.m;
    const t = this.timeOf(m);
    switch (m.kind) {
      case MK.turntable: {
        pos.set(m.ax, r.y + 0.25, m.az);
        q.setFromAxisAngle(UP, gearAngle(m, t));
        return;
      }
      case MK.cogwheel: {
        if (r.roll) {
          pos.set(r.roll.x, r.roll.y, r.roll.z);
          q.copy(r.roll.q);
          return;
        }
        pos.set(m.ax, r.y, m.az);
        _qy.setFromAxisAngle(UP, m.yaw);
        _q2.setFromAxisAngle(UP, gearAngle(m, t));
        q.copy(_qy).multiply(Q_TILT).multiply(_q2);
        return;
      }
      case MK.piston: {
        pos.set(m.ax, r.y + this.liftOf(r), m.az);
        q.setFromAxisAngle(UP, m.yaw);
        return;
      }
      case MK.pendulum: {
        const D = pendDims(m.vi);
        pos.set(m.ax, r.y + D.pivot, m.az);
        _qy.setFromAxisAngle(UP, m.yaw);
        _q2.setFromAxisAngle(AZ, r.jam ? 0 : pendulumAngle(m, t));
        q.copy(_qy).multiply(_q2);
        return;
      }
      case MK.drawbridge: {
        const a = r.jam ? 0 : bridgeAngle(m, t);
        const s = idx === 0 ? -1 : 1;
        const fx = Math.sin(m.yaw);
        const fz = Math.cos(m.yaw);
        pos.set(m.ax + fx * m.r * s, r.y, m.az + fz * m.r * s);
        _qy.setFromAxisAngle(UP, m.yaw);
        _q2.setFromAxisAngle(AX, -a);
        q.copy(_qy);
        if (s > 0) q.multiply(Q_FLIP);
        q.multiply(_q2);
        return;
      }
      case MK.mainspring: {
        const th = gearAngle(m, t);
        if (idx === 0) {
          pos.set(m.ax, r.y, m.az);
          q.setFromAxisAngle(UP, th * 0.25);
        } else {
          pos.set(m.ax, r.y + m.r * 0.95 + 5, m.az);
          q.setFromAxisAngle(UP, -th);
        }
        return;
      }
      case MK.orrery: {
        pos.set(m.ax, r.y, m.az);
        q.setFromAxisAngle(UP, gearAngle(m, t) * ORRERY_SPEED[idx] + idx * 2.1);
        return;
      }
      default:
        pos.set(m.ax, r.y, m.az);
        q.identity();
    }
  }

  // ─────────────────────────────── physics ───────────────────────────────

  private bodiesOf(m: Mech): number {
    switch (m.kind) {
      case MK.turntable:
      case MK.cogwheel:
      case MK.piston:
      case MK.pendulum:
        return 1;
      case MK.drawbridge:
        return 2;
      case MK.orrery:
        return 3;
      default:
        return 0;
    }
  }

  /** Records pinned into physics (a teleport onto them): key → performance.now() deadline. */
  private pins = new Map<string, number>();

  /** A pin is live (keep the system active while the teleport lands). */
  get pinned(): boolean {
    const now = performance.now();
    for (const t of this.pins.values()) if (t > now) return true;
    return false;
  }

  /**
   * A command is about to put the player on / next to this mechanism: activate, show it and build its bodies NOW
   * (kept for 12 s whatever the focus distance, so the car lands on the turntable, not in its pit).
   */
  prepare(r: Rec): void {
    this.setActive(true);
    if (!this.visible.includes(r)) this.visible.push(r);
    this.pins.set(r.m.key, performance.now() + 12000);
    if (!r.phys) this.buildPhys(r);
    this.refX = NaN;
  }

  private selectPhys(): void {
    const f = this.focusAbs();
    const lim = this.ctx.quality.level === 'low' ? CC.physDistLow : CC.physDist;
    const cand: Rec[] = [];
    const now = performance.now();
    for (const [k, t] of this.pins) if (t < now) this.pins.delete(k);
    for (const r of this.visible) {
      const x = r.roll ? r.roll.x : r.m.ax;
      const z = r.roll ? r.roll.z : r.m.az;
      r.fd = this.pins.has(r.m.key) ? 0 : len2(x - f.x, z - f.z) - Math.min(r.m.reach, 400);
      if (r.fd < lim && r.m.kind !== MK.road && !(r.fall && !r.fall.landed)) cand.push(r);
      else if (r.phys) this.dropPhys(r);
    }
    cand.sort((a, b) => a.fd - b.fd);
    let n = 0;
    for (const r of cand) {
      const b = this.bodiesOf(r.m);
      if (n + b > CC.maxBodies) {
        if (r.phys) this.dropPhys(r);
        continue;
      }
      n += b;
      if (!r.phys) this.buildPhys(r);
    }
    this.bodyCount = n;
    this.stats.bodies = n;
  }

  private kinematic(r: Rec, idx: number): RAPIER_T.RigidBody {
    const o = this.ctx.origin.offset;
    this.pose(r, idx, _p, _q);
    return this.ctx.physics.world.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(_p.x - o.x, _p.y, _p.z - o.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
  }

  private tag(c: RAPIER_T.Collider): RAPIER_T.Collider {
    this.ctx.physics.tag(c, { kind: 'building', material: 'metal', data: { clockwork: true } });
    return c;
  }

  /** A collider on a body (local offset / rotation). */
  private onBody(b: RAPIER_T.RigidBody, desc: RAPIER_T.ColliderDesc, friction = 0.8): RAPIER_T.Collider {
    desc.setCollisionGroups(groups(G.WORLD)).setFriction(friction).setRestitution(0.2);
    return this.tag(this.ctx.physics.world.createCollider(desc, b));
  }

  /** A parentless fixed cuboid at (u, v, y) in the mechanism frame (+ local yaw). */
  private fixedBox(r: Rec, u: number, v: number, y: number, hx: number, hy: number, hz: number, out: RAPIER_T.Collider[]): void {
    const m = r.m;
    const o = this.ctx.origin.offset;
    const sy = Math.sin(m.yaw);
    const cy = Math.cos(m.yaw);
    const x = m.ax + sy * u + cy * v - o.x;
    const z = m.az + cy * u - sy * v - o.z;
    _q.setFromAxisAngle(UP, m.yaw);
    const d = R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
    d.setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
    out.push(this.tag(this.ctx.physics.world.createCollider(d)));
  }

  private fixedCyl(r: Rec, y: number, hh: number, rad: number, out: RAPIER_T.Collider[]): void {
    const m = r.m;
    const o = this.ctx.origin.offset;
    const d = R.ColliderDesc.cylinder(hh, rad).setTranslation(m.ax - o.x, y, m.az - o.z);
    d.setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
    out.push(this.tag(this.ctx.physics.world.createCollider(d)));
  }

  private buildPhys(r: Rec): void {
    const m = r.m;
    const ph: Phys = { bodies: [], fixed: [], drive: [] };
    const addBody = (idx: number) => {
      const b = this.kinematic(r, idx);
      ph.bodies.push(b);
      ph.drive.push(idx);
      return b;
    };
    try {
      switch (m.kind) {
        case MK.turntable: {
          const b = addBody(0);
          const rad = m.r * (1 + addendum(m.vi) * 0.4);
          this.onBody(b, R.ColliderDesc.cylinder(CW.ttThick / 2, rad).setTranslation(0, -CW.ttThick / 2, 0), 1.0);
          break;
        }
        case MK.cogwheel: {
          const b = addBody(0);
          const add = addendum(m.vi);
          this.onBody(b, R.ColliderDesc.cylinder(m.h / 2, m.r * (1 - add * 1.15)), 0.9);
          const w = (Math.PI * 2) / m.vi;
          for (let k = 0; k < m.vi; k++) {
            const a = k * w;
            _q.setFromAxisAngle(UP, -a);
            this.onBody(b, R.ColliderDesc.cuboid(m.r * add * 1.1, m.h / 2, ((Math.PI * m.r) / m.vi) * 0.36).setTranslation(Math.cos(a) * m.r, 0, Math.sin(a) * m.r).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }), 0.9);
          }
          break;
        }
        case MK.piston: {
          const D = pistonDims(m.vi);
          const b = addBody(0);
          this.onBody(b, R.ColliderDesc.cylinder(D.headT / 2, D.r).setTranslation(0, D.headT / 2, 0));
          const lw = Math.max(3, D.r * 0.2);
          for (const su of [-1, 1]) for (const sv of [-1, 1]) this.fixedBox(r, su * D.leg, sv * D.leg, r.y + D.housingY / 2, lw / 2, D.housingY / 2, lw / 2, ph.fixed);
          this.fixedCyl(r, r.y + (D.housingY + D.top) / 2, (D.top - D.housingY) / 2, D.housingR + 0.5, ph.fixed);
          break;
        }
        case MK.pendulum: {
          const D = pendDims(m.vi);
          const b = addBody(0);
          if (r.snapped) this.onBody(b, R.ColliderDesc.cuboid(1.6, D.L * 0.31, 1.0).setTranslation(0, -D.L * 0.31, 0));
          else {
            this.onBody(b, R.ColliderDesc.cuboid(1.6, D.L / 2, 1.0).setTranslation(0, -D.L / 2, 0));
            this.onBody(b, R.ColliderDesc.cylinder(D.bobR * 0.33, D.bobR).setTranslation(0, -D.L, 0).setRotation({ x: Q_BOB.x, y: Q_BOB.y, z: Q_BOB.z, w: Q_BOB.w }));
          }
          const top = D.pivot + 10;
          for (const su of [-1, 1]) {
            for (const sv of [-1, 1]) this.fixedBox(r, su * D.D, sv * D.legV * 1.25, r.y + top / 2, 2.5 + D.legV * 0.25, top / 2, 2.5, ph.fixed);
            this.fixedBox(r, su * D.D, 0, r.y + top - 3, D.legV + 2.5, 3, 2.5, ph.fixed);
          }
          break;
        }
        case MK.drawbridge: {
          for (let k = 0; k < 2; k++) {
            const b = addBody(k);
            this.onBody(b, R.ColliderDesc.cuboid(CW.roadHalf, 1.5, m.r / 2).setTranslation(0, -1.5, m.r / 2), 0.9);
          }
          const v = CW.roadHalf + 6;
          for (const su of [-1, 1]) {
            for (const sv of [-1, 1]) this.fixedBox(r, su * (m.r + 8), sv * v, r.y + 14, 4, 14, 4, ph.fixed);
            this.fixedBox(r, su * (m.r + 8), 0, r.y + 26, v + 4, 2, 2.5, ph.fixed);
          }
          break;
        }
        case MK.clock: {
          const H = m.r;
          const F = r.fall;
          if (F) {
            if (!F.landed) break;
            // lying on its side along the fall direction
            const hw = 0.085 * H;
            const o = this.ctx.origin.offset;
            const cx = m.ax + F.fx * (hw + H * 0.5) - o.x;
            const cz = m.az + F.fz * (hw + H * 0.5) - o.z;
            _q.setFromAxisAngle(UP, Math.atan2(F.fx, F.fz));
            const d = R.ColliderDesc.cuboid(H * 0.08, H * 0.08, H * 0.5).setTranslation(cx, r.y + H * 0.05, cz).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
            d.setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
            ph.fixed.push(this.tag(this.ctx.physics.world.createCollider(d)));
            break;
          }
          this.fixedBox(r, 0, 0, r.y + 0.052 * H + 0.34 * H, 0.07 * H, 0.34 * H, 0.07 * H, ph.fixed);
          this.fixedBox(r, 0, 0, r.y + 0.81 * H, 0.088 * H, 0.09 * H, 0.088 * H, ph.fixed);
          this.fixedBox(r, 0, 0, r.y + 0.94 * H, 0.08 * H, 0.05 * H, 0.08 * H, ph.fixed);
          break;
        }
        case MK.mainspring:
          this.fixedCyl(r, r.y + m.r * 0.475, m.r * 0.475, m.r * 0.32, ph.fixed);
          break;
        case MK.orrery: {
          this.fixedCyl(r, r.y + 75, 75, 12, ph.fixed);
          for (let k = 0; k < ORRERY_ARMS.length; k++) {
            const A = ORRERY_ARMS[k];
            const b = addBody(k);
            this.onBody(b, R.ColliderDesc.cuboid(A.reach / 2, 1.6, 1.6).setTranslation(A.reach / 2, A.y, 0));
            this.onBody(b, R.ColliderDesc.ball(A.r).setTranslation(A.reach, A.y + A.r + 2, 0));
          }
          break;
        }
      }
    } catch (err) {
      console.warn('[clockwork] physics build failed', err);
    }
    r.phys = ph;
    let n = 0;
    for (const b of ph.bodies) n += b.numColliders();
    this.stats.colliders += n + ph.fixed.length;
  }

  dropPhys(r: Rec): void {
    const ph = r.phys;
    if (!ph) return;
    let n = ph.fixed.length;
    for (const b of ph.bodies) {
      n += b.numColliders();
      this.ctx.physics.removeBody(b);
    }
    for (const c of ph.fixed) this.ctx.physics.removeCollider(c);
    this.stats.colliders = Math.max(0, this.stats.colliders - n);
    r.phys = null;
  }

  /** Fixed step: advance the clock, drive the kinematic bodies, run the crush rule. */
  fixedUpdate(dt: number): void {
    this.T += dt * Math.max(0, CC.gearSpeed);
    if (!this.active) return;
    const o = this.ctx.origin.offset;
    for (const r of this.visible) {
      const ph = r.phys;
      if (!ph) continue;
      for (let k = 0; k < ph.bodies.length; k++) {
        const b = ph.bodies[k];
        this.pose(r, ph.drive[k], _p, _q);
        _c.x = _p.x - o.x;
        _c.y = _p.y;
        _c.z = _p.z - o.z;
        b.setNextKinematicTranslation(_c);
        _rot.x = _q.x;
        _rot.y = _q.y;
        _rot.z = _q.z;
        _rot.w = _q.w;
        b.setNextKinematicRotation(_rot);
      }
      r.hitT += dt;
      if (r.m.kind === MK.turntable) this.rideStep(r, dt);
      else if (r.m.kind === MK.piston) this.pistonStep(r);
      else if (r.m.kind === MK.pendulum) this.bobStep(r);
      else if (r.m.kind === MK.cogwheel && !r.roll) this.slotStep(r);
    }
    // forget old crush marks
    if (this.crushed.size > 64) this.crushed.clear();
  }

  private shape(key: string, make: () => RAPIER_T.Shape): RAPIER_T.Shape {
    let s = this.shapes.get(key);
    if (!s) {
      s = make();
      this.shapes.set(key, s);
    }
    return s;
  }

  /** Dynamic bodies in a shape (LOCAL centre): fills qBody / qN, wakes kinematic traffic. */
  private query(x: number, y: number, z: number, q: { x: number; y: number; z: number; w: number }, shape: RAPIER_T.Shape, reach: number): number {
    qN = 0;
    qWakeN = 0;
    try {
      this.ctx.physicsBudget?.thawNear?.(x, y, z, reach);
    } catch {
      /* optional */
    }
    _c.x = x;
    _c.y = y;
    _c.z = z;
    try {
      this.ctx.physics.world.intersectionsWithShape(_c, q, shape, qVisit, undefined, groups(G.ALL, G.PLAYER | G.PARKED | G.PROP | G.NPC | G.DEBRIS | G.PLANE));
    } catch {
      return 0;
    }
    const traffic = (this.ctx.features as unknown as { traffic?: { wake?(h: number): void } }).traffic;
    for (let k = 0; k < qWakeN; k++) traffic?.wake?.(qWake[k]);
    return qN;
  }

  /**
   * Riding a turntable: dynamic bodies on the disc that move slower than `rideSlip` relative to its surface are carried
   * (horizontal velocity eased toward ω × r, yaw rate toward ω); faster ones (a car driving off) keep their own motion,
   * so the rim flings them. Rapier's vehicle friction on the kinematic disc does the rest.
   */
  private rideStep(r: Rec, dt: number): void {
    const m = r.m;
    const w = m.speed * this.speedMul(m);
    if (Math.abs(w) < 1e-4) return;
    const o = this.ctx.origin.offset;
    const tip = tipRadius(m);
    const shape = this.shape(`ride${Math.round(tip)}`, () => new R.Cylinder(1.6, tip));
    const cx = m.ax - o.x;
    const cz = m.az - o.z;
    const n = this.query(cx, r.y + 0.25 + 1.6, cz, ROT0, shape, tip + 3);
    if (!n) return;
    const k = 1 - Math.exp(-CC.rideGrip * dt);
    for (let i = 0; i < n; i++) {
      const b = this.ctx.physics.world.getRigidBody(qBody[i]);
      if (!b) continue;
      const p = b.translation(_bt);
      const rx = p.x - cx;
      const rz = p.z - cz;
      // surface velocity of the disc under the body: ω ŷ × r
      const sx = w * rz;
      const sz = -w * rx;
      const lv = b.linvel(_lv);
      const ex = lv.x - sx;
      const ez = lv.z - sz;
      if (ex * ex + ez * ez > CC.rideSlip * CC.rideSlip) continue;
      _lv.x = lv.x - ex * k;
      _lv.y = lv.y;
      _lv.z = lv.z - ez * k;
      b.setLinvel(_lv, true);
      const av = b.angvel(_c);
      _c.x = av.x;
      _c.y = av.y + (w - av.y) * k;
      _c.z = av.z;
      b.setAngvel(_c, true);
    }
  }

  /** The piston crush rule: bodies under the head in its last metres, once per body per stroke. */
  private pistonStep(r: Rec): void {
    const m = r.m;
    const lift = this.liftOf(r);
    const was = r.lastLift;
    r.lastLift = lift;
    if (lift > was + 0.5 && was < 0.5) r.stroke++;
    const o = this.ctx.origin.offset;
    if (was > 0.3 && lift <= 0.3) {
      _v.set(m.ax - o.x, r.y + 0.5, m.az - o.z);
      this.onPistonDown?.(r, _v);
    }
    if (lift > 1.9 || lift > was + 0.05) return;
    const D = pistonDims(m.vi);
    const shape = this.shape(`pc${m.vi}`, () => new R.Cylinder(1.6, D.r * 0.92));
    const n = this.query(m.ax - o.x, r.y + 1.8, m.az - o.z, ROT0, shape, D.r + 4);
    for (let k = 0; k < n; k++) {
      const h = qBody[k];
      const key = (r.m.id % 100000) * 1000 + (r.stroke % 1000);
      const prevKey = this.crushed.get(h);
      if (prevKey === key) continue;
      this.crushed.set(h, key);
      const b = this.ctx.physics.world.getRigidBody(h);
      if (!b) continue;
      const t = b.translation(_bt);
      this.crush(r, t.x, t.y, t.z, 'piston');
      // squeeze it out sideways so the head does not tunnel it into the ground
      const dx = t.x - (m.ax - o.x);
      const dz = t.z - (m.az - o.z);
      const l = Math.max(0.5, len2(dx, dz));
      const lv = b.linvel(_lv);
      _lv.x = lv.x + (dx / l) * 9;
      _lv.y = Math.min(lv.y, 0);
      _lv.z = lv.z + (dz / l) * 9;
      b.setLinvel(_lv, true);
    }
  }

  /** A pendulum bob sweeping low: hits what it passes through (D01 by bob speed). */
  private bobStep(r: Rec): void {
    if (r.jam || r.snapped) return;
    const m = r.m;
    const t = this.timeOf(m);
    const a = pendulumAngle(m, t);
    const prev = r.lastAng;
    r.lastAng = a;
    const D = pendDims(m.vi);
    const o = this.ctx.origin.offset;
    // bottom pass (sound / director)
    if ((prev < 0 && a >= 0) || (prev > 0 && a <= 0)) {
      const sp = ((Math.PI * 2) / m.period) * CW.swing * D.L * this.speedMul(m);
      _v.set(m.ax - o.x, r.y + D.bobR + CW.bobClear, m.az - o.z);
      this.onBobPass?.(r, _v, sp);
    }
    if (Math.abs(a) > 0.4 || r.hitT < 0.25) return;
    // bob centre: pivot + rotated (0, −L, 0)
    const sx = Math.cos(m.yaw);
    const sz = -Math.sin(m.yaw);
    const bx = m.ax + sx * Math.sin(a) * D.L;
    const bz = m.az + sz * Math.sin(a) * D.L;
    const by = r.y + D.pivot - Math.cos(a) * D.L;
    const shape = this.shape(`bob${m.vi}`, () => new R.Ball(D.bobR + 2));
    const n = this.query(bx - o.x, by, bz - o.z, ROT0, shape, D.bobR + 6);
    if (!n) return;
    const omega = ((Math.PI * 2) / m.period) * CW.swing * Math.cos(((Math.PI * 2) * (t + m.phase)) / m.period) * this.speedMul(m);
    const speed = Math.abs(omega * D.L);
    const dir = Math.sign(omega) || 1;
    for (let k = 0; k < n; k++) {
      const b = this.ctx.physics.world.getRigidBody(qBody[k]);
      if (!b) continue;
      const p = b.translation(_bt);
      r.hitT = 0;
      this.stats.hits++;
      const dmg = this.ctx.damage;
      _v.set(p.x, p.y, p.z);
      _w.set(sx * dir, 0.25, sz * dir).normalize();
      dmg?.apply({ position: _v, radius: 4, impulse: CC.bobImpulse * speed, kind: 'impact', source: 'clockwork.pendulum', sourceRef: CLOCK_OWNER, dir: _w, velocity: _w.clone().multiplyScalar(speed) });
      // the swat: the body leaves with the bob's speed (and a lift)
      const lv = b.linvel(_lv);
      _lv.x = lv.x * 0.3 + sx * dir * speed * 1.05;
      _lv.y = Math.max(lv.y, speed * 0.32);
      _lv.z = lv.z * 0.3 + sz * dir * speed * 1.05;
      b.setLinvel(_lv, true);
      this.onCrush?.(r, _v, 'pendulum');
    }
  }

  /** A body down in a cogwheel slot near the turning rim gets ground (every 0.3 s). */
  private slotStep(r: Rec): void {
    if (r.hitT < 0.3) return;
    const m = r.m;
    const o = this.ctx.origin.offset;
    const half = m.h / 2 + CW.slotPad;
    const tip = tipRadius(m);
    const shape = this.shape(`slot${Math.round(half)}_${Math.round(tip)}`, () => new R.Cuboid(tip, tip / 2, half));
    _q.setFromAxisAngle(UP, m.yaw - Math.PI / 2);
    const rq = { x: _q.x, y: _q.y, z: _q.z, w: _q.w };
    const n = this.query(m.ax - o.x, r.y - tip / 2 - 2, m.az - o.z, rq, shape, tip + 10);
    if (!n) return;
    r.hitT = 0;
    for (let k = 0; k < n; k++) {
      const b = this.ctx.physics.world.getRigidBody(qBody[k]);
      if (!b) continue;
      const p = b.translation(_bt);
      // near the rim only (distance from the axle ≈ the tip radius)
      const dx = p.x - (m.ax - o.x);
      const dy = p.y - r.y;
      const dz = p.z - (m.az - o.z);
      const dd = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dd < tip - 14 || dd > tip + 6) continue;
      _v.set(p.x, p.y, p.z);
      this.ctx.damage?.apply({ position: _v, radius: 3, impulse: CC.crushImpulse * 0.25, kind: 'crush', source: 'clockwork.cogwheel', sourceRef: CLOCK_OWNER });
      // the teeth carry it up and fling it out
      const lv = b.linvel(_lv);
      _lv.x = lv.x * 0.5;
      _lv.y = Math.max(lv.y, 10 + Math.abs(m.speed) * tip * this.speedMul(m));
      _lv.z = lv.z * 0.5;
      b.setLinvel(_lv, true);
      this.onCrush?.(r, _v, 'cogwheel');
    }
  }

  /** The D01 crush (piston): impact radius 4, impulse 6e5, downwards. */
  crush(r: Rec, x: number, y: number, z: number, what: string): void {
    this.stats.crushes++;
    _v.set(x, y, z);
    _w.set(0, -1, 0);
    this.ctx.damage?.apply({ position: _v, radius: CC.crushRadius, impulse: CC.crushImpulse, kind: 'impact', source: `clockwork.${what}`, sourceRef: CLOCK_OWNER, dir: _w });
    this.ctx.events.emit('clockwork.crush', { kind: what, position: _v.clone(), key: r.m.key });
    this.onCrush?.(r, _v, what);
  }

  /** Current speed multiplier of a mechanism (gear speed × overclock), for the show. */
  speedMul(m: Mech): number {
    const root = m.master ? rootOf(m) : m;
    if (this.frozen.has(root.key)) return 0;
    return Math.max(0, CC.gearSpeed) * (this.mulOf?.(root.key) ?? 1);
  }

  /** Overclock multiplier lookup (set by the overclock module). */
  mulOf: ((key: string) => number) | null = null;

  // ─────────────────────────────── queries ───────────────────────────────

  /** Nearest accepted, visible record (ABSOLUTE point) matching pred, within maxD. */
  nearest(x: number, z: number, maxD: number, pred?: (r: Rec) => boolean): Rec | null {
    let best: Rec | null = null;
    let bd = maxD;
    for (const r of this.recs.values()) {
      if (r.ok !== 1) continue;
      if (pred && !pred(r)) continue;
      const d = len2(r.m.ax - x, r.m.az - z);
      if (d < bd) {
        bd = d;
        best = r;
      }
    }
    return best;
  }

  /**
   * Synchronous search of the lattices around an ABSOLUTE point for an accepted mechanism (commands / places): rings
   * of cells nearest first, ≤ budget cells. Accepted records are kept (they show on arrival).
   */
  findSync(x: number, z: number, maxD: number, pred: (m: Mech) => boolean, landmarks: boolean, budget = 120): Rec | null {
    return drain(this.findJob(x, z, maxD, pred, landmarks, budget));
  }

  /** findSync as steps (yield after every lattice cell): the lazy places search (ASK-T1-mxr31e5j). */
  *findJob(x: number, z: number, maxD: number, pred: (m: Mech) => boolean, landmarks: boolean, budget = 120): Generator<void, Rec | null, void> {
    const seed = CONFIG.game.seed;
    const C = landmarks ? CW.lmCell : CW.cell;
    const ci = Math.floor(x / C);
    const cj = Math.floor(z / C);
    const R0 = Math.ceil(maxD / C);
    let best: Rec | null = null;
    let bd = maxD;
    let used = 0;
    for (let ring = 0; ring <= R0 && used < budget; ring++) {
      if (best && (ring - 1) * C > bd) break;
      for (let i = ci - ring; i <= ci + ring; i++) {
        for (let j = cj - ring; j <= cj + ring; j++) {
          if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== ring) continue;
          if (++used > budget) break;
          const mechs = landmarks ? landmarkAt(i, j, seed).mechs : cellMechs(i, j, seed);
          let warmed = false;
          for (const m of mechs) {
            if (!pred(m)) continue;
            const d = len2(m.ax - x, m.az - z);
            if (d >= bd) continue;
            // ASK-T1-mxr5wql0: a cold far ground probe (groundOf) warms its highway region in slices first
            if ((landmarks || !warmed) && this.wouldAccept(m)) {
              warmed = true;
              yield* this.warmFor(landmarks, i, j, m);
            }
            this.consider(m);
            const r = this.recs.get(m.key);
            if (r && r.ok === 1) {
              bd = d;
              best = r;
            }
          }
          yield;
        }
      }
    }
    return best;
  }

  /** Seconds until the nearest pendulum bob sweeps the road / piston head is down (for timing shots). */
  nextDown(x: number, z: number): { kind: string; key: string; s: number; d: number } | null {
    const r = this.nearest(x, z, 3000, (q) => q.m.kind === MK.pendulum || q.m.kind === MK.piston);
    if (!r) return null;
    const m = r.m;
    const t = this.timeOf(m);
    const mul = Math.max(0.05, this.speedMul(m));
    const s = m.kind === MK.pendulum ? pendulumDownIn(m, t) : pistonDownIn(m, t);
    return { kind: m.kind === MK.pendulum ? 'pendulum' : 'piston', key: m.key, s: s / mul, d: len2(m.ax - x, m.az - z) };
  }

  dispose(): void {
    for (const h of this.towerHandles.values()) h.unregister();
    this.towerHandles.clear();
    this.ctx.tasks.cancel(NAME);
    for (const r of this.recs.values()) this.dropPhys(r);
    if (!this.ready) return;
    this.staticMesh.removeFromParent();
    this.movingMesh.removeFromParent();
    this.staticMesh.dispose();
    this.movingMesh.dispose();
    this.material.dispose();
    disposeKit(this.kit);
    this.recs.clear();
    this.visible.length = 0;
  }
}

void _m2;
void _e;
