import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { naturalHeightAbs } from '../../missiles/ground';
import { surfaceAt } from '../airstrikes/util';
import { BCFG } from './config';
import type { BomberRuns, BomberRunState } from './BomberRun';
import type { Duds } from './Dud';

/**
 * P06 · BOMBER CAM (F03 camera override, on by default for called runs; the 🎥 chip / `bombercam off`). Shots driven by
 * the run's state:
 *  1. approach (until 4 s before the first release): a ground lens 400 m beside A looking up at the bomber skimming in
 *     (telephoto while it is far);
 *  2. bay (first release + 2.5 s): under the fuselage, 25 m behind the bay, looking down the bomb string;
 *  3. walk (until the last impact + 2 s): 700 m off the line near B, 350 m up, panning with the impacts as they walk
 *     toward the lens (slow-mo at the first impact);
 *  4. aftermath (3 s): a crane up over the burning line, the bomber banking away;
 *  5. the dud: a low lens 14 m from it, held until it goes off (+1.5 s).
 * Shot down: a cut to the falling wreck until the full-bay crash (+4 s). When F03's director is on, the run is offered
 * to it first (`ctx.director.request`, kind 'bomberRun'); the cam only takes the camera if refused. C / pad CAM / a
 * drag ends it; Reset (R) ends it. Eye / look recomputed from ABSOLUTE anchors every frame; the smoothed pose shifts
 * with the origin. No allocation per frame.
 */

type Shot = 'approach' | 'bay' | 'walk' | 'after' | 'dud' | 'crash';

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _eye = new THREE.Vector3();
const _look = new THREE.Vector3();
const _a = new THREE.Vector3();
const _f = new THREE.Vector3();

export class BomberCam implements CameraOverride {
  readonly owner = 'bomber.cam';
  blendIn = 0.4;
  blendOut = 0.8;
  readonly shake = true;
  readonly cancellable = true;
  active = false;
  private run: BomberRunState | null = null;
  private shot: Shot = 'approach';
  private t = 0;
  private shotT = 0;
  private init = false;
  private cut = true;
  private pos = new THREE.Vector3();
  private aim = new THREE.Vector3();
  private fov = 50;
  /** Walk lens: smoothed along-line point it looks at. */
  private walkS = 0;
  private slowDone = false;
  private holdT = -1;
  private fixed = new THREE.Vector3();
  private label: HTMLDivElement | null = null;

  constructor(private ctx: GameContext, private runs: BomberRuns, private duds: Duds) {}

  /** A run was called: offer it to the director, else take the camera. */
  start(r: BomberRunState): void {
    const { ctx } = this;
    if (!BCFG.cam.on || !ctx.cameraRig.setOverride) return;
    if (ctx.cameraRig.override?.owner === 'skyframe') return; // T2 hook (FR-0016): `camera frame` was asked for
    const off = ctx.origin.offset;
    _a.set(r.ax + r.dx * r.len * 0.5 - off.x, 0, r.az + r.dz * r.len * 0.5 - off.z);
    _a.y = surfaceAt(ctx, _a.x, _a.z);
    const d = ctx.director;
    const sp = this.runs.bomber(r);
    if (d?.on && d.request({ position: _a.clone(), kind: 'bomberRun', prefer: 'side', subject: sp?.visual.root ?? null, predictedAt: Math.max(0.5, r.tFirstImpact - r.t), radius: r.len * 0.5, duration: 6, score: 2.6 })) return;
    this.run = r;
    this.t = 0;
    this.setShot('approach');
    this.slowDone = false;
    this.holdT = -1;
    this.init = false;
    if (!this.active) {
      this.active = true;
      ctx.cameraRig.setOverride(this);
    }
    this.showLabel(true);
  }

  /** Run events (BomberRuns.onEvent). */
  event(kind: 'start' | 'release' | 'impact' | 'crash' | 'end', r: BomberRunState): void {
    if (kind === 'start') {
      this.start(r);
      return;
    }
    if (!this.active || this.run !== r) return;
    if (kind === 'impact' && !this.slowDone) {
      this.slowDone = true;
      this.ctx.game.slowMo(BCFG.cam.slowScale, BCFG.cam.slowS);
    }
  }

