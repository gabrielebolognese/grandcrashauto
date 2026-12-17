import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { reportError } from '../../core/debugOverlay';
import type { JetTypeId } from '../../plane/types';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { SkyCtrl } from '../../missiles/skyTraffic';
import { naturalHeightAbs } from '../../missiles/ground';
import { flyStep, fwdOf, newPilot, G, type Pilot } from '../../missiles/dogfightAI';
import { DCFG } from '../dogfight/config';
import { CANNON_OF } from '../jetweapons/defs';
import { playerSource } from '../weapons/targets';
import type { WeaponHost, WeaponMount, WeaponTarget } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { SCFG } from './config';
import { nearestPart, type Raid } from './Raid';
import type { Sprites } from './Sprites';
import { PLAYER_KEY, type RaidTarget } from './targets';

/**
 * T7-N09-b · NIGHT FIGHTERS: P08-style pairs (lead + wingman) defending the raided city. Each jet is a P04 sky plane
 * (`skyTraffic.adopt` + `pin` + `control`) flown by P08's kinematic `flyStep`; the decisions are ours (10 Hz):
 *  - bombers: the coned one first (the searchlights show the way), approached from BELOW and behind (the blind spot
 *    under the belly), then a gun pass upward into it and a break away. Rounds are real X01 cannon rounds (tracers,
 *    they hit real bombers); impostor bombers take the burst's analytic hits (stream HP). The bombers' gunners fire
 *    back (tracer streams in X01's batch, a small chance per second to wound the fighter for real).
 *  - the player flying over the raid (plane / heli / hero): guns with lead + one heat-seeker per jet (toast warning).
 *  - nothing to hunt: the pair patrols a wide circle under the stream height, the wingman on the lead's wing.
 * Exhaust glows + nav lights go into the raid's sprite batch (1 draw, no lights). They are kept out of the raid's
 * target list (the flak and lights leave them alone). Phones: off by default (god toggle / `raid fighters on`).
 */

interface NF extends Pilot {
  host: WeaponHost;
  ctrl: SkyCtrl;
  cannon: string;
  rate: number;
  floorT: number;
  pair: number;
  wing: boolean;
  /** Target: raid target key, or NONE. */
  tKey: number;
  /** Bomber gunners: next return burst (s), aim error accrual. */
  retT: number;
  dead: boolean;
  passT: number;
  abShown: boolean;
}

const NONE = -999;
const MAX = 8;
const TYPES: JetTypeId[] = ['wraith', 'viper'];

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const FIRE_DIR = { dir: new THREE.Vector3() };
const FIRE_TGT: { target?: WeaponTarget } = {};

/** A return-fire tracer (LOCAL start, unit dir, speed, age). */
const TR_CAP = 64;

export class NightFighters {
  readonly list: NF[] = [];
  active = false;
  /** Raid-wide stats. */
  kills = 0;
  lost = 0;
  rounds = 0;
  missiles = 0;
  private decT = 0;
  private pinT = 0;
  private toastT = 0;
  private playerTgt: WeaponTarget | null = null;
  private tmpTargets: WeaponTarget[] = [];
  private tr = new Float32Array(TR_CAP * 8);
  private ntr = 0;
  private off: (() => void) | null = null;
  private lastNow = -1;

  constructor(private ctx: GameContext, private raid: Raid) {}

  init(): void {
    const W = this.ctx.weapons as unknown as Weapons | undefined;
    if (W?.addRenderHook) {
      this.off = W.addRenderHook((t, now) => {
        const dt = this.lastNow < 0 ? 0 : Math.max(0, Math.min(0.1, now - this.lastNow));
        this.lastNow = now;
        this.renderTracers(t, dt);
      });
    }
  }

  /** Fighters by default for this machine (phones: none unless asked). */
  static wanted(ctx: GameContext): number {
    if (!SCFG.fighters) return 0;
    return ctx.quality.isMobile || ctx.quality.level === 'low' ? SCFG.fighterPairsLow : SCFG.fighterPairs;
  }

  owns(id: number): boolean {
    for (let i = 0; i < this.list.length; i++) if (this.list[i].id === id && !this.list[i].dead) return true;
    return false;
  }

  get alive(): number {
    let n = 0;
    for (const f of this.list) if (!f.dead) n++;
    return n;
  }

