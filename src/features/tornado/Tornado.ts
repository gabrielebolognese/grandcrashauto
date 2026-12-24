import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { playerPose } from '../../game/coreCommands';
import { CELL, RAMP } from '../../fx/textures';
import type { SkyOverrideHandle } from '../../world/env/skyOverride';
import { fxKit, groundAt, waterAt } from '../meteors/util';
import { setSkyWeight } from '../meteors/skies';
import { TC, TORNADO_SIZES, type TornadoSize, type TornadoSizeCfg } from './config';
import { FunnelRenderer, MAX_TWISTERS, type FunnelView } from './Funnel';
import './sky';

/**
 * F07 · Tornadoes (T4). A rotating funnel drops out of a dark wall cloud, wanders (or chases you), and its vortex
 * field lifts every dynamic body it reaches (cars, yours too, debris, props, planes), ragdolls (people) and C05
 * animals (cows) into a widening spiral up to the lift ceiling, then flings them out tangentially to land far away.
 * Positions are ABSOLUTE (floating-origin safe); forces run in the fixed step (impulses on reused vectors).
 */

declare module '../../core/events' {
  interface GameEvents {
    /** A tornado touched down ('spawn'), turned into a firenado, or ended. position LOCAL (REUSED). */
    tornado: { id: number; state: 'spawn' | 'firenado' | 'end'; position: THREE.Vector3; size: TornadoSize };
  }
}

export interface TornadoApi {
  spawn(o: SpawnOpts): number;
  end(id?: number): number;
  endAll(): number;
  steer(ax: number, az: number, id?: number): boolean;
  setChase(on: boolean, id?: number): number;
  ignite(id?: number): number;
  positionOf(id: number, out: THREE.Vector3): THREE.Vector3 | null;
  status(): TornadoStatus[];
  readonly count: number;
}

export interface SpawnOpts {
  /** LOCAL ground point. */
  at: THREE.Vector3;
  size?: TornadoSize;
  chase?: boolean;
  fire?: boolean;
  /** Initial heading (rad, yaw convention: forward = (sin, cos)). Default: random / toward the player when chasing. */
  yaw?: number;
  source?: string;
}

export interface TornadoStatus {
  id: number;
  x: number;
  z: number;
  size: TornadoSize;
  captured: number;
  state: string;
  mode: string;
  age: number;
  left: number;
  lifted: number;
  flung: number;
}

declare module '../../game/features' {
  interface FeatureMap {
    tornado: TornadoApi;
  }
}

const CAP_MAX = 40;
const CAND = 128;
const COOL = 64;
const K_CAR = 0, K_PERSON = 1, K_DEBRIS = 2, K_PLANE = 3;

interface Twister {
  id: number;
  size: TornadoSize;
  ax: number;
  az: number;
  y: number;
  hx: number;
  hz: number;
  speed: number;
  seed: number;
  mode: 'wander' | 'chase' | 'steer';
  steerAx: number;
  steerAz: number;
  t: number;
  k: number;
  rope: number;
  ended: boolean;
  touched: boolean;
  /** Firenado: seconds of it left (Infinity = forever), visual 0..1, seconds over a fire. */
  fireLeft: number;
  fireV: number;
  fireT: number;
  trailAx: number;
  trailAz: number;
  water: number;
  bendX: number;
  bendZ: number;
  capH: Float64Array;
  capK: Float32Array;
  capKind: Uint8Array;
  capN: number;
  scanT: number;
  dmgT: number;
  treeT: number;
  boltT: number;
  roarT: number;
  junkT: number;
  animT: number;
  dustAcc: number;
  chipAcc: number;
  flameAcc: number;
  lastAx: number;
  lastAz: number;
  lifted: number;
  flung: number;
  proxy: THREE.Object3D;
}

// scratch
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _w = new THREE.Vector3();
const _imp = { x: 0, y: 0, z: 0 };
const _tq = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _bt = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector3;
const _bv = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector3;
const _ct = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector3; // T1 hook (HEALTH-538): collider translation target
const _quat = new THREE.Quaternion();
const _half = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _ev = new THREE.Vector3();
const _dust = [0.5, 0.45, 0.4];
const UP = new THREE.Vector3(0, 1, 0);
const JUNK_LOOKS = ['wood', 'metal', 'dirt', 'brick', 'foliage'] as const;

// query state (module-level callback: no closure per scan)
let qN = 0;
let qWakeN = 0;
let qToppleN = 0;
let qCx = 0, qCz = 0;
const qH = new Float64Array(CAND);
const qD = new Float64Array(CAND);
const qG = new Uint16Array(CAND);
const qWake = new Float64Array(8);
const qTopple = new Float64Array(4);
function qVisit(col: RAPIER_T.Collider): boolean {
  const b = col.parent();
  if (!b) return true;
  if (b.isDynamic()) {
    const h = b.handle;
    for (let i = 0; i < qN; i++) if (qH[i] === h) return true;
    if (qN >= CAND) return true;
    const t = b.translation(_bt);
    const dx = t.x - qCx, dz = t.z - qCz;
    qH[qN] = h;
    qD[qN] = dx * dx + dz * dz;
    qG[qN] = (col.collisionGroups() >>> 16) & 0xffff;
    qN++;
  } else if (b.isKinematic()) {
    if (qWakeN < qWake.length) qWake[qWakeN++] = col.handle;
  } else if (qToppleN < qTopple.length) qTopple[qToppleN++] = col.handle;
  return true;
}

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const rnd = (a: number, b: number): number => a + Math.random() * (b - a);
/** Funnel radius profile over normalised height (same as the shader). */
const prof = (h: number): number => 0.55 + 0.45 * h + 2.6 * h * h * h;

export class TornadoSystem implements FeatureSystem, TornadoApi {
  readonly name = 'tornado';
  private list: Twister[] = [];
  private nextId = 1;
  private funnel: FunnelRenderer;
  private time = 0;
  private ball: RAPIER_T.Ball | null = null;
  private ballR = 0;
  private coolH = new Float64Array(COOL).fill(-1);
  private coolT = new Float64Array(COOL);
  private coolI = 0;
  private skyH: SkyOverrideHandle | null = null;
  private weatherHeld = false;
  /** Recent blasts (ABSOLUTE x, z, game time) for the firenado. */
  private blastAx = new Float64Array(8);
  private blastAz = new Float64Array(8);
  private blastT = new Float64Array(8).fill(-99);
  private blastI = 0;
  /** The player's flight after a fling: ABSOLUTE start, seconds airborne (−1 = none). */
  private flyAx = 0;
  private flyAz = 0;
  private flyT = -1;
  private slowT = 0;
  private offs: (() => void)[] = [];
  /** Active twister for the vortex field callbacks (ragdolls, animals). */
  private cur: Twister | null = null;
  private fieldDt = 0.1;
  private fieldFn = (x: number, y: number, z: number, vx: number, vy: number, vz: number, out: THREE.Vector3): boolean => this.field(x, y, z, vx, vy, vz, out);
  lastText = '';

