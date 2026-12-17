import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { playerPose } from '../../game/coreCommands';
import type { SkyOverrideHandle } from '../../world/env/skyOverride';
import { setSkyWeight } from '../meteors/skies';
import { groundAt } from '../meteors/util';
import { nearestRoad, roadDir } from '../chaos/place';
import type { RoadHit } from '../chaos/types';
import type { Handoff } from '../../game/registry';
import { CloudRenderer, type CloudView } from './Cloud';
import { HAIL_NAMES, INTENSITIES, SC, type Intensity, type IntensityCfg, type SteerMode } from './config';
import { Downbursts } from './Downburst';
import { Hail } from './Hail';
import { Ride } from './Ride';
import { SupercellSound } from './sound';
import './sky';

/**
 * T4-N01 · Supercell: ONE city-sized thunderstorm that drifts across the world (forming → mature → dissipating),
 * steered toward a point, wandering, following the roads or hunting the player. Position / heading are ABSOLUTE
 * (floating-origin safe without a handler); everything drawn is written in LOCAL coordinates each frame.
 * Owns the cloud look (Cloud.ts), hail (Hail.ts), downbursts (Downburst.ts), the hailstone ride (Ride.ts), its sound,
 * the core lightning + bolts from the blue (E03 `strike`), tornadogenesis (F07 `spawn / steer / end`) and the W07
 * `supercell` sky weighted by the camera's distance to the core.
 */

declare module '../../core/events' {
  interface GameEvents {
    /** The supercell formed / matured / dropped a tornado / rained out. position LOCAL (REUSED). */
    supercell: { state: 'form' | 'mature' | 'tornado' | 'downburst' | 'boulder' | 'ride' | 'cycle' | 'end'; position: THREE.Vector3; intensity: Intensity };
  }
}

export interface SupercellSpawn {
  intensity?: Intensity;
  /** LOCAL point it moves toward (it forms SC.formDist upwind of it). */
  at: THREE.Vector3;
  mode?: SteerMode;
  /** Travel heading (rad, yaw convention); default: with the wind, else random. */
  yaw?: number;
  /** Form right on top of `at` instead of upwind. */
  over?: boolean;
  /** Form this far (m) upwind instead of SC.formDist. */
  back?: number;
  source?: string;
}

export interface SupercellStatus {
  active: boolean;
  intensity?: Intensity;
  phase?: string;
  x?: number;
  z?: number;
  heading?: number;
  speed?: number;
  mode?: SteerMode;
  age?: number;
  left?: number | null;
  k?: number;
  distance?: number;
  underCore?: number;
  inflow?: boolean;
  hail?: string;
  hailForced?: string | null;
  boulders?: number;
  downbursts?: number;
  tornado?: number | null;
  tornadoes?: number;
  cycle?: number;
  ride?: string;
  strikes?: number;
}

declare module '../../game/features' {
  interface FeatureMap {
    supercell: Supercell;
  }
}

const rnd = (a: number, b: number): number => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);
const smooth = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _ev = new THREE.Vector3();
const _rp = new THREE.Vector3();
const _rd = new THREE.Vector3();
const _hit = { graph: null, edge: null, seg: 0, t: 0, highway: false } as unknown as RoadHit;
const _h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: false };
/** Updraft points per wall-cloud cycle: [right of the track, forward] × core radius. */
const CYCLES: readonly (readonly [number, number])[] = [
  [0.45, -0.2],
  [0.6, 0.14],
  [0.38, 0.4],
];
const CV: CloudView = {
  x: 0, y: 0, z: 0, R: 0, A: 0, base: 0, top: 0, hx: 0, hz: 1, ax: 0, az: 1, k: 0, fade: 1, green: 0, dark: 0,
  wx: 0, wz: 0, wy: 0, wr: 0, wBottom: 300, funnel: 0, spin: 0.05, wallK: 1,
};

