import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { newWaterInfo, type WaterInfo } from '../../terrain/gen/water';
import { applyBuoyancy, bindBuoyancy, type BuoyancyOpts } from './buoyancy';
import { WATER_HOOK, type WaterFlyStart } from './hook';
import { SHELTER } from '../../world/shelter'; // T5 hook (T5-N07): Sea Tube bores are dry under the sea
import { pickLake } from './shore';
import { lakeName, riverSpeed } from '../../terrain/gen/water';
import { newRiverInfo, riverAt, riverNear } from '../../terrain/gen/river';
import { lakeAtCell, oceanDistanceAbs } from '../../terrain/gen/height';
import { gorgeFoam } from '../../terrain/gen/riverStrip';
import { noiseFor } from '../../terrain/gen/noise';
import type { WaterCfg } from './config';
import '../../terrain/api';
import '../../world/env/api';
import { len2, len3 } from '../../core/math';
import { addWaterRipple, clearWaterRipples, shiftWaterRipples, stepWaterRipples } from '../../world/env/waterColors';
import { SEA_ICE } from '../../world/env/seaIce';
import { onStructure } from '../../fx/water/standing';

/**
 * O01 runtime: the car's water timeline (stone-skips → floats nose-up 4 s → sinks 8 s trailing bubbles → reset),
 * `waterEntry` for every fast dynamic body that hits water (splash ∝ ∛mass, a spray wall in the shallows), the car's
 * rooster tail through shallow water. Slice C adds the dam-burst river surge.
 */

type CarPhase = 'dry' | 'float' | 'sink' | 'done';

/** `fly <type> over lake|river` start (ABSOLUTE): 1.2 km before a high lake heading across it / upstream on a river. */
function flyOver(kind: 'lake' | 'river', ax: number, az: number): WaterFlyStart | null {
  if (kind === 'lake') {
    const L = pickLake(ax, az, 300);
    if (!L) return null;
    // approach from the side of the player, straight across the middle
    let dx = L.x - ax;
    let dz = L.z - az;
    const d = len2(dx, dz) || 1;
    dx /= d;
    dz /= d;
    const back = L.R + 1200;
    return { x: L.x - dx * back, z: L.z - dz * back, dx, dz, where: `toward ${lakeName(L)} (lake at ${Math.round(L.level)} m, ~${Math.round(2 * L.R)} m across), crossing it in ≈ ${Math.round((back + L.R) / 1000)} km` };
  }
  const r = riverNear(ax, az, 12000);
  if (!r) return null;
  const I = r.info;
  const back = 1500;
  // start upstream on the centreline, flying downstream (the river bends: hold the heading, pull up at the end)
  return { x: r.x - I.flowX * back, z: r.z - I.flowZ * back, dx: I.flowX, dz: I.flowZ, where: `over a river (${Math.round(I.halfWidth * 2)} m wide, water at ${I.level.toFixed(1)} m), flying downstream` };
}

const _t = { x: 0, y: 0, z: 0 };
const _v = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _w = { x: 0, y: 0, z: 0 };
const _pos = new THREE.Vector3();
const _vel = new THREE.Vector3();

interface Spray {
  handle: number;
  left: number;
  k: number;
}

