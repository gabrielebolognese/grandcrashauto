import * as THREE from 'three';
import { libMaterial } from '../../core/materials';
import { G } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable } from '../../game/registry';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicleHandle } from '../fleet/types';
import { emitDustRing, emitPuff } from '../heavy/fxkit';
import { MachineSound, rumble } from '../heavy/sfx';
import { flattenerCommand } from './agent';
import { RollerCamera } from './Cam';
import { FLAT } from './config';
import { CrushLine, type CrushResult, type CrushSource } from './CrushLine';
import { RunawayDrum } from './Drum';
import { DIMS, disposeRollerGeo, rollerGeo } from './geo';
import { DRUM_FILTER, Roller, wrap } from './Machine';
import { Pancake } from './Pancake';
import { chuff, whistle } from './sound';
import { Stickers } from './Stickers';
import { Strip } from './Strip';
import type { FlattenKind, FlattenerStats, IFlattener, RollerSize } from './types';

const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _imp = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _fl: FleetVehicleHandle[] = [];
const M = ['roller'] as const;

interface Slot {
  m: Roller;
  src: CrushSource;
  res: CrushResult;
  crushT: number;
  smokeT: number;
  chuffT: number;
  drum: RunawayDrum | null;
  roadT: number;
}

/**
 * T6-N10 · Flattener (feature 'flattener', mode 'roller'): the Tamper (12 t tandem roller) and the Flattener (60 m,
 * 6 000 t, kinematic), AI Flatteners and the roller parade, the runaway drum, the crush line, stickers (+ peel /
 * flutter), the ironed strip, VIBRO, the pancaked player car, camera, sound, HUD, `flattener …` commands.
 */
export class FlattenerSystem implements FeatureSystem, IFlattener {
  readonly name = 'flattener';
  readonly slots: Slot[] = [];
  /** The machine the player drives (or last drove). */
  player: Slot | null = null;
  active = false;
  readonly stickers: Stickers;
  readonly crush: CrushLine;
  strip: Strip | null = null;
  readonly pancakeCar: Pancake;
  readonly cam: RollerCamera;
  private sound: MachineSound;
  private chip: HudButtonHandle | null = null;
  private chipT = 0;
  readonly flat = { cars: 0, buildings: 0, props: 0 };
  // VIBRO
  private vibroT = 0;
  private vibroHeld = 0;
  private vibroN = 0;
  /** Agent: VIBRO for this many s. */
  vibroCmd = 0;
  /** Agent autopilot throttle / steer (null = the player's keys). */
  gasCmd: number | null = null;
  steerCmd: number | null = null;
  private quaked = false;
  // drum control
  private drumWasHeld = false;
  private drumDone = false;
  private playableObjs: Partial<Record<RollerSize, Playable>> = {};
  private realT = 0;
  private readonly focusV = new THREE.Vector3();

  constructor(readonly ctx: GameContext) {
    this.stickers = new Stickers(ctx);
    this.crush = new CrushLine(ctx, this.stickers);
    this.pancakeCar = new Pancake(ctx);
    this.cam = new RollerCamera(ctx);
    this.sound = new MachineSound(ctx);
    ctx.flattener = this;
    this.crush.onPlayer = (s) => this.runOver(s);
    this.crush.onCrush = (kind, at, mass, s) => this.crushed(kind, at, mass, s);
    const inp = ctx.input;
    inp.registerAction('flattener.vibro', { label: 'Roller: hold = VIBRO (ground-shaking pulses)', keys: [], pad: ['SPECIAL1'], touch: 'r1', modes: M, kind: 'hold' });
    inp.registerAction('flattener.drum', { label: 'Flattener: hold 0.6 s = uncouple the drum · press = re-couple', keys: ['KeyG'], pad: ['SPECIAL2'], touch: 'r2', modes: M, kind: 'hold' });
    inp.registerAction('flattener.whistle', { label: 'Roller: steam whistle', keys: ['KeyT'], pad: ['HORN'], touch: 'r3', modes: M });
    inp.registerAction('flattener.size', { label: 'Roller: swap Tamper ⇄ Flattener', keys: ['KeyV'], pad: ['SPECIAL3'], touch: 'r4', modes: M });
    const ui = ctx.ui;
    ui.addButton({ id: 'flattener.vibro', slot: 'r1', label: 'VIBRO', icon: '〰️', modes: M, action: 'flattener.vibro', active: () => this.vibroHeld > 0 });
    ui.addButton({
      id: 'flattener.drum', slot: 'r2', label: 'DRUM', icon: '🛢️', modes: M, action: 'flattener.drum',
      visible: () => this.player?.m.size === 'mega',
      progress: () => {
        const h = ctx.input.heldFor('flattener.drum');
        return h > 0 && !this.drumDone && this.player?.m.coupled ? Math.min(1, h / 0.6) : -1;
      },
    });
    ui.addButton({ id: 'flattener.whistle', slot: 'r3', label: 'WHISTLE', icon: '📯', modes: M, action: 'flattener.whistle' });
    ui.addButton({ id: 'flattener.size', slot: 'r4', label: 'SIZE', icon: '↕️', modes: M, action: 'flattener.size' });
    this.chip = ui.addButton({ id: 'flattener.meter', slot: 'chip', label: '', icon: '🛢️', modes: M, priority: 6, visible: () => this.active && !!this.player });
    ctx.events.on('originShift', ({ delta }) => this.originShift(delta.x, delta.z));
    ctx.events.on('physicsBudget.cleanup', ({ owner }) => {
      if (owner && owner !== 'flattener') return;
      this.clearAi();
    });
    // the touch nobody asked for: stickers are paper, blasts peel them up
    ctx.events.on('damage.hit', ({ input }) => {
      if ((input.kind !== 'explosion' && input.kind !== 'beam') || !(input.radius >= 3)) return;
      if (typeof input.source === 'string' && input.source.startsWith('flattener')) return;
      if (this.stickers.count === 0) return;
      this.stickers.peel(input.position, input.radius * 1.5 + FLAT.stickers.peelExtra, 1, null);
    });
  }

