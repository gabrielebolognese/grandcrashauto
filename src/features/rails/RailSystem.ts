import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { G, groups, RAPIER } from '../../core/Physics';
import { hashString, Rng } from '../../core/rng';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DestructibleHandle } from '../damage/types';
import { emitDustRing, emitPuff } from '../heavy/fxkit';
import { TrainCam } from './Cam';
import { Crossings } from './Crossings';
import { railDrawDist, railLowTier, RAILS } from './config';
import { DemoLineBuilder, EARTH_HALF, EARTH_TOP, type Earthworks } from './demoLine';
import { LINE_DEFS } from './lines';
import { TrainDriver } from './Driver';
import { RailHud } from './hud';
import { railMaterial } from './material';
import { WagonRenderer } from './Render';
import { RailSound, type RailSoundIn } from './sfx';
import { newPoint, Track } from './Track';
import { TrackDrawer, TrackMesh } from './TrackMesh';
import { Viaducts, type ViaductHost } from './Viaducts';
import { LooseContainers } from './Loose';
import { Car, Train } from './Train';
import type { ConsistKind, IRailsFeature, RailLine } from './types';
import { WAGONS } from './wagonGeo';
import { newInfo, rectDist, sampleTerrain } from '../../terrain/gen/height';
import { newWaterInfo, waterInfoAbs } from '../../terrain/gen/water';
import { runCommand } from './agent';

const GRAV = 9.81;
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _f = new THREE.Vector3();
const _l = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _tv = new THREE.Vector3();
const _near = { s: 0, d2: 0 };
const _focus = new THREE.Vector3();
const _scratch = new THREE.Object3D();
/** Created lazily (Rapier's WASM is initialised after module import). */
let _cube: RAPIER.Cuboid | null = null;
const _shapePos = { x: 0, y: 0, z: 0 };
const _shapeRot = { x: 0, y: 0, z: 0, w: 1 };
const SCAN_GROUPS = groups(G.ALL, G.PARKED | G.PLAYER | G.PROP | G.DEBRIS | G.NPC | G.PLANE);

interface RailRef {
  rails: number;
  car: number;
  container?: number;
}
const railRef = (tag: { data?: unknown } | null): RailRef | null => {
  const d = tag?.data as RailRef | undefined;
  return d && typeof d.rails === 'number' ? d : null;
};

/** One bed collider set per line: fixed cuboids under the track pieces near a derail / a block / the player. */
interface Bed {
  cols: Map<number, number>;
}

export class RailSystem implements FeatureSystem, IRailsFeature, ViaductHost {
  readonly name = 'rails';
  readonly tracks: Track[] = [];
  readonly trains: Train[] = [];
  readonly pt = newPoint();
  readonly cam: TrainCam;
  readonly hud = new RailHud();
  readonly driver: TrainDriver;
  readonly stats = { trains: 0, cars: 0, derails: 0, dynamic: 0, launched: 0, horn: 0 };
  private sound: RailSound;
  private renderer: WagonRenderer | null = null;
  /** R03-b: viaducts that come down (D03). */
  viaducts: Viaducts | null = null;
  /** R03-b: containers that came off their flats (real bodies, the corrugated mesh). */
  private loose: LooseContainers | null = null;
  private trackMeshes: TrackMesh[] = [];
  /** All lines' track + earthworks (4 draw calls). */
  private drawer: TrackDrawer | null = null;
  private crossings: Crossings[] = [];
  private builders: DemoLineBuilder[] = [];
  private earth = new Map<string, Earthworks>();
  private beds = new Map<Track, Bed>();
  private spawnT = 0;
  private wasQuiet = false;
  private bodyT = 0;
  private bedT = 0;
  private segT = 0;
  private now = 0;
  private launched: { h: number; t: number }[] = [];
  private segHandles = new Map<string, DestructibleHandle>();
  private off: (() => void)[] = [];
  private seed = 0;
  private slotSeq = 0;

  constructor(readonly ctx: GameContext) {
    this.cam = new TrainCam(ctx);
    this.sound = new RailSound(ctx);
    this.driver = new TrainDriver(this);
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const ctx = this.ctx;
    this.seed = CONFIG.game.seed;
    this.renderer = new WagonRenderer(ctx);
    ctx.engine.scene.add(this.renderer.group);
    this.viaducts = new Viaducts(ctx, this);
    ctx.engine.scene.add(this.viaducts.group);
    this.drawer = new TrackDrawer(ctx);
    ctx.engine.scene.add(this.drawer.group);
    this.loose = new LooseContainers(ctx);
    try {
      warmMaterials(ctx, [{ material: railMaterial(), instanced: true, shadow: true, geometry: this.renderer.all[0].geometry }]);
    } catch {
      /* best effort */
    }
    // lines: R01's when it exists, else ours (the Lakeside Loop, the Express Line, the Summit Railway), surveyed in
    // background slices one after another (~3800 ground samples in all)
    if (!ctx.rails) {
      const off = ctx.origin.offset;
      const terrain = ctx.terrain;
      // Z09-g (T1 ask): plan on the pure generator (sampleTerrain + the generator's water), not terrain.heightAt: beyond
      // the streamed colliders that one fetches cold highway corridors (~400 ms over a survey). The city / airport flat
      // zones still ask the terrain (cheap there). Same seed → same profile wherever the player stands.
      const info = newInfo();
      const winfo = newWaterInfo();
      const W = CONFIG.world;
      const memo = { x: NaN, z: NaN, h: 0 };
      const gen = (ax: number, az: number): number => {
        if (ax !== memo.x || az !== memo.z) {
          memo.x = ax;
          memo.z = az;
          memo.h = sampleTerrain(ax, az, info, this.seed);
        }
        return memo.h;
      };
      const flat = (ax: number, az: number): boolean => rectDist(ax, az, W.cityBounds) < 0 || rectDist(ax, az, W.airportBounds) < 0;
      const height = (ax: number, az: number): number => {
        try {
          if (!terrain) return ctx.world.groundHeightAt(ax - off.x, az - off.z);
          return flat(ax, az) ? terrain.heightAt(ax - off.x, az - off.z) : gen(ax, az);
        } catch {
          return 0;
        }
      };
      const water = (ax: number, az: number): number | null => {
        try {
          if (!terrain) return null;
          if (flat(ax, az)) return terrain.waterAt(ax - off.x, az - off.z);
          const I = waterInfoAbs(ax, az, winfo, this.seed, gen(ax, az));
          return I.kind === 'none' ? null : I.level;
        } catch {
          return null;
        }
      };
      for (const def of LINE_DEFS) this.builders.push(new DemoLineBuilder(def, height, water));
      // time-budgeted (terrain.heightAt is slow on phones: a fixed sample count was the #1 JS cost there); the line is
      // added on a frame of its own
      ctx.tasks.enqueue('rails', () => {
        const b = this.builders[0];
        if (!b) return true;
        if (b.done) {
          // one stage of adding the line per call (track mesh / viaducts / crossings), each on a frame of its own
          if (b.line && !this.addLineStep(b.line, b.earth)) return false;
          this.builders.shift();
          return this.builders.length === 0;
        }
        const ms = RAILS.surveyMs[railLowTier(ctx) ? 1 : 0] ?? 1;
        const t0 = performance.now();
        while (!b.done && performance.now() - t0 < ms) b.step(8);
        return false;
      });
    }
    this.off.push(ctx.events.on('contact', (e) => this.onContact(e.h1, e.h2, e.tag1, e.tag2, e.force)));
    this.off.push(ctx.events.on('originShift', (e) => this.cam.shift(e.delta.x, e.delta.z)));
    this.off.push(
      ctx.events.on('qualityChanged', () => {
        this.renderer?.setShadows(!!ctx.quality.current.shadows);
        this.viaducts?.setShadows(!!ctx.quality.current.shadows);
        this.drawer?.setShadows(!!ctx.quality.current.shadows);
      }),
    );
    this.off.push(
      ctx.events.on('damage.restored', (e) => {
        if (e.near) return;
        this.restoreAll();
      }),
    );
  }

  /**
   * Lines ready? A command / Become that arrives before the background survey finished completes it now (one-time,
   * ~1800 ground samples) instead of failing.
   */
  ensureLines(): boolean {
    this.syncR01();
    if (!this.builders.length) return this.tracks.length > 0;
    for (const b of this.builders) {
      for (let guard = 0; guard < 8 && !b.step(1e6); guard++);
      if (b.line) this.addLine(b.line, b.earth);
    }
    this.builders.length = 0;
    this.ctx.tasks.cancel('rails');
    return this.tracks.length > 0;
  }

