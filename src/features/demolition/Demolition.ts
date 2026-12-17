import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { reportError } from '../../core/debugOverlay';
import { len2, len3 } from '../../core/math';
import type { CityDamage } from '../citydamage/CityDamage';
import { ChunkLayout, chunkAt } from '../citydamage/layout';
import { F_NX, F_NZ, F_PX, F_PZ, K_ATTACH, K_CORE, K_PERIM, ST_ALIVE, type LiveBuilding } from '../citydamage/LiveBuilding';
import { LotRec } from '../citydamage/lots';
import { halfAlong } from '../collapse/buildingTopple';
import type { Spawn } from '../../fx/ParticlePool';
import { CELL, RAMP } from '../../fx/textures';
import type { HostKind, WeaponDef } from '../weapons/types';
import { DEMO, PER_CAP } from './config';
import { DemoHud } from './Hud';
import { Planner, anchorOf, compass, newChargeSet, newPlan, orderSteps, sideOf, type ChargeSet, type Outcome, type Plan } from './Planner';
import { CHARGE_CAP, DemoRender, OV_BAY, OV_CHARGED, OV_CORE, OV_GHOST, OV_HOVER, OV_TRIM } from './Render';
import { DemoSound } from './sound';
import { demoCommand } from './agent';
import { StructCharges, labelOf, structEligible } from './Structures';

export const WEAPON_ID = 'demolitionCharges';
const MAX_TARGETS = 24;
const HOSTS: HostKind[] = ['foot', 'hero', 'car', 'truck', 'heli'];

/** Sequence phases of the whole system. */
export type DemoPhase = 'plan' | 'countdown' | 'live';

/** A wired building: its charges (by chunk), the layout they index, the predicted plan, the sequence state. */
export class Target {
  readonly cs: ChargeSet = newChargeSet(PER_CAP);
  readonly born = new Float32Array(PER_CAP);
  readonly blink = new Float32Array(PER_CAP);
  readonly fired = new Uint8Array(PER_CAP);
  readonly lay = new ChunkLayout();
  /** What `lay` was built from: undefined = never, null = the intact lot, else that live building. */
  layFrom: LiveBuilding | null | undefined = undefined;
  layT = -1;
  layVer = 0;
  readonly plan: Plan = newPlan();
  planVer = -1;
  /** 0 planning, 1 armed (waiting for its turn), 2 firing, 3 fired (waiting for the outcome), 4 done. */
  seq = 0;
  t0 = 0;
  step = 0;
  nextT = 0;
  lastFrame = -9;
  gate = -1;
  endT = 0;
  failed = false;
  failSlab = -1;
  topple = false;
  dx = 0;
  dz = 0;
  unbalanced = false;
  down = false;
  outcome: Outcome | null = null;
  perfect = false;
  domino = 0;
  doneT = 0;
  predicted: Outcome | null = null;
  predictedDir = '';
  /** Wiring order (chain waves). */
  order = 0;
  constructor(readonly set: string, readonly id: number, readonly lot: LotRec) {}

  get name(): string {
    return `#${this.id}${this.set === 'city' ? '' : ' ' + this.set}`;
  }
}

/** The fx particle kit (src/fx, T8): duck-typed, optional (no extra draw calls: the shared GPU pools). */
interface FxKitLike {
  s?: Spawn;
  main?: { emit(s: Spawn, now: number): void };
  glow?: { emit(s: Spawn, now: number): void };
  time?: number;
  q?: number;
  wind?: THREE.Vector3;
  gravity?: number;
  flash?(x: number, y: number, z: number, peak: number, decay: number, distance: number, delay?: number, r?: number, g?: number, b?: number): void;
}

interface TopplerLike {
  dir: THREE.Vector3;
  sink?: { ref?: unknown } | null;
}

const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const _u = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _org = new THREE.Vector3();
const ZERO = new THREE.Vector3();
const _anc = { x: 0, y: 0, z: 0 };

/**
 * D07 · Controlled demolition. Pick "Demolition charges", aim at a building: an x-ray overlay shows every slab split
 * into D02's perimeter bays and concrete core (exactly the pieces the destruction system breaks). FIRE snaps a charge
 * on the aimed bay (or the core: close range at the middle of a face, or Shift). Hold ALT: the planner runs D02 / D03's
 * own rules on a copy of the chunk state and shows the predicted outcome (IMPLOSION, TOPPLE + compass, KINK, FIZZLE)
 * with a ghost of the fall; keep holding 0.6 s: sirens, a 5 s countdown, then the sequence: charge groups 90 ms apart
 * running up each building (slab ascending, core first), each charge one D01 directed hit on its slab; chained
 * buildings follow 0.6 s apart. D07 never invents physics: the outcome is D02's pancake / D03's topple + domino, read
 * back from their events and labelled. Charges store building + chunk (no world positions), survive R, and go with
 * `demo clear` / God ▸ World ▸ Restore.
 */
export class Demolition implements FeatureSystem {
  readonly name = 'demolition';
  readonly render: DemoRender;
  readonly sound: DemoSound;
  readonly hud = new DemoHud();
  readonly planner = new Planner();
  /** Charges on wall panels / arcology tiers / any D01 structure (ask T4 · B19). */
  readonly structs: StructCharges;
  targets: Target[] = [];
  /** The building the HUD / overlay / preview talk about (last aimed or edited). */
  current: Target | null = null;
  phase: DemoPhase = 'plan';
  /** Game seconds of the countdown left / since the sequence started. */
  cdT = 0;
  liveT = 0;
  private lastBeep = 99;
  private frame = 0;
  private fixedN = 0;
  /** Real-time clock (s) for UI timers. */
  private rt = 0;
  private placeT = -9;
  private altHolding = false;
  private altT = 0;
  previewUntil = 0;
  /** `demo overlay on|off` (null = automatic), and commands keep the overlay up for a while. */
  overlayForce: boolean | null = null;
  private cmdUntil = 0;
  private hoverT: Target | null = null;
  /** The building under the crosshair (aim probe). */
  hoverLot: LotRec | null = null;
  private hoverChunk = -1;
  private hoverCore = false;
  private hoverWant = 0;
  private aimAcc = 0;
  /** Scratch target for an aimed building without charges (overlay only). */
  private probe: Target | null = null;
  private ovKey = NaN;
  private ovT = 0;
  private slowUntil = -1;
  private directorDone = false;
  private shift = false;
  private offs: (() => void)[] = [];
  private registered = false;
  private lastOutcome: { lot: number; outcome: Outcome | null; dir: string; perfect: boolean; predicted: Outcome | null; match: boolean; domino: number } | null = null;
  private seqDomino = 0;
  private mark = new Uint8Array(512);
  /** Spectators behind the tape (C04 crowd brush): ABSOLUTE centre, facing (unit, toward the building), ground y,
   *  the tape until (real s), the dust wall's arrival (game s left, -1 = none). */
  private crowd = { on: false, ax: 0, az: 0, fx: 0, fz: 1, y: 0, until: 0, scatterT: -1, lot: null as LotRec | null };
  private keyDown = (e: KeyboardEvent) => {
    if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') this.shift = true;
  };
  private keyUp = (e: KeyboardEvent) => {
    if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') this.shift = false;
  };
  private blurFn = () => {
    this.shift = false;
  };