export class WaterSystem implements FeatureSystem {
  readonly name = 'water';
  // ── car ──
  phase: CarPhase = 'dry';
  private phaseT = 0;
  private skips = 0;
  private dryT = 99;
  private skipCool = 0;
  private bubbleT = 0;
  private entered = false;
  private points: THREE.Vector3[] = [];
  private weights: number[] = [];
  private pointsFor = '';
  // ── entries ──
  entries = 0;
  lastEntry: { kind: string; speed: number; mass: number; depth: number } | null = null;
  private wet = new Map<number, number>();
  private time = 0;
  private scanFrame = 0;
  private scanBudget = 0;
  private pruneT = 0;
  private sprays: Spray[] = [];
  private wi = newWaterInfo();
  private wiScan = newWaterInfo();
  private unsubs: (() => void)[] = [];
  private scanFn: (b: RAPIER.RigidBody) => void;
  private bopts: BuoyancyOpts = { float: 1, weights: undefined, info: undefined, drag: 0.9, angDrag: 1.4 };
  private doneT = 0;
  /** ASK-T1-mxrh7snv (Z09-r): perf spans per part (`perf hitches` / `systems` name water.<part>). */
  private span = { car: -1, carQuery: -1, carFloat: -1, warm: -1, sweep: -1, scan: -1, fx: -1 };
  // ── T1 hook (TODO-NOTES) · far arrivals: the first water query at a new place, sliced ──
  /** Next slice of the warm-up (0 sea · 1–9 lake cells · 10 river), -1 = done. */
  private warmStep = -1;
  private warmX = 0;
  private warmZ = 0;
  private warmJob: { cancel(): void } | null = null;
  private warmRi = newRiverInfo();
  /** The car's last ABSOLUTE place (a jump = a teleport) and how long its water step has been waiting there. */
  private carAx = NaN;
  private carAz = NaN;
  private coldT = 0;
  private held = false;
  // ── ASK-T4 E09 · `tide` command: a sea rise eased toward its target (LOCAL centre) ──
  private tide = { x: 0, z: 0, r: 0, h: 0, target: 0, rate: 0, slot: -1, dirty: false };

  constructor(private ctx: GameContext, private cfg: WaterCfg) {
    bindBuoyancy(ctx);
    this.scanFn = (b) => this.scanBody(b);
  }

  init(): void {
    const perf = this.ctx.perf;
    this.span.car = perf.id('water.car');
    this.span.carQuery = perf.id('water.car.query');
    this.span.carFloat = perf.id('water.car.float');
    this.span.warm = perf.id('water.warm');
    this.span.sweep = perf.id('water.sweep');
    this.span.scan = perf.id('water.scan');
    this.span.fx = perf.id('water.fx');
    WATER_HOOK.carFloat = true;
    WATER_HOOK.flyOver = flyOver;
    this.unsubs.push(
      this.ctx.events.on('carReset', () => this.resetCar()),
      // dam-burst river: every big blast (D01 path + the legacy event, deduped by place and time)
      this.ctx.events.on('damage.hit', ({ input }) => {
        if (input.kind === 'explosion') this.lightRing(input.position, input.radius);
        if (input.kind === 'explosion' || input.radius >= this.cfg.surgeRadius * 1.5) this.damBurst(input.position, input.radius);
      }),
      this.ctx.events.on('explosion', (e) => {
        this.lightRing(e.position, e.radius);
        this.damBurst(e.position, e.radius);
      }),
      // liquid-light rings live in LOCAL space
      this.ctx.events.on('originShift', ({ delta }) => {
        shiftWaterRipples(delta.x, delta.z);
        this.tide.x -= delta.x;
        this.tide.z -= delta.z;
      }),
      // arriving at a lake: its name and altitude, once per lake per session
      this.ctx.events.on('waterBody', (e) => {
        if (e.kind !== 'lake' || this.greeted.has(e.id)) return;
        this.greeted.add(e.id);
        this.ctx.events.emit('toast', { text: `🏞️ ${e.name} · lake at ${Math.round(e.level).toLocaleString('en-US')} m` });
      }),
    );
  }
  private greeted = new Set<string>();

  // ─────────────────────────────── T1 hook (TODO-NOTES): cold ground after a far arrival ───────────────────────────────

  /** Water at a LOCAL point; without exact ground data there it takes the coarse height (never routes roads / pads here). */
  private waterInfo(x: number, z: number, out: WaterInfo): WaterInfo | undefined {
    const T = this.ctx.terrain;
    if (!T?.waterInfo) return undefined;
    if (!T.setCoarse || !T.groundCold?.(x, z)) return T.waterInfo(x, z, out);
    T.setCoarse(true);
    try {
      return T.waterInfo(x, z, out);
    } finally {
      T.setCoarse(false);
    }
  }

