import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../game/contracts';
import { reportError } from '../core/debugOverlay';
import type { JetTypeId } from '../plane/types';
import type { SkyPlane } from './AirTraffic';
import type { SkyCtrl } from './skyTraffic';
import { naturalHeightAbs } from './ground';
import { decide, flyStep, fwdOf, newPilot, G, type DogWorld, type Pilot } from './dogfightAI';
import { DCFG } from '../features/dogfight/config';
import { CANNON_OF } from '../features/jetweapons/defs';
import { playerSource } from '../features/weapons/targets';
import { PK_HOMING } from '../features/weapons/Projectiles';
import type { WeaponHost, WeaponMount, WeaponTarget } from '../features/weapons/types';

/**
 * P08 · AI DOGFIGHTS. Two teams of AI jets (Red: Vipers + Hammerheads, Blue: Wraiths + Vipers) fight on their own.
 *  - Every fighter is a P04 sky plane (`skyTraffic.adopt` + `pin` + `control`), flown by dogfightAI's `flyStep` and
 *    decided at 10 Hz (`decide`). State = ids + scalars (positions read live): floating-origin safe.
 *  - Weapons through X01 `fireFrom`: an X01 WeaponHost per jet (kind 'ai', team red / blue, mounts = P01 hardpoints,
 *    excludeBody = its body), cannons at 1/3 of the round rate with skill spread (tracers on every round), heat-seekers
 *    (`aam`) at a WeaponTarget per fighter (heat 1 with the burner lit, the Wraith's stealth). Hits damage parts
 *    through D01 → P03 `damagePart`, exactly like on your plane. Missed missiles keep flying and re-acquire (P03 heat
 *    rule): airliners crossing the fight, burning wrecks, the other team (logged as stray hits).
 *  - Flares: P03's flare pool (`jetweapons.flares.eject`) + a 75 % divert of the homing projectiles chasing that jet.
 *  - The player: neutral until they damage a jet (attribution = the `planes.partDamage` ref, the X01 host that fired);
 *    then the other team adopts them and the victim's team hunts them (weight 1.5).
 *  - Last stand: a jet with a burning engine and an enemy on its tail rolls once: 25 % it turns and rams its attacker,
 *    else its pilot ejects (C08 `reactions.ejectSky`: the empty jet dives into the nearest building).
 *  - End: one team gone (winners circle `victoryS`, then become ordinary traffic), everyone > 12 km from you for 60 s
 *    (handed to P04), `end(true)` (despawn: gone at once).
 * Events: `dogfightKill {killer, victim, weapon}`, `dogfight.lastStand`, `dogfight.state`.
 */

declare module '../core/events' {
  interface GameEvents {
    /** P08: a fighter of an AI dogfight went down. killer / victim = display names ('You' for the player). */
    dogfightKill: { killer: string; victim: string; weapon: string; victimId: number; killerTeam: string; victimTeam: string; position: THREE.Vector3 };
    /** P08: a burning AI jet's last stand: 'ram' = it turns into its attacker, 'eject' = its pilot is out. */
    'dogfight.lastStand': { id: number; name: string; kind: 'ram' | 'eject' };
    /** P08: a fight started / ended. */
    'dogfight.state': { phase: 'start' | 'end'; red: number; blue: number };
  }
}

export const TEAM_NAMES = ['Red', 'Blue'] as const;
const TEAM_KEYS = ['red', 'blue'] as const;
const RED_TYPES: JetTypeId[] = ['viper', 'hammerhead'];
const BLUE_TYPES: JetTypeId[] = ['wraith', 'viper'];
const TYPE_LABEL: Record<JetTypeId, string> = { viper: 'Viper', hammerhead: 'Hammerhead', wraith: 'Wraith' };
const MAXF = 12;

export interface Fighter extends Pilot {
  host: WeaponHost;
  target: WeaponTarget;
  ctrl: SkyCtrl;
  cannon: string;
  /** Rounds per second it fires (the gun's rate / rateDiv). */
  rate: number;
  floorT: number;
  /** Who fired at it last (roster index / -2 player) and when (fight clock), with what. */
  shotBy: number;
  shotT: number;
  shotW: string;
  /** Last stand eject: C08 flies the empty jet now. */
  ejected: boolean;
  /** The ram connected this fixed step (damage applied in update, outside AirTraffic's step loop). */
  ramDue: boolean;
  abShown: boolean;
  /** Fight clock when it went down. */
  deadT: number;
}

export interface KillEntry {
  t: number;
  killer: string;
  victim: string;
  weapon: string;
}

interface Tracked {
  i: number;
  seq: number;
  firstKey: string;
  key: string;
  label: string;
  shooter: number;
  x: number;
  y: number;
  z: number;
  tx: number;
  ty: number;
  tz: number;
}

/** The X01 pool fields we read (duck-typed, src/features/weapons/Projectiles.ts). */
interface PoolLike {
  hi: number;
  alive: Uint8Array;
  kind: Uint8Array;
  px: Float32Array | Float64Array;
  py: Float32Array | Float64Array;
  pz: Float32Array | Float64Array;
  seq: Uint32Array | Float64Array | number[];
  targets: (WeaponTarget | null)[];
}
interface WeaponsLike {
  pool: PoolLike | null;
  lastSpawned?: number;
  lastSeq?: number;
  isLive?(i: number, seq: number): boolean;
}

