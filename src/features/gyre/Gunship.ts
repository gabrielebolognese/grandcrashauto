import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { SkyPlane } from '../../missiles/AirTraffic';
import { getDesign, GYRE_PORTS, GYRE_TURRET } from '../../plane/models/designs';
import type { WeaponDef, WeaponHost } from '../weapons/types';
import { GCFG } from './config';
import type { GyreGun } from './types';

/**
 * T7-N06 · one Gyre gunship (yours or an AI one): a P04 sky plane adopted with `skyTraffic.adopt` and flown by
 * `skyTraffic.control` on a perfect left-hand circle (kinematic: the body is steered onto the analytic circle every
 * fixed step, bank = atan(v² / g r)), smooth altitude / radius / centre changes, a terrain floor, wind drift, engine
 * losses (one = it sinks, two = the long fall spiral). The orbit centre is ABSOLUTE. Guns: the ballistic solver finds
 * the launch direction (inherit + gravity + drag, X01's own integrator) that puts a round on the aim point led by the
 * target's velocity × time of flight.
 */

export const GUNS: readonly GyreGun[] = ['gatling', 'cannon', 'howitzer'];
export const GUN_ID: Record<GyreGun, string> = { gatling: 'gyre.gatling', cannon: 'gyre.cannon', howitzer: 'gyre.howitzer' };
export const GUN_LABEL: Record<GyreGun, string> = { gatling: '25 mm', cannon: '40 mm', howitzer: '105 mm' };
export const gunIndex = (id: string): number => (id === 'gyre.gatling' ? 0 : id === 'gyre.cannon' ? 1 : id === 'gyre.howitzer' ? 2 : -1);

export type Phase = 'orbit' | 'fall' | 'down';

const _t: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _tg = new THREE.Vector3();
const ZERO: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const TAU = Math.PI * 2;
const SIM_DT = 1 / 60;

/** The design's CoM (design space − root space), measured once. */
let comOff: THREE.Vector3 | null = null;
function rootSpace(p: readonly [number, number, number] | THREE.Vector3, out: THREE.Vector3, eye: THREE.Vector3): THREE.Vector3 {
  if (!comOff) comOff = getDesign('gyre').cockpit.eye.clone().sub(eye);
  if (Array.isArray(p)) out.set(p[0], p[1], p[2]);
  else out.copy(p as THREE.Vector3);
  return out.sub(comOff);
}

/**
 * Launch direction (out, unit) from muzzle m with speed s + inherited velocity inh, gravity × gk, linear drag k (X01's
 * semi-implicit Euler at 60 Hz) so the round passes through t. Returns the time of flight (s), -1 if hopeless.
 */
export function solveBallistic(m: THREE.Vector3, inh: THREE.Vector3, s: number, gk: number, k: number, t: THREE.Vector3, out: THREE.Vector3, iters: number): number {
  const g = (CONFIG.physics.gravity || -9.81) * gk;
  _d.subVectors(t, m);
  const dist = _d.length();
  if (dist < 1) return -1;
  let tof = dist / s;
  out.copy(_d).multiplyScalar(1 / tof).sub(inh).normalize();
  const maxSteps = Math.min(1500, Math.ceil((tof * 3 + 2) / SIM_DT));
  for (let it = 0; it < iters; it++) {
    let px = m.x, py = m.y, pz = m.z;
    let vx = out.x * s + inh.x, vy = out.y * s + inh.y, vz = out.z * s + inh.z;
    let best = Infinity, bx = px, by = py, bz = pz, bt = 0;
    const drag = Math.max(0, 1 - k * SIM_DT);
    for (let n = 1; n <= maxSteps; n++) {
      vy += g * SIM_DT;
      vx *= drag;
      vy *= drag;
      vz *= drag;
      px += vx * SIM_DT;
      py += vy * SIM_DT;
      pz += vz * SIM_DT;
      const dx = px - t.x, dy = py - t.y, dz = pz - t.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < best) {
        best = d2;
        bx = px;
        by = py;
        bz = pz;
        bt = n * SIM_DT;
      } else break;
    }
    tof = bt;
    if (best < 0.25) break;
    // aim the other way by the miss, over the distance flown
    const tr = Math.max(1, Math.sqrt((bx - m.x) ** 2 + (by - m.y) ** 2 + (bz - m.z) ** 2));
    out.x -= (bx - t.x) / tr;
    out.y -= (by - t.y) / tr;
    out.z -= (bz - t.z) / tr;
    out.normalize();
  }
  return tof;
}