  private setShot(s: Shot): void {
    this.shot = s;
    this.shotT = 0;
    this.cut = true;
    if (s === 'walk' && this.run) this.walkS = this.run.bombs[0]?.s ?? 0;
  }

  stop(): void {
    const was = this.active;
    this.active = false;
    this.run = null;
    this.showLabel(false);
    if (was && this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, this.blendOut);
  }

  onEnd(): void {
    this.active = false;
    this.run = null;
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
    this.run = null;
    this.showLabel(false);
    return false;
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    const r = this.run;
    if (!r || !BCFG.cam.on) return this.finish();
    this.t += dt;
    this.shotT += dt;
    const C = BCFG.cam;
    // shot changes from the run's state
    if (r.hit && r.leftAtHit > 0 && this.shot !== 'crash' && this.shot !== 'dud') {
      this.setShot('crash');
      this.holdT = -1;
    }
    switch (this.shot) {
      case 'approach':
        if (r.t > r.tFirstRel - C.approachLeadS || r.next > 0) this.setShot(this.runs.bomber(r) ? 'bay' : 'walk');
        break;
      case 'bay':
        if (r.next > 0 && this.shotT > C.bayS && r.t > r.tFirstRel + C.bayS) this.setShot('walk');
        else if (!this.runs.bomber(r)) this.setShot('walk');
        break;
      case 'walk':
        if (r.impacts >= r.bombs.length || (r.next >= r.bombs.length && r.t > r.tLastRel + r.bombs[r.bombs.length - 1].tf + 1.5)) {
          if (this.holdT < 0) this.holdT = 0;
          this.holdT += dt;
          if (this.holdT > C.walkHoldS) {
            this.holdT = -1;
            this.setShot('after');
          }
        } else if (r.t > r.tLastImpact + 25) this.setShot('after');
        break;
      case 'after':
        if (this.shotT > C.afterS) {
          if (this.duds.latest()) this.setShot('dud');
          else return this.finish();
        }
        break;
      case 'dud':
        if (!this.duds.latest()) {
          if (this.holdT < 0) this.holdT = 0;
          this.holdT += dt;
          if (this.holdT > 1.5) return this.finish();
        }
        break;
      case 'crash':
        if (r.crashed) {
          if (this.holdT < 0) this.holdT = 0;
          this.holdT += dt;
          if (this.holdT > 4) return this.finish();
        } else if (this.shotT > 70) return this.finish();
        break;
    }
    if (this.t > 240) return this.finish();
    if (!this.compose(r, dt)) return this.finish();
    // never under the ground
    const off = this.ctx.origin.offset;
    const gy = naturalHeightAbs(_eye.x + off.x, _eye.z + off.z) + 2;
    if (_eye.y < gy) _eye.y = gy;
    if (!this.init || this.cut) {
      this.pos.copy(_eye);
      this.aim.copy(_look);
      this.init = true;
      this.cut = false;
    } else {
      const k = 1 - Math.exp(-dt / (this.shot === 'bay' ? 0.05 : 0.25));
      this.pos.lerp(_eye, k);
      this.aim.lerp(_look, 1 - Math.exp(-dt / 0.18));
    }
    out.pos.copy(this.pos);
    _m.lookAt(this.pos, this.aim, UP);
    out.quat.setFromRotationMatrix(_m);
    out.fov = this.fov;
    return true;
  }

