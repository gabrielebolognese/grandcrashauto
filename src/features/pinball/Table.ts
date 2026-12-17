import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { ConvexGeometry } from 'three/examples/jsm/geometries/ConvexGeometry.js';
import { CONFIG } from '../../config';
import { G, groups } from '../../core/Physics';
import { libMaterial, sharedBasic, sharedStandard } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle, DestructiblePart } from '../damage/types';
import type { GlassPaneGroup, PaneDef } from '../glass/types';
import type { FleetVehicleHandle } from '../fleet/types';
import { Board } from './Board';
import { PINBALL } from './config';
import { FarLod } from './Far';
import { basis, Geo, type Range } from './geo';
import {
  ARC_Z, BACKBOX, bumpers, CANOPY, CHUTE, flippers, HALF_W, inDrain, inLane, inTable, LANE_U0, LANE_U1, LANES, LEG_U, LEG_Z, loop, NSEC, PIT, PLUNGER,
  ramps, SEC_EDGES, secMid, secOf, slings, spinner, targets, walls, X, Z0, Z_TOP,
  type BumperDef, type FlipperDef, type LoopDef, type RampDef, type SlingDef, type SpinnerDef, type TargetDef,
} from './layout';
import { PER_SLOT, SEC_HIDDEN, SEC_STATIC, SEC_UNIFORM, secMaterial } from './materials';

/**
 * T6-N06 · one Pinball Valley table: a 1 600 × 700 m playfield tilted 6.5° on steel legs. ABSOLUTE frame
 * {ax, ay, az, yaw} = the bottom-centre of the playfield surface; the root group is a top-level scene child (core
 * shifts it), the deck child carries the tilt. Statics = 3 merged meshes (vertex colours, chrome, neon) moved per
 * section by the section shader; 6 section bodies (Fixed, colliders attached) turn Dynamic in the TILT collapse.
 * Flippers are kinematic bodies (targets from the shifted root each step); bumpers / slings / targets / spinner /
 * ramps / loop / drains are distance tests against the BALLS only (the player car + multiball cars), never a scan.
 */

export interface TableFrame { ax: number; ay: number; az: number; yaw: number }

export interface Ball {
  body: RAPIER.RigidBody;
  player: boolean;
  fleet: FleetVehicleHandle | null;
  mass: number;
  /** Deck coordinates + velocity this step (filled by the table that owns the ball). */
  readonly d: THREE.Vector3;
  readonly dv: THREE.Vector3;
  on: Table | null;
  drainT: number;
  swat: number;
  laneT: number;
  /** N06-b: deck velocity we left last step (glide), glide time left (s). */
  readonly pv: THREE.Vector3;
  glide: number;
  /** N06-b rail ride: -1 none, 0/1 ramps, 2 loop; arc length, speed, nose sign, last commanded deck velocity. */
  rail: number;
  railS: number;
  railV: number;
  railSign: number;
  railCd: number;
  readonly cmd: THREE.Vector3;
}

export function newBall(body: RAPIER.RigidBody, player: boolean, fleet: FleetVehicleHandle | null, mass: number): Ball {
  return {
    body, player, fleet, mass, d: new THREE.Vector3(), dv: new THREE.Vector3(), on: null, drainT: 0, swat: 0, laneT: 0,
    pv: new THREE.Vector3(), glide: 0, rail: -1, railS: 0, railV: 0, railSign: 1, railCd: 0, cmd: new THREE.Vector3(),
  };
}

/** N06-b: collision bit of the section colliders, only the collapse ground guard filters it (cars never touch it). */
const G_PINSEC = 1 << 13;

export type HitKind = 'bumper' | 'sling' | 'target' | 'bank' | 'spinner' | 'ramp' | 'loop' | 'flip' | 'drain' | 'plunger' | 'lane' | 'lanes';

export interface TableHost {
  hit(t: Table, kind: HitKind, ball: Ball | null, i: number, pos: THREE.Vector3): void;
  broke(t: Table, what: string, pos: THREE.Vector3): void;
  collapsed(t: Table, phase: 'start' | 'snap' | 'land' | 'done'): void;
  /** D01 restore of the handle: rebuild the table. */
  restore(t: Table): void;
}

/** D01 part ids. */
export const PART = { bumper: 0, flipper: 5, sling: 8, target: 10, ramp: 15, loop: 17, spinner: 18, backbox: 19, leg: 20 } as const;
const NPARTS = PART.leg + LEG_Z.length * 2;

const TILT_COLOR = {
  field: 0x1b2350, field2: 0x232c63, lane: 0x2b3a7a, line: 0x5cc8d6, cream: 0xfff4e0, coral: 0xff7a6b, butter: 0xffe39a,
  mint: 0x9ee0c8, lilac: 0xb8a6e8, aqua: 0x5cc8d6, peach: 0xffb38a, steel: 0x3a3f4a, dark: 0x14182a, black: 0x101114,
  chrome: 0xd8dde4, gold: 0xf2c230, rubber: 0x1d1e22, white: 0xf4f1ea,
};

const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _n = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _rv = new RAPIER.Vector3(0, 0, 0);
const _rq = new RAPIER.Quaternion(0, 0, 0, 1);
const AX_X = new THREE.Vector3(1, 0, 0);
const AX_Y = new THREE.Vector3(0, 1, 0);
const AX_Z = new THREE.Vector3(0, 0, 1);

interface Section { body: RAPIER.RigidBody | null; z: number; dyn: boolean; at: number; vy: number; landed: boolean; stopped: boolean }
interface Flip { def: FlipperDef; body: RAPIER.RigidBody | null; a: number; prevA: number; held: boolean; dead: boolean; detached: boolean; cmdHold: number }
interface Leg { top: THREE.Vector3; base: number; h: number; col: RAPIER.Collider | null; bend: number; bendT: number; dead: boolean; dirX: number; backbox: boolean }

export class Table {
  readonly root = new THREE.Group();
  readonly deck = new THREE.Group();
  /** Deck → LOCAL world (rest pose, no shake). */
  readonly M = new THREE.Matrix4();
  readonly Minv = new THREE.Matrix4();
  readonly q = new THREE.Quaternion();
  readonly qInv = new THREE.Quaternion();
  readonly tilt: number;
  readonly sections: Section[] = [];
  readonly flips: Flip[] = [];
  readonly bumperDefs: BumperDef[];
  readonly slingDefs: SlingDef[];
  readonly targetDefs: TargetDef[];
  readonly rampDefs: RampDef[];
  readonly loopDef: LoopDef;
  readonly spinDef: SpinnerDef;
  readonly targetUp: boolean[] = [];
  readonly dead = new Uint8Array(NPARTS);
  private legs: Leg[] = [];
  private meshes: THREE.Mesh[] = [];
  private ranges: Map<number, Range[]>[] = [];
  private flipMesh: THREE.InstancedMesh | null = null;
  private movers: THREE.InstancedMesh | null = null;
  private flashes: THREE.InstancedMesh | null = null;
  private legMesh: THREE.InstancedMesh | null = null;
  board: Board | null = null;
  private elCols = new Map<number, RAPIER.Collider[]>();
  private targetCols: (RAPIER.Collider | null)[] = [];
  private canopy: GlassPaneGroup | null = null;
  private handle: DestructibleHandle | null = null;
  private joints: (RAPIER.ImpulseJoint | null)[] = [];
  private jointAt: number[] = [];
  private flash = new Float32Array(5);
  private bumpCd = new Float32Array(5);
  private slingCd = new Float32Array(2);
  private rampCd = new Float32Array(2);
  private loopCd = 0;
  private spinA = 0;
  private spinW = 0;
  private spinAcc = 0;
  private plungerPull = 0;
  private targetDrop = new Float32Array(5);
  private shakeT = 0;
  private shakeK = 0;
  /** ≥ 0 while the TILT collapse runs (game s). */
  collapseT = -1;
  collapsed = false;
  built = false;
  jackpotLit = false;
  private landedFirst = false;
  private seed: number;
  /** N06-b: near-only objects in root space (legs, board) + the far LOD (> 2 km). */
  private readonly near = new THREE.Group();
  private far: FarLod | null = null;
  farOn = true;
  /** Gravity in deck space (m/s²), from syncFrame. */
  private readonly gDeck = new THREE.Vector3();
  /** Rail paths: dense ramp polylines (deck) + cumulative lengths; the loop length. */
  private rampPath: THREE.Vector3[][] = [];
  private rampCum: Float32Array[] = [];
  private loopLen = 0;
  /** Rollover lanes: lit flags, per-lane cooldown, blink after a full set (s), lamp mesh. */
  readonly lanesLit = [false, false, false];
  private laneCd = new Float32Array(3);
  private laneBlink = 0;
  private lamps: THREE.InstancedMesh | null = null;
  private lampT = 0;
  /** Collapse ground guard: ABSOLUTE grid sampled after the build (sliced), the collider at the collapse. */
  private guard: { cx: number; cz: number; n: number; cell: number; h: Float32Array; next: number } | null = null;
  private guardCol: RAPIER.Collider | null = null;

  constructor(readonly ctx: GameContext, readonly f: TableFrame, readonly slot: number, private host: TableHost) {
    this.tilt = (PINBALL.tiltDeg * Math.PI) / 180;
    this.root.name = `pinball.table${slot}`;
    this.root.userData.owner = 'pinball';
    this.deck.name = 'pinball.deck';
    this.root.add(this.deck);
    this.near.name = 'pinball.near';
    this.root.add(this.near);
    this.deck.rotation.x = -this.tilt;
    const off = ctx.origin.offset;
    this.root.position.set(f.ax - off.x, f.ay, f.az - off.z);
    this.root.rotation.y = f.yaw;
    this.bumperDefs = bumpers(PINBALL.bumper.radius);
    this.slingDefs = slings();
    this.targetDefs = targets();
    this.rampDefs = ramps();
    this.loopDef = loop();
    this.spinDef = spinner();
    for (let i = 0; i < 5; i++) this.targetUp.push(true);
    this.seed = (Math.abs(Math.round(f.ax * 7 + f.az * 13)) % 100000) + 1;
    this.syncFrame();
    // rail paths (pure deck data)
    for (const r of this.rampDefs) {
      const curve = new THREE.CatmullRomCurve3(r.pts.map((q) => new THREE.Vector3(q.x, q.y, q.z)), false, 'centripetal');
      const pts = curve.getSpacedPoints(64);
      const cum = new Float32Array(pts.length);
      for (let i = 1; i < pts.length; i++) cum[i] = cum[i - 1] + pts[i].distanceTo(pts[i - 1]);
      this.rampPath.push(pts);
      this.rampCum.push(cum);
    }
    this.loopLen = Math.sqrt((Math.PI * 2 * this.loopDef.r) ** 2 + this.loopDef.shift ** 2);
    this.deck.visible = false;
    this.near.visible = false;
  }

  private rnd(): number {
    this.seed = (this.seed * 16807) % 2147483647;
    return this.seed / 2147483647;
  }

  /** Recompute M / q from the (core-shifted) root position. */
  syncFrame(): void {
    _q.setFromAxisAngle(AX_Y, this.f.yaw);
    _q2.setFromAxisAngle(AX_X, -this.tilt);
    this.q.copy(_q).multiply(_q2);
    this.qInv.copy(this.q).invert();
    this.M.compose(this.root.position, this.q, _s.set(1, 1, 1));
    this.Minv.copy(this.M).invert();
    this.gDeck.set(0, -Math.abs(CONFIG.physics.gravity), 0).applyQuaternion(this.qInv);
  }

