import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose } from '../../game/contracts';
import type { PlayerVehicle } from '../../vehicle/PlayerVehicle';
import type { PanelName } from '../../vehicle/Panels';
import { cloneBuild } from '../../vehicle/CarBuild';
import { setNextBecome } from '../fleet/playable';
import { fxKit } from '../meteors/util';
import { CELL, RAMP } from '../../fx/textures';
import { GIGA } from './config';
import { stationU, type StationKind } from './layout';
import type { Plant } from './Plant';
import type { GigaSystem } from './GigaSystem';
import type { LineOrder } from './types';
import { chime, hiss, spraySound, weldSound } from './sound';

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _c = new THREE.Color();
const _n = new THREE.Vector3(0, 1, 0);
const _look = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);
const STRIP: PanelName[] = ['hood', 'doorL', 'doorR', 'trunk', 'doorL2', 'doorR2'];
const LIFT_S = 3;

type Phase = 'line' | 'lift' | 'roll';

/**
 * T6-N09 · The build ride: the player's car on line B (the customer lane). Pinned through PlayerVehicle.lockTo (the
 * T6-N02 payload lock: pose + velocity every fixed step), input blocked, letterbox + an orbit camera (rig override).
 * Stations: strip (robots tear the panels off), weld (sparks from every arm), paint (a coloured curtain per booth),
 * wheels, SWAP (behind a burst of sparks the new car appears: the LINE ORDER, or a surprise fleet def — sometimes a
 * Frankencar), test, lift → rolled out onto the roof track. Any key skips to the end after 3 s (fast-forward).
 */
export class Ride {
  active = false;
  plant: Plant | null = null;
  private phase: Phase = 'line';
  private u = 0;
  private t = 0;
  private liftT = 0;
  private vb = 10;
  private ff = 1;
  private station = -1;
  private stripK = 0;
  private swapped = false;
  private order: LineOrder | null = null;
  private yawW = 0;
  private camA = 0;
  private camR = 11;
  private readonly lockP = new THREE.Vector3();
  private readonly lockQ = new THREE.Quaternion();
  private readonly lockV = new THREE.Vector3();
  private readonly carPos = new THREE.Vector3();
  private readonly camPos = new THREE.Vector3();
  private readonly camLook = new THREE.Vector3();
  private override: CameraOverride | null = null;
  private readonly onKey = () => this.wantSkip();
  /** The name of what the line built (toast). */
  private outName = '';

  constructor(private sys: GigaSystem) {}

  /** Site position of the ride's car (for the line-B arms) while it is on the line. */
  carSite(p: Plant): { u: number; v: number; y: number; kind: string } | null {
    if (!this.active || this.plant !== p || this.phase !== 'line') return null;
    const L = p.layout;
    const i = Math.floor((this.u - L.lineU0) / L.S);
    _site.u = this.u;
    _site.v = L.lineV[1];
    _site.y = 0.2;
    _site.kind = i >= 0 && i < L.N ? L.kinds[i] : 'hook';
    return _site;
  }

