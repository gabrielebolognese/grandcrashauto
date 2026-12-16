import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../../game/contracts';
import { SHIP_SPECS, SHIPS_CFG } from '../config';
import type { ShipRec } from '../Ships';
import type { SinkSound } from './sound';
import './events';

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const UP = new THREE.Vector3(0, 1, 0);

/**
 * SH03 · the break camera (F03 override): side-on to the snapping hull, low over the water, a slow push-in while
 * the halves part (6 s real time, C / a drag cancels it). It frames the gap between the two torn ends (both followed
 * live). Ends early when a piece is gone.
 */
export class BreakCam implements CameraOverride {
  readonly owner = 'ships.break';
  blendIn = 0.5;
  blendOut = 1.4;
  cancellable = true;
  shake = true;
  private t = 0;
  private side: number;
  private ang = 0;
  private readonly piv = new THREE.Vector3();

  constructor(private ctx: GameContext, readonly a: ShipRec, readonly b: ShipRec, readonly zA: number, readonly zB: number, readonly secY: number, private dur: number) {
    // the side the camera is on now (keep the viewer's side of the ship)
    const cam = ctx.engine.camera.position;
    const rail = a.rail;
    let s = 1;
    if (rail) {
      rail.frame(cam, _a);
      s = _a.x >= 0 ? 1 : -1;
    }
    this.side = s;
    this.ang = 0;
  }

  /** midpoint of the two torn ends (LOCAL), false = a piece is gone */
  private focus(out: THREE.Vector3): boolean {
    const ra = this.a.rail;
    const rb = this.b.rail;
    if (!ra || !rb || this.a.dead || this.b.dead) return false;
    ra.toWorld(_b.set(0, this.secY, this.zA), out);
    rb.toWorld(_b.set(0, this.secY, this.zB), _c);
    out.add(_c).multiplyScalar(0.5);
    return true;
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    this.t += dt;
    if (this.t > this.dur || !this.focus(this.piv)) return false;
    const r = this.a.rail!;
    const spec = SHIP_SPECS[this.a.type];
    // the hull's beam axis (horizontal) at the break, the viewer's side
    _a.set(this.side, 0, 0).applyQuaternion(r.curQ);
    _a.y = 0;
    if (_a.lengthSq() < 1e-4) _a.set(1, 0, 0);
    _a.normalize();
    this.ang += dt * 0.06;
    const ca = Math.cos(this.ang);
    const sa = Math.sin(this.ang);
    // rotate the side axis slowly around the vertical (a drifting orbit)
    const sx = _a.x * ca - _a.z * sa;
    const sz = _a.x * sa + _a.z * ca;
    const k = Math.min(1, this.t / this.dur);
    const d = (spec.L * 0.62 + 70) * (1 - 0.22 * k);
    const lvl = this.a.level;
    const h = Math.max(lvl + 6, this.piv.y * 0.35 + lvl * 0.65 + spec.L * 0.05 + 8);
    out.pos.set(this.piv.x + sx * d, h, this.piv.z + sz * d);
    _c.copy(this.piv);
    _c.y = Math.max(lvl + 2, this.piv.y);
    _m.lookAt(out.pos, _c, _up);
    out.quat.setFromRotationMatrix(_m);
    out.fov = 46 + 6 * (1 - k);
    return true;
  }

  pivot(): THREE.Vector3 | null {
    return this.piv;
  }
}

/** What the split set piece needs from the split (all LOCAL / root space). */
export interface SplitInfo {
  /** the stern piece (keeps the id) and the bow piece */
  a: ShipRec;
  b: ShipRec;
  /** root z of the cut and the mid-height of the section there */
  zCut: number;
  secY: number;
  /** LOCAL break point, the hull's velocity before */
  at: THREE.Vector3;
  vel: THREE.Vector3;
  /** trim (deg) at the break */
  trim: number;
  /** the player's ship or near the camera: slow-mo + the break camera */
  cinematic: boolean;
  /** 1 = the hull's first break, 2 = a broken half snapping again (SH03-b) */
  nth: number;
}

