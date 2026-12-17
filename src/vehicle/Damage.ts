import * as THREE from 'three';
import { CONFIG } from '../config';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { ColliderTag, SurfaceMaterial } from '../core/Physics';
import type { CarVisual, GameContext } from '../game/contracts';

/** V05 · the 9 damage zones of a car: 5 faces + the 4 wheel corners. */
/** Rapier getter targets (contacts run every step: no object per read). */
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };

export const ZONE_NAMES = ['front', 'rear', 'left', 'right', 'roof', 'fl', 'fr', 'rl', 'rr'] as const;
export type ZoneName = (typeof ZONE_NAMES)[number];
export const Z_FRONT = 0;
export const Z_REAR = 1;
export const Z_LEFT = 2;
export const Z_RIGHT = 3;
export const Z_ROOF = 4;
export const Z_FL = 5;

declare module '../core/events' {
  interface GameEvents {
    /**
     * V05: a zone of the player car took `dp` damage points (`total` = the zone's sum so far). `what` names what broke
     * on this hit ('' = nothing new): 'bumperF:hang', 'hood:open', 'doorL:off', 'wheel:2', 'crumple', … position LOCAL.
     */
    'vehicle.zone': { zone: ZoneName; dp: number; total: number; position: THREE.Vector3; what: string };
    /** V05: the player car split in two at its mid-plane (position LOCAL, speed m/s). */
    'vehicle.split': { position: THREE.Vector3; speed: number };
    /** V05: the player car's tank ruptured: it leaks a fuel trail (position LOCAL). */
    'vehicle.leak': { position: THREE.Vector3 };
  }
}

/** One crash with one partner: several solver steps of contact force within `hitWindow` s. */
interface HitEpisode {
  handle: number;
  t: number;
  dp: number;
  speed: number;
  crumpled: number;
}

/** What the damage model needs from the player vehicle. */
export interface DamageHost {
  readonly ctx: GameContext;
  readonly chassis: RAPIER.RigidBody | null;
  readonly chassisCollider: RAPIER.Collider | null;
  readonly visual: CarVisual | null;
  readonly exploded: boolean;
  readonly mass: number;
  /** Chassis velocity before the current physics step. */
  readonly preVelocity: THREE.Vector3;
  /** Half length of the chassis box (bumper zones). */
  readonly halfLength: number;
  hangBumper(end: 'F' | 'R'): void;
  detachBumper(end: 'F' | 'R'): void;
  /** The chassis body touched something (belly = landing/bottoming on the ground). */
  onChassisHit?(belly: boolean, strength: number): void;
  /** G02-b: true while invincible: no dents / glass / bumpers (impact events still go out). */
  readonly invulnerable?: boolean;
  /** G02-b: a contact hit bounced off the shield (`point` = LOCAL world, strength 0..1). */
  onShielded?(point: THREE.Vector3, strength: number): void;
  // ── V05 Damage 2.0 ──
  /** Zone thresholds × this (1 = hero car; heavier generated vehicles more). */
  readonly zoneScale: number;
  /** Raycast wheels of the vehicle (dims.wheelPositions.length). */
  readonly wheelCount: number;
  /** A face zone took dp: the host routes it to its panels (hood, trunk, the door nearest local z). '' = nothing broke. */
  zonePanels(zone: number, dp: number, lp: THREE.Vector3, kick: number): string;
  /** Tear wheel `i` off (corner hit). `out` = car-space direction toward the obstacle. */
  wheelOff(i: number, out: THREE.Vector3 | null, speed: number): boolean;
  /** Fold the body in (one big hit): car-space point, direction into the car, depth m, radius m. */
  crumpleAt(lp: THREE.Vector3, dirIn: THREE.Vector3, depth: number, radius: number): void;
  /** Split the car in two at its mid-plane (one huge hit). false = can't (already split, a truck, a wreck…). */
  splitCar(speed: number): boolean;
  readonly isSplit: boolean;
  /** V08 armour plates over the glass: contact hits only crack it when huge (no accumulation). */
  readonly glassArmoured?: boolean;
  /** T6 (ASK-T2 rewind): dent the body through the host's dent log (a rewind replays it). */
  dentBody(lp: THREE.Vector3, dir: THREE.Vector3, strength: number): void;
}