  /**
   * R01 (`ctx.rails`, T5) streams rail lines with the road network: mirror them (no mesh / earthworks of ours: R01
   * draws its track). Lines that vanish take their trains with them (never the one you drive: it keeps its Track).
   */
  private r01Version = -1;
  private syncR01(): void {
    const rails = this.ctx.rails;
    if (!rails || rails.version === this.r01Version) return;
    this.r01Version = rails.version;
    const lines = rails.lines();
    const ids = new Set<string>();
    for (const l of lines) {
      ids.add(l.id);
      if (!this.tracks.some((t) => t.line.id === l.id)) this.tracks.push(new Track(l));
    }
    for (let i = this.tracks.length - 1; i >= 0; i--) {
      const T = this.tracks[i];
      if (ids.has(T.line.id) || this.earth.has(T.line.id) || T.line.openEnd) continue;
      if (this.driver.train?.track === T) continue;
      for (const t of [...this.trains]) if (t.track === T) this.despawn(t);
      this.tracks.splice(i, 1);
    }
  }

  private addLine(line: RailLine, earth: Earthworks | null): void {
    for (let guard = 0; guard < 8 && !this.addLineStep(line, earth); guard++);
  }

  /** Z09-g: adding a surveyed line in stages (a task slice each); state survives a sync `ensureLines` mid-way. */
  private add: { line: RailLine | null; stage: number; t: Track | null; mesh: TrackMesh | null } = { line: null, stage: 0, t: null, mesh: null };
  private addLineStep(line: RailLine, earth: Earthworks | null): boolean {
    const A = this.add;
    if (A.line !== line) {
      A.line = line;
      A.stage = 0;
      A.t = null;
      A.mesh = null;
    }
    switch (A.stage++) {
      case 0: {
        const t = new Track(line);
        this.tracks.push(t);
        if (earth) this.earth.set(line.id, earth);
        A.t = t;
        return false;
      }
      case 1: {
        const mesh = new TrackMesh(this.ctx, A.t!, earth, this.drawer!);
        this.trackMeshes.push(mesh);
        A.mesh = mesh;
        return !earth && this.finishAdd();
      }
      case 2:
        if (earth) this.viaducts?.addTrack(A.t!, A.mesh!, earth);
        return false;
      default: {
        const t = A.t!;
        if (earth) {
          const cx = new Crossings(this.ctx, t, earth, A.mesh!, (i0, r) => this.dropBeds(t, i0, r));
          this.ctx.engine.scene.add(cx.group);
          this.crossings.push(cx);
        }
        return this.finishAdd();
      }
    }
  }

  private finishAdd(): true {
    const A = this.add;
    A.line = null;
    A.stage = 0;
    A.t = null;
    A.mesh = null;
    return true;
  }

  /** The line's heights changed around point i0 (a level crossing): its bed colliders are rebuilt where needed. */
  private dropBeds(T: Track, i0: number, r: number): void {
    const bed = this.beds.get(T);
    if (!bed) return;
    const ph = this.ctx.physics;
    const k = Math.ceil(r / 10) + 1;
    let any = false;
    for (let d = -k; d <= k; d++) {
      const i = T.idx(i0 + d);
      const h = bed.cols.get(i);
      if (h === undefined) continue;
      ph.removeCollider(ph.world.getCollider(h));
      bed.cols.delete(i);
      any = true;
    }
    if (any) this.ensureBed(T, T.cum[T.idx(i0)], r);
  }

  lines(): readonly RailLine[] {
    return this.tracks.map((t) => t.line);
  }

  lineName(t: Train): string {
    return t.track.line.name ?? t.track.line.id;
  }

  dispose(): void {
    for (const o of this.off) o();
    this.off.length = 0;
    for (const t of this.trains) t.removeBodies();
    this.trains.length = 0;
    for (const b of this.beds.values()) for (const h of b.cols.values()) this.ctx.physics.removeCollider(this.ctx.physics.world.getCollider(h));
    this.beds.clear();
    for (const h of this.segHandles.values()) h.unregister();
    this.segHandles.clear();
    for (const m of this.trackMeshes) m.dispose();
    this.trackMeshes.length = 0;
    this.drawer?.dispose();
    this.drawer = null;
    for (const c of this.crossings) c.dispose();
    this.crossings.length = 0;
    this.viaducts?.dispose();
    this.viaducts = null;
    this.loose?.dispose();
    this.loose = null;
    this.renderer?.dispose();
    this.renderer = null;
    this.sound.stop();
    this.hud.dispose();
    this.ctx.tasks.cancel('rails');
  }

  // ─────────────────────────────── queries ───────────────────────────────
  nearestTrack(ax: number, az: number): { track: Track; s: number; dist: number } | null {
    let best: { track: Track; s: number; dist: number } | null = null;
    for (const t of this.tracks) {
      t.nearest(ax, az, _near);
      const d = Math.sqrt(_near.d2);
      if (!best || d < best.dist) best = { track: t, s: _near.s, dist: d };
    }
    return best;
  }

  /** The focus (what you control, else the camera), ABSOLUTE x / z. */
  private focusAbs(out: THREE.Vector3): THREE.Vector3 {
    const f = this.ctx.control.active.focus ?? this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    return out.set(f.x + off.x, f.y, f.z + off.z);
  }

  /** The train nearest to ABSOLUTE (ax, az) (front point), within `max` m. */
  nearestTrain(ax: number, az: number, max = 1e9): Train | null {
    let best: Train | null = null, bd = max * max;
    for (const t of this.trains) {
      const p = t.track.sample(t.s, this.pt);
      const d = (p.x - ax) ** 2 + (p.z - az) ** 2;
      if (d < bd) {
        bd = d;
        best = t;
      }
    }
    return best;
  }

  // ─────────────────────────────── spawning ───────────────────────────────
  /** A train with its FRONT at s moving along `dir` at v; it replaces anything overlapping it on the line. */
  spawnTrain(track: Track, kind: ConsistKind, cars: number, s: number, dir: 1 | -1, v: number, cruise: number, player = false): Train | null {
    if (this.trains.length >= 7) {
      // the farthest ambient one goes
      const f = this.focusAbs(_p);
      let worst: Train | null = null, wd = -1;
      for (const t of this.trains) {
        if (t.player) continue;
        const p = t.track.sample(t.s, this.pt);
        const d = (p.x - f.x) ** 2 + (p.z - f.z) ** 2;
        if (d > wd) {
          wd = d;
          worst = t;
        }
      }
      if (worst) this.despawn(worst);
    }
    const def = kind === 'express' ? 250 : kind === 'passenger' ? 130 : 105;
    const t = new Train(this.ctx, track, kind, { kind, cars, cruise: (cruise || def) / 3.6, seed: hashString(track.line.id) + ++this.slotSeq * 977 });
    t.dir = dir;
    t.s = t.sPrev = s;
    t.v = Math.max(0, v);
    t.ai = !player;
    t.player = player;
    t.notch = v > 1 ? 0.3 : 0;
    // open lines: the whole train fits between the buffer stops
    if (!track.closed) {
      const L = track.length;
      if (t.dir > 0) t.s = Math.min(L - 20, Math.max(t.s, t.totalLen + 20));
      else t.s = Math.max(20, Math.min(t.s, L - t.totalLen - 20));
      t.sPrev = t.s;
    }
    // clear the stretch it occupies (+ 60 m of air at both ends)
    for (let i = this.trains.length - 1; i >= 0; i--) {
      const o = this.trains[i];
      if (o.track !== track || o.player) continue;
      if (this.overlaps(t, o, 60)) this.despawn(o);
    }
    this.trains.push(t);
    this.ensureBodies(t);
    return t;
  }

  /** Extent test on the line (+ margin m). */
  private overlaps(a: Train, b: Train, margin: number): boolean {
    const T = a.track;
    const loA = a.dir > 0 ? a.s - a.totalLen : a.s;
    const loB = b.dir > 0 ? b.s - b.totalLen : b.s;
    const inA = (x: number) => T.ahead(loA - margin, x, 1) <= a.totalLen + 2 * margin;
    return inA(loB) || inA(loB + b.totalLen) || T.ahead(loB - margin, loA, 1) <= b.totalLen + 2 * margin;
  }

  despawn(t: Train): void {
    const i = this.trains.indexOf(t);
    if (i < 0) return;
    if (this.driver.train === t) return; // never pull the train from under the player
    t.removeBodies();
    this.trains.splice(i, 1);
  }

  /** Bodies + D01 handles for a train near the focus (kinematic). */
  ensureBodies(t: Train): void {
    if (t.hasBodies) return;
    const off = this.ctx.origin.offset;
    t.makeBodies(off.x, off.z, t.id);
    for (const c of t.cars) this.registerCar(t, c);
  }

