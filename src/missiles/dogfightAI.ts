import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { JetTypeId } from '../plane/types';
import type { SkyPlane } from './AirTraffic';
import { DCFG } from '../features/dogfight/config';

/**
 * P08 · AI dogfight pilots. Pure per-plane logic, no scene / physics access beyond the body the sky traffic hands to
 * the controller:
 *  - `decide(me, w)` (10 Hz): patrol → engage → pursue (lead / lag) → guns / missile → defend (break + flares) →
 *    extend (unload + afterburner) → bail (torn structure: away from the fight) / ram (last stand). Writes the wanted
 *    flight direction, afterburner, g allowance and the fire / flare requests into the Pilot.
 *  - `flyStep(me, sp, body, dt)` (every fixed step, through `skyTraffic.control`): a kinematic jet. The velocity turns
 *    toward the wanted direction at ω = n·g / v (n ≤ the type's load factor), flight path ±45°, energy: hard turns
 *    bleed `bleedPerG·(n − 1)`, climbs / dives trade g·sin(γ), the afterburner pushes 12 m/s², dry thrust settles to
 *    cruise; speed 180–520 m/s. A hard floor 150 m over the ground with a 4 s look-ahead (an intact jet never flies into
 *    the terrain). Writes the body's rotation + velocity like P06's kinematicStep. No allocation.
 * State is ids and scalars only (floating-origin safe): positions are read live from the bodies each tick.
 */

export type DogMode = 'patrol' | 'pursue' | 'guns' | 'missile' | 'defend' | 'extend' | 'bail' | 'ram' | 'dead';

export const G = 9.81;
const DEG = Math.PI / 180;

export interface Pilot {
  /** Index in the fight's roster, sky-traffic id, team 0 red / 1 blue. */
  idx: number;
  id: number;
  team: 0 | 1;
  type: JetTypeId;
  name: string;
  skill: number;
  gMax: number;
  // ── flight state (flyStep) ──
  yaw: number;
  gam: number;
  v: number;
  bank: number;
  /** Load factor this step and the peak (log). */
  n: number;
  nPeak: number;
  /** Ground height under / ahead (absolute y), refreshed by the manager at 2 Hz. */
  floorY: number;
  // ── commands (decide → flyStep / manager) ──
  dx: number;
  dy: number;
  dz: number;
  ab: boolean;
  gCmd: number;
  wantGun: boolean;
  wantAam: boolean;
  wantFlares: boolean;
  // ── decision state ──
  mode: DogMode;
  /** Target: roster index ≥ 0, -2 = the player, -1 none. */
  tgt: number;
  tgtT: number;
  lockT: number;
  gunT: number;
  gunGap: number;
  roundAcc: number;
  aam: number;
  aamT: number;
  flares: number;
  flareT: number;
  breakT: number;
  breakSide: number;
  extend: boolean;
  patrolA: number;
  /** Nearest homing projectile chasing it (m, Infinity none) + where it is (LOCAL), set by the manager. */
  threatD: number;
  tx: number;
  ty: number;
  tz: number;
  // ── damage / fate ──
  burning: boolean;
  torn: boolean;
  standRolled: boolean;
  ramT: number;
  alive: boolean;
  /** Who hurt it last: roster index, -2 = the player, -1 unknown; and with what. */
  lastBy: number;
  lastWeapon: string;
  kills: number;
}

export function newPilot(idx: number, id: number, team: 0 | 1, type: JetTypeId, name: string, skill: number): Pilot {
  const A = DCFG.ai;
  return {
    idx, id, team, type, name, skill,
    gMax: type === 'viper' ? A.gViper : type === 'hammerhead' ? A.gHammerhead : A.gWraith,
    yaw: 0, gam: 0, v: DCFG.spawn.speed, bank: 0, n: 1, nPeak: 1, floorY: 0,
    dx: 0, dy: 0, dz: 1, ab: false, gCmd: 3, wantGun: false, wantAam: false, wantFlares: false,
    mode: 'patrol', tgt: -1, tgtT: 0, lockT: 0, gunT: 0, gunGap: 0, roundAcc: 0,
    aam: Math.round(A.aamMinCount + Math.random() * (A.aamMaxCount - A.aamMinCount)), aamT: 2 + Math.random() * 3,
    flares: A.flares, flareT: 0, breakT: 0, breakSide: 1, extend: false, patrolA: Math.random() * Math.PI * 2,
    threatD: Infinity, tx: 0, ty: 0, tz: 0,
    burning: false, torn: false, standRolled: false, ramT: 0, alive: true, lastBy: -1, lastWeapon: '', kills: 0,
  };
}