const HARD: ReadonlySet<SurfaceMaterial> = new Set<SurfaceMaterial>(['concrete', 'asphalt', 'metal', 'glass']);

/**
 * Impacts, scrapes and light damage (spec §6): contact-force events on the chassis → `impact` / `scrape` / `vibrate`
 * events, vertex dents, cracked → shattered glass, bumpers that hang and then fall off. Owner: src/vehicle.
 */
export class Damage {
  glassLevel: 0 | 1 | 2 = 0;
  private glassAccum = 0;
  private hung = { F: false, R: false };
  private gone = { F: false, R: false };
  /** V05: damage points per zone (ZONE_NAMES order). */
  readonly zones = new Float32Array(9);
  /** V05: damage points per wheel corner (raycast wheel order, ≤ 12). */
  readonly wheelDp = new Float32Array(12);
  /** V05: every damage point the car took since the last repair. */
  total = 0;
  private eps: HitEpisode[] = [0, 1, 2, 3].map(() => ({ handle: -1, t: -9, dp: 0, speed: 0, crumpled: 0 }));
  private zonePos = new THREE.Vector3();
  private out = new THREE.Vector3();
  private dirIn = new THREE.Vector3();
  private cooldown = new Map<number, { t: number; s: number }>();
  private time = 0;

  private scrapeIntensity = 0;
  private scrapePos = new THREE.Vector3();

  // temps
  private point = new THREE.Vector3();
  private normal = new THREE.Vector3();
  private v3 = new THREE.Vector3();
  private v3b = new THREE.Vector3();
  private q = new THREE.Quaternion();
  private qi = new THREE.Quaternion();
  private up = new THREE.Vector3();
  private localP = new THREE.Vector3();
  private localD = new THREE.Vector3();
  private rv = { x: 0, y: 0, z: 0 };
  private evPos = new THREE.Vector3();
  private evNormal = new THREE.Vector3();
  private cMin = new THREE.Vector3();
  private cMax = new THREE.Vector3();
  private zoneEv = { zone: 'front' as ZoneName, dp: 0, total: 0, position: this.zonePos, what: '' };

  constructor(private host: DamageHost) {}

  reset(): void {
    this.glassLevel = 0;
    this.glassAccum = 0;
    this.hung.F = this.hung.R = false;
    this.gone.F = this.gone.R = false;
    this.cooldown.clear();
    this.scrapeIntensity = 0;
    this.zones.fill(0);
    this.wheelDp.fill(0);
    this.total = 0;
    for (const e of this.eps) (e.handle = -1), (e.t = -9), (e.dp = e.speed = e.crumpled = 0);
  }

  tick(dt: number): void {
    this.time += dt;
    if (this.cooldown.size > 48) {
      for (const [k, v] of this.cooldown) if (this.time - v.t > 2) this.cooldown.delete(k);
    }
  }

