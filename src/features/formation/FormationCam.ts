import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { naturalHeightAbs } from '../../missiles/ground';
import type { SkyPlane } from '../../missiles/AirTraffic';
import { playerAt } from '../airstrikes/util';
import { FCFG } from './config';
import type { Formation, JumboFormations } from './JumboFormation';

/**
 * Y11 · FORMATION CAM (F03 camera override, on by default; 🎬 chip / `formationcam off`). Shots from the formation's
 * state:
 *  1. head (5 s): a lens 450 m + 5 s of flight ahead of the formation, under it, looking up at the wall of landing lights;
 *  2. cockpit (4 s): the cockpit of the rear-centre jet: the formation all around (line abreast: looking 40° right);
 *  3. side (until the break / the pass): tracking alongside, outside the widest slot;
 *  4. impact (break → last impact + 2.5 s): a wide lens 700 m beside the target, slow-mo at the first impact;
 *  5. crane (4 s): up 200 m over the burning target.
 * Flyby: 1–3, then a lens AT the target (beside you when it is you) looking up as they pass, + 5 s. LEAD IT ends it.
 * Offered to F03's director first. C / pad CAM / a drag ends it; Reset (R) ends it. No allocation per frame.
 */

type Shot = 'head' | 'cockpit' | 'side' | 'impact' | 'crane' | 'pass';

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _eye = new THREE.Vector3();
const _look = new THREE.Vector3();
const _up = new THREE.Vector3();
const _a = new THREE.Vector3();
const _f = new THREE.Vector3();
const _r = new THREE.Vector3();
const _me = new THREE.Vector3();

export class FormationCam implements CameraOverride {
  readonly owner = 'formation.cam';
  blendIn = 0.5;
  blendOut = 0.8;
  readonly shake = true;
  readonly cancellable = true;
  active = false;
  private f: Formation | null = null;
  private shot: Shot = 'head';
  private shotT = 0;
  private t = 0;
  private init = false;
  private cut = true;
  private pos = new THREE.Vector3();
  private aim = new THREE.Vector3();
  private upS = new THREE.Vector3(0, 1, 0);
  private fixed = new THREE.Vector3();
  private fov = 50;
  private slowDone = false;
  private holdT = -1;
  private label: HTMLDivElement | null = null;

  constructor(private ctx: GameContext, private sys: JumboFormations) {}

  start(f: Formation): void {
    const { ctx } = this;
    if (!FCFG.cam.on || !ctx.cameraRig.setOverride) return;
    if (ctx.cameraRig.override?.owner === 'skyframe') return; // T2 hook (FR-0016): `camera frame` was asked for
    const d = ctx.director;
    if (d?.on) {
      this.sys.target(f, _a);
      const lp = this.sys.leadPlane(f);
      if (d.request({ position: _a.clone(), kind: 'formation', prefer: 'side', subject: lp?.visual.root ?? null, predictedAt: Math.max(0.5, f.tPlan - f.t), radius: Math.max(FCFG.minR, f.tr), duration: 6, score: 2.6 })) return;
    }
    this.f = f;
    this.t = 0;
    this.slowDone = false;
    this.holdT = -1;
    this.init = false;
    this.setShot('head');
    if (!this.active) {
      this.active = true;
      ctx.cameraRig.setOverride(this);
    }
    this.showLabel(true);
  }

  event(kind: 'start' | 'break' | 'impact' | 'pass' | 'lead' | 'end', f: Formation): void {
    if (kind === 'start') {
      this.start(f);
      return;
    }
    if (!this.active || this.f !== f) return;
    if (kind === 'lead') this.stop();
    else if (kind === 'break' && this.shot !== 'impact') this.setShot('impact');
    else if (kind === 'impact' && !this.slowDone) {
      this.slowDone = true;
      this.ctx.game.slowMo(FCFG.cam.slowScale, FCFG.cam.slowS);
    }
  }

  private setShot(s: Shot): void {
    this.shot = s;
    this.shotT = 0;
    this.cut = true;
    this.holdT = -1;
  }

  stop(): void {
    const was = this.active;
    this.active = false;
    this.f = null;
    this.showLabel(false);
    if (was && this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, this.blendOut);
  }