  /** One slice (ctx.tasks): this region's sea distance, one lake cell, or the river field, into the generators' caches. */
  private warmSlice = (): boolean => {
    const perf = this.ctx.perf;
    const seed = CONFIG.game.seed;
    const k = this.warmStep;
    perf.begin(this.span.warm);
    try {
      if (k === 0) oceanDistanceAbs(this.warmX, this.warmZ, seed);
      else if (k > 0 && k <= 9) {
        const cell = CONFIG.terrain.lake.cell;
        const n = k - 1;
        lakeAtCell(seed, Math.floor(this.warmX / cell) + (n % 3) - 1, Math.floor(this.warmZ / cell) + Math.floor(n / 3) - 1);
      } else if (k === 10) riverAt(this.warmX, this.warmZ, seed, this.warmRi);
      this.warmStep = k >= 0 && k < 10 ? k + 1 : -1;
    } catch (err) {
      this.warmStep = -1; // the car's own query reports what is wrong
      console.warn('[water] warm-up failed', err);
    } finally {
      perf.end(this.span.warm);
    }
    return this.warmStep < 0;
  };

  /**
   * The car's water step waits (true) after a jump until the sliced warm-up is done and the exact ground is under it:
   * its quick natural-ground chunk has no road embankment, so a car on a causeway would start to float. A car well above
   * the quick ground (jumping into a lake right after the arrival) doesn't wait. At most `coldHoldS`; after that the
   * coarse height answers.
   */
  private coldHold(x: number, y: number, z: number, dt: number): boolean {
    const o = this.ctx.origin.offset;
    const ax = x + o.x;
    const az = z + o.z;
    const near = Math.abs(ax - this.carAx) < 500 && Math.abs(az - this.carAz) < 500;
    this.carAx = ax;
    this.carAz = az;
    if (!near) {
      this.resetCar(); // another place: the old swim is over
      this.warmX = ax;
      this.warmZ = az;
      this.warmStep = 0;
      this.warmJob?.cancel();
      this.warmJob = this.ctx.tasks.enqueue('water', this.warmSlice, 1);
    }
    const cold = this.ctx.terrain.groundCold?.(x, z) ?? false;
    if (this.phase !== 'dry' || (this.warmStep < 0 && !cold)) {
      this.coldT = 0;
      return (this.held = false);
    }
    if (this.warmStep < 0 && cold === 'quick') {
      const I = this.waterInfo(x, z, this.wiScan);
      if (I && y > I.ground + 2) return (this.held = false);
    }
    this.coldT += dt;
    return (this.held = this.coldT < this.cfg.coldHoldS);
  }

  /**
   * ASK-T4 B26 liquid light: a blast on (or just above) water sends a ring of light racing across it — only visible
   * where the water glows (BiomeDef.water.glow, at night); a no-op uniform write elsewhere.
   */
  private lightRing(p: THREE.Vector3, radius: number): void {
    // the D01 hit and the legacy event of one blast: one ring
    if (this.time - this.ringT < 0.3 && this.ringAt.distanceToSquared(p) < 30 * 30) return;
    if (this.farFromCamera(p.x, p.z, this.cfg.fxRange)) return; // unseen, and a cold far-region water query
    const I = this.waterInfo(p.x, p.z, this.wiScan);
    if (!I || I.kind === 'none' || p.y > I.level + Math.max(6, radius * 0.6)) return;
    if (onStructure(this.ctx, p)) return; // T7 hook (FR-0026)
    this.ringT = this.time;
    this.ringAt.copy(p);
    addWaterRipple(p.x, p.z, Math.min(3, 0.8 + radius / 14));
  }
  private ringT = -1;
  private ringAt = new THREE.Vector3();

  // ─────────────────────────────── high quality: mist + spray over the rapids near the camera ───────────────────────────────
  private mistT = 0;
  private mistRi = newRiverInfo();
  private mist(dt: number): void {
    const ctx = this.ctx;
    if (ctx.quality.level !== 'high' || !ctx.fx.spraySheet) return;
    this.mistT -= dt;
    if (this.mistT > 0) return;
    this.mistT = 0.1;
    const cam = ctx.engine.camera.position;
    const o = ctx.origin.offset;
    const R = riverAt(cam.x + o.x, cam.z + o.z, CONFIG.game.seed, this.mistRi);
    if (R.d >= 1e9 || R.d > 400) return;
    // a point on the centreline up to ±180 m along the river from the camera's nearest point
    const px = -R.flowZ;
    const pz = R.flowX;
    const s = (Math.random() * 2 - 1) * 180;
    const ax = cam.x + o.x - px * R.across + R.flowX * s;
    const az = cam.z + o.z - pz * R.across + R.flowZ * s;
    const n = noiseFor(CONFIG.game.seed);
    if (gorgeFoam(n, ax, az, R.halfWidth) < 0.5) return;
    const across = (Math.random() * 2 - 1) * R.halfWidth * 0.8;
    _pos.set(ax - o.x + px * across, R.level, az - o.z + pz * across);
    const v = riverSpeed(R.halfWidth);
    _vel.set(R.flowX * v * 2.5, 1.5, R.flowZ * v * 2.5);
    ctx.fx.spraySheet(_pos, _vel, 0.25);
  }

