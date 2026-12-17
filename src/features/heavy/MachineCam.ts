import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { HEAVY } from './config';
import { VOID_HOOK, voidKeep } from '../god-void/hook'; // T2 hook (T2-N16-b)

const DEG = Math.PI / 180;
const _dir = new THREE.Vector3();
const _want = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _q = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);
const AIM_GROUPS = groups(G.ALL, G.WORLD | G.PARKED | G.PROP | G.PLANE);
const CAM_GROUPS = groups(G.ALL, G.WORLD);

const wrap = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

export interface CamTarget {
  /** Machine root (interpolated, LOCAL) and its heading (rad, 0 = +Z). */
  pos: THREE.Vector3;
  heading: number;
  /** Machine length / height (m) for the framing, forward speed (m/s). */
  length: number;
  height: number;
  speed: number;
  /** ALT held: the gunner sight (eye position, LOCAL). */
  sight: THREE.Vector3 | null;
  exclude: RAPIER.RigidBody | null;
}

/**
 * V04 · Machine camera (mode 'machine'): a free third-person orbit around the machine driven by the generic look input
 * (mouse with pointer lock, right stick, touch drag on the look surface), easing back behind the hull while you drive
 * without looking; ALT on the tank = the gunner's sight (20° lens on the turret roof). It overwrites the rig's pose
 * after the rig ran (feature slot postCamera, order −1, like the hero / ship cameras), so F03 overrides still compose
 * on top in lateUpdate. Every frame it also casts the aim ray: `aim` = what the crosshair is on (turret / arm target).
 */
export class MachineCam {
  yaw = 0;
  pitch = 0.16;
  private dist = 14;
  private fov = 60;
  private idle = 0;
  private trauma = 0;
  private kickDeg = 0;
  private t = 0;
  private snapNext = true;
  private pivot = new THREE.Vector3();
  private ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
  /** What the crosshair is on (LOCAL), and the view direction (unit). */
  readonly aim = new THREE.Vector3();
  readonly dir = new THREE.Vector3(0, 0, 1);
  aimDist = 1500;
  sighting = false;

  constructor(private ctx: GameContext) {}

  snap(heading: number): void {
    this.yaw = heading;
    this.pitch = 0.16;
    this.snapNext = true;
  }

  shift(dx: number, dz: number): void {
    this.pivot.x -= dx;
    this.pivot.z -= dz;
    this.aim.x -= dx;
    this.aim.z -= dz;
  }

  shake(k: number): void {
    this.trauma = Math.min(1, this.trauma + k);
  }

  kick(deg: number): void {
    this.kickDeg = Math.max(this.kickDeg, deg);
  }

