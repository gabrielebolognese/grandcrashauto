import * as THREE from 'three';
import { RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { HudButtonHandle } from '../../game/contracts';
import type { PlayerVehicle } from '../../vehicle/PlayerVehicle';
import type { CarBuild } from '../../vehicle/CarBuild';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { CLING } from './config';
import { Clinger, type ClingHost, type SurfaceKind } from './Grip';
import { Convoy } from './Convoy';
import { Prints } from './Prints';
import { ClingSound } from './sound';

export const OWNER = 'clingtread';

export interface ClingStats {
  on: boolean;
  gripping: boolean;
  surface: SurfaceKind | 'air';
  steepDeg: number;
  normalY: number;
  height: number;
  convoy: number;
  convoyCrashed: number;
  prints: number;
  printsTotal: number;
  windows: number;
  arc: string | null;
  falls: number;
  bestFall: number;
}

export interface IClingtread {
  readonly on: boolean;
  set(on: boolean): string;
  readonly gripping: boolean;
  readonly normal: THREE.Vector3;
  letGo(): string;
  follow(n?: number): string;
  clear(): void;
  readonly stats: ClingStats;
  command(args: string[]): string;
}

declare module '../../core/events' {
  interface GameEvents {
    'clingtread.grip': { surface: SurfaceKind };
    'clingtread.letGo': { height: number };
    'clingtread.landing': { position: THREE.Vector3; height: number; speed: number };
    'clingtread.convoy': { count: number };
  }
}

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _dv = new THREE.Vector3();
const _fp = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };

export const CLING_DOC =
  'cling on|off|toggle · cling climb [<place>|nearest tower] (to the foot of the tallest tower near you / near a place, facing it, Clingtread on, rolling at it) · cling letgo · cling follow [n] (Follow me: nearby traffic climbs after you) · cling grip <0.5–3> · cling clear (prints + convoy) · cling status';

/**
 * T6-N11 · Clingtread (feature `clingtread`, slot preVehicle: the grip runs before the vehicle steps). The player's
 * Clinger rides whatever is driven (car / fleet car / truck = PlayerVehicle; bike / machine = their fleet vehicle);
 * prints, popping windows and facade chips under the tyres on steep faces; falls tracked from a let go into a landing
 * scaled by height; the camera's up follows the surface (CameraRig.setUpFrame); Follow me (Convoy).
 */
export class ClingtreadSystem implements FeatureSystem, IClingtread {
  readonly name = OWNER;
  readonly player: Clinger;
  readonly convoy: Convoy;
  prints: Prints | null = null;
  readonly sound: ClingSound;
  private host: ClingHost | null = null;
  private readonly hostObj: ClingHost = { body: null as unknown as RAPIER.RigidBody, controller: null };
  private wasGrip = false;
  private hbT = 0;
  private hornT = 0;
  private hornUsed = false;
  // tyre effects: per wheel distance accumulators + last point
  private acc = new Float32Array(16);
  private gacc = new Float32Array(16);
  private lastP: THREE.Vector3[] = [];
  private chipBudget = 0;
  private glassBudget = 0;
  private windows = 0;
  // camera
  private camOn = false;
  private camOffT = 0;
  private upSet = false;
  // fall
  private fall = { active: false, y0: 0, airT: 0, vMin: 0, speed: 0, cine: false };
  private falls = 0;
  private bestFall = 0;
  private slowT = 0;
  // climb command launch
  private launch = { t: 0, dir: new THREE.Vector3(), speed: 0 };
  private chip: HudButtonHandle | null = null;
  private chipState = '';
  private bootCmd: string | null = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('cling') : null;
  private bootT = 1.5;
  private traceN = 0;
  private traceT = 0;
  private tintRoot: THREE.Object3D | null = null;
  private tintOn = false;
  private tintT = 0;
  private readonly tintMats: THREE.MeshStandardMaterial[] = [];

