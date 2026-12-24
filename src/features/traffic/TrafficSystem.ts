import * as THREE from 'three';
import type { FireHandle, GameContext, GameSystem } from '../../game/contracts';
import type { EdgeRoute } from '../../highway/net/route';
import { DENSITIES, TRAFFIC, type TrafficDensity } from './config';
import { KINDS, disposeKinds, kindOf, prepareKinds, type KindId } from './kinds';
import { CARRIER_COLORS, CARRIER_SLOTS } from './models';
import { LaneNetwork, ROAD_HIGHWAY, type Lane, type Road } from './Lanes';
import { TrafficPhysics } from './TrafficPhysics';
import { TrafficRender } from './TrafficRender';
import { F_ALIVE, F_CHAR, F_CONVOY, F_HAZARD, F_PANIC, F_PHYS, F_REVERSE, F_SCRIPTED, F_WRECK, TrafficSim } from './TrafficSim';
import { LiveMarks } from '../../world/liveMarks';
import { len2 } from '../../core/math';
import { CONFIG } from '../../config';
import { earthHidden, flatHint } from '../../world/flat';
import type { TargetSource, WeaponTarget } from '../weapons/types';

/** Map labels of a leaking tanker's countdown (prebuilt: no strings per step). */
const LEAK_LABEL = Array.from({ length: 13 }, (_, s) => `⛽ TANKER ${s} s`);
/** Pileup sizes that get a toast + slow-mo beat. */
const PILEUP_STEPS = [10, 25, 50, 100, 200];

/**
 * R04 · Dense traffic: the public service (`ctx.traffic` / `ctx.features.traffic`). Owns the lane network, the SoA
 * simulation, the kinematic/physical pool and the instanced rendering; reacts to blasts (panic, flying cars), keeps
 * density around the focus, and offers jams, convoys and the foggy-highway pileup setup to the god menu / agent.
 */

export interface TrafficStats {
  cars: number;
  kinematic: number;
  physical: number;
  wrecks: number;
  pileup: { size: number };
  density: TrafficDensity;
  simMs: number;
  draws: number;
  tris: number;
  near: number;
  /** R04 neon: cars on neon roads (B23 realm) drawn as dark glass with glowing outlines */
  neon: number;
  roads: number;
  /** R04 crush: flattened cars still on the road (`crush`, `cars crush`, the hero's hammer-fist, monster trucks) */
  crushed: number;
  /** R04 under fire: bullet hits on traffic, cars smoking / burning now, tyre spin-outs, far cars given a body by aim */
  shot: { hits: number; smoking: number; burning: number; spins: number; booms: number; hot: number };
}

/** R04 under fire: a traffic car as a weapons target (lock-on, `aim`, the twin guns' nudge); one object per car. */
interface TrafficTarget extends WeaponTarget {
  car: number;
  seed: number;
}

export interface TrafficApi {
  /** Turn a kinematic traffic car (by collider handle) into a physical one; true if it was traffic. */
  wake(colliderHandle: number): boolean;
  /** Traffic car positions (LOCAL) within r of a LOCAL point; returns the count. */
  queryNear(pos: THREE.Vector3, r: number, out: THREE.Vector3[]): number;
  /** Panic around a LOCAL point (brake, swerve, reverse, U-turn). */
  panic(pos: THREE.Vector3, radius: number): number;
  /** Radial blast (LOCAL centre): cars fly near you, become wrecks far away. */
  blast(pos: THREE.Vector3, radius: number, strength: number): number;
  /**
   * Flatten a traffic car (by collider handle) like V05's `FleetVehicle.crush()`: the body drawn at ~35 % height above
   * the sills, glass out, tyres flat, lights off; a dead physical wreck (its box shrinks to match: drive over it) that
   * never blows up. Glass burst, dust, a metal crunch, sometimes a horn stuck on. True = it was traffic and is flat now
   * (already flat counts); false = not traffic, or heavier than `maxMassKg` (a monster truck's wheel load: a tanker
   * shrugs off what folds a hatchback). Callers: H03 hammer-fist, V04 heavy wheels.
   */
  crush(colliderHandle: number, maxMassKg?: number): boolean;
  /**
   * X03 guns: one round hit a traffic car (by collider handle; `at` LOCAL hit point, `dir` unit flight direction, both
   * read at once, never kept). Damage += dp / 200 (heavy vehicles less, tankers more): windows burst, the engine smokes
   * (the car slows), catches fire (it stops on the shoulder, hazards on, horn stuck, cooks off a few seconds later),
   * blows up past 100 %; tankers start leaking at 60 % (fire trail, countdown, the big one); a low hit on a fast car
   * blows a tyre (it spins out). Never wakes a car just for being hit. True = it was traffic.
   */
  shoot(colliderHandle: number, dp: number, at?: THREE.Vector3, dir?: THREE.Vector3): boolean;
  /** S08: a bridge piece of this route fell / came back (`route.down`): lanes close over the gap or reopen. */
  bridgeChanged?(route: EdgeRoute): void;
  /** S08: a bridge span starts to fall (LOCAL deck centre, radius): cars on it turn physical (they ride / drop with
   *  it), the ones out of physics range vanish (no virtual wreck hanging in the air). Returns how many. */
  dropCars?(pos: THREE.Vector3, radius: number, kick: number): number;
  // T8 hook (C08): bail-outs (set the nearest car on fire; where is a burning car now)
  /** Set the nearest live car within r of a LOCAL point on fire (engine fire, it stops, cooks off later). -1 = none. */
  ignite?(pos: THREE.Vector3, r: number): number;
  /** LOCAL centre of car (index, seed from 'traffic.carFire') into out; returns its yaw, NaN once it is gone. */
  carPose?(car: number, seed: number, out: THREE.Vector3): number;
  spawnJam(where: string, length: number): string;
  spawnConvoy(where: string, kind: KindId, n: number): string;
  /** T5-N03-b: a port-truck convoy on a megaport access road (`g:port.<id>` spur), inbound (to the gate) or out. */
  portConvoy?(gateKey: string, n: number, inbound: boolean): string;
  pileupSetup(): string;
  setDensity(d: TrafficDensity): void;
  readonly density: TrafficDensity;
  readonly stats: TrafficStats;
  // T2 hook (T2-N18): the war table rings live cars and takes the ones you order over as fleet vehicles
  /** Every live, unwrecked car within r of an ABSOLUTE point: index, seed, ABSOLUTE pose, yaw, speed (m/s), kind. */
  forEachCar?(ax: number, az: number, r: number, fn: (car: number, seed: number, x: number, y: number, z: number, yaw: number, speed: number, kind: KindId) => void): void;
  /** Remove car (index + seed) from traffic now; false if that slot holds another car / nothing. */
  take?(car: number, seed: number): boolean;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
/** R04 crush: the fold's event position (its own vector: listeners may read it a beat later) */
const _crushP = new THREE.Vector3();
/** R04 under fire: event / fx positions of shot cars (own vectors: listeners may keep them a beat) */
const _shotP = new THREE.Vector3();
const _spinP = new THREE.Vector3();
const _hoodQ = new THREE.Quaternion();
const _zero = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

export class TrafficSystem implements GameSystem, TrafficApi {
  readonly name = 'traffic';
  net!: LaneNetwork;
  sim!: TrafficSim;
  phys!: TrafficPhysics;
  render!: TrafficRender;
  private ready = false;
  private offs: (() => void)[] = [];
  private hwT = 0;
  private lastFocus = new THREE.Vector3(1e9, 0, 1e9);
  private blocks: { lane: Lane; p: number; half: number; until: number }[] = [];
  private _stats: TrafficStats = {
    cars: 0, kinematic: 0, physical: 0, wrecks: 0, pileup: { size: 0 }, density: 'normal', simMs: 0, draws: 0, tris: 0, near: 0, neon: 0, roads: 0, crushed: 0,
    shot: { hits: 0, smoking: 0, burning: 0, spins: 0, booms: 0, hot: 0 },
  };
  private crashFxT = 0;
  /** pileup setup: fog sight + slow reactions right away (the weather itself fades in over a minute) */
  private fogUntil = -1;

  /** tanker roulette: leaking tankers (fire trail, then the big one) */
  private leaks: { car: number; t: number; dur: number; proxy: THREE.Object3D; fire: FireHandle | null; trailT: number; key: string }[] = [];
  /** U02 chaos layer: leaking tankers count down on the map, a growing pileup glows with its count. */
  private marks: LiveMarks;
  private pileMarkN = -1;
  private pileLabel = '';
  private proxies: THREE.Object3D[] = [];
  /** secondary explosions (cars wrecked past 100 % damage), game time; seed = still that car (a cook-off waits seconds);
   *  keep = waits for the budget instead of being dropped (a car you shot always goes up) */
  private pendingBoom: { car: number; at: number; seed: number; keep: boolean }[] = [];
  /** R04 under fire: cars smoking from bullet damage (puffs from the hood), cars burning (a real fx fire, ≤ maxBurning) */
  private smokers: { car: number; seed: number; t: number }[] = [];
  private burners: { car: number; seed: number; proxy: THREE.Object3D; fire: FireHandle | null }[] = [];
  private burnProxies: THREE.Object3D[] = [];
  private shotHits = 0;
  private spins = 0;
  private shotBooms = 0;
  /** game time of the last slow-mo beat (tanker going up near you, a tyre spin-out right in front of you) */
  private beatT = -99;
  /** weapons target objects by car slot (a new object when the slot holds another car: holders see the old one die) */
  private targets: (TrafficTarget | undefined)[] = [];
  private boomBudget = 6;
  /** `cars crush`: cars waiting for the invisible giant's foot (nearest first, a beat apart); seed = still that car */
  private pendingCrush: { car: number; seed: number; at: number }[] = [];
  private honkN = 0;
  private honkT = 0;
  private honkX = 0;
  private honkY = 0;
  private honkZ = 0;
  private milestone = 0;
  /** G07 flat worlds: the Earth (and every lane) is hidden → no cars until it is back */
  private flat = false;