/** What decide() reads about the fight (LOCAL positions; the manager refreshes the arrays at 10 Hz). */
export interface DogWorld {
  pilots: Pilot[];
  /** 3 floats per roster index: position, velocity (LOCAL). */
  pos: Float64Array;
  vel: Float64Array;
  /** The player: in the fight, side (-1 neutral, else the team that adopted them), position, velocity (LOCAL). */
  player: { on: boolean; side: number; x: number; y: number; z: number; vx: number; vy: number; vz: number };
  /** Fight centre (LOCAL) and patrol radius. */
  cx: number;
  cy: number;
  cz: number;
  /** Guns firing right now (≤ maxShooters). */
  shooters: number;
  /** Seconds per decision tick. */
  dt: number;
}

const _f = new THREE.Vector3();
const _r = new THREE.Vector3();

function setDir(me: Pilot, x: number, y: number, z: number): void {
  const l = Math.sqrt(x * x + y * y + z * z);
  if (l < 1e-6) return;
  me.dx = x / l;
  me.dy = y / l;
  me.dz = z / l;
}

/** Forward of a pilot (from its yaw / flight path angle) into out. */
export function fwdOf(me: Pilot, out: THREE.Vector3): THREE.Vector3 {
  const c = Math.cos(me.gam);
  return out.set(Math.sin(me.yaw) * c, Math.sin(me.gam), Math.cos(me.yaw) * c);
}

/** Target position / velocity (LOCAL) into the out arrays; false when the target is gone. */
function targetOf(w: DogWorld, t: number, o: { x: number; y: number; z: number; vx: number; vy: number; vz: number }): boolean {
  if (t === -2) {
    const p = w.player;
    if (!p.on) return false;
    o.x = p.x; o.y = p.y; o.z = p.z; o.vx = p.vx; o.vy = p.vy; o.vz = p.vz;
    return true;
  }
  if (t < 0) return false;
  const q = w.pilots[t];
  if (!q || !q.alive) return false;
  const k = t * 3;
  o.x = w.pos[k]; o.y = w.pos[k + 1]; o.z = w.pos[k + 2];
  o.vx = w.vel[k]; o.vy = w.vel[k + 1]; o.vz = w.vel[k + 2];
  return true;
}
const T = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 };

/** May `me` shoot at the player? Only the team that did NOT adopt them (a neutral player is ignored). */
function playerHostile(me: Pilot, w: DogWorld): boolean {
  return w.player.on && w.player.side >= 0 && w.player.side !== me.team;
}