  // ─────────────────────────────── init ───────────────────────────────
  init(): void {
    const ctx = this.ctx;
    this.strip = new Strip(ctx);
    warmMaterials(ctx, [
      { material: libMaterial('vc.flat', ctx), shadow: true },
      { material: libMaterial('vc.glossy', ctx), shadow: true },
      { material: libMaterial('emissive.neon', ctx) },
      { material: this.stickers.material(), instanced: 'color' },
      { material: this.strip.material },
    ]);
    ctx.tasks.enqueue('flattener', () => {
      rollerGeo('tamper');
      return true;
    }, -1);
    ctx.tasks.enqueue('flattener', () => {
      rollerGeo('mega');
      return true;
    }, -1);
  }

  // ─────────────────────────────── spawn / control ───────────────────────────────
  private addSlot(size: RollerSize, x: number, z: number, yaw: number, ai: boolean): Slot | null {
    // AI cap: the oldest AI machine goes
    if (ai) {
      const cap = this.ctx.quality.level === 'high' ? FLAT.ai.max : FLAT.ai.paradeNLow + 1;
      const ais = this.slots.filter((s) => s.m.ai);
      while (ais.length >= cap) this.removeSlot(ais.shift()!);
    }
    const m = new Roller(this.ctx, size);
    m.place(x, z, yaw);
    m.ai = ai;
    if (ai) m.input.fwd = 1;
    const D = m.D;
    const slot: Slot = {
      m,
      src: { c: new THREE.Vector3(), fx: 0, fz: 1, up: new THREE.Vector3(0, 1, 0), halfW: D.W / 2, back: FLAT.crush.back, front: 1, speed: 0, R: D.R, mega: size === 'mega', buildings: size === 'mega', key: m.key },
      res: { cars: 0, buildings: 0, props: 0, blocked: false, building: null },
      crushT: 0,
      smokeT: 0,
      chuffT: 0,
      drum: null,
      roadT: 0,
    };
    this.slots.push(slot);
    emitDustRing(this.ctx, _p.set(x, m.pos.y, z), D.W * 0.5, 16, size === 'mega' ? 9 : 3, 0.76, size === 'mega' ? 6 : 1.4);
    if (size === 'mega') rumble(this.ctx, m.pos, 0.8);
    return slot;
  }

  private removeSlot(s: Slot): void {
    s.drum?.remove();
    s.drum = null;
    this.crush.forget(s.m.key);
    this.strip?.end(s.m.run);
    s.m.dispose();
    const i = this.slots.indexOf(s);
    if (i >= 0) this.slots.splice(i, 1);
    if (this.player === s) this.player = null;
  }

  private clearAi(): void {
    for (const s of this.slots.slice()) if (s.m.ai) this.removeSlot(s);
  }

  /** IFlattener.spawn: a machine at pose (default: ahead of the player). */
  spawn(kind: RollerSize, pose?: { position: THREE.Vector3; yaw: number } | null, ai = false): boolean {
    let x: number, z: number, yaw: number;
    if (pose) {
      x = pose.position.x;
      z = pose.position.z;
      yaw = pose.yaw;
    } else {
      const h = this.ctx.control.handoff();
      yaw = h.yaw;
      const d = kind === 'mega' ? 90 : 12;
      x = h.position.x + Math.sin(yaw) * d;
      z = h.position.z + Math.cos(yaw) * d;
    }
    return !!this.addSlot(kind, x, z, yaw, ai);
  }

  playable(size: RollerSize): Playable {
    const have = this.playableObjs[size];
    if (have) return have;
    const sys = this;
    const ctx = this.ctx;
    const p: Playable = {
      id: `flattener.${size}`,
      mode: 'roller',
      enter(h: Handoff) {
        sys.enter(size, h);
      },
      exit(): Handoff {
        const out = sys.handoffOut({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true }, true);
        sys.leave();
        return out;
      },
      place(h: Handoff) {
        const s = sys.player;
        if (s) {
          s.drum?.remove();
          s.drum = null;
          s.m.coupled = true;
          s.m.place(h.position.x, h.position.z, h.yaw);
          sys.strip?.end(s.m.run);
        } else sys.enter(size, h);
        sys.cam.reset(h.yaw);
      },
      handoff(out: Handoff) {
        return sys.handoffOut(out, false);
      },
      get focus() {
        const s = sys.player;
        if (!sys.active || !s) return null;
        // a loose drum rolling away: the world streams around it
        if (s.drum && s.drum.state !== 'winch' && s.drum.speed > 2) return sys.focusV.copy(s.drum.position);
        return sys.focusV.copy(s.m.pos);
      },
      explode() {
        const s = sys.player;
        if (!s) return;
        _p.copy(s.m.pos).addScaledVector(UP, s.m.D.R);
        if (typeof ctx.fx.blast === 'function') ctx.fx.blast({ position: _p.clone(), tier: s.m.size === 'mega' ? 'huge' : 'medium', radius: s.m.size === 'mega' ? 60 : 14, source: 'flattener.boiler' });
        ctx.events.emit('toast', { text: '💥 The boiler blows: the drum is loose', ms: 1800 });
        if (s.m.size === 'mega' && s.m.coupled) sys.uncouple(s);
      },
      reset() {
        const s = sys.player;
        if (!s) return;
        s.drum?.remove();
        s.drum = null;
        s.m.coupled = true;
        s.m.speed = 0;
        s.m.place(s.m.pos.x, s.m.pos.z, s.m.yaw);
      },
      interact() {
        void ctx.control.become('car');
        return true;
      },
    };
    this.playableObjs[size] = p;
    return p;
  }