  constructor(private ctx: GameContext) {
    this.marks = new LiveMarks(ctx, 3, 3);
  }

  get density(): TrafficDensity {
    return TRAFFIC.density;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const { ctx } = this;
    prepareKinds(ctx);
    this.net = new LaneNetwork(ctx);
    const cap = TRAFFIC.caps.high.cars + 80;
    this.sim = new TrafficSim(this.net, cap, {
      makePhysical: (i, vx, vy, vz) => this.phys.makePhysical(i, vx, vy, vz),
      crashFx: (x, y, z, s) => this.crashFx(x, y, z, s),
      release: (i) => {
        this.phys.release(i);
        this.render.release(i);
        this.endLeak(i, false);
      },
      honk: (x, y, z) => {
        this.honkN++;
        this.honkX = x;
        this.honkY = y;
        this.honkZ = z;
      },
    });
    this.phys = new TrafficPhysics(ctx, this.sim);
    this.phys.ensureCapacity();
    this.phys.onBlast = (x, y, z, r) => this.trafficBlast(x, y, z, r);
    this.phys.onHeavyHit = (i, force) => this.onHeavyHit(i, force);
    for (let k = 0; k < 4; k++) {
      const o = new THREE.Object3D();
      o.name = 'traffic-leak-proxy';
      o.position.set(0, -800, 0);
      ctx.engine.scene.add(o);
      this.proxies.push(o);
    }
    // R04 under fire: engine fires of shot cars follow these (the fx fire pool is shared: ≤ 3 at once from traffic)
    for (let k = 0; k < 3; k++) {
      const o = new THREE.Object3D();
      o.name = 'traffic-burn-proxy';
      o.position.set(0, -800, 0);
      ctx.engine.scene.add(o);
      this.burnProxies.push(o);
    }
    // scripted blocks (a jackknifed tanker across the lanes) join the per-step obstacle rebuild
    this.sim.extraObstacles = () => this.applyBlocks();
    this.render = new TrafficRender(ctx, this.sim, this.phys, TRAFFIC.caps.high.near, TRAFFIC.caps.high.cars + 80);
    this.applyQuality();
    const ev = ctx.events;
    this.offs.push(
      ev.on('explosion', (e) => this.onExplosion(e.position, e.radius, e.force)),
      ev.on('contact', (e) => this.phys.onContact(e.h1, e.h2, e.tag1, e.tag2, e.force)),
      ev.on('qualityChanged', () => this.applyQuality()),
      ev.on('settingsChanged', ({ settings, keys }) => {
        // the old "Highway traffic" toggle maps to Light / Off
        if (keys.includes('traffic' as never)) this.setDensity(settings.traffic ? 'light' : 'off');
      }),
      ev.on('carReset', (e) => void (e.keepScene || this.sim.refill())),
      // T6 hook (FR-0027): a seeded take starts / arrived somewhere else: the same cars there every time
      ev.on('filming.sync', ({ start }) => {
        const o = this.ctx.origin.offset;
        this.focus(_v);
        const x = _v.x + o.x, z = _v.z + o.z;
        if (!start && (x - this.seededX) ** 2 + (z - this.seededZ) ** 2 < 400 * 400) return;
        this.seededX = x;
        this.seededZ = z;
        this.sim.reseed();
      }),
      // Z05 "Clean up world": the budget already removed our physical wrecks (onRemove); tow the frozen / virtual ones
      ev.on('physicsBudget.cleanup', ({ owner }) => {
        if (owner === null || owner === 'traffic') this.clearWrecks();
      }),
      // a bolt near the road: drivers flinch and stop
      ev.on('lightning', (e) => {
        const o = this.ctx.origin.offset;
        this.sim.panicAt(e.position.x + o.x, e.position.z + o.z, 70);
      }),
      // R04 under fire: every shot's aim line gives the cars along it a solid body (far ones too)
      ev.on('weaponFired', (e) => {
        if (!this.flat && e.position && e.dir) this.phys.addRay(e.position, e.dir);
      }),
    );
    // R04 under fire: traffic cars are weapons targets (lock-on, `aim nearest car|truck`, the twin guns' nudge)
    try {
      ctx.weapons?.registerTargetSource(this.targetSource());
    } catch {
      /* weapons off (?no=weapons) */
    }
    this.ready = true;
  }

  warmup(): void {
    if (!this.ready) return;
    this.render.warm(true);
    // un-warm on the first update
    this.unwarm = true;
  }
  private unwarm = false;

  dispose(): void {
    for (const off of this.offs) off();
    this.offs = [];
    this.marks.clearAll();
    if (!this.ready) return;
    this.sim.clearAll();
    this.phys.dispose();
    this.render.dispose();
    for (const l of this.leaks) l.fire?.stop();
    this.leaks.length = 0;
    for (const o of this.proxies) o.removeFromParent();
    this.proxies.length = 0;
    for (const b of this.burners) b.fire?.stop();
    this.burners.length = 0;
    this.smokers.length = 0;
    for (const o of this.burnProxies) o.removeFromParent();
    this.burnProxies.length = 0;
    this.targets.length = 0;
    this.net.clear();
    disposeKinds();
    this.ready = false;
  }

  private applyQuality(): void {
    const lvl = (this.ctx.quality?.level ?? 'medium') as 'low' | 'medium' | 'high';
    const caps = TRAFFIC.caps[lvl] ?? TRAFFIC.caps.medium;
    // Z07 mobile tier: phones run the crowd multiplier (× 0.5) on every traffic cap (cars, bodies, detailed cars)
    const k = this.ctx.quality?.isMobile ? (CONFIG.quality.mobileScale?.crowd ?? 0.5) : 1;
    const sc = (v: number, min: number) => Math.max(min, Math.round(v * k));
    // T1 hook (Z10): the auto quality governor's trafficCap share thins the far cars; physical wrecks keep their cap
    const g = this.ctx.quality?.share('trafficCap') ?? 1;
    this.sim.capCars = sc(caps.cars * g, 40);
    this.sim.radius = TRAFFIC.radius[lvl] ?? 800;
    this.phys.capKin = sc(caps.kinematic * g, 4);
    this.phys.capPhys = sc(caps.physical, 4);
    this.phys.kinR = TRAFFIC.kinematicR[lvl] ?? 90;
    this.phys.hotCap = TRAFFIC.shoot.hotCap[lvl] ?? 16;
    this.render.maxNear = Math.min(TRAFFIC.caps.high.near, sc(caps.near * g, 16));
    const c = this.caps;
    c.cars = this.sim.capCars; c.kinematic = this.phys.capKin; c.physical = this.phys.capPhys; c.near = this.render.maxNear; c.phone = k !== 1;
    this.render.setShadows(this.ctx.quality?.current?.shadows !== false);
    this.render.beamsOn = lvl === 'high';
    this.render.glowOn = lvl !== 'low'; // R04 neon underglow pools
  }

  setDensity(d: TrafficDensity): void {
    if (!DENSITIES.includes(d)) return;
    TRAFFIC.density = d;
    if (d === 'off') this.sim.clearAll();
    else this.sim.refill();
  }

  // ───────────────────────────── frame ─────────────────────────────
  private focus(out: THREE.Vector3): THREE.Vector3 {
    const v = this.ctx.vehicle;
    if (this.ctx.game.mode === 'car' && v?.active && v.object && !this.ctx.walker?.active) out.copy(v.state.position);
    else out.copy(this.ctx.engine.camera.position);
    return out;
  }

