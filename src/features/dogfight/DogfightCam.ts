import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { naturalHeightAbs } from '../../missiles/ground';
import { fwdOf } from '../../missiles/dogfightAI';
import type { Dogfight, Fighter } from '../../missiles/Dogfight';
import { DCFG } from './config';

/**
 * P08 · DOGFIGHT CAM (F03 camera override). Every 0.5 s it scores the chases in the sky: attacker A with target B
 * (another fighter, or you) within 4 km, score = closure × (1 − angleOff / 90°); it keeps a pair ≥ 4 s unless it
 * ends or a new one scores 1.6× better. Shot = over A's shoulder, looking past it at B (the eye rides A exactly, only
 * the line-of-sight direction is smoothed: no lag behind a 300 m/s jet). A kill cuts to the falling jet (3 s, slow-mo
 * on missile kills); a last stand (ram / pilotless jet) is followed to its end. V / NEXT PAIR = the next chase.
 * LOCAL state (eye, look) shifts with the origin (`shift`). No allocation per frame.
 */

type Shot = 'chase' | 'kill' | 'stand' | 'wide';

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _u = new THREE.Vector3();
const _r = new THREE.Vector3();
const _eye = new THREE.Vector3();
const _look = new THREE.Vector3();

export class DogfightCam implements CameraOverride {
  readonly owner = 'dogfight.cam';
  blendIn = 0.5;
  blendOut = 0.8;
  readonly shake = true;
  readonly cancellable = true;
  active = false;
  /** The player cancelled it (C / drag): the feature turns the cam off. */
  cancelled = false;
  shot: Shot = 'wide';
  /** Current pair: attacker roster index, target roster index (-2 = you). */
  a = -1;
  b = -1;
  private pairT = 0;
  private pickT = 0;
  private shotT = 0;
  private subject = -1; // sky id of the kill / stand subject
  private subjectEnd = -1;
  private fixed = new THREE.Vector3();
  private lastSub = new THREE.Vector3();
  private u = new THREE.Vector3(0, 0, 1);
  private pos = new THREE.Vector3();
  private aim = new THREE.Vector3();
  private init = false;
  private cut = true;
  private fov = 55;
  private label: HTMLDivElement | null = null;
  private labelTxt = '';
  private skip = -1;
  private retakeAt = 0;

  /** May the feature (re)start it now? (not right after another override replaced it) */
  get canStart(): boolean {
    return !this.active && performance.now() >= this.retakeAt && !this.ctx.cameraRig.override;
  }

  constructor(private ctx: GameContext, private df: Dogfight) {}

  start(): void {
    const { ctx } = this;
    if (!ctx.cameraRig.setOverride) return;
    this.cancelled = false;
    this.a = this.b = -1;
    this.pickT = 0;
    this.shot = 'wide';
    this.init = false;
    this.cut = true;
    if (!this.active) {
      this.active = true;
      ctx.cameraRig.setOverride(this);
    }
    this.showLabel(true);
  }

  stop(): void {
    const was = this.active;
    this.active = false;
    this.showLabel(false);
    if (was && this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, this.blendOut);
  }

  onEnd(reason: 'done' | 'cancel' | 'replaced'): void {
    this.active = false;
    if (reason === 'cancel') this.cancelled = true;
    // another override took the camera (a director shot, a missile cam): let it play before rolling again
    if (reason === 'replaced') this.retakeAt = performance.now() + 9000;
    this.showLabel(false);
  }

  /** V / NEXT PAIR: the best chase other than this one. */
  next(): void {
    this.skip = this.a;
    this.pickT = 0;
    this.pairT = 99;
    if (this.shot !== 'chase') this.shot = 'wide';
    this.pick(true);
  }

  /** A kill (dogfightKill): cut to the falling jet. */
  kill(victimId: number, missile: boolean): void {
    if (!this.active) return;
    const sp = this.ctx.skyTraffic?.byId(victimId);
    if (!sp || sp.pos.distanceTo(this.ctx.engine.camera.position) > 5000) return;
    // only the pair on screen, or any kill when nothing better is on
    const inPair = (this.a >= 0 && this.df.fighters[this.a]?.id === victimId) || (this.b >= 0 && this.df.fighters[this.b]?.id === victimId);
    if (!inPair && this.shot === 'chase' && this.pairT < 6) return;
    this.setShot('kill', victimId);
    this.lastSub.copy(sp.visual.root.position);
    if (missile) this.ctx.game.slowMo(DCFG.cam.slowScale, DCFG.cam.slowS);
  }

  /** A last stand: follow the burning / empty jet to its end. */
  stand(id: number): void {
    if (!this.active) return;
    const sp = this.ctx.skyTraffic?.byId(id);
    if (!sp || sp.pos.distanceTo(this.ctx.engine.camera.position) > 6000) return;
    this.setShot('stand', id);
    this.lastSub.copy(sp.visual.root.position);
  }