export interface StartOpts {
  /** ABSOLUTE centre. */
  ax: number;
  az: number;
  /** Per side (2..6). */
  size: number;
  /** Height over the ground at the centre (m); default random 1.5–3.5 km. */
  agl?: number;
  /** Compass heading (rad, 0 = +Z) of the axis red → blue; default random. */
  axis?: number;
  /** Pull the centre toward an airliner within 8 km (stray-missile collateral). Default true. */
  nearTraffic?: boolean;
  name?: string;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _p = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _rt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const FIRE_DIR = { dir: new THREE.Vector3() };
const FIRE_TGT: { target?: WeaponTarget } = {};

export class Dogfight {
  readonly fighters: Fighter[] = [];
  readonly kills: KillEntry[] = [];
  /** The fight is on (spawned or spawning). */
  active = false;
  name = '';
  /** ABSOLUTE centre + its altitude (absolute y). */
  ax = 0;
  az = 0;
  alt = 0;
  /** -1 neutral, 0 red, 1 blue (the team that adopted the player). */
  playerSide = -1;
  /** Fight clock (game s). */
  clock = 0;
  /** Stats for the log / acceptance. */
  readonly stats = { started: 0, kills: 0, missiles: 0, rounds: 0, flares: 0, diverted: 0, strays: 0, lastStands: 0, rams: 0, ejects: 0, floorSaves: 0 };
  readonly strayLog: string[] = [];
  winner = -1;
  private victoryT = -1;
  private farT = 0;
  private decT = 0;
  private pinT = 0;
  private spawnLeft = 0;
  private world: DogWorld;
  private playerTgt: WeaponTarget | null = null;
  private tmpTargets: WeaponTarget[] = [];
  private tracked: Tracked[] = [];
  private offs: (() => void)[] = [];
  /** A toast / panel hook for the feature (join buttons). */
  onStart: (() => void) | null = null;
  onEnd: (() => void) | null = null;

  constructor(private ctx: GameContext) {
    this.world = {
      pilots: this.fighters, pos: new Float64Array(MAXF * 3), vel: new Float64Array(MAXF * 3),
      player: { on: false, side: -1, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 },
      cx: 0, cy: 0, cz: 0, shooters: 0, dt: 0.1,
    };
    for (let i = 0; i < 16; i++) this.tracked.push({ i: -1, seq: 0, firstKey: '', key: '', label: '', shooter: -1, x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 0 });
  }

  init(): void {
    this.offs.push(this.ctx.events.on('planes.partDamage', (e) => this.onPartDamage(e.skyId, e.what, e.source, e.ref)));
  }

  // ───────────────────────────── start / end ─────────────────────────────
  /** Start a fight (report text; "error: …" when it cannot). */
  start(o: StartOpts): string {
    const { ctx } = this;
    const sky = ctx.skyTraffic;
    if (!sky) return 'error: no sky traffic';
    if (!ctx.weapons) return 'error: no weapon system';
    if (this.active) this.end(true);
    const S = DCFG.spawn;
    const hi = ctx.quality.level === 'high';
    const size = THREE.MathUtils.clamp(Math.round(o.size) || 3, 1, hi ? S.maxHigh : S.maxOther);
    let ax = o.ax, az = o.az;
    let ground = Math.max(0, naturalHeightAbs(ax, az));
    let alt = ground + (o.agl ?? S.altMin + Math.random() * (S.altMax - S.altMin));
    // prefer the sky near an airliner corridor: stray missiles need something to find
    if (o.nearTraffic !== false && o.agl === undefined) {
      let best: { ax: number; az: number; alt: number } | null = null, bd = 8000;
      for (const f of ctx.missiles?.sky ?? []) {
        if (f.hit || (f.type !== 'airliner' && f.type !== 'jumbo' && f.type !== 'bizjet' && f.type !== 'cargo')) continue;
        const d = Math.sqrt((f.ax - ax) ** 2 + (f.az - az) ** 2);
        if (d < bd) {
          bd = d;
          best = f;
        }
      }
      if (best && bd > 3000) {
        const k = (bd - 2500) / bd;
        ax += (best.ax - ax) * k;
        az += (best.az - az) * k;
        ground = Math.max(0, naturalHeightAbs(ax, az));
      }
      if (best) alt = THREE.MathUtils.clamp(best.alt + 350, ground + S.altMin, ground + S.altMax);
    }
    this.ax = ax;
    this.az = az;
    this.alt = alt;
    this.name = o.name ?? `${Math.round(ax)} ${Math.round(az)}`;
    this.active = true;
    this.winner = -1;
    this.victoryT = -1;
    this.farT = 0;
    this.clock = 0;
    this.kills.length = 0;
    this.playerSide = -1;
    this.stats.started++;
    for (const t of this.tracked) t.i = -1;
    const axis = o.axis ?? Math.random() * Math.PI * 2;
    const ux = Math.sin(axis), uz = Math.cos(axis);
    const half = S.separation / 2;
    type Slot = { team: 0 | 1; type: JetTypeId; px: number; pz: number; y: number; yaw: number; name: string };
    const slots: Slot[] = [];
    // red and blue alternate so both sides appear together; one adopt per ctx.tasks slice (no hitch)
    for (let k = 0; k < size; k++) {
      for (let team = 0 as 0 | 1; team < 2; team = (team + 1) as 0 | 1) {
        const sgn = team === 0 ? -1 : 1;
        const yaw = Math.atan2(-sgn * ux, -sgn * uz); // facing the other team
        const rx = -Math.cos(yaw), rz = Math.sin(yaw);
        const type = (team === 0 ? RED_TYPES : BLUE_TYPES)[k % 2];
        const lat = (k - (size - 1) / 2) * S.spacing;
        slots.push({
          team, type, yaw, name: `${TEAM_NAMES[team]} ${TYPE_LABEL[type]} ${k + 1}`,
          px: ax + ux * half * sgn + rx * lat - Math.sin(yaw) * Math.abs(lat) * 0.4,
          pz: az + uz * half * sgn + rz * lat - Math.cos(yaw) * Math.abs(lat) * 0.4,
          y: alt + (k % 2 ? 60 : -40) + (team ? 80 : 0),
        });
      }
    }
    this.spawnLeft = slots.length;
    let k = 0;
    ctx.tasks.enqueue('dogfight', () => {
      if (!this.active) return true;
      const s = slots[k++];
      if (s) this.spawnOne(s.team, s.type, s.name, s.px, s.y, s.pz, s.yaw);
      this.spawnLeft = slots.length - k;
      return k >= slots.length;
    });
    ctx.events.emit('dogfight.state', { phase: 'start', red: size, blue: size });
    this.onStart?.();
    return `✈ DOGFIGHT ${size}v${size} over ${this.name} · ${Math.round(alt - ground)} m over the ground · Red (Vipers + Hammerheads) vs Blue (Wraiths + Vipers), 6 km apart and closing`;
  }