  constructor(readonly ctx: GameContext) {
    this.render = new DemoRender(ctx);
    this.sound = new DemoSound(ctx);
    this.structs = new StructCharges(ctx, {
      pop: (p, n) => this.pop(this.kit(), p, n),
      crack: (n, d) => this.sound.crack(n, d),
      banner: (title, sub, seconds) => this.hud.showBanner(title, sub, this.rt, seconds),
      rt: () => this.rt,
    });
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    this.render.init();
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('originShift', () => {
        this.ovKey = NaN;
      }),
      ev.on('citydamage.collapse', (e) => this.onCollapse(e.set, e.lot)),
      ev.on('citydamage.down', (e) => this.onDown(e.set, e.lot)),
      ev.on('collapse.domino', () => {
        if (this.phase === 'live') this.seqDomino++;
      }),
    );
    const dmg = this.ctx.damage;
    if (dmg) this.offs.push(dmg.onRestore((o) => this.onRestore(o)));
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this.keyDown);
      window.addEventListener('keyup', this.keyUp);
      window.addEventListener('blur', this.blurFn);
    }
    this.registerWeapon();
  }

  private registerWeapon(): void {
    if (this.registered) return;
    const w = this.ctx.weapons;
    if (!w) return;
    this.registered = true;
    const def: WeaponDef = {
      id: WEAPON_ID, name: 'Demolition charges', icon: '🧨', hosts: HOSTS, category: 'explosive',
      fire: { mode: 'semi', rate: Math.max(1, DEMO.placeRate), spreadRad: 0 },
      alt: 'detonate', mag: 999, reloadS: 0.3,
      projectile: { kind: 'hitscan', speed: 900, life: 0.1, tracerEvery: 0 },
      hit: { kind: 'explosion', radius: DEMO.charge.radius, impulse: DEMO.charge.impulse, fx: 'none', dp: DEMO.charge.damage },
      aim: 'camera', color: 0xff3b2a, sound: 'none',
      blurb: 'Aim at a building: snap charges onto its bays and core (the x-ray shows them), hold ALT to see what will happen, keep holding to arm: 5 s, then it comes down.',
      custom: () => this.placeFromAim(),
      onAlt: () => this.altPressed(),
      counter: () => this.counter(),
    };
    try {
      w.registerWeapon(def);
    } catch (err) {
      reportError('[demolition] weapon registration failed', err);
    }
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.keyDown);
      window.removeEventListener('keyup', this.keyUp);
      window.removeEventListener('blur', this.blurFn);
    }
    if (this.slowUntil >= 0) this.ctx.game.holdTimeScale('demolition', null);
    this.sound.dispose();
    this.render.dispose();
    this.hud.dispose();
    this.targets.length = 0;
  }

  // ─────────────────────────────── helpers ───────────────────────────────
  get cityDamage(): CityDamage | null {
    const cd = this.ctx.cityDamage as unknown as CityDamage | undefined;
    return cd && typeof cd.lotOf === 'function' ? cd : null;
  }

  get total(): number {
    let n = 0;
    for (const t of this.targets) n += t.cs.n;
    return n + this.structs.n;
  }

  private slider(): number | undefined {
    const v = (this.ctx as unknown as { physicsSliders?: { values?: { explosion?: number } } }).physicsSliders?.values?.explosion;
    return typeof v === 'number' ? v : undefined;
  }

  private weaponOn(): boolean {
    const w = this.ctx.weapons as unknown as { current?: WeaponDef | null; armed?: boolean } | undefined;
    return !!w && w.current?.id === WEAPON_ID && w.armed !== false;
  }

  /** Select the charges in the current loadout (commands, god items). */
  selectWeapon(): boolean {
    try {
      return !!this.ctx.weapons?.select(WEAPON_ID);
    } catch {
      return false;
    }
  }

  targetOf(set: string, id: number): Target | null {
    for (const t of this.targets) if (t.id === id && t.set === set) return t;
    return null;
  }

  /** The wired building record of a lot (made on demand; null = budget / ruined). */
  targetFor(lot: LotRec): Target | null {
    const have = this.targetOf(lot.set.name, lot.id);
    if (have) return have;
    if (lot.ruined || !lot.handle) return null;
    if (this.targets.length >= MAX_TARGETS) {
      // drop an empty one first
      const e = this.targets.findIndex((t) => t.cs.n === 0 && t.seq === 0);
      if (e < 0) return null;
      this.targets.splice(e, 1);
    }
    const t = this.probe && this.probe.lot === lot ? this.probe : new Target(lot.set.name, lot.id, lot);
    if (t === this.probe) this.probe = null;
    t.order = this.targets.length ? Math.max(...this.targets.map((x) => x.order)) + 1 : 0;
    this.targets.push(t);
    return t;
  }

  /** Refresh a target's layout from the lot (intact) or its live building (≤ 4 Hz unless forced). */
  refresh(t: Target, force = false): void {
    const live = t.lot.live ?? null;
    if (live) {
      if (force || t.layFrom !== live || this.rt - t.layT > 0.25) {
        t.lay.fromLive(live);
        t.layFrom = live;
        t.layT = this.rt;
        t.layVer++;
      }
    } else if (t.layFrom !== null || force) {
      t.lay.fromLot(t.lot);
      t.layFrom = null;
      t.layT = this.rt;
      t.layVer++;
    }
  }

  /** Predicted outcome of a target's charges (D02 / D03 rules on a copy of its chunk state). */
  planOf(t: Target, force = false): Plan {
    this.refresh(t);
    const ver = t.layVer * 1000 + t.cs.n * 7 + this.chargeSum(t);
    if (force || ver !== t.planVer) {
      orderSteps(t.cs, t.lay.slab);
      try {
        this.planner.run(t.lay, t.lot, t.cs, this.slider(), t.plan);
      } catch (err) {
        reportError('[demolition] planner failed', err);
      }
      t.planVer = ver;
    }
    return t.plan;
  }

  private chargeSum(t: Target): number {
    let s = 0;
    for (let k = 0; k < t.cs.n; k++) s = (s * 31 + t.cs.chunk[k] * 3 + t.cs.want[k]) % 1000003;
    return s;
  }

  // ─────────────────────────────── placement ───────────────────────────────
  /** Index of the charge on chunk i of t, -1 = none. */
  chargeAt(t: Target, i: number): number {
    for (let k = 0; k < t.cs.n; k++) if (t.cs.chunk[k] === i) return k;
    return -1;
  }

  /** Place a charge on chunk i (toggle: a second click removes it). Returns a report ('error: …' on failure). */
  add(t: Target, i: number, want: number, toggle = true): string {
    if (this.phase !== 'plan' || t.seq !== 0) return 'error: a sequence is running (demo clear to abort)';
    this.refresh(t);
    if (i < 0 || i >= t.lay.n || t.lay.kind[i] === K_ATTACH) return 'error: no bay or core there';
    const have = this.chargeAt(t, i);
    if (have >= 0) {
      if (!toggle) return 'already charged';
      this.removeAt(t, have);
      this.sound.place(true);
      return `removed (${t.cs.n} on ${t.name})`;
    }
    const per = Math.min(PER_CAP, Math.max(1, Math.round(DEMO.maxPerBuilding)));
    if (t.cs.n >= per) return `error: ${per} charges is the limit per building`;
    if (this.total >= Math.max(1, Math.round(DEMO.maxTotal))) return `error: ${Math.round(DEMO.maxTotal)} charges is the limit`;
    if (!t.lay.alive(i)) return 'error: that bay is already gone';
    const cs = t.cs;
    const k = cs.n++;
    cs.chunk[k] = i;
    cs.core[k] = t.lay.kind[i] === K_CORE ? 1 : 0;
    cs.want[k] = want;
    t.born[k] = this.rt;
    t.blink[k] = Math.random();
    t.fired[k] = 0;
    t.planVer = -1;
    this.current = t;
    this.ovKey = NaN;
    return 'ok';
  }

  removeAt(t: Target, k: number): void {
    const cs = t.cs;
    const last = cs.n - 1;
    if (k < 0 || k > last) return;
    cs.chunk[k] = cs.chunk[last];
    cs.core[k] = cs.core[last];
    cs.want[k] = cs.want[last];
    t.born[k] = t.born[last];
    t.blink[k] = t.blink[last];
    t.fired[k] = t.fired[last];
    cs.n--;
    t.planVer = -1;
    this.ovKey = NaN;
  }

  /** Remove every charge of a target (or of all). */
  clearTarget(t: Target): void {
    t.cs.n = 0;
    t.seq = 0;
    t.planVer = -1;
    this.ovKey = NaN;
  }

  /** FIRE with the charges in hand: raycast the crosshair, snap to the bay / core, toggle a charge. */
  placeFromAim(): void {
    if (this.rt - this.placeT < 1 / Math.max(0.5, DEMO.placeRate)) return;
    if (this.phase !== 'plan') {
      this.ctx.events.emit('toast', { text: '🧨 Sequence running · ALT aborts the countdown', ms: 1400 });
      return;
    }
    if (!this.aim()) {
      if (this.structs.hover.on) {
        this.placeT = this.rt;
        const r = this.structs.placeHover(this.rt, this.total - this.structs.n);
        if (r.startsWith('error')) this.ctx.events.emit('toast', { text: '🧨 ' + r.slice(7), ms: 1500 });
        else if (r === 'ok') {
          this.sound.place(false);
          const c = this.structs.list[this.structs.n - 1];
          if (c) {
            this.structs.pose(c, _p, _n);
            try {
              this.ctx.fx.sparks(_p, _n, 0.6);
            } catch {
              /* fx */
            }
          }
          this.ctx.events.emit('demolition', { phase: 'placed', lotId: -1, count: this.structs.n });
        } else this.sound.place(true);
        return;
      }
      this.ctx.events.emit('toast', { text: '🧨 Aim at a building, a wall or an arcology', ms: 1600 });
      return;
    }
    this.placeT = this.rt;
    const lot = this.hoverLot!;
    const t = this.targetFor(lot);
    if (!t) {
      this.ctx.events.emit('toast', { text: '🧨 Too many wired buildings (demo clear)', ms: 1600 });
      return;
    }
    const r = this.add(t, this.hoverChunk, this.hoverWant);
    if (r.startsWith('error')) {
      this.ctx.events.emit('toast', { text: '🧨 ' + r.slice(7), ms: 1500 });
      return;
    }
    if (r === 'ok') {
      this.sound.place(false);
      this.snapFx(t, t.cs.n - 1);
      this.ctx.events.emit('demolition', { phase: 'placed', lotId: lot.id, count: t.cs.n });
    }
    if (t.cs.n === 0) this.dropEmpty();
  }

  /** Sparks + a puff where a charge snapped on. */
  private snapFx(t: Target, k: number): void {
    if (!this.chargePose(t, k, _p, _n, _u)) return;
    try {
      this.ctx.fx.sparks(_p, _n, 0.35);
    } catch {
      /* fx */
    }
  }

  private dropEmpty(): void {
    for (let i = this.targets.length - 1; i >= 0; i--) if (this.targets[i].cs.n === 0 && this.targets[i].seq === 0) this.targets.splice(i, 1);
    if (this.current && !this.targets.includes(this.current) && this.current.cs.n === 0) {
      // keep it as the overlay probe
      this.probe = this.current;
    }
  }

  /**
   * Crosshair → building + chunk (D01 raycast; a tree / car / prop in front is skipped twice). Sets hoverLot / chunk /
   * core / want. False = no building.
   */
  aim(): boolean {
    this.hoverLot = null;
    this.hoverChunk = -1;
    this.structs.setHover(null, -1);
    const dmg = this.ctx.damage;
    if (!dmg) return false;
    const cam = this.ctx.engine.camera;
    _org.copy(cam.position);
    cam.getWorldDirection(_dir);
    let travelled = 0;
    const range = Math.max(20, DEMO.aimRange);
    for (let tries = 0; tries < 3; tries++) {
      const hit = dmg.raycast(_org, _dir, range - travelled);
      if (!hit) return false;
      const owner = hit.handle.spec.owner;
      if (owner instanceof LotRec && !owner.ruined) {
        const lot = owner;
        const o = this.ctx.origin.offset;
        const dist = travelled + hit.dist;
        _p.copy(_org).addScaledVector(_dir, hit.dist);
        const ax = _p.x + o.x, az = _p.z + o.z;
        const t = this.targetOf(lot.set.name, lot.id) ?? this.probeFor(lot);
        this.refresh(t);
        let i = chunkAt(t.lay, lot, ax, _p.y, az, this.shift);
        if (i < 0) return false;
        // which outer face we hit, and how far off its middle (the core rule)
        const g = t.lay;
        const s = lot.secs[g.sec[i]];
        const dx = ax - s.ax, dz = az - s.az;
        const lx = s.cos * dx - s.sin * dz, lz = s.sin * dx + s.cos * dz;
        const fx = Math.abs(lx) / Math.max(0.1, s.w / 2), fz = Math.abs(lz) / Math.max(0.1, s.d / 2);
        let want: number;
        let lateral: number;
        if (fx >= fz) {
          want = lx >= 0 ? F_PX : F_NX;
          lateral = lz / Math.max(0.1, s.d / 2);
        } else {
          want = lz >= 0 ? F_PZ : F_NZ;
          lateral = lx / Math.max(0.1, s.w / 2);
        }
        let core = g.kind[i] === K_CORE;
        if (!core && dist < DEMO.coreRange && Math.abs(lateral) < 0.2) {
          const c = chunkAt(g, lot, ax, _p.y, az, true);
          if (c >= 0 && g.kind[c] === K_CORE) {
            i = c;
            core = true;
          }
        }
        this.hoverLot = lot;
        this.hoverT = t;
        this.hoverChunk = i;
        this.hoverCore = core;
        this.hoverWant = want;
        return true;
      }
      if (structEligible(hit.handle)) {
        // a wall panel / arcology tier / other structure: structure charges (no x-ray, an outline)
        _p.copy(_org).addScaledVector(_dir, hit.dist);
        this.structs.setHover(hit.handle, hit.part, _p);
        return false;
      }
      // something else in front (tree, car, sign): look past it
      travelled += hit.dist + 0.5;
      _org.addScaledVector(_dir, hit.dist + 0.5);
      if (travelled >= range) return false;
    }
    return false;
  }

  /** An overlay-only record for an aimed building without charges. */
  private probeFor(lot: LotRec): Target {
    if (!this.probe || this.probe.lot !== lot) this.probe = new Target(lot.set.name, lot.id, lot);
    return this.probe;
  }

  // ─────────────────────────────── ALT: preview → arm ───────────────────────────────
  altPressed(): void {
    if (this.phase === 'countdown') {
      this.abort('ABORTED');
      return;
    }
    if (this.phase !== 'plan') return;
    if (this.total === 0) {
      this.ctx.events.emit('toast', { text: '🧨 Place charges first (FIRE on a building)', ms: 1600 });
      return;
    }
    this.altHolding = true;
    this.altT = 0;
    this.previewUntil = this.rt + 2.5;
    if (this.current) this.planOf(this.current, true);
  }

  private altHeld(): boolean {
    const w = this.ctx.weapons as unknown as { altHeld?: () => boolean } | undefined;
    try {
      return !!w?.altHeld?.();
    } catch {
      return false;
    }
  }

  // ─────────────────────────────── sequence ───────────────────────────────
  /** Arm every wired building: 5 s countdown, sirens, then the chain. Report text. */
  arm(): string {
    if (this.phase !== 'plan') return `error: already ${this.phase === 'countdown' ? 'counting down' : 'running'}`;
    const list = this.targets.filter((t) => t.cs.n > 0 && !t.lot.ruined && !!t.lot.handle);
    if (!list.length && !this.structs.n) return 'error: no charges placed (demo preset implode, demo struct, or FIRE on a building / wall with the charges)';
    list.sort((a, b) => a.order - b.order);
    let k = 0;
    for (const t of list) {
      const p = this.planOf(t, true);
      t.predicted = p.outcome;
      t.predictedDir = p.topple ? compass(p.dx, p.dz) : '';
      t.seq = 1;
      t.t0 = k++ * Math.max(0, DEMO.chainStagger);
      t.step = 0;
      t.lastFrame = -9;
      t.gate = -1;
      t.failed = false;
      t.failSlab = -1;
      t.topple = false;
      t.unbalanced = false;
      t.down = false;
      t.outcome = null;
      t.perfect = false;
      t.domino = 0;
      t.fired.fill(0);
    }
    this.phase = 'countdown';
    this.cdT = Math.max(0, DEMO.countdown);
    this.lastBeep = Math.ceil(this.cdT) + 1;
    this.directorDone = false;
    this.seqDomino = 0;
    this.altHolding = false;
    this.previewUntil = 0;
    this.sound.startSiren(this.cdT + 0.4);
    const sg = this.structs.n ? this.structs.arm(k * Math.max(0, DEMO.chainStagger)) : 0;
    const first = list[0];
    if (first) this.spectators(first);
    this.ctx.events.emit('demolition', { phase: 'armed', lotId: first ? first.id : -1, count: list.length + sg });
    const what = list.length > 1 || (list.length && sg) ? `${list.length + sg} targets` : first ? first.name : `${sg} structure${sg > 1 ? 's' : ''}`;
    this.ctx.events.emit('toast', { text: `🚨 DEMOLITION ARMED · ${what} · ${Math.round(this.cdT)} s`, ms: 1800 });
    this.ctx.events.emit('vibrate', { pattern: [40, 60, 40] });
    const parts = list.map((t) => `${t.name} (${t.cs.n} charges → ${t.predicted}${t.predictedDir ? ' ' + t.predictedDir : ''})`);
    if (sg) parts.push(`${sg} structure group${sg > 1 ? 's' : ''} (${this.structs.n} charges: ${this.structs.verdictLine()})`);
    return `armed: ${parts.join(', ')} · countdown ${Math.round(this.cdT)} s`;
  }

  abort(label = 'ABORTED'): void {
    for (const t of this.targets) if (t.seq > 0 && t.seq < 4 && t.step === 0) t.seq = 0;
    this.structs.abort();
    this.phase = 'plan';
    this.sound.stopSiren();
    this.hud.setCount('');
    this.hud.showBanner(label, 'charges still in place', this.rt, 2);
  }

  /** Remove every charge (a running sequence stops where it is). */
  clearAll(): number {
    const n = this.total;
    this.targets.length = 0;
    this.structs.clear();
    this.current = null;
    this.probe = null;
    if (this.phase !== 'plan') {
      this.phase = 'plan';
      this.sound.stopSiren();
      this.hud.setCount('');
    }
    this.ovKey = NaN;
    this.ctx.events.emit('demolition', { phase: 'clear', lotId: -1, count: n });
    return n;
  }

  private onRestore(o?: { near?: THREE.Vector3; radius?: number }): void {
    if (!o?.near) {
      this.clearAll();
      return;
    }
    const off = this.ctx.origin.offset;
    const r2 = (o.radius ?? Infinity) ** 2;
    this.structs.clearNear(o.near, o.radius ?? Infinity);
    for (let i = this.targets.length - 1; i >= 0; i--) {
      const l = this.targets[i].lot;
      const dx = l.ax - off.x - o.near.x, dz = l.az - off.z - o.near.z;
      if (dx * dx + dz * dz <= r2) this.targets.splice(i, 1);
    }
    this.ovKey = NaN;
  }

  private stepSequence(dt: number): void {
    if (this.phase === 'countdown') {
      this.cdT -= dt;
      const sec = Math.ceil(this.cdT);
      if (sec < this.lastBeep && sec > 0) {
        this.lastBeep = sec;
        this.sound.beep(sec <= 2);
        this.hud.setCount(String(sec));
        this.ctx.events.emit('vibrate', { pattern: [25] });
      }
      if (!this.directorDone && this.cdT <= 1.3) {
        this.directorDone = true;
        this.directorShot();
      }
      if (this.cdT <= 0) {
        this.phase = 'live';
        this.liveT = 0;
        this.hud.setCount('');
        this.sound.stopSiren();
      }
      return;
    }
    if (this.phase !== 'live') return;
    this.liveT += dt;
    let active = 0;
    for (const t of this.targets) {
      if (t.seq === 0) continue;
      if (t.lot.ruined && (t.seq === 1 || t.seq === 2)) {
        // gone before / during its turn (a domino, a nuke, no room for a live phase): its charges go with it
        t.fired.fill(1);
        t.seq = 3;
        t.endT = this.liveT;
      }
      if (t.seq === 1 && this.liveT >= t.t0) {
        // the first charge activates the building (D02 live fracture set)
        try {
          this.cityDamage?.activate(t.set, t.id);
        } catch (err) {
          reportError('[demolition] activation failed', err);
        }
        this.refresh(t, true);
        t.seq = 2;
        t.nextT = this.liveT;
      }
      if (t.seq === 2) this.stepFiring(t);
      if (t.seq === 3) {
        if (t.failed || t.down) {
          if (t.outcome !== null && (t.down || this.liveT - t.endT > 6)) this.finish(t);
        } else if (this.liveT - t.endT > Math.max(0.5, DEMO.fizzleS)) {
          t.outcome = 'FIZZLE';
          this.label(t);
          this.finish(t);
        }
      }
      if (t.seq === 4 && this.rt - t.doneT > 1.5) t.seq = 5;
      if (t.seq > 0 && t.seq < 5) active++;
    }
    active += this.structs.step(this.liveT);
    if (active === 0) {
      // the whole chain is over: fired buildings leave the list
      for (let i = this.targets.length - 1; i >= 0; i--) if (this.targets[i].seq >= 4) this.targets.splice(i, 1);
      this.phase = 'plan';
      this.current = this.targets[0] ?? null;
      this.ovKey = NaN;
    }
  }

  /**
   * One step group per frame at most, and only once D02 has processed the previous group AND a fixed step ran its
   * support check after that (the planner checks support between groups: preview = result even at low fps).
   */
  private stepFiring(t: Target): void {
    if (this.frame === t.lastFrame + 1) t.gate = this.fixedN;
    if (this.frame <= t.lastFrame + 1) return;
    if (t.gate >= 0 && this.fixedN <= t.gate) return;
    if (this.liveT < t.nextT) return;
    const cs = t.cs;
    if (t.step >= cs.nSteps) {
      t.seq = 3;
      t.endT = this.liveT;
      return;
    }
    this.fireStep(t, t.step);
    t.step++;
    t.lastFrame = this.frame;
    t.gate = -1;
    t.nextT = Math.max(t.nextT + Math.max(0.01, DEMO.step), this.liveT);
    if (t.step >= cs.nSteps) {
      t.seq = 3;
      t.endT = this.liveT;
    }
  }

  private fireStep(t: Target, s: number): void {
    const cs = t.cs;
    const lot = t.lot;
    const live = lot.live ?? null;
    // anchors from the CURRENT chunk geometry (D02's peels so far), like the planner's copy
    if (live) {
      t.lay.fromLive(live);
      t.layFrom = live;
      t.layT = this.rt;
      t.layVer++;
    }
    const g = t.lay;
    const dmg = this.ctx.damage;
    const o = this.ctx.origin.offset;
    const lvl = this.ctx.quality?.level ?? 'medium';
    const maxPops = Math.max(1, DEMO.pops[lvl] ?? 6);
    const kit = this.kit();
    let pops = 0, n = 0, sx = 0, sy = 0, sz = 0;
    for (let q = cs.stepStart[s]; q < cs.stepStart[s + 1]; q++) {
      const k = cs.order[q];
      t.fired[k] = 1;
      const i = cs.chunk[k];
      if (i < 0 || i >= g.n) continue;
      const slab = g.slab[i];
      const standing = !live || live.slabStanding(slab);
      if (standing && dmg && lot.handle && !lot.ruined) {
        anchorOf(g, lot, i, cs.want[k], _anc);
        const core = cs.core[k] === 1;
        try {
          dmg.apply({
            position: _a.set(_anc.x - o.x, _anc.y, _anc.z - o.z),
            radius: DEMO.charge.radius,
            impulse: DEMO.charge.impulse,
            damage: core ? DEMO.charge.coreDamage : DEMO.charge.damage,
            kind: 'explosion',
            target: lot.handle,
            part: Math.min(slab, Math.max(0, lot.nSlabs - 1)),
            source: 'demolition.charge',
            falloff: 'linear',
          });
        } catch (err) {
          reportError('[demolition] charge apply failed', err);
        }
      }
      // the pop where the charge is now (on the falling block once its slab rides it)
      if (!this.chargePose(t, k, _p, _n, _u)) continue;
      n++;
      sx += _p.x;
      sy += _p.y;
      sz += _p.z;
      if (pops < maxPops) {
        pops++;
        this.pop(kit, _p, _n);
      }
    }
    if (n === 0) return;
    sx /= n;
    sy /= n;
    sz /= n;
    _b.set(sx, sy, sz);
    try {
      kit?.flash?.(sx, sy, sz, 4 + Math.min(10, n), 9, 40 + n * 2, 0, 1, 0.85, 0.65);
    } catch {
      /* fx */
    }
    const cam = this.ctx.engine.camera.position;
    const d = len3(cam.x - sx, cam.y - sy, cam.z - sz);
    this.sound.crack(n, d);
    if (d < 160) {
      try {
        this.ctx.cameraRig.shake(Math.min(0.25, 0.05 + n * 0.01) * (1 - d / 160), 0.18);
      } catch {
        /* rig */
      }
    }
    this.ctx.events.emit('demolition', { phase: 'detonate', lotId: t.id, count: n });
  }

  private kit(): FxKitLike | null {
    const k = this.ctx.fx as unknown as FxKitLike;
    return k && k.s && k.main && k.glow && typeof k.time === 'number' ? k : null;
  }

  /** One charge going off: a white-hot flash, a cone of sparks, a ring of dust puffing out along the wall. */
  private pop(kit: FxKitLike | null, p: THREE.Vector3, n: THREE.Vector3): void {
    const fx = this.ctx.fx;
    try {
      fx.sparks(p, n, 0.8);
      fx.dust(p, 0.6, '#d8d0c2');
    } catch {
      /* fx */
    }
    if (!kit) return;
    const s = kit.s!;
    const now = kit.time!;
    // flash
    s.reset().pos(p);
    s.life = 0.16;
    s.size0 = 2.6;
    s.size1 = 4.2;
    s.cell = CELL.GLOW;
    s.ramp = RAMP.FLASH;
    s.tint(1, 0.92, 0.75, 1);
    kit.glow!.emit(s, now);
    s.reset().pos(p);
    s.vx = n.x * 3;
    s.vz = n.z * 3;
    s.life = 0.35;
    s.size0 = 1.2;
    s.size1 = 2.4;
    s.cell = CELL.FLAME_A;
    s.ramp = RAMP.FIREBALL;
    kit.glow!.emit(s, now);
    // dust ring along the wall (horizontal, pushed out of the face)
    const lvl = this.ctx.quality?.level ?? 'medium';
    const np = Math.max(1, Math.round((DEMO.puffs[lvl] ?? 4) * Math.max(0.5, kit.q ?? 1)));
    const wind = kit.wind ?? ZERO;
    for (let j = 0; j < np; j++) {
      const a = (j / np) * Math.PI * 2 + Math.random() * 0.5;
      // tangent along the wall = up × n
      const tx = -n.z, tz = n.x;
      const c = Math.cos(a), sn = Math.sin(a);
      const sp = 3 + Math.random() * 3;
      s.reset().pos(p);
      s.vx = (tx * c + n.x * 0.9) * sp;
      s.vy = sn * sp * 0.8 + 0.5;
      s.vz = (tz * c + n.z * 0.9) * sp;
      s.air(1.6, wind, 0.3);
      s.life = 1.8 + Math.random() * 1.2;
      s.size0 = 0.9;
      s.size1 = 3.2 + Math.random() * 1.5;
      s.rot = Math.random() * 6.28;
      s.spin = (Math.random() * 2 - 1) * 0.8;
      s.cell = Math.random() < 0.5 ? CELL.DUST : CELL.BILLOW;
      s.ramp = RAMP.DUST;
      s.tint(0.86, 0.82, 0.76, 0.85);
      kit.main!.emit(s, now);
    }
  }

  /** F03 anticipation shot on the first building (or the camera rig's cinematic when there is no director). */
  private directorShot(): void {
    const t = this.targets.find((x) => x.seq === 1);
    if (!t) {
      if (!this.structs.focusOf(_b)) return;
      try {
        if (this.ctx.director) this.ctx.director.request({ position: _b, kind: 'demolition', prefer: 'side', predictedAt: Math.max(0, this.cdT) + 0.6, radius: 80, score: 2.4, duration: 6 });
        else this.ctx.cameraRig.startCinematic(_b, 6);
      } catch (err) {
        reportError('[demolition] director request failed', err);
      }
      return;
    }
    const lot = t.lot;
    const o = this.ctx.origin.offset;
    _b.set(lot.ax - o.x, lot.y, lot.az - o.z);
    const stepS = Math.max(0.01, DEMO.step);
    const failIn = Math.max(0, this.cdT) + (t.plan.failStep >= 0 ? t.plan.failStep * stepS : 0.5) + 0.6;
    const dir = this.ctx.director;
    try {
      if (dir) {
        dir.request({ position: _b, kind: 'demolition', prefer: 'side', predictedAt: failIn, radius: Math.max(25, lot.top * 0.75), score: 2.4, duration: 6 });
      } else this.ctx.cameraRig.startCinematic(_b, 6);
    } catch (err) {
      reportError('[demolition] director request failed', err);
    }
  }

  // ─────────────────────────────── spectators (surprise) ───────────────────────────────
  /**
   * 40 spectators behind police tape at 1.5 × the height, on the camera's side, facing the tower and cheering (C04
   * crowd brush, when present). The dust wall reaching them scatters them (the front rows fly: the crowd's own blast
   * reaction, C03 ragdolls).
   */
  private spectators(t: Target): void {
    const C = DEMO.crowd;
    const n = Math.round(C.n);
    if (n <= 0 || !this.ctx.features.crowdbrush || !this.ctx.commands?.has?.('crowd')) return;
    const lot = t.lot;
    const o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    let dx = cam.x + o.x - lot.ax, dz = cam.z + o.z - lot.az;
    const l = len2(dx, dz);
    if (l < 1) {
      dx = 0;
      dz = 1;
    } else {
      dx /= l;
      dz /= l;
    }
    const half = halfAlong(lot, dx, dz);
    const dist = Math.max(half + 18, Math.max(0.5, C.k) * lot.top);
    const ax = lot.ax + dx * dist, az = lot.az + dz * dist;
    // facing the tower: game yaw, forward = (sin yaw, cos yaw)
    const yaw = (Math.atan2(-dx, -dz) * 180) / Math.PI;
    let r = '';
    try {
      r = this.ctx.commands.exec(`crowd block ${ax.toFixed(1)} ${az.toFixed(1)} 18 5 ${n} cheer yaw ${yaw.toFixed(0)} quiet`);
    } catch {
      return;
    }
    if (typeof r === 'string' && r.startsWith('error')) return;
    const c = this.crowd;
    c.on = true;
    c.ax = ax;
    c.az = az;
    c.fx = -dx;
    c.fz = -dz;
    let gy = lot.y;
    try {
      gy = this.ctx.world.groundHeightAt(ax - o.x, az - o.z);
    } catch {
      /* world */
    }
    c.y = Number.isFinite(gy) ? gy : lot.y;
    c.until = this.rt + Math.max(30, DEMO.countdown + 40);
    c.scatterT = -1;
    c.lot = lot;
  }

  /** Schedule the scatter when the dust (or the falling block) reaches the spectators. */
  private scatterIn(t: Target, extra: number): void {
    const c = this.crowd;
    if (!c.on || c.lot !== t.lot || c.scatterT >= 0) return;
    const d = len2(c.ax - t.lot.ax, c.az - t.lot.az) - 0.5 * len2(t.lot.w, t.lot.d);
    c.scatterT = Math.max(0, extra) + Math.max(0, d) / Math.max(5, DEMO.dustWall.speed);
  }

  private scatter(): void {
    const c = this.crowd;
    const hits = (this.ctx.features.crowdbrush as unknown as { hits?: { onBlast?: (p: THREE.Vector3, r: number, f: number, sooty: boolean) => void } } | undefined)?.hits;
    if (!hits?.onBlast) return;
    const o = this.ctx.origin.offset;
    // the front rows (tower side) are knocked flat, the rest run
    _b.set(c.ax - o.x + c.fx * 6, c.y + 1, c.az - o.z + c.fz * 6);
    try {
      hits.onBlast(_b, 7, 0.7, true);
    } catch (err) {
      reportError('[demolition] spectators scatter failed', err);
    }
  }

  /** Red / white police tape in front of the spectators (the wires mesh). */
  private drawTape(): void {
    const c = this.crowd;
    if (!c.on || this.rt > c.until) return;
    const o = this.ctx.origin.offset;
    const R = this.render;
    const px = -c.fz, pz = c.fx;
    const fx = c.ax - o.x + c.fx * 4, fz = c.az - o.z + c.fz * 4;
    const n = 22, half = 11;
    for (const h of [0.95, 1.02]) {
      for (let k = 0; k < n; k++) {
        const u0 = -half + (k * 2 * half) / n, u1 = -half + ((k + 1) * 2 * half) / n;
        const red = (k & 1) === 0;
        R.seg(fx + px * u0, c.y + h, fz + pz * u0, fx + px * u1, c.y + h, fz + pz * u1, 1, red ? 0.15 : 1, red ? 0.1 : 1);
      }
    }
    // the two posts
    R.seg(fx - px * half, c.y, fz - pz * half, fx - px * half, c.y + 1.1, fz - pz * half, 0.9, 0.9, 0.9);
    R.seg(fx + px * half, c.y, fz + pz * half, fx + px * half, c.y + 1.1, fz + pz * half, 0.9, 0.9, 0.9);
  }

  // ─────────────────────────────── outcome (D02 / D03 events) ───────────────────────────────
  private onCollapse(set: string, lotId: number): void {
    const t = this.targetOf(set, lotId);
    if (!t || t.seq < 1 || t.seq >= 4 || t.failed) return;
    t.failed = true;
    const lot = t.lot;
    const b = lot.live;
    t.failSlab = b ? b.stumpTop + 1 : 0;
    t.topple = !!b?.toppling;
    t.unbalanced = !!b?.unbalanced;
    if (t.topple) {
      // D03's fall direction (its toppler for this lot)
      const act = (this.ctx.collapse as unknown as { active?: TopplerLike[] } | undefined)?.active;
      const tp = act?.find((x) => x.sink?.ref === lot);
      if (tp) {
        t.dx = tp.dir.x;
        t.dz = tp.dir.z;
      }
    }
    const kink = t.failSlab >= 0 && t.failSlab < lot.nSlabs && lot.slabY[t.failSlab] >= Math.max(0, DEMO.kinkK) * lot.top;
    t.outcome = kink ? 'KINK' : t.topple ? 'TOPPLE' : 'IMPLOSION';
    this.label(t);
    // a toppled block lands a few seconds later (the dust follows the impact)
    if (t.topple) this.scatterIn(t, 3);
    // the breath before the fall: slow-mo on the first failure of the sequence
    if (this.slowUntil < 0) {
      this.ctx.game.holdTimeScale('demolition', Math.max(0.05, Math.min(1, DEMO.slowmo.scale)));
      this.slowUntil = this.rt + Math.max(0.2, DEMO.slowmo.s);
    }
  }

  private onDown(set: string, lotId: number): void {
    const t = this.targetOf(set, lotId);
    if (!t || t.seq < 1 || t.seq >= 4) return;
    t.down = true;
    if (!t.failed) {
      // brought straight down (no room for a live phase: D02 ruined it at once)
      t.failed = true;
      t.outcome = 'IMPLOSION';
      this.label(t);
    }
    if (t.outcome === 'IMPLOSION') {
      t.perfect = !t.unbalanced && !t.topple;
      if (t.perfect) this.hud.showBanner('PERFECT IMPLOSION ✔', `${t.name} dropped into its own footprint`, this.rt, 4);
      this.dustWall(t);
    }
    this.scatterIn(t, 0);
  }

  /** IMPLOSION: an F02 dust wall rolling through the streets, radius k × the height. */
  private dustWall(t: Target): void {
    const sw = this.ctx.features.shockwave as unknown as { spawn?: (o: Record<string, unknown>) => number } | undefined;
    if (!sw?.spawn) return;
    const lot = t.lot;
    const o = this.ctx.origin.offset;
    const W = DEMO.dustWall;
    try {
      sw.spawn({
        position: _b.set(lot.ax - o.x, lot.y + 1, lot.az - o.z), tier: 'small', reach: Math.max(40, lot.top * W.k), speed: Math.max(5, W.speed),
        strength: W.strength, damage: false, source: 'demolition',
      });
    } catch (err) {
      reportError('[demolition] dust wall failed', err);
    }
  }

  /** The outcome banner + event (+ how it compares with the preview). */
  private label(t: Target): void {
    const dir = t.topple ? compass(t.dx, t.dz) : '';
    let title: string = t.outcome ?? 'FIZZLE';
    let sub = '';
    if (t.outcome === 'TOPPLE') title = `TOPPLE → ${dir}`;
    else if (t.outcome === 'KINK') {
      title = 'KINK';
      sub = t.topple ? `the top block topples ${dir}` : 'the top block comes down';
    } else if (t.outcome === 'FIZZLE') sub = 'not enough support gone: add charges (core + more bays on one floor)';
    else if (t.outcome === 'IMPLOSION') sub = `${t.name} · ${Math.round(t.lot.top)} m`;
    const match = t.predicted === t.outcome;
    if (!match && t.predicted) sub = (sub ? sub + ' · ' : '') + `preview said ${t.predicted}`;
    this.hud.showBanner(title, sub, this.rt, t.outcome === 'FIZZLE' ? 3.5 : 3);
    if (t.outcome === 'FIZZLE') this.ctx.events.emit('toast', { text: '🧨 FIZZLE · add charges', ms: 2200 });
    this.lastOutcome = { lot: t.id, outcome: t.outcome, dir, perfect: t.perfect, predicted: t.predicted, match, domino: 0 };
    this.ctx.events.emit('demolition', { phase: 'outcome', lotId: t.id, outcome: t.outcome ?? 'FIZZLE', dir });
  }

  private finish(t: Target): void {
    t.seq = 4;
    t.doneT = this.rt;
    t.domino = this.seqDomino;
    if (this.lastOutcome && this.lastOutcome.lot === t.id) {
      this.lastOutcome.perfect = t.perfect;
      this.lastOutcome.domino = this.seqDomino;
    }
  }

  // ─────────────────────────────── poses ───────────────────────────────
  /**
   * Charge k of t: LOCAL position on its bay's outer face (or the core's face), outward normal, up. On the falling
   * block when its slab rides it (D02's block transform). False = gone (fired, chunk broken, out of range).
   */
  chargePose(t: Target, k: number, p: THREE.Vector3, n: THREE.Vector3, up: THREE.Vector3, floor?: THREE.Vector3): boolean {
    const g = t.lay;
    const i = t.cs.chunk[k];
    if (i < 0 || i >= g.n) return false;
    const lot = t.lot;
    const s = lot.secs[g.sec[i]];
    if (!s) return false;
    let side = g.kind[i] === K_CORE ? t.cs.want[k] || F_PX : sideOf(g, i, t.cs.want[k]);
    if (!side) side = F_PX;
    let px = g.px[i], pz = g.pz[i], nx = 0, nz = 0;
    const off = 0.03;
    if (side === F_PX) {
      px += g.sx[i] / 2 + off;
      nx = 1;
    } else if (side === F_NX) {
      px -= g.sx[i] / 2 + off;
      nx = -1;
    } else if (side === F_PZ) {
      pz += g.sz[i] / 2 + off;
      nz = 1;
    } else {
      pz -= g.sz[i] / 2 + off;
      nz = -1;
    }
    const py = g.py[i] + Math.min(1.3, g.sy[i] * 0.3);
    const o = this.ctx.origin.offset;
    const wx = s.ax - o.x + s.cos * px + s.sin * pz, wz = s.az - o.z - s.sin * px + s.cos * pz;
    p.set(wx, s.y + py, wz);
    n.set(s.cos * nx + s.sin * nz, 0, -s.sin * nx + s.cos * nz);
    up.set(0, 1, 0);
    if (floor) floor.set(wx, s.y + g.py[i] + 0.12, wz);
    const live = lot.live;
    const slab = g.slab[i];
    if (live && !live.slabStanding(slab)) {
      _a.copy(p).add(n);
      _b.copy(p).add(up);
      live.liveOf(slab, p);
      live.liveOf(slab, _a);
      live.liveOf(slab, _b);
      n.subVectors(_a, p).normalize();
      up.subVectors(_b, p).normalize();
      if (floor) live.liveOf(slab, floor);
    }
    return true;
  }

  /** Is charge k of t still on the building (not fired, its chunk not broken / crushed)? */
  private chargeShown(t: Target, k: number): boolean {
    if (t.fired[k]) return false;
    const i = t.cs.chunk[k];
    const live = t.lot.live;
    if (live) return i >= 0 && i < live.n && live.state[i] === ST_ALIVE;
    return !t.lot.ruined;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  fixedUpdate(): void {
    this.fixedN++;
  }

  update(dt: number): void {
    this.frame++;
    if (!this.registered) this.registerWeapon();
    // dropped / ruined lots lose their charges (set unloaded, ruined by something else while planning)
    for (let i = this.targets.length - 1; i >= 0; i--) {
      const t = this.targets[i];
      if (!t.lot.handle || (t.seq === 0 && t.lot.ruined)) {
        this.targets.splice(i, 1);
        if (this.current === t) this.current = null;
        this.ovKey = NaN;
      }
    }
    if (this.phase !== 'plan') this.stepSequence(dt);
    const c = this.crowd;
    if (c.scatterT >= 0) {
      c.scatterT -= dt;
      if (c.scatterT < 0) {
        c.scatterT = -1;
        c.on = c.on && this.rt < c.until;
        this.scatter();
        c.until = Math.min(c.until, this.rt + 6);
      }
    }
    this.drawCharges();
  }

  /** Real-time UI: aim probe, ALT hold, preview, overlay, HUD, slow-mo release. */
  uiUpdate(realDt: number): void {
    const rdt = Math.min(0.1, Math.max(0, realDt || 0));
    this.rt += rdt;
    if (this.slowUntil >= 0 && this.rt >= this.slowUntil) {
      this.slowUntil = -1;
      this.ctx.game.holdTimeScale('demolition', null);
    }
    const driving = this.ctx.game.state === 'driving';
    const wOn = driving && this.weaponOn();
    // aim probe (15 Hz) while the charges are in hand
    if (wOn && this.phase === 'plan') {
      this.aimAcc -= rdt;
      if (this.aimAcc <= 0) {
        this.aimAcc = 1 / 15;
        const had = this.hoverChunk, hadLot = this.hoverLot;
        if (!this.aim()) {
          this.hoverLot = null;
          this.hoverChunk = -1;
        }
        if (this.hoverLot && (this.hoverLot !== hadLot || this.hoverChunk !== had)) {
          const ht = this.targetOf(this.hoverLot.set.name, this.hoverLot.id);
          if (ht) this.current = ht;
        }
      }
    } else {
      if (this.hoverLot) {
        this.hoverLot = null;
        this.hoverChunk = -1;
      }
      if (this.structs.hover.on) this.structs.setHover(null, -1);
    }
    // ALT: preview, keep holding = arm
    if (this.altHolding) {
      if (this.phase !== 'plan') this.altHolding = false;
      else if (this.altHeld()) {
        this.altT += rdt;
        this.previewUntil = this.rt + 2.5;
        if (this.altT >= Math.max(0.1, DEMO.armHold)) {
          this.altHolding = false;
          const r = this.arm();
          if (r.startsWith('error')) this.ctx.events.emit('toast', { text: '🧨 ' + r.slice(7), ms: 1800 });
        }
      } else this.altHolding = false;
    }
    const previewing = this.phase === 'plan' && this.previewUntil > this.rt;
    // the building we talk about
    const show = this.hoverLot ? (this.targetOf(this.hoverLot.set.name, this.hoverLot.id) ?? this.hoverT) : this.structs.hover.on ? null : this.current;
    if (previewing && show && show.cs.n > 0) {
      this.ovT -= rdt;
      if (this.ovT <= 0) {
        this.ovT = 1 / Math.max(1, DEMO.previewHz);
        this.planOf(show);
      }
    }
    const overlayOn = driving && this.phase === 'plan' && !!show && (this.overlayForce ?? (wOn || previewing || this.cmdUntil > this.rt));
    if (overlayOn && show) this.drawOverlay(show, previewing);
    else this.render.hideOverlay();
    this.drawHud(driving, wOn, previewing, show);
    this.hud.tick(this.rt, !!this.ctx.ui.recMode);
  }

  /** Commands keep the overlay / HUD up for a while (filming). */
  touch(seconds = 20): void {
    this.cmdUntil = this.rt + seconds;
  }

  /** Show the preview (ghost + prediction) for `seconds` (commands). */
  preview(seconds = 4): void {
    this.previewUntil = this.rt + seconds;
  }

  private drawCharges(): void {
    const R = this.render;
    R.beginCharges();
    R.beginWires();
    const sc = Math.max(0.05, DEMO.size);
    const armed = this.phase !== 'plan';
    const rate = armed ? Math.max(1, DEMO.armedBlink) : 1;
    R.uHz.value = Math.max(0.1, DEMO.blinkHz);
    const cam = this.ctx.engine.camera.position;
    for (const t of this.targets) {
      if (!t.cs.n) continue;
      const lot = t.lot;
      const o = this.ctx.origin.offset;
      const far = len2(lot.ax - o.x - cam.x, lot.az - o.z - cam.z) - lot.top;
      if (far > 1500) continue;
      if (t.lot.live && t.layFrom !== t.lot.live) this.refresh(t);
      for (let k = 0; k < t.cs.n; k++) {
        if (R.nCharges >= CHARGE_CAP) break;
        if (!this.chargeShown(t, k)) continue;
        if (!this.chargePose(t, k, _p, _n, _u, _a)) continue;
        // snap-on: pops in with a little overshoot
        const age = this.rt - t.born[k];
        const pop = age >= 0.25 ? 1 : age <= 0 ? 0.05 : Math.sin((age / 0.25) * 2.2) / Math.sin(2.2) * (1 + 0.25 * (1 - age / 0.25));
        R.addCharge(_p, _n, _u, sc * Math.max(0.05, pop), t.blink[k], rate);
        // the det cord: down to the floor of its slab
        R.seg(_p.x, _p.y, _p.z, _a.x, _a.y, _a.z, 0.95, 0.85, 0.2);
      }
    }
    const wOn = this.ctx.game.state === 'driving' && this.weaponOn();
    this.structs.draw(R, rate, this.phase === 'plan' && (wOn || this.previewUntil > this.rt || this.cmdUntil > this.rt), CHARGE_CAP);
    this.drawTape();
    // preview ghost arrow
    const show = this.phase === 'plan' && this.previewUntil > this.rt ? (this.hoverLot ? this.targetOf(this.hoverLot.set.name, this.hoverLot.id) : this.current) : null;
    if (show && show.cs.n > 0) this.drawArrow(show);
    R.endCharges();
    R.endWires();
  }

  /** The predicted fall as lines: TOPPLE / KINK = an arrow from the hinge along the fall; IMPLOSION = a drop arrow. */
  private drawArrow(t: Target): void {
    const R = this.render;
    const p = t.plan;
    const o = this.ctx.origin.offset;
    const lot = t.lot;
    if (p.outcome === 'FIZZLE') return;
    if (p.topple) {
      const hx = p.hx - o.x, hz = p.hz - o.z, y = lot.y + 0.6;
      const L = Math.max(5, p.stackH);
      const tx = hx + p.dx * L, tz = hz + p.dz * L;
      R.seg(hx, y, hz, tx, y, tz, 1, 0.6, 0.35);
      // head
      const px = -p.dz, pz = p.dx, hl = Math.min(8, L * 0.15);
      R.seg(tx, y, tz, tx - p.dx * hl + px * hl * 0.6, y, tz - p.dz * hl + pz * hl * 0.6, 1, 0.6, 0.35);
      R.seg(tx, y, tz, tx - p.dx * hl - px * hl * 0.6, y, tz - p.dz * hl - pz * hl * 0.6, 1, 0.6, 0.35);
      // hinge line across the fall at the failed floor
      const hw = halfAlong(lot, px, pz);
      R.seg(hx - px * hw, p.hy, hz - pz * hw, hx + px * hw, p.hy, hz + pz * hw, 1, 0.35, 0.25);
    } else {
      const cx = lot.ax - o.x, cz = lot.az - o.z;
      const top = lot.y + lot.top + 4, bot = lot.y + 1;
      R.seg(cx, top, cz, cx, bot, cz, 0.6, 0.95, 0.8);
      R.seg(cx, bot, cz, cx + 3, bot + 4, cz, 0.6, 0.95, 0.8);
      R.seg(cx, bot, cz, cx - 3, bot + 4, cz, 0.6, 0.95, 0.8);
    }
  }

  private drawOverlay(t: Target, previewing: boolean): void {
    this.refresh(t);
    const p = previewing && t.cs.n > 0 ? t.plan : null;
    const o0 = this.ctx.origin.offset;
    const key = ((((t.id * 31 + t.layVer) * 31 + t.cs.n) * 31 + this.chargeSum(t)) * 31 + (this.hoverLot === t.lot ? this.hoverChunk + 1 : 0)) * 7 +
      (p ? 1 + p.failSlab * 13 + (p.outcome === 'TOPPLE' ? 1 : p.outcome === 'KINK' ? 2 : p.outcome === 'FIZZLE' ? 3 : 0) * 1e5 + Math.round(p.dx * 40 + p.dz * 3) * 1e3 : 0) +
      (o0.x * 1e-3 + o0.z * 7e-3);
    if (key === this.ovKey && this.render.overlay.visible && t.lay.live === (t.lot.live ?? null)) return;
    this.ovKey = key;
    const R = this.render;
    const lot = t.lot;
    const g = t.lay;
    const o = this.ctx.origin.offset;
    R.beginOverlay(lot.ax - o.x, lot.y + lot.top / 2, lot.az - o.z);
    const mark = this.mark;
    mark.fill(0, 0, g.n);
    for (let k = 0; k < t.cs.n; k++) {
      const i = t.cs.chunk[k];
      if (i >= 0 && i < g.n) mark[i] = 1;
    }
    const hover = this.hoverLot === lot ? this.hoverChunk : -1;
    for (let i = 0; i < g.n; i++) {
      if (!g.alive(i)) continue;
      const s = lot.secs[g.sec[i]];
      const kind = g.kind[i];
      let mode = kind === K_CORE ? OV_CORE : kind === K_PERIM ? OV_BAY : OV_TRIM;
      let col = kind === K_CORE ? 0xffb347 : kind === K_PERIM ? 0x5cc8d6 : 0x8fa8b8;
      if (mark[i]) {
        mode = OV_CHARGED;
        col = 0xff3b2a;
      }
      if (i === hover) {
        mode = OV_HOVER;
        col = mark[i] ? 0xffb0a0 : 0xffffff;
      }
      const px = g.px[i], pz = g.pz[i];
      const cx = s.ax - o.x + s.cos * px + s.sin * pz, cz = s.az - o.z - s.sin * px + s.cos * pz;
      const cy = s.y + g.py[i] + g.sy[i] / 2;
      const grow = kind === K_CORE ? 0 : 0.3;
      R.box(cx, cy, cz, s.yaw, g.sx[i] + grow, Math.max(0.1, g.sy[i] - 0.25), g.sz[i] + grow, col, mode);
    }
    // the predicted fall's ghost
    if (p && p.outcome !== 'FIZZLE') {
      if (p.topple) {
        const L = Math.max(4, p.stackH);
        const across = 2 * halfAlong(lot, -p.dz, p.dx);
        const yaw = Math.atan2(p.dx, p.dz);
        const gx = p.hx - o.x + p.dx * (L / 2), gz = p.hz - o.z + p.dz * (L / 2);
        const depth = Math.min(10, Math.max(3, 2 * halfAlong(lot, p.dx, p.dz) * 0.5));
        R.box(gx, lot.y + depth / 2, gz, yaw, across, depth, L, 0xffb38a, OV_GHOST);
      } else {
        const k = 1.2;
        R.box(lot.ax - o.x, lot.y + 1.5, lot.az - o.z, lot.yaw, lot.w * k, 3, lot.d * k, p.outcome === 'KINK' ? 0xffe39a : 0x9ee0c8, OV_GHOST);
      }
      if (p.failSlab >= 0) {
        // the failing floor
        const y0 = lot.y + lot.slabY[p.failSlab], y1 = lot.y + lot.slabY[p.failSlab + 1];
        R.box(lot.ax - o.x, (y0 + y1) / 2, lot.az - o.z, lot.yaw, lot.w + 1.2, Math.max(0.3, y1 - y0), lot.d + 1.2, 0xff7a6b, OV_GHOST);
      }
    }
    R.endOverlay(true);
  }

  private drawHud(driving: boolean, wOn: boolean, previewing: boolean, show: Target | null): void {
    const H = this.hud;
    this.structs.commitHover();
    if (!driving) {
      H.setStrip(false, '', '', '', '');
      return;
    }
    if (this.phase === 'countdown') {
      let n = 0;
      let first: Target | null = null;
      for (const t of this.targets) {
        if (t.seq !== 1) continue;
        n++;
        first = first ?? t;
      }
      if (n !== this.hudN) {
        this.hudN = n;
        this.hudL1 = `🚨 DEMOLITION · ${n > 1 ? `${n} buildings` : (first?.name ?? '')} · clear the area`;
      }
      H.setStrip(true, this.hudL1, 'ARMED', 'bad', 'ALT = abort');
      return;
    }
    if (this.phase === 'live') {
      let fired = 0, all = 0;
      for (const t of this.targets) {
        if (t.seq === 0) continue;
        all += t.cs.n;
        for (let k = 0; k < t.cs.n; k++) fired += t.fired[k];
      }
      const key = fired * 1000 + all;
      if (key !== this.hudN) {
        this.hudN = key;
        this.hudL1 = `💥 DETONATING · ${fired} / ${all}`;
      }
      H.setStrip(true, this.hudL1, '', '', '');
      return;
    }
    const on = wOn || previewing || this.cmdUntil > this.rt;
    if (!on) {
      H.setStrip(false, '', '', '', '');
      return;
    }
    const total = this.total;
    let wired = 0;
    for (const t of this.targets) if (t.cs.n > 0) wired++;
    const per = Math.min(PER_CAP, Math.round(DEMO.maxPerBuilding));
    const p0 = show && previewing && show.cs.n > 0 ? show.plan : null;
    const hkey = (show ? show.id * 7919 + show.cs.n * 31 + (show.lot.live ? 1 : 0) : -1) * 1009 + wired * 131 + total * 7 +
      (p0 ? 100 + p0.failSlab * 3 + (p0.outcome === 'TOPPLE' ? 1 : p0.outcome === 'KINK' ? 2 : p0.outcome === 'FIZZLE' ? 3 : 0) * 1e6 + Math.round(p0.dx * 50 + p0.dz * 7) * 1e4 + (p0.unbalanced ? 5e5 : 0) : 0) +
      (this.altHolding ? 0.5 : 0) + (this.hoverLot === show?.lot && this.hoverChunk >= 0 ? (this.hoverCore ? 0.25 : 0.125) : 0) +
      (wOn ? 0.0625 : 0) + this.devCode() * 0.01 + this.structs.ver * 1e7;
    if (hkey === this.hudKey) {
      H.setStrip(true, this.hudL1, this.hudL2, this.hudCls, this.hudHint);
      return;
    }
    this.hudKey = hkey;
    let l1 = '🧨 DEMOLITION';
    if (show) {
      const lot = show.lot;
      l1 += ` · ${show.name} · ${Math.round(lot.top)} m · ${lot.nSlabs} slabs · ${show.cs.n}/${per}`;
    } else if (this.structs.hover.on) {
      const hv = this.structs.hover;
      l1 += ` · ${labelOf(hv.kind, hv.part, hv.h)} · ${this.structs.countOn(hv.h, hv.part)} charges here`;
    } else l1 += ' · aim at a building, a wall or an arcology';
    if (wired > 1) l1 += ` · ${wired} buildings, ${total}`;
    else if (this.structs.n && show) l1 += ` · +${this.structs.n} on structures`;
    let l2 = '', cls = '';
    if (previewing && show && show.cs.n > 0) {
      const p = show.plan;
      if (p.outcome === 'IMPLOSION') {
        l2 = p.unbalanced ? 'PREVIEW · IMPLOSION (it will drift)' : 'PREVIEW · IMPLOSION ✔';
        cls = 'ok';
      } else if (p.outcome === 'TOPPLE') {
        l2 = `PREVIEW · TOPPLE → ${compass(p.dx, p.dz)}`;
        cls = 'warn';
      } else if (p.outcome === 'KINK') {
        l2 = p.topple ? `PREVIEW · KINK · top topples ${compass(p.dx, p.dz)}` : 'PREVIEW · KINK · the top comes down';
        cls = 'warn';
      } else {
        l2 = 'PREVIEW · FIZZLE · add charges';
        cls = 'bad';
      }
      if (this.altHolding) l2 += ' · keep holding to ARM';
    } else if (previewing && this.structs.n) {
      l2 = 'PREVIEW · ' + this.structs.verdictLine();
      cls = this.structs.verdictOk ? 'ok' : 'warn';
      if (this.altHolding) l2 += ' · keep holding to ARM';
    } else if (this.structs.hover.on && !this.hoverLot) {
      l2 = this.structs.countOn(this.structs.hover.h, this.structs.hover.part) ? this.structs.verdictLine() : 'aim: ' + labelOf(this.structs.hover.kind, this.structs.hover.part, this.structs.hover.h);
    } else if (this.hoverLot === show?.lot && this.hoverChunk >= 0) {
      l2 = this.hoverCore ? 'aim: CORE' : 'aim: bay';
    }
    const dev = this.devCode();
    const hint = dev === 1
      ? 'FIRE place · hold BOOM: preview, keep holding = arm'
      : dev === 2
        ? 'FIRE place (again = remove) · hold ALT: preview → arm'
        : 'LMB / J place (again = remove) · Shift = core · hold RMB / I: preview → arm';
    this.hudL1 = l1;
    this.hudL2 = l2;
    this.hudCls = cls;
    this.hudHint = wOn ? hint : 'Z → Demolition charges to place more';
    H.setStrip(true, l1, l2, cls, this.hudHint);
  }

  private hudN = -1;
  private hudKey = NaN;
  private hudL1 = '';
  private hudL2 = '';
  private hudCls = '';
  private hudHint = '';

  /** 0 keyboard / mouse, 1 touch, 2 gamepad. */
  private devCode(): number {
    const d = (this.ctx.input as unknown as { lastDevice?: string }).lastDevice;
    return d === 'touch' ? 1 : d === 'gamepad' ? 2 : 0;
  }

  // ─────────────────────────────── status ───────────────────────────────
  /** `demo …` (the words after "demo"). */
  command(args: string[]): string {
    return demoCommand(this.ctx, this, args);
  }

  /** Live charge counter for the phone WEAPON chip ('7/40'): same string while nothing changed. */
  private counterStr = '';
  private counterKey = -1;
  private counter(): string | null {
    const t = this.current;
    const n = t ? t.cs.n : 0;
    const key = n * 1000 + this.total;
    if (key !== this.counterKey) {
      this.counterKey = key;
      this.counterStr = `${n}/${Math.min(PER_CAP, Math.round(DEMO.maxPerBuilding))}`;
    }
    return this.counterStr;
  }

  json(): Record<string, unknown> {
    const t = this.current;
    const p = t && t.cs.n > 0 ? (this.phase === 'plan' ? this.planOf(t) : t.plan) : null;
    return {
      phase: this.phase,
      countdown: this.phase === 'countdown' ? +Math.max(0, this.cdT).toFixed(1) : undefined,
      target: t ? { set: t.set, lot: t.id, height: Math.round(t.lot.top), slabs: t.lot.nSlabs, chunks: t.lay.n, charges: t.cs.n } : null,
      charges: this.total,
      buildings: this.targets.filter((x) => x.cs.n > 0).map((x) => ({ lot: x.id, charges: x.cs.n, seq: x.seq, outcome: x.outcome })),
      predicted: p ? { outcome: p.outcome, dir: p.topple ? compass(p.dx, p.dz) : null, failSlab: p.failSlab, step: p.failStep, unbalanced: p.unbalanced, ms: +this.planner.lastMs.toFixed(3) } : null,
      outcome: this.lastOutcome,
      structures: this.structs.n || this.structs.hover.on ? this.structs.json() : undefined,
    };
  }
}