  private registerCar(t: Train, c: Car): void {
    const dmg = this.ctx.damage;
    if (!dmg || c.handle || !c.body) return;
    const s = c.spec;
    const center = _p.set(0, s.h / 2, 0).applyQuaternion(c.quat).add(c.pos);
    _f.set(0, 0, 1).applyQuaternion(c.quat);
    try {
      c.handle = dmg.register({
        kind: 'train', material: 'metal', center, half: new THREE.Vector3(s.w / 2, s.h / 2, s.len / 2), yaw: Math.atan2(_f.x, _f.z),
        hp: s.hp, colliders: c.colliders.slice(), owner: c, height: s.h,
        explodes: s.explodes ? { radius: s.explodes.radius, impulse: s.explodes.impulse, delay: [0.05, 0.35], ignite: 12 } : undefined,
        onHit: (_h, hit) => {
          c.char = Math.min(0.85, c.char + (hit.amount / s.hp) * 0.7);
          // a big blast lifts the train off the rails
          if (!t.derailed && (hit.input.kind === 'explosion' || hit.input.kind === 'beam') && hit.amount > s.hp * 0.3 && t.hasBodies) this.derailTrain(t, 'blast');
        },
        onDestroyed: () => {
          c.dead = true;
          c.char = 1;
          if (!t.derailed && t.v > 3) this.derailTrain(t, 'wreck');
        },
        onRestore: () => {
          c.dead = false;
          c.char = 0;
        },
      });
    } catch (err) {
      reportError('[rails] D01 register', err);
    }
  }

  /** `train spawn …` / Spawn ▸ Trains: on the nearest line, ahead of the camera, rolling toward it. */
  spawnNear(kind: ConsistKind, cars: number, speedKmh: number, aheadM = 650): Train | null {
    if (!this.ensureLines()) return null;
    const cam = this.ctx.engine.camera;
    const off = this.ctx.origin.offset;
    const near = this.nearestTrack(cam.position.x + off.x, cam.position.z + off.z);
    if (!near) return null;
    const T = near.track;
    const tp = T.sample(near.s, this.pt);
    cam.getWorldDirection(_v);
    const d: 1 | -1 = _v.x * tp.tx + _v.z * tp.tz >= 0 ? 1 : -1;
    // front 650 m ahead along the line in the view direction, driving back toward the camera
    const v = speedKmh / 3.6;
    // the express runs at its line speed where the line has one (the Express Line: 300 km/h)
    const lineV = T.line.speedKmh ?? 0;
    const cruise = kind === 'express' && lineV > speedKmh ? lineV : speedKmh;
    const t = this.spawnTrain(T, kind, cars, near.s + d * aheadM, d === 1 ? -1 : 1, v, cruise);
    this.lastSpawned = t;
    return t;
  }

  /** A train on line T with its front at s (`train express` / `train mountain`); becomes the command target. */
  spawnOn(T: Track, kind: ConsistKind, cars: number, s: number, dir: 1 | -1, kmh: number, cruiseKmh: number): Train | null {
    const t = this.spawnTrain(T, kind, cars, s, dir, kmh / 3.6, cruiseKmh);
    this.lastSpawned = t;
    return t;
  }

  /** The train `train …` commands act on after a spawn (until it is gone). */
  lastSpawned: Train | null = null;