  /** Raw core `contact` event involving the chassis collider (V03: `own` = which box of a multi-box chassis). */
  onContact(otherHandle: number, otherTag: ColliderTag | null, force: number, own?: RAPIER.Collider): void {
    const { ctx, chassis: body } = this.host;
    const col = own ?? this.host.chassisCollider;
    if (!body || !col) return;
    const world = ctx.physics.world;
    const other = world.getCollider(otherHandle);
    if (!other) return;
    const I = CONFIG.vehicle.impact;

    // Contact point (average of solver contacts) and normal pointing from the other surface toward the car.
    let n = 0;
    const point = this.point.set(0, 0, 0);
    const normal = this.normal.set(0, 0, 0);
    const cMin = this.cMin.set(1e9, 1e9, 1e9);
    const cMax = this.cMax.set(-1e9, -1e9, -1e9);
    world.contactPair(col, other, (manifold, flipped) => {
      const c = manifold.numSolverContacts();
      if (c === 0) return;
      const mn = manifold.normal(this.rv);
      const sgn = flipped ? c : -c;
      normal.x += mn.x * sgn;
      normal.y += mn.y * sgn;
      normal.z += mn.z * sgn;
      for (let i = 0; i < c; i++) {
        const p = manifold.solverContactPoint(i, this.rv);
        if (!p) continue;
        point.x += p.x, point.y += p.y, point.z += p.z;
        if (p.x < cMin.x) cMin.x = p.x;
        if (p.y < cMin.y) cMin.y = p.y;
        if (p.z < cMin.z) cMin.z = p.z;
        if (p.x > cMax.x) cMax.x = p.x;
        if (p.y > cMax.y) cMax.y = p.y;
        if (p.z > cMax.z) cMax.z = p.z;
      }
      n += c;
    });
    const t = body.translation(_rt);
    if (n === 0) {
      point.set(t.x, t.y + 0.5, t.z);
      normal.set(0, 1, 0);
    } else {
      point.multiplyScalar(1 / n);
      if (normal.lengthSq() < 1e-8) normal.set(0, 1, 0);
      normal.normalize();
    }

    const r = body.rotation(_rq);
    this.q.set(r.x, r.y, r.z, r.w);
    const ob = other.parent();
    const carUp = this.up.set(0, 1, 0).applyQuaternion(this.q);
    const belly = normal.dot(carUp) > 0.7 && normal.y > 0.6; // landing / bottoming out on the ground
    const material: SurfaceMaterial = otherTag?.material ?? 'concrete';
    if (normal.y > 0.5) this.host.onChassisHit?.(belly, force);

    // Sliding speed along the surface (relative to the other body if it moves).
    const vp = body.velocityAtPoint(point, this.rv);
    const rel = this.v3.set(vp.x, vp.y, vp.z);
    if (ob && ob.isDynamic()) {
      const ov = ob.velocityAtPoint(point, this.rv);
      rel.x -= ov.x, rel.y -= ov.y, rel.z -= ov.z;
    }
    const vn = rel.dot(normal);
    const vt = this.v3b.copy(rel).addScaledVector(normal, -vn).length();
    if (vt > I.scrapeSpeed && (HARD.has(material) || !otherTag)) {
      const s = Math.min(1, (vt - I.scrapeSpeed) / Math.max(0.1, I.scrapeFull - I.scrapeSpeed));
      if (s > this.scrapeIntensity) {
        this.scrapeIntensity = Math.max(0.05, s);
        this.scrapePos.copy(point);
      }
    }

    // Impact strength from the velocity change this step (mass-normalised, so light props barely register).
    const dv = (force * ctx.physics.dt) / Math.max(1, this.host.mass);
    // V05: damage points from this step's Δv into the zone under the contact (one crash = several steps)
    if (!belly && !this.host.exploded && !this.host.invulnerable && dv >= CONFIG.vehicle.damage2.minDv) {
      // a thin obstacle (pole, tree, pier): the solver contacts sit in a narrow band
      const spread = n > 1 ? this.v3b.subVectors(cMax, cMin).length() : 0;
      this.contactDp(otherHandle, point, normal, dv, t, ob, n > 0 && spread < CONFIG.vehicle.damage2.thinWidth);
    }
    let strength = Math.min(1, Math.max(0, (dv - I.minDv) / Math.max(0.1, I.maxDv - I.minDv)));
    if (belly) strength *= I.groundScale;
    if (strength <= 0.02) return;

    const cd = this.cooldown.get(otherHandle);
    if (cd && this.time - cd.t < I.cooldown && strength < cd.s * 1.6) return;
    this.cooldown.set(otherHandle, { t: this.time, s: strength });

    const pv = this.host.preVelocity;
    this.evPos.copy(point);
    this.evNormal.copy(normal);
    ctx.events.emit('impact', { position: this.evPos, normal: this.evNormal, strength, force, material, other: otherTag, speed: pv.length() });
    if (strength > I.vibrateMin) ctx.events.emit('vibrate', { pattern: Math.round(20 + 70 * strength) });

    if (this.host.exploded || belly) return;
    if (this.host.invulnerable) {
      if (strength >= CONFIG.vehicle.invincible.flareMin) this.host.onShielded?.(point, strength);
      return;
    }
    this.applyDamage(point, normal, strength, t);
  }

