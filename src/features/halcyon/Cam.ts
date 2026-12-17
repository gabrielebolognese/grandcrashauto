import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { ChaseCam } from '../aircraft/Chase';
import { skyGround } from '../../missiles/ground';
import { len2 } from '../../core/math';
import { DECK_Y, ISLAND } from './model';
import type { Halcyon } from './Halcyon';
import type { HalcyonSystem } from './System';

/**
 * T7-N02 · cameras:
 *  - flying it (mode 'halcyon'): C cycles chase (560 m back) → bridge (behind the bridge glass) → deck (from the stern,
 *    down the length of the deck) → belly (under the keel, the world sliding by), drag / right stick looks round;
 *  - shots (`halcyon cam shadow|wide|deck|chase`, and the auto sequence of a fall you watch): a CameraOverride —
 *    SHADOW = an eye on the street ahead of its path looking up as 420 m of ship comes down, WIDE = 1.6 km to the side
 *    at 250 m, DECK = on the tilting deck, CHASE = behind and above.
 */

export type ShotKind = 'shadow' | 'wide' | 'deck' | 'chase';
const VIEWS = ['chase', 'bridge', 'deck', 'belly'] as const;

const _p = new THREE.Vector3();
const _l = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');

export class HalcyonCam implements CameraOverride {
  readonly owner = 'halcyon';
  blendIn = 0.6;
  blendOut = 0.8;
  shake = true;
  cancellable = true;
  readonly chase: ChaseCam;
  view = 0;
  private lastRig = '';
  /** Seconds since you took the helm (the Become swap may change the rig mode: not a C press). */
  private onT = 0;
  private lookYaw = 0;
  private lookPitch = 0;
  private idle = 0;
  // shot state
  shot: ShotKind | null = null;
  private subject: Halcyon | null = null;
  private shotT = 0;
  private shotLen = 0;
  private readonly eye = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  private readonly pivotV = new THREE.Vector3();
  /** Auto sequence of a fall: 'chase' → 'shadow' (low) → 'wide' after the impact. */
  auto: Halcyon | null = null;
  private autoStage = 0;
  private autoT = 0;

  constructor(private ctx: GameContext, private sys: HalcyonSystem) {
    this.chase = new ChaseCam(ctx);
    ctx.events.on('originShift', (e) => {
      this.eye.x -= e.delta.x;
      this.eye.z -= e.delta.z;
      this.look.x -= e.delta.x;
      this.look.z -= e.delta.z;
    });
  }

  shakeIt(k: number): void {
    this.chase.shake(k);
  }