  fixedUpdate(dt: number): void {
    if (!this.ready || TRAFFIC.paused) return;
    const { ctx } = this;
    const sim = this.sim;
    // G07 flat worlds (T2's suspend protocol): the lanes would be invisible roads in the void → every car goes at
    // once, nothing spawns; Earth back → the lanes refill around you
    if (earthHidden(ctx)) {
      if (!this.flat) this.enterFlat();
      return;
    }
    if (this.flat) {
      this.flat = false;
      this.lastFocus.set(1e9, 0, 1e9);
      sim.refill();
    }
    const o = ctx.origin.offset;
    // city network once CityData exists; highways as they stream (1 Hz)
    if (!this.net.cityBuilt && ctx.world?.data?.roads) this.net.buildCity();
    this.hwT -= dt;
    if (this.hwT <= 0) {
      this.hwT = 1;
      const routes = (ctx.highways as unknown as { trafficRoutes?: () => Iterable<EdgeRoute> }).trafficRoutes?.();
      if (routes) this.net.syncHighways(routes);
    }
    // focus / camera / player (absolute)
    this.focus(_v);
    const fx = _v.x + o.x, fz = _v.z + o.z;
    const lfx = fx - this.lastFocus.x, lfz = fz - this.lastFocus.z;
    if (lfx * lfx + lfz * lfz > 400 * 400) sim.refill();
    this.lastFocus.set(fx, 0, fz);
    sim.fx = fx;
    sim.fz = fz;
    const cam = ctx.engine.camera;
    sim.camX = cam.position.x + o.x;
    sim.camZ = cam.position.z + o.z;
    cam.getWorldDirection(_w);
    const fl = Math.sqrt(_w.x * _w.x + _w.z * _w.z) || 1;
    sim.camFX = _w.x / fl;
    sim.camFZ = _w.z / fl;
    const veh = ctx.vehicle;
    sim.playerOn = !!(veh?.active && veh.object && ctx.game.mode === 'car');
    if (sim.playerOn) {
      sim.playerX = veh.state.position.x + o.x;
      sim.playerZ = veh.state.position.z + o.z;
      sim.playerY = veh.state.position.y;
      sim.playerVX = veh.state.velocity.x;
      sim.playerVZ = veh.state.velocity.z;
    }
    // density, rush hour, weather
    const d = TRAFFIC.density;
    sim.perKm = TRAFFIC.perKm[d] ?? 0;
    const h = ctx.env?.clockHours ?? 12;
    sim.rushMult = d === 'normal' && TRAFFIC.rushHour.windows.some(([a, b]) => h >= a && h < b) ? TRAFFIC.rushHour.mult : 1;
    const w = ctx.env?.weather;
    sim.grip = w ? Math.max(0.3, Math.min(1, w.grip)) : 1;
    const vis = w?.visibility ?? 1e9;
    sim.sight = w && w.fog > 0.05 ? Math.max(40, vis * TRAFFIC.fogSight) : 1e9;
    // drivers react slower in fog / rain / snow (pileups), quickly in clear weather
    sim.reactScale = w ? 0.55 + 0.45 * Math.min(1, Math.max(w.fog * 1.5, w.rain, w.snow, w.storm)) + (w.fog > 0.5 ? 0.25 : 0) : 0.55;
    if (sim.time < this.fogUntil) {
      sim.sight = Math.min(sim.sight, 70);
      sim.reactScale = Math.max(sim.reactScale, 1.6);
    }
    sim.update(dt);
    this.phys.fixedUpdate(dt);
    this.stepLeaks(dt);
    this.stepBooms();
    if (this.smokers.length || this.burners.length) this.stepShot(dt);
    if (this.pendingCrush.length) this.stepCrushes();
    // honks of this step → one event (F11 / audio may play the cascade)
    this.honkT -= dt;
    if (this.honkN > 0 && this.honkT <= 0) {
      this.honkT = 0.22;
      _v.set(this.honkX - o.x, this.honkY + 1, this.honkZ - o.z);
      this.ctx.events.emit('traffic.honk', { position: _v, count: this.honkN });
      this.honkN = 0;
    }
  }

  postStep(dt: number): void {
    if (!this.ready || TRAFFIC.paused || this.flat) return;
    this.phys.postStep(dt);
  }

  /** G07: entering a flat world. Leaks, pending booms, wrecks and cars go (bodies released), map marks cleared. */
  private enterFlat(): void {
    this.flat = true;
    for (let k = this.leaks.length - 1; k >= 0; k--) this.endLeak(this.leaks[k].car, false);
    for (let k = this.burners.length - 1; k >= 0; k--) this.endBurn(k);
    this.smokers.length = 0;
    this.pendingBoom.length = 0;
    this.pendingCrush.length = 0;
    this.blocks.length = 0;
    this.phys.clearBlasts();
    this.sim.clearAll();
    this.marks.clearAll();
    this.milestone = 0;
  }

  update(_dt: number, alpha: number): void {
    if (!this.ready) return;
    if (this.unwarm) {
      this.unwarm = false;
      this.render.warm(false);
    }
    const lvl = (this.ctx.quality?.level ?? 'medium') as 'low' | 'medium' | 'high';
    const nearR = TRAFFIC.nearRender[lvl] ?? 90;
    const fogFar = this.ctx.env?.weather ? Math.max(250, this.ctx.env.weather.visibility * 1.6) : 1e9;
    const farR = Math.min(TRAFFIC.farVisible, this.sim.radius + 100, fogFar);
    const w = this.ctx.env?.weather;
    const night = this.ctx.env?.nightFactor ?? 0;
    const lights = night > 0.25 || (w ? w.fog > 0.3 || w.rain > 0.45 : false);
    this.render.update(alpha, lights, nearR, farR, night);
    this.crashFxT = Math.max(0, this.crashFxT - this.ctx.engine.realDt);
    this.boomBudget = Math.min(6, this.boomBudget + this.ctx.engine.realDt * 2);
    // pileup milestones: a slow-mo beat and a counter when it happens around you
    const size = this.sim.pileupSize;
    if (size < 5) this.milestone = 0;
    const next = PILEUP_STEPS[this.milestone];
    if (next !== undefined && size >= next) {
      this.milestone++;
      if (this.sim.time - this.sim.pileupT < 3 && this.ctx.game.state === 'driving') {
        this.ctx.events.emit('toast', { text: `💥 PILEUP ×${size}`, ms: 1800 });
        if (this.milestone <= 2) this.ctx.game.slowMo(0.35, 1.4);
      }
    }
    this.markPileup(size);
    this.marks.update();
  }

  /** The current pileup on the map (≥ 5 cars): a red glow over its crashes with the live count, gone 40 s after the last. */
  private markPileup(size: number): void {
    const sim = this.sim;
    if (size < 5 || sim.time - sim.pileupT > 40) {
      if (this.pileMarkN >= 0) {
        this.pileMarkN = -1;
        this.marks.clear('traffic:pileup');
      }
      return;
    }
    if (size !== this.pileMarkN) {
      this.pileMarkN = size;
      this.pileLabel = `💥 PILEUP ×${size}`;
    }
    const r = Math.min(600, len2(sim.pileupX1 - sim.pileupX0, sim.pileupZ1 - sim.pileupZ0) * 0.5 + 40);
    this.marks.set('traffic:pileup', sim.time - sim.pileupT < 8 ? 'chain' : 'blast', (sim.pileupX0 + sim.pileupX1) * 0.5, (sim.pileupZ0 + sim.pileupZ1) * 0.5, r, this.pileLabel);
  }

  // ───────────────────────────── destruction ─────────────────────────────
  private onHeavyHit(i: number, force: number): void {
    const sim = this.sim;
    if (!(sim.flags[i] & F_ALIVE) || sim.crushed[i]) return; // a flattened wreck only crunches
    const id = KINDS[sim.kind[i]].id;
    if (id === 'carrier' && (force > 4e5 || sim.dmg[i] > 0.35)) this.spill(i);
    if (id === 'tanker') {
      if (sim.dmg[i] >= 0.6) this.startLeak(i);
      return;
    }
    if (sim.dmg[i] >= 1 && sim.dmg[i] < 5) this.scheduleBoom(i, 0.15 + Math.random() * 0.5);
  }

  /** Car i goes up after `delay` s (the earliest request wins; `keep` = it waits for the budget, never dropped). */
  private scheduleBoom(i: number, delay: number, keep = false): void {
    const at = this.sim.time + delay;
    const P = this.pendingBoom;
    for (let k = 0; k < P.length; k++) {
      const b = P[k];
      if (b.car !== i) continue;
      if (b.seed !== this.sim.seed[i]) {
        // (a stale entry: the slot holds another car now)
        b.seed = this.sim.seed[i];
        b.at = at;
        b.keep = keep;
        return;
      }
      if (at < b.at) b.at = at;
      if (keep) b.keep = true;
      return;
    }
    P.push({ car: i, at, seed: this.sim.seed[i], keep });
  }

  private stepBooms(): void {
    const sim = this.sim;
    for (let k = this.pendingBoom.length - 1; k >= 0; k--) {
      const b = this.pendingBoom[k];
      if (sim.time < b.at) continue;
      const i = b.car;
      if (!(sim.flags[i] & F_ALIVE) || sim.seed[i] !== b.seed || sim.dmg[i] >= 5 || sim.crushed[i]) {
        this.pendingBoom.splice(k, 1);
        continue;
      }
      if (this.boomBudget < 1) {
        // chain reactions stay watchable: a blast-torn car is dropped, a car you shot waits its turn
        if (b.keep) b.at = sim.time + 0.25;
        else this.pendingBoom.splice(k, 1);
        continue;
      }
      this.pendingBoom.splice(k, 1);
      if (b.keep) this.shotBooms++;
      this.boomBudget -= 1;
      sim.dmg[i] = 9; // exploded
      sim.flags[i] |= F_CHAR | F_HAZARD;
      const heavy = KINDS[sim.kind[i]].heavy;
      this.phys.queueBlast(sim.x[i], sim.y[i] + 1, sim.z[i], heavy ? 14 : 8);
    }
  }

