import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { Weapons } from '../weapons/Weapons';
import type { Artillery, Barrage } from './Artillery';
import type { Carpet, CarpetRun } from './Carpet';
import type { Cruise, Strike } from './Cruise';
import type { Lance, SkyLance } from './SkyLance';
import { ACFG } from './config';
import { naturalHeightAbs } from '../../missiles/ground';
import { groundAt, playerAt, playerObject } from './util';
import { len2 } from '../../core/math';

/**
 * X05 · STRIKE CAM (F03 camera override; default on, `strikecam off`, the 🎥 chip): each strike gets its shot.
 *  - Cruise: a low chase on the first missile over the terrain (a seeker-feed overlay: reticle, telemetry, SIGNAL
 *    LOST at impact), then a cut to a ground shot of the target 1 s before impact, held until the last one lands.
 *  - Artillery / carpet: a side shot 300 m off the line, 120 m up, panning with the walk (carpet: on the jets first).
 *  - Sky Lance: a ground shot 300 m away looking up the streak, down to the heave, the burst (white flash + shake).
 *  - DANGER CLOSE (marked within 60 m of you): the last cut is your own car flying.
 * When F03's director is on, each shot is offered to it first (`ctx.director.request`); the cam only takes the camera
 * if refused. C / pad CAM / a camera drag ends it (cancellable); Reset (R) ends it; strikes in flight continue.
 * LOCAL positions (the rig calls shift()); real seconds; no allocation per frame.
 */

type Kind = 'cruise' | 'artillery' | 'carpet' | 'lance';

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _eye = new THREE.Vector3();
const _look = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _v = new THREE.Vector3();
const _me = new THREE.Vector3();

export class StrikeCam implements CameraOverride {
  readonly owner = 'airstrikes.cam';
  blendIn = 0.35;
  blendOut = 0.7;
  readonly shake = true;
  readonly cancellable = true;
  active = false;
  /** The frame's interpolation alpha (the feature writes it). */
  alpha = 0;
  /** A cruise chase waiting for its missile to come into the streamed terrain. */
  private waiting = false;
  private kind: Kind | null = null;
  private cruiseS: Strike | null = null;
  private barrage: Barrage | null = null;
  private run: CarpetRun | null = null;
  private lanceL: Lance | null = null;
  /** 0 main shot · 1 the target / hold · 2 the victim (your car flying). */
  private stage = 0;
  private t = 0;
  private hold = -1;
  private close = false;
  private init = false;
  private pos = new THREE.Vector3();
  private aim = new THREE.Vector3();
  private dir = new THREE.Vector3(0, 0, 1);
  /** The fixed eye of a ground / side shot (LOCAL). */
  private fixed = new THREE.Vector3();
  private fixedSet = false;
  private slowDone = false;
  private victimT = 0;
  private label: HTMLDivElement | null = null;
  private seeker: HTMLDivElement | null = null;
  private seekTxt: HTMLDivElement | null = null;
  private seekT = 0;
  private lostT = -1;
  private flashFn: ((s: number) => void) | null = null;

  constructor(
    private ctx: GameContext,
    private src: { cruise: Cruise; arty: Artillery; carpet: Carpet; lance: SkyLance },
  ) {}

  /** The Sky Lance's white flash (the feature passes WhiteFlash.flash). */
  setFlash(fn: (s: number) => void): void {
    this.flashFn = fn;
  }

  // ───────────────────────────── starting shots ─────────────────────────────
  /** Cruise: the chase starts once the first missile is inside the streamed terrain around you (tick()). */
  cruise(s: Strike): void {
    if (!ACFG.cam.on || !this.ctx.cameraRig.setOverride) return;
    if (this.active) this.stop();
    this.reset();
    this.kind = 'cruise';
    this.cruiseS = s;
    this.close = s.close;
    this.waiting = true;
  }

  /** Per frame (the feature): a waiting cruise chase takes the camera when its missile is in range. */
  tick(): void {
    if (!this.waiting) return;
    const s = this.cruiseS;
    if (!ACFG.cam.on || this.kind !== 'cruise' || !s) {
      this.waiting = false;
      if (!this.active) this.kind = null;
      return;
    }
    const cr = this.src.cruise;
    const m = cr.lead(s);
    if (!m) {
      if (s.done) {
        this.waiting = false;
        this.kind = null;
      }
      return;
    }
    const ref = playerAt(this.ctx, _me) ? _me : this.ctx.engine.camera.position;
    const view = (this.ctx.quality.current as { terrainViewDistance?: number }).terrainViewDistance ?? 1800;
    const eta = cr.etaOf(s);
    if (len2(m.lx - ref.x, m.lz - ref.z) > view * 0.85 && eta > 5) return;
    this.waiting = false;
    const off = this.ctx.origin.offset;
    _a.set(s.ax - off.x, s.ay, s.az - off.z);
    this.kind = null;
    if (!this.take('cruise', _a, 'track', eta, 30)) return;
    this.cruiseS = s;
    this.close = s.close;
  }

