import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { SirenHandle, SirenKind, SirenSounds } from '../../audio/cine/SirenSounds';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { LIGHT } from '../fleet/types';
import type { LaneNetwork } from '../traffic/Lanes';
import type { TrafficSystem } from '../traffic/TrafficSystem';
import { POLICE } from './config';
import { RoadFollower } from './nav';

/**
 * R06 · police / emergency units: physical V01 fleet vehicles (police cruiser, Warden SUV, Bastion van, Rampart truck,
 * fire truck, ambulance) driven through the fleet's cruise AI (we write `heading` / `speed` every fixed step). Far
 * away they follow R04's lane network toward their goal; close and in sight they leave the lanes: intercept, follow,
 * PIT (side ram at your rear wheel), box you in (vans), ram (truck). Light bars = V01's per-instance beacon bit
 * (0 draw calls), sirens = F11 voices on the nearest 3. Positions they aim at are ABSOLUTE (no origin-shift state).
 */

export type UnitKind = 'cruiser' | 'suv' | 'swat' | 'armored' | 'fire' | 'ambulance';
export type UnitRole = 'chase' | 'block' | 'respond' | 'parked' | 'leave';

export const DEF_OF: Record<UnitKind, string> = {
  cruiser: 'police', suv: 'policesuv', swat: 'swatvan', armored: 'armored', fire: 'firetruck', ambulance: 'ambulance',
};
const SIREN_OF: Record<UnitKind, SirenKind> = {
  cruiser: 'police', suv: 'police', swat: 'police', armored: 'police', fire: 'fire', ambulance: 'ambulance',
};

export class Unit {
  nav = new RoadFollower();
  /** Aim point (ABSOLUTE). */
  tx = 0;
  tz = 0;
  want = 0;
  direct = false;
  rank = 0;
  pitCd = 0;
  pitT = 0;
  side = 1;
  stuck = 0;
  flipped = 0;
  rev = 0;
  age = 0;
  los = false;
  losAt = 0;
  visible = false;
  d = 1e9;
  hitCd = 0;
  siren: SirenHandle | null = null;
  sirenOn = true;
  /** Goal for respond / leave (ABSOLUTE). */
  gx = 0;
  gz = 0;
  /** Respond: park slot (ABSOLUTE) + its yaw; scene id. */
  px = 0;
  pz = 0;
  pyaw = 0;
  scene = -1;
  parkedT = 0;
  leaveT = 0;
  removed = false;
  /** Last frame's velocity (crash detection) and the game time of its last hard hit. */
  lvx = 0;
  lvy = 0;
  lvz = 0;
  crashT = -1e9;
  constructor(
    readonly v: FleetVehicle,
    readonly kind: UnitKind,
    public role: UnitRole,
  ) {}
}

/** What the units need to know about you (LOCAL), refreshed every frame by PoliceSystem. */
export interface PlayerInfo {
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  /** Unit horizontal forward (from velocity when moving, else the car / camera). */
  fwd: THREE.Vector3;
  speed: number;
  flying: boolean;
}

const _lp = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _f = new THREE.Vector3();
const _up = new THREE.Vector3();
const _cf = new THREE.Vector3();
const _aim = { x: 0, z: 0 };
const _pt = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 });
const _ids: number[] = [];

export interface SpawnSpot {
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** The road the spot is on (copied into the unit's follower), null = off-road fallback. */
  nav: RoadFollower | null;
}

export class Units {
  readonly list: Unit[] = [];
  private step = 0;
  private frame = 0;
  private spot: SpawnSpot = { x: 0, y: 0, z: 0, yaw: 0, nav: null };
  private spotNav = new RoadFollower();
  private rankBuf: Unit[] = [];
  private sirenBuf: Unit[] = [];
  /** A chasing unit had you in sight recently (game time of the last sighting). */
  lastSeen = -1e9;
  contact = false;
  /** Called when a unit dies (kind, LOCAL position, was it near you). */
  onDeath: ((u: Unit) => void) | null = null;
  /** Two units crashed into each other near you (LOCAL midpoint). */
  onPileup: ((p: THREE.Vector3) => void) | null = null;
  private pileP = new THREE.Vector3();

