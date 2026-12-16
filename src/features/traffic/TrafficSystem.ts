import * as THREE from 'three';
import type { GameContext, GameSystem } from '../../game/contracts';
import type { EdgeRoute } from '../../highway/net/route';
import { DENSITIES, TRAFFIC, type TrafficDensity } from './config';
import { KINDS, disposeKinds, kindOf, prepareKinds, type KindId } from './kinds';
import { LaneNetwork, ROAD_HIGHWAY, type Lane, type Road } from './Lanes';
import { TrafficPhysics } from './TrafficPhysics';
import { TrafficRender } from './TrafficRender';
import { F_ALIVE, F_CONVOY, F_HAZARD, F_PHYS, F_SCRIPTED, F_WRECK, TrafficSim } from './TrafficSim';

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
  private _stats: TrafficStats = { cars: 0, kinematic: 0, physical: 0, wrecks: 0, pileup: { size: 0 }, density: 'normal', simMs: 0, draws: 0, tris: 0, near: 0, roads: 0 };
  private crashFxT = 0;
  /** pileup setup: fog sight + slow reactions right away (the weather itself fades in over a minute) */
  private fogUntil = -1;

  constructor(private ctx: GameContext) {}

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
      },
    });
    this.phys = new TrafficPhysics(ctx, this.sim);
    this.phys.ensureCapacity();
    this.phys.onBlast = (x, y, z, r) => this.trafficBlast(x, y, z, r);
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
    if (!this.ready) return;
    this.sim.clearAll();
    this.phys.dispose();
    this.render.dispose();
    this.net.clear();
    disposeKinds();
    this.ready = false;
  }

  private applyQuality(): void {
    const lvl = (this.ctx.quality?.level ?? 'medium') as 'low' | 'medium' | 'high';
    const caps = TRAFFIC.caps[lvl] ?? TRAFFIC.caps.medium;
    this.sim.capCars = caps.cars;
    this.sim.radius = TRAFFIC.radius[lvl] ?? 1100;
    this.phys.capKin = caps.kinematic;
    this.phys.capPhys = caps.physical;
    this.phys.kinR = TRAFFIC.kinematicR[lvl] ?? 90;
    this.render.maxNear = Math.min(TRAFFIC.caps.high.near, caps.near);
    this.render.setShadows(this.ctx.quality?.current?.shadows !== false);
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
    if (Math.hypot(fx - this.lastFocus.x, fz - this.lastFocus.z) > 400) sim.refill();
    this.lastFocus.set(fx, 0, fz);
    sim.fx = fx;
    sim.fz = fz;
    const cam = ctx.engine.camera;
    sim.camX = cam.position.x + o.x;
    sim.camZ = cam.position.z + o.z;
    cam.getWorldDirection(_w);
    const fl = Math.hypot(_w.x, _w.z) || 1;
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
  }

  postStep(dt: number): void {
    if (!this.ready || TRAFFIC.paused) return;
    this.phys.postStep(dt);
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
    this.render.update(alpha, lights, nearR, farR);
    this.crashFxT = Math.max(0, this.crashFxT - this.ctx.engine.realDt);
  }

  // ───────────────────────────── events ─────────────────────────────
  private onExplosion(pos: THREE.Vector3, radius: number, force: number): void {
    if (!this.ready) return;
    const o = this.ctx.origin.offset;
    const ax = pos.x + o.x, az = pos.z + o.z;
    const r = Math.max(4, radius || 6);
    this.sim.panicAt(ax, az, Math.max(TRAFFIC.panic.radius, r * 12));
    this.phys.blast(ax, pos.y, az, r * TRAFFIC.blastWake, Math.max(0.4, Math.min(2.5, force || 1)));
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
          const dd = Math.hypot(r.x[i] - ax, r.z[i] - az);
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