  artillery(b: Barrage): void {
    const p = b.pts[Math.floor(b.pts.length / 2)] ?? b.pts[0];
    const off = this.ctx.origin.offset;
    _a.set(p.ax - off.x, 0, p.az - off.z);
    _a.y = groundAt(this.ctx, _a.x, _a.z);
    if (!this.take('artillery', _a, 'side', 6, b.len * 0.5)) return;
    this.barrage = b;
    this.close = !!b.close;
  }

  carpet(r: CarpetRun): void {
    const off = this.ctx.origin.offset;
    _a.set(r.ax + r.dx * r.len * 0.5 - off.x, 0, r.az + r.dz * r.len * 0.5 - off.z);
    _a.y = groundAt(this.ctx, _a.x, _a.z);
    if (!this.take('carpet', _a, 'side', r.firstImpact - this.src.carpet.clock, r.len * 0.5)) return;
    this.run = r;
    this.close = r.close;
  }

  lance(L: Lance): void {
    const off = this.ctx.origin.offset;
    _a.set(L.ax - off.x, L.sy, L.az - off.z);
    if (!this.take('lance', _a, 'wide', L.tBlast - this.src.lance.clock, 60)) return;
    this.lanceL = L;
    this.close = L.close;
  }

  /** Offer the shot to the director first; take the camera when it says no. */
  private take(kind: Kind, at: THREE.Vector3, prefer: 'track' | 'side' | 'wide', eta: number, radius: number): boolean {
    const { ctx } = this;
    if (!ACFG.cam.on || !ctx.cameraRig.setOverride) return false;
    if (ctx.cameraRig.override?.owner === 'skyframe') return false; // T2 hook (FR-0016): `camera frame` was asked for
    const d = ctx.director;
    if (d?.on && d.request({ position: at.clone(), kind: 'strike', prefer, predictedAt: Math.max(0.5, eta), radius, duration: Math.min(6, Math.max(2, eta + 2)), score: 2.4 })) return false;
    this.reset();
    this.kind = kind;
    this.aim.copy(at);
    if (!this.active) {
      this.active = true;
      ctx.cameraRig.setOverride(this);
    }
    this.showLabel(true);
    return true;
  }

  private reset(): void {
    this.waiting = false;
    this.cruiseS = null;
    this.barrage = null;
    this.run = null;
    this.lanceL = null;
    this.stage = 0;
    this.t = 0;
    this.hold = -1;
    this.init = false;
    this.fixedSet = false;
    this.slowDone = false;
    this.close = false;
    this.victimT = 0;
    this.lostT = -1;
  }

  /** Hand the camera back (Reset, strikecam off, the chip). */
  stop(): void {
    const was = this.active;
    this.active = false;
    this.kind = null;
    this.reset();
    this.showLabel(false);
    this.showSeeker(false);
    if (was && this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, this.blendOut);
  }

  // ───────────────────────────── the pose ─────────────────────────────
  pose(dt: number, out: CameraOverridePose): boolean {
    if (!this.kind) return this.finish();
    this.t += dt;
    let fov = 60;
    let ok = false;
    switch (this.kind) {
      case 'cruise':
        ok = this.poseCruise(dt);
        fov = this.stage === 0 ? 72 : 52;
        break;
      case 'artillery':
        ok = this.poseLine(dt, 'artillery');
        fov = 48;
        break;
      case 'carpet':
        ok = this.poseLine(dt, 'carpet');
        fov = 52;
        break;
      case 'lance':
        ok = this.poseLance(dt);
        fov = 64;
        break;
    }
    if (!ok) return this.finish();
    if (this.stage === 2) fov = 58;
    // the chase eye never dips into a hillside (natural height: no exact queries kilometres from you)
    if (this.kind === 'cruise' && this.stage === 0) {
      const off = this.ctx.origin.offset;
      const gy = naturalHeightAbs(_eye.x + off.x, _eye.z + off.z) + 3;
      if (_eye.y < gy) _eye.y = gy;
    }
    if (!this.init) {
      this.pos.copy(_eye);
      this.init = true;
    } else {
      // chase: tight follow; fixed shots: hard (they only move when cut)
      const k = this.kind === 'cruise' && this.stage === 0 ? 1 - Math.exp(-dt / 0.045) : 1;
      this.pos.lerp(_eye, k);
    }
    out.pos.copy(this.pos);
    _m.lookAt(this.pos, _look, UP);
    out.quat.setFromRotationMatrix(_m);
    out.fov = fov;
    return true;
  }