/** 10 Hz decision for one pilot. */
export function decide(me: Pilot, w: DogWorld): void {
  const A = DCFG.ai;
  const dt = w.dt;
  me.wantAam = false;
  me.wantFlares = false;
  me.aamT -= dt;
  me.flareT -= dt;
  me.gunGap -= dt;
  me.tgtT -= dt;
  const k = me.idx * 3;
  const mx = w.pos[k], my = w.pos[k + 1], mz = w.pos[k + 2];
  fwdOf(me, _f);

  // ── last stand: ram the attacker ──
  if (me.mode === 'ram') {
    me.ramT += dt;
    if (!targetOf(w, me.tgt, T)) {
      me.mode = 'pursue';
    } else {
      const rx = T.x - mx, ry = T.y - my, rz = T.z - mz;
      const d = Math.sqrt(rx * rx + ry * ry + rz * rz);
      const cl = Math.max(120, me.v - (T.vx * rx + T.vy * ry + T.vz * rz) / Math.max(1, d));
      const tl = Math.min(6, d / cl);
      setDir(me, T.x + T.vx * tl - mx, T.y + T.vy * tl - my, T.z + T.vz * tl - mz);
      me.ab = true;
      me.gCmd = me.gMax * 1.25;
      me.wantGun = false;
      return;
    }
  }

  // ── defend: an incoming homing projectile ──
  if (me.threatD < A.threatR && me.breakT <= 0) {
    me.breakT = A.breakS * (0.8 + 0.4 * me.skill);
    // break toward the missile's side (turn into it: the seeker overshoots)
    _r.set(-Math.cos(me.yaw), 0, Math.sin(me.yaw));
    me.breakSide = (me.tx - mx) * _r.x + (me.tz - mz) * _r.z >= 0 ? 1 : -1;
    if (me.flares > 0 && me.flareT <= 0) {
      me.wantFlares = true;
      me.flares--;
      me.flareT = A.flareGap;
    }
  }
  if (me.breakT > 0) {
    me.breakT -= dt;
    me.mode = 'defend';
    _r.set(-Math.cos(me.yaw), 0, Math.sin(me.yaw)).multiplyScalar(me.breakSide);
    setDir(me, _r.x + _f.x * 0.15, -0.45, _r.z + _f.z * 0.15);
    me.ab = false; // cool the exhaust
    me.gCmd = me.gMax;
    me.wantGun = false;
    me.lockT = 0;
    return;
  }

  // ── bail: torn structure → leave the fight (RTB heading = away from the centre) ──
  if (me.torn) {
    me.mode = 'bail';
    setDir(me, mx - w.cx, 0, mz - w.cz);
    me.dy = -0.05;
    me.ab = true;
    me.gCmd = 2.5;
    me.wantGun = false;
    return;
  }

  // ── energy: too slow → extend ──
  if (me.v < A.extendBelow) me.extend = true;
  else if (me.v > A.extendTo) me.extend = false;

  // ── target selection (1 Hz) ──
  if (me.tgtT <= 0 || (me.tgt >= 0 && !w.pilots[me.tgt]?.alive) || (me.tgt === -2 && !playerHostile(me, w))) {
    me.tgtT = 1 + Math.random() * 0.4;
    let best = -1, bs = A.engageR;
    for (const q of w.pilots) {
      if (!q.alive || q.team === me.team) continue;
      const j = q.idx * 3;
      const rx = w.pos[j] - mx, ry = w.pos[j + 1] - my, rz = w.pos[j + 2] - mz;
      const d = Math.sqrt(rx * rx + ry * ry + rz * rz);
      // pointing at me: it is the threat
      const qc = Math.cos(q.gam);
      const at = -(Math.sin(q.yaw) * qc * rx + Math.sin(q.gam) * ry + Math.cos(q.yaw) * qc * rz) / Math.max(1, d);
      let s = at > 0.8 ? d * 0.7 : d;
      if (q.idx === me.tgt) s *= 0.85; // stick with it
      if (s < bs) {
        bs = s;
        best = q.idx;
      }
    }
    if (playerHostile(me, w)) {
      const p = w.player;
      const d = Math.sqrt((p.x - mx) ** 2 + (p.y - my) ** 2 + (p.z - mz) ** 2) / A.playerWeight;
      if (d < bs) best = -2;
    }
    if (best !== me.tgt) me.lockT = 0;
    me.tgt = best;
  }

  if (!targetOf(w, me.tgt, T)) {
    // ── patrol: a wide circle around the fight centre ──
    me.mode = 'patrol';
    me.tgt = -1;
    me.patrolA += dt * 0.06;
    const R = 2600;
    setDir(me, w.cx + Math.sin(me.patrolA) * R - mx, (w.cy - my) * 0.3, w.cz + Math.cos(me.patrolA) * R - mz);
    me.ab = false;
    me.gCmd = 3;
    me.wantGun = false;
    me.lockT = 0;
    return;
  }

  const rx = T.x - mx, ry = T.y - my, rz = T.z - mz;
  const dist = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1;
  const lx = rx / dist, ly = ry / dist, lz = rz / dist;
  const cosOff = _f.x * lx + _f.y * ly + _f.z * lz;
  const offDeg = Math.acos(THREE.MathUtils.clamp(cosOff, -1, 1)) / DEG;
  const myvx = _f.x * me.v, myvy = _f.y * me.v, myvz = _f.z * me.v;
  const closure = (myvx - T.vx) * lx + (myvy - T.vy) * ly + (myvz - T.vz) * lz;

  // extend: unload, light the burner, run (unless the shot is right there)
  if (me.extend && !(dist < A.gunR && offDeg < 15)) {
    me.mode = 'extend';
    setDir(me, _f.x, -0.12, _f.z);
    me.ab = true;
    me.gCmd = 1.5;
    me.wantGun = false;
    return;
  }

  me.mode = 'pursue';
  // gun solution: where the rounds meet it
  const vRound = 1050 + me.v;
  const tof = dist / vRound;
  const gx = T.x + T.vx * tof - mx, gy = T.y + T.vy * tof - my + 0.5 * G * tof * tof, gz = T.z + T.vz * tof - mz;
  const gl = Math.sqrt(gx * gx + gy * gy + gz * gz) || 1;
  const gunDeg = Math.acos(THREE.MathUtils.clamp((_f.x * gx + _f.y * gy + _f.z * gz) / gl, -1, 1)) / DEG;

  // steering: lead pursuit (pull the nose ahead of it), lag when overshooting
  const tv = Math.sqrt(T.vx * T.vx + T.vy * T.vy + T.vz * T.vz) || 1;
  const crossCos = (_f.x * T.vx + _f.y * T.vy + _f.z * T.vz) / tv;
  if (dist < A.lagR && crossCos < Math.cos(A.lagDeg * DEG) && closure > 40) {
    // overshooting: lag pursuit (aim behind it, keep the turn circle outside its)
    setDir(me, T.x - T.vx * 0.9 - mx, T.y - T.vy * 0.9 - my, T.z - T.vz * 0.9 - mz);
  } else if (dist < 1600) {
    setDir(me, gx, gy, gz);
  } else {
    const tl = THREE.MathUtils.clamp(dist / Math.max(150, closure), 0, 4) * 0.45;
    setDir(me, T.x + T.vx * tl - mx, T.y + T.vy * tl - my, T.z + T.vz * tl - mz);
  }
  me.ab = dist > 2500 || me.v < 300;
  me.gCmd = me.gMax * (0.72 + 0.28 * me.skill);

  // guns: inside 900 m, the pipper within 6°: 0.8 s bursts
  if (me.gunT <= 0 && me.gunGap <= 0 && dist < A.gunR && gunDeg < A.gunDeg && w.shooters < A.maxShooters) {
    me.gunT = A.burstS;
    me.gunGap = A.burstS + A.burstGapMin + Math.random() * (A.burstGapMax - A.burstGapMin);
    w.shooters++;
  }
  if (me.gunT > 0) me.mode = 'guns';
  me.wantGun = me.gunT > 0;

  // missiles: 2–6 km, within 20°, a 1.0–1.6 s lock (skill)
  if (me.aam > 0 && me.aamT <= 0 && dist > A.aamMin && dist < A.aamMax && offDeg < A.aamDeg) {
    me.lockT += dt;
    me.mode = 'missile';
    const need = A.lockBad + (A.lockGood - A.lockBad) * me.skill;
    if (me.lockT >= need) {
      me.wantAam = true;
      me.aam--;
      me.aamT = A.aamGap;
      me.lockT = 0;
    }
  } else me.lockT = Math.max(0, me.lockT - dt * 0.5);
}

