import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import { registry, type SpawnHandle } from '../../game/registry';
import type { WeaponDef, WeaponFireContext } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import type { FleetVehicleHandle } from '../fleet/types';
import { len3 } from '../../core/math';
import { ACFG, CARGO_ICON, CARGO_KINDS, CARGO_MASS, type CargoKind } from './config';

/**
 * P07 · PACKHORSE CARGO DROP. While you fly the Packhorse C-7 its weapon is the CARGO BAY (X01 def `cargoBay`, hosts
 * 'plane', selected the moment you fly it): ALT (I / right mouse / pad ALT / phone ALT or r1 RAMP) lowers / raises the
 * rear ramp (2 s, drag +30 %), FIRE (J / left mouse / pad FIRE / phone FIRE or r2 DROP) pushes the next item out
 * (held = one every 0.5 s until the bay is empty), [ ] / pad WHEEL tap / phone chip or r3 CARGO = what is loaded: cars
 * (V01 fleet), crates (G04 god crates), cows (C05 herds, launched as ragdolls), explosive barrels (X04, they blow up
 * on a hard landing). Items leave at the plane's velocity + 3 m/s backward with a tumble; at most 12 fall at once (6
 * on low: the drop waits for the oldest to land), 50 stay in the world (oldest despawned), a landing hits what is
 * under it (D01 impact ∝ ½mv²) with a dust burst. `cleanup` (physicsBudget.cleanup) clears them.
 */

interface Dropped {
  h: SpawnHandle;
  kind: CargoKind;
  age: number;
  live: boolean;
  last: THREE.Vector3;
  has: boolean;
  /** m/s from the last two samples, and the fastest seen while live (the landing impact). */
  speed: number;
  peak: number;
  checkT: number;
}

/** C05 herds, duck-typed (TODO(C05): replace with `ctx.animals.spawnLoose(kind, pos, vel)` once it exists). */
interface HerdsLike {
  add(o: { species: 'cow'; count: number; center: THREE.Vector3; owner?: string; seed?: number }): { id: number; members: number[] } | null;
  byId(id: number): unknown;
  launchOne(i: number, vx: number, vy: number, vz: number): void;
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly z: Float64Array;
}
interface AnimalsLike {
  herdsSys?: HerdsLike | null;
  removeHerd?(id: number): void;
}

/** The PlaneSystem members P07 reads / writes (beyond IPlaneSystem). */
interface PlanesP07 {
  rampOpen?: number;
  rampTarget?: number;
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _f = new THREE.Vector3();
const _g = new THREE.Vector3();

export class CargoBay {
  /** Loaded kind (index into CARGO_KINDS) and what is left of each. */
  kindI = 0;
  readonly left: Record<CargoKind, number> = { cars: 0, crates: 0, cows: 0, barrels: 0 };
  /** Items still to push out (`cargo drop all` / phone DROP held), and the next push timer. */
  queued = 0;
  private dropT = 0;
  private reloadT = 0;
  readonly dropped: Dropped[] = [];
  flying = false;
  private hinted = false;
  private selectT = 99;
  private carIds: string[] | null = null;
  private seq = 0;
  private btns: HudButtonHandle[] = [];
  private offCleanup: (() => void) | null = null;
  private offShift: (() => void) | null = null;
  /** Stats for gca.json (acceptance numbers). */
  stats = { dropped: 0, landed: 0, recycled: 0, maxLive: 0, hardest: 0 };
  readonly def: WeaponDef;
  private counterText = '';
  private counterKey = -1;

  constructor(private ctx: GameContext) {
    this.refill();
    this.def = {
      id: 'cargoBay', name: 'Cargo bay', icon: '📦', hosts: ['plane'], category: 'air',
      fire: { mode: 'auto', rate: 1 / ACFG.cargo.dropEveryS, spreadRad: 0 }, alt: 'detonate', mag: 999, reloadS: 0.1,
      projectile: { kind: 'dropped', speed: 1, life: 1, gravity: 1 },
      hit: { kind: 'impact', radius: 0, impulse: 0, fx: 'none' },
      color: 0xffd23a, sound: 'none',
      blurb: 'The Packhorse\'s hold: ALT lowers / raises the rear ramp, FIRE pushes the next item out (hold = one every 0.5 s), [ ] = cars / crates / cows / barrels.',
      custom: (w) => this.fire(w),
      onAlt: () => this.toggleRamp(),
      onCycle: (d) => {
        this.cycle(d);
        return true;
      },
      counter: () => this.counter(),
    };
    const vis = () => this.flying;
    this.btns.push(
      ctx.ui.addButton({ id: 'aircraft.ramp', slot: 'r1', label: 'RAMP', icon: '🛬', modes: ['plane'], priority: 6, touchOnly: true, visible: vis, active: () => this.rampWant > 0, onPress: () => this.toggleRamp() }),
      ctx.ui.addButton({
        id: 'aircraft.drop', slot: 'r2', label: 'DROP', icon: '📦', modes: ['plane'], priority: 6, touchOnly: true, visible: vis,
        onPress: () => this.dropNow(), onLongPress: () => this.dropAll(), longPressMs: 400,
      }),
      ctx.ui.addButton({ id: 'aircraft.cargo', slot: 'r3', label: 'CARGO', icon: '🚗', modes: ['plane'], priority: 6, touchOnly: true, visible: vis, onPress: () => this.cycle(1) }),
    );
    this.offCleanup = ctx.events.on('physicsBudget.cleanup', () => this.clear());
    // floating origin: the speed samples' last positions are LOCAL
    this.offShift = ctx.events.on('originShift', (e) => {
      for (const d of this.dropped) {
        d.last.x -= e.delta.x;
        d.last.z -= e.delta.z;
      }
    });
  }