  private spawnOne(team: 0 | 1, type: JetTypeId, name: string, ax: number, y: number, az: number, yaw: number): void {
    const { ctx } = this;
    const sky = ctx.skyTraffic;
    if (!sky || this.fighters.length >= MAXF) return;
    const off = ctx.origin.offset;
    const ground = Math.max(0, naturalHeightAbs(ax, az));
    _p.set(ax - off.x, Math.max(y, ground + DCFG.ai.floor + 200), az - off.z);
    const v = DCFG.spawn.speed;
    _vel.set(Math.sin(yaw) * v, 0, Math.cos(yaw) * v);
    _e.set(0, yaw, 0);
    _q.setFromEuler(_e);
    let id = -1;
    try {
      id = sky.adopt({ type, pos: _p, quat: _q, vel: _vel });
    } catch (err) {
      reportError('[dogfight] adopt failed', err);
      return;
    }
    if (id < 0) return;
    sky.pin(id, 30);
    const sp = sky.byId(id);
    if (!sp) return;
    sp.name = name;
    const idx = this.fighters.length;
    const skill = DCFG.ai.skillMin + Math.random() * (DCFG.ai.skillMax - DCFG.ai.skillMin);
    const f = newPilot(idx, id, team, type, name, skill) as Fighter;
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
    f.shotBy = -1;
    f.shotT = -99;
    f.shotW = '';
    f.ejected = false;
    f.ramDue = false;
    f.abShown = false;
    f.deadT = -1;
    f.host = this.makeHost(f, sp);
    f.target = this.makeTarget(f);
    f.ctrl = (p, b, dt) => this.control(f, p, b, dt);
    if (!sky.control(id, f.ctrl)) {
      sky.remove(id);
      return;
    }
    this.fighters.push(f);
  }

  private makeHost(f: Fighter, sp: SkyPlane): WeaponHost {
    const vis = sp.visual;
    const mounts: WeaponMount[] = [];
    for (const h of vis.hardpoints ?? []) mounts.push({ name: h.name, local: h.local.clone(), dir: new THREE.Vector3(0, 0, 1), store: h.store });
    if (!mounts.length) {
      const s = vis.dims.span;
      mounts.push({ name: 'gun', local: new THREE.Vector3(0, 0, vis.dims.length * 0.4), dir: new THREE.Vector3(0, 0, 1) });
      mounts.push({ name: 'pod0', local: new THREE.Vector3(s * 0.3, -0.4, 0), dir: new THREE.Vector3(0, 0, 1), store: 'aam' });
      mounts.push({ name: 'pod1', local: new THREE.Vector3(-s * 0.3, -0.4, 0), dir: new THREE.Vector3(0, 0, 1), store: 'aam' });
    }
    const sky = this.ctx.skyTraffic;
    return {
      id: `dogfight.${f.id}`, kind: 'ai', team: TEAM_KEYS[f.team], object: vis.root, mounts, aim: 'boresight',
      velocity: (out) => {
        const q = sky?.byId(f.id);
        return q ? out.copy(q.vel) : out.set(0, 0, 0);
      },
      excludeBody: sp.tracked.body ?? null,
    };
  }

  private makeTarget(f: Fighter): WeaponTarget {
    const sky = this.ctx.skyTraffic;
    const t: WeaponTarget = {
      key: `sky:${f.id}`, kind: 'plane', label: f.name, pos: new THREE.Vector3(), vel: new THREE.Vector3(), radius: 9,
      heat: 0.85, stealth: f.type === 'wraith' ? 2 / 3 : 0, skyId: f.id,
      alive: () => {
        const q = sky?.byId(f.id);
        return !!q && !q.gone && !q.down;
      },
    };
    t.refresh = () => {
      const q = sky?.byId(f.id);
      if (q && !q.gone) {
        t.pos.copy(q.pos);
        t.vel.copy(q.vel);
        t.heat = q.hit || f.burning ? 1 : f.ab ? 1 : 0.85;
      }
    };
    return t;
  }