  /** Car carrier hit hard: its cars tumble off the decks onto the road, every one a physics car. */
  private spill(i: number): void {
    const sim = this.sim, phys = this.phys;
    const empty = kindOf('carrierEmpty');
    if (sim.kind[i] !== kindOf('carrier').index || sim.crushed[i]) return; // (its load was flattened with it)
    sim.setKind(i, empty.index);
    const q = new THREE.Quaternion(phys.qx[i], phys.qy[i], phys.qz[i], phys.qw[i]);
    const vx = (sim.x[i] - sim.px[i]) * 60, vz = (sim.z[i] - sim.pz[i]) * 60;
    const cars = [kindOf('hatch'), kindOf('coupe'), kindOf('suv'), kindOf('muscle')];
    let n = 0;
    CARRIER_SLOTS.forEach((sl, k) => {
      const kind = cars[k % cars.length];
      const j = sim.alloc(kind.index);
      if (j < 0) return;
      _w.set(0, sl.y, sl.z).applyQuaternion(q);
      sim.x[j] = sim.px[j] = sim.x[i] + _w.x;
      sim.y[j] = sim.py[j] = sim.y[i] + _w.y;
      sim.z[j] = sim.pz[j] = sim.z[i] + _w.z;
      sim.yaw[j] = sim.pyaw[j] = sim.yaw[i];
      const c = new THREE.Color(CARRIER_COLORS[k % CARRIER_COLORS.length]);
      sim.col[j * 3] = c.r;
      sim.col[j * 3 + 1] = c.g;
      sim.col[j * 3 + 2] = c.b;
      phys.qx[j] = phys.pqx[j] = q.x;
      phys.qy[j] = phys.pqy[j] = q.y;
      phys.qz[j] = phys.pqz[j] = q.z;
      phys.qw[j] = phys.pqw[j] = q.w;
      sim.flags[j] |= F_PHYS | F_SCRIPTED;
      const side = (Math.random() - 0.5) * 9, yw = 2 * Math.atan2(q.y, q.w);
      if (phys.makePhysical(j, vx * 0.8 - Math.cos(yw) * side, 2 + Math.random() * 4, vz * 0.8 + Math.sin(yw) * side)) n++;
      else sim.remove(j);
    });
    if (n) this.ctx.events.emit('toast', { text: `🚗 Car carrier spilled ${n} cars!`, ms: 1600 });
  }

  /** T5-N08 (Gridlock Gate): tanker i cooks off: it leaks now and goes up after `dur` s (a chained tanker queue). */
  cookOff(i: number, dur: number): boolean {
    const sim = this.sim;
    if (!this.ready || !(sim.flags[i] & F_ALIVE) || sim.crushed[i] || sim.dmg[i] >= 5) return false;
    sim.dmg[i] = Math.max(sim.dmg[i], 0.6);
    this.startLeak(i);
    const l = this.leaks.find((q) => q.car === i);
    if (l) l.dur = Math.min(l.dur, l.t + Math.max(0.2, dur));
    return true;
  }

  /** T5-N08: car i folds flat under a falling canopy panel (see crush). */
  crushIndex(i: number): boolean {
    return this.ready && this.crushCar(i, Infinity, false);
  }

  /** Tanker roulette: past 60 % damage it leaks, a fire trail follows it, then it goes up. */
  private startLeak(i: number): void {
    if (this.leaks.some((l) => l.car === i) || this.sim.dmg[i] >= 5) return;
    const proxy = this.proxies.find((p) => !this.leaks.some((l) => l.proxy === p));
    if (!proxy) {
      this.scheduleBoom(i, 0.5);
      return;
    }
    this.sim.flags[i] |= F_HAZARD;
    let fire: FireHandle | null = null;
    try {
      fire = this.ctx.fx.attachFire(proxy, new THREE.Vector3(0, 0, 0), 1.5);
    } catch {
      fire = null;
    }
    this.leaks.push({ car: i, t: 0, dur: 4 + Math.random() * 4, proxy, fire, trailT: 0, key: `tanker:${i}` });
    this.ctx.events.emit('toast', { text: '🔥 Tanker leaking!', ms: 1400 });
  }

  private endLeak(i: number, boom: boolean): void {
    const k = this.leaks.findIndex((l) => l.car === i);
    if (k < 0) return;
    const l = this.leaks[k];
    this.leaks.splice(k, 1);
    this.marks.clear(l.key);
    l.fire?.stop();
    l.proxy.position.set(0, -800, 0);
    const sim = this.sim;
    if (boom && sim.flags[i] & F_ALIVE) {
      sim.dmg[i] = 9;
      sim.flags[i] |= F_CHAR | F_HAZARD;
      this.phys.queueBlast(sim.x[i], sim.y[i] + 1.5, sim.z[i], 32);
      // R04 under fire: a tanker going up near you gets its slow-motion beat
      this.beat(i, 320, 0.35, 1.3);
    }
  }

  /** A slow-mo beat for a big moment of car i within r m of the camera (one per 8 s, only while playing). */
  private beat(i: number, r: number, scale: number, secs: number): void {
    const sim = this.sim;
    if (sim.time - this.beatT < 8 || this.ctx.game.state !== 'driving') return;
    const dx = sim.x[i] - sim.camX, dz = sim.z[i] - sim.camZ;
    if (dx * dx + dz * dz > r * r) return;
    // (only when it is in front of the camera)
    const d = Math.sqrt(dx * dx + dz * dz) || 1;
    if ((dx * sim.camFX + dz * sim.camFZ) / d < 0.35) return;
    this.beatT = sim.time;
    this.ctx.game.slowMo(scale, secs);
  }

  private stepLeaks(dt: number): void {
    if (!this.leaks.length) return;
    const sim = this.sim, o = this.ctx.origin.offset;
    for (let k = this.leaks.length - 1; k >= 0; k--) {
      const l = this.leaks[k];
      const i = l.car;
      if (!(sim.flags[i] & F_ALIVE)) {
        this.endLeak(i, false);
        continue;
      }
      l.t += dt;
      // the fire sits at the tank's rear valve
      const yw = sim.flags[i] & F_PHYS ? 2 * Math.atan2(this.phys.qy[i], this.phys.qw[i]) : sim.yaw[i];
      const back = KINDS[sim.kind[i]].len * 0.42;
      l.proxy.position.set(sim.x[i] - o.x - Math.sin(yw) * back, sim.y[i] + 1.2, sim.z[i] - o.z - Math.cos(yw) * back);
      l.trailT -= dt;
      const spx = sim.x[i] - sim.px[i], spz = sim.z[i] - sim.pz[i];
      const sp = Math.sqrt(spx * spx + spz * spz) * 60;
      if (l.trailT <= 0) {
        l.trailT = sp > 2 ? 0.25 : 0.9;
        _v.set(l.proxy.position.x, sim.y[i] + 0.1, l.proxy.position.z);
        this.ctx.fx.fuelFire?.({ position: _v, size: 2.2 + Math.random(), duration: 10 + Math.random() * 6, onWater: false });
      }
      // the map counts it down, following the truck (the blast ring takes over when it goes)
      this.marks.set(l.key, 'fire', sim.x[i], sim.z[i], 32, LEAK_LABEL[Math.min(12, Math.max(0, Math.ceil(l.dur - l.t)))]);
      if (l.t >= l.dur) this.endLeak(i, true);
    }
  }

  // ───────────────────────────── events ─────────────────────────────
  /** FR-0027: where the last reseed happened (absolute). */
  private seededX = 0;
  private seededZ = 0;

  private onExplosion(pos: THREE.Vector3, radius: number, force: number): void {
    if (!this.ready) return;
    const o = this.ctx.origin.offset;
    const ax = pos.x + o.x, az = pos.z + o.z;
    const r = Math.max(4, radius || 6);
    this.sim.panicAt(ax, az, Math.max(TRAFFIC.panic.radius, r * 12));
    this.phys.blast(ax, pos.y, az, r * TRAFFIC.blastWake, Math.max(0.4, Math.min(2.5, force || 1)));
    // cars torn past 100 % go up a moment later (chain reactions, budgeted); tankers start leaking
    const R = r * TRAFFIC.blastWake;
    const sim = this.sim;
    for (let i = 0; i < sim.cap; i++) {
      if (!(sim.flags[i] & F_ALIVE) || sim.dmg[i] >= 5) continue;
      const dx = sim.x[i] - ax, dz = sim.z[i] - az;
      if (dx * dx + dz * dz > R * R) continue;
      const id = KINDS[sim.kind[i]].id;
      if (id === 'tanker' && sim.dmg[i] >= 0.6) this.startLeak(i);
      else if (id === 'carrier') this.spill(i);
      else if (sim.dmg[i] >= 1) this.scheduleBoom(i, 0.3 + Math.random() * 1.2);
    }
  }

  /** A traffic vehicle blew up (huge hit / tanker): fireball + the shared explosion event. */
  private trafficBlast(x: number, y: number, z: number, r: number): void {
    const o = this.ctx.origin.offset;
    _v.set(x - o.x, y, z - o.z);
    const fx = this.ctx.fx;
    if (fx.explosionEx) fx.explosionEx({ position: _v, radius: r, kind: 'car', nearSurface: 'ground' });
    else fx.explosion(_v, Math.min(3, r / 6));
    this.ctx.events.emit('explosion', { position: _v.clone(), radius: r, force: r > 15 ? 2 : 1 });
  }

  private crashFx(x: number, y: number, z: number, s: number): void {
    const o = this.ctx.origin.offset;
    const dx = x - this.sim.camX, dz = z - this.sim.camZ;
    if (dx * dx + dz * dz > 700 * 700 || this.crashFxT > 0.15) return;
    this.crashFxT += 0.05;
    _v.set(x - o.x, y + 0.8, z - o.z);
    this.ctx.fx.smoke(_v, 0.35 + s * 0.6);
    if (s > 0.5) this.ctx.fx.dust(_v, 0.5);
    this.ctx.events.emit('traffic.crash', { position: _v, size: this.sim.pileupSize });
  }

  // ───────────────────────────── API ─────────────────────────────
  wake(colliderHandle: number): boolean {
    if (!this.ready) return false;
    const i = this.phys.carOf(colliderHandle);
    if (i < 0) return false;
    this.phys.wake(i);
    return true;
  }

