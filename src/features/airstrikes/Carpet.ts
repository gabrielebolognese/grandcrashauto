import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { CONFIG } from '../../config';
import { naturalHeightAbs } from '../../missiles/ground';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { WeaponDef } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { ACFG } from './config';
import type { StrikeSound } from './sound';
import { DEG, groundAt, playerAt, type DangerFlash } from './util';
import { len2, len3 } from '../../core/math';

/**
 * X05 · CARPET BOMBING. P06's Stormcrow bomber is not in the game yet, so a flight of three Hammerheads (P01 jets as
 * P04 sky planes: `skyTraffic.adopt` + `control`) screams in low along your line and lays three sticks of bombs that
 * walk the explosions from its start to its end. Everything is analytic: the jets fly a straight line at a fixed
 * height (450 m over the highest ground of the run) and speed, every bomb is released where its fall (X01 `dropped`,
 * no drag) lands it on its point of the line. Bombs are X01 projectiles (merge ring: ≤ 8 fireballs / 0.25 s, every
 * one still damages). Without sky traffic the bombs still fall (an unseen flight). Anchors ABSOLUTE.
 * TODO(P06): call the bomber's run (`ctx.features.bomber.run`) when it exists (the duck-typed hook below does).
 */

export const CARPET_BOMB: WeaponDef = {
  id: 'carpetBomb', name: 'Carpet bomb', icon: '💣', hosts: [], category: 'air',
  fire: { mode: 'semi', rate: 1, spreadRad: 0 }, alt: 'none', mag: 1, reloadS: 0,
  projectile: { kind: 'dropped', speed: 1, gravity: 1, drag: 0, life: 40, model: 'bomb', persist: true },
  hit: { kind: 'explosion', radius: 16, impulse: 26000, fx: 'big', dp: 520, merge: 12 },
  color: 0xffc290, sound: 'none', blurb: 'A stick of bombs from the carpet-bombing flight (airstrikes).',
};

interface Bomb {
  /** Game-clock release time and its jet. */
  t: number;
  jet: number;
  /** ABSOLUTE impact point, LOCAL ground y there; the fall time. */
  ax: number;
  az: number;
  gy: number;
  tf: number;
  done: boolean;
}

interface Jet {
  id: number;
  side: number;
  back: number;
  /** The jet's own clock (fixed steps of its control callback). */
  t: number;
  ctrl: ((p: SkyPlane, b: RAPIER_T.RigidBody, dt: number) => void) | null;
  live: boolean;
  released: boolean;
}

export interface CarpetRun {
  id: number;
  name: string;
  /** ABSOLUTE A (start of the line), unit direction, length, the right-hand vector. */
  ax: number;
  az: number;
  dx: number;
  dz: number;
  rx: number;
  rz: number;
  len: number;
  /** Flight height (LOCAL y), speed, and the lead's along-line position (m from A) at t0. */
  alt: number;
  v: number;
  s0: number;
  t0: number;
  bombs: Bomb[];
  jets: Jet[];
  next: number;
  firstImpact: number;
  lastImpact: number;
  close: boolean;
  /** Pull-up starts (game clock) and the end of the run. */
  climbT: number;
  endT: number;
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _me = new THREE.Vector3();
const _rt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };

export class Carpet {
  clock = 0;
  private runs: CarpetRun[] = [];
  private seq = 0;
  last: CarpetRun | null = null;
  fired = 0;
  log: { name: string; bombs: number; impactsAlong: number[] } | null = null;
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext, private sound: StrikeSound, private danger: DangerFlash) {}

  init(): void {
    (this.ctx.weapons as Weapons | undefined)?.registerWeapon(CARPET_BOMB);
    this.offs.push(this.ctx.events.on('weaponHit', (e) => this.onHit(e.weapon, e.position)));
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.cancel();
  }

  get active(): number {
    return this.runs.length;
  }

  /**
   * A carpet run down an ABSOLUTE line from (ax, az) along compass heading `hdg` (deg) for `len` m. Report text.
   */
  call(o: { ax: number; az: number; hdg: number; len?: number; name: string }): string {
    const { ctx } = this;
    const C = ACFG.carpet;
    // TODO(P06): the real bomber's run takes over when it exists
    const bomber = (ctx.features as unknown as Record<string, { run?: (o: { ax: number; az: number; heading: number; length: number; name: string }) => string } | undefined>).bomber;
    if (bomber?.run) return bomber.run({ ax: o.ax, az: o.az, heading: o.hdg, length: o.len ?? C.length, name: o.name });
    const w = ctx.weapons as Weapons | undefined;
    if (!w) return 'error: the weapon system is off (the bombs are X01 projectiles)';
    if (this.runs.length >= 2) return 'error: two carpet runs are already in the air (strike cancel)';
    const len = THREE.MathUtils.clamp(o.len ?? C.length, C.minLength, C.maxLength);
    const dx = Math.sin(o.hdg * DEG), dz = -Math.cos(o.hdg * DEG);
    // right-hand vector (looking along d): (−dz, dx)
    const rx = -dz, rz = dx;
    const v = C.speed;
    const g = Math.abs(CONFIG.physics.gravity);
    // the run's height: over the highest natural ground of the whole flight path (the approach + the line)
    let hi = -Infinity;
    const pre = C.approach + v * 9;
    for (let k = 0; k <= 24; k++) {
      const s = -pre + ((len + pre) * k) / 24;
      hi = Math.max(hi, naturalHeightAbs(o.ax + dx * s, o.az + dz * s));
    }
    const off = ctx.origin.offset;
    const n = THREE.MathUtils.clamp(Math.round(len / Math.max(5, C.spacing)), 6, C.maxBombs);
    const nj = THREE.MathUtils.clamp(Math.round(C.jets), 1, 3);
    hi = Math.max(hi, CONFIG.world.waterLevel, groundAt(ctx, o.ax - off.x, o.az - off.z));
    const alt = hi + C.alt;
    const run: CarpetRun = {
      id: ++this.seq, name: o.name, ax: o.ax, az: o.az, dx, dz, rx, rz, len, alt, v, s0: 0, t0: this.clock, bombs: [], jets: [], next: 0,
      firstImpact: 0, lastImpact: 0, close: false, climbT: 0, endT: 0,
    };
    // jets: lead in the middle, wingmen behind on each side (a vic)
    for (let j = 0; j < nj; j++) {
      const side = j === 0 ? 0 : (j === 1 ? -1 : 1) * C.wingOffset;
      const back = j === 0 ? 0 : C.wingBack;
      run.jets.push({ id: -1, side, back, t: 0, ctrl: null, live: false, released: false });
    }
    // bombs: walking from A to B, the jets taking turns (each on its own lateral line)
    let tfMax = 0;
    for (let k = 0; k < n; k++) {
      const s = n > 1 ? (len * k) / (n - 1) : 0;
      const jet = k % nj;
      const J = run.jets[jet];
      const ax = o.ax + dx * s + rx * J.side, az = o.az + dz * s + rz * J.side;
      const gy = Math.max(CONFIG.world.waterLevel, groundAt(ctx, ax - off.x, az - off.z));
      // fall from alt − 5 (clear of the jet's colliders) with 2.5 m/s down at release: h = 2.5 t + ½ g t²
      const h = Math.max(5, alt - 5 - gy);
      const tf = (-2.5 + Math.sqrt(6.25 + 2 * g * h)) / g;
      tfMax = Math.max(tfMax, tf);
      run.bombs.push({ t: 0, jet, ax, az, gy, tf, done: false });
    }
    // the lead starts `approach` m before the earliest release point
    run.s0 = -(C.approach + v * tfMax);
    for (let k = 0; k < run.bombs.length; k++) {
      const b = run.bombs[k];
      const s = n > 1 ? (len * k) / (n - 1) : 0;
      const J = run.jets[b.jet];
      // jet j's along = s0 − back + v (t − t0); released where it is v·tf before its impact point
      b.t = run.t0 + (s - v * b.tf - run.s0 + J.back) / v;
    }
    run.bombs.sort((a, b) => a.t - b.t);
    run.firstImpact = Infinity;
    run.lastImpact = 0;
    for (const b of run.bombs) {
      run.firstImpact = Math.min(run.firstImpact, b.t + b.tf);
      run.lastImpact = Math.max(run.lastImpact, b.t + b.tf);
    }
    const lastRel = run.bombs[run.bombs.length - 1].t;
    run.climbT = lastRel + 1.5;
    run.endT = Math.max(run.lastImpact + 1, lastRel + 9);
    this.runs.push(run);
    this.last = run;
    this.fired += n;
    this.spawnJets(run);
    // DANGER CLOSE: any impact within 60 m of you
    if (playerAt(ctx, _me)) {
      for (const b of run.bombs) if (len2(b.ax - off.x - _me.x, b.az - off.z - _me.z) < ACFG.dangerClose) {
        run.close = true;
        break;
      }
      if (run.close) this.danger.flash();
    }
    // the roar of the flight passing the camera
    const cam = ctx.engine.camera.position;
    const sx = run.ax + dx * run.s0 - off.x, sz = run.az + dz * run.s0 - off.z;
    const along = (cam.x - sx) * dx + (cam.z - sz) * dz;
    const tPass = Math.max(0.5, along / v);
    const lat = len2(cam.x - sx - dx * along, cam.z - sz - dz * along);
    this.sound.pass(tPass, len2(lat, alt - cam.y), true);
    this.log = { name: o.name, bombs: n, impactsAlong: [] };
    const eta = Math.round(run.firstImpact - this.clock);
    ctx.events.emit('toast', { text: `✈ Carpet bombing · ${nj} jets inbound · ${n} bombs on ${o.name}${run.close ? ' · ⚠ DANGER CLOSE' : ''}`, ms: 2400 });
    return `✈ carpet run on ${o.name}: ${nj} Hammerheads at ${Math.round(alt - hi)} m, ${Math.round(v * 3.6)} km/h, heading ${Math.round(o.hdg)}°, ${n} bombs walking ${Math.round(len)} m · first impact in ≈ ${eta} s, last in ≈ ${Math.round(run.lastImpact - this.clock)} s${run.close ? ' · DANGER CLOSE' : ''} (P06's bomber replaces the flight later)`;
  }

  /** Stop the releases still to come (bombs already falling land; the jets fly home). */
  cancel(): number {
    const n = this.runs.length;
    for (const r of this.runs) {
      for (const b of r.bombs) b.done = true;
      this.releaseJets(r);
    }
    this.runs.length = 0;
    this.last = null;
    return n;
  }

  /** LOCAL position of jet j of run r at its along-line time t (game clock), with the pull-up after the run. */
  private jetPos(r: CarpetRun, J: Jet, t: number, out: THREE.Vector3): THREE.Vector3 {
    const off = this.ctx.origin.offset;
    const s = r.s0 - J.back + r.v * (t - r.t0);
    out.set(r.ax + r.dx * s + r.rx * J.side - off.x, r.alt, r.az + r.dz * s + r.rz * J.side - off.z);
    const c = t - r.climbT;
    if (c > 0) out.y += c * c * 7;
    return out;
  }

  /** The flight: adopted sky planes flown on the analytic line (one adopt per frame: no hitch). */
  private spawnJets(r: CarpetRun): void {
    const sky = this.ctx.skyTraffic;
    if (!sky) return;
    let j = 0;
    const next = (): boolean => {
      if (!this.runs.includes(r) || j >= r.jets.length) return true;
      const J = r.jets[j++];
      const t = this.clock;
      this.jetPos(r, J, t, _p);
      _v.set(r.dx * r.v, 0, r.dz * r.v);
      _e.set(0, Math.atan2(r.dx, r.dz), 0);
      _q.setFromEuler(_e);
      try {
        J.id = sky.adopt({ type: 'hammerhead', pos: _p, quat: _q, vel: _v });
      } catch {
        J.id = -1;
      }
      if (J.id >= 0) {
        J.t = t;
        J.ctrl = (p, b, dt) => this.fly(r, J, p, b, dt);
        J.live = sky.control(J.id, J.ctrl);
      }
      return j >= r.jets.length;
    };
    this.ctx.tasks.enqueue('airstrikes', () => next());
  }

  /** Every fixed step of an adopted jet: velocity takes it exactly onto the line; nose along it, a little bank on the pull-up. */
  private fly(r: CarpetRun, J: Jet, p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    J.t += dt;
    this.jetPos(r, J, J.t + dt, _p);
    const tr = b.translation(_rt);
    _v.set((_p.x - tr.x) / dt, (_p.y - tr.y) / dt, (_p.z - tr.z) / dt);
    if (_v.lengthSq() > 640000) _v.setLength(800);
    b.setLinvel(_v, true);
    _d.set(0, 0, 0);
    b.setAngvel(_d, true);
    const yaw = Math.atan2(r.dx, r.dz);
    const sp = _v.length() || 1;
    const pitch = Math.asin(THREE.MathUtils.clamp(_v.y / sp, -1, 1));
    const c = J.t - r.climbT;
    const roll = c > 0 ? Math.min(0.5, c * 0.25) * (J.side >= 0 ? 1 : -1) : 0;
    _e.set(-pitch, yaw, roll);
    _q.setFromEuler(_e);
    b.setRotation(_q, true);
    p.vel.copy(_v);
    p.yaw = yaw;
    p.speed = sp;
    try {
      p.visual.setControls({ elevator: c > 0 ? 0.5 : 0, aileron: 0, rudder: 0, flaps: 0, gear: 0 });
    } catch {
      /* disposed */
    }
  }

  private releaseJets(r: CarpetRun): void {
    const sky = this.ctx.skyTraffic;
    for (const J of r.jets) {
      if (J.id >= 0 && !J.released) sky?.control(J.id, null);
      J.released = true;
    }
  }

  update(dt: number): void {
    this.clock += dt;
    if (!this.runs.length) return;
    const w = this.ctx.weapons as Weapons | undefined;
    const sky = this.ctx.skyTraffic;
    const off = this.ctx.origin.offset;
    for (let k = this.runs.length - 1; k >= 0; k--) {
      const r = this.runs[k];
      while (r.next < r.bombs.length && r.bombs[r.next].t <= this.clock) {
        const b = r.bombs[r.next++];
        if (b.done) continue;
        b.done = true;
        const J = r.jets[b.jet];
        // a jet shot down drops nothing more
        if (J.id >= 0) {
          const sp = sky?.byId(J.id);
          if (!sp || sp.hit || sp.gone) continue;
        }
        if (!w) continue;
        this.jetPos(r, J, b.t, _p);
        _p.y -= 5;
        _d.set(0, -1, 0);
        _v.set(r.dx * r.v, 0, r.dz * r.v);
        w.spawnProjectile({ weapon: CARPET_BOMB, position: _p, dir: _d, inherit: _v, speed: 1 });
        if (r.next % 4 === 1) {
          _p.set(b.ax - off.x, b.gy, b.az - off.z);
          this.sound.whistle(_p, b.tf);
        }
      }
      if (this.clock >= r.climbT + 6) this.releaseJets(r);
      if (this.clock >= r.endT) {
        this.releaseJets(r);
        this.runs.splice(k, 1);
        if (this.last === r) this.last = null;
        this.ctx.events.emit('toast', { text: `✅ Carpet run complete · ${r.name}`, ms: 1600 });
      }
    }
  }

  private onHit(weapon: string, pos: THREE.Vector3): void {
    if (weapon !== CARPET_BOMB.id) return;
    const r = this.last;
    const off = this.ctx.origin.offset;
    if (r && this.log && this.log.impactsAlong.length < 64) {
      this.log.impactsAlong.push(Math.round((pos.x + off.x - r.ax) * r.dx + (pos.z + off.z - r.az) * r.dz));
    }
    if (playerAt(this.ctx, _me) && len3(_me.x - pos.x, _me.y - pos.y, _me.z - pos.z) < ACFG.dangerClose) this.danger.flash(0.8);
  }

  /** STRIKE CAM: the ABSOLUTE point the walk is at now (x, z; y = seconds to the next impact, < 0 = before the first). */
  walkAt(r: CarpetRun, out: THREE.Vector3): boolean {
    let best: Bomb | null = null;
    for (const b of r.bombs) {
      const ti = b.t + b.tf;
      if (ti < this.clock - 0.4) continue;
      if (!best || ti < best.t + best.tf) best = b;
    }
    if (!best) return false;
    out.set(best.ax, best.t + best.tf - this.clock, best.az);
    return true;
  }

  /** STRIKE CAM: the lead jet's LOCAL position now. */
  leadAt(r: CarpetRun, out: THREE.Vector3): void {
    this.jetPos(r, r.jets[0], this.clock, out);
  }

  info(): { runs: number; bombsLeft: number } {
    let left = 0;
    for (const r of this.runs) for (const b of r.bombs) if (!b.done) left++;
    return { runs: this.runs.length, bombsLeft: left };
  }
}