  private setShot(s: Shot, subject = -1): void {
    this.shot = s;
    this.shotT = 0;
    this.subject = subject;
    this.subjectEnd = -1;
    this.cut = true;
  }

  shift(dx: number, dz: number): void {
    for (const v of [this.pos, this.aim, this.fixed, this.lastSub]) {
      v.x -= dx;
      v.z -= dz;
    }
  }

  /** Attacker / target LOCAL positions of a pair (false when it broke up). */
  private pairPos(a: number, b: number, outA: THREE.Vector3, outB: THREE.Vector3): boolean {
    const sky = this.ctx.skyTraffic;
    const fa = this.df.fighters[a];
    if (!fa || !fa.alive || !sky) return false;
    const sa = sky.byId(fa.id);
    if (!sa) return false;
    outA.copy(sa.visual.root.position);
    if (b === -2) {
      const P = this.ctx.planes;
      if (P.active) outB.copy(P.visual?.root.position ?? P.state.position);
      else if (this.ctx.vehicle.active) outB.copy(this.ctx.vehicle.state.position);
      else return false;
      return true;
    }
    const fb = this.df.fighters[b];
    const sb = fb && fb.alive ? sky.byId(fb.id) : null;
    if (!sb) return false;
    outB.copy(sb.visual.root.position);
    return true;
  }

  /** Score the chases; keep the current pair unless it ended or a new one is clearly better. */
  private pick(force = false): void {
    const df = this.df;
    let best = -1, bs = 0, curS = 0;
    for (const f of df.fighters) {
      if (!f.alive || (f.tgt < 0 && f.tgt !== -2)) continue;
      const s = this.score(f);
      if (f.idx === this.a && f.tgt === this.b) curS = s;
      if (f.idx === this.skip && force) continue;
      if (s > bs) {
        bs = s;
        best = f.idx;
      }
    }
    this.skip = -1;
    const curOk = this.a >= 0 && curS > 0;
    if (best < 0) {
      if (!curOk && this.shot === 'chase') this.setShot('wide');
      return;
    }
    if (force || !curOk || (this.pairT > DCFG.cam.holdS && bs > curS * DCFG.cam.better)) {
      if (best !== this.a || df.fighters[best].tgt !== this.b) {
        this.a = best;
        this.b = df.fighters[best].tgt;
        this.pairT = 0;
        if (this.shot === 'chase' || this.shot === 'wide') this.setShot('chase');
      }
    }
  }

  private score(f: Fighter): number {
    if (!this.pairPos(f.idx, f.tgt, _a, _b)) return 0;
    const d = _a.distanceTo(_b);
    if (d > DCFG.cam.pairR || d < 1) return 0;
    _u.subVectors(_b, _a).divideScalar(d);
    fwdOf(f, _r);
    const off = (Math.acos(THREE.MathUtils.clamp(_r.dot(_u), -1, 1)) * 180) / Math.PI;
    if (off >= 90) return 0;
    // closure: my speed along the line minus its (≥ 30 so a tail chase at equal speed still counts)
    const sky = this.ctx.skyTraffic;
    let vb = 0;
    if (f.tgt >= 0) {
      const q = sky?.byId(this.df.fighters[f.tgt].id);
      if (q) vb = q.vel.dot(_u);
    }
    const closure = Math.max(30, f.v * _r.dot(_u) - vb);
    return closure * (1 - off / 90) * (1 + 600 / (d + 600));
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    const df = this.df;
    if (!df.active || !DCFG.cam.on) return this.finish();
    this.shotT += dt;
    this.pairT += dt;
    this.pickT -= dt;
    if (this.pickT <= 0) {
      this.pickT = 0.5;
      if (this.shot === 'chase' || this.shot === 'wide') this.pick();
    }
    if (!this.compose(dt)) {
      this.setShot('wide');
      if (!this.compose(dt)) return this.finish();
    }
    // never under the ground
    const off = this.ctx.origin.offset;
    const gy = naturalHeightAbs(_eye.x + off.x, _eye.z + off.z) + 3;
    if (_eye.y < gy) _eye.y = gy;
    if (!this.init || this.cut) {
      this.pos.copy(_eye);
      this.aim.copy(_look);
      this.init = true;
      this.cut = false;
    } else {
      // the chase eye rides the jet exactly (its offsets are already smoothed); fixed lenses ease
      const k = this.shot === 'chase' ? 1 : 1 - Math.exp(-dt / 0.2);
      this.pos.lerp(_eye, k);
      this.aim.lerp(_look, 1 - Math.exp(-dt / 0.1));
    }
    out.pos.copy(this.pos);
    _m.lookAt(this.pos, this.aim, UP);
    out.quat.setFromRotationMatrix(_m);
    out.fov = this.fov;
    this.updateLabel();
    return true;
  }