  onEnd(): void {
    this.active = false;
    this.f = null;
    this.showLabel(false);
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.aim.x -= dx;
    this.aim.z -= dz;
    this.fixed.x -= dx;
    this.fixed.z -= dz;
  }

  private finish(): boolean {
    this.active = false;
    this.f = null;
    this.showLabel(false);
    return false;
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    const f = this.f;
    if (!f || f.over || !FCFG.cam.on || f.phase === 'lead') return this.finish();
    this.t += dt;
    this.shotT += dt;
    const C = FCFG.cam;
    switch (this.shot) {
      case 'head':
        if (this.shotT > C.headS) this.setShot(this.cockpitPlane(f) ? 'cockpit' : 'side');
        break;
      case 'cockpit':
        if (this.shotT > C.cockpitS || !this.cockpitPlane(f)) this.setShot('side');
        break;
      case 'side':
        if (f.flyby && this.along(f) > -1600) this.setShot('pass');
        break;
      case 'impact':
        if (f.tLastImpact >= 0 && this.sys.flying(f) === 0) {
          if (this.holdT < 0) this.holdT = 0;
          this.holdT += dt;
          if (this.holdT > 2.5) this.setShot('crane');
        } else if (this.shotT > 40) this.setShot('crane');
        break;
      case 'crane':
        if (this.shotT > C.craneS) return this.finish();
        break;
      case 'pass':
        if (f.passed) {
          if (this.holdT < 0) this.holdT = 0;
          this.holdT += dt;
          if (this.holdT > 5) return this.finish();
        } else if (this.shotT > 40) return this.finish();
        break;
    }
    if (this.t > 300) return this.finish();
    if (!this.compose(f)) return this.finish();
    // never under the ground
    const off = this.ctx.origin.offset;
    const gy = naturalHeightAbs(_eye.x + off.x, _eye.z + off.z) + 2;
    if (_eye.y < gy) _eye.y = gy;
    if (!this.init || this.cut) {
      this.pos.copy(_eye);
      this.aim.copy(_look);
      this.upS.copy(_up);
      this.init = true;
      this.cut = false;
    } else {
      const tight = this.shot === 'cockpit';
      this.pos.lerp(_eye, tight ? 1 : 1 - Math.exp(-dt / 0.25));
      this.aim.lerp(_look, tight ? 1 : 1 - Math.exp(-dt / 0.18));
      this.upS.lerp(_up, tight ? 1 : 1 - Math.exp(-dt / 0.3)).normalize();
    }
    out.pos.copy(this.pos);
    _m.lookAt(this.pos, this.aim, this.upS);
    out.quat.setFromRotationMatrix(_m);
    out.fov = this.fov;
    return true;
  }

  /** Along-track position of the virtual leader relative to the target (m, < 0 = before it). */
  private along(f: Formation): number {
    return (f.lx - f.tx) * f.hx + (f.lz - f.tz) * f.hz;
  }

  /** The rear-centre jet (the formation ahead and around it), else the leader. */
  private cockpitPlane(f: Formation): SkyPlane | null {
    let best: SkyPlane | null = null;
    let bs = -Infinity;
    for (let i = 0; i < f.members.length; i++) {
      const m = f.members[i];
      const p = this.sys.plane(f, i);
      if (!p || p.hit || (m.state !== 1 && m.state !== 2)) continue;
      const s = m.slot.b - Math.abs(m.slot.r) * 0.6;
      if (s > bs) {
        bs = s;
        best = p;
      }
    }
    return best;
  }

  /** The formation's centre (LOCAL) into out. */
  private centre(f: Formation, out: THREE.Vector3): THREE.Vector3 {
    const E = f.extent;
    return out.set(0, E.u * 0.5, -E.b * 0.5).applyQuaternion(f.pose.quat).add(f.pose.pos);
  }

