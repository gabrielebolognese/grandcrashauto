import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { HERO } from './config';
import { HIP, smooth01 } from './Controller';
import type { HeroCamMode, HeroCameraFn, HeroState } from './types';
import { VOID_HOOK, voidKeep } from '../god-void/hook'; // T2 hook (T2-N16-b)

const DEG = Math.PI / 180;
const _e = new THREE.Euler();
const _q = new THREE.Quaternion();
const _f = new THREE.Vector3();
const _r = new THREE.Vector3();
const _want = new THREE.Vector3();
const _rel = new THREE.Vector3();
const _pv = new THREE.Vector3();
const _d = new THREE.Vector3();
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
const OVR = { position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), fov: 62 };

/**
 * H01 · the hero camera (hero-owned, like the walker's): it overwrites the rig's pose after the rig ran (feature slot
 * postCamera, order −2), so F03 overrides (director, puppet cam) still compose on top in lateUpdate. Chase 5 m on
 * foot, 8 m flying, 14 m at boost (FOV 62 → 84), a speed lag (the hero leads at Mach 1), push-in against walls and
 * the ground, trauma shake. C cycles chase / far (40 m) / shoulder; the agent adds front / orbit.
 */
export class HeroCamera {
  mode: HeroCamMode = 'chase';
  /** Camera offset from the pivot (smoothed, relative: fast flight never drags it kilometres behind). */
  private rel = new THREE.Vector3(0, 2, -6);
  private pivot = new THREE.Vector3();
  private fov = 62;
  private dist = 5;
  private trauma = 0;
  private t = 0;
  private snapNext = true;
  private orbitA = 0;
  private kick = 0;
  private roll = 0;
  private lastYaw = 0;
  override: HeroCameraFn | null = null;
  private readonly rayGroups = groups(G.PLAYER, G.WORLD);

  constructor(private ctx: GameContext) {}

  snap(): void {
    this.snapNext = true;
  }

  /** Add shake (0..1, decays ~1.2/s). */
  shake(k: number): void {
    this.trauma = Math.min(1, this.trauma + k);
  }

  /** A short FOV punch (deg). */
  punch(deg: number): void {
    this.kick = Math.max(this.kick, deg);
  }

  cycle(): HeroCamMode {
    this.mode = this.mode === 'chase' ? 'far' : this.mode === 'far' ? 'shoulder' : 'chase';
    this.snapNext = true;
    return this.mode;
  }

  set(m: HeroCamMode): void {
    this.mode = m;
    this.snapNext = true;
  }

  shift(dx: number, dz: number): void {
    this.pivot.x -= dx;
    this.pivot.z -= dz;
  }

