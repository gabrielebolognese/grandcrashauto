import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { BodyInterpolator, G, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import { reportError } from '../../core/debugOverlay';
import { setRopeLength } from '../cranes/Ball';
import { clankSound, thudSound } from '../absurd/sound';
import type { Heli } from '../heli/Heli';
import type { HeliSystem } from '../heli/HeliSystem';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { MAGNET } from './config';
import { DropWatch } from './DropWatch';
import { MagnetHum } from './sound';

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _c = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _q3 = new THREE.Quaternion();
const _q4 = new THREE.Quaternion();
const _qdi = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _n = new THREE.Vector3();
const _col = new THREE.Color();
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _pc = { x: 0, y: 0, z: 0 };
const _a1 = { x: 0, y: 0, z: 0 };
const _a2 = { x: 0, y: 0, z: 0 };
const _f1 = { x: 0, y: 0, z: 0, w: 1 };
const _f2 = { x: 0, y: 0, z: 0, w: 1 };
const _gt = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _gr = { x: 0, y: 0, z: 0, w: 1 } as RAPIER.Rotation;
const _gv = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const ZERO = { x: 0, y: 0, z: 0 };
const ROT0 = { x: 0, y: 0, z: 0, w: 1 };
const QUERY_GROUPS = groups(G.ALL, G.PROP | G.PARKED | G.DEBRIS | G.PLANE);
const G_ = 9.81;

/** One body stuck to the magnet. */
interface Held {
  handle: number;
  joint: RAPIER.ImpulseJoint;
  mass: number;
  fleet: FleetVehicle | null;
  wasPinned: boolean;
  damp: [number, number];
  pvx: number; pvy: number; pvz: number;
  cd: number;
}

/** A candidate of the last query (handles only: re-fetched every step). */
interface Cand {
  body: number;
  col: number;
  mass: number;
  fleet: FleetVehicle | null;
  heavy: boolean;
}

// instanced parts of the rig (ONE InstancedMesh, unit cylinder along +Y)
const I_DISC = 0, I_RIM = 1, I_COIL = 2, I_FACE = 3, I_SLING = 4, I_SHACKLE = 8, I_CABLE = 9, I_HOOK = 10, N_INST = 11;

/**
 * Y08 · the magnet: a 1.2 t steel disc on a rope joint under the player's helicopter (P05). ON pulls metal-tagged
 * dynamic bodies within `reach` (80 kN × (1 − d/6)², one Ball query every 0.1 s) and locks what touches it with a
 * fixed joint (clang + sparks). Load ≤ 40 t: the magnet carries most of the weight itself (the heli feels a share:
 * slower climb, swing); heavier things are pulled but never locked (the heli strains on the cable). OFF releases
 * everything with its velocity → DropWatch (CCD, impacts, drop cam, slow-mo). Hold M / ALT = supermagnet.
 */
export class Magnet {
  /** Wanted on the player's heli (M, the weapon, Become "Magnet chopper", commands). */
  fitted = false;
  on = false;
  /** Supermagnet seconds left (> 0 = active). */
  superT = 0;
  /** Charge 0..1 while M / ALT is held. */
  charge = 0;
  heli: Heli | null = null;
  disc: RAPIER.RigidBody | null = null;
  private discCol: RAPIER.Collider | null = null;
  private rope: RAPIER.ImpulseJoint | null = null;
  cable = MAGNET.cableStart;
  /** winch input −1 down (pay out) … +1 up (reel in) */
  winch = 0;
  readonly held: Held[] = [];
  private readonly cands: Cand[] = [];
  private queryT = 0;
  private readonly interp = new BodyInterpolator();
  private readonly pose = new THREE.Object3D();
  private mesh: THREE.InstancedMesh | null = null;
  private readonly drops: DropWatch;
  private readonly hum: MagnetHum;
  private ball: RAPIER.Ball | null = null;
  private readonly proj = new RAPIER.PointProjection({ x: 0, y: 0, z: 0 }, false);
  private strain = 0;
  private sparkT = 0;
  private clock = 0;
  /** last fixed step: rope taut 0..1 */
  private taut = 0;
  readonly stats = { grabs: 0, drops: 0, impacts: 0, hits: 0, clumpMax: 0, lastDropH: 0, lastImpactSpeed: 0, refused: 0 };

  constructor(readonly ctx: GameContext) {
    this.drops = new DropWatch(ctx, this.stats);
    this.hum = new MagnetHum(ctx);
  }

  get heliSys(): HeliSystem | null {
    // TODO(Y08): P05 exposes no hook point / body yet: read HeliSystem.playerHeli (duck-typed, T7 owns it)
    return (this.ctx.features.heli as unknown as HeliSystem | undefined) ?? null;
  }

  get loadMass(): number {
    let m = 0;
    for (const h of this.held) m += h.mass;
    return m;
  }

  /** The heli the magnet should hang from now (null = none). */
  /**
   * T6-N01: another mount instead of the player's heli (the scrapyard's magnet crane): a Heli-shaped stand-in
   * (body, model.bottomY = hook height, spec.mass, visual.root, vel, place, heading) or null = no rig now.
   */
  mountOverride: (() => Heli | null) | null = null;

  private wantHeli(): Heli | null {
    if (this.mountOverride) return this.fitted && this.ctx.game.state === 'driving' ? this.mountOverride() : null;
    if (!this.fitted || this.ctx.game.state !== 'driving' || this.ctx.game.mode !== 'heli') return null;
    const h = this.heliSys?.playerHeli ?? null;
    if (!h || h.crashed || h.disposed || !h.body) return null;
    return h;
  }

  init(): void {
    const geo = new THREE.CylinderGeometry(1, 1, 1, 14, 1);
    const mesh = new THREE.InstancedMesh(geo, libMaterial('ic.glossy', this.ctx), N_INST);
    mesh.name = 'magnet';
    mesh.userData.owner = 'magnet';
    mesh.userData.noOriginShift = true; // matrices are written in LOCAL world space each frame
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.visible = false;
    for (let i = 0; i < N_INST; i++) mesh.setColorAt(i, _col.set(0x2c2f36));
    this.mesh = mesh;
    this.ctx.engine.scene.add(mesh);
    this.drops.init();
  }

  // ───────────────────────── rig ─────────────────────────

  private hookLocal(h: Heli, out: { x: number; y: number; z: number }): void {
    out.x = 0;
    out.y = h.model.bottomY - 0.1;
    out.z = 0;
  }

  private attach(h: Heli): void {
    const body = h.body;
    if (!body) return;
    const world = this.ctx.physics.world;
    const C = MAGNET;
    this.cable = THREE.MathUtils.clamp(this.cable, C.cableMin, C.cableMax);
    const t = body.translation(_gt);
    const top = C.height / 2 + C.slings;
    const disc = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(t.x, t.y + h.model.bottomY - 0.1 - this.cable - top, t.z)
        .setLinvel(h.vel.x, h.vel.y, h.vel.z)
        .setLinearDamping(0.05)
        .setAngularDamping(1.5)
        .setCcdEnabled(true)
        .setCanSleep(false)
        .setAdditionalSolverIterations(4),
    );
    const col = world.createCollider(
      RAPIER.ColliderDesc.cylinder(C.height / 2, C.radius).setMass(C.mass).setFriction(0.6).setRestitution(0.05)
        .setCollisionGroups(groups(G.DEBRIS, G.ALL & ~G.PLAYER)),
      disc,
    );
    this.ctx.physics.tag(col, { kind: 'debris', material: 'metal', data: { magnet: true } });
    this.hookLocal(h, _a1);
    _a2.x = 0;
    _a2.y = top;
    _a2.z = 0;
    const rope = world.createImpulseJoint(RAPIER.JointData.rope(this.cable, _a1, _a2), body, disc, true);
    rope.setContactsEnabled(false);
    this.disc = disc;
    this.discCol = col;
    this.rope = rope;
    this.heli = h;
    this.interp.reset(disc);
    if (this.mesh) this.mesh.visible = true;
  }

  /** Drop everything and take the disc off (heli gone / crashed / Become / unfitted). */
  detach(watch = true): void {
    this.release(watch);
    this.cands.length = 0;
    const world = this.ctx.physics.world;
    if (this.rope && world.getImpulseJoint(this.rope.handle)) world.removeImpulseJoint(this.rope, true);
    this.rope = null;
    if (this.disc && world.getRigidBody(this.disc.handle)) world.removeRigidBody(this.disc);
    this.disc = null;
    this.discCol = null;
    this.heli = null;
    this.on = false;
    this.superT = 0;
    this.charge = 0;
    if (this.mesh) this.mesh.visible = false;
  }

  // ───────────────────────── controls ─────────────────────────

  setOn(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    if (!on) {
      this.superT = 0;
      this.release(true);
    } else {
      this.queryT = 0;
      this.hum.click(true);
    }
  }

  toggle(): void {
    this.fitted = true;
    this.setOn(!this.on);
  }

  /** Supermagnet: 3 s of × 4 force, 25 m reach, clump up to 12. */
  supercharge(): void {
    this.fitted = true;
    this.on = true;
    this.superT = MAGNET.superS;
    this.queryT = 0;
    this.hum.overload();
    if (this.disc) {
      const t = this.disc.translation(_gt);
      _p.set(t.x, t.y, t.z);
      this.ctx.fx.sparks(_p, _n.set(0, -1, 0), 2.5);
      this.ctx.cameraRig.shake(0.35, 0.6);
    }
    this.ctx.events.emit('toast', { text: '🧲⚡ SUPERMAGNET', ms: 1600 });
  }

  setCable(len: number): void {
    this.cable = THREE.MathUtils.clamp(len, MAGNET.cableMin, MAGNET.cableMax);
    this.applyCable();
  }

  private applyCable(): void {
    const h = this.heli;
    if (!this.rope || !this.disc || !h?.body) return;
    this.hookLocal(h, _a1);
    _a2.x = 0;
    _a2.y = MAGNET.height / 2 + MAGNET.slings;
    _a2.z = 0;
    this.rope = setRopeLength(this.ctx, this.rope, this.cable, h.body, this.disc, _a1, _a2);
  }

  // ───────────────────────── simulation ─────────────────────────

  fixedUpdate(dt: number): void {
    this.clock += dt;
    const want = this.wantHeli();
    if (want !== this.heli || (this.disc && !this.ctx.physics.world.getRigidBody(this.disc.handle))) {
      if (this.heli || this.disc) this.detach();
      if (want) this.attach(want);
    }
    this.drops.fixedUpdate(dt);
    const disc = this.disc;
    const h = this.heli;
    if (!disc || !h?.body) return;
    const C = MAGNET;
    // winch
    if (this.winch !== 0) {
      const len = THREE.MathUtils.clamp(this.cable - this.winch * C.winchSpeed * dt, C.cableMin, C.cableMax);
      if (Math.abs(len - this.cable) > 1e-4) {
        this.cable = len;
        this.applyCable();
      }
    }
    if (this.superT > 0) this.superT = Math.max(0, this.superT - dt);
    const sup = this.superT > 0;
    // rope tautness (lift share only acts through a tight cable)
    const hb = h.body;
    const ht = hb.translation(_gt);
    const hr = hb.rotation(_gr);
    this.hookLocal(h, _a1);
    _q.set(hr.x, hr.y, hr.z, hr.w);
    _w.set(_a1.x, _a1.y, _a1.z).applyQuaternion(_q).add(_v.set(ht.x, ht.y, ht.z)); // hook (world)
    const dt_ = disc.translation(_gt);
    const dr = disc.rotation(_gr);
    _q2.set(dr.x, dr.y, dr.z, dr.w);
    _c.set(dt_.x, dt_.y, dt_.z); // disc centre
    _p.set(0, C.height / 2 + C.slings, 0).applyQuaternion(_q2).add(_c); // shackle
    const span = _w.distanceTo(_p);
    this.taut = THREE.MathUtils.clamp((span - (this.cable - 0.25)) / 0.2, 0, 1);

    if (this.on) {
      this.queryT -= dt;
      if (this.queryT <= 0) {
        this.queryT = 1 / C.queryHz;
        this.query(_c, sup);
      }
      this.pull(dt, sup, hb);
    }
    this.lift(dt, disc, hb, h);
    this.swingHits(dt);
    if (this.held.length && !disc.isSleeping()) {
      for (const k of this.held) {
        const b = this.ctx.physics.world.getRigidBody(k.handle);
        if (b && b.isSleeping()) b.wakeUp();
      }
    }
  }

  /** Ball query → metal-tagged dynamic bodies that are not ours. */
  private query(center: THREE.Vector3, sup: boolean): void {
    const C = MAGNET;
    const R = sup ? C.superReach : C.reach;
    const world = this.ctx.physics.world;
    this.cands.length = 0;
    if (!this.ball || this.ball.radius !== R) this.ball = new RAPIER.Ball(R);
    this.ctx.physicsBudget?.thawNear(center.x, center.y, center.z, R);
    const heliBody = this.heli?.body ?? null;
    const disc = this.disc;
    const fleet = this.ctx.fleet as FleetSystem | undefined;
    _rv.x = center.x;
    _rv.y = center.y;
    _rv.z = center.z;
    try {
      world.intersectionsWithShape(_rv, ROT0, this.ball, (col) => {
        if (this.cands.length >= C.maxCand) return false;
        const tag = this.ctx.physics.tagOf(col.handle);
        if (!tag || tag.material !== 'metal') return true;
        if (tag.kind === 'player' || tag.kind === 'plane') return true; // your car, intact planes (out of scope)
        const data = tag.data as { fleet?: number; magnet?: boolean } | undefined;
        if (data?.magnet) return true;
        let fv: FleetVehicle | null = null;
        if (tag.kind === 'parkedCar') {
          if (data?.fleet === undefined || !fleet) return true; // props-owned parked cars: pooled, not ours to take
          fv = fleet.vehicles.find((v) => v.id === data.fleet) ?? null;
          if (!fv || !fv.alive || fv.editor) return true;
          if (fv.frozen) fv.unfreeze();
        }
        const b = col.parent();
        if (!b || b === heliBody || b === disc || !b.isDynamic()) return true;
        const bh = b.handle;
        for (const k of this.held) if (k.handle === bh) return true;
        for (const k of this.cands) if (k.body === bh) return true;
        const mass = b.mass();
        this.cands.push({ body: bh, col: col.handle, mass, fleet: fv, heavy: false });
        return true;
      }, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, QUERY_GROUPS);
    } catch (err) {
      reportError('[magnet] query failed', err);
    }
  }

  /** Attraction + lock. */
  private pull(dt: number, sup: boolean, heliBody: RAPIER.RigidBody): void {
    const C = MAGNET;
    const disc = this.disc;
    if (!disc) return;
    const world = this.ctx.physics.world;
    const R = sup ? C.superReach : C.reach;
    const F0 = C.force * (sup ? C.superMul : 1);
    const maxN = sup ? C.superMax : C.maxJoints;
    let load = this.loadMass;
    let rx = 0, ry = 0, rz = 0;
    _pc.x = _c.x;
    _pc.y = _c.y;
    _pc.z = _c.z;
    _qdi.copy(_q2).invert(); // disc rotation⁻¹ (_q2 = disc rotation, set by fixedUpdate)
    const clumpR = C.clumpBase + C.clumpStep * this.held.length;
    for (let i = this.cands.length - 1; i >= 0; i--) {
      const k = this.cands[i];
      const b = world.getRigidBody(k.body);
      const col = world.getCollider(k.col);
      if (!b || !col || !b.isDynamic()) {
        this.cands.splice(i, 1);
        continue;
      }
      // distance from the disc's surface to the candidate's collider
      const pr = col.projectPoint(_pc, true, this.proj);
      if (!pr) continue;
      _p.set(pr.point.x, pr.point.y, pr.point.z);
      _v.subVectors(_c, _p); // toward the magnet
      const dc = _v.length();
      if (dc < 1e-4) _v.set(0, 1, 0);
      else _v.multiplyScalar(1 / dc);
      // support distance of the disc in that direction (cylinder: radius sideways, half height up / down)
      _n.copy(_v).applyQuaternion(_qdi);
      const ext = C.radius * Math.sqrt(Math.max(0, 1 - _n.y * _n.y)) + (C.height / 2) * Math.abs(_n.y);
      const d = Math.max(0, dc - ext);
      const tooHeavy = load + k.mass > C.capacity;
      if (tooHeavy && !k.heavy) this.stats.refused++;
      k.heavy = tooHeavy;
      // lock: touching (or, supermagnet, inside the growing clump)
      let clump = false;
      if (sup) {
        const bt = b.translation(_gt);
        clump = _s.set(bt.x, bt.y, bt.z).distanceTo(_c) < clumpR;
      }
      if (!tooHeavy && this.held.length < maxN && (d < C.lockDist || clump)) {
        if (this.lock(b, k, _p)) {
          load += k.mass;
          this.cands.splice(i, 1);
          continue;
        }
      }
      if (d >= R) continue;
      const f = F0 * (1 - d / R) * (1 - d / R);
      const imp = f * dt;
      _rv.x = _v.x * imp;
      _rv.y = _v.y * imp;
      _rv.z = _v.z * imp;
      b.applyImpulse(_rv, true);
      rx -= _rv.x;
      ry -= _rv.y;
      rz -= _rv.z;
    }
    // reaction on the disc, capped: heavy things make the heli strain instead of dragging it out of the sky
    const rmag = Math.sqrt(rx * rx + ry * ry + rz * rz);
    const cap = C.strainMax * (this.heli?.spec.mass ?? 5000) * G_ * dt;
    this.strain = rmag / Math.max(1e-6, cap);
    if (rmag > 1e-6) {
      const s = Math.min(1, cap / rmag);
      _rv.x = rx * s;
      _rv.y = ry * s;
      _rv.z = rz * s;
      disc.applyImpulse(_rv, true);
    }
    void heliBody;
  }

  /** Fixed joint at the current relative pose (no snap): it "slams" because the pull brought it here. */
  private lock(b: RAPIER.RigidBody, k: Cand, at: THREE.Vector3): boolean {
    const disc = this.disc;
    if (!disc) return false;
    const world = this.ctx.physics.world;
    const C = MAGNET;
    const t1 = disc.translation(_gt);
    _s.set(t1.x, t1.y, t1.z);
    const r1 = disc.rotation(_gr);
    _q.set(r1.x, r1.y, r1.z, r1.w);
    const t2 = b.translation(_gv);
    const r2 = b.rotation(_gr);
    _q2.set(r2.x, r2.y, r2.z, r2.w);
    // anchors: the contact point in both frames
    _q3.copy(_q).invert();
    _w.copy(at).sub(_s).applyQuaternion(_q3);
    _a1.x = _w.x; _a1.y = _w.y; _a1.z = _w.z;
    _q4.copy(_q2).invert();
    _w.set(at.x - t2.x, at.y - t2.y, at.z - t2.z).applyQuaternion(_q4);
    _a2.x = _w.x; _a2.y = _w.y; _a2.z = _w.z;
    // frames: R1·f1 = R2·f2 with f1 = identity → f2 = R2⁻¹·R1
    _q4.multiply(_q);
    _f1.x = 0; _f1.y = 0; _f1.z = 0; _f1.w = 1;
    _f2.x = _q4.x; _f2.y = _q4.y; _f2.z = _q4.z; _f2.w = _q4.w;
    let joint: RAPIER.ImpulseJoint;
    try {
      joint = world.createImpulseJoint(RAPIER.JointData.fixed(_a1, _f1, _a2, _f2), disc, b, true);
      joint.setContactsEnabled(false);
    } catch (err) {
      reportError('[magnet] lock failed', err);
      return false;
    }
    const fv = k.fleet;
    const wasPinned = !!fv?.pinned;
    if (fv) {
      fv.pinned = true;
      if (fv.ai === 'cruise') fv.setAi('none');
    }
    const damp: [number, number] = [b.linearDamping(), b.angularDamping()];
    b.setLinearDamping(Math.max(damp[0], C.loadDamp));
    b.setAngularDamping(Math.max(damp[1], C.loadDamp * 4));
    const lv = b.linvel(_gv);
    this.held.push({ handle: b.handle, joint, mass: k.mass, fleet: fv, wasPinned, damp, pvx: lv.x, pvy: lv.y, pvz: lv.z, cd: 0.4 });
    this.stats.grabs++;
    this.stats.clumpMax = Math.max(this.stats.clumpMax, this.held.length);
    // clang + sparks
    const big = Math.min(1, k.mass / 8000);
    clankSound(this.ctx, 0.7 + big * 0.6);
    thudSound(this.ctx, 0.4 + big * 0.6);
    this.ctx.fx.sparks(at, _n.copy(at).sub(_s).normalize().negate(), 1.2 + big);
    this.ctx.cameraRig.shake(0.12 + big * 0.25, 0.3);
    this.ctx.events.emit('magnet.grab', { position: at, mass: k.mass, count: this.held.length });
    return true;
  }

  /**
   * The magnet carries most of the hung weight itself (anti-gravity on the disc + the load while the cable is
   * tight): the heli only feels min(feelShare × load, feelMax × its mass) → slower climb, swing, no fall.
   */
  private lift(dt: number, disc: RAPIER.RigidBody, hb: RAPIER.RigidBody, h: Heli): void {
    const C = MAGNET;
    const k = this.taut;
    if (k <= 0) return;
    const world = this.ctx.physics.world;
    const total = C.mass + this.loadMass;
    const feel = Math.min(C.feelShare * total, C.feelMax * h.spec.mass);
    const share = THREE.MathUtils.clamp(1 - feel / Math.max(1, total), 0, 1) * k;
    _rv.x = 0;
    _rv.z = 0;
    _rv.y = C.mass * G_ * share * dt;
    disc.applyImpulse(_rv, true);
    for (const q of this.held) {
      const b = world.getRigidBody(q.handle);
      if (!b) continue;
      _rv.y = q.mass * G_ * share * dt;
      b.applyImpulse(_rv, true);
    }
    void hb;
  }

  /** Swinging loads as wrecking balls: a step's sudden velocity loss = a D01 impact. */
  private swingHits(dt: number): void {
    const world = this.ctx.physics.world;
    const C = MAGNET;
    for (let i = this.held.length - 1; i >= 0; i--) {
      const k = this.held[i];
      const b = world.getRigidBody(k.handle);
      if (!b || !world.getImpulseJoint(k.joint.handle)) {
        this.dropHeld(i, false);
        continue;
      }
      if (k.fleet && (!k.fleet.alive || k.fleet.dead)) {
        // blew up on the hook: it falls off
        this.dropHeld(i, true);
        continue;
      }
      const v = b.linvel(_gv);
      const dvx = v.x - k.pvx, dvy = v.y - k.pvy, dvz = v.z - k.pvz;
      const pre = Math.sqrt(k.pvx * k.pvx + k.pvy * k.pvy + k.pvz * k.pvz);
      k.pvx = v.x;
      k.pvy = v.y;
      k.pvz = v.z;
      k.cd -= dt;
      if (k.cd > 0) continue;
      const dv = Math.sqrt(dvx * dvx + dvy * dvy + dvz * dvz);
      if (dv > C.swingHit && pre > C.swingHit) {
        k.cd = 0.3;
        const t = b.translation(_gt);
        _p.set(t.x, t.y, t.z);
        this.stats.hits++;
        const imp = pre * Math.sqrt(k.mass / 1000);
        this.ctx.damage?.apply({ position: _p.clone(), radius: 2.5 + Math.min(3, k.mass / 5000), impulse: imp, kind: 'impact', source: 'magnet.swing' });
        this.ctx.fx.sparks(_p, _n.set(-dvx, -dvy, -dvz).normalize(), Math.min(3, dv / 8));
        this.ctx.fx.dust(_p, Math.min(2, dv / 10));
        thudSound(this.ctx, Math.min(1, dv / 20));
        this.ctx.cameraRig.shake(Math.min(0.5, dv / 40), 0.35);
        if (pre > 14) this.ctx.events.emit('bigMoment', { position: _p.clone(), score: Math.min(2, pre / 14), kind: 'magnetSwing', radius: 16 });
      }
    }
  }

  /** OFF: every joint goes, the objects keep their velocity and are watched until they land. */
  release(watch: boolean): void {
    for (let i = this.held.length - 1; i >= 0; i--) this.dropHeld(i, watch);
    this.held.length = 0;
  }

  private dropHeld(i: number, watch: boolean): void {
    const k = this.held[i];
    this.held.splice(i, 1);
    const world = this.ctx.physics.world;
    if (world.getImpulseJoint(k.joint.handle)) world.removeImpulseJoint(k.joint, true);
    if (k.fleet) k.fleet.pinned = k.wasPinned;
    const b = world.getRigidBody(k.handle);
    if (!b) return;
    b.setLinearDamping(k.damp[0]);
    b.setAngularDamping(k.damp[1]);
    b.wakeUp();
    if (watch) {
      this.stats.drops++;
      // height above the ground under the load (the heli's own AGL ray hits the hung load)
      const t = b.translation(_gt);
      const gy = this.ctx.world.groundHeightAt(t.x, t.z);
      this.drops.add(b, k.mass, k.fleet, Number.isFinite(gy) ? Math.max(0, t.y - gy) : 0);
    }
  }

  postStep(): void {
    if (this.disc) this.interp.capture(this.disc);
  }

  // ───────────────────────── frame ─────────────────────────

  update(dt: number, alpha: number, realDt: number): void {
    this.drops.update(realDt);
    const mesh = this.mesh;
    const disc = this.disc;
    const h = this.heli;
    this.hum.update(realDt, this.on, this.superT > 0, this.charge, this.strain, this.held.length);
    if (!mesh || !disc || !h) return;
    const C = MAGNET;
    this.interp.apply(this.pose, alpha);
    const P = this.pose.position;
    const Q = this.pose.quaternion;
    const root = h.visual.root;
    // hook (heli belly, from the interpolated visual root)
    _w.set(0, h.model.bottomY - 0.1, 0).applyQuaternion(root.quaternion).add(root.position);
    // disc parts
    const set = (i: number, x: number, y: number, z: number, r: number, hgt: number) => {
      _p.set(x, y, z).applyQuaternion(Q).add(P);
      _m.compose(_p, Q, _s.set(r, hgt, r));
      mesh.setMatrixAt(i, _m);
    };
    set(I_DISC, 0, 0, 0, C.radius, C.height);
    set(I_RIM, 0, 0.02, 0, C.radius + 0.04, 0.14);
    set(I_COIL, 0, C.height / 2 + 0.16, 0, C.radius * 0.5, 0.32);
    set(I_FACE, 0, -C.height / 2 - 0.02, 0, C.radius * 0.92, 0.04);
    set(I_SHACKLE, 0, C.height / 2 + C.slings, 0, 0.16, 0.22);
    // shackle (world)
    _c.set(0, C.height / 2 + C.slings, 0).applyQuaternion(Q).add(P);
    for (let s = 0; s < 4; s++) {
      const a = (s / 4) * Math.PI * 2 + Math.PI / 4;
      _v.set(Math.cos(a) * C.radius * 0.82, C.height / 2, Math.sin(a) * C.radius * 0.82).applyQuaternion(Q).add(P);
      this.segment(mesh, I_SLING + s, _v, _c, 0.035);
    }
    this.segment(mesh, I_CABLE, _c, _w, 0.045);
    _m.compose(_w, root.quaternion, _s.set(0.22, 0.3, 0.22));
    mesh.setMatrixAt(I_HOOK, _m);
    mesh.instanceMatrix.needsUpdate = true;
    // colours: the face glows when ON (blue-white pulse while super / charging)
    this.sparkT -= realDt;
    const sup = this.superT > 0;
    const pulse = 0.5 + 0.5 * Math.sin(this.clock * (sup ? 40 : 6));
    if (!this.on && this.charge <= 0) _col.set(0x2a2d33);
    else if (sup || this.charge > 0) _col.setRGB(0.5 + 0.5 * pulse, 0.85 + 0.15 * pulse, 1);
    else _col.setRGB(0.25 + 0.1 * pulse, 0.75, 0.95);
    mesh.setColorAt(I_FACE, _col);
    mesh.setColorAt(I_DISC, _col.set(0x34373f));
    mesh.setColorAt(I_RIM, _col.set(0xffc23d));
    mesh.setColorAt(I_COIL, _col.set(this.on ? 0xff7a6b : 0xb8574d));
    for (let s = 0; s < 4; s++) mesh.setColorAt(I_SLING + s, _col.set(0x3d4048));
    mesh.setColorAt(I_SHACKLE, _col.set(0xffc23d));
    mesh.setColorAt(I_CABLE, _col.set(0x1f2126));
    mesh.setColorAt(I_HOOK, _col.set(0xffc23d));
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    // blue crackle while overloading / super
    if ((sup || this.charge > 0.05) && this.sparkT <= 0) {
      this.sparkT = sup ? 0.05 : 0.12 - this.charge * 0.07;
      const a = Math.random() * Math.PI * 2;
      _p.set(Math.cos(a) * C.radius, (Math.random() - 0.5) * C.height, Math.sin(a) * C.radius).applyQuaternion(Q).add(P);
      _n.set(Math.cos(a), Math.random() - 0.3, Math.sin(a));
      this.ctx.fx.sparks(_p, _n, sup ? 1.4 : 0.5 + this.charge);
    }
    void dt;
  }

  private segment(mesh: THREE.InstancedMesh, i: number, a: THREE.Vector3, b: THREE.Vector3, r: number): void {
    _v.subVectors(b, a);
    const len = Math.max(1e-3, _v.length());
    _v.multiplyScalar(1 / len);
    _q.setFromUnitVectors(_up, _v);
    _p.addVectors(a, b).multiplyScalar(0.5);
    _m.compose(_p, _q, _s.set(r, len, r));
    mesh.setMatrixAt(i, _m);
  }

  // ───────────────────────── agent helpers ─────────────────────────

  /** Teleport the heli + disc + load by (dx, dy, dz), keeping the rig's shape; velocities zeroed. */
  shiftRig(dx: number, dy: number, dz: number): void {
    const h = this.heli;
    const world = this.ctx.physics.world;
    if (!h?.body) return;
    const t = h.body.translation(_gt);
    _p.set(t.x + dx, t.y + dy, t.z + dz);
    h.place(_p, h.heading, _v.set(0, 0, 0));
    const move = (b: RAPIER.RigidBody | null) => {
      if (!b) return;
      const q = b.translation(_gt);
      _rv.x = q.x + dx;
      _rv.y = q.y + dy;
      _rv.z = q.z + dz;
      b.setTranslation(_rv, true);
      b.setLinvel(ZERO, true);
      b.setAngvel(ZERO, true);
    };
    move(this.disc);
    if (this.disc) this.interp.reset(this.disc);
    for (const k of this.held) {
      move(world.getRigidBody(k.handle));
      k.pvx = k.pvy = k.pvz = 0;
    }
  }

  /** Put the disc right on top of a body (agent `magnet grab`): heli above it at the cable length. */
  hoverOver(x: number, topY: number, z: number): void {
    const h = this.heli;
    const disc = this.disc;
    if (!h?.body || !disc) return;
    const C = MAGNET;
    const discY = topY + C.height / 2 + 0.15;
    const heliY = discY + C.height / 2 + C.slings + this.cable - (h.model.bottomY - 0.1);
    _p.set(x, heliY, z);
    h.place(_p, h.heading, _v.set(0, 0, 0));
    _rv.x = x;
    _rv.y = discY;
    _rv.z = z;
    disc.setTranslation(_rv, true);
    disc.setLinvel(ZERO, true);
    disc.setAngvel(ZERO, true);
    _rq.x = 0; _rq.y = 0; _rq.z = 0; _rq.w = 1;
    disc.setRotation(_rq, true);
    this.interp.reset(disc);
  }

  get dropsLive(): number {
    return this.drops.count;
  }

  dispose(): void {
    this.detach(false);
    this.drops.dispose();
    this.hum.dispose();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
      this.mesh = null;
    }
  }
}