  /** Cruise: chase the first missile low over the terrain, cut to the target 1 s out, hold to the end. */
  private poseCruise(dt: number): boolean {
    const s = this.cruiseS;
    const C = ACFG.cam;
    if (!s) return false;
    const cr = this.src.cruise;
    const off = this.ctx.origin.offset;
    this.aim.set(s.ax - off.x, s.ay, s.az - off.z);
    if (this.stage === 0) {
      const m = cr.lead(s);
      const eta = m ? cr.etaOf(s) : -1;
      if (!m || eta < C.cutS) {
        this.stage = 1;
        this.fixedSet = false;
        this.init = false; // a cut
        this.showSeeker(false);
        if (!m) this.lostT = 0;
      } else {
        const P = (this.ctx.weapons as Weapons | undefined)?.pool;
        if (!P) return false;
        const i = m.i;
        const a = this.alpha;
        _a.set(P.ox[i] + (P.px[i] - P.ox[i]) * a, P.oy[i] + (P.py[i] - P.oy[i]) * a, P.oz[i] + (P.pz[i] - P.oz[i]) * a);
        _v.set(P.vx[i], P.vy[i], P.vz[i]);
        if (_v.lengthSq() > 1) {
          _v.normalize();
          this.dir.lerp(_v, 1 - Math.exp(-dt / 0.3)).normalize();
        }
        _b.set(this.dir.x, 0, this.dir.z);
        if (_b.lengthSq() < 1e-4) _b.set(0, 0, 1);
        _b.normalize();
        _eye.copy(_a).addScaledVector(_b, -C.chaseBack).addScaledVector(UP, C.chaseUp);
        // ahead along its path, a little down toward the ground rushing by; the target pulls the look in at the end
        _look.copy(_a).addScaledVector(this.dir, 120);
        _look.y -= 14;
        if (eta < 6) _look.lerp(this.aim, (6 - eta) / 6 * 0.6);
        this.seekerText(dt, m.k + 1, s.missiles.length, _a, eta);
        return true;
      }
    }
    // stage 1: the target from the ground, beside the approach (the missiles cross the frame)
    if (!this.fixedSet) {
      this.fixedSet = true;
      const yaw = s.yaw;
      const fx = Math.sin(yaw), fz = Math.cos(yaw);
      // 140 m off to the side, 60 m back toward where they come from
      this.fixed.set(this.aim.x - fz * 140 - fx * 60, 0, this.aim.z + fx * 140 - fz * 60);
      this.fixed.y = groundAt(this.ctx, this.fixed.x, this.fixed.z) + 7;
    }
    _eye.copy(this.fixed);
    _look.copy(this.aim);
    _look.y += 10;
    // the first impact: slow-mo once
    const done = s.done || !cr.lead(s);
    if (!this.slowDone && s.hits > 0) {
      this.slowDone = true;
      this.ctx.game.slowMo(C.slowScale, C.slowS);
    }
    if (done) {
      if (this.hold < 0) this.hold = 0;
      this.hold += dt;
      if (this.close && this.victim(dt)) return true;
      if (this.hold > C.holdS) return false;
    }
    return this.t < 120;
  }