  // ───────────────────────────── spawn / end ─────────────────────────────
  /** Launch `pairs` pairs around the raid centre (ABSOLUTE), climbing in from 4 km out. Report text. */
  launch(pairs: number): string {
    const ctx = this.ctx;
    const sky = ctx.skyTraffic;
    if (!sky) return 'error: no sky traffic for night fighters';
    if (!ctx.weapons) return 'error: no weapon system';
    const R = this.raid;
    const want = Math.max(1, Math.min(MAX / 2, Math.round(pairs)));
    let have = 0;
    for (const f of this.list) if (!f.dead) have++;
    const add = Math.max(0, Math.min(MAX - have, want * 2));
    if (!add) return `🌙 ${have} night fighters already up`;
    this.active = true;
    const slots: { ax: number; az: number; y: number; yaw: number; type: JetTypeId; pair: number; wing: boolean }[] = [];
    const a0 = Math.random() * Math.PI * 2;
    const pair0 = this.list.length ? Math.max(...this.list.map((f) => f.pair)) + 1 : 0;
    for (let k = 0; k < add / 2; k++) {
      const a = a0 + (k / Math.max(1, add / 2)) * Math.PI * 2;
      const r = R.R + 2600;
      const ax = R.ax + Math.cos(a) * r, az = R.az + Math.sin(a) * r;
      // heading: across the centre (a tangent-ish line so they swing in)
      const yaw = Math.atan2(R.ax - ax, R.az - az) + 0.5;
      const type = TYPES[(pair0 + k) % TYPES.length];
      const y = R.gy + SCFG.streamAlt - 500;
      slots.push({ ax, az, y, yaw, type, pair: pair0 + k, wing: false });
      const rx = -Math.cos(yaw), rz = Math.sin(yaw);
      slots.push({ ax: ax - Math.sin(yaw) * 140 + rx * 110, az: az - Math.cos(yaw) * 140 + rz * 110, y: y - 30, yaw, type, pair: pair0 + k, wing: true });
    }
    let k = 0;
    ctx.tasks.enqueue('searchlight.fighters', () => {
      if (!this.active) return true;
      const s = slots[k++];
      if (s) this.spawnOne(s.type, s.ax, s.y, s.az, s.yaw, s.pair, s.wing);
      return k >= slots.length;
    });
    return `🌙 ${add} night fighters scrambled (${add / 2} pair${add > 2 ? 's' : ''}) · they hunt the coned bombers${SCFG.fighterHunt ? ' and you' : ''}`;
  }

  private spawnOne(type: JetTypeId, ax: number, y: number, az: number, yaw: number, pair: number, wing: boolean): void {
    const ctx = this.ctx;
    const sky = ctx.skyTraffic;
    if (!sky) return;
    const off = ctx.origin.offset;
    const ground = Math.max(0, naturalHeightAbs(ax, az));
    _p.set(ax - off.x, Math.max(y, ground + DCFG.ai.floor + 300), az - off.z);
    const v = 240;
    _vel.set(Math.sin(yaw) * v, 0, Math.cos(yaw) * v);
    _e.set(0, yaw, 0);
    _q.setFromEuler(_e);
    let id = -1;
    try {
      id = sky.adopt({ type, pos: _p, quat: _q, vel: _vel });
    } catch (err) {
      reportError('[searchlight] night fighter adopt failed', err);
      return;
    }
    if (id < 0) return;
    sky.pin(id, 30);
    const sp = sky.byId(id);
    if (!sp) return;
    const name = `Night fighter ${pair + 1}${wing ? 'B' : 'A'}`;
    sp.name = name;
    const f = newPilot(this.list.length, id, 0, type, name, 0.55 + Math.random() * 0.4) as NF;
    f.yaw = yaw;
    f.gam = 0;
    f.v = v;
    f.floorY = ground;
    f.dx = Math.sin(yaw);
    f.dz = Math.cos(yaw);
    f.cannon = CANNON_OF[type];
    const gdef = ctx.weapons?.defs?.find((d) => d.id === f.cannon);
    f.rate = (gdef?.fire.rate ?? 30) / DCFG.ai.rateDiv;
    f.floorT = Math.random() * 0.5;
    f.pair = pair;
    f.wing = wing;
    f.tKey = NONE;
    f.retT = 1 + Math.random();
    f.dead = false;
    f.passT = 0;
    f.abShown = false;
    f.aam = 1;
    f.aamT = 6 + Math.random() * 6;
    f.host = this.makeHost(f, sp);
    f.ctrl = (p, b, dt) => this.control(f, p, b, dt);
    if (!sky.control(id, f.ctrl)) {
      sky.remove(id);
      return;
    }
    this.list.push(f);
  }

