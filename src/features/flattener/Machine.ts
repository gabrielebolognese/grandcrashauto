import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { G_COLOSSUS } from '../colossus/Machine';
import { FLAT } from './config';
import { DIMS, rollerGeo, type RollerDims } from './geo';
import type { RollerSize } from './types';

const D2R = Math.PI / 180;
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _tt = { x: 0, y: 0, z: 0 };
const _tr = { x: 0, y: 0, z: 0, w: 1 };
const XAX = new THREE.Vector3(1, 0, 0);
const ZAX = new THREE.Vector3(0, 0, 1);
/** Who the kinematic drum shoves (cars are crushed by the crush line, never bulldozed). */
export const DRUM_FILTER = G.PROP | G.NPC | G.DEBRIS | G.PLANE | G.PLAYER;
let runIds = 1;

export interface RollerInput {
  fwd: number;
  turn: number;
  boost: boolean;
  brake: boolean;
}

/**
 * T6-N10 · One road roller (Tamper or Flattener): ONE kinematic-position body (the drum cylinder + the cab boxes),
 * moved every fixed step: drive, turn (articulated: the cab swings about the joint visually), ride height and tilt
 * fitted to the ground under the drum's contact line (5 samples across) and the rear axle, low-passed so it rides over
 * a slab pile. Never stopped (kinematic: static colliders don't touch it; what is in the way is flattened).
 * The drum is its own top-level group: posed from the machine while coupled, from the runaway body when loose.
 */
export class Roller {
  readonly D: RollerDims;
  readonly pos = new THREE.Vector3();
  yaw = 0;
  pitch = 0;
  roll = 0;
  speed = 0;
  steer = 0;
  spin = 0;
  /** Uncoupled lurch (rad, nose up) and its spring velocity. */
  lurch = 0;
  private lurchV = 0;
  coupled = true;
  /** In water too deep: steam. */
  wading = false;
  ai = false;
  aiDist = 0;
  aiWhistle = 6;
  aiYaw: number | null = null;
  /** AI: lateral offset (m, road right) kept from the road pose it follows (parade ranks keep their files). */
  aiOff = 0;
  readonly input: RollerInput = { fwd: 0, turn: 0, boost: false, brake: false };
  /** Distance driven (m). */
  odo = 0;
  readonly run = runIds++;
  readonly key = this.run;
  alive = true;
  /** Shake request (camera). */
  shake = 0;
  // interpolation
  private readonly pPos = new THREE.Vector3();
  private pYaw = 0;
  private pPitch = 0;
  private pRoll = 0;
  private pSteer = 0;
  private pSpin = 0;
  private pLurch = 0;
  readonly rootQ = new THREE.Quaternion();
  readonly up = new THREE.Vector3(0, 1, 0);
  // physics
  readonly body: RAPIER.RigidBody;
  readonly drumCol: RAPIER.Collider;
  private drumFilter = DRUM_FILTER;
  // drawing
  readonly root = new THREE.Group();
  readonly rearPivot = new THREE.Group();
  readonly drumG = new THREE.Group();
  readonly drumMesh: THREE.Mesh;
  private readonly win: THREE.Mesh;
  private fitT = 0;