  /** Artillery / carpet: the side shot, panning with the walk. */
  private poseLine(dt: number, kind: 'artillery' | 'carpet'): boolean {
    const C = ACFG.cam;
    const off = this.ctx.origin.offset;
    let dx = 0, dz = 1, len = 400, cx = 0, cz = 0;
    let walk = false;
    if (kind === 'artillery') {
      const b = this.barrage;
      if (!b) return false;
      const p0 = b.pts[0], p1 = b.pts[b.pts.length - 1];
      dx = p1.ax - p0.ax;
      dz = p1.az - p0.az;
      len = Math.max(1, len2(dx, dz));
      dx /= len;
      dz /= len;
      cx = (p0.ax + p1.ax) * 0.5 - off.x;
      cz = (p0.az + p1.az) * 0.5 - off.z;
      walk = this.src.arty.nextShell(b, _a);
      if (b.done && !walk) {
        if (this.hold < 0) this.hold = 0;
      }
    } else {
      const r = this.run;
      if (!r) return false;
      dx = r.dx;
      dz = r.dz;
      len = r.len;
      cx = r.ax + dx * len * 0.5 - off.x;
      cz = r.az + dz * len * 0.5 - off.z;
      walk = this.src.carpet.walkAt(r, _a);
      if (!walk) {
        if (this.hold < 0) this.hold = 0;
      }
    }
    if (!this.fixedSet) {
      this.fixedSet = true;
      // on your side of the line (or the camera's)
      const ref = playerAt(this.ctx, _me) ? _me : this.ctx.engine.camera.position;
      let rx = -dz, rz = dx;
      if ((ref.x - cx) * rx + (ref.z - cz) * rz < 0) {
        rx = -rx;
        rz = -rz;
      }
      const offD = kind === 'carpet' ? C.sideOff * 1.5 : C.sideOff;
      const up = kind === 'carpet' ? C.sideUp * 1.3 : C.sideUp;
      this.fixed.set(cx + rx * offD - dx * len * 0.15, 0, cz + rz * offD - dz * len * 0.15);
      this.fixed.y = groundAt(this.ctx, this.fixed.x, this.fixed.z) + up;
      this.aim.set(cx - dx * len * 0.5, 0, cz - dz * len * 0.5);
      this.aim.y = groundAt(this.ctx, this.aim.x, this.aim.z);
    }
    _eye.copy(this.fixed);
    if (walk) {
      // pan with the walk (the next impact), a little ahead of it
      _b.set(_a.x - off.x + dx * 30, 0, _a.z - off.z + dz * 30);
      _b.y = naturalHeightAbs(_b.x + off.x, _b.z + off.z) + 8;
      if (kind === 'carpet' && _a.y > 3 && this.run) {
        // before the first bombs land: on the jets coming in, then down to the line
        this.src.carpet.leadAt(this.run, _v);
        _b.lerp(_v, Math.min(1, (_a.y - 3) / 6));
      }
      this.aim.lerp(_b, 1 - Math.exp(-dt / 0.35));
    }
    _look.copy(this.aim);
    // the carpet's first bombs: the slow-mo beat (artillery dips by itself)
    if (kind === 'carpet' && walk && !this.slowDone && _a.y <= 0.05) {
      this.slowDone = true;
      this.ctx.game.slowMo(C.slowScale, C.slowS);
    }
    if (this.hold >= 0) {
      this.hold += dt;
      if (this.close && this.victim(dt)) return true;
      if (this.hold > C.holdS) return false;
    } else if (this.close && playerAt(this.ctx, _me) && walk && len2(_a.x - off.x - _me.x, _a.z - off.z - _me.z) < 40) {
      // the walk reached you: cut to your car
      if (this.victim(dt)) return true;
    }
    return this.t < 90;
  }

  /** Sky Lance: looking up the streak from the ground, down to the heave and the burst. */
  private poseLance(dt: number): boolean {
    const L = this.lanceL;
    const C = ACFG.cam;
    const lance = this.src.lance;
    if (!L) return false;
    const off = this.ctx.origin.offset;
    const mx = L.ax - off.x, mz = L.az - off.z;
    if (!this.fixedSet) {
      this.fixedSet = true;
      const ref = playerAt(this.ctx, _me) ? _me : this.ctx.engine.camera.position;
      let hx = ref.x - mx, hz = ref.z - mz;
      const h = len2(hx, hz);
      if (h < 1) {
        hx = 1;
        hz = 0;
      } else {
        hx /= h;
        hz /= h;
      }
      this.fixed.set(mx + hx * C.lanceDist, 0, mz + hz * C.lanceDist);
      this.fixed.y = groundAt(this.ctx, this.fixed.x, this.fixed.z) + 2.5;
    }
    _eye.copy(this.fixed);
    const t = lance.clock;
    if (L.phase === 0 && lance.cur === L && lance.headAt(_a)) {
      // look up the streak: between the head and the mark, tilting down as it comes
      const k = THREE.MathUtils.clamp((t - L.t0) / Math.max(0.1, L.tHit - L.t0), 0, 1);
      _look.set(mx, L.sy, mz).lerp(_a, 0.55 - 0.45 * k);
      _look.y = Math.min(_look.y, this.fixed.y + 900);
    } else {
      _look.set(mx, L.sy + 18, mz);
      if (L.phase >= 2 && this.hold < 0) {
        this.hold = 0;
        // the ring hits the camera: the light flash, the shake follows with the boom (F01 delays it)
        this.flashFn?.(0.9);
        this.ctx.cameraRig.shake(0.7, 1.2);
      }
    }
    // a little hand-held drift
    _eye.x += Math.sin(this.t * 0.7) * 1.2;
    _eye.y += Math.sin(this.t * 0.9) * 0.4;
    if (this.hold >= 0) {
      this.hold += dt;
      if (this.close && this.victim(dt)) return true;
      if (this.hold > C.holdS + 1.2) return false;
    }
    return this.t < 30;
  }