  constructor(private ctx: GameContext) {
    this.player = new Clinger(ctx);
    this.convoy = new Convoy(ctx);
    this.sound = new ClingSound(ctx);
    for (let i = 0; i < 16; i++) this.lastP.push(new THREE.Vector3(NaN, 0, 0));
    this.player.onGrip = (kind, arc) => {
      this.ctx.events.emit('clingtread.grip', { surface: kind });
      if (arc || kind !== 'floor') this.sound.squelch(arc ? 1 : 0.6);
    };
    const modes = ['car', 'bike', 'machine'] as const;
    ctx.input.registerAction('clingtread.toggle', { label: 'Clingtread on / off (tyres that stick to walls and ceilings)', keys: ['KeyM'], touch: 'chip', modes: [...modes] });
    this.chip = ctx.ui.addButton({ id: 'clingtread.chip', slot: 'chip', label: 'CLING', icon: '⚪', modes: [...modes], action: 'clingtread.toggle', active: () => this.player.on, priority: 3, touchOnly: true });
    ctx.ui.addButton({
      id: 'clingtread.letgo', slot: 'context', label: 'LET GO', icon: '🫳', modes: [...modes], priority: 6,
      visible: () => this.player.gripping && this.player.steepDeg >= CLING.climbAngle,
      onPress: () => void this.letGo(),
      onLongPress: () => void this.follow(),
      longPressMs: 700,
    });
  }

  init(): void {
    const { ctx } = this;
    this.prints = new Prints(ctx);
    ctx.events.on('originShift', ({ delta }) => {
      this.convoy.onOriginShift(delta.x, delta.z);
      for (const p of this.lastP) p.x = NaN;
    });
    ctx.events.on('carSpawned', ({ build }) => {
      if (build?.tyres?.cling && !this.player.on) this.set(true, true); // a Become keeps the switch as it was
    });
    ctx.events.on('carReset', () => {
      this.convoy.clear();
      this.fall.active = false;
      this.player.release();
      this.fromBuild((ctx.vehicle as unknown as { build?: CarBuild | null }).build ?? null);
    });
    ctx.events.on('physicsBudget.cleanup', () => this.prints?.clear());
  }

  /** Clingtread follows the garage tyre option on spawn / reset. */
  private fromBuild(b: CarBuild | null): void {
    const want = !!b?.tyres?.cling;
    if (want !== this.player.on) this.set(want, true);
  }

  // ─────────────────────────────── API ───────────────────────────────
  get on(): boolean {
    return this.player.on;
  }

  get gripping(): boolean {
    return this.player.gripping;
  }

  get normal(): THREE.Vector3 {
    return this.player.n;
  }

  set(on: boolean, quiet = false): string {
    const was = this.player.on;
    this.player.on = on;
    this.tintT = 0;
    if (!on) {
      if (was && this.player.gripping) this.startFall(false);
      this.player.release();
      if (this.convoy.count) this.convoy.letGoAll();
    }
    if (was !== on && !quiet) {
      this.sound.chirp(on);
      this.ctx.events.emit('toast', { text: on ? '🟢 Clingtread ON: drive at a wall' : '⚪ Clingtread off', ms: 1400 });
    }
    return on ? 'clingtread on: drive at a wall' : 'clingtread off';
  }

  letGo(): string {
    const c = this.player;
    if (!c.on || !c.gripping) return 'error: not gripping anything';
    const honk = this.ctx.input.state.horn;
    this.startFall(true);
    c.release(CLING.regrip);
    // pop off the surface with a little spin: the world turns
    const b = this.host?.body;
    if (b) {
      const lv = b.linvel(_rv);
      _rv.x = lv.x + c.n.x * 2.5;
      _rv.y = lv.y + c.n.y * 2.5;
      _rv.z = lv.z + c.n.z * 2.5;
      b.setLinvel(_rv, true);
      const av = b.angvel(_rv);
      _rv.x = av.x + (Math.random() - 0.5) * 1.6;
      _rv.y = av.y + (Math.random() - 0.5) * 0.8;
      _rv.z = av.z + (Math.random() - 0.5) * 1.6;
      b.setAngvel(_rv, true);
    }
    this.sound.thwack();
    let extra = '';
    if (honk && this.convoy.count) extra = ` · the convoy lets go too (${this.convoy.letGoAll()})`;
    return `let go at ${Math.round(this.fall.y0 - this.groundAt(c.pos))} m${extra}`;
  }

