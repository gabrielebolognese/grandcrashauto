import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { HeroCameraFn, IHero } from '../hero/types';
import { HF } from './config';

const DEG = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const _c = new THREE.Vector3();
const _look = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _e = new THREE.Euler();
const _q = new THREE.Quaternion();
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
const sstep = (x: number) => {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
};

/**
 * H04 · the transformation shot (a hero camera override, real time): a cut to a LOW front orbit 4 m out, looking up at
 * Kestrel, sweeping 120° around him over the transformation while the FOV opens 50 → 70 and the shake builds; at the
 * burst the lens kicks and pulls back (the ring racing out under him) for `camHold` s unless the player looks around.
 */
export class FormCinematic {
  /** The override is ours and running. */
  active = false;
  private t = 0;
  private dur = 1;
  private yaw0 = 0;
  private side = 1;
  private ground = true;
  private floor = 0;
  private burstT = -1;
  private kick = 0;
  private trauma = 0;
  private last = new THREE.Vector3();
  private readonly center = new THREE.Vector3();
  private readonly rayGroups = groups(G.PLAYER, G.WORLD);
  private readonly fn: HeroCameraFn;

  constructor(private ctx: GameContext) {
    this.fn = (dt, out) => this.frame(dt, out);
  }

  /** Cut to the orbit. center = his body centre (LOCAL), facing = his body yaw, floor = the ground under him. */
  start(hero: IHero, center: THREE.Vector3, facing: number, dur: number, ground: boolean, floor: number): void {
    this.center.copy(center);
    this.t = 0;
    this.dur = Math.max(0.3, dur);
    this.yaw0 = facing;
    this.side = Math.random() < 0.5 ? 1 : -1;
    this.ground = ground;
    this.floor = floor;
    this.burstT = -1;
    this.kick = 0;
    this.trauma = 0.15;
    this.active = true;
    hero.cameraOverride(this.fn);
  }

  /** The burst: lens kick + pull back (hold = false ends the shot now: a skip). */
  burst(hold: boolean): void {
    if (!this.active) return;
    if (!hold) {
      this.active = false;
      return;
    }
    this.burstT = 0;
    this.kick = 14;
    this.trauma = 1;
  }

  /** Stop at once (abort / reset): the hero camera takes over on its next frame. */
  end(): void {
    this.active = false;
  }

  /** Follow the body (he rises a little off the street). */
  follow(center: THREE.Vector3): void {
    this.center.copy(center);
  }

  shift(dx: number, dz: number): void {
    this.center.x -= dx;
    this.center.z -= dz;
    this.last.x -= dx;
    this.last.z -= dz;
  }

  private frame(dt: number, out: { position: THREE.Vector3; quaternion: THREE.Quaternion; fov: number }): boolean {
    if (!this.active || !this.ctx.hero?.active) {
      this.active = false;
      return false;
    }
    this.t += dt;
    const c = this.center;
    let ang: number;
    let r: number;
    let up: number;
    let fov: number;
    if (this.burstT < 0) {
      const u = Math.min(1, this.t / this.dur);
      ang = this.yaw0 + this.side * HF.arcDeg * DEG * sstep(u);
      r = HF.camDist * (1 - 0.1 * u);
      up = this.ground ? this.floor + HF.camUp - c.y : -0.85;
      fov = HF.fov0 + (HF.fov1 - HF.fov0) * u * u;
      this.trauma = Math.max(this.trauma, 0.12 + 0.45 * u * u);
    } else {
      this.burstT += dt;
      const inp = this.ctx.input.state;
      if (this.burstT > HF.camHold || Math.abs(inp.lookX) + Math.abs(inp.lookY) > 4) {
        this.active = false;
        return false;
      }
      const u = sstep(this.burstT / HF.camHold);
      ang = this.yaw0 + this.side * (HF.arcDeg * DEG + 0.25 * u);
      r = HF.camDist * 0.9 + (HF.camPull - HF.camDist * 0.9) * u;
      up = (this.ground ? this.floor + HF.camUp - c.y : -0.85) + 2.2 * u;
      fov = HF.fov1 + 4 * u;
    }
    _c.set(c.x + Math.sin(ang) * r, c.y + up, c.z + Math.cos(ang) * r);
    // never inside a wall (one ray from his chest out to the lens) or under the street
    const world = this.ctx.physics.world;
    _look.set(c.x, c.y + 0.35, c.z);
    if (world) {
      const dx = _c.x - _look.x, dy = _c.y - _look.y, dz = _c.z - _look.z;
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (len > 0.3) {
        _ray.origin.x = _look.x;
        _ray.origin.y = _look.y;
        _ray.origin.z = _look.z;
        _ray.dir.x = dx / len;
        _ray.dir.y = dy / len;
        _ray.dir.z = dz / len;
        try {
          const hit = world.castRay(_ray, len, true, undefined, this.rayGroups);
          if (hit && hit.timeOfImpact < len) {
            const k = Math.max(0.8, hit.timeOfImpact - 0.3) / len;
            _c.set(_look.x + dx * k, _look.y + dy * k, _look.z + dz * k);
          }
        } catch {
          /* world rebuilt */
        }
      }
    }
    let g = this.floor;
    try {
      const gg = this.ctx.world.groundHeightAt(_c.x, _c.z);
      if (Number.isFinite(gg)) g = gg;
    } catch {
      /* world */
    }
    if (_c.y < g + 0.22) _c.y = g + 0.22;
    out.position.copy(_c);
    this.last.copy(_c);
    _m.lookAt(out.position, _look, UP);
    out.quaternion.setFromRotationMatrix(_m);
    // shake: the ki pressure builds, the burst slams it
    this.trauma = Math.max(0, this.trauma - dt * (this.burstT < 0 ? 0.2 : 1.6));
    const tr = this.trauma * this.trauma;
    if (tr > 1e-4) {
      const t = this.t;
      const a = tr * 0.035;
      _e.set(a * Math.sin(t * 41.3), a * Math.sin(t * 33.7 + 1.3), a * 0.7 * Math.sin(t * 27.1 + 2.9), 'YXZ');
      out.quaternion.multiply(_q.setFromEuler(_e));
      out.position.x += tr * 0.06 * Math.sin(t * 47.9);
      out.position.y += tr * 0.06 * Math.sin(t * 39.1 + 0.7);
    }
    this.kick = Math.max(0, this.kick - dt * 30);
    out.fov = fov + this.kick;
    return true;
  }
}