export class Supercell implements FeatureSystem {
  readonly name = 'supercell';
  readonly cloud: CloudRenderer;
  readonly hail: Hail;
  readonly bursts: Downbursts;
  readonly ride: Ride;
  readonly sound: SupercellSound;
  // ── the storm (ABSOLUTE x/z) ──
  active = false;
  intensity: Intensity = 'severe';
  ax = 0;
  az = 0;
  hx = 0;
  hz = 1;
  speed = 18;
  mode: SteerMode = 'target';
  private tAx = 0;
  private tAz = 0;
  age = 0;
  life = 540;
  phase: 'forming' | 'mature' | 'dissipating' = 'forming';
  /** Growth 0..1 and the rain-out fade 1..0. */
  k = 0;
  fade = 1;
  /** Hail stage forced from the god menu / command (null = by intensity and distance). */
  hailForced: number | null = null;
  /** Ground height under the core (refreshed 1 Hz), at the wall cloud. */
  groundY = 0;
  private wallGround = 0;
  private groundT = 0;
  private roadT = 0;
  private roadAx = NaN;
  private roadAz = NaN;
  private wanderTurn = 0;
  clock = 0;
  // ── lightning ──
  private coreBoltT = 2;
  private blueT = 10;
  private crawlT = 4;
  strikes = 0;
  // ── tornado ──
  private tornadoT = 90;
  /** Wall-cloud lowering 0..1 (−1 = not lowering). */
  private lowerK = -1;
  private tornadoId = -1;
  tornadoes = 0;
  private steerT = 0;
  // ── cyclic wall clouds (T4-N01-b): the old one occludes, a new updraft forms further along the flank ──
  /** Wall-cloud cycle (0 = the first updraft point, CYCLES[cycle % n] = its offset). */
  cycle = 0;
  /** Occlusion timer (s, −1 = none) and the wall cloud's visible weight 0..1. */
  private occT = -1;
  private wallK = 1;
  /** ABSOLUTE point of the occluding (old) wall cloud: the rain wraps round it while it dies. */
  private occAx = 0;
  private occAz = 0;
  // ── ride trigger ──
  private buffetT = 0;
  private rideCool = 0;
  // ── sky ──
  private skyH: SkyOverrideHandle | null = null;
  private offs: (() => void)[] = [];
  lastText = '';
  /** Last spawn (U / god "again"). */
  lastSpawn: { intensity: Intensity; mode: SteerMode } = { intensity: 'severe', mode: 'target' };

  constructor(readonly ctx: GameContext) {
    this.cloud = new CloudRenderer(ctx);
    this.hail = new Hail(ctx, this);
    this.bursts = new Downbursts(ctx, this);
    this.ride = new Ride(ctx, this);
    this.sound = new SupercellSound(ctx);
  }

  init(): void {
    const { ctx } = this;
    this.cloud.init();
    this.hail.init();
    this.bursts.init();
    this.ride.init();
    this.offs.push(
      ctx.events.on('qualityChanged', () => {
        this.cloud.requality();
        this.hail.requality();
      }),
      ctx.events.on('originShift', (e) => {
        this.hail.shift(e.delta.x, e.delta.z);
        this.ride.shift(e.delta.x, e.delta.z);
      }),
      ctx.events.on('physicsBudget.cleanup', () => this.hail.cleanup()),
      // R / teleports during the ride: let go at once (the reset places the car)
      ctx.events.on('carReset', () => {
        if (this.ride.busy && this.ride.phase !== 'impact') this.ride.abort();
        this.hail.fixLamps();
      }),
    );
  }

  warmup(): void {
    try {
      warmMaterials(this.ctx, [
        ...this.cloud.materials.map((m, i) => ({ material: m, geometry: [this.cloud.tower, this.cloud.shelf, this.cloud.wall, this.cloud.shafts][i].geometry })),
        ...this.hail.warmList(),
        ...this.bursts.warmList(),
        ...this.ride.warmList(),
      ]);
    } catch (err) {
      reportError('[supercell] warm-up failed', err);
    }
  }

  cfg(): IntensityCfg {
    return SC.sizes[this.intensity] ?? SC.sizes.severe;
  }

  /** Core radius now (m). */
  get R(): number {
    return this.cfg().core * (0.55 + 0.45 * this.k);
  }

  // ─────────────────────────────── API ───────────────────────────────
  spawn(o: SupercellSpawn): string {
    const { ctx } = this;
    const intensity: Intensity = INTENSITIES.includes(o.intensity as Intensity) ? (o.intensity as Intensity) : 'severe';
    const was = this.active;
    if (!was) this.hail.reset();
    this.intensity = intensity;
    const c = this.cfg();
    const off = ctx.origin.offset;
    let yaw = o.yaw;
    if (yaw === undefined || !Number.isFinite(yaw)) {
      const w = ctx.env.wind;
      yaw = w && w.x * w.x + w.z * w.z > 1 ? Math.atan2(w.x, w.z) + rnd(-0.5, 0.5) : Math.random() * Math.PI * 2;
    }
    this.hx = Math.sin(yaw);
    this.hz = Math.cos(yaw);
    const back = o.over ? 0 : o.back !== undefined && Number.isFinite(o.back) ? Math.max(0, o.back) : SC.formDist;
    this.tAx = o.at.x + off.x;
    this.tAz = o.at.z + off.z;
    this.ax = this.tAx - this.hx * back;
    this.az = this.tAz - this.hz * back;
    this.speed = c.speed;
    this.mode = o.mode ?? 'target';
    this.age = 0;
    this.life = this.mode === 'hunt' ? Infinity : c.life;
    this.phase = 'forming';
    this.k = was ? Math.min(this.k, 0.6) : 0;
    this.fade = 1;
    this.groundT = 0;
    this.roadT = 0;
    this.roadAx = NaN;
    this.coreBoltT = rnd(4, 8);
    this.blueT = rnd(10, 20);
    this.tornadoT = c.tornado ? rnd(SC.tornadoAfter[0], SC.tornadoAfter[1]) : Infinity;
    this.lowerK = -1;
    if (this.tornadoId >= 0) ctx.features.tornado?.end(this.tornadoId);
    this.tornadoId = -1;
    this.tornadoes = 0;
    this.cycle = 0;
    this.occT = -1;
    this.wallK = 1;
    this.active = true;
    this.lastSpawn = { intensity, mode: this.mode };
    this.bursts.restart();
    this.refreshGround();
    this.emit('form');
    this.lastText = `${intensity} supercell forming ${o.over ? 'overhead' : `${(back / 1000).toFixed(1)} km upwind`}, moving ${compass(yaw)} at ${c.speed} m/s (${this.mode}) · core ${c.core / 1000} km, anvil ${c.anvil / 1000} km, tops ${c.top / 1000} km`;
    return this.lastText;
  }