  follow(n?: number): string {
    const c = this.player;
    if (!c.on) return 'error: Clingtread is off (cling on)';
    const size = n ?? (this.ctx.quality.isMobile ? CLING.convoySizePhone : CLING.convoySize);
    if (this.host) this.convoy.leadPos.copy(c.pos);
    else this.convoy.leadPos.copy(this.ctx.vehicle.state.position);
    const got = this.convoy.start(size, this.host?.body ?? null);
    this.ctx.events.emit('clingtread.convoy', { count: got });
    if (got) this.ctx.events.emit('toast', { text: `📯 Follow me! ${got} cars switch on Clingtread`, ms: 2200 });
    return got ? `follow me: ${got} cars follow your tyre prints` : 'error: no cars to follow you (drive a little first, or traffic dense)';
  }

  clear(): void {
    this.convoy.clear();
    this.prints?.clear();
  }

  get stats(): ClingStats {
    const c = this.player;
    return {
      on: c.on,
      gripping: c.gripping,
      surface: c.gripping ? c.surface : 'air',
      steepDeg: Math.round(c.steepDeg),
      normalY: Math.round(c.n.y * 100) / 100,
      height: this.host ? Math.round(c.pos.y - this.groundAt(c.pos)) : 0,
      convoy: this.convoy.count,
      convoyCrashed: this.convoy.crashed,
      prints: this.prints?.count ?? 0,
      printsTotal: this.prints?.total ?? 0,
      windows: this.windows,
      arc: c.arcKind,
      falls: this.falls,
      bestFall: Math.round(this.bestFall),
    };
  }

  private groundAt(p: THREE.Vector3): number {
    try {
      const g = this.ctx.world.groundHeightAt(p.x, p.z);
      return Number.isFinite(g) ? g : p.y;
    } catch {
      return p.y;
    }
  }

  // ─────────────────────────────── host ───────────────────────────────
  private resolveHost(): ClingHost | null {
    const ctx = this.ctx;
    const mode = ctx.game.mode as string;
    if (ctx.game.state !== 'driving' && ctx.game.state !== 'title' && ctx.game.state !== 'menu') return null;
    let body: RAPIER.RigidBody | null = null;
    let ctl: RAPIER.DynamicRayCastVehicleController | null = null;
    if (mode === 'car') {
      const v = ctx.vehicle as unknown as PlayerVehicle;
      if (!v.chassis || v.exploded || v.lock) return null;
      body = v.chassis;
      ctl = v.raycast;
    } else if (mode === 'bike' || mode === 'machine') {
      const fv = this.driven(mode);
      if (!fv?.body || fv.dead) return null;
      body = fv.body;
      ctl = fv.controller;
    }
    if (!body || !ctl || !body.isDynamic() || !body.isEnabled()) return null;
    this.hostObj.body = body;
    this.hostObj.controller = ctl;
    return this.hostObj;
  }

  /** The fleet vehicle under you in bike / machine mode. */
  private driven(mode: string): FleetVehicle | null {
    const f = this.ctx.features as Record<string, unknown>;
    if (mode === 'bike') return (f.bikes as { ride?: { fv?: FleetVehicle } | null } | undefined)?.ride?.fv ?? null;
    return (f.heavy as { machine?: { fv?: FleetVehicle } | null } | undefined)?.machine?.fv ?? null;
  }