  constructor(
    private ctx: GameContext,
    private P: PlayerInfo,
  ) {}

  get net(): LaneNetwork | null {
    const t = this.ctx.features.traffic as TrafficSystem | undefined;
    return t?.net && t.net.roads.length ? t.net : null;
  }

  private get traffic(): TrafficSystem | null {
    return (this.ctx.features.traffic as TrafficSystem | undefined) ?? null;
  }

  count(role?: UnitRole, kind?: UnitKind): number {
    let n = 0;
    for (const u of this.list) if ((!role || u.role === role) && (!kind || u.kind === kind)) n++;
    return n;
  }

  // ─────────────────────────────── spawning ───────────────────────────────
  /**
   * A spot on the road network in a ring [minR, maxR] around ABSOLUTE (cx, cz), facing the goal (gx, gz), ≤ 440 m from
   * you (the ground colliders stream within 450 m) and, if it can, out of view. null = nowhere.
   */
  findSpot(cx: number, cz: number, minR: number, maxR: number, gx: number, gz: number, behind: boolean, maxFromYou = 440): SpawnSpot | null {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const net = this.net;
    const px = this.P.pos.x + off.x, pz = this.P.pos.z + off.z;
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_cf);
    const camYaw = Math.atan2(_cf.x, _cf.z);
    const sp = this.spot;
    for (let t = 0; t < 16; t++) {
      const a = behind && t < 10 ? camYaw + Math.PI + (Math.random() - 0.5) * 2.4 : Math.random() * Math.PI * 2;
      const r = minR + Math.random() * (maxR - minR);
      const ax = cx + Math.sin(a) * r, az = cz + Math.cos(a) * r;
      let x = ax, z = az, y = 0, yaw = 0;
      let onRoad = false;
      if (net && this.spotNav.attach(net, ax, az, gx, gz, 90)) {
        this.spotNav.pointAhead(net, 0, 0, _pt);
        x = _pt.x;
        z = _pt.z;
        y = _pt.y;
        yaw = Math.atan2(_pt.tx, _pt.tz);
        onRoad = true;
      } else if (net && t < 12) continue;
      const dpx = x - px, dpz = z - pz;
      const dp = Math.sqrt(dpx * dpx + dpz * dpz);
      if (dp > maxFromYou || dp < Math.min(minR, 120) * 0.6) continue;
      const lx = x - off.x, lz = z - off.z;
      if (ctx.world.isDeepWater(lx, lz)) continue;
      if (!onRoad) {
        y = ctx.world.groundHeightAt(lx, lz);
        yaw = Math.atan2(gx - x, gz - z);
      }
      if (t < 12 && this.inView(lx, y, lz, 700)) continue;
      sp.x = x;
      sp.y = y;
      sp.z = z;
      sp.yaw = yaw;
      sp.nav = onRoad ? this.spotNav : null;
      return sp;
    }
    return null;
  }