  /** This frame's eye / look / fov for the current shot. */
  private compose(r: BomberRunState, dt: number): boolean {
    const { ctx } = this;
    const C = BCFG.cam;
    const off = ctx.origin.offset;
    const sp = this.runs.bomber(r);
    switch (this.shot) {
      case 'approach': {
        // a ground lens 400 m to the right of A, a little before it
        const ex = r.ax + r.rx * C.approachSide - r.dx * 120 - off.x, ez = r.az + r.rz * C.approachSide - r.dz * 120 - off.z;
        _eye.set(ex, surfaceAt(ctx, ex, ez) + 5, ez);
        if (sp) _look.copy(sp.pos);
        else this.runs.linePoint(r, Math.max(-6000, r.bomberAlong), _look).setY(r.alt);
        const dist = Math.max(50, _eye.distanceTo(_look));
        // telephoto while far: ~90 m of sky across the frame, wider as it comes in
        this.fov = THREE.MathUtils.clamp((2 * Math.atan(90 / dist) * 180) / Math.PI, 9, 55);
        return true;
      }
      case 'bay': {
        if (!sp) return false;
        _f.set(Math.sin(sp.yaw), 0, Math.cos(sp.yaw));
        _eye.copy(sp.pos).addScaledVector(_f, -C.bayBack);
        _eye.y -= C.bayDown;
        _look.copy(sp.pos).addScaledVector(_f, 14);
        _look.y -= 46;
        this.fov = 74;
        return true;
      }
      case 'walk': {
        // 700 m to the right of the line, 85 % of the way to B: the impacts walk toward the lens
        if (this.cut) {
          const s = r.len * 0.85;
          const ex = r.ax + r.dx * s + r.rx * C.walkSide - off.x, ez = r.az + r.dz * s + r.rz * C.walkSide - off.z;
          this.fixed.set(ex, surfaceAt(ctx, ex, ez) + C.walkUp, ez);
        }
        _eye.copy(this.fixed);
        const target = this.runs.walkAlong(r);
        const want = target < 0 ? r.len : target;
        this.walkS += (want - this.walkS) * Math.min(1, dt * 2.2);
        this.runs.linePoint(r, this.walkS, _look);
        this.fov = 46;
        return true;
      }
      case 'after': {
        // crane: up 160 m and in toward the line's middle; the look drifts from the line to the bomber banking away
        const k = THREE.MathUtils.smoothstep(this.shotT / Math.max(0.1, C.afterS), 0, 1);
        this.runs.linePoint(r, r.len * 0.5, _a);
        _eye.copy(this.fixed).lerp(_a, k * 0.35);
        _eye.y = this.fixed.y + 160 * k;
        _look.copy(_a);
        if (sp) _look.lerp(sp.pos, k * 0.45);
        this.fov = 50;
        return true;
      }
      case 'dud': {
        const d = this.duds.latest();
        if (d) {
          const px = d.ax - off.x, pz = d.az - off.z;
          if (this.cut) {
            // 14 m off the line's side, low
            this.fixed.set(px + r.rx * 13 - r.dx * 5, 0, pz + r.rz * 13 - r.dz * 5);
            this.fixed.y = surfaceAt(ctx, this.fixed.x, this.fixed.z) + 1.6;
          }
          _eye.copy(this.fixed);
          _look.set(px, d.ay + 0.7, pz);
          // a slow push-in while it ticks
          _eye.lerp(_look, Math.min(0.35, this.shotT * 0.04));
        } else {
          _eye.copy(this.pos);
          _look.copy(this.aim);
        }
        this.fov = 44;
        return true;
      }
      case 'crash': {
        const w = sp ?? null;
        if (this.cut) {
          // 350 m from where it was hit, beside its track, 60 m up
          const p = w ? w.pos : this.pos;
          this.fixed.set(p.x + r.rx * 350 + r.dx * 200, 0, p.z + r.rz * 350 + r.dz * 200);
          this.fixed.y = Math.max(surfaceAt(ctx, this.fixed.x, this.fixed.z) + 60, Math.min(p.y, r.alt) - 200);
        }
        _eye.copy(this.fixed);
        if (w) _look.copy(w.pos);
        else _look.copy(this.aim);
        this.fov = 52;
        return true;
      }
    }
    return false;
  }

  private showLabel(on: boolean): void {
    if (on && !this.label) {
      const el = document.createElement('div');
      el.className = 'as-cam';
      el.innerHTML = '<i></i>BOMBER CAM';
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
