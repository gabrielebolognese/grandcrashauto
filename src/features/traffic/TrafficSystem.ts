import * as THREE from 'three';
import type { FireHandle, GameContext, GameSystem } from '../../game/contracts';
import type { EdgeRoute } from '../../highway/net/route';
import { DENSITIES, TRAFFIC, type TrafficDensity } from './config';
import { KINDS, disposeKinds, kindOf, prepareKinds, type KindId } from './kinds';
import { CARRIER_COLORS, CARRIER_SLOTS } from './models';
import { LaneNetwork, ROAD_HIGHWAY, type Lane, type Road } from './Lanes';
import { TrafficPhysics } from './TrafficPhysics';
import { TrafficRender } from './TrafficRender';
import { F_ALIVE, F_CHAR, F_CONVOY, F_HAZARD, F_PHYS, F_SCRIPTED, F_WRECK, TrafficSim } from './TrafficSim';
import { LiveMarks } from '../../world/liveMarks';
import { len2 } from '../../core/math';
import { earthHidden, flatHint } from '../../world/flat';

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
  /** S08: a bridge piece of this route fell / came back (`route.down`): lanes close over the gap or reopen. */
  bridgeChanged?(route: EdgeRoute): void;
  /** S08: a bridge span starts to fall (LOCAL deck centre, radius): cars on it turn physical (they ride / drop with
   *  it), the ones out of physics range vanish (no virtual wreck hanging in the air). Returns how many. */
  dropCars?(pos: THREE.Vector3, radius: number, kick: number): number;
  spawnJam(where: string, length: number): string;
  spawnConvoy(where: string, kind: KindId, n: number): string;
  pileupSetup(): string;
  setDensity(d: TrafficDensity): void;
  readonly density: TrafficDensity;
  readonly stats: TrafficStats;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();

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
  private _stats: TrafficStats = { cars: 0, kinematic: 0, physical: 0, wrecks: 0, pileup: { size: 0 }, density: 'normal', simMs: 0, draws: 0, tris: 0, near: 0, neon: 0, roads: 0 };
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
  /** secondary explosions (cars wrecked past 100 % damage), game time */
  private pendingBoom: { car: number; at: number }[] = [];
  private boomBudget = 6;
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
      ev.on('carReset', () => this.sim.refill()),
      // a bolt near the road: drivers flinch and stop
      ev.on('lightning', (e) => {
        const o = this.ctx.origin.offset;
        this.sim.panicAt(e.position.x + o.x, e.position.z + o.z, 70);
      }),
    );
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
    this.net.clear();
    disposeKinds();
    this.ready = false;
  }

  private applyQuality(): void {
    const lvl = (this.ctx.quality?.level ?? 'medium') as 'low' | 'medium' | 'high';
    const caps = TRAFFIC.caps[lvl] ?? TRAFFIC.caps.medium;
    this.sim.capCars = caps.cars;
    this.sim.radius = TRAFFIC.radius[lvl] ?? 800;
    this.phys.capKin = caps.kinematic;
    this.phys.capPhys = caps.physical;
    this.phys.kinR = TRAFFIC.kinematicR[lvl] ?? 90;
    this.render.maxNear = Math.min(TRAFFIC.caps.high.near, caps.near);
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
    this.pendingBoom.length = 0;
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
    if (!(sim.flags[i] & F_ALIVE)) return;
    const id = KINDS[sim.kind[i]].id;
    if (id === 'carrier' && (force > 4e5 || sim.dmg[i] > 0.35)) this.spill(i);
    if (id === 'tanker') {
      if (sim.dmg[i] >= 0.6) this.startLeak(i);
      return;
    }
    if (sim.dmg[i] >= 1 && sim.dmg[i] < 5) this.scheduleBoom(i, 0.15 + Math.random() * 0.5);
  }

  private scheduleBoom(i: number, delay: number): void {
    if (this.pendingBoom.some((b) => b.car === i)) return;
    this.pendingBoom.push({ car: i, at: this.sim.time + delay });
  }

  private stepBooms(): void {
    const sim = this.sim;
    for (let k = this.pendingBoom.length - 1; k >= 0; k--) {
      const b = this.pendingBoom[k];
      if (sim.time < b.at) continue;
      this.pendingBoom.splice(k, 1);
      const i = b.car;
      if (!(sim.flags[i] & F_ALIVE) || sim.dmg[i] >= 5) continue;
      if (this.boomBudget < 1) continue; // chain reactions stay watchable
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
    if (sim.kind[i] !== kindOf('carrier').index) return;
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
    }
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

  get stats(): TrafficStats {
    const s = this._stats;
    if (!this.ready) return s;
    let frozen = 0;
    for (let i = 0; i < this.sim.cap; i++) if ((this.sim.flags[i] & (F_ALIVE | F_PHYS)) === (F_ALIVE | F_PHYS) && !this.phys.hasBody(i)) frozen++;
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
    return `traffic ${s.density}: ${s.cars} cars (${s.near} near, ${s.kinematic} kinematic, ${s.physical} physical, ${s.wrecks} wrecks), pileup ${s.pileup.size}, roads ${s.roads}, sim ${s.simMs.toFixed(2)} ms, ${s.draws} draws, ${s.tris} tris`;
  }
}

/** Wreck flag helper for other modules. */
export const TRAFFIC_FLAGS = { F_WRECK, F_PHYS };