  constructor(readonly ctx: GameContext) {
    this.funnel = new FunnelRenderer(ctx);
  }

  init(): void {
    const { ctx } = this;
    this.funnel.init();
    const ev = ctx.events;
    this.offs.push(
      ev.on('carReset', (e) => (e.keepScene ? this.dropCar() : void this.endAll(true))),
      ev.on('originShift', () => {
        /* positions are ABSOLUTE: nothing to shift */
      }),
      ev.on('explosion', (e) => {
        const o = ctx.origin.offset;
        const i = this.blastI++ & 7;
        this.blastAx[i] = e.position.x + o.x;
        this.blastAz[i] = e.position.z + o.z;
        this.blastT[i] = this.time;
      }),
    );
  }

  warmup(): void {
    try {
      warmMaterials(this.ctx, this.funnel.materials.map((m, i) => ({ material: m, geometry: i === 0 ? this.funnel.shells.geometry : this.funnel.discs.geometry })));
    } catch (err) {
      reportError('[tornado] warm-up failed', err);
    }
  }

  get count(): number {
    return this.list.length;
  }

  private maxTwisters(): number {
    return Math.min(MAX_TWISTERS, this.ctx.quality.isMobile ? TC.maxPhone : TC.maxDesktop);
  }

  private capOf(): number {
    const q = this.ctx.quality;
    if (q.isMobile) return Math.min(CAP_MAX, TC.capPhone);
    const l = q.level === 'low' ? 'low' : q.level === 'medium' ? 'medium' : 'high';
    return Math.min(CAP_MAX, TC.caps[l]);
  }

  private cfg(tw: Twister): TornadoSizeCfg {
    return TC.sizes[tw.size] ?? TC.sizes.big;
  }

  // ─────────────────────────────── API ───────────────────────────────
  spawn(o: SpawnOpts): number {
    const { ctx } = this;
    const size = TORNADO_SIZES.includes(o.size as TornadoSize) ? (o.size as TornadoSize) : 'big';
    while (this.list.length >= this.maxTwisters()) this.finish(this.list[0]);
    const off = ctx.origin.offset;
    const me = playerPose(ctx);
    let yaw = o.yaw;
    if (yaw === undefined || !Number.isFinite(yaw)) {
      // toward the player (chasing) or a random drift across the view
      const dx = me.position.x - o.at.x, dz = me.position.z - o.at.z;
      yaw = o.chase ? Math.atan2(dx, dz) : Math.atan2(dx, dz) + rnd(-1.4, 1.4);
    }
    const seed = Math.random() * 100;
    const tw: Twister = {
      id: this.nextId++, size, ax: o.at.x + off.x, az: o.at.z + off.z, y: groundAt(ctx, o.at.x, o.at.z),
      hx: Math.sin(yaw), hz: Math.cos(yaw), speed: rnd(TC.speed[0], TC.speed[1]), seed,
      mode: o.chase ? 'chase' : 'wander', steerAx: 0, steerAz: 0,
      t: 0, k: 0, rope: 0, ended: false, touched: false,
      fireLeft: o.fire ? Infinity : 0, fireV: 0, fireT: 0, trailAx: o.at.x + off.x, trailAz: o.at.z + off.z,
      water: 0, bendX: 0, bendZ: 0,
      capH: new Float64Array(CAP_MAX).fill(-1), capK: new Float32Array(CAP_MAX), capKind: new Uint8Array(CAP_MAX), capN: 0,
      scanT: 0, dmgT: 0.3, treeT: 0, boltT: rnd(1.5, 3), roarT: 0, junkT: 1.5, animT: 0, dustAcc: 0, chipAcc: 0, flameAcc: 0,
      lastAx: o.at.x + off.x, lastAz: o.at.z + off.z, lifted: 0, flung: 0,
      proxy: new THREE.Object3D(),
    };
    tw.proxy.userData.noOriginShift = true;
    tw.proxy.position.set(o.at.x, tw.y + 30, o.at.z);
    ctx.engine.scene.add(tw.proxy);
    if (o.fire) {
      ctx.fire?.ignite(o.at, 20, 0.8);
    }
    this.list.push(tw);
    if (!this.weatherHeld) {
      this.weatherHeld = true;
      ctx.env.holdWeather?.('tornado', 'storm');
    }
    this.lastText = `${size} tornado #${tw.id} dropping out of the cloud (${o.source ?? 'spawn'})`;
    return tw.id;
  }

  end(id?: number): number {
    let n = 0;
    for (const tw of this.list) if ((id === undefined || tw.id === id) && !tw.ended) {
      tw.ended = true;
      tw.rope = Math.max(tw.rope, 0.001);
      n++;
    }
    return n;
  }

  /** Every tornado gone (R: at once; `tornado off`: rope out). */
  endAll(now = false): number {
    const n = this.list.length;
    if (now) {
      while (this.list.length) this.finish(this.list[0]);
      this.flyT = -1;
    } else this.end();
    return n;
  }

  /** FR-0019: only the car started over: the funnels let go of it (and leave it alone for a moment) and spin on. */
  private dropCar(): void {
    this.flyT = -1;
    const h = this.ctx.vehicle.chassis?.handle;
    if (h === undefined) return;
    for (const tw of this.list) for (let i = 0; i < tw.capN; i++) if (tw.capH[i] === h) tw.capH[i] = -1;
    this.cool(h, TC.flingCooldown);
  }

  steer(ax: number, az: number, id?: number): boolean {
    let any = false;
    for (const tw of this.list) if (id === undefined || tw.id === id) {
      tw.mode = 'steer';
      tw.steerAx = ax;
      tw.steerAz = az;
      any = true;
    }
    return any;
  }

  setChase(on: boolean, id?: number): number {
    let n = 0;
    for (const tw of this.list) if (id === undefined || tw.id === id) {
      tw.mode = on ? 'chase' : 'wander';
      n++;
    }
    return n;
  }

  ignite(id?: number): number {
    let n = 0;
    for (const tw of this.list) if (id === undefined || tw.id === id) {
      this.goFire(tw, Infinity);
      n++;
    }
    return n;
  }

  positionOf(id: number, out: THREE.Vector3): THREE.Vector3 | null {
    const tw = this.list.find((t) => t.id === id);
    if (!tw) return null;
    const o = this.ctx.origin.offset;
    return out.set(tw.ax - o.x, tw.y, tw.az - o.z);
  }