  /** End the fight: remove = the fighters leave the sky now (despawn / clean-up), else they become ordinary traffic. */
  end(remove: boolean): number {
    const sky = this.ctx.skyTraffic;
    this.ctx.tasks.cancel('dogfight');
    let n = 0;
    for (const f of this.fighters) {
      if (!f.alive) continue;
      f.alive = false;
      n++;
      const sp = sky?.byId(f.id);
      if (!sp || !sky) continue;
      if (sp.ctrl === f.ctrl) sky.control(f.id, null);
      if (remove) sky.remove(f.id);
      else if (!sp.hit) {
        // an ordinary jet flight now: straight on, climbing away (AirTraffic's free cruise holds p.alt)
        sp.alt = sp.pos.y + 800;
        sp.speed = Math.min(260, f.v);
        sky.pin(f.id, 20);
      }
    }
    const wasActive = this.active;
    this.active = false;
    this.fighters.length = 0;
    this.spawnLeft = 0;
    for (const t of this.tracked) t.i = -1;
    if (wasActive) {
      this.ctx.events.emit('dogfight.state', { phase: 'end', red: 0, blue: 0 });
      this.onEnd?.();
    }
    return n;
  }

  // ───────────────────────────── control (fixed step) ─────────────────────────────
  private control(f: Fighter, p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    flyStep(f, p, b, dt);
    if (f.mode !== 'ram') return;
    // the ram connects: both go up (the sky planes are kinematic: no contact forces between them)
    const tx = this.targetPos(f.tgt, _w);
    if (!tx) return;
    const t = b.translation(_rt);
    const d = Math.sqrt((tx.x - t.x) ** 2 + (tx.y - t.y) ** 2 + (tx.z - t.z) ** 2);
    if (d > DCFG.lastStand.hitR + f.v * dt * 2) return;
    f.ramDue = true;
    f.mode = 'patrol';
  }

  private targetPos(t: number, out: THREE.Vector3): THREE.Vector3 | null {
    if (t === -2) return this.playerPos(out) ? out : null;
    const q = t >= 0 ? this.fighters[t] : null;
    if (!q || !q.alive) return null;
    const sp = this.ctx.skyTraffic?.byId(q.id);
    return sp ? out.copy(sp.pos) : null;
  }

  private ramHit(f: Fighter): void {
    const { ctx } = this;
    const sky = ctx.skyTraffic;
    if (!sky) return;
    const E = DCFG.lastStand.energy;
    const tgt = f.tgt;
    this.stats.rams++;
    if (tgt >= 0) {
      const q = this.fighters[tgt];
      if (q) {
        q.lastBy = f.idx;
        q.lastWeapon = 'ram';
        sky.damage(q.id, 'fuselageCenter', E, 'impact');
      }
    } else if (tgt === -2 && ctx.planes.active && ctx.planes.currentTracked) {
      ctx.breakup.damagePart?.(ctx.planes.currentTracked, 'fuselageCenter', E, { kind: 'impact', source: 'dogfight.ram' });
    }
    sky.damage(f.id, 'fuselageCenter', E, 'impact');
    ctx.game.slowMo(0.3, 1.1);
    ctx.events.emit('toast', { text: `💥 ${f.name} RAMMED ${tgt === -2 ? 'YOU' : (this.fighters[tgt]?.name ?? 'its attacker')}!`, ms: 2400 });
  }

  // ───────────────────────────── damage attribution ─────────────────────────────
  private bySky(id: number | null): Fighter | null {
    if (id === null || !this.active) return null;
    for (const f of this.fighters) if (f.id === id) return f;
    return null;
  }

  private onPartDamage(skyId: number | null, what: string, source: string, ref: unknown): void {
    const f = this.bySky(skyId);
    if (!f || !f.alive) return;
    const host = ref as WeaponHost | null | undefined;
    let by = -1;
    if (host && typeof host === 'object' && typeof host.team === 'string') {
      if (host.team === 'player') by = -2;
      else for (const q of this.fighters) if (q.host === host) by = q.idx;
    }
    if (by === -1 && this.clock - f.shotT < 15) by = f.shotBy;
    if (by !== -1) {
      f.lastBy = by;
      f.lastWeapon = source.startsWith('weapons.') ? source.slice(8) : source || f.shotW;
    }
    if (by === -2 && this.playerSide < 0) this.join(1 - f.team, true);
    if (what === 'fire') f.burning = true;
    else if (what === 'torn') {
      f.burning = true;
      f.torn = true;
    }
  }

