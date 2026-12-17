import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { CharacterHandle } from '../characters/types';
import { LanternBeam } from './Beam';
import { CREATURES } from './config';
import { HOUSES, legBone, PEOPLE, S_BONES, SB, SD, shellTop } from './geo';
import { Giant } from './Giant';
import { len2, len3 } from '../../core/math';

/** Shared GPU assets of every Strider (built once by the system). */
export interface StriderAssets {
  hi: THREE.BufferGeometry;
  lo: THREE.BufferGeometry;
  mat: THREE.Material;
}

type Mode = 'walk' | 'drink' | 'idle' | 'stumble' | 'fall' | 'lie' | 'rise';

interface Foot {
  plant: THREE.Vector3; // LOCAL, on the ground
  from: THREE.Vector3;
  to: THREE.Vector3;
  t: number; // swing time (s), < 0 = planted
  dur: number;
  cur: THREE.Vector3; // current LOCAL position (swing arc)
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _h = new THREE.Vector3();
const _f = new THREE.Vector3();
const _k = new THREE.Vector3();
const _d = new THREE.Vector3();
const _pole = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _e = new THREE.Euler();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _bodyM = new THREE.Matrix4();
const _one = new THREE.Vector3(1, 1, 1);
const _zero = new THREE.Vector3(0, 0, 0);
const DOWN = new THREE.Vector3(0, -1, 0);
const X = new THREE.Vector3(1, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);
const _axis = new THREE.Vector3();
const LANTERN_LOCAL = new THREE.Vector3(0, -14, 32);
const _push = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _hs = new THREE.Vector3();

const smooth = (u: number) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));

/**
 * C06 · the Strider: a 300 m four-legged walker. One SkinnedMesh (19 bones, rigid parts) + a 600-tri silhouette LOD on
 * the same skeleton; legs by two-bone IK with a diagonal gait; each footfall is a small earthquake (D01 impact,
 * F02 ring, D04 footprint, camera shake by distance). Stagger → flinch / stumble / a 30 s topple (90 s down, 40 s up);
 * 3 hits in 20 s → the lantern fires a soft beam at the attacker (H10 caster). A village rides on its back.
 */
export class Strider extends Giant {
  readonly kind = 'strider' as const;
  readonly label = 'Strider';
  readonly root = new THREE.Group();
  private readonly bones: THREE.Bone[] = [];
  private readonly near: THREE.SkinnedMesh;
  private readonly far: THREE.SkinnedMesh;
  private readonly skeleton: THREE.Skeleton;
  /** LOCAL ground position of the body centre, heading (yaw 0 = +Z). */
  px: number;
  pz: number;
  yaw: number;
  private wantYaw: number;
  private wander: number;
  private mode: Mode = 'walk';
  private modeT = 0;
  private move = 0;
  private probeT = 0;
  private drinkCd = 30;
  goal: THREE.Vector3 | null = null;
  private readonly feet: Foot[] = [];
  private readonly pairT = [0, 0];
  private baseY = 0;
  private crouch = 0;
  // springs (root space): body sway offset, neck jerk, village slide
  private swayX = 0;
  private swayZ = 0;
  private swayVX = 0;
  private swayVZ = 0;
  private neckJ = 0;
  private neckJV = 0;
  private slide = 0;
  private slideV = 0;
  // topple
  private fallX = 1; // root-space fall dir
  private fallZ = 0;
  private fallWX = 1; // world fall dir
  private fallWZ = 0;
  private theta = 0;
  private readonly pivot = new THREE.Vector3();
  private readonly topple = new THREE.Matrix4();
  private villageOn = true;
  private people: CharacterHandle[] = [];
  private groanT = 5;
  private poseSkip = 0;
  private pourI = -1;
  readonly beam: LanternBeam;
  private readonly lantern = new THREE.Vector3();
  private readonly sphere = new THREE.Sphere(new THREE.Vector3(0, 200, 0), 300);
  private readonly sphereLo = new THREE.Sphere(new THREE.Vector3(0, 200, 0), 300);
  private seed: number;