  // ─────────────────────────────── per step ───────────────────────────────
  fixedUpdate(dt: number): void {
    const ctx = this.ctx;
    const c = this.player;
    const h = (this.host = this.resolveHost());
    // controls (read here so the vehicle's step after us sees the consumed triggers)
    this.controls(dt);
    const top = ((ctx.vehicle.state.turboActive ? CLING.wallTurboKmh : CLING.wallTopKmh) / 3.6);
    const gripping = c.step(dt, h, top);
    if (this.wasGrip && !gripping && c.on && !this.fall.active) this.startFall(false);
    this.wasGrip = gripping;
    // the car's own up (air auto-level, upside-down checks) follows the surface while gripping
    const planet = !!(ctx.features as { planetoid?: { active?: boolean } }).planetoid?.active;
    const v = ctx.vehicle as unknown as { setUp?(u: THREE.Vector3 | null): void };
    if (!planet && (ctx.game.mode as string) === 'car') {
      if (gripping && c.n.y < 0.95) {
        v.setUp?.(c.n);
        this.upSet = true;
      } else if (this.upSet) {
        v.setUp?.(null);
        this.upSet = false;
      }
    }
    this.machineUp(gripping);
    if (h && c.on) {
      this.convoy.leadPos.copy(c.pos);
      this.convoy.leadSpeed = Math.abs(c.vF);
      this.convoy.record(c.pos, gripping ? c.n : UP);
    }
    this.convoy.step(dt);
    if (h && gripping) this.tyreFx(dt);
    if (this.fall.active && h) this.stepFall(dt, h);
    this.stepLaunch(dt, h);
  }

  /** Bikes keep their lean / roll-over checks relative to the surface; tracks get the stick as their load. */
  private machineUp(gripping: boolean): void {
    const mode = this.ctx.game.mode as string;
    const f = this.ctx.features as Record<string, unknown>;
    const c = this.player;
    if (mode === 'bike') {
      const rig = (f.bikes as { ride?: { rig?: { up?: THREE.Vector3 } } | null } | undefined)?.ride?.rig;
      if (rig?.up) rig.up.copy(gripping ? c.n : UP);
    } else if (mode === 'machine') {
      const rig = (f.heavy as { machine?: { rig?: { clingG?: number } } | null } | undefined)?.machine?.rig;
      if (rig && rig.clingG !== undefined) rig.clingG = gripping ? CLING.stick * c.grip : 0;
    }
  }

  private controls(dt: number): void {
    const ctx = this.ctx;
    const input = ctx.input;
    const c = this.player;
    const mode = ctx.game.mode as string;
    if (input.pressed('clingtread.toggle')) this.set(!c.on);
    if (!input.enabled) {
      this.hbT = this.hornT = 0;
      return;
    }
    const st = input.state;
    const steep = c.gripping && c.steepDeg >= CLING.climbAngle;
    // hold handbrake 0.6 s on a wall / ceiling = let go
    const hb = mode === 'car' ? st.handbrake : st.up > 0.5;
    this.hbT = hb && steep ? this.hbT + dt : 0;
    if (this.hbT >= CLING.letGoHold) {
      this.hbT = 0;
      this.letGo();
    }
    // horn held 1 s: on a wall = Follow me; pad on flat ground = toggle
    if (st.horn) {
      this.hornT += dt;
      if (!this.hornUsed && this.hornT >= CLING.hornHold) {
        this.hornUsed = true;
        if (steep) this.follow();
        else if (input.lastDevice === 'gamepad' && !c.gripping) this.set(!c.on);
        else if (input.lastDevice === 'gamepad' && c.gripping && c.n.y > 0.82) this.set(!c.on);
      }
    } else {
      this.hornT = 0;
      this.hornUsed = false;
    }
    // Q / E on a wall = wall flip (the vehicle's own barrel roll needs air)
    if (steep && mode === 'car') {
      let dir = 0;
      if (input.consume('barrelLeft')) dir = -1;
      else if (input.consume('barrelRight')) dir = 1;
      if (dir && c.flip(dir)) {
        ctx.events.emit('stunt', { kind: 'barrelRoll', airTime: 1, distance: 0, rolls: 1 });
        this.sound.squelch(0.8);
      }
    }
  }