  /** The player joins a side (-1 = neutral again). */
  join(side: number, auto = false): string {
    this.playerSide = side < 0 ? -1 : side ? 1 : 0;
    const txt = side < 0 ? '✈ You are neutral: both teams ignore you' : `✈ You fly with ${TEAM_NAMES[side].toUpperCase()} · ${TEAM_NAMES[1 - side]} jets will come for you`;
    this.ctx.events.emit('toast', { text: auto ? `🎯 First blood on ${TEAM_NAMES[1 - side]}! ${txt}` : txt, ms: 2600 });
    // retarget at once
    for (const f of this.fighters) f.tgtT = 0;
    return txt;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    if (!this.active || dt <= 0) return;
    const { ctx } = this;
    const sky = ctx.skyTraffic;
    if (!sky) return;
    this.clock += dt;
    const off = ctx.origin.offset;
    // deaths
    for (const f of this.fighters) {
      if (!f.alive) continue;
      if (f.ramDue) {
        f.ramDue = false;
        this.ramHit(f);
      }
      const sp = sky.byId(f.id);
      if (!sp || sp.gone || sp.hit || sp.down || sp.ctrl !== f.ctrl) this.died(f, sp);
    }
    // 10 Hz: world arrays, threats, decisions, actions
    this.decT -= dt;
    if (this.decT <= 0) {
      const step = 1 / DCFG.ai.hz;
      this.decT += step;
      if (this.decT < 0) this.decT = step;
      this.tick(step);
    }
    // guns (per frame: smooth round spacing)
    for (const f of this.fighters) if (f.alive && f.gunT > 0) this.guns(f, dt);
    this.trackMissiles();
    // floors (2 Hz each, staggered)
    for (const f of this.fighters) {
      if (!f.alive) continue;
      f.floorT -= dt;
      if (f.floorT > 0) continue;
      f.floorT = 0.5;
      const sp = sky.byId(f.id);
      if (!sp) continue;
      const ax = sp.pos.x + off.x, az = sp.pos.z + off.z;
      const la = f.v * DCFG.ai.floorLook;
      fwdOf(f, _d);
      const h0 = naturalHeightAbs(ax, az);
      const h1 = naturalHeightAbs(ax + _d.x * la, az + _d.z * la);
      f.floorY = Math.max(0, h0, h1);
      if (sp.pos.y < f.floorY + DCFG.ai.floor + 120) this.stats.floorSaves++;
    }
    // keep them real
    this.pinT -= dt;
    if (this.pinT <= 0) {
      this.pinT = 5;
      for (const f of this.fighters) if (f.alive) sky.pin(f.id, 30);
    }
    this.endRules(dt);
  }

  private tick(step: number): void {
    const { ctx } = this;
    const sky = ctx.skyTraffic!;
    const W = this.world;
    const off = ctx.origin.offset;
    W.dt = step;
    W.cx = this.ax - off.x;
    W.cz = this.az - off.z;
    W.cy = this.alt;
    // positions
    for (const f of this.fighters) {
      const sp = f.alive ? sky.byId(f.id) : null;
      const k = f.idx * 3;
      if (sp) {
        W.pos[k] = sp.pos.x;
        W.pos[k + 1] = sp.pos.y;
        W.pos[k + 2] = sp.pos.z;
        W.vel[k] = sp.vel.x;
        W.vel[k + 1] = sp.vel.y;
        W.vel[k + 2] = sp.vel.z;
      }
      f.threatD = Infinity;
    }
    // the player
    const P = W.player;
    P.side = this.playerSide;
    P.on = ctx.game.state === 'driving' && this.playerPos(_v) !== null;
    if (P.on) {
      P.x = _v.x;
      P.y = _v.y;
      P.z = _v.z;
      const pt = this.playerTarget();
      if (pt) {
        pt.refresh?.();
        P.vx = pt.vel.x;
        P.vy = pt.vel.y;
        P.vz = pt.vel.z;
      }
    }
    // threats: homing projectiles chasing a fighter
    const w = ctx.weapons as unknown as WeaponsLike | undefined;
    const pool = w?.pool ?? null;
    if (pool) {
      for (let i = 0; i < pool.hi; i++) {
        if (!pool.alive[i] || pool.kind[i] !== PK_HOMING) continue;
        const t = pool.targets[i];
        if (!t || t.skyId === undefined) continue;
        const f = this.bySky(t.skyId);
        if (!f || !f.alive) continue;
        const k = f.idx * 3;
        const dx = pool.px[i] - W.pos[k], dy = pool.py[i] - W.pos[k + 1], dz = pool.pz[i] - W.pos[k + 2];
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d < f.threatD) {
          f.threatD = d;
          f.tx = pool.px[i];
          f.ty = pool.py[i];
          f.tz = pool.pz[i];
        }
      }
    }
    W.shooters = 0;
    for (const f of this.fighters) if (f.alive && f.gunT > 0) W.shooters++;
    for (const f of this.fighters) {
      if (!f.alive || f.ejected) continue;
      try {
        this.lastStand(f);
        decide(f, W);
      } catch (err) {
        reportError('[dogfight] AI decision threw', err);
        continue;
      }
      if (f.wantFlares) this.flares(f);
      if (f.wantAam) this.missile(f);
      this.looks(f);
    }
  }

  /** The player's position (LOCAL) into out, null when not in the world. */
  private playerPos(out: THREE.Vector3): THREE.Vector3 | null {
    const { ctx } = this;
    if (ctx.game.state !== 'driving') return null;
    const t = this.playerTarget();
    if (!t) return null;
    t.refresh?.();
    if (!Number.isFinite(t.pos.x)) return null;
    return out.copy(t.pos);
  }

  private playerTarget(): WeaponTarget | null {
    if (this.playerTgt) return this.playerTgt;
    const src = playerSource(this.ctx);
    this.tmpTargets.length = 0;
    src.collect(_p.set(0, 0, 0), 1e9, this.tmpTargets);
    this.playerTgt = this.tmpTargets.find((t) => t.key === 'player') ?? null;
    this.tmpTargets.length = 0;
    return this.playerTgt;
  }