  /** Rain out over SC.rainOutS (now = gone at once). */
  end(now = false): boolean {
    if (!this.active) return false;
    if (now) {
      this.finish();
      return true;
    }
    if (this.phase !== 'dissipating') {
      this.phase = 'dissipating';
      this.life = this.age;
    }
    if (this.tornadoId >= 0) this.ctx.features.tornado?.end(this.tornadoId);
    return true;
  }

  setMode(m: SteerMode): void {
    this.mode = m;
    if (m === 'hunt') this.life = Infinity;
    else if (!Number.isFinite(this.life)) this.life = this.age + this.cfg().life;
    this.roadT = 0;
    this.lastSpawn.mode = m;
  }

  /** Point it at an ABSOLUTE spot (mode 'target'). */
  steerTo(ax: number, az: number): void {
    this.tAx = ax;
    this.tAz = az;
    this.mode = 'target';
  }

  /** Hail stage forced (0 pea … 3 boulder), null = natural. */
  setHail(stage: number | null): void {
    this.hailForced = stage === null || !Number.isFinite(stage) ? null : clamp(Math.round(stage), 0, 3);
  }

  /** Drop a tornado now (lowers the wall cloud first unless `instant`). */
  tornado(instant = false): string {
    if (!this.active) return 'error: no supercell (spawn one first: supercell severe here)';
    if (!this.ctx.features.tornado) return 'error: tornadoes are off (?no=tornado)';
    if (this.tornadoId >= 0 && this.ctx.features.tornado.positionOf(this.tornadoId, _p)) return 'a tornado is already on the ground under the wall cloud';
    this.k = Math.max(this.k, 0.7);
    this.occT = -1;
    if (instant) this.dropTornado();
    else this.lowerK = Math.max(0, this.lowerK);
    return instant ? 'a tornado drops out of the wall cloud' : `the wall cloud lowers and spins up: tornado in ${SC.wallLowerS} s`;
  }

  /** 0..1: how deep (LOCAL) x/z is under the hail core. */
  coreAt(x: number, z: number): number {
    if (!this.active) return 0;
    const off = this.ctx.origin.offset;
    const dx = x + off.x - this.ax, dz = z + off.z - this.az;
    const d = Math.sqrt(dx * dx + dz * dz);
    const R = this.R;
    return (1 - smooth(0.55 * R, 1.05 * R, d)) * this.k * this.fade;
  }

  /** Hail stage (0..3, fractional) at LOCAL x/z, −1 = no hail. */
  stageAt(x: number, z: number): number {
    const c = this.coreAt(x, z);
    if (c < 0.05) return -1;
    if (this.hailForced !== null) return this.hailForced;
    const off = this.ctx.origin.offset;
    const dx = x + off.x - this.ax, dz = z + off.z - this.az;
    const d = Math.sqrt(dx * dx + dz * dz);
    const R = this.R;
    const t = clamp((1.05 * R - d) / (0.75 * R), 0, 1);
    return this.cfg().hail * t * Math.min(1, this.k * 1.2);
  }

  /** Updraft / wall-cloud point (LOCAL x/z into out). */
  updraft(out: THREE.Vector3): THREE.Vector3 {
    const off = this.ctx.origin.offset;
    const R = this.R;
    // right flank, slightly to the rear (right = (−hz, hx)); every cycle a new updraft further along the gust front
    const c = CYCLES[this.cycle % CYCLES.length];
    const rt = c[0] * R, fw = c[1] * R;
    return out.set(this.ax - off.x - this.hz * rt + this.hx * fw, this.wallGround, this.az - off.z + this.hx * rt + this.hz * fw);
  }