  /** Is a LOCAL point inside the camera's view cone (≈ 55° half angle) and nearer than maxD? */
  inView(x: number, y: number, z: number, maxD: number): boolean {
    const cam = this.ctx.engine.camera;
    const dx = x - cam.position.x, dy = y - cam.position.y, dz = z - cam.position.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > maxD * maxD) return false;
    cam.getWorldDirection(_cf);
    const d = Math.sqrt(d2) || 1;
    return (dx * _cf.x + dy * _cf.y + dz * _cf.z) / d > 0.55;
  }

  /** Spawn a unit at a spot (ABSOLUTE) with a start speed along its yaw. */
  spawn(kind: UnitKind, role: UnitRole, s: SpawnSpot, speed: number): Unit | null {
    const ctx = this.ctx;
    const fleet = ctx.fleet;
    if (!fleet) return null;
    const off = ctx.origin.offset;
    _lp.set(s.x - off.x, s.y + 0.35, s.z - off.z);
    _vel.set(Math.sin(s.yaw) * speed, 0, Math.cos(s.yaw) * speed);
    const v = fleet.spawn(DEF_OF[kind], { position: _lp, yaw: s.yaw }, { ai: role === 'block' || role === 'parked' ? 'parked' : 'cruise', speed, velocity: speed > 0 ? _vel : undefined }) as FleetVehicle | null;
    if (!v) return null;
    v.pinned = true; // our budget, not the fleet's: never frozen / evicted / despawned under us
    if (v.body) ctx.physicsBudget?.track(v.body, { owner: 'police', priority: 9 });
    const u = new Unit(v, kind, role);
    if (s.nav?.road) {
      u.nav.road = s.nav.road;
      u.nav.dir = s.nav.dir;
      u.nav.s = s.nav.s;
    }
    u.tx = s.x + Math.sin(s.yaw) * 30;
    u.tz = s.z + Math.cos(s.yaw) * 30;
    u.want = speed;
    u.side = Math.random() < 0.5 ? -1 : 1;
    v.heading = s.yaw;
    v.speed = speed;
    v.setLights(v.lights | LIGHT.beacon);
    this.list.push(u);
    return u;
  }

  /** Let a unit go: lights / siren off, back to the fleet's own budget (wrecks stay where they are). */
  release(u: Unit, despawn: boolean): void {
    if (u.removed) return;
    u.removed = true;
    u.siren?.stop();
    u.siren = null;
    const v = u.v;
    if (v.alive) {
      v.pinned = false;
      if (!v.dead) v.setLights(v.lights & ~LIGHT.beacon);
      if (despawn) v.despawn();
      else if (!v.dead) v.setAi('parked');
    }
  }

  clear(): void {
    for (const u of this.list) this.release(u, true);
    this.list.length = 0;
  }

  /** ASK-T1-mxr31enq · you teleported far: units beyond r (LOCAL distance to you) despawn now. */
  dropFar(r: number): number {
    let n = 0;
    for (const u of this.list) {
      if (u.removed || u.v.position.distanceToSquared(this.P.pos) < r * r) continue;
      this.release(u, true);
      n++;
    }
    return n;
  }

  /** R: units within r of the reset point go away. */
  clearNear(p: THREE.Vector3, r: number): number {
    let n = 0;
    for (const u of this.list) {
      if (u.removed || u.role === 'block' || u.v.position.distanceToSquared(p) > r * r) continue;
      this.release(u, true);
      n++;
    }
    return n;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number, time: number): void {
    const P = this.P;
    let anyLos = false;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const u = this.list[i];
      const v = u.v;
      if (u.removed || !v.alive) {
        if (!u.removed) this.release(u, false);
        this.list.splice(i, 1);
        continue;
      }
      u.age += dt;
      u.d = v.position.distanceTo(P.pos);
      u.visible = this.inView(v.position.x, v.position.y + 1, v.position.z, 900);
      if (u.hitCd > 0) u.hitCd -= dt;
      if (v.dead) {
        this.onDeath?.(u);
        this.release(u, false);
        this.list.splice(i, 1);
        continue;
      }
      if (u.d > POLICE.units.despawn && !u.visible) {
        this.release(u, true);
        this.list.splice(i, 1);
        continue;
      }
      // upside down / stuck for good: drop it (out of view) or leave it as scenery
      _up.set(0, 1, 0).applyQuaternion(v.quaternion);
      u.flipped = _up.y < 0.35 ? u.flipped + dt : 0;
      if (u.flipped > 5) {
        this.release(u, !u.visible && u.d > 60);
        this.list.splice(i, 1);
        continue;
      }
      if (u.role === 'leave') {
        u.leaveT += dt;
        if ((!u.visible && u.d > 120) || u.leaveT > 60) {
          this.release(u, !u.visible);
          this.list.splice(i, 1);
          continue;
        }
      }
      // a hard hit this frame (Δv > 9 m/s): two units within 10 m hit at once = a police pile-up
      const pv = v.preVel;
      const ddx = pv.x - u.lvx, ddy = pv.y - u.lvy, ddz = pv.z - u.lvz;
      u.lvx = pv.x;
      u.lvy = pv.y;
      u.lvz = pv.z;
      if (u.age > 1 && ddx * ddx + ddy * ddy + ddz * ddz > 81 && u.d < 120) {
        u.crashT = time;
        for (const o of this.list) {
          if (o === u || o.removed || time - o.crashT > 0.6 || o.v.position.distanceToSquared(v.position) > 100) continue;
          this.pileP.addVectors(o.v.position, v.position).multiplyScalar(0.5);
          this.onPileup?.(this.pileP);
          break;
        }
      }
      if (u.role === 'chase') {
        // line of sight (2 Hz, staggered)
        if (time - u.losAt > 0.5 && u.d < 420) {
          u.losAt = time + Math.random() * 0.1;
          u.los = this.sight(v.position, P.pos, u.d);
        } else if (u.d >= 420) u.los = false;
        if (u.los && u.d < 220) {
          anyLos = true;
          this.contact = true;
        }
        if (u.pitCd > 0) u.pitCd -= dt;
      }
    }
    if (anyLos) this.lastSeen = time;
    if (++this.frame % 15 === 0) this.rank();
    this.sirens(dt);
  }

  /** Nothing solid (WORLD) between a unit and you. */
  private sight(a: THREE.Vector3, b: THREE.Vector3, d: number): boolean {
    if (d < 25) return true;
    const ox = a.x, oy = a.y + 1.6, oz = a.z;
    const dx = b.x - ox, dy = b.y + 1.2 - oy, dz = b.z - oz;
    const l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    _ray.origin.x = ox;
    _ray.origin.y = oy;
    _ray.origin.z = oz;
    _ray.dir.x = dx / l;
    _ray.dir.y = dy / l;
    _ray.dir.z = dz / l;
    const hit = this.ctx.physics.world.castRay(_ray, l - 3, true, undefined, groups(G.ALL, G.WORLD));
    return !hit;
  }

  /** Chasing units ranked by distance (rank 0 = nearest), per kind family. */
  private rank(): void {
    const b = this.rankBuf;
    b.length = 0;
    for (const u of this.list) if (u.role === 'chase') b.push(u);
    b.sort(byD);
    let c = 0, s = 0;
    for (const u of b) u.rank = u.kind === 'swat' ? s++ : c++;
    b.length = 0;
  }

  /** F11 voices on the nearest 3 wailing units (the rest stay silent: the light bars still flash). */
  private sirens(dt: number): void {
    const S = (this.ctx.audio as unknown as { cineSirens?: SirenSounds | null }).cineSirens ?? null;
    const b = this.sirenBuf;
    b.length = 0;
    for (const u of this.list) {
      const wail = u.sirenOn && (u.role === 'chase' || u.role === 'respond' || (u.role === 'parked' && u.parkedT < 4));
      if (wail && u.d < 600) b.push(u);
      else if (u.siren) {
        u.siren.stop();
        u.siren = null;
      }
    }
    b.sort(byD);
    for (let i = 0; i < b.length; i++) {
      const u = b[i];
      if (i >= 3) {
        if (u.siren) {
          u.siren.stop();
          u.siren = null;
        }
        continue;
      }
      if (u.siren && !u.siren.alive) u.siren = null;
      if (!u.siren && S) u.siren = S.attach(SIREN_OF[u.kind], u.v.position);
      if (u.siren) u.siren.pos.copy(u.v.position);
    }
    b.length = 0;
    void dt;
  }

  // ─────────────────────────────── fixed step: steering ───────────────────────────────
  fixedUpdate(dt: number, heat: number): void {
    const off = this.ctx.origin.offset;
    this.step++;
    for (let i = 0; i < this.list.length; i++) {
      const u = this.list[i];
      const v = u.v;
      if (u.removed || !v.alive || v.dead || !v.body) continue;
      if (u.role === 'block' || u.role === 'parked') continue;
      if (v.frozen) {
        if (v.awaitGround) continue;
        v.setAi('cruise', u.want); // thaw: setAi wakes it
      } else if (u.want > 0.5 && v.body.isSleeping()) v.body.wakeUp();
      if ((this.step + i * 3) % 6 === 0) this.retarget(u, heat);
      // heading to the aim point
      const dx = u.tx - off.x - v.position.x, dz = u.tz - off.z - v.position.z;
      _f.set(0, 0, 1).applyQuaternion(v.quaternion);
      const vF = v.preVel.dot(_f);
      if (u.rev > 0) {
        u.rev -= dt;
        v.heading = Math.atan2(_f.x, _f.z);
        v.speed = -7;
        continue;
      }
      if (dx * dx + dz * dz > 0.25) {
        // the fleet steers err × 1.6: keep the steer inside the tyres' grip at speed (no spin-outs at 60 m/s)
        const yaw = Math.atan2(_f.x, _f.z);
        const lim = Math.min(0.6, 45 / Math.max(1, vF * vF)) / 1.6;
        const err = Math.max(-lim, Math.min(lim, angDiff(Math.atan2(dx, dz), yaw)));
        v.heading = yaw + err;
      }
      v.speed = u.want;
      // stuck against something: back up a little
      if (u.want > 4 && Math.abs(vF) < 1.2) u.stuck += dt;
      else u.stuck = Math.max(0, u.stuck - dt * 2);
      if (u.stuck > 2.6) {
        u.stuck = 0;
        if (!u.visible && u.d > 90 && u.role === 'chase') {
          // out of sight and wedged: a fresh unit will come instead
          this.release(u, true);
          continue;
        }
        u.rev = 1.5;
        u.nav.reset();
      }
      // out of view and far behind: a push so a turbo car can't simply outrun them all
      if (u.role === 'chase' && !u.visible && u.d > POLICE.pursuit.catchUpDist && vF < u.want - 3 && Math.abs(v.preVel.y) < 3 && _f.y > -0.3 && _f.y < 0.3) {
        const a = POLICE.pursuit.catchUp * v.mass * dt;
        _imp.x = _f.x * a;
        _imp.y = 0;
        _imp.z = _f.z * a;
        v.body.applyImpulse(_imp, true);
      }
      if (u.role === 'chase' && heat >= 2) this.pitShove(u, dt);
    }
  }

  /** New aim point + speed (10 Hz per unit). */
  private retarget(u: Unit, heat: number): void {
    const ctx = this.ctx;
    const P = this.P;
    const off = ctx.origin.offset;
    const v = u.v;
    const ux = v.position.x + off.x, uz = v.position.z + off.z;
    const px = P.pos.x + off.x, pz = P.pos.z + off.z;
    const C = POLICE.pursuit;
    const maxV = Math.min(C.maxSpeed, Math.max(32, P.speed * C.speedK + C.speedAdd));
    if (u.role === 'chase') {
      const direct = !P.flying && u.d < C.direct && (u.los || u.d < 30);
      u.direct = direct;
      if (!direct) {
        // intercept-ish goal for the road search: where you'll be
        const lead = Math.min(C.lead * 2, u.d / Math.max(20, maxV));
        const gx = px + P.vel.x * lead, gz = pz + P.vel.z * lead;
        if (this.road(u, ux, uz, gx, gz, maxV)) return;
      }
      this.pursue(u, heat, ux, uz, px, pz, maxV);
      return;
    }
    if (u.role === 'respond') {
      const dgx = u.gx - ux, dgz = u.gz - uz;
      const dg = Math.sqrt(dgx * dgx + dgz * dgz);
      if (dg > 75 && this.road(u, ux, uz, u.gx, u.gz, 26)) return;
      // the last stretch: straight to the parking slot, slowing down
      const sx = u.px - ux, sz = u.pz - uz;
      const ds = Math.sqrt(sx * sx + sz * sz);
      u.tx = u.px;
      u.tz = u.pz;
      u.want = Math.min(22, Math.max(2.5, ds * 0.45));
      if (ds < 4.5 || (ds < 12 && u.stuck > 1.2)) {
        u.role = 'parked';
        u.parkedT = 0;
        v.heading = u.pyaw;
        v.setAi('parked');
      }
      return;
    }
    if (u.role === 'leave') {
      if (!this.road(u, ux, uz, u.gx, u.gz, 15)) {
        u.tx = u.gx;
        u.tz = u.gz;
        u.want = 13;
      }
    }
  }

  /** Lane following toward (gx, gz); false = no road here (drive direct). */
  private road(u: Unit, ux: number, uz: number, gx: number, gz: number, maxV: number): boolean {
    const net = this.net;
    if (!net) return false;
    if (!u.nav.road && !u.nav.attach(net, ux, uz, gx, gz, 45)) return false;
    const v = u.v;
    const spd = Math.max(8, v.preVel.length());
    const sharp = u.nav.steer(net, ux, uz, gx, gz, 9 + spd * 0.7, _aim);
    if (sharp < 0) {
      u.nav.reset();
      return false;
    }
    // drifted far off its road (knocked away, cut a corner): find the road again next time
    const ox = _aim.x - ux, oz = _aim.z - uz;
    if (ox * ox + oz * oz > 90 * 90) {
      u.nav.reset();
      return false;
    }
    u.tx = _aim.x;
    u.tz = _aim.z;
    const r = u.nav.road!;
    const roadV = r.kind === 1 ? maxV : Math.min(maxV, Math.max(24, r.vmax * 1.9));
    u.want = roadV * (1 - 0.62 * sharp);
    // heading error ahead: slow into the corner
    _f.set(0, 0, 1).applyQuaternion(v.quaternion);
    const he = Math.abs(angDiff(Math.atan2(ox, oz), Math.atan2(_f.x, _f.z)));
    if (he > 0.35) u.want *= Math.max(0.35, 1 - (he - 0.35) * 0.8);
    this.avoid(u, ux, uz);
    return true;
  }

  /** Overtake slow traffic: swing the lane offset to the side away from the car ahead. */
  private avoid(u: Unit, ux: number, uz: number): void {
    const t = this.traffic;
    if (!t?.sim || u.d > 450) {
      u.nav.lat *= 0.8;
      return;
    }
    _f.set(0, 0, 1).applyQuaternion(u.v.quaternion);
    const fx = _f.x, fz = _f.z;
    t.sim.queryNear(ux + fx * 16, uz + fz * 16, 16, _ids);
    let block = 0;
    for (let k = 0; k < _ids.length; k++) {
      const id = _ids[k];
      const dx = t.sim.x[id] - ux, dz = t.sim.z[id] - uz;
      const along = dx * fx + dz * fz;
      if (along < 2 || along > 32) continue;
      const lat = dx * -fz + dz * fx; // + = right
      if (Math.abs(lat) < 2.4) block = lat > 0 ? -1 : 1;
    }
    _ids.length = 0;
    if (block !== 0) u.nav.lat = block * 3.4; // nav.lat + = right of travel; block −1 = swerve left
    else u.nav.lat *= 0.85;
  }

  /** Off the lanes, in sight: intercept, follow, PIT, box in, ram. */
  private pursue(u: Unit, heat: number, ux: number, uz: number, px: number, pz: number, maxV: number): void {
    const P = this.P;
    const C = POLICE.pursuit;
    const fx = P.fwd.x, fz = P.fwd.z;
    const rx = -fz, rz = fx; // your right
    const ex = ux - px, ez = uz - pz;
    const along = ex * fx + ez * fz;
    const lat = ex * rx + ez * rz;
    const ps = P.speed;
    // far: intercept where you will be
    if (u.d > 55) {
      const t = Math.min(C.lead, u.d / Math.max(15, u.v.preVel.length() + 5));
      u.tx = px + P.vel.x * t;
      u.tz = pz + P.vel.z * t;
      u.want = maxV;
      return;
    }
    if (u.kind === 'armored') {
      // ram: straight at you, flat out
      u.tx = px + P.vel.x * 0.5;
      u.tz = pz + P.vel.z * 0.5;
      u.want = Math.min(maxV, ps + 14);
      return;
    }
    if (u.kind === 'swat' && heat >= 4) {
      // box in: get ahead of you, then brake
      const slot = 14 + u.rank * 7;
      const sl = (u.rank % 2 ? 1 : -1) * 2.2;
      u.tx = px + fx * slot + rx * sl;
      u.tz = pz + fz * slot + rz * sl;
      u.want = along > slot - 4 ? Math.max(0, ps - 5) : Math.min(maxV, ps * 1.2 + 8);
      return;
    }
    const canPit = heat >= 2 && u.rank < 2 && u.pitCd <= 0 && (u.kind === 'cruiser' || u.kind === 'suv') && ps > 6;
    if (canPit) {
      if (u.pitT === 0) u.side = lat >= 0 ? 1 : -1;
      u.tx = px + fx * -1.2 + rx * u.side * 1.1 + P.vel.x * 0.25;
      u.tz = pz + fz * -1.2 + rz * u.side * 1.1 + P.vel.z * 0.25;
      u.want = Math.min(maxV, ps + (along < -4 ? 7 : 2.5));
      return;
    }
    // follow (heat 1: 20 m back; heat ≥ 3: a tight domino line)
    const gap = heat >= 3 ? 8 + u.rank * C.domino : heat >= 2 ? 13 + u.rank * 8 : C.follow + u.rank * 10;
    const sl = heat >= 3 ? 0 : (u.rank % 2 ? 1.6 : -1.6);
    u.tx = px - fx * gap + rx * sl + P.vel.x * 0.4;
    u.tz = pz - fz * gap + rz * sl + P.vel.z * 0.4;
    const behind = -along - gap; // > 0: behind its slot
    u.want = Math.max(0, Math.min(maxV, ps + Math.max(-10, Math.min(22, behind * 0.9))));
  }

  /** PIT: alongside your rear wheel → a sideways shove into you; then a cooldown. */
  private pitShove(u: Unit, dt: number): void {
    const P = this.P;
    const C = POLICE.pursuit;
    if (u.pitCd > 0 || u.d > 30 || u.rank >= 2 || (u.kind !== 'cruiser' && u.kind !== 'suv')) {
      u.pitT = 0;
      return;
    }
    u.pitT += dt;
    if (u.pitT > 5) {
      u.pitT = 0;
      u.pitCd = C.pitCooldown;
      return;
    }
    const v = u.v;
    const ex = v.position.x - P.pos.x, ez = v.position.z - P.pos.z;
    const fx = P.fwd.x, fz = P.fwd.z;
    const along = ex * fx + ez * fz;
    const lat = ex * -fz + ez * fx;
    if (Math.abs(along + 1.4) < 2.4 && Math.abs(lat) < 3.4 && Math.abs(lat) > 0.8) {
      const s = lat > 0 ? -1 : 1; // toward you
      const k = C.pitShove * v.mass;
      _imp.x = -fz * s * k;
      _imp.y = 0;
      _imp.z = fx * s * k;
      v.body?.applyImpulse(_imp, true);
      u.pitT = 0;
      u.pitCd = C.pitCooldown;
      this.ctx.events.emit('vibrate', { pattern: [20, 30, 40] });
    }
  }

  /** Units' LOCAL positions + kinds for state / HUD. */
  forEach(fn: (u: Unit) => void): void {
    for (const u of this.list) if (!u.removed) fn(u);
  }

  /** The unit driving fleet vehicle #id (collider tag data.fleet). */
  byFleetId(id: number): Unit | null {
    for (const u of this.list) if (!u.removed && u.v.id === id) return u;
    return null;
  }

  /** Nearest unit within r of a LOCAL point (hit detection). */
  nearest(p: THREE.Vector3, r: number): Unit | null {
    let best: Unit | null = null;
    let bd = r * r;
    for (const u of this.list) {
      if (u.removed) continue;
      const d = u.v.position.distanceToSquared(p);
      if (d < bd) {
        bd = d;
        best = u;
      }
    }
    return best;
  }

  /** Yaw of a unit (from its quaternion). */
  static yawOf(v: FleetVehicle): number {
    _q.copy(v.quaternion);
    _f.set(0, 0, 1).applyQuaternion(_q);
    return Math.atan2(_f.x, _f.z);
  }
}

function byD(a: Unit, b: Unit): number {
  return a.d - b.d;
}

export function angDiff(a: number, b: number): number {
  let d = a - b;
  d = Math.atan2(Math.sin(d), Math.cos(d));
  return d;
}