  // ───────────────────────────── weapons ─────────────────────────────
  private guns(f: Fighter, dt: number): void {
    const { ctx } = this;
    const W = ctx.weapons;
    f.gunT -= dt;
    // a break / extend / ram mid-burst ends it
    if (!W || f.mode !== 'guns') {
      f.gunT = 0;
      return;
    }
    f.roundAcc += dt * f.rate;
    if (f.roundAcc < 1) return;
    const sp = ctx.skyTraffic?.byId(f.id);
    if (!sp) return;
    // live gun solution at the target
    let tx: THREE.Vector3 | null = null;
    if (f.tgt === -2) {
      const t = this.playerTarget();
      if (t && this.playerPos(_w)) {
        tx = _w;
        _v.copy(t.vel);
      }
    } else if (f.tgt >= 0) {
      const q = this.fighters[f.tgt];
      const qs = q && q.alive ? ctx.skyTraffic?.byId(q.id) : null;
      if (qs) {
        tx = _w.copy(qs.pos);
        _v.copy(qs.vel);
      }
    }
    if (!tx) {
      f.gunT = 0;
      return;
    }
    const dist = tx.distanceTo(sp.pos);
    const tof = dist / (1050 + f.v);
    const spread = (DCFG.ai.spreadBad + (DCFG.ai.spreadGood - DCFG.ai.spreadBad) * f.skill) * (Math.PI / 180);
    if (f.tgt >= 0) {
      const q = this.fighters[f.tgt];
      q.shotBy = f.idx;
      q.shotT = this.clock;
      q.shotW = f.cannon;
    }
    while (f.roundAcc >= 1) {
      f.roundAcc -= 1;
      const dir = FIRE_DIR.dir.set(tx.x + _v.x * tof - sp.pos.x, tx.y + _v.y * tof + 0.5 * G * tof * tof - sp.pos.y, tx.z + _v.z * tof - sp.pos.z).normalize();
      // skill spread: a random cone
      dir.x += (Math.random() - 0.5) * 2 * spread;
      dir.y += (Math.random() - 0.5) * 2 * spread;
      dir.z += (Math.random() - 0.5) * 2 * spread;
      dir.normalize();
      // never shoot backwards out of the nose (a hard break mid-burst)
      fwdOf(f, _d);
      if (dir.dot(_d) < 0.9) continue;
      try {
        W.fireFrom(f.host, f.cannon, FIRE_DIR);
        this.stats.rounds++;
      } catch (err) {
        reportError('[dogfight] gun', err);
        f.gunT = 0;
        return;
      }
    }
  }

  private missile(f: Fighter): void {
    const { ctx } = this;
    const W = ctx.weapons;
    if (!W) return;
    let t: WeaponTarget | null = null;
    if (f.tgt === -2) t = this.playerTarget();
    else if (f.tgt >= 0) {
      const q = this.fighters[f.tgt];
      if (q?.alive) {
        t = q.target;
        q.shotBy = f.idx;
        q.shotT = this.clock;
        q.shotW = 'aam';
      }
    }
    if (!t) return;
    t.refresh?.();
    FIRE_TGT.target = t;
    try {
      W.fireFrom(f.host, 'aam', FIRE_TGT);
    } catch (err) {
      reportError('[dogfight] aam', err);
      return;
    } finally {
      FIRE_TGT.target = undefined;
    }
    this.stats.missiles++;
    // track it for the stray-hit log
    const wl = W as unknown as WeaponsLike;
    const i = wl.lastSpawned ?? -1, seq = wl.lastSeq ?? 0;
    if (i >= 0) {
      let slot = this.tracked.find((x) => x.i < 0);
      if (!slot) slot = this.tracked[(this.stats.missiles * 7) % this.tracked.length];
      slot.i = i;
      slot.seq = seq;
      slot.firstKey = t.key;
      slot.key = t.key;
      slot.label = t.label;
      slot.shooter = f.idx;
    }
    if (t.key === 'player') ctx.events.emit('toast', { text: `⚠ ${f.name}: FOX TWO — missile at you · H = flares`, ms: 1800 });
  }

  private flares(f: Fighter): void {
    const { ctx } = this;
    const fl = ctx.features.jetweapons?.flares;
    const sp = ctx.skyTraffic?.byId(f.id);
    if (!fl || !sp) return;
    const slots = this.flareSlots;
    slots.length = 0;
    for (let k = 0; k < 4; k++) {
      const s = k & 1 ? 1 : -1;
      _d.set(-Math.cos(f.yaw) * s * 18, -10 - k * 4, Math.sin(f.yaw) * s * 18);
      slots.push(fl.eject(sp.pos, sp.vel, _d));
    }
    this.stats.flares += 4;
    // decoy: each homing projectile chasing this jet within 3 km diverts with p 0.75
    const pool = (ctx.weapons as unknown as WeaponsLike | undefined)?.pool;
    if (!pool) return;
    const R = DCFG.ai.threatR;
    for (let i = 0; i < pool.hi; i++) {
      if (!pool.alive[i] || pool.kind[i] !== PK_HOMING) continue;
      const t = pool.targets[i];
      if (!t || t.skyId !== f.id) continue;
      const dx = pool.px[i] - sp.pos.x, dy = pool.py[i] - sp.pos.y, dz = pool.pz[i] - sp.pos.z;
      if (dx * dx + dy * dy + dz * dz > R * R || Math.random() >= DCFG.ai.flareDivert) continue;
      const ft = fl.targets[slots[(Math.random() * slots.length) | 0]];
      ft.refresh?.();
      pool.targets[i] = ft;
      this.stats.diverted++;
    }
  }
  private flareSlots: number[] = [];

