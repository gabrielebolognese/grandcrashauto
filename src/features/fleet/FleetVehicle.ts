import * as THREE from 'three';
import { CONFIG } from '../../config';
import { RAPIER, G, groups, BodyInterpolator } from '../../core/Physics';
import type { FireHandle, GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { FLEET } from './config';
import { packDent } from './render/FleetMaterial';
import type { DefBatch, DefInfo } from './render/FleetRenderer';
import { PART, type FleetVehicleHandle, type VehicleDef } from './types';
import { leakWatch } from '../../core/leakWatch';
import { len3 } from '../../core/math';
import { outcomeRng } from '../../core/take';
import { iceGripAt } from '../thinice/hook';
import { VOID_HOOK } from '../god-void/hook'; // T2 hook (T2-N16)

/**
 * V01 · One spawned vehicle: a dynamic Rapier body (round cuboid from the recipe, mass × s³), a
 * DynamicRayCastVehicleController with one raycast wheel per axle side, AI (parked: brakes + sleep · cruise: hold
 * speed + heading · none: free rolling), a D01 destructible (dents in 4 slots, glass 30/60 dp, parts fly off at 45 dp,
 * char + pop on death; D01 runs the blast → chains). Rendered through its def's batch slot. Frozen = FIXED body:
 * still solid, no simulation (budget), woken by proximity or a hit.
 */

export interface FleetHost {
  readonly ctx: GameContext;
  /** Detach a part as a flying show-only instance with its own body. */
  flyPart(v: FleetVehicle, part: number, vel: THREE.Vector3, spin: THREE.Vector3): void;
  /** Throw a wheel (visual wheel index) off as a loose wheel. */
  flyWheel(v: FleetVehicle, wheel: number, vel: THREE.Vector3, spin: THREE.Vector3): void;
  /** Pooled wreck fire. */
  ignite(v: FleetVehicle): void;
  extinguish(v: FleetVehicle): void;
  colliders: Map<number, FleetVehicle>;
  /** V02: this vehicle was just destroyed (specials: sprinkle bomb, dummies). */
  died?(v: FleetVehicle): void;
  /** V05: after every D01 hit while alive (lp = model space, unscaled; part = the nearest part or −1). */
  damage2Hit?(v: FleetVehicle, hit: DamageHit, lp: THREE.Vector3, part: number): void;
  /** V05: repaired / restored (its swinging panels and leak end). */
  repaired?(v: FleetVehicle): void;
}

const DETACHABLE = [PART.hood, PART.trunk, PART.doorL, PART.doorR, PART.doorL2, PART.doorR2, PART.bumperF, PART.bumperR];
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _l = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rv2 = { x: 0, y: 0, z: 0 };
const _iceP = { x: 0, y: 0, z: 0 };
const _gp = { x: 0, y: 0, z: 0 };
const UP = new THREE.Vector3(0, 1, 0);
const _paint = new THREE.Color();
// fitHandle's own temps (it runs inside hit callbacks that still hold the shared ones)
const _hv = new THREE.Vector3();
const _hq = new THREE.Quaternion();
const _hr = { x: 0, y: 0, z: 0 };
const _hrq = { x: 0, y: 0, z: 0, w: 1 };
let nextId = 1;

export class FleetVehicle implements FleetVehicleHandle {
  readonly id = nextId++;
  body: RAPIER.RigidBody | null = null;
  collider: RAPIER.Collider | null = null;
  controller: RAPIER.DynamicRayCastVehicleController | null = null;
  destructible: DestructibleHandle | null = null;
  readonly position = new THREE.Vector3();
  readonly quaternion = new THREE.Quaternion();
  readonly preVel = new THREE.Vector3();
  alive = true;
  dead = false;
  /** The seed it was spawned with (paint, quirks; what a blast tears off). */
  lookSeed = 0;
  frozen = false;
  ai: 'parked' | 'cruise' | 'none' = 'parked';
  speed = 0;
  heading = 0;
  /** ASK-T2-mxrg6lr5 driveTo: the LOCAL goal the cruise AI re-aims at every step (NaN = none: plain heading hold). */
  goalX = NaN;
  goalZ = NaN;
  /** `fleet chase`: FleetSystem moves the goal onto the player every frame. */
  chase = false;
  /** driveTo stuck recovery: s crawling while it should move · s left backing up. */
  private goalStuck = 0;
  private goalRev = 0;
  still = 0;
  spawnT = 0;
  lastSeen = 0;
  mass: number;
  half = new THREE.Vector3();
  colY = 0;
  dp = 0;
  char = 0;
  glass = 0;
  hideMask = 0;
  readonly partDmg = new Float32Array(16);
  /** V05: parts hidden on the body because they swing open as their own instance (still attached). */
  sprungMask = 0;
  /** V05: damage points per visual wheel corner, rear-half damage (fuel tank), controller wheels torn off. */
  readonly wheelDp: Float32Array;
  rearDp = 0;
  wheelsGone = 0;
  /** V08 spikes: controller wheels with a burst tyre (low grip, rim radius); repair re-inflates them. */
  flatMask = 0;
  /** T6-N05-b: the tyre grip multiplier on thin ice now (1 = off the ice), re-checked every 0.2 s. */
  private iceK = 1;
  private iceT = 0;
  /** V05: split: the body box only covers the front part. */
  shrunk = false;
  /** V05-b: centre of mass z (scaled) while shrunk (a buckled trailer's front half), 0 = the body origin. */
  private comZ = 0;
  /** V05-c: the D01 handle's centre along model z (scaled): a split / buckled body's handle covers its front part only. */
  private dZ = 0;
  private interp = new BodyInterpolator();
  private pose = new THREE.Object3D();
  /** Controller wheel per visual wheel spot (dual inner tyres follow the outer one). */
  private wheelOf: number[] = [];
  private nCtl = 0;
  private spin: Float32Array;
  private restLen = 0.3;
  private hardY: number[] = [];
  private wheelGroups = groups(G.ALL, G.WORLD | G.PARKED | G.PLAYER);
  // T2 hook (T2-N16): falling through a void, the wheel rays skip the ground (G.WORLD colliders)
  private predicate = (c: RAPIER.Collider) =>
    c.parent()?.handle !== this.body?.handle && !(VOID_HOOK.falling.size > 0 && !!this.body && VOID_HOOK.falling.has(this.body.handle) && ((c.collisionGroups() >>> 16) & G.WORLD) !== 0);
  fire: FireHandle | null = null;
  fireT = 0;
  /** No ground collider under it yet (spawned right after a teleport, terrain still streaming): held frozen. */
  awaitGround = false;
  // ── V03 trucks: a trailer / AI rig part is owned by its rig ──
  /** Never frozen, evicted or despawned by the fleet budget (a hitched trailer, a rig's tractor). */
  pinned = false;
  /** G06 world editor: placed by the editor (never frozen / evicted / despawned by the budget). */
  editor = false;
  /** G06 BUILD: held disabled at its exact pose (no AI, no wake-ups, hits don't unfreeze it) until editorHold(false). */
  held = false;
  /** ≥ 0: brake impulse per wheel each step instead of the AI's (trailer brakes follow the tractor's pedal). */
  brakeOverride = -1;
  /** Called after every D01 hit (hitch damage, cargo spills). */
  onHitCb: ((hit: DamageHit) => void) | null = null;
  /** Called once when it is destroyed (tanker fire river). */
  onDeathCb: (() => void) | null = null;
  /** V05-b: called first thing on repair / D01 restore (a buckled trailer drops its rear half). */
  onRepairCb: (() => void) | null = null;
  /** V04: called last thing on repair (a driven machine hides its moving parts on the hull again). */
  afterRepairCb: (() => void) | null = null;
  /** V04: a tracked machine's track speeds (left, right m/s) spin its road wheels instead of the forward speed. */
  trackSpeed: Float32Array | null = null;
  /** Chassis boxes after the first (def.colliders). */
  extraColliders: RAPIER.Collider[] = [];
  /** V06 bikes: a rider's drive (engine / brakes / steering on the controller + its own torques) replaces the AI's
   *  per-wheel forces each step, right before updateVehicle; the body never sleeps while it is set. */
  driveHook: ((dt: number) => void) | null = null;
  /** V06 bikes: the drawn lean (rad about the model's forward axis through the ground contact, + = leaning right). */
  visualRoll = 0;

  constructor(
    private host: FleetHost,
    readonly def: VehicleDef,
    readonly info: DefInfo,
    readonly batch: DefBatch,
    readonly slot: number,
    /** Uniform size (G06 editor: re-sized live through editorRescale, otherwise fixed). */
    public scale: number,
  ) {
    this.mass = def.mass * scale * scale * scale;
    this.spin = new Float32Array(info.wheels.length);
    this.wheelDp = new Float32Array(Math.max(4, info.wheels.length));
    batch.owner[slot] = this;
  }

  // ─────────────────────────────── physics ───────────────────────────────
  createBody(x: number, y: number, z: number, yaw: number, vel: THREE.Vector3 | null, rot?: THREE.Quaternion): void {
    const { physics } = this.host.ctx;
    const s = this.scale;
    const r = this.def.body;
    const H = this.info.centerY * 2;
    const yBot = (r.ground + 0.06) * s;
    const yTop = Math.max(yBot + 0.4 * s, (H - 0.02) * s);
    this.half.set((r.width / 2) * s, (yTop - yBot) / 2, (r.length / 2) * s);
    this.colY = (yTop + yBot) / 2;
    if (rot) _q.copy(rot); // G06: a full rotation (banked / tipped placements)
    else _q.setFromAxisAngle(UP, yaw);
    const body = physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(x, y, z)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setCanSleep(true)
        .setCcdEnabled(!!vel && vel.lengthSq() > 100)
        .setAngularDamping(0.5)
        .setLinearDamping(0.04),
    );
    // one round box over the body, or (V03) the def's boxes: tractor cab + rails, trailer body above its kingpin
    const boxes = this.def.colliders?.length ? this.def.colliders : null;
    this.extraColliders.length = 0;
    let col: RAPIER.Collider | null = null;
    for (let k = 0; k < (boxes ? boxes.length : 1); k++) {
      const bx = boxes?.[k];
      const hx = bx ? bx.hx * s : this.half.x, hy = bx ? bx.hy * s : this.half.y, hz = bx ? bx.hz * s : this.half.z;
      const br = Math.min(0.12 * s, hy * 0.4, hx * 0.4, hz * 0.4);
      const c = physics.world.createCollider(
        RAPIER.ColliderDesc.roundCuboid(hx - br, hy - br, hz - br, br)
          .setTranslation(bx ? bx.x * s : 0, bx ? bx.y * s : this.colY, bx ? bx.z * s : 0)
          .setDensity(0)
          .setFriction(0.55)
          .setRestitution(0.12)
          .setCollisionGroups(groups(G.PARKED, G.ALL))
          .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
          .setContactForceEventThreshold(this.mass * 160),
        body,
      );
      physics.tag(c, { kind: 'parkedCar', material: 'metal', data: { fleet: this.id } });
      this.host.colliders.set(c.handle, this);
      if (!col) col = c;
      else this.extraColliders.push(c);
    }
    this.body = body;
    this.collider = col;
    this.applyMass();
    // Z05: owner 'fleet', car priority (the budget freezes settled ones far away; fleet's own budget still runs)
    this.host.ctx.physicsBudget?.track(body, { owner: 'fleet', priority: 6 });
    // raycast wheels: one per axle side
    const c = physics.world.createVehicleController(body);
    c.indexUpAxis = 1;
    c.setIndexForwardAxis = 2;
    const S = CONFIG.vehicle.suspension;
    this.restLen = (this.def.handling.rest ?? S.restLength) * s;
    const g = Math.abs(CONFIG.physics.gravity);
    const k = (S.stiffness * this.def.handling.stiffness) / s;
    const travel = (this.def.handling.travel ?? S.travel) * s;
    const sag = Math.min(travel * 0.9, g / (4 * Math.max(1, k)));
    const ctlOf = new Map<string, number>();
    this.wheelOf = [];
    this.hardY = [];
    for (const w of this.info.wheels) {
      const key = `${w.axle}:${w.right ? 1 : 0}`;
      let ci = ctlOf.get(key);
      if (ci === undefined) {
        ci = this.nCtl++;
        ctlOf.set(key, ci);
        const hy = (w.r * s) + this.restLen - sag;
        this.hardY.push(hy);
        c.addWheel({ x: w.x * s, y: hy, z: w.z * s }, { x: 0, y: -1, z: 0 }, { x: -1, y: 0, z: 0 }, this.restLen, w.r * s);
        const front = this.def.axles[w.axle].steer !== 0;
        const h = this.def.handling;
        c.setWheelSuspensionStiffness(ci, k);
        c.setWheelSuspensionCompression(ci, S.compression * h.damping);
        c.setWheelSuspensionRelaxation(ci, S.relaxation * h.damping);
        c.setWheelMaxSuspensionForce(ci, S.maxForceG * this.mass * g);
        c.setWheelMaxSuspensionTravel(ci, travel);
        c.setWheelFrictionSlip(ci, front ? h.gripF : h.gripR);
        c.setWheelSideFrictionStiffness(ci, front ? h.sideF : h.sideR);
      }
      this.wheelOf.push(ci);
      this.iceK = 1;
      this.iceT = 0;
    }
    this.controller = c;
    if (vel) body.setLinvel({ x: vel.x, y: vel.y, z: vel.z }, true);
    this.interp.reset(body);
    this.heading = yaw;
  }

  private applyMass(): void {
    const body = this.body;
    if (!body) return;
    const m = this.mass;
    const w = this.half.x * 2, h = this.half.y * 2, l = this.half.z * 2;
    body.setAdditionalMassProperties(
      m,
      { x: 0, y: this.def.handling.comH * this.scale, z: this.comZ },
      { x: (m / 12) * (h * h + l * l), y: (m / 12) * (w * w + l * l), z: (m / 12) * (w * w + h * h) },
      { x: 0, y: 0, z: 0, w: 1 },
      true,
    );
  }

  /** Budget freeze: a FIXED body (still solid), no controller. */
  freeze(): void {
    const b = this.body;
    if (!b || this.frozen) return;
    this.frozen = true;
    b.setLinvel({ x: 0, y: 0, z: 0 }, false);
    b.setAngvel({ x: 0, y: 0, z: 0 }, false);
    b.setBodyType(RAPIER.RigidBodyType.Fixed, false);
  }

  unfreeze(): void {
    const b = this.body;
    if (!b || !this.frozen || this.awaitGround || this.held) return;
    this.frozen = false;
    b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
    this.applyMass();
    this.still = 0;
    this.interp.reset(b);
  }

  /**
   * V03: a trailer's kingpin rests on this vehicle (an AI semi): `kg` of static load at body z (0 = none). The axles
   * around it get proportionally stiffer springs (same sag), more force and damping, like PlayerVehicle.setHitchLoad.
   */
  setLoad(kg: number, z: number): void {
    const c = this.controller;
    if (!c) return;
    const s = this.scale;
    const S = CONFIG.vehicle.suspension;
    const h = this.def.handling;
    const g = Math.abs(CONFIG.physics.gravity);
    const k = (S.stiffness * h.stiffness) / s;
    let zf = 0, nf = 0, zr = 0, nr = 0;
    for (const a of this.def.axles) {
      if (a.steer !== 0) (zf += a.z * s), nf++;
      else (zr += a.z * s), nr++;
    }
    const rearShare = nf && nr ? THREE.MathUtils.clamp((zf / nf - z) / Math.max(0.5, zf / nf - zr / nr), 0, 1.2) : 1;
    const own = this.mass / Math.max(1, this.nCtl);
    const done = new Set<number>();
    for (let i = 0; i < this.info.wheels.length; i++) {
      const ci = this.wheelOf[i];
      if (done.has(ci)) continue;
      done.add(ci);
      if (this.wheelsGone & (1 << ci)) continue; // V05-c: a torn-off / buckled-away wheel stays dead
      const front = this.def.axles[this.info.wheels[i].axle].steer !== 0;
      // no steered axle (a dolly, a trailer carrying the next dolly's drawbar): every wheel shares it
      const extra = !(kg > 0) ? 0 : nf && nr ? (front ? (kg * (1 - rearShare)) / (nf * 2) : (kg * rearShare) / (nr * 2)) : kg / Math.max(1, this.nCtl);
      const lk = Math.max(0.4, 1 + extra / own);
      c.setWheelSuspensionStiffness(ci, k * lk);
      c.setWheelMaxSuspensionForce(ci, S.maxForceG * this.mass * g * lk);
      c.setWheelSuspensionCompression(ci, S.compression * h.damping * Math.sqrt(lk));
      c.setWheelSuspensionRelaxation(ci, S.relaxation * h.damping * Math.sqrt(lk));
    }
  }

  /** V03: put the body at a pose now (a trailer behind its tractor): no interpolation streak. */
  teleport(p: THREE.Vector3, q: THREE.Quaternion, vel?: THREE.Vector3): void {
    const b = this.body;
    if (!b) return;
    b.setTranslation({ x: p.x, y: p.y, z: p.z }, true);
    b.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true);
    b.setLinvel(vel ? { x: vel.x, y: vel.y, z: vel.z } : { x: 0, y: 0, z: 0 }, true);
    b.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.interp.reset(b);
    this.position.copy(p);
    this.quaternion.copy(q);
    this.preVel.copy(vel ?? _v.set(0, 0, 0));
    this.heading = Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x));
    this.still = 0;
  }

  /** The ground streamed in under a vehicle that was waiting for it: simulate now. */
  groundReady(): void {
    if (!this.awaitGround) return;
    this.awaitGround = false;
    this.unfreeze();
    this.body?.wakeUp();
  }

  get active(): boolean {
    return !!this.body && !this.frozen;
  }

  get settled(): boolean {
    return !this.body || this.frozen || this.body.isSleeping() || this.still > FLEET.settleTime;
  }

  fixedUpdate(dt: number): void {
    const b = this.body, c = this.controller;
    if (!b || this.frozen) return;
    const lv = b.linvel(_rv);
    this.preVel.set(lv.x, lv.y, lv.z);
    if (b.isSleeping()) {
      // a rider's hook or a driveTo goal keeps it awake (the budget's far-body sleep would park an ordered car)
      if ((!this.driveHook && !(this.ai === 'cruise' && this.goalX === this.goalX)) || this.dead) return;
      b.wakeUp();
    }
    const av = b.angvel(_rv2);
    const moving = this.preVel.lengthSq() > 0.02 || av.x * av.x + av.y * av.y + av.z * av.z > 0.01;
    this.still = moving ? 0 : this.still + dt;
    if (!c || this.dead) return;
    if ((this.iceT -= dt) <= 0) this.iceGrip(b, c);
    if (this.driveHook) {
      this.driveHook(dt);
      c.updateVehicle(dt, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, this.wheelGroups, this.predicate);
      return;
    }
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    const fwd = _v.set(0, 0, 1).applyQuaternion(_q);
    const vF = this.preVel.dot(fwd);
    const g = Math.abs(CONFIG.physics.gravity);
    let engine = 0;
    let brake = 0;
    let steer = 0;
    if (this.ai === 'parked') {
      brake = this.mass * g * 0.22 * dt;
    } else if (this.ai === 'cruise') {
      const e = this.def.engine;
      const maxF = this.mass * Math.min(4.5, (e.torquePerT * e.finalDrive * 2.2) / (1000 * Math.max(0.2, this.def.axles[0]?.radius ?? 0.33)));
      const yaw = Math.atan2(fwd.x, fwd.z);
      let target = this.speed;
      let rev = false;
      if (this.goalX === this.goalX) {
        // driveTo: re-aim at the goal every step (not inside the last few metres: no circling the point)
        const p = b.translation(_gp);
        const dx = this.goalX - p.x, dz = this.goalZ - p.z;
        if (dx * dx + dz * dz > Math.max(4, this.half.z * this.half.z * 0.36)) this.heading = Math.atan2(dx, dz);
        if (this.goalRev > 0) {
          // stuck nose-first: back up a moment, wheels turned the other way, then try again
          this.goalRev -= dt;
          target = -Math.min(6, Math.max(3, this.speed * 0.4));
          rev = true;
        } else if (this.speed > 2 && vF < 0.8) {
          if ((this.goalStuck += dt) > 1.6) {
            this.goalStuck = 0;
            this.goalRev = 1.3;
          }
        } else this.goalStuck = 0;
      }
      let err = this.heading - yaw;
      err = Math.atan2(Math.sin(err), Math.cos(err));
      // slow into sharp turns (a goal behind = a slow U-turn, not a flat-out donut)
      if (!rev && this.goalX === this.goalX && target > 6) target = Math.max(6, target * Math.max(0.3, Math.cos(err)));
      engine = THREE.MathUtils.clamp((target - vF) * this.mass * 1.2, -maxF, maxF);
      if (engine < 0 && vF > 0) {
        brake = (-engine * dt) / Math.max(1, this.nCtl);
        engine = 0;
      }
      steer = THREE.MathUtils.clamp(err * (rev ? -1.6 : 1.6), -this.def.handling.steerMax * 0.6, this.def.handling.steerMax * 0.6);
    }
    if (this.brakeOverride >= 0) brake = this.brakeOverride;
    let driveShare = 0;
    for (const a of this.def.axles) driveShare += a.drive * 2;
    driveShare = Math.max(0.5, driveShare);
    let ci = 0;
    for (let i = 0; i < this.info.wheels.length; i++) {
      if (this.wheelOf[i] !== ci) continue;
      const w = this.info.wheels[i];
      const a = this.def.axles[w.axle];
      c.setWheelSteering(ci, steer * a.steer);
      c.setWheelEngineForce(ci, (engine * a.drive) / driveShare);
      c.setWheelBrake(ci, brake);
      ci++;
    }
    c.updateVehicle(dt, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, this.wheelGroups, this.predicate);
    // parked + settled on its wheels: let Rapier put it to sleep (a contact wakes it)
    if (this.ai === 'parked' && this.still > FLEET.settleTime) b.sleep();
  }

  /** T6-N05-b: a frozen sheet under the body = every healthy tyre slides (studded trucks a bit less); off it = back. */
  private iceGrip(b: RAPIER.RigidBody, c: RAPIER.DynamicRayCastVehicleController): void {
    this.iceT = 0.2;
    let k = 1;
    const p = b.translation(_iceP);
    const ice = iceGripAt(p.x, p.y - 1.5, p.z, this.mass); // T1 hook (HEALTH-996): thin ice + grip layers
    if (ice > 0) k = ice;
    if (Math.abs(k - this.iceK) < 0.01) return;
    this.iceK = k;
    const h = this.def.handling;
    for (let i = 0; i < this.info.wheels.length; i++) {
      const ci = this.wheelOf[i];
      if ((this.wheelsGone | this.flatMask) & (1 << ci)) continue;
      const front = this.def.axles[this.info.wheels[i].axle].steer !== 0;
      c.setWheelFrictionSlip(ci, (front ? h.gripF : h.gripR) * k);
      c.setWheelSideFrictionStiffness(ci, (front ? h.sideF : h.sideR) * Math.max(0.5, k));
    }
  }

  postStep(): void {
    if (this.body && !this.frozen) this.interp.capture(this.body);
  }

  /** Interpolated pose → batch slot + wheels. */
  update(dt: number, alpha: number): void {
    const b = this.body;
    if (!b) return;
    const bt = this.batch;
    if (!this.frozen && !b.isSleeping()) {
      this.interp.apply(this.pose, alpha);
      this.position.copy(this.pose.position);
      this.quaternion.copy(this.pose.quaternion);
    } else {
      const t = b.translation(_rv);
      const r = b.rotation(_rq);
      this.position.set(t.x, t.y, t.z);
      this.quaternion.set(r.x, r.y, r.z, r.w);
    }
    const p = this.position, q = this.quaternion;
    if (this.visualRoll !== 0) {
      // V06: lean about the forward axis through the contact point (model origin = ground under the centre)
      _qi.setFromAxisAngle(_l.set(0, 0, 1), this.visualRoll).premultiply(q);
      bt.setPose(this.slot, p.x, p.y, p.z, _qi.x, _qi.y, _qi.z, _qi.w, this.scale);
    } else bt.setPose(this.slot, p.x, p.y, p.z, q.x, q.y, q.z, q.w, this.scale);
    // wheels: suspension travel, steering, spin
    const c = this.controller;
    if (c && !this.dead) {
      const nW = bt.nW;
      const fwd = _v.set(0, 0, 1).applyQuaternion(q);
      const vF = this.preVel.dot(fwd);
      for (let i = 0; i < nW; i++) {
        const ci = this.wheelOf[i];
        const w = this.info.wheels[i];
        const o = (this.slot * nW + i) * 3;
        const len = this.frozen || b.isSleeping() ? null : c.wheelSuspensionLength(ci);
        if (len !== null && len !== undefined) bt.wh[o] = (this.hardY[ci] - len - w.r * this.scale) / this.scale;
        bt.wh[o + 1] = c.wheelSteering(ci) ?? 0;
        const ts = this.trackSpeed;
        this.spin[i] = (this.spin[i] + ((ts ? ts[w.right ? 1 : 0] : vF) / (w.r * this.scale)) * dt) % (Math.PI * 2);
        bt.wh[o + 2] = this.spin[i];
      }
    }
    // char fades in after death
    if (this.dead && this.char < 1) {
      this.char = Math.min(1, this.char + dt * 0.9);
      bt.setState(this.slot, { char: this.char });
    }
    // D01 pose (moving only)
    const d = this.destructible;
    if (d && !b.isSleeping() && !this.frozen) {
      _v2.set(0, this.colY, this.dZ).applyQuaternion(q).add(p);
      d.setPose(_v2, Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x)));
    }
  }

  // ─────────────────────────────── G06 world editor ───────────────────────────────
  /** Body origin above the wheels' contact point (along the body's up), the same lift spawn() uses. */
  static lift(s: number): number {
    return 0.12 * s;
  }

  /** BUILD (on): disabled at its exact pose, no AI / reads / wake-ups. PLAY (off): live again (or waits for ground). */
  editorHold(on: boolean): void {
    const b = this.body;
    if (!this.alive || !b) return;
    this.held = on;
    if (on) {
      this.freeze();
      b.setEnabled(false);
      return;
    }
    b.setEnabled(true);
    this.unfreeze(); // no-op while it waits for the ground (manage() resumes it)
    if (!this.frozen) {
      b.wakeUp();
      this.still = 0;
    }
  }

  /** Teleport: the wheels' contact point to `p` (LOCAL), rotation `q`; at rest, no interpolation streak. */
  editorPose(p: THREE.Vector3, q: THREE.Quaternion): void {
    if (!this.alive) return;
    _hv.set(0, FleetVehicle.lift(this.scale), 0).applyQuaternion(q).add(p);
    const b = this.body;
    if (b) {
      _hr.x = _hr.y = _hr.z = 0;
      b.setTranslation(_hv, false);
      b.setRotation(q, false);
      b.setLinvel(_hr, false);
      b.setAngvel(_hr, false);
      if (!this.frozen) b.wakeUp();
      this.interp.reset(b);
    }
    this.position.copy(_hv);
    this.quaternion.copy(q);
    this.preVel.set(0, 0, 0);
    this.still = 0;
    this.heading = Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x));
    this.batch.setPose(this.slot, _hv.x, _hv.y, _hv.z, q.x, q.y, q.z, q.w, this.scale);
    this.syncDamagePose();
  }

  /**
   * Re-size live (uniform 0.1–10): body, colliders, wheels, mass, D01 bounds and blast rebuilt at the new size, the
   * wheels' contact point kept. The batch slot (colour, quirks, dents) stays.
   */
  editorRescale(s: number): void {
    const b = this.body;
    if (!this.alive || !b || !(s > 0) || Math.abs(s - this.scale) < 1e-4) return;
    const { physics } = this.host.ctx;
    const q = _hq.copy(this.quaternion);
    // contact point (LOCAL) from the current origin
    const cp = _l.set(0, -FleetVehicle.lift(this.scale), 0).applyQuaternion(q).add(this.position);
    const held = this.held;
    if (this.destructible) {
      try {
        this.destructible.unregister();
      } catch {
        /* damage system gone */
      }
      this.destructible = null;
    }
    if (this.collider) this.host.colliders.delete(this.collider.handle);
    for (const c of this.extraColliders) this.host.colliders.delete(c.handle);
    this.extraColliders.length = 0;
    if (this.controller) physics.world.removeVehicleController(this.controller);
    physics.removeBody(b);
    this.controller = null;
    this.body = null;
    this.collider = null;
    this.scale = s;
    this.mass = this.def.mass * s * s * s;
    this.nCtl = 0;
    this.comZ = 0;
    this.dZ = 0;
    this.shrunk = false;
    this.frozen = false;
    this.awaitGround = false;
    this.held = false;
    const o = _v2.set(0, FleetVehicle.lift(s), 0).applyQuaternion(q).add(cp);
    this.createBody(o.x, o.y, o.z, this.heading, null, q);
    this.register();
    this.position.copy(o);
    this.quaternion.copy(q);
    this.batch.setPose(this.slot, o.x, o.y, o.z, q.x, q.y, q.z, q.w, s);
    this.syncDamagePose();
    if (held) this.editorHold(true);
  }

  /** Exact bounds for the editor: the recipe box (ground to roof) at its pose, transformed by `toFrame`. */
  editorBounds(toFrame: THREE.Matrix4, out: THREE.Box3): void {
    const s = this.scale;
    const r = this.def.body;
    const hx = (r.width / 2) * s, hz = (r.length / 2) * s;
    const top = Math.max(this.info.centerY * 2, r.ground + 0.5) * s;
    for (let i = 0; i < 8; i++) {
      _hv.set(i & 1 ? hx : -hx, i & 2 ? top : 0, i & 4 ? hz : -hz)
        .applyQuaternion(this.quaternion)
        .add(this.position)
        .applyMatrix4(toFrame);
      out.expandByPoint(_hv);
    }
  }

  private syncDamagePose(): void {
    const d = this.destructible;
    if (!d) return;
    const q = this.quaternion;
    _v2.set(0, this.colY, this.dZ).applyQuaternion(q).add(this.position);
    d.setPose(_v2, Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x)));
  }

  // ─────────────────────────────── damage ───────────────────────────────
  register(): void {
    const dmg = this.host.ctx.damage;
    const b = this.body;
    if (!dmg || !b) return;
    const s = this.scale;
    const t = b.translation();
    const ex = this.def.explodes ?? { radius: FLEET.explodeRadius, impulse: FLEET.explodeImpulse };
    this.destructible = dmg.register({
      kind: this.def.cls === 'trailer' ? 'trailer' : 'vehicle',
      material: 'metal',
      center: _v.set(t.x, t.y + this.colY, t.z),
      half: this.half.clone(),
      yaw: this.heading,
      hp: this.def.hp * Math.pow(s, 1.5),
      explodes: { radius: ex.radius * Math.sqrt(s), impulse: ex.impulse * Math.sqrt(s), delay: ex.delay },
      pushBody: b,
      owner: this,
      colliders: this.collider ? [this.collider.handle, ...this.extraColliders.map((c) => c.handle)] : undefined,
      onHit: (_h, hit) => this.onHit(hit),
      onDestroyed: (_h, hit) => this.onDestroyed(hit),
      onRestore: () => this.repair(),
    });
  }

  /** World point → model space (unscaled) of this vehicle. */
  private toModel(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    _qi.copy(this.quaternion).invert();
    return out.copy(p).sub(this.position).applyQuaternion(_qi).multiplyScalar(1 / this.scale);
  }

  onHit(hit: DamageHit): void {
    if (!this.alive) return;
    if (this.frozen) this.unfreeze();
    this.body?.wakeUp();
    const amount = hit.amount;
    this.dp += amount;
    const lp = this.toModel(hit.point, _l);
    this.dent(lp, amount);
    // glass
    const gl = this.dp >= FLEET.glassShatter ? 2 : this.dp >= FLEET.glassCrack ? 1 : 0;
    if (gl > this.glass) {
      this.glass = gl;
      this.batch.setState(this.slot, { glass: gl });
      if (gl === 2) this.host.ctx.fx.glassShards(hit.point, 14);
    }
    // the part under the hit
    if (!this.dead) {
      const part = this.nearestPart(lp);
      if (part >= 0) {
        this.partDmg[part] += amount;
        if (this.partDmg[part] >= FLEET.partDetach) {
          _v.copy(hit.dir).multiplyScalar(4 + amount * 0.08).add(this.preVel);
          _v.y += 2.5;
          _v2.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(8);
          this.host.flyPart(this, part, _v, _v2);
        }
      }
      // V05: hinged panels spring open, corner hits throw wheels, rear damage ruptures the tank
      this.host.damage2Hit?.(this, hit, lp, part);
    }
    this.onHitCb?.(hit);
  }

  /** A dent at model point `lp` (unscaled) on `slot` (default: this vehicle's own; V05-c: a buckled rear half's). */
  dent(lp: THREE.Vector3, amount: number, slot = this.slot): void {
    const bt = this.batch;
    const o = slot * 4;
    // deepen a dent close by, else take the shallowest slot
    let best = -1;
    let bestD = 0.6;
    let weakest = 0;
    for (let i = 0; i < 4; i++) {
      const s = bt.ds[o + i];
      if (s < bt.ds[o + weakest]) weakest = i;
      if (s <= 0) continue;
      const pk = bt.dp[o + i];
      const z = Math.floor(pk / 65536);
      const rr = pk - z * 65536;
      const y = Math.floor(rr / 256);
      const x = rr - y * 256;
      const d = len3((x / 255) * 16 - 8 - lp.x, (y / 255) * 16 - 8 - lp.y, (z / 255) * 16 - 8 - lp.z);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    const i = best >= 0 ? best : weakest;
    if (best < 0) {
      bt.dp[o + i] = packDent(lp.x, lp.y, lp.z);
      bt.ds[o + i] = 0;
    }
    bt.ds[o + i] = Math.min(FLEET.dentMax, bt.ds[o + i] + amount * FLEET.dentPerDp);
  }

  private nearestPart(lp: THREE.Vector3): number {
    const pb = this.info.partBox;
    let best = -1;
    let bd = 1.2;
    for (const p of DETACHABLE) {
      if (this.hideMask & ~this.sprungMask & (1 << p)) continue; // gone (a swinging panel still takes hits)
      const o = p * 6;
      if (Number.isNaN(pb[o])) continue;
      // distance to the part box
      const dx = Math.max(0, Math.abs(lp.x - pb[o]) - pb[o + 3]);
      const dy = Math.max(0, Math.abs(lp.y - pb[o + 1]) - pb[o + 4]);
      const dz = Math.max(0, Math.abs(lp.z - pb[o + 2]) - pb[o + 5]);
      const d = len3(dx, dy, dz);
      if (d < bd) {
        bd = d;
        best = p;
      }
    }
    return best;
  }

  /** Hide a part on the body (the flying copy is another instance). */
  hidePart(part: number): void {
    this.hideMask |= 1 << part;
    this.batch.setHide(this.slot, this.hideMask);
  }

  /** V03: show a hidden part again (a trailer reloaded with its container). */
  showPart(part: number): void {
    this.hideMask &= ~(1 << part);
    this.batch.setHide(this.slot, this.hideMask);
  }

  /** V03: this instance's paint colour (hex, sRGB). */
  paintHex(): number {
    const c = this.batch.col;
    const o = this.slot * 3;
    return _paint.setRGB(c[o], c[o + 1], c[o + 2]).getHex();
  }

  onDestroyed(_hit: DamageHit | null): void {
    if (!this.alive || this.dead) return;
    this.dead = true;
    const R = outcomeRng('fleet.blow', this.lookSeed); // FR-0027
    if (this.frozen) this.unfreeze();
    const b = this.body;
    this.glass = 2;
    this.lights = 0;
    this.batch.setState(this.slot, { glass: 2, lights: 0 });
    // panels fly
    const pb = this.info.partBox;
    for (const p of DETACHABLE) {
      if (this.hideMask & ~this.sprungMask & (1 << p) || Number.isNaN(pb[p * 6])) continue;
      if (!(this.sprungMask & (1 << p)) && R() < 0.35) continue; // swinging panels always go
      _l.set(pb[p * 6], pb[p * 6 + 1], pb[p * 6 + 2]).multiplyScalar(this.scale).applyQuaternion(this.quaternion);
      _l.y = Math.max(0.2, _l.y);
      _v.copy(_l).normalize().multiplyScalar(7 + R() * 6).add(this.preVel);
      _v.y += 6 + R() * 5;
      _v2.set(R() - 0.5, R() - 0.5, R() - 0.5).multiplyScalar(12);
      this.host.flyPart(this, p, _v, _v2);
    }
    // one to three wheels bounce away
    const nW = this.info.wheels.length;
    const throwN = 1 + Math.floor(R() * Math.min(3, nW));
    for (let n = 0; n < throwN; n++) {
      const wi = Math.floor(R() * nW);
      const ws = this.info.wheels[wi];
      _l.set(ws.x, 0, ws.z).applyQuaternion(this.quaternion).normalize();
      _v.copy(_l).multiplyScalar(6 + R() * 7).add(this.preVel);
      _v.y += 4 + R() * 6;
      _v2.set(R() * 30 - 15, R() * 6 - 3, R() * 6 - 3);
      this.host.flyWheel(this, wi, _v, _v2);
    }
    if (b) {
      const m = this.mass;
      const k = Math.sqrt(this.scale);
      b.wakeUp();
      b.applyImpulse({ x: (R() - 0.5) * 2 * m, y: (5 + R() * 3) * m * k, z: (R() - 0.5) * 2 * m }, true);
      b.applyTorqueImpulse({ x: (R() - 0.5) * m * 2.5, y: (R() - 0.5) * m, z: (R() - 0.5) * m * 2.5 }, true);
    }
    for (let i = 0; i < this.nCtl; i++) {
      this.controller?.setWheelEngineForce(i, 0);
      this.controller?.setWheelBrake(i, 0);
    }
    this.host.ignite(this);
    this.host.died?.(this);
    this.onDeathCb?.();
  }

  /**
   * Silent wreck (spawn option `wreck`, G03 'wreck stays'): dead from the first frame, fully charred, glass out, lights
   * off, crumpled (roof, nose, a side, a rear corner), the hood and a few panels gone (hidden: nothing flies), tyres
   * burnt flat. The D01 handle dies silently: no blast, no `damage.destroyed`, no specials, no impulse. `R` = the spawn's
   * seeded random (same seed → same wreck).
   */
  makeWreck(R: () => number): void {
    if (!this.alive || this.dead) return;
    this.dead = true;
    this.char = 1;
    this.glass = 2;
    this.lights = 0;
    this.dp = this.def.hp;
    const bt = this.batch;
    bt.setState(this.slot, { char: 1, glass: 2, lights: 0 });
    // crumpled (model space, unscaled; full = FLEET.dentMax deep)
    const r = this.def.body;
    const W = r.width, L = r.length, H = r.height;
    const side = R() < 0.5 ? 1 : -1;
    const full = FLEET.dentMax / Math.max(1e-4, FLEET.dentPerDp);
    this.dent(_l.set((R() - 0.5) * 0.4 * W, H, (R() - 0.5) * 0.3 * L), full * (0.65 + 0.35 * R()));
    this.dent(_l.set((R() - 0.5) * 0.6 * W, Math.max(0.35, r.noseH * 0.9), L * 0.5), full * (0.75 + 0.25 * R()));
    this.dent(_l.set(side * W * 0.5, Math.max(0.4, (r.ground + r.noseH) * 0.5 + 0.25), (R() - 0.5) * 0.5 * L), full * (0.55 + 0.4 * R()));
    this.dent(_l.set(-side * W * 0.35, Math.max(0.35, r.tailH * 0.9), -L * 0.5), full * (0.45 + 0.4 * R()));
    // panels burnt / blown off (hidden, no flying copies): the hood mostly, sometimes the trunk, a door, a bumper
    const pb = this.info.partBox;
    for (const p of DETACHABLE) {
      if (Number.isNaN(pb[p * 6])) continue;
      const chance = p === PART.hood ? 0.7 : p === PART.trunk || p === PART.bumperF || p === PART.bumperR ? 0.3 : 0.18;
      if (R() < chance) this.hideMask |= 1 << p;
    }
    bt.setHide(this.slot, this.hideMask);
    // tyres burnt flat: the shell rests on its belly (dead = no suspension), the rims ride up into the arches
    const lift = (r.ground + 0.06) * 0.6;
    for (let i = 0; i < bt.nW; i++) bt.wh[(this.slot * bt.nW + i) * 3] = lift;
    for (let i = 0; i < this.nCtl; i++) {
      this.controller?.setWheelEngineForce(i, 0);
      this.controller?.setWheelBrake(i, 0);
    }
    const d = this.destructible;
    if (d && !d.dead) d.kill(undefined, { silent: true });
  }

  /**
   * V05: wheel `wi` (visual index) torn off: thrown as a loose wheel, its raycast wheel (and a dual tyre on it) stops
   * supporting and gripping: that corner drops onto the body. false = already gone.
   */
  dropWheel(wi: number): boolean {
    const c = this.controller;
    const bt = this.batch;
    if (!this.alive || this.dead || wi < 0 || wi >= this.info.wheels.length || bt.whHide[this.slot] & (1 << wi)) return false;
    const w = this.info.wheels[wi];
    _l.set(w.x, 0, w.z).applyQuaternion(this.quaternion).normalize();
    _v.copy(_l).multiplyScalar(5 + Math.random() * 4).add(this.preVel);
    _v.y += 3 + Math.random() * 3;
    _v2.set(Math.random() * 20 - 10, Math.random() * 6 - 3, Math.random() * 6 - 3);
    this.host.flyWheel(this, wi, _v, _v2);
    const ci = this.wheelOf[wi];
    for (let j = 0; j < this.wheelOf.length; j++) if (this.wheelOf[j] === ci) bt.whHide[this.slot] |= 1 << j;
    this.killWheel(wi);
    if (c && this.frozen) this.unfreeze();
    this.body?.wakeUp();
    this.host.ctx.fx.sparks(_v2.set(w.x, w.r, w.z).multiplyScalar(this.scale).applyQuaternion(this.quaternion).add(this.position), _l, 0.9);
    return true;
  }

  /**
   * V08 spikes: visual wheel `wi`'s tyre bursts: that corner keeps `gripK` of its grip on a rim (radius × 0.82), the
   * body snaps toward the burst side (`kick` rad/s of yaw) and usually spins out. false = gone / already flat / dead.
   */
  burstTyre(wi: number, gripK: number, kick: number): boolean {
    const c = this.controller;
    if (!c || !this.alive || this.dead || wi < 0 || wi >= this.info.wheels.length) return false;
    const ci = this.wheelOf[wi];
    if (ci === undefined || (this.wheelsGone | this.flatMask) & (1 << ci)) return false;
    this.flatMask |= 1 << ci;
    const w = this.info.wheels[wi];
    const h = this.def.handling;
    const front = this.def.axles[w.axle].steer !== 0;
    c.setWheelFrictionSlip(ci, (front ? h.gripF : h.gripR) * gripK);
    c.setWheelSideFrictionStiffness(ci, (front ? h.sideF : h.sideR) * gripK);
    c.setWheelRadius(ci, w.r * this.scale * 0.82);
    if (this.frozen) this.unfreeze();
    const b = this.body;
    if (b) {
      b.wakeUp();
      const av = b.angvel(_rv2);
      // a front tyre pulls the nose to its side, a rear one swings the tail out (the same yaw sign for +X = left)
      const sgn = (w.x >= 0 ? 1 : -1) * (front ? 1 : -1);
      b.setAngvel({ x: av.x, y: av.y + sgn * kick, z: av.z }, true);
    }
    return true;
  }

  /** V05: the raycast wheel under visual wheel `wi` stops supporting / gripping (no visual change). */
  killWheel(wi: number): void {
    const c = this.controller;
    const ci = this.wheelOf[wi];
    if (!c || ci === undefined || this.wheelsGone & (1 << ci)) return;
    this.wheelsGone |= 1 << ci;
    c.setWheelSuspensionStiffness(ci, 0);
    c.setWheelMaxSuspensionForce(ci, 0);
    c.setWheelFrictionSlip(ci, 0);
    c.setWheelSideFrictionStiffness(ci, 0);
    c.setWheelRadius(ci, 0.05);
  }

  /** V05 split: the body keeps only model z ≥ zCut (unscaled): a shorter box, 55 % of the mass. */
  shrinkTo(zCut: number): void {
    const b = this.body;
    const col = this.collider;
    if (!b || !col || this.extraColliders.length || this.shrunk) return;
    const { physics } = this.host.ctx;
    const s = this.scale;
    const zF = this.def.body.length / 2;
    const hz = (Math.max(0.6, zF - zCut) * s) / 2;
    this.host.colliders.delete(col.handle);
    physics.removeCollider(col);
    this.collider = this.makeBox(b, this.half.x, this.half.y, hz, ((zCut + zF) / 2) * s);
    this.destructible?.bindCollider(this.collider.handle);
    this.shrunk = true;
    this.mass *= 0.55;
    this.applyMass();
    this.fitHandle(zCut);
  }

  /** V05: the full box back after a split (repair). */
  private unshrink(): void {
    const b = this.body;
    if (!b || !this.shrunk) return;
    const { physics } = this.host.ctx;
    this.shrunk = false;
    this.comZ = 0;
    this.mass = this.def.mass * this.scale * this.scale * this.scale;
    this.fitHandle(null);
    if (this.def.colliders?.length) {
      this.buildBoxes(b, null);
      this.applyMass();
      return;
    }
    if (this.collider) {
      this.host.colliders.delete(this.collider.handle);
      physics.removeCollider(this.collider);
    }
    this.collider = this.makeBox(b, this.half.x, this.half.y, this.half.z, 0);
    this.destructible?.bindCollider(this.collider.handle);
    this.applyMass();
  }

  /**
   * V05-b buckle: a multi-box body (a trailer) keeps only the parts of its def boxes at model z ≥ zCut (unscaled) and
   * `keep` of its mass, its centre of mass moved to the middle of what is left (the rest now rides another body).
   * Single-box bodies use shrinkTo. Repair (unshrink) builds the def's boxes again.
   */
  cutBoxes(zCut: number, keep: number): void {
    const b = this.body;
    if (!b || this.shrunk) return;
    if (!this.def.colliders?.length) {
      this.shrinkTo(zCut);
      return;
    }
    this.buildBoxes(b, zCut);
    this.shrunk = true;
    this.comZ = ((zCut + this.def.body.length / 2) / 2) * this.scale;
    this.mass *= keep;
    this.applyMass();
    this.fitHandle(zCut);
  }

  /**
   * V05-c: the D01 handle covers model z ≥ zCut only (unscaled; null = the whole body again) and is re-posed now: hits
   * on the empty space behind a split / buckled front no longer damage it (a buckled rear half has its own handle).
   */
  private fitHandle(zCut: number | null): void {
    const s = this.scale;
    const zF = this.def.body.length / 2;
    this.dZ = zCut === null ? 0 : ((zCut + zF) / 2) * s;
    const d = this.destructible;
    if (!d) return;
    d.setBounds(zCut === null ? this.half : _hv.set(this.half.x, this.half.y, Math.max(0.3 * s, ((zF - zCut) / 2) * s)));
    const b = this.body;
    if (!b) return;
    const t = b.translation(_hr);
    const r = b.rotation(_hrq);
    _hq.set(r.x, r.y, r.z, r.w);
    _hv.set(0, this.colY, this.dZ).applyQuaternion(_hq);
    _hv.x += t.x;
    _hv.y += t.y;
    _hv.z += t.z;
    d.setPose(_hv, Math.atan2(2 * (_hq.w * _hq.y + _hq.x * _hq.z), 1 - 2 * (_hq.y * _hq.y + _hq.x * _hq.x)));
  }

  /** The def's chassis boxes again (zCut null) or clipped to model z ≥ zCut; the old body boxes go. */
  private buildBoxes(b: RAPIER.RigidBody, zCut: number | null): void {
    const { physics } = this.host.ctx;
    const s = this.scale;
    for (const c of [this.collider, ...this.extraColliders]) {
      if (!c) continue;
      this.host.colliders.delete(c.handle);
      if (c.isValid()) physics.removeCollider(c);
    }
    this.collider = null;
    this.extraColliders.length = 0;
    for (const bx of this.def.colliders ?? []) {
      const z0 = zCut === null ? bx.z - bx.hz : Math.max(bx.z - bx.hz, zCut);
      const z1 = bx.z + bx.hz;
      if (z1 - z0 < 0.1) continue;
      const c = this.boxAt(b, bx.hx * s, bx.hy * s, ((z1 - z0) / 2) * s, bx.x * s, bx.y * s, ((z0 + z1) / 2) * s);
      if (!this.collider) this.collider = c;
      else this.extraColliders.push(c);
    }
    // nothing left in front of the cut (odd defs): a token box so the body stays solid
    this.collider ??= this.boxAt(b, this.half.x, 0.15 * s, 0.3 * s, 0, this.colY, ((zCut ?? 0) + 0.3) * s);
    for (const c of [this.collider, ...this.extraColliders]) this.destructible?.bindCollider(c.handle);
  }

  /** One round box collider at body offset (x, y, z), sizes and offsets scaled. */
  private boxAt(b: RAPIER.RigidBody, hx: number, hy: number, hz: number, x: number, y: number, z: number): RAPIER.Collider {
    const { physics } = this.host.ctx;
    const br = Math.min(0.12 * this.scale, hy * 0.4, hx * 0.4, hz * 0.4);
    const c = physics.world.createCollider(
      RAPIER.ColliderDesc.roundCuboid(hx - br, hy - br, hz - br, br)
        .setTranslation(x, y, z)
        .setDensity(0)
        .setFriction(0.55)
        .setRestitution(0.12)
        .setCollisionGroups(groups(G.PARKED, G.ALL))
        .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
        .setContactForceEventThreshold(this.mass * 160),
      b,
    );
    physics.tag(c, { kind: 'parkedCar', material: 'metal', data: { fleet: this.id } });
    this.host.colliders.set(c.handle, this);
    return c;
  }

  /** One round body box (the same as createBody's single box) at model z offset `oz` (scaled). */
  private makeBox(b: RAPIER.RigidBody, hx: number, hy: number, hz: number, oz: number): RAPIER.Collider {
    const { physics } = this.host.ctx;
    const br = Math.min(0.12 * this.scale, hy * 0.4, hx * 0.4, hz * 0.4);
    const c = physics.world.createCollider(
      RAPIER.ColliderDesc.roundCuboid(hx - br, hy - br, hz - br, br)
        .setTranslation(0, this.colY, oz)
        .setDensity(0)
        .setFriction(0.55)
        .setRestitution(0.12)
        .setCollisionGroups(groups(G.PARKED, G.ALL))
        .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
        .setContactForceEventThreshold(this.mass * 160),
      b,
    );
    physics.tag(c, { kind: 'parkedCar', material: 'metal', data: { fleet: this.id } });
    this.host.colliders.set(c.handle, this);
    return c;
  }

  /** V05: the raycast wheels torn off come back (repair). */
  private restoreWheels(): void {
    const c = this.controller;
    if (!c || !(this.wheelsGone | this.flatMask)) return;
    const s = this.scale;
    const S = CONFIG.vehicle.suspension;
    const h = this.def.handling;
    const g = Math.abs(CONFIG.physics.gravity);
    for (let i = 0; i < this.info.wheels.length; i++) {
      const ci = this.wheelOf[i];
      if (!((this.wheelsGone | this.flatMask) & (1 << ci))) continue;
      this.wheelsGone &= ~(1 << ci);
      this.flatMask &= ~(1 << ci);
      const w = this.info.wheels[i];
      const front = this.def.axles[w.axle].steer !== 0;
      c.setWheelSuspensionStiffness(ci, (S.stiffness * h.stiffness) / s);
      c.setWheelMaxSuspensionForce(ci, S.maxForceG * this.mass * g);
      c.setWheelFrictionSlip(ci, front ? h.gripF : h.gripR);
      c.setWheelSideFrictionStiffness(ci, front ? h.sideF : h.sideR);
      c.setWheelRadius(ci, w.r * s);
    }
    this.wheelsGone = 0;
    this.flatMask = 0;
    this.iceK = 1;
    this.iceT = 0;
  }

  /**
   * V05 (for V04 monster trucks): crushed flat: the body drawn at 35 % height above the sills (aState.y 3), glass out,
   * tyres flat, lights off; dead and silent (no blast: crushed cars don't explode). Repair undoes it.
   */
  crush(): void {
    if (!this.alive) return;
    const bt = this.batch;
    this.glass = 3;
    this.lights = 0;
    bt.setState(this.slot, { glass: 3, lights: 0 });
    const lift = (this.def.body.ground + 0.06) * 0.6;
    for (let i = 0; i < bt.nW; i++) bt.wh[(this.slot * bt.nW + i) * 3] = lift;
    try {
      this.host.ctx.fx.glassShards(this.position, 16);
      this.host.ctx.fx.dust(this.position, 0.8);
    } catch {
      /* fx not ready */
    }
    this.host.ctx.events.emit('glassBreak', { position: this.position, shattered: true });
    if (this.dead) return;
    this.dead = true;
    this.dp = this.def.hp;
    for (let i = 0; i < this.nCtl; i++) {
      this.controller?.setWheelEngineForce(i, 0);
      this.controller?.setWheelBrake(i, 0);
    }
    const d = this.destructible;
    if (d && !d.dead) d.kill(undefined, { silent: true });
  }

  /** D01 restore / fleet repair: like new. */
  repair(): void {
    this.host.repaired?.(this);
    this.onRepairCb?.();
    this.dead = false;
    this.dp = 0;
    this.char = 0;
    this.glass = 0;
    this.hideMask = 0;
    this.sprungMask = 0;
    this.wheelDp.fill(0);
    this.rearDp = 0;
    this.unshrink(); // first: the wheels' max force follows the restored mass
    this.restoreWheels();
    this.partDmg.fill(0);
    const bt = this.batch;
    const o = this.slot * 4;
    bt.ds.fill(0, o, o + 4);
    bt.setHide(this.slot, 0);
    bt.setState(this.slot, { char: 0, glass: 0 });
    bt.whHide[this.slot] = 0;
    for (let i = 0; i < bt.nW; i++) bt.wh[(this.slot * bt.nW + i) * 3] = 0; // a wreck's flat tyres
    this.host.extinguish(this);
    this.afterRepairCb?.();
  }

  explode(): void {
    if (!this.alive || this.dead) return;
    const d = this.destructible;
    if (d && !d.dead) d.kill();
    else this.onDestroyed(null);
  }

  /** ASK-T2-mxrg6lr5: steer + cruise toward a LOCAL (x, z) (see FleetVehicleHandle.driveTo). */
  driveTo(x: number, z: number, speed: number): void {
    if (!this.alive || this.dead || this.held || !Number.isFinite(x) || !Number.isFinite(z)) return;
    if (this.ai !== 'cruise' || this.goalX !== this.goalX) this.setAi('cruise', speed);
    else {
      this.speed = speed;
      if (this.frozen) this.unfreeze();
      if (this.body?.isSleeping()) this.body.wakeUp();
    }
    this.goalX = x;
    this.goalZ = z;
  }

  stop(): void {
    this.setAi('parked');
  }

  goalDistance(): number {
    if (this.goalX !== this.goalX) return -1;
    const dx = this.goalX - this.position.x, dz = this.goalZ - this.position.z;
    return Math.sqrt(dx * dx + dz * dz);
  }

  setAi(ai: 'parked' | 'cruise' | 'none', speed?: number): void {
    this.ai = ai;
    this.goalX = this.goalZ = NaN;
    this.chase = false;
    this.goalStuck = this.goalRev = 0;
    if (speed !== undefined) this.speed = speed;
    if (ai !== 'parked') {
      if (this.frozen) this.unfreeze();
      this.body?.wakeUp();
      const q = this.quaternion;
      this.heading = Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x));
    }
    this.still = 0;
  }

  /** LIGHT bits now on (head at night while cruising, beacon while the siren wails). */
  lights = 0;

  setLights(bits: number): void {
    this.lights = bits;
    this.batch.setState(this.slot, { lights: bits });
  }

  despawn(): void {
    if (!this.alive) return;
    this.alive = false;
    leakWatch.released(this);
    const { physics } = this.host.ctx;
    this.host.extinguish(this);
    if (this.destructible) {
      try {
        this.destructible.unregister();
      } catch {
        /* damage system gone */
      }
      this.destructible = null;
    }
    if (this.collider) this.host.colliders.delete(this.collider.handle);
    for (const c of this.extraColliders) this.host.colliders.delete(c.handle);
    this.extraColliders.length = 0;
    this.onHitCb = null;
    this.onDeathCb = null;
    this.onRepairCb = null;
    this.afterRepairCb = null;
    if (this.controller) physics.world.removeVehicleController(this.controller);
    physics.removeBody(this.body);
    this.controller = null;
    this.body = null;
    this.collider = null;
    this.batch.remove(this.slot);
  }
}