  private makeHost(f: NF, sp: SkyPlane): WeaponHost {
    const vis = sp.visual;
    const mounts: WeaponMount[] = [];
    for (const h of vis.hardpoints ?? []) mounts.push({ name: h.name, local: h.local.clone(), dir: new THREE.Vector3(0, 0, 1), store: h.store });
    if (!mounts.length) {
      const s = vis.dims.span;
      mounts.push({ name: 'gun', local: new THREE.Vector3(0, 0, vis.dims.length * 0.4), dir: new THREE.Vector3(0, 0, 1) });
      mounts.push({ name: 'pod0', local: new THREE.Vector3(s * 0.3, -0.4, 0), dir: new THREE.Vector3(0, 0, 1), store: 'aam' });
    }
    const sky = this.ctx.skyTraffic;
    return {
      id: `searchlight.nf${f.id}`, kind: 'ai', team: 'raid', object: vis.root, mounts, aim: 'boresight',
      velocity: (out) => {
        const q = sky?.byId(f.id);
        return q ? out.copy(q.vel) : out.set(0, 0, 0);
      },
      excludeBody: sp.tracked.body ?? null,
    };
  }

  /** Raid over / toggle off: remove = gone at once (raid end), else they climb away as ordinary traffic. */
  end(remove: boolean): number {
    const sky = this.ctx.skyTraffic;
    this.ctx.tasks.cancel('searchlight.fighters');
    let n = 0;
    for (const f of this.list) {
      if (f.dead) continue;
      f.dead = true;
      n++;
      const sp = sky?.byId(f.id);
      if (!sp || !sky) continue;
      if (sp.ctrl === f.ctrl) sky.control(f.id, null);
      if (remove) sky.remove(f.id);
      else if (!sp.hit) {
        sp.alt = sp.pos.y + 600;
        sp.speed = Math.min(260, f.v);
        sky.pin(f.id, 15);
      }
    }
    this.list.length = 0;
    this.active = false;
    this.ntr = 0;
    return n;
  }

  resetStats(): void {
    this.kills = this.lost = this.rounds = this.missiles = 0;
  }

  shift(dx: number, dz: number): void {
    const T = this.tr;
    for (let i = 0; i < this.ntr; i++) {
      T[i * 8] -= dx;
      T[i * 8 + 2] -= dz;
    }
  }

  // ───────────────────────────── control (fixed step) ─────────────────────────────
  private control(f: NF, p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    flyStep(f, p, b, dt);
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number, spr: Sprites): void {
    if (!this.active || dt <= 0) return;
    const ctx = this.ctx;
    const sky = ctx.skyTraffic;
    if (!sky) return;
    this.toastT -= dt;
    let live = 0;
    for (const f of this.list) {
      if (f.dead) continue;
      const sp = sky.byId(f.id);
      if (!sp || sp.gone || sp.hit || sp.down || sp.ctrl !== f.ctrl) {
        f.dead = true;
        this.lost++;
        if (sp && !sp.gone && sp.ctrl === f.ctrl) sky.control(f.id, null);
        if (this.toastT <= 0) {
          this.toastT = 2.5;
          ctx.events.emit('toast', { text: `🔥 ${f.name} is going down`, ms: 1800 });
        }
        continue;
      }
      live++;
    }
    if (!live && !this.spawning) {
      this.active = false;
      return;
    }
    this.decT -= dt;
    if (this.decT <= 0) {
      this.decT = 0.1;
      for (const f of this.list) {
        if (f.dead) continue;
        try {
          this.decide(f, 0.1);
        } catch (err) {
          reportError('[searchlight] night fighter decision threw', err);
        }
      }
    }
    const off = ctx.origin.offset;
    for (const f of this.list) {
      if (f.dead) continue;
      const sp = sky.byId(f.id);
      if (!sp) continue;
      if (f.gunT > 0) this.guns(f, sp, dt);
      this.returnFire(f, sp, dt);
      // floors at 2 Hz
      f.floorT -= dt;
      if (f.floorT <= 0) {
        f.floorT = 0.5;
        const ax = sp.pos.x + off.x, az = sp.pos.z + off.z;
        fwdOf(f, _d);
        const la = f.v * DCFG.ai.floorLook;
        f.floorY = Math.max(0, naturalHeightAbs(ax, az), naturalHeightAbs(ax + _d.x * la, az + _d.z * la));
        this.looks(f, sp);
      }
      this.lightsOf(f, sp, spr);
    }
    this.pinT -= dt;
    if (this.pinT <= 0) {
      this.pinT = 5;
      for (const f of this.list) if (!f.dead) sky.pin(f.id, 30);
    }
  }

