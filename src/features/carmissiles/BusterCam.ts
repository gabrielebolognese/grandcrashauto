import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { Weapons } from '../weapons/Weapons';
import { CM } from './config';

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _eye = new THREE.Vector3();
const _look = new THREE.Vector3();

/**
 * X02 MISSILE CAM: rides the bunker buster's dive (F03 camera override): just behind and above the missile, looking
 * down its axis at the roof rushing up, a slight roll; when it goes off, a 1.1 s hold on the blast drifting back and
 * up with a slow-motion dip. Skippable (C / camera drag: cancellable), `bustercam off` turns it off. Real seconds,
 * LOCAL positions (the rig calls shift()). No allocation per frame.
 */
export class BusterCam implements CameraOverride {
  readonly owner = 'carmissiles.bustercam';
  blendIn = 0.3;
  blendOut = 0.6;
  readonly shake = true;
  readonly cancellable = true;
  active = false;
  private i = -1;
  private seq = -1;
  private at = new THREE.Vector3();
  private aim = new THREE.Vector3();
  private dir = new THREE.Vector3(0, -1, 0);
  private pos = new THREE.Vector3();
  private hold = -1;
  private rideT = 0;
  private init = false;
  /** HUD label (DOM, made on first use). */
  private label: HTMLDivElement | null = null;

  constructor(private ctx: GameContext, private w: () => Weapons | null) {}

  /** Ride projectile (i, seq) diving at `aim` (LOCAL). */
  start(i: number, seq: number, aim: THREE.Vector3): boolean {
    const rig = this.ctx.cameraRig;
    const w = this.w();
    if (!rig.setOverride || !w || !w.isLive(i, seq)) return false;
    this.i = i;
    this.seq = seq;
    this.aim.copy(aim);
    this.hold = -1;
    this.rideT = 0;
    this.init = false;
    // a sane start (the hold looks at the last missile point even if it went off before the first pose)
    const P = w.pool!;
    this.at.set(P.px[i], P.py[i], P.pz[i]);
    this.pos.copy(this.ctx.engine.camera.position);
    if (!this.active) {
      this.active = true;
      rig.setOverride(this);
    }
    this.showLabel(true);
    return true;
  }

  stop(): void {
    const was = this.active;
    this.active = false;
    this.showLabel(false);
    if (was && this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, this.blendOut);
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    const w = this.w();
    const P = w?.pool;
    if (!w || !P) return this.finish();
    const live = w.isLive(this.i, this.seq);
    this.rideT += dt;
    if (live && this.rideT < 4) {
      const i = this.i;
      this.at.set(P.px[i], P.py[i], P.pz[i]);
      _v.set(P.vx[i], P.vy[i], P.vz[i]);
      if (_v.lengthSq() > 1) {
        _v.normalize();
        if (!this.init) this.dir.copy(_v);
        else this.dir.lerp(_v, 1 - Math.exp(-dt / 0.25)).normalize();
      }
      // behind and a little above the missile, offset to the side: the missile low in frame, the roof ahead
      _s.crossVectors(this.dir, UP);
      if (_s.lengthSq() < 1e-4) _s.set(1, 0, 0);
      _s.normalize();
      _eye.copy(this.at).addScaledVector(this.dir, -9).addScaledVector(UP, 2.5).addScaledVector(_s, 1.6);
      _look.copy(this.at).addScaledVector(this.dir, 30).lerp(this.aim, 0.35);
    } else {
      // it went off: hold on the blast, drifting back and up
      if (this.hold < 0) {
        this.hold = 0;
        this.ctx.game.slowMo(0.3, 0.9);
        this.showLabel(false);
      }
      this.hold += dt;
      if (this.hold > CM.buster.camHoldS) return this.finish();
      _eye.copy(this.pos).addScaledVector(this.dir, -16 * dt).addScaledVector(UP, 9 * dt);
      _look.copy(this.at);
    }
    if (!this.init) {
      this.pos.copy(_eye);
      this.init = true;
    } else this.pos.lerp(_eye, live ? 1 - Math.exp(-dt / 0.06) : 1);
    out.pos.copy(this.pos);
    _m.lookAt(this.pos, _look, UP);
    out.quat.setFromRotationMatrix(_m);
    out.fov = live ? 66 : 72;
    return true;
  }

  private finish(): boolean {
    this.active = false;
    this.showLabel(false);
    return false;
  }

  onEnd(): void {
    this.active = false;
    this.showLabel(false);
  }

  shift(dx: number, dz: number): void {
    this.at.x -= dx;
    this.at.z -= dz;
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.aim.x -= dx;
    this.aim.z -= dz;
  }

  private showLabel(on: boolean): void {
    if (on && !this.label) {
      const el = document.createElement('div');
      el.className = 'cm-cam';
      el.innerHTML = '<i></i>MISSILE CAM';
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