  /** DANGER CLOSE: the last cut is you, thrown (≤ 3 s). False when there is nothing to film. */
  private victim(dt: number): boolean {
    const o = playerObject(this.ctx);
    if (!o) return false;
    if (this.stage !== 2) {
      this.stage = 2;
      this.victimT = 0;
      this.init = false;
      this.fixedSet = false;
      this.showLabel(true, '⚠ DANGER CLOSE');
    }
    this.victimT += dt;
    if (this.victimT > 3.2) return false;
    o.getWorldPosition(_a);
    if (!this.fixedSet) {
      this.fixedSet = true;
      const cam = this.ctx.engine.camera.position;
      let hx = cam.x - _a.x, hz = cam.z - _a.z;
      const h = len2(hx, hz) || 1;
      hx /= h;
      hz /= h;
      this.fixed.set(_a.x + hx * 26 - hz * 10, _a.y + 4, _a.z + hz * 26 + hx * 10);
    }
    _eye.copy(this.fixed);
    _look.copy(_a);
    return true;
  }

  private finish(): boolean {
    this.active = false;
    this.kind = null;
    this.showLabel(false);
    this.showSeeker(false);
    return false;
  }

  onEnd(): void {
    this.active = false;
    this.kind = null;
    this.reset();
    this.showLabel(false);
    this.showSeeker(false);
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.aim.x -= dx;
    this.aim.z -= dz;
    this.fixed.x -= dx;
    this.fixed.z -= dz;
  }

  // ───────────────────────────── DOM: label + the seeker feed ─────────────────────────────
  private showLabel(on: boolean, text = 'STRIKE CAM'): void {
    if (on && !this.label) {
      const el = document.createElement('div');
      el.className = 'as-cam';
      (document.getElementById('ui-root') ?? document.body).append(el);
      this.label = el;
    }
    const el = this.label;
    if (!el) return;
    if (on && el.dataset.t !== text) {
      el.dataset.t = text;
      el.innerHTML = `<i></i>${text}`;
    }
    el.classList.toggle('on', on && !this.ctx.ui.recMode);
    el.classList.toggle('danger', on && text !== 'STRIKE CAM');
  }

  private showSeeker(on: boolean): void {
    if (on && !this.seeker) {
      const el = document.createElement('div');
      el.className = 'as-seeker';
      el.innerHTML = '<b class="tl"></b><b class="tr"></b><b class="bl"></b><b class="br"></b><i class="ret"></i><div class="txt"></div><div class="lost">SIGNAL LOST</div>';
      (document.getElementById('ui-root') ?? document.body).append(el);
      this.seeker = el;
      this.seekTxt = el.querySelector('.txt');
    }
    const el = this.seeker;
    if (!el) return;
    if (!on && el.classList.contains('on') && this.lostT === 0) {
      // the feed dies at the impact: a burst of static
      el.classList.add('lost');
      window.setTimeout(() => el.classList.remove('on', 'lost'), 420);
      this.lostT = -1;
      return;
    }
    el.classList.toggle('on', on && !this.ctx.ui.recMode);
  }

  /** The seeker telemetry (5 Hz DOM writes). */
  private seekerText(dt: number, k: number, n: number, p: THREE.Vector3, eta: number): void {
    this.showSeeker(true);
    this.seekT -= dt;
    if (this.seekT > 0 || !this.seekTxt) return;
    this.seekT = 0.2;
    const off = this.ctx.origin.offset;
    const agl = Math.round(p.y - Math.max(0, naturalHeightAbs(p.x + off.x, p.z + off.z)));
    const d = len2(this.aim.x - p.x, this.aim.z - p.z);
    this.seekTxt.textContent = `CRUISE ${k}/${n} · AGL ${agl} m · ${Math.round(ACFG.cruise.speed * 3.6)} km/h · TGT ${(d / 1000).toFixed(1)} km · T−${Math.max(0, eta).toFixed(1)} · ${Math.round(p.x + off.x)} ${Math.round(p.z + off.z)}`;
    // the static at impact once the missile is close
    if (eta < ACFG.cam.cutS + 0.3) this.lostT = 0;
  }

  dispose(): void {
    this.stop();
    this.label?.remove();
    this.seeker?.remove();
    this.label = this.seeker = null;
    this.seekTxt = null;
  }
}