  private compose(dt: number): boolean {
    const C = DCFG.cam;
    const sky = this.ctx.skyTraffic;
    switch (this.shot) {
      case 'chase': {
        if (!this.pairPos(this.a, this.b, _a, _b)) {
          this.pick(true);
          if (!this.pairPos(this.a, this.b, _a, _b)) return false;
        }
        const d = Math.max(1, _a.distanceTo(_b));
        _u.subVectors(_b, _a).divideScalar(d);
        this.u.lerp(_u, 1 - Math.exp(-dt / 0.35)).normalize();
        _r.crossVectors(this.u, UP);
        if (_r.lengthSq() < 1e-4) _r.set(1, 0, 0);
        _r.normalize();
        _eye.copy(_a).addScaledVector(this.u, -C.back).addScaledVector(UP, C.up).addScaledVector(_r, C.side);
        // look past the attacker at the target (a far target: look along the line so the attacker stays in frame)
        _look.copy(_a).addScaledVector(this.u, Math.min(d, 900));
        this.fov = THREE.MathUtils.clamp(48 + 20 * (1 - d / C.pairR), 44, 66);
        return true;
      }
      case 'kill':
      case 'stand': {
        const sp = sky?.byId(this.subject) ?? null;
        const live = !!sp && !sp.gone;
        if (live) this.lastSub.copy(sp!.visual.root.position);
        if (this.cut) {
          // beside its path, a little ahead and above: it falls / dives past the lens
          const v = sp ? sp.vel : _u.set(0, 0, 1);
          const sp2 = Math.max(1, v.length());
          _r.set(v.z / sp2, 0, -v.x / sp2);
          if (_r.lengthSq() < 1e-4) _r.set(1, 0, 0);
          const ahead = this.shot === 'stand' ? 0.4 : 0.6;
          this.fixed.copy(this.lastSub).addScaledVector(v, ahead).addScaledVector(_r, this.shot === 'stand' ? 90 : 140);
          this.fixed.y += this.shot === 'stand' ? 25 : 45;
        }
        if (this.shot === 'stand' && live && sp) {
          // ride behind the burning / empty jet until it hits
          const v = sp.vel;
          const s = Math.max(1, v.length());
          _eye.copy(this.lastSub).addScaledVector(v, -55 / s).addScaledVector(UP, 12);
          _look.copy(this.lastSub).addScaledVector(v, 200 / s);
          this.fov = 60;
        } else {
          _eye.copy(this.fixed);
          _look.copy(this.lastSub);
          this.fov = 52;
        }
        const ended = !live || sp!.hit || sp!.down;
        if (ended && this.subjectEnd < 0) this.subjectEnd = this.shotT;
        const hold = this.shot === 'kill' ? C.killS : 3;
        if ((this.shot === 'kill' && this.shotT > hold) || (this.subjectEnd >= 0 && this.shotT - this.subjectEnd > hold) || this.shotT > 40) {
          this.setShot('wide');
          this.pick(true);
        }
        return true;
      }
      case 'wide': {
        // nothing in range: a lens 1.2 km off the fight centre looking at it
        this.df.centre(_a);
        let n = 0;
        _b.set(0, 0, 0);
        for (const f of this.df.fighters) {
          if (!f.alive) continue;
          const sp = sky?.byId(f.id);
          if (!sp) continue;
          _b.add(sp.visual.root.position);
          n++;
        }
        if (!n) return false;
        _b.divideScalar(n);
        if (this.cut) this.fixed.copy(_b).add(_u.set(900, 250, 700));
        _eye.copy(this.fixed);
        _look.copy(_b);
        this.fov = 50;
        if (this.shotT > 1) this.pick(true);
        return true;
      }
    }
    return false;
  }

  private finish(): boolean {
    this.active = false;
    this.showLabel(false);
    return false;
  }

  private updateLabel(): void {
    if (!this.label) return;
    let t = 'DOGFIGHT CAM';
    if (this.shot === 'chase') {
      const fa = this.df.fighters[this.a];
      const fb = this.b === -2 ? null : this.df.fighters[this.b];
      if (fa) t = `DOGFIGHT CAM · ${fa.name} → ${this.b === -2 ? 'YOU' : (fb?.name ?? '')}`;
    } else if (this.shot === 'kill') t = 'DOGFIGHT CAM · SPLASH ONE';
    else if (this.shot === 'stand') t = 'DOGFIGHT CAM · LAST STAND';
    if (t !== this.labelTxt) {
      this.labelTxt = t;
      this.label.innerHTML = `<i></i>${t}`;
    }
  }

  private showLabel(on: boolean): void {
    if (on && !this.label) {
      const el = document.createElement('div');
      el.className = 'as-cam';
      el.innerHTML = '<i></i>DOGFIGHT CAM';
      (document.getElementById('ui-root') ?? document.body).append(el);
      this.label = el;
      this.labelTxt = 'DOGFIGHT CAM';
    }
    this.label?.classList.toggle('on', on && !this.ctx.ui.recMode);
  }

  dispose(): void {
    this.stop();
    this.label?.remove();
    this.label = null;
  }
}