  init(): void {
    (this.ctx.weapons as Weapons | undefined)?.registerWeapon(this.def);
  }

  get kind(): CargoKind {
    return CARGO_KINDS[this.kindI % CARGO_KINDS.length];
  }

  private get P(): PlanesP07 {
    return this.ctx.planes as unknown as PlanesP07;
  }

  get rampWant(): number {
    return this.P.rampTarget ?? 0;
  }

  get rampOpen(): number {
    return this.P.rampOpen ?? 0;
  }

  refill(): void {
    const C = ACFG.cargo.caps;
    for (const k of CARGO_KINDS) this.left[k] = C[k];
  }

  /** Ramp: 1 = lower, 0 = raise, undefined = toggle. */
  toggleRamp(open?: boolean): void {
    if (!this.flying) return;
    const want = open === undefined ? (this.rampWant > 0 ? 0 : 1) : open ? 1 : 0;
    this.P.rampTarget = want;
    this.ctx.events.emit('toast', { text: want ? '🛬 Ramp lowering · FIRE pushes the cargo out' : '🛬 Ramp closing', ms: 1100 });
  }

  cycle(d: 1 | -1): void {
    this.kindI = (this.kindI + d + CARGO_KINDS.length) % CARGO_KINDS.length;
    const k = this.kind;
    this.ctx.events.emit('toast', { text: `${CARGO_ICON[k]} Cargo: ${k} (${this.left[k]} in the hold)`, ms: 1200 });
  }

  setKind(k: CargoKind): void {
    this.kindI = Math.max(0, CARGO_KINDS.indexOf(k));
  }

  dropNow(): void {
    if (!this.flying) return;
    if (this.rampOpen < 0.85) {
      if (this.rampWant < 1) this.toggleRamp(true);
      this.queued = Math.max(this.queued, 1);
      return;
    }
    this.dropOne();
  }

  dropAll(): void {
    if (!this.flying) return;
    this.queued = this.left[this.kind];
    if (this.rampWant < 1) this.toggleRamp(true);
  }

  private counter(): string | null {
    const k = this.kind;
    const key = this.kindI * 1000 + this.left[k];
    if (key !== this.counterKey) {
      this.counterKey = key;
      this.counterText = `${CARGO_ICON[k]} ${this.left[k]}/${ACFG.cargo.caps[k]}`;
    }
    return this.counterText;
  }

  private fire(_w: WeaponFireContext): void {
    if (!this.flying) return;
    if (this.rampOpen < 0.85) {
      if (this.rampWant < 1) this.toggleRamp(true);
      return;
    }
    this.dropOne();
  }

  private liveCount(): number {
    let n = 0;
    for (const d of this.dropped) if (d.live) n++;
    return n;
  }