  private compose(f: Formation): boolean {
    const { ctx } = this;
    const C = FCFG.cam;
    const E = f.extent;
    _f.set(Math.sin(f.yaw), 0, Math.cos(f.yaw));
    _r.set(-_f.z, 0, _f.x);
    _up.copy(UP);
    switch (this.shot) {
      case 'head': {
        if (this.cut) {
          // ahead on its path, under it: they fly at (and over) the lens
          const ahead = f.speed * C.headS + 450;
          this.fixed.copy(f.pose.pos).addScaledVector(_f, ahead);
          this.fixed.y = f.pose.pos.y - 45;
        }
        _eye.copy(this.fixed);
        this.centre(f, _look);
        const dist = Math.max(80, _eye.distanceTo(_look));
        const half = Math.max(E.r, E.u) + 70;
        this.fov = THREE.MathUtils.clamp((2 * Math.atan((half * 0.7) / dist) * 180) / Math.PI, 14, 75);
        return true;
      }
      case 'cockpit': {
        const p = this.cockpitPlane(f);
        if (!p) return false;
        const root = p.visual.root;
        root.updateMatrixWorld();
        _eye.copy(p.visual.cockpitEye).applyMatrix4(root.matrixWorld);
        // straight ahead (line abreast: 40° to the right, where the wingmen are)
        const yawOff = E.b < 1 ? -0.7 : 0;
        _a.set(Math.sin(yawOff) * 100, -6, Math.cos(yawOff) * 100);
        _look.copy(_a).applyQuaternion(root.quaternion).add(_eye);
        _up.set(0, 1, 0).applyQuaternion(root.quaternion);
        this.fov = 72;
        return true;
      }
      case 'side': {
        // alongside, outside the widest slot, a little under them
        this.centre(f, _look);
        _eye.copy(_look).addScaledVector(_r, E.r + C.sideOut).addScaledVector(_f, E.b * 0.25 + 60);
        _eye.y -= 25;
        _look.addScaledVector(_f, 60);
        this.fov = THREE.MathUtils.clamp((2 * Math.atan((E.b * 0.5 + E.r * 0.3 + 120) / (E.r + C.sideOut)) * 180) / Math.PI, 30, 70);
        return true;
      }
      case 'impact': {
        this.sys.target(f, _a);
        if (this.cut) {
          // beside the target, square to the dive, a little before it
          this.fixed.copy(_a).addScaledVector(_r, C.impactSide).addScaledVector(_f, -150);
          this.fixed.y = _a.y + C.impactUp;
        }
        _eye.copy(this.fixed);
        _look.copy(_a);
        _look.y += 40;
        // lead the eye toward the jets still coming in (nearest diving one, 35 %)
        const p = this.sys.leadPlane(f);
        if (p) _look.lerp(p.pos, 0.35);
        const R = Math.max(FCFG.minR, f.tr);
        this.fov = THREE.MathUtils.clamp((2 * Math.atan((R + 220) / C.impactSide) * 180) / Math.PI, 30, 62);
        return true;
      }
      case 'crane': {
        const k = THREE.MathUtils.smoothstep(this.shotT / Math.max(0.1, FCFG.cam.craneS), 0, 1);
        this.sys.target(f, _a);
        _eye.copy(this.fixed).lerp(_a, k * 0.3);
        _eye.y = this.fixed.y + 200 * k;
        _look.copy(_a);
        this.fov = 52;
        return true;
      }
      case 'pass': {
        if (this.cut) {
          this.sys.target(f, _a);
          if (f.me && playerAt(ctx, _me)) _a.copy(_me);
          // 25 m beside the spot (you in frame), eye height, looking up the approach
          this.fixed.copy(_a).addScaledVector(_r, 25).addScaledVector(_f, 30);
          this.fixed.y = _a.y + 2.5;
        }
        _eye.copy(this.fixed);
        this.centre(f, _look);
        this.fov = 68;
        return true;
      }
    }
    return false;
  }

  private showLabel(on: boolean): void {
    if (on && !this.label) {
      const el = document.createElement('div');
      el.className = 'as-cam';
      el.innerHTML = '<i></i>FORMATION CAM';
      (document.getElementById('ui-root') ?? document.body).append(el);
      this.label = el;
    }
    this.label?.classList.toggle('on', on && !this.ctx.ui.recMode);
  }

  dispose(): void {
    this.stop();
    this.label?.remove();
    this.label = null;
  }
}