  /** Control surfaces + afterburner flames (10 Hz, on change). */
  private looks(f: Fighter): void {
    const sp = this.ctx.skyTraffic?.byId(f.id);
    if (!sp) return;
    const vis = sp.visual;
    try {
      vis.setControls({ aileron: THREE.MathUtils.clamp(-sp.turn * 2, -1, 1), elevator: THREE.MathUtils.clamp((f.n - 1) / f.gMax, 0, 1), rudder: 0, flaps: 0, gear: 0 });
      if (f.ab !== f.abShown && vis.setAfterburner) {
        f.abShown = f.ab;
        for (let e = 1; e <= vis.engines.length; e++) vis.setAfterburner(e, f.ab ? 0.9 : 0, 1);
      }
    } catch {
      /* disposed */
    }
  }

  /** Stray-hit log: AI missiles whose target changed (flares, re-acquire) and that died next to the new one. */
  private trackMissiles(): void {
    const w = this.ctx.weapons as unknown as WeaponsLike | undefined;
    const pool = w?.pool;
    if (!pool || !w?.isLive) return;
    for (const s of this.tracked) {
      if (s.i < 0) continue;
      if (w.isLive(s.i, s.seq)) {
        s.x = pool.px[s.i];
        s.y = pool.py[s.i];
        s.z = pool.pz[s.i];
        const t = pool.targets[s.i];
        if (t) {
          s.key = t.key;
          s.label = t.label;
          s.tx = t.pos.x;
          s.ty = t.pos.y;
          s.tz = t.pos.z;
        }
        continue;
      }
      // gone: did it die on its new target?
      const d = Math.sqrt((s.x - s.tx) ** 2 + (s.y - s.ty) ** 2 + (s.z - s.tz) ** 2);
      if (s.key !== s.firstKey && !s.key.startsWith('flare') && d < 60) {
        this.stats.strays++;
        const who = this.fighters[s.shooter]?.name ?? 'a fighter';
        const line = `${who}'s missile (fired at ${s.firstKey === 'player' ? 'you' : this.labelOf(s.firstKey)}) found ${s.key === 'player' ? 'YOU' : s.label}`;
        this.strayLog.unshift(line);
        if (this.strayLog.length > 8) this.strayLog.length = 8;
        this.ctx.events.emit('toast', { text: `🎯 STRAY MISSILE · ${line}`, ms: 2600 });
      }
      s.i = -1;
    }
  }

  private labelOf(key: string): string {
    for (const f of this.fighters) if (f.target.key === key) return f.name;
    return key;
  }

  // ───────────────────────────── fate ─────────────────────────────
  private lastStand(f: Fighter): void {
    if (f.mode === 'ram') {
      // the ram never connected: the pilot gives up and ejects
      if (f.ramT > DCFG.lastStand.maxS && !f.ejected) this.eject(f);
      return;
    }
    if (!f.burning || f.standRolled) return;
    // an enemy on its tail: behind it within tailR, pointing at it
    const L = DCFG.lastStand;
    const W = this.world;
    const k = f.idx * 3;
    fwdOf(f, _d);
    let att = -1;
    const behind = (x: number, y: number, z: number): boolean => {
      const rx = x - W.pos[k], ry = y - W.pos[k + 1], rz = z - W.pos[k + 2];
      const d = Math.sqrt(rx * rx + ry * ry + rz * rz);
      return d < L.tailR && (rx * _d.x + ry * _d.y + rz * _d.z) / Math.max(1, d) < -0.3;
    };
    for (const q of this.fighters) {
      if (!q.alive || q.team === f.team || q.tgt !== f.idx) continue;
      const j = q.idx * 3;
      if (behind(W.pos[j], W.pos[j + 1], W.pos[j + 2])) {
        att = q.idx;
        break;
      }
    }
    if (att < 0 && f.lastBy === -2 && W.player.on && behind(W.player.x, W.player.y, W.player.z)) att = -2;
    if (att === -1) return;
    f.standRolled = true;
    this.stats.lastStands++;
    if (Math.random() < L.chance) {
      f.mode = 'ram';
      f.tgt = att;
      f.ramT = 0;
      f.breakT = 0;
      this.ctx.events.emit('dogfight.lastStand', { id: f.id, name: f.name, kind: 'ram' });
      this.ctx.events.emit('toast', { text: `🔥 LAST STAND · burning ${f.name} turns into ${att === -2 ? 'YOU' : this.fighters[att].name}!`, ms: 2600 });
    } else this.eject(f);
  }

  private eject(f: Fighter): void {
    const { ctx } = this;
    const sky = ctx.skyTraffic;
    const sp = sky?.byId(f.id);
    if (!sky || !sp) return;
    f.ejected = true;
    this.stats.ejects++;
    let ok = false;
    try {
      // C08: canopy, seat, chute; the empty jet holds its course, then dives into the nearest building
      const r = ctx.features.reactions?.ejectSky(f.id);
      ok = !!r && !r.startsWith('error');
    } catch (err) {
      reportError('[dogfight] eject', err);
    }
    if (!ok) {
      sky.control(f.id, null);
      sp.pilotless = true;
    }
    ctx.events.emit('dogfight.lastStand', { id: f.id, name: f.name, kind: 'eject' });
    ctx.events.emit('toast', { text: `⏏ ${f.name}'s pilot EJECTS · the empty jet flies on`, ms: 2200 });
  }