  toWorld(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x, y, z).applyMatrix4(this.M);
  }
  toDeck(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(p).applyMatrix4(this.Minv);
  }
  dirToWorld(v: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(v).applyQuaternion(this.q);
  }
  dirToDeck(v: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(v).applyQuaternion(this.qInv);
  }

  get standing(): boolean {
    return this.collapseT < 0 && !this.collapsed;
  }

  /** Plunger rest pose (LOCAL position + the table quaternion). */
  plungerPose(out: THREE.Vector3): THREE.Vector3 {
    return this.toWorld(PLUNGER.x, 1.2, PLUNGER.z, out);
  }

  // ─────────────────────────────── build (sliced by the caller) ───────────────────────────────
  /** Step i of the build; returns true when done. */
  buildStep(i: number): boolean {
    if (i === 0) this.buildFar();
    else if (i === 1) this.buildStatics();
    else if (i === 2) this.buildMovers();
    else if (i === 3) this.buildLegs();
    else if (i === 4) this.buildBodies();
    else if (i === 5) this.buildFlippers();
    else {
      this.buildExtras();
      this.built = true;
      this.startGuardSampling();
      return true;
    }
    return false;
  }

  /** N06-b · the far LOD first: the table stands in the landscape at once while the rest builds in slices. */
  private buildFar(): void {
    if (this.far) return;
    this.far = new FarLod(this.ctx, this.f);
    // same frame as the root (which may have been shifted since the constructor)
    this.far.root.position.copy(this.root.position);
    this.ctx.engine.scene.add(this.far.root);
    this.updateLod(true);
  }

  /** Near / far switch (hysteresis); a falling table is always near. */
  private updateLod(force = false): void {
    const far = this.far;
    let on: boolean;
    if (!this.built) on = true;
    else if (!this.standing) on = false;
    else {
      this.toWorld(0, 0, 780, _p);
      const d2 = this.ctx.engine.camera.position.distanceToSquared(_p);
      const L = PINBALL.lod;
      const lim = this.farOn ? L.far - L.hyst : L.far + L.hyst;
      on = d2 > lim * lim;
    }
    if (!far) on = false;
    if (on === this.farOn && !force) return;
    this.farOn = on;
    this.deck.visible = !on;
    this.near.visible = !on;
    if (far) far.visible = on;
  }

  private buildStatics(): void {
    const vc = new Geo(), ch = new Geo(), ne = new Geo();
    const C = TILT_COLOR;
    const base = this.slot * PER_SLOT;
    const setSec = (k: number) => (vc.s = ch.s = ne.s = base + k);
    // ── playfield slab per section (+ the drain pit in section 0)
    for (let k = 0; k < NSEC; k++) {
      setSec(k);
      const z0 = SEC_EDGES[k], z1 = Math.min(SEC_EDGES[k + 1], k === NSEC - 1 ? Z_TOP + 20 : SEC_EDGES[k + 1]);
      if (k === 0) {
        const hx = (HALF_W - PIT.u1) / 2;
        vc.box(HALF_W - hx, -3, (z0 + z1) / 2, hx, 3, (z1 - z0) / 2, C.field);
        vc.box(-HALF_W + hx, -3, (z0 + z1) / 2, hx, 3, (z1 - z0) / 2, C.field);
        vc.box(0, -3, (PIT.z1 + z1) / 2, PIT.u1, 3, (z1 - PIT.z1) / 2, C.field);
        // the pit (30 m deep) and its glowing rim
        const d = PINBALL.drain.pitDepth;
        vc.box(0, -d - 1, (PIT.z0 + PIT.z1) / 2, PIT.u1, 1, (PIT.z1 - PIT.z0) / 2, C.dark);
        ch.box(PIT.u1 + 1, -d / 2, (PIT.z0 + PIT.z1) / 2, 1, d / 2, (PIT.z1 - PIT.z0) / 2, C.steel);
        ch.box(-PIT.u1 - 1, -d / 2, (PIT.z0 + PIT.z1) / 2, 1, d / 2, (PIT.z1 - PIT.z0) / 2, C.steel);
        ch.box(0, -d / 2, PIT.z1 + 1, PIT.u1, d / 2, 1, C.steel);
        ch.box(0, -d / 2, PIT.z0 - 1, PIT.u1, d / 2, 1, C.steel);
        ne.box(0, 0.4, PIT.z1 + 1.5, PIT.u1, 0.4, 0.6, C.coral, 0, 63, 2.2);
        ne.box(PIT.u1 + 1.5, 0.4, (PIT.z0 + PIT.z1) / 2, 0.6, 0.4, (PIT.z1 - PIT.z0) / 2, C.coral, 0, 63, 2.2);
        ne.box(-PIT.u1 - 1.5, 0.4, (PIT.z0 + PIT.z1) / 2, 0.6, 0.4, (PIT.z1 - PIT.z0) / 2, C.coral, 0, 63, 2.2);
      } else vc.box(0, -3, (z0 + z1) / 2, HALF_W, 3, (z1 - z0) / 2, k % 2 ? C.field2 : C.field);
      // cross beam under the slab at each leg pair + longitudinal girders
      for (const lz of LEG_Z) if (secOf(lz) === k) ch.box(0, -10, lz, LEG_U + 6, 4, 4, C.steel);
      ch.box(LEG_U, -9, (z0 + z1) / 2, 3, 3, (z1 - z0) / 2, C.steel);
      ch.box(-LEG_U, -9, (z0 + z1) / 2, 3, 3, (z1 - z0) / 2, C.steel);
    }
    // ── walls (chrome rails), split per section
    let wi = 0;
    for (const wd of walls()) {
      for (const [ax, az, bx, bz] of wallPieces(wd)) {
        setSec(secOf((az + bz) / 2));
        const g = wd.chrome ? ch : vc;
        g.beam(ax, wd.h / 2, az, bx, wd.h / 2, bz, wd.t / 2, wd.h / 2, wd.chrome ? C.chrome : C.cream);
        ne.beam(ax, wd.h + 0.4, az, bx, wd.h + 0.4, bz, 0.5, 0.4, wi++ % 2 ? C.lilac : C.aqua, 2.2);
      }
    }
    // ── art: lanes, arrows, the CRASH VALLEY lettering, the mascot, inserts
    setSec(secOf(400));
    this.lettering(vc, 'CRASH VALLEY', 0, 372, 4.2, C.butter);
    setSec(secOf(620));
    this.mascotArt(vc, ne, X(-20), 640);
    // arrows toward the ramps, the targets and the loop
    const arrow = (u: number, z: number, color: number, k = 1) => {
      setSec(secOf(z));
      const x = X(u);
      vc.tri(x - 10 * k, z, x + 10 * k, z, x, z + 18 * k, 0.06, color);
      ne.tri(x - 5 * k, z + 2, x + 5 * k, z + 2, x, z + 11 * k, 0.1, color, 1.8);
    };
    arrow(-190, 420, C.coral);
    arrow(150, 450, C.aqua);
    arrow(0, 760, C.butter);
    arrow(222, 940, C.mint);
    arrow(-150, 1000, C.lilac);
    // inlane stripes
    setSec(0);
    for (let i = 0; i < 8; i++) {
      vc.quad(X(-200 + i * 4), 0.05, 150 + i * 14, 2, 5, i % 2 ? C.cream : C.coral, 0.75);
      vc.quad(X(200 - i * 4), 0.05, 150 + i * 14, 2, 5, i % 2 ? C.cream : C.aqua, -0.75);
    }
    // plunger lane: chevrons up the lane
    for (let z = Z0 + 120; z < 1150; z += 90) {
      setSec(secOf(z));
      const x = X((LANE_U0 + LANE_U1) / 2);
      ne.tri(x - 12, z, x + 12, z, x, z + 16, 0.08, C.peach, 1.4);
    }
    // ── flipper pivots (posts) + slingshots
    setSec(0);
    for (const fd of flippers()) {
      setSec(secOf(fd.pz));
      ch.cyl(fd.px, 0, fd.pz, 9, 11, C.chrome, 14);
      ne.ring(fd.px, 0.08, fd.pz, 11, 13, fd.color, 20, 2);
    }
    this.slingDefs.forEach((s, i) => {
      setSec(secOf(s.az));
      vc.begin(PART.sling + i);
      ne.begin(PART.sling + i);
      this.prism(vc, [s.ax, s.az, s.bx, s.bz, s.cx, s.cz], 8, C.white);
      ne.beam(s.ax + s.nx * 1.4, 4, s.az + s.nz * 1.4, s.bx + s.nx * 1.4, 4, s.bz + s.nz * 1.4, 0.8, 4, i ? C.coral : C.aqua, 2.6);
      vc.end();
      ne.end();
    });
    // ── pop bumpers
    this.bumperDefs.forEach((b, i) => {
      setSec(secOf(b.z));
      vc.begin(PART.bumper + i);
      ch.begin(PART.bumper + i);
      ne.begin(PART.bumper + i);
      vc.cyl(b.x, 0, b.z, b.r + 2, 1.2, C.dark, 24);
      ch.cyl(b.x, 1.2, b.z, b.r, 6, C.chrome, 24, false);
      vc.cyl(b.x, 7.2, b.z, b.r * 0.92, 2.2, C.cream, 24);
      ne.cyl(b.x, 9.4, b.z, b.r * 0.7, 1.4, i % 2 ? C.coral : C.lilac, 20, true, 2.4);
      ne.ring(b.x, 0.12, b.z, b.r + 3, b.r + 6, i % 2 ? C.coral : C.lilac, 28, 1.8);
      vc.end();
      ch.end();
      ne.end();
    });
    // ── drop target bank: frame + inserts (the panels are movers)
    setSec(secOf(820));
    vc.box(X(0), 1, 826, 44, 1, 4, C.dark);
    for (const t of this.targetDefs) ne.ring(t.x, 0.1, t.z - 14, 0, 4, C.butter, 12, 2.2);
    // ── spinner gate: posts + axle (the blade is a mover)
    {
      const sp = this.spinDef;
      setSec(secOf(sp.z));
      ch.begin(PART.spinner);
      ch.cyl(sp.x - sp.w / 2 - 1.5, 0, sp.z, 1.5, 15, C.chrome, 10);
      ch.cyl(sp.x + sp.w / 2 + 1.5, 0, sp.z, 1.5, 15, C.chrome, 10);
      ch.beam(sp.x - sp.w / 2 - 1.5, 14, sp.z, sp.x + sp.w / 2 + 1.5, 14, sp.z, 0.6, 0.6, C.chrome);
      ch.end();
    }
    // ── ramps (habitrails) and the loop
    this.rampDefs.forEach((r, i) => {
      const mid = r.pts[Math.floor(r.pts.length / 2)];
      setSec(secOf(mid.z));
      ch.begin(PART.ramp + i);
      ne.begin(PART.ramp + i);
      for (let j = 0; j + 1 < r.pts.length; j++) this.rail(ch, r.pts[j], r.pts[j + 1], r.width, r.top, true);
      // entry arch
      const a = r.pts[0];
      ne.beam(a.x - r.width / 2 - 1, 0, a.z, a.x - r.width / 2 - 1, 12, a.z, 0.8, 0.8, i ? C.aqua : C.coral, 2.4);
      ne.beam(a.x + r.width / 2 + 1, 0, a.z, a.x + r.width / 2 + 1, 12, a.z, 0.8, 0.8, i ? C.aqua : C.coral, 2.4);
      ne.beam(a.x - r.width / 2 - 1, 12, a.z, a.x + r.width / 2 + 1, 12, a.z, 0.8, 0.8, i ? C.aqua : C.coral, 2.4);
      ch.end();
      ne.end();
    });
    {
      const L = this.loopDef;
      setSec(secOf(L.z));
      ch.begin(PART.loop);
      ne.begin(PART.loop);
      const N = 24;
      for (let j = 0; j < N; j++) {
        this.loopPt(j / N, _p);
        this.loopPt((j + 1) / N, _p2);
        this.rail(ch, _p, _p2, L.width, 4, false, j / N, (j + 1) / N);
      }
      ne.ring(L.x + L.shift / 2, 0.1, L.z - 30, 6, 9, C.mint, 20, 2.2);
      ch.end();
      ne.end();
    }
    // ── canopy frame (the glass panes are D06's)
    {
      const cy = CANOPY.y;
      for (let u = CANOPY.u0; u <= CANOPY.u1 + 1; u += CANOPY.pane) {
        for (let z = CANOPY.z0; z < CANOPY.z1; z += 250) {
          setSec(secOf(z + 125));
          ch.beam(X(u), cy, z, X(u), cy, Math.min(CANOPY.z1, z + 250), 0.8, 0.8, C.steel);
        }
      }
      for (let z = CANOPY.z0; z <= CANOPY.z1; z += CANOPY.pane) {
        setSec(secOf(z));
        ch.beam(X(CANOPY.u0), cy, z, X(CANOPY.u1), cy, z, 0.8, 0.8, C.steel);
      }
      for (let z = CANOPY.z0; z <= CANOPY.z1; z += 100) {
        setSec(secOf(z));
        ch.beam(X(-HALF_W), 14, z, X(CANOPY.u0), cy, z, 1.2, 1.2, C.steel);
        ch.beam(X(HALF_W), 14, z, X(CANOPY.u1), cy, z, 1.2, 1.2, C.steel);
      }
    }
    // ── plunger housing
    setSec(0);
    {
      const x = X((LANE_U0 + LANE_U1) / 2);
      ch.box(x, 6, Z0 + 4, 22, 6, 4, C.chrome);
      ne.box(x, 12.6, Z0 + 4, 22, 0.5, 4.2, C.peach, 0, 63, 2.2);
    }
    // ── backbox (static section: stands on its own legs, vertical in the world)
    vc.s = ch.s = ne.s = base + SEC_STATIC;
    this.backbox(vc, ch, ne);
    // meshes
    const kinds: ['vc' | 'chrome' | 'neon', Geo][] = [['vc', vc], ['chrome', ch], ['neon', ne]];
    for (const [kind, g] of kinds) {
      this.ranges.push(g.ranges);
      const mesh = new THREE.Mesh(g.build(), secMaterial(kind));
      mesh.name = `pinball.${kind}`;
      mesh.userData.owner = 'pinball';
      mesh.castShadow = false;
      mesh.receiveShadow = kind !== 'neon';
      this.deck.add(mesh);
      this.meshes.push(mesh);
    }
  }

  /** Deck point on the loop at fraction t (0 = entry at the bottom). */
  loopPt(t: number, out: THREE.Vector3): THREE.Vector3 {
    const L = this.loopDef;
    const a = t * Math.PI * 2;
    return out.set(L.x - L.shift * t, L.r - L.r * Math.cos(a), L.z + L.r * Math.sin(a));
  }

  /** A habitrail segment: 4 floor tubes + 2 top tubes (+ supports to the deck on ramps). */
  private rail(g: Geo, a: THREE.Vector3 | { x: number; y: number; z: number }, b: THREE.Vector3 | { x: number; y: number; z: number }, width: number, top: number, supports: boolean, la = -1, lb = -1): void {
    _v.set(b.x - a.x, b.y - a.y, b.z - a.z);
    let upA: THREE.Vector3, upB: THREE.Vector3;
    if (la >= 0) {
      // loop: "up" = toward the loop centre
      const L = this.loopDef;
      upA = _n.set(0, Math.cos(la * Math.PI * 2), -Math.sin(la * Math.PI * 2));
      upB = _w.set(0, Math.cos(lb * Math.PI * 2), -Math.sin(lb * Math.PI * 2));
      void L;
    } else {
      basis(_v, _x, _y, _z);
      upA = _n.copy(_y);
      upB = _w.copy(_y);
    }
    _z.copy(_v).normalize();
    const C = TILT_COLOR;
    for (const [sx, sy] of [[-0.5, 0], [-0.2, -0.1], [0.2, -0.1], [0.5, 0], [-0.5, 1], [0.5, 1]] as const) {
      _x.crossVectors(upA, _z).normalize();
      const ax = a.x + _x.x * sx * width + upA.x * sy * top, ay = a.y + _x.y * sx * width + upA.y * sy * top, az = a.z + _x.z * sx * width + upA.z * sy * top;
      _x.crossVectors(upB, _z).normalize();
      const bx = b.x + _x.x * sx * width + upB.x * sy * top, by = b.y + _x.y * sx * width + upB.y * sy * top, bz = b.z + _x.z * sx * width + upB.z * sy * top;
      g.beam(ax, ay, az, bx, by, bz, 0.55, 0.55, C.chrome);
    }
    if (supports && a.y > 3) {
      _x.crossVectors(upA, _z).normalize();
      g.beam(a.x + _x.x * width * 0.55, a.y, a.z, a.x + _x.x * width * 0.55, 0, a.z, 0.7, 0.7, C.steel);
      g.beam(a.x - _x.x * width * 0.55, a.y, a.z, a.x - _x.x * width * 0.55, 0, a.z, 0.7, 0.7, C.steel);
    }
  }

  /** Triangle prism standing on the deck (x/z triples), height h. */
  private prism(g: Geo, t: number[], h: number, color: number): void {
    const pts = [0, 1, 2].map((i) => new THREE.Vector3(t[i * 2], 0, t[i * 2 + 1]));
    const top = pts.map((p) => p.clone().setY(h));
    g.tri(t[0], t[1], t[2], t[3], t[4], t[5], h, color, 1.05);
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3;
      // outward: compare against the centroid
      const cx = (t[0] + t[2] + t[4]) / 3, cz = (t[1] + t[3] + t[5]) / 3;
      _v.set(pts[j].x - pts[i].x, 0, pts[j].z - pts[i].z);
      _n.set(_v.z, 0, -_v.x);
      const out = (pts[i].x - cx) * _n.x + (pts[i].z - cz) * _n.z < 0;
      if (out) {
        g.tri3(pts[i], pts[j], top[j], color);
        g.tri3(pts[i], top[j], top[i], color);
      } else {
        g.tri3(pts[j], pts[i], top[i], color);
        g.tri3(pts[j], top[i], top[j], color);
      }
    }
  }

  /** Flat font lettering on the deck (5 × 7 font pixels as quads), centred at u, first row at z0 + 6 px. */
  private lettering(g: Geo, s: string, u: number, z0: number, px: number, color: number): void {
    const FONT: Record<string, string> = {
      C: '01110 10001 10000 10000 10000 10001 01110', R: '11110 10001 10001 11110 10100 10010 10001', A: '01110 10001 10001 11111 10001 10001 10001',
      S: '01111 10000 10000 01110 00001 00001 11110', H: '10001 10001 10001 11111 10001 10001 10001', V: '10001 10001 10001 10001 10001 01010 00100',
      L: '10000 10000 10000 10000 10000 10000 11111', E: '11111 10000 10000 11110 10000 10000 11111', Y: '10001 10001 01010 00100 00100 00100 00100',
      ' ': '00000 00000 00000 00000 00000 00000 00000',
    };
    const w = s.length * 6 - 1;
    for (let i = 0; i < s.length; i++) {
      const rows = (FONT[s[i]] ?? FONT[' ']).split(' ');
      for (let r = 0; r < 7; r++) {
        for (let c = 0; c < 5; c++) {
          if (rows[r][c] !== '1') continue;
          const pu = u + (i * 6 + c - w / 2) * px;
          const pz = z0 + (6 - r) * px;
          g.quad(X(pu), 0.07, pz, px * 0.46, px * 0.46, color);
        }
      }
    }
  }

  /** The Crash Valley mascot on the playfield: a crash-test dummy head, flat mosaic. */
  private mascotArt(vc: Geo, ne: Geo, x: number, z: number): void {
    const C = TILT_COLOR;
    vc.ring(x, 0.05, z, 0, 40, C.cream, 32);
    vc.ring(x, 0.07, z, 36, 40, C.butter, 32);
    // quartered marker
    vc.ring(x, 0.09, z + 16, 0, 10, C.black, 8, 1, 0, Math.PI / 2);
    vc.ring(x, 0.09, z + 16, 0, 10, C.gold, 8, 1, Math.PI / 2, Math.PI);
    vc.ring(x, 0.09, z + 16, 0, 10, C.black, 8, 1, Math.PI, Math.PI * 1.5);
    vc.ring(x, 0.09, z + 16, 0, 10, C.gold, 8, 1, Math.PI * 1.5, Math.PI * 2);
    // visor eyes + grin
    vc.quad(x - 13, 0.09, z - 2, 7, 3, C.black);
    vc.quad(x + 13, 0.09, z - 2, 7, 3, C.black);
    for (let i = -5; i <= 5; i++) vc.quad(x + i * 3, 0.09, z - 18 + (i * i) / 5, 1.6, 1.6, C.coral);
    ne.ring(x, 0.11, z, 41, 43, C.butter, 32, 2);
  }

  private backbox(vc: Geo, ch: Geo, ne: Geo): void {
    const C = TILT_COLOR;
    const B = BACKBOX;
    // root-space placement, then × tilt⁻¹ so it stands vertical in the world
    const zr = B.z * Math.cos(this.tilt), yr = B.z * Math.sin(this.tilt);
    _q.setFromAxisAngle(AX_X, this.tilt);
    const tiltInv = _m2.makeRotationFromQuaternion(_q);
    const put = (g: Geo, x: number, y: number, z: number, hx: number, hy: number, hz: number, color: number, bright = 1) => {
      _m.makeTranslation(x, yr + y, zr + z).premultiply(tiltInv);
      g.boxM(_m, hx, hy, hz, color, 63, bright);
    };
    vc.begin(PART.backbox);
    ch.begin(PART.backbox);
    ne.begin(PART.backbox);
    // cabinet + head
    put(vc, 0, B.h / 2 + 6, 8, B.w / 2, B.h / 2, 7, C.dark);
    put(ch, 0, 4, 8, B.w / 2 + 3, 2, 8, C.chrome);
    put(ch, 0, B.h + 8, 8, B.w / 2 + 3, 2, 8, C.chrome);
    put(ch, B.w / 2 + 2, B.h / 2 + 6, 8, 2, B.h / 2 + 4, 8, C.chrome);
    put(ch, -B.w / 2 - 2, B.h / 2 + 6, 8, 2, B.h / 2 + 4, 8, C.chrome);
    // neon frame around the board
    const bw = (B.board.cols * B.board.pitch) / 2 + 3, by0 = B.board.y0 - 2, by1 = B.board.y0 + B.board.rows * B.board.pitch + 1;
    put(ne, 0, by0, 0.5, bw, 0.6, 0.6, C.coral, 2.6);
    put(ne, 0, by1, 0.5, bw, 0.6, 0.6, C.coral, 2.6);
    put(ne, bw, (by0 + by1) / 2, 0.5, 0.6, (by1 - by0) / 2, 0.6, C.coral, 2.6);
    put(ne, -bw, (by0 + by1) / 2, 0.5, 0.6, (by1 - by0) / 2, 0.6, C.coral, 2.6);
    // marquee: the mascot head on top (a ring of boxes) + side lights
    const mh = B.h + 34;
    for (let i = 0; i < 20; i++) {
      const a = (i / 20) * Math.PI * 2;
      put(ne, Math.cos(a) * 22, mh + Math.sin(a) * 22, 4, 3.4, 3.4, 1.5, C.butter, 2.2);
    }
    put(vc, 0, mh, 6, 20, 20, 2, C.cream);
    put(vc, -5, mh + 9, 4, 5, 5, 1, C.black);
    put(vc, 5, mh + 9, 4, 5, 5, 1, C.gold);
    put(vc, 5, mh + 14, 4.1, 0.1, 0.1, 0.1, C.gold);
    put(vc, -8, mh - 1, 4, 5, 2, 1, C.black);
    put(vc, 8, mh - 1, 4, 5, 2, 1, C.black);
    put(vc, 0, mh - 10, 4, 9, 1.5, 1, C.coral);
    put(ch, 0, B.h + 13, 8, 4, 4, 4, C.chrome);
    for (let i = 0; i < 9; i++) {
      put(ne, -B.w / 2 - 6, 12 + i * 8, 8, 1.2, 2.5, 1.2, i % 2 ? C.aqua : C.lilac, 2.4);
      put(ne, B.w / 2 + 6, 12 + i * 8, 8, 1.2, 2.5, 1.2, i % 2 ? C.lilac : C.aqua, 2.4);
    }
    vc.end();
    ch.end();
    ne.end();
  }

  private buildMovers(): void {
    // targets (5) + spinner blade + plunger head: one InstancedMesh of a unit box
    const geo = new THREE.BoxGeometry(2, 2, 2);
    const im = new THREE.InstancedMesh(geo, libMaterial('ic.glossy'), 7);
    im.name = 'pinball.movers';
    im.userData.owner = 'pinball';
    im.frustumCulled = false;
    im.castShadow = false;
    const cols = [TILT_COLOR.butter, TILT_COLOR.coral, TILT_COLOR.mint, TILT_COLOR.lilac, TILT_COLOR.aqua, TILT_COLOR.chrome, TILT_COLOR.coral];
    for (let i = 0; i < 7; i++) im.setColorAt(i, _c.setHex(cols[i]));
    this.movers = im;
    this.deck.add(im);
    // bumper flash rings
    const rg = new THREE.RingGeometry(PINBALL.bumper.radius + 1, PINBALL.bumper.radius + 9, 32);
    rg.rotateX(-Math.PI / 2);
    const fm = new THREE.InstancedMesh(rg, sharedBasic({ color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }), 5);
    fm.name = 'pinball.flash';
    fm.userData.owner = 'pinball';
    fm.frustumCulled = false;
    for (let i = 0; i < 5; i++) fm.setColorAt(i, _c.setRGB(0, 0, 0));
    this.flashes = fm;
    this.deck.add(fm);
    // N06-b lamps: 3 rollover-lane inserts + 2 ramp jackpot arrows (same additive material as the flashes)
    const lg = new THREE.CircleGeometry(1, 20);
    lg.rotateX(-Math.PI / 2);
    const lm = new THREE.InstancedMesh(lg, fm.material as THREE.Material, 5);
    lm.name = 'pinball.lamps';
    lm.userData.owner = 'pinball';
    lm.frustumCulled = false;
    for (let i = 0; i < 5; i++) {
      const x = i < 3 ? X(LANES.u[i]) : this.rampDefs[i - 3].pts[0].x;
      const z = i < 3 ? LANES.lampZ : this.rampDefs[i - 3].pts[0].z - 40;
      _m.compose(_p.set(x, 0.25, z), _q.identity(), _s.setScalar(i < 3 ? 9 : 7));
      lm.setMatrixAt(i, _m);
      lm.setColorAt(i, _c.setRGB(0.1, 0.08, 0.04));
    }
    this.lamps = lm;
    this.deck.add(lm);
    // flippers: tapered hull, instanced ×3
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      for (const y of [0, 9]) {
        pts.push(new THREE.Vector3(Math.cos(a) * 9, y, Math.sin(a) * 9));
        pts.push(new THREE.Vector3(1 + Math.cos(a) * 4.5, y, Math.sin(a) * 4.5).setX(90 - 4.5 + Math.cos(a) * 4.5));
      }
    }
    const fg = new ConvexGeometry(pts);
    const fl = new THREE.InstancedMesh(fg, libMaterial('ic.glossy'), 3);
    fl.name = 'pinball.flippers';
    fl.userData.owner = 'pinball';
    fl.frustumCulled = false;
    fl.castShadow = true;
    flippers().forEach((d, i) => fl.setColorAt(i, _c.setHex(d.color)));
    this.flipMesh = fl;
    this.deck.add(fl);
    // the board (root space, facing down the table)
    const B = BACKBOX;
    const board = new Board(B.board.pitch, B.board.y0);
    board.mesh.position.set(0, B.z * Math.sin(this.tilt), B.z * Math.cos(this.tilt) - 0.4);
    board.mesh.rotation.y = Math.PI;
    board.layout(this.ctx.quality.level === 'low');
    this.board = board;
    this.near.add(board.mesh);
    this.updateMovers(0);
  }

  private buildLegs(): void {
    const ctx = this.ctx;
    const legs: Leg[] = [];
    const add = (x: number, y: number, z: number, backbox: boolean) => {
      // root space top point (vertical legs)
      const top = new THREE.Vector3(x, y * Math.cos(this.tilt) + z * Math.sin(this.tilt), -y * Math.sin(this.tilt) + z * Math.cos(this.tilt));
      this.toWorld(x, y, z, _p);
      const off = ctx.origin.offset;
      let g = 0;
      try {
        g = ctx.world.groundHeightAt(_p.x, _p.z);
        if (!Number.isFinite(g)) g = 0;
      } catch {
        g = 0;
      }
      const base = Math.max(g, _p.y - PINBALL.survey.maxLeg) - 3 - this.root.position.y; // root-space y
      void off;
      legs.push({ top, base, h: Math.max(4, top.y - base), col: null, bend: 0, bendT: -1, dead: false, dirX: (this.rnd() - 0.5) * 0.8, backbox });
    };
    for (const z of LEG_Z) for (const u of [-LEG_U, LEG_U]) add(X(u), -12, z, false);
    add(X(-70), 0, BACKBOX.z + 8, true);
    add(X(70), 0, BACKBOX.z + 8, true);
    this.legs = legs;
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const im = new THREE.InstancedMesh(geo, sharedStandard({ color: 0x4a4f5c, roughness: 0.45, metalness: 0.6 }), legs.length * 2);
    im.name = 'pinball.legs';
    im.userData.owner = 'pinball';
    im.frustumCulled = false;
    im.castShadow = true;
    this.legMesh = im;
    this.near.add(im);
    this.updateLegs();
  }

  private updateLegs(): void {
    const im = this.legMesh;
    if (!im) return;
    for (let i = 0; i < this.legs.length; i++) {
      const L = this.legs[i];
      const w = L.backbox ? 9 : 8;
      const h = L.h;
      // bend: the upper half folds over at mid height
      const b = L.bend;
      const h1 = h * 0.5, h2 = h * 0.5;
      // lower half
      _p.set(L.top.x, L.base + h1 / 2, L.top.z);
      _q.identity();
      _m.compose(_p, _q, _s.set(w, h1, w));
      im.setMatrixAt(i * 2, _m);
      // upper half hinged at mid height
      _q.setFromAxisAngle(_n.set(1, 0, L.dirX).normalize(), b * 1.5);
      _v.set(0, h2 / 2, 0).applyQuaternion(_q);
      _p.set(L.top.x + _v.x, L.base + h1 + _v.y, L.top.z + _v.z);
      _m.compose(_p, _q, _s.set(w * 0.9, h2 * (1 - b * 0.25), w * 0.9));
      im.setMatrixAt(i * 2 + 1, _m);
    }
    im.instanceMatrix.needsUpdate = true;
  }

  private buildBodies(): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const P = PINBALL;
    // sections
    for (let k = 0; k < NSEC; k++) {
      const z = secMid(k);
      this.toWorld(0, 0, z, _p);
      const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(_p.x, _p.y, _p.z).setRotation(this.q));
      this.sections.push({ body, z, dyn: false, at: -1, vy: 0, landed: false, stopped: false });
    }
    const vol = HALF_W * 2 * 6 * ((Z_TOP + 110) / NSEC);
    const dens = P.collapse.sectionMass / vol;
    const col = (k: number, desc: RAPIER.ColliderDesc, kind: 'road' | 'staticProp', mat: 'metal' | 'plastic', el = -1, density = 0): RAPIER.Collider => {
      desc.setDensity(density).setCollisionGroups(groups(G.WORLD | G_PINSEC));
      const c = world.createCollider(desc, this.sections[k].body!);
      ctx.physics.tag(c, { kind, material: mat, data: { pinball: this.slot } });
      if (el >= 0) {
        let l = this.elCols.get(el);
        if (!l) this.elCols.set(el, (l = []));
        l.push(c);
      }
      return c;
    };
    const boxAt = (k: number, x: number, y: number, z: number, hx: number, hy: number, hz: number, ry = 0) => {
      const d = RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z - this.sections[k].z);
      if (ry) d.setRotation(_q.setFromAxisAngle(AX_Y, ry));
      return d;
    };
    // slabs
    for (let k = 0; k < NSEC; k++) {
      const z0 = SEC_EDGES[k], z1 = SEC_EDGES[k + 1];
      const f = (d: RAPIER.ColliderDesc) => d.setFriction(P.friction).setRestitution(P.restitution);
      if (k === 0) {
        const hx = (HALF_W - PIT.u1) / 2;
        col(k, f(boxAt(k, HALF_W - hx, -3, (z0 + z1) / 2, hx, 3, (z1 - z0) / 2)), 'road', 'plastic', -1, dens * 0.45);
        col(k, f(boxAt(k, -HALF_W + hx, -3, (z0 + z1) / 2, hx, 3, (z1 - z0) / 2)), 'road', 'plastic', -1, dens * 0.45);
        col(k, f(boxAt(k, 0, -3, (PIT.z1 + z1) / 2, PIT.u1, 3, (z1 - PIT.z1) / 2)), 'road', 'plastic', -1, dens * 0.1);
        const d = P.drain.pitDepth;
        col(k, f(boxAt(k, 0, -d - 1, (PIT.z0 + PIT.z1) / 2, PIT.u1, 1, (PIT.z1 - PIT.z0) / 2)), 'road', 'metal');
        col(k, boxAt(k, PIT.u1 + 1, -d / 2, (PIT.z0 + PIT.z1) / 2, 1, d / 2, (PIT.z1 - PIT.z0) / 2), 'staticProp', 'metal');
        col(k, boxAt(k, -PIT.u1 - 1, -d / 2, (PIT.z0 + PIT.z1) / 2, 1, d / 2, (PIT.z1 - PIT.z0) / 2), 'staticProp', 'metal');
        col(k, boxAt(k, 0, -d / 2, PIT.z1 + 1, PIT.u1, d / 2, 1), 'staticProp', 'metal');
        col(k, boxAt(k, 0, -d / 2, PIT.z0 - 1, PIT.u1, d / 2 + 7, 1), 'staticProp', 'metal');
      } else col(k, f(boxAt(k, 0, -3, (z0 + z1) / 2, HALF_W, 3, (z1 - z0) / 2)), 'road', 'plastic', -1, dens);
    }
    // walls
    for (const wd of walls()) {
      for (const [ax, az, bx, bz] of wallPieces(wd)) {
        const k = secOf((az + bz) / 2);
        const ry = Math.atan2(bx - ax, bz - az);
        const len = Math.sqrt((bx - ax) ** 2 + (bz - az) ** 2);
        // the box ends inside its own section (no overlap with a neighbour that turns dynamic in the collapse)
        const d = boxAt(k, (ax + bx) / 2, wd.h / 2 + 1.5, (az + bz) / 2, wd.t / 2, wd.h / 2 + 2, len / 2, ry).setRestitution(P.wallRestitution).setFriction(0.2);
        col(k, d, 'staticProp', 'metal');
      }
    }
    // flipper posts
    for (const fd of flippers()) col(secOf(fd.pz), RAPIER.ColliderDesc.cylinder(6, 9).setTranslation(fd.px, 5, fd.pz - this.sections[secOf(fd.pz)].z), 'staticProp', 'metal');
    // slings (convex prisms)
    this.slingDefs.forEach((s, i) => {
      const k = secOf(s.az);
      const zc = this.sections[k].z;
      const pts = new Float32Array([s.ax, 0, s.az - zc, s.bx, 0, s.bz - zc, s.cx, 0, s.cz - zc, s.ax, 8, s.az - zc, s.bx, 8, s.bz - zc, s.cx, 8, s.cz - zc]);
      const d = RAPIER.ColliderDesc.convexHull(pts);
      if (d) col(k, d.setRestitution(0.5), 'staticProp', 'plastic', PART.sling + i);
    });
    // bumpers
    this.bumperDefs.forEach((b, i) => {
      const k = secOf(b.z);
      col(k, RAPIER.ColliderDesc.cylinder(6, b.r).setTranslation(b.x, 5, b.z - this.sections[k].z).setRestitution(0.7), 'staticProp', 'metal', PART.bumper + i);
    });
    // targets
    this.targetDefs.forEach((t, i) => {
      const k = secOf(t.z);
      this.targetCols[i] = col(k, boxAt(k, t.x, 4, t.z, t.w / 2, 4, 1.2), 'staticProp', 'metal', PART.target + i);
    });
    // spinner posts
    {
      const sp = this.spinDef;
      const k = secOf(sp.z);
      for (const sx of [-1, 1]) col(k, RAPIER.ColliderDesc.cylinder(7.5, 1.5).setTranslation(sp.x + sx * (sp.w / 2 + 1.5), 7.5, sp.z - this.sections[k].z), 'staticProp', 'metal', PART.spinner);
    }
    // plunger head (the car rests on it)
    {
      const x = X((LANE_U0 + LANE_U1) / 2);
      col(0, boxAt(0, x, 4, PLUNGER.headZ, 22, 4, 3), 'staticProp', 'metal');
      col(0, boxAt(0, x, 6, Z0 + 4, 22, 6, 4), 'staticProp', 'metal');
    }
    // ramps + loop: floor + two side walls per segment
    const seg = (k: number, el: number, a: THREE.Vector3, b: THREE.Vector3, up: THREE.Vector3, width: number, top: number) => {
      _v.subVectors(b, a);
      const len = _v.length();
      _z.copy(_v).normalize();
      _x.crossVectors(up, _z).normalize();
      _y.crossVectors(_z, _x).normalize();
      _m.makeBasis(_x, _y, _z);
      _q.setFromRotationMatrix(_m);
      const zc = this.sections[k].z;
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2, cz = (a.z + b.z) / 2 - zc;
      const mk = (ox: number, oy: number, hx: number, hy: number) =>
        RAPIER.ColliderDesc.cuboid(hx, hy, len / 2 + 0.6).setTranslation(cx + _x.x * ox + _y.x * oy, cy + _x.y * ox + _y.y * oy, cz + _x.z * ox + _y.z * oy).setRotation(_q);
      col(k, mk(0, -0.6, width / 2, 0.6).setFriction(0.4), 'road', 'metal', el);
      col(k, mk(-width / 2 - 0.5, top / 2, 0.5, top / 2 + 0.6).setRestitution(0.4), 'staticProp', 'metal', el);
      col(k, mk(width / 2 + 0.5, top / 2, 0.5, top / 2 + 0.6).setRestitution(0.4), 'staticProp', 'metal', el);
    };
    this.rampDefs.forEach((r, i) => {
      const k = secOf(r.pts[Math.floor(r.pts.length / 2)].z);
      for (let j = 0; j + 1 < r.pts.length; j++) {
        _p.set(r.pts[j].x, r.pts[j].y, r.pts[j].z);
        _p2.set(r.pts[j + 1].x, r.pts[j + 1].y, r.pts[j + 1].z);
        _v.subVectors(_p2, _p);
        basis(_v, _x, _n, _z);
        seg(k, PART.ramp + i, _p, _p2, _n.clone(), r.width, r.top + 2);
      }
    });
    {
      const L = this.loopDef;
      const k = secOf(L.z);
      const N = 24;
      for (let j = 0; j < N; j++) {
        this.loopPt(j / N, _p);
        this.loopPt((j + 1) / N, _p2);
        const am = ((j + 0.5) / N) * Math.PI * 2;
        seg(k, PART.loop, _p, _p2, new THREE.Vector3(0, Math.cos(am), -Math.sin(am)), L.width, 5);
      }
    }
    // backbox (fixed, parentless: it never moves)
    {
      const B = BACKBOX;
      this.toWorld(0, 0, B.z, _p);
      _p.y += 6 + B.h / 2;
      _q.setFromAxisAngle(AX_Y, this.f.yaw);
      _v.set(0, 0, 8).applyQuaternion(_q);
      const c = world.createCollider(RAPIER.ColliderDesc.cuboid(B.w / 2 + 4, B.h / 2 + 6, 8).setTranslation(_p.x + _v.x, _p.y, _p.z + _v.z).setRotation(_q).setCollisionGroups(groups(G.WORLD)));
      ctx.physics.tag(c, { kind: 'building', material: 'metal', data: { pinball: this.slot } });
      this.loose.push(c);
    }
    // legs (fixed, parentless)
    _q.setFromAxisAngle(AX_Y, this.f.yaw);
    for (const L of this.legs) {
      _p.set(L.top.x, L.base + L.h / 2, L.top.z).applyAxisAngle(AX_Y, this.f.yaw).add(this.root.position);
      L.col = world.createCollider(RAPIER.ColliderDesc.cuboid(4, L.h / 2, 4).setTranslation(_p.x, _p.y, _p.z).setRotation(_q).setCollisionGroups(groups(G.WORLD)));
      ctx.physics.tag(L.col, { kind: 'building', material: 'metal', data: { pinball: this.slot } });
    }
  }

  private loose: RAPIER.Collider[] = [];

  private buildFlippers(): void {
    const world = this.ctx.physics.world;
    for (const def of flippers()) {
      this.toWorld(def.px, 0.2, def.pz, _p);
      _q.setFromAxisAngle(AX_Y, def.rest);
      _q2.copy(this.q).multiply(_q);
      const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(_p.x, _p.y, _p.z).setRotation(_q2));
      const L = def.len;
      const pts: number[] = [];
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * Math.PI * 2;
        for (const y of [0, 9]) {
          pts.push(Math.cos(a) * 9, y, Math.sin(a) * 9);
          pts.push(L - 4.5 + Math.cos(a) * 4.5, y, Math.sin(a) * 4.5);
        }
      }
      const d = RAPIER.ColliderDesc.convexHull(new Float32Array(pts));
      if (d) {
        d.setFriction(0.9).setRestitution(0.3).setDensity(40).setCollisionGroups(groups(G.WORLD));
        const c = world.createCollider(d, body);
        this.ctx.physics.tag(c, { kind: 'staticProp', material: 'plastic', data: { pinball: this.slot } });
      }
      this.flips.push({ def, body, a: 0, prevA: 0, held: false, dead: false, detached: false, cmdHold: 0 });
    }
    this.updateFlipVisual();
  }

  private buildExtras(): void {
    const ctx = this.ctx;
    // D01: one handle, a part per breakable element
    const dmg = ctx.damage;
    if (dmg) {
      const parts: DestructiblePart[] = [];
      this.toWorld(0, 30, 800, _p);
      const center = _p.clone();
      const partAt = (x: number, y: number, z: number, hx: number, hy: number, hz: number, hp: number, mat: 'metal' | 'glass' | 'neon' = 'metal') => {
        this.toWorld(x, y, z, _v).sub(center).applyAxisAngle(AX_Y, -this.f.yaw);
        parts.push({ offset: _v.clone(), half: new THREE.Vector3(hx, hy, hz), hp, material: mat });
      };
      const H = PINBALL.hp;
      for (const b of this.bumperDefs) partAt(b.x, 5, b.z, b.r, 6, b.r, H.bumper, 'neon');
      for (const fd of flippers()) partAt(fd.px + Math.cos(fd.rest) * fd.len * 0.5, 5, fd.pz - Math.sin(fd.rest) * fd.len * 0.5, fd.len * 0.5, 6, 10, H.flipper);
      for (const s of this.slingDefs) partAt((s.ax + s.bx + s.cx) / 3, 4, (s.az + s.bz + s.cz) / 3, 40, 5, 40, H.sling);
      for (const t of this.targetDefs) partAt(t.x, 4, t.z, t.w / 2, 4, 2, H.target);
      for (const r of this.rampDefs) {
        const m = r.pts[5];
        partAt(m.x, m.y, m.z, 60, 18, 220, H.ramp);
      }
      partAt(this.loopDef.x, this.loopDef.r, this.loopDef.z, 20, this.loopDef.r, this.loopDef.r, H.loop);
      partAt(this.spinDef.x, 8, this.spinDef.z, this.spinDef.w / 2, 8, 3, H.spinner);
      {
        const B = BACKBOX;
        this.toWorld(0, 0, B.z, _w);
        _w.y += 6 + B.h / 2;
        _v.copy(_w).sub(center).applyAxisAngle(AX_Y, -this.f.yaw);
        parts.push({ offset: _v.clone(), half: new THREE.Vector3(B.w / 2, B.h / 2 + 6, 9), hp: H.backbox, material: 'neon' });
      }
      for (let i = 0; i < LEG_Z.length * 2; i++) {
        const L = this.legs[i];
        _w.set(L.top.x, L.base + L.h / 2, L.top.z).applyAxisAngle(AX_Y, this.f.yaw).add(this.root.position).sub(center).applyAxisAngle(AX_Y, -this.f.yaw);
        parts.push({ offset: _w.clone(), half: new THREE.Vector3(5, L.h / 2, 5), hp: PINBALL.collapse.legHp, material: 'metal' });
      }
      try {
        this.handle = dmg.register({
          kind: 'structure', material: 'metal', center, half: new THREE.Vector3(HALF_W + 20, 140, (Z_TOP - Z0) / 2 + 40), yaw: this.f.yaw, hp: Infinity, parts,
          owner: this, height: 160,
          onHit: () => undefined,
          onPartDestroyed: (_h, part, hit) => this.breakPart(part, hit),
          onRestore: () => this.host.restore(this),
        });
      } catch {
        this.handle = null;
      }
    }
    // D06 canopy panes over the upper third (a few missing: it is a broken canopy)
    const glass = ctx.glass;
    if (glass && ctx.quality.level !== 'low') {
      const panes: PaneDef[] = [];
      const nrm = this.dirToWorld(AX_Y, new THREE.Vector3());
      const up = this.dirToWorld(AX_Z, new THREE.Vector3());
      const P = CANOPY.pane;
      for (let u = CANOPY.u0 + P / 2; u < CANOPY.u1; u += P) {
        for (let z = CANOPY.z0 + P / 2; z < CANOPY.z1; z += P) {
          if (this.rnd() < 0.16) continue;
          panes.push({ center: this.toWorld(X(u), CANOPY.y, z, new THREE.Vector3()), normal: nrm, up, w: P - 1.5, h: P - 1.5 });
        }
      }
      try {
        this.canopy = glass.registerPanes({ panes, tint: 0xbfe0ff, render: true, owner: 'pinball' });
      } catch {
        this.canopy = null;
      }
    }
  }

  // ─────────────────────────────── per step ───────────────────────────────
  /** Kinematic flippers + element logic for the balls on this table (fixed 60 Hz, before the physics step). */
  fixedUpdate(dt: number, balls: readonly Ball[]): void {
    if (!this.built) return;
    this.syncFrame();
    const standing = this.standing;
    // flippers
    const P = PINBALL.flipper;
    for (let i = 0; i < this.flips.length; i++) {
      const F = this.flips[i];
      if (F.dead || F.detached || !F.body) continue;
      if (F.cmdHold > 0) F.cmdHold -= dt;
      const want = standing && (F.held || F.cmdHold > 0) ? 1 : 0;
      F.prevA = F.a;
      if (want > F.a) F.a = Math.min(1, F.a + dt / Math.max(0.03, P.upS));
      else if (want < F.a) F.a = Math.max(0, F.a - dt / Math.max(0.03, P.downS));
      if (F.a > 0.999 && F.prevA <= 0.999) {
        /* fully up */
      }
      if (F.a === 0 && F.prevA > 0) {
        for (const b of balls) b.swat &= ~(1 << i);
      }
      const th = F.def.rest + (F.def.up - F.def.rest) * F.a;
      this.toWorld(F.def.px, 0.2, F.def.pz, _p);
      _q.setFromAxisAngle(AX_Y, th);
      _q2.copy(this.q).multiply(_q);
      F.body.setNextKinematicTranslation(_p);
      F.body.setNextKinematicRotation(_q2);
    }
    if (!standing) {
      this.stepCollapse(dt);
      return;
    }
    for (let k = 0; k < 5; k++) {
      if (this.bumpCd[k] > 0) this.bumpCd[k] -= dt;
    }
    for (let k = 0; k < 2; k++) {
      if (this.slingCd[k] > 0) this.slingCd[k] -= dt;
      if (this.rampCd[k] > 0) this.rampCd[k] -= dt;
    }
    if (this.loopCd > 0) this.loopCd -= dt;
    for (const b of balls) if (b.on === this) this.stepBall(b, dt);
  }

  /** Fill ball.d / ball.dv (deck space); true when it is on this table. */
  locate(b: Ball): boolean {
    const t = b.body.translation(_rv);
    _p.set(t.x, t.y, t.z);
    this.toDeck(_p, b.d);
    if (!inTable(b.d.x, b.d.y, b.d.z)) return false;
    const v = b.body.linvel(_rv);
    _v.set(v.x, v.y, v.z);
    this.dirToDeck(_v, b.dv);
    return true;
  }

  private setVel(b: Ball, dv: THREE.Vector3): void {
    this.dirToWorld(dv, _w);
    b.body.setLinvel(_w, true);
    b.dv.copy(dv);
  }

  /** setVel + the ball rolls freely for a while (glide). */
  private kick(b: Ball, dv: THREE.Vector3): void {
    this.setVel(b, dv);
    b.glide = PINBALL.glide.s;
  }

  private stepBall(b: Ball, dt: number): void {
    const d = b.d, v = b.dv;
    const P = PINBALL;
    if (b.railCd > 0) b.railCd -= dt;
    // ── rail ride (ramps / loop): the track owns the ball
    if (b.rail >= 0) {
      if (this.stepRail(b, dt)) {
        b.pv.copy(b.dv);
        return;
      }
    }
    // ── glide: give back the tyres' sideways scrub so the car rolls like a ball after a kick
    if (b.glide > 0) {
      b.glide -= dt;
      if (b.player && this.ctx.input.state.brake > 0.3) b.glide = 0;
      else if (d.y < 4 && d.y > -2) {
        const ex = b.pv.x + this.gDeck.x * dt, ez = b.pv.z + this.gDeck.z * dt;
        const es = Math.sqrt(ex * ex + ez * ez), cs = Math.sqrt(v.x * v.x + v.z * v.z);
        const loss = es - cs;
        if (cs > 4 && loss > 0 && loss < P.glide.maxLoss) {
          const k = (es * (1 - P.glide.drag * dt)) / cs;
          _n.set(v.x * k, v.y, v.z * k);
          this.setVel(b, _n);
        }
      }
    }
    // flippers: arcade swat on the rising stroke (+ the shot assist)
    for (let i = 0; i < this.flips.length; i++) {
      const F = this.flips[i];
      if (F.dead || F.detached || F.a <= F.prevA || b.swat & (1 << i)) continue;
      const th = F.def.rest + (F.def.up - F.def.rest) * F.a;
      const dx = Math.cos(th), dz = -Math.sin(th);
      const rx = d.x - F.def.px, rz = d.z - F.def.pz;
      const along = rx * dx + rz * dz;
      if (along < -4 || along > F.def.len + 4 || d.y > 10 || d.y < -4) continue;
      const sgn = F.def.up > F.def.rest ? 1 : -1;
      const nx = -Math.sin(th) * sgn, nz = -Math.cos(th) * sgn;
      const off = rx * nx + rz * nz;
      if (off < -4 || off > 12) continue;
      const w = Math.abs(F.def.up - F.def.rest) / Math.max(0.03, P.flipper.upS);
      const sp = Math.min(P.flipper.maxSwat, Math.max(P.flipper.minSwat, Math.max(8, along) * w * 0.55));
      const keep = v.x * dx + v.z * dz;
      let ox = nx * sp + dx * keep * 0.3, oz = nz * sp + dz * keep * 0.3;
      if (this.aimShot(d.x, d.z, ox, oz)) {
        const m = Math.sqrt(ox * ox + oz * oz);
        ox = _aim.x * m;
        oz = _aim.y * m;
      }
      _n.set(ox, P.flipper.hop, oz);
      this.kick(b, _n);
      b.swat |= 1 << i;
      this.host.hit(this, 'flip', b, i, this.toWorld(d.x, d.y, d.z, _p2));
    }
    // pop bumpers
    for (let i = 0; i < 5; i++) {
      if (this.dead[PART.bumper + i] || this.bumpCd[i] > 0) continue;
      const B = this.bumperDefs[i];
      const dx = d.x - B.x, dz = d.z - B.z;
      const r = B.r + 3.8;
      if (dx * dx + dz * dz > r * r || d.y > 14) continue;
      const dd = Math.sqrt(dx * dx + dz * dz) || 1;
      const nx = dx / dd, nz = dz / dd;
      const vn = v.x * nx + v.z * nz;
      _n.set(v.x - nx * vn + nx * P.bumper.kick, Math.max(v.y, 0) + P.bumper.up, v.z - nz * vn + nz * P.bumper.kick);
      this.kick(b, _n);
      this.bumpCd[i] = P.bumper.cooldown;
      this.flash[i] = 1;
      this.host.hit(this, 'bumper', b, i, this.toWorld(B.x, 10, B.z, _p2));
    }
    // slingshots
    for (let i = 0; i < 2; i++) {
      if (this.dead[PART.sling + i] || this.slingCd[i] > 0) continue;
      const S = this.slingDefs[i];
      const ex = S.bx - S.ax, ez = S.bz - S.az;
      const t = ((d.x - S.ax) * ex + (d.z - S.az) * ez) / (ex * ex + ez * ez);
      if (t < 0.04 || t > 0.96) continue;
      const off = (d.x - S.ax) * S.nx + (d.z - S.az) * S.nz;
      if (off < -2 || off > 6.5 || d.y > 9) continue;
      const vn = v.x * S.nx + v.z * S.nz;
      if (vn > 4) continue;
      _n.set(v.x - S.nx * vn + S.nx * P.sling.kick, 2, v.z - S.nz * vn + S.nz * P.sling.kick);
      this.kick(b, _n);
      this.slingCd[i] = 0.35;
      this.host.hit(this, 'sling', b, i, this.toWorld(d.x, 4, d.z, _p2));
    }
    // drop targets
    for (let i = 0; i < 5; i++) {
      if (!this.targetUp[i] || this.dead[PART.target + i]) continue;
      const T = this.targetDefs[i];
      if (Math.abs(d.x - T.x) < T.w / 2 + 2 && Math.abs(d.z - T.z) < 5.5 && d.y < 10) this.dropTarget(i, b);
    }
    // spinner
    if (!this.dead[PART.spinner]) {
      const S = this.spinDef;
      if (Math.abs(d.z - S.z) < 3.5 && Math.abs(d.x - S.x) < S.w / 2 && d.y < 12) this.spinW = Math.max(this.spinW, Math.abs(v.z) * 0.35);
    }
    // rollover lanes at the top
    if (d.z > LANES.sense0 && d.z < LANES.sense1 && d.y < 8) {
      for (let i = 0; i < 3; i++) {
        if (this.laneCd[i] > 0 || Math.abs(d.x - X(LANES.u[i])) > 24) continue;
        this.laneCd[i] = 1.2;
        this.rollLane(i, b);
      }
    }
    // ramp shots: the top of the turn
    for (let i = 0; i < 2; i++) {
      if (this.dead[PART.ramp + i] || this.rampCd[i] > 0) continue;
      const m = this.rampDefs[i].pts[5];
      const dx = d.x - m.x, dy = d.y - m.y, dz = d.z - m.z;
      if (dx * dx + dy * dy + dz * dz < 20 * 20) {
        this.rampCd[i] = 2.5;
        this.host.hit(this, 'ramp', b, i, this.toWorld(m.x, m.y, m.z, _p2));
      }
    }
    // rail entries: a ramp mouth or the loop mouth at speed → the track takes the ball
    if (b.rail < 0 && b.railCd <= 0 && d.y < 6) {
      const R = P.rail;
      for (let i = 0; i < 2; i++) {
        if (this.dead[PART.ramp + i]) continue;
        const m = this.rampDefs[i].pts[0];
        if (Math.abs(d.x - m.x) > this.rampDefs[i].width / 2 || d.z < m.z - 6 || d.z > m.z + 14 || v.z < R.rampEntry) continue;
        this.enterRail(b, i, Math.max(0, d.z - m.z));
        break;
      }
      const L = this.loopDef;
      if (b.rail < 0 && !this.dead[PART.loop] && Math.abs(d.x - L.x) < L.width / 2 && d.z > L.z - 8 && d.z < L.z + 3 && v.z > R.loopEntry) this.enterRail(b, 2, 0);
    }
    // drains
    const dr = inDrain(d.x, d.y, d.z);
    if (dr) {
      b.drainT += dt;
      if (b.drainT > (dr === 'pit' ? PINBALL.drain.kickDelay : 0.25)) {
        b.drainT = -2;
        this.host.hit(this, 'drain', b, dr === 'pit' ? 0 : 1, this.toWorld(d.x, d.y, d.z, _p2));
      }
    } else if (b.drainT > 0) b.drainT = 0;
    else if (b.drainT < 0) b.drainT = Math.min(0, b.drainT + dt);
    b.laneT = inLane(d.x, d.z) ? b.laneT + dt : 0;
    b.pv.copy(b.dv);
  }

  // ─────────────────────────────── N06-b: shot assist, rails, lanes ───────────────────────────────
  /** The closest designed shot within the assist cone of a swat direction (deck x/z) → `_aim` (unit x/z). */
  private aimShot(x: number, z: number, vx: number, vz: number): boolean {
    const m = Math.sqrt(vx * vx + vz * vz);
    if (m < 1) return false;
    const cosMax = Math.cos((PINBALL.flipper.assistDeg * Math.PI) / 180);
    let best = cosMax;
    let found = false;
    const tryShot = (sx: number, sz: number) => {
      const dx = sx - x, dz = sz - z;
      const dl = Math.sqrt(dx * dx + dz * dz);
      if (dl < 40) return;
      const c = (dx * vx + dz * vz) / (dl * m);
      if (c > best) {
        best = c;
        _aim.set(dx / dl, dz / dl);
        found = true;
      }
    };
    for (let i = 0; i < 2; i++) if (!this.dead[PART.ramp + i]) tryShot(this.rampDefs[i].pts[0].x, this.rampDefs[i].pts[0].z + 2);
    if (!this.dead[PART.loop]) tryShot(this.loopDef.x, this.loopDef.z - 2);
    if (!this.targetUp.every((u) => !u)) tryShot(0, this.targetDefs[0].z - 8);
    if (!this.dead[PART.spinner]) tryShot(this.spinDef.x, this.spinDef.z);
    for (let i = 0; i < 3; i++) if (!this.lanesLit[i]) tryShot(X(LANES.u[i]), LANES.sense0);
    return found;
  }

  private enterRail(b: Ball, kind: number, s: number): void {
    b.rail = kind;
    b.railS = s;
    b.railV = Math.max(Math.sqrt(b.dv.x * b.dv.x + b.dv.y * b.dv.y + b.dv.z * b.dv.z), kind === 2 ? PINBALL.rail.loopMin : PINBALL.rail.rampMin);
    // nose first or tail first, whichever the car already is
    const r = b.body.rotation(_rq);
    _v.set(0, 0, 1).applyQuaternion(_q.set(r.x, r.y, r.z, r.w));
    this.dirToDeck(_v, _v);
    this.railPose(kind, s, _p, _z, _y);
    b.railSign = _v.dot(_z) >= 0 ? 1 : -1;
    b.cmd.copy(b.dv);
    b.glide = 0;
  }

  private leaveRail(b: Ball): void {
    b.rail = -1;
    b.railCd = 1;
    b.glide = PINBALL.glide.s;
  }

  /** Deck pose on a rail at arc length s: position, unit tangent, surface up. Returns the rail length. */
  private railPose(kind: number, s: number, pos: THREE.Vector3, tan: THREE.Vector3, up: THREE.Vector3): number {
    if (kind === 2) {
      const L = this.loopDef;
      const t = Math.min(1, Math.max(0, s / this.loopLen));
      const a = t * Math.PI * 2;
      this.loopPt(t, pos);
      tan.set(-L.shift, L.r * Math.PI * 2 * Math.sin(a), L.r * Math.PI * 2 * Math.cos(a)).normalize();
      up.set(0, Math.cos(a), -Math.sin(a));
      return this.loopLen;
    }
    const pts = this.rampPath[kind], cum = this.rampCum[kind];
    const n = pts.length;
    const len = cum[n - 1];
    const sc = Math.min(len, Math.max(0, s));
    let j = 0;
    while (j < n - 2 && cum[j + 1] < sc) j++;
    const seg = cum[j + 1] - cum[j] || 1;
    const k = (sc - cum[j]) / seg;
    pos.copy(pts[j]).lerp(pts[j + 1], k);
    tan.subVectors(pts[j + 1], pts[j]).normalize();
    basis(tan, _x, up, _w);
    return len;
  }

  /** One rail step; false = the ball left the rail (end of track, a crash, a broken element). */
  private stepRail(b: Ball, dt: number): boolean {
    const R = PINBALL.rail;
    const kind = b.rail;
    const dead = kind === 2 ? this.dead[PART.loop] : this.dead[PART.ramp + kind];
    _v.subVectors(b.dv, b.cmd);
    if (dead || _v.lengthSq() > R.breakDv * R.breakDv) {
      this.leaveRail(b);
      return false;
    }
    const len = this.railPose(kind, b.railS, _p, _z, _y);
    const prevT = b.railS / len;
    let sp = b.railV + this.gDeck.dot(_z) * dt;
    sp = Math.max(sp, kind === 2 ? R.loopMin : R.rampMin);
    b.railV = sp;
    b.railS += sp * dt;
    if (kind === 2 && prevT < 0.5 && b.railS / len >= 0.5 && this.loopCd <= 0) {
      this.loopCd = 2.5;
      this.host.hit(this, 'loop', b, 0, this.toWorld(_p.x, _p.y, _p.z, _p2));
    }
    if (b.railS >= len) {
      this.leaveRail(b);
      return false;
    }
    this.railPose(kind, b.railS, _p, _z, _y);
    // velocity along the track + a pull onto the ride line
    _w.copy(_p).addScaledVector(_y, R.ride).sub(b.d).multiplyScalar(R.posK);
    const cl = _w.length();
    if (cl > 8) _w.multiplyScalar(8 / cl);
    _n.copy(_z).multiplyScalar(sp).add(_w);
    this.setVel(b, _n);
    b.cmd.copy(_n);
    // orientation: nose along the track, wheels on it
    _v.copy(_z).multiplyScalar(b.railSign);
    _x.crossVectors(_y, _v).normalize();
    _m.makeBasis(_x, _y, _v);
    _q.setFromRotationMatrix(_m).premultiply(this.q);
    const r = b.body.rotation(_rq);
    _q2.set(r.x, r.y, r.z, r.w).invert();
    _q.multiply(_q2);
    if (_q.w < 0) _q.set(-_q.x, -_q.y, -_q.z, -_q.w);
    const ang = 2 * Math.acos(Math.min(1, _q.w));
    const sn = Math.sqrt(Math.max(1e-9, 1 - _q.w * _q.w));
    const wk = Math.min(10, ang * R.rotK) / sn;
    _rw.x = _q.x * wk;
    _rw.y = _q.y * wk;
    _rw.z = _q.z * wk;
    b.body.setAngvel(_rw, true);
    return true;
  }

  private rollLane(i: number, b: Ball): void {
    if (this.laneBlink > 0) return;
    const was = this.lanesLit[i];
    this.lanesLit[i] = true;
    this.host.hit(this, 'lane', b, was ? -1 : i, this.toWorld(X(LANES.u[i]), 4, (LANES.sense0 + LANES.sense1) / 2, _p2));
    if (this.lanesLit[0] && this.lanesLit[1] && this.lanesLit[2]) {
      this.laneBlink = 1.6;
      this.host.hit(this, 'lanes', b, 0, _p2);
    }
  }

  /** The flippers move the lit lanes (dir −1 = to the screen left). */
  rotateLanes(dir: number): void {
    if (this.laneBlink > 0) return;
    const L = this.lanesLit;
    if (dir < 0) {
      const f = L[0];
      L[0] = L[1];
      L[1] = L[2];
      L[2] = f;
    } else {
      const l = L[2];
      L[2] = L[1];
      L[1] = L[0];
      L[0] = l;
    }
  }

  private updateLamps(rdt: number): void {
    const lm = this.lamps;
    if (!lm || !lm.instanceColor) return;
    this.lampT += rdt;
    for (let i = 0; i < 3; i++) if (this.laneCd[i] > 0) this.laneCd[i] -= rdt;
    if (this.laneBlink > 0) {
      this.laneBlink -= rdt;
      if (this.laneBlink <= 0) this.lanesLit.fill(false);
    }
    const blink = this.laneBlink > 0 ? (Math.sin(this.lampT * 30) > 0 ? 1 : 0.15) : 1;
    for (let i = 0; i < 3; i++) {
      const k = this.laneBlink > 0 ? blink : this.lanesLit[i] ? 1 : 0.07;
      lm.setColorAt(i, _c.setRGB(2.6 * k, 2.1 * k, 0.7 * k));
    }
    const jp = this.jackpotLit ? (Math.sin(this.lampT * 9) > 0 ? 1 : 0.2) : 0.06;
    for (let i = 3; i < 5; i++) lm.setColorAt(i, _c.setRGB(2.8 * jp, 0.9 * jp, 0.6 * jp));
    lm.instanceColor.needsUpdate = true;
  }

  /** Throw velocity (WORLD) for a ball at its LOCAL position to land in the plunger lane after `t` s. */
  throwTo(from: THREE.Vector3, t: number, out: THREE.Vector3): THREE.Vector3 {
    this.plungerPose(_p);
    out.subVectors(_p, from).divideScalar(t);
    out.y += 0.5 * Math.abs(CONFIG.physics.gravity) * t;
    return out;
  }

  /** Lock a ball in the plunger lane (pulled back): pose + zero velocity. */
  holdInLane(b: Ball, pull: number, y = -1): void {
    this.plungerPull = pull;
    b.rail = -1;
    b.glide = 0;
    this.toWorld(PLUNGER.x, y > 0 ? y : Math.max(0.5, Math.min(4, b.d.y)), PLUNGER.z - pull * 10, _p);
    b.body.setTranslation(_p, true);
    b.body.setRotation(this.q, true);
    b.body.setLinvel(_rv0, true);
    b.body.setAngvel(_rv0, true);
  }

  /** N06-b · `pinball shot …`: put a ball on the deck below a shot, rolling at it (filming the rail rides). */
  shot(b: Ball, kind: 'left' | 'right' | 'loop' | 'lanes'): void {
    let x: number, z: number, sp: number;
    if (kind === 'loop') {
      x = this.loopDef.x;
      z = this.loopDef.z - 110;
      sp = 40;
    } else if (kind === 'lanes') {
      x = X(LANES.u[1]);
      z = 1300;
      sp = 34;
    } else {
      const m = this.rampDefs[kind === 'left' ? 0 : 1].pts[0];
      x = m.x;
      z = m.z - 90;
      sp = 36;
    }
    this.toWorld(x, 1.3, z, _p);
    b.rail = -1;
    b.railCd = 0;
    b.body.setTranslation(_p, true);
    b.body.setRotation(this.q, true);
    b.body.setAngvel(_rv0, true);
    _n.set(0, 0, sp);
    this.kick(b, _n);
    b.pv.copy(_n);
  }

  launch(b: Ball, speed: number): void {
    this.plungerPull = 0;
    _n.set(0, 0.6, speed);
    this.kick(b, _n);
    this.host.hit(this, 'plunger', b, -1, this.toWorld(PLUNGER.x, 4, PLUNGER.headZ, _p2));
  }

  dropTarget(i: number, b: Ball | null): void {
    if (!this.targetUp[i]) return;
    this.targetUp[i] = false;
    this.targetCols[i]?.setEnabled(false);
    const T = this.targetDefs[i];
    this.host.hit(this, 'target', b, i, this.toWorld(T.x, 6, T.z, _p2));
    if (this.targetUp.every((u, k) => !u || this.dead[PART.target + k] === 1)) {
      this.jackpotLit = true;
      this.host.hit(this, 'bank', b, 0, _p2);
    }
  }

  resetTargets(): void {
    for (let i = 0; i < 5; i++) {
      if (this.dead[PART.target + i]) continue;
      this.targetUp[i] = true;
      this.targetCols[i]?.setEnabled(true);
    }
  }

  /** Nudge: every ball on the table gets a shove, the table shudders. */
  nudge(balls: readonly Ball[], k = 1): void {
    this.shakeT = 0.45;
    this.shakeK = Math.max(this.shakeK, k);
    const dv = PINBALL.nudge.dv * k;
    for (const b of balls) {
      if (b.on !== this) continue;
      if (b.rail >= 0) continue;
      _n.set(b.dv.x + (this.rnd() - 0.5) * 2 * dv, b.dv.y + 2.5 * k, b.dv.z + this.rnd() * dv * 0.6);
      this.kick(b, _n);
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number, rdt: number): void {
    this.updateLod();
    if (!this.built) return;
    if (this.farOn) return; // nothing near is drawn: the far LOD stands still (the board sleeps too)
    this.updateLamps(rdt);
    // spinner + plunger + targets
    if (this.spinW > 0.01) {
      this.spinA += this.spinW * dt;
      this.spinAcc += this.spinW * dt;
      this.spinW *= Math.exp(-dt * 0.6);
      while (this.spinAcc > Math.PI * 2) {
        this.spinAcc -= Math.PI * 2;
        this.host.hit(this, 'spinner', null, 0, this.toWorld(this.spinDef.x, 10, this.spinDef.z, _p2));
      }
    }
    for (let i = 0; i < 5; i++) this.targetDrop[i] += ((this.targetUp[i] ? 0 : 1) - this.targetDrop[i]) * Math.min(1, dt * 8);
    this.updateMovers(dt);
    this.updateFlipVisual();
    // flashes
    const fm = this.flashes;
    if (fm && fm.instanceColor) {
      let any = false;
      for (let i = 0; i < 5; i++) {
        const f = this.flash[i];
        if (f <= 0 && this.flashShown[i] === 0) continue;
        const k = this.dead[PART.bumper + i] ? 0 : f;
        fm.setColorAt(i, _c.setRGB(2.2 * k, 1.1 * k, 2.6 * k));
        const B = this.bumperDefs[i];
        _m.compose(_p.set(B.x, 0.3, B.z), _q.identity(), _s.setScalar(1 + (1 - f) * 0.7));
        fm.setMatrixAt(i, _m);
        this.flashShown[i] = f > 0 ? 1 : 0;
        this.flash[i] = Math.max(0, f - rdt * 3.2);
        any = true;
      }
      if (any) {
        fm.instanceColor.needsUpdate = true;
        fm.instanceMatrix.needsUpdate = true;
      }
    }
    // shudder
    if (this.shakeT > 0) {
      this.shakeT -= rdt;
      const a = Math.max(0, this.shakeT) * this.shakeK * 2.2;
      this.deck.position.set(Math.sin(this.shakeT * 71) * a, Math.sin(this.shakeT * 53) * a * 0.4, Math.sin(this.shakeT * 37) * a * 0.6);
      if (this.shakeT <= 0) this.deck.position.set(0, 0, 0);
    }
    // collapse visuals
    if (this.collapseT >= 0 || this.collapsed) this.updateSections();
    if (this.legsMoving) {
      this.legClock += dt;
      for (const L of this.legs) if (L.bendT >= 0 && this.legClock >= L.bendT) L.bend = Math.min(1, (this.legClock - L.bendT) / 0.8);
      this.updateLegs();
    }
  }

  private flashShown = new Uint8Array(5);
  private legsMoving = false;
  private legClock = 0;

  private updateMovers(dt: number): void {
    const im = this.movers;
    if (!im) return;
    for (let i = 0; i < 5; i++) {
      const T = this.targetDefs[i];
      const hide = this.dead[PART.target + i] || this.collapseT >= 0 || this.collapsed;
      const sink = this.targetDrop[i] * 7.5;
      _m.compose(_p.set(T.x, 4 - sink, T.z), _q.identity(), _s.set(hide ? 0 : T.w / 2 - 0.3, 4, 1));
      im.setMatrixAt(i, _m);
    }
    const S = this.spinDef;
    _q.setFromAxisAngle(AX_X, this.spinA);
    _v.set(0, -4.5, 0).applyQuaternion(_q);
    const sh = this.dead[PART.spinner] || this.collapsed || this.collapseT >= 0;
    _m.compose(_p.set(S.x + _v.x, 14 + _v.y, S.z + _v.z), _q, _s.set(sh ? 0 : S.w / 2, 4.5, 0.3));
    im.setMatrixAt(5, _m);
    _m.compose(_p.set(PLUNGER.x, 4, PLUNGER.headZ - this.plungerPull * 10), _q.identity(), _s.set(this.collapsed ? 0 : 20, 3.5, 2.5));
    im.setMatrixAt(6, _m);
    im.instanceMatrix.needsUpdate = true;
    void dt;
  }

  private updateFlipVisual(): void {
    const im = this.flipMesh;
    if (!im) return;
    for (let i = 0; i < this.flips.length; i++) {
      const F = this.flips[i];
      const sx = F.def.len / 90;
      if (F.dead && !F.detached) {
        _m.makeScale(0, 0, 0);
      } else if (F.detached && F.body) {
        const t = F.body.translation(_rv), r = F.body.rotation(_rq);
        _m.compose(_p.set(t.x, t.y, t.z), _q.set(r.x, r.y, r.z, r.w), _s.set(sx, 1, 1));
        _m.premultiply(this.Minv);
      } else {
        const th = F.def.rest + (F.def.up - F.def.rest) * F.a;
        _m.compose(_p.set(F.def.px, 0.2, F.def.pz), _q.setFromAxisAngle(AX_Y, th), _s.set(sx, 1, 1));
      }
      im.setMatrixAt(i, _m);
    }
    im.instanceMatrix.needsUpdate = true;
  }

  // ─────────────────────────────── destruction ───────────────────────────────
  private hideEl(el: number): void {
    for (let g = 0; g < this.meshes.length; g++) {
      const rs = this.ranges[g]?.get(el);
      if (!rs) continue;
      const attr = this.meshes[g].geometry.getAttribute('aSec') as THREE.BufferAttribute;
      const hidden = this.slot * PER_SLOT + SEC_HIDDEN;
      for (const r of rs) for (let i = r.start; i < r.start + r.count; i++) attr.setX(i, hidden);
      attr.needsUpdate = true;
    }
    for (const c of this.elCols.get(el) ?? []) c.setEnabled(false);
  }

  breakPart(part: number, hit: DamageHit | null): void {
    if (part < 0 || part >= NPARTS || this.dead[part]) return;
    this.dead[part] = 1;
    const ctx = this.ctx;
    const deb = ctx.damage?.debris;
    if (part < PART.flipper) {
      const i = part - PART.bumper;
      const B = this.bumperDefs[i];
      this.hideEl(part);
      this.toWorld(B.x, 8, B.z, _p);
      ctx.glass?.shatterSphere(_p, 60, { speed: 300, source: 'pinball.bumper' });
      deb?.burst(_p, { count: 14, size: 2.6, look: 'neon', color: i % 2 ? 0xff7a6b : 0xb8a6e8, speed: 26 });
      deb?.burst(_p, { count: 8, size: 3.5, look: 'metal', speed: 18 });
      ctx.fx.blast?.({ position: _p.clone(), tier: 'medium', style: 'neon', damage: false, legacy: false, source: 'pinball.bumper', fireball: 9, radius: 30 });
      this.host.broke(this, 'bumper', _p);
    } else if (part < PART.sling) {
      this.detachFlipper(part - PART.flipper, hit);
    } else if (part < PART.target) {
      const S = this.slingDefs[part - PART.sling];
      this.hideEl(part);
      this.toWorld((S.ax + S.bx + S.cx) / 3, 4, (S.az + S.bz + S.cz) / 3, _p);
      deb?.burst(_p, { count: 12, size: 3, look: 'paint', color: 0xf4f1ea, speed: 20 });
      this.host.broke(this, 'slingshot', _p);
    } else if (part < PART.ramp) {
      const i = part - PART.target;
      this.targetUp[i] = false;
      this.targetCols[i]?.setEnabled(false);
      const T = this.targetDefs[i];
      this.toWorld(T.x, 4, T.z, _p);
      deb?.burst(_p, { count: 6, size: 2.5, look: 'metal', speed: 16 });
      this.host.broke(this, 'drop target', _p);
    } else if (part < PART.loop) {
      this.collapseRamp(part - PART.ramp);
    } else if (part === PART.loop) {
      this.hideEl(part);
      this.tubeDebris((t, out) => this.loopPt(t, out), 8);
      this.toWorld(this.loopDef.x, this.loopDef.r, this.loopDef.z, _p);
      this.host.broke(this, 'loop', _p);
    } else if (part === PART.spinner) {
      this.hideEl(part);
      this.toWorld(this.spinDef.x, 10, this.spinDef.z, _p);
      deb?.burst(_p, { count: 6, size: 3, look: 'metal', speed: 22 });
      this.host.broke(this, 'spinner', _p);
    } else if (part === PART.backbox) {
      this.board?.shatter();
      this.toWorld(0, 0, BACKBOX.z, _p);
      _p.y += BACKBOX.h / 2;
      deb?.burst(_p, { count: 20, size: 3, look: 'neon', color: 0xffa040, speed: 30 });
      ctx.glass?.shatterSphere(_p, 120, { speed: 340, source: 'pinball.backbox' });
      this.host.broke(this, 'scoreboard', _p);
    } else {
      // a leg
      const L = this.legs[part - PART.leg];
      if (L) {
        L.dead = true;
        L.bendT = this.legClock;
        this.legsMoving = true;
        if (L.col) {
          ctx.physics.removeCollider(L.col);
          L.col = null;
        }
      }
      let deadLegs = 0;
      for (let k = 0; k < LEG_Z.length * 2; k++) if (this.dead[PART.leg + k]) deadLegs++;
      if (deadLegs >= 2 && this.standing) this.startCollapse();
      else {
        _p.set(L.top.x, L.base + L.h / 2, L.top.z).applyAxisAngle(AX_Y, this.f.yaw).add(this.root.position);
        this.host.broke(this, 'leg', _p);
      }
    }
  }

  private detachFlipper(i: number, hit: DamageHit | null): void {
    const F = this.flips[i];
    if (!F || F.detached || !F.body) return;
    F.detached = true;
    const body = F.body;
    body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
    if (hit) {
      _v.copy(hit.dir).multiplyScalar(Math.min(30, 6 + hit.amount * 0.02));
      _v.y += 8;
      body.setLinvel(_v, true);
      body.setAngvel({ x: (this.rnd() - 0.5) * 2, y: (this.rnd() - 0.5) * 3, z: (this.rnd() - 0.5) * 2 }, true);
    }
    this.ctx.physicsBudget.track(body, {
      owner: 'pinball', priority: 6,
      onRemove: () => {
        F.body = null;
        F.dead = true;
        F.detached = false;
      },
    });
    const t = body.translation(_rv);
    this.host.broke(this, 'flipper', _p.set(t.x, t.y, t.z));
  }

  private collapseRamp(i: number): void {
    const R = this.rampDefs[i];
    this.hideEl(PART.ramp + i);
    const pts = R.pts;
    this.tubeDebris((t, out) => {
      const f = t * (pts.length - 1);
      const j = Math.min(pts.length - 2, Math.floor(f));
      const k = f - j;
      return out.set(pts[j].x + (pts[j + 1].x - pts[j].x) * k, pts[j].y + (pts[j + 1].y - pts[j].y) * k, pts[j].z + (pts[j + 1].z - pts[j].z) * k);
    }, 8);
    const m = R.pts[5];
    this.host.broke(this, 'ramp', this.toWorld(m.x, m.y, m.z, _p));
  }

  /** Dynamic tube sections along a deck curve (D01 debris bodies, capped by the debris budget). */
  private tubeDebris(at: (t: number, out: THREE.Vector3) => THREE.Vector3, n: number): void {
    const deb = this.ctx.damage?.debris;
    if (!deb) return;
    for (let j = 0; j < n; j++) {
      at(j / n, _p);
      at((j + 1) / n, _p2);
      _v.subVectors(_p2, _p);
      const len = _v.length();
      _w.addVectors(_p, _p2).multiplyScalar(0.5);
      this.toWorld(_w.x, _w.y, _w.z, _w);
      this.dirToWorld(_v.normalize(), _v);
      _q.setFromUnitVectors(AX_Y, _v);
      deb.spawn({
        position: _w.clone(), quaternion: _q.clone(), half: new THREE.Vector3(0.9, len / 2, 0.9), shape: 'cylinder', look: 'metal', color: 0xd8dde4,
        velocity: new THREE.Vector3((this.rnd() - 0.5) * 8, 2 + this.rnd() * 6, (this.rnd() - 0.5) * 8), mass: 900, life: 40,
      });
    }
  }

  // ─────────────────────────────── TILT collapse ───────────────────────────────
  startCollapse(): void {
    if (!this.standing || !this.built) return;
    this.collapseT = 0;
    this.landedFirst = false;
    this.buildGuard();
    for (const m of this.meshes) m.frustumCulled = false;
    // legs fold one pair after the other, bottom first
    for (let i = 0; i < this.legs.length; i++) {
      const L = this.legs[i];
      if (L.backbox) continue;
      if (L.bendT < 0) L.bendT = this.legClock + Math.floor(i / 2) * 0.22 + this.rnd() * 0.12;
      L.dead = true;
    }
    this.legsMoving = true;
    // the wire ramps tear apart into tube sections
    for (let i = 0; i < 2; i++) {
      if (this.dead[PART.ramp + i]) continue;
      this.dead[PART.ramp + i] = 1;
      this.hideEl(PART.ramp + i);
      const pts = this.rampDefs[i].pts;
      this.tubeDebris((t, out) => {
        const f = t * (pts.length - 1);
        const j = Math.min(pts.length - 2, Math.floor(f));
        const k = f - j;
        return out.set(pts[j].x + (pts[j + 1].x - pts[j].x) * k, pts[j].y + (pts[j + 1].y - pts[j].y) * k, pts[j].z + (pts[j + 1].z - pts[j].z) * k);
      }, 5);
    }
    // canopy glass rains
    if (this.canopy) {
      this.toWorld(0, CANOPY.y, (CANOPY.z0 + CANOPY.z1) / 2, _p);
      this.ctx.glass?.shatterSphere(_p, 420, { speed: 260, falloff: 'none', chance: 1, source: 'pinball.tilt' });
    }
    this.host.collapsed(this, 'start');
  }

  private stepCollapse(dt: number): void {
    if (this.collapseT < 0) return;
    this.collapseT += dt;
    const t = this.collapseT;
    const ctx = this.ctx;
    const world = ctx.physics.world;
    // legs: colliders go as each leg buckles
    for (const L of this.legs) {
      if (L.backbox || L.bendT < 0) continue;
      if (this.legClock >= L.bendT && L.col) {
        ctx.physics.removeCollider(L.col);
        L.col = null;
      }
    }
    // sections turn dynamic bottom first, joined by fixed joints that snap
    for (let k = 0; k < NSEC; k++) {
      const S = this.sections[k];
      if (S.dyn || !S.body) continue;
      const at = 0.35 + k * 0.16;
      if (t < at) continue;
      S.dyn = true;
      S.at = t;
      const b = S.body;
      b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      b.setLinearDamping(PINBALL.collapse.linDamp);
      b.setAngularDamping(PINBALL.collapse.angDamp);
      b.setAdditionalSolverIterations(2);
      // a shove down the hill + a little twist so the pieces fold
      _v.set((this.rnd() - 0.5) * 3, -2, -4 - k * 0.6);
      this.dirToWorld(_v, _w);
      b.setLinvel(_w, true);
      _v.set((this.rnd() - 0.5) * 0.12, (this.rnd() - 0.5) * 0.05, (this.rnd() - 0.5) * 0.12);
      b.setAngvel(_v, true);
      ctx.physicsBudget.track(b, { owner: 'pinball', priority: 9 });
      if (k > 0) {
        const P = this.sections[k - 1];
        if (P.dyn && P.body) {
          const zEdge = SEC_EDGES[k];
          const j = world.createImpulseJoint(
            RAPIER.JointData.fixed({ x: 0, y: -3, z: zEdge - P.z }, { x: 0, y: 0, z: 0, w: 1 }, { x: 0, y: -3, z: zEdge - S.z }, { x: 0, y: 0, z: 0, w: 1 }),
            P.body, b, true,
          );
          this.joints.push(j);
          const [a0, a1] = PINBALL.collapse.jointBreakS;
          this.jointAt.push(t + a0 + this.rnd() * (a1 - a0));
        }
      }
    }
    // joints snap
    for (let i = 0; i < this.joints.length; i++) {
      const j = this.joints[i];
      if (!j || t < this.jointAt[i]) continue;
      try {
        world.removeImpulseJoint(j, true);
      } catch {
        /* gone with a body */
      }
      this.joints[i] = null;
      this.host.collapsed(this, 'snap');
    }
    // flippers tear loose
    if (t > 0.6) for (let i = 0; i < this.flips.length; i++) if (!this.flips[i].detached && !this.flips[i].dead) this.detachFlipper(i, null);
    // landings + fell through the world (+ a cap on the spin: 300 t slabs never cartwheel)
    const maxW = PINBALL.collapse.maxAng;
    for (const S of this.sections) {
      if (!S.dyn || !S.body || S.stopped) continue;
      const av = S.body.angvel(_rv);
      const aw = av.x * av.x + av.y * av.y + av.z * av.z;
      if (aw > maxW * maxW) {
        const k = maxW / Math.sqrt(aw);
        _rw.x = av.x * k;
        _rw.y = av.y * k;
        _rw.z = av.z * k;
        S.body.setAngvel(_rw, true);
      }
      const vy = S.body.linvel(_rv).y;
      if (!S.landed && S.vy < -7 && vy > -2) {
        S.landed = true;
        const p = S.body.translation(_rv);
        _p.set(p.x, p.y, p.z);
        if (!this.landedFirst) {
          this.landedFirst = true;
          ctx.features.shockwave?.spawn({ position: _p.clone(), tier: 'huge', source: 'pinball.tilt', damage: false });
        }
        for (let i = 0; i < 4; i++) {
          this.dirToWorld(_v.set((i - 1.5) * 160, 0, 0), _w).add(_p);
          ctx.fx.dust(_w, 3.2, 0xd9d2c5);
        }
        ctx.cameraRig.shake(0.7, 1.2);
        this.host.collapsed(this, 'land');
      }
      S.vy = vy;
      const p = S.body.translation(_rv);
      let g = 0;
      try {
        g = ctx.world.groundHeightAt(p.x, p.z);
      } catch {
        g = -1e9;
      }
      if (Number.isFinite(g) && p.y < g - 80) {
        S.body.setBodyType(RAPIER.RigidBodyType.Fixed, false);
        S.stopped = true;
      }
    }
    if (t > 14) {
      this.collapseT = -1;
      this.collapsed = true;
      this.host.collapsed(this, 'done');
    }
  }

  // ─────────────────────────────── N06-b: collapse ground guard ───────────────────────────────
  /**
   * Terrain colliders only exist near the player, so sections sliding 1 km away fell through the world. After the
   * build a sliced task samples the ground under the table (+ the valley below it) into an ABSOLUTE grid; the TILT
   * turns it into one heightfield that only the section colliders see (G_PINSEC: cars never touch it).
   */
  private startGuardSampling(): void {
    const C = PINBALL.collapse;
    this.toWorld(0, 0, (Z0 + Z_TOP) / 2, _p);
    let half = 0;
    for (const [x, z] of [[-HALF_W, Z0 - 400], [HALF_W, Z0 - 400], [-HALF_W, Z_TOP], [HALF_W, Z_TOP]]) {
      this.toWorld(x, 0, z, _p2);
      half = Math.max(half, Math.abs(_p2.x - _p.x), Math.abs(_p2.z - _p.z));
    }
    half += C.guardMargin;
    const n = Math.min(96, Math.max(8, Math.ceil((2 * half) / Math.max(8, C.guardCell))));
    const off = this.ctx.origin.offset;
    this.guard = { cx: _p.x + off.x, cz: _p.z + off.z, n, cell: (2 * half) / n, h: new Float32Array((n + 1) * (n + 1)), next: 0 };
    const owner = `pinball.g${this.slot}`;
    this.ctx.tasks.cancel(owner);
    this.ctx.tasks.enqueue(owner, () => this.sampleGuard(48), 1);
  }

  /** Sample up to `k` grid points; true when the grid is complete. */
  private sampleGuard(k: number): boolean {
    const g = this.guard;
    if (!g) return true;
    const N = g.n + 1;
    const off = this.ctx.origin.offset;
    const half = (g.n * g.cell) / 2;
    for (let c = 0; c < k && g.next < N * N; c++, g.next++) {
      const idx = g.next;
      const i = Math.floor(idx / N), j = idx % N; // column-major: index = j + i·N (i along x, j along z)
      const x = g.cx - half + i * g.cell - off.x, z = g.cz - half + j * g.cell - off.z;
      let h = -50;
      try {
        h = this.ctx.world.groundHeightAt(x, z);
        if (!Number.isFinite(h)) h = -50;
      } catch {
        h = -50;
      }
      g.h[idx] = h - 0.3;
    }
    return g.next >= N * N;
  }

  private buildGuard(): void {
    const g = this.guard;
    if (!g || this.guardCol) return;
    if (g.next < (g.n + 1) * (g.n + 1)) {
      this.ctx.tasks.cancel(`pinball.g${this.slot}`);
      this.sampleGuard(1e9);
    }
    const off = this.ctx.origin.offset;
    try {
      const desc = RAPIER.ColliderDesc.heightfield(g.n, g.n, g.h, { x: g.n * g.cell, y: 1, z: g.n * g.cell }, RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES)
        .setTranslation(g.cx - off.x, 0, g.cz - off.z)
        .setCollisionGroups(groups(G_PINSEC, G_PINSEC))
        .setFriction(0.7);
      const c = this.ctx.physics.world.createCollider(desc);
      this.ctx.physics.tag(c, { kind: 'ground', material: 'dirt' });
      this.guardCol = c;
    } catch {
      this.guardCol = null;
    }
  }

  private updateSections(): void {
    const base = this.slot * PER_SLOT;
    const mats = SEC_UNIFORM.value;
    for (let k = 0; k < NSEC; k++) {
      const S = this.sections[k];
      if (!S.dyn || !S.body) continue;
      const t = S.body.translation(_rv), r = S.body.rotation(_rq);
      _m.compose(_p.set(t.x, t.y, t.z), _q.set(r.x, r.y, r.z, r.w), _s.set(1, 1, 1));
      _m2.makeTranslation(0, 0, -S.z);
      mats[base + k].copy(this.Minv).multiply(_m).multiply(_m2);
    }
  }

  /** Camera aim: the middle of the (sliding) sections, LOCAL. */
  focusPoint(out: THREE.Vector3): THREE.Vector3 {
    let n = 0;
    out.set(0, 0, 0);
    for (const S of this.sections) {
      if (!S.dyn || !S.body) continue;
      const t = S.body.translation(_rv);
      out.x += t.x;
      out.y += t.y;
      out.z += t.z;
      n++;
    }
    if (n === 0) return this.toWorld(0, 0, 760, out);
    return out.divideScalar(n);
  }

  /** Board / HUD helper: are all flippers usable? */
  get flippersLive(): number {
    let n = 0;
    for (const F of this.flips) if (!F.dead && !F.detached) n++;
    return n;
  }

  setFlip(side: 'left' | 'right', on: boolean, holdS = 0): void {
    for (const F of this.flips) {
      if (F.def.side !== side) continue;
      F.held = on;
      if (holdS > 0) F.cmdHold = holdS;
    }
  }

  dispose(): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    ctx.tasks.cancel(`pinball.t${this.slot}`);
    ctx.tasks.cancel(`pinball.g${this.slot}`);
    if (this.guardCol) ctx.physics.removeCollider(this.guardCol);
    this.guardCol = null;
    this.guard = null;
    this.far?.dispose();
    this.far = null;
    for (const j of this.joints) {
      if (!j) continue;
      try {
        world.removeImpulseJoint(j, true);
      } catch {
        /* already gone */
      }
    }
    this.joints.length = 0;
    for (const S of this.sections) {
      if (S.body) {
        ctx.physicsBudget.untrack(S.body);
        ctx.physics.removeBody(S.body);
      }
      S.body = null;
    }
    for (const F of this.flips) {
      if (F.body) {
        ctx.physicsBudget.untrack(F.body);
        ctx.physics.removeBody(F.body);
      }
      F.body = null;
    }
    for (const L of this.legs) if (L.col) ctx.physics.removeCollider(L.col);
    for (const c of this.loose) ctx.physics.removeCollider(c);
    this.loose.length = 0;
    this.handle?.unregister();
    this.handle = null;
    this.canopy?.unregister();
    this.canopy = null;
    for (const m of this.meshes) m.geometry.dispose();
    this.meshes.length = 0;
    for (const im of [this.flipMesh, this.movers, this.flashes, this.legMesh, this.lamps]) {
      if (!im) continue;
      im.geometry.dispose();
      im.dispose();
    }
    this.board?.dispose();
    this.board = null;
    this.root.removeFromParent();
    // the section matrices of this slot back to rest
    const base = this.slot * PER_SLOT;
    for (let k = 0; k < PER_SLOT; k++) if (k !== SEC_HIDDEN) SEC_UNIFORM.value[base + k].identity();
  }

  /** Neon targets / backbox chute point (LOCAL). */
  chutePoint(out: THREE.Vector3, spread: number): THREE.Vector3 {
    return this.toWorld(CHUTE.x + (this.rnd() - 0.5) * spread, CHUTE.y, CHUTE.z + (this.rnd() - 0.5) * 60, out);
  }

  /** LOCAL footprint test (horizontal) for resets under / near the table. */
  footprint(p: THREE.Vector3, pad: number): boolean {
    this.toDeck(p, _v);
    return _v.x > -HALF_W - pad && _v.x < HALF_W + pad && _v.z > Z0 - pad && _v.z < Z_TOP + 60 + pad;
  }

  /** The arc top (for cams / places). */
  static readonly ARC_Z = ARC_Z;
}

