import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../config';
import { BodyInterpolator, G, RAPIER, groups } from '../core/Physics';
import type { GameContext } from '../game/contracts';
import type { PlaneTypeId, PlaneVisual, TrackedPlane } from '../plane/types';
import type { Flight } from './SkyFlights';
import type { SkyCtrl } from './skyTraffic';
import { naturalHeightAbs, skyGround } from './ground';
import { len3, len2 } from '../core/math';

export interface SkyPlane {
  id: number;
  type: PlaneTypeId;
  name: string;
  visual: PlaneVisual;
  tracked: TrackedPlane;
  interp: BodyInterpolator;
  yaw: number; // heading (forward = sin yaw, 0, cos yaw)
  speed: number;
  alt: number; // target altitude (absolute y)
  bank: number;
  turn: number; // rad/s
  turnT: number;
  climbCheck: number;
  hit: boolean;
  hitT: number;
  down: boolean; // reached the ground
  pos: THREE.Vector3; // world (LOCAL coords)
  vel: THREE.Vector3;
  prev: THREE.Vector3;
  collHandles: Set<number>;
  ramNear?: boolean;
  cruise: number;
  // ── P04 busy skies ──
  /** The flight it flies (route + altitude profile, src/missiles/SkyFlights), null = free (adopted / route done). */
  flight: Flight | null;
  /** Next route waypoint index while it follows its flight. */
  wp: number;
  /** skyTraffic.control: someone else flies it (H05 puppet, C08 dive, P08 dogfight…), checked first every step. */
  ctrl: SkyCtrl | null;
  /** Nobody at the controls: straight on, sinking 2 m/s until it hits something (G03 leave-behind, C08). */
  pilotless: boolean;
  /** Damage limp 0..1 (engine fire, charred skin): slower, sinking, trailing smoke until a structural break. */
  limp: number;
  /** Per-part damage energy (skyTraffic.damage), lazily created. */
  dmg: Map<string, number> | null;
  /** Terrain floor ahead (absolute y): the altitude target never goes below it. */
  floorY: number;
  /** Kept real until this sky-clock time (pin); routeless planes too. */
  pinnedUntil: number;
  /** P04 airports: the kinematic driver of a take-off roll / approach / landing (SkyFlights), after `ctrl`. */
  kin: SkyCtrl | null;
  /** Gear / flaps / landing lights shown (0 up, 1 down): the visual is only touched when it changes. */
  gearShown: number;
  /** Taken out of the sky: stale references check this. */
  gone: boolean;
  /** Beyond the camera's clip range: the real visual is hidden and SkyImpostors draws it (radially squashed). */
  farImp: boolean;
}

export const SKY_LABEL: Record<PlaneTypeId, string> = { prop: 'Prop plane', bizjet: 'Private jet', airliner: 'Airliner', jumbo: 'Jumbo 747', viper: 'Viper fighter', hammerhead: 'Hammerhead striker', wraith: 'Wraith stealth jet', bomber: 'Stormcrow bomber', cargo: 'Packhorse cargo plane', seaplane: 'Gullwing seaplane', flyingboat: 'Leviathan flying boat', glider: 'Thermal glider', gyre: 'Gyre gunship' };
/** Cruise altitude band (absolute y) and cruise speed (m/s) per type (P04: jets 250 m/s at 6–9 km). */
export const SKY_ALT: Record<PlaneTypeId, [number, number]> = { prop: [380, 750], bizjet: [1100, 1900], airliner: [1300, 2400], jumbo: [1500, 2600], viper: [6000, 9000], hammerhead: [6000, 8000], wraith: [7000, 9000], bomber: [900, 3000], cargo: [900, 2600], seaplane: [250, 700], flyingboat: [600, 1800], glider: [300, 1400], gyre: [1500, 3500] };
export const SKY_SPEED: Record<PlaneTypeId, number> = { prop: 58, bizjet: 165, airliner: 150, jumbo: 160, viper: 250, hammerhead: 240, wraith: 260, bomber: 200, cargo: 150, seaplane: 58, flyingboat: 140, glider: 31, gyre: 133 };

