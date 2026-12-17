import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { ST_UP } from './Balloons';
import type { Balloons } from './Balloons';
import type { Raid } from './Raid';
import { PLAYER_KEY, type RaidTarget } from './targets';

/**
 * T7-N09 · director views of a raid (F03 camera override, `raid view roof|cone|curtain|street`, chip menu "Watch the
 * stream"): roof = from the tallest searchlight roof, looking up across the sweeping beams, slowly panning; cone =
 * from the ground under the coned plane (or the nearest bomber), a long lens tracking it; curtain = 500 m up outside
 * the balloon curtain, looking across it; street = 1.7 m on the street: a falling cable if there is one, else up at
 * the nearest balloon. Every point is recomputed per frame from the raid's LOCAL data (origin-shift safe). C ends it.
 */
export type RaidView = 'roof' | 'cone' | 'curtain' | 'street';
const DEG = Math.PI / 180;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _t = new THREE.Vector3();
const _e = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

export class RaidCams implements CameraOverride {
  readonly owner = 'searchlight';
  blendIn = 1.2;
  blendOut = 1;
  shake = true;
  cancellable = true;
  view: RaidView = 'roof';
  private t = 0;
  private on = false;
  private fov = 60;
  private eye = new THREE.Vector3();
  private look = new THREE.Vector3();
  private key = 0;

  constructor(private ctx: GameContext, private raid: Raid, private B: () => Balloons | null) {}

  get active(): boolean {
    return this.on;
  }

  start(v: RaidView): string {
    const rig = this.ctx.cameraRig;
    if (!rig.setOverride) return 'error: no director camera in this build';
    if (!this.raid.active) return 'error: no raid running (raid here)';
    this.view = v;
    this.t = 0;
    this.key = 0;
    this.eye.set(0, -1e9, 0);
    this.on = true;
    rig.setOverride(this);
    return `🎥 raid view ${v} (C ends it)`;
  }

  stop(): void {
    if (this.on) this.ctx.cameraRig.setOverride?.(null);
    this.on = false;
  }

  onEnd(): void {
    this.on = false;
  }

  shift(dx: number, dz: number): void {
    this.eye.x -= dx;
    this.eye.z -= dz;
    this.look.x -= dx;
    this.look.z -= dz;
  }

  pivot(): THREE.Vector3 | null {
    return this.look;
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    const R = this.raid;
    if (!R.active) return false;
    this.t += dt;
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const cx = R.ax - off.x, cz = R.az - off.z;
    const k = Math.min(1, dt * 2.5);
    const first = this.eye.y < -1e8;
    let fovT = 60;
    if (this.view === 'roof') {
      let best = -1, by = -Infinity;
      const L = R.lights.list;
      for (let i = 0; i < L.length; i++) if (L[i].y > by) (by = L[i].y), (best = i);
      if (best >= 0) _e.set(L[best].x + 4, L[best].y + 4, L[best].z + 4);
      else _e.set(cx, R.gy + 30, cz);
      const a = this.t * 0.05 + Math.atan2(cx - _e.x, cz - _e.z);
      _t.set(_e.x + Math.sin(a) * 1000, _e.y + 1300, _e.z + Math.cos(a) * 1000);
      fovT = 64;
    } else if (this.view === 'cone') {
      const tg = this.pick();
      if (tg) {
        // under it, a little behind
        _e.set(tg.pos.x - tg.vel.x * 6, R.gy + 3, tg.pos.z - tg.vel.z * 6);
        let gy = R.gy;
        try {
          gy = ctx.world.groundHeightAt(_e.x, _e.z);
        } catch {
          /* keep */
        }
        _e.y = (Number.isFinite(gy) ? gy : R.gy) + 4;
        if (!first) _e.lerp(this.eye, 0.9);
        _t.copy(tg.pos);
        const d = _e.distanceTo(_t);
        fovT = THREE.MathUtils.clamp((2 * Math.atan(85 / Math.max(1, d))) / DEG, 3, 45);
      } else {
        _e.set(cx, R.gy + 4, cz);
        _t.set(cx + 200, R.gy + 2500, cz);
        fovT = 60;
      }
    } else if (this.view === 'curtain') {
      const a = 0.8 + this.t * 0.012;
      _e.set(cx + Math.cos(a) * (R.R + 500), R.gy + 520, cz + Math.sin(a) * (R.R + 500));
      _t.set(cx, R.gy + 900, cz);
      fovT = 52;
    } else {
      const B = this.B();
      let rope: { P: Float32Array } | null = null;
      if (B) {
        for (const r of B.ropes.ropes) if (r.on && (!rope || !r.rest)) rope = r;
      }
      if (rope) {
        const P = rope.P;
        const j = 30 * 3;
        _t.set(P[j], P[j + 1], P[j + 2]);
        if (first || this.key !== 1) {
          this.key = 1;
          _e.set(P[0] + 70, P[1] + 1.7, P[2] + 40);
        } else _e.copy(this.eye);
      } else {
        let best = -1, bd = Infinity;
        if (B) for (let i = 0; i < B.n; i++) {
          if (B.st[i] !== ST_UP) continue;
          const d = (B.wx[i] - cx) ** 2 + (B.wz[i] - cz) ** 2;
          if (d < bd) (bd = d), (best = i);
        }
        if (B && best >= 0) {
          _e.set(B.wx[best] + 60, B.wy[best] + 1.7, B.wz[best] + 30);
          _t.set(B.bx[best], B.by[best], B.bz[best]);
        } else {
          _e.set(cx + 40, R.gy + 1.7, cz);
          _t.set(cx, R.gy + 1500, cz + 600);
        }
      }
      fovT = 72;
    }
    if (first) {
      this.eye.copy(_e);
      this.look.copy(_t);
      this.fov = fovT;
    } else {
      this.eye.lerp(_e, k);
      this.look.lerp(_t, Math.min(1, dt * 4));
      this.fov += (fovT - this.fov) * k;
    }
    out.pos.copy(this.eye);
    _m.lookAt(this.eye, this.look, _up);
    _q.setFromRotationMatrix(_m);
    out.quat.copy(_q);
    out.fov = this.fov;
    return true;
  }

  private pick(): RaidTarget | null {
    const T = this.raid.T;
    let best: RaidTarget | null = this.key ? T.byKey(this.key) : null;
    if (best && best.lit) return best;
    let bs = Infinity;
    const c = this.ctx.engine.camera.position;
    for (let i = 0; i < T.n; i++) {
      const t = T.list[i];
      if (t.key === PLAYER_KEY) continue;
      const s = t.pos.distanceToSquared(c) * (t.lit ? 0.05 : 1);
      if (s < bs) (bs = s), (best = t);
    }
    this.key = best?.key ?? 0;
    return best;
  }
}