  // ─────────────────────────────── tyres on faces ───────────────────────────────
  private tyreFx(dt: number): void {
    const ctx = this.ctx;
    const c = this.player;
    this.chipBudget = Math.min(CLING.chipsPerS, this.chipBudget + CLING.chipsPerS * dt);
    this.glassBudget = Math.min(20, this.glassBudget + 20 * dt);
    const minCos = Math.cos((CLING.printMinDeg * Math.PI) / 180);
    const kmh = c.vel.length() * 3.6;
    _v.copy(c.vel);
    if (_v.lengthSq() < 0.25) _v.copy(c.fwd);
    for (let i = 0; i < c.wheels.length && i < 16; i++) {
      const w = c.wheels[i];
      const lp = this.lastP[i];
      if (!w.on) {
        lp.x = NaN;
        continue;
      }
      if (lp.x !== lp.x) {
        lp.copy(w.p);
        continue;
      }
      const d = lp.distanceTo(w.p);
      lp.copy(w.p);
      if (d > 4) continue;
      if (w.n.y > minCos) continue; // level ground: no prints, no wall effects
      this.acc[i] += d;
      this.gacc[i] += d;
      if (this.acc[i] >= CLING.printEvery) {
        this.acc[i] = 0;
        this.prints?.add(w.p, w.n, _v);
      }
      if (this.gacc[i] >= CLING.glassEvery) {
        this.gacc[i] = 0;
        const tag = w.col >= 0 ? ctx.physics.tagOf(w.col) : null;
        const building = tag?.kind === 'building' || tag?.material === 'glass';
        if (building && this.glassBudget >= 1 && ctx.glass) {
          this.glassBudget--;
          try {
            this.windows += ctx.glass.shatterAt(w.p, CLING.glassRadius);
          } catch {
            /* glass off */
          }
        }
        if (building && kmh > CLING.chipKmh && this.chipBudget >= 1) {
          this.chipBudget--;
          try {
            ctx.damage?.debris.burst(_p.copy(w.p).addScaledVector(w.n, 0.2), { count: 2, size: 0.22, look: 'concrete', velocity: _dv.copy(w.n).multiplyScalar(4), speed: 3 });
          } catch {
            /* damage off */
          }
          ctx.fx.dust(_p.copy(w.p).addScaledVector(w.n, 0.3), 0.6, 0xd9d2c5);
        }
      }
    }
  }

  // ─────────────────────────────── falls ───────────────────────────────
  private startFall(cine: boolean): void {
    const c = this.player;
    if (!this.host) return;
    const f = this.fall;
    f.active = true;
    f.y0 = c.pos.y;
    f.airT = 0;
    f.vMin = 0;
    f.speed = 0;
    const height = c.pos.y - this.groundAt(c.pos);
    f.cine = false;
    if (cine || height >= CLING.fallImpact) this.ctx.events.emit('clingtread.letGo', { height });
    if (cine && height > CLING.fallCinematic) {
      f.cine = true;
      this.slowT = 1.4;
      this.ctx.game.holdTimeScale(OWNER, 0.35);
      const g = 9.81;
      const tFall = Math.sqrt((2 * height) / g);
      try {
        const vis = (this.ctx.vehicle as unknown as { visual?: { root?: THREE.Object3D } | null }).visual?.root ?? null;
        this.ctx.features.director?.request({ position: c.pos.clone(), kind: 'clingtread.fall', prefer: 'side', subject: vis, duration: Math.min(6, tFall + 1.5), predictedAt: tFall, score: 2.2, radius: 20 });
      } catch {
        /* director off */
      }
    }
  }