  // T2 hook (T2-N18): the war table's unit list / take-over (see TrafficApi)
  forEachCar(ax: number, az: number, r: number, fn: (car: number, seed: number, x: number, y: number, z: number, yaw: number, speed: number, kind: KindId) => void): void {
    if (!this.ready || this.flat) return;
    const sim = this.sim, r2 = r * r;
    for (let i = 0; i < sim.cap; i++) {
      const f = sim.flags[i];
      if (!(f & F_ALIVE) || f & F_WRECK || sim.crushed[i] || sim.dmg[i] >= 1) continue;
      const dx = sim.x[i] - ax, dz = sim.z[i] - az;
      if (dx * dx + dz * dz <= r2) fn(i, sim.seed[i], sim.x[i], sim.y[i], sim.z[i], sim.yaw[i], sim.v[i], KINDS[sim.kind[i]].id);
    }
  }

  take(car: number, seed: number): boolean {
    const sim = this.sim;
    if (!this.ready || car < 0 || car >= sim.cap || !(sim.flags[car] & F_ALIVE) || sim.seed[car] !== seed) return false;
    sim.remove(car);
    return true;
  }

  queryNear(pos: THREE.Vector3, r: number, out: THREE.Vector3[]): number {
    if (!this.ready) return 0;
    const o = this.ctx.origin.offset;
    const ids: number[] = [];
    this.sim.queryNear(pos.x + o.x, pos.z + o.z, r, ids);
    out.length = 0;
    for (const i of ids) out.push(new THREE.Vector3(this.sim.x[i] - o.x, this.sim.y[i], this.sim.z[i] - o.z));
    return out.length;
  }

  panic(pos: THREE.Vector3, radius: number): number {
    if (!this.ready) return 0;
    const o = this.ctx.origin.offset;
    return this.sim.panicAt(pos.x + o.x, pos.z + o.z, radius);
  }

  bridgeChanged(route: EdgeRoute): void {
    if (this.ready) this.net.bridgeChanged(route);
  }

  dropCars(pos: THREE.Vector3, radius: number, kick: number): number {
    if (!this.ready) return 0;
    const o = this.ctx.origin.offset;
    const ax = pos.x + o.x, az = pos.z + o.z;
    const sim = this.sim;
    let n = 0;
    for (let i = 0; i < sim.cap; i++) {
      const f = sim.flags[i];
      if (!(f & F_ALIVE) || f & F_PHYS || sim.d2[i] <= 420 * 420) continue;
      const dx = sim.x[i] - ax, dz = sim.z[i] - az;
      if (dx * dx + dz * dz > radius * radius || Math.abs(sim.y[i] - pos.y) > 10) continue;
      sim.remove(i);
      n++;
    }
    return n + this.phys.blast(ax, pos.y, az, radius, kick);
  }

  blast(pos: THREE.Vector3, radius: number, strength: number): number {
    if (!this.ready) return 0;
    const o = this.ctx.origin.offset;
    this.sim.panicAt(pos.x + o.x, pos.z + o.z, Math.max(TRAFFIC.panic.radius, radius * 4));
    return this.phys.blast(pos.x + o.x, pos.y, pos.z + o.z, radius, strength);
  }

  crush(colliderHandle: number, maxMassKg = Infinity): boolean {
    if (!this.ready || this.flat) return false;
    const i = this.phys.carOf(colliderHandle);
    if (i < 0) return false;
    return this.crushCar(i, maxMassKg, false);
  }

  /**
   * R04 crush: car i folds flat (see TrafficApi.crush). Dead for good: its leak ends quietly, a queued secondary boom is
   * dropped and its damage sits past every blow-up check (dmg ≥ 5: no boom, no leak, no spill, blasts only fling it).
   * `slam` (the command) stamps it into the road. Cars out of physics reach become flat virtual wrecks.
   */
  private crushCar(i: number, maxMassKg: number, slam: boolean): boolean {
    const sim = this.sim;
    if (!(sim.flags[i] & F_ALIVE)) return false;
    if (sim.crushed[i]) return true;
    const k = KINDS[sim.kind[i]];
    if (k.mass > maxMassKg) return false;
    this.endLeak(i, false);
    for (let q = this.pendingBoom.length - 1; q >= 0; q--) if (this.pendingBoom[q].car === i) this.pendingBoom.splice(q, 1);
    sim.crushed[i] = 1;
    sim.dmg[i] = Math.max(sim.dmg[i], 5);
    sim.honkT[i] = 0;
    // (beyond 420 m there is no ground collider to land on: a body-less car stays a flat virtual / frozen wreck)
    const near = sim.d2[i] < 420 * 420 || this.phys.hasBody(i);
    if (near && this.phys.crush(i)) {
      if (slam) this.phys.slam(i);
    } else if (!(sim.flags[i] & (F_PHYS | F_WRECK))) sim.toWreck(i, 0.5);
    // the fold: windows burst out, dust, the crunch (sparks), often a horn stuck on or an alarm (F11's crash voice)
    const o = this.ctx.origin.offset;
    const dx = sim.x[i] - sim.camX, dz = sim.z[i] - sim.camZ;
    if (dx * dx + dz * dz < 600 * 600) {
      const p = _crushP.set(sim.x[i] - o.x, sim.y[i] + Math.min(1, k.hgt * 0.4), sim.z[i] - o.z);
      const ev = this.ctx.events;
      try {
        ev.emit('glassBreak', { position: p, shattered: true });
        this.ctx.fx.dust(p, k.heavy ? 1.3 : 0.85);
      } catch {
        /* fx not ready */
      }
      ev.emit('parkedCarHit', { position: p, speed: k.heavy ? 30 : 24 });
      ev.emit('traffic.crash', { position: p, size: 4 });
      if (sim.d2[i] < 40 * 40) ev.emit('vibrate', { pattern: [30, 15, 50] });
    }
    // the drivers around it flinch (brake, swerve, a few turn back)
    sim.panicAt(sim.x[i], sim.z[i], k.heavy ? 70 : 45);
    return true;
  }

  // ───────────────────────────── under fire (X03 guns) ─────────────────────────────
  shoot(colliderHandle: number, dp: number, at?: THREE.Vector3, dir?: THREE.Vector3): boolean {
    if (!this.ready || this.flat) return false;
    const i = this.phys.carOf(colliderHandle);
    if (i < 0) return false;
    this.shootCar(i, Number.isFinite(dp) ? dp : 8, at ?? null, dir ?? null);
    return true;
  }

  /** One round into car i (see TrafficApi.shoot). `at` / `dir` are read now and never kept. */
  private shootCar(i: number, dp: number, at: THREE.Vector3 | null, dir: THREE.Vector3 | null): void {
    const sim = this.sim, S = TRAFFIC.shoot;
    if (!(sim.flags[i] & F_ALIVE)) return;
    this.shotHits++;
    // the shooter keeps it solid while they work on it (a far car keeps its body between the rounds)
    this.phys.markAimed(i);
    if (sim.crushed[i] || sim.dmg[i] >= 5) return; // a dead wreck: just sparks (GunCore's)
    const k = KINDS[sim.kind[i]];
    const before = sim.dmg[i];
    const armor = k.id === 'tanker' ? S.tankerArmor : k.heavy ? S.heavyArmor : 1;
    const d = before + Math.max(0, dp) / (Math.max(1, S.dpPerDmg) * Math.max(0.1, armor));
    sim.dmg[i] = d;
    const o = this.ctx.origin.offset;
    const cdx = sim.x[i] - sim.camX, cdz = sim.z[i] - sim.camZ;
    const seen = cdx * cdx + cdz * cdz < 450 * 450;
    // 1. the windows burst
    if (before < S.glassAt && d >= S.glassAt && seen) {
      const p = _shotP.set(sim.x[i] - o.x, sim.y[i] + k.hgt * 0.7, sim.z[i] - o.z);
      try {
        this.ctx.fx.glassShards(p, k.heavy ? 6 : 9);
      } catch {
        /* fx not ready */
      }
      this.ctx.events.emit('glassBreak', { position: p, shattered: true });
    }
    // tankers: the leak (fire trail, the map countdown, then the big one); smoke while it holds
    if (k.id === 'tanker') {
      if (d >= S.leakAt) this.startLeak(i);
      else if (before < S.smokeAt && d >= S.smokeAt) this.addSmoker(i);
      return;
    }
    // 2. the engine smokes: the car slows down
    if (before < S.smokeAt && d >= S.smokeAt) {
      sim.v0f[i] *= S.smokeSlow;
      this.addSmoker(i);
    }
    // a blown tyre: a low hit on a fast light car (with ground under it) → it spins out
    const f = sim.flags[i];
    if (at && !k.heavy && !(f & (F_PHYS | F_WRECK)) && sim.v[i] > S.spinMinSpeed && at.y - sim.y[i] < S.tyreY && sim.d2[i] < 400 * 400 && Math.random() < S.spinChance) {
      const yw = sim.yaw[i];
      const side = (at.x + o.x - sim.x[i]) * -Math.cos(yw) + (at.z + o.z - sim.z[i]) * Math.sin(yw) >= 0 ? 1 : -1;
      if (this.phys.spinOut(i, side)) {
        this.spins++;
        if (seen) {
          const p = _spinP.set(at.x, sim.y[i] + 0.3, at.z);
          this.ctx.events.emit('parkedCarHit', { position: p, speed: 9 });
          try {
            this.ctx.fx.dust(p, 0.45);
            this.ctx.fx.sparks(p, _up, 0.5);
          } catch {
            /* fx not ready */
          }
        }
        this.beat(i, 140, 0.5, 0.8);
        // the drivers around it see it coming
        sim.panicAt(sim.x[i], sim.z[i], 40);
      }
    }
    // 3. engine fire: it stops on the shoulder, hazards on, the horn stuck; cooks off a few seconds later
    if (before < S.fireAt && d >= S.fireAt) {
      // T8 hook (C08): the driver bails out (reactions)
      this.ctx.events.emit('traffic.carFire', { car: i, seed: sim.seed[i], position: _shotP.set(sim.x[i] - o.x, sim.y[i], sim.z[i] - o.z), yaw: sim.yaw[i], halfW: k.wid * 0.5, heavy: k.heavy });
      this.addSmoker(i);
      this.startBurn(i);
      this.stall(i);
      sim.honkT[i] = 2 + Math.random() * 3;
      this.honkN++;
      this.honkX = sim.x[i];
      this.honkY = sim.y[i];
      this.honkZ = sim.z[i];
      const [c0, c1] = S.cookOff;
      this.scheduleBoom(i, c0 + Math.random() * Math.max(0, c1 - c0), true);
    }
    // 4. past 100 %: it goes up
    if (d >= 1) this.scheduleBoom(i, 0.25 + Math.random() * 0.6, true);
    void dir;
  }