  constructor(ctx: GameContext, id: number, assets: StriderAssets, x: number, z: number, yaw: number, seed = id) {
    super(ctx, id);
    this.px = x;
    this.pz = z;
    this.yaw = this.wantYaw = this.wander = yaw;
    this.seed = seed;
    // flat skeleton: every bone a child of the root, matrices written directly (root-space FK)
    for (let i = 0; i < S_BONES; i++) {
      const b = new THREE.Bone();
      b.matrixAutoUpdate = false;
      b.position.copy(this.bindPos(i, _v));
      b.matrix.makeTranslation(_v.x, _v.y, _v.z);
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
    this.far.boundingSphere = this.sphereLo;
    this.far.visible = false;
    this.root.userData.noOriginShift = true;
    this.root.userData.owner = 'creatures';
    ctx.engine.scene.add(this.root);
    // feet at their rest spots
    const c = Math.cos(yaw), s = Math.sin(yaw);
    let gy = 0;
    for (let i = 0; i < 4; i++) {
      const [fx, fz] = SD.feet[i];
      const wx = x + fx * c + fz * s;
      const wz = z - fx * s + fz * c;
      const y = ctx.world.groundHeightAt(wx, wz);
      gy += y;
      const p = new THREE.Vector3(wx, y, wz);
      this.feet.push({ plant: p, from: p.clone(), to: p.clone(), t: -1, dur: 1, cur: p.clone() });
    }
    this.baseY = gy / 4;
    this.pairT[0] = 0.5;
    this.pairT[1] = 0.5 + CREATURES.strider.cycle / 2;
    // colliders: body, neck × 3, head, legs (upper + lower) × 4 = 13
    this.caps.push({ bone: SB.BODY, half: 50, r: 38, ox: 0, oy: 0, oz: 0, axis: 'z' });
    for (let i = 0; i < 3; i++) this.caps.push({ bone: SB.N0 + i, half: 20, r: 11, ox: 0, oy: 0, oz: 27, axis: 'z' });
    this.caps.push({ bone: SB.HEAD, half: 10, r: 14, ox: 0, oy: 0, oz: 14, axis: 'z' });
    for (let leg = 0; leg < 4; leg++) {
      this.caps.push({ bone: legBone(leg, 0), half: 50, r: 9.5, ox: 0, oy: -59, oz: 0, axis: 'y' });
      this.caps.push({ bone: legBone(leg, 1), half: 50, r: 7.5, ox: 0, oy: -59, oz: 0, axis: 'y' });
    }
    this.beam = new LanternBeam(ctx, 'Strider', this);
    this.pose();
    this.registerDamage(190);
  }

  get state(): string {
    return this.mode;
  }

  get upright(): boolean {
    return this.mode === 'walk' || this.mode === 'drink' || this.mode === 'idle' || this.mode === 'stumble';
  }

  private bindPos(i: number, out: THREE.Vector3): THREE.Vector3 {
    if (i === SB.BODY) return out.set(SD.body[0], SD.body[1], SD.body[2]);
    if (i === SB.VILL) return out.set(SD.vill[0], SD.vill[1], SD.vill[2]);
    if (i >= SB.N0 && i <= SB.N2) {
      const n = SD.neck[i - SB.N0];
      return out.set(n[0], n[1], n[2]);
    }
    if (i === SB.HEAD) return out.set(SD.head[0], SD.head[1], SD.head[2]);
    if (i === SB.TAIL) return out.set(SD.tail[0], SD.tail[1], SD.tail[2]);
    const leg = Math.floor((i - SB.LEG0) / 3);
    const part = (i - SB.LEG0) % 3;
    const [hx, hz] = SD.hips[leg];
    const C = CREATURES.strider;
    return out.set(hx, part === 0 ? SD.hipY : part === 1 ? SD.hipY - C.upper : SD.hipY - C.upper - C.lower, hz);
  }

  protected boneWorld(i: number, out: THREE.Matrix4): THREE.Matrix4 {
    return out.multiplyMatrices(this.root.matrix, this.bones[i].matrix);
  }

  // ─────────────────────────────── commands ───────────────────────────────
  walkTo(x: number, z: number): void {
    this.goal = (this.goal ?? new THREE.Vector3()).set(x, 0, z);
    if (this.mode === 'idle' || this.mode === 'drink') this.setMode('walk');
    this.probeT = 0;
  }

  /** Topple toward a world direction (unit, horizontal). */
  toppleNow(dx: number, dz: number): boolean {
    if (!this.upright) return false;
    this.react('topple', dx, dz);
    return true;
  }

  reel(dx: number, dz: number): void {
    this.kick(dx, dz, 5);
    this.neckJV -= 1.6;
    this.groan(0.8);
  }

  // ─────────────────────────────── reactions ───────────────────────────────
  private setMode(m: Mode): void {
    this.mode = m;
    this.modeT = 0;
  }

  /** Push the body sway spring along a world direction. */
  private kick(dx: number, dz: number, v: number): void {
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    this.swayVX += (dx * c - dz * s) * v;
    this.swayVZ += (dx * s + dz * c) * v;
  }

  private groan(size: number): void {
    _v.set(SD.head[0], SD.head[1], SD.head[2] + 10);
    this.boneWorld(SB.HEAD, _m);
    _v.set(0, 0, 10).applyMatrix4(_m);
    this.ctx.events.emit('creatures.groan', { position: _v.clone(), size, kind: 'strider' });
  }

  protected react(kind: 'flinch' | 'stumble' | 'topple' | 'provoked', dx: number, dz: number): void {
    if (kind === 'flinch') {
      this.neckJV -= 1.1;
      this.kick(dx, dz, 1.5);
      this.groan(0.4);
      this.villagersPlay('cower');
      return;
    }
    if (kind === 'stumble') {
      if (!this.upright) return;
      this.setMode('stumble');
      this.kick(dx, dz, 7);
      this.neckJV -= 1.6;
      this.slideV += 3;
      this.groan(0.75);
      this.tiles(10);
      this.villagersPlay('flail');
      return;
    }
    if (kind === 'provoked') {
      if (!this.upright || !this.hasAttacker) return;
      this.beam.fire(this.attacker);
      this.groan(0.6);
      return;
    }
    // topple
    if (!this.upright) return;
    this.beam.stop();
    this.goal = null;
    this.fallWX = dx;
    this.fallWZ = dz;
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    this.fallX = dx * c - dz * s;
    this.fallZ = dx * s + dz * c;
    // pivot: on the ground just past the feet on the falling side
    let reach = 0;
    for (let i = 0; i < 4; i++) reach = Math.max(reach, SD.feet[i][0] * this.fallX + SD.feet[i][1] * this.fallZ);
    this.pivot.set(this.fallX * (reach + 12), this.baseY, this.fallZ * (reach + 12));
    for (const f of this.feet) if (f.t >= 0) this.plant(f, false);
    this.setMode('fall');
    this.theta = 0;
    this.groan(1);
    this.villagersPlay('flail');
    _v.set(this.px, this.baseY, this.pz);
    this.ctx.events.emit('giantFall', { id: `strider-${this.id}`, kind: 'strider', position: _v.clone(), height: 300, dirX: dx, dirZ: dz });
  }

  // ─────────────────────────────── fixed step ───────────────────────────────
  step(dt: number): void {
    if (this.disposed) return;
    this.decayStagger(dt);
    const C = CREATURES.strider;
    this.modeT += dt;
    // springs
    const k = 1.1, damp = 0.9;
    this.swayVX += (-k * this.swayX - damp * this.swayVX) * dt;
    this.swayVZ += (-k * this.swayZ - damp * this.swayVZ) * dt;
    this.swayX += this.swayVX * dt;
    this.swayZ += this.swayVZ * dt;
    this.neckJV += (-4 * this.neckJ - 2.2 * this.neckJV) * dt;
    this.neckJ += this.neckJV * dt;
    this.slideV += (-0.6 * this.slide - 0.8 * this.slideV) * dt;
    this.slide += this.slideV * dt;
    let wantMove = 0;
    switch (this.mode) {
      case 'walk':
        this.steer(dt);
        wantMove = 1;
        if (this.goal && len2(this.goal.x - this.px, this.goal.z - this.pz) < 140) {
          this.goal = null;
          this.setMode('idle');
        }
        break;
      case 'idle':
        if (this.modeT > 12) this.setMode('walk');
        break;
      case 'drink':
        this.crouch = Math.min(1, this.crouch + dt * 0.25);
        if (this.modeT > C.drinkS) {
          this.setMode('walk');
          this.wander = this.yaw + Math.PI * 0.7;
          this.drinkCd = 120;
        }
        break;
      case 'stumble':
        if (this.modeT > 5) this.setMode('walk');
        break;
      case 'fall':
        this.stepFall(dt);
        break;
      case 'lie':
        if ((this.groanT -= dt) <= 0) {
          this.groanT = 12 + Math.random() * 8;
          this.groan(0.5);
        }
        if (this.modeT > CREATURES.topple.lie) this.setMode('rise');
        break;
      case 'rise': {
        const u = this.modeT / CREATURES.topple.rise;
        this.theta = CREATURES.topple.tilt * (1 - smooth(u));
        if (u >= 1) {
          this.theta = 0;
          this.stagger = 0;
          this.restoreVillage();
          this.setMode('walk');
          this.groan(0.6);
        }
        break;
      }
    }
    this.pourStep();
    if (this.mode !== 'drink') this.crouch = Math.max(0, this.crouch - dt * 0.2);
    this.drinkCd -= dt;
    // speed eases in / out
    this.move += (wantMove - this.move) * Math.min(1, dt * 0.35);
    if (this.mode !== 'fall' && this.mode !== 'lie' && this.mode !== 'rise') {
      // heading
      let dy = this.wantYaw - this.yaw;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      const tr = C.turnRate * dt * (0.3 + this.move);
      this.yaw += dy > tr ? tr : dy < -tr ? -tr : dy;
      const sp = C.speed * this.move * dt;
      this.px += Math.sin(this.yaw) * sp;
      this.pz += Math.cos(this.yaw) * sp;
      this.gait(dt);
    }
    // body base follows the planted feet (smoothed)
    let gy = 0;
    for (const f of this.feet) gy += f.t >= 0 ? f.from.y + (f.to.y - f.from.y) * smooth(f.t / f.dur) : f.plant.y;
    gy /= 4;
    if (this.mode !== 'fall' && this.mode !== 'lie' && this.mode !== 'rise') this.baseY += (gy - this.baseY) * Math.min(1, dt * 0.6);
    // pose (far: every 6th step)
    if (this.dist < (CREATURES.strider.lodNear[this.ctx.quality.level] ?? 7000) || ++this.poseSkip >= 6) {
      this.poseSkip = 0;
      this.pose();
    }
    this.driveColliders();
    // lantern beam
    this.boneWorld(SB.HEAD, _m);
    this.lantern.copy(LANTERN_LOCAL).applyMatrix4(_m);
    this.beam.step(dt, this.lantern);
  }

  private stepFall(dt: number): void {
    const T = CREATURES.topple;
    const u = Math.min(1, this.modeT / T.fall);
    const wob = 0.05 * Math.sin(u * Math.PI * 7) * (1 - u) * (1 - u);
    this.theta = T.tilt * Math.pow(u, 2.4) + wob;
    if (this.villageOn && this.theta > 0.45) this.pourVillage();
    if ((this.groanT -= dt) <= 0) {
      this.groanT = 6;
      this.groan(0.9);
    }
    if (u >= 1) this.land();
  }

  /** The body hits the ground: D01 r 150, F02 r 600 + dust wall, shake, a scar. */
  private land(): void {
    this.setMode('lie');
    this.groanT = 8;
    const T = CREATURES.topple;
    this.pose();
    this.boneWorld(SB.BODY, _m);
    _v.set(0, 0, 0).applyMatrix4(_m);
    const g = this.ctx.world.groundHeightAt(_v.x, _v.z);
    _v.y = g;
    const pos = _v.clone();
    const ctx = this.ctx;
    ctx.damage?.apply({ position: pos, radius: T.land.radius, impulse: T.land.impulse, damage: T.land.damage, kind: 'crush', source: 'creatures.topple', sourceRef: this, falloff: 'smooth' });
    ctx.features.shockwave?.spawn({ position: pos, tier: 'huge', reach: T.land.ring, source: 'creatures.topple', strength: 0.8 });
    const wi = ctx.terrain.waterInfo?.(pos.x, pos.z);
    const water = !!wi && wi.depth > 3;
    if (water) ctx.fx.waterImpact?.({ position: pos, velocity: _w.set(this.fallWX * 20, -40, this.fallWZ * 20), size: 120, cls: 'huge', source: 'creatures.topple' });
    for (let i = 0; i < 6; i++) {
      _w.set(pos.x + this.fallWX * (i - 2) * 40, g + 6, pos.z + this.fallWZ * (i - 2) * 40);
      ctx.fx.dust(_w, 6);
    }
    ctx.features.craters?.add({ position: pos, radius: 60, kind: 'crater', depth: 8, rim: 6, source: 'creatures.topple', cut: false });
    ctx.events.emit('giantImpact', { position: pos, length: 300, energy: 5e11 });
    ctx.events.emit('creatures.land', { position: pos, kind: 'strider', water });
    this.shake(pos, 1.4, 3.5, 9000);
  }

  private shake(p: THREE.Vector3, strong: number, seconds: number, far: number): void {
    const cam = this.ctx.engine.camera.position;
    const d = len3(cam.x - p.x, cam.y - p.y, cam.z - p.z);
    const S = CREATURES.strider.step;
    if (d > far) return;
    const near = Math.max(S.shakeNear, far * 0.15);
    const k = d < near ? 1 : Math.pow(1 - (d - near) / (far - near), 2) * 0.9 + 0.1;
    this.ctx.cameraRig.shake(strong * k, seconds);
  }

  // ─────────────────────────────── path ───────────────────────────────
  private steer(dt: number): void {
    this.probeT -= dt;
    if (this.probeT > 0) return;
    this.probeT = 1.2;
    let want: number;
    if (this.goal) want = Math.atan2(this.goal.x - this.px, this.goal.z - this.pz);
    else {
      this.wander += (hashNoise(this.seed, this.modeT) - 0.5) * 0.12;
      want = this.wander;
    }
    const hz = this.hazard(want, CREATURES.strider.probe);
    if (hz) {
      if (hz === 'lake' && !this.goal && this.drinkCd <= 0 && this.hazard(want, 260) === 'lake') {
        this.setMode('drink');
        this.wantYaw = this.yaw;
        return;
      }
      const tries = [0.6, -0.6, 1.2, -1.2, 2, -2, Math.PI];
      for (const t of tries) {
        if (!this.hazard(want + t, CREATURES.strider.probe)) {
          want += t;
          if (!this.goal) this.wander = want;
          break;
        }
      }
    }
    this.wantYaw = want;
  }

  /** Water deep enough to avoid, or a city, ahead along `yaw` within `dist` m? (rivers and roads: stepped over). */
  private hazard(yaw: number, dist: number): 'sea' | 'lake' | 'city' | null {
    const T = this.ctx.terrain;
    const o = this.ctx.origin.offset;
    const cb = CONFIG.world.cityBounds;
    for (let k = 1; k <= 2; k++) {
      const d = (dist * k) / 2;
      const x = this.px + Math.sin(yaw) * d;
      const z = this.pz + Math.cos(yaw) * d;
      const wi = T.waterInfo?.(x, z);
      if (wi && wi.depth > 4) {
        if (wi.kind === 'sea') return 'sea';
        if (wi.kind === 'lake') return 'lake';
      }
      const ax = x + o.x, az = z + o.z;
      if (ax > cb.minX - 300 && ax < cb.maxX + 300 && az > cb.minZ - 300 && az < cb.maxZ + 300) return 'city';
    }
    return null;
  }

  // ─────────────────────────────── gait ───────────────────────────────
  private gait(dt: number): void {
    const C = CREATURES.strider;
    for (let p = 0; p < 2; p++) {
      this.pairT[p] -= dt;
      if (this.pairT[p] > 0) continue;
      this.pairT[p] += C.cycle;
      // diagonal pairs: FL + RR, FR + RL
      const a = p === 0 ? 0 : 1;
      const b = p === 0 ? 3 : 2;
      this.lift(a);
      this.lift(b);
    }
    for (const f of this.feet) {
      if (f.t < 0) continue;
      f.t += dt;
      const u = Math.min(1, f.t / f.dur);
      const s = smooth(u);
      f.cur.lerpVectors(f.from, f.to, s);
      f.cur.y += Math.sin(u * Math.PI) * C.lift;
      if (u >= 1) this.plant(f, true);
    }
  }

  /** Start a swing toward the foot's spot ahead (only if it is off by > 6 m). */
  private lift(leg: number): void {
    const f = this.feet[leg];
    if (f.t >= 0) return;
    const C = CREATURES.strider;
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    const [fx, fz] = SD.feet[leg];
    const ahead = C.speed * C.cycle * 0.5 * Math.min(1, this.move * 1.1);
    const wx = this.px + fx * c + fz * s + Math.sin(this.yaw) * ahead;
    const wz = this.pz - fx * s + fz * c + Math.cos(this.yaw) * ahead;
    if (len2(wx - f.plant.x, wz - f.plant.z) < 6) return;
    f.from.copy(f.plant);
    f.to.set(wx, this.ctx.world.groundHeightAt(wx, wz), wz);
    f.t = 0;
    f.dur = C.swing / Math.max(0.6, Math.min(1, this.move + 0.2));
  }

  private plant(f: Foot, effects: boolean): void {
    f.t = -1;
    f.plant.copy(f.to);
    f.cur.copy(f.to);
    if (effects) this.footstep(f.plant, this.move);
  }

  /** A footfall: dust ring, D01 impact under the foot, F02 ring, a footprint, camera shake by distance. */
  private footstep(p: THREE.Vector3, k: number): void {
    const ctx = this.ctx;
    const S = CREATURES.strider.step;
    const cam = ctx.engine.camera.position;
    const d = len3(cam.x - p.x, cam.y - p.y, cam.z - p.z);
    const strength = 0.45 + 0.55 * Math.min(1, k);
    const wi = ctx.terrain.waterInfo?.(p.x, p.z);
    const water = !!wi && wi.depth > 0.5;
    ctx.events.emit('creatures.step', { position: p, strength, water });
    if (d < S.shakeFar) {
      const near = S.shakeNear;
      const f = d < near ? 1 : Math.pow(1 - (d - near) / (S.shakeFar - near), 2) * 0.85 + 0.08;
      ctx.cameraRig.shake(S.shake * f * strength, 0.9 + 0.6 * f);
    }
    if (d > 6000) return;
    if (water) {
      _w.set(0, -30, 0);
      ctx.fx.waterImpact?.({ position: p, velocity: _w, size: 16, cls: 'big', source: 'creatures.step', events: d < 1500 });
    } else {
      ctx.fx.dust(_w.set(p.x, p.y + 4, p.z), 4 * strength, 0xcbb894);
    }
    if (d < 3500) ctx.features.shockwave?.spawn({ position: p, tier: 'small', reach: S.ring, source: 'creatures.step', strength: 0.6 * strength, damage: false });
    if (d < 2500) {
      ctx.damage?.apply({ position: p, radius: S.radius, impulse: S.impulse * strength, damage: S.damage * strength, kind: 'impact', source: 'creatures.step', sourceRef: this, falloff: 'smooth', velocity: _vel.set(0, -12, 0) });
      ctx.terrain.breakAt?.(p, S.radius, 'impact', 40);
    }
    if (d < S.craterIn) ctx.features.craters?.add({ position: p, radius: S.crater, kind: 'crater', depth: 2.2, rim: 1.2, source: 'creatures.step', cut: false });
    else ctx.features.craters?.mark(p, S.crater, 'dirt', 300);
  }

  // ─────────────────────────────── pose ───────────────────────────────
  /** Root-space FK + leg IK → bone matrices (× the topple rotation), root transform. */
  private pose(): void {
    const C = CREATURES.strider;
    const t = this.clock;
    this.root.position.set(this.px, 0, this.pz);
    this.root.rotation.set(0, this.yaw, 0);
    this.root.updateMatrix();
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    // topple matrix about the pivot
    if (this.theta !== 0) {
      _axis.set(this.fallZ, 0, -this.fallX).normalize();
      this.topple.makeTranslation(this.pivot.x, this.pivot.y, this.pivot.z)
        .multiply(_m.makeRotationAxis(_axis, this.theta))
        .multiply(_m2.makeTranslation(-this.pivot.x, -this.pivot.y, -this.pivot.z));
    }
    const toppling = this.theta !== 0;
    // feet in root space
    const fr = this.footsRoot;
    let fy = 0, by = 0, ly = 0, ry = 0;
    for (let i = 0; i < 4; i++) {
      const f = this.feet[i];
      const p = f.t >= 0 ? f.cur : f.plant;
      const dx = p.x - this.px, dz = p.z - this.pz;
      fr[i].set(dx * c - dz * s, p.y, dx * s + dz * c);
      if (i < 2) fy += p.y;
      else by += p.y;
      if (i === 0 || i === 2) ly += p.y;
      else ry += p.y;
    }
    // body: base + bob − crouch, pitched / rolled with the ground under the feet, sway spring
    const bob = Math.sin(t * ((2 * Math.PI) / C.cycle) * 2) * 2.2 * this.move;
    const breathe = this.mode === 'lie' ? Math.sin(t * 0.5) * 1.5 : Math.sin(t * 0.4) * 0.6;
    const bodyY = this.baseY + SD.body[1] + bob + breathe - this.crouch * 55;
    const pitch = Math.atan2((fy - by) / 2, 132) + this.swayZ * 0.004 - this.crouch * 0.12;
    const roll = Math.atan2((ly - ry) / 2, 116) - this.swayX * 0.004;
    _qb.setFromEuler(_e.set(-pitch, 0, roll));
    _bodyM.compose(_v.set(this.swayX, bodyY, this.swayZ), _qb, _one);
    this.setBone(SB.BODY, _bodyM, toppling);
    // village: rides the shell, slides with the stumble spring, gone when poured off
    _m.copy(_bodyM).multiply(_m2.makeTranslation(SD.vill[0] - SD.body[0], SD.vill[1] - SD.body[1] - Math.abs(this.slide) * 0.3, SD.vill[2] - SD.body[2] - this.slide * 2));
    if (!this.villageOn) _m.scale(_zero.set(1e-4, 1e-4, 1e-4));
    this.setBone(SB.VILL, _m, toppling);
    // tail
    _q.setFromEuler(_e.set(Math.sin(t * 0.6) * 0.08 - 0.05, Math.sin(t * 0.37) * 0.2, 0));
    _m.compose(_v.set(SD.tail[0] - SD.body[0], SD.tail[1] - SD.body[1], SD.tail[2] - SD.body[2]), _q, _one).premultiply(_bodyM);
    this.setBone(SB.TAIL, _m, toppling);
    // neck chain from the shoulders: pitch rel angles (negative = up), a slow look-around yaw
    const drink = this.crouch;
    const lying = this.mode === 'lie' ? 1 : this.mode === 'fall' ? Math.min(1, this.modeT / 20) : this.mode === 'rise' ? 1 - Math.min(1, this.modeT / 30) : 0;
    const look = Math.sin(t * 0.07 + this.seed) * 0.22 + Math.sin(t * 0.023) * 0.12;
    const rel0 = -0.7 + drink * 1.25 + this.neckJ * 0.25 + lying * (0.4 + Math.sin(t * 0.2) * 0.15);
    const rel1 = 0.45 + drink * 0.3 + this.neckJ * 0.35;
    const rel2 = 0.4 + drink * 0.2 - this.neckJ * 0.2;
    const relH = 0.15 + drink * 0.2 + Math.sin(t * 0.3) * 0.05;
    _v.set(SD.neck[0][0] - SD.body[0], SD.neck[0][1] - SD.body[1], SD.neck[0][2] - SD.body[2]).applyMatrix4(_bodyM);
    _q.copy(_qb).multiply(_q2.setFromAxisAngle(Y, look)).multiply(_q2.setFromAxisAngle(X, rel0));
    for (let i = 0; i < 4; i++) {
      if (i === 1) _q.multiply(_q2.setFromAxisAngle(X, rel1));
      else if (i === 2) _q.multiply(_q2.setFromAxisAngle(X, rel2));
      else if (i === 3) _q.multiply(_q2.setFromAxisAngle(X, relH));
      _m.compose(_v, _q, _one);
      this.setBone(SB.N0 + i, _m, toppling); // N0, N1, N2, HEAD are consecutive
      _v.add(_w.set(0, 0, SD.neckLen).applyQuaternion(_q));
    }
    // legs: hips ride the body, feet IK (the up side folds while falling)
    const C1 = C.upper, C2 = C.lower;
    const fallK = this.mode === 'fall' ? Math.min(1, this.modeT / 18) : this.mode === 'lie' ? 1 : this.mode === 'rise' ? 1 - smooth(this.modeT / (CREATURES.topple.rise * 0.8)) : 0;
    for (let leg = 0; leg < 4; leg++) {
      const [hx, hz] = SD.hips[leg];
      _h.set(hx, SD.hipY - SD.body[1], hz).applyMatrix4(_bodyM);
      _f.copy(fr[leg]);
      if (fallK > 0 && hx * this.fallX + hz * this.fallZ < 0) {
        // the legs on the high side lift and fold toward the belly
        _f.lerp(_hs.set(hx * 0.6, _h.y - 150, hz * 0.8), fallK * 0.8);
      }
      // two-bone IK
      _d.subVectors(_f, _h);
      const d = _d.length() || 1;
      _d.multiplyScalar(1 / d);
      const dc = Math.min(C1 + C2 - 0.5, Math.max(10, d));
      const ca = (C1 * C1 + dc * dc - C2 * C2) / (2 * C1 * dc);
      const sa = Math.sqrt(Math.max(0, 1 - ca * ca));
      const side = hx > 0 ? 1 : -1;
      _pole.set(side * 0.45, 0, hz > 0 ? 1 : -1);
      _pole.addScaledVector(_d, -_pole.dot(_d)).normalize();
      _k.copy(_h).addScaledVector(_d, C1 * ca).addScaledVector(_pole, C1 * sa);
      _w.subVectors(_k, _h).multiplyScalar(1 / C1);
      _q.setFromUnitVectors(DOWN, _w);
      _m.compose(_h, _q, _one);
      this.setBone(legBone(leg, 0), _m, toppling);
      _push.copy(_h).addScaledVector(_d, dc); // reachable foot point
      _w.subVectors(_push, _k).normalize();
      _q.setFromUnitVectors(DOWN, _w);
      _m.compose(_k, _q, _one);
      this.setBone(legBone(leg, 1), _m, toppling);
      _push.copy(_k).addScaledVector(_w, C2);
      const sw = this.feet[leg].t >= 0 ? Math.sin(Math.min(1, this.feet[leg].t / this.feet[leg].dur) * Math.PI) * 0.25 : 0;
      _q.setFromAxisAngle(X, -sw);
      _m.compose(_push, _q, _one);
      this.setBone(legBone(leg, 2), _m, toppling);
    }
    // culling spheres (root space): around the body (and its fall)
    this.bones[SB.BODY].matrix.decompose(_v, _q, _w);
    this.sphere.center.set(_v.x, _v.y - 90, _v.z);
    this.sphereLo.center.copy(this.sphere.center);
    // world centre (D01, distances)
    this.center.copy(_v).applyMatrix4(this.root.matrix);
  }

  private readonly footsRoot = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];