  /** The mode camera (postCamera, every frame while you fly it). */
  update(realDt: number): void {
    const ctx = this.ctx;
    const S = this.sys.player;
    const on = !!S && ctx.game.mode === 'halcyon' && !S.split;
    const rig = String(ctx.cameraRig.mode);
    this.onT = on ? this.onT + realDt : 0;
    if (on && this.onT > 0.6 && rig !== this.lastRig && this.lastRig) {
      this.view = (this.view + 1) % VIEWS.length;
      this.lookYaw = 0;
      this.lookPitch = 0;
      this.chase.snap();
      ctx.events.emit('toast', { text: `🎥 ${['Chase', 'Bridge', 'Deck (from the stern)', 'Belly'][this.view]}`, ms: 900 });
    }
    this.lastRig = rig;
    this.autoStep(realDt);
    if (!on || !S) return;
    const dt = Math.min(0.1, Math.max(0, realDt));
    const v = VIEWS[this.view];
    if (v === 'chase') {
      this.chase.update(realDt, S.root, 560, 170, 20, 55, Math.max(0, S.agl));
      return;
    }
    const st = ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      this.lookYaw -= lx * 0.004;
      this.lookPitch = THREE.MathUtils.clamp(this.lookPitch + ly * 0.003, -1.3, 0.8);
      this.idle = 0;
    } else if ((this.idle += dt) > 4) {
      const k = 1 - Math.exp(-dt * 0.8);
      this.lookYaw -= Math.atan2(Math.sin(this.lookYaw), Math.cos(this.lookYaw)) * k;
      this.lookPitch -= this.lookPitch * k;
    }
    const cam = ctx.engine.camera;
    S.root.updateMatrixWorld();
    let basePitch = 0;
    if (v === 'bridge') _p.set((ISLAND.x0 + ISLAND.x1) / 2, 44.5, ISLAND.z1 - 4);
    else if (v === 'deck') {
      _p.set(6, DECK_Y + 6, -206);
      basePitch = -0.06;
    } else {
      _p.set(0, -26, 150);
      basePitch = -0.75;
    }
    cam.position.copy(_p).applyMatrix4(S.root.matrixWorld);
    _e.set(basePitch + this.lookPitch, Math.PI + this.lookYaw, 0);
    // three cameras look down −Z: turn round to face the bow (+Z)
    cam.quaternion.copy(S.root.quaternion).multiply(_q.setFromEuler(_e));
    this.chase.lens(cam, v === 'belly' ? 75 : 62, Math.max(0, S.agl), 0);
  }

  // ─────────────────────────────── shots ───────────────────────────────

  /** Take the camera for a shot of S (seconds). */
  take(kind: ShotKind, S: Halcyon, seconds = 12): void {
    this.shot = kind;
    this.subject = S;
    this.shotT = 0;
    this.shotLen = seconds;
    this.blendIn = kind === 'shadow' ? 0 : 0.6;
    this.subjectPos(this.look);
    if (kind === 'shadow') {
      // an eye on the ground ahead of its path, off to the side
      const v = S.vel;
      const h = Math.max(1, len2(v.x, v.z));
      const tf = Math.min(10, Math.max(3, S.agl / Math.max(10, -v.y)));
      _p.set(this.look.x + v.x * tf * 0.8 + (-v.z / h) * 140, 0, this.look.z + v.z * tf * 0.8 + (v.x / h) * 140);
      _p.y = skyGround(this.ctx, _p.x, _p.z) + 1.8;
      this.eye.copy(_p);
    } else if (kind === 'wide') {
      const v = S.vel;
      const h = Math.max(1, len2(v.x, v.z));
      _p.set(this.look.x + (-v.z / h) * 1500 - (v.x / h) * 400, 0, this.look.z + (v.x / h) * 1500 - (v.z / h) * 400);
      _p.y = Math.max(this.look.y - 200, skyGround(this.ctx, _p.x, _p.z) + 250);
      this.eye.copy(_p);
    }
    this.retaking = true;
    this.ctx.cameraRig.setOverride?.(this);
    this.retaking = false;
  }

  private retaking = false;

  end(): void {
    if (this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null);
    this.shot = null;
    this.subject = null;
  }

  /** Where to look: the live ship, or (after the split) the middle of its sections. */
  private subjectPos(out: THREE.Vector3): THREE.Vector3 {
    const S = this.subject;
    if (!S) return out;
    if (!S.split) return out.copy(S.root.position);
    const c = this.sys.pieces.centroid(S, out);
    return c ?? out.copy(S.root.position);
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    const S = this.subject;
    if (!S || !this.shot) return false;
    this.shotT += dt;
    if (this.shotT > this.shotLen) {
      this.shot = null;
      return false;
    }
    const target = this.subjectPos(_l);
    this.look.lerp(target, 1 - Math.exp(-dt * 4));
    if (this.shot === 'shadow' || this.shot === 'wide') {
      out.pos.copy(this.eye);
      out.fov = this.shot === 'shadow' ? 72 : 42;
    } else if (this.shot === 'deck') {
      if (S.split) out.pos.copy(this.eye);
      else {
        S.root.updateMatrixWorld();
        out.pos.set(-20, DECK_Y + 4, -150).applyMatrix4(S.root.matrixWorld);
        this.eye.copy(out.pos);
        this.look.set(0, DECK_Y + 2, 150).applyMatrix4(S.root.matrixWorld);
      }
      out.fov = 64;
    } else {
      const v = S.vel;
      const h = Math.max(1, len2(v.x, v.z));
      _p.set(this.look.x - (v.x / h) * 620, this.look.y + 190, this.look.z - (v.z / h) * 620);
      if (this.shotT < 0.05) this.eye.copy(_p);
      else this.eye.lerp(_p, 1 - Math.exp(-dt * 2));
      out.pos.copy(this.eye);
      out.fov = 52;
    }
    _m.lookAt(out.pos, this.look, THREE.Object3D.DEFAULT_UP);
    out.quat.setFromRotationMatrix(_m);
    return true;
  }

  pivot(): THREE.Vector3 | null {
    return this.pivotV.copy(this.look);
  }

  onEnd(reason: 'done' | 'cancel' | 'replaced'): void {
    if (this.retaking) return;
    this.shot = null;
    if (reason !== 'done') this.auto = null;
  }

  shift(): void {
    /* originShift listener above */
  }

  // ─────────────────────────────── the fall, auto ───────────────────────────────

  /** A fall you should see (you fly it, you doomed it, or it is near): chase → shadow → wide. */
  startAuto(S: Halcyon): void {
    this.auto = S;
    this.autoStage = 0;
    this.autoT = 0;
    this.take('chase', S, 60);
  }

  /** Impact: cut to the wide 1.5 s after (the shadow shot sees the hit). */
  onImpact(S: Halcyon): void {
    if (this.auto !== S) return;
    this.autoStage = 2;
    this.autoT = 0;
  }

  private autoStep(realDt: number): void {
    const S = this.auto;
    if (!S) return;
    this.autoT += realDt;
    if (S.dead) {
      this.auto = null;
      return;
    }
    if (this.autoStage === 0 && !S.split && S.agl < 380 && S.vel.y < -4) {
      this.autoStage = 1;
      this.take('shadow', S, 20);
    } else if (this.autoStage === 2 && this.autoT > 2.2) {
      this.autoStage = 3;
      this.take('wide', S, 10);
    } else if (this.autoStage === 3 && this.autoT > 12) this.auto = null;
  }
}