const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _w = new THREE.Vector3();
/** Reused Rapier getter targets (no target = a new object per call). _ft is fixedUpdate's own (its `t` stays in use
 *  across the calls it makes: nothing else may write it); _rr is read at once. */
const _ft: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _rr: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };
const ZERO_V: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const IDENT_Q: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };
/** X08-c size ray: a resized sky plane weighs 50 kg–400 t (its size is free within SKY_SCALE_MIN..MAX, the mass clamps). */
export const RESCALE_MIN_KG = 50;
export const RESCALE_MAX_KG = 400_000;
/** ASK-T2 (T2-N10): the size range of a sky plane (× its model). */
export const SKY_SCALE_MIN = 0.05;
export const SKY_SCALE_MAX = 24;

/** A sky plane's size (× its model; 1 = stock). Breakup, fx and hit radii multiply its `dims` by this. */
export function skyScale(p: SkyPlane): number {
  const s = p.visual.root.scale.x;
  return s > 0 ? s : 1;
}

/**
 * P06 · one kinematic flight step for route controllers (`skyTraffic.control`): turn at `turn` rad/s (+ = left, toward
 * +X), hold `alt` (absolute y) climbing / sinking at most `climbMax` m/s, fly `speed` m/s. Banks into the turn like
 * AirTraffic's own steering (`bankExtra` rad added on top: a bank-away), noses up / down with the climb. Writes the
 * body's rotation + velocity and the SkyPlane's yaw / speed / bank / vel. No allocation.
 */
export function kinematicStep(p: SkyPlane, b: RAPIER_T.RigidBody, turn: number, alt: number, speed: number, dt: number, climbMax = 8, bankExtra = 0): void {
  const t = b.translation(_kt);
  p.yaw += turn * dt;
  p.turn = turn;
  const vy = THREE.MathUtils.clamp((alt - t.y) * 0.4, -climbMax, climbMax);
  const bankT = -Math.atan((turn * speed) / 9.81) + bankExtra;
  p.bank += (bankT - p.bank) * Math.min(1, dt * 1.2);
  const pitch = Math.asin(THREE.MathUtils.clamp(vy / Math.max(30, speed), -0.3, 0.3));
  _ke.set(-pitch, p.yaw, p.bank);
  _kq.setFromEuler(_ke);
  b.setRotation(_kq, true);
  b.setAngvel(ZERO_V, true);
  p.speed = speed;
  p.vel.set(Math.sin(p.yaw) * speed, vy, Math.cos(p.yaw) * speed);
  b.setLinvel(p.vel, true);
}
const _kt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _kq = new THREE.Quaternion();
const _ke = new THREE.Euler(0, 0, 0, 'YXZ');

/** Options of AirTraffic.spawnAt. */
export interface SpawnOpts {
  name?: string;
  flight?: Flight | null;
  /** Next waypoint of the flight. */
  wp?: number;
  /** Reuse this visual (adopt: keeps its damage). */
  visual?: PlaneVisual;
  /** Full orientation (adopt), else level at `yaw`. */
  quat?: THREE.Quaternion;
  /** Full velocity (adopt), else `speed` along `yaw`. */
  vel?: THREE.Vector3;
  brokenJoints?: Iterable<string>;
  pilotless?: boolean;
  /** Vertical speed at the start (m/s). */
  vy?: number;
}

/**
 * The REAL tier of the sky (P04): the nearest flights of SkyFlights as real planes — the same visual, colliders and
 * breakup registration as yours. A missile, a nuke, a bolt or a mid-air collision breaks one apart and it falls and
 * crashes like any other plane. SkyFlights promotes (spawnAt) and demotes (despawn) them; AirTraffic flies them
 * along their route (or lets skyTraffic.control fly them), keeps wrecks for a while and cleans up routeless planes.
 */
