import * as THREE from 'three';
import { CONFIG } from '../../config';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { PK_HOMING } from '../weapons/Projectiles';
import type { TargetSource, WeaponTarget } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';

const CAP = 48;
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _a = new THREE.Vector3();

export interface FlareCfg {
  burnS: number;
  heatS: number;
  heat: number;
  drag: number;
  gravity: number;
  size: number;
  smokePerS: number;
  divertR: number;
  divertP: number;
}

/** A soft radial glow (white core → orange halo), generated once. */
function glowTexture(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  if (g) {
    const r = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    r.addColorStop(0, 'rgba(255,255,255,1)');
    r.addColorStop(0.18, 'rgba(255,246,220,0.95)');
    r.addColorStop(0.42, 'rgba(255,170,80,0.45)');
    r.addColorStop(1, 'rgba(255,90,20,0)');
    g.fillStyle = r;
    g.fillRect(0, 0, 64, 64);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/**
 * P03 flares: a pool of 48 burning decoys in ONE additive instanced mesh (camera-facing quads, `noOriginShift`: the
 * pool shifts its own data). Each flare falls behind with heavy drag, smokes (≤ 48 puffs/s in total) and is a WeaponTarget
 * of heat 1.4 for its first 3 s (X01 target source 'flares'), so heat-seekers chase it: every hostile homing projectile
 * within 2 km of you diverts to one with probability 0.75 per burst. Your own missiles ignore your flares.
 */
export class Flares {
  readonly mesh: THREE.InstancedMesh;
  private mat: THREE.MeshBasicMaterial;
  private tex: THREE.Texture;
  private px = new Float32Array(CAP);
  private py = new Float32Array(CAP);
  private pz = new Float32Array(CAP);
  private vx = new Float32Array(CAP);
  private vy = new Float32Array(CAP);
  private vz = new Float32Array(CAP);
  private age = new Float32Array(CAP);
  private alive = new Uint8Array(CAP);
  private seed = new Float32Array(CAP);
  private head = 0;
  private smokeBudget = 0;
  private smokeNext = new Float32Array(CAP);
  private time = 0;
  /** One reusable target per slot (key 'flare:player:<i>' / 'flare:<owner>:<i>'). */
  readonly targets: WeaponTarget[] = [];
  readonly source: TargetSource;
  /** Live flares. */
  n = 0;

  constructor(private ctx: GameContext, private cfg: () => FlareCfg) {
    const geo = new THREE.PlaneGeometry(1, 1);
    this.tex = glowTexture();
    this.mat = new THREE.MeshBasicMaterial({
      map: this.tex, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false, fog: false,
    });
    const mesh = (this.mesh = new THREE.InstancedMesh(geo, this.mat, CAP));
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 3), 3);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.renderOrder = 12;
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'jetweapons.flares';
    mesh.visible = false;
    ctx.engine.scene.add(mesh);
    warmMaterials(ctx, [{ material: this.mat, instanced: 'color' }]);
    for (let i = 0; i < CAP; i++) {
      const k = i;
      const t: WeaponTarget = {
        key: `flare:player:${i}`, kind: 'prop', label: 'Flare', pos: new THREE.Vector3(), vel: new THREE.Vector3(), radius: 1.5,
        heat: 1.4, stealth: 0, alive: () => this.alive[k] === 1 && this.age[k] < this.cfg().heatS,
      };
      t.refresh = () => {
        t.pos.set(this.px[k], this.py[k], this.pz[k]);
        t.vel.set(this.vx[k], this.vy[k], this.vz[k]);
      };
      this.targets.push(t);
    }
    this.source = {
      id: 'flares',
      collect: (center, radius, out) => {
        if (!this.n) return;
        const r2 = radius * radius;
        for (let i = 0; i < CAP; i++) {
          const t = this.targets[i];
          if (!t.alive()) continue;
          t.pos.set(this.px[i], this.py[i], this.pz[i]);
          t.vel.set(this.vx[i], this.vy[i], this.vz[i]);
          if (t.pos.distanceToSquared(center) <= r2) out.push(t);
        }
      },
    };
  }

  /** Eject one flare at `pos` with the host velocity `hostVel` + `kick` (LOCAL, m/s). Returns its slot. */
  eject(pos: THREE.Vector3, hostVel: THREE.Vector3, kick: THREE.Vector3): number {
    const i = this.head;
    this.head = (this.head + 1) % CAP;
    if (!this.alive[i]) this.n++;
    this.alive[i] = 1;
    this.px[i] = pos.x;
    this.py[i] = pos.y;
    this.pz[i] = pos.z;
    this.vx[i] = hostVel.x + kick.x;
    this.vy[i] = hostVel.y + kick.y;
    this.vz[i] = hostVel.z + kick.z;
    this.age[i] = 0;
    this.seed[i] = Math.random() * 100;
    this.smokeNext[i] = 0.1 + Math.random() * 0.1;
    return i;
  }

  /**
   * Decoy: every hostile homing projectile of the weapon pool within `radius` of `at` that chases the player diverts to
   * one of the given fresh flares with probability p. Returns how many diverted.
   */
  divert(w: Weapons, at: THREE.Vector3, slots: readonly number[], p: number, radius: number): number {
    const P = w.pool;
    if (!P || !slots.length) return 0;
    let n = 0;
    const r2 = radius * radius;
    for (let i = 0; i < P.hi; i++) {
      if (!P.alive[i] || P.kind[i] !== PK_HOMING) continue;
      const t = P.targets[i];
      if (!t || t.key !== 'player') continue;
      const dx = P.px[i] - at.x, dy = P.py[i] - at.y, dz = P.pz[i] - at.z;
      if (dx * dx + dy * dy + dz * dz > r2) continue;
      if (Math.random() >= p) continue;
      const fl = this.targets[slots[(Math.random() * slots.length) | 0]];
      fl.refresh?.();
      P.targets[i] = fl;
      n++;
    }
    return n;
  }

  update(dt: number): void {
    if (!this.n) return;
    const C = this.cfg();
    const g = CONFIG.physics.gravity * C.gravity;
    const drag = Math.max(0, 1 - C.drag * dt);
    this.time += dt;
    this.smokeBudget = Math.min(C.smokePerS, this.smokeBudget + C.smokePerS * dt);
    for (let i = 0; i < CAP; i++) {
      if (!this.alive[i]) continue;
      this.age[i] += dt;
      if (this.age[i] >= C.burnS) {
        this.alive[i] = 0;
        this.n--;
        continue;
      }
      this.vx[i] *= drag;
      this.vy[i] = this.vy[i] * drag + g * dt;
      this.vz[i] *= drag;
      this.px[i] += this.vx[i] * dt;
      this.py[i] += this.vy[i] * dt;
      this.pz[i] += this.vz[i] * dt;
      // a smoke streak behind each flare (shared budget)
      this.smokeNext[i] -= dt;
      if (this.smokeNext[i] <= 0 && this.smokeBudget >= 1) {
        this.smokeNext[i] = 0.12 + Math.random() * 0.06;
        this.smokeBudget -= 1;
        this.ctx.fx.smoke(_p.set(this.px[i], this.py[i], this.pz[i]), 0.1);
      }
    }
  }

  /** Camera-facing glows, flickering, fading over the last 0.7 s; at least a few pixels at any distance. */
  render(): void {
    const mesh = this.mesh;
    if (!this.n) {
      if (mesh.visible) {
        mesh.visible = false;
        mesh.count = 0;
      }
      return;
    }
    const C = this.cfg();
    const cam = this.ctx.engine.camera;
    const q = cam.quaternion;
    let k = 0;
    for (let i = 0; i < CAP; i++) {
      if (!this.alive[i]) continue;
      _p.set(this.px[i], this.py[i], this.pz[i]);
      const a = this.age[i];
      const fade = Math.min(1, a / 0.08) * Math.min(1, (C.burnS - a) / 0.7);
      const fl = 0.82 + 0.18 * Math.sin(this.time * 47 + this.seed[i]) * Math.sin(this.time * 29 + this.seed[i] * 1.7);
      const d = _a.copy(_p).sub(cam.position).length();
      const s = Math.max(C.size, d * 0.0065) * (0.9 + 0.2 * fl);
      _s.set(s, s, s);
      _m.compose(_p, q, _s);
      mesh.setMatrixAt(k, _m);
      const e = 2.2 * fade * fl;
      _c.setRGB(e, e * 0.82, e * 0.55);
      mesh.setColorAt(k, _c);
      k++;
    }
    mesh.count = k;
    mesh.visible = k > 0;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < CAP; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
  }

  clear(): void {
    this.alive.fill(0);
    this.n = 0;
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mat.dispose();
    this.tex.dispose();
  }
}