  /** Push one item out of the ramp. Returns a report. */
  dropOne(): string {
    const { ctx } = this;
    const v = ctx.planes.visual;
    if (!this.flying || !v) return 'error: fly the Packhorse (fly cargo)';
    let k = this.kind;
    if (this.left[k] <= 0) return `error: the hold is out of ${k} (reloads ${Math.ceil(Math.max(0, this.reloadT))} s after the last item)`;
    const cap = ctx.quality.level === 'low' ? ACFG.cargo.liveCapLow : ACFG.cargo.liveCap;
    if (this.liveCount() >= cap) return 'error: wait · 12 items still falling';
    // exit point: under / behind the open ramp (root space → world)
    const root = v.root;
    _p.copy(v.rampExit ?? _g.set(0, -3, -v.dims.length * 0.4)).applyQuaternion(root.quaternion).add(root.position);
    const s = ctx.planes.state;
    _f.copy(s.forward);
    if (_f.lengthSq() < 1e-6) _f.set(0, 0, 1).applyQuaternion(root.quaternion);
    _v.copy(s.velocity).addScaledVector(_f, -ACFG.cargo.backSpeed);
    _v.x += (Math.random() - 0.5) * 1.2;
    _v.z += (Math.random() - 0.5) * 1.2;
    _v.y -= 1;
    const yaw = Math.atan2(_f.x, _f.z);
    let h: SpawnHandle | null = null;
    if (k === 'cars') h = this.dropCar(_p, _v, yaw);
    else if (k === 'cows') h = this.dropCow(_p, _v);
    else if (k === 'barrels') h = this.spawnable('explosives.barrel', _p, _v, yaw);
    if (!h && k !== 'crates') k = 'crates'; // nothing of that kind available (feature off): a crate instead
    if (!h) h = this.spawnable(this.seq % 7 === 6 ? 'god.crate-tnt' : 'god.crate', _p, _v, yaw);
    if (!h) return 'error: nothing to drop (fleet / crates / barrels missing)';
    this.seq++;
    this.left[this.kind]--;
    if (this.left[this.kind] <= 0) this.reloadT = ACFG.cargo.reloadS;
    this.stats.dropped++;
    this.dropped.push({ h, kind: k, age: 0, live: true, last: new THREE.Vector3().copy(_p), has: true, speed: len3(_v.x, _v.y, _v.z), peak: 0, checkT: 0.25 });
    this.stats.maxLive = Math.max(this.stats.maxLive, this.liveCount());
    this.trim();
    if (this.seq % 4 === 1) ctx.events.emit('vibrate', { pattern: 25 });
    return `${CARGO_ICON[k]} ${k.slice(0, -1)} out of the ramp (${this.left[this.kind]} left)`;
  }

  private spawnable(id: string, p: THREE.Vector3, vel: THREE.Vector3, yaw: number): SpawnHandle | null {
    const sp = registry.spawnable(id);
    if (!sp) return null;
    try {
      return sp.spawn({ position: p.clone(), yaw, velocity: vel.clone(), how: 'sky' }, this.ctx);
    } catch {
      return null;
    }
  }

  private dropCar(p: THREE.Vector3, vel: THREE.Vector3, yaw: number): SpawnHandle | null {
    const F = this.ctx.fleet;
    if (!F) return null;
    if (!this.carIds) {
      this.carIds = F.defs
        .filter((d) => !d.hidden && (d.cls === 'sedan' || d.cls === 'compact' || d.cls === 'coupe' || d.cls === 'suv' || d.cls === 'wagon' || d.cls === 'muscle' || d.cls === 'sports' || d.cls === 'pickup' || d.cls === 'van'))
        .map((d) => d.id);
    }
    if (!this.carIds.length) return null;
    const id = this.carIds[(this.seq * 7 + 3) % this.carIds.length];
    const car = F.spawn(id, { position: { x: p.x, y: p.y - 0.6, z: p.z }, yaw }, { ai: 'none', velocity: vel.clone() });
    if (!car) return null;
    // tumble out of the ramp: nose-down pitch + a random roll
    const T = ACFG.cargo.tumble;
    const b = car.body;
    if (b) {
      b.setAngvel({ x: Math.cos(yaw) * T * (0.6 + Math.random() * 0.6), y: (Math.random() - 0.5) * T, z: -Math.sin(yaw) * T * (0.6 + Math.random() * 0.6) + (Math.random() - 0.5) * T }, true);
    }
    return fleetHandle(car);
  }

  private dropCow(p: THREE.Vector3, vel: THREE.Vector3): SpawnHandle | null {
    const A = this.ctx.features.animals as unknown as AnimalsLike | undefined;
    const H = A?.herdsSys;
    if (!H) return null;
    let g = p.y - 50;
    try {
      g = this.ctx.world.groundHeightAt(p.x, p.z);
    } catch {
      /* ground unknown: the herd's pasture point only */
    }
    const herd = H.add({ species: 'cow', count: 1, center: _g.set(p.x, Number.isFinite(g) ? g : p.y - 50, p.z), owner: 'aircraft', seed: (this.seq * 2654435761) >>> 0 });
    const i = herd?.members[0];
    if (!herd || i === undefined) return null;
    H.x[i] = p.x;
    H.y[i] = p.y - 1;
    H.z[i] = p.z;
    H.launchOne(i, vel.x, vel.y, vel.z);
    const hid = herd.id;
    const pos = new THREE.Vector3();
    return {
      get alive() {
        return !!H.byId(hid);
      },
      get position() {
        return H.byId(hid) ? pos.set(H.x[i], H.y[i], H.z[i]) : null;
      },
      despawn: () => A?.removeHerd?.(hid),
    };
  }

  /** Keep ≤ keep items in the world: the oldest landed ones go first. */
  private trim(): void {
    const keep = Math.max(1, ACFG.cargo.keep);
    while (this.dropped.length > keep) {
      let i = this.dropped.findIndex((d) => !d.live);
      if (i < 0) i = 0;
      try {
        this.dropped[i].h.despawn();
      } catch {
        /* already gone */
      }
      this.dropped.splice(i, 1);
      this.stats.recycled++;
    }
  }