  private get spawning(): boolean {
    return this.ctx.tasks.pending('searchlight.fighters') > 0;
  }

  /** Exhaust glow (hot when the burner is lit) + red / green wingtips + a white tail light, blinking. */
  private lightsOf(f: NF, sp: SkyPlane, spr: Sprites): void {
    const night = Math.max(0.25, this.ctx.env.nightFactor ?? 1);
    const q = sp.visual.root.quaternion;
    const half = Math.max(4, sp.visual.dims.span * 0.5), len = sp.visual.dims.length;
    const P = sp.pos;
    // exhaust: behind the tail
    _v.set(0, 0, -len * 0.52).applyQuaternion(q).add(P);
    const ab = f.ab ? 1 : 0.35;
    spr.glow(_v.x, _v.y, _v.z, 5 + ab * 9, 2.6 * ab * night, 1.3 * ab * night, 0.5 * ab * night, 1);
    const blink = (this.raid.t * 1.3 + f.id * 0.37) % 1 < 0.12 ? 1 : 0.25;
    _v.set(half, 0, -len * 0.05).applyQuaternion(q).add(P); // +X = left wing
    spr.glow(_v.x, _v.y, _v.z, 3, 2.4 * night * blink, 0.15 * night * blink, 0.1 * night * blink, 1);
    _v.set(-half, 0, -len * 0.05).applyQuaternion(q).add(P);
    spr.glow(_v.x, _v.y, _v.z, 3, 0.15 * night * blink, 2.2 * night * blink, 0.4 * night * blink, 1);
  }

  private looks(f: NF, sp: SkyPlane): void {
    const vis = sp.visual;
    try {
      vis.setControls({ aileron: THREE.MathUtils.clamp(-sp.turn * 2, -1, 1), elevator: THREE.MathUtils.clamp((f.n - 1) / f.gMax, 0, 1), rudder: 0, flaps: 0, gear: 0 });
      if (vis.setAfterburner && f.ab !== f.abShown) {
        f.abShown = f.ab;
        for (let e = 1; e <= vis.engines.length; e++) vis.setAfterburner(e, f.ab ? 0.9 : 0, 1);
      }
    } catch {
      /* disposed */
    }
  }

  // ───────────────────────────── decisions (10 Hz) ─────────────────────────────
  private setDir(f: NF, x: number, y: number, z: number): void {
    const l = Math.sqrt(x * x + y * y + z * z);
    if (l < 1e-6) return;
    f.dx = x / l;
    f.dy = y / l;
    f.dz = z / l;
  }