export class AirTraffic {
  readonly planes: SkyPlane[] = [];
  private pool = new Map<PlaneTypeId, PlaneVisual[]>();
  /** The plane being rammed by you: it holds its course and drifts to your height (crash toy: it should connect). */
  ramId: number | null = null;
  /** Hard pins (P02 intercept target): never demoted / recycled while in here. */
  readonly pinned = new Set<number>();
  /** X07: held in a gravity-gun beam (intact or wreck): never recycled, no wreck timeout, no analytic ground hit. */
  readonly held = new Set<number>();
  ramAlt = 0;
  readonly ramFrom = new THREE.Vector3();
  readonly ramVel = new THREE.Vector3();
  /** The sky clock (SkyFlights writes it every frame): pins compare against it. */
  now = 0;
  private groundT = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    this.ctx.events.on('originShift', ({ delta }) => {
      for (const p of this.planes) {
        p.pos.sub(delta);
        p.prev.sub(delta);
      }
    });
  }

  /** Z02: exact near the camera, the natural terrain beyond (falling planes checked it every step at 6 km: hitches). */
  private ground(x: number, z: number): number {
    return Math.max(0, skyGround(this.ctx, x, z));
  }

  /** Highest ground along a line ahead (for a safe cruise height over the mountains): natural terrain, pure + cheap. */
  private groundAhead(x: number, z: number, yaw: number, dist: number): number {
    const o = this.ctx.origin.offset;
    let m = 0;
    for (let d = 0; d <= dist; d += dist / 6) m = Math.max(m, naturalHeightAbs(x + o.x + Math.sin(yaw) * d, z + o.z + Math.cos(yaw) * d));
    return m;
  }

  /** Pinned, controlled or being rammed: never demoted, never recycled. */
  isPinned(p: SkyPlane): boolean {
    return this.pinned.has(p.id) || this.held.has(p.id) || p.pinnedUntil > this.now || !!p.ctrl || p.id === this.ramId;
  }

  /**
   * A real sky plane at a LOCAL position (`alt` = its target altitude, absolute y), heading `yaw`, `speed` m/s, with a
   * stable id (SkyFlights owns the ids). opts: its flight / next waypoint, a visual to reuse (adopt), full pose.
   */
  spawnAt(type: PlaneTypeId, pos: THREE.Vector3, yaw: number, speed: number, alt: number, id: number, opts: SpawnOpts = {}): SkyPlane {
    const { ctx } = this;
    let visual = opts.visual ?? null;
    if (!visual) {
      visual = this.pool.get(type)?.pop() ?? null;
      if (visual) visual.repair();
      else visual = ctx.planeModels.create(type);
    }
    // X08-c: a pooled visual forgets its size-ray scale (an adopted one keeps it)
    if (!opts.visual && visual.root.scale.x !== 1) visual.root.scale.setScalar(1);
    if (!visual.root.parent) ctx.engine.scene.add(visual.root);
    visual.root.visible = true;
    const dark = type === 'wraith';
    visual.setLights({ nav: !dark, strobe: !dark, beacon: !dark, landing: false });
    if (opts.quat) _q.copy(opts.quat);
    else {
      _e.set(0, yaw, 0);
      _q.setFromEuler(_e);
    }
    const vel = opts.vel ? opts.vel.clone() : new THREE.Vector3(Math.sin(yaw) * speed, opts.vy ?? 0, Math.cos(yaw) * speed);
    const body = ctx.physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(pos.x, pos.y, pos.z)
        .setRotation(_q)
        .setLinvel(vel.x, vel.y, vel.z)
        .setCanSleep(false)
        .setGravityScale(0)
        .setLinearDamping(0)
        .setAngularDamping(0.3)
        .setAdditionalMassProperties(visual.mass, { x: 0, y: 0, z: 0 }, { x: visual.inertia.x, y: visual.inertia.y, z: visual.inertia.z }, { x: 0, y: 0, z: 0, w: 1 }),
    );
    const coll = new Set<number>();
    for (const part of visual.parts) {
      if (part.kind === 'gear') continue;
      if (part.object.parent !== visual.root) continue; // adopted with damage: torn parts are wreck pieces already
      const h = part.halfExtents;
      if (!(h.x > 0.01 && h.y > 0.01 && h.z > 0.01)) continue;
      const desc = RAPIER.ColliderDesc.cuboid(h.x, h.y, h.z)
        .setTranslation(part.boxCenter.x, part.boxCenter.y, part.boxCenter.z)
        .setDensity(0)
        .setFriction(0.5)
        .setRestitution(0.05)
        .setCollisionGroups(groups(G.PLANE, G.WORLD | G.PLANE | G.DEBRIS))
        .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
        .setContactForceEventThreshold(visual.mass * CONFIG.planes.contactForceFactor);
      const col = ctx.physics.world.createCollider(desc, body);
      ctx.physics.tag(col, { kind: 'plane', material: 'metal', data: { part: part.name, sky: id } });
      coll.add(col.handle);
    }
    visual.root.position.copy(pos);
    visual.root.quaternion.copy(_q);
    const p: SkyPlane = {
      id, type, name: opts.name ?? `${SKY_LABEL[type]} · ${visual.livery}`, visual, tracked: null as unknown as TrackedPlane, interp: new BodyInterpolator(),
      yaw, speed, cruise: speed, alt, bank: 0, turn: 0, turnT: 6 + Math.random() * 12, climbCheck: Math.random() * 2, hit: false, hitT: 0, down: false,
      pos: pos.clone(), vel, prev: pos.clone(), collHandles: coll,
      flight: opts.flight ?? null, wp: opts.wp ?? 0, ctrl: null, pilotless: !!opts.pilotless, limp: 0, dmg: null, floorY: 0, pinnedUntil: 0, gone: false,
      kin: null, gearShown: -1, farImp: false,
    };
    // in the air the gear is up (the visual's rest pose is gear down)
    this.setGear(p, 0);
    const t: TrackedPlane & { persistent?: boolean; sky?: number } = {
      type, visual, body, brokenJoints: new Set<string>(opts.brokenJoints ?? []), persistent: true, sky: id,
      isGearDown: () => false,
      onGearCollapse: () => {},
      onPartsLost: () => {
        // an engine torn off, a wing tip gone: it limps on (until a structural break splits it)
        p.limp = Math.max(p.limp, 0.6);
      },
      onSplit: () => this.markHit(p),
      onCrash: () => {
        this.markHit(p);
        p.down = true;
      },
      // P03 per-part damage: an engine fire / a lost engine limps on (−3 m/s, slower, trailing smoke); a structural
      // break (wing, tail, fuselage) ends the flight — a death roll toward the broken side
      onPartDamage: (_part, what, side) => {
        if (what === 'fire' || what === 'torn') {
          p.limp = Math.max(p.limp, 1);
          return;
        }
        const was = p.hit;
        this.markHit(p);
        if (!was && what === 'break') this.deathRoll(p, side);
      },
    };
    p.tracked = t;
    p.interp.reset(body);
    try {
      ctx.breakup.track(t);
    } catch {
      /* breakup not ready */
    }
    this.planes.push(p);
    return p;
  }

  /** Gear + flaps (+ landing lights) down (1) or up (0): only when it changes. */
  setGear(p: SkyPlane, down: number): void {
    if (p.gearShown === down) return;
    p.gearShown = down;
    try {
      p.visual.setControls({ aileron: 0, elevator: 0, rudder: 0, flaps: down, gear: down });
      if (!p.hit && p.type !== 'wraith') p.visual.setLights({ nav: true, strobe: true, beacon: true, landing: down > 0.5 });
    } catch {
      /* disposed */
    }
  }

  /** The plane was hit (missile, nuke, collision): it stops flying and falls with its momentum. */
  markHit(p: SkyPlane): void {
    if (p.hit) return;
    p.hit = true;
    p.hitT = 0;
    p.ctrl = null;
    const b = this.body(p);
    if (b) {
      b.setGravityScale(CONFIG.planes.gravity / Math.abs(CONFIG.physics.gravity || -9.81), true);
      b.setAngularDamping(0.05);
      // a damaged plane rolls off and noses down
      b.setAngvel({ x: (Math.random() - 0.5) * 0.4, y: (Math.random() - 0.5) * 0.3, z: (Math.random() - 0.5) * 0.9 }, true);
      b.enableCcd(true);
    }
    p.visual.setLights({ nav: false, strobe: false, beacon: false, landing: false });
  }

  /** P03: a wing / tail just broke: it rolls toward the broken side (side +1 = left wing, the +X side) and noses down. */
  private deathRoll(p: SkyPlane, side: number): void {
    const b = this.body(p);
    if (!b) return;
    const r = b.rotation(_rr);
    _q.set(r.x, r.y, r.z, r.w);
    const s = side || (Math.random() < 0.5 ? 1 : -1);
    // body frame: +Z nose, +X left wing: a negative spin about +Z drops the left wing, a positive one about +X the nose
    _w.set(0.1 + Math.random() * 0.1, (Math.random() - 0.5) * 0.12, -s * (0.5 + Math.random() * 0.4)).applyQuaternion(_q);
    b.setAngvel(_w, true);
  }

  /**
   * X08-c · size ray (+ ASK-T2 T2-N10: 0.05..24): resize an INTACT sky plane to `scale` × its model (uniform). Part
   * colliders are rebuilt at the new size (half extents / offsets × s, never thinner than 4 cm), the mass is × s³ but
   * clamped to 50 kg–400 t (inertia follows the clamped mass × s²), the contact threshold follows the mass (a shrunk
   * plane still breaks when you ram it), CCD on below ×0.5, the visual root is scaled, and the plane is re-registered
   * with the breakup system (it reads the root scale: pieces, part boxes, joints, fires and HP follow). Pinned for
   * 3 min (SkyFlights re-applies the size when a flight is promoted again). Returns the scale applied, or a reason.
   */
  rescale(p: SkyPlane, scale: number): number | string {
    const { ctx } = this;
    const b = this.body(p);
    if (p.gone || !b) return 'it is gone';
    if (p.hit || p.tracked.brokenJoints.size > 0) return 'it is already coming apart';
    if (!Number.isFinite(scale)) return 'not a size';
    const v = p.visual;
    const m0 = Math.max(1, v.mass);
    const s = THREE.MathUtils.clamp(scale, SKY_SCALE_MIN, SKY_SCALE_MAX);
    if (Math.abs(s - skyScale(p)) < 1e-4) return s;
    const mass = THREE.MathUtils.clamp(m0 * s * s * s, RESCALE_MIN_KG, RESCALE_MAX_KG);
    const iK = (mass / m0) * s * s;
    // colliders: drop the old, build the new (same tags, same part order)
    for (const h of p.collHandles) {
      const c = ctx.physics.world.getCollider(h);
      if (c) ctx.physics.removeCollider(c);
    }
    p.collHandles.clear();
    for (const part of v.parts) {
      if (part.kind === 'gear') continue;
      if (part.object.parent !== v.root) continue;
      const h = part.halfExtents;
      if (!(h.x > 0.01 && h.y > 0.01 && h.z > 0.01)) continue;
      const c = part.boxCenter;
      const desc = RAPIER.ColliderDesc.cuboid(Math.max(0.04, h.x * s), Math.max(0.04, h.y * s), Math.max(0.04, h.z * s))
        .setTranslation(c.x * s, c.y * s, c.z * s)
        .setDensity(0)
        .setFriction(0.5)
        .setRestitution(0.05)
        .setCollisionGroups(groups(G.PLANE, G.WORLD | G.PLANE | G.DEBRIS))
        .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
        .setContactForceEventThreshold(mass * CONFIG.planes.contactForceFactor);
      const col = ctx.physics.world.createCollider(desc, b);
      ctx.physics.tag(col, { kind: 'plane', material: 'metal', data: { part: part.name, sky: p.id } });
      p.collHandles.add(col.handle);
    }
    _w.set(v.inertia.x * iK, v.inertia.y * iK, v.inertia.z * iK);
    b.setAdditionalMassProperties(mass, ZERO_V, _w, IDENT_Q, true);
    b.recomputeMassPropertiesFromColliders();
    b.enableCcd(s < 0.5);
    v.root.scale.setScalar(s);
    v.root.updateMatrixWorld(true);
    // breakup reads the root scale (track() re-registers: fresh structure, D01 handle on the new colliders)
    try {
      ctx.breakup.track(p.tracked);
    } catch {
      /* breakup not ready */
    }
    p.pinnedUntil = Math.max(p.pinnedUntil, this.now + 180);
    if (p.flight) p.flight.scale = s;
    return s;
  }

  /** The plane's live body (null once split / removed). */
  body(p: SkyPlane): RAPIER_T.RigidBody | null {
    const b = p.tracked.body;
    if (!b) return null;
    try {
      return this.ctx.physics.world.bodies.contains(b.handle) ? b : null;
    } catch {
      return null;
    }
  }

  byCollider(handle: number): SkyPlane | null {
    for (const p of this.planes) if (p.collHandles.has(handle)) return p;
    return null;
  }

  byId(id: number): SkyPlane | null {
    const L = this.planes;
    for (let i = 0; i < L.length; i++) if (L[i].id === id) return L[i];
    return null;
  }

  // ───────────────────────────── simulation ─────────────────────────────
  fixedUpdate(dt: number): void {
    if (this.ctx.game.state !== 'driving') return;
    this.groundT -= dt;
    const groundCheck = this.groundT <= 0;
    if (groundCheck) this.groundT = 0.25;
    const off = this.ctx.origin.offset;

    for (const p of this.planes) {
      const b = this.body(p);
      if (!b) continue;
      if (p.hit) {
        // fell where there are no ground colliders (far from you): the analytic ground catches it — total breakup
        const t = b.translation(_ft);
        if (!p.down && !this.held.has(p.id) && t.y < this.ground(t.x, t.z) + 2) this.groundHit(p);
        continue;
      }
      // skyTraffic.control: someone else flies it this step (H05 puppet, C08 dive, P08 dogfight, Y11 formation…)
      if (p.ctrl) {
        try {
          p.ctrl(p, b, dt);
        } catch (err) {
          p.ctrl = null;
          console.error('[sky] control callback threw', err);
        }
        continue;
      }
      // P04 airports: take-off roll, approach, landing roll-out (kinematic, SkyFlights)
      if (p.kin) {
        try {
          p.kin(p, b, dt);
        } catch (err) {
          p.kin = null;
          console.error('[sky] airport kinematics threw', err);
        }
        continue;
      }
      const t = b.translation(_ft);
      // pilotless / limping / anything low over ground without colliders: the analytic ground ends it
      if (groundCheck && (p.pilotless || p.limp > 0) && t.y < this.ground(t.x, t.z) + 3) {
        this.groundHit(p);
        continue;
      }
      let speed = p.speed * (1 - 0.18 * p.limp);
      if (p.id === this.ramId) {
        // unaware, it drifts onto a collision course with you (spectacle over realism: a ram should connect)
        const dist = len3(this.ramFrom.x - t.x, this.ramFrom.y - t.y, this.ramFrom.z - t.z);
        const near = dist < 2500;
        // lead you: where you will be when it gets there
        const tgo = near ? dist / Math.max(60, p.speed + this.ramVel.length()) : 0;
        const aimX = this.ramFrom.x + this.ramVel.x * tgo, aimZ = this.ramFrom.z + this.ramVel.z * tgo;
        const want = Math.atan2(aimX - t.x, aimZ - t.z);
        p.speed = near ? Math.max(p.cruise, this.ramVel.length() + 60) : p.cruise;
        speed = p.speed;
        let err = want - p.yaw;
        err = Math.atan2(Math.sin(err), Math.cos(err));
        // the last few hundred metres: it swerves straight into you (no pursuit orbit)
        const lim = near ? (dist < 700 ? 0.5 : 0.25) : 0.07;
        p.turn = THREE.MathUtils.clamp(err * (near ? 2.5 : 0.4), -lim, lim);
        p.turnT = 5;
        p.alt = near ? this.ramFrom.y + this.ramVel.y * tgo : p.alt + (this.ramAlt - p.alt) * Math.min(1, dt * 0.35);
        p.ramNear = near;
      } else if (p.pilotless) {
        // nobody flies it: wings level, straight on, sinking
        p.turn = 0;
        p.alt = t.y - 2;
      } else if (p.flight && p.flight.live) {
        // its route: turn (≤ 2.9°/s, a standard-rate turn) toward the next waypoint
        const f = p.flight;
        const ax = t.x + off.x, az = t.z + off.z;
        while (p.wp < f.n - 1) {
          const dx = f.px[p.wp] - ax, dz = f.pz[p.wp] - az;
          // reached it, or it is behind us along the leg we fly
          const along = p.wp > 0 ? dx * f.dx[p.wp - 1] + dz * f.dz[p.wp - 1] : 1;
          if (dx * dx + dz * dz < 1200 * 1200 || along < 0) p.wp++;
          else break;
        }
        const want = Math.atan2(f.px[p.wp] - ax, f.pz[p.wp] - az);
        let err = want - p.yaw;
        err = Math.atan2(Math.sin(err), Math.cos(err));
        p.turn = THREE.MathUtils.clamp(err * 0.3, -0.05, 0.05);
        p.turnT = 5;
      } else {
        // free cruise: gentle random turns
        p.turnT -= dt;
        if (p.turnT <= 0) {
          p.turnT = 10 + Math.random() * 25;
          p.turn = Math.random() < 0.45 ? 0 : (Math.random() - 0.5) * 0.05;
        }
      }
      // altitude hold over the terrain (limping planes sink, pilotless ones were set above)
      p.climbCheck -= dt;
      if (p.climbCheck <= 0 && !p.pilotless) {
        p.climbCheck = 2;
        p.floorY = this.groundAhead(t.x, t.z, p.yaw, 2500) + 350;
      }
      if (p.limp > 0 && p.id !== this.ramId) p.alt = Math.max(p.floorY - 250, p.alt - dt * 3 * p.limp);
      const wantY = p.pilotless || p.limp > 0 ? p.alt : Math.max(p.alt, p.floorY);
      p.yaw += p.turn * dt;
      const vy = p.pilotless ? -2 : p.ramNear && p.id === this.ramId ? THREE.MathUtils.clamp((wantY - t.y) * 1.2, -45, 45) : THREE.MathUtils.clamp((wantY - t.y) * 0.15, -12, 18);
      // Euler z (YXZ): a left turn (turn > 0, toward +X = the left wing) banks the left wing DOWN = negative z
      const bankT = -Math.atan((p.turn * speed) / 9.81);
      p.bank += (bankT - p.bank) * Math.min(1, dt * 0.8);
      const pitch = Math.asin(THREE.MathUtils.clamp(vy / Math.max(30, speed), -0.3, 0.3));
      _e.set(-pitch, p.yaw, p.bank);
      _q.setFromEuler(_e);
      b.setRotation(_q, true);
      b.setAngvel(ZERO_V, true);
      p.vel.set(Math.sin(p.yaw) * speed, vy, Math.cos(p.yaw) * speed);
      b.setLinvel(p.vel, true);
    }
  }

  /** It reached the ground where there is no collider (far away) or flew into it: total breakup there. */
  private groundHit(p: SkyPlane): void {
    p.down = true;
    if (!p.hit) this.markHit(p);
    try {
      this.ctx.breakup.explodeTotal(p.tracked);
    } catch {
      /* already gone */
    }
  }

  postStep(): void {
    for (const p of this.planes) {
      const b = this.body(p);
      if (b) p.interp.capture(b);
    }
  }

  update(dt: number, alpha: number): void {
    const { ctx } = this;
    if (ctx.game.state !== 'driving') return;
    const cam = ctx.engine.camera.position;
    const T = CONFIG.missiles.traffic;
    for (const p of this.planes) {
      const b = this.body(p);
      if (b) {
        p.interp.apply(p.visual.root, alpha);
        p.pos.copy(p.visual.root.position);
      } else {
        // split: follow the biggest piece holding the centre fuselage (else any part still in the scene)
        const part = p.visual.partByName.fuselageCenter ?? p.visual.parts[0];
        if (part?.object.parent) {
          part.object.updateWorldMatrix(true, false);
          p.pos.setFromMatrixPosition(part.object.matrixWorld);
        }
      }
      if (dt > 0) {
        if (!b || p.hit) p.vel.subVectors(p.pos, p.prev).divideScalar(dt).clampLength(0, 600);
        p.prev.copy(p.pos);
      }
      if (p.hit) p.hitT += dt;
      const lod = p.visual.lodForDistance?.(cam.distanceTo(p.pos) / (p.visual.root.scale.x || 1));
      if (lod !== undefined) p.visual.setLod?.(lod);
      p.visual.update(dt);
    }
    // wrecks after a while (or far away); routeless intact planes (adopted, route done) once far and not pinned.
    // Planes flying a flight are SkyFlights' (it demotes them into data).
    for (let i = this.planes.length - 1; i >= 0; i--) {
      const p = this.planes[i];
      if (!p.hit && p.flight) continue;
      const d = len2(p.pos.x - cam.x, p.pos.z - cam.z);
      const pinned = this.isPinned(p);
      const done = p.hit ? (p.hitT > T.wreckKeepS && !this.held.has(p.id)) || (!pinned && d > T.despawnR * 1.6) : !pinned && d > T.despawnR * 1.3;
      if (!done) continue;
      this.despawnAt(i);
    }
  }

  /** Take a plane out of the sky now (demotion, boarding, cleanup): intact visuals go back to the pool. */
  despawn(p: SkyPlane): void {
    const i = this.planes.indexOf(p);
    if (i >= 0) this.despawnAt(i);
  }

  private despawnAt(i: number): void {
    const p = this.planes[i];
    this.planes.splice(i, 1);
    this.pinned.delete(p.id);
    this.held.delete(p.id);
    if (this.ramId === p.id) this.ramId = null;
    const intact = !p.hit && !!p.tracked.body && p.tracked.brokenJoints.size === 0;
    this.remove(p, intact);
  }

  private remove(p: SkyPlane, reuse: boolean): void {
    const { ctx } = this;
    p.gone = true;
    p.ctrl = null;
    p.kin = null;
    p.flight = null;
    try {
      ctx.breakup.untrack(p.tracked);
      (ctx.breakup as { drop?: (t: TrackedPlane) => void }).drop?.(p.tracked);
    } catch {
      /* gone */
    }
    const b = this.body(p);
    if (b) ctx.physics.removeBody(b);
    p.tracked.body = null;
    if (reuse) {
      p.visual.root.scale.setScalar(1);
      p.visual.root.visible = false;
      p.visual.root.removeFromParent();
      let list = this.pool.get(p.type);
      if (!list) this.pool.set(p.type, (list = []));
      if (list.length < 4) list.push(p.visual);
      else p.visual.dispose();
    } else p.visual.dispose();
  }

  dispose(): void {
    for (const p of this.planes) this.remove(p, false);
    this.planes.length = 0;
    this.pinned.clear();
    for (const list of this.pool.values()) for (const v of list) v.dispose();
    this.pool.clear();
  }

  /** Where a sky plane will be in `t` seconds (straight-line lead). */
  lead(p: SkyPlane, t: number, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(p.pos).addScaledVector(p.vel, t);
  }
}