  constructor(private ctx: GameContext, readonly size: RollerSize) {
    const D = (this.D = DIMS[size]);
    const geo = rollerGeo(size);
    const flat = libMaterial('vc.flat', ctx);
    const gloss = libMaterial('vc.glossy', ctx);
    const neon = libMaterial('emissive.neon', ctx);
    const mesh = (g: THREE.BufferGeometry, m: THREE.Material, name: string) => {
      const o = new THREE.Mesh(g, m);
      o.name = name;
      o.castShadow = true;
      o.receiveShadow = true;
      return o;
    };
    this.root.name = `flattener.${size}`;
    this.root.userData.owner = 'flattener';
    this.root.add(mesh(geo.front, flat, 'flattener.front'));
    this.rearPivot.position.set(0, 0, D.jointZ);
    const rear = mesh(geo.rear, flat, 'flattener.rear');
    rear.position.set(0, 0, -D.jointZ);
    this.win = new THREE.Mesh(geo.win, neon);
    this.win.name = 'flattener.windows';
    this.win.position.set(0, 0, -D.jointZ);
    this.rearPivot.add(rear, this.win);
    this.root.add(this.rearPivot);
    this.drumMesh = mesh(geo.drum, gloss, 'flattener.drum');
    this.drumG.name = 'flattener.drum';
    this.drumG.userData.owner = 'flattener';
    this.drumG.add(this.drumMesh);
    ctx.engine.scene.add(this.root, this.drumG);
    // physics
    const world = ctx.physics.world;
    this.body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, -500, 0));
    _q.setFromAxisAngle(ZAX, Math.PI / 2);
    this.drumCol = world.createCollider(
      RAPIER.ColliderDesc.cylinder(D.W / 2, D.R).setTranslation(0, D.R, 0).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setCollisionGroups(groups(G_COLOSSUS, DRUM_FILTER)).setFriction(0.8),
      this.body,
    );
    ctx.physics.tag(this.drumCol, { kind: 'misc', material: 'metal', data: { flattener: 1 } });
    for (const b of D.boxes) {
      const c = world.createCollider(
        RAPIER.ColliderDesc.cuboid(b.h.x, b.h.y, b.h.z).setTranslation(b.c.x, b.c.y, b.c.z).setCollisionGroups(groups(G_COLOSSUS, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE)).setFriction(0.8),
        this.body,
      );
      ctx.physics.tag(c, { kind: 'misc', material: 'metal', data: { flattener: 1 } });
    }
  }

  get cfg(): typeof FLAT.mega {
    return this.size === 'mega' ? FLAT.mega : FLAT.tamper;
  }

  groundAt(x: number, z: number, fallback = this.pos.y): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : fallback;
    } catch {
      return fallback;
    }
  }

  /** The kinematic drum lets the player through while it is pancaked (it rolls over it). */
  setDrumFilter(f: number): void {
    if (f === this.drumFilter) return;
    this.drumFilter = f;
    this.drumCol.setCollisionGroups(groups(G_COLOSSUS, f));
  }

  place(x: number, z: number, yaw: number): void {
    this.pos.set(x, this.groundAt(x, z, 0), z);
    this.yaw = yaw;
    this.speed = 0;
    this.steer = 0;
    this.fit(1, true);
    this.compose();
    this.poseBody(true);
    this.snapPrev();
  }

  snapPrev(): void {
    this.pPos.copy(this.pos);
    this.pYaw = this.yaw;
    this.pPitch = this.pitch;
    this.pRoll = this.roll;
    this.pSteer = this.steer;
    this.pSpin = this.spin;
    this.pLurch = this.lurch;
  }

  /** Ride height + tilt from 5 samples across the drum line and 2 at the rear axle (low-passed). */
  private fit(dt: number, snap = false): void {
    const D = this.D, C = this.cfg;
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    // left (+X local) = (cos yaw, −sin yaw)
    let sum = 0, best = -Infinity, hl = 0, hr = 0;
    for (let k = 0; k < 5; k++) {
      const u = (k / 4) * 2 - 1;
      const lx = (u * D.W) / 2;
      const g = this.groundAt(this.pos.x + lx * cy, this.pos.z - lx * sy);
      sum += g;
      if (g > best) best = g;
      if (k === 0) hr = g;
      if (k === 4) hl = g;
    }
    const hf = sum / 5 * 0.5 + best * 0.5;
    let hb = 0;
    const rx = D.W * 0.26;
    for (const s of [-1, 1]) {
      const lx = s * rx, lz = D.rearZ;
      hb += this.groundAt(this.pos.x + lx * cy + lz * sy, this.pos.z - lx * sy + lz * cy) * 0.5;
    }
    const wantP = Math.atan2(hf - hb, -D.rearZ);
    const wantR = Math.atan2(hl - hr, D.W);
    if (snap) {
      this.pitch = wantP;
      this.roll = wantR;
      this.pos.y = hf;
      return;
    }
    const k = 1 - Math.exp(-dt / Math.max(0.05, C.tiltS));
    this.pitch += (THREE.MathUtils.clamp(wantP, -0.6, 0.6) - this.pitch) * k;
    this.roll += (THREE.MathUtils.clamp(wantR, -0.5, 0.5) - this.roll) * k;
    const dy = hf - this.pos.y;
    this.pos.y += THREE.MathUtils.clamp(dy, -C.climb * 2.5 * dt, C.climb * dt);
    // never sink into the ground (a step up taller than the climb rate: it lifts at once, then eases)
    if (this.pos.y < best - this.D.R * 0.5) this.pos.y = best - this.D.R * 0.5;
  }

  compose(): void {
    _e.set(-(this.pitch + this.lurch), this.yaw, this.roll, 'YXZ');
    this.rootQ.setFromEuler(_e);
    this.up.set(0, 1, 0).applyQuaternion(this.rootQ);
  }

  private poseBody(teleport: boolean): void {
    _tt.x = this.pos.x;
    _tt.y = this.pos.y;
    _tt.z = this.pos.z;
    _tr.x = this.rootQ.x;
    _tr.y = this.rootQ.y;
    _tr.z = this.rootQ.z;
    _tr.w = this.rootQ.w;
    if (teleport) {
      this.body.setTranslation(_tt, true);
      this.body.setRotation(_tr, true);
    } else {
      this.body.setNextKinematicTranslation(_tt);
      this.body.setNextKinematicRotation(_tr);
    }
    if (this.drumCol.isEnabled() !== this.coupled) this.drumCol.setEnabled(this.coupled);
  }

  /** Is the water under the drum front deeper than the size's limit? */
  private deepAhead(): boolean {
    const w = this.ctx.world;
    const ax = this.pos.x + Math.sin(this.yaw) * this.D.R, az = this.pos.z + Math.cos(this.yaw) * this.D.R;
    try {
      if (!w.isDeepWater(ax, az)) return false;
      const g = this.groundAt(ax, az);
      return -g > this.cfg.maxWater || this.size === 'tamper';
    } catch {
      return false;
    }
  }

  fixedUpdate(dt: number): void {
    this.snapPrev();
    if (!this.alive) return;
    const C = this.cfg, inp = this.input;
    let top = ((inp.boost ? C.boostKmh : C.kmh) / 3.6) * (this.coupled ? 1 : 0.35);
    if (this.ai) top = (FLAT.ai.kmh / 3.6) * (this.size === 'mega' ? 1 : 0.5);
    let want = inp.fwd >= 0 ? inp.fwd * top : inp.fwd * top * 0.5;
    if (inp.brake) want = 0;
    const acc = (this.size === 'mega' ? 1.4 : 1.2) * (inp.brake ? 3 : 1);
    this.speed += THREE.MathUtils.clamp(want - this.speed, -acc * 1.6 * dt, acc * dt);
    if (Math.abs(this.speed) < 1e-3 && Math.abs(want) < 1e-3) this.speed = 0;
    this.wading = this.speed > 0.05 && this.deepAhead();
    if (this.wading) this.speed = Math.max(-1, this.speed - 8 * dt);
    // articulated steering: the turn rate needs motion (a touch even at a crawl)
    const maxRate = (this.ai ? FLAT.ai.turnDeg : C.turnDeg) * D2R;
    const rate = maxRate * Math.min(1, 0.12 + Math.abs(this.speed) / (C.kmh / 3.6));
    let turn = inp.turn;
    if (this.aiYaw !== null) turn = THREE.MathUtils.clamp(-wrap(this.aiYaw - this.yaw) / (maxRate * 0.6), -1, 1);
    this.yaw = wrap(this.yaw - turn * rate * dt * (this.speed < -0.05 ? -1 : 1));
    this.steer += (turn * FLAT.articulateDeg * D2R - this.steer) * (1 - Math.exp(-dt * 2.5));
    if (this.speed !== 0) {
      const d = this.speed * dt;
      this.pos.x += Math.sin(this.yaw) * d;
      this.pos.z += Math.cos(this.yaw) * d;
      this.odo += Math.abs(d);
      if (this.ai) this.aiDist += Math.abs(d);
    }
    // the lurch spring (uncoupled: the tower rocks back onto its jacks)
    const lt = this.coupled ? 0 : 5 * D2R;
    this.lurchV += ((lt - this.lurch) * 30 - this.lurchV * 4) * dt;
    this.lurch += this.lurchV * dt;
    if ((this.fitT -= dt) <= 0) {
      this.fitT = 1 / 30;
      this.fit(1 / 30 + dt);
    }
    if (this.coupled) this.spin += (this.speed * dt) / this.D.R;
    this.compose();
    this.poseBody(false);
  }

  /** Interpolated drawing pose (alpha = fixed-step fraction). */
  render(alpha: number): void {
    const a = alpha;
    const r = this.root;
    r.position.lerpVectors(this.pPos, this.pos, a);
    const yaw = this.pYaw + wrap(this.yaw - this.pYaw) * a;
    const pitch = this.pPitch + (this.pitch - this.pPitch) * a + this.pLurch + (this.lurch - this.pLurch) * a;
    const roll = this.pRoll + (this.roll - this.pRoll) * a;
    _e.set(-pitch, yaw, roll, 'YXZ');
    r.quaternion.setFromEuler(_e);
    this.rearPivot.rotation.y = -(this.pSteer + (this.steer - this.pSteer) * a);
    this.win.visible = GLOBAL_UNIFORMS.uNight.value > 0.3;
    if (this.coupled) {
      // the drum on its axle: root × T(0, R, 0) × Rx(spin)
      const spin = this.pSpin + (this.spin - this.pSpin) * a;
      _p.set(0, this.D.R, 0).applyQuaternion(r.quaternion).add(r.position);
      this.drumG.position.copy(_p);
      _q2.setFromAxisAngle(XAX, spin);
      this.drumG.quaternion.copy(r.quaternion).multiply(_q2);
    }
  }

  /** The drum mount (LOCAL world, at the axle) and the machine's orientation × spin. */
  mount(outP: THREE.Vector3, outQ: THREE.Quaternion): void {
    outP.set(0, this.D.R, 0).applyQuaternion(this.rootQ).add(this.pos);
    outQ.copy(this.rootQ).multiply(_q2.setFromAxisAngle(XAX, this.spin));
  }

  /** LOCAL world point of a rear-frame point (stacks, whistle, eye), articulation included. */
  rearPoint(local: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    this.rearPivot.updateMatrixWorld(true);
    _m.copy(this.rearPivot.matrixWorld);
    return out.set(local.x, local.y, local.z - this.D.jointZ).applyMatrix4(_m);
  }

  originShift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.pPos.x -= dx;
    this.pPos.z -= dz;
  }

  dispose(): void {
    this.alive = false;
    this.root.removeFromParent();
    this.drumG.removeFromParent();
    try {
      this.ctx.physics.world.removeRigidBody(this.body);
    } catch {
      /* world gone */
    }
  }
}

export function wrap(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}