  private decide(f: NF, dt: number): void {
    const ctx = this.ctx;
    const sky = ctx.skyTraffic!;
    const sp = sky.byId(f.id);
    if (!sp) return;
    const T = this.raid.T;
    const me = sp.pos;
    f.tgtT -= dt;
    f.gunGap -= dt;
    f.aamT -= dt;
    f.passT -= dt;
    // ── target (1 Hz): coned bombers first, the player when hunting, spread the pair ──
    let t = f.tKey !== NONE ? T.byKey(f.tKey) : null;
    if (f.tgtT <= 0 || !t) {
      f.tgtT = 1 + Math.random() * 0.4;
      const mate = this.mateOf(f);
      let best: RaidTarget | null = null, bs = 9000;
      for (let i = 0; i < T.n; i++) {
        const x = T.list[i];
        let s: number;
        if (x.key === PLAYER_KEY) {
          if (!SCFG.fighterHunt || (x.kind !== 'player' && x.kind !== 'heli' && x.kind !== 'hero')) continue;
          s = x.pos.distanceTo(me) / 1.6;
        } else if (x.kind === 'bomber') {
          s = x.pos.distanceTo(me) * (x.lit ? 0.55 : 1);
        } else continue;
        if (x.key === f.tKey) s *= 0.8; // stick with it
        if (mate && mate.tKey === x.key && x.key !== PLAYER_KEY) s *= 1.35; // the wingman takes the next one
        if (s < bs) {
          bs = s;
          best = x;
        }
      }
      f.tKey = best ? best.key : NONE;
      t = best;
    }
    fwdOf(f, _d);
    f.wantGun = false;
    if (!t) {
      this.patrol(f, sp);
      return;
    }
    const rx = t.pos.x - me.x, ry = t.pos.y - me.y, rz = t.pos.z - me.z;
    const dist = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1;
    const tv = Math.sqrt(t.vel.x * t.vel.x + t.vel.y * t.vel.y + t.vel.z * t.vel.z) || 1;
    // gun solution
    const tof = dist / (1050 + f.v);
    const gx = t.pos.x + t.vel.x * tof - me.x, gy = t.pos.y + t.vel.y * tof - me.y + 0.5 * G * tof * tof, gz = t.pos.z + t.vel.z * tof - me.z;
    const gl = Math.sqrt(gx * gx + gy * gy + gz * gz) || 1;
    const gunDeg = Math.acos(THREE.MathUtils.clamp((_d.x * gx + _d.y * gy + _d.z * gz) / gl, -1, 1)) * (180 / Math.PI);
    // after a pass: break away and come round (2.5–4 s)
    if (f.passT > 0) {
      f.mode = 'extend';
      _w.set(-Math.cos(f.yaw), 0, Math.sin(f.yaw)).multiplyScalar(f.breakSide);
      this.setDir(f, _w.x + _d.x * 0.6, 0.25, _w.z + _d.z * 0.6);
      f.ab = true;
      f.gCmd = f.gMax * 0.8;
      return;
    }
    if (t.key !== PLAYER_KEY && dist > 700) {
      // the blind spot: below and behind the bomber, lead by the closing time
      const bx = t.vel.x / tv, bz = t.vel.z / tv;
      const tl = THREE.MathUtils.clamp(dist / 250, 0, 8);
      this.setDir(f, t.pos.x + t.vel.x * tl - bx * 260 - me.x, t.pos.y - 220 - me.y, t.pos.z + t.vel.z * tl - bz * 260 - me.z);
      f.ab = dist > 2500;
      f.gCmd = f.gMax * 0.7;
      f.mode = 'pursue';
    } else {
      // the run: nose onto the gun solution (from below it is an upward shot into the belly)
      this.setDir(f, gx, gy, gz);
      f.ab = t.key === PLAYER_KEY ? dist > 2000 || f.v < 280 : false;
      f.gCmd = f.gMax * (0.72 + 0.28 * f.skill);
      f.mode = 'pursue';
    }
    // guns: inside 750 m, pipper within 7°, ≤ 1 burst per pair at a time feels busy enough
    if (f.gunT <= 0 && f.gunGap <= 0 && dist < 750 && gunDeg < 7) {
      f.gunT = DCFG.ai.burstS * 1.2;
      f.gunGap = f.gunT + 0.8 + Math.random() * 1.2;
    }
    if (f.gunT > 0) {
      f.mode = 'guns';
      f.wantGun = true;
    }
    // overshoot / too close: the pass is over
    const closure = ((_d.x * f.v - t.vel.x) * rx + (_d.y * f.v - t.vel.y) * ry + (_d.z * f.v - t.vel.z) * rz) / dist;
    if (dist < 110 || (dist < 260 && closure > 60 && gunDeg > 40)) {
      f.passT = 2.5 + Math.random() * 1.5;
      f.breakSide = Math.random() < 0.5 ? 1 : -1;
      f.gunT = 0;
    }
    // the player: one heat-seeker per jet, 1.5–4 km, nose within 20°, 1.4 s lock
    if (t.key === PLAYER_KEY && f.aam > 0 && f.aamT <= 0 && dist > 1500 && dist < 4000 && gunDeg < 20) {
      f.lockT += dt;
      if (f.lockT > 1.4) {
        f.lockT = 0;
        f.aam--;
        f.aamT = 12;
        this.missile(f);
      }
    } else f.lockT = Math.max(0, f.lockT - dt);
  }

