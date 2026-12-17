import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable } from '../../game/registry';
import type { Pose } from '../../world/types';
import { stockBuild, type CarBuild } from '../../vehicle/CarBuild';
import { JUNK_HOOK } from '../../vehicle/junkHook';
import { libMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { JUNK } from './config';
import { cloneJunk, decodeJunk, encodeJunk, junkStats, layout, normalizeJunkBuild, partCap, type JunkBuild, type JunkStats } from './Build';
import { BLUEPRINTS, blueprint, type Blueprint } from './blueprints';
import { Machine, type MachineShared } from './Machine';
import { LooseParts } from './Loose';
import { JunkSound } from './sound';
import { Wrecker } from '../absurd/Wrecker';
import { ExplodedOverlay } from './Exploded';
import { flameAssets } from './Visual';
import { Studio } from './Studio';
import { ParkedMachine } from './Parked';
import { JunkGuns } from './Guns';
import './junkworks.css';

/**
 * T6-N15 · Junkworks: build a machine out of ~40 parts in the garage, drive it, watch it shed its parts. The system
 * owns the current studio build (saved with 8 slots), turns JunkBuilds into PlayerVehicle bodies (JUNK_HOOK), steps
 * the driven machine (thrust, wings, bolts…), the loose parts, the wrecking ball rig and the exploded view.
 */

export interface IJunkworks {
  readonly build: JunkBuild;
  setBuild(b: JunkBuild): void;
  drive(b?: JunkBuild): string;
  explodeView(): boolean;
  detach(part: string): string;
  readonly blueprints: readonly Blueprint[];
  encode(b: JunkBuild): string;
  decode(s: string): JunkBuild | null;
  readonly stats: JunkStats;
  /** the machine being driven (null = none) */
  readonly driving: boolean;
  /** the garage studio (Garage ▸ Junkworks tab) */
  readonly studio: Studio;
}

declare module '../../game/features' {
  interface FeatureMap {
    junkworks: IJunkworks;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    'junkworks.built': { parts: number; mass: number };
    'junkworks.detach': { part: string; speed: number };
    'junkworks.exploded': { parts: number };
    /** T6-N15-b: a balloon popped (position REUSED) */
    'junkworks.pop': { position: THREE.Vector3 };
  }
}

export interface JunkSave {
  current: JunkBuild | null;
  slots: (JunkBuild | null)[];
  /** T6-N15-b: live tuning (`junk tune`, God ▸ World ▸ Junkworks sliders), kept across sessions */
  tune?: Record<string, number>;
}

/** `junk tune <key> <value>`: short key → CONFIG.features.junkworks field, sane range. */
export const TUNE: Record<string, { field: keyof typeof JUNK; min: number; max: number; what: string }> = {
  bolts: { field: 'boltScale', min: 0.05, max: 10, what: 'bolt strength ×' },
  wing: { field: 'wingLift', min: 0, max: 4, what: 'wing lift N/(m/s)²/m²' },
  stall: { field: 'wingStall', min: 0.1, max: 1, what: 'wing stall angle (rad)' },
  skid: { field: 'skidSteer', min: 0, max: 20, what: 'skid steer yaw accel (rad/s²)' },
  skidrate: { field: 'skidRate', min: 0.2, max: 4, what: 'skid steer yaw rate (rad/s)' },
  scrub: { field: 'skidScrub', min: 0, max: 3, what: 'skid steer scrub share' },
  thrust: { field: 'thrustScale', min: 0, max: 5, what: 'thrust ×' },
  balloon: { field: 'balloonLift', min: 0, max: 20000, what: 'balloon lift (N)' },
  recoil: { field: 'recoil', min: 0, max: 20, what: 'gun recoil ×' },
};

const _v = new THREE.Vector3();

export class JunkSystem implements FeatureSystem, IJunkworks, MachineShared {
  readonly name = 'junkworks';
  readonly loose: LooseParts;
  readonly sound: JunkSound;
  readonly wrecker: Wrecker;
  readonly overlay: ExplodedOverlay;
  machine: Machine | null = null;
  private store: { data: JunkSave; update(fn: (d: JunkSave) => void): void } | null = null;
  private cur: JunkBuild;
  /** `junk boost s`: boosters forced on for s more seconds (video maker) */
  boostT = 0;
  readonly playable: Playable;
  private nextBuild: JunkBuild | null = null;
  readonly blueprints = BLUEPRINTS;
  private studioObj: Studio | null = null;
  /** Spawn ▸ Junkworks: parked machines (no AI), and their colliders → part */
  readonly parked: ParkedMachine[] = [];
  private parkedByCol = new Map<number, { pm: ParkedMachine; part: number }>();
  /** T6-N15-b: gun / turret parts = the car host's weapon mounts */
  readonly guns: JunkGuns;
  /** config defaults before any saved tuning (`junk tune reset`) */
  private tuneDefaults: Record<string, number> = {};

  get studio(): Studio {
    return (this.studioObj ??= new Studio(this));
  }

  constructor(readonly ctx: GameContext) {
    this.loose = new LooseParts(ctx);
    this.sound = new JunkSound(ctx);
    this.wrecker = new Wrecker(ctx);
    this.overlay = new ExplodedOverlay(ctx);
    this.guns = new JunkGuns(ctx);
    this.loose.popSound = this.sound;
    this.cur = cloneJunk(BLUEPRINTS[0].build);
    this.playable = this.makePlayable('junkworks.drive', () => this.nextBuild ?? this.cur);
    ctx.ui.addButton({
      id: 'junkworks.alt', slot: 'r6', label: 'ALT', icon: '⚫', modes: ['car'], priority: 4, touchOnly: true,
      visible: () => !!this.machine?.alive && this.machine.hasAlt,
      onHold: (down) => (this.touchAlt = down),
    });
  }

  touchAlt = false;
  /** `?junkcmd=<gca commands>`: run 1.5 s into driving (smoke / video maker) */
  private deepLink: string | null = null;
  private deepT = 0;

  uiUpdate(realDt: number): void {
    if (!this.deepLink || this.ctx.game.state !== 'driving') return;
    this.deepT += realDt;
    if (this.deepT < 1.5) return;
    const cmd = this.deepLink;
    this.deepLink = null;
    try {
      console.warn('[junk] deep link →', this.ctx.commands.run(cmd).split('\n')[0]);
    } catch (err) {
      console.error('[junk] deep link failed', err);
    }
  }

  init(): void {
    const ctx = this.ctx;
    this.store = ctx.save.feature<JunkSave>('junkworks', { current: null, slots: new Array(8).fill(null) });
    const saved = normalizeJunkBuild(this.store.data.current, this.cap);
    if (saved) this.cur = saved;
    const J = JUNK as unknown as Record<string, number>;
    for (const k in TUNE) this.tuneDefaults[k] = J[TUNE[k].field];
    const tune = this.store.data.tune;
    if (tune) for (const k in tune) if (TUNE[k] && Number.isFinite(tune[k])) J[TUNE[k].field] = tune[k];
    const qs = new URLSearchParams(location.search);
    this.deepLink = qs.get('junkcmd');
    const url = qs.get('junk');
    const fromUrl = url ? decodeJunk(url) : null;
    if (fromUrl) this.cur = fromUrl;
    JUNK_HOOK.make = (junk) => this.make(junk);
    this.wrecker.init();
    this.overlay.init();
    const fa = flameAssets();
    warmMaterials(ctx, [
      { material: libMaterial('vc.flat') },
      { material: libMaterial('vc.flat'), instanced: true },
      { material: libMaterial('glass') },
      { material: libMaterial('emissive.neon') },
      { material: fa.mat, instanced: true, geometry: fa.geo },
    ]);
    ctx.events.on('contact', (e) => {
      const m = this.machine;
      if (m && m.body) {
        if (!m.onContact(e.h1, e.force, e.h2)) m.onContact(e.h2, e.force, e.h1);
      }
      if (this.loose.count) this.loose.onContact(e.h1) || this.loose.onContact(e.h2);
      if (this.parked.length) {
        const a = this.parkedByCol.get(e.h1) ?? this.parkedByCol.get(e.h2);
        a?.pm.onContact(a.part, e.force);
      }
    });
    ctx.events.on('damage.hit', (e) => {
      const m = this.machine;
      const inp = e.input;
      if (inp.kind !== 'explosion' || (inp.source ?? '').startsWith('junkworks.frame')) return;
      if (m && m.body) m.onBlast(inp.position, inp.radius, inp.impulse);
      for (const p of this.parked) p.onBlast(inp.position, inp.radius, inp.impulse);
    });
    ctx.events.on('originShift', ({ delta }) => this.wrecker.originShift(delta.x, delta.z));
    ctx.events.on('physicsBudget.cleanup' as never, () => {
      this.loose.clear();
      for (const p of this.parked.splice(0)) p.despawn();
    });
  }

  get cap(): number {
    const phone = this.ctx.quality.level === 'low' || (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches);
    return partCap(phone);
  }

  // ─────────────────────────── the hook PlayerVehicle calls ───────────────────────────
  private make(junk: unknown): Machine | null {
    const b = normalizeJunkBuild(junk, this.cap);
    if (!b) return null;
    const L = layout(b, this.cap);
    if (!L.parts.length) return null;
    this.loose.clear();
    const m = new Machine(this, b, L);
    this.machine = m;
    return m;
  }

  gone(m: Machine): void {
    if (this.machine === m) this.machine = null;
    this.guns.release();
    this.overlay.clear();
    this.touchAlt = false;
  }

  // ─────────────────────────── IJunkworks ───────────────────────────
  get build(): JunkBuild {
    return this.cur;
  }

  setBuild(b: JunkBuild): void {
    this.cur = cloneJunk(b);
    this.store?.update((d) => (d.current = cloneJunk(b)));
  }

  get stats(): JunkStats {
    return junkStats(this.cur, this.cap);
  }

  get driving(): boolean {
    return !!this.machine?.alive;
  }

  encode(b: JunkBuild): string {
    return encodeJunk(b);
  }

  decode(s: string): JunkBuild | null {
    return decodeJunk(s);
  }

  slots(): (JunkBuild | null)[] {
    return (this.store?.data.slots ?? []).map((s) => normalizeJunkBuild(s, this.cap));
  }

  saveSlot(i: number, b: JunkBuild): void {
    this.store?.update((d) => {
      while (d.slots.length < 8) d.slots.push(null);
      d.slots[i] = cloneJunk(b);
    });
  }

  clearSlot(i: number): void {
    this.store?.update((d) => {
      if (i < d.slots.length) d.slots[i] = null;
    });
  }

  /** The CarBuild that IS this machine (the vehicle drives `junk`; the rest keeps the car code paths happy). */
  carBuild(b: JunkBuild): CarBuild {
    const c = stockBuild('suv');
    c.paint.color = '#f2b233';
    c.junk = cloneJunk(b);
    return c;
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Spawn the machine as the player vehicle at a hand-off pose (keeps the speed). */
  spawnAt(b: JunkBuild, h: Handoff, playable: Playable): void {
    const ctx = this.ctx;
    const pose: Pose = { position: { x: h.position.x, y: h.grounded ? this.groundAt(h.position.x, h.position.z) : h.position.y, z: h.position.z }, yaw: h.yaw };
    ctx.vehicle.spawn(this.carBuild(b), pose);
    (ctx.vehicle as { playable: Playable | null }).playable = playable;
    const body = ctx.vehicle.chassis;
    if (body && h.velocity.lengthSq() > 0.01) body.setLinvel({ x: h.velocity.x, y: h.velocity.y, z: h.velocity.z }, true);
    try {
      ctx.cameraRig.setMode('chase');
      ctx.cameraRig.snap();
    } catch {
      /* camera not ready */
    }
  }

  /** Drive a build now (the current studio build without an argument). */
  drive(b?: JunkBuild): string {
    const ctx = this.ctx;
    const build = b ? normalizeJunkBuild(b, this.cap) : this.cur;
    if (!build || !build.parts.length) return 'error: an empty build (add parts first)';
    if (b) this.setBuild(build);
    if (ctx.game.state !== 'driving' && ctx.game.state !== 'paused') {
      if (ctx.game.state === 'garage') ctx.game.driveFromGarage(ctx.save.data.garage.current);
      else return 'error: start driving first';
    }
    this.nextBuild = build;
    if (ctx.game.mode === 'car') {
      const h = this.playable.handoff(blankHandoff());
      if (!ctx.vehicle.active) h.grounded = true;
      this.spawnAt(build, h, this.playable);
    } else void ctx.control.become('junkworks.drive');
    const L = layout(build, this.cap);
    return `driving "${build.name}": ${L.parts.length} parts, ${Math.round(L.mass)} kg, ${L.wheels.length} wheel rays${L.dropped ? ` (${L.dropped} floating parts dropped)` : ''}`;
  }

  explodeView(): boolean {
    const m = this.machine;
    let any = false;
    for (const p of this.parked) if (p.alive) (p.explodeAll(), (any = true));
    if (!m?.alive) return any;
    this.ctx.vehicle.explode();
    return true;
  }

  /** Spawn ▸ Junkworks: a parked machine (≤ 6: the oldest goes). */
  spawnParked(b: JunkBuild, at: THREE.Vector3, yaw: number): ParkedMachine | null {
    const build = normalizeJunkBuild(b, this.cap);
    if (!build) return null;
    const L = layout(build, this.cap);
    if (!L.parts.length) return null;
    while (this.parked.length >= 6) this.parked.shift()!.despawn();
    const pm = new ParkedMachine(this.ctx, L, this.loose, this.parkedByCol, at, yaw);
    this.parked.push(pm);
    return pm;
  }

  detach(part: string): string {
    const m = this.machine;
    if (!m?.alive) return 'error: not driving a Junkworks machine';
    return m.detachByName(part);
  }

  /** `junk pop`: every balloon on the driven machine goes bang (a ripple). */
  popAll(): string {
    const m = this.machine;
    if (!m?.alive) return 'error: not driving a Junkworks machine';
    const n = m.popAllBalloons();
    return n ? `popping ${n} balloon${n > 1 ? 's' : ''}` : 'no balloons on this machine';
  }

  makePlayable(id: string, get: () => JunkBuild): Playable {
    const ctx = this.ctx;
    const focus = new THREE.Vector3();
    const self: Playable = {
      id,
      mode: 'car',
      enter: (h: Handoff) => this.spawnAt(get(), h, self),
      exit: () => self.handoff(blankHandoff()),
      place: (h: Handoff) => {
        const pose: Pose = { position: { x: h.position.x, y: h.grounded ? this.groundAt(h.position.x, h.position.z) : h.position.y, z: h.position.z }, yaw: h.yaw };
        if (!this.machine?.alive) this.spawnAt(get(), h, self);
        else ctx.vehicle.reset(pose);
        const b = ctx.vehicle.chassis;
        if (b && h.velocity.lengthSq() > 0.01) b.setLinvel({ x: h.velocity.x, y: h.velocity.y, z: h.velocity.z }, true);
      },
      handoff: (out: Handoff) => {
        const s = ctx.vehicle.state;
        out.position.copy(s.position);
        out.velocity.copy(s.velocity);
        out.yaw = Math.atan2(s.forward.x, s.forward.z);
        out.pitch = Math.asin(Math.max(-1, Math.min(1, s.forward.y)));
        out.agl = Math.max(0, s.position.y - this.groundAt(s.position.x, s.position.z));
        out.grounded = !s.airborne;
        return out;
      },
      get focus() {
        return ctx.vehicle.active && ctx.vehicle.object ? focus.copy(ctx.vehicle.state.position) : null;
      },
      get crashed() {
        return ctx.vehicle.state.exploded;
      },
      explode: () => ctx.vehicle.explode(),
      reset: () => ctx.vehicle.reset(),
    };
    return self;
  }

  /** A Become entry per blueprint (the build is fixed). */
  blueprintPlayable(bp: Blueprint): Playable {
    return this.makePlayable(`junkworks.${bp.id}`, () => bp.build);
  }

  // ─────────────────────────── loop ───────────────────────────
  fixedUpdate(dt: number): void {
    const m = this.machine;
    if (m?.alive) {
      if (this.boostT > 0) {
        this.boostT -= dt;
        m.forceBoost = this.boostT > 0;
      } else m.forceBoost = false;
      m.touchAlt = this.touchAlt;
      m.fixedUpdate(dt);
    }
    const ch = m?.alive && m.ballPart >= 0 && m.on[m.ballPart] ? this.ctx.vehicle.chassis : null;
    if (ch || this.wrecker.exists) this.wrecker.fixedUpdate(dt, ch, 1);
    if (this.loose.count) this.loose.fixedUpdate(dt);
    for (const p of this.parked) p.fixedUpdate();
  }

  postStep(): void {
    this.wrecker.postStep();
  }

  update(_dt: number, alpha: number): void {
    const realDt = this.ctx.engine.realDt;
    const m = this.machine;
    m?.uiTick(realDt);
    this.overlay.update(realDt);
    this.loose.update();
    let tip: THREE.Vector3 | null = null;
    if (m?.alive && m.ballPart >= 0 && m.on[m.ballPart] && m.ballTipWorld(_v)) tip = _v;
    this.wrecker.update(alpha, tip);
    this.guns.update(m ?? null);
    if (!m?.alive) this.sound.levels(0, 0, 0);
    for (let i = this.parked.length - 1; i >= 0; i--) {
      const p = this.parked[i];
      p.update();
      if (!p.alive) this.parked.splice(i, 1);
    }
  }

  dispose(): void {
    if (JUNK_HOOK.make) JUNK_HOOK.make = null;
    this.loose.clear();
    for (const p of this.parked.splice(0)) p.despawn();
    this.guns.release();
    this.wrecker.dispose();
    this.overlay.dispose();
    this.sound.stopAll();
    this.studioObj?.dispose();
  }

  state(): Record<string, unknown> {
    const m = this.machine;
    return {
      build: m?.name ?? this.cur.name,
      driving: !!m?.alive,
      parts: m ? m.L.parts.length : this.cur.parts.length,
      attached: m ? m.L.parts.length - m.detached : 0,
      mass: m ? Math.round(m.def.mass) : 0,
      wheels: m ? m.L.wheels.length : 0,
      thrustKN: m ? Math.round(m.thrustNow / 100) / 10 : 0,
      detached: m?.detached ?? 0,
      loose: this.loose.count,
      parked: this.parked.length,
      boosting: !!m?.boosting,
      exploding: !!m && m.explodeT >= 0,
      barrels: this.guns.barrels,
      gunShots: this.guns.shots,
      popped: m?.popped ?? 0,
    };
  }

  // ─────────────────────────── live tuning (T6-N15-b) ───────────────────────────
  /** Current value of a tune key (NaN = unknown key). */
  tuneGet(key: string): number {
    const t = TUNE[key];
    return t ? (JUNK as unknown as Record<string, number>)[t.field] : NaN;
  }

  /** Set a tune key (clamped), live + saved. Returns the value set, or null for an unknown key. */
  tuneSet(key: string, v: number): number | null {
    const t = TUNE[key];
    if (!t || !Number.isFinite(v)) return null;
    const x = Math.max(t.min, Math.min(t.max, v));
    (JUNK as unknown as Record<string, number>)[t.field] = x;
    this.store?.update((d) => ((d.tune ??= {})[key] = x));
    return x;
  }

  /** Every tune key back to the shipped defaults. */
  tuneReset(): void {
    for (const k in TUNE) if (Number.isFinite(this.tuneDefaults[k])) (JUNK as unknown as Record<string, number>)[TUNE[k].field] = this.tuneDefaults[k];
    this.store?.update((d) => (d.tune = {}));
  }

  readonly JUNK = JUNK;
}

export function blankHandoff(): Handoff {
  return { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
}

export { blueprint };