/**
 * The split's set piece on top of Ships.split (which already does the momentum-conserving pieces, caps, debris,
 * sparks, a fuel flash, steam and fires): a spray wall across the break at the waterline, steam out of the engine
 * room, the tearing roar + a last groan, `shipBreak`, slow-mo 0.25 for 2.5 s and the break camera when it's yours or
 * near the camera. SH03-b: with the F03 director on, the director films it (a side-on take, its own slow-mo); the
 * break camera is the fallback when it is off or declines.
 */
export function splitSetPiece(ctx: GameContext, s: SplitInfo, sound: SinkSound): void {
  const C = SHIPS_CFG;
  const spec = SHIP_SPECS[s.a.type];
  const fx = ctx.fx;
  const ra = s.a.rail;
  try {
    // spray wall: plumes across the beam where the halves part (only where it's at the water)
    const lvl = s.a.level;
    if (ra && Math.abs(s.at.y - lvl) < spec.T + 12) {
      const n = Math.max(3, Math.min(7, Math.round(spec.B / 7)));
      for (let i = 0; i < n; i++) {
        const u = n > 1 ? i / (n - 1) - 0.5 : 0;
        ra.toWorld(_a.set(u * spec.B * 0.9, 0, s.zCut), _b);
        _b.y = lvl;
        _c.set(s.vel.x, 6 + Math.random() * 8, s.vel.z);
        fx.splash?.({ position: _b, velocity: _c, size: Math.max(3, spec.B * 0.28) });
      }
    }
    // steam out of the engine room (aft of the break)
    if (ra) {
      ra.toWorld(_a.set(0, s.secY, s.zCut - Math.min(30, spec.L * 0.08)), _b);
      fx.steam?.(_b, Math.max(4, spec.B * 0.45));
      fx.smoke(_b, Math.min(2, 0.8 + spec.B * 0.03));
    }
    fx.sparks(s.at, UP, 2);
    fx.dust?.(s.at, 1.2, 0x2a2622);
  } catch {
    /* fx gone */
  }
  sound.tear(s.at, Math.min(1, spec.L / 300));
  sound.groan(s.at, 1);
  ctx.events.emit('shipBreak', { shipId: s.a.id, position: s.at, pieces: [s.a.id, s.b.id], trim: s.trim, length: spec.L, nth: s.nth });
  // F03: the director films the break when it is on (it scores proximity itself: far breaks only when big enough)
  const dir = ctx.director;
  let took = false;
  if (dir?.on) {
    try {
      took = dir.request({
        position: s.at, kind: 'shipBreak', prefer: 'side', subject: ra?.visual.root ?? null, duration: C.splitCamS,
        radius: Math.max(25, spec.L * 0.22), score: C.dirBreakScore * (s.nth > 1 ? 0.85 : 1),
      });
    } catch {
      took = false;
    }
  }
  if (s.cinematic) {
    ctx.cameraRig.shake(0.8, 2.2);
    if (took) return;
    ctx.game.slowMo(C.splitSlow, C.splitSlowS);
    if (ctx.cameraRig.setOverride && !(ctx.cameraRig.override && ctx.cameraRig.override.owner !== 'ships.break' && ctx.cameraRig.override.owner !== 'ships.look')) {
      ctx.cameraRig.setOverride(new BreakCam(ctx, s.a, s.b, s.zCut - 0.5, s.zCut + 0.5, s.secY, C.splitCamS));
    }
  }
}

/**
 * SH03-b · F03 director takes for the other big beats (only while the director is on: it scores proximity and novelty,
 * so a far one may be declined). kind 'shipStern' = a stern piece standing up (wide, side-on), 'shipSink' = a hull
 * going under (an orbit round the whirlpool). True = the director took it.
 */
export function directorTake(ctx: GameContext, kind: 'shipStern' | 'shipSink', at: THREE.Vector3, length: number, subject: THREE.Object3D | null): boolean {
  const dir = ctx.director;
  if (!dir?.on) return false;
  const C = SHIPS_CFG;
  const size = Math.max(0.35, Math.min(1.3, length / 300));
  try {
    return dir.request(
      kind === 'shipStern'
        ? { position: at, kind, prefer: 'side', subject, duration: 6, radius: Math.max(20, length * 0.3), score: C.dirSternScore * size }
        : { position: at, kind, prefer: 'orbit', subject: null, duration: 6, radius: Math.max(15, length * 0.3), score: C.dirSinkScore * size },
    );
  } catch {
    return false;
  }
}