  private setBone(i: number, m: THREE.Matrix4, toppling: boolean): void {
    const b = this.bones[i].matrix;
    if (toppling) b.multiplyMatrices(this.topple, m);
    else b.copy(m);
  }

  // ─────────────────────────────── village ───────────────────────────────
  /** LOCAL world matrix of a village spot (x, z on the shell). */
  private villageMatrix(x: number, z: number, yaw: number, out: THREE.Matrix4): THREE.Matrix4 {
    this.boneWorld(SB.VILL, _m2);
    out.compose(_v.set(x - SD.vill[0], shellTop(x, z) - SD.vill[1], z - SD.vill[2]), _q.setFromAxisAngle(Y, yaw), _one);
    return out.premultiply(_m2);
  }

  private tiles(n: number): void {
    const D = this.ctx.damage;
    if (!D || !this.villageOn || this.dist > 3000) return;
    for (let i = 0; i < n; i++) {
      const h = HOUSES[i % HOUSES.length];
      this.villageMatrix(h[0], h[1], 0, _m);
      _v.set(0, 7, 0).applyMatrix4(_m);
      D.debris.burst(_v, { count: 3, size: 0.9, look: 'brick', color: 0xd8674f, velocity: _w.set(this.swayVX, 2, this.swayVZ), speed: 6 });
    }
  }