  // ─────────────────────────────── dam-burst river ───────────────────────────────

  private lastBurstT = -99;
  private lastBurst = new THREE.Vector3();
  bursts = 0;

  /** A blast of radius ≥ 40 m on a river: 60 m water column, rain on the banks, a surge rolling downstream. */
  private damBurst(p: THREE.Vector3, radius: number): void {
    const ctx = this.ctx;
    const cfg = this.cfg;
    if (radius < cfg.surgeRadius || !ctx.terrain?.waterInfo || !ctx.terrain.riverSurge) return;
    if (this.time - this.lastBurstT < 0.5 && this.lastBurst.distanceToSquared(p) < 60 * 60) return;
    if (this.farFromCamera(p.x, p.z, this.cfg.fxRange)) return; // ASK-T1-mxrh7snv: nobody there to see it
    let I = ctx.terrain.waterInfo(p.x, p.z, this.wiScan);
    if (I.kind !== 'river') {
      // the blast reaches a river within its radius? (bombs on the bank)
      const r = ctx.terrain.waterInfo(p.x + radius * 0.4, p.z, this.wiScan).kind === 'river' ? 1 : ctx.terrain.waterInfo(p.x - radius * 0.4, p.z, this.wiScan).kind === 'river' ? -1 : 0;
      if (!r) return;
      I = ctx.terrain.waterInfo(p.x + r * radius * 0.4, p.z, this.wiScan);
    }
    if (p.y > I.level + radius * 0.8) return; // an air burst high above the water
    if (onStructure(ctx, p)) return; // T7 hook (FR-0026): a building over the river was hit, not the river
    const level = I.level;
    if (!ctx.terrain.riverSurge(p.x, p.z, cfg.surgeAmp * Math.min(1.6, radius / cfg.surgeRadius), cfg.surgeS)) return;
    this.lastBurstT = this.time;
    this.lastBurst.copy(p);
    this.bursts++;
    // the column: one tall core + a ring curtain falling back as spray on the banks
    const up = Math.sqrt(2 * 9.81 * cfg.columnHeight);
    _pos.set(p.x, level, p.z);
    ctx.fx.splash?.({ position: _pos, velocity: _vel.set(0, up, 0), size: 4 });
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2 + Math.random() * 0.5;
      const rr = radius * 0.35;
      _pos.set(p.x + Math.cos(a) * rr, level, p.z + Math.sin(a) * rr);
      ctx.fx.splash?.({ position: _pos, velocity: _vel.set(Math.cos(a) * 9, up * 0.7, Math.sin(a) * 9), size: 3 });
    }
    // it falls back as rain where the camera is (a short local burst)
    const cam = ctx.engine.camera.position;
    if (len2(cam.x - p.x, cam.z - p.z) < 1500) ctx.env.rainBurst?.(0.9, cfg.rainS);
    ctx.cameraRig.shake(0.6, 0.8);
  }

  /** Surges drag every dynamic body in them downstream and lift it onto the mound (fixed step). */
  private sweep(dt: number): void {
    const surges = this.ctx.terrain?.riverSurges?.();
    if (!surges || !surges.length) return;
    this.sweepDt = dt;
    this.sweepList = surges;
    const perf = this.ctx.perf;
    perf.begin(this.span.sweep);
    this.ctx.physics.world.forEachRigidBody(this.sweepFn);
    perf.end(this.span.sweep);
  }

  /** ASK-T1-mxrh7snv: farther than `range` m (horizontal) from the camera (LOCAL x, z). */
  private farFromCamera(x: number, z: number, range: number): boolean {
    const c = this.ctx.engine.camera.position;
    const dx = x - c.x;
    const dz = z - c.z;
    return dx * dx + dz * dz > range * range;
  }
  private sweepDt = 0;
  private sweepList: readonly import('../../terrain/Rivers').RiverSurge[] = [];
  private sweepFn = (b: RAPIER.RigidBody): void => {
    if (!b.isDynamic()) return;
    const t = b.translation(_t as RAPIER.Vector);
    for (const s of this.sweepList) {
      if (s.amp < 0.15) continue;
      const dx = t.x - s.x;
      const dz = t.z - s.z;
      const d2 = dx * dx + dz * dz;
      const r = s.radius * 1.2;
      if (d2 > r * r) continue;
      const I = this.waterInfo(t.x, t.z, this.wiScan);
      if (!I || I.kind === 'none' || t.y > I.level + s.amp + 2.5) continue;
      const k = (1 - d2 / (r * r)) * Math.min(1, s.amp / this.cfg.surgeAmp);
      const m = Math.min(b.mass(), 60000);
      const lv = b.linvel(_v as RAPIER.Vector);
      const along = lv.x * s.dx + lv.z * s.dz;
      const target = this.cfg.surgePush + s.speed * 0.3;
      const dv = Math.max(0, target - along) * Math.min(1, 2.2 * this.sweepDt) * k;
      const lift = t.y < I.level + s.amp ? Math.max(0, 2.5 - lv.y) * Math.min(1, 3 * this.sweepDt) * k : 0;
      _lv.x = s.dx * dv * m;
      _lv.y = lift * m;
      _lv.z = s.dz * dv * m;
      b.applyImpulse(_lv, true);
      break;
    }
  };

  private resetCar(): void {
    this.coldT = 0;
    this.phase = 'dry';
    this.phaseT = 0;
    this.skips = 0;
    this.entered = false;
    this.dryT = 99;
  }

  // ─────────────────────────────── the car in water ───────────────────────────────

  /** Hull buoys from the chassis box: 4 low corners + 2 high ends; the front carries more (floats nose-up). */
  private carPoints(): boolean {
    const v = this.ctx.vehicle;
    const d = v.visual?.dims;
    const key = d ? `${d.halfExtents.x},${d.halfExtents.y},${d.halfExtents.z},${d.colliderOffset.y}` : 'default';
    if (key === this.pointsFor && this.points.length) return true;
    this.pointsFor = key;
    const hx = d ? d.halfExtents.x : 0.9;
    const hy = d ? d.halfExtents.y : 0.6;
    const hz = d ? d.halfExtents.z : 2.2;
    const oy = d ? d.colliderOffset.y : 0.6;
    const oz = d ? d.colliderOffset.z : 0;
    const nose = this.cfg.noseUp;
    this.points.length = 0;
    this.weights.length = 0;
    for (const sz of [1, -1]) {
      for (const sx of [1, -1]) {
        this.points.push(new THREE.Vector3(sx * hx * 0.8, oy - hy * 0.35, oz + sz * hz * 0.8));
        this.weights.push(sz > 0 ? 1 + nose : 1 - nose);
      }
      this.points.push(new THREE.Vector3(0, oy + hy * 0.4, oz + sz * hz * 0.55));
      this.weights.push(sz > 0 ? 0.8 + nose : 0.8 - nose);
    }
    return true;
  }

  fixedUpdate(dt: number): void {
    this.sweep(dt);
    const perf = this.ctx.perf;
    perf.begin(this.span.car);
    try {
      this.carStep(dt);
    } finally {
      perf.end(this.span.car);
    }
  }

  /** The car's water timeline (fixed step). */
  private carStep(dt: number): void {
    const ctx = this.ctx;
    const v = ctx.vehicle;
    const body = v?.chassis;
    if (this.phase === 'done') {
      // the reset was requested; if no carReset arrives (mode switch, menu), start over after a moment
      if ((this.doneT += dt) > 3) this.resetCar();
      return;
    }
    if (!v?.active || !body || (ctx.game.mode ?? 'car') !== 'car') return;
    const terrain = ctx.terrain;
    if (!terrain?.waterInfo) return;
    const t = body.translation(_t as RAPIER.Vector);
    if (this.coldHold(t.x, t.y, t.z, dt)) return; // T1 hook (TODO-NOTES)
    ctx.perf.begin(this.span.carQuery);
    const I = this.waterInfo(t.x, t.z, this.wi);
    ctx.perf.end(this.span.carQuery);
    if (!I) return;
    const cfg = this.cfg;
    // B08: intact sea ice under the car is ground (the ice tiles carry it; a hole / lead is water again)
    const iced = I.kind !== 'none' && t.y > I.level - 0.3 && !!SEA_ICE.solidAt?.(t.x, t.z);
    const deep = !iced && I.kind !== 'none' && I.depth > CONFIG.world.deepWaterDepth;
    const surf = deep ? I.level + (ctx.env.waveHeightAt?.(t.x, t.z, I.level) ?? 0) : NaN;
    const inWater = deep && t.y < surf + cfg.wetAbove && !(SHELTER.fn && SHELTER.fn(t.x, t.y, t.z) > 0); // T5 hook (T5-N07): dry inside a Sea Tube
    this.skipCool = Math.max(0, this.skipCool - dt);
    if (inWater) this.dryT = 0;
    else this.dryT += dt;
    if (this.phase === 'dry' && this.dryT > 1.5) {
      this.skips = 0;
      this.entered = false;
    }

    if (this.phase === 'dry') {
      if (!inWater || this.skipCool > 0) return;
      const lv = body.linvel(_v as RAPIER.Vector);
      const vh = len2(lv.x, lv.z);
      // a stone skip: fast, shallow angle, skips left
      if (vh > cfg.skipSpeed && -lv.y < vh * cfg.skipSlope && this.skips < cfg.skips) {
        this.skips++;
        this.skipCool = 0.35;
        const keep = cfg.skipKeep;
        _lv.x = lv.x * keep;
        _lv.y = Math.max(cfg.skipUpMin, -lv.y * cfg.skipBounce + cfg.skipUpMin * 0.5);
        _lv.z = lv.z * keep;
        body.setLinvel(_lv, true);
        const w = body.angvel(_w as RAPIER.Vector);
        _w.x = w.x * 0.4;
        _w.y = w.y * 0.6;
        _w.z = w.z * 0.4;
        body.setAngvel(_w, true);
        _pos.set(t.x, I.level, t.z);
        _vel.set(lv.x, lv.y, lv.z);
        ctx.fx.splash?.({ position: _pos, velocity: _vel, size: 2.6 + vh * 0.05 });
        addWaterRipple(t.x, t.z, 0.7 + vh / 90); // liquid light: every skip rings the water
        this.spray(body.handle, vh / 50, 0.35);
        ctx.cameraRig.shake(0.35, 0.35);
        return;
      }
      this.phase = 'float';
      this.phaseT = 0;
      this.bubbleT = 0;
      return;
    }

    // float → sink → reset
    this.phaseT += dt;
    const floatS = cfg.floatS;
    const sinkS = cfg.sinkS;
    if (!inWater && this.dryT > 1.0) {
      // drove / was blown out of the water: back on land
      this.phase = 'dry';
      return;
    }
    let f: number;
    if (this.phase === 'float') {
      const k = Math.min(1, this.phaseT / floatS);
      f = cfg.floatStart + (cfg.floatEnd - cfg.floatStart) * k;
      if (this.phaseT >= floatS) {
        this.phase = 'sink';
        this.phaseT = 0;
      }
    } else {
      const k = Math.min(1, this.phaseT / sinkS);
      f = cfg.floatEnd + (cfg.sinkEnd - cfg.floatEnd) * Math.min(1, k * 2.5);
      if (this.phaseT >= sinkS) {
        this.phase = 'done';
        this.doneT = 0;
        ctx.game.requestReset({ keepScene: true }); // T4 hook (FR-0019)
        return;
      }
    }
    this.carPoints();
    const m = body.mass();
    const o = this.bopts;
    o.float = f;
    o.weights = this.weights;
    o.info = I;
    ctx.perf.begin(this.span.carFloat);
    applyBuoyancy(body, this.points, m / 1000, dt, o);
    ctx.perf.end(this.span.carFloat);
    // bubbles: a few while it floats (air escaping), a stream while it sinks
    this.bubbleT -= dt;
    if (this.bubbleT <= 0) {
      this.bubbleT = this.phase === 'sink' ? 0.12 : 0.45;
      _pos.set(t.x + (Math.random() - 0.5) * 1.6, I.level, t.z + (Math.random() - 0.5) * 2.4);
      ctx.fx.bubbles?.(_pos, this.phase === 'sink' ? 1.4 : 0.7);
    }
  }

  // ─────────────────────────────── entries (every fast dynamic body) ───────────────────────────────

  /** `tide`: ease the sea around LOCAL (x, z) to `height` m over `seconds` (height 0 = back down). Returns the slot. */
  setTide(x: number, z: number, radius: number, height: number, seconds: number): boolean {
    if (!this.ctx.env.setWaterRise) return false;
    const T = this.tide;
    if (height > 0) {
      T.x = x;
      T.z = z;
      T.r = radius;
    }
    T.target = Math.max(0, height);
    T.rate = Math.abs(T.target - T.h) / Math.max(0.1, seconds);
    T.dirty = true;
    return true;
  }

  get tideHeight(): number {
    return this.tide.h;
  }

  private stepTide(dt: number): void {
    const T = this.tide;
    if (T.h === T.target && !T.dirty) return;
    T.dirty = false;
    const step = T.rate * dt;
    T.h = T.h < T.target ? Math.min(T.target, T.h + step) : Math.max(T.target, T.h - step);
    T.slot = this.ctx.env.setWaterRise?.(T.x, T.z, T.r, T.h, T.slot >= 0 ? T.slot : undefined) ?? -1;
    if (T.h <= 0) T.slot = -1;
    // the sea groaning up: a slow rumble while it climbs
    if (T.h < T.target && (this.time % 1.5) < dt) this.ctx.cameraRig.shake(0.02 + Math.min(0.12, T.h * 0.01), 1.2);
  }

  update(dt: number): void {
    this.time += dt;
    const perf = this.ctx.perf;
    perf.begin(this.span.fx);
    stepWaterRipples(dt);
    this.stepTide(dt);
    // continuous sprays (entry walls, the car's rooster tail)
    for (let i = this.sprays.length - 1; i >= 0; i--) {
      const s = this.sprays[i];
      s.left -= dt;
      const b = s.left > 0 ? this.ctx.physics.world.getRigidBody(s.handle) : null;
      if (!b) {
        this.sprays.splice(i, 1);
        continue;
      }
      const t = b.translation(_t as RAPIER.Vector);
      const lv = b.linvel(_v as RAPIER.Vector);
      _pos.set(t.x, this.waterY(t.x, t.z, t.y), t.z);
      _vel.set(lv.x, lv.y, lv.z);
      this.ctx.fx.spraySheet?.(_pos, _vel, s.k);
    }
    this.carShallowSpray();
    this.mist(dt);
    perf.end(this.span.fx);
    if (++this.scanFrame % this.cfg.scanEvery !== 0) return;
    this.scanBudget = this.cfg.scanMax;
    const c = this.ctx.engine.camera.position;
    this.scanCx = c.x;
    this.scanCz = c.z;
    perf.begin(this.span.scan);
    this.ctx.physics.world.forEachActiveRigidBody(this.scanFn);
    perf.end(this.span.scan);
    this.pruneT -= dt;
    if (this.pruneT <= 0) {
      this.pruneT = 2;
      for (const [h, at] of this.wet) if (this.time - at > 5) this.wet.delete(h);
    }
  }

  private waterY(x: number, z: number, fallback: number): number {
    const w = this.ctx.terrain?.waterAt(x, z);
    return w ?? fallback;
  }

  private spray(handle: number, k: number, seconds: number): void {
    if (k <= 0.02) return;
    const old = this.sprays.find((s) => s.handle === handle);
    if (old) {
      old.left = Math.max(old.left, seconds);
      old.k = Math.max(old.k, k);
      return;
    }
    if (this.sprays.length >= 8) return;
    this.sprays.push({ handle, left: seconds, k: Math.min(2.5, k) });
  }

  /** Driving fast through shallow water (wheels wet, < deep): a rooster tail of spray behind the car. */
  private carShallowSpray(): void {
    const v = this.ctx.vehicle;
    const body = v?.chassis;
    if (!v?.active || !body || this.phase !== 'dry' || this.held) return;
    const s = v.state;
    if (s.speedKmh < 40) return;
    const I = this.waterInfo(s.position.x, s.position.z, this.wiScan);
    if (!I || I.kind === 'none' || I.depth < 0.12 || s.position.y > I.level + 1.6) return;
    if (SEA_ICE.solidAt?.(s.position.x, s.position.z)) return; // B08: driving on the sea ice
    _pos.set(s.position.x, I.level, s.position.z);
    this.ctx.fx.spraySheet?.(_pos, s.velocity, Math.min(2, (s.speedKmh / 3.6 / 50) * (0.6 + Math.min(1.5, I.depth))));
  }

  private scanCx = 0;
  private scanCz = 0;

  private scanBody(b: RAPIER.RigidBody): void {
    if (this.scanBudget <= 0 || !b.isDynamic()) return;
    const lv = b.linvel(_v as RAPIER.Vector);
    const sp2 = lv.x * lv.x + lv.y * lv.y + lv.z * lv.z;
    const min = this.cfg.entrySpeed;
    if (sp2 < min * min) return;
    // ASK-T1-mxrh7snv (Z09-r): after a far hop the debris still falling at the old spot is km away, in a region with
    // no colliders / cold caches (waterInfo there = an exact pad + corridor carve, 100s of ms): splashes nobody sees
    const range = this.cfg.scanRange;
    const tp = b.translation(_t as RAPIER.Vector);
    const ddx = tp.x - this.scanCx;
    const ddz = tp.z - this.scanCz;
    if (ddx * ddx + ddz * ddz > range * range) return;
    if (b.numColliders() > 0) {
      const tag = this.ctx.physics.tagOf(b.collider(0).handle);
      if (tag && (tag.kind === 'plane' || tag.kind === 'wreck')) return; // Breakup splashes plane parts itself
    }
    this.scanBudget--;
    const t = b.translation(_t as RAPIER.Vector);
    const I = this.waterInfo(t.x, t.z, this.wiScan);
    if (!I || I.kind === 'none' || I.depth < 0.15) return;
    const surf = I.level + (this.ctx.env.waveHeightAt?.(t.x, t.z, I.level) ?? 0);
    if (t.y > surf + 1.2 || t.y < surf - 4) return;
    if (t.y > I.level - 0.3 && SEA_ICE.solidAt?.(t.x, t.z)) return; // B08: landed on the sea ice, not in the water
    const h = b.handle;
    const last = this.wet.get(h);
    this.wet.set(h, this.time);
    if (last !== undefined && this.time - last < 1.2) return; // still the same entry
    this.entry(b, t.x, t.z, I.level, lv, I.depth, I.kind as 'sea' | 'lake' | 'river');
  }

  private entry(b: RAPIER.RigidBody, x: number, z: number, level: number, lv: { x: number; y: number; z: number }, depth: number, kind: 'sea' | 'lake' | 'river'): void {
    const ctx = this.ctx;
    const mass = b.mass();
    const speed = len3(lv.x, lv.y, lv.z);
    this.entries++;
    this.lastEntry = { kind, speed: Math.round(speed), mass: Math.round(mass), depth: Math.round(depth * 10) / 10 };
    const position = new THREE.Vector3(x, level, z);
    const velocity = new THREE.Vector3(lv.x, lv.y, lv.z);
    ctx.events.emit('waterEntry', { position, velocity, mass, depth, kind });
    const size = Math.min(14, Math.max(0.6, Math.cbrt(Math.max(1, mass)) * 0.35));
    addWaterRipple(x, z, size * 0.28 * Math.min(1.6, 0.5 + speed / 40)); // a ring of light where glowing water is hit
    ctx.fx.splash?.({ position: _pos.copy(position), velocity: _vel.copy(velocity), size });
    if (depth < this.cfg.sprayDepth) this.spray(b.handle, speed / 50, 0.45);
  }

  dispose(): void {
    if (this.tide.slot >= 0) this.ctx.env.setWaterRise?.(0, 0, 0, 0, this.tide.slot);
    this.warmJob?.cancel();
    WATER_HOOK.carFloat = false;
    WATER_HOOK.flyOver = null;
    bindBuoyancy(null);
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
    clearWaterRipples();
    this.sprays.length = 0;
    this.wet.clear();
  }
}