  private enter(size: RollerSize, h: Handoff): void {
    // board a parked machine of that size nearby, else a new one behind the handoff (drive over what you came in)
    let best: Slot | null = null;
    let bd = 300 * 300;
    for (const s of this.slots) {
      if (s.m.size !== size || s.m.ai) continue;
      const d = s.m.pos.distanceToSquared(h.position);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    if (!best) {
      const back = size === 'mega' ? DIMS.mega.length + 12 : DIMS.tamper.length + 3.5;
      best = this.addSlot(size, h.position.x - Math.sin(h.yaw) * back, h.position.z - Math.cos(h.yaw) * back, h.yaw, false);
    }
    if (!best) return;
    this.player = best;
    this.active = true;
    this.vibroHeld = 0;
    this.quaked = false;
    this.cam.reset(best.m.yaw);
    this.ctx.events.emit('toast', {
      text: size === 'mega'
        ? '🛢️ FLATTENER · W/S drive · A/D steer · Shift steam · hold Space VIBRO · hold G uncouple the drum · T whistle · V size'
        : '🛢️ TAMPER · W/S drive · A/D steer · hold Space VIBRO · T whistle · V Flattener',
      ms: 4200,
    });
    whistle(this.ctx, best.m.pos, size === 'mega', 1.1);
  }

  private leave(): void {
    this.active = false;
    const s = this.player;
    if (s) {
      s.m.input.fwd = s.m.input.turn = 0;
      s.m.input.boost = false;
      s.m.input.brake = true;
    }
    this.vibroHeld = 0;
    this.vibroCmd = 0;
    this.gasCmd = this.steerCmd = null;
    this.sound.stop();
  }

  private handoffOut(out: Handoff, exiting: boolean): Handoff {
    const s = this.player;
    if (s) {
      const m = s.m;
      // beside the drum, on the right
      const d = exiting ? m.D.W / 2 + (m.size === 'mega' ? 8 : 2.5) : 0;
      out.position.set(m.pos.x - Math.cos(m.yaw) * d, m.pos.y, m.pos.z + Math.sin(m.yaw) * d);
      out.position.y = m.groundAt(out.position.x, out.position.z);
      out.yaw = m.yaw;
      out.velocity.set(Math.sin(m.yaw) * m.speed, 0, Math.cos(m.yaw) * m.speed);
    }
    out.pitch = 0;
    out.agl = 0;
    out.grounded = true;
    return out;
  }

  // ─────────────────────────────── actions ───────────────────────────────
  /** V: swap Tamper ⇄ Flattener in place (dust puff). */
  swapSize(): string {
    const s = this.player;
    if (!s) return 'error: not in a roller';
    const m = s.m;
    const next: RollerSize = m.size === 'mega' ? 'tamper' : 'mega';
    const x = m.pos.x, z = m.pos.z, yaw = m.yaw;
    this.removeSlot(s);
    const n = this.addSlot(next, x, z, yaw, false);
    if (!n) return 'error: swap failed';
    this.player = n;
    this.cam.reset(yaw);
    emitDustRing(this.ctx, _p.set(x, n.m.pos.y, z), next === 'mega' ? 40 : 4, 22, next === 'mega' ? 12 : 4, 0.8, next === 'mega' ? 8 : 2);
    whistle(this.ctx, n.m.pos, next === 'mega', 0.8);
    return next === 'mega' ? 'FLATTENER' : 'TAMPER';
  }

  uncouple(s: Slot): string {
    const m = s.m;
    if (m.size !== 'mega') return 'error: only the Flattener has a loose drum';
    if (!m.coupled || s.drum) return 'error: the drum is already loose';
    m.coupled = false;
    this.strip?.end(m.run);
    const d = new RunawayDrum(this.ctx, m);
    d.onDone = () => {
      if (s.drum === d) s.drum = null;
      whistle(this.ctx, m.pos, true, 0.9);
      this.ctx.events.emit('toast', { text: '🛢️ Drum coupled', ms: 1400 });
    };
    s.drum = d;
    _p.copy(m.pos).addScaledVector(UP, 2);
    this.ctx.events.emit('flattener.uncouple', { position: _p.clone() });
    emitDustRing(this.ctx, _p, m.D.W * 0.6, 20, 10, 0.75, 6);
    for (let k = 0; k < 6; k++) emitPuff(this.ctx, _v.set(m.pos.x + (Math.random() - 0.5) * 40, m.pos.y + m.D.R * 1.6, m.pos.z), UP, 6, 0.95, 6, 3);
    rumble(this.ctx, m.pos, 1);
    whistle(this.ctx, m.pos, true, 2.4);
    this.ctx.events.emit('toast', { text: '🛢️ THE DRUM IS LOOSE · G again = winch it back', ms: 2400 });
    this.ctx.events.emit('bigMoment', { position: _p.clone(), score: 2.4, kind: 'runaway', subject: m.drumG, radius: 40 });
    return 'the 1 800 t drum drops off its yoke and rolls';
  }

  recouple(s: Slot): string {
    if (!s.drum) return 'error: the drum is on';
    s.drum.startWinch();
    return 'the steam winch reels the drum back';
  }

  whistleNow(s: Slot | null = this.player): void {
    if (!s) return;
    const m = s.m;
    whistle(this.ctx, m.pos, m.size === 'mega', m.size === 'mega' ? 2 : 0.9);
    // a plume of steam from the whistle
    m.rearPoint(m.D.whistle, _p);
    for (let k = 0; k < 4; k++) emitPuff(this.ctx, _p, UP, m.size === 'mega' ? 7 : 2, 0.97, m.size === 'mega' ? 4 : 0.8, 2.5);
  }

  pancake(on: boolean): void {
    if (on) this.pancakeCar.squash();
    else this.pancakeCar.pump(true);
  }

  get pancaked(): boolean {
    return this.pancakeCar.on;
  }

  peel(center: THREE.Vector3, r: number, dir: THREE.Vector3 | null = null): number {
    return this.stickers.peel(center, r, 1, dir);
  }

  clear(): void {
    this.stickers.clear();
    this.strip?.clear();
    this.crush.clear();
  }

  // ─────────────────────────────── crush hooks ───────────────────────────────
  private runOver(s: CrushSource): void {
    if (this.pancakeCar.on) return;
    // you in the roller: your own parked car is fair game; driving the car: any machine gets you
    if (this.pancakeCar.squash()) this.ctx.events.emit('flattener.crush', { position: this.ctx.vehicle.state.position.clone(), kind: 'player', mass: 1500 });
    void s;
  }

  private crushed(kind: FlattenKind, at: THREE.Vector3, mass: number, s: CrushSource): void {
    if (kind === 'car' || kind === 'truck') this.flat.cars++;
    else if (kind === 'building') this.flat.buildings++;
    else this.flat.props++;
    this.ctx.events.emit('flattener.crush', { position: at, kind, mass });
    if (this.player && this.player.m.key === s.key) this.cam.shake(kind === 'building' ? 0.7 : kind === 'truck' ? 0.35 : 0.2);
  }

  get stats(): FlattenerStats {
    const s = this.player;
    const d = s?.drum ?? null;
    return {
      mode: this.active && s ? s.m.size : null,
      speed: s ? Math.round(s.m.speed * 36) / 10 : 0,
      drum: d ? (d.state === 'rest' ? 'rest' : 'rolling') : 'coupled',
      drumSpeed: d ? Math.round(d.speed * 36) / 10 : 0,
      stickers: this.stickers.count,
      flattened: { cars: this.flat.cars, buildings: this.flat.buildings, props: this.flat.props },
      pancaked: this.pancakeCar.on,
      ai: this.slots.filter((x) => x.m.ai).length,
      flutter: this.stickers.flutter,
    };
  }

  command(args: string[]): string {
    return flattenerCommand(this, args);
  }

  // ─────────────────────────────── loop ───────────────────────────────
  fixedUpdate(dt: number): void {
    this.crush.tick(dt);
    const pancaked = this.pancakeCar.on;
    const strip = this.strip;
    for (let i = this.slots.length - 1; i >= 0; i--) {
      const s = this.slots[i];
      if (!s) continue;
      const m = s.m;
      m.setDrumFilter(pancaked ? DRUM_FILTER & ~G.PLAYER : DRUM_FILTER);
      s.drum?.letPlayerPass(pancaked);
      if (m.ai) this.aiStep(s, dt);
      if (!m.alive) continue;
      m.fixedUpdate(dt);
      if (m.coupled && (s.crushT -= dt) <= 0) {
        s.crushT = 1 / FLAT.crush.hz;
        const src = s.src;
        src.c.copy(m.pos);
        src.fx = Math.sin(m.yaw);
        src.fz = Math.cos(m.yaw);
        src.up.copy(m.up);
        src.speed = Math.max(0, m.speed);
        const R = m.D.R;
        const h = Math.min(R, 2.4);
        src.front = Math.sqrt(R * R - (R - h) * (R - h)) + Math.abs(m.speed) / FLAT.crush.hz * 2 + (m.size === 'mega' ? 0.5 : 0.25);
        // reversing: the drum crushes behind too
        src.back = FLAT.crush.back + (m.speed < 0 ? src.front : 0);
        this.crush.sweep(src, s.res);
        if (s.res.blocked && m.speed > 0) m.speed = 0;
        if (s.res.building && m.size === 'mega') {
          rumble(this.ctx, s.res.building, 1);
          if (s === this.player) this.cam.shake(0.8);
        }
        if (Math.abs(m.speed) > 0.2) strip?.lay(m.run, m.pos.x, m.pos.y, m.pos.z, m.yaw, m.D.W / 2, m.size === 'mega' ? FLAT.strip.stepMega : FLAT.strip.stepTamper);
      }
      if (s.drum && strip) s.drum.fixedUpdate(dt, this.crush, strip);
    }
    this.vibroStep(dt);
  }

  /** AI: drive forward, follow the road ahead (≤ 20°/s), whistle now and then, gone after 6 km. */
  private aiStep(s: Slot, dt: number): void {
    const m = s.m;
    m.input.fwd = 1;
    m.input.brake = false;
    if ((m.aiWhistle -= dt) <= 0) {
      const [a, b] = FLAT.ai.whistleEvery;
      m.aiWhistle = a + Math.random() * (b - a);
      this.whistleNow(s);
    }
    if ((s.roadT -= dt) <= 0) {
      s.roadT = 1;
      // pure pursuit: the road pose nearest a point ahead (highway lane, or the city street via world.findRespawn),
      // shifted by this machine's file offset and pushed further along the road = the aim point
      const ahead = m.size === 'mega' ? 70 : 20;
      // probe from the file's own road line (a parade file 50 m off the lane still finds its road)
      const cy = Math.cos(m.yaw), sy = Math.sin(m.yaw);
      _p.set(m.pos.x + sy * ahead + cy * m.aiOff, m.pos.y, m.pos.z + cy * ahead - sy * m.aiOff);
      let yaw: number | null = null;
      try {
        let hp = this.ctx.highways?.findRespawn(_p, m.yaw, 60) ?? null;
        if (!hp) {
          const wp = this.ctx.world.findRespawn(_p, m.yaw);
          const reach = m.size === 'mega' ? 60 : 30;
          if (wp && (wp.position.x - _p.x) ** 2 + (wp.position.z - _p.z) ** 2 < reach * reach) hp = wp;
        }
        if (hp && Math.abs(wrap(hp.yaw - m.yaw)) < 1.2) {
          const fx = Math.sin(hp.yaw), fz = Math.cos(hp.yaw);
          // right = (−cos yaw, 0, sin yaw) = (−fz, fx)
          const tx = hp.position.x - fz * m.aiOff + fx * ahead * 0.5;
          const tz = hp.position.z + fx * m.aiOff + fz * ahead * 0.5;
          const aim = Math.atan2(tx - m.pos.x, tz - m.pos.z);
          // a crossing street at an intersection (≈ 90°) is ignored: straight on
          if (Math.abs(wrap(aim - m.yaw)) < 1.3) yaw = aim;
        }
      } catch {
        /* road queries */
      }
      m.aiYaw = yaw;
    }
    if (m.aiDist > FLAT.ai.range) this.removeSlot(s);
  }

  /** VIBRO: a ground-shaking pulse every 0.5 s at the player's drum (or the agent's `vibro` timer). */
  private vibroStep(dt: number): void {
    const s = this.player;
    const on = !!s && ((this.active && this.vibroHeld > 0) || this.vibroCmd > 0);
    if (this.vibroCmd > 0) this.vibroCmd = Math.max(0, this.vibroCmd - dt);
    if (!on || !s) {
      this.vibroT = 0;
      this.vibroN = 0;
      this.quaked = false;
      return;
    }
    this.vibroT -= dt;
    if (this.vibroT > 0) return;
    const C = FLAT.vibro;
    this.vibroT = C.period;
    this.vibroN++;
    const m = s.m;
    const ctx = this.ctx;
    const mega = m.size === 'mega';
    const r = mega ? C.rMega : C.rTamper;
    const c = _p.copy(m.pos);
    const shock = ctx.features.shockwave;
    try {
      shock?.spawn({ position: c.clone(), tier: mega ? 'medium' : 'small', reach: r, strength: mega ? 0.35 : 0.15, source: 'flattener.vibro', damage: false });
    } catch {
      /* F02 */
    }
    // cars hop
    const fleet = ctx.fleet as FleetSystem | undefined;
    if (fleet) {
      const n = fleet.near(c, r, _fl);
      for (let i = 0; i < n; i++) {
        const b = _fl[i].body;
        if (!b) continue;
        _imp.x = 0;
        _imp.y = b.mass() * C.kick;
        _imp.z = 0;
        b.applyImpulse(_imp, true);
      }
      _fl.length = 0;
    }
    const pv = ctx.vehicle;
    if (pv.active && pv.chassis && pv.state.position.distanceToSquared(c) < r * r) {
      _imp.x = 0;
      _imp.y = pv.chassis.mass() * C.kick;
      _imp.z = 0;
      pv.chassis.applyImpulse(_imp, true);
    }
    // stickers hop, the road cracks, glass gives on the 3rd pulse
    this.stickers.peel(c, r * 0.6, 0.22, null);
    if (ctx.craters && this.vibroN % 2 === 0) {
      const a = Math.random() * Math.PI * 2, d = r * (0.3 + Math.random() * 0.5);
      ctx.craters.mark(_v.set(c.x + Math.sin(a) * d, c.y, c.z + Math.cos(a) * d), mega ? 3 : 0.8, 'dirt', 180);
    }
    if (this.vibroN % 3 === 0) ctx.glass?.shatterSphere(_v.copy(c).addScaledVector(UP, 4), r * 0.5);
    emitDustRing(ctx, c, m.D.W * 0.55, 14, mega ? 6 : 2, 0.78, mega ? 4 : 1);
    rumble(ctx, c, mega ? 0.8 : 0.35);
    this.cam.shake(mega ? 0.45 : 0.25);
    // 6 s of it: a micro-quake (F13)
    if (!this.quaked && this.vibroN * C.period >= C.quakeAfter) {
      this.quaked = true;
      try {
        ctx.features.quake?.start({ magnitude: mega ? 3 : 2, position: c.clone(), source: 'flattener.vibro' });
        ctx.events.emit('toast', { text: '〰️ MICRO-QUAKE', ms: 1400 });
      } catch {
        /* F13 */
      }
    }
  }

  update(dt: number, alpha = 1): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    this.realT += realDt;
    const controlled = this.active && ctx.game.mode === 'roller' && !!this.player;
    if (controlled) this.readInput();
    for (const s of this.slots) {
      s.m.render(alpha);
      if (s.drum) s.drum.render(alpha);
      this.fxStep(s, realDt);
    }
    this.stickers.update(dt);
    this.strip?.flush();
    if (controlled) {
      const s = this.player!;
      const m = s.m;
      const d = s.drum;
      // follow the loose drum while it rolls
      if (d && d.state !== 'rest' && (d.speed > 2 || d.state === 'winch')) {
        const hv = d.body ? d.body.linvel(_rv) : null;
        const hd = hv && hv.x * hv.x + hv.z * hv.z > 1 ? Math.atan2(hv.x, hv.z) : m.yaw;
        _p.copy(d.position).addScaledVector(UP, -m.D.R);
        this.cam.update(realDt, _p, hd, m.D.R, m.D.R * 2.2, m.D.R * 2.5, true);
      } else this.cam.update(realDt, m.pos, m.yaw, m.D.R, m.D.height, m.D.length, m.size === 'mega');
      if (m.shake > 0) {
        this.cam.shake(m.shake);
        m.shake = 0;
      }
      const top = (m.cfg.boostKmh / 3.6);
      this.sound.update(ctx.game.state === 'driving', true, Math.min(1.2, Math.abs(m.speed) / top + 0.1), Math.abs(m.input.fwd), realDt);
      this.meter(realDt);
    }
  }