  /** LOCAL x/z inside the inflow band (a 1 km arc ahead of the core). */
  inInflow(x: number, z: number): boolean {
    if (!this.active || this.k < 0.5 || this.phase === 'dissipating') return false;
    const off = this.ctx.origin.offset;
    const dx = x + off.x - this.ax, dz = z + off.z - this.az;
    const d = Math.sqrt(dx * dx + dz * dz);
    const R = this.R;
    if (d < R || d > R + SC.inflowWidth) return false;
    return (dx * this.hx + dz * this.hz) / Math.max(1, d) > 0.2;
  }

  status(): SupercellStatus {
    if (!this.active) return { active: false, ride: this.ride.phase };
    const me = playerPose(this.ctx);
    const off = this.ctx.origin.offset;
    const st = this.stageAt(me.position.x, me.position.z);
    const tp = this.tornadoId >= 0 && this.ctx.features.tornado?.positionOf(this.tornadoId, _p) ? this.tornadoId : null;
    return {
      active: true,
      intensity: this.intensity,
      phase: this.lowerK >= 0 ? 'tornadic (wall cloud lowering)' : tp !== null ? 'tornadic' : this.occT >= 0 ? 'cycling (wall cloud occluding)' : this.phase,
      x: Math.round(this.ax),
      z: Math.round(this.az),
      heading: Math.round(((Math.atan2(this.hx, -this.hz) * 180) / Math.PI + 360) % 360),
      speed: Math.round(this.speed),
      mode: this.mode,
      age: Math.round(this.age),
      left: Number.isFinite(this.life) ? Math.max(0, Math.round(this.life - this.age)) : null,
      k: Math.round(this.k * 100) / 100,
      distance: Math.round(Math.sqrt((me.position.x + off.x - this.ax) ** 2 + (me.position.z + off.z - this.az) ** 2)),
      underCore: Math.round(this.coreAt(me.position.x, me.position.z) * 100) / 100,
      inflow: this.inInflow(me.position.x, me.position.z),
      hail: st < 0 ? 'none here' : HAIL_NAMES[Math.min(3, Math.floor(st + 0.001))],
      hailForced: this.hailForced === null ? null : HAIL_NAMES[this.hailForced],
      boulders: this.hail.boulderCount,
      downbursts: this.bursts.count,
      tornado: tp,
      tornadoes: this.tornadoes,
      cycle: this.cycle,
      ride: this.ride.phase,
      strikes: this.strikes,
    };
  }

  // ─────────────────────────────── loop ───────────────────────────────
  fixedUpdate(dt: number): void {
    if (this.bursts.count) this.bursts.fixedUpdate(dt);
    this.ride.fixedUpdate(dt);
  }

  postStep(dt: number): void {
    if (this.active || this.hail.boulderCount) this.hail.postStep(dt);
  }

  update(dt: number): void {
    const { ctx } = this;
    this.ride.update(dt);
    if (!this.active) {
      this.hail.idle(dt);
      if (this.bursts.count) this.bursts.update(dt);
      this.sound.update(0, 0, 0, dt);
      this.sky(0);
      return;
    }
    try {
      this.clock = (this.clock + dt) % 3600;
      this.age += dt;
      this.lifecycle(dt);
      if (!this.active) return;
      this.move(dt);
      this.lightning(dt);
      this.tornadoTick(dt);
      this.inflowTick(dt);
    } catch (err) {
      reportError('[supercell] storm update failed', err);
    }
    const off = ctx.origin.offset;
    const lx = this.ax - off.x, lz = this.az - off.z;
    const cam = ctx.engine.camera.position;
    const dCam = Math.sqrt((cam.x - lx) ** 2 + (cam.z - lz) ** 2);
    const R = this.R;
    this.draw(lx, lz, dt);
    this.hail.update(dt);
    this.bursts.update(dt);
    // sky: full under the core, gone ~2 R out
    const w = SC.skyWeight * (1 - smooth(SC.skyIn * R, SC.skyOut * R, dCam)) * this.k * this.fade;
    this.sky(this.ride.phase === 'top' || this.ride.phase === 'pop' || this.ride.phase === 'fall' ? 0 : w);
    // sound: the far rumble, the eerie hush at the edge, the hail rattle under the core
    const me = playerPose(ctx);
    this.sound.update(clamp(1 - dCam / 30000, 0, 1) * this.k * this.fade, this.coreAt(cam.x, cam.z), Math.max(0, this.stageAt(me.position.x, me.position.z)), dt);
  }

  private lifecycle(dt: number): void {
    const c = this.cfg();
    if (this.phase === 'forming') {
      this.k = Math.min(1, this.k + dt / SC.formS);
      if (this.k >= 1) {
        this.phase = 'mature';
        this.emit('mature');
      }
    } else if (this.phase === 'mature') {
      if (this.age >= this.life) {
        this.phase = 'dissipating';
        if (this.tornadoId >= 0) this.ctx.features.tornado?.end(this.tornadoId);
      }
    } else {
      this.fade = Math.max(0, this.fade - dt / SC.rainOutS);
      if (this.fade <= 0) this.finish();
    }
    void c;
  }