  private stepFall(dt: number, h: ClingHost): void {
    const f = this.fall;
    const c = this.player;
    f.airT += dt;
    const t = h.body.translation(_rv);
    _fp.set(t.x, t.y, t.z);
    const lv = h.body.linvel(_rv);
    if (lv.y < f.vMin) f.vMin = lv.y;
    const sp = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
    if (sp > f.speed) f.speed = sp;
    this.sound.setWind(Math.min(1, -f.vMin / 70) * (f.airT > 0.2 ? 1 : 0));
    // landed: wheels down (re-gripped) or the fall speed collapsed
    const landed = f.airT > 0.35 && ((c.contacts > 0 && lv.y > f.vMin * 0.5) || (f.vMin < -10 && lv.y > f.vMin * 0.35));
    if (landed) {
      f.active = false;
      this.sound.setWind(0);
      this.land(_fp, f.y0 - _fp.y, Math.max(-f.vMin, f.speed * 0.8));
    } else if (f.airT > 40) {
      f.active = false;
      this.sound.setWind(0);
    }
  }

  /** The landing blast, scaled by the height of the fall. */
  private land(at: THREE.Vector3, height: number, speed: number): void {
    const ctx = this.ctx;
    if (height < CLING.fallImpact) return;
    this.falls++;
    this.bestFall = Math.max(this.bestFall, height);
    const p = at.clone();
    p.y = Math.min(p.y, this.groundAt(p) + 0.5);
    ctx.events.emit('clingtread.landing', { position: p, height, speed });
    try {
      ctx.damage?.apply({ position: p, radius: 4 + height * 0.03, impulse: Math.min(40, speed * 0.5), kind: 'impact', source: 'clingtread.landing', sourceRef: ctx.vehicle, legacyEvent: false });
    } catch {
      /* damage off */
    }
    ctx.fx.dust(p, Math.min(4, 1 + height / 50), 0xcbb89a);
    try {
      ctx.damage?.debris.burst(p, { count: Math.min(24, 6 + Math.floor(height / 12)), size: 0.5, look: 'dirt', speed: Math.min(24, 6 + height / 15) });
    } catch {
      /* damage off */
    }
    ctx.cameraRig.shake(Math.min(1, 0.3 + height / 300), 0.8);
    if (height > CLING.fallShock) {
      try {
        ctx.features.shockwave?.spawn({ position: p, tier: height > 250 ? 'huge' : 'medium', source: 'clingtread.landing', strength: Math.min(2, height / 150) });
      } catch {
        /* shockwave off */
      }
    }
    if (height > CLING.fallCrater) {
      try {
        ctx.craters?.add({ position: p, radius: 2 + height * 0.02, source: 'clingtread.landing' });
      } catch {
        /* craters off */
      }
    }
    if (speed > CLING.splitSpeed && (ctx.game.mode as string) === 'car') {
      const v = ctx.vehicle as unknown as PlayerVehicle;
      try {
        v.splitCar?.(speed);
      } catch {
        /* cannot split this one */
      }
    }
    if (height > CLING.fallCinematic) ctx.events.emit('bigMoment', { position: p, score: Math.min(3, 1 + height / 200), kind: 'clingtread.landing', radius: 4 + height * 0.05 });
  }

  // ─────────────────────────────── climb command launch ───────────────────────────────
  private stepLaunch(dt: number, h: ClingHost | null): void {
    const L = this.launch;
    if (L.speed <= 0) return;
    if (L.t > 0) {
      L.t -= dt;
      return;
    }
    // wait for the car (frozen until the ground under it streams in), at most 8 s
    if (!h) {
      if ((L.t -= dt) < -8) L.speed = 0;
      return;
    }
    L.speed = 0;
    // a rolling start at the wall (the agent's gas keeps it going)
    const vy = h.body.linvel(_rv).y;
    _rv.x = L.dir.x * L.speed;
    _rv.y = vy;
    _rv.z = L.dir.z * L.speed;
    h.body.setLinvel(_rv, true);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    this.prints?.update(dt);
    this.camera(dt);
    if ((this.tintT -= dt) <= 0) {
      this.tintT = 0.5;
      this.tint();
    }
    // HUD chip: green while gripping
    const s = !this.player.on ? 'off' : this.player.gripping ? 'grip' : 'on';
    if (s !== this.chipState && this.chip) {
      this.chipState = s;
      this.chip.setIcon(s === 'off' ? '⚪' : s === 'grip' ? '🟢' : '🟩');
      this.chip.setLabel(s === 'grip' ? `CLING ${this.player.surface.toUpperCase()}` : 'CLING');
    }
  }