  private applyDamage(point: THREE.Vector3, normal: THREE.Vector3, strength: number, t: { x: number; y: number; z: number }): void {
    const D = CONFIG.vehicle.damage;
    const visual = this.host.visual;
    if (!visual) return;
    // World → car local
    this.qi.copy(this.q).invert();
    const lp = this.localP.set(point.x - t.x, point.y - t.y, point.z - t.z).applyQuaternion(this.qi);
    const ld = this.localD.copy(normal).applyQuaternion(this.qi);

    if (strength >= D.dentMin) this.host.dentBody(lp, ld, Math.min(1, strength * D.dentScale));

    // Glass: cracked, then shattered (V08 armour: only a huge single hit gets through the plates)
    if (this.host.glassArmoured && strength < D.glassShatter * 1.6) return;
    this.glassAccum += strength;
    let level: 0 | 1 | 2 = this.glassLevel;
    if (strength >= D.glassShatter || this.glassAccum >= D.glassShatterAccum) level = 2;
    else if (strength >= D.glassCrack || this.glassAccum >= D.glassCrackAccum) level = Math.max(level, 1) as 0 | 1 | 2;
    if (level > this.glassLevel) {
      this.glassLevel = level;
      visual.setGlassDamage(level);
      const pos = this.v3.set(0, 1.1, 0).applyQuaternion(this.q).add(this.v3b.set(t.x, t.y, t.z));
      this.host.ctx.events.emit('glassBreak', { position: pos, shattered: level === 2 });
    }
    // (V05: bumpers hang / fall off by zone damage points in applyDp)
  }

  // ─────────────────────────────── V05 zones ───────────────────────────────
  /** One step of a contact: Δv → damage points into the zone under it; a big hit folds the body in. */
  private contactDp(handle: number, point: THREE.Vector3, normal: THREE.Vector3, dv: number, t: { x: number; y: number; z: number }, ob: RAPIER.RigidBody | null, thin: boolean): void {
    const D = CONFIG.vehicle.damage2;
    const dp = dv * D.dpPerDv * Math.sqrt(Math.max(0.05, this.host.mass / 1000));
    // closing speed along the normal (relative to a moving partner): the hit's speed for the wheel-off check
    const pv = this.host.preVelocity;
    let cx = pv.x, cy = pv.y, cz = pv.z;
    if (ob && ob.isDynamic()) {
      const ov = ob.linvel(this.rv);
      cx -= ov.x, cy -= ov.y, cz -= ov.z;
    }
    const closing = Math.max(0, -(cx * normal.x + cy * normal.y + cz * normal.z));
    const ep = this.episode(handle, closing);
    ep.dp += dp;
    this.qi.copy(this.q).invert();
    const lp = this.localP.set(point.x - t.x, point.y - t.y, point.z - t.z).applyQuaternion(this.qi);
    const out = this.out.copy(normal).applyQuaternion(this.qi).negate(); // car → obstacle
    this.applyDp(this.classify(lp, out), dp, lp, out, point, ep.speed, this.cornerWheel(lp));
    // one huge hit tears the car in two (a pole / tree / pier sooner than a wall)
    const k = Math.max(0.1, this.host.zoneScale);
    if (!this.host.isSplit && !this.host.exploded && ((thin && ep.dp >= D.splitThin * k) || ep.dp >= D.splitAny * k) && this.host.splitCar(ep.speed)) return;
    // one big hit folds the body in where it landed (a pole: a narrow V, a wall: the whole nose)
    if (ep.dp >= D.crumpleMin && ep.speed >= D.crumpleSpeed && !this.host.exploded) {
      const want = Math.min(D.crumpleMax, 0.08 + (ep.dp - D.crumpleMin) * D.crumplePerDp);
      if (want - ep.crumpled >= 0.05) {
        this.host.crumpleAt(lp, this.dirIn.copy(out).negate(), want - ep.crumpled, thin ? 0.45 : 1.1);
        ep.crumpled = want;
      }
    }
  }

  private episode(handle: number, closing: number): HitEpisode {
    const W = CONFIG.vehicle.damage2.hitWindow;
    let oldest = this.eps[0];
    for (const e of this.eps) {
      if (e.handle === handle && this.time - e.t <= W) {
        e.t = this.time;
        if (closing > e.speed) e.speed = closing;
        return e;
      }
      if (e.t < oldest.t) oldest = e;
    }
    oldest.handle = handle;
    oldest.t = this.time;
    oldest.dp = 0;
    oldest.speed = closing;
    oldest.crumpled = 0;
    return oldest;
  }