const _ft: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _vel = new THREE.Vector3();
const ZERO: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };

/** One fixed step of a fighter (skyTraffic.control). */
export function flyStep(me: Pilot, sp: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
  if (dt <= 0) return;
  const A = DCFG.ai;
  const t = b.translation(_ft);
  let dx = me.dx, dy = me.dy, dz = me.dz;
  // ── the floor: 150 m over the ground, looking ahead along the sink ──
  const vy0 = Math.sin(me.gam) * me.v;
  const floor = me.floorY + A.floor;
  const pred = t.y + Math.min(0, vy0) * A.floorLook;
  // (a burning jet ramming its attacker is past caring: no floor)
  if (me.mode !== 'ram' && (pred < floor + 120 || t.y < floor + 60)) {
    const urgency = THREE.MathUtils.clamp((floor + 120 - pred) / 300, 0, 1);
    const hl = Math.sqrt(dx * dx + dz * dz) || 1;
    // keep the heading wish, pull the nose up (hard when it is close)
    const up = 0.15 + 0.85 * urgency;
    dx = (dx / hl) * (1 - up);
    dz = (dz / hl) * (1 - up);
    dy = Math.max(dy, up);
  }
  // ── flight path limit ±45° ──
  const pm = A.pitchMax * DEG;
  let hl = Math.sqrt(dx * dx + dz * dz);
  if (hl < 1e-4) {
    dx = Math.sin(me.yaw) * 1e-3;
    dz = Math.cos(me.yaw) * 1e-3;
    hl = 1e-3;
  }
  let pitch = Math.atan2(dy, hl);
  if (pitch > pm) pitch = pm;
  else if (pitch < -pm) pitch = -pm;
  const cp = Math.cos(pitch);
  dx = (dx / hl) * cp;
  dz = (dz / hl) * cp;
  dy = Math.sin(pitch);
  // ── turn the velocity toward it at ω = n·g / v ──
  const cg = Math.cos(me.gam);
  const cx = Math.sin(me.yaw) * cg, cy = Math.sin(me.gam), cz = Math.cos(me.yaw) * cg;
  let dot = cx * dx + cy * dy + cz * dz;
  if (dot > 1) dot = 1;
  else if (dot < -1) dot = -1;
  let ang = Math.acos(dot);
  if (ang > 3.1) {
    // straight behind: pick a side (a level turn to the right)
    dx = cx * 0.2 - Math.cos(me.yaw);
    dz = cz * 0.2 + Math.sin(me.yaw);
    dy = cy * 0.2;
    const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
    dx /= l;
    dy /= l;
    dz /= l;
    ang = Math.acos(THREE.MathUtils.clamp(cx * dx + cy * dy + cz * dz, -1, 1));
  }
  const gAllow = Math.max(1.2, Math.min(me.gCmd, me.gMax * 1.3));
  const omega = (gAllow * G) / Math.max(60, me.v);
  const step = Math.min(ang, omega * dt);
  let nx = cx, ny = cy, nz = cz;
  if (ang > 1e-5) {
    const s = Math.sin(ang);
    const a = Math.sin(ang - step) / s, c = Math.sin(step) / s;
    nx = cx * a + dx * c;
    ny = cy * a + dy * c;
    nz = cz * a + dz * c;
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= l;
    ny /= l;
    nz /= l;
  }
  const newGam = Math.asin(THREE.MathUtils.clamp(ny, -Math.sin(pm), Math.sin(pm)));
  const newYaw = Math.atan2(nx, nz);
  let dyaw = newYaw - me.yaw;
  dyaw = Math.atan2(Math.sin(dyaw), Math.cos(dyaw));
  const yawRate = dyaw / dt;
  me.yaw = newYaw;
  me.gam = newGam;
  // load factor: the turn rate it flew + gravity's share
  const n = Math.max(1, ((step / dt) * me.v) / G + Math.cos(newGam) * 0.25);
  me.n = n;
  if (n > me.nPeak) me.nPeak = n;
  // ── energy ──
  let a = -A.bleedPerG * (n - 1) - G * Math.sin(newGam);
  if (me.ab) a += A.abAccel;
  else a += me.v < A.vCruise ? A.dryAccel : -A.dryAccel;
  me.v = THREE.MathUtils.clamp(me.v + a * dt, A.vMin, A.vMax);
  // ── bank into the turn (Euler z, YXZ: a left turn = toward +X = negative z) ──
  const bankT = THREE.MathUtils.clamp(-Math.atan((yawRate * me.v) / G), -1.45, 1.45);
  me.bank += (bankT - me.bank) * Math.min(1, dt * 5);
  _e.set(-newGam, newYaw, me.bank);
  _q.setFromEuler(_e);
  b.setRotation(_q, true);
  b.setAngvel(ZERO, true);
  _vel.set(nx * me.v, ny * me.v, nz * me.v);
  b.setLinvel(_vel, true);
  sp.yaw = newYaw;
  sp.speed = me.v;
  sp.bank = me.bank;
  sp.turn = yawRate;
  sp.alt = t.y;
  sp.vel.copy(_vel);
}