  /** Green glow on the hero car's tyre material while Clingtread is on (emissive is a uniform: no recompile). */
  private tint(): void {
    const root = (this.ctx.vehicle as unknown as { visual?: { root?: THREE.Object3D } | null }).visual?.root ?? null;
    const on = this.player.on;
    if (root === this.tintRoot && on === this.tintOn) return;
    if (root !== this.tintRoot) {
      this.tintMats.length = 0;
      root?.traverse((o) => {
        const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
        if (m && !Array.isArray(m) && m.name === 'carTyre' && m.emissive && !this.tintMats.includes(m)) this.tintMats.push(m);
      });
      this.tintRoot = root;
    }
    this.tintOn = on;
    for (const m of this.tintMats) {
      m.emissive.setHex(on ? 0x2bff7a : 0x000000);
      m.emissiveIntensity = on ? 0.45 : 1;
    }
  }

  uiUpdate(realDt: number): void {
    // `?cling=<gca commands>` deep link (video maker / smoke): runs once 1.5 s into driving, then traces the state
    if (this.bootCmd && this.ctx.game.state === 'driving' && (this.bootT -= realDt) <= 0) {
      const cmd = this.bootCmd;
      this.bootCmd = null;
      this.traceN = 12;
      this.traceT = 1;
      try {
        console.warn('[cling] boot command:', cmd, '→', this.ctx.commands.run(cmd));
      } catch (err) {
        console.warn('[cling] boot command failed', err);
      }
    }
    if (this.traceN > 0 && (this.traceT -= realDt) <= 0) {
      this.traceT = 1.5;
      this.traceN--;
      const p = this.ctx.vehicle.state.position;
      console.warn(`[cling] trace y ${p.y.toFixed(1)} ${Math.round(this.ctx.vehicle.state.speedKmh)} km/h ${JSON.stringify(this.stats)}`);
    }
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale(OWNER, null);
    }
  }

  private camera(dt: number): void {
    const ctx = this.ctx;
    const rig = ctx.cameraRig;
    if (!rig.setUpFrame) return;
    const planet = !!(ctx.features as { planetoid?: { active?: boolean } }).planetoid?.active;
    const c = this.player;
    const want = !planet && CLING.cameraRoll && !!this.host && (ctx.game.mode as string) === 'car' && c.gripping && (c.steepDeg >= CLING.climbAngle || c.arcLeft > 0);
    if (want) {
      if (!this.camOn) rig.setUpFrame(OWNER, c.n, c.pos);
      else rig.setUpFrame(OWNER, c.n);
      this.camOn = true;
      this.camOffT = 0;
      return;
    }
    if (!this.camOn) return;
    // back to world up: level ground keeps the frame (it eases to up), a fall drops it after 0.3 s
    this.camOffT += dt;
    rig.setUpFrame(OWNER, UP);
    if (this.camOffT > (c.gripping ? 1.2 : CLING.cameraEase)) {
      rig.setUpFrame(OWNER, null);
      this.camOn = false;
    }
  }

  // ─────────────────────────────── commands ───────────────────────────────
  command(args: string[]): string {
    const sub = args[0] ?? 'status';
    switch (sub) {
      case 'on':
        return this.set(true);
      case 'off':
        return this.set(false);
      case 'toggle':
        return this.set(!this.player.on);
      case 'letgo':
      case 'let':
      case 'drop':
        return this.letGo();
      case 'follow':
      case 'convoy': {
        const n = Number(args[1]);
        return this.follow(Number.isFinite(n) && n > 0 ? Math.min(16, Math.round(n)) : undefined);
      }
      case 'grip': {
        const g = Number(args[1]);
        if (!Number.isFinite(g)) return `grip ${this.player.grip}`;
        this.player.grip = THREE.MathUtils.clamp(g, 0.5, 3);
        return `grip ${this.player.grip} × ${CLING.stick} g on walls`;
      }
      case 'climb':
        return this.climb(args.slice(1));
      case 'clear':
        this.clear();
        return 'clingtread: prints and convoy cleared';
      case 'status':
        return JSON.stringify(this.stats);
      default:
        return `error: ${CLING_DOC}`;
    }
  }

  /** Teleport to the foot of the tallest tower near you (or near a place), facing it, Clingtread on, rolling at it. */
  climb(words: string[]): string {
    const ctx = this.ctx;
    let w = words.filter((x) => x !== 'nearest' && x !== 'tallest' && x !== 'tower' && x !== 'the');
    const near = new THREE.Vector3().copy(this.host ? this.player.pos : ctx.vehicle.state.position);
    let label = 'the tallest tower near you';
    if (w.length) {
      const t = ctx.commands.findTarget(words);
      if (!t) return `error: no place "${words.join(' ')}"`;
      near.set(t.x - ctx.origin.offset.x, near.y, t.z - ctx.origin.offset.z);
      label = t.name;
      w = [];
    }
    const lots = ctx.world.data?.buildings ?? [];
    let best: (typeof lots)[number] | null = null;
    let bestS = -Infinity;
    for (const b of lots) {
      const dx = b.x - near.x, dz = b.z - near.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > 3000 * 3000 || b.h < 25) continue;
      const s = b.h - Math.sqrt(d2) * 0.03;
      if (s > bestS) (bestS = s), (best = b);
    }
    if (!best) return 'error: no tower within 3 km (try: teleport downtown; cling climb)';
    // the face that looks most toward where we come from
    const cy = Math.cos(best.yaw), sy = Math.sin(best.yaw);
    const ax = new THREE.Vector3(cy, 0, -sy);
    const az = new THREE.Vector3(sy, 0, cy);
    const to = new THREE.Vector3(near.x - best.x, 0, near.z - best.z);
    if (to.lengthSq() < 1) to.set(0, 0, 1);
    const faces = [
      { n: ax.clone(), half: best.w / 2 },
      { n: ax.clone().negate(), half: best.w / 2 },
      { n: az.clone(), half: best.d / 2 },
      { n: az.clone().negate(), half: best.d / 2 },
    ];
    faces.sort((a, b) => b.n.dot(to) - a.n.dot(to));
    const f = faces[0];
    const start = new THREE.Vector3(best.x, 0, best.z).addScaledVector(f.n, f.half + 70);
    start.y = this.groundAt(start);
    const dir = f.n.clone().negate();
    const yaw = Math.atan2(dir.x, dir.z);
    this.set(true, true);
    try {
      ctx.control.place({ position: start, velocity: new THREE.Vector3(), yaw, pitch: 0, agl: 0, grounded: true });
    } catch (err) {
      return `error: could not place you (${String(err)})`;
    }
    this.launch.t = 0.7;
    this.launch.dir.copy(dir);
    this.launch.speed = 26; // consumed by stepLaunch
    if (ctx.commands.has('gas')) {
      try {
        ctx.commands.exec('gas 1');
      } catch {
        /* no agent */
      }
    }
    return `clingtread on, rolling at ${label} (${Math.round(best.h)} m tall, 70 m ahead): keep the gas down`;
  }

  dispose(): void {
    this.convoy.clear();
    this.player.release();
    this.player.attach(null);
    this.prints?.dispose();
    this.prints = null;
    this.sound.dispose();
    if (this.camOn) this.ctx.cameraRig.setUpFrame?.(OWNER, null);
    this.ctx.game.holdTimeScale(OWNER, null);
  }
}