export class Gunship {
  skyId = -1;
  phase: Phase = 'orbit';
  /** Orbit centre now (slewed) and wanted, ABSOLUTE. */
  cx = 0;
  cz = 0;
  tx = 0;
  tz = 0;
  /** Height above the centre's ground (wanted / flown), radius (wanted / flown). */
  altT: number;
  alt: number;
  rT: number;
  r: number;
  yaw = 0;
  /** Flown absolute y. */
  y = 0;
  /** Altitude lost to a dead engine (m). */
  sink = 0;
  engOut = 0;
  fallT = 0;
  fallVy = 0;
  speed: number;
  bank = 0;
  /** Natural ground at the centre / under the plane (LOCAL y = absolute y). */
  gC = 0;
  gU = 0;
  private sampleT = 0;
  /** Aim point (LOCAL) + its velocity (lead), valid flag. */
  readonly aim = new THREE.Vector3();
  readonly aimVel = new THREE.Vector3();
  aimOk = false;
  /** Per gun: last solved direction + time of flight + the fixed-step stamp it was solved at. */
  readonly sol = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  readonly tof = [0, 0, 0];
  private solStamp = [-1, -1, -1];
  stepN = 0;
  /** Root-space muzzle points + the sensor ball. */
  readonly ports: THREE.Vector3[] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  readonly turret = new THREE.Vector3();
  readonly host: WeaponHost;
  /** Muzzle flash clock per gun (game s) + the AI's own cooldowns. */
  readonly flashT = [-9, -9, -9];
  readonly cool = [0, 0, 0];
  /** 105 mm shells in the air: landing times (game clock). */
  readonly shells: number[] = [];
  clock = 0;
  private readonly ctrlFn: (p: SkyPlane, b: RAPIER_T.RigidBody, dt: number) => void;
  /** Called when a round leaves (brass, sound, events). */
  onShot: ((g: Gunship, gun: number, muzzle: THREE.Vector3, dir: THREE.Vector3) => void) | null = null;
  readonly muzzle = new THREE.Vector3();

  /** Smoothed wind drift of the circle (m). */
  private wx = 0;
  private wz = 0;
  /** AI brain: the gun its target calls for, rounds fired in the current 40 mm clip. */
  aiGun = 1;
  clip = 0;

  constructor(private ctx: GameContext, public ai: boolean, ax: number, az: number, alt: number, r: number) {
    this.cx = this.tx = ax;
    this.cz = this.tz = az;
    this.alt = this.altT = alt;
    this.r = this.rT = r;
    this.speed = GCFG.speed;
    this.ctrlFn = (p, b, dt) => this.step(p, b, dt);
    this.host = {
      id: ai ? `gyre.ai.${Math.random().toString(36).slice(2, 7)}` : 'player.gyre',
      kind: 'gyre',
      team: ai ? 'gyre' : 'player',
      object: new THREE.Object3D(),
      aim: 'camera',
      mounts: GYRE_PORTS.map((p) => ({ name: p.name, local: new THREE.Vector3(), dir: new THREE.Vector3(1, -0.4, 0).normalize() })),
      velocity: (out) => {
        const p = this.plane();
        return p ? out.copy(p.vel) : out.set(0, 0, 0);
      },
      excludeBody: null,
    };
  }