  /** realDt drives the smoothing (slow-mo keeps a live camera). */
  /**
   * `s` is the hero state; on a pocket planet (ASK-T2-mxrcnaro) it is the frame-local view and `frameQ` / `upV` rotate
   * the result onto the sphere (offsets, orientation, the frame's up on screen).
   */
  update(realDt: number, center: THREE.Vector3, s: Readonly<HeroState>, frameQ: THREE.Quaternion | null = null, upV: THREE.Vector3 | null = null): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.t += dt;
    if (this.override) {
      OVR.position.copy(cam.position);
      OVR.quaternion.copy(cam.quaternion);
      OVR.fov = this.fov;
      let keep = false;
      try {
        keep = this.override(dt, OVR) !== false;
      } catch {
        keep = false;
      }
      if (keep) {
        cam.position.copy(OVR.position);
        cam.quaternion.copy(OVR.quaternion);
        this.writeLens(cam, OVR.fov, s);
        return;
      }
      this.override = null;
      this.snapNext = true;
    }
    const speed = s.speed;
    const air = s.mode !== 'ground';
    const boostK = smooth01((speed - HERO.cruise) / Math.max(1, HERO.boost - HERO.cruise));
    const dashK = smooth01((speed - HERO.boost) / Math.max(1, HERO.dash - HERO.boost));
    // pivot: a bit above the pelvis (chest), lower when flying flat
    if (frameQ && upV) this.pivot.copy(center).addScaledVector(upV, air ? 0.35 : 0.62);
    else this.pivot.set(center.x, center.y + (air ? 0.35 : 0.62), center.z);
    // look direction from the hero's aim
    const cp = Math.cos(s.pitch);
    _f.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
    _r.set(-Math.cos(s.yaw), 0, Math.sin(s.yaw));
    let dist: number;
    let up: number;
    let side = 0;
    switch (this.mode) {
      case 'far':
        dist = HERO.camFar;
        up = 9;
        break;
      case 'shoulder':
        dist = HERO.camShoulder + (air ? 1.2 : 0);
        up = 0.25;
        side = 0.75;
        break;
      default:
        dist = air ? HERO.camAir + (HERO.camBoost - HERO.camAir) * boostK + 6 * dashK : HERO.camGround + 2.5 * smooth01((speed - 8) / 8);
        up = air ? 1.2 + 1.6 * boostK : 1.15;
    }
    if (this.mode === 'front') {
      _want.copy(_f).multiplyScalar(7).addScaledVector(_r, -1.2);
      _want.y += 0.9;
    } else if (this.mode === 'orbit') {
      this.orbitA += dt * 0.35;
      _want.set(Math.sin(this.orbitA) * 14, 4, Math.cos(this.orbitA) * 14);
    } else {
      _want.copy(_f).multiplyScalar(-dist).addScaledVector(_r, side);
      _want.y += up;
    }
    // speed lag: the camera falls back along the velocity (the hero leads), capped
    const lag = Math.min(7, speed * 0.012) * (this.mode === 'chase' ? 1 : 0.4);
    if (speed > 1) _want.addScaledVector(_d.copy(s.velocity).multiplyScalar(1 / speed), -lag);
    if (frameQ) _want.applyQuaternion(frameQ);
    // smoothing of the relative offset (snap on mode changes / teleports)
    const k = 1 - Math.exp(-dt * HERO.camLag * (this.mode === 'shoulder' ? 2 : 1));
    if (this.snapNext) {
      this.rel.copy(_want);
      this.snapNext = false;
    } else this.rel.lerp(_want, k);
    this.dist = this.rel.length();
    // push-in against walls / buildings (one ray pivot → camera)
    _rel.copy(this.rel);
    const len = _rel.length();
    const world = ctx.physics.world;
    if (world && len > 0.5) {
      _ray.origin.x = this.pivot.x;
      _ray.origin.y = this.pivot.y;
      _ray.origin.z = this.pivot.z;
      _ray.dir.x = _rel.x / len;
      _ray.dir.y = _rel.y / len;
      _ray.dir.z = _rel.z / len;
      try {
        const hit = world.castRay(_ray, len, true, undefined, this.rayGroups, undefined, undefined, VOID_HOOK.n > 0 ? voidKeep(this.pivot.x, this.pivot.z) : undefined);
        if (hit && hit.timeOfImpact < len) _rel.multiplyScalar(Math.max(0.6, hit.timeOfImpact - 0.35) / len);
      } catch {
        /* world rebuilt */
      }
    }
    _pv.copy(this.pivot).add(_rel);
    // never under the ground / water
    let g = 0;
    try {
      g = VOID_HOOK.ground(ctx.world.groundHeightAt(_pv.x, _pv.z), _pv.x, _pv.z); // T2 hook (T2-N16-b): follow the fall
    } catch {
      g = 0;
    }
    if (!frameQ && Number.isFinite(g) && _pv.y < g + 0.4) _pv.y = g + 0.4;
    cam.position.copy(_pv);
    // orientation: front / orbit look at the hero, the others look along the aim (crosshair = screen centre)
    if (this.mode === 'front' || this.mode === 'orbit') {
      if (frameQ && upV) cam.up.copy(upV);
      else cam.up.set(0, 1, 0);
      cam.lookAt(this.pivot);
      cam.up.set(0, 1, 0);
    } else {
      // a little bank into fast turns
      let dy = s.yaw - this.lastYaw;
      while (dy > Math.PI) dy -= Math.PI * 2;
      while (dy < -Math.PI) dy += Math.PI * 2;
      const want = air ? THREE.MathUtils.clamp((-dy / Math.max(1e-3, dt)) * 0.05 * boostK, -0.18, 0.18) : 0;
      this.roll += (want - this.roll) * (1 - Math.exp(-dt * 4));
      _e.set(s.pitch, s.yaw + Math.PI, this.roll, 'YXZ');
      cam.quaternion.setFromEuler(_e);
      if (frameQ) cam.quaternion.premultiply(frameQ);
    }
    this.lastYaw = s.yaw;
    // trauma shake (squared), decays
    this.trauma = Math.max(0, this.trauma - dt * 1.2);
    let tr = this.trauma * this.trauma;
    if (s.supersonic) tr = Math.max(tr, 0.05);
    if (tr > 1e-4) {
      const t = this.t;
      const a = tr * 0.05;
      _e.set(a * Math.sin(t * 37.1) , a * Math.sin(t * 29.3 + 1.7), a * 0.6 * Math.sin(t * 23.9 + 3.1), 'YXZ');
      cam.quaternion.multiply(_q.setFromEuler(_e));
      cam.position.x += tr * 0.25 * Math.sin(t * 41.7 + 0.3);
      cam.position.y += tr * 0.25 * Math.sin(t * 33.1 + 2.1);
    }
    const fovWant = HERO.fov + (HERO.fovBoost - HERO.fov) * (air ? Math.max(boostK, dashK) : 0) + (this.mode === 'shoulder' ? -6 : 0);
    this.fov += (fovWant - this.fov) * (1 - Math.exp(-dt * 3));
    this.kick = Math.max(0, this.kick - dt * 30);
    this.writeLens(cam, this.fov + this.kick, s);
  }

  /** FOV (aspect corrected like the rig) + far plane for altitude. */
  private writeLens(cam: THREE.PerspectiveCamera, vfov: number, s: Readonly<HeroState>): void {
    const c = CONFIG.camera;
    const ref = c.aspectRef > 0 ? c.aspectRef : 16 / 9;
    const aspect = cam.aspect > 0 ? cam.aspect : ref;
    const k = aspect > ref ? c.aspectWideK : c.aspectNarrowK;
    const t = Math.tan((vfov * DEG) / 2) * Math.pow(ref / aspect, k);
    const fov = THREE.MathUtils.clamp((2 * Math.atan(t)) / DEG, 20, 110);
    const q = (this.ctx.quality?.current ?? {}) as { terrainViewDistance?: number; viewDistance?: number };
    const view = Math.max(q.terrainViewDistance ?? 0, q.viewDistance ?? 0);
    const far = THREE.MathUtils.clamp(Math.max(c.far, view * 1.2 + s.agl * 3.5 + 150), c.far, c.planeFar);
    let dirty = false;
    if (Math.abs(fov - cam.fov) > 1e-3) {
      cam.fov = fov;
      dirty = true;
    }
    if (Math.abs(far - cam.far) > far * 0.02 || Math.abs(cam.near - c.near) > 1e-4) {
      cam.far = far;
      cam.near = c.near;
      dirty = true;
    }
    if (dirty) cam.updateProjectionMatrix();
    void HIP;
  }
}