  /** Car i smokes from the hood until it blows up / is towed (the oldest smoker drops out past maxSmokers). */
  private addSmoker(i: number): void {
    const sim = this.sim, L = this.smokers;
    for (let k = 0; k < L.length; k++) if (L[k].car === i && L[k].seed === sim.seed[i]) return;
    if (L.length >= Math.max(1, TRAFFIC.shoot.maxSmokers)) L.shift();
    L.push({ car: i, seed: sim.seed[i], t: Math.random() * 0.2 });
  }

  // T8 hook (C08): bail-outs
  ignite(pos: THREE.Vector3, r: number): number {
    if (!this.ready || this.flat) return -1;
    const sim = this.sim, o = this.ctx.origin.offset, S = TRAFFIC.shoot;
    let best = -1, bd = r * r;
    for (let i = 0; i < sim.x.length; i++) {
      if (!(sim.flags[i] & F_ALIVE) || sim.crushed[i] || sim.dmg[i] >= S.fireAt || KINDS[sim.kind[i]].id === 'tanker') continue;
      const d = (sim.x[i] - o.x - pos.x) ** 2 + (sim.z[i] - o.z - pos.z) ** 2;
      if (d < bd) (bd = d), (best = i);
    }
    if (best >= 0) this.shootCar(best, (S.fireAt + 0.02 - sim.dmg[best]) * Math.max(1, S.dpPerDmg) * (KINDS[sim.kind[best]].heavy ? S.heavyArmor : 1), null, null);
    return best;
  }

  carPose(car: number, seed: number, out: THREE.Vector3): number {
    const sim = this.sim, o = this.ctx.origin.offset;
    if (!this.ready || car < 0 || car >= sim.x.length || sim.seed[car] !== seed || !(sim.flags[car] & F_ALIVE)) return NaN;
    out.set(sim.x[car] - o.x, sim.y[car], sim.z[car] - o.z);
    return sim.yaw[car];
  }

  /** A real fx fire on car i's engine (≤ maxBurning at once; the others burn as thick smoke). */
  private startBurn(i: number): void {
    const sim = this.sim, B = this.burners;
    const max = Math.min(this.burnProxies.length, Math.max(0, TRAFFIC.shoot.maxBurning));
    if (B.length >= max) return;
    for (let k = 0; k < B.length; k++) if (B[k].car === i) return;
    const dx = sim.x[i] - sim.camX, dz = sim.z[i] - sim.camZ;
    if (dx * dx + dz * dz > 600 * 600) return; // too far to see flames: smoke says it
    let proxy: THREE.Object3D | null = null;
    for (const p of this.burnProxies) {
      let used = false;
      for (let k = 0; k < B.length; k++) if (B[k].proxy === p) used = true;
      if (!used) {
        proxy = p;
        break;
      }
    }
    if (!proxy) return;
    this.hoodPos(i, proxy.position);
    let fire: FireHandle | null = null;
    try {
      fire = this.ctx.fx.attachFire(proxy, _zero, KINDS[sim.kind[i]].heavy ? 1.1 : 0.75);
    } catch {
      fire = null;
    }
    B.push({ car: i, seed: sim.seed[i], proxy, fire });
  }

  private endBurn(k: number): void {
    const b = this.burners[k];
    this.burners.splice(k, 1);
    b.fire?.stop();
    b.proxy.position.set(0, -800, 0);
  }

  /** The burning car's driver stops on the shoulder: hazards on, no reversing, for good (it cooks off first). */
  private stall(i: number): void {
    const sim = this.sim;
    if (sim.flags[i] & (F_PHYS | F_WRECK)) return;
    sim.flags[i] |= F_PANIC | F_HAZARD;
    sim.flags[i] &= ~F_REVERSE;
    sim.panicT[i] = 40;
    const lane = this.net.lanes[sim.lane[i]];
    const n = lane ? this.net.lanesIn(lane.road, lane.dir) : 1;
    sim.swerveTo[i] = (lane && n > 1 && lane.idx === 0 ? -0.6 : 1) * TRAFFIC.panic.swerve;
  }

  /** LOCAL engine position of car i (front of the body, under the bonnet) into `out`. */
  private hoodPos(i: number, out: THREE.Vector3): THREE.Vector3 {
    const sim = this.sim, o = this.ctx.origin.offset;
    const k = KINDS[sim.kind[i]];
    const front = sim.halfL[i] * 0.55, up = k.hgt * 0.62;
    if (sim.flags[i] & F_PHYS) {
      // a physical car may lie on its side: the full orientation
      const ph = this.phys;
      out.set(0, up, front).applyQuaternion(_hoodQ.set(ph.qx[i], ph.qy[i], ph.qz[i], ph.qw[i]));
      out.x += sim.x[i] - o.x;
      out.y += sim.y[i];
      out.z += sim.z[i] - o.z;
      return out;
    }
    const yw = sim.yaw[i];
    return out.set(sim.x[i] - o.x + Math.sin(yw) * front, sim.y[i] + up, sim.z[i] - o.z + Math.cos(yw) * front);
  }

  /** Smoke puffs from the shot cars' engines, the burning ones' fires following them (fixed step). */
  private stepShot(dt: number): void {
    const sim = this.sim, S = TRAFFIC.shoot;
    const fx = this.ctx.fx;
    const r2 = S.smokeR * S.smokeR;
    for (let k = this.smokers.length - 1; k >= 0; k--) {
      const s = this.smokers[k];
      const i = s.car;
      if (!(sim.flags[i] & F_ALIVE) || sim.seed[i] !== s.seed || sim.dmg[i] >= 5 || sim.crushed[i]) {
        this.smokers.splice(k, 1);
        continue;
      }
      s.t -= dt;
      if (s.t > 0) continue;
      const burning = sim.dmg[i] >= S.fireAt;
      s.t = (burning ? 0.2 : 0.34) * (0.8 + Math.random() * 0.4);
      const dx = sim.x[i] - sim.camX, dz = sim.z[i] - sim.camZ;
      if (dx * dx + dz * dz > r2) continue;
      this.hoodPos(i, _v);
      try {
        fx.smoke(_v, burning ? 0.5 : Math.min(0.45, 0.15 + (sim.dmg[i] - S.smokeAt) * 0.8));
      } catch {
        /* fx not ready */
      }
    }
    for (let k = this.burners.length - 1; k >= 0; k--) {
      const b = this.burners[k];
      const i = b.car;
      if (!(sim.flags[i] & F_ALIVE) || sim.seed[i] !== b.seed || sim.dmg[i] >= 5 || sim.crushed[i]) {
        this.endBurn(k);
        continue;
      }
      this.hoodPos(i, b.proxy.position);
    }
  }

  /** The weapons target source: every traffic car within the radius (one cached object per car, live position). */
  private targetSource(): TargetSource {
    return {
      id: 'traffic',
      collect: (center, radius, out) => {
        if (!this.ready || this.flat) return;
        const sim = this.sim, o = this.ctx.origin.offset;
        const cx = center.x + o.x, cz = center.z + o.z, r2 = radius * radius;
        for (let i = 0; i < sim.cap; i++) {
          if (!(sim.flags[i] & F_ALIVE)) continue;
          const dx = sim.x[i] - cx, dz = sim.z[i] - cz;
          if (dx * dx + dz * dz > r2) continue;
          out.push(this.targetOf(i));
        }
      },
    };
  }

  /** Car i as a weapons target (written now; `refresh` keeps it live and its body solid while someone aims at it). */
  private targetOf(i: number): TrafficTarget {
    const sim = this.sim;
    let t = this.targets[i];
    if (!t || t.seed !== sim.seed[i]) {
      const k = KINDS[sim.kind[i]];
      const seed = sim.seed[i];
      const nt: TrafficTarget = {
        key: `traffic:${i}:${Math.round(seed * 1e6)}`, kind: k.heavy ? 'truck' : 'car', label: k.name, pos: new THREE.Vector3(), vel: new THREE.Vector3(),
        radius: Math.max(1.8, k.len * 0.5), heat: 0.4, stealth: 0, car: i, seed,
        alive: () => this.ready && !this.flat && (sim.flags[i] & F_ALIVE) !== 0 && sim.seed[i] === seed,
      };
      nt.refresh = () => {
        if (!nt.alive()) return;
        this.writeTarget(nt);
        this.phys.markAimed(i);
      };
      this.targets[i] = t = nt;
    }
    this.writeTarget(t);
    return t;
  }