  uiUpdate(realDt: number): void {
    this.pancakeCar.update(realDt);
    if (this.active && (this.ctx.game.state !== 'driving' || this.ctx.game.mode !== 'roller')) this.sound.stop();
    // `?flattener=<commands>` deep link: once, 1.5 s into driving
    if (this.bootCmd && this.ctx.game.state === 'driving' && (this.bootT -= realDt) <= 0) {
      const c = this.bootCmd;
      this.bootCmd = null;
      try {
        console.info('[flattener] deep link:', this.ctx.commands.run(c.includes(';') || c.startsWith('flattener') ? c : `flattener ${c}`));
      } catch (err) {
        console.warn('[flattener] deep link failed', err);
      }
    }
  }

  private bootCmd: string | null = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('flattener') : null;
  private bootT = 1.5;

  private readInput(): void {
    const ctx = this.ctx;
    const s = this.player!;
    const m = s.m;
    const st = ctx.input.state;
    const pad = (ctx.input as { lastDevice?: string }).lastDevice === 'gamepad';
    // pad: RT / LT (the generic up / down) are gas / brake-reverse like in a car; VIBRO is SPECIAL1
    const my = THREE.MathUtils.clamp((st.moveY || 0) + (pad ? (st.up || 0) - (st.down || 0) : 0), -1, 1), mx = st.moveX || 0;
    m.input.fwd = THREE.MathUtils.clamp(this.gasCmd !== null && Math.abs(my) < 0.05 ? this.gasCmd : my, -1, 1);
    m.input.turn = THREE.MathUtils.clamp(this.steerCmd !== null && Math.abs(mx) < 0.05 ? this.steerCmd : mx, -1, 1);
    m.input.boost = !!st.boost;
    m.input.brake = !pad && (st.down || 0) > 0.3;
    // VIBRO: Space (generic up) or the action (pad SPECIAL1 / touch)
    const vib = (!pad && (st.up || 0) > 0.3) || ctx.input.held('flattener.vibro');
    this.vibroHeld = vib ? this.vibroHeld + ctx.engine.realDt : 0;
    if (ctx.input.pressed('flattener.whistle')) this.whistleNow(s);
    if (ctx.input.pressed('flattener.size')) this.swapSize();
    // G: hold 0.6 s = uncouple; press while loose = re-couple
    const held = ctx.input.held('flattener.drum');
    if (held) {
      if (!this.drumWasHeld && s.drum) {
        const r = this.recouple(s);
        if (r.startsWith('error')) ctx.events.emit('toast', { text: r.replace(/^error: /, ''), ms: 1400 });
        this.drumDone = true;
      } else if (!this.drumDone && m.coupled && ctx.input.heldFor('flattener.drum') >= 0.6) {
        this.drumDone = true;
        const r = this.uncouple(s);
        if (r.startsWith('error')) ctx.events.emit('toast', { text: r.replace(/^error: /, ''), ms: 1400 });
      }
    } else this.drumDone = false;
    this.drumWasHeld = held;
    // Enter skips the winch cutscene
    if (s.drum?.state === 'winch' && ctx.input.consume('skip')) s.drum.skip();
  }