  private refreshGround(): void {
    const off = this.ctx.origin.offset;
    this.groundY = groundAt(this.ctx, this.ax - off.x, this.az - off.z);
    this.updraft(_q);
    this.wallGround = groundAt(this.ctx, _q.x, _q.z);
  }

  private move(dt: number): void {
    const { ctx } = this;
    const off = ctx.origin.offset;
    this.groundT -= dt;
    if (this.groundT <= 0) {
      this.groundT = 1;
      this.refreshGround();
    }
    // goal direction (ABSOLUTE)
    let gx = NaN, gz = NaN;
    let speed = this.cfg().speed;
    const R = this.R;
    if (this.mode === 'target') {
      gx = this.tAx - this.ax;
      gz = this.tAz - this.az;
      if (gx * gx + gz * gz < 250 * 250) {
        this.mode = 'wander';
        gx = gz = NaN;
      }
    } else if (this.mode === 'hunt') {
      const me = playerPose(ctx);
      const px = me.position.x + off.x, pz = me.position.z + off.z;
      const dx = px - this.ax, dz = pz - this.az;
      const d = Math.sqrt(dx * dx + dz * dz);
      // lead the target (60 s), but never closer than 0.4 R unless you drive into it
      const lead = Math.min(SC.huntLead, d / Math.max(5, speed + 1));
      gx = px + me.velocity.x * lead - this.ax;
      gz = pz + me.velocity.z * lead - this.az;
      const park = SC.huntPark * R;
      speed *= clamp((d - park) / Math.max(1, park), 0.1, 1.4);
    } else if (this.mode === 'road') {
      this.roadT -= dt;
      if (this.roadT <= 0) {
        this.roadT = 1;
        const ahead = SC.roadAhead;
        const lx = this.ax - off.x + this.hx * ahead, lz = this.az - off.z + this.hz * ahead;
        const d = nearestRoad(ctx, lx, lz, SC.roadSearch, 'road', _hit, _rp);
        if (Number.isFinite(d)) {
          roadDir(_hit, _rd);
          const sgn = _rd.x * this.hx + _rd.z * this.hz >= 0 ? 1 : -1;
          this.roadAx = _rp.x + off.x + _rd.x * sgn * 800;
          this.roadAz = _rp.z + off.z + _rd.z * sgn * 800;
        } else this.roadAx = NaN;
      }
      if (Number.isFinite(this.roadAx)) {
        gx = this.roadAx - this.ax;
        gz = this.roadAz - this.az;
      }
    }
    const turnMax = ((Number.isFinite(gx) ? SC.steerTurn : SC.wanderTurn) * Math.PI) / 180;
    let turn: number;
    if (Number.isFinite(gx) && gx * gx + gz * gz > 1) {
      const want = Math.atan2(gx, gz);
      const cur = Math.atan2(this.hx, this.hz);
      let dd = want - cur;
      while (dd > Math.PI) dd -= Math.PI * 2;
      while (dd < -Math.PI) dd += Math.PI * 2;
      turn = clamp(dd * 0.5, -turnMax, turnMax);
    } else {
      // wander: a slow random walk of the turn rate
      this.wanderTurn = clamp(this.wanderTurn + (Math.random() - 0.5) * turnMax * dt * 2, -turnMax, turnMax);
      turn = this.wanderTurn;
    }
    const yaw = Math.atan2(this.hx, this.hz) + turn * dt;
    this.hx = Math.sin(yaw);
    this.hz = Math.cos(yaw);
    this.speed += (speed - this.speed) * Math.min(1, dt * 0.3);
    const v = this.speed * (0.4 + 0.6 * this.k);
    this.ax += this.hx * v * dt;
    this.az += this.hz * v * dt;
  }