  private writeTarget(t: TrafficTarget): void {
    const sim = this.sim, o = this.ctx.origin.offset, i = t.car;
    const k = KINDS[sim.kind[i]];
    t.pos.set(sim.x[i] - o.x, sim.y[i] + k.hgt * 0.5, sim.z[i] - o.z);
    t.vel.set((sim.x[i] - sim.px[i]) * 60, (sim.y[i] - sim.py[i]) * 60, (sim.z[i] - sim.pz[i]) * 60);
    const d = sim.dmg[i];
    t.heat = d >= 5 ? 0.25 : d >= TRAFFIC.shoot.fireAt ? 1 : k.id === 'tanker' ? 0.55 : k.heavy ? 0.5 : 0.4;
  }

  /**
   * `cars aim <kind>`: point every mount of your current weapon at the nearest live traffic vehicle of that kind
   * (in front of you preferred; ids from commands.ts), its body kept solid while aimed at. Returns a line for the agent.
   */
  aimTraffic(kinds: readonly KindId[] | null, word: string): string {
    if (!this.ready) return 'error: traffic not ready';
    const w = this.ctx.weapons;
    if (!w) return 'error: no weapons here';
    if (earthHidden(this.ctx)) return `error: no traffic here${flatHint(this.ctx)}`;
    const sim = this.sim, o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera;
    if (w.host) w.host.object.getWorldPosition(_v);
    else _v.copy(cam.position);
    cam.getWorldDirection(_w);
    const ax = _v.x + o.x, ay = _v.y, az = _v.z + o.z;
    let best = -1, bs = Infinity, bd = 0;
    for (let i = 0; i < sim.cap; i++) {
      if (!(sim.flags[i] & F_ALIVE) || sim.dmg[i] >= 5 || sim.crushed[i]) continue;
      if (kinds && !kinds.includes(KINDS[sim.kind[i]].id)) continue;
      const dx = sim.x[i] - ax, dy = sim.y[i] - ay, dz = sim.z[i] - az;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d < 6 || d > 1200) continue;
      const s = (dx * _w.x + dy * _w.y + dz * _w.z) / d > 0.3 ? d : d * 3;
      if (s < bs) {
        bs = s;
        best = i;
        bd = d;
      }
    }
    if (best < 0) return `error: no ${word} in traffic within 1.2 km (try "convoy tankers", "cars rush" or "teleport highway")`;
    const t = this.targetOf(best);
    w.aimAt(t);
    this.phys.markAimed(best);
    return `aim: ${t.label} at ${Math.round(bd)} m — fire with "trigger 3" (it smokes, burns, then goes up${KINDS[sim.kind[best]].id === 'tanker' ? '; a tanker leaks first' : ''})`;
  }

  /**
   * `cars crush [n] [r]`: the n nearest unflattened cars within r m of you (or the camera), stamped flat one after
   * another, nearest first, ~0.14 s apart (an invisible giant walking down the street). Returns how many are queued.
   */
  crushNear(n: number, r: number): number {
    if (!this.ready || this.flat) return 0;
    const sim = this.sim;
    const o = this.ctx.origin.offset;
    this.focus(_v);
    const ax = _v.x + o.x, az = _v.z + o.z;
    const cand: number[] = [];
    const d2: number[] = [];
    for (let i = 0; i < sim.cap; i++) {
      if (!(sim.flags[i] & F_ALIVE) || sim.crushed[i] || this.pendingCrush.some((c) => c.car === i)) continue;
      const dx = sim.x[i] - ax, dz = sim.z[i] - az;
      const dd = dx * dx + dz * dz;
      if (dd > r * r) continue;
      cand.push(i);
      d2[i] = dd;
    }
    cand.sort((a, b) => d2[a] - d2[b]);
    const take = Math.min(n, cand.length);
    let at = sim.time + 0.05;
    for (let q = 0; q < take; q++) {
      this.pendingCrush.push({ car: cand[q], seed: sim.seed[cand[q]], at });
      at += 0.1 + Math.random() * 0.08;
    }
    return take;
  }

  private stepCrushes(): void {
    const sim = this.sim;
    for (let k = this.pendingCrush.length - 1; k >= 0; k--) {
      const c = this.pendingCrush[k];
      if (sim.time < c.at) continue;
      this.pendingCrush.splice(k, 1);
      // (the slot may hold another car by now: the seed says whether it is still the one we picked)
      if (sim.flags[c.car] & F_ALIVE && sim.seed[c.car] === c.seed) this.crushCar(c.car, Infinity, true);
    }
  }

  /** Caps in use (Z07: × mobileScale.crowd on phones) for fstate / gca.json(). */
  readonly caps = { cars: 0, kinematic: 0, physical: 0, near: 0, phone: false };

  get stats(): TrafficStats {
    const s = this._stats;
    if (!this.ready) return s;
    let frozen = 0, crushed = 0;
    for (let i = 0; i < this.sim.cap; i++) {
      if (!(this.sim.flags[i] & F_ALIVE)) continue;
      if (this.sim.flags[i] & F_PHYS && !this.phys.hasBody(i)) frozen++;
      if (this.sim.crushed[i]) crushed++;
    }
    s.crushed = crushed;
    const sh = s.shot;
    sh.hits = this.shotHits;
    sh.smoking = this.smokers.length;
    sh.burning = this.burners.length;
    sh.spins = this.spins;
    sh.booms = this.shotBooms;
    sh.hot = this.phys.nHot;
    s.cars = this.sim.count;
    s.kinematic = this.phys.nKin;
    s.physical = this.phys.nPhys;
    s.wrecks = this.sim.wrecks + frozen;
    s.pileup.size = this.sim.pileupSize;
    s.density = TRAFFIC.density;
    s.simMs = Math.round(this.sim.simMs * 1000) / 1000;
    s.draws = this.render.draws;
    s.tris = this.render.tris;
    s.near = this.render.nNear;
    s.neon = this.render.nNeon;
    let roads = 0;
    for (const r of this.net.roads) if (r?.alive) roads++;
    s.roads = roads;
    return s;
  }

  // ───────────────────────────── scripted scenes ─────────────────────────────
  /** The lane the player drives in (or the nearest highway lane when `highway`), with progress p. */
  private findLane(where: string): { lane: Lane; p: number } | null {
    const o = this.ctx.origin.offset;
    this.focus(_v);
    let ax = _v.x + o.x, az = _v.z + o.z;
    const m = /^at\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/.exec(where);
    if (m) {
      ax = Number(m[1]);
      az = Number(m[2]);
    }
    const wantHighway = /highway/.test(where);
    // heading of the player (car) or the camera
    const veh = this.ctx.vehicle;
    let hx = 0, hz = 1;
    if (veh?.active && veh.object) {
      hx = veh.state.forward.x;
      hz = veh.state.forward.z;
    } else {
      this.ctx.engine.camera.getWorldDirection(_w);
      hx = _w.x;
      hz = _w.z;
    }
    let best: { lane: Lane; p: number; score: number } | null = null;
    const fast = (r: Road) => r.kind === ROAD_HIGHWAY || r.vmax > 25; // the city's 110 km/h loop counts too
    const consider = (r: Road, s: number, l: number, d: number) => {
      if (wantHighway && !fast(r)) return;
      const k = Math.min(r.n, Math.max(0, Math.round(s / r.ds)));
      const along = r.tx[k] * hx + r.tz[k] * hz;
      const dir = along >= 0 ? 1 : -1;
      const n = this.net.lanesIn(r, dir);
      if (!n) return;
      // lane nearest to the lateral position (right of the travel direction)
      const latT = dir * l;
      let idx = Math.round((latT - r.lat0) / r.laneW);
      idx = Math.max(0, Math.min(n - 1, idx));
      const lane = this.net.lane(r, dir, idx)!;
      const score = d + (r.kind === ROAD_HIGHWAY ? 0 : 20);
      if (!best || score < best.score) best = { lane, p: dir > 0 ? s : r.L - s, score };
    };
    this.net.project(ax, az, wantHighway ? 400 : 60, consider);
    if (!best && wantHighway) {
      // nearest highway sample within 3 km
      let bd = Infinity;
      for (const r of this.net.roads) {
        if (!r?.alive || !fast(r)) continue;
        for (let i = 0; i <= r.n; i += 4) {
          const ddx = r.x[i] - ax, ddz = r.z[i] - az;
          const dd = Math.sqrt(ddx * ddx + ddz * ddz);
          if (dd < bd && dd < 3000) {
            bd = dd;
            const lane = this.net.lane(r, 1, r.nF - 1)!;
            best = { lane, p: i * r.ds, score: dd };
          }
        }
      }
    }
    const b = best as { lane: Lane; p: number; score: number } | null;
    return b ? { lane: b.lane, p: b.p } : null;
  }

  /** Walk `dist` metres along the lane (through planned junctions); returns the lane + p there. */
  private ahead(lane: Lane, p: number, dist: number): { lane: Lane; p: number } {
    let l = lane, q = p + dist;
    for (let hop = 0; hop < 6 && q > l.road.L - 15; hop++) {
      const J = l.dir > 0 ? l.road.jB : l.road.jA;
      let next: Lane | null = null;
      for (const e of J.ends) {
        if (e.road === l.road) continue;
        const dir = e.atB ? -1 : 1;
        const n = this.net.lanesIn(e.road, dir);
        if (!n) continue;
        next = this.net.lane(e.road, dir, Math.min(l.idx, n - 1));
        if (e.road.kind === l.road.kind) break;
      }
      if (!next) {
        q = l.road.L - 20;
        break;
      }
      q -= l.road.L;
      l = next;
    }
    return { lane: l, p: Math.max(10, Math.min(l.road.L - 10, q)) };
  }

