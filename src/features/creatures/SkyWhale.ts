import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { LanternBeam } from './Beam';
import { CREATURES } from './config';
import { SKY_BONES, SKY_SEG, skyBoneZ } from './geo';
import { Giant } from './Giant';
import { len2 } from '../../core/math';

export interface SkyAssets {
  hi: THREE.BufferGeometry;
  lo: THREE.BufferGeometry;
  mat: THREE.Material;
}

type Mode = 'glide' | 'fall' | 'lie' | 'rise';

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _m = new THREE.Matrix4();
const _one = new THREE.Vector3(1, 1, 1);
const X = new THREE.Vector3(1, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);
const MOUTH = new THREE.Vector3(0, -6, 8);
const RADII = [20, 21, 20, 18, 15, 12, 9, 6];
const smooth = (u: number) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));

/**
 * C06 · a 200 m sky whale gliding loops between the floating isles at 300–1500 m: 8-bone spine undulation
 * (SkinnedMesh, smooth weights), wing-like fins, bioluminescent spots that glow at night. Topple = a long descending
 * glide into the nearest sea or ground (spray / dust, D01, F02), 60 s down, then it rises back to its loop.
 */
export class SkyWhale extends Giant {
  readonly kind = 'skywhale' as const;
  readonly label = 'Sky whale';
  readonly root = new THREE.Group();
  private readonly bones: THREE.Bone[] = [];
  private readonly near: THREE.SkinnedMesh;
  private readonly far: THREE.SkinnedMesh;
  private readonly skeleton: THREE.Skeleton;
  /** Loop centre (LOCAL), radii, phase, direction, altitude above the ground at the centre. */
  cx: number;
  cz: number;
  private rx: number;
  private rz: number;
  private ph: number;
  private dirSign: number;
  private alt: number;
  private groundC: number;
  readonly pos = new THREE.Vector3();
  private yaw = 0;
  private pitch = 0;
  private bank = 0;
  private mode: Mode = 'glide';
  private modeT = 0;
  private readonly vel = new THREE.Vector3();
  private readonly liePos = new THREE.Vector3();
  private jerk = 0;
  private jerkV = 0;
  private dive = 0;
  private diveV = 0;
  private groundT = 0;
  private groundHere = 0;
  readonly beam: LanternBeam;
  private readonly mouth = new THREE.Vector3();
  private readonly sphere = new THREE.Sphere(new THREE.Vector3(), 140);

  constructor(ctx: GameContext, id: number, assets: SkyAssets, cx: number, cz: number, seed: number, alt?: number) {
    super(ctx, id);
    const r = (k: number) => {
      const x = Math.sin(seed * 91.7 + k * 37.1) * 43758.5453;
      return x - Math.floor(x);
    };
    this.cx = cx;
    this.cz = cz;
    this.rx = 900 + r(1) * 1600;
    this.rz = 900 + r(2) * 1600;
    this.ph = r(3) * Math.PI * 2;
    this.dirSign = r(4) < 0.5 ? -1 : 1;
    const S = CREATURES.sky;
    this.alt = alt ?? S.altMin + r(5) * (S.altMax - S.altMin);
    this.groundC = Math.max(0, ctx.world.groundHeightAt(cx, cz));
    this.groundHere = this.groundC;
    for (let i = 0; i < SKY_BONES; i++) {
      const b = new THREE.Bone();
      b.matrixAutoUpdate = false;
      b.matrix.makeTranslation(0, 0, skyBoneZ(i));
      this.bones.push(b);
      this.root.add(b);
    }
    this.root.updateMatrixWorld(true);
    this.skeleton = new THREE.Skeleton(this.bones);
    this.near = new THREE.SkinnedMesh(assets.hi, assets.mat);
    this.far = new THREE.SkinnedMesh(assets.lo, assets.mat);
    for (const m of [this.near, this.far]) {
      this.root.add(m);
      m.bind(this.skeleton, new THREE.Matrix4());
      m.userData.owner = 'creatures';
    }
    this.near.boundingSphere = this.sphere;
    this.far.boundingSphere = this.sphere;
    this.root.userData.noOriginShift = true;
    this.root.userData.owner = 'creatures';
    ctx.engine.scene.add(this.root);
    for (let i = 0; i < SKY_BONES; i++) this.caps.push({ bone: i, half: Math.max(2, SKY_SEG / 2 - RADII[i] * 0.3), r: RADII[i], ox: 0, oy: 0, oz: -SKY_SEG / 2, axis: 'z' });
    this.beam = new LanternBeam(ctx, 'Sky whale', this);
    this.pathPoint(this.ph, this.pos);
    this.pose(0);
    this.registerDamage(120);
  }

  get state(): string {
    return this.mode;
  }
  get upright(): boolean {
    return this.mode === 'glide';
  }

