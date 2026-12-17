import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { BIKES } from './config';
import { VOID_HOOK, voidKeep } from '../god-void/hook'; // T2 hook (T2-N16-b)

const DEG = Math.PI / 180;
const _dir = new THREE.Vector3();
const _want = new THREE.Vector3();
const _look = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _z = new THREE.Vector3(0, 0, 1);
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const UP = new THREE.Vector3(0, 1, 0);
const CAM_GROUPS = groups(G.ALL, G.WORLD);

const wrap = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

export interface BikeCamTarget {
  pos: THREE.Vector3;
  /** Bike heading (rad, 0 = +Z), forward speed (m/s), drawn lean (rad, + right). */
  heading: number;
  speed: number;
  lean: number;
  boost: boolean;
  airborne: boolean;
  /** The rider's pelvis while he flies (the camera follows him), else null. */
  ragdoll: THREE.Vector3 | null;
  exclude: RAPIER.RigidBody | null;
}

/**
 * V06 · Bike camera (mode 'bike'): a low chase behind the rider that rolls with 30 % of the bike's lean, widens with
 * speed (+ a nitro punch), lets the look input orbit it (eases back behind while you ride), pulls in where the world is
 * in the way. When the rider is thrown it follows his pelvis in a slow cinematic orbit. Writes the camera after the rig
 * (feature slot postCamera, like the machine / hero cameras); F03 overrides still compose on top.
 */
export class BikeCam {
  private yaw = 0;
  private pitch = 0.14;
  private lookYaw = 0;
  private lookPitch = 0;
  private idle = 0;
  private dist = 4.6;
  private fov = 62;
  private roll = 0;
  private trauma = 0;
  private t = 0;
  private snapNext = true;
  private pivot = new THREE.Vector3();
  private ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });

  constructor(private ctx: GameContext) {}

  snap(heading: number): void {
    this.yaw = heading;
    this.lookYaw = this.lookPitch = 0;
    this.snapNext = true;
  }

  shift(dx: number, dz: number): void {
    this.pivot.x -= dx;
    this.pivot.z -= dz;
  }

  shake(k: number): void {
    this.trauma = Math.min(1, this.trauma + k);
  }

  update(realDt: number, T: BikeCamTarget): void {
    const ctx = this.ctx;
    const C = BIKES.cam;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.t += dt;
    const st = ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      this.lookYaw = wrap(this.lookYaw - lx * C.sens);
      this.lookPitch = THREE.MathUtils.clamp(this.lookPitch + ly * C.sens, -0.25, 1.1);
      this.idle = 0;
    } else {
      this.idle += dt;
      if (this.idle > 1.6) {
        const k = 1 - Math.exp(-dt * 1.6);
        this.lookYaw += -this.lookYaw * k;
        this.lookPitch += -this.lookPitch * k;
      }
    }
    const flying = !!T.ragdoll;
    const target = flying ? T.ragdoll! : T.pos;
    // heading: behind the bike (a slow orbit while the rider flies)
    if (flying) this.yaw = wrap(this.yaw + dt * 0.35);
    else if (this.snapNext) this.yaw = T.heading;
    else this.yaw += wrap(T.heading - this.yaw) * (1 - Math.exp(-dt * (T.airborne ? 2 : 5)));
    this.yaw = wrap(this.yaw);
    const yaw = this.yaw + this.lookYaw;
    const pitch = (flying ? 0.28 : this.pitch + Math.min(0.08, Math.abs(T.speed) * 0.001)) + this.lookPitch;
    const cp = Math.cos(pitch);
    _dir.set(Math.sin(yaw) * cp, -Math.sin(pitch), Math.cos(yaw) * cp);
    _want.copy(target).addScaledVector(UP, flying ? 0.6 : C.height * 0.75);
    if (this.snapNext) this.pivot.copy(_want);
    else this.pivot.lerp(_want, 1 - Math.exp(-dt * (flying ? 6 : 16)));
    const distWant = flying ? C.ragdollDist : C.dist * (1 + Math.min(0.45, Math.abs(T.speed) / 90));
    this.dist = this.snapNext ? distWant : this.dist + (distWant - this.dist) * (1 - Math.exp(-dt * 2.5));
    let d = this.dist;
    _look.copy(_dir).negate();
    const hit = this.cast(this.pivot, _look, d, T.exclude);
    if (hit >= 0) d = Math.max(1.2, hit - 0.3);
    cam.position.copy(this.pivot).addScaledVector(_dir, -d);
    cam.position.y += C.height * 0.35;
    const g = this.groundAt(cam.position.x, cam.position.z);
    if (cam.position.y < g + 0.6) cam.position.y = g + 0.6;
    // look a little ahead of the bike (along the view direction) so the road shows
    _look.copy(this.pivot).addScaledVector(_dir, flying ? 0 : 3);
    _m.lookAt(cam.position, _look, UP);
    cam.quaternion.setFromRotationMatrix(_m);
    // roll with the lean (none while he flies)
    const rollWant = flying ? 0 : -T.lean * C.roll;
    this.roll = this.snapNext ? rollWant : this.roll + (rollWant - this.roll) * (1 - Math.exp(-dt * 6));
    if (Math.abs(this.roll) > 1e-4) cam.quaternion.multiply(_q.setFromAxisAngle(_z, this.roll));
    // shake (squared trauma)
    this.trauma = Math.max(0, this.trauma - dt * 1.4);
    const tr = this.trauma * this.trauma;
    if (tr > 1e-4) {
      const a = tr * 0.035, t = this.t;
      _q.setFromEuler(_e.set(a * Math.sin(t * 37.1), a * Math.sin(t * 29.3 + 1.7), a * 0.6 * Math.sin(t * 23.9 + 3.1), 'YXZ'));
      cam.quaternion.multiply(_q);
    }
    const fovWant = C.fov + (flying ? 4 : Math.min(18, Math.abs(T.speed) * C.fovPerMs) + (T.boost ? 7 : 0));
    this.fov = this.snapNext ? fovWant : this.fov + (fovWant - this.fov) * (1 - Math.exp(-dt * 3));
    this.snapNext = false;
    this.writeLens(cam, this.fov, cam.position.y - g);
  }

  private cast(o: THREE.Vector3, d: THREE.Vector3, max: number, exclude: RAPIER.RigidBody | null): number {
    const r = this.ray;
    r.origin.x = o.x;
    r.origin.y = o.y;
    r.origin.z = o.z;
    r.dir.x = d.x;
    r.dir.y = d.y;
    r.dir.z = d.z;
    try {
      const h = this.ctx.physics.world.castRay(r, max, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, CAM_GROUPS, undefined, exclude ?? undefined, VOID_HOOK.n > 0 ? voidKeep(o.x, o.z) : undefined);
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
