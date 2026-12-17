import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext, TrailHandle } from '../../../game/contracts';
import type { PlaneEngineInfo } from '../../../plane/types';
import { Rng } from '../../../core/rng';
import { len2, len3 } from '../../../core/math';
import { CONFIG } from '../../../config';
import { groundAt, naturalSurfaceAbs } from '../../airstrikes/util';
import { SCFG } from '../config';
import { BalloonRender, ENV_C, ENV_H, ENV_R, MOUTH_H, SPECIAL_H, SPECIAL_SPHERES, SPECIALS, type SpecialKind } from './BalloonMesh';

/**
 * Y14 · BALLOON FIESTAS. A fiesta = N balloons on a launch field (ABSOLUTE coordinates, so no origin-shift handler:
 * everything is converted to LOCAL at use time). Dawn: they inflate (flat → puffed on its side → upright), lift off in
 * waves, climb to their own altitude band and drift with the wind (stronger and turned `shearDeg` per 1000 m: heights
 * go different ways), land after `flightS` and relaunch. Night: a tethered glow field, burners pulsing together.
 * Hits are ANALYTIC (no Rapier bodies): envelope spheres + basket spheres against the player plane / sky planes (OBB
 * from pose + dims), breakup pieces and the hero, every fixed step. Pierced → streamer falling; burning → burnt in 3 s,
 * a fireball; propane tanks blow; the fire jumps to envelopes within 25 m; an envelope over an engine's intake = ingested.
 */

export type BPhase = 'flat' | 'inflating' | 'ready' | 'flying' | 'landing' | 'down' | 'tethered' | 'pierced' | 'burning' | 'wreck' | 'gone';
export type FiestaMode = 'ascend' | 'glow';
export type Palette = 'classic' | 'neon' | 'violet' | 'synth';

/** Y14-b: what the sky-show sound hears from the fiestas (ABSOLUTE positions). */
export interface FiestaSoundHook {
  /** An envelope caught fire (hit or spread): the whoomp. */
  ignite(ax: number, ay: number, az: number, scale: number): void;
  /** A wave lifted off (the first balloon of it): the field cheers. */
  wave(f: Fiesta, wave: number): void;
}

export interface Balloon {
  i: number;
  special: SpecialKind | null;
  scale: number;
  /** Home spot (ABSOLUTE), its ground; basket floor position (ABSOLUTE) + velocity. */
  hx: number;
  hz: number;
  hy: number;
  ax: number;
  ay: number;
  az: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  phase: BPhase;
  t: number;
  inflate: number;
  deflate: number;
  dRate: number;
  glow: number;
  burn: number;
  burner: number;
  burnerT: number;
  wave: number;
  inflateAt: number;
  inflateS: number;
  launchAt: number;
  targetH: number;
  flightT: number;
  igniteAt: number;
  tankAt: number;
  tanksBlown: boolean;
  ingested: boolean;
  crew: number;
  tilt: number;
  spin: number;
  checkT: number;
  pat: number;
  seed: number;
  cA: number;
  cB: number;
  cC: number;
  trail: TrailHandle | null;
  dummy: THREE.Object3D | null;
}

export interface Fiesta {
  id: number;
  name: string;
  cx: number;
  cz: number;
  gy: number;
  mode: FiestaMode;
  palette: Palette;
  giant: boolean;
  fixed: boolean;
  /** Y14-b: the site it belongs to ('sunrise' = the fixed farmland site, a biome site key), '' = spawned. */
  site: string;
  /** The last wave that lifted off (the crowd cheers once per wave). */
  waveUp: number;
  t: number;
  balloons: Balloon[];
  /** ABSOLUTE bounds of the envelope centres (+ margin), refreshed every frame. */
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  ragT: number;
  ragN: number;
  hits: number;
  fires: number;
  over: boolean;
}

export interface FiestaOpts {
  ax: number;
  az: number;
  name: string;
  count?: number;
  special?: SpecialKind | 'none' | null;
  mode?: FiestaMode;
  palette?: Palette;
  giant?: boolean;
  fixed?: boolean;
  site?: string;
}

const PALETTES: Record<Palette, number[]> = {
  classic: [0xff7a6b, 0xffe39a, 0x5cc8d6, 0xb8a6e8, 0x9ee0c8, 0x8fd0ec, 0xe5383b, 0x2f6fc0, 0xff9f1c, 0xfff4e0, 0x7b4bd1, 0x3fa34d, 0x26262e, 0xffb38a],
  neon: [0xff2bd6, 0xc13bff, 0x2ef2ff, 0x6a2cff, 0xff7ad9, 0xfff4ff, 0x16101e, 0xff4f8b],
  violet: [0xb8a6e8, 0x7b4bd1, 0x4a2a8a, 0xe7dcff, 0x9ee0c8, 0x2a1a44, 0xd06bff],
  /** Y14-b: the neon realm's night fiesta, synth pink with a cyan / violet accent. */
  synth: [0xff2bd6, 0xff4fa3, 0xff7ad9, 0xffb3ec, 0xff2bd6, 0x2ef2ff, 0xc13bff, 0x1a0f24, 0xff6ec7],
};

/** Hittable while upright (the lying envelopes on the field are left alone). */
const HITTABLE: Record<BPhase, boolean> = { flat: false, inflating: false, ready: true, flying: true, landing: true, down: false, tethered: true, pierced: true, burning: true, wreck: false, gone: false };
const AIRBORNE: Record<BPhase, boolean> = { flat: false, inflating: false, ready: false, flying: true, landing: true, down: false, tethered: false, pierced: true, burning: true, wreck: false, gone: false };

const DEG = Math.PI / 180;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _c = new THREE.Vector3();
const _l = new THREE.Vector3();
const _qi = new THREE.Quaternion();
const _rt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _rv: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const ZERO = new THREE.Vector3();

/** Hit kinds of `balloonHit`. */
export type BalloonHitKind = 'pierce' | 'fire' | 'ingest';

export class Fiestas {
  readonly list: Fiesta[] = [];
  render: BalloonRender | null = null;
  private seq = 0;
  /** Y14-b: the show sound (burner roar is read from the balloons; ignitions and waves are pushed here). */
  sound: FiestaSoundHook | null = null;
  private dummies: THREE.Object3D[] = [];
  private slowT = 0;
  private slowCool = 0;
  private burst = 0;
  private burstT = 0;
  /** Totals since boot (agent state). */
  pierced = 0;
  burned = 0;
  ingested = 0;
  tanks = 0;

  constructor(private ctx: GameContext) {}

  init(cap: number): void {
    this.render = new BalloonRender(this.ctx, cap);
  }