  /** The whole village pours off the shell: houses as D01 debris, people as C03 ragdolls, trees tumble (spread over
   *  ~12 fixed steps so the topple never makes a long task). */
  private pourVillage(): void {
    this.villageOn = false;
    this.pourI = this.dist > 4000 || !this.ctx.damage ? 16 : 0;
    this.groan(1);
  }

  private pourStep(): void {
    if (this.pourI < 0) return;
    const i = this.pourI++;
    const D = this.ctx.damage;
    const vx = this.fallWX * 18, vz = this.fallWZ * 18;
    if (i < 8 && D) {
      const h = HOUSES[i];
      this.villageMatrix(h[0], h[1], h[2], _m);
      _m.decompose(_v, _q, _w);
      _v.set(0, 2.5, 0).applyMatrix4(_m);
      D.debris.spawn({
        position: _v.clone(), quaternion: _q.clone(), half: new THREE.Vector3(h[3] / 2, 2.5, h[4] / 2), shape: 'box', look: 'brick', color: h[5],
        velocity: new THREE.Vector3(vx, -4, vz), angular: new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(1.5),
        mass: 6000, life: 90, settle: 'rubble',
      });
      _v.set(0, 7, 0).applyMatrix4(_m);
      D.debris.burst(_v, { count: 5, size: 1.4, look: 'brick', color: 0xd8674f, velocity: _w.set(vx, 0, vz), speed: 8 });
      return;
    }
    if (i < 16 && D) {
      const k = i - 8;
      this.villageMatrix(((k * 37) % 60) - 30, ((k * 53) % 120) - 60, 0, _m);
      _v.set(0, 6, 0).applyMatrix4(_m);
      D.debris.spawn({ position: _v.clone(), half: new THREE.Vector3(1.2, 6, 1.2), shape: 'cylinder', look: 'foliage', color: 0x4f9a5a, velocity: new THREE.Vector3(vx, -2, vz), angular: new THREE.Vector3(1, 0, 0.6), mass: 800, life: 60, settle: 'fade' });
      return;
    }
    if (i < 16) return;
    // people: 4 per step
    const R = this.ctx.ragdolls;
    for (let n = 0; n < 4 && this.people.length; n++) {
      const p = this.people.pop()!;
      if (R && p.visible && this.dist < 3000) {
        R.launch({
          look: p.appearance, from: { matrix: p.matrix },
          velocity: { x: this.fallWX * (10 + Math.random() * 8), y: 3 + Math.random() * 5, z: this.fallWZ * (10 + Math.random() * 8) },
          spin: { x: Math.random() * 4 - 2, y: Math.random() * 2, z: Math.random() * 4 - 2 }, source: 'blast', conscious: true,
        });
      }
      p.dispose();
    }
    if (!this.people.length) this.pourI = -1;
  }

