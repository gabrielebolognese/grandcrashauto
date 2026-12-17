import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext, TrailHandle } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import type { BeamUniforms, LaserUniforms, ShadowUniforms } from './Beam';
import { aimMesh } from './Beam';
import { BossBar } from './BossBar';
import { UFO } from './config';
import { Drones } from './Drones';
import { TractorLift } from './Lift';
import type { UfoSound } from './sound';
import { CORE_R, CORE_Y, DOME_R, DOME_Y, EMIT_Y, POD_SIZE, podPos, type HullUniforms, type RimUniforms } from './UfoMesh';

/**
 * Y04 · ONE mothership: state machine arrive → hover → open → dying → wreck. Positions are ABSOLUTE (x / z) and turned
 * LOCAL every frame (meshes are `noOriginShift`, the kinematic body is moved by core and re-aimed each step). Owns its
 * meshes (shared geometry / materials come from UfoAssets), the kinematic compound, the D01 pods + core, the beam lift,
 * the laser, the drones and the boss bar.
 */

export type UfoState = 'arrive' | 'hover' | 'open' | 'dying' | 'wreck';

/** Shared, session-long assets (UfoSystem builds them once). */
export interface UfoAssets {
  hullGeo: THREE.BufferGeometry;
  hullMat: THREE.MeshStandardMaterial;
  hullU: HullUniforms;
  rim: THREE.InstancedMesh;
  rimU: RimUniforms;
  glow: THREE.InstancedMesh;
  beam: THREE.Mesh;
  beamU: BeamUniforms;
  laser: THREE.Mesh;
  laserU: LaserUniforms;
  shadow: THREE.Mesh;
  shadowU: ShadowUniforms;
  droneGeo: THREE.BufferGeometry;
  sound: UfoSound;
}

const NPOD = 8;
const PI2 = Math.PI * 2;
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _col = new THREE.Color();
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _pt = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector3;
const _h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const ZERO = new THREE.Vector3();
const PODS_ALL = 0xff;

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const rnd = (a: number, b: number): number => a + Math.random() * (b - a);

interface LaserShot {
  phase: 'idle' | 'charge' | 'burn';
  t: number;
  /** ABSOLUTE aim start / end (x, y, z), plane = track the player's plane. */
  sx: number; sy: number; sz: number;
  ex: number; ey: number; ez: number;
  plane: boolean;
  /** Model-space emitter. */
  mx: number; my: number; mz: number;
  blasts: number;
  tick: number;
  hitX: number; hitY: number; hitZ: number;
  name: string;
}

export class Mothership {
  readonly group = new THREE.Group();
  state: UfoState = 'arrive';
  t = 0;
  clock = 0;
  readonly k: number;
  /** Anchor (ABSOLUTE) the loop circles, current centre (ABSOLUTE x / z, world y), ground under the anchor. */
  anchorX: number; anchorZ: number;
  ax = 0; az = 0; y = 0;
  groundY = 0;
  yaw = 0;
  private loopA = 0;
  private body: RAPIER_T.RigidBody | null = null;
  private readonly podCol = new Float64Array(NPOD).fill(-1);
  private coreCol = -1;
  private readonly podH: (DestructibleHandle | null)[] = new Array(NPOD).fill(null);
  private coreH: DestructibleHandle | null = null;
  readonly podHp = new Float32Array(NPOD);
  private readonly podPulse = new Float32Array(NPOD);
  private podAlive = PODS_ALL;
  private podPending = 0;
  private readonly podDummies: THREE.Object3D[] = [];
  private readonly deathDummies: THREE.Object3D[] = [];
  private readonly trails: TrailHandle[] = [];
  coreHp: number;
  private corePulse = 0;
  private open = 0;
  private forceDown = false;
  private killQ: number[] = [];
  private killT = 0;
  private readonly deadH: DestructibleHandle[] = [];
  readonly lift: TractorLift;
  readonly drones: Drones;
  private readonly bar = new BossBar();
  // ── beam ──
  beamOn = false;
  private beamEnable = 0;
  private beamA = 0;
  /** Ground spot (ABSOLUTE x / z) and its ground y, the target, the mode, timers. */
  spotX = 0; spotZ = 0; spotY = 0;
  private tgtX = 0; private tgtZ = 0;
  beamMode: 'auto' | 'me' | 'point' = 'auto';
  beamName = '';
  private dwellT = 0;
  private holdT = 0;
  private groundT = 0;
  // ── laser ──
  readonly laser: LaserShot = {
    phase: 'idle', t: 0, sx: 0, sy: 0, sz: 0, ex: 0, ey: 0, ez: 0, plane: false, mx: 0, my: 0, mz: 0, blasts: 0, tick: 0,
    hitX: 0, hitY: 0, hitZ: 0, name: '',
  };
  private laserT = 8;
  private planeCd = 0;
  lasersFired = 0;
  private readonly dmgList: DestructibleHandle[] = [];
  // ── death ──
  private fallY0 = 0;
  private dvx = 0; private dvz = 0;
  private split = false;
  private splitT = 0;
  private impactT = -1;
  private secondBoom = -1;
  private slowT = 0;
  private readonly halfA = new THREE.Matrix4();
  private readonly halfB = new THREE.Matrix4();
  // ── misc ──
  private surgeT = 0;
  private soundT = 0;
  private shookArrive = false;
  private wreckBodies: RAPIER_T.RigidBody[] = [];
  private flashT = 0;
  disposed = false;
  readonly spawnedAt: number;

  constructor(private readonly ctx: GameContext, private readonly as: UfoAssets, ax: number, az: number) {
    this.k = Math.max(0.2, UFO.diameter / 420);
    this.anchorX = ax;
    this.anchorZ = az;
    this.coreHp = UFO.core.hp;
    this.spawnedAt = performance.now();
    const o = ctx.origin.offset;
    this.groundY = this.groundAbs(ax, az);
    this.loopA = Math.random() * PI2;
    this.ax = ax + Math.cos(this.loopA) * UFO.loopR;
    this.az = az + Math.sin(this.loopA) * UFO.loopR;
    this.y = Math.max(this.groundY + UFO.altitude, UFO.arriveFrom);
    this.yaw = Math.random() * PI2;
    this.spotX = this.tgtX = this.ax;
    this.spotZ = this.tgtZ = this.az;
    this.spotY = this.groundY;
    for (let i = 0; i < NPOD; i++) this.podHp[i] = UFO.pods.hp;

    // meshes: the hull, the rim lights and the glow balls ride the group (model space); beam / laser / shadow are
    // placed in the world each frame
    const hull = new THREE.Mesh(as.hullGeo, as.hullMat);
    hull.frustumCulled = false;
    this.group.add(hull, as.rim, as.glow);
    as.rim.visible = true;
    as.glow.visible = true;
    for (let i = 0; i < NPOD; i++) {
      const d = new THREE.Object3D();
      podPos(i, NPOD, d.position);
      this.group.add(d);
      this.podDummies.push(d);
    }
    const deathPts: [number, number, number][] = [[-150, -8, 60], [140, -8, -80], [30, -12, 170], [-60, 5, -160], [0, -30, 0], [180, 0, 40]];
    for (const [x, y, z] of deathPts) {
      const d = new THREE.Object3D();
      d.position.set(x, y, z);
      this.group.add(d);
      this.deathDummies.push(d);
    }
    this.group.userData.noOriginShift = true;
    this.group.userData.owner = 'ufo';
    this.group.scale.setScalar(this.k);
    for (const m of [as.beam, as.laser, as.shadow]) {
      m.userData.noOriginShift = true;
      m.userData.owner = 'ufo';
      m.visible = false;
    }
    const scene = ctx.engine.scene;
    scene.add(this.group, as.beam, as.laser, as.shadow);
    // shared uniforms back to the start (a previous mothership may have split)
    as.hullU.uOpen.value = 0;
    as.hullU.uCap.value = 0;
    as.hullU.uGlow.value = 1;
    as.hullU.uHalfA.value.identity();
    as.hullU.uHalfB.value.identity();
    as.rimU.uPower.value = 1;

    this.lift = new TractorLift(ctx);
    this.lift.onAbduct = (kind, x, y, z) => this.onAbduct(kind, x, y, z);
    this.drones = new Drones(ctx, as.droneGeo, as.hullMat, this);
    scene.add(this.drones.mesh);

    this.place();
    this.buildBody();
    this.registerPods();
    _a.set(this.ax - o.x, this.groundY, this.az - o.z);
    ctx.env.holdWeather?.('ufo', 'cloudy');
    as.sound.arrive(this.soundGain(2600));
  }