  dispose(): void {
    for (const f of this.list) this.drop(f);
    this.list.length = 0;
    for (const d of this.dummies) d.removeFromParent();
    this.dummies.length = 0;
    this.render?.dispose();
    this.render = null;
    if (this.slowT > 0) this.ctx.game.holdTimeScale('skyshow', null);
  }

  get count(): number {
    let n = 0;
    for (const f of this.list) n += f.balloons.length;
    return n;
  }

  perSite(): number {
    const q = this.ctx.quality.level as string;
    const C = SCFG.balloons.count;
    return q === 'low' ? C.low : q === 'medium' ? C.medium : C.high;
  }

  // ───────────────────────────── creating ─────────────────────────────
  create(o: FiestaOpts): Fiesta | string {
    const B = SCFG.balloons;
    if (this.list.length >= B.maxFiestas) {
      // the oldest spawned one makes room
      const old = this.list.find((f) => !f.fixed);
      if (!old) return `error: ${B.maxFiestas} fiestas already fly (balloons clear)`;
      this.remove(old);
    }
    const n = THREE.MathUtils.clamp(Math.round(o.count ?? this.perSite()), 1, 90);
    const mode: FiestaMode = o.mode ?? (this.ctx.env.nightFactor > 0.5 ? 'glow' : 'ascend');
    const giant = !!o.giant;
    const f: Fiesta = {
      id: ++this.seq, name: o.name, cx: o.ax, cz: o.az, gy: naturalSurfaceAbs(o.ax, o.az), mode, palette: o.palette ?? 'classic', giant, fixed: !!o.fixed, site: o.site ?? '', waveUp: -1, t: 0, balloons: [],
      minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0, ragT: 0, ragN: 0, hits: 0, fires: 0, over: false,
    };
    const rng = Rng.from(CONFIG.game.seed, Math.round(o.ax), Math.round(o.az), 0xba11);
    const pal = PALETTES[f.palette];
    // specials: one per fiesta (giants: four), unless asked for none
    const specials: SpecialKind[] = [];
    if (o.special !== 'none') {
      if (o.special) specials.push(o.special);
      else specials.push(SPECIALS[rng.int(0, SPECIALS.length - 1)]);
      if (giant) for (const k of SPECIALS) if (!specials.includes(k) && specials.length < 4) specials.push(k);
    }
    for (let i = 0; i < n; i++) {
      const sp = i < specials.length && n > 4 ? specials[i] : null;
      let cA = pal[rng.int(0, pal.length - 1)];
      let cB = pal[rng.int(0, pal.length - 1)];
      if (cB === cA) cB = pal[(pal.indexOf(cA) + 3) % pal.length];
      const cC = pal[rng.int(0, pal.length - 1)];
      if (f.palette === 'classic' && rng.chance(0.2)) cA = 0xfff4e0;
      const b: Balloon = {
        i, special: sp, scale: (sp ? (sp === 'whale' ? 1.25 : 1) : rng.range(0.88, 1.1)) * (giant ? 3 : 1),
        hx: 0, hz: 0, hy: 0, ax: 0, ay: 0, az: 0, vx: 0, vy: 0, vz: 0, yaw: 0,
        phase: 'flat', t: 0, inflate: 0, deflate: 0, dRate: 0, glow: 0, burn: 0, burner: 0, burnerT: rng.range(0, 3), wave: 0, inflateAt: 0, inflateS: 30, launchAt: 0,
        targetH: 500, flightT: 0, igniteAt: -1, tankAt: -1, tanksBlown: false, ingested: false, crew: 3, tilt: 0, spin: rng.range(-1, 1), checkT: rng.range(0, 1),
        pat: rng.int(0, 5), seed: rng.next(), cA, cB, cC, trail: null, dummy: null,
      };
      f.balloons.push(b);
    }
    this.layout(f, rng);
    this.restart(f);
    this.list.push(f);
    return f;
  }

  /** Field spots: a jittered grid (glow mode: denser, the fire must be able to jump). Specials in the middle. */
  private layout(f: Fiesta, rng: Rng): void {
    const B = SCFG.balloons;
    const n = f.balloons.length;
    const sp = (f.mode === 'glow' ? B.glowSpacing : B.spacing) * (f.giant ? 2.6 : 1);
    const cols = Math.max(1, Math.ceil(Math.sqrt(n * 1.2)));
    const rows = Math.ceil(n / cols);
    // envelopes lie downwind for the cold inflation
    const w = this.ctx.env.wind;
    const yaw = w && len2(w.x, w.z) > 0.5 ? Math.atan2(w.x, w.z) : 0.6;
    const off = this.ctx.origin.offset;
    // specials (bigger) take the centre spots
    const order: number[] = [];
    const cr = (rows - 1) / 2, cc = (cols - 1) / 2;
    for (let k = 0; k < rows * cols; k++) order.push(k);
    order.sort((a, b) => len2(Math.floor(a / cols) - cr, (a % cols) - cc) - len2(Math.floor(b / cols) - cr, (b % cols) - cc));
    let k = 0;
    for (const b of f.balloons) {
      const cell = order[k++] ?? k;
      const r = Math.floor(cell / cols), c = cell % cols;
      const j = f.mode === 'glow' ? 1.5 : 4;
      const lx = (c - cc) * sp * (b.special ? 1 : 1) + rng.range(-j, j);
      const lz = (r - cr) * sp + rng.range(-j, j);
      b.hx = f.cx + lx;
      b.hz = f.cz + lz;
      b.yaw = yaw + rng.range(-0.25, 0.25);
      b.hy = this.groundAbs(b.hx, b.hz, off);
    }
  }

  private groundAbs(ax: number, az: number, off: THREE.Vector3): number {
    const lx = ax - off.x, lz = az - off.z;
    const cam = this.ctx.engine.camera.position;
    // exact near the camera (streamed terrain), the pure natural height far away
    if (len2(lx - cam.x, lz - cam.z) < 1500) {
      const g = groundAt(this.ctx, lx, lz);
      if (Number.isFinite(g)) return g;
    }
    return naturalSurfaceAbs(ax, az);
  }