  spawnJam(where: string, length: number): string {
    if (!this.ready) return 'error: traffic not ready';
    if (earthHidden(this.ctx)) return `error: no roads here${flatHint(this.ctx)}`;
    const at = this.findLane(where || 'here');
    if (!at) return 'error: no road here (try "jam highway" or drive onto a road)';
    if (TRAFFIC.density === 'off') TRAFFIC.density = 'normal';
    const head = this.ahead(at.lane, at.p, 80 + Math.min(length, 3000));
    const road = head.lane.road, dir = head.lane.dir;
    const n = this.net.lanesIn(road, dir);
    let placed = 0;
    for (let k = 0; k < n; k++) {
      const lane = this.net.lane(road, dir, k)!;
      let p = head.p;
      let first = true;
      while (p > 12 && head.p - p < length) {
        const kind = first && k === n - 1 ? kindOf(road.kind === ROAD_HIGHWAY ? 'semi' : 'box') : KINDS[Math.floor(Math.random() * 5)];
        const i = this.sim.spawnAt(lane, p, kind.index, first ? 0 : Math.random() * 1.5, 1.2);
        if (i >= 0) {
          placed++;
          this.sim.crawlT[i] = 90 + Math.random() * 60;
          this.sim.flags[i] |= F_SCRIPTED;
          if (first && k === n - 1) {
            this.sim.flags[i] |= F_HAZARD;
            this.sim.crawlT[i] = 150;
          }
        }
        first = false;
        p -= kind.len + 2.2 + Math.random() * 1.5;
      }
    }
    return `jam: ${placed} cars over ${Math.round(Math.min(length, head.p))} m, ${n} lanes`;
  }

  spawnConvoy(where: string, kind: KindId, count: number): string {
    if (!this.ready) return 'error: traffic not ready';
    if (earthHidden(this.ctx)) return `error: no roads here${flatHint(this.ctx)}`;
    const at = this.findLane(where || 'highway');
    if (!at) return 'error: no highway near (teleport to a highway first)';
    const road = at.lane.road;
    const n = this.net.lanesIn(road, at.lane.dir);
    const lane = this.net.lane(road, at.lane.dir, n - 1)!; // the right (slow) lane
    const k = kindOf(kind);
    const C = TRAFFIC.convoy;
    const num = Math.max(C.min, Math.min(C.max, count || 6));
    const start = this.ahead(lane, at.p, 120);
    let p = start.p;
    let placed = 0;
    const v = Math.min(road.vmax * 0.8, 24);
    const f = 0.78 + Math.random() * 0.05;
    for (let q = 0; q < num && p > 10; q++) {
      const i = this.sim.spawnAt(start.lane, p, k.index, v, 3);
      if (i >= 0) {
        placed++;
        this.sim.flags[i] |= F_CONVOY | F_SCRIPTED;
        this.sim.v0f[i] = f;
      }
      p -= k.len + C.spacing;
    }
    return `convoy: ${placed} × ${k.name} in the right lane, ${Math.round(start.p - (at.lane === start.lane ? at.p : 0))} m ahead`;
  }

  /**
   * T5-N03-b: n container trucks (semis, a box truck at the tail) nose to tail on a megaport access road. Inbound
   * starts them near the junction heading for the gate (they U-turn in the gate apron and leave); outbound starts at
   * the gate. Placed out of sight when the lane allows it.
   */
  portConvoy(gateKey: string, count: number, inbound: boolean): string {
    if (!this.ready) return 'error: traffic not ready';
    let road: Road | null = null;
    for (const r of this.net.roads) {
      if (!r?.alive || !r.port || !r.route) continue;
      if (r.route.desc.a.key === gateKey || r.route.desc.b.key === gateKey) {
        road = r;
        break;
      }
    }
    if (!road || !road.route) return 'error: the access road is not streamed in yet';
    const gateAtA = road.route.desc.a.key === gateKey;
    // lane dir +1 runs sample 0 → n: toward the gate = −1 when the gate is sample 0
    const dir: 1 | -1 = (gateAtA ? -1 : 1) * (inbound ? 1 : -1) as 1 | -1;
    const lane = this.net.lane(road, dir, this.net.lanesIn(road, dir) - 1);
    if (!lane) return 'error: no lane';
    const C = TRAFFIC.convoy;
    const num = Math.max(2, Math.min(C.max, count || 5));
    const semi = kindOf('semi'), box = kindOf('box');
    const gap = 14;
    let p = Math.min(road.L - 30, 12 + num * (semi.len + gap));
    let placed = 0;
    const v = Math.min(road.vmax * 0.7, 17);
    for (let q = 0; q < num && p > 6; q++) {
      const k = q === num - 1 && num > 2 ? box : semi;
      const i = this.sim.spawnAt(lane, p, k.index, v, 3);
      if (i >= 0) {
        placed++;
        this.sim.flags[i] |= F_CONVOY;
        this.sim.v0f[i] = 0.72;
      }
      p -= k.len + gap;
    }
    return `port convoy: ${placed} trucks ${inbound ? 'heading for' : 'leaving'} the gate (${Math.round(road.L)} m access road)`;
  }

  /** Fog + dense fast highway + a jackknifed tanker 400 m ahead of you. */
  pileupSetup(): string {
    if (!this.ready) return 'error: traffic not ready';
    if (earthHidden(this.ctx)) return `error: no roads here${flatHint(this.ctx)}`;
    const at = this.findLane('highway');
    if (!at) return 'error: no highway within 3 km (teleport highway first)';
    try {
      this.ctx.settings.set({ weather: 'fog' as never });
    } catch {
      /* settings unavailable */
    }
    TRAFFIC.density = 'rush';
    this.fogUntil = this.sim.time + 90;
    const head = this.ahead(at.lane, at.p, 400);
    const road = head.lane.road, dir = head.lane.dir;
    const n = this.net.lanesIn(road, dir);
    // the tanker stops across the lanes (a jackknifed wreck in the middle lane, blocks in the others)
    const mid = this.net.lane(road, dir, Math.min(n - 1, 1))!;
    // clear room for it
    for (let q = mid.n - 1; q >= 0; q--) {
      const j = mid.ids[q];
      if (Math.abs(this.sim.p[j] - head.p) < 25) this.sim.remove(j);
    }
    const i = this.sim.spawnAt(mid, head.p, kindOf('tanker').index, 0, 0);
    if (i >= 0) {
      this.sim.toWreck(i, 0.2);
      this.sim.yaw[i] += 0.9;
      this.sim.pyaw[i] = this.sim.yaw[i];
      this.sim.flags[i] |= F_HAZARD | F_SCRIPTED;
    }
    for (let k = 0; k < n; k++) {
      const lane = this.net.lane(road, dir, k)!;
      if (lane !== mid) this.blocks.push({ lane, p: head.p, half: 6, until: this.sim.time + 600 });
    }
    // fast traffic behind, densely packed
    let placed = 0;
    for (let k = 0; k < n; k++) {
      const lane = this.net.lane(road, dir, k)!;
      for (let p = head.p - 120; p > 15 && head.p - p < 1400; p -= 26 + Math.random() * 18) {
        const kind = KINDS[Math.floor(Math.random() * 6)];
        const j = this.sim.spawnAt(lane, p, kind.index, 31 + Math.random() * 4, 6);
        if (j >= 0) placed++;
      }
    }
    this.sim.pileupSize = 0;
    this.sim.pileupT = this.sim.time;
    return `pileup setup: fog, rush traffic (+${placed} cars), a jackknifed tanker ${Math.round(head.p - (head.lane === at.lane ? at.p : 0))} m ahead across ${n} lanes`;
  }

  private applyBlocks(): void {
    if (!this.blocks.length) return;
    const now = this.sim.time;
    for (let k = this.blocks.length - 1; k >= 0; k--) {
      const b = this.blocks[k];
      if (b.until < now || !b.lane.road.alive) {
        this.blocks.splice(k, 1);
        continue;
      }
      const l = b.lane;
      if (l.nObs < l.obsP.length) {
        l.obsP[l.nObs] = b.p;
        l.obsV[l.nObs] = 0;
        l.obsH[l.nObs] = b.half;
        l.nObs++;
      }
    }
  }

  /** Tow every wreck (virtual, frozen and physical traffic wrecks). Returns how many. */
  clearWrecks(): number {
    if (!this.ready) return 0;
    let n = 0;
    for (let i = 0; i < this.sim.cap; i++) {
      const f = this.sim.flags[i];
      if (f & F_ALIVE && f & (F_WRECK | F_PHYS)) {
        this.sim.remove(i);
        n++;
      }
    }
    this.blocks.length = 0;
    this.sim.pileupSize = 0;
    return n;
  }

  /** Text for the agent / debug. */
  describe(): string {
    const s = this.stats;
    const sh = s.shot;
    const fire = sh.hits ? `, under fire: ${sh.hits} hits, ${sh.smoking} smoking, ${sh.burning} burning, ${sh.booms} blown up, ${sh.spins} spin-outs, ${sh.hot} far cars solid` : '';
    return `traffic ${s.density}: ${s.cars} cars (${s.near} near, ${s.kinematic} kinematic, ${s.physical} physical, ${s.wrecks} wrecks), pileup ${s.pileup.size}, roads ${s.roads}, sim ${s.simMs.toFixed(2)} ms, ${s.draws} draws, ${s.tris} tris${fire}`;
  }
}

/** Wreck flag helper for other modules. */
export const TRAFFIC_FLAGS = { F_WRECK, F_PHYS };