  /** Smoke from the stacks, steam chuffs, the wading plume. */
  private fxStep(s: Slot, realDt: number): void {
    const m = s.m;
    const ctx = this.ctx;
    const cam = ctx.engine.camera.position;
    const d2 = cam.distanceToSquared(m.pos);
    if (d2 > (s === this.player ? 1500 * 1500 : 900 * 900)) return;
    const mega = m.size === 'mega';
    const load = Math.min(1, Math.abs(m.speed) / (m.cfg.kmh / 3.6));
    if ((s.smokeT -= realDt) <= 0) {
      s.smokeT = (mega ? 0.12 : 0.25) * (1.4 - load * 0.6);
      for (const st of m.D.stacks) {
        m.rearPoint(st, _p);
        emitPuff(ctx, _p, UP, mega ? 4 + load * 5 : 1.2, 0.32 + Math.random() * 0.12, mega ? 4.5 + load * 2 : 0.5, mega ? 6 : 2.5);
      }
    }
    if ((s.chuffT -= realDt) <= 0) {
      s.chuffT = Math.max(0.18, 0.8 - load * 0.6);
      if (Math.abs(m.speed) > 0.3 || m.input.fwd !== 0) chuff(ctx, m.pos, 0.4 + load * 0.6, mega);
    }
    if (m.wading && Math.random() < 0.5) {
      _p.set(m.pos.x + Math.sin(m.yaw) * m.D.R, m.pos.y + 1, m.pos.z + Math.cos(m.yaw) * m.D.R);
      emitPuff(ctx, _p, UP, mega ? 8 : 2, 0.97, mega ? 7 : 1.2, 3);
    }
  }