  private restoreVillage(): void {
    this.villageOn = true;
    this.slide = this.slideV = 0;
  }

  private villagersPlay(clip: string): void {
    for (const p of this.people) p.play(clip, 0.25, 0.9 + Math.random() * 0.3, true);
  }

  private updatePeople(): void {
    const chars = this.ctx.characters;
    if (this.pourI >= 0) {
      // pouring off: the remaining villagers ride the tilting shell until their turn to fall
      for (let i = 0; i < this.people.length; i++) {
        const [x, z] = PEOPLE[i];
        this.people[i].setMatrix(this.villageMatrix(x, z, (i * 2.39) % (Math.PI * 2), _m));
      }
      return;
    }
    const want = !!chars && this.villageOn && this.ctx.quality.level !== 'low' && this.dist < CREATURES.strider.villageIn;
    if (!want) {
      if (this.people.length && (!this.villageOn || this.dist > CREATURES.strider.villageIn * 1.2 || !chars)) {
        for (const p of this.people) p.dispose();
        this.people.length = 0;
      }
      if (!this.people.length) return;
    }
    if (!this.people.length && chars) {
      const clips = ['idle', 'wave', 'phoneFilm', 'idle', 'cheer', 'dance', 'idle', 'march'];
      for (let i = 0; i < PEOPLE.length; i++) {
        const h = chars.create({ seed: this.seed * 101 + i, shadow: false, rubberneck: true, clip: clips[i % clips.length] });
        this.people.push(h);
      }
    }
    for (let i = 0; i < this.people.length; i++) {
      const [x, z] = PEOPLE[i];
      this.villageMatrix(x, z, (i * 2.39) % (Math.PI * 2), _m);
      this.people[i].setMatrix(_m);
    }
  }