  private draw(lx: number, lz: number, dt: number): void {
    const c = this.cfg();
    const v = CV;
    v.x = lx;
    v.y = this.groundY;
    v.z = lz;
    v.R = this.R;
    v.A = c.anvil;
    v.base = SC.base;
    v.top = c.top;
    v.hx = this.hx;
    v.hz = this.hz;
    // the anvil spreads ahead of the storm, bent by the upper wind
    const w = this.ctx.env.wind;
    let ax = this.hx * 2 + (w ? w.x * 0.05 : 0), az = this.hz * 2 + (w ? w.z * 0.05 : 0);
    const al = Math.sqrt(ax * ax + az * az) || 1;
    ax /= al;
    az /= al;
    v.ax = ax;
    v.az = az;
    v.k = this.k;
    v.fade = this.fade;
    v.green = 0.8 * this.k;
    v.dark = 0.5;
    this.updraft(_q);
    v.wx = _q.x;
    v.wz = _q.z;
    v.wy = this.wallGround;
    v.wr = clamp(0.22 * this.R, 350, 800) * (0.55 + 0.45 * this.wallK);
    v.wallK = this.wallK;
    const lower = this.lowerK >= 0 ? smooth(0, 1, this.lowerK) : 0;
    const hasTw = this.tornadoId >= 0;
    const bottom = hasTw ? 380 : 300 - 140 * lower;
    v.wBottom = SC.base - (SC.base - bottom) * (0.2 + 0.8 * this.wallK);
    v.funnel = hasTw ? 0 : 0.75 * lower;
    v.spin = 0.04 + 0.25 * lower + (hasTw ? 0.15 : 0);
    this.cloud.draw(v, this.clock, dt);
    // shafts: 3 in the core (the first = the green hail core), slot 3 = the downburst (Downbursts writes it)
    const R = this.R;
    for (let i = 0; i < 3; i++) {
      const a = this.clock * 0.01 + i * 2.1;
      const A = this.cloud.shaftA[i], B = this.cloud.shaftB[i];
      const r = i === 0 ? 0.1 * R : 0.42 * R;
      A.set(lx + Math.sin(a) * r, lz + Math.cos(a) * r, (i === 0 ? 0.55 : 0.4) * R, 0.62 * this.k * this.fade);
      B.set(this.groundY + SC.base, this.groundY - 5, i === 0 ? 1 : 0.35, 0.35);
    }
    // occlusion: the rear-flank rain wraps round the dying wall cloud (shaft 2 moves onto it)
    if (this.occT >= 0) {
      const off = this.ctx.origin.offset;
      const w = Math.sin(Math.min(1, this.occT / (SC.occludeS + SC.reformS)) * Math.PI);
      const A = this.cloud.shaftA[2], B = this.cloud.shaftB[2];
      A.set(this.occAx - off.x, this.occAz - off.z, 0.18 * R + 300, Math.max(A.w, 0.85 * w * this.fade));
      B.set(this.groundY + SC.base * 0.8, this.groundY - 5, 0.5, 0.75);
    }
  }

  // ─────────────────────────────── lightning ───────────────────────────────
  private lightning(dt: number): void {
    if (this.k < 0.45) return;
    const { ctx } = this;
    const ss = ctx.features.stormstrike;
    const off = ctx.origin.offset;
    const lx = this.ax - off.x, lz = this.az - off.z;
    const cam = ctx.engine.camera.position;
    const dCam = Math.sqrt((cam.x - lx) ** 2 + (cam.z - lz) ** 2);
    const c = this.cfg();
    const R = this.R;
    this.coreBoltT -= dt;
    if (this.coreBoltT <= 0) {
      this.coreBoltT = rnd(SC.coreBoltEvery[0], SC.coreBoltEvery[1]) / Math.max(0.3, this.fade);
      // inner flash (always) + a real strike in the core when anyone can see it
      this.cloud.flash(Math.random(), rnd(0.15, 0.7), rnd(0.03, 0.12), rnd(0.6, 1.2));
      if (ss && dCam < 40000) {
        const a = Math.random() * Math.PI * 2, r = Math.sqrt(Math.random()) * 0.75 * R;
        _p.set(lx + Math.sin(a) * r, 0, lz + Math.cos(a) * r);
        _p.y = groundAt(ctx, _p.x, _p.z);
        _q.set(_p.x + rnd(-300, 300), this.groundY + SC.base, _p.z + rnd(-300, 300));
        try {
          if (ss.strike({ from: _q, to: _p, source: 'supercell', crawler: Math.random() < 0.25 })) this.strikes++;
        } catch (err) {
          reportError('[supercell] strike failed', err);
        }
      } else ctx.env.addFlash?.(0.12 * clamp(1 - dCam / 60000, 0, 1), 0.3);
    }
    // bolts from the blue: from the anvil edge to the ground 8–15 km from the core
    this.blueT -= dt;
    if (this.blueT <= 0 && ss) {
      this.blueT = SC.blueBoltEvery * rnd(0.7, 1.3);
      const me = playerPose(ctx);
      const pdx = me.position.x - lx, pdz = me.position.z - lz;
      const pd = Math.sqrt(pdx * pdx + pdz * pdz);
      let ux: number, uz: number, d: number;
      if (pd > 7000 && pd < 16000) {
        // you are in the bolt-from-the-blue ring: it comes for you
        ux = pdx / pd;
        uz = pdz / pd;
        d = pd + rnd(-500, 500);
      } else {
        const a = Math.random() * Math.PI * 2;
        ux = Math.sin(a);
        uz = Math.cos(a);
        d = rnd(8000, 15000);
      }
      if (d < c.anvil * 1.4 || pd > 7000) {
        _p.set(lx + ux * d + rnd(-200, 200), 0, lz + uz * d + rnd(-200, 200));
        if (Math.sqrt((_p.x - cam.x) ** 2 + (_p.z - cam.z) ** 2) < 25000) {
          _p.y = groundAt(ctx, _p.x, _p.z);
          const back = Math.min(d * 0.55, 6000);
          _q.set(_p.x - ux * back, this.groundY + c.top * 0.72, _p.z - uz * back);
          try {
            if (ss.strike({ from: _q, to: _p, source: 'supercell.blue', superbolt: Math.random() < 0.3 })) this.strikes++;
          } catch (err) {
            reportError('[supercell] bolt from the blue failed', err);
          }
        }
      }
    }
    // anvil crawlers: horizontal bolts under the anvil (visual only)
    this.crawlT -= dt;
    if (this.crawlT <= 0 && ss && dCam < 45000) {
      this.crawlT = SC.crawlerEvery * rnd(0.5, 1.5);
      const a = Math.random() * Math.PI * 2;
      const r0 = rnd(0.3, 0.8) * c.anvil;
      const h = this.groundY + SC.base + (c.top - SC.base) * 0.74;
      _p.set(lx + Math.sin(a) * r0, h, lz + Math.cos(a) * r0);
      const b = a + rnd(0.2, 0.6);
      _q.set(lx + Math.sin(b) * r0 * rnd(0.7, 1.1), h - rnd(0, 300), lz + Math.cos(b) * r0 * rnd(0.7, 1.1));
      try {
        ss.arc(_p, _q, rnd(3, 6), rnd(0.3, 0.5));
        ctx.env.addFlash?.(0.15 * clamp(1 - dCam / 40000, 0, 1), 0.35);
      } catch (err) {
        reportError('[supercell] crawler failed', err);
      }
    }
  }