  private meter(realDt: number): void {
    if ((this.chipT -= realDt) > 0 || !this.chip) return;
    this.chipT = 0.25;
    const s = this.player;
    if (!s) return;
    const m = s.m;
    const d = s.drum;
    const drum = d ? (d.state === 'winch' ? 'winching' : d.state === 'rest' ? 'drum at rest' : `drum ${Math.round(d.speed * 3.6)} km/h`) : m.size === 'mega' ? 'drum on' : '';
    this.chip.setLabel(`${(Math.abs(m.speed) * 3.6).toFixed(0)} km/h · ${drum ? drum + ' · ' : ''}flat ${this.flat.cars} cars · ${this.flat.buildings} bldg · ${this.stickers.count} stickers${this.vibroHeld > 0 ? ' · VIBRO' : ''}`);
  }

  /** Spawn ▸ the steepest slope within reach of `at` (LOCAL): a parked Flattener facing downhill drops its drum. */
  runawayOnSlope(at: THREE.Vector3): string {
    const R = 450;
    let best = -1, bx = at.x, bz = at.z, byaw = 0;
    for (let ring = 1; ring <= 6; ring++) {
      const d = (ring / 6) * R;
      const n = 8 + ring * 4;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const x = at.x + Math.sin(a) * d, z = at.z + Math.cos(a) * d;
        const g = this.groundAt(x, z);
        const gx = (this.groundAt(x + 15, z) - this.groundAt(x - 15, z)) / 30;
        const gz = (this.groundAt(x, z + 15) - this.groundAt(x, z - 15)) / 30;
        const slope = Math.sqrt(gx * gx + gz * gz);
        // steep but not a cliff, a little bonus for being close
        const score = Math.min(slope, 0.7) - d / 6000;
        if (score > best && Number.isFinite(g)) {
          best = score;
          bx = x;
          bz = z;
          byaw = Math.atan2(-gx, -gz);
        }
      }
    }
    const s = this.addSlot('mega', bx, bz, byaw, false);
    if (!s) return 'error: no room';
    const r = this.uncouple(s);
    return r.startsWith('error') ? r : `runaway drum on a ${(Math.atan(Math.max(0, best)) * 57.3).toFixed(0)}° slope`;
  }

  /**
   * Spawn ▸ Roller parade: Flatteners down the nearest highway (toward you). A road wide enough for the whole wall
   * gets them abreast; a narrow highway gets ranks that fit (two drums never overlap: 52 m files), 90 m apart, each
   * rank re-snapped onto the road so the column follows its curves. The city keeps the full wall (it irons blocks).
   */
  parade(at: THREE.Vector3, yaw: number): string {
    const ctx = this.ctx;
    let px = at.x, pz = at.z, py = yaw;
    let onHw = false;
    try {
      const hh = ctx.highways?.findRespawn(at, yaw, 2000) ?? null;
      const hp = hh ?? ctx.world.findRespawn(at, yaw);
      if (hp) {
        px = hp.position.x;
        pz = hp.position.z;
        py = hp.yaw;
        onHw = !!hh;
      }
    } catch {
      /* road queries */
    }
    const n = ctx.quality.level === 'high' ? FLAT.ai.paradeN : FLAT.ai.paradeNLow;
    // 300 m up the road, facing back toward you
    let rx = px + Math.sin(py) * 300, rz = pz + Math.cos(py) * 300, ry = py;
    if (onHw) {
      const hp = this.hwPose(rx, rz, ry);
      if (hp) {
        rx = hp.x;
        rz = hp.z;
        ry = hp.yaw;
      }
    }
    const gap = FLAT.ai.paradeGap;
    let sp = onHw ? this.roadSpan(rx, rz, ry) : null;
    const roadW = sp ? sp.w : 0;
    // drum centres may overhang the road by 12 m a side (the guardrails go flat)
    const perRow = !sp ? n : Math.max(1, Math.min(n, Math.floor((sp.w + 24) / gap) + 1));
    const cx0 = rx, cz0 = rz;
    let placed = 0, rank = 0;
    while (placed < n) {
      const k = Math.min(perRow, n - placed);
      const c = sp ? sp.c : 0;
      // one file per rank: zigzag a little (a staggered column reads better than a conga line)
      const zig = k === 1 && rank > 0 ? (rank % 2 ? 1 : -1) * Math.min(roadW * 0.25, 10) : 0;
      const rX = -Math.cos(ry), rZ = Math.sin(ry);
      for (let j = 0; j < k; j++) {
        const off = c + (j - (k - 1) / 2) * gap + zig;
        const slot = this.addSlot('mega', rx + rX * off, rz + rZ * off, ry + Math.PI, true);
        if (slot) this.setFile(slot);
      }
      placed += k;
      rank++;
      if (placed >= n) break;
      // the next rank 90 m further up the road (following it when it bends)
      let nx = rx + Math.sin(ry) * 90, nz = rz + Math.cos(ry) * 90, ny = ry;
      const hp = onHw ? this.hwPose(nx, nz, ry) : null;
      if (hp) {
        nx = hp.x;
        nz = hp.z;
        ny = hp.yaw;
      }
      rx = nx;
      rz = nz;
      ry = ny;
      if (onHw) sp = this.roadSpan(rx, rz, ry) ?? sp;
    }
    const s = this.slots[this.slots.length - 1];
    if (s) this.whistleNow(s);
    ctx.events.emit('bigMoment', { position: _p.set(cx0, this.groundAt(cx0, cz0), cz0).clone(), score: 2.4, kind: 'parade', subject: s?.m.root ?? null, radius: 120 });
    return perRow >= n
      ? `parade: ${n} Flatteners abreast, 300 m up the road`
      : `parade: ${n} Flatteners, ${perRow} abreast in ${rank} ranks (road ${Math.round(roadW)} m wide), 300 m up the road`;
  }

  /** Highway pose near LOCAL (x, z) along yaw (its lane point and direction), or null. */
  private hwPose(x: number, z: number, yaw: number): { x: number; z: number; yaw: number } | null {
    try {
      const hp = this.ctx.highways?.findRespawn(_v.set(x, this.groundAt(x, z), z), yaw, 120);
      if (!hp || Math.abs(wrap(hp.yaw - yaw)) > 1.6) return null;
      return { x: hp.position.x, z: hp.position.z, yaw: hp.yaw };
    } catch {
      return null;
    }
  }

  /**
   * The highway's carriageway across LOCAL (x, z) (perpendicular to yaw, 2 m probes, ±70 m): centre offset along the
   * right vector and width, or null when no highway is there.
   */
  private roadSpan(x: number, z: number, yaw: number): { c: number; w: number } | null {
    const hw = this.ctx.highways;
    if (!hw) return null;
    const rX = -Math.cos(yaw), rZ = Math.sin(yaw);
    const on = (o: number): boolean => {
      try {
        return hw.isOnHighway(x + rX * o, z + rZ * o);
      } catch {
        return false;
      }
    };
    let best = NaN;
    for (let o = 0; o <= 70; o += 2) {
      if (on(o)) {
        best = o;
        break;
      }
      if (o > 0 && on(-o)) {
        best = -o;
        break;
      }
    }
    if (!Number.isFinite(best)) return null;
    let lo = best, hi = best;
    while (hi - best < 160 && on(hi + 2)) hi += 2;
    while (best - lo < 160 && on(lo - 2)) lo -= 2;
    return { c: (lo + hi) / 2, w: hi - lo + 2 };
  }

  /** An AI machine keeps its lateral file off the road pose it follows (parade ranks don't merge into one lane). */
  private setFile(s: Slot): void {
    const m = s.m;
    try {
      const hp = this.ctx.highways?.findRespawn(m.pos, m.yaw, 120) ?? this.ctx.world.findRespawn(m.pos, m.yaw);
      if (!hp) return;
      const rX = -Math.cos(hp.yaw), rZ = Math.sin(hp.yaw);
      const off = (m.pos.x - hp.position.x) * rX + (m.pos.z - hp.position.z) * rZ;
      m.aiOff = Math.max(-150, Math.min(150, off));
    } catch {
      /* road queries */
    }
  }

  groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  originShift(dx: number, dz: number): void {
    for (const s of this.slots) {
      s.m.originShift(dx, dz);
      s.drum?.originShift(dx, dz);
    }
    this.stickers.originShift(dx, dz);
    this.strip?.originShift(dx, dz);
    this.crush.originShift(dx, dz);
    this.cam.originShift(dx, dz);
  }

  dispose(): void {
    this.ctx.tasks.cancel('flattener');
    this.sound.stop();
    for (const s of this.slots.slice()) this.removeSlot(s);
    this.stickers.dispose();
    this.strip?.dispose();
    disposeRollerGeo();
    if (this.ctx.flattener === this) this.ctx.flattener = undefined;
  }
}