  /** Back to the start of its schedule (R, `balloons ascend` / `glow`). */
  restart(f: Fiesta, mode?: FiestaMode): void {
    const B = SCFG.balloons;
    if (mode && mode !== f.mode) {
      f.mode = mode;
      this.layout(f, Rng.from(CONFIG.game.seed, Math.round(f.cx), Math.round(f.cz), 0xba11));
    }
    f.t = 0;
    f.waveUp = -1;
    f.hits = 0;
    f.fires = 0;
    const n = f.balloons.length;
    const waves = Math.max(1, Math.ceil(n / B.waveSize));
    const rng = Rng.from(CONFIG.game.seed, f.id, 0x5ca1e);
    for (const b of f.balloons) {
      this.stopTrail(b);
      b.ax = b.hx;
      b.az = b.hz;
      b.ay = b.hy;
      b.vx = b.vy = b.vz = 0;
      b.deflate = 0;
      b.burn = 0;
      b.burner = 0;
      b.igniteAt = -1;
      b.tankAt = -1;
      b.tanksBlown = false;
      b.ingested = false;
      b.crew = 3;
      b.tilt = 0;
      b.flightT = 0;
      b.t = 0;
      // specials go up in the second wave (the crowd's favourite, mid-ascension)
      b.wave = b.special ? Math.min(1, waves - 1) : Math.floor(b.i / B.waveSize) % waves;
      b.inflateAt = b.wave * B.waveGap + rng.range(0, 6);
      b.inflateS = B.inflateS * rng.range(0.72, 0.95);
      b.launchAt = B.inflateS + b.wave * B.waveGap + rng.range(0, 7);
      b.targetH = B.altMin + (B.altMax - B.altMin) * THREE.MathUtils.clamp((b.wave + rng.range(0.05, 0.95)) / waves, 0, 1);
      if (f.mode === 'glow') {
        b.phase = 'tethered';
        b.inflate = 1;
      } else {
        b.phase = 'flat';
        b.inflate = 0;
      }
    }
  }

  /** Ascension right now: every balloon inflated in ≈ 10 s, the waves lift off from 15 s. */
  ascendNow(f: Fiesta): void {
    this.restart(f, 'ascend');
    const B = SCFG.balloons;
    for (const b of f.balloons) {
      b.inflateAt = Math.min(b.inflateAt, 0.5 + b.i * 0.05);
      b.inflateS = Math.min(b.inflateS, 12);
      b.launchAt = 15 + b.wave * B.waveGap + (b.launchAt - B.inflateS - b.wave * B.waveGap);
    }
  }

  remove(f: Fiesta): void {
    const i = this.list.indexOf(f);
    if (i >= 0) this.list.splice(i, 1);
    this.drop(f);
  }

  private drop(f: Fiesta): void {
    f.over = true;
    for (const b of f.balloons) this.stopTrail(b);
  }

  nearest(x: number, z: number): Fiesta | null {
    let best: Fiesta | null = null, bd = Infinity;
    for (const f of this.list) {
      const d = len2(f.cx - x, f.cz - z);
      if (d < bd) {
        bd = d;
        best = f;
      }
    }
    return best;
  }