  // ─────────────────────────────── tornado ───────────────────────────────
  private tornadoTick(dt: number): void {
    const tw = this.ctx.features.tornado;
    const c = this.cfg();
    this.cycleTick(dt);
    if (!tw) return;
    if (this.tornadoId >= 0) {
      if (!tw.positionOf(this.tornadoId, _p)) {
        // roped out: a cyclic storm occludes the old wall cloud and builds another at a new updraft point
        this.tornadoId = -1;
        this.tornadoT = this.tornadoes < c.tornadoes && this.phase === 'mature' ? rnd(35, 60) : Infinity;
        this.lowerK = -1;
        if (this.phase === 'mature') this.occlude();
        return;
      }
      this.steerT -= dt;
      if (this.steerT <= 0) {
        this.steerT = 1;
        const off = this.ctx.origin.offset;
        this.updraft(_q);
        tw.steer(_q.x + off.x + this.hx * 300, _q.z + off.z + this.hz * 300, this.tornadoId);
      }
      return;
    }
    if (this.lowerK >= 0) {
      this.lowerK += dt / SC.wallLowerS;
      if (this.lowerK >= 1) this.dropTornado();
      return;
    }
    if (this.phase !== 'mature' || !c.tornado || this.occT >= 0) return;
    this.tornadoT -= dt;
    if (this.tornadoT <= 0) this.lowerK = 0;
  }

  /** Start a wall-cloud cycle: the old one wraps up in rain and dies, a new one grows at the next updraft point. */
  occlude(): string {
    if (!this.active) return 'error: no supercell';
    if (this.occT >= 0) return 'the wall cloud is already cycling';
    if (this.tornadoId >= 0) this.ctx.features.tornado?.end(this.tornadoId);
    this.tornadoId = -1;
    this.lowerK = -1;
    const off = this.ctx.origin.offset;
    this.updraft(_q);
    this.occAx = _q.x + off.x;
    this.occAz = _q.z + off.z;
    this.occT = 0;
    const c0 = CYCLES[this.cycle % CYCLES.length], c1 = CYCLES[(this.cycle + 1) % CYCLES.length];
    const km = (Math.sqrt((c1[0] - c0[0]) ** 2 + (c1[1] - c0[1]) ** 2) * this.R) / 1000;
    return `the wall cloud occludes (rain wraps round it): a new one builds ${km.toFixed(1)} km away along the flank in ${SC.occludeS + SC.reformS} s`;
  }

  private cycleTick(dt: number): void {
    if (this.occT < 0) {
      this.wallK = Math.min(1, this.wallK + dt / 4);
      return;
    }
    const t0 = this.occT;
    this.occT += dt;
    if (this.occT < SC.occludeS) {
      this.wallK = 1 - smooth(0, SC.occludeS, this.occT);
      return;
    }
    if (t0 < SC.occludeS) {
      // the jump: the next updraft point (the old cloud is gone, nothing pops)
      this.cycle++;
      this.refreshGround();
      const me = playerPose(this.ctx);
      this.updraft(_q);
      const d = Math.sqrt((me.position.x - _q.x) ** 2 + (me.position.z - _q.z) ** 2);
      if (d < 12000) this.ctx.events.emit('toast', { text: `🌀 A new wall cloud is forming ${(d / 1000).toFixed(1)} km away: the storm is cycling`, ms: 2400 });
      this.emit('cycle', _q);
    }
    this.wallK = smooth(SC.occludeS, SC.occludeS + SC.reformS, this.occT);
    if (this.occT >= SC.occludeS + SC.reformS) {
      this.occT = -1;
      this.wallK = 1;
    }
  }