const _c = new THREE.Color();
const _rv0 = { x: 0, y: 0, z: 0 };
const _rw = { x: 0, y: 0, z: 0 };
const _aim = new THREE.Vector2();

/** A wall split at every section edge it crosses (and into ≤ 280 m pieces). */
function wallPieces(wd: { ax: number; az: number; bx: number; bz: number }): [number, number, number, number][] {
  const dx = wd.bx - wd.ax, dz = wd.bz - wd.az;
  const ts = [0, 1];
  if (Math.abs(dz) > 1e-6) for (const e of SEC_EDGES) {
    const t = (e - wd.az) / dz;
    if (t > 1e-4 && t < 1 - 1e-4) ts.push(t);
  }
  ts.sort((a, b) => a - b);
  const out: [number, number, number, number][] = [];
  for (let i = 0; i + 1 < ts.length; i++) {
    const len = Math.sqrt(dx * dx + dz * dz) * (ts[i + 1] - ts[i]);
    const n = Math.max(1, Math.ceil(len / 280));
    for (let j = 0; j < n; j++) {
      const t0 = ts[i] + ((ts[i + 1] - ts[i]) * j) / n, t1 = ts[i] + ((ts[i + 1] - ts[i]) * (j + 1)) / n;
      out.push([wd.ax + dx * t0, wd.az + dz * t0, wd.ax + dx * t1, wd.az + dz * t1]);
    }
  }
  return out;
}

