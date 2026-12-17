import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { libMaterial } from '../../core/materials';
import { BodyInterpolator, G, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import type { WaterInfo } from '../../terrain/gen/water';
import '../../terrain/api';
import type { CharacterHandle } from '../characters/types';
import { Roar } from '../absurd/sound';
import { AIRBOAT } from './config';
import { airboatGeometry, blurGeometry, FAN, propGeometry, SEAT } from './model';

declare module '../../game/contracts' {
  interface PlayerModes {
    /** B10-b: driving a swamp airboat (generic block: moveY = fan throttle, moveX = rudder, boost = full noise). */
    airboat: true;
  }
}

/**
 * B10-b · The airboat: a flat-bottom hull pushed by a caged aircraft fan, steered by the rudders in its wash. One
 * dynamic Rapier body (900 kg box) floated by four corner springs over any water (the swamp's sea-level wetland,
 * rivers, lakes, the sea), sliding over mud and grass on a low-friction collider like the real thing (it crosses the
 * hummocks between bayous), fan thrust along the bow, quadratic drag, keel slip damping, a righting torque. It rams
 * cypresses down, bowls people over at the bow and blows them off the jetties with its prop wash; a hard hit wrecks
 * it (X blows its fuel: a D01 explosion that can light the swamp gas). Own chase camera; the driver sits up high.
 * Exit (F): you stand on its deck; the boat stays where you left it (F again to get back on).
 */

const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _look = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _rw = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _imp = { x: 0, y: 0, z: 0 };
const _pt = { x: 0, y: 0, z: 0 };
const WI = { level: NaN, depth: 0, kind: 'none', flowX: 0, flowZ: 0, bodyId: '', ground: 0 } as unknown as WaterInfo;
const CORNERS: [number, number][] = [
  [1.0, 2.2],
  [-1.0, 2.2],
  [1.0, -2.2],
  [-1.0, -2.2],
];

const wrap = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

export interface AirboatSpawn {
  /** ABSOLUTE x / z, yaw (0 = +Z). */
  ax: number;
  az: number;
  yaw: number;
  /** Where it came from (a village jetty), so it can go back. */
  from?: { village: string; k: number } | null;
}

export class Airboat implements Playable {
  readonly id = 'swamp.airboat';
  readonly mode = 'airboat' as const;
  body: RAPIER.RigidBody | null = null;
  private readonly interp = new BodyInterpolator();
  readonly group = new THREE.Group();
  private readonly hull: THREE.Mesh;
  private readonly prop: THREE.Mesh;
  private readonly blur: THREE.Mesh;
  private readonly blurMat: THREE.MeshBasicMaterial;
  private hullColor = -1;
  private driver: CharacterHandle | null = null;
  private roar: Roar;
  /** Somebody drives it (else it is parked, still floating). */
  active = false;
  wrecked = false;
  private wreckT = 0;
  /** The next enter() spawns here (ABSOLUTE) instead of the handoff point. */
  pending: AirboatSpawn | null = null;
  /** The next enter() keeps the existing (parked) body. */
  reuse = false;
  /** The jetty it was taken from. */
  from: { village: string; k: number } | null = null;
  readonly center = new THREE.Vector3();
  private readonly focusV = new THREE.Vector3();
  private readonly prevV = new THREE.Vector3();
  private hasPrev = false;
  private readonly fwd = new THREE.Vector3(0, 0, 1);
  speed = 0;
  topSpeed = 0;
  throttle = 0;
  wet = false;
  grounded = false;
  hits = 0;
  wrecks = 0;
  washed = 0;
  distance = 0;
  private propAngle = 0;
  private propRate = 0;
  private hitCd = 0;
  private tickT = 0;
  private fxT = 0;
  // camera
  private camYaw = 0;
  private camPitch = 0.22;
  private lookIdle = 9;
  private readonly pivot = new THREE.Vector3();
  private camSnap = true;
  /** Phone buttons. */
  boostHeld = false;

  constructor(private ctx: GameContext) {
    this.hull = new THREE.Mesh(airboatGeometry(0x2f6a8a), libMaterial('vc.flat', ctx));
    this.hull.castShadow = true;
    this.hull.receiveShadow = true;
    this.hullColor = 0x2f6a8a;
    this.prop = new THREE.Mesh(propGeometry(), libMaterial('vc.flat', ctx));
    this.prop.position.set(0, FAN.y, FAN.z);
    this.blurMat = new THREE.MeshBasicMaterial({ color: 0x2a2620, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide });
    this.blur = new THREE.Mesh(blurGeometry(), this.blurMat);
    this.blur.position.set(0, FAN.y, FAN.z - 0.02);
    this.blur.renderOrder = 4;
    this.group.add(this.hull, this.prop, this.blur);
    this.group.name = 'airboat';
    this.group.userData.owner = 'airboat';
    this.group.visible = false;
    this.roar = new Roar(ctx, 'rocket');
  }

  init(): void {
    this.ctx.engine.scene.add(this.group);
    warmMaterials(this.ctx, [{ material: this.hull.material as THREE.Material }, { material: this.blurMat }]);
  }

  /** Repaint the hull (the jetty boat's colour). */
  private paint(color: number): void {
    if (color === this.hullColor) return;
    this.hullColor = color;
    this.hull.geometry.dispose();
    this.hull.geometry = airboatGeometry(color);
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Water level at a LOCAL point (−1e9 = dry). */
  private waterAt(x: number, z: number): number {
    const w = this.ctx.terrain?.waterInfo?.(x, z, WI);
    if (!w || w.kind === 'none' || !(w.level === w.level)) return -1e9;
    return w.level;
  }

  /** Surface under a LOCAL point (water or ground). */
  surfaceAt(x: number, z: number): number {
    return Math.max(this.groundAt(x, z), this.waterAt(x, z));
  }

  get exists(): boolean {
    return !!this.body;
  }

  // ─────────────────────────────── Playable ───────────────────────────────
  enter(h: Handoff): void {
    const o = this.ctx.origin.offset;
    const P = this.pending;
    this.pending = null;
    if (this.reuse && this.body) {
      this.reuse = false;
    } else if (P) {
      this.spawn(P.ax - o.x, P.az - o.z, P.yaw, null);
      this.from = P.from ?? null;
      if (P.from) this.paint(P.from.k % 3 === 0 ? 0x2f6a8a : P.from.k % 3 === 1 ? 0x8a3a2a : 0x4f7a3a);
    } else {
      // Become from anywhere: drop it on the surface under the handoff (water or land: it runs on both)
      this.spawn(h.position.x, h.position.z, h.yaw, h.velocity);
      this.from = null;
    }
    this.reuse = false;
    // the car we came from stays where it is, unless it would sit inside the hull
    const v = this.ctx.vehicle;
    if (v.active && v.state.position.distanceTo(this.center) < 3.5) v.despawn();
    this.active = true;
    this.camYaw = this.headingOf();
    this.camSnap = true;
    if (!this.driver) {
      try {
        this.driver = this.ctx.characters?.create({ look: 'random', seed: 0xb0a7, shadow: true, rubberneck: false, clip: 'sitPilot' }) ?? null;
      } catch {
        this.driver = null;
      }
    }
    if (this.driver) this.driver.visible = true;
    this.ctx.events.emit('airboat.board', { position: this.center });
  }

  /** A fresh body at a LOCAL x / z (on the surface), facing yaw. */
  spawn(x: number, z: number, yaw: number, vel: THREE.Vector3 | null): void {
    this.removeBody();
    const A = AIRBOAT;
    const y = this.surfaceAt(x, z) + A.half[1] + 0.15;
    const world = this.ctx.physics.world;
    _q.setFromAxisAngle(UP, yaw);
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(x, y, z)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setCcdEnabled(true)
        .setCanSleep(false)
        .setLinearDamping(0.05)
        .setAngularDamping(0.9),
    );
    const c = world.createCollider(
      RAPIER.ColliderDesc.cuboid(A.half[0], A.half[1], A.half[2]).setMass(A.mass).setFriction(A.friction).setRestitution(0.1).setCollisionGroups(groups(G.PLAYER, G.ALL)),
      body,
    );
    this.ctx.physics.tag(c, { kind: 'player', material: 'metal' });
    if (vel && vel.lengthSq() > 0.01) body.setLinvel({ x: vel.x, y: Math.max(-5, vel.y), z: vel.z }, true);
    this.body = body;
    this.interp.reset(body);
    this.center.set(x, y, z);
    this.hasPrev = false;
    this.wrecked = false;
    this.wreckT = 0;
    this.group.visible = true;
  }

  exit(): Handoff {
    const out = this.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    // you stand up on its deck (the boat stays, parked: F again to get back on)
    out.position.set(this.center.x, this.center.y + AIRBOAT.half[1] + 0.2, this.center.z);
    out.velocity.set(0, 0, 0);
    out.agl = 0;
    out.grounded = true;
    this.active = false;
    this.roar.set(0, 0);
    this.driver?.dispose();
    this.driver = null;
    this.ctx.events.emit('airboat.exit', { position: this.center });
    return out;
  }

  place(h: Handoff): void {
    this.spawn(h.position.x, h.position.z, h.yaw, h.velocity);
    this.camYaw = h.yaw;
    this.camSnap = true;
  }

  handoff(out: Handoff): Handoff {
    out.position.copy(this.center);
    if (this.body && this.ctx.physics.world.getRigidBody(this.body.handle)) {
      const lv = this.body.linvel(_rv);
      out.velocity.set(lv.x, lv.y, lv.z);
    } else out.velocity.set(0, 0, 0);
    out.yaw = this.headingOf();
    out.pitch = 0;
    out.agl = Math.max(0, out.position.y - this.groundAt(out.position.x, out.position.z));
    out.grounded = this.wet || this.grounded;
    return out;
  }

  get focus(): THREE.Vector3 | null {
    return this.active ? this.focusV.copy(this.center) : null;
  }

  get crashed(): boolean {
    return this.wrecked;
  }

  private headingOf(): number {
    return Math.atan2(this.fwd.x, this.fwd.z);
  }

  /** X: the fuel tank goes up under the seat. */
  explode(): void {
    const b = this.body;
    if (this.wrecked || !b) return;
    const ctx = this.ctx;
    this.wrecked = true;
    this.wreckT = 0;
    this.wrecks++;
    const at = this.center.clone();
    ctx.damage?.apply({ position: at, radius: 11, impulse: 38, kind: 'explosion', source: 'airboat', legacyEvent: true });
    try {
      if (this.wet) ctx.fx.splash?.({ position: _p.set(at.x, this.waterAt(at.x, at.z), at.z), velocity: _v.set(0, 6, 0), size: 5 });
      ctx.fx.fuelFire?.({ position: _p.set(at.x, this.wet ? this.waterAt(at.x, at.z) : at.y - 0.3, at.z), size: 5, duration: 12, onWater: this.wet });
      ctx.fx.debrisBurst?.({ position: _p.set(at.x, at.y + 1.4, at.z - 0), velocity: _v.set(0, 10, 0), count: 14, size: 0.5, kind: 'metal' });
      ctx.cameraRig.shake(0.6, 0.8);
    } catch {
      /* fx */
    }
    // the hull is thrown up, spinning (the blast lifts the stern)
    const m = b.mass();
    _imp.x = (Math.random() - 0.5) * 3 * m;
    _imp.y = 9 * m;
    _imp.z = (Math.random() - 0.5) * 3 * m;
    b.applyImpulse(_imp, true);
    _imp.x = (Math.random() - 0.5) * 2.5 * m;
    _imp.y = (Math.random() - 0.5) * 1.5 * m;
    _imp.z = (Math.random() - 0.5) * 2.5 * m;
    b.applyTorqueImpulse(_imp, true);
    this.throwDriver(_v.set(0, 12, 0));
    this.roar.set(0, 0);
    this.ctx.events.emit('airboat.wreck', { position: at });
  }

  private throwDriver(vel: THREE.Vector3): void {
    const r = this.driver;
    const ctx = this.ctx;
    if (!r) return;
    if (ctx.ragdolls) {
      _m.copy(r.matrix);
      const lv = this.body ? this.body.linvel(_rv) : { x: 0, y: 0, z: 0 };
      ctx.ragdolls.launch({
        look: r.appearance, seed: 0xb0a7, from: { matrix: _m, clip: 'sitPilot', t: 0 }, velocity: { x: lv.x + vel.x, y: lv.y + vel.y, z: lv.z + vel.z },
        spin: { x: 3, y: 1, z: -2 }, owner: { kind: 'none', lieTime: 3 }, source: 'blast', conscious: true,
      });
    }
    r.visible = false;
  }

  /** R: back on the water — the jetty it came from if that village is near, else right here, upright. */
  reset(): void {
    const o = this.ctx.origin.offset;
    const yaw = this.headingOf();
    let x = this.center.x;
    let z = this.center.z;
    const s = this.jettySpot?.(this.from);
    if (s) {
      x = s.ax - o.x;
      z = s.az - o.z;
    }
    this.spawn(x, z, s ? s.yaw : yaw, null);
    if (this.driver) this.driver.visible = true;
    else if (this.active) {
      try {
        this.driver = this.ctx.characters?.create({ look: 'random', seed: 0xb0a7, shadow: true, rubberneck: false, clip: 'sitPilot' }) ?? null;
      } catch {
        this.driver = null;
      }
    }
    this.camSnap = true;
  }

  /** Set by the feature: the ABSOLUTE pose beside a village jetty (reset target). */
  jettySpot: ((from: { village: string; k: number } | null) => { ax: number; az: number; yaw: number } | null) | null = null;

  interact(): boolean {
    // F: step off onto the deck (on foot); the boat stays
    void this.ctx.control.become('foot');
    return true;
  }

  // ─────────────────────────────── simulation ───────────────────────────────
  fixedUpdate(dt: number): void {
    const b = this.body;
    if (!b) return;
    const ctx = this.ctx;
    if (!ctx.physics.world.getRigidBody(b.handle)) {
      this.body = null;
      this.group.visible = false;
      return;
    }
    const A = AIRBOAT;
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    const lv = b.linvel(_rv);
    const w = b.angvel(_rw);
    this.center.set(t.x, t.y, t.z);
    const level = this.waterAt(t.x, t.z);
    const g = this.groundAt(t.x, t.z);
    // ── buoyancy: four corner springs over the water
    let wetN = 0;
    for (const [cx, cz] of CORNERS) {
      _p.set(cx, -A.half[1], cz).applyQuaternion(_q);
      const rx = _p.x;
      const rz = _p.z;
      _p.x += t.x;
      _p.y += t.y;
      _p.z += t.z;
      const sub = level - _p.y;
      if (sub <= 0) continue;
      wetN++;
      const vpy = lv.y + (w.z * rx - w.x * rz);
      const F = Math.min(sub, A.maxSub) * A.spring - A.damping * vpy;
      if (F <= 0) continue;
      _imp.x = 0;
      _imp.y = F * dt;
      _imp.z = 0;
      _pt.x = _p.x;
      _pt.y = _p.y;
      _pt.z = _p.z;
      b.applyImpulseAtPoint(_imp, _pt, true);
    }
    this.wet = wetN > 0;
    this.grounded = !this.wet && t.y - A.half[1] - g < 0.45;
    const contact = this.wet || this.grounded;
    // ── frame
    this.fwd.set(0, 0, 1).applyQuaternion(_q);
    let fx = this.fwd.x;
    let fz = this.fwd.z;
    const fl = Math.sqrt(fx * fx + fz * fz) || 1;
    fx /= fl;
    fz /= fl;
    const sx = fz;
    const sz = -fx;
    const vf = lv.x * fx + lv.z * fz;
    const vs = lv.x * sx + lv.z * sz;
    const hs = Math.sqrt(lv.x * lv.x + lv.z * lv.z);
    this.speed = hs;
    if (hs > this.topSpeed) this.topSpeed = hs;
    this.distance += hs * dt;
    const m = A.mass;
    // ── input (only with a driver)
    const inp = ctx.input.state;
    const drive = this.active && !this.wrecked;
    const boost = drive && (inp.boost || this.boostHeld);
    const thr = drive ? Math.max(-A.reverse, Math.min(1, inp.moveY || 0)) : 0;
    const steer = drive ? Math.max(-1, Math.min(1, inp.moveX || 0)) : 0;
    this.throttle += (thr * (boost ? 1 : 0.8) - this.throttle) * Math.min(1, dt * 4);
    // fan thrust along the (flattened) bow: it pushes in the air too
    const T = thr * A.thrust * (boost && thr > 0 ? A.boost : 1);
    _imp.x = fx * T * dt;
    _imp.y = 0;
    _imp.z = fz * T * dt;
    // ── drag: quadratic (air + hull), keel slip, land friction
    _imp.x -= A.dragQ * hs * lv.x * dt;
    _imp.z -= A.dragQ * hs * lv.z * dt;
    if (this.wet) {
      _imp.x -= vs * A.sideWater * m * dt * sx;
      _imp.z -= vs * A.sideWater * m * dt * sz;
    } else if (this.grounded) {
      _imp.x -= (vs * A.sideLand * sx + vf * A.landDrag * fx) * m * dt;
      _imp.z -= (vs * A.sideLand * sz + vf * A.landDrag * fz) * m * dt;
    }
    b.applyImpulse(_imp, true);
    // ── rudders in the prop wash (work at a standstill with the fan running), speed adds bite
    if (steer !== 0 && (contact || hs > 3)) {
      const tq = -steer * (A.rudder * (0.25 + Math.abs(thr) * (boost ? 1.35 : 1)) + A.rudderSpeed * Math.abs(vf)) * (contact ? 1 : 0.35);
      if (Math.abs(w.y) < A.maxYaw * (boost ? 1.2 : 1) || Math.sign(tq) !== Math.sign(w.y)) {
        _imp.x = 0;
        _imp.y = tq * dt;
        _imp.z = 0;
        b.applyTorqueImpulse(_imp, true);
      }
    }
    // ── righting (a flat hull wants to sit flat), only touching something
    if (contact) {
      _d.set(0, 1, 0).applyQuaternion(_q);
      const k = A.righting * dt;
      _imp.x = -_d.z * k;
      _imp.y = 0;
      _imp.z = _d.x * k;
      b.applyTorqueImpulse(_imp, true);
    }
    if (this.wrecked) this.wreckT += dt;
    // ── people: the bow bowls them over, the prop wash blows them away (every 0.1 s)
    if ((this.tickT -= dt) <= 0) {
      this.tickT = 0.1;
      if (hs > 4) {
        const bx = t.x + fx * 2.8;
        const bz = t.z + fz * 2.8;
        ctx.npcs.ragdollHit?.(bx, t.y, bz, 2.2, lv.x * 1.1, 3 + hs * 0.2, lv.z * 1.1);
        ctx.ragdolls?.throwAt(_p.set(bx, t.y, bz), 2.2, lv.x * 1.1, 3 + hs * 0.2, lv.z * 1.1);
      }
      if (thr > 0.4) {
        const W = A.wash;
        const wx = t.x - fx * (2.4 + W * 0.5);
        const wz = t.z - fz * (2.4 + W * 0.5);
        const pw = 14 * thr * (boost ? 1.4 : 1);
        const n1 = ctx.npcs.ragdollHit?.(wx, t.y + 0.5, wz, W * 0.5, -fx * pw, 4, -fz * pw) ?? 0;
        const n2 = ctx.ragdolls?.throwAt(_p.set(wx, t.y + 0.5, wz), W * 0.5, -fx * pw, 4, -fz * pw) ?? 0;
        this.washed += n1 + n2;
      }
    }
    // ── hits: a sudden loss of horizontal speed → D01 impact at the bow (hard enough: she is wrecked)
    if (this.hitCd > 0) this.hitCd -= dt;
    if (this.hasPrev && this.hitCd <= 0) {
      const dvx = this.prevV.x - lv.x;
      const dvz = this.prevV.z - lv.z;
      const dv = Math.sqrt(dvx * dvx + dvz * dvz);
      const pre = Math.sqrt(this.prevV.x * this.prevV.x + this.prevV.z * this.prevV.z);
      if (dv > A.hitDv && pre > 8) {
        this.hitCd = 0.2;
        this.hits++;
        const at = new THREE.Vector3(t.x + (dvx / dv) * 2.6, t.y + 0.3, t.z + (dvz / dv) * 2.6);
        ctx.damage?.apply({ position: at, radius: 3.5, impulse: Math.min(80, dv * 3), kind: 'impact', source: 'airboat', velocity: this.prevV.clone(), falloff: 'smooth' });
        ctx.fx.dust(at, Math.min(2.2, dv / 8), 0x6a5a40);
        try {
          ctx.cameraRig.shake(Math.min(0.8, dv / 30), 0.3);
        } catch {
          /* camera */
        }
        if (dv > A.wreckDv && this.active) this.explode();
      }
    }
    this.prevV.set(lv.x, lv.y, lv.z);
    this.hasPrev = true;
    // fell off the world / sank somewhere deep and dark: back on the surface
    if (t.y < g - 25) this.reset();
  }

  postStep(): void {
    if (this.body) this.interp.capture(this.body);
  }

  /** Per frame: the model, the prop, spray, the driver, sound, the camera (postCamera slot). */
  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    if (!this.body) return;
    this.interp.apply(this.group, alpha);
    this.center.copy(this.group.position);
    // the prop: spools with the throttle, a blur disc at speed
    const target = this.wrecked ? 0 : 6 + Math.abs(this.throttle) * 60;
    this.propRate += ((this.active ? target : 0) - this.propRate) * Math.min(1, dt * 2.5);
    this.propAngle = (this.propAngle + this.propRate * dt) % (Math.PI * 2);
    this.prop.rotation.z = this.propAngle;
    const blurA = Math.min(0.55, Math.max(0, (this.propRate - 18) / 60));
    this.blurMat.opacity = blurA;
    this.blur.visible = blurA > 0.01;
    // spray: a sheet off the hull on water, a rooster tail of mist in the wash, brown spray over the mud
    if ((this.fxT -= dt) <= 0) {
      this.fxT = 0.07;
      const fx = this.fwd.x;
      const fz = this.fwd.z;
      const c = this.center;
      if (this.wet && this.speed > 3) {
        const lvl = this.waterAt(c.x, c.z);
        _p.set(c.x - fx * 2.4, lvl, c.z - fz * 2.4);
        _v.set(-fx * this.speed * 0.3, 1.5, -fz * this.speed * 0.3);
        ctx.fx.spraySheet?.(_p, _v, Math.min(1, this.speed / 22));
      }
      if (this.wet && Math.abs(this.throttle) > 0.45 && Math.random() < 0.5) {
        const lvl = this.waterAt(c.x, c.z);
        _p.set(c.x - fx * 5.5, lvl + 0.4, c.z - fz * 5.5);
        _v.set(-fx * 10, 2.5, -fz * 10);
        ctx.fx.mist?.(_p, _v, 1.2 + Math.abs(this.throttle));
      }
      if (this.grounded && this.speed > 3 && Math.random() < 0.6) {
        _p.set(c.x - fx * 2.6, c.y - 0.2, c.z - fz * 2.6);
        ctx.fx.dust(_p, Math.min(1.4, this.speed / 14), 0x4a3c2a);
      }
    }
    // the driver up on the high seat, riding the hull
    const r = this.driver;
    if (r && r.visible && !this.wrecked) {
      _m.compose(this.group.position, this.group.quaternion, _s);
      _m2.makeTranslation(0, SEAT.y - 0.5, SEAT.z);
      _m.multiply(_m2);
      r.setMatrix(_m);
    }
    if (this.wrecked && r && r.visible) this.throwDriver(_v.set(0, 6, 0));
    // the roar: the fan's blade rate, louder with the throttle
    if (this.active) this.roar.set(this.wrecked ? 0 : 0.25 + 0.6 * Math.abs(this.throttle), Math.min(1, this.propRate / 66));
    if (this.active) this.camera(ctx.engine.realDt);
  }

  private camera(realDt: number): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    const st = ctx.input.state;
    const lx = st.lookX || 0;
    const ly = st.lookY || 0;
    const heading = this.headingOf();
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      this.camYaw = wrap(this.camYaw - lx * 0.0045);
      this.camPitch = THREE.MathUtils.clamp(this.camPitch + ly * 0.0045, -0.05, 1.2);
      this.lookIdle = 0;
    } else this.lookIdle += dt;
    // swing back behind the boat after 1.2 s without look input
    if (this.lookIdle > 1.2) this.camYaw += wrap(heading - this.camYaw) * (1 - Math.exp(-dt * 2.4));
    _look.copy(this.center).addScaledVector(UP, 1.6);
    if (this.camSnap) {
      this.pivot.copy(_look);
      this.camYaw = heading;
    } else this.pivot.lerp(_look, 1 - Math.exp(-dt * 9));
    const sp = this.speed;
    const dist = 9.5 + Math.min(7, sp * 0.15);
    const cp = Math.cos(this.camPitch);
    _d.set(Math.sin(this.camYaw) * cp, -Math.sin(this.camPitch), Math.cos(this.camYaw) * cp);
    cam.position.copy(this.pivot).addScaledVector(_d, -dist);
    const g = this.surfaceAt(cam.position.x, cam.position.z);
    if (cam.position.y < g + 1.0) cam.position.y = g + 1.0;
    _m.lookAt(cam.position, this.pivot, UP);
    cam.quaternion.setFromRotationMatrix(_m);
    const fov = 62 + Math.min(14, sp * 0.35);
    if (Math.abs(cam.fov - fov) > 0.05 || cam.far < CONFIG.camera.far) {
      cam.fov += (fov - cam.fov) * Math.min(1, dt * 3);
      cam.far = Math.max(cam.far, CONFIG.camera.far);
      cam.updateProjectionMatrix();
    }
    this.camSnap = false;
  }

  originShift(dx: number, dz: number): void {
    this.center.x -= dx;
    this.center.z -= dz;
    this.pivot.x -= dx;
    this.pivot.z -= dz;
  }

  /** Remove the boat altogether (a new one is coming, or it was left far behind). */
  removeBody(): void {
    const b = this.body;
    if (b && this.ctx.physics.world.getRigidBody(b.handle)) this.ctx.physics.removeBody(b);
    this.body = null;
    this.group.visible = false;
  }

  stats(): Record<string, unknown> {
    return {
      exists: !!this.body, driving: this.active, wrecked: this.wrecked, kmh: Math.round(this.speed * 3.6), topKmh: Math.round(this.topSpeed * 3.6),
      on: this.wet ? 'water' : this.grounded ? 'land' : 'air', hits: this.hits, wrecks: this.wrecks, washed: this.washed, km: Math.round(this.distance / 100) / 10,
    };
  }

  dispose(): void {
    this.removeBody();
    this.roar.stop();
    this.driver?.dispose();
    this.driver = null;
    this.group.removeFromParent();
    this.hull.geometry.dispose();
    this.prop.geometry.dispose();
    this.blur.geometry.dispose();
    this.blurMat.dispose();
  }
}