  clear(): number {
    const n = this.dropped.length;
    for (const d of this.dropped) {
      try {
        d.h.despawn();
      } catch {
        /* already gone */
      }
    }
    this.dropped.length = 0;
    return n;
  }

  update(dt: number): void {
    const { ctx } = this;
    const P = ctx.planes;
    const flying = ctx.game.mode === 'plane' && P.active && !P.crashed && P.currentType === 'cargo';
    if (flying !== this.flying) {
      this.flying = flying;
      this.queued = 0;
      if (flying) {
        this.selectT = 0;
        if (!this.hinted) {
          this.hinted = true;
          ctx.events.emit('toast', { text: '📦 Packhorse C-7 · ALT (I / right mouse) = rear ramp · FIRE = push cargo out · [ ] = cars / crates / cows / barrels', ms: 4200 });
        }
      } else if (this.P.rampTarget) this.P.rampTarget = 0;
    }
    if (flying && this.selectT < 2) {
      this.selectT += dt;
      const W = ctx.weapons as Weapons | undefined;
      if (W?.host?.kind === 'plane' && (W.current?.id === this.def.id || W.select(this.def.id))) this.selectT = 99;
    }
    // reload a bay emptied a while ago (god mode: the hold refills)
    if (this.reloadT > 0) {
      this.reloadT -= dt;
      if (this.reloadT <= 0) {
        this.refill();
        if (flying) ctx.events.emit('toast', { text: '📦 Hold reloaded', ms: 900 });
      }
    }
    // queued drops (command / phone hold), one every dropEveryS once the ramp is down
    if (flying && this.queued > 0) {
      this.dropT -= dt;
      if (this.dropT <= 0 && this.rampOpen >= 0.85) {
        const r = this.dropOne();
        if (!r.startsWith('error')) {
          this.queued--;
          this.dropT = ACFG.cargo.dropEveryS;
        } else if (this.left[this.kind] <= 0) this.queued = 0;
        else this.dropT = 0.2;
      }
    }
    this.track(dt);
  }

  /** Live items: speed from position samples (4 Hz); landed = slow after 1.5 s, or lifeS. The landing hits. */
  private track(dt: number): void {
    const C = ACFG.cargo;
    for (let i = this.dropped.length - 1; i >= 0; i--) {
      const d = this.dropped[i];
      if (!d.live) continue;
      d.age += dt;
      d.checkT -= dt;
      if (d.checkT > 0) continue;
      const step = 0.25 - d.checkT;
      d.checkT = 0.25;
      const alive = d.h.alive;
      const p = alive ? d.h.position : null;
      if (!p) {
        this.dropped.splice(i, 1);
        continue;
      }
      if (d.has) d.speed = d.last.distanceTo(p) / Math.max(0.05, step);
      d.last.copy(p);
      d.has = true;
      if (d.age < 1.5) {
        d.peak = Math.max(d.peak, d.speed);
        continue;
      }
      if (d.speed > 4 && d.age < C.lifeS) {
        d.peak = Math.max(d.peak, d.speed);
        continue;
      }
      d.live = false;
      this.stats.landed++;
      if (d.age < C.lifeS) this.land(d, p);
    }
  }

  private land(d: Dropped, p: THREE.Vector3): void {
    const { ctx } = this;
    const C = ACFG.cargo;
    const v = d.peak;
    this.stats.hardest = Math.max(this.stats.hardest, Math.round(v));
    if (v < 12) return;
    const E = 0.5 * CARGO_MASS[d.kind] * v * v;
    const dp = Math.min(C.dpMax, (E / 1000) * C.dpPerKJ);
    const r = C.radius + (E / 1e6) * C.radiusPerMJ;
    _g.copy(p);
    try {
      ctx.damage?.apply({ position: _g, radius: Math.min(9, r), impulse: 0, damage: dp, kind: 'impact', source: 'aircraft.cargo', falloff: 'linear' });
    } catch {
      /* D01 off */
    }
    ctx.fx.dust(_g, Math.min(3, 0.6 + v / 30));
  }

  dispose(): void {
    for (const b of this.btns) b.remove();
    this.btns.length = 0;
    this.offCleanup?.();
    this.offCleanup = null;
    this.offShift?.();
    this.offShift = null;
  }
}

/** A fleet car as a SpawnHandle (fleet handles carry alive / position / despawn already). */
function fleetHandle(car: FleetVehicleHandle): SpawnHandle {
  return {
    get alive() {
      return car.alive;
    },
    get position() {
      return car.alive ? car.position : null;
    },
    despawn: () => car.despawn(),
  };
}