  status(): TornadoStatus[] {
    return this.list.map((tw) => ({
      id: tw.id, x: Math.round(tw.ax), z: Math.round(tw.az), size: tw.size, captured: tw.capN,
      state: tw.ended ? 'ropeout' : tw.k < 1 ? 'touchdown' : tw.fireLeft > 0 ? 'firenado' : tw.water > 0.5 ? 'waterspout' : 'on',
      mode: tw.mode, age: Math.round(tw.t), left: Math.max(0, Math.round(this.cfg(tw).life - tw.t)), lifted: tw.lifted, flung: tw.flung,
    }));
  }

  // ─────────────────────────────── fixed step: path + vortex ───────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.list.length) return;
    this.time += dt;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const tw = this.list[i];
      try {
        this.step(tw, dt);
      } catch (err) {
        reportError('[tornado] step failed', err);
        this.finish(tw);
      }
    }
  }

  private strength(tw: Twister): number {
    return smooth(0.45, 1, tw.k) * (1 - tw.rope);
  }

  private step(tw: Twister, dt: number): void {
    const { ctx } = this;
    const c = this.cfg(tw);
    tw.t += dt;
    if (!tw.ended && tw.t >= c.life) tw.ended = true;
    tw.k = Math.min(1, tw.t / Math.max(0.5, TC.touchdownS));
    if (tw.ended) {
      tw.rope = Math.min(1, tw.rope + dt / Math.max(0.5, TC.ropeS));
      if (tw.rope >= 1) {
        this.finish(tw);
        return;
      }
    }
    const off = ctx.origin.offset;
    // ── path ──
    let want = tw.speed * (0.75 + 0.25 * Math.sin(tw.t * 0.13 + tw.seed));
    let tx = 0, tz = 0, steer = false;
    if (tw.mode === 'chase') {
      const me = playerPose(ctx);
      tx = me.position.x + off.x - tw.ax;
      tz = me.position.z + off.z - tw.az;
      const ps = Math.sqrt(me.velocity.x * me.velocity.x + me.velocity.z * me.velocity.z);
      want = Math.min(TC.chaseCap, Math.max(TC.chaseMin, ps * TC.chaseMul));
      steer = true;
    } else if (tw.mode === 'steer') {
      tx = tw.steerAx - tw.ax;
      tz = tw.steerAz - tw.az;
      steer = true;
      if (tx * tx + tz * tz < 80 * 80) tw.mode = 'wander';
    }
    if (steer) {
      const l = Math.sqrt(tx * tx + tz * tz) || 1;
      const cross = tw.hx * (tz / l) - tw.hz * (tx / l);
      const dot = tw.hx * (tx / l) + tw.hz * (tz / l);
      const turn = Math.max(-0.6 * dt, Math.min(0.6 * dt, Math.atan2(-cross, dot)));
      this.rotateHeading(tw, turn);
    }
    const noise = Math.sin(tw.t * 0.23 + tw.seed) + 0.6 * Math.sin(tw.t * 0.61 + tw.seed * 2.3);
    this.rotateHeading(tw, noise * TC.headingNoise * dt);
    const mv = want * dt * (tw.ended ? 0.6 : 1);
    tw.ax += tw.hx * mv;
    tw.az += tw.hz * mv;
    const lx = tw.ax - off.x, lz = tw.az - off.z;
    const g = groundAt(ctx, lx, lz);
    const wa = waterAt(ctx, lx, lz);
    const onWater = wa !== null && wa > g + 0.5;
    const yTarget = onWater ? (wa as number) : g;
    tw.y += (yTarget - tw.y) * Math.min(1, dt * 3);
    tw.water += ((onWater ? 1 : 0) - tw.water) * Math.min(1, dt * 0.8);
    // the cloud lags behind: the funnel leans back along the path (+ the wind)
    const wind = ctx.fx ? (ctx.fx as unknown as { wind?: THREE.Vector3 }).wind : null;
    const bx = -tw.hx * want * 5 + (wind?.x ?? 0) * 8, bz = -tw.hz * want * 5 + (wind?.z ?? 0) * 8;
    const bl = Math.sqrt(bx * bx + bz * bz), bm = c.top * 0.25;
    const bs = bl > bm ? bm / bl : 1;
    tw.bendX += (bx * bs - tw.bendX) * Math.min(1, dt * 0.25);
    tw.bendZ += (bz * bs - tw.bendZ) * Math.min(1, dt * 0.25);

    // ── touch-down moment ──
    if (!tw.touched && tw.k >= 0.85) {
      tw.touched = true;
      _p.set(lx, tw.y, lz);
      ctx.events.emit('tornado', { id: tw.id, state: 'spawn', position: _p, size: tw.size });
      ctx.events.emit('bigMoment', { position: _p, score: tw.size === 'monster' ? 1 : 0.8, kind: 'tornado', subject: tw.proxy, radius: c.rc * 4 });
      ctx.fx.dust(_p, 4, 0x8a7a66);
    }

    const s = this.strength(tw);
    // ── firenado ──
    if (tw.fireLeft > 0 && tw.fireLeft !== Infinity) tw.fireLeft = Math.max(0, tw.fireLeft - dt);
    if (tw.fireLeft > 0) {
      const dx = tw.ax - tw.trailAx, dz = tw.az - tw.trailAz;
      if (dx * dx + dz * dz > TC.fireSpacing * TC.fireSpacing) {
        tw.trailAx = tw.ax;
        tw.trailAz = tw.az;
        _p.set(lx + rnd(-0.4, 0.4) * c.rc, tw.y, lz + rnd(-0.4, 0.4) * c.rc);
        if (!onWater) {
          ctx.fx.fuelFire?.({ position: _p, size: Math.max(4, Math.min(22, c.rc * 0.3)), duration: TC.fireBurn, onWater: false });
          ctx.fire?.ignite(_p, c.rc * 0.4, 0.6);
        }
      }
    }

    // ── scan: capture list, traffic wake, props ──
    tw.scanT -= dt;
    if (tw.scanT <= 0 && s > 0.05) {
      tw.scanT = TC.scanS;
      this.scan(tw, lx, lz, c, s);
    }
    // ── vortex on the captured bodies ──
    if (s > 0.01) this.vortex(tw, lx, lz, c, s, dt);
    // ── people + animals (10 Hz) ──
    tw.animT -= dt;
    if (tw.animT <= 0 && s > 0.05) {
      tw.animT = 0.1;
      this.cur = tw;
      this.fieldDt = 0.1;
      const R = 3 * c.rc;
      try {
        ctx.ragdolls?.vortex?.(lx, lz, R, this.fieldFn);
        ctx.features.animals?.vortex?.(lx, lz, R, this.fieldFn);
      } catch (err) {
        reportError('[tornado] ragdoll / animal vortex failed', err);
      }
      this.cur = null;
    }
    // ── damage along the path ──
    tw.dmgT -= dt;
    if (tw.dmgT <= 0 && s > 0.2) {
      tw.dmgT = TC.damageS;
      this.damage(tw, lx, lz, c, s);
    }
    // ── junk fed into the vortex ──
    tw.junkT -= dt;
    if (tw.junkT <= 0 && s > 0.5 && !onWater) {
      tw.junkT = 1 / Math.max(0.1, TC.junkPerS);
      if (tw.capN < this.capOf() - 3 && ctx.damage) {
        const a = Math.random() * Math.PI * 2, r = c.rc * rnd(0.3, 0.9);
        _p.set(lx + Math.sin(a) * r, tw.y + 1.5, lz + Math.cos(a) * r);
        _vel.set(0, rnd(6, 12), 0);
        try {
          ctx.damage.debris.burst(_p, { count: 2, size: rnd(0.5, 1.3) * Math.min(1.6, c.rc / 50), look: JUNK_LOOKS[(Math.random() * JUNK_LOOKS.length) | 0], velocity: _vel, speed: 6 });
        } catch {
          /* pool busy */
        }
      }
    }
    // ── the player's plane in the funnel ──
    this.planeInFunnel(tw, lx, lz, c, s, dt);
  }

  private rotateHeading(tw: Twister, a: number): void {
    if (a === 0) return;
    const cs = Math.cos(a), sn = Math.sin(a);
    const hx = tw.hx * cs + tw.hz * sn;
    tw.hz = -tw.hx * sn + tw.hz * cs;
    tw.hx = hx;
    const l = Math.sqrt(tw.hx * tw.hx + tw.hz * tw.hz) || 1;
    tw.hx /= l;
    tw.hz /= l;
  }

  private goFire(tw: Twister, seconds: number): void {
    const was = tw.fireLeft > 0;
    tw.fireLeft = Math.max(tw.fireLeft, seconds);
    if (was) return;
    const o = this.ctx.origin.offset;
    _ev.set(tw.ax - o.x, tw.y, tw.az - o.z);
    this.ctx.events.emit('tornado', { id: tw.id, state: 'firenado', position: _ev, size: tw.size });
    this.ctx.events.emit('bigMoment', { position: _ev, score: 0.9, kind: 'firenado', subject: tw.proxy, radius: this.cfg(tw).rc * 4 });
    this.lastText = `tornado #${tw.id} became a FIRENADO`;
  }

  /** Wind velocity of `tw` at a LOCAL point → out; returns the height above the base (m). */
  private wind(tw: Twister, c: TornadoSizeCfg, s: number, x: number, y: number, z: number, out: THREE.Vector3): number {
    const off = this.ctx.origin.offset;
    const hAbove = y - tw.y;
    const hn = Math.max(0, Math.min(1, hAbove / c.top));
    const hb = Math.pow(hn, 1.4);
    const cx = tw.ax - off.x + tw.bendX * hb, cz = tw.az - off.z + tw.bendZ * hb;
    const dx = x - cx, dz = z - cz;
    const r = Math.sqrt(dx * dx + dz * dz) || 0.01;
    const ux = dx / r, uz = dz / r;
    const rcH = c.rc * Math.max(1, prof(hn));
    const vt = (r < rcH ? c.vmax * (r / rcH) : c.vmax * Math.pow(rcH / r, TC.outerExp)) * s;
    const vr = -TC.inflow * vt * Math.max(-1, Math.min(1, (r - 0.7 * rcH) / (0.3 * rcH)));
    const w = TC.updraft * c.vmax * s * (r < 1.5 * rcH ? 1 : Math.max(0, (3 * rcH - r) / (1.5 * rcH)));
    // tangential (-uz, ux): the same sense the shader spins
    out.set(-uz * vt + ux * vr, w, ux * vt + uz * vr);
    return hAbove;
  }

  /** Ragdolls / animals (10 Hz): velocity change toward the wind, the fling at the ceiling. */
  private field(x: number, y: number, z: number, vx: number, vy: number, vz: number, out: THREE.Vector3): boolean {
    const tw = this.cur;
    if (!tw) return false;
    const c = this.cfg(tw);
    const s = this.strength(tw);
    const h = this.wind(tw, c, s, x, y, z, out);
    const grounded = Math.abs(vx) + Math.abs(vy) + Math.abs(vz) < 0.5;
    if (grounded) {
      // only the core picks up a standing animal / lying body
      const off = this.ctx.origin.offset;
      const dx = x - (tw.ax - off.x), dz = z - (tw.az - off.z);
      if (dx * dx + dz * dz > (1.3 * c.rc) ** 2 || s < 0.4) return false;
    }
    if (h > c.ceiling) {
      const l = Math.sqrt(out.x * out.x + out.z * out.z) || 1;
      out.set((out.x / l) * c.fling - vx, TC.flingUp - vy, (out.z / l) * c.fling - vz);
      return true;
    }
    const k = Math.min(1, TC.coreK.person * this.fieldDt);
    out.set((out.x - vx) * k, (out.y - vy) * k + 14 * this.fieldDt, (out.z - vz) * k);
    if (grounded) out.y = Math.max(out.y, 6);
    return out.lengthSq() > 0.25;
  }

  private cooling(h: number): boolean {
    for (let i = 0; i < COOL; i++) if (this.coolH[i] === h && this.coolT[i] > this.time) return true;
    return false;
  }

  private cool(h: number, s: number): void {
    const i = this.coolI++ % COOL;
    this.coolH[i] = h;
    this.coolT[i] = this.time + s;
  }

  private scan(tw: Twister, lx: number, lz: number, c: TornadoSizeCfg, s: number): void {
    const { ctx } = this;
    const world = ctx.physics.world;
    const R = Math.max(8, Math.round(3 * c.rc));
    if (!this.ball || this.ballR !== R) {
      this.ball = new RAPIER.Ball(R);
      this.ballR = R;
    }
    qN = qWakeN = qToppleN = 0;
    qCx = lx;
    qCz = lz;
    _q.set(lx, tw.y + c.rc * 0.5, lz);
    try {
      world.intersectionsWithShape(_q, _rot, this.ball, qVisit, undefined, groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE));
    } catch {
      return;
    }
    // traffic: kinematic cars wake up and become real bodies (next scan picks them up)
    const traffic = ctx.features.traffic;
    for (let i = 0; i < qWakeN; i++) traffic?.wake(qWake[i]);
    // fixed heavy props in the core snap loose (lamp posts, signs)
    if (qToppleN && ctx.props.topple) {
      for (let i = 0; i < qToppleN; i++) {
        const tag = ctx.physics.tagOf(qTopple[i]);
        if (!tag || tag.kind !== 'prop' || tag.id === undefined) continue;
        const col = world.getCollider(qTopple[i]);
        if (!col) continue;
        const t = col.translation(_ct); // T1 hook (HEALTH-538): no per-call Vector
        const dx = t.x - lx, dz = t.z - lz;
        if (dx * dx + dz * dz > c.rc * c.rc * 1.4) continue;
        const r = Math.sqrt(dx * dx + dz * dz) || 1;
        _vel.set(-dz / r, 0.3, dx / r);
        ctx.props.topple(tag.id, _vel, c.vmax * 0.4 * s);
      }
    }
    // keep the captured bodies still in the field (incl. high up), drop gone / flung ones
    const cap = this.capOf();
    const off = ctx.origin.offset;
    let n = 0;
    for (let i = 0; i < tw.capN; i++) {
      const h = tw.capH[i];
      const b = world.getRigidBody(h);
      if (!b || !b.isDynamic() || this.cooling(h)) continue;
      const t = b.translation(_bt);
      const hn = Math.max(0, Math.min(1, (t.y - tw.y) / c.top));
      const hb = Math.pow(hn, 1.4);
      const dx = t.x - (tw.ax - off.x + tw.bendX * hb), dz = t.z - (tw.az - off.z + tw.bendZ * hb);
      const rcH = c.rc * Math.max(1, prof(hn));
      if (dx * dx + dz * dz > 9 * rcH * rcH || t.y - tw.y > c.ceiling + 80) continue;
      tw.capH[n] = h;
      tw.capK[n] = tw.capK[i];
      tw.capKind[n] = tw.capKind[i];
      n++;
    }
    // new bodies, nearest first
    let pushed = 0;
    for (let pass = 0; pass < CAND && qN > 0; pass++) {
      let best = -1, bd = Infinity;
      for (let j = 0; j < qN; j++) if (qD[j] < bd) {
        bd = qD[j];
        best = j;
      }
      if (best < 0) break;
      const h = qH[best], gr = qG[best];
      qD[best] = Infinity;
      if (bd === Infinity) break;
      let known = false;
      for (let i = 0; i < n; i++) if (tw.capH[i] === h) known = true;
      if (known || this.cooling(h)) continue;
      // another tornado holds it
      let other = false;
      for (const o of this.list) if (o !== tw) for (let i = 0; i < o.capN; i++) if (o.capH[i] === h) other = true;
      if (other) continue;
      const b = world.getRigidBody(h);
      if (!b) continue;
      const m = b.mass();
      // the player's plane has its own handling (planeInFunnel)
      const tracked = ctx.planes.currentTracked?.body;
      if (tracked && tracked.handle === h) continue;
      if (n < cap && m < TC.maxMass && m > 0) {
        const kind = gr & G.NPC ? K_PERSON : gr & G.PLANE ? K_PLANE : gr & (G.PLAYER | G.PARKED) || m > 900 ? K_CAR : K_DEBRIS;
        const k0 = kind === K_PERSON ? TC.coreK.person : kind === K_PLANE ? TC.coreK.plane : kind === K_CAR ? TC.coreK.car : TC.coreK.debris;
        tw.capH[n] = h;
        tw.capKind[n] = kind;
        tw.capK[n] = k0 * Math.min(1, Math.pow(12000 / Math.max(1, m), 0.35));
        n++;
        tw.lifted++;
        if (ctx.vehicle.chassis && ctx.vehicle.chassis.handle === h) this.lastText = `tornado #${tw.id} has YOUR car`;
      } else if (pushed < 30) {
        // the rest are only pushed (horizontal wind, a quarter of the pull)
        const t = b.translation(_bt);
        this.wind(tw, c, s, t.x, t.y, t.z, _w);
        const v = b.linvel(_bv);
        const k = 0.25 * TC.coreK.car * TC.scanS * Math.min(1, m > 0 ? 12000 / m : 0);
        _imp.x = (_w.x - v.x) * k * m;
        _imp.y = 0;
        _imp.z = (_w.z - v.z) * k * m;
        b.applyImpulse(_imp, true);
        pushed++;
      }
    }
    tw.capN = n;
    for (let i = n; i < CAP_MAX; i++) tw.capH[i] = -1;
  }

  private vortex(tw: Twister, lx: number, lz: number, c: TornadoSizeCfg, s: number, dt: number): void {
    const { ctx } = this;
    const world = ctx.physics.world;
    const chassis = ctx.vehicle.chassis;
    for (let i = 0; i < tw.capN; i++) {
      const h = tw.capH[i];
      if (h < 0) continue;
      const b = world.getRigidBody(h);
      if (!b || !b.isDynamic()) {
        tw.capH[i] = -1;
        continue;
      }
      const t = b.translation(_bt);
      const v = b.linvel(_bv);
      const m = b.mass();
      const hAbove = this.wind(tw, c, s, t.x, t.y, t.z, _w);
      if (hAbove > c.ceiling) {
        // fling: tangential at the fling speed + up, then left alone for a while
        const l = Math.sqrt(_w.x * _w.x + _w.z * _w.z) || 1;
        const ux = t.x - lx, uz = t.z - lz, ul = Math.sqrt(ux * ux + uz * uz) || 1;
        _p.set((_w.x / l) * c.fling + (ux / ul) * c.fling * 0.3, TC.flingUp, (_w.z / l) * c.fling + (uz / ul) * c.fling * 0.3);
        b.setLinvel(_p, true);
        this.cool(h, TC.flingCooldown);
        tw.capH[i] = -1;
        tw.flung++;
        if (chassis && chassis.handle === h) this.playerFlung(tw, t.x, t.y, t.z);
        continue;
      }
      const k = tw.capK[i];
      // a ground-bound car needs a kick to break its tyres' grip
      const lift = tw.capKind[i] === K_CAR && t.y - tw.y < 4 ? 1.6 : 1;
      _imp.x = (_w.x - v.x) * k * dt * m;
      _imp.y = ((_w.y - v.y) * k * lift) * dt * m;
      _imp.z = (_w.z - v.z) * k * dt * m;
      b.applyImpulse(_imp, true);
      // tumble about the tangential axis (cars barrel-roll, junk spins), capped
      const av = b.angvel(_bv);
      if (av.x * av.x + av.y * av.y + av.z * av.z < 9) {
        const l = Math.sqrt(_w.x * _w.x + _w.z * _w.z) || 1;
        const tk = m * (tw.capKind[i] === K_CAR ? 1.4 : 0.6) * dt * s;
        _tq.x = (_w.x / l) * tk;
        _tq.y = tk * 0.4;
        _tq.z = (_w.z / l) * tk;
        b.applyTorqueImpulse(_tq, true);
      }
      // firenado: everything it lifts burns (flame puffs on the body)
      if (tw.fireLeft > 0 && Math.random() < dt * 5) this.flameAt(t.x, t.y, t.z, 1.2);
    }
  }

  private planeInFunnel(tw: Twister, lx: number, lz: number, c: TornadoSizeCfg, s: number, dt: number): void {
    const { ctx } = this;
    if (ctx.game.mode !== 'plane' || s < 0.2) return;
    const tp = ctx.planes.currentTracked;
    const b = tp?.body;
    if (!tp || !b) return;
    const t = b.translation(_bt);
    const h = t.y - tw.y;
    if (h < -20 || h > c.top) return;
    const hn = Math.max(0, h / c.top), hb = Math.pow(hn, 1.4);
    const dx = t.x - (lx + tw.bendX * hb), dz = t.z - (lz + tw.bendZ * hb);
    const rcH = c.rc * prof(hn);
    if (dx * dx + dz * dz > 2.25 * rcH * rcH) return;
    // thrown around: the wind + a violent roll / pitch
    this.wind(tw, c, s, t.x, t.y, t.z, _w);
    const v = b.linvel(_bv);
    const m = b.mass();
    const k = TC.coreK.plane * dt * m;
    _imp.x = (_w.x - v.x) * k;
    _imp.y = (_w.y - v.y) * k;
    _imp.z = (_w.z - v.z) * k;
    b.applyImpulse(_imp, true);
    const av = b.angvel(_bv);
    if (av.x * av.x + av.y * av.y + av.z * av.z < 16) {
      const jolt = 3.2 * dt * s;
      _p.set(av.x + Math.sin(this.time * 7.1 + tw.seed) * jolt * 2, av.y + Math.sin(this.time * 3.3) * jolt, av.z + Math.cos(this.time * 5.7 + tw.seed) * jolt * 2);
      b.setAngvel(_p, true);
    }
    // airframes break: jumbos 30 %/s, others 8 %/s (D01 resolves hits on planes)
    const p = (tp.type === 'jumbo' ? 0.3 : 0.08) * dt;
    if (Math.random() < p && ctx.damage) {
      _q.set(t.x + rnd(-8, 8), t.y, t.z + rnd(-8, 8));
      ctx.damage.apply({ kind: 'impact', position: _q, radius: 14, impulse: 0, damage: tp.type === 'jumbo' ? 700 : 260, source: 'tornado', noDedupe: true });
    }
  }

  private damage(tw: Twister, lx: number, lz: number, c: TornadoSizeCfg, s: number): void {
    const { ctx } = this;
    _p.set(lx, tw.y + Math.min(12, c.rc * 0.2), lz);
    const dmg = (tw.size === 'small' ? 120 : tw.size === 'big' ? 320 : 800) * s;
    try {
      // roofs, fences, props (D02 reads 'impact'); the wider ring wakes frozen fleet bodies (zero-ish damage there)
      ctx.damage?.apply({ kind: 'impact', position: _p, radius: c.rc * 1.5, impulse: 0, damage: dmg, falloff: 'smooth', source: 'tornado', noDedupe: true, push: false });
      if (tw.fireLeft > 0) ctx.damage?.apply({ kind: 'fire', position: _p, radius: c.rc, impulse: 0, damage: dmg * 0.4, source: 'tornado.fire', noDedupe: true, push: false });
    } catch (err) {
      reportError('[tornado] damage failed', err);
    }
    // people in the core are knocked into ragdolls (then the vortex takes them)
    _q.set(lx, tw.y, lz);
    ctx.npcs.shock?.(_q, c.rc * 0.9);
    ctx.features.traffic?.panic(_q, c.rc * 4);
    // trees: an oriented box along the path since the last tick, smashed flat in the core of big ones
    const dx = tw.ax - tw.lastAx, dz = tw.az - tw.lastAz;
    const dl = Math.sqrt(dx * dx + dz * dz);
    tw.lastAx = tw.ax;
    tw.lastAz = tw.az;
    try {
      const yaw = dl > 0.01 ? Math.atan2(dx, dz) : Math.atan2(tw.hx, tw.hz);
      _quat.setFromAxisAngle(UP, yaw);
      _half.set(c.rc * 0.9, 18, c.rc * 0.9 + dl * 0.5);
      _p.set(lx - dx * 0.5, tw.y + 10, lz - dz * 0.5);
      _vel.set(-tw.hz * c.vmax * 0.5 + tw.hx * 10, 6, tw.hx * c.vmax * 0.5 + tw.hz * 10);
      ctx.terrain.hitTrees?.(_p, _quat, _half, _vel);
      tw.treeT -= TC.damageS;
      if (tw.treeT <= 0 && tw.size !== 'small') {
        tw.treeT = 1;
        ctx.terrain.blastTrees?.(_q, c.rc * 0.5);
      }
    } catch {
      /* no terrain here */
    }
    // firenado: over a fire for firenadoDelay s → it catches (wildfire cells, recent blasts)
    if (tw.fireLeft <= 0 && !(tw.water > 0.5)) {
      let hot = 0;
      const fire = ctx.fire;
      if (fire) {
        hot = Math.max(fire.at(lx, lz), fire.at(lx + c.rc * 0.7, lz), fire.at(lx - c.rc * 0.7, lz), fire.at(lx, lz + c.rc * 0.7), fire.at(lx, lz - c.rc * 0.7));
      }
      for (let i = 0; i < 8; i++) {
        if (this.time - this.blastT[i] > 6) continue;
        const bx = this.blastAx[i] - tw.ax, bz = this.blastAz[i] - tw.az;
        if (bx * bx + bz * bz < c.rc * c.rc * 2) hot = 1;
      }
      tw.fireT = hot > 0.15 ? tw.fireT + TC.damageS : Math.max(0, tw.fireT - TC.damageS * 0.5);
      if (tw.fireT >= TC.firenadoDelay) this.goFire(tw, TC.fireBurn);
    } else if (tw.fireLeft > 0) {
      ctx.fire?.ignite(_q, c.rc * 0.5, 0.5);
    }
  }

  private playerFlung(tw: Twister, x: number, y: number, z: number): void {
    const { ctx } = this;
    const o = ctx.origin.offset;
    this.flyAx = x + o.x;
    this.flyAz = z + o.z;
    this.flyT = 0;
    // the moment: a beat of slow motion as you leave the funnel
    ctx.game.holdTimeScale('tornado', 0.45);
    this.slowT = 1.4;
    ctx.events.emit('toast', { text: `🌪️ FLUNG from ${Math.round(y - tw.y)} m!`, ms: 2000 });
    _ev.set(x, y, z);
    ctx.events.emit('bigMoment', { position: _ev, score: 0.9, kind: 'tornado.fling', subject: ctx.vehicle.object, radius: 40 });
    this.lastText = `your car was flung out of tornado #${tw.id} at ${Math.round(y - tw.y)} m`;
  }

  // ─────────────────────────────── per frame: visuals, fx, sound, sky ───────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    const realDt = ctx.engine.realDt;
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('tornado', null);
    }
    this.trackFlight(dt);
    const q = ctx.quality;
    this.funnel.shellCount = q.isMobile || q.level === 'low' ? 1 : q.level === 'medium' ? 2 : 3;
    this.funnel.begin(this.time % 1800); // tornado clock (only runs with tornadoes): shader noise stays precise
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    let skyW = 0;
    for (const tw of this.list) {
      const c = this.cfg(tw);
      const lx = tw.ax - off.x, lz = tw.az - off.z;
      tw.fireV += ((tw.fireLeft > 0 ? 1 : 0) - tw.fireV) * Math.min(1, dt * 1.2);
      const v: FunnelView = FV;
      v.x = lx;
      v.y = tw.y - 2;
      v.z = lz;
      v.rc = c.rc;
      v.top = c.top;
      v.bendX = tw.bendX;
      v.bendZ = tw.bendZ;
      v.k = smooth(0, 1, tw.k);
      v.fire = tw.fireV;
      v.water = tw.water * (1 - tw.fireV);
      v.rope = tw.rope;
      v.seed = tw.seed;
      v.spin = Math.min(1.6, (c.vmax / c.rc) * 0.9);
      this.funnel.add(v);
      tw.proxy.position.set(lx, tw.y + Math.min(c.ceiling * 0.4, c.top * 0.15), lz);
      const s = this.strength(tw);
      if (s > 0.02) this.particles(tw, c, lx, lz, s, dt);
      // cloud lightning
      tw.boltT -= dt;
      if (tw.boltT <= 0) {
        tw.boltT = rnd(TC.boltEvery[0], TC.boltEvery[1]);
        this.bolt(tw, c, lx, lz);
      }
      // the freight-train roar (overlapping 2.6 s roars every 2 s)
      const d = Math.sqrt((cam.x - lx) ** 2 + (cam.z - lz) ** 2);
      tw.roarT -= dt;
      if (tw.roarT <= 0) {
        tw.roarT = 2;
        const gain = s * Math.pow(Math.max(0, 1 - d / (2500 + c.rc * 10)), 1.6) * (tw.size === 'small' ? 0.55 : tw.size === 'big' ? 0.8 : 1);
        if (gain > 0.03) {
          _ev.set(lx, tw.y + 10, lz);
          ctx.events.emit('meteors.sfx', { kind: 'roar', position: _ev, seconds: 2.6, gain, big: tw.size === 'small' ? 0.2 : tw.size === 'big' ? 0.6 : 1, radius: c.rc });
        }
      }
      const near = Math.max(300, TC.skyNear);
      skyW = Math.max(skyW, TC.skyWeight * Math.min(1, Math.max(0, (3 * near - d) / (2 * near))) * smooth(0, 1, tw.k) * (1 - tw.rope));
    }
    this.funnel.end();
    this.sky(skyW);
    if (!this.list.length && this.weatherHeld) {
      this.weatherHeld = false;
      ctx.env.holdWeather?.('tornado', null);
    }
  }

  private sky(w: number): void {
    const env = this.ctx.env;
    if (w > 0.01) {
      if (!this.skyH) this.skyH = env.pushSkyOverride?.('tornado', w, 3) ?? null;
      else setSkyWeight(this.ctx, this.skyH, w);
    } else if (this.skyH) {
      env.releaseSkyOverride?.(this.skyH, 6);
      this.skyH = null;
    }
  }

  private trackFlight(dt: number): void {
    if (this.flyT < 0) return;
    const { ctx } = this;
    this.flyT += dt;
    const ch = ctx.vehicle.chassis;
    if (!ch || this.flyT > 40) {
      this.flyT = -1;
      return;
    }
    if (this.flyT < 1.5) return;
    const t = ch.translation(_bt);
    const g = groundAt(ctx, t.x, t.z);
    if (t.y - g > 3) return;
    const o = ctx.origin.offset;
    const d = Math.sqrt((t.x + o.x - this.flyAx) ** 2 + (t.z + o.z - this.flyAz) ** 2);
    ctx.events.emit('toast', { text: `🌪️ Landed ${d >= 1000 ? (d / 1000).toFixed(2) + ' km' : Math.round(d) + ' m'} from where the tornado let go`, ms: 2600 });
    this.lastText = `your car landed ${Math.round(d)} m from the fling point`;
    this.flyT = -1;
  }

  private particles(tw: Twister, c: TornadoSizeCfg, lx: number, lz: number, s: number, dt: number): void {
    const { ctx } = this;
    const k = fxKit(ctx);
    if (!k) return;
    const q = ctx.quality;
    const scale = (k.q || 1) * (q.isMobile || q.level === 'low' ? 0.5 : 1);
    const water = tw.water > 0.5;
    const fire = tw.fireLeft > 0;
    // ── dust skirt (main pool) ──
    tw.dustAcc += TC.dustRate * scale * s * dt;
    if (tw.dustAcc > 0) {
      const ex = ctx.fx as unknown as { dustColorAt?(x: number, z: number, out: number[], o?: number): void };
      if (!water && ex.dustColorAt) ex.dustColorAt(lx, lz, _dust, 0);
    }
    let guard = 0;
    while (tw.dustAcc >= 1 && guard++ < 40) {
      tw.dustAcc -= 1;
      const a = Math.random() * Math.PI * 2;
      const r = c.rc * rnd(0.45, 1.6);
      const ux = Math.sin(a), uz = Math.cos(a);
      const vt = c.vmax * s * rnd(0.3, 0.55);
      const sp = k.s.reset();
      sp.x = lx + ux * r;
      sp.y = tw.y + rnd(0.5, c.rc * 0.25);
      sp.z = lz + uz * r;
      sp.vx = -uz * vt - ux * 4;
      sp.vy = rnd(5, 14) * (0.6 + 0.4 * s);
      sp.vz = ux * vt - uz * 4;
      sp.drag = 0.25;
      sp.life = rnd(1.8, 3.2);
      sp.size0 = Math.min(30, c.rc * 0.16);
      sp.size1 = Math.min(70, c.rc * rnd(0.4, 0.65));
      sp.rot = Math.random() * 6.28;
      sp.spin = rnd(-1, 1);
      if (water) {
        sp.cell = CELL.WISP;
        sp.ramp = RAMP.VAPOR;
        sp.tint(0.9, 0.94, 0.98, 0.65);
      } else {
        sp.cell = Math.random() < 0.5 ? CELL.SMOKE_A : CELL.BILLOW;
        sp.ramp = RAMP.DUST;
        const d = rnd(0.85, 1.1);
        sp.tint(_dust[0] * d, _dust[1] * d, _dust[2] * d, 0.75);
      }
      sp.turb = 0.6;
      k.main.emit(sp, k.time);
    }
    // ── debris ring: chips / leaves / shards whirling up the funnel (short-lived, re-emitted along the circle) ──
    tw.chipAcc += TC.chipRate * scale * s * dt;
    guard = 0;
    while (tw.chipAcc >= 1 && guard++ < 30) {
      tw.chipAcc -= 1;
      const hu = Math.random();
      const h = Math.min(c.ceiling * 1.1, c.top * 0.6) * hu * hu;
      const hn = h / c.top;
      const a = Math.random() * Math.PI * 2;
      const r = c.rc * prof(hn) * rnd(0.7, 1.3);
      const ux = Math.sin(a), uz = Math.cos(a);
      const vt = c.vmax * s * rnd(0.7, 1);
      const off = Math.pow(hn, 1.4);
      const sp = k.s.reset();
      sp.x = lx + tw.bendX * off + ux * r;
      sp.y = tw.y + h + 1;
      sp.z = lz + tw.bendZ * off + uz * r;
      sp.vx = -uz * vt;
      sp.vy = TC.updraft * c.vmax * s * rnd(0.3, 0.6);
      sp.vz = ux * vt;
      // centripetal pull (a short arc reads as orbiting)
      sp.ax = (-ux * (vt * vt)) / r * 0.85;
      sp.az = (-uz * (vt * vt)) / r * 0.85;
      sp.life = Math.min(rnd(0.35, 0.7), (0.8 * r) / Math.max(1, vt));
      const big = Math.min(2.2, c.rc / 45);
      sp.size0 = sp.size1 = rnd(0.35, 1.3) * big;
      sp.rot = Math.random() * 6.28;
      sp.spin = rnd(-12, 12);
      const roll = Math.random();
      sp.cell = water ? CELL.DROP : roll < 0.45 ? CELL.CHIP : roll < 0.8 ? CELL.LEAF : CELL.SHARD;
      sp.ramp = water ? RAMP.WATER : RAMP.SOLID;
      if (water) sp.tint(0.85, 0.92, 1, 0.8);
      else if (sp.cell === CELL.LEAF) sp.tint(0.35, 0.45, 0.22, 1);
      else sp.tint(0.42, 0.36, 0.3, 1);
      k.main.emit(sp, k.time);
    }
    // ── firenado: flames climbing the funnel (glow pool) ──
    if (fire) {
      tw.flameAcc += 50 * scale * s * dt;
      guard = 0;
      while (tw.flameAcc >= 1 && guard++ < 20) {
        tw.flameAcc -= 1;
        const hu = Math.random();
        const h = c.top * 0.35 * hu * hu;
        const hn = h / c.top;
        const a = Math.random() * Math.PI * 2;
        const r = c.rc * prof(hn) * rnd(0.3, 0.9);
        const off = Math.pow(hn, 1.4);
        this.flameAt(lx + tw.bendX * off + Math.sin(a) * r, tw.y + h, lz + tw.bendZ * off + Math.cos(a) * r, Math.min(4, c.rc / 20) * rnd(1, 2.2), -Math.cos(a) * c.vmax * 0.4, Math.sin(a) * c.vmax * 0.4);
      }
    }
  }

  private flameAt(x: number, y: number, z: number, size: number, vx = 0, vz = 0): void {
    const k = fxKit(this.ctx);
    if (!k) return;
    const sp = k.s.reset();
    sp.x = x;
    sp.y = y;
    sp.z = z;
    sp.vx = vx;
    sp.vy = rnd(8, 22);
    sp.vz = vz;
    sp.drag = 0.6;
    sp.life = rnd(0.5, 1.1);
    sp.size0 = size * 1.4;
    sp.size1 = size * 3;
    sp.rot = Math.random() * 6.28;
    sp.spin = rnd(-2, 2);
    sp.cell = Math.random() < 0.5 ? CELL.FLAME_A : CELL.FLAME_B;
    sp.ramp = RAMP.FLAME;
    sp.turb = 1;
    k.glow.emit(sp, k.time);
  }

  private bolt(tw: Twister, c: TornadoSizeCfg, lx: number, lz: number): void {
    const ss = this.ctx.features.stormstrike;
    if (!ss || tw.k < 0.6 || tw.ended) return;
    const top = tw.y + c.top * 0.97;
    const R = Math.max(700, c.rc * 9 + c.top * 0.6) * 0.5;
    const a = Math.random() * Math.PI * 2, b = a + rnd(0.8, 2.2);
    const cx = lx + tw.bendX, cz = lz + tw.bendZ;
    try {
      if (Math.random() < 0.3) {
        // now and then one comes down beside the funnel
        const r = c.rc * rnd(1.6, 4);
        _p.set(lx + Math.sin(a) * r, 0, lz + Math.cos(a) * r);
        _p.y = groundAt(this.ctx, _p.x, _p.z);
        _q.set(cx + Math.sin(b) * R * 0.3, top, cz + Math.cos(b) * R * 0.3);
        ss.strike({ from: _q, to: _p, source: 'tornado' });
      } else {
        _p.set(cx + Math.sin(a) * R * rnd(0.2, 0.8), top - rnd(0, 40), cz + Math.cos(a) * R * rnd(0.2, 0.8));
        _q.set(cx + Math.sin(b) * R * rnd(0.2, 0.8), top - rnd(0, 40), cz + Math.cos(b) * R * rnd(0.2, 0.8));
        ss.arc(_p, _q, rnd(1.5, 3), rnd(0.25, 0.45));
        this.ctx.env.addFlash?.(0.25, 0.25);
      }
    } catch (err) {
      reportError('[tornado] bolt failed', err);
    }
  }

  private finish(tw: Twister): void {
    const i = this.list.indexOf(tw);
    if (i >= 0) this.list.splice(i, 1);
    tw.capN = 0;
    tw.proxy.removeFromParent();
    const o = this.ctx.origin.offset;
    _ev.set(tw.ax - o.x, tw.y, tw.az - o.z);
    this.ctx.events.emit('tornado', { id: tw.id, state: 'end', position: _ev, size: tw.size });
  }

  dispose(): void {
    while (this.list.length) this.finish(this.list[0]);
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.sky(0);
    if (this.weatherHeld) this.ctx.env.holdWeather?.('tornado', null);
    if (this.slowT > 0) this.ctx.game.holdTimeScale('tornado', null);
    this.funnel.dispose();
  }
}

const FV: FunnelView = { x: 0, y: 0, z: 0, rc: 0, top: 0, bendX: 0, bendZ: 0, k: 0, fire: 0, water: 0, rope: 0, seed: 0, spin: 0 };