  private mateOf(f: NF): NF | null {
    for (const q of this.list) if (q !== f && !q.dead && q.pair === f.pair) return q;
    return null;
  }

  private patrol(f: NF, sp: SkyPlane): void {
    const R = this.raid;
    const off = this.ctx.origin.offset;
    const cx = R.ax - off.x, cz = R.az - off.z;
    const lead = f.wing ? this.mateOf(f) : null;
    const ls = lead ? this.ctx.skyTraffic?.byId(lead.id) : null;
    f.mode = 'patrol';
    f.ab = false;
    f.gCmd = 3;
    if (ls && lead) {
      // on the lead's right wing, 140 m back
      const fx = Math.sin(lead.yaw), fz = Math.cos(lead.yaw), rx = -Math.cos(lead.yaw), rz = Math.sin(lead.yaw);
      this.setDir(f, ls.pos.x - fx * 140 + rx * 110 + fx * 600 - sp.pos.x, ls.pos.y - 30 - sp.pos.y, ls.pos.z - fz * 140 + rz * 110 + fz * 600 - sp.pos.z);
      return;
    }
    f.patrolA += 0.1 * 0.05 * (f.pair % 2 ? -1 : 1);
    const r = R.R + 1800;
    const y = R.gy + SCFG.streamAlt - 400;
    this.setDir(f, cx + Math.sin(f.patrolA) * r - sp.pos.x, (y - sp.pos.y) * 0.3, cz + Math.cos(f.patrolA) * r - sp.pos.z);
  }

  // ───────────────────────────── weapons ─────────────────────────────
  private guns(f: NF, sp: SkyPlane, dt: number): void {
    const ctx = this.ctx;
    const W = ctx.weapons;
    f.gunT -= dt;
    const t = f.tKey !== NONE ? this.raid.T.byKey(f.tKey) : null;
    if (!W || !t || f.mode !== 'guns') {
      f.gunT = 0;
      return;
    }
    f.roundAcc += dt * f.rate;
    if (f.roundAcc < 1) return;
    const dist = t.pos.distanceTo(sp.pos);
    const tof = dist / (1050 + f.v);
    const spread = (DCFG.ai.spreadBad + (DCFG.ai.spreadGood - DCFG.ai.spreadBad) * f.skill) * (Math.PI / 180);
    fwdOf(f, _d);
    let hits = 0;
    while (f.roundAcc >= 1) {
      f.roundAcc -= 1;
      const dir = FIRE_DIR.dir.set(t.pos.x + t.vel.x * tof - sp.pos.x, t.pos.y + t.vel.y * tof + 0.5 * G * tof * tof - sp.pos.y, t.pos.z + t.vel.z * tof - sp.pos.z).normalize();
      dir.x += (Math.random() - 0.5) * 2 * spread;
      dir.y += (Math.random() - 0.5) * 2 * spread;
      dir.z += (Math.random() - 0.5) * 2 * spread;
      dir.normalize();
      if (dir.dot(_d) < 0.9) continue;
      try {
        W.fireFrom(f.host, f.cannon, FIRE_DIR);
        this.rounds++;
      } catch (err) {
        reportError('[searchlight] night fighter gun', err);
        f.gunT = 0;
        return;
      }
      // the burst's hits on a bomber are ours (impostors have no collider; real ones also take the rounds for real)
      if (t.kind === 'bomber' && Math.random() < (t.skyId < 0 ? 1 : 0.5) * SCFG.fighterHit * (1 - dist / 800) * (0.6 + 0.4 * f.skill)) hits++;
    }
    if (hits && t.bomber >= 0) {
      const S = this.raid.stream;
      const was = S.down;
      this.raid.hitTarget(t, hits * SCFG.fighterDmg, t.pos.x, t.pos.y, t.pos.z);
      if (S.down > was) this.killed(f);
    }
  }