  // ─────────────────────────────── frame ───────────────────────────────
  frame(_dt: number, cam: THREE.Vector3): void {
    const q = this.ctx.quality.current;
    const C = CREATURES.strider;
    this.dist = len3(cam.x - this.center.x, cam.y - this.center.y, cam.z - this.center.z);
    const lod = C.lodNear[this.ctx.quality.level] ?? 7000;
    const vis = this.dist < C.maxDist;
    this.root.visible = vis;
    this.near.visible = vis && this.dist < lod;
    this.far.visible = vis && !this.near.visible;
    this.near.castShadow = q.shadows && this.dist < 2500;
    // colliders near the player only
    const cIn = C.colliderIn;
    if (this.dist < cIn && !this.hasColliders) this.buildColliders();
    else if (this.dist > cIn * 1.2 && this.hasColliders) this.removeColliders();
    this.syncDamage();
    this.updatePeople();
    this.beam.frame(this.clock);
  }

  shift(dx: number, dz: number): void {
    this.px -= dx;
    this.pz -= dz;
    for (const f of this.feet) {
      for (const v of [f.plant, f.from, f.to, f.cur]) {
        v.x -= dx;
        v.z -= dz;
      }
    }
    if (this.goal) {
      this.goal.x -= dx;
      this.goal.z -= dz;
    }
    this.attacker.x -= dx;
    this.attacker.z -= dz;
    this.center.x -= dx;
    this.center.z -= dz;
    this.lantern.x -= dx;
    this.lantern.z -= dz;
    this.beam.shift(dx, dz);
    this.root.position.x -= dx;
    this.root.position.z -= dz;
    this.root.updateMatrix();
  }

  /** Aim point for homing planes: mid-height of the nearest front leg (LOCAL). */
  aimPoint(out: THREE.Vector3): THREE.Vector3 {
    this.boneWorld(legBone(0, 1), _m);
    return out.set(0, 0, 0).applyMatrix4(_m);
  }

  dispose(): void {
    for (const p of this.people) p.dispose();
    this.people.length = 0;
    this.beam.dispose();
    this.root.removeFromParent();
    this.skeleton.dispose();
    this.baseDispose();
  }
}

/** Cheap deterministic noise in [0, 1). */
function hashNoise(seed: number, t: number): number {
  const x = Math.sin(seed * 12.9898 + Math.floor(t) * 78.233) * 43758.5453;
  return x - Math.floor(x);
}