  private died(f: Fighter, sp: SkyPlane | null): void {
    f.alive = false;
    f.mode = 'dead';
    f.deadT = this.clock;
    f.gunT = 0;
    this.stats.kills++;
    const by = f.lastBy;
    const killer = by === -2 ? 'You' : by >= 0 ? (this.fighters[by]?.name ?? 'a fighter') : f.ejected ? 'its burning engine' : 'the ground';
    if (by >= 0 && this.fighters[by]) this.fighters[by].kills++;
    const weapon = f.ejected && by === -1 ? 'bailout' : f.lastWeapon || (by === -1 ? 'crash' : 'cannon');
    const e: KillEntry = { t: this.clock, killer, victim: f.name, weapon };
    this.kills.unshift(e);
    if (this.kills.length > 12) this.kills.length = 12;
    const pos = sp ? _p.copy(sp.pos) : _p.set(this.world.pos[f.idx * 3], this.world.pos[f.idx * 3 + 1], this.world.pos[f.idx * 3 + 2]);
    this.ctx.events.emit('dogfightKill', {
      killer, victim: f.name, weapon, victimId: f.id,
      killerTeam: by === -2 ? 'player' : by >= 0 ? TEAM_KEYS[this.fighters[by].team] : '', victimTeam: TEAM_KEYS[f.team], position: pos,
    });
    const near = sp ? sp.pos.distanceTo(this.ctx.engine.camera.position) < 6000 : false;
    if (near) this.ctx.events.emit('toast', { text: `💥 ${killer} ${by === -1 ? 'took' : 'shot down'} ${f.name}${weapon && by !== -1 ? ` · ${weapon}` : ''} · RED ${this.alive(0)} · BLUE ${this.alive(1)}`, ms: 2200 });
  }

  alive(team: number): number {
    let n = 0;
    for (const f of this.fighters) if (f.alive && f.team === team) n++;
    return n;
  }

  private endRules(dt: number): void {
    if (this.spawnLeft > 0) return;
    const r = this.alive(0), b = this.alive(1);
    if (r + b === 0) {
      this.end(false);
      return;
    }
    if (this.victoryT < 0 && (r === 0 || b === 0)) {
      this.victoryT = 0;
      this.winner = r > 0 ? 0 : 1;
      const w = TEAM_NAMES[this.winner].toUpperCase();
      this.ctx.events.emit('toast', { text: `🏆 ${w} WINS the dogfight · ${this.kills.length} down${this.playerSide === this.winner ? ' · with you on their wing' : ''}`, ms: 3200 });
    }
    if (this.victoryT >= 0) {
      this.victoryT += dt;
      if (this.victoryT > DCFG.end.victoryS) {
        this.end(false);
        return;
      }
    }
    // a fight never follows you across the world
    const sky = this.ctx.skyTraffic;
    const me = this.playerPos(_v) ?? this.ctx.engine.camera.position;
    let near = false;
    const R2 = DCFG.end.farR * DCFG.end.farR;
    for (const f of this.fighters) {
      if (!f.alive) continue;
      const sp = sky?.byId(f.id);
      if (sp && (sp.pos.x - me.x) ** 2 + (sp.pos.z - me.z) ** 2 < R2) {
        near = true;
        break;
      }
    }
    this.farT = near ? 0 : this.farT + dt;
    if (this.farT > DCFG.end.farS) this.end(false);
  }

  /** Live missiles fired by the fight's jets. */
  get missilesInAir(): number {
    let n = 0;
    for (const s of this.tracked) if (s.i >= 0) n++;
    return n;
  }

  get spawning(): number {
    return this.spawnLeft;
  }

  /** The fight centre (LOCAL) into out. */
  centre(out: THREE.Vector3): THREE.Vector3 {
    const off = this.ctx.origin.offset;
    return out.set(this.ax - off.x, this.alt, this.az - off.z);
  }

  /** "DOGFIGHT red 3 · blue 2 · missiles 2 · last kill …" */
  line(): string {
    if (!this.active) return 'no dogfight';
    const k = this.kills[0];
    const side = this.playerSide < 0 ? 'neutral' : `you fly ${TEAM_KEYS[this.playerSide]}`;
    return `DOGFIGHT red ${this.alive(0)} · blue ${this.alive(1)} · missiles ${this.missilesInAir} · ${side}${k ? ` · last kill ${k.killer} → ${k.victim} (${k.weapon})` : ''}${this.spawnLeft ? ` · ${this.spawnLeft} spawning` : ''}`;
  }

  info(): Record<string, unknown> {
    return {
      active: this.active, name: this.name, red: this.alive(0), blue: this.alive(1), spawning: this.spawnLeft,
      playerSide: this.playerSide < 0 ? 'neutral' : TEAM_KEYS[this.playerSide], winner: this.winner < 0 ? null : TEAM_KEYS[this.winner],
      missilesInAir: this.missilesInAir, line: this.line(), stats: this.stats, strays: this.strayLog.slice(0, 4),
      kills: this.kills.slice(0, 6),
      fighters: this.fighters.map((f) => ({ id: f.id, name: f.name, team: TEAM_KEYS[f.team], alive: f.alive, mode: f.mode, skill: +f.skill.toFixed(2), v: Math.round(f.v), g: +f.n.toFixed(1), gPeak: +f.nPeak.toFixed(1), gMax: f.gMax, aam: f.aam, flares: f.flares, kills: f.kills, burning: f.burning })),
    };
  }

  dispose(): void {
    this.end(true);
    for (const o of this.offs) o();
    this.offs.length = 0;
  }
}