  protected boneWorld(i: number, out: THREE.Matrix4): THREE.Matrix4 {
    return out.multiplyMatrices(this.root.matrix, this.bones[i].matrix);
  }

  private pathPoint(ph: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.cx + Math.cos(ph) * this.rx, Math.max(this.groundC, this.groundHere) + this.alt + Math.sin(ph * 2) * 60, this.cz + Math.sin(ph) * this.rz);
  }

  reel(dx: number, dz: number): void {
    this.jerkV += 1.5;
    this.diveV -= 0.4;
    void dx;
    void dz;
    this.groan(0.8);
  }

  private groan(size: number): void {
    this.ctx.events.emit('creatures.groan', { position: this.pos.clone(), size, kind: 'skywhale' });
  }

  protected react(kind: 'flinch' | 'stumble' | 'topple' | 'provoked', dx: number, dz: number): void {
    if (kind === 'flinch') {
      this.jerkV += 0.9;
      this.groan(0.4);
    } else if (kind === 'stumble') {
      this.jerkV += 1.6;
      this.diveV += 0.5;
      this.groan(0.7);
    } else if (kind === 'provoked') {
      if (this.mode === 'glide' && this.hasAttacker) {
        this.beam.fire(this.attacker);
        this.groan(0.6);
      }
    } else if (this.mode === 'glide') {
      this.beam.stop();
      this.mode = 'fall';
      this.modeT = 0;
      const f = Math.sin(this.yaw), g = Math.cos(this.yaw);
      this.vel.set(f * 24 + dx * 8, -6, g * 24 + dz * 8);
      this.groan(1);
      this.ctx.events.emit('giantFall', { id: `skywhale-${this.id}`, kind: 'skywhale', position: this.pos.clone(), height: 200, dirX: dx, dirZ: dz });
    }
  }

  /** Force a fall (command). */
  toppleNow(dx: number, dz: number): boolean {
    if (this.mode !== 'glide') return false;
    this.react('topple', dx, dz);
    return true;
  }

  step(dt: number): void {
    if (this.disposed) return;
    this.decayStagger(dt);
    this.modeT += dt;
    this.jerkV += (-5 * this.jerk - 2 * this.jerkV) * dt;
    this.jerk += this.jerkV * dt;
    this.diveV += (-1.2 * this.dive - 1.4 * this.diveV) * dt;
    this.dive += this.diveV * dt;
    const S = CREATURES.sky;
    if (this.mode === 'glide') {
      const R = 0.5 * (this.rx + this.rz);
      this.ph += (this.dirSign * S.speed * dt) / R;
      if ((this.groundT -= dt) <= 0) {
        this.groundT = 2;
        this.groundHere = Math.max(0, this.ctx.world.groundHeightAt(this.pos.x, this.pos.z));
      }
      this.pathPoint(this.ph, _v);
      _v.y -= this.dive * 120;
      this.pos.lerp(_v, Math.min(1, dt * 0.8));
      const tx = -Math.sin(this.ph) * this.rx * this.dirSign;
      const tz = Math.cos(this.ph) * this.rz * this.dirSign;
      this.yaw = Math.atan2(tx, tz);
      this.pitch = Math.cos(this.ph * 2) * 0.06 - this.dive * 0.4;
      this.bank = -this.dirSign * 0.18 + Math.sin(this.modeT * 0.2) * 0.04;
    } else if (this.mode === 'fall') {
      this.vel.y = Math.max(-26, this.vel.y - 2.2 * dt);
      this.pos.addScaledVector(this.vel, dt);
      this.yaw = Math.atan2(this.vel.x, this.vel.z);
      this.pitch = Math.atan2(this.vel.y, len2(this.vel.x, this.vel.z)) * 0.8;
      this.bank = Math.min(1.3, this.bank + dt * 0.08);
      const wi = this.ctx.terrain.waterInfo?.(this.pos.x, this.pos.z);
      const g = this.ctx.world.groundHeightAt(this.pos.x, this.pos.z);
      const water = !!wi && wi.depth > 6 && Number.isFinite(wi.level);
      const surf = water ? wi!.level : g;
      if (this.pos.y - 14 < surf) this.land(surf, water);
    } else if (this.mode === 'lie') {
      this.pos.lerp(this.liePos, Math.min(1, dt));
      this.bank = Math.max(0.6, this.bank - dt * 0.02);
      this.pitch *= 1 - dt;
      if (this.modeT > S.fallLie) {
        this.mode = 'rise';
        this.modeT = 0;
        this.groan(0.6);
      }
    } else {
      const u = Math.min(1, this.modeT / S.rise);
      this.pathPoint(this.ph, _v);
      this.pos.lerpVectors(this.liePos, _v, smooth(u));
      this.pitch = 0.35 * Math.sin(u * Math.PI);
      this.bank *= 1 - dt * 0.2;
      if (u >= 1) {
        this.mode = 'glide';
        this.modeT = 0;
        this.stagger = 0;
      }
    }
    this.pose(this.clock);
    this.driveColliders();
    this.boneWorld(0, _m);
    this.mouth.copy(MOUTH).applyMatrix4(_m);
    this.beam.step(dt, this.mouth);
  }

  private land(surf: number, water: boolean): void {
    const ctx = this.ctx;
    this.mode = 'lie';
    this.modeT = 0;
    this.pos.y = surf + (water ? 4 : 12);
    this.liePos.copy(this.pos);
    const p = _w.set(this.pos.x, surf, this.pos.z).clone();
    if (water) ctx.fx.waterImpact?.({ position: p, velocity: _v.copy(this.vel), size: 90, cls: 'huge', source: 'creatures.skywhale' });
    else {
      ctx.damage?.apply({ position: p, radius: 90, impulse: 200, damage: 12000, kind: 'crush', source: 'creatures.skywhale', sourceRef: this, falloff: 'smooth' });
      ctx.features.shockwave?.spawn({ position: p, tier: 'huge', reach: 400, source: 'creatures.skywhale', strength: 0.6 });
      for (let i = -2; i <= 2; i++) ctx.fx.dust(_v.set(p.x + Math.sin(this.yaw) * i * 35, p.y + 5, p.z + Math.cos(this.yaw) * i * 35), 5);
      ctx.features.craters?.add({ position: p, radius: 40, kind: 'crater', depth: 5, rim: 4, source: 'creatures.skywhale', cut: false });
    }
    ctx.events.emit('giantImpact', { position: p, length: 200, energy: 1e11 });
    ctx.events.emit('creatures.land', { position: p, kind: 'skywhale', water });
    const cam = ctx.engine.camera.position;
    const d = cam.distanceTo(p);
    if (d < 4000) ctx.cameraRig.shake(1.1 * (1 - d / 4000) + 0.1, 2.5);
    this.groan(1);
  }

  private pose(t: number): void {
    _q.setFromEuler(_e.set(-this.pitch, this.yaw, this.bank));
    this.root.position.copy(this.pos);
    this.root.quaternion.copy(_q);
    this.root.updateMatrix();
    const swim = this.mode === 'lie' ? 0.25 : this.mode === 'fall' ? 1.6 : 1;
    const w = 0.55 * swim;
    _v.set(0, Math.sin(t * w) * 3, skyBoneZ(0));
    _q.setFromAxisAngle(X, Math.sin(t * w + 0.8) * 0.03 - this.jerk * 0.15);
    const turn = this.mode === 'glide' ? this.dirSign * 0.012 : 0;
    for (let i = 0; i < SKY_BONES; i++) {
      if (i > 0) {
        const k = i / (SKY_BONES - 1);
        const a = (0.015 + 0.075 * k * k) * swim * Math.sin(t * w - i * 0.7) + this.jerk * 0.08 * (1 - k);
        _q.multiply(_q2.setFromAxisAngle(X, a)).multiply(_q2.setFromAxisAngle(Y, turn));
      }
      _m.compose(_v, _q, _one);
      this.bones[i].matrix.copy(_m);
      _v.add(_w.set(0, 0, -SKY_SEG).applyQuaternion(_q));
    }
    this.sphere.center.set(0, 0, 0);
    this.center.copy(this.pos);
  }

  frame(_dt: number, cam: THREE.Vector3): void {
    const q = this.ctx.quality.current;
    this.dist = cam.distanceTo(this.pos);
    const vis = this.dist < CREATURES.strider.maxDist;
    this.root.visible = vis;
    const lod = (CREATURES.strider.lodNear[this.ctx.quality.level] ?? 7000) * 0.7;
    this.near.visible = vis && this.dist < lod;
    this.far.visible = vis && !this.near.visible;
    this.near.castShadow = q.shadows && this.dist < 2000;
    const cIn = CREATURES.strider.colliderIn;
    if (this.dist < cIn && !this.hasColliders) this.buildColliders();
    else if (this.dist > cIn * 1.2 && this.hasColliders) this.removeColliders();
    this.syncDamage();
    this.beam.frame(this.clock);
  }

  shift(dx: number, dz: number): void {
    this.cx -= dx;
    this.cz -= dz;
    for (const v of [this.pos, this.liePos, this.center, this.attacker, this.mouth]) {
      v.x -= dx;
      v.z -= dz;
    }
    this.beam.shift(dx, dz);
    this.root.position.copy(this.pos);
    this.root.updateMatrix();
  }

  dispose(): void {
    this.beam.dispose();
    this.root.removeFromParent();
    this.skeleton.dispose();
    this.baseDispose();
  }
}