  // ───────────────────────────── simulation (per frame) ─────────────────────────────
  update(dt: number, realDt: number): void {
    const R = this.render;
    if (!R) return;
    this.slowCool -= realDt;
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('skyshow', null);
    }
    this.burstT -= dt;
    if (this.burstT <= 0) this.burst = 0;
    R.begin();
    if (dt > 0) for (const f of this.list) this.step(f, dt);
    for (const f of this.list) this.draw(f, R);
    R.end();
  }

  private step(f: Fiesta, dt: number): void {
    const B = SCFG.balloons;
    f.t += dt;
    f.ragT -= dt;
    if (f.ragT <= 0) {
      f.ragT = 10;
      f.ragN = 0;
    }
    const night = this.ctx.env.nightFactor;
    const env = this.ctx.env.wind;
    // base wind (horizontal), a calm sky still drifts
    let wx = env ? env.x : 0, wz = env ? env.z : 0;
    let ws = len2(wx, wz);
    if (ws < B.minWind) {
      const a = ws > 0.2 ? Math.atan2(wx, wz) : 2.2 + f.id;
      ws = B.minWind;
      wx = Math.sin(a) * ws;
      wz = Math.cos(a) * ws;
    }
    const kv = 1 - Math.exp(-dt / Math.max(0.5, B.tau));
    const kh = 1 - Math.exp(-dt / 10);
    // glow mode: one pulse for all, a ripple across the field
    const pulse = f.mode === 'glow' ? (f.t % B.pulseS) / B.pulseS : 0;
    const rip = f.mode === 'glow' ? ((f.t % B.rippleS) / B.rippleS) * 1.6 - 0.3 : -9;
    let fireSpread = false;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const b of f.balloons) {
      b.t += dt;
      // fire fuse (spread)
      if (b.igniteAt >= 0 && f.t >= b.igniteAt) {
        b.igniteAt = -1;
        this.ignite(f, b);
      }
      switch (b.phase) {
        case 'flat':
          b.burner = 0;
          if (f.t >= b.inflateAt) this.setPhase(b, 'inflating');
          break;
        case 'inflating':
          b.inflate = Math.min(1, b.t / b.inflateS);
          // the burner stands it up (second half)
          b.burner = b.inflate > 0.55 ? (Math.sin(b.t * 5 + b.seed * 9) > -0.2 ? 1 : 0.3) : 0;
          if (b.inflate >= 1) this.setPhase(b, 'ready');
          break;
        case 'ready':
          b.inflate = 1;
          this.burnerCycle(b, dt, 0.35);
          if (f.mode === 'glow') this.setPhase(b, 'tethered');
          else if (f.t >= b.launchAt) {
            this.setPhase(b, 'flying');
            b.flightT = 0;
            if (b.wave > f.waveUp) {
              f.waveUp = b.wave;
              this.sound?.wave(f, b.wave);
            }
            b.vy = 0.5;
          }
          break;
        case 'flying':
        case 'landing': {
          b.flightT += dt;
          const h = b.ay - f.gy;
          let vyT: number;
          if (b.phase === 'flying') {
            vyT = THREE.MathUtils.clamp((b.targetH - h) * 0.04, -B.vMax, B.vMax);
            if (b.flightT > B.flightS) this.setPhase(b, 'landing');
          } else vyT = -2;
          b.vy += (vyT - b.vy) * kv;
          this.burnerCycle(b, dt, vyT > b.vy + 0.15 || vyT > 0.6 ? 0.55 : 0.08);
          // drift: stronger and turned with height
          const hh = Math.max(0, h);
          const a = (B.shearDeg * DEG * hh) / 1000;
          const s = Math.min(B.maxDrift / ws, 1 + hh / B.windH);
          const c = Math.cos(a), sn = Math.sin(a);
          const tx = (wx * c + wz * sn) * s, tz = (-wx * sn + wz * c) * s;
          b.vx += (tx - b.vx) * kh;
          b.vz += (tz - b.vz) * kh;
          b.ax += b.vx * dt;
          b.ay += b.vy * dt;
          b.az += b.vz * dt;
          b.checkT -= dt;
          if (b.checkT <= 0) {
            b.checkT = b.phase === 'landing' || h < 60 ? 0.1 : 0.5;
            const g = this.groundAbs(b.ax, b.az, this.ctx.origin.offset);
            if (b.ay <= g + 0.05) {
              b.ay = g;
              if (b.phase === 'landing') {
                this.setPhase(b, 'down');
                b.vx = b.vy = b.vz = 0;
                b.dRate = 1 / 10;
              } else b.vy = Math.max(b.vy, 1.5);
            }
          }
          break;
        }
        case 'down':
          b.burner = 0;
          b.deflate = Math.min(1, b.deflate + b.dRate * dt);
          if (b.deflate >= 1 && b.t > 14) this.setPhase(b, 'wreck');
          break;
        case 'tethered': {
          b.inflate = 1;
          // all burners together every pulseS, the ripple a beat brighter
          const on = pulse < 0.38 ? 1 : 0;
          const u = ((b.hx - f.cx) * 0.7 + (b.hz - f.cz) * 0.7) / 300 + 0.5;
          const ripple = Math.max(0, 1 - Math.abs(u - rip) * 8);
          b.burner += ((on ? 1 : 0.06) + ripple - b.burner) * Math.min(1, dt * 12);
          break;
        }
        case 'pierced': {
          b.burner = 0;
          b.deflate = Math.min(1, b.deflate + b.dRate * dt);
          const grounded = b.ay <= b.hy + 0.01 && b.vy === 0;
          if (!grounded) this.fall(f, b, dt, -B.fallPierced * (0.35 + 0.65 * b.deflate));
          else if (b.deflate >= 1) this.setPhase(b, 'wreck');
          break;
        }
        case 'burning': {
          b.burner = 0;
          b.burn = Math.min(1.25, b.burn + dt / Math.max(0.5, B.burnS));
          fireSpread = true;
          if (b.burn >= 1) b.deflate = Math.min(1, b.deflate + dt * 0.6);
          if (b.vy !== 0 || b.ay > b.hy + 0.5) this.fall(f, b, dt, b.burn >= 1 ? -38 : -6);
          else if (b.burn >= 1.25) this.setPhase(b, 'wreck');
          if (b.tankAt >= 0 && b.t >= b.tankAt && !b.tanksBlown) this.blowTanks(f, b);
          break;
        }
        case 'wreck':
          b.burner = 0;
          if (b.burn > 0 && b.burn < 1.25) {
            b.burn = Math.min(1.25, b.burn + dt * 0.3);
            fireSpread = true;
          }
          if (b.tankAt >= 0 && b.t >= b.tankAt && !b.tanksBlown) this.blowTanks(f, b);
          if (b.t > B.wreckS) this.relaunch(f, b);
          break;
        case 'gone':
          if (b.t > 5) this.relaunch(f, b);
          break;
      }
      // on the ground: settle onto the streamed terrain once it is there (created far away = natural height)
      if (!AIRBORNE[b.phase] && b.phase !== 'gone') {
        b.checkT -= dt;
        if (b.checkT <= 0) {
          b.checkT = 2 + (b.i % 7) * 0.1;
          const g = this.groundAbs(b.ax, b.az, this.ctx.origin.offset);
          if (Math.abs(b.ay - b.hy) < 0.5) b.ay = g;
          if (b.ax === b.hx && b.az === b.hz) b.hy = g;
        }
      }
      // glow: burner light through the fabric (night: a lantern)
      const gT = b.phase === 'tethered' ? (0.12 + b.burner * 0.95) * (0.3 + 0.7 * night) : b.burner * (0.15 + 0.6 * night);
      b.glow += (gT - b.glow) * Math.min(1, dt * 10);
      // bounds of the envelope centres
      if (HITTABLE[b.phase]) {
        const cy = b.ay + MOUTH_H + this.centreH(b);
        const r = this.radius(b) + 8;
        if (b.ax - r < minX) minX = b.ax - r;
        if (b.ax + r > maxX) maxX = b.ax + r;
        if (b.az - r < minZ) minZ = b.az - r;
        if (b.az + r > maxZ) maxZ = b.az + r;
        if (b.ay - 4 < minY) minY = b.ay - 4;
        if (cy + r > maxY) maxY = cy + r;
      }
    }
    f.minX = minX;
    f.maxX = maxX;
    f.minY = minY;
    f.maxY = maxY;
    f.minZ = minZ;
    f.maxZ = maxZ;
    if (fireSpread) this.spread(f);
  }

  private burnerCycle(b: Balloon, dt: number, duty: number): void {
    b.burnerT += dt;
    const per = 2.6;
    const ph = (b.burnerT % per) / per;
    const on = ph < duty ? 1 : 0;
    b.burner += (on - b.burner) * Math.min(1, dt * 14);
  }

  private setPhase(b: Balloon, p: BPhase): void {
    b.phase = p;
    b.t = 0;
  }

  /** Falling (pierced / burning): vertical speed eases to vyT, horizontal decays, the basket tumbles; ground = impact. */
  private fall(f: Fiesta, b: Balloon, dt: number, vyT: number): void {
    const k = 1 - Math.exp(-dt / 1.6);
    b.vy += (vyT - b.vy) * k;
    b.vx -= b.vx * Math.min(1, dt * 0.25);
    b.vz -= b.vz * Math.min(1, dt * 0.25);
    b.ax += b.vx * dt;
    b.ay += b.vy * dt;
    b.az += b.vz * dt;
    b.tilt += b.spin * dt * (0.4 + Math.min(1, -b.vy / 30));
    b.checkT -= dt;
    if (b.checkT > 0 && b.ay - b.hy > 80) return;
    b.checkT = 0.08;
    const g = this.groundAbs(b.ax, b.az, this.ctx.origin.offset);
    if (b.ay > g) return;
    // impact
    b.ay = g;
    b.hy = g;
    const v = -b.vy;
    b.vx = b.vy = b.vz = 0;
    b.tilt = 1.2 * Math.sign(b.spin || 1);
    const off = this.ctx.origin.offset;
    _v.set(b.ax - off.x, g + 0.5, b.az - off.z);
    if (v > 6) this.ctx.fx.dust(_v, Math.min(1.5, v / 20), 0xb9a98a);
    if (b.phase === 'burning') {
      this.stopTrail(b);
      // the tanks go off on the ground (if they haven't up there)
      if (!b.tanksBlown) b.tankAt = 0.25 + Math.random() * 0.6;
      this.setPhase(b, 'wreck');
    } else {
      b.deflate = 1;
      this.setPhase(b, 'wreck');
      if (!b.tanksBlown && v > 10 && Math.random() < 0.5) b.tankAt = 0.3;
    }
  }

  private relaunch(f: Fiesta, b: Balloon): void {
    // far from the camera: straight home; near: it waits (nobody sees a wreck vanish)
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    if (b.phase === 'wreck' && len3(b.ax - off.x - cam.x, b.ay - cam.y, b.az - off.z - cam.z) < 600 && b.t < SCFG.balloons.wreckS * 3) return;
    this.stopTrail(b);
    b.ax = b.hx;
    b.az = b.hz;
    b.ay = b.hy = this.groundAbs(b.hx, b.hz, off);
    b.vx = b.vy = b.vz = 0;
    b.deflate = 0;
    b.burn = 0;
    b.tilt = 0;
    b.tanksBlown = false;
    b.tankAt = -1;
    b.ingested = false;
    b.crew = 3;
    b.flightT = 0;
    if (f.mode === 'glow') {
      b.inflate = 0;
      this.setPhase(b, 'inflating');
      b.inflateS = 20;
      // inflating → ready → back to tethered below
      b.launchAt = Infinity;
    } else {
      b.inflate = 0;
      this.setPhase(b, 'flat');
      b.inflateAt = f.t + 4 + Math.random() * 30;
      b.inflateS = SCFG.balloons.inflateS * 0.8;
      b.launchAt = b.inflateAt + b.inflateS + 4 + Math.random() * 10;
    }
  }

  // ───────────────────────────── geometry helpers ─────────────────────────────
  /** Envelope sphere centre over the mouth (m) and radius (standard: one sphere; specials: their biggest). */
  centreH(b: Balloon): number {
    if (b.special) return SPECIAL_SPHERES[b.special][1] * b.scale;
    return ENV_C * b.scale;
  }

  radius(b: Balloon): number {
    if (b.special) {
      const s = SPECIAL_SPHERES[b.special];
      let r = 0;
      for (let k = 0; k < s.length; k += 4) r = Math.max(r, len3(s[k], s[k + 1] - s[1], s[k + 2]) + s[k + 3]);
      return r * b.scale;
    }
    return (ENV_R + 0.8) * b.scale;
  }

  /** ABSOLUTE envelope centre of a balloon (the first sphere) into out. */
  centre(b: Balloon, out: THREE.Vector3): THREE.Vector3 {
    return out.set(b.ax, b.ay + MOUTH_H + this.centreH(b), b.az);
  }

  // ───────────────────────────── hits (fixed step) ─────────────────────────────
  /** Every hitter against every fiesta: the player plane, sky planes, breakup pieces, the hero. */
  fixedUpdate(): void {
    if (!this.list.length) return;
    const { ctx } = this;
    const off = ctx.origin.offset;
    // the player plane
    const P = ctx.planes;
    if (ctx.game.mode === 'plane' && P.active && P.visual && P.state.phase === 'flying') {
      const s = P.state;
      this.plane(s.position, s.quaternion, s.velocity, P.visual.dims, P.visual.engines, -1, off);
    }
    // sky planes (formations, air show teams, traffic, falling ones too)
    const sky = ctx.skyTraffic;
    if (sky) {
      const all = sky.all();
      for (let i = 0; i < all.length; i++) {
        const p = all[i];
        if (p.gone || !p.tracked.body) continue;
        this.plane(p.pos, p.visual.root.quaternion, p.vel, p.visual.dims, p.visual.engines, p.id, off);
      }
    }
    // wreck pieces
    const pieces = ctx.breakup.pieces;
    for (let i = 0; i < pieces.length; i++) {
      const pc = pieces[i];
      let t: RAPIER_T.Vector;
      try {
        t = pc.body.translation(_rt);
      } catch {
        continue;
      }
      if (!this.inAny(t.x + off.x, t.y, t.z + off.z, 20)) continue;
      const lv = pc.body.linvel(_rv);
      const sp = len3(lv.x, lv.y, lv.z);
      if (sp < 12) continue;
      _w.set(lv.x, lv.y, lv.z);
      this.sphere(t.x + off.x, t.y, t.z + off.z, THREE.MathUtils.clamp(0.3 * Math.cbrt(pc.mass), 1, 10), _w, pc.burning > 0.3);
    }
    // the hero (or anything flying in another mode) punches through
    const mode = ctx.game.mode as string;
    if (mode !== 'car' && mode !== 'plane') {
      const p = ctx.control.active?.focus;
      if (p && this.inAny(p.x + off.x, p.y, p.z + off.z, 4)) this.sphere(p.x + off.x, p.y, p.z + off.z, 1.4, ZERO, false);
    }
  }

  private inAny(x: number, y: number, z: number, r: number): boolean {
    for (const f of this.list) if (x > f.minX - r && x < f.maxX + r && z > f.minZ - r && z < f.maxZ + r && y > f.minY - r && y < f.maxY + r) return true;
    return false;
  }

  /** A plane OBB (LOCAL pose; body x = left wing, z = nose) against the envelopes / baskets. id −1 = yours. */
  private plane(pos: THREE.Vector3, quat: THREE.Quaternion, vel: THREE.Vector3, dims: { length: number; span: number; height: number }, engines: readonly PlaneEngineInfo[], id: number, off: THREE.Vector3): void {
    const R0 = 0.5 * len3(dims.length, dims.span, dims.height);
    const px = pos.x + off.x, pz = pos.z + off.z;
    if (!this.inAny(px, pos.y, pz, R0)) return;
    const hx = dims.span / 2, hy = Math.max(1.2, dims.height / 2), hz = dims.length / 2;
    _qi.copy(quat).invert();
    for (const f of this.list) {
      if (px < f.minX - R0 || px > f.maxX + R0 || pz < f.minZ - R0 || pz > f.maxZ + R0) continue;
      for (const b of f.balloons) {
        if (!HITTABLE[b.phase]) continue;
        const r = this.radius(b);
        const cy = b.ay + MOUTH_H + this.centreH(b);
        // broad: bounding spheres
        if (len3(b.ax - px, cy - pos.y, b.az - pz) > r + R0 + 2) continue;
        // envelope spheres
        const hitEnv = b.phase !== 'burning' || b.burn < 1 ? this.envelopeHit(b, pos, off, hx, hy, hz) : false;
        // basket
        _c.set(b.ax - off.x, b.ay + 0.7, b.az - off.z).sub(pos).applyQuaternion(_qi);
        const bx = THREE.MathUtils.clamp(_c.x, -hx, hx), by = THREE.MathUtils.clamp(_c.y, -hy, hy), bz = THREE.MathUtils.clamp(_c.z, -hz, hz);
        const hitBasket = len3(_c.x - bx, _c.y - by, _c.z - bz) < 1.3 && !b.ingested;
        if (!hitEnv && !hitBasket) continue;
        // relative speed (balloons barely move)
        const rel = len3(vel.x - b.vx, vel.y - b.vy, vel.z - b.vz);
        if (hitBasket) {
          b.ingested = true;
          if (rel > SCFG.balloons.basketTear) {
            const side: 'L' | 'R' | null = _c.x > hx * 0.3 ? 'L' : _c.x < -hx * 0.3 ? 'R' : null;
            if (side) this.tearTip(id, side);
          }
          this.basketSmash(f, b, vel);
        }
        if (hitEnv) {
          // ingested: an engine intake inside an envelope sphere
          let eng = -1;
          if (!b.ingested) {
            for (const e of engines) {
              _w.copy(e.thrustPoint).applyQuaternion(quat).add(pos);
              if (this.pointIn(b, _w.x + off.x, _w.y, _w.z + off.z, e.radius + 0.5)) {
                eng = e.index;
                break;
              }
            }
          }
          if (eng > 0) {
            b.ingested = true;
            this.ingest(f, b, id, eng, engines, vel);
          } else {
            // near the mouth (the burner) = fire, else a tear
            const low = pos.y < b.ay + MOUTH_H + this.centreH(b) * 0.55;
            this.hit(f, b, low && rel > 30 ? 'fire' : 'pierce', vel);
          }
        }
      }
    }
  }

  /** Envelope spheres vs the plane box; the contact point (LOCAL) is left in _l. */
  private envelopeHit(b: Balloon, pos: THREE.Vector3, off: THREE.Vector3, hx: number, hy: number, hz: number): boolean {
    const shrink = b.phase === 'pierced' ? 1 - 0.7 * b.deflate : 1;
    const n = b.special ? SPECIAL_SPHERES[b.special].length / 4 : 1;
    for (let k = 0; k < n; k++) {
      this.sphereCentre(b, k, _c);
      const r = this.sphereR(b, k) * shrink;
      _l.set(_c.x - off.x, _c.y, _c.z - off.z);
      _w.copy(_l).sub(pos).applyQuaternion(_qi);
      const cx = THREE.MathUtils.clamp(_w.x, -hx, hx), cy = THREE.MathUtils.clamp(_w.y, -hy, hy), cz = THREE.MathUtils.clamp(_w.z, -hz, hz);
      if (len3(_w.x - cx, _w.y - cy, _w.z - cz) < r) return true;
    }
    return false;
  }

  /** ABSOLUTE centre of envelope sphere k. */
  private sphereCentre(b: Balloon, k: number, out: THREE.Vector3): THREE.Vector3 {
    const y0 = b.ay + MOUTH_H;
    if (!b.special) return out.set(b.ax, y0 + ENV_C * b.scale, b.az);
    const s = SPECIAL_SPHERES[b.special];
    const lx = s[k * 4] * b.scale, ly = s[k * 4 + 1] * b.scale, lz = s[k * 4 + 2] * b.scale;
    const c = Math.cos(b.yaw), sn = Math.sin(b.yaw);
    return out.set(b.ax + lx * c + lz * sn, y0 + ly, b.az - lx * sn + lz * c);
  }

  private sphereR(b: Balloon, k: number): number {
    if (!b.special) return (ENV_R + 0.8) * b.scale;
    return SPECIAL_SPHERES[b.special][k * 4 + 3] * b.scale;
  }

  private pointIn(b: Balloon, x: number, y: number, z: number, pad: number): boolean {
    const n = b.special ? SPECIAL_SPHERES[b.special].length / 4 : 1;
    for (let k = 0; k < n; k++) {
      this.sphereCentre(b, k, _c);
      if (len3(x - _c.x, y - _c.y, z - _c.z) < this.sphereR(b, k) + pad) return true;
    }
    return false;
  }

  /** A sphere hitter (wreck piece, hero), ABSOLUTE centre. */
  private sphere(x: number, y: number, z: number, r: number, vel: THREE.Vector3, burning: boolean): void {
    for (const f of this.list) {
      if (x < f.minX - r || x > f.maxX + r || z < f.minZ - r || z > f.maxZ + r) continue;
      for (const b of f.balloons) {
        if (!HITTABLE[b.phase] || b.phase === 'pierced' || b.phase === 'burning') continue;
        if (this.pointIn(b, x, y, z, r)) this.hit(f, b, burning ? 'fire' : 'pierce', vel);
      }
    }
  }

  // ───────────────────────────── outcomes ─────────────────────────────
  hit(f: Fiesta, b: Balloon, kind: BalloonHitKind, vel: THREE.Vector3): void {
    if (b.phase === 'burning' || (b.phase === 'pierced' && kind === 'pierce')) return;
    const off = this.ctx.origin.offset;
    this.centre(b, _c);
    _v.set(_c.x - off.x, _c.y, _c.z - off.z);
    _w.copy(vel).multiplyScalar(0.25);
    f.hits++;
    this.countBurst();
    this.ctx.fx.debrisBurst?.({ position: _v, velocity: _w, count: b.scale > 1.5 ? 60 : 34, size: 1.6 * Math.min(2, b.scale), kind: 'paper' });
    this.ctx.events.emit('balloonHit', { position: _v, kind });
    // knocked along a little
    b.vx += vel.x * 0.04;
    b.vz += vel.z * 0.04;
    if (kind === 'fire') {
      this.ignite(f, b);
      this.jump(f, b, vel, 2);
      return;
    }
    this.pierced++;
    const airborne = AIRBORNE[b.phase] || b.ay > b.hy + 3;
    b.dRate = 1 / (4 + Math.random() * 4);
    if (!airborne) b.vy = 0;
    else b.vy = Math.min(b.vy, 0);
    this.setPhase(b, 'pierced');
    if (airborne) this.jump(f, b, vel, 1);
  }

  /** Fire: burns in burnS, falls as a fireball; mid-air tank blast 40 %. */
  ignite(f: Fiesta, b: Balloon): void {
    if (b.phase === 'burning' || b.phase === 'gone' || (b.phase === 'wreck' && b.burn > 0)) return;
    const airborne = AIRBORNE[b.phase] || b.ay > b.hy + 3;
    f.fires++;
    this.burned++;
    this.sound?.ignite(b.ax, b.ay + ENV_C * b.scale, b.az, b.scale);
    b.burn = Math.max(b.burn, 0.01);
    b.igniteAt = -1;
    if (b.phase === 'flat' || b.phase === 'inflating' || b.phase === 'down') {
      // on the ground: the fabric burns where it lies
      b.inflate = Math.max(b.inflate, 0.3);
      this.setPhase(b, 'wreck');
      b.burn = 0.05;
      if (!b.tanksBlown) b.tankAt = 4 + Math.random() * 4;
      return;
    }
    this.setPhase(b, 'burning');
    if (!airborne) b.vy = 0;
    if (!b.tanksBlown) b.tankAt = airborne && Math.random() < SCFG.balloons.tankAirChance ? SCFG.balloons.burnS + 0.4 + Math.random() * 1.6 : !airborne ? 4 + Math.random() * 3 : -1;
    if (airborne) this.attachTrail(b);
  }

  private ingest(f: Fiesta, b: Balloon, id: number, eng: number, engines: readonly PlaneEngineInfo[], vel: THREE.Vector3): void {
    const { ctx } = this;
    this.ingested++;
    if (id < 0) {
      const st = ctx.planes.state.engines[eng - 1];
      if (!st || st.status === 'ok') ctx.planes.explodeEngine(eng);
    } else {
      const e = engines.find((x) => x.index === eng);
      if (e) ctx.skyTraffic?.damage(id, e.part, 70, 'impact');
    }
    const off = ctx.origin.offset;
    this.centre(b, _c);
    _v.set(_c.x - off.x, _c.y, _c.z - off.z);
    ctx.events.emit('balloonHit', { position: _v, kind: 'ingest' });
    ctx.events.emit('toast', { text: `🎈 BALLOON INGESTED · engine ${eng}`, ms: 1800 });
    // shredded through the fan: the rest of it goes down burning
    this.hit(f, b, 'fire', vel);
  }

  private tearTip(id: number, side: 'L' | 'R'): void {
    const { ctx } = this;
    if (id < 0) {
      ctx.planes.breakWing?.(side, 'far');
      return;
    }
    const p = ctx.skyTraffic?.byId(id);
    if (!p) return;
    const v = p.visual.partByName;
    const tip = v[`wing${side}3`] ? `wing${side}3` : v[`wing${side}2`] ? `wing${side}2` : `wing${side}1`;
    ctx.skyTraffic?.damage(id, tip, 900, 'impact');
  }

  private basketSmash(f: Fiesta, b: Balloon, vel: THREE.Vector3): void {
    const off = this.ctx.origin.offset;
    _v.set(b.ax - off.x, b.ay + 0.8, b.az - off.z);
    _w.copy(vel).multiplyScalar(0.3);
    this.ctx.fx.debrisBurst?.({ position: _v, velocity: _w, count: 24, size: 0.8, kind: 'panel' });
    this.jump(f, b, vel, 3);
    b.vx += vel.x * 0.08;
    b.vy += Math.max(-10, vel.y * 0.08);
    b.vz += vel.z * 0.08;
    b.spin = (Math.random() - 0.5) * 6;
    if (!b.tanksBlown && Math.random() < 0.5) {
      b.tankAt = 0.15;
      if (b.phase !== 'burning') this.ignite(f, b);
      b.tankAt = Math.min(b.tankAt < 0 ? 0.15 : b.tankAt, 0.15);
    } else if (b.phase !== 'burning') this.hit(f, b, 'pierce', vel);
  }

  /** The crew jump / are thrown out (C03 ragdolls; without them nobody is shown falling). */
  private jump(f: Fiesta, b: Balloon, vel: THREE.Vector3, n: number): void {
    const R = this.ctx.ragdolls;
    if (!R || b.crew <= 0) return;
    if (b.ay - b.hy < 4) return; // on the ground: they run off (the basket keeps them)
    const off = this.ctx.origin.offset;
    const k = Math.min(n, b.crew);
    for (let j = 0; j < k; j++) {
      if (f.ragN >= SCFG.balloons.ragdollCap) return;
      const a = Math.random() * Math.PI * 2;
      const id = R.launch({
        seed: (b.seed * 1e6 + j) | 0,
        from: { x: b.ax - off.x + Math.cos(a) * 0.5, y: b.ay + 0.6, z: b.az - off.z + Math.sin(a) * 0.5, yaw: a },
        velocity: { x: b.vx + vel.x * 0.15 + Math.cos(a) * 3, y: b.vy + 3 + Math.random() * 3, z: b.vz + vel.z * 0.15 + Math.sin(a) * 3 },
        spin: { x: (Math.random() - 0.5) * 6, y: (Math.random() - 0.5) * 3, z: (Math.random() - 0.5) * 6 },
        owner: { kind: 'none', lieTime: 30 },
        source: 'plane',
        conscious: true,
      });
      if (id < 0) return;
      f.ragN++;
      b.crew--;
    }
  }

  private blowTanks(f: Fiesta, b: Balloon): void {
    const { ctx } = this;
    b.tanksBlown = true;
    b.tankAt = -1;
    this.tanks++;
    const off = ctx.origin.offset;
    const R = SCFG.balloons.tankRadius;
    _v.set(b.ax - off.x, b.ay + 1, b.az - off.z);
    _w.set(b.vx, b.vy, b.vz);
    const ground = b.ay - b.hy < 6;
    ctx.fx.explosionEx?.({ position: _v, velocity: _w, radius: R, kind: 'secondary', nearSurface: ground ? 'ground' : null, light: true });
    ctx.events.emit('planeExplosion', { position: _v, velocity: _w, radius: R, kind: 'secondary' });
    ctx.ragdolls?.impulseAt(_v, R * 2.2, 14, 0.5);
    b.crew = 0;
    // the blast lights / tears the neighbours
    for (const o of f.balloons) {
      if (o === b || !HITTABLE[o.phase] || o.phase === 'burning') continue;
      this.centre(o, _c);
      const d = len3(_c.x - b.ax, _c.y - b.ay, _c.z - b.az);
      if (d < R * 3.2 + this.radius(o)) o.igniteAt = o.igniteAt >= 0 ? Math.min(o.igniteAt, f.t + 0.3) : f.t + 0.3 + Math.random() * 0.5;
    }
    if (b.phase === 'burning' && b.ay - b.hy > 6) {
      b.vy = Math.min(b.vy, -10);
      b.burn = Math.max(b.burn, 1);
    }
  }

  /** Burning envelopes light their neighbours within fireJump after 2–4 s. */
  private spread(f: Fiesta): void {
    const J = SCFG.balloons.fireJump;
    for (const b of f.balloons) {
      const burning = (b.phase === 'burning' && b.burn > 0.15 && b.burn < 1.2) || (b.phase === 'wreck' && b.burn > 0.05 && b.burn < 1);
      if (!burning) continue;
      this.centre(b, _w);
      const rb = b.phase === 'wreck' ? 4 : this.radius(b) * 0.5;
      for (const o of f.balloons) {
        if (o === b || o.igniteAt >= 0 || o.phase === 'burning' || o.phase === 'gone' || (o.phase === 'wreck' && o.burn > 0)) continue;
        if (o.phase === 'flat' && o.t < 0.1 && f.t < 1) continue;
        this.centre(o, _c);
        const d = len3(_c.x - _w.x, _c.y - _w.y, _c.z - _w.z) - rb - this.radius(o) * 0.5;
        if (d < J) o.igniteAt = f.t + 2 + Math.random() * 2;
      }
    }
  }

  private countBurst(): void {
    this.burst++;
    if (this.burstT <= 0) this.burstT = 0.6;
    // a plane ploughing through the fiesta: a beat of slow motion (once per 20 s)
    if (this.burst === 3 && this.slowCool <= 0) {
      this.slowT = 1.3;
      this.slowCool = 20;
      this.ctx.game.holdTimeScale('skyshow', 0.4);
    }
  }

  // ───────────────────────────── trails ─────────────────────────────
  private attachTrail(b: Balloon): void {
    const fx = this.ctx.fx;
    if (!fx.attachTrail || b.trail) return;
    let d: THREE.Object3D | null = null;
    for (const x of this.dummies) if (!x.userData.busy) d = x;
    if (!d) {
      if (this.dummies.length >= 8) return;
      d = new THREE.Object3D();
      d.name = 'skyshow-trail';
      d.userData.owner = 'skyshow';
      d.userData.noOriginShift = true;
      this.ctx.engine.scene.add(d);
      this.dummies.push(d);
    }
    d.userData.busy = true;
    b.dummy = d;
    this.placeDummy(b);
    try {
      b.trail = fx.attachTrail(d, ZERO, { fire: 1, smoke: 1, size: 5 * Math.min(2.5, b.scale), cap: 1 });
    } catch {
      b.trail = null;
    }
  }

  private placeDummy(b: Balloon): void {
    const d = b.dummy;
    if (!d) return;
    const off = this.ctx.origin.offset;
    d.position.set(b.ax - off.x, b.ay + MOUTH_H + this.centreH(b) * 0.6, b.az - off.z);
    d.updateMatrixWorld();
  }

  private stopTrail(b: Balloon): void {
    if (b.trail) {
      try {
        b.trail.stop();
      } catch {
        /* gone */
      }
      b.trail = null;
    }
    if (b.dummy) {
      b.dummy.userData.busy = false;
      b.dummy = null;
    }
  }

  // ───────────────────────────── drawing ─────────────────────────────
  private draw(f: Fiesta, R: BalloonRender): void {
    const off = this.ctx.origin.offset;
    for (const b of f.balloons) {
      if (b.phase === 'gone') continue;
      const rise = THREE.MathUtils.smoothstep(b.inflate, 0.55, 1);
      const x = b.ax - off.x, y = b.ay, z = b.az - off.z;
      const ey = y + MOUTH_H * rise;
      const tilt = b.tilt * 0.25;
      // lying flat on the field: a little off the ground
      const inf = b.phase === 'wreck' ? Math.min(b.inflate, 0.3) : b.inflate;
      const defl = b.phase === 'wreck' && b.burn === 0 ? 0 : b.deflate;
      if (b.special) R.special(b.special, x, b.phase === 'wreck' ? y : ey, z, b.yaw, b.scale, tilt, inf, defl, b.glow, b.burn, b.seed);
      else R.envelope(x, b.phase === 'wreck' ? y : ey, z, b.yaw, b.scale, tilt, inf, defl, b.glow, b.burn, b.pat, b.seed, b.cA, b.cB, b.cC);
      // the basket lies on its side while the envelope is cold-inflated
      R.basket(x, y, z, b.yaw, b.phase === 'wreck' || b.phase === 'down' ? 1.3 : b.tilt + (1 - rise) * 1.45);
      if (b.burner > 0.02) R.flame(x, y + 3.85, z, 2.4 * (0.6 + 0.4 * b.burner) * Math.min(2, Math.sqrt(b.scale)), b.burner);
      // a burning envelope: flames running up its sides, then a fireball
      if (b.burn > 0 && b.burn < 1.25) {
        const H = (b.special ? SPECIAL_H[b.special] : ENV_H) * b.scale;
        const hf = THREE.MathUtils.clamp(b.burn * 1.35 - 0.2, 0.02, 0.95);
        const rr = (b.special ? 10 : ENV_R) * b.scale * Math.sin(Math.PI * Math.min(0.92, 0.2 + hf * 0.8)) * (1 - 0.6 * b.deflate);
        const yy = (b.phase === 'wreck' ? y + 2 : ey) + H * hf * (1 - 0.4 * b.deflate);
        const tt = f.t * 1.7 + b.seed * 10;
        const sz = 7 * Math.min(2.5, b.scale) * (b.burn > 1 ? 1.3 : 1);
        for (let k = 0; k < 5; k++) {
          const a = tt + (k * Math.PI * 2) / 5;
          R.flame(x + Math.cos(a) * rr, yy - (k % 2) * 2, z + Math.sin(a) * rr, sz * (0.8 + 0.3 * Math.sin(tt * 3 + k)), 1.2);
        }
      }
      if (b.dummy) this.placeDummy(b);
    }
  }

  /** The nearest balloon to an ABSOLUTE point that can still catch fire (commands). */
  nearestBalloon(x: number, y: number, z: number): { f: Fiesta; b: Balloon } | null {
    let best: { f: Fiesta; b: Balloon } | null = null, bd = Infinity;
    for (const f of this.list) {
      for (const b of f.balloons) {
        if (!HITTABLE[b.phase] || b.phase === 'burning') continue;
        this.centre(b, _c);
        const d = len3(_c.x - x, _c.y - y, _c.z - z);
        if (d < bd) {
          bd = d;
          best = { f, b };
        }
      }
    }
    return best;
  }

  /** Readers for the agent state / acceptance: airborne count, distinct drift headings (10° bins). */
  stats(f: Fiesta): { airborne: number; waves: number; headings: number; burning: number; pierced: number; wrecks: number } {
    let airborne = 0, burning = 0, pierced = 0, wrecks = 0, maxWave = 0;
    for (const b of f.balloons) {
      maxWave = Math.max(maxWave, b.wave);
      if (b.phase === 'flying' || b.phase === 'landing') {
        airborne++;
        if (len2(b.vx, b.vz) > 0.5) {
          const h = Math.floor((((Math.atan2(b.vx, -b.vz) / DEG) % 360) + 360) % 360 / 10);
          this.headBins[Math.min(35, h)] = 1;
        }
      }
      if (b.phase === 'burning' || (b.phase === 'wreck' && b.burn > 0 && b.burn < 1.25)) burning++;
      if (b.phase === 'pierced') pierced++;
      if (b.phase === 'wreck') wrecks++;
    }
    let headings = 0;
    for (let k = 0; k < 36; k++) {
      if (this.headBins[k]) headings++;
      this.headBins[k] = 0;
    }
    return { airborne, waves: maxWave + 1, headings, burning, pierced, wrecks };
  }
  private headBins = new Uint8Array(36);
}

declare module '../../../core/events' {
  interface GameEvents {
    /** Y14: a balloon was hit (pierce = torn and deflating, fire = burning, ingest = sucked into an engine). LOCAL. */
    balloonHit: { position: THREE.Vector3; kind: BalloonHitKind };
  }
}