  // ─────────────────────────────── per step ───────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.trains.length) return;
    this.now += dt;
    this.driver.fixed(dt);
    const off = this.ctx.origin.offset;
    for (const t of this.trains) {
      if (t.ai && !t.derailed) this.aiControl(t, dt);
      else if (t.player) this.limits(t, dt);
      t.step(dt);
      if (t.hitEnd > RAILS.crashSpeed && !t.derailed) {
        // into the buffer stop at speed: off the end of the line
        t.v = t.hitEnd;
        this.derailTrain(t, 'buffer stop');
      }
      t.hitEnd = 0;
      if (!t.track.closed && !t.track.line.openEnd && t.ai && !t.derailed) this.shuttle(t, dt);
      if (!t.derailed) {
        // too fast for the curve → off the rails; a broken rail; the end of an open line
        const k = t.curveAtFront();
        if (t.v > RAILS.derailK * Track.safeSpeed(k) && t.v > 12) this.derailTrain(t, 'curve');
        else if (t.track.isBroken(t.s) && t.v > 3) this.derailTrain(t, 'broken');
        else if (t.track.isBroken(t.s)) t.v = 0;
      }
      if (t.hasBodies && !t.derailed && t.v > 5 && this.now >= t.loco.treeT) {
        // a tree that grew on the line is mown down by the loco (4 Hz, the front car's box)
        t.loco.treeT = this.now + 0.25;
        this.mowTrees(t);
      }
      if (t.hasBodies && !t.derailed) {
        t.scanT -= dt;
        if (t.scanT <= 0) {
          t.scanT = t.v > 18 ? 0 : RAILS.scanEvery;
          this.scan(t);
        }
      }
    }
    this.trainVsTrain();
    for (const t of this.trains) if (t.hasBodies) t.driveBodies(off.x, off.z);
  }

  /** R03-b · Open lines: an AI train stopped at the buffer stop waits, then turns back (bodies rebuilt reversed). */
  private shuttle(t: Train, dt: number): void {
    const T = t.track;
    const room = t.dir > 0 ? T.length - t.s : t.s;
    if (t.v > 0.3 || room > 140) {
      t.dwell = 0;
      return;
    }
    t.dwell += dt;
    if (t.dwell < 6) return;
    const had = t.hasBodies;
    if (had) t.removeBodies();
    t.reverse();
    if (had) this.ensureBodies(t);
  }

  postStep(dt: number): void {
    this.loose?.postStep(dt);
    for (const t of this.trains) {
      if (!t.derailed) continue;
      t.postStep(dt);
      this.wreckStep(t);
    }
  }

  /** AI driver: cruise, curves ahead, the train ahead, obstacles; honks. */
  private aiControl(t: Train, dt: number): void {
    this.limits(t, dt);
    let target = Math.min(t.cruise, t.aiLimit);
    const stopDist = (t.v * t.v) / (2 * RAILS.serviceBrake) + 40;
    if (t.obstacle < stopDist) {
      target = 0;
      t.ebrake = true;
      if (t.hornT <= 0) t.hornT = 3;
    } else if (t.ebrake && t.obstacle > stopDist + 60) t.ebrake = false;
    if (t.runaway) return;
    if (t.v < target - 0.5) t.notch = Math.min(1, Math.max(0.15, (target - t.v) / 3));
    else if (t.v > target + 0.5) t.notch = -Math.min(1, Math.max(0.1, (t.v - target) / 4));
    else t.notch = 0.08;
    t.horn = t.hornT > 0;
    // a friendly blast when it passes close to the camera
    if (t.honkCd <= 0 && t.v > 8) {
      const cam = this.ctx.engine.camera.position;
      const off = this.ctx.origin.offset;
      const p = t.track.sample(t.s + t.dir * 120, this.pt);
      const dx = p.x - off.x - cam.x, dz = p.z - off.z - cam.z;
      if (dx * dx + dz * dz < 90 * 90) {
        t.hornT = 1.6 + t.rng.next() * 1.4;
        t.honkCd = 25;
      }
    }
  }

  /** 4 Hz: curve limit ahead (AI target + the HUD warning). */
  private limits(t: Train, dt: number): void {
    t.aiT -= dt;
    if (t.aiT > 0) return;
    t.aiT = 0.25;
    const T = t.track;
    const a = RAILS.serviceBrake;
    const K = RAILS.aiCurveK;
    let lim = Infinity, tight = Infinity, tightAt = 0;
    const step = 10;
    // far enough to stop from this speed (an express at 300 km/h needs ~4 km for a buffer stop / a fallen span)
    const n = Math.floor(Math.max(RAILS.aiLookahead, (t.v * t.v) / (2 * a) + 300) / step);
    for (let i = 0; i <= n; i++) {
      const d = i * step;
      const p = T.sample(t.s + t.dir * d, this.pt);
      const vs = Track.safeSpeed(p.k);
      const allowed = Math.sqrt(vs * K * (vs * K) + 2 * a * d);
      if (allowed < lim) lim = allowed;
      if (vs < tight) {
        tight = vs;
        tightAt = d;
      }
      if (!T.closed && !T.line.openEnd && (t.dir > 0 ? t.s + d >= T.length : t.s - d <= 0)) {
        lim = Math.min(lim, Math.sqrt(2 * a * Math.max(0, d - 30)));
        break;
      }
      if (T.isBroken(t.s + t.dir * d)) {
        lim = Math.min(lim, Math.sqrt(2 * a * Math.max(0, d - 60)));
        break;
      }
    }
    t.aiLimit = Math.min(lim, t.gapLimit);
    t.nextLimit = tight;
    t.nextLimitAt = tightAt;
  }

  /** 1D: trains on the same line — the AI keeps its distance; contacts derail (fast) or stop (slow). */
  private trainVsTrain(): void {
    const tr = this.trains;
    for (const a of tr) a.gapLimit = Infinity;
    for (let i = 0; i < tr.length; i++) {
      const a = tr[i];
      for (let j = 0; j < tr.length; j++) {
        if (i === j) continue;
        const b = tr[j];
        if (a.track !== b.track) continue;
        const T = a.track;
        // b's extent [lo, lo + len] (+s direction)
        const lo = b.dir > 0 ? b.s - b.totalLen : b.s;
        const inside = T.ahead(lo, a.s, 1) <= b.totalLen;
        const nearEnd = a.dir > 0 ? lo : lo + b.totalLen;
        const gap = inside ? 0 : T.ahead(a.s, nearEnd, a.dir);
        if (gap > 2500) continue;
        const bAlong = b.derailed ? 0 : b.dir === a.dir ? b.v : -b.v; // b's speed along a's travel
        if (!a.derailed && a.ai) {
          const lim = Math.sqrt(2 * RAILS.serviceBrake * Math.max(0, gap - RAILS.aiGap)) + Math.max(0, bAlong);
          if (lim < a.gapLimit) a.gapLimit = lim;
        }
        if (a.derailed || gap > 0.8) continue;
        const closing = a.v - bAlong;
        if (closing <= 0) continue;
        if (closing > RAILS.crashSpeed && a.hasBodies) {
          this.derailTrain(a, 'collision');
          if (!b.derailed && b.hasBodies) this.derailTrain(b, 'collision');
        } else {
          a.v = Math.max(0, bAlong);
          a.s -= a.dir * (0.8 - gap);
        }
      }
    }
  }

  /** Obstacle box ahead of the front: heavy things derail the train at contact, light ones get launched. */
  private scan(t: Train): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const len = RAILS.scanAhead;
    const fp = t.track.sample(t.s, this.pt);
    _f.set(fp.tx * t.dir, 0, fp.tz * t.dir).normalize();
    _l.set(_f.z, 0, -_f.x);
    const half = len / 2 + 2;
    _shapePos.x = fp.x - off.x + _f.x * (half - 4);
    _shapePos.y = fp.y + 2.2;
    _shapePos.z = fp.z - off.z + _f.z * (half - 4);
    const cube = (_cube ??= new RAPIER.Cuboid(1.75, 2.1, half));
    cube.halfExtents.x = 1.75;
    cube.halfExtents.y = 2.1;
    cube.halfExtents.z = half;
    _m.makeBasis(_l, _w.set(0, 1, 0), _f);
    _q.setFromRotationMatrix(_m);
    _shapeRot.x = _q.x;
    _shapeRot.y = _q.y;
    _shapeRot.z = _q.z;
    _shapeRot.w = _q.w;
    this.hitN = 0;
    this.scanFx = fp.x - off.x;
    this.scanFz = fp.z - off.z;
    try {
      ctx.physics.world.intersectionsWithShape(_shapePos, _shapeRot, cube, this.onScanHit, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, SCAN_GROUPS);
    } catch {
      /* query failed: keep going */
    }
    // act AFTER the query (never touch the world inside a Rapier callback)
    const fy = fp.y;
    const v = t.v;
    let obstacle = Infinity;
    const w = ctx.physics.world;
    for (let i = 0; i < this.hitN; i++) {
      const body = w.getRigidBody(this.hitBody[i]);
      if (!body) continue;
      const along = this.hitAlong[i];
      if (this.hitMass[i] >= RAILS.heavyKg) {
        const d = Math.max(0, along - 3);
        if (d < obstacle) obstacle = d;
        if (d < 1.2 && v > RAILS.crashSpeed && !t.derailed) this.hitHeavy(t, body, this.hitCol[i], v);
      } else if (along < 6 && along > -3 && v > 3) this.launch(t, body, this.hitCol[i], v, fy);
    }
    t.obstacle = obstacle;
  }

  private hitN = 0;
  private scanFx = 0;
  private scanFz = 0;
  private readonly hitBody: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  private readonly hitCol: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  private readonly hitAlong = new Float64Array(12);
  private readonly hitMass = new Float64Array(12);
  /** Query callback: record only (handles are bit-cast f64: plain number arrays). */
  private readonly onScanHit = (col: RAPIER.Collider): boolean => {
    if (this.hitN >= 12) return false;
    const tag = this.ctx.physics.tagOf(col.handle);
    if (railRef(tag)) return true;
    const k = tag?.kind;
    if (k === 'ground' || k === 'road' || k === 'building' || k === 'water' || k === 'staticProp') return true;
    const body = col.parent();
    if (!body || body.isFixed() || body.isKinematic()) return true;
    for (let i = 0; i < this.hitN; i++) if (this.hitBody[i] === body.handle) return true;
    const bp = body.translation(_tv);
    const n = this.hitN++;
    this.hitBody[n] = body.handle;
    this.hitCol[n] = col.handle;
    this.hitAlong[n] = (bp.x - this.scanFx) * _f.x + (bp.z - this.scanFz) * _f.z;
    this.hitMass[n] = body.mass();
    return true;
  };

  /** A ≥ 20 t thing on the rails at speed: it is crushed and thrown, the train leaves the rails. */
  private hitHeavy(t: Train, body: RAPIER.RigidBody, colHandle: number, v: number): void {
    const ctx = this.ctx;
    const m = body.mass();
    _v.copy(_f).multiplyScalar(v * 0.75).addScaledVector(_l, (Math.random() - 0.5) * 6);
    _v.y = 2.5 + v * 0.12;
    body.applyImpulse({ x: _v.x * m, y: _v.y * m, z: _v.z * m }, true);
    body.applyTorqueImpulse({ x: (Math.random() - 0.5) * m * 4, y: (Math.random() - 0.5) * m * 3, z: (Math.random() - 0.5) * m * 6 }, true);
    const dmg = ctx.damage;
    if (dmg) {
      const h = dmg.byCollider(colHandle);
      const bp = body.translation(_tv);
      _p.set(bp.x, bp.y, bp.z);
      dmg.apply({ position: _p, radius: 4, impulse: 0, kind: 'crush', damage: v * Math.sqrt(m / 1000) * 3, source: 'rails.train', sourceRef: t.loco, target: h ?? undefined, push: false });
    }
    this.sound.crunch(1);
    this.derailTrain(t, 'obstacle');
  }

  /** Lighter than 20 t: launched with D01 impact impulse = v × √(mass t). */
  private launch(t: Train, body: RAPIER.RigidBody, colHandle: number, v: number, railY: number): void {
    const now = this.now;
    for (const l of this.launched) if (l.h === body.handle && now - l.t < 1.2) return;
    if (this.launched.length > 12) this.launched.shift();
    this.launched.push({ h: body.handle, t: now });
    const m = body.mass();
    const bp = body.translation(_tv);
    const side = (bp.x - (this.pt.x - this.ctx.origin.offset.x)) * _l.x + (bp.z - (this.pt.z - this.ctx.origin.offset.z)) * _l.z >= 0 ? 1 : -1;
    const lv = body.linvel(_w);
    _v.copy(_f).multiplyScalar(v * 1.15).addScaledVector(_l, side * v * 0.32);
    _v.y = 3 + v * 0.3;
    body.applyImpulse({ x: (_v.x - lv.x * 0.5) * m, y: _v.y * m, z: (_v.z - lv.z * 0.5) * m }, true);
    body.applyTorqueImpulse({ x: (Math.random() - 0.5) * m * 2.5, y: (Math.random() - 0.5) * m * 2, z: side * m * 3 }, true);
    const dmg = this.ctx.damage;
    if (dmg) {
      _p.set(bp.x, Math.max(bp.y, railY), bp.z);
      dmg.apply({ position: _p, radius: 2.5, impulse: v * Math.sqrt(m / 1000), kind: 'impact', source: 'rails.train', sourceRef: t.loco, target: dmg.byCollider(colHandle) ?? undefined, velocity: _v, push: false });
    }
    this.stats.launched++;
    if (v > 15) this.sound.crunch(0.6);
  }

  // ─────────────────────────────── derailment ───────────────────────────────
  private activeDynamic(): number {
    let n = 0;
    for (const t of this.trains) if (t.derailed) for (const c of t.cars) if (c.dyn && !c.frozen) n++;
    return n;
  }

  derailTrain(t: Train, cause: string, minDyn = 0): void {
    if (t.derailed) return;
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    if (!t.hasBodies) {
      // far from everyone: it just stops dead
      t.derailed = true;
      t.v = 0;
      return;
    }
    const cap = RAILS.maxDynamic[ctx.quality.isMobile || ctx.quality.level === 'low' ? 1 : 0] - this.activeDynamic();
    const speed = t.v;
    // the bed under the track (+ the embankment top / bridge deck) where the cars will land
    this.ensureBed(t.track, t.s - t.dir * Math.min(t.totalLen, 400) * 0.5, Math.min(t.totalLen, 400) * 0.5 + 200);
    const n = t.derail(Math.max(cap, minDyn), off.x, off.z);
    for (let i = 0; i < n; i++) {
      const c = t.cars[i];
      if (c.handle && c.body) c.handle.spec.pushBody = c.body;
      // tank wagons go off one after another; containers fly off like dice
      if (c.kind === 'tank' && speed > 10 && t.rng.next() < 0.8) c.cook = 0.9 + i * 0.45 + t.rng.next() * 1.6;
      if (c.kind === 'flat' && speed > 12 && t.rng.next() < 0.75) c.spill = 0.2 + i * 0.1 + t.rng.next() * 0.7;
    }
    this.stats.derails++;
    const lp = t.loco.pos;
    ctx.events.emit('rails.derail', { position: _p.copy(lp), speed, cars: n });
    ctx.events.emit('bigMoment', { position: lp.clone(), score: 1.5 + Math.min(1.5, speed / 30), kind: 'derail', radius: 30, subject: null });
    const cam = ctx.engine.camera.position;
    const close = cam.distanceTo(lp) < 450;
    if (t.player || close) {
      ctx.game.slowMo(0.32, 1.8);
      if (t.player) this.cam.shake(1);
      else ctx.cameraRig.shake(0.6, 1);
    }
    if (close) this.sound.crunch(1.2);
    emitDustRing(ctx, lp, 6, 18, 9, 0.7, 2.4);
    if (t.player) ctx.events.emit('toast', { text: `💥 DERAILED at ${Math.round(speed * 3.6)} km/h (${cause}) · R re-rails`, ms: 3200 });
  }

  /** Dynamic wreck per step: containers come off, tanks cook off, settled cars freeze, nothing falls forever. */
  private wreckStep(t: Train): void {
    const ctx = this.ctx;
    // the front digs in: the loco loses speed much faster than the cars behind it (they pile into it)
    const lc = t.cars[0];
    if (lc.dyn && lc.body && !lc.frozen && t.derailT < 1.4) {
      const lv = lc.body.linvel(_tv);
      const k = Math.min(1, 3.2 * this.ctx.physics.dt);
      lc.body.applyImpulse({ x: -lv.x * lc.mass * k, y: 0, z: -lv.z * lc.mass * k }, true);
    }
    for (const c of t.cars) {
      if (!c.dyn || !c.body) continue;
      if (c.frozen) continue;
      const b = c.body;
      const r = b.rotation(_q);
      _w.set(0, 1, 0).applyQuaternion(r as THREE.Quaternion);
      // containers free themselves above 60° of roll, or fly off like dice in a fast derail
      if (c.containers > 0 && _w.y < 0.5) this.freeContainers(t, c);
      else if (c.containers > 0 && c.spill >= 0 && t.derailT >= c.spill) {
        c.spill = -1;
        this.freeContainers(t, c, true);
      }
      // tank wagon cook-off
      if (c.cook >= 0 && t.derailT >= c.cook) {
        c.cook = -1;
        if (c.handle && !c.handle.dead) c.handle.kill();
        else this.blastAt(c, 16, 14);
      }
      // derailed cars plough through the trees (terrain.hitTrees: they fall the way the car moves)
      if (this.now >= c.treeT) {
        c.treeT = this.now + 0.2;
        this.hitTrees(c, b);
      }
      // nothing falls through the world: below the ground → frozen on it
      const p = b.translation(_tv);
      let g = -1e9;
      try {
        g = ctx.world.groundHeightAt(p.x, p.z);
      } catch {
        /* none */
      }
      if (Number.isFinite(g) && p.y < g - 4) {
        b.setTranslation({ x: p.x, y: g + 0.3, z: p.z }, false);
        this.freeze(c);
        continue;
      }
      if (c.still > RAILS.settleS) this.freeze(c);
    }
  }

  /** The loco's box + 8 m ahead vs the trees at its speed. */
  private mowTrees(t: Train): void {
    const tr = this.ctx.terrain;
    if (!tr?.hitTrees) return;
    const c = t.loco, s = c.spec;
    t.heading(_tv).multiplyScalar(t.v);
    _p.set(0, s.h / 2, 4 * (c.flip ? -1 : 1)).applyQuaternion(c.quat).add(c.pos);
    _l.set(s.w / 2 + 0.3, s.h / 2, s.len / 2 + 4);
    try {
      tr.hitTrees(_p, c.quat, _l, _tv);
    } catch {
      /* terrain busy */
    }
  }

  /** A moving dynamic car vs the trees (its box): felled trees take a little of its momentum. */
  private hitTrees(c: Car, b: RAPIER.RigidBody): void {
    const tr = this.ctx.terrain;
    if (!tr?.hitTrees) return;
    const lv = b.linvel(_w);
    const sp2 = lv.x * lv.x + lv.y * lv.y + lv.z * lv.z;
    if (sp2 < 25) return;
    const s = c.spec;
    _p.set(0, s.h / 2, 0).applyQuaternion(c.quat).add(c.pos);
    _tv.set(lv.x, lv.y, lv.z);
    _l.set(s.w / 2 + 0.4, s.h / 2, s.len / 2 + 0.6);
    let hit = 0;
    try {
      hit = tr.hitTrees(_p, c.quat, _l, _tv);
    } catch {
      return;
    }
    if (hit > 0) {
      const k = Math.min(0.12, 0.03 * hit);
      b.applyImpulse({ x: -lv.x * c.mass * k, y: 0, z: -lv.z * c.mass * k }, true);
    }
  }

  private freeze(c: Car): void {
    if (!c.body || c.frozen) return;
    c.body.setBodyType(RAPIER.RigidBodyType.Fixed, false);
    c.frozen = true;
  }

  /**
   * The containers come off as real 8 t bodies drawn with the corrugated container mesh (LooseContainers); `dice` (a
   * fast derail): thrown sideways, spinning, some burst into a spill of crates.
   */
  private freeContainers(t: Train, c: Car, dice = false): void {
    const dmg = this.ctx.damage;
    const b = c.body;
    if (!b) return;
    const C = WAGONS.container;
    const lv = b.linvel(_w);
    const sp2 = lv.x * lv.x + lv.z * lv.z;
    const burst = dice || sp2 > 18 * 18;
    const lx = lv.x, ly = lv.y, lz = lv.z;
    for (let k = 0; k < c.containers; k++) {
      _p.set(0, 1.52 + C.h / 2, k === 0 ? 3.12 : -3.12).applyQuaternion(c.quat).add(c.pos);
      const side = t.rng.next() < 0.5 ? -1 : 1;
      const kick = dice ? 3 + t.rng.next() * 5 : 1.5;
      _l.set(side, 0, 0).applyQuaternion(c.quat);
      _v.set(lx + _l.x * kick, ly + (dice ? 2.5 + t.rng.next() * 3.5 : 1.5), lz + _l.z * kick);
      const spin = dice ? 5 : 2;
      _f.set((t.rng.next() - 0.5) * spin, (t.rng.next() - 0.5) * spin, (t.rng.next() - 0.5) * spin * 1.4);
      if (this.loose) this.loose.spawn(_p, c.quat, _v, _f, c.cColors[k], c.char * 0.8);
      else if (dmg) {
        dmg.debris.spawn({
          position: _p, quaternion: c.quat, half: _tv.set(C.w / 2, C.h / 2, C.len / 2), shape: 'box', look: 'paint',
          color: c.cColors[k].getHex(), velocity: _v, mass: C.mass * 1000, life: 45, angular: _f,
        });
      }
      // burst open: a spill of crates
      if (dmg && burst && t.rng.next() < 0.45) dmg.debris.burst(_p, { count: 10, size: 0.55, look: 'wood', velocity: _v, speed: 5 });
    }
    c.containers = 0;
    t.containerColliders(c);
  }

  private blastAt(c: Car, r: number, imp: number): void {
    const dmg = this.ctx.damage;
    _p.set(0, c.spec.h / 2, 0).applyQuaternion(c.quat).add(c.pos);
    if (dmg) dmg.apply({ position: _p, radius: r, impulse: imp, kind: 'explosion', source: 'rails.blast', legacyEvent: true });
    else this.ctx.events.emit('explosion', { position: _p.clone(), radius: r, force: imp });
  }

  /** X: blow the loco (or any car). */
  explodeCar(t: Train, c: Car): void {
    c.char = 1;
    this.blastAt(c, 18, 22);
    if (c.handle && !c.handle.dead) c.handle.kill();
    if (!t.derailed && t.v > 2) this.derailTrain(t, 'explosion');
    else if (t.player) this.cam.shake(0.8);
  }

  /** V / `train runaway`: brakes cut, the lever jams at full power, the horn sticks, sparks fly. */
  runaway(t: Train): void {
    if (t.derailed || t.runaway) return;
    t.runaway = true;
    t.runT = 0;
    t.ebrake = false;
    t.horn = true;
    if (t.player) {
      this.ctx.events.emit('toast', { text: '🔥 RUNAWAY · the brakes are gone, the lever is jammed · hold on', ms: 3200 });
      this.cam.shake(0.4);
    }
  }

  /** Back on the rails at the nearest intact point to ABSOLUTE (ax, az): bodies rebuilt kinematic, stopped. */
  rerail(t: Train, ax: number, az: number): void {
    const T = t.track;
    t.removeBodies();
    T.nearest(ax, az, _near);
    let s = _near.s;
    // nearest intact stretch (walk 50 m at a time, both ways)
    if (T.isBroken(s)) {
      for (let k = 1; k < 200; k++) {
        if (!T.isBroken(s + k * 50)) {
          s += k * 50;
          break;
        }
        if (!T.isBroken(s - k * 50)) {
          s -= k * 50;
          break;
        }
      }
    }
    t.s = t.sPrev = s;
    t.v = 0;
    t.notch = 0;
    t.ebrake = false;
    t.runaway = false;
    t.horn = false;
    t.derailed = false;
    t.dynCount = 0;
    t.obstacle = Infinity;
    for (const c of t.cars) {
      c.char = 0;
      c.dead = false;
      c.cook = -1;
      c.spill = -1;
      c.containers = c.kind === 'flat' ? 2 : 0;
    }
    for (let i = this.trains.length - 1; i >= 0; i--) {
      const o = this.trains[i];
      if (o !== t && o.track === T && this.overlaps(t, o, 40)) this.despawn(o);
    }
    this.ensureBodies(t);
  }

  /** D01 restoreAll: wrecks go (ambient), your train re-rails, every rail is whole again. */
  private restoreAll(): void {
    for (const T of this.tracks) T.broken.fill(0);
    for (let i = this.trains.length - 1; i >= 0; i--) {
      const t = this.trains[i];
      if (!t.derailed) continue;
      if (t.player) {
        const off = this.ctx.origin.offset;
        this.rerail(t, t.loco.pos.x + off.x, t.loco.pos.z + off.z);
      } else this.despawn(t);
    }
  }

  // ─────────────────────────────── contacts (derailed cars hitting things) ───────────────────────────────
  private onContact(h1: number, h2: number, t1: { data?: unknown } | null, t2: { data?: unknown } | null, force: number): void {
    const a = railRef(t1), b = railRef(t2);
    if (!a && !b) return;
    if (a) this.contactSide(a, !b, h2, force);
    if (b) this.contactSide(b, !a, h1, force);
  }

  private contactSide(r: RailRef, otherIsWorld: boolean, oh: number, force: number): void {
    let t: Train | null = null;
    for (const x of this.trains) if (x.id === r.rails) t = x;
    const c = t?.cars[r.car];
    if (!t || !c || !c.dyn || this.now < c.crushT) return;
    const g = force / (c.mass * GRAV);
    if (g < 1.6) return;
    c.crushT = this.now + 0.25;
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const amount = (g - 1.6) * 40;
    _p.set(0, c.spec.h * 0.4, 0).applyQuaternion(c.quat).add(c.pos);
    if (c.handle && !c.handle.dead) dmg.apply({ position: _p, radius: 1, impulse: 0, kind: 'crush', damage: amount, target: c.handle, source: 'rails.crush', push: false, noDedupe: true });
    if (otherIsWorld) {
      const h = dmg.byCollider(oh);
      if (h && !h.dead) dmg.apply({ position: _p, radius: 3, impulse: 0, kind: 'crush', damage: amount * 0.6, target: h, source: 'rails.crush', sourceRef: c, push: false, noDedupe: true });
    }
    if (g > 3) {
      this.ctx.fx.sparks(_p, _w.set(0, 1, 0), Math.min(1, g / 8));
      const cam = this.ctx.engine.camera.position;
      if (cam.distanceTo(_p) < 250) this.sound.crunch(Math.min(1, g / 6));
    }
  }

  // ─────────────────────────────── viaducts (D03) ───────────────────────────────
  /** A viaduct span over [sA, sB] of T starts falling: the trains on it leave the rails and ride it down. */
  spanFalls(T: Track, sA: number, sB: number): void {
    const off = this.ctx.origin.offset;
    for (const t of this.trains) {
      if (t.track !== T) continue;
      if (!t.derailed) {
        let last = -1;
        for (const c of t.cars) {
          const cs = T.wrap(t.carCenterS(c, t.s));
          if (cs >= sA - c.len / 2 && cs <= sB + c.len / 2) last = c.index;
        }
        if (last < 0) continue;
        this.ensureBodies(t);
        if (t.v < 2) t.v = 2;
        this.derailTrain(t, 'viaduct', last + 1);
        continue;
      }
      // a wreck lying on the span: its frozen cars thaw and go down with it
      for (const c of t.cars) {
        if (!c.body || !c.frozen) continue;
        T.nearest(c.pos.x + off.x, c.pos.z + off.z, _near);
        if (_near.s < sA - 5 || _near.s > sB + 5 || _near.d2 > 49) continue;
        c.body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
        c.frozen = false;
        c.still = 0;
      }
    }
    const p = T.sample((sA + sB) / 2, this.pt);
    const cam = this.ctx.engine.camera.position;
    if ((p.x - off.x - cam.x) ** 2 + (p.z - off.z - cam.z) ** 2 < 600 * 600) this.sound.crunch(1.2);
  }

  /** Bed colliders of T on points [iA, iB) go: a registered viaduct's own colliders replace them. */
  dropBedRange(T: Track, iA: number, iB: number): void {
    const bed = this.beds.get(T);
    if (!bed) return;
    const ph = this.ctx.physics;
    for (let i = iA; i < iB; i++) {
      const h = bed.cols.get(i);
      if (h === undefined) continue;
      const c = ph.world.getCollider(h);
      if (c) ph.removeCollider(c);
      bed.cols.delete(i);
    }
  }

  // ─────────────────────────────── bed colliders ───────────────────────────────
  /**
   * Fixed colliders under the track pieces within `r` m of arc length `s`: on embankments a convex hull of the crown
   * (sleeper level, so wheels stand on the track) and both slopes down to their surveyed feet (cars drive up onto the
   * rails, derailed wagons slide down into the field); on bridges the deck box.
   */
  ensureBed(T: Track, s: number, r: number): void {
    const e = this.earth.get(T.line.id);
    if (!e) return; // R01 lines: their own colliders
    let bed = this.beds.get(T);
    if (!bed) this.beds.set(T, (bed = { cols: new Map() }));
    const ph = this.ctx.physics;
    const off = this.ctx.origin.offset;
    const n = T.closed ? T.n : T.n - 1;
    const i0 = Math.floor((T.wrap(s) / T.length) * n);
    const k = Math.ceil(r / 10);
    const pts = this.hullPts;
    for (let d = -k; d <= k; d++) {
      const i = T.idx(i0 + d);
      if (i >= n || bed.cols.has(i)) continue;
      const j = T.idx(i + 1);
      let col: RAPIER.Collider | null = null;
      if (this.onBridge(T, T.cum[i])) {
        if (this.viaducts?.covers(T, i)) continue; // the D03 viaduct's own deck colliders
        _f.set(T.px[j] - T.px[i], T.py[j] - T.py[i], T.pz[j] - T.pz[i]);
        const len = _f.length() || 10;
        _f.multiplyScalar(1 / len);
        _l.set(0, 1, 0).cross(_f).normalize();
        _w.copy(_f).cross(_l);
        _m.makeBasis(_l, _w, _f);
        _q.setFromRotationMatrix(_m);
        const cd = RAPIER.ColliderDesc.cuboid(2.3, 0.8, len / 2 + 0.05)
          .setTranslation((T.px[i] + T.px[j]) / 2 - off.x, (T.py[i] + T.py[j]) / 2 - 0.2 - 0.8, (T.pz[i] + T.pz[j]) / 2 - off.z)
          .setRotation(_q)
          .setFriction(RAILS.groundFriction)
          .setCollisionGroups(groups(G.WORLD, G.ALL));
        col = ph.world.createCollider(cd);
      } else {
        // 8 points: crown edges (sleeper level, 0.5 m inside the visual crown edge) + slope feet, at i and j
        let o = 0;
        for (const q of [i, j]) {
          const a = T.idx(q - 1), b = T.idx(q + 1);
          let tx = T.px[b] - T.px[a], tz = T.pz[b] - T.pz[a];
          const l = Math.sqrt(tx * tx + tz * tz) || 1;
          tx /= l;
          tz /= l;
          const x = T.px[q] - off.x, z = T.pz[q] - off.z, y = T.py[q];
          for (const side of [1, -1]) {
            const cr = EARTH_HALF - 0.5;
            pts[o++] = x + side * tz * cr;
            pts[o++] = y - 0.2;
            pts[o++] = z - side * tx * cr;
            const rr = Math.max(e.reach[q], EARTH_HALF + 0.6);
            const fy = Math.min(side > 0 ? e.sideL[q] : e.sideR[q], y - EARTH_TOP - 0.4) - 0.6;
            pts[o++] = x + side * tz * rr;
            pts[o++] = fy;
            pts[o++] = z - side * tx * rr;
          }
        }
        const cd = RAPIER.ColliderDesc.convexHull(pts);
        if (!cd) continue;
        cd.setFriction(RAILS.groundFriction).setCollisionGroups(groups(G.WORLD, G.ALL));
        col = ph.world.createCollider(cd);
      }
      ph.tag(col, { kind: 'ground', material: 'gravel' });
      bed.cols.set(i, col.handle);
    }
  }

  private readonly hullPts = new Float32Array(24);

  private onBridge(T: Track, s: number): boolean {
    const b = T.line.bridges;
    for (let k = 0; k < b.length; k++) if (s >= b[k][0] - 5 && s <= b[k][1] + 5) return true;
    return false;
  }

  /** Drop bed colliders nobody needs (no wreck, no block, the player not near). */
  private trimBeds(focus: THREE.Vector3): void {
    const ph = this.ctx.physics;
    for (const [T, bed] of this.beds) {
      for (const [i, h] of bed.cols) {
        const dx = T.px[i] - focus.x, dz = T.pz[i] - focus.z;
        if (dx * dx + dz * dz < 900 * 900) continue;
        let keep = false;
        for (const t of this.trains) {
          if (t.track !== T || !t.derailed) continue;
          const p = t.track.sample(t.s, this.pt);
          if ((T.px[i] - p.x) ** 2 + (T.pz[i] - p.z) ** 2 < 700 * 700) keep = true;
        }
        if (keep) continue;
        ph.removeCollider(ph.world.getCollider(h));
        bed.cols.delete(i);
      }
    }
  }

  // ─────────────────────────────── track damage (D01 rail segments) ───────────────────────────────
  /** 50 m rail segments within 600 m of the focus are D01 structures (hp 300): broken = the next train derails. */
  private syncSegments(focus: THREE.Vector3): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const off = this.ctx.origin.offset;
    const want = new Set<string>();
    for (const T of this.tracks) {
      if (focus.x < T.minX - 700 || focus.x > T.maxX + 700 || focus.z < T.minZ - 700 || focus.z > T.maxZ + 700) continue;
      T.nearest(focus.x, focus.z, _near);
      if (_near.d2 > 650 * 650) continue;
      const segN = T.broken.length;
      const j0 = Math.floor(T.wrap(_near.s) / 50);
      for (let d = -13; d <= 13; d++) {
        let j = j0 + d;
        if (T.closed) j = ((j % segN) + segN) % segN;
        else if (j < 0 || j >= segN) continue;
        const key = `${T.line.id}:${j}`;
        want.add(key);
        if (this.segHandles.has(key)) continue;
        const a = T.sample(j * 50, this.pt);
        const ax = a.x, ay = a.y, az = a.z;
        const b = T.sample(j * 50 + 50, this.pt);
        const yaw = Math.atan2(b.x - ax, b.z - az);
        const len = Math.sqrt((b.x - ax) ** 2 + (b.z - az) ** 2);
        const seg = j;
        const h = dmg.register({
          kind: 'structure', material: 'metal', center: _p.set((ax + b.x) / 2 - off.x, (ay + b.y) / 2 - 0.2, (az + b.z) / 2 - off.z),
          half: new THREE.Vector3(1.4, 0.35, len / 2), yaw, hp: 300, noTarget: true, minAmount: 25,
          resist: { impact: 0.3, crush: 0.25, bullet: 0.05, fire: 0, flood: 0, shake: 0.2 },
          onHit: () => {},
          onDestroyed: () => this.breakSegment(T, seg),
          onRestore: () => {
            T.broken[seg] = 0;
          },
        });
        this.segHandles.set(key, h);
      }
    }
    for (const [key, h] of this.segHandles) {
      if (want.has(key)) continue;
      h.unregister();
      this.segHandles.delete(key);
    }
  }

  breakSegment(T: Track, seg: number): void {
    if (T.broken[seg]) return;
    T.broken[seg] = 1;
    const off = this.ctx.origin.offset;
    const p = T.sample(seg * 50 + 25, this.pt);
    _p.set(p.x - off.x, p.y, p.z - off.z);
    emitDustRing(this.ctx, _p, 4, 12, 7, 0.55, 1.8);
    this.ctx.fx.sparks(_p, _w.set(0, 1, 0), 1);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    const r = this.renderer;
    if (!r) return;
    const focus = this.focusAbs(_focus);
    // ASK-T1-mxr2b6oo (Z09-e): first touch of a new region (ambient spawns, bed hulls, D01 segments, viaduct chains)
    // waits while an arrival streams / was just revealed, then the passes run staggered over the next frames
    const quiet = !!ctx.streaming?.quiet;
    if (quiet) {
      this.wasQuiet = true;
    } else if (this.wasQuiet) {
      this.wasQuiet = false;
      this.spawnT = 0;
      this.segT = 0.2;
      this.bedT = 0.4;
    }
    // 1 Hz: R01's lines (when it streams them), ambient trains, bodies near the focus, beds, rail segments
    this.spawnT -= dt;
    if (this.spawnT <= 0 && !quiet) {
      this.spawnT = 1;
      this.syncR01();
      this.ambient(focus);
    }
    this.bodyT -= dt;
    if (this.bodyT <= 0) {
      this.bodyT = 0.5;
      const br = RAILS.bodyRadius;
      for (const t of this.trains) {
        const p = t.track.sample(t.s - t.dir * t.totalLen * 0.5, this.pt);
        const d2 = (p.x - focus.x) ** 2 + (p.z - focus.z) ** 2;
        const far = (br + t.totalLen * 0.5) ** 2;
        if (!t.hasBodies && d2 < far) this.ensureBodies(t);
        else if (t.hasBodies && !t.derailed && !t.player && d2 > (br + 250 + t.totalLen * 0.5) ** 2) t.removeBodies();
      }
    }
    this.bedT -= dt;
    if (this.bedT <= 0 && !quiet) {
      this.bedT = 2;
      const near = this.nearestTrack(focus.x, focus.z);
      if (near && near.dist < 220) this.ensureBed(near.track, near.s, 120);
      this.trimBeds(focus);
    }
    this.segT -= dt;
    if (this.segT <= 0 && !quiet) {
      this.segT = 1;
      this.syncSegments(focus);
    }
    this.drawer?.update(dt);
    this.viaducts?.update(dt, focus, quiet);
    for (const c of this.crossings) c.update(dt, focus, this.trains);
    // render every train within range
    const off = ctx.origin.offset;
    const low = railLowTier(ctx);
    r.lodDist = RAILS.trainLod[low ? 1 : 0] ?? 700;
    r.bogieDist = RAILS.bogieDist[low ? 1 : 0] ?? 320;
    const lim = railDrawDist(ctx);
    r.begin();
    let cars = 0, dyn = 0, nearest = Infinity, nearSpeed = 0, hornD = Infinity, squeal = 0;
    const cam = ctx.engine.camera.position;
    for (const t of this.trains) {
      if (!t.player && !t.hasBodies && !t.derailed) {
        // out of draw range (phones / low: the fog): only the loco is posed (its position is read by spawn handles,
        // targets), nothing drawn, no sound
        const p = t.track.sample(t.s - t.dir * t.totalLen * 0.5, this.pt);
        const dx = p.x - off.x - cam.x, dz = p.z - off.z - cam.z;
        const rr = lim + t.totalLen * 0.5;
        if (dx * dx + dz * dz > rr * rr) {
          t.renderLoco(alpha, off.x, off.z);
          cars += t.cars.length;
          continue;
        }
      }
      t.renderPose(alpha, off.x, off.z, _scratch);
      for (const c of t.cars) {
        r.car(c);
        cars++;
        if (c.dyn && !c.frozen) dyn++;
        if (c.handle) {
          _p.set(0, c.spec.h / 2, 0).applyQuaternion(c.quat).add(c.pos);
          _f.set(0, 0, 1).applyQuaternion(c.quat);
          if (!t.derailed || c.dyn) c.handle.setPose(_p, Math.atan2(_f.x, _f.z));
        }
      }
      // sound + sparks: nearest rolling train to the camera
      const lp = t.loco.pos;
      const d = Math.sqrt((lp.x - cam.x) ** 2 + (lp.z - cam.z) ** 2);
      const mid = t.cars[Math.min(t.cars.length - 1, Math.floor(t.cars.length / 2))].pos;
      const dm = Math.min(d, Math.sqrt((mid.x - cam.x) ** 2 + (mid.z - cam.z) ** 2));
      if (!t.derailed && dm < nearest) {
        nearest = dm;
        nearSpeed = t.v;
      }
      if (t.horn && d < hornD) hornD = d;
      const braking = !t.derailed && t.v > RAILS.sparkSpeed && (t.ebrake || t.runaway || t.notch < -0.6);
      if (braking) {
        if (dm < 600) squeal = Math.max(squeal, (t.runaway ? 1 : t.ebrake ? 0.9 : 0.5) / (1 + dm / 80));
        if (dm < 300) this.sparks(t, dt);
      }
    }
    this.loose?.render(r, alpha);
    r.end();
    this.stats.trains = this.trains.length;
    this.stats.cars = cars;
    this.stats.dynamic = dyn;
    this.stats.horn = hornD < Infinity ? 1 : 0;
    const drv = this.driver.train;
    const si = this.soundIn;
    si.dist = nearest;
    si.speed = nearSpeed;
    si.hornDist = hornD;
    si.squeal = squeal;
    if (drv && ctx.game.mode === 'train' && !drv.derailed) {
      this.driveIn.lever = drv.runaway ? 1 : drv.notch;
      this.driveIn.speed = drv.v;
      si.drive = this.driveIn;
    } else si.drive = null;
    this.sound.update(dt, si);
    this.driver.frame(ctx.engine.realDt);
    // the camera (postCamera slot: after the rig ran)
    if (drv && ctx.game.mode === 'train') {
      const c = drv.loco;
      this.cam.update(ctx.engine.realDt, c.pos, c.quat, c.len, drv.derailed ? 0 : drv.v, drv.totalLen, c.flip);
      try {
        ctx.cameraRig.lateUpdate?.();
      } catch {
        /* override */
      }
    }
  }

  private readonly driveIn = { lever: 0, speed: 0 };
  private readonly soundIn: RailSoundIn = { dist: Infinity, speed: 0, hornDist: Infinity, squeal: 0, drive: null };

  /** Wheel sparks under braking / runaway trains (fx kit glow pool via fx.sparks). */
  private sparkT = 0;
  private sparks(t: Train, dt: number): void {
    this.sparkT -= dt;
    if (this.sparkT > 0) return;
    this.sparkT = 0.05;
    const n = Math.min(t.cars.length, 6);
    const c = t.cars[Math.floor(Math.random() * n)];
    const side = Math.random() < 0.5 ? 0.72 : -0.72;
    _p.set(side, 0.2, 0).applyQuaternion(c.qA).add(Math.random() < 0.5 ? c.bogA : c.bogB);
    _w.set(-side * 0.4, 0.6, 0).applyQuaternion(c.quat);
    this.ctx.fx.sparks(_p, _w, t.runaway ? 1 : 0.6);
    if (t.runaway && Math.random() < 0.15) emitPuff(this.ctx, _p, _w, 1.5, 0.75, 0.8, 1.6);
  }

  /** Ambient trains: keep the tier's count on lines near the focus; let far ones go. */
  private ambient(focus: THREE.Vector3): void {
    const R = RAILS.radius;
    const q = this.ctx.quality;
    const want = RAILS.ambient[q.isMobile || q.level === 'low' ? 0 : q.level === 'medium' ? 1 : 2] ?? 1;
    for (let i = this.trains.length - 1; i >= 0; i--) {
      const t = this.trains[i];
      if (t.player) continue;
      const p = t.track.sample(t.s, this.pt);
      const d2 = (p.x - focus.x) ** 2 + (p.z - focus.z) ** 2;
      if (d2 > (R + 600) ** 2 || (t.derailed && d2 > RAILS.wreckFar ** 2)) this.despawn(t);
    }
    // keep at most 2 wrecks (the oldest goes)
    let wrecks = 0;
    for (let i = this.trains.length - 1; i >= 0; i--) {
      const t = this.trains[i];
      if (!t.derailed || t.player) continue;
      if (++wrecks > 2) this.despawn(t);
    }
    for (const T of this.tracks) {
      if (T.line.openEnd) continue; // T6-N04: Railbreaker lines get their ghost freight on request only
      if (focus.x < T.minX - R || focus.x > T.maxX + R || focus.z < T.minZ - R || focus.z > T.maxZ + R) continue;
      T.nearest(focus.x, focus.z, _near);
      if (_near.d2 > R * R) continue;
      let have = 0;
      for (const t of this.trains) if (t.track === T && t.ai && !t.derailed) have++;
      // one train per open line (they shuttle end to end: two would meet head-on and wait for each other forever)
      if (have >= (T.closed ? want : 1)) continue;
      // a deterministic slot: kind / length / speed from the line + slot number; placed away from the camera
      const slot = this.slotSeq + 1;
      const rng = Rng.from(this.seed, hashString(T.line.id), slot);
      const style = T.line.style ?? 'loop';
      const kind: ConsistKind = style === 'highspeed'
        ? 'express'
        : style === 'mountain'
          ? rng.weighted(['freight', 'passenger', 'container', 'tanker'] as ConsistKind[], [0.4, 0.25, 0.15, 0.2])
          : rng.weighted(['freight', 'passenger', 'express', 'container', 'tanker'] as ConsistKind[], [0.42, 0.24, 0.14, 0.12, 0.08]);
      const cars = kind === 'express' ? 8 : kind === 'passenger' ? 4 + rng.int(0, 4) : style === 'mountain' ? 10 + rng.int(0, 10) : 12 + rng.int(0, 16);
      let dir: 1 | -1 = 1; // ambient trains share one direction on a single track (no head-ons unless you make one)
      let s = -1;
      for (let k = 0; k < 12; k++) {
        let cand: number;
        if (T.closed) cand = _near.s + (0.25 + rng.next() * 0.5) * T.length * (rng.next() < 0.5 ? 1 : -1);
        else {
          dir = rng.next() < 0.5 ? 1 : -1;
          cand = 300 + (T.length - 600) * rng.next();
          if (dir > 0 && cand < 200 + cars * 20) continue;
          if (dir < 0 && cand > T.length - 200 - cars * 20) continue;
        }
        const p = T.sample(cand, this.pt);
        const d2 = (p.x - focus.x) ** 2 + (p.z - focus.z) ** 2;
        if (d2 < 900 * 900) continue;
        let clash = false;
        for (const o of this.trains) {
          if (o.track !== T) continue;
          if (T.closed) {
            const lo = o.dir > 0 ? o.s - o.totalLen : o.s;
            if (T.ahead(lo - 600, cand, 1) < o.totalLen + 1200) clash = true;
          } else if (Math.abs(cand - o.s) < o.totalLen + 1500) clash = true;
        }
        if (!clash) {
          s = cand;
          break;
        }
      }
      if (s < 0) continue;
      const lineV = T.line.speedKmh ?? 0;
      const cruise = kind === 'express' ? (lineV || 220) : style === 'mountain' ? 70 + rng.int(0, 20) : kind === 'passenger' ? 130 : 100 + rng.int(0, 15);
      this.spawnTrain(T, kind, cars, s, dir, (cruise / 3.6) * 0.8, cruise);
    }
  }

  // T6 hook (T6-N04): Railbreaker's laid lines (open-ended, no mesh / beds of ours): a ghost freight runs off the end
  addExternalLine(line: RailLine, kmh: number, cars: number, lead: number): Uint8Array | null {
    this.removeExternalLine(line.id);
    const T = new Track(line);
    this.tracks.push(T);
    const t = this.spawnTrain(T, 'freight', cars, Math.max(0, T.length - lead), 1, (kmh / 3.6) * 0.8, kmh);
    if (t) t.hornT = 5;
    return T.broken;
  }

  removeExternalLine(id: string): void {
    const i = this.tracks.findIndex((t) => t.line.id === id);
    if (i < 0) return;
    const T = this.tracks[i];
    for (const t of [...this.trains]) if (t.track === T) this.despawn(t);
    if (!this.trains.some((t) => t.track === T)) this.tracks.splice(i, 1);
  }

  trainsOn(id: string): number {
    let n = 0;
    for (const t of this.trains) if (t.track.line.id === id) n++;
    return n;
  }

  // ─────────────────────────────── commands ───────────────────────────────
  command(args: string[]): string {
    return runCommand(this, args);
  }

  /** Nearest train to the camera (or the one you drive). */
  focusTrain(): Train | null {
    if (this.driver.train) return this.driver.train;
    const last = this.lastSpawned;
    if (last && this.trains.includes(last)) return last;
    const cam = this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    return this.nearestTrain(cam.x + off.x, cam.z + off.z);
  }

  /** A tanker truck parked across the rails `ahead` m in front of train t. */
  block(t: Train, ahead: number): string {
    const ctx = this.ctx;
    const T = t.track;
    const s = t.s + t.dir * ahead;
    const p = T.sample(s, this.pt);
    const off = ctx.origin.offset;
    this.ensureBed(T, s, 40);
    // the rig lies across the track: the tanker trailer's middle on the rails, the tractor beside them
    _f.set(p.tx, 0, p.tz).normalize();
    const yaw = Math.atan2(_f.z, -_f.x); // perpendicular to the line
    const fwdX = Math.sin(yaw), fwdZ = Math.cos(yaw);
    _p.set(p.x - off.x + fwdX * 7.5, p.y + 0.4, p.z - off.z + fwdZ * 7.5);
    const trucks = ctx.trucks as unknown as { spawnAi?(kind: string, at: THREE.Vector3, yaw: number, speed: number, snap?: boolean): unknown } | undefined;
    let ok = false;
    try {
      ok = !!trucks?.spawnAi?.('tanker', _p, yaw, 0, false);
    } catch (err) {
      reportError('[rails] block', err);
    }
    if (!ok && ctx.fleet) {
      _p.set(p.x - off.x, p.y + 0.4, p.z - off.z);
      ok = !!ctx.fleet.spawn('tanker', { position: { x: _p.x, y: _p.y, z: _p.z }, yaw }, { ai: 'parked' });
    }
    return ok ? `tanker truck parked across the rails ${Math.round(ahead)} m ahead of the ${t.kind} (${Math.round(t.v * 3.6)} km/h)` : 'error: no tanker (trucks / fleet not running)';
  }
}