  private dropTornado(): void {
    const tw = this.ctx.features.tornado;
    this.lowerK = -1;
    if (!tw) return;
    const c = this.cfg();
    this.updraft(_p);
    _p.y = groundAt(this.ctx, _p.x, _p.z);
    this.tornadoId = tw.spawn({ at: _p, size: c.tornado ?? 'big', yaw: Math.atan2(this.hx, this.hz), source: 'supercell' });
    this.tornadoes++;
    this.steerT = 0;
    this.emit('tornado');
    this.ctx.events.emit('toast', { text: `🌪️ A ${c.tornado ?? 'big'} tornado drops out of the wall cloud`, ms: 2400 });
  }

  // ─────────────────────────────── the inflow band → the ride ───────────────────────────────
  private inflowTick(dt: number): void {
    const { ctx } = this;
    this.rideCool = Math.max(0, this.rideCool - dt);
    if (this.ride.busy) {
      this.buffetT = 0;
      return;
    }
    if (!SC.autoRide || this.rideCool > 0 || ctx.game.state !== 'driving') {
      this.buffetT = 0;
      return;
    }
    const h = ctx.control.handoff(_h);
    const p = h.position;
    let ok = this.inInflow(p.x, p.z) && (h.grounded || h.agl < 400);
    if (ok) {
      // moving toward the core
      const off = ctx.origin.offset;
      const dx = this.ax - off.x - p.x, dz = this.az - off.z - p.z;
      const d = Math.sqrt(dx * dx + dz * dz) || 1;
      ok = (h.velocity.x * dx + h.velocity.z * dz) / d > SC.inflowMinSpeed;
    }
    if (!ok) {
      this.buffetT = Math.max(0, this.buffetT - dt * 2);
      return;
    }
    this.buffetT += dt;
    this.ride.buffet(dt, this.buffetT / SC.buffetS);
    if (this.buffetT >= SC.buffetS) {
      this.buffetT = 0;
      this.startRide();
    }
  }

  /** The hailstone ride for whatever you control, now. */
  startRide(): string {
    if (!this.active) {
      // a ride needs a storm: form one overhead
      const me = playerPose(this.ctx);
      this.spawn({ intensity: 'severe', at: me.position, over: true, source: 'ride' });
      this.k = 1;
      this.phase = 'mature';
    }
    const r = this.ride.start();
    if (!r.startsWith('error')) {
      this.rideCool = SC.rideCooldown;
      this.emit('ride');
    }
    return r;
  }

  private sky(w: number): void {
    const env = this.ctx.env;
    if (w > 0.01) {
      if (!this.skyH) this.skyH = env.pushSkyOverride?.('supercell', w, 3) ?? null;
      else setSkyWeight(this.ctx, this.skyH, w);
    } else if (this.skyH) {
      env.releaseSkyOverride?.(this.skyH, 6);
      this.skyH = null;
    }
  }

  emit(state: 'form' | 'mature' | 'tornado' | 'downburst' | 'boulder' | 'ride' | 'cycle' | 'end', at?: THREE.Vector3): void {
    const off = this.ctx.origin.offset;
    if (at) _ev.copy(at);
    else _ev.set(this.ax - off.x, this.groundY, this.az - off.z);
    this.ctx.events.emit('supercell', { state, position: _ev, intensity: this.intensity });
  }

  private finish(): void {
    if (!this.active) return;
    this.emit('end');
    this.active = false;
    this.phase = 'dissipating';
    this.fade = 0;
    if (this.tornadoId >= 0) this.ctx.features.tornado?.end(this.tornadoId);
    this.tornadoId = -1;
    this.lowerK = -1;
    this.occT = -1;
    this.cloud.hide();
    this.bursts.clear();
    this.hail.stopFalling();
    this.sky(0);
  }

  dispose(): void {
    this.finish();
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.ride.dispose();
    this.hail.dispose();
    this.bursts.dispose();
    this.cloud.dispose();
    this.sound.dispose();
  }
}

function compass(yaw: number): string {
  // yaw 0 = +Z = south; bearing = atan2(x, −z)
  const b = ((Math.atan2(Math.sin(yaw), -Math.cos(yaw)) * 180) / Math.PI + 360) % 360;
  return ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'][Math.round(b / 45) % 8];
}