  /** The live sky plane (null when gone). */
  plane(): SkyPlane | null {
    if (this.skyId < 0) return null;
    const p = this.ctx.skyTraffic?.byId(this.skyId) ?? null;
    return p && !p.gone ? p : null;
  }

  get alive(): boolean {
    const p = this.plane();
    return !!p && !p.hit;
  }

  /** Put a fresh gunship on the circle (adopt + control). */
  spawn(): boolean {
    const sky = this.ctx.skyTraffic;
    if (!sky) return false;
    this.phase = 'orbit';
    this.engOut = 0;
    this.sink = 0;
    this.fallT = 0;
    this.sampleGround(true);
    const o = this.ctx.origin.offset;
    this.y = this.targetY();
    const px = this.cx - o.x - this.r * Math.cos(this.yaw), pz = this.cz - o.z + this.r * Math.sin(this.yaw);
    const pos = new THREE.Vector3(px, this.y, pz);
    const bank = -Math.atan((this.speed * this.speed) / (9.81 * this.r));
    const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, this.yaw, bank, 'YXZ'));
    const vel = new THREE.Vector3(Math.sin(this.yaw) * this.speed, 0, Math.cos(this.yaw) * this.speed);
    this.skyId = sky.adopt({ type: 'gyre', pos, quat, vel });
    const p = sky.byId(this.skyId);
    if (!p) {
      this.skyId = -1;
      return false;
    }
    p.name = this.ai ? 'Gyre gunship · on station' : 'Gyre gunship · you';
    p.visual.setLights?.({ nav: false, strobe: false, beacon: true, landing: false });
    sky.control(this.skyId, this.ctrlFn);
    this.bindHost(p);
    return true;
  }

  private bindHost(p: SkyPlane): void {
    const eye = p.visual.cockpitEye;
    for (let i = 0; i < 3; i++) {
      rootSpace(GYRE_PORTS[i].muzzle, this.ports[i], eye);
      this.host.mounts[i].local.copy(this.ports[i]);
    }
    rootSpace(GYRE_TURRET, this.turret, eye);
    this.host.object = p.visual.root;
    this.host.excludeBody = p.tracked.body ?? null;
  }

  /** Take it out of the sky (an intact one vanishes; a wreck stays to burn). */
  remove(): void {
    const sky = this.ctx.skyTraffic;
    const p = this.plane();
    if (sky && p) {
      sky.control(p.id, null);
      if (!p.hit) sky.remove(p.id);
    }
    this.skyId = -1;
  }

  setCentre(ax: number, az: number, snap = false): void {
    this.tx = ax;
    this.tz = az;
    if (snap) {
      this.cx = ax;
      this.cz = az;
      this.sampleT = 0;
    }
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? Math.max(g, 0) : 0;
    } catch {
      return 0;
    }
  }

  private sampleGround(now = false): void {
    const o = this.ctx.origin.offset;
    this.gC = this.ground(this.cx - o.x, this.cz - o.z);
    const p = this.plane();
    this.gU = p ? this.ground(p.pos.x, p.pos.z) : this.gC;
    if (now) this.gU = Math.max(this.gU, this.gC);
  }

  /** The absolute height the orbit wants now. */
  targetY(): number {
    return Math.max(this.gC + this.alt, this.gU + GCFG.floor) - this.sink;
  }

  /** skyTraffic.control: the kinematic circle (every fixed step). */
  private step(p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    this.stepN++;
    this.clock += dt;
    const o = this.ctx.origin.offset;
    if ((this.sampleT -= dt) <= 0) {
      this.sampleT = 0.5;
      this.sampleGround();
    }
    // centre slews toward the wanted one; radius / altitude ease
    const dx = this.tx - this.cx, dz = this.tz - this.cz;
    const dc = Math.sqrt(dx * dx + dz * dz);
    if (dc > 0.01) {
      const mx = (this.phase === 'fall' ? 0 : GCFG.slewLock) * dt;
      const k = dc > mx ? mx / dc : 1;
      this.cx += dx * k;
      this.cz += dz * k;
    }
    const fall = this.phase === 'fall';
    if (!fall) {
      const rr = GCFG.rRate * dt;
      this.r += Math.max(-rr, Math.min(rr, this.rT - this.r));
      this.alt = this.altT;
      if (this.engOut === 1) this.sink += (GCFG.sinkPerMin / 60) * dt;
      this.speed += (GCFG.speed - this.speed) * Math.min(1, dt);
    } else {
      // the long fall: a tightening, steepening spiral onto the centre
      this.fallT += dt;
      this.r = Math.max(220, this.r * Math.exp(-dt / 7));
      this.speed = Math.min(190, this.speed + 4 * dt);
      this.fallVy = Math.min(140, 35 + 14 * this.fallT);
    }
    const yaw0 = this.yaw;
    this.yaw += (this.speed / this.r) * dt;
    if (this.yaw > TAU * 64) this.yaw -= TAU * 64;
    // wind drifts the circle downwind (a fixed offset that follows the wind)
    const w = this.ctx.env.wind;
    if (w) {
      const k = Math.min(1, dt * 0.05);
      this.wx += (w.x * GCFG.windDrift - this.wx) * k;
      this.wz += (w.z * GCFG.windDrift - this.wz) * k;
    }
    const cxl = this.cx - o.x + this.wx, czl = this.cz - o.z + this.wz;
    const px = cxl - this.r * Math.cos(this.yaw), pz = czl + this.r * Math.sin(this.yaw);
    let vy: number;
    if (fall) {
      this.y -= this.fallVy * dt;
      vy = -this.fallVy;
    } else {
      const yT = this.targetY();
      const lim = GCFG.vyMax * dt;
      const dy = Math.max(-lim, Math.min(lim, yT - this.y));
      this.y += dy;
      vy = dy / dt;
    }
    const t = b.translation(_t);
    const ex = px - t.x, ey = this.y - t.y, ez = pz - t.z;
    if (ex * ex + ey * ey + ez * ez > 400 * 400) {
      // far off the circle (spawn, a big jump): put it there
      b.setTranslation({ x: px, y: this.y, z: pz }, true);
    }
    const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
    const vx = fx * this.speed + ex * 2.5, vz = fz * this.speed + ez * 2.5;
    const vyc = vy + ey * 2.5;
    b.setLinvel({ x: vx, y: vyc, z: vz }, true);
    b.setAngvel(ZERO, true);
    const bankT = fall ? -1.05 - Math.min(0.25, this.fallT * 0.02) : -Math.atan((this.speed * this.speed) / (9.81 * this.r));
    this.bank += (bankT - this.bank) * Math.min(1, dt * 1.5);
    const pitch = Math.asin(THREE.MathUtils.clamp(vy / Math.max(30, this.speed), -0.6, 0.3));
    _e.set(-pitch, this.yaw, this.bank);
    _q.setFromEuler(_e);
    b.setRotation(_q, true);
    p.yaw = this.yaw;
    p.bank = this.bank;
    p.speed = this.speed;
    p.turn = (this.yaw - yaw0) / dt;
    p.alt = this.y;
    p.vel.set(fx * this.speed, vy, fz * this.speed);
  }

  /** World (LOCAL) position of a root-space point now. */
  worldOf(local: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const p = this.plane();
    if (!p) return out.set(0, 0, 0);
    p.visual.root.updateMatrixWorld();
    return out.copy(local).applyMatrix4(p.visual.root.matrixWorld);
  }

  /** Solve (once per fixed step) the launch direction of gun g onto the aim point led by its velocity. */
  solve(g: number, speed: number, gk: number, drag: number): boolean {
    if (!this.aimOk) return false;
    const p = this.plane();
    if (!p) return false;
    if (this.solStamp[g] === this.stepN) return this.tof[g] > 0;
    this.solStamp[g] = this.stepN;
    this.worldOf(this.ports[g], this.muzzle);
    let tof = 0;
    const iters = g === 2 ? 6 : 3;
    for (let l = 0; l < (this.aimVel.lengthSq() > 0.5 ? 3 : 1); l++) {
      _tg.copy(this.aim).addScaledVector(this.aimVel, tof);
      tof = solveBallistic(this.muzzle, p.vel, speed, gk, drag, _tg, this.sol[g], iters);
      if (tof < 0) break;
    }
    this.tof[g] = tof;
    return tof > 0;
  }

  /** Fire gun g now (from X01's custom handler or the AI): rounds into X01's pool. */
  fire(g: number, def: WeaponDef): boolean {
    const w = this.ctx.weapons;
    const p = this.plane();
    if (!w || !p || p.hit) return false;
    if (this.phase === 'down') return false;
    const pr = def.projectile;
    if (!this.solve(g, pr.speed, pr.gravity ?? 1, pr.drag ?? 0)) return false;
    const n = g === 0 ? GCFG.gatlingPerShot : 1;
    const spread = def.fire.spreadRad;
    for (let k = 0; k < n; k++) {
      _v.copy(this.sol[g]);
      if (spread > 0) {
        _v.x += (Math.random() - 0.5) * 2 * spread;
        _v.y += (Math.random() - 0.5) * 2 * spread;
        _v.z += (Math.random() - 0.5) * 2 * spread;
        _v.normalize();
      }
      w.spawnProjectile({ weapon: def, position: this.muzzle, dir: _v, inherit: p.vel, speed: pr.speed, host: this.host, exclude: p.tracked.body ?? null });
    }
    this.flashT[g] = this.clock;
    if (g === 2) {
      this.shells.push(this.clock + this.tof[2]);
      if (this.shells.length > 8) this.shells.shift();
    }
    this.onShot?.(this, g, this.muzzle, this.sol[g]);
    return true;
  }

  /** 105 mm shells still in the air (and the next one's seconds to impact, -1 none). */
  shellsInFlight(): number {
    let n = 0;
    for (const t of this.shells) if (t > this.clock) n++;
    return n;
  }

  nextImpact(): number {
    let best = -1;
    for (const t of this.shells) if (t > this.clock && (best < 0 || t - this.clock < best)) best = t - this.clock;
    return best;
  }

  /** Start the long fall (two engines out / forced). */
  startFall(): void {
    if (this.phase !== 'orbit') return;
    this.phase = 'fall';
    this.fallT = 0;
    this.fallVy = 35;
    this.tx = this.cx;
    this.tz = this.cz;
  }

  /** The plane leaves the control (200 m AGL in the fall): it falls with its momentum and crashes. */
  release(): void {
    const sky = this.ctx.skyTraffic;
    const p = this.plane();
    if (!sky || !p) return;
    this.phase = 'down';
    sky.control(p.id, null);
    sky.markHit(p);
  }

  /** AGL of the plane (natural ground under it). */
  agl(): number {
    const p = this.plane();
    return p ? p.pos.y - this.gU : 0;
  }

  /** Every engine part: torn off or burning (P03 part damage ≥ 35 %) counts as out. */
  countEnginesOut(): number {
    const p = this.plane();
    if (!p) return 0;
    const B = this.ctx.breakup;
    let n = 0;
    for (let e = 1; e <= 4; e++) {
      const info = p.visual.partByName[`engine${e}`];
      if (!info) continue;
      if (info.object.parent !== p.visual.root) n++;
      else if ((B.partDamage?.(p.tracked, info.name) ?? 0) >= 0.35) n++;
    }
    return n;
  }

  /** The aim point is LOCAL (re-cast every frame): fixed steps before the next frame must not fire at the old spot. */
  originShift(dx: number, dz: number): void {
    this.aim.x -= dx;
    this.aim.z -= dz;
  }
}