  update(realDt: number, T: CamTarget): void {
    const ctx = this.ctx;
    const C = HEAVY.cam;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.t += dt;
    const st = ctx.input.state;
    const sight = !!T.sight;
    this.sighting = sight;
    // look: orbit / aim (the sight turns slower: its lens is 3× tighter)
    const lx = st.lookX || 0, ly = st.lookY || 0;
    const sens = C.sens * (sight ? C.sightFov / C.fov : 1);
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      this.yaw -= lx * sens;
      this.pitch = THREE.MathUtils.clamp(this.pitch + ly * sens, -0.45, 1.25);
      this.idle = 0;
    } else {
      this.idle += dt;
      // driving without looking: ease back behind the hull
      if (!sight && this.idle > C.recentre && Math.abs(T.speed) > 1.5) {
        const k = 1 - Math.exp(-dt * 1.1);
        this.yaw += wrap(T.heading - this.yaw) * k;
        this.pitch += (0.16 - this.pitch) * k;
      }
    }
    if (this.snapNext) this.yaw = T.heading;
    this.yaw = wrap(this.yaw);
    // view direction (+ pitch looks down)
    const cp = Math.cos(this.pitch);
    _dir.set(Math.sin(this.yaw) * cp, -Math.sin(this.pitch), Math.cos(this.yaw) * cp);
    this.dir.copy(_dir);
    const g = this.groundAt(T.pos.x, T.pos.z);
    if (sight) {
      cam.position.copy(T.sight!);
    } else {
      // pivot: above the machine, smoothed a little (the hull bobs on its suspension)
      _want.copy(T.pos).addScaledVector(UP, T.height * 0.9 + 1.2);
      if (this.snapNext) this.pivot.copy(_want);
      else this.pivot.lerp(_want, 1 - Math.exp(-dt * 14));
      const dist = Math.max(C.distMin, T.length * C.distK) * (1 + Math.min(0.35, Math.abs(T.speed) / 60));
      this.dist = this.snapNext ? dist : this.dist + (dist - this.dist) * (1 - Math.exp(-dt * 2));
      // camera behind the pivot; pulled in where the world is in the way
      let d = this.dist;
      const hit = this.cast(this.pivot, _want.copy(_dir).negate(), d, T.exclude, CAM_GROUPS);
      if (hit >= 0) d = Math.max(2.5, hit - 0.6);
      cam.position.copy(this.pivot).addScaledVector(_dir, -d);
      cam.position.y += C.height * Math.max(0, 1 - this.pitch * 2);
      const floor = this.groundAt(cam.position.x, cam.position.z) + 1.1;
      if (cam.position.y < floor) cam.position.y = floor;
      if (cam.position.y < g + 1) cam.position.y = g + 1;
    }
    _e.set(-this.pitch, this.yaw + Math.PI, 0, 'YXZ');
    cam.quaternion.setFromEuler(_e);
    // aim ray from the lens (past the machine itself)
    const aimHit = this.cast(cam.position, _dir, 2000, T.exclude, AIM_GROUPS);
    this.aimDist = aimHit >= 0 ? aimHit : 1500;
    this.aim.copy(cam.position).addScaledVector(_dir, this.aimDist);
    // trauma shake (squared) + the shot's kick (camera pitches up a touch)
    this.trauma = Math.max(0, this.trauma - dt * 1.1);
    this.kickDeg = Math.max(0, this.kickDeg - dt * 14);
    const tr = this.trauma * this.trauma;
    if (tr > 1e-4 || this.kickDeg > 0.01) {
      const t = this.t;
      const a = tr * (sight ? 0.012 : 0.03);
      _e.set(a * Math.sin(t * 37.1) + this.kickDeg * DEG * 0.6, a * Math.sin(t * 29.3 + 1.7), a * 0.6 * Math.sin(t * 23.9 + 3.1), 'YXZ');
      cam.quaternion.multiply(_q.setFromEuler(_e));
    }
    const fovWant = sight ? C.sightFov : C.fov + Math.min(10, Math.abs(T.speed) * 0.35);
    this.fov = this.snapNext ? fovWant : this.fov + (fovWant - this.fov) * (1 - Math.exp(-dt * (sight ? 10 : 3)));
    this.snapNext = false;
    this.writeLens(cam, this.fov + this.kickDeg * 0.5, cam.position.y - g);
  }

  /** Ray hit distance or -1. */
  private cast(o: THREE.Vector3, d: THREE.Vector3, max: number, exclude: RAPIER.RigidBody | null, grp: number): number {
    const r = this.ray;
    r.origin.x = o.x;
    r.origin.y = o.y;
    r.origin.z = o.z;
    r.dir.x = d.x;
    r.dir.y = d.y;
    r.dir.z = d.z;
    try {
      const h = this.ctx.physics.world.castRay(r, max, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, grp, undefined, exclude ?? undefined, VOID_HOOK.n > 0 ? voidKeep(o.x, o.z) : undefined);
      return h ? h.timeOfImpact : -1;
    } catch {
      return -1;
    }
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = VOID_HOOK.ground(this.ctx.world.groundHeightAt(x, z), x, z); // T2 hook (T2-N16-b): follow the fall
      return Number.isFinite(g) ? g : -1e9;
    } catch {
      return -1e9;
    }
  }

  /** FOV (aspect corrected like the rig) + far plane for height. */
  private writeLens(cam: THREE.PerspectiveCamera, vfov: number, height: number): void {
    const c = CONFIG.camera;
    const ref = c.aspectRef > 0 ? c.aspectRef : 16 / 9;
    const aspect = cam.aspect > 0 ? cam.aspect : ref;
    const k = aspect > ref ? c.aspectWideK : c.aspectNarrowK;
    const t = Math.tan((vfov * DEG) / 2) * Math.pow(ref / aspect, k);
    const fov = THREE.MathUtils.clamp((2 * Math.atan(t)) / DEG, 8, 110);
    const q = (this.ctx.quality?.current ?? {}) as { terrainViewDistance?: number; viewDistance?: number };
    const view = Math.max(q.terrainViewDistance ?? 0, q.viewDistance ?? 0);
    const far = THREE.MathUtils.clamp(Math.max(c.far, view * 1.2 + Math.max(0, height) * 3.5 + 150), c.far, c.planeFar);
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
  }
}