  private killed(f: NF): void {
    this.kills++;
    if (this.toastT <= 0) {
      this.toastT = 2.5;
      this.ctx.events.emit('toast', { text: `🌙 ${f.name}: a Stormcrow burns · ${this.kills} for the night fighters`, ms: 2000 });
    }
  }

  private missile(f: NF): void {
    const W = this.ctx.weapons;
    const t = this.playerTarget();
    if (!W || !t) return;
    t.refresh?.();
    FIRE_TGT.target = t;
    try {
      W.fireFrom(f.host, 'aam', FIRE_TGT);
      this.missiles++;
      this.ctx.events.emit('toast', { text: `⚠ ${f.name}: missile at you · flares (H in a jet)`, ms: 1800 });
    } catch (err) {
      reportError('[searchlight] night fighter aam', err);
    } finally {
      FIRE_TGT.target = undefined;
    }
  }

  private playerTarget(): WeaponTarget | null {
    if (this.playerTgt) return this.playerTgt;
    const src = playerSource(this.ctx);
    this.tmpTargets.length = 0;
    src.collect(_p.set(0, 0, 0), 1e9, this.tmpTargets);
    this.playerTgt = this.tmpTargets.find((x) => x.key === 'player') ?? null;
    this.tmpTargets.length = 0;
    return this.playerTgt;
  }

  /** The bomber's gunners answer a fighter within 650 m: tracer streams, now and then a hit on the fighter. */
  private returnFire(f: NF, sp: SkyPlane, dt: number): void {
    const t = f.tKey !== NONE && f.tKey !== PLAYER_KEY ? this.raid.T.byKey(f.tKey) : null;
    if (!t || t.kind !== 'bomber') return;
    const d = t.pos.distanceTo(sp.pos);
    if (d > 650) return;
    f.retT -= dt;
    if (f.retT > 0) return;
    f.retT = 0.09 + Math.random() * 0.08;
    if (this.ntr < TR_CAP) {
      _v.subVectors(sp.pos, t.pos);
      // aim error: gunners lead badly at a fast jet
      _v.x += (Math.random() - 0.5) * 40;
      _v.y += (Math.random() - 0.5) * 30;
      _v.z += (Math.random() - 0.5) * 40;
      _v.normalize();
      const o = this.ntr++ * 8;
      const T = this.tr;
      T[o] = t.pos.x + _v.x * 8;
      T[o + 1] = t.pos.y + _v.y * 8 - 1.5;
      T[o + 2] = t.pos.z + _v.z * 8;
      T[o + 3] = _v.x;
      T[o + 4] = _v.y;
      T[o + 5] = _v.z;
      T[o + 6] = 0;
      T[o + 7] = Math.min(1.2, d / 800 + 0.3);
    }
    // a lucky gunner (≈ 4 % per tracer inside 400 m)
    if (d < 400 && Math.random() < 0.04) {
      try {
        const part = nearestPart(sp.visual, sp.pos.x + (Math.random() - 0.5) * 12, sp.pos.y, sp.pos.z + (Math.random() - 0.5) * 12);
        this.ctx.skyTraffic?.damage(f.id, part, SCFG.gunnerDmg, 'bullet');
      } catch {
        /* no such part on this type */
      }
    }
  }

  private renderTracers(t: { streak(hx: number, hy: number, hz: number, dx: number, dy: number, dz: number, len: number, width: number, r: number, g: number, b: number): void }, dt: number): void {
    const T = this.tr;
    for (let i = 0; i < this.ntr; ) {
      const o = i * 8;
      T[o + 6] += dt;
      if (T[o + 6] > T[o + 7]) {
        this.ntr--;
        if (i !== this.ntr) T.copyWithin(o, this.ntr * 8, this.ntr * 8 + 8);
        continue;
      }
      i++;
      const s = T[o + 6] * 760;
      t.streak(T[o] + T[o + 3] * s, T[o + 1] + T[o + 4] * s, T[o + 2] + T[o + 5] * s, T[o + 3], T[o + 4], T[o + 5], 26, 0.5, 3.2, 1.4, 0.5);
    }
  }

  info(): Record<string, unknown> {
    return { up: this.alive, kills: this.kills, lost: this.lost, rounds: this.rounds, missiles: this.missiles };
  }

  dispose(): void {
    this.end(true);
    this.off?.();
    this.off = null;
  }
}