  // ─────────────────────────────── helpers ───────────────────────────────
  private groundAbs(ax: number, az: number): number {
    const o = this.ctx.origin.offset;
    try {
      const g = this.ctx.world.groundHeightAt(ax - o.x, az - o.z);
      return Number.isFinite(g) ? Math.max(g, 0) : 0;
    } catch {
      return 0;
    }
  }

  /** Model point → LOCAL world (out). */
  toWorld(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x, y, z).applyMatrix4(this.group.matrixWorld);
  }

  /** Distance gain for sounds from the camera to the disc. */
  private soundGain(reach: number): number {
    const o = this.ctx.origin.offset;
    const c = this.ctx.engine.camera.position;
    const dx = c.x - (this.ax - o.x), dy = c.y - this.y, dz = c.z - (this.az - o.z);
    const d = Math.max(0, Math.sqrt(dx * dx + dy * dy + dz * dz) - 200 * this.k);
    return Math.max(0, 1 - d / reach);
  }

  get podsLeft(): number {
    let n = 0;
    for (let i = 0; i < NPOD; i++) if (this.podAlive & (1 << i)) n++;
    return n;
  }

  get alive(): boolean {
    return this.state !== 'wreck' && !this.disposed;
  }

  /** Aim point (LOCAL) for homing / `target ufo`: the nearest live pod, the core when open, else the dome. */
  aimPoint(out: THREE.Vector3): THREE.Vector3 {
    if (this.state === 'open') return this.toWorld(0, CORE_Y, 0, out);
    return this.toWorld(0, EMIT_Y + 10, 0, out);
  }

  // ─────────────────────────────── physics + D01 ───────────────────────────────
  private buildBody(): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const k = this.k;
    const o = ctx.origin.offset;
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(this.ax - o.x, this.y, this.az - o.z));
    const tag = (c: RAPIER_T.Collider, id: number) => ctx.physics.tag(c, { kind: 'building', material: 'metal', id, data: { ufo: id } });
    const mk = (d: RAPIER_T.ColliderDesc, id: number): RAPIER_T.Collider => {
      d.setCollisionGroups(groups(G.WORLD)).setFriction(0.6);
      const c = world.createCollider(d, body);
      tag(c, id);
      return c;
    };
    mk(RAPIER.ColliderDesc.cylinder(8 * k, 204 * k).setTranslation(0, -3 * k, 0), -1);
    mk(RAPIER.ColliderDesc.cylinder(11 * k, 58 * k).setTranslation(0, 18 * k, 0), -1);
    mk(RAPIER.ColliderDesc.cylinder(6 * k, 150 * k).setTranslation(0, -14 * k, 0), -1);
    // the lower dome (bodies in the beam vanish 10 m below it, before they touch it)
    mk(RAPIER.ColliderDesc.cylinder(13 * k, 50 * k).setTranslation(0, -40 * k, 0), -1);
    for (let i = 0; i < NPOD; i++) {
      podPos(i, NPOD, _a);
      const c = mk(RAPIER.ColliderDesc.ball(POD_SIZE * 1.25 * k).setTranslation(_a.x * k, _a.y * k, _a.z * k), i);
      this.podCol[i] = c.handle;
    }
    this.body = body;
  }

  private addCoreCollider(): void {
    if (!this.body || this.coreCol >= 0) return;
    const k = this.k;
    const d = RAPIER.ColliderDesc.ball(CORE_R * 1.1 * k).setTranslation(0, CORE_Y * k, 0).setCollisionGroups(groups(G.WORLD));
    const c = this.ctx.physics.world.createCollider(d, this.body);
    this.ctx.physics.tag(c, { kind: 'building', material: 'metal', id: 99, data: { ufo: 99 } });
    this.coreCol = c.handle;
    this.coreH?.bindCollider(c.handle);
  }

  private registerPods(): void {
    const D = this.ctx.damage;
    if (!D) return;
    this.group.updateMatrixWorld(true);
    for (let i = 0; i < NPOD; i++) {
      podPos(i, NPOD, _b);
      this.toWorld(_b.x, _b.y, _b.z, _a);
      const idx = i;
      this.podH[i] = D.register({
        kind: 'misc', material: 'metal', center: _a, radius: POD_SIZE * 1.8 * this.k, hp: UFO.pods.hp, owner: this,
        colliders: [this.podCol[i]],
        resist: { shake: 0, flood: 0, crush: 0 },
        onHit: (h) => {
          this.podPulse[idx] = 1;
          this.podHp[idx] = Math.max(0, h.hp);
        },
        onDestroyed: () => {
          this.podPending |= 1 << idx;
        },
      });
    }
  }

  private registerCore(): void {
    const D = this.ctx.damage;
    if (!D || this.coreH) return;
    this.toWorld(0, CORE_Y, 0, _a);
    this.coreH = D.register({
      kind: 'misc', material: 'metal', center: _a, radius: CORE_R * 1.6 * this.k, hp: Infinity, owner: this,
      resist: { shake: 0, flood: 0, crush: 0 },
      onHit: (_h, hit) => this.onCoreHit(hit),
    });
    if (this.coreCol >= 0) this.coreH.bindCollider(this.coreCol);
  }

  private onCoreHit(hit: DamageHit): void {
    if (this.state !== 'open' || this.open < 0.3) return;
    const src = hit.input.source ?? '';
    if (src.startsWith('ufo')) return;
    const mul = src.startsWith('hero') ? UFO.core.heroMul : 1;
    this.coreHp = Math.max(0, this.coreHp - Math.max(0, hit.amount) * mul);
    this.corePulse = 1;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** Group transform from the state (LOCAL). */
  private place(): void {
    const o = this.ctx.origin.offset;
    this.group.position.set(this.ax - o.x, this.y, this.az - o.z);
    if (this.state !== 'dying' && this.state !== 'wreck') this.group.quaternion.setFromAxisAngle(Y_AXIS, this.yaw);
    this.group.updateMatrixWorld(true);
  }

  update(dt: number): void {
    if (this.disposed) return;
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    this.t += dt;
    this.clock += dt;
    while (this.deadH.length) this.deadH.pop()!.unregister();
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('ufo', null);
    }
    switch (this.state) {
      case 'arrive': this.stepArrive(dt); break;
      case 'hover':
      case 'open': this.stepHover(dt); break;
      case 'dying': this.stepDying(dt); break;
      case 'wreck': this.stepWreck(dt); break;
    }
    this.place();
    if (this.state === 'hover' || this.state === 'open') {
      this.processPods();
      this.stepBeam(dt);
      this.stepLaser(dt);
    } else {
      this.beamOn = false;
    }
    this.drones.update(dt);
    this.visuals(dt);
    this.syncDamage();
    this.updateBar();
    this.updateSound();
  }

  fixedUpdate(dt: number): void {
    if (this.disposed) return;
    const b = this.body;
    if (b) {
      // from the ABSOLUTE state (the group's LOCAL position may predate an origin shift this frame)
      const o = this.ctx.origin.offset;
      _t.x = this.ax - o.x;
      _t.y = this.y;
      _t.z = this.az - o.z;
      b.setNextKinematicTranslation(_t);
      const q = this.group.quaternion;
      _r.x = q.x;
      _r.y = q.y;
      _r.z = q.z;
      _r.w = q.w;
      b.setNextKinematicRotation(_r);
    }
    this.lift.fixedUpdate(dt);
    this.drones.fixedUpdate();
  }

  private stepArrive(dt: number): void {
    const T = Math.max(1, UFO.arriveS);
    const u = Math.min(1, this.t / T);
    const top = Math.max(UFO.arriveFrom, this.groundY + UFO.altitude + 200);
    const e = 1 - Math.pow(1 - u, 3);
    this.y = top + (this.groundY + UFO.altitude - top) * e;
    this.yaw += UFO.spin * 2.5 * dt * (1 - u);
    if (!this.shookArrive && u > 0.55) {
      this.shookArrive = true;
      const g = this.soundGain(1800);
      if (g > 0.05) this.ctx.cameraRig.blastShake?.(0.35 * g, 4.5, 0.04 * g);
    }
    if (u >= 1) {
      this.state = 'hover';
      this.t = 0;
      this.beamEnable = 2;
      const o = this.ctx.origin.offset;
      this.ctx.events.emit('bigMoment', { position: _a.set(this.ax - o.x, this.y, this.az - o.z).clone(), score: 2, kind: 'ufo.arrive', radius: 210 * this.k });
      this.ctx.events.emit('ufo', { state: 'hover', position: this.group.position });
    }
  }

  private stepHover(dt: number): void {
    // slow loop round the anchor, slow turn, a breathing bob
    this.loopA += (UFO.drift / Math.max(10, UFO.loopR)) * dt;
    this.ax = this.anchorX + Math.cos(this.loopA) * UFO.loopR;
    this.az = this.anchorZ + Math.sin(this.loopA) * UFO.loopR;
    this.yaw += UFO.spin * dt;
    this.y = this.groundY + UFO.altitude + Math.sin(this.clock * 0.35) * 3;
    if (this.state === 'open') {
      this.open = Math.min(1, this.open + dt / 6);
      this.as.hullU.uOpen.value = 1.75 * smooth(0, 1, this.open);
      if (this.forceDown && this.open > 0.25) this.coreHp = 0;
      if (this.coreHp <= 0) this.die();
    }
    // `ufo pods`: one pod after another
    if (this.killQ.length) {
      this.killT -= dt;
      if (this.killT <= 0) {
        this.killT = 0.45;
        const i = this.killQ.shift()!;
        this.podH[i]?.kill();
      }
    }
    // city blackout: streetlights within reach sag and stutter (F02's surge)
    this.surgeT -= dt;
    if (this.surgeT <= 0) {
      this.surgeT = 1.2;
      const o = this.ctx.origin.offset;
      this.ctx.features.shockwave?.surge?.(this.ax - o.x, this.az - o.z, UFO.blackoutR, 1.6, 0.55);
    }
    this.planeCd -= dt;
  }

  private processPods(): void {
    if (!this.podPending) return;
    const p = this.podPending;
    this.podPending = 0;
    for (let i = 0; i < NPOD; i++) if (p & (1 << i) && this.podAlive & (1 << i)) this.podDown(i);
  }

  private podDown(i: number): void {
    const ctx = this.ctx;
    this.podAlive &= ~(1 << i);
    this.podHp[i] = 0;
    const h = this.podH[i];
    this.podH[i] = null;
    if (h) this.deadH.push(h);
    podPos(i, NPOD, _b);
    this.toWorld(_b.x, _b.y, _b.z, _a);
    try {
      ctx.fx.blast?.({ position: _a, tier: 'medium', radius: 22 * this.k, source: 'ufo.pod', sourceRef: this });
      _c.set(0, -6, 0);
      ctx.damage?.debris.burst(_a, { count: 10, size: 2.6, look: 'metal', hot: 1, velocity: _c, speed: 16 });
      this.trails.push(ctx.fx.attachTrail?.(this.podDummies[i], ZERO, { fire: 0.9, smoke: 1, size: 7 }) ?? { stop() {}, setIntensity() {} });
    } catch (err) {
      reportError('[ufo] pod blast failed', err);
    }
    const left = this.podsLeft;
    ctx.events.emit('ufo.pod', { left, position: _a });
    ctx.events.emit('bigMoment', { position: _a.clone(), score: 1.3, kind: 'ufo.pod', radius: 25 });
    if (NPOD - left >= UFO.drones.atPodsLost && !this.drones.released && UFO.drones.count > 0) this.releaseDrones();
    if (left === 0) this.openCore();
    else ctx.events.emit('toast', { text: `🛸 Pod down! ${left} left`, ms: 1400 });
  }

  releaseDrones(): void {
    const pts = new Float32Array(18);
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * PI2 + 0.3;
      this.toWorld(Math.sin(a) * 190, -14, Math.cos(a) * 190, _a);
      pts[i * 3] = _a.x;
      pts[i * 3 + 1] = _a.y;
      pts[i * 3 + 2] = _a.z;
    }
    this.drones.release(pts);
  }

  private openCore(): void {
    if (this.state !== 'hover') return;
    this.state = 'open';
    this.t = 0;
    this.open = 0;
    this.addCoreCollider();
    this.registerCore();
    const ctx = this.ctx;
    this.as.sound.doors(this.soundGain(2400));
    this.toWorld(0, CORE_Y, 0, _a);
    ctx.events.emit('toast', { text: '🛸 The bay opens: hit the CORE!', ms: 2600 });
    ctx.events.emit('bigMoment', { position: _a.clone(), score: 2.2, kind: 'ufo.open', radius: 60 });
    ctx.events.emit('ufo', { state: 'open', position: this.group.position });
  }

  // ── tractor beam ──
  private stepBeam(dt: number): void {
    const ctx = this.ctx;
    const B = UFO.beam;
    const o = ctx.origin.offset;
    if (this.beamEnable > 0) {
      this.beamEnable -= dt;
      if (this.beamEnable <= 0) this.beamOn = true;
    }
    // pick a target when the dwell ran out (and nothing is still rising), follow `me` live
    if (this.beamOn) {
      this.dwellT -= dt;
      this.holdT += dt;
      if (this.beamMode === 'me') {
        ctx.control.handoff(_h);
        this.tgtX = _h.position.x + o.x;
        this.tgtZ = _h.position.z + o.z;
        if (this.holdT > B.hold) this.beamMode = 'auto';
      } else if (this.dwellT <= 0 && (this.lift.n === 0 || this.holdT > B.hold)) {
        this.pickTarget();
      }
    }
    // the spot sweeps toward the target
    const dx = this.tgtX - this.spotX, dz = this.tgtZ - this.spotZ;
    const d = Math.sqrt(dx * dx + dz * dz);
    const step = B.sweep * dt;
    if (d > step) {
      this.spotX += (dx / d) * step;
      this.spotZ += (dz / d) * step;
    } else {
      this.spotX = this.tgtX;
      this.spotZ = this.tgtZ;
    }
    // keep it under the disc's reach
    const rx = this.spotX - this.ax, rz = this.spotZ - this.az;
    const rr = Math.sqrt(rx * rx + rz * rz);
    if (rr > B.range) {
      this.spotX = this.ax + (rx / rr) * B.range;
      this.spotZ = this.az + (rz / rr) * B.range;
    }
    this.groundT -= dt;
    if (this.groundT <= 0) {
      this.groundT = 0.1;
      this.spotY = this.groundAbs(this.spotX, this.spotZ);
    }
    this.beamA += ((this.beamOn ? 1 : 0) - this.beamA) * Math.min(1, dt * 2.5);
    this.toWorld(0, EMIT_Y, 0, _a);
    this.toWorld(0, DOME_Y - 14, 0, _b);
    this.lift.setBeam(this.beamOn && this.beamA > 0.6, _a.x, _a.y, _a.z, this.spotX - o.x, this.spotY, this.spotZ - o.z, _b.x, _b.y, _b.z, DOME_R * this.k);
    if (this.lift.spat) {
      this.lift.spat = false;
      ctx.events.emit('toast', { text: '🛸 The mothership spat you out!', ms: 2000 });
    }
    if (this.lift.escaped) {
      this.lift.escaped = false;
      ctx.events.emit('toast', { text: 'Escaped the beam!', ms: 1400 });
    }
  }

  /** Beam command: 'me', a car, a point (ABSOLUTE), or auto. */
  beamAt(mode: 'auto' | 'me' | 'point', ax?: number, az?: number, name = ''): void {
    this.beamOn = true;
    this.beamEnable = 0;
    this.beamMode = mode;
    this.holdT = 0;
    this.dwellT = UFO.beam.dwell + 2;
    this.beamName = name;
    if (mode === 'point' && ax !== undefined && az !== undefined) {
      this.tgtX = ax;
      this.tgtZ = az;
    } else if (mode === 'auto') this.pickTarget();
  }

  /** Nearest traffic car to a LOCAL point (ABSOLUTE out), within r. */
  nearestCar(lx: number, lz: number, r: number): { x: number; z: number } | null {
    const tr = this.ctx.features.traffic;
    if (!tr) return null;
    const out: THREE.Vector3[] = [];
    _a.set(lx, 0, lz);
    const n = tr.queryNear(_a, r, out);
    if (!n) return null;
    let best = -1, bd = Infinity;
    for (let i = 0; i < n; i++) {
      const dx = out[i].x - lx, dz = out[i].z - lz;
      const d2 = dx * dx + dz * dz;
      if (d2 < bd) {
        bd = d2;
        best = i;
      }
    }
    const o = this.ctx.origin.offset;
    return best < 0 ? null : { x: out[best].x + o.x, z: out[best].z + o.z };
  }

  private pickTarget(): void {
    const ctx = this.ctx;
    const B = UFO.beam;
    const o = ctx.origin.offset;
    this.dwellT = B.dwell;
    this.holdT = 0;
    this.beamMode = 'auto';
    ctx.control.handoff(_h);
    const px = _h.position.x + o.x, pz = _h.position.z + o.z;
    const pd = Math.sqrt((px - this.ax) ** 2 + (pz - this.az) ** 2);
    const r = Math.random();
    // you (sometimes), a car near you or under the disc, a herd, else a random street spot
    if (r < 0.14 && pd < B.range) {
      this.tgtX = px;
      this.tgtZ = pz;
      this.beamName = 'you';
      return;
    }
    if (r < 0.8) {
      const nearYou = pd < B.range + 100;
      const cx = nearYou ? px : this.ax, cz = nearYou ? pz : this.az;
      const tr = ctx.features.traffic;
      if (tr) {
        const out: THREE.Vector3[] = [];
        _a.set(cx - o.x, 0, cz - o.z);
        const n = tr.queryNear(_a, nearYou ? 160 : B.range, out);
        if (n) {
          const p = out[Math.floor(Math.random() * Math.min(n, 6))];
          this.tgtX = p.x + o.x;
          this.tgtZ = p.z + o.z;
          this.beamName = 'a car';
          return;
        }
      }
    }
    const herds = ctx.features.animals?.herds?.();
    if (herds && herds.length) {
      let best = null as null | { ax: number; az: number };
      let bd = B.range * B.range;
      for (const h of herds) {
        const d2 = (h.ax - this.ax) ** 2 + (h.az - this.az) ** 2;
        if (d2 < bd) {
          bd = d2;
          best = h;
        }
      }
      if (best) {
        this.tgtX = best.ax;
        this.tgtZ = best.az;
        this.beamName = 'a herd';
        return;
      }
    }
    const a = Math.random() * PI2, rad = rnd(20, B.range * 0.7);
    this.tgtX = this.ax + Math.cos(a) * rad;
    this.tgtZ = this.az + Math.sin(a) * rad;
    this.beamName = 'the street';
  }

  private onAbduct(kind: 'car' | 'cow' | 'person', x: number, y: number, z: number): void {
    const ctx = this.ctx;
    _c.set(x, y, z);
    ctx.fx.flash?.(x, y, z, 1600, 6, 60);
    ctx.fx.sparks(_c, _n, 0.8);
    this.flashT = 0.25;
    this.as.sound.abduct(this.soundGain(900));
    ctx.events.emit('abducted', { kind, position: _c });
  }

  // ── laser ──
  private stepLaser(dt: number): void {
    const L = this.laser;
    const C = UFO.laser;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    if (L.phase === 'idle') {
      this.laserT -= dt;
      if (this.laserT <= 0) this.fireLaser(null);
      return;
    }
    L.t += dt;
    if (L.phase === 'charge') {
      if (L.plane) this.trackPlane();
      if (L.t >= (L.plane ? 1 : C.charge)) {
        L.phase = 'burn';
        L.t = 0;
        L.tick = 0;
        this.as.sound.laserBurn(L.plane ? 0.8 : C.burn, this.soundGain(2200));
      }
      return;
    }
    // burn: sweep the aim, find the hit, damage along the line
    const dur = L.plane ? 0.8 : C.burn;
    const u = Math.min(1, L.t / dur);
    if (L.plane) this.trackPlane();
    const tx = L.sx + (L.ex - L.sx) * u, ty = L.sy + (L.ey - L.sy) * u, tz = L.sz + (L.ez - L.sz) * u;
    this.toWorld(L.mx, L.my, L.mz, _a);
    _b.set(tx - o.x - _a.x, ty - _a.y, tz - o.z - _a.z);
    const want = _b.length();
    _b.multiplyScalar(1 / Math.max(1e-3, want));
    let len = want;
    L.tick -= dt;
    if (L.tick <= 0) {
      L.tick = 0.1;
      try {
        const hit = ctx.physics.raycast(_a, _b, want + 40, groups(G.ALL, G.WORLD | G.PARKED | G.PROP | G.PLAYER), this.body ?? undefined);
        len = hit ? Math.max(5, hit.toi) : want;
      } catch {
        len = want;
      }
      L.hitX = _a.x + _b.x * len + o.x;
      L.hitY = _a.y + _b.y * len;
      L.hitZ = _a.z + _b.z * len + o.z;
      _c.set(L.hitX - o.x, L.hitY, L.hitZ - o.z);
      try {
        ctx.damage?.apply({
          kind: 'beam', position: _a, dir: _b, length: len + 6, radius: C.radius, impulse: 0,
          damage: L.plane ? C.planeDamage * 0.125 : C.dps * 0.1, source: 'ufo.laser', sourceRef: this, noDedupe: true, push: false,
        });
        _d.copy(_b).negate();
        ctx.fx.sparks(_c, _d, 1.2);
        ctx.fx.smoke(_c, 0.7);
        if (!L.plane && ctx.quality.level !== 'low' && Math.random() < 0.5) ctx.fx.scorch?.(_c, _d, 5);
      } catch (err) {
        reportError('[ufo] laser damage failed', err);
      }
      // three medium blasts along the cut
      const want3 = Math.floor(u * 3 + 0.4);
      if (!L.plane && L.blasts < Math.min(3, want3)) {
        L.blasts++;
        ctx.fx.blast?.({ position: _c, tier: 'medium', radius: 16, source: 'ufo.laser', sourceRef: this });
      }
    } else {
      len = Math.max(5, Math.sqrt((L.hitX - o.x - _a.x) ** 2 + (L.hitY - _a.y) ** 2 + (L.hitZ - o.z - _a.z) ** 2));
    }
    ctx.fx.borrowLight?.(L.hitX - o.x, L.hitY + 3, L.hitZ - o.z, 4000, 1, 0.45, 0.75, 120);
    if (L.t >= dur) {
      L.phase = 'idle';
      this.laserT = rnd(C.intervalMin, C.intervalMax);
    }
  }

  private trackPlane(): void {
    const L = this.laser;
    const p = this.ctx.planes.currentTracked?.body;
    if (!p) return;
    const t = p.translation(_pt);
    const o = this.ctx.origin.offset;
    L.sx = L.ex = t.x + o.x;
    L.sy = L.ey = t.y;
    L.sz = L.ez = t.z + o.z;
  }

  /** Fire at a target: null = auto (your jet if close, else a tall building, else the street). ABSOLUTE point. */
  fireLaser(at: { x: number; y: number; z: number; name: string } | null): string {
    const ctx = this.ctx;
    const C = UFO.laser;
    const L = this.laser;
    const o = ctx.origin.offset;
    L.plane = false;
    L.blasts = 0;
    if (!at) {
      // your jet first (once per planeEvery s)
      const pb = ctx.game.mode === 'plane' ? ctx.planes.currentTracked?.body : null;
      if (pb && this.planeCd <= 0) {
        const t = pb.translation(_pt);
        const d = Math.sqrt((t.x + o.x - this.ax) ** 2 + (t.y - this.y) ** 2 + (t.z + o.z - this.az) ** 2);
        if (d < C.planeRange + 210 * this.k) {
          L.plane = true;
          this.planeCd = C.planeEvery;
          L.name = 'your plane';
          this.trackPlane();
        }
      }
    }
    if (!L.plane) {
      let x = 0, y = 0, z = 0, name = '', half = 20;
      if (at) {
        x = at.x;
        y = at.y;
        z = at.z;
        name = at.name;
      } else {
        const b = this.tallestNear(this.ax - o.x, this.az - o.z, C.range);
        if (b) {
          x = b.x;
          y = b.y;
          z = b.z;
          name = b.name;
          half = b.half;
        } else {
          const a = Math.random() * PI2, r = rnd(40, 200);
          x = this.ax + Math.cos(a) * r;
          z = this.az + Math.sin(a) * r;
          y = this.groundAbs(x, z) + 1;
          name = 'the street';
        }
      }
      // sweep across, perpendicular to the line of fire
      const hx = x - this.ax, hz = z - this.az;
      const hl = Math.sqrt(hx * hx + hz * hz) || 1;
      const sw = Math.max(C.sweep, half * 1.4) / 2;
      const px = -hz / hl, pz = hx / hl;
      L.sx = x - px * sw;
      L.sz = z - pz * sw;
      L.ex = x + px * sw;
      L.ez = z + pz * sw;
      L.sy = y + 4;
      L.ey = y - 4;
      L.name = name;
    }
    // the rim emitter facing the target (model space)
    _a.set(L.sx - o.x, L.sy, L.sz - o.z);
    this.group.worldToLocal(_a);
    const ang = Math.atan2(_a.x, _a.z);
    L.mx = Math.sin(ang) * 205;
    L.my = -8;
    L.mz = Math.cos(ang) * 205;
    L.phase = 'charge';
    L.t = 0;
    L.tick = 0;
    this.laserT = rnd(C.intervalMin, C.intervalMax);
    this.lasersFired++;
    this.as.sound.laserCharge(L.plane ? 1 : C.charge, this.soundGain(2200));
    return L.name;
  }

  /** The tallest building / structure near a LOCAL point (ABSOLUTE result, aim height ~55 %). */
  tallestNear(lx: number, lz: number, r: number): { x: number; y: number; z: number; name: string; half: number } | null {
    const D = this.ctx.damage;
    if (!D) return null;
    _a.set(lx, 0, lz);
    const n = D.query(_a, r, this.dmgList, ['building', 'structure', 'wonder']);
    // the top few by height, one at random
    let b1: DestructibleHandle | null = null, b2: DestructibleHandle | null = null, b3: DestructibleHandle | null = null;
    const hOf = (h: DestructibleHandle) => h.spec.height ?? (h.spec.half ? h.spec.half.y * 2 : (h.spec.radius ?? 10) * 2);
    for (let i = 0; i < n; i++) {
      const h = this.dmgList[i];
      if (h.dead || h.spec.owner === this) continue;
      const v = hOf(h);
      if (!b1 || v > hOf(b1)) {
        b3 = b2;
        b2 = b1;
        b1 = h;
      } else if (!b2 || v > hOf(b2)) {
        b3 = b2;
        b2 = h;
      } else if (!b3 || v > hOf(b3)) b3 = h;
    }
    this.dmgList.length = 0;
    const pick = [b1, b2, b3].filter((x): x is DestructibleHandle => !!x);
    if (!pick.length) return null;
    const h = pick[Math.floor(Math.random() * pick.length)];
    const H = hOf(h);
    const c = h.spec.center;
    const o = this.ctx.origin.offset;
    const base = c.y - (h.spec.half ? h.spec.half.y : H / 2);
    const half = h.spec.half ? Math.max(h.spec.half.x, h.spec.half.z) : (h.spec.radius ?? 10);
    return { x: c.x + o.x, y: base + H * rnd(0.45, 0.62), z: c.z + o.z, name: `a ${Math.round(H)} m ${h.spec.kind}`, half };
  }

  // ── death ──
  die(): void {
    if (this.state === 'dying' || this.state === 'wreck') return;
    const ctx = this.ctx;
    this.state = 'dying';
    this.t = 0;
    this.split = false;
    this.fallY0 = this.y;
    this.beamOn = false;
    this.lift.setBeam(false, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
    this.lift.releaseAll();
    this.laser.phase = 'idle';
    // the drift: along the loop's motion
    const dx = -Math.sin(this.loopA), dz = Math.cos(this.loopA);
    this.dvx = dx * UFO.fall.drift;
    this.dvz = dz * UFO.fall.drift;
    for (let i = 0; i < NPOD; i++) {
      const h = this.podH[i];
      this.podH[i] = null;
      if (h) this.deadH.push(h);
    }
    if (this.coreH) this.deadH.push(this.coreH);
    this.coreH = null;
    this.coreHp = 0;
    this.toWorld(0, CORE_Y, 0, _a);
    try {
      ctx.fx.blast?.({ position: _a, tier: 'huge', radius: 70, source: 'ufo.core', sourceRef: this });
      for (const d of this.deathDummies) this.trails.push(ctx.fx.attachTrail?.(d, ZERO, { fire: 1.2, smoke: 1.4, size: 14 }) ?? { stop() {}, setIntensity() {} });
    } catch (err) {
      reportError('[ufo] core blast failed', err);
    }
    this.drones.detonateAll();
    ctx.game.holdTimeScale('ufo', 0.35);
    this.slowT = 1.4;
    this.as.sound.death(UFO.fall.seconds, this.soundGain(3500));
    ctx.events.emit('toast', { text: '💥 CORE DESTROYED: it is coming down!', ms: 2600 });
    ctx.events.emit('bigMoment', { position: _a.clone(), score: 3, kind: 'ufo.core', radius: 120 });
    ctx.events.emit('ufo', { state: 'dying', position: this.group.position });
  }

  private stepDying(dt: number): void {
    const F = Math.max(4, UFO.fall.seconds);
    const u = Math.min(1, this.t / F);
    const h0 = this.fallY0 - this.groundY;
    const h = h0 * (1 - u * u);
    this.y = this.groundY + 6 * this.k + h;
    this.ax += this.dvx * dt;
    this.az += this.dvz * dt;
    this.yaw += (UFO.spin + 0.25 * u) * dt;
    // the lurch + tilt toward the drift, a wobble
    const tilt = THREE.MathUtils.degToRad(UFO.fall.tilt) * smooth(0, 0.35, u) + Math.sin(this.t * 2.3) * 0.03 * (1 - u);
    const dl = Math.sqrt(this.dvx * this.dvx + this.dvz * this.dvz) || 1;
    _c.set(this.dvz / dl, 0, -this.dvx / dl);
    _q.setFromAxisAngle(_c, tilt);
    _q2.setFromAxisAngle(Y_AXIS, this.yaw);
    this.group.quaternion.copy(_q).multiply(_q2);
    this.as.rimU.uPower.value = Math.max(0, (1 - u * 2.5)) * (Math.random() < 0.3 ? 0.1 : 1);
    if (!this.split && h <= h0 * UFO.fall.splitAt) this.doSplit();
    if (this.split) this.stepHalves(this.t - this.splitT);
    if (u >= 1) this.impact();
  }

  private doSplit(): void {
    const ctx = this.ctx;
    this.split = true;
    this.splitT = this.t;
    if (this.body) ctx.physics.removeBody(this.body);
    this.body = null;
    this.as.hullU.uCap.value = 3;
    this.toWorld(0, 0, 0, _a);
    try {
      ctx.fx.blast?.({ position: _a, tier: 'huge', radius: 60, source: 'ufo.split', sourceRef: this, damage: false });
      _c.set(this.dvx, -10, this.dvz);
      ctx.fx.debrisBurst?.({ position: _a, velocity: _c, count: 40, size: 4, kind: 'metal' });
    } catch (err) {
      reportError('[ufo] split failed', err);
    }
    this.spill();
    ctx.events.emit('bigMoment', { position: _a.clone(), score: 2.6, kind: 'ufo.split', radius: 200 });
  }

  /** Halves part like a book falling open; B lags a little so the two impacts stagger. Model space. */
  private stepHalves(ts: number): void {
    const sep = 0.5 * 6 * ts * ts;
    const roll = Math.min(0.55, 0.32 * ts);
    _q.setFromAxisAngle(_c.set(0, 0, 1), roll);
    this.halfA.compose(_a.set(-sep, -0.6 * sep, 0), _q, _s.set(1, 1, 1));
    _q.setFromAxisAngle(_c.set(0, 0, 1), -roll * 0.8);
    _q2.setFromAxisAngle(_c.set(1, 0, 0), 0.12 * Math.min(1, ts));
    _q.multiply(_q2);
    this.halfB.compose(_a.set(sep * 0.8, 0.5 * sep, sep * 0.3), _q, _s.set(1, 1, 1));
    this.as.hullU.uHalfA.value.copy(this.halfA);
    this.as.hullU.uHalfB.value.copy(this.halfB);
    this.as.hullU.uCap.value = Math.max(1.2, this.as.hullU.uCap.value - 0.6 * (1 / 60));
  }

  /** The abductees come back: cars rain over the crash site (Y02), people spill from the seam (C03), cows fall. */
  private spill(): void {
    const ctx = this.ctx;
    const ab = this.lift.abducted;
    const o = ctx.origin.offset;
    const remain = Math.max(0, UFO.fall.seconds - this.t);
    const cx = this.ax + this.dvx * remain - o.x, cz = this.az + this.dvz * remain - o.z;
    try {
      if (ab.cars > 0) ctx.features.skyrain?.start({ kind: 'cars', seconds: Math.min(20, 6 + ab.cars), at: { x: cx, z: cz }, radius: 160 });
      else if (ab.cows > 0) ctx.features.skyrain?.start({ kind: 'cows', seconds: Math.min(15, 5 + ab.cows), at: { x: cx, z: cz }, radius: 140 });
      const rd = ctx.ragdolls;
      const n = Math.min(14, ab.people);
      for (let i = 0; i < n && rd; i++) {
        this.toWorld(rnd(-20, 20), -10, rnd(-150, 150), _a);
        rd.launch({
          from: { x: _a.x, y: _a.y, z: _a.z, yaw: Math.random() * PI2, clip: 'flail' },
          velocity: { x: this.dvx + rnd(-7, 7), y: rnd(-6, 2), z: this.dvz + rnd(-7, 7) },
          spin: { x: rnd(-3, 3), y: rnd(-2, 2), z: rnd(-3, 3) },
          seed: Math.floor(Math.random() * 1e6),
          source: 'fall',
          conscious: true,
        });
      }
    } catch (err) {
      reportError('[ufo] abductee spill failed', err);
    }
    this.lift.holdOff = true;
  }

  private impact(): void {
    const ctx = this.ctx;
    this.state = 'wreck';
    this.t = 0;
    this.y = this.groundY + 6 * this.k;
    this.place();
    if (!this.split) {
      this.split = true;
      this.splitT = this.t;
      this.stepHalves(1.2);
    }
    // the two halves' centres (LOCAL)
    _m.multiplyMatrices(this.group.matrixWorld, this.halfA);
    _a.set(-105, -5, 0).applyMatrix4(_m);
    _m.multiplyMatrices(this.group.matrixWorld, this.halfB);
    _b.set(105, -5, 0).applyMatrix4(_m);
    const g = this.groundY;
    _a.y = Math.max(_a.y, g + 2);
    _b.y = Math.max(_b.y, g + 2);
    this.impactB.copy(_b);
    try {
      ctx.fx.blast?.({ position: _a, tier: 'huge', radius: UFO.fall.blastR, source: 'ufo.crash', sourceRef: this });
      _c.addVectors(_a, _b).multiplyScalar(0.5);
      _c.y = g + 2;
      ctx.damage?.schedule({ kind: 'explosion', position: _c.clone(), radius: UFO.fall.damageR, impulse: 18, source: 'ufo.crash', falloff: 'smooth', sourceRef: this }, 0.25);
      _d.set(_c.x, g, _c.z);
      ctx.fx.plume?.({ position: _d, kind: 'smoke', height: 1300, width: 560, life: 420, glow: 0.9, source: 'ufo' });
      ctx.features.shockwave?.spawn({ position: _d, tier: 'huge', source: 'ufo.crash', reach: UFO.fall.damageR * 3 });
      for (let i = 0; i < 6; i++) {
        _d.set(_c.x + rnd(-140, 140) * this.k, g + 1, _c.z + rnd(-140, 140) * this.k);
        ctx.fx.fuelFire?.({ position: _d, size: rnd(10, 22), duration: 120, onWater: false });
      }
      for (const tr of this.trails) tr.setIntensity(0.6, 1.4, 12);
    } catch (err) {
      reportError('[ufo] impact failed', err);
    }
    this.secondBoom = 0.45;
    ctx.game.holdTimeScale('ufo', 0.3);
    this.slowT = 1.6;
    this.as.rim.visible = false;
    this.as.glow.visible = false;
    this.as.beam.visible = false;
    this.as.laser.visible = false;
    this.as.shadow.visible = false;
    this.bar.hide();
    this.as.sound.stopAll();
    ctx.env.holdWeather?.('ufo', null);
    this.buildWreckColliders();
    ctx.events.emit('bigMoment', { position: _c.clone(), score: 3, kind: 'ufo.crash', radius: UFO.fall.blastR });
    ctx.events.emit('ufo', { state: 'wreck', position: this.group.position });
    ctx.events.emit('toast', { text: '🛸 The mothership is down!', ms: 2600 });
  }

  private readonly impactB = new THREE.Vector3();

  private stepWreck(dt: number): void {
    if (this.secondBoom > 0) {
      this.secondBoom -= dt;
      if (this.secondBoom <= 0) {
        try {
          this.ctx.fx.blast?.({ position: this.impactB, tier: 'huge', radius: UFO.fall.blastR * 0.8, source: 'ufo.crash', sourceRef: this });
        } catch (err) {
          reportError('[ufo] second impact failed', err);
        }
      }
    }
    this.as.hullU.uCap.value = Math.max(0.5, this.as.hullU.uCap.value - dt * 0.02);
  }

  /** Two fixed boxes for the halves (wreck you can drive into). */
  private buildWreckColliders(): void {
    const world = this.ctx.physics.world;
    const k = this.k;
    for (const [M, sx] of [[this.halfA, -1], [this.halfB, 1]] as [THREE.Matrix4, number][]) {
      _m.multiplyMatrices(this.group.matrixWorld, M);
      _m2.makeTranslation(sx * 105, -4, 0);
      _m.multiply(_m2);
      _m.decompose(_a, _q, _s);
      const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(_a.x, _a.y, _a.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
      const c = world.createCollider(RAPIER.ColliderDesc.cuboid(100 * k, 12 * k, 190 * k).setCollisionGroups(groups(G.WORLD)), body);
      this.ctx.physics.tag(c, { kind: 'building', material: 'metal', id: -2, data: { ufo: -2 } });
      this.wreckBodies.push(body);
    }
  }

  // ── visuals ──
  private visuals(dt: number): void {
    const as = this.as;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    as.rimU.uTime.value = this.clock;
    as.beamU.uTime.value = this.clock;
    as.laserU.uTime.value = this.clock;
    if (this.state === 'wreck') return;
    // glow balls: pods (pulse when hit, charred when dead), the core, the laser charge
    const glow = as.glow;
    for (let i = 0; i < NPOD; i++) {
      const live = (this.podAlive & (1 << i)) !== 0;
      this.podPulse[i] = Math.max(0, this.podPulse[i] - dt * 3);
      podPos(i, NPOD, _a);
      const pul = this.podPulse[i];
      const s = live ? POD_SIZE * (1 + 0.06 * Math.sin(this.clock * 3 + i) + 0.25 * pul) : POD_SIZE * 0.72;
      _m.compose(_a, _q.identity(), _s.set(s, s, s));
      glow.setMatrixAt(i, _m);
      const hpK = live ? this.podHp[i] / Math.max(1, UFO.pods.hp) : 0;
      if (live) _col.setRGB(0.6 + 3.5 * pul + (1 - hpK) * 2.2, 2.2 + 1.5 * pul - (1 - hpK) * 1.4, 2.8 + 1.5 * pul - (1 - hpK) * 2.3);
      else _col.setRGB(0.05, 0.04, 0.045);
      glow.setColorAt(i, _col);
    }
    // core
    this.corePulse = Math.max(0, this.corePulse - dt * 3);
    const coreVis = this.state === 'open' || (this.state === 'dying' && !this.split);
    const cs = coreVis ? CORE_R * (1 + 0.08 * Math.sin(this.clock * 5) + 0.2 * this.corePulse) : 0;
    _m.compose(_a.set(0, CORE_Y, 0), _q.identity(), _s.set(cs, cs, cs));
    glow.setMatrixAt(8, _m);
    const ck = this.coreHp / Math.max(1, UFO.core.hp);
    _col.setRGB(3 + 3 * this.corePulse, 0.5 + 1.2 * ck, 2.6 * ck + 1.5 * this.corePulse);
    glow.setColorAt(8, _col);
    // laser charge glow
    const L = this.laser;
    let ls = 0;
    if (L.phase === 'charge') ls = 4 + 14 * Math.min(1, L.t / (L.plane ? 1 : UFO.laser.charge));
    else if (L.phase === 'burn') ls = 9 + Math.sin(this.clock * 40) * 1.5;
    _m.compose(_a.set(L.mx, L.my, L.mz), _q.identity(), _s.set(ls, ls, ls));
    glow.setMatrixAt(9, _m);
    _col.setRGB(6, 2.2, 3.6);
    glow.setColorAt(9, _col);
    glow.instanceMatrix.needsUpdate = true;
    if (glow.instanceColor) glow.instanceColor.needsUpdate = true;
    if (L.phase !== 'idle') {
      this.toWorld(L.mx, L.my, L.mz, _a);
      ctx.fx.borrowLight?.(_a.x, _a.y - 6, _a.z, 3000 * (L.phase === 'burn' ? 1 : Math.min(1, L.t)), 1, 0.5, 0.8, 200);
    }

    // laser lance
    const lz = as.laser;
    if (L.phase === 'burn') {
      this.toWorld(L.mx, L.my, L.mz, _a);
      const len = aimMesh(lz, _a.x, _a.y, _a.z, L.hitX - o.x, L.hitY, L.hitZ - o.z);
      as.laserU.uLen.value = len;
      as.laserU.uR.value = UFO.laser.radius * (L.plane ? 0.7 : 1);
      const dur = L.plane ? 0.8 : UFO.laser.burn;
      as.laserU.uAlpha.value = Math.min(1, L.t * 8) * Math.min(1, (dur - L.t) * 4);
      lz.visible = true;
    } else lz.visible = false;

    // the beam: arrival curtain (god rays from the rim) or the tractor cone
    const bm = as.beam;
    const U = as.beamU;
    if (this.state === 'arrive' && ctx.quality.level !== 'low') {
      const u = Math.min(1, this.t / Math.max(1, UFO.arriveS));
      this.toWorld(0, -4, 0, _a);
      const gy = this.groundY;
      aimMesh(bm, _a.x, _a.y, _a.z, _a.x, gy, _a.z);
      U.uLen.value = Math.max(10, _a.y - gy);
      U.uRTop.value = 205 * this.k;
      U.uRBot.value = 250 * this.k;
      U.uDisc.value = 0;
      U.uAlpha.value = 0.22 * Math.sin(Math.PI * u);
      bm.visible = U.uAlpha.value > 0.005;
    } else if (this.beamA > 0.01 && (this.state === 'hover' || this.state === 'open')) {
      this.toWorld(0, EMIT_Y, 0, _a);
      const len = aimMesh(bm, _a.x, _a.y, _a.z, this.spotX - o.x, this.spotY + 0.3, this.spotZ - o.z);
      U.uLen.value = len;
      U.uRTop.value = UFO.beam.top;
      U.uRBot.value = UFO.beam.radius;
      U.uDisc.value = 1;
      U.uAlpha.value = this.beamA * (1 + this.flashT * 2);
      bm.visible = true;
      ctx.fx.borrowLight?.(this.spotX - o.x, this.spotY + 8, this.spotZ - o.z, 2500 * this.beamA, 0.4, 0.95, 1, 70);
    } else bm.visible = false;
    this.flashT = Math.max(0, this.flashT - dt);

    // shadow decal under the disc
    const sh = as.shadow;
    const agl = this.y - this.groundY;
    const pres = this.state === 'arrive' ? 1 - smooth(500, 2600, agl) : this.state === 'dying' ? 1 : 1;
    sh.position.set(this.ax - o.x, this.groundY + 1.2, this.az - o.z);
    const r = 205 * this.k * (1 + Math.max(0, agl - UFO.altitude) / 3000);
    sh.scale.set(r, 1, r);
    as.shadowU.uK.value = UFO.shadow * pres;
    sh.visible = pres > 0.01;
  }

  private syncDamage(): void {
    if (this.state === 'wreck' || this.state === 'dying') return;
    for (let i = 0; i < NPOD; i++) {
      const h = this.podH[i];
      if (!h) continue;
      podPos(i, NPOD, _b);
      h.setPose(this.toWorld(_b.x, _b.y, _b.z, _a));
    }
    if (this.coreH) this.coreH.setPose(this.toWorld(0, CORE_Y, 0, _a));
  }

  private updateBar(): void {
    if (!UFO.bossBar || this.state === 'wreck') {
      this.bar.hide();
      return;
    }
    if (this.state === 'open' || this.state === 'dying') {
      this.bar.show(this.state === 'dying' ? 'MOTHERSHIP · GOING DOWN' : 'MOTHERSHIP · CORE', this.coreHp / Math.max(1, UFO.core.hp), '#ff4fd8');
      return;
    }
    let hp = 0;
    for (let i = 0; i < NPOD; i++) if (this.podAlive & (1 << i)) hp += this.podHp[i];
    this.bar.show(`MOTHERSHIP · PODS ${this.podsLeft}/${NPOD}`, hp / (NPOD * Math.max(1, UFO.pods.hp)), '#5ff2ff');
  }

  private updateSound(): void {
    this.soundT -= this.ctx.engine.realDt;
    if (this.soundT > 0) return;
    this.soundT = 0.15;
    const s = this.as.sound;
    if (this.state === 'wreck') return;
    s.setHum(this.soundGain(2500));
    // the beam's whine: distance to the beam's middle
    if (this.beamA > 0.05) {
      const o = this.ctx.origin.offset;
      const c = this.ctx.engine.camera.position;
      const mx = (this.spotX + this.ax) / 2 - o.x, mz = (this.spotZ + this.az) / 2 - o.z, my = (this.spotY + this.y) / 2;
      const d = Math.sqrt((c.x - mx) ** 2 + (c.y - my) ** 2 + (c.z - mz) ** 2);
      s.setBeam(this.beamA * Math.max(0, 1 - Math.max(0, d - 60) / 700));
    } else s.setBeam(0);
  }

  /** Floating origin: the LOCAL things cached between frames. */
  onShift(dx: number, dz: number): void {
    this.lift.shift(dx, dz);
    this.impactB.x -= dx;
    this.impactB.z -= dz;
  }

  // ─────────────────────────────── commands ───────────────────────────────
  /** Destroy every pod, one after another (0.45 s apart). */
  killPods(): number {
    this.killQ.length = 0;
    for (let i = 0; i < NPOD; i++) if (this.podAlive & (1 << i) && this.podH[i]) this.killQ.push(i);
    this.killT = 0;
    // without D01 (feature off): straight down
    if (!this.ctx.damage) for (let i = 0; i < NPOD; i++) if (this.podAlive & (1 << i)) this.podPending |= 1 << i;
    return this.killQ.length || this.podsLeft;
  }

  /** Kill the core now: every pod pops, the bay opens, the core blows, it falls. */
  down(): void {
    if (this.state === 'dying' || this.state === 'wreck') return;
    this.forceDown = true;
    for (let i = 0; i < NPOD; i++) {
      if (!(this.podAlive & (1 << i))) continue;
      const h = this.podH[i];
      if (h) h.kill();
      else this.podPending |= 1 << i;
    }
    if (this.state === 'arrive') {
      this.y = this.groundY + UFO.altitude;
      this.t = UFO.arriveS;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const ctx = this.ctx;
    if (this.slowT > 0) ctx.game.holdTimeScale('ufo', null);
    for (const tr of this.trails) tr.stop();
    this.trails.length = 0;
    for (const h of this.podH) h?.unregister();
    this.podH.fill(null);
    this.coreH?.unregister();
    this.coreH = null;
    while (this.deadH.length) this.deadH.pop()!.unregister();
    if (this.body) ctx.physics.removeBody(this.body);
    this.body = null;
    for (const b of this.wreckBodies) ctx.physics.removeBody(b);
    this.wreckBodies.length = 0;
    this.lift.dispose();
    this.drones.dispose();
    this.bar.dispose();
    this.group.removeFromParent();
    // the shared meshes stay with the assets (removed from the scene only)
    this.group.remove(this.as.rim, this.as.glow);
    this.as.beam.removeFromParent();
    this.as.laser.removeFromParent();
    this.as.shadow.removeFromParent();
    this.as.sound.stopAll();
    ctx.env.holdWeather?.('ufo', null);
    ctx.events.emit('ufo', { state: 'off', position: this.group.position });
  }
}