  /** Car-space point + direction toward the obstacle → face zone (Z_FRONT … Z_ROOF). */
  classify(lp: THREE.Vector3, out: THREE.Vector3): number {
    const d = this.host.visual?.dims;
    if (!d) return Z_FRONT;
    const he = d.halfExtents;
    const co = d.colliderOffset;
    const nx = (lp.x - co.x) / Math.max(0.1, he.x);
    const ny = (lp.y - co.y) / Math.max(0.1, he.y);
    const nz = (lp.z - co.z) / Math.max(0.1, he.z);
    if (out.y > 0.6 || (ny > 0.8 && out.y > 0.25)) return Z_ROOF;
    const sz = Math.abs(nz) * 0.6 + Math.abs(out.z);
    const sx = Math.abs(nx) * 0.6 + Math.abs(out.x);
    if (sz >= sx) return nz * 0.6 + out.z >= 0 ? Z_FRONT : Z_REAR;
    return nx * 0.6 + out.x >= 0 ? Z_LEFT : Z_RIGHT;
  }

  /** The wheel whose corner a car-space point is on (low, within cornerR in xz), else −1. */
  cornerWheel(lp: THREE.Vector3): number {
    const d = this.host.visual?.dims;
    if (!d) return -1;
    const R = CONFIG.vehicle.damage2.cornerR;
    const n = Math.min(this.host.wheelCount, d.wheelPositions.length, this.wheelDp.length);
    let best = -1;
    let bd = R * R;
    for (let i = 0; i < n; i++) {
      const w = d.wheelPositions[i];
      if (lp.y > w.y + d.wheelRadius + 0.35) continue;
      const dx = lp.x - w.x, dz = lp.z - w.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bd) {
        bd = d2;
        best = i;
      }
    }
    return best;
  }

  /**
   * V05: `dp` damage points on `zone` at car-space point `lp` (`out` = toward the source or null, `world` = the LOCAL
   * world point for the event, `speed` = closing speed of the hit, `wheel` = its corner wheel or −1). Thresholds →
   * bumpers (hang / off), panels (hood, trunk, doors: open / off), wheels (off). Returns what broke ('' = nothing).
   */
  applyDp(zone: number, dp: number, lp: THREE.Vector3, out: THREE.Vector3 | null, world: THREE.Vector3, speed: number, wheel = -1): string {
    const host = this.host;
    if (!(dp > 0) || host.exploded || zone < 0 || zone > 8) return '';
    const D = CONFIG.vehicle.damage2;
    const k = Math.max(0.1, host.zoneScale);
    const z = this.zones;
    z[zone] += dp;
    this.total += dp;
    let what = '';
    if (zone === Z_FRONT || zone === Z_REAR) {
      const end = zone === Z_FRONT ? 'F' : 'R';
      if (!this.gone[end]) {
        if (z[zone] >= D.bumperOff * k) {
          this.gone[end] = this.hung[end] = true;
          host.detachBumper(end);
          what = `bumper${end}:off`;
        } else if (!this.hung[end] && z[zone] >= D.bumperHang * k) {
          this.hung[end] = true;
          host.hangBumper(end);
          what = `bumper${end}:hang`;
        }
      }
    }
    if (zone <= Z_ROOF) {
      const p = host.zonePanels(zone, dp, lp, Math.min(2.5, Math.max(0.5, dp / 50)));
      if (p) what = what ? `${what} ${p}` : p;
    }
    if (wheel >= 0 && wheel < this.wheelDp.length) {
      const wp = host.visual?.dims.wheelPositions[wheel];
      z[Z_FL + (wheel < 2 ? 0 : 2) + (wp && wp.x < 0 ? 1 : 0)] += dp;
      this.wheelDp[wheel] += dp;
      if (this.wheelDp[wheel] >= D.wheelOff * k && speed >= D.wheelOffSpeed && host.wheelOff(wheel, out, speed)) what = what ? `${what} wheel:${wheel}` : `wheel:${wheel}`;
    }
    const ev = this.zoneEv;
    ev.zone = ZONE_NAMES[zone];
    ev.dp = dp;
    ev.total = z[zone];
    ev.what = what;
    this.zonePos.copy(world);
    host.ctx.events.emit('vehicle.zone', ev);
    return what;
  }

  /** V05: crack (1) / shatter (2) the glass now (D01 blasts, commands): emits glassBreak like a contact. */
  breakGlass(level: 1 | 2, pos: THREE.Vector3): void {
    const visual = this.host.visual;
    if (level <= this.glassLevel || !visual) return;
    this.glassLevel = level;
    visual.setGlassDamage(level);
    this.host.ctx.events.emit('glassBreak', { position: this.evPos.copy(pos), shattered: level === 2 });
  }

  // ── T6 (ASK-T2 rewind): the damage state as floats ──
  /** Floats written by rewindWrite: total, 9 zones, glass accumulation, 4 wheel corners. */
  static readonly REWIND_FLOATS = 15;
  rewindWrite(buf: Float64Array, o: number): void {
    buf[o] = this.total;
    for (let i = 0; i < 9; i++) buf[o + 1 + i] = this.zones[i];
    buf[o + 10] = this.glassAccum;
    for (let i = 0; i < 4; i++) buf[o + 11 + i] = this.wheelDp[i];
  }
  rewindRead(buf: Float64Array, o: number): void {
    this.total = buf[o];
    for (let i = 0; i < 9; i++) this.zones[i] = buf[o + 1 + i];
    this.glassAccum = buf[o + 10];
    for (let i = 0; i < 4; i++) this.wheelDp[i] = buf[o + 11 + i];
    this.cooldown.clear();
    for (const e of this.eps) (e.handle = -1), (e.t = -9), (e.dp = e.speed = e.crumpled = 0);
  }
  /** Bumpers: 1 front hung · 2 rear hung · 4 front gone · 8 rear gone. */
  get bumperBits(): number {
    return (this.hung.F ? 1 : 0) | (this.hung.R ? 2 : 0) | (this.gone.F ? 4 : 0) | (this.gone.R ? 8 : 0);
  }
  set bumperBits(b: number) {
    this.hung.F = (b & 1) !== 0;
    this.hung.R = (b & 2) !== 0;
    this.gone.F = (b & 4) !== 0;
    this.gone.R = (b & 8) !== 0;
  }
  /** The glass level with no event (rewind). */
  setGlassLevel(level: 0 | 1 | 2): void {
    if (level === this.glassLevel) return;
    this.glassLevel = level;
    this.host.visual?.setGlassDamage(level);
  }

  /** Corner zone index (Z_FL…) of wheel `i`. */
  cornerZone(i: number): number {
    const wp = this.host.visual?.dims.wheelPositions[i];
    return Z_FL + (i < 2 ? 0 : 2) + (wp && wp.x < 0 ? 1 : 0);
  }

  /** Crash landing / big tumble: dent the roof area and break glass (no contact data needed). */
  crash(strength: number): void {
    const body = this.host.chassis;
    if (!body || this.host.exploded || this.host.invulnerable) return;
    const t = body.translation(_rt);
    const r = body.rotation(_rq);
    this.q.set(r.x, r.y, r.z, r.w);
    const up = this.up.set(0, 1, 0).applyQuaternion(this.q);
    // roof point in world space, pushed in from above (relative to the car)
    const p = this.point.set(0, 1.1, (Math.random() - 0.5) * this.host.halfLength).applyQuaternion(this.q).add(this.v3b.set(t.x, t.y, t.z));
    this.applyDamage(p, this.normal.copy(up).negate(), strength, t);
    // V05: the roof zone takes it (rollovers, landings, blast waves)
    this.qi.copy(this.q).invert();
    const lp = this.localP.set(p.x - t.x, p.y - t.y, p.z - t.z).applyQuaternion(this.qi);
    this.applyDp(Z_ROOF, strength * CONFIG.vehicle.damage2.roofPerCrash, lp, this.out.set(0, 1, 0), p, 0);
  }

  /** A scrape that is not a chassis contact (a flat tyre's rim on the road): the strongest of the step is emitted. */
  addScrape(pos: THREE.Vector3, intensity: number): void {
    if (intensity > this.scrapeIntensity) {
      this.scrapeIntensity = intensity;
      this.scrapePos.copy(pos);
    }
  }

  /** Called once per fixed step after physics: emits the strongest scrape of the step. */
  flushScrape(): void {
    if (this.scrapeIntensity > 0) {
      this.host.ctx.events.emit('scrape', { position: this.scrapePos, intensity: this.scrapeIntensity });
      this.scrapeIntensity = 0;
    }
  }
}
