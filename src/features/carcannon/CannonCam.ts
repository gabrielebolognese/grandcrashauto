import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { Cannon } from './Cannon';
import { CC } from './config';
import type { Flight, Shots } from './Shot';

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _t = new THREE.Vector3();
const _e = new THREE.Vector3();
const _l = new THREE.Vector3();
const _s = new THREE.Vector3();

type ShotKind = 'aim' | 'chase' | 'apex' | 'ground' | 'after';

/**
 * Y01 · CANNON CAM (F03 camera override, default on): the countdown from beside the barrel, then a chase from behind and
 * above the projectile; at the apex the game drops to 0.3× (`game.slowMo`) while the camera swings out to a side view
 * with the world spread out below; in the last 2 s a ground camera beside the target looks up at the incoming car;
 * it holds on the impact for 3.5 s and blends home. C / a camera drag cancels it. Positions LOCAL (shift()).
 */
export class CannonCam implements CameraOverride {
  readonly owner = 'carcannon.cam';
  blendIn = 0.6;
  blendOut = 0.9;
  readonly shake = true;
  readonly cancellable = true;
  active = false;
  shot: ShotKind = 'aim';
  private eye = new THREE.Vector3();
  private look = new THREE.Vector3();
  private fov = 60;
  private fresh = true;
  /** The ground camera's spot (LOCAL), chosen once per landing. */
  private groundEye = new THREE.Vector3();
  private groundSet = false;
  private afterT = 0;
  private apexFired = -1;
  cannon: Cannon | null = null;
  /** The flight the apex slow-mo already ran for. */

  constructor(private ctx: GameContext, private shots: Shots) {}

  start(c: Cannon): void {
    this.cannon = c;
    const rig = this.ctx.cameraRig;
    if (!rig.setOverride) return;
    this.groundSet = false;
    this.afterT = 0;
    if (!this.active) {
      this.active = true;
      this.fresh = true;
      this.shot = 'aim';
      rig.setOverride(this);
    }
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    if (this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null);
  }

  onEnd(): void {
    this.active = false;
  }

  /** Re-arm for a new shot from the same cannon (salvo / fire again). */
  rearm(): void {
    this.groundSet = false;
    this.afterT = 0;
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    const c = this.cannon;
    if (!c) return false;
    const S = this.shots;
    const lead = S.lead();
    let want: ShotKind = 'aim';
    let ground: Flight | null = null;
    // the landing: any flight in its last seconds (or already down) puts the camera at the target
    for (const f of S.list) {
      if (f.state === 'fly' && f.t > f.T - CC.groundCamS) ground = f;
      else if (f.state === 'done' && f.after < 4) ground ??= f;
    }
    if (ground) want = S.flying > 0 ? 'ground' : 'after';
    else if (lead && lead.state === 'fly') {
      const apex = lead.T > 6 && lead.t > lead.apexT - 0.9 && lead.t < lead.apexT + 2.2;
      want = apex ? 'apex' : 'chase';
      if (apex && this.apexFired !== lead.id && lead.t > lead.apexT - 0.35 && !this.ctx.engine.filming) {
        this.apexFired = lead.id;
        this.ctx.game.slowMo(CC.apexScale, CC.apexS);
      }
    } else if (lead && lead.state === 'done' && S.list.length) want = 'after';
    if (want === 'after') {
      this.afterT += dt;
      if (this.afterT > 3.5) return false;
    } else this.afterT = 0;
    const cut = want !== this.shot && (want === 'ground' || this.shot === 'aim' || this.fresh);
    this.shot = want;

    let fovW = 60;
    switch (want) {
      case 'aim': {
        // beside the barrel, low, looking up along it toward the muzzle
        c.axis(_v);
        _s.set(_v.z, 0, -_v.x).normalize();
        c.boreAt(-6, _e).addScaledVector(_s, 16);
        _e.y = Math.max(_e.y - 3, c.group.position.y + 2.2);
        c.boreAt(22, _l);
        fovW = 58;
        break;
      }
      case 'chase':
      case 'apex': {
        const f = lead!;
        S.pos(f, _p);
        S.arcVel(f, f.t, _v);
        const sp = _v.length();
        if (sp > 1) _v.multiplyScalar(1 / sp);
        if (want === 'chase') {
          _e.copy(_p).addScaledVector(_v, -CC.camBack).addScaledVector(UP, CC.camUp);
          _l.copy(_p).addScaledVector(_v, 30);
          fovW = 64;
        } else {
          // side view: out to the side, a little above; the world below in frame
          _s.set(f.dz, 0, -f.dx);
          _e.copy(_p).addScaledVector(_s, 70).addScaledVector(UP, 14);
          _l.copy(_p).addScaledVector(UP, -25);
          fovW = 52;
        }
        break;
      }
      case 'ground':
      case 'after': {
        const f = ground ?? lead!;
        S.target(f, _t);
        if (!this.groundSet) {
          // past the target along the flight, off to one side, at head height: the car comes AT the lens
          this.groundSet = true;
          _s.set(f.dz, 0, -f.dx);
          this.groundEye.copy(_t).addScaledVector(_s, 34).add(_p.set(f.dx * 46, 0, f.dz * 46));
          this.groundEye.y = this.ctx.world.groundHeightAt(this.groundEye.x, this.groundEye.z) + 2.4;
        }
        _e.copy(this.groundEye);
        if (want === 'ground' && f.state === 'fly') S.pos(f, _l);
        else _l.copy(f.state === 'done' ? f.impact : _t).addScaledVector(UP, 6);
        fovW = want === 'ground' ? 62 : 70;
        break;
      }
    }
    if (cut) {
      this.eye.copy(_e);
      this.look.copy(_l);
      this.fov = fovW;
      this.fresh = false;
    } else {
      const k = 1 - Math.exp(-dt * (want === 'chase' ? 7 : want === 'apex' ? 2.2 : 4));
      this.eye.lerp(_e, want === 'ground' ? 1 : k);
      this.look.lerp(_l, want === 'ground' ? 1 : Math.min(1, k * 1.6));
      this.fov += (fovW - this.fov) * k;
    }
    out.pos.copy(this.eye);
    _m.lookAt(this.eye, this.look, UP);
    out.quat.setFromRotationMatrix(_m);
    out.fov = this.fov;
    return true;
  }

  pivot(): THREE.Vector3 | null {
    return null;
  }

  shift(dx: number, dz: number): void {
    this.eye.x -= dx;
    this.eye.z -= dz;
    this.look.x -= dx;
    this.look.z -= dz;
    this.groundEye.x -= dx;
    this.groundEye.z -= dz;
  }
}