  /** Start the ride on plant p (the car must be on the plate or will be put there). */
  start(p: Plant, order: LineOrder | null): string {
    const ctx = this.sys.ctx;
    if (this.active) return 'error: a build is already running';
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active || ctx.vehicle.state.exploded) return 'error: drive a car first';
    if (this.sys.isHaywire(p)) return 'error: the plant is HAYWIRE (giga restore first)';
    const L = p.layout;
    this.active = true;
    this.plant = p;
    this.phase = 'line';
    this.u = L.plate.u;
    this.t = 0;
    this.ff = 1;
    this.station = -1;
    this.stripK = 0;
    this.swapped = false;
    this.order = order;
    this.yawW = p.worldYaw(0);
    // speed profile: slow on the swap station, a gentle start; vb so that the line part takes rideS − lift − roll
    const T = (p.size === 'city' ? GIGA.rideS : GIGA.rideTownS) - LIFT_S - 2;
    let I = 0;
    for (let u = L.plate.u; u < L.lift.u; u += 0.5) I += 0.5 / this.kAt(p, u);
    this.vb = I / Math.max(5, T);
    this.camA = 0.9;
    this.camR = 11;
    // lock the chassis on the plate (facing down the line)
    this.lockQ.setFromAxisAngle(UP, this.yawW);
    this.writeLock(p, 0);
    const pv = ctx.vehicle as unknown as PlayerVehicle;
    pv.lockTo({ p: this.lockP, q: this.lockQ, v: this.lockV, cycle: 0 });
    ctx.game.blockInput('gigafactory', true);
    try {
      ctx.ui.setCinematic?.('gigafactory', true);
    } catch {
      /* ui */
    }
    this.camera(true);
    window.addEventListener('keydown', this.onKey);
    window.addEventListener('pointerdown', this.onKey);
    p.toWorld(L.plate.u, 2, L.plate.v, _p);
    hiss(ctx, _p, 1);
    ctx.cameraRig.shake(0.3, 0.3);
    ctx.events.emit('vibrate', { pattern: [30, 20, 60] });
    ctx.events.emit('toast', { text: '🏭 THE LINE HAS YOUR CAR — it comes out as something else (any key = skip)' });
    ctx.events.emit('gigafactory.build', { site: p.id, phase: 'start', station: 0, position: _p.clone() });
    return `building at ${p.name}: ${order ? 'the LINE ORDER' : 'a surprise'} in ${Math.round(T + LIFT_S + 2)} s`;
  }

  private kAt(p: Plant, u: number): number {
    const L = p.layout;
    const i = Math.floor((u - L.lineU0) / L.S);
    let k = 1;
    if (i >= 0 && i < L.N && L.kinds[i] === 'swap') k = 0.28;
    else if (i >= 0 && i < L.N && L.kinds[i] === 'paint') k = 0.7;
    const d = u - L.plate.u;
    if (d < 14) k = Math.min(k, 0.25 + (d / 14) * 0.75);
    return k;
  }

  private wantSkip(): void {
    if (this.active && this.t > GIGA.skipAfter) this.skip();
  }

  skip(): string {
    if (!this.active) return 'error: no build running';
    if (this.ff === 1) {
      this.ff = 7;
      this.sys.ctx.events.emit('toast', { text: '⏩ fast-forward: the robots finish in a burst' });
    }
    return 'skipping to the end of the line';
  }

  /** LOCAL lock pose of the car at line position u (and height y above the pad). */
  private writeLock(p: Plant, y: number): void {
    const pv = this.sys.ctx.vehicle as unknown as PlayerVehicle;
    const lift = pv.active ? pv.lockLift : 0.5;
    p.toWorld(this.u, y + 0.08 + lift, p.layout.lineV[1], this.lockP);
  }

  update(dt: number): void {
    if (!this.active) return;
    const p = this.plant;
    const ctx = this.sys.ctx;
    const pv = ctx.vehicle as unknown as PlayerVehicle;
    // aborts: Become, explode, plant gone, haywire
    if (!p || !p.built || ctx.game.mode !== 'car' || !pv.active || pv.state.exploded || this.sys.isHaywire(p)) {
      this.end(false);
      return;
    }
    const L = p.layout;
    const rdt = dt * this.ff;
    this.t += dt;
    const prevU = this.u;
    let y = 0;
    if (this.phase === 'line') {
      this.u += this.vb * this.kAt(p, this.u) * rdt;
      if (this.u >= L.lift.u) {
        this.u = L.lift.u;
        this.phase = 'lift';
        this.liftT = 0;
        if (!this.swapped) this.swap(p);
        p.toWorld(this.u, 1, L.lineV[1], _p);
        hiss(ctx, _p, 1);
        ctx.events.emit('toast', { text: '⬆ up to the roof track' });
      }
      this.stations(p);
    } else if (this.phase === 'lift') {
      this.liftT += rdt;
      const k = Math.min(1, this.liftT / LIFT_S);
      y = L.deck.h * (k * k * (3 - 2 * k));
      if (k >= 1) this.phase = 'roll';
    } else {
      y = L.deck.h;
      this.u += GIGA.releaseSpeed * Math.max(1, this.ff * 0.5) * rdt;
      if (this.u >= L.deck.u0 + 4) {
        this.release(p);
        return;
      }
    }
    if (this.phase !== 'line') y = Math.max(y, 0);
    this.writeLock(p, y);
    _v.set(0, 0, 0);
    p.dirToWorld(1, 0, _v).multiplyScalar(dt > 0 ? (this.u - prevU) / dt : 0);
    this.lockV.copy(_v);
    if (this.phase === 'lift') this.lockV.y = 1;
    this.lockQ.setFromAxisAngle(UP, this.yawW);
    // the lift platform under the car (line B)
    p.part(36, L.lift.u, (this.phase === 'line' ? 0 : y) + 0.15, L.lineV[1], 8, 0.3, 6.8, 0, 0, 0, 0xff8a2a);
    // the shuttle plate under the car on the line
    if (this.phase === 'line') p.part(37, this.u, 0.12, L.lineV[1], 5.2, 0.12, 2.8, 0, 0, 0, 0xffc93c);
    else p.hidePart(37);
    this.carPos.copy(this.lockP);
  }

  /** Station effects as the car enters each station. */
  private stations(p: Plant): void {
    const L = p.layout;
    const i = Math.floor((this.u - L.lineU0) / L.S);
    if (i < 0 || i >= L.N) return;
    const ctx = this.sys.ctx;
    const pv = ctx.vehicle as unknown as PlayerVehicle;
    const kind: StationKind = L.kinds[i];
    const into = this.u - (L.lineU0 + i * L.S);
    if (i !== this.station) {
      this.station = i;
      p.toWorld(this.u, 1.2, L.lineV[1], _p);
      ctx.events.emit('gigafactory.build', { site: p.id, phase: 'station', station: i, position: _p.clone() });
      if (kind === 'paint') {
        const b = L.booths.find((x) => x.station === i);
        if (b) {
          this.curtain(p, b.color);
          spraySound(ctx, _p);
          this.sys.paintPlayer(b.color);
          ctx.events.emit('toast', { text: `🎨 ${b.name.toUpperCase()} booth` });
        }
      } else if (kind === 'weld') {
        ctx.cameraRig.shake(0.12, 0.4);
        weldSound(ctx, _p);
      } else if (kind === 'wheels') {
        try {
          pv.repairTyres();
        } catch {
          /* tyres */
        }
      } else if (kind === 'test') {
        ctx.events.emit('toast', { text: '✔ QA: lights · horn · brakes' });
      }
    }
    // strip: each strip station tears panels off as the arms pass (two per station)
    if (kind === 'strip' && this.stripK < STRIP.length && into > (this.stripK % 2 ? 12 : 5)) {
      const name = STRIP[this.stripK++];
      try {
        pv.tearPanel(name, 0, 'damage');
      } catch {
        /* no such panel on this body */
      }
      ctx.cameraRig.shake(0.18, 0.25);
    }
    if (kind === 'swap' && !this.swapped && into > L.S * 0.5) this.swap(p);
  }

  /** A wall of tinted mist the car drives through (fx particles, 0 draw calls). */
  private curtain(p: Plant, color: number): void {
    const K = fxKit(this.sys.ctx);
    if (!K) return;
    _c.setHex(color);
    const L = p.layout;
    const n = this.sys.ctx.quality.level === 'low' ? 18 : 44;
    for (let k = 0; k < n; k++) {
      const a = (k / n - 0.5) * 6;
      p.toWorld(this.u + 3 + Math.random() * 2, 3.6 + Math.random() * 1.5, L.lineV[1] + a, _p);
      const sp = K.s.reset();
      sp.x = _p.x;
      sp.y = _p.y;
      sp.z = _p.z;
      sp.vy = -3 - Math.random() * 2;
      sp.vx = (Math.random() - 0.5) * 0.6;
      sp.vz = (Math.random() - 0.5) * 0.6;
      sp.air(0.8, K.wind, -1.5);
      sp.life = 1.6 + Math.random() * 0.8;
      sp.size0 = 0.8;
      sp.size1 = 2.6 + Math.random() * 1.6;
      sp.cell = CELL.SMOKE_B;
      sp.ramp = RAMP.SMOKE_LIGHT;
      sp.heat = 0.25;
      sp.tint(Math.min(1.6, _c.r * 1.5), Math.min(1.6, _c.g * 1.5), Math.min(1.6, _c.b * 1.5), 0.85);
      K.main.emit(sp, K.time);
    }
  }

  /** The new car: behind a burst of sparks, a flash, a chime and a slow-mo beat. */
  private swap(p: Plant): void {
    this.swapped = true;
    const ctx = this.sys.ctx;
    const L = p.layout;
    p.toWorld(this.u, 1.2, L.lineV[1], _p);
    try {
      for (let k = 0; k < 5; k++) {
        _v.set(Math.random() - 0.5, 0.5 + Math.random() * 0.5, Math.random() - 0.5).normalize();
        ctx.fx.sparks(_p, _v, 1);
      }
      ctx.fx.flash?.(_p.x, _p.y + 1, _p.z, 6, 0.4, 30);
      ctx.fx.dust(_p, 0.6, 0xfff4e0);
    } catch {
      /* fx */
    }
    chime(ctx);
    if (this.ff === 1) ctx.game.slowMo(0.4, 1.2);
    const pose = { position: { x: this.lockP.x, y: p.y + 0.1, z: this.lockP.z }, yaw: this.yawW };
    const o = this.order;
    let name = '';
    const ctl = ctx.control as { becomeNow?(id: string): string };
    try {
      if (o?.build) {
        if ((ctx.vehicle as { defId?: string | null }).defId) ctl.becomeNow?.('car');
        ctx.vehicle.spawn(cloneBuild(o.build), pose);
        name = 'your LINE ORDER';
      } else {
        let defId = o?.defId ?? null;
        let franken = false;
        if (!defId) {
          if (Math.random() < 0.12) {
            defId = this.sys.frankens.random();
            franken = !!defId;
          }
          if (!defId) defId = this.sys.surpriseDef();
        }
        if (defId) {
          const def = ctx.fleet?.def(defId);
          if (franken) {
            this.sys.frankens.pending = defId;
            ctl.becomeNow?.('gigafactory.frankencar');
          } else {
            const pal = ['#ff7a6b', '#9ee0c8', '#b8a6e8', '#ffe39a', '#5cc8d6', '#ffb38a'];
            setNextBecome(1, o?.color ?? pal[Math.floor(Math.random() * pal.length)]);
            const r = ctl.becomeNow ? ctl.becomeNow(`fleet.${defId}`) : 'error';
            if (r.startsWith('error')) ctx.vehicle.spawnDef?.(defId, pose);
          }
          name = def ? `a ${def.brand} ${def.name}` : defId;
        }
      }
    } catch (err) {
      void err;
    }
    // the lock carries over to the new chassis (PlayerVehicle keeps `lock` across spawns); re-arm it to be sure
    const pv = ctx.vehicle as unknown as PlayerVehicle;
    pv.lockTo({ p: this.lockP, q: this.lockQ, v: this.lockV, cycle: 0 });
    this.outName = name;
    this.sys.stats.builds++;
    ctx.events.emit('gigafactory.build', { site: p.id, phase: 'swap', station: this.station, position: _p.clone() });
    ctx.events.emit('toast', { text: `✨ It's ${name || 'something new'}!` });
  }

  /** Off the lift, rolling onto the roof track. */
  private release(p: Plant): void {
    const ctx = this.sys.ctx;
    const pv = ctx.vehicle as unknown as PlayerVehicle;
    p.dirToWorld(1, 0, _v).multiplyScalar(GIGA.releaseSpeed);
    this.end(true);
    const b = pv.chassis;
    if (b) b.setLinvel(_v, true);
    // a surprise build sometimes comes with hardware you never asked for
    if (!this.order && Math.random() < 0.35) {
      const m = ctx.features.mounts;
      const presets = ['interceptor', 'wasteland', 'artillery', 'sentinel'] as const;
      try {
        m?.preset(presets[Math.floor(Math.random() * presets.length)]);
      } catch {
        /* mounts optional */
      }
    }
    ctx.events.emit('toast', { text: `🏁 Rolled off the line as ${this.outName || 'a new car'} — the roof track is yours` });
    p.toWorld(this.u, p.layout.deck.h, p.layout.lineV[1], _p);
    ctx.events.emit('gigafactory.build', { site: p.id, phase: 'done', station: p.layout.N, position: _p.clone() });
    ctx.events.emit('bigMoment', { position: _p.clone(), score: 1.2, kind: 'gigafactory.build', radius: 12 });
  }

  /** Stop the ride (done = released normally). */
  end(done: boolean): void {
    if (!this.active) return;
    this.active = false;
    const ctx = this.sys.ctx;
    const pv = ctx.vehicle as unknown as PlayerVehicle;
    if (pv.lock && pv.lock.p === this.lockP) pv.lockTo(null);
    ctx.game.blockInput('gigafactory', false);
    try {
      ctx.ui.setCinematic?.('gigafactory', false);
    } catch {
      /* ui */
    }
    window.removeEventListener('keydown', this.onKey);
    window.removeEventListener('pointerdown', this.onKey);
    this.camera(false);
    const p = this.plant;
    if (p && p.built) {
      p.hidePart(37);
      p.part(36, p.layout.lift.u, 0.15, p.layout.lineV[1], 8, 0.3, 6.8, 0, 0, 0, 0xff8a2a);
    }
    if (!done) ctx.events.emit('toast', { text: 'the build was interrupted' });
    this.plant = null;
  }

  // ─────────────────────────────── camera: a slow orbit around the car ───────────────────────────────
  private camera(on: boolean): void {
    const rig = this.sys.ctx.cameraRig;
    if (!rig.setOverride) return;
    if (!on) {
      if (this.override) rig.setOverride(null, 1);
      this.override = null;
      return;
    }
    const self = this;
    this.override = {
      owner: 'gigafactory',
      blendIn: 0.8,
      blendOut: 1,
      shake: true,
      cancellable: false,
      pose(dt: number, out: CameraOverridePose): boolean {
        if (!self.active) return false;
        const p = self.plant;
        if (!p) return false;
        const L = p.layout;
        const i = Math.floor((self.u - L.lineU0) / L.S);
        const kind = i >= 0 && i < L.N ? L.kinds[i] : 'hook';
        const closeIn = kind === 'swap' ? 7 : kind === 'paint' ? 9 : self.phase === 'line' ? 11 : 16;
        self.camR += (closeIn - self.camR) * Math.min(1, dt * 1.2);
        self.camA += dt * (self.phase === 'lift' ? 0.6 : 0.32);
        // orbit in the site frame, kept inside the hall (v ≤ hall edge − 2)
        const L2 = p.layout;
        const cu = self.u + Math.cos(self.camA) * self.camR;
        let cv = L2.lineV[1] + Math.sin(self.camA) * self.camR * 0.75;
        if (self.phase === 'line') cv = Math.max(L2.hall.v0 + 2, Math.min(L2.hall.v1 - 2, cv));
        const yc = (self.phase === 'line' ? 0 : self.lockP.y - p.y) + 3.4 + Math.sin(self.camA * 0.7) * 0.8;
        p.toWorld(cu, yc, cv, self.camPos);
        self.camLook.copy(self.carPos);
        self.camLook.y += 0.6;
        out.pos.copy(self.camPos);
        _look.lookAt(self.camPos, self.camLook, UP);
        out.quat.setFromRotationMatrix(_look);
        out.fov = 58;
        return true;
      },
      pivot: () => self.carPos,
      shift(dx: number, dz: number): void {
        self.carPos.x -= dx;
        self.carPos.z -= dz;
        self.camPos.x -= dx;
        self.camPos.z -= dz;
      },
    };
    rig.setOverride(this.override);
  }

  originShift(dx: number, dz: number): void {
    // lock pose: recomputed from the plant every frame; the camera override shifts itself
    this.lockP.x -= dx;
    this.lockP.z -= dz;
  }

  dispose(): void {
    this.end(false);
  }
}

const _site = { u: 0, v: 0, y: 0, kind: '' };
void _n;
void stationU;
