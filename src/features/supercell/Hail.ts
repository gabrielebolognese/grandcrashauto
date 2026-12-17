import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { sharedStandard } from '../../core/materials';
import { setUpdateRange } from '../../core/nogc';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { CELL, RAMP } from '../../fx/textures';
import { fxKit, groundAt, waterAt } from '../meteors/util';
import { addIceGripLayer, removeIceGripLayer } from '../thinice/hook';
import { SC } from './config';
import type { Supercell } from './Storm';

/**
 * T4-N01 · Hail. Four layers:
 *  - visual stones: ONE instanced draw, SoA, falling in a box round the camera while it is under the core, wind-drifted,
 *    one bounce on the analytic ground, a short rest, then recycled (sizes by the hail stage).
 *  - logical impacts near the player: one ray each (own reusable Ray, ≤ SC.raysPerFrame): parked / traffic cars dent
 *    and wail, windows break, people get knocked, water splashes; the player's car takes dents (hundreds), cracked then
 *    shattered glass from golf balls up.
 *  - boulders: real Rapier ice balls (pool per tier, CCD) dropped round the player: D01 crush, a crater, an ice-shard
 *    burst, a thump, shake, now and then a slow-mo dip. Drawn as ONE instanced draw.
 *  - the hail carpet: a draped white grid round the player that whitens under the core (alpha builds / melts), heights
 *    rebuilt in ctx.tasks slices; tyres on it get SC.carpetGrip through the thin-ice grip layer.
 */

const STONE_GEO = new THREE.OctahedronGeometry(0.5, 0);
const BOULDER_GEO = new THREE.IcosahedronGeometry(0.5, 1);
const MAX_STONES = 3000;
const MAX_BOULDERS = 24;

interface Boulder {
  body: RAPIER_T.RigidBody | null;
  size: number;
  age: number;
  prevVy: number;
  hit: boolean;
  gy: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _lp = new THREE.Vector3();
const _bt = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector3;
const _bv = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector3;
const _br = { x: 0, y: 0, z: 0, w: 1 } as RAPIER_T.Rotation;
const DOWN = new THREE.Vector3(0, -1, 0);
const ZERO_V = new THREE.Vector3();

const rnd = (a: number, b: number): number => a + Math.random() * (b - a);
const lerpArr = (a: readonly number[], s: number): number => {
  const i = Math.max(0, Math.min(a.length - 1, Math.floor(s)));
  const j = Math.min(a.length - 1, i + 1);
  const f = Math.max(0, Math.min(1, s - i));
  return a[i] + (a[j] - a[i]) * f;
};

type CarLike = {
  dentBody?(lp: THREE.Vector3, dir: THREE.Vector3, strength: number): void;
  visual?: { dims: { halfExtents: THREE.Vector3; colliderOffset: THREE.Vector3 } } | null;
  damage?: { breakGlass?(level: 1 | 2, pos: THREE.Vector3): void };
  state?: { position: THREE.Vector3; quaternion: THREE.Quaternion; exploded?: boolean };
};

export class Hail {
  // ── visual stones (LOCAL SoA) ──
  private stones: THREE.InstancedMesh;
  private px = new Float32Array(MAX_STONES);
  private py = new Float32Array(MAX_STONES);
  private pz = new Float32Array(MAX_STONES);
  private vx = new Float32Array(MAX_STONES);
  private vy = new Float32Array(MAX_STONES);
  private vz = new Float32Array(MAX_STONES);
  private sz = new Float32Array(MAX_STONES);
  private gy = new Float32Array(MAX_STONES);
  private st = new Uint8Array(MAX_STONES); // 0 off, 1 falling, 2 bounced, 3 resting
  private rest = new Float32Array(MAX_STONES);
  private live = 0;
  private cap = MAX_STONES;
  // ── impacts ──
  private ray: RAPIER_T.Ray | null = null;
  private rayAcc = 0;
  private carAcc = 0;
  private sprayAcc = 0;
  private glassT = 0;
  private alarmT = 0;
  private splashT = 0;
  private panicT = 0;
  private trafficT = 0;
  private lampToast = false;
  // ── boulders ──
  private bMesh: THREE.InstancedMesh;
  private boulders: Boulder[] = [];
  private bCap = 8;
  private bT = 2;
  // ── carpet ──
  private carpet: THREE.Mesh;
  private cGeo: THREE.BufferGeometry;
  private cN = 48;
  private cAx = NaN;
  private cAz = NaN;
  private cAlpha = new Float32Array(64 * 64);
  private cTmp = new Float32Array(64 * 64);
  private cTick = 0;
  private cMax = 0;
  private cBuildRow = -1;
  private grip = (x: number, _y: number, z: number): number => this.gripAt(x, z);
  private gripOn = false;

  constructor(private readonly ctx: GameContext, private readonly sc: Supercell) {
    const ice = sharedStandard({ color: 0xe8f7ff, roughness: 0.12, metalness: 0.05, flatShading: true });
    this.stones = new THREE.InstancedMesh(STONE_GEO, ice, MAX_STONES);
    this.stones.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.stones.count = 0;
    const boulderMat = sharedStandard({ color: 0xd8f2ff, roughness: 0.22, metalness: 0.05, flatShading: true, emissive: 0x0b1a22 });
    this.bMesh = new THREE.InstancedMesh(BOULDER_GEO, boulderMat, MAX_BOULDERS);
    this.bMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.bMesh.count = 0;
    this.bMesh.castShadow = true;
    this.cGeo = new THREE.BufferGeometry();
    this.carpet = new THREE.Mesh(
      this.cGeo,
      new THREE.MeshStandardMaterial({ color: 0xf4fbff, roughness: 0.55, metalness: 0, vertexColors: true, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }),
    );
    this.carpet.receiveShadow = true;
    this.carpet.renderOrder = 1;
    for (const m of [this.stones, this.bMesh, this.carpet]) {
      m.frustumCulled = false;
      m.visible = false;
      m.userData.noOriginShift = true;
      m.userData.owner = 'supercell';
    }
    this.buildCarpetGeo();
  }

  init(): void {
    this.ctx.engine.scene.add(this.stones, this.bMesh, this.carpet);
    this.requality();
  }

  warmList(): { material: THREE.Material; instanced?: true; geometry?: THREE.BufferGeometry }[] {
    return [
      { material: this.stones.material as THREE.Material, instanced: true },
      { material: this.bMesh.material as THREE.Material, instanced: true },
      { material: this.carpet.material as THREE.Material, geometry: this.cGeo },
    ];
  }

  get boulderCount(): number {
    let n = 0;
    for (const b of this.boulders) if (b.body) n++;
    return n;
  }

  requality(): void {
    const q = this.ctx.quality;
    const lvl = q.level === 'low' ? 'low' : q.level === 'medium' ? 'medium' : 'high';
    this.cap = Math.min(MAX_STONES, Math.round((q.isMobile ? SC.hailCapPhone : SC.hailCap) * Math.max(0.25, q.current.particleScale ?? 1)));
    this.bCap = Math.min(MAX_BOULDERS, q.isMobile ? SC.boulderCaps.phone : SC.boulderCaps[lvl]);
    const n = Math.min(64, q.isMobile ? SC.carpetCells.low : SC.carpetCells[lvl]);
    if (n !== this.cN) {
      this.cN = n;
      this.buildCarpetGeo();
    }
  }

  // ─────────────────────────────── carpet ───────────────────────────────
  private buildCarpetGeo(): void {
    const n = this.cN;
    const pos = new Float32Array(n * n * 3);
    const col = new Float32Array(n * n * 4);
    const step = SC.carpetSize / (n - 1);
    for (let j = 0; j < n; j++)
      for (let i = 0; i < n; i++) {
        const k = (j * n + i) * 3;
        pos[k] = (i - (n - 1) / 2) * step;
        pos[k + 2] = (j - (n - 1) / 2) * step;
        const c = (j * n + i) * 4;
        col[c] = 0.94;
        col[c + 1] = 0.97;
        col[c + 2] = 1;
        col[c + 3] = 0;
      }
    const idx: number[] = [];
    for (let j = 0; j < n - 1; j++)
      for (let i = 0; i < n - 1; i++) {
        const a = j * n + i, b = a + n;
        idx.push(a, b, a + 1, a + 1, b, b + 1);
      }
    this.cGeo.dispose();
    const g = new THREE.BufferGeometry();
    g.setIndex(idx);
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(n * n * 3).fill(0).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 4).setUsage(THREE.DynamicDrawUsage));
    this.cGeo = g;
    this.carpet.geometry = g;
    this.cAlpha.fill(0);
    this.cAx = NaN;
    this.cMax = 0;
  }

  /** Grip multiplier at a LOCAL contact point (0 = not on the carpet). */
  private gripAt(x: number, z: number): number {
    if (!(this.cMax > 0.2) || !Number.isFinite(this.cAx)) return 0;
    const a = this.alphaAt(x, z);
    return a > 0.25 ? 1 - (1 - SC.carpetGrip) * Math.min(1, (a - 0.25) / 0.5) : 0;
  }

  alphaAt(x: number, z: number): number {
    if (!Number.isFinite(this.cAx)) return 0;
    const off = this.ctx.origin.offset;
    const n = this.cN;
    const step = SC.carpetSize / (n - 1);
    const fi = (x + off.x - this.cAx) / step + (n - 1) / 2;
    const fj = (z + off.z - this.cAz) / step + (n - 1) / 2;
    if (fi < 0 || fj < 0 || fi > n - 1 || fj > n - 1) return 0;
    return this.cAlpha[Math.round(fj) * n + Math.round(fi)];
  }

  private carpetUpdate(dt: number, px: number, pz: number): void {
    const { ctx } = this;
    const off = ctx.origin.offset;
    const n = this.cN;
    const step = SC.carpetSize / (n - 1);
    const snap = step * 8;
    const ax = Math.round((px + off.x) / snap) * snap, az = Math.round((pz + off.z) / snap) * snap;
    const under = this.sc.coreAt(px, pz) > 0.05;
    if (!Number.isFinite(this.cAx)) {
      if (!under) return;
      this.cAx = ax;
      this.cAz = az;
      this.cAlpha.fill(0);
      this.cBuildRow = 0;
    } else if (ax !== this.cAx || az !== this.cAz) {
      if (!under && this.cMax < 0.02) {
        this.cAx = NaN;
        this.carpet.visible = false;
        return;
      }
      // recentre: keep the snow that lies where the new grid overlaps the old one
      const di = Math.round((ax - this.cAx) / step), dj = Math.round((az - this.cAz) / step);
      this.cTmp.fill(0);
      for (let j = 0; j < n; j++) {
        const sj = j + dj;
        if (sj < 0 || sj >= n) continue;
        for (let i = 0; i < n; i++) {
          const si = i + di;
          if (si >= 0 && si < n) this.cTmp[j * n + i] = this.cAlpha[sj * n + si];
        }
      }
      this.cAlpha.set(this.cTmp.subarray(0, n * n));
      this.cAx = ax;
      this.cAz = az;
      this.cBuildRow = 0;
    }
    // heights: rebuilt a few rows per frame (ctx.tasks style slicing, inline: ≤ 4 rows)
    const pos = this.cGeo.getAttribute('position') as THREE.BufferAttribute;
    const pa = pos.array as Float32Array;
    if (this.cBuildRow >= 0) {
      const lx0 = this.cAx - off.x, lz0 = this.cAz - off.z;
      for (let r = 0; r < 4 && this.cBuildRow < n; r++, this.cBuildRow++) {
        const j = this.cBuildRow;
        for (let i = 0; i < n; i++) {
          const k = (j * n + i) * 3;
          pa[k + 1] = groundAt(ctx, lx0 + pa[k], lz0 + pa[k + 2]) + 0.14;
        }
      }
      pos.needsUpdate = true;
      if (this.cBuildRow >= n) this.cBuildRow = -1;
    }
    // accumulate / melt (4 Hz)
    this.cTick -= dt;
    if (this.cTick > 0) {
      this.carpet.position.set(this.cAx - off.x, 0, this.cAz - off.z);
      return;
    }
    const tick = 0.25 - this.cTick;
    this.cTick = 0.25;
    const col = this.cGeo.getAttribute('color') as THREE.BufferAttribute;
    const ca = col.array as Float32Array;
    const lx0 = this.cAx - off.x, lz0 = this.cAz - off.z;
    let max = 0;
    const building = this.cBuildRow >= 0;
    for (let j = 0; j < n; j++)
      for (let i = 0; i < n; i++) {
        const v = j * n + i;
        const k = v * 3;
        const c = this.sc.coreAt(lx0 + pa[k], lz0 + pa[k + 2]);
        let a = this.cAlpha[v];
        a = c > 0.05 ? Math.min(1, a + (c * tick) / SC.carpetBuild) : Math.max(0, a - tick / SC.carpetMelt);
        this.cAlpha[v] = a;
        if (a > max) max = a;
        // rows still waiting for their heights stay clear (no snow floating at the old height)
        ca[v * 4 + 3] = building && j >= this.cBuildRow ? 0 : Math.min(0.92, a * 1.1);
      }
    col.needsUpdate = true;
    this.cMax = max;
    this.carpet.visible = max > 0.01;
    this.carpet.position.set(this.cAx - off.x, 0, this.cAz - off.z);
    if (max > 0.2 && !this.gripOn) {
      addIceGripLayer(this.grip);
      this.gripOn = true;
    } else if (max <= 0.2 && this.gripOn) {
      removeIceGripLayer(this.grip);
      this.gripOn = false;
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** No storm: let the stones settle out, the carpet melt, the boulders live out their life. */
  idle(dt: number): void {
    if (this.live > 0) this.stonesUpdate(dt, 0, 0);
    if (Number.isFinite(this.cAx)) {
      const me = playerPose(this.ctx);
      this.carpetUpdate(dt, me.position.x, me.position.z);
      this.tyreSpray(dt, me.position, me.velocity);
    }
    if (this.boulders.length) this.bouldersDraw(dt);
  }

  update(dt: number): void {
    const { ctx } = this;
    const cam = ctx.engine.camera.position;
    const camCore = this.sc.coreAt(cam.x, cam.z);
    const camStage = this.sc.stageAt(cam.x, cam.z);
    this.stonesUpdate(dt, camCore, camStage);
    const me = playerPose(ctx);
    const p = me.position;
    const core = this.sc.coreAt(p.x, p.z);
    const stage = this.sc.stageAt(p.x, p.z);
    this.carpetUpdate(dt, p.x, p.z);
    this.tyreSpray(dt, p, me.velocity);
    if (core > 0.05 && stage >= 0 && ctx.game.state === 'driving' && !this.sc.ride.busy) {
      try {
        this.impacts(dt, p, me.velocity, core, stage);
        this.panic(dt, p, core, stage);
        this.carHits(dt, core, stage);
        this.boulderDrops(dt, p, me.velocity, core, stage);
      } catch (err) {
        reportError('[supercell] hail impacts failed', err);
      }
    }
    this.bouldersDraw(dt);
  }

  private stonesUpdate(dt: number, density: number, stage: number): void {
    const { ctx } = this;
    const cam = ctx.engine.camera.position;
    const want = stage < 0 ? 0 : Math.floor(this.cap * Math.min(1, density * 1.3));
    const term = lerpArr(SC.hailSpeed, Math.max(0, stage));
    const size = lerpArr(SC.hailSize, Math.max(0, stage));
    const w = ctx.env.wind;
    const wx = w ? w.x * 0.4 : 0, wz = w ? w.z * 0.4 : 0;
    const box = SC.hailBox;
    let spawnBudget = 60;
    const arr = this.stones.instanceMatrix.array as Float32Array;
    let n = 0;
    let alive = 0;
    const lim = Math.max(this.live, want);
    for (let i = 0; i < lim && i < this.cap; i++) {
      let s = this.st[i];
      if (s === 0) {
        if (alive >= want || spawnBudget <= 0) continue;
        spawnBudget--;
        this.spawnStone(i, cam, box, term, size, wx, wz);
        s = 1;
      }
      // fell out of the box (the camera drove on): recycle at the top
      if (Math.abs(this.px[i] - cam.x) > box * 1.15 || Math.abs(this.pz[i] - cam.z) > box * 1.15) {
        if (alive < want && spawnBudget > 0) {
          spawnBudget--;
          this.spawnStone(i, cam, box, term, size, wx, wz);
          s = 1;
        } else {
          this.st[i] = 0;
          continue;
        }
      }
      if (s === 3) {
        this.rest[i] -= dt;
        if (this.rest[i] <= 0) {
          if (alive < want && spawnBudget > 0) {
            spawnBudget--;
            this.spawnStone(i, cam, box, term, size, wx, wz);
          } else {
            this.st[i] = 0;
            continue;
          }
        }
      } else {
        this.vy[i] -= 9.81 * dt * (s === 2 ? 1 : 0.2);
        if (s === 1 && this.vy[i] < -term) this.vy[i] = -term;
        this.px[i] += this.vx[i] * dt;
        this.py[i] += this.vy[i] * dt;
        this.pz[i] += this.vz[i] * dt;
        if (this.py[i] <= this.gy[i]) {
          this.py[i] = this.gy[i];
          if (s === 1) {
            this.st[i] = 2;
            this.vy[i] = Math.min(9, -this.vy[i] * 0.28);
            this.vx[i] = rnd(-2, 2);
            this.vz[i] = rnd(-2, 2);
          } else {
            this.st[i] = 3;
            this.rest[i] = rnd(0.8, 2.2);
          }
        }
      }
      alive++;
      // matrix: falling stones stretch along their fall (a streak), resting ones squat
      const sc = this.sz[i];
      const st2 = this.st[i];
      // falling: a motion streak ~ 1.4 frames of travel (reads as hail on a GPU at 60 fps, not as floating dots)
      const sy = st2 === 1 ? Math.max(sc * 1.9, -this.vy[i] * 0.022) : st2 === 3 ? sc * Math.max(0.2, this.rest[i] * 0.4) : sc;
      const sxz = st2 === 3 ? sc * Math.max(0.2, this.rest[i] * 0.45) : sc;
      const o = n * 16;
      arr[o] = sxz; arr[o + 1] = 0; arr[o + 2] = 0; arr[o + 3] = 0;
      arr[o + 4] = 0; arr[o + 5] = sy; arr[o + 6] = 0; arr[o + 7] = 0;
      arr[o + 8] = 0; arr[o + 9] = 0; arr[o + 10] = sxz; arr[o + 11] = 0;
      arr[o + 12] = this.px[i]; arr[o + 13] = this.py[i] + sy * 0.4; arr[o + 14] = this.pz[i]; arr[o + 15] = 1;
      n++;
    }
    // compact the live range (the tail of switched-off stones)
    let last = Math.min(this.cap, lim) - 1;
    while (last >= 0 && this.st[last] === 0) last--;
    this.live = last + 1;
    this.stones.count = n;
    this.stones.visible = n > 0;
    if (n > 0) {
      setUpdateRange(this.stones.instanceMatrix, n * 16);
      this.stones.instanceMatrix.needsUpdate = true;
    }
  }

  private spawnStone(i: number, cam: THREE.Vector3, box: number, term: number, size: number, wx: number, wz: number): void {
    // 55 % within ~35 m of the camera (that is the hail you see), the rest fill the box
    let x: number, z: number;
    if (Math.random() < 0.55) {
      const a = Math.random() * Math.PI * 2, r = 3 + Math.random() * Math.random() * 40;
      x = cam.x + Math.sin(a) * r;
      z = cam.z + Math.cos(a) * r;
    } else {
      x = cam.x + rnd(-box, box);
      z = cam.z + rnd(-box, box);
    }
    const g = groundAt(this.ctx, x, z);
    const wat = waterAt(this.ctx, x, z);
    this.gy[i] = wat !== null && wat > g ? wat : g;
    this.px[i] = x;
    this.pz[i] = z;
    this.py[i] = Math.max(this.gy[i] + 4, cam.y + rnd(-10, 70));
    this.vx[i] = wx + rnd(-1.5, 1.5);
    this.vz[i] = wz + rnd(-1.5, 1.5);
    this.vy[i] = -term * rnd(0.8, 1);
    this.sz[i] = size * rnd(0.6, 1.4);
    this.st[i] = 1;
    this.rest[i] = 0;
  }

  /** Stop the falling (storm gone): stones already down rest, the rest switch off. */
  stopFalling(): void {
    for (let i = 0; i < this.live; i++) if (this.st[i] === 1 || this.st[i] === 2) this.st[i] = 0;
  }

  reset(): void {
    this.st.fill(0);
    this.live = 0;
    this.stones.count = 0;
    this.stones.visible = false;
  }

  // ─────────────────────────────── logical impacts ───────────────────────────────
  private impacts(dt: number, p: THREE.Vector3, vel: THREE.Vector3, core: number, stage: number): void {
    const { ctx } = this;
    const si = Math.min(3, Math.floor(stage + 0.001));
    const area = Math.PI * SC.hailRadius * SC.hailRadius;
    this.rayAcc = Math.min(SC.raysPerFrame * 2, this.rayAcc + lerpArr(SC.hailRate, stage) * (area / 100) * core * dt);
    this.glassT -= dt;
    this.alarmT -= dt;
    this.splashT -= dt;
    let rays = Math.min(SC.raysPerFrame, Math.floor(this.rayAcc));
    if (rays <= 0) return;
    this.rayAcc -= rays;
    const world = ctx.physics.world;
    if (!this.ray) this.ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
    const ray = this.ray;
    const filter = groups(G.ALL, G.WORLD | G.PARKED | G.NPC | G.PROP | G.PLANE);
    const kit = fxKit(ctx);
    while (rays-- > 0) {
      const a = Math.random() * Math.PI * 2, r = Math.sqrt(Math.random()) * SC.hailRadius;
      const x = p.x + vel.x * 0.6 + Math.sin(a) * r, z = p.z + vel.z * 0.6 + Math.cos(a) * r;
      ray.origin.x = x;
      ray.origin.y = p.y + 60;
      ray.origin.z = z;
      const hit = world.castRay(ray, 140, true, undefined, filter);
      if (!hit) continue;
      const y = p.y + 60 - hit.timeOfImpact;
      _p.set(x, y, z);
      const tag = ctx.physics.tagOf(hit.collider.handle);
      const kind = tag?.kind;
      if (kind === 'parkedCar') {
        if (si >= 1) ctx.damage?.apply({ position: _p, radius: 0.5, impulse: 2 + si * 3, kind: 'impact', damage: 4 + si * 6, push: false, source: 'supercell.hail' });
        if (si >= 1 && kit && Math.random() < SC.headlightPop[si] * 0.25) this.lampPop(kit, _p, 0.5);
        if (si >= 1 && this.alarmT <= 0) {
          this.alarmT = 2.5;
          ctx.events.emit('shockwave.alarm', { position: _p });
          ctx.events.emit('lightning.sfx', { kind: 'alarm', position: _p, radius: 40 });
        }
        this.sc.sound.hit(si, 1, _p);
      } else if (kind === 'building') {
        if (si >= 1 && this.glassT <= 0) {
          this.glassT = 0.25;
          ctx.glass?.shatterAt(_p, 1.2 + si * 0.4);
        }
        if (si >= 1 && kit) this.roofTiles(kit, x, y, z, si);
        this.sc.sound.hit(si, 0, _p);
      } else if (kind === 'npc') {
        if (si >= 2) ctx.damage?.apply({ position: _p, radius: 0.8, impulse: 4 + si * 2, kind: 'impact', damage: 6, source: 'supercell.hail' });
      } else if (kind === 'plane') {
        ctx.damage?.apply({ position: _p, radius: 0.6, impulse: 2, kind: 'impact', damage: 3 + si * 5, push: false, source: 'supercell.hail' });
        this.sc.sound.hit(si, 1, _p);
      } else {
        const wat = waterAt(ctx, x, z);
        if (wat !== null && wat >= y - 0.3) {
          if (kit && this.splashT <= 0) {
            this.splashT = 0.03;
            this.chips(kit, x, wat, z, 0.7, 0.8, 0.85, 1 + si);
          }
          continue;
        }
        this.sc.sound.hit(si, 0, _p);
      }
      if (kit) this.chips(kit, x, y, z, 0.95, 0.98, 1, 1 + si);
    }
  }

  /** Golf ball hail and up: people run for cover (C04 panic waves round you), traffic swerves and stops (baseball+). */
  private panic(dt: number, p: THREE.Vector3, core: number, stage: number): void {
    if (stage < 0.8) return;
    const { ctx } = this;
    this.panicT -= dt * core;
    if (this.panicT <= 0) {
      this.panicT = SC.panicEvery * rnd(0.7, 1.3);
      const k = Math.min(1, stage / 3);
      const r = SC.panicR[0] + (SC.panicR[1] - SC.panicR[0]) * k;
      // from a random spot near you: they scatter every way, toward doorways and under awnings
      const a = Math.random() * Math.PI * 2, d = rnd(0, 45);
      _c.set(p.x + Math.sin(a) * d, p.y, p.z + Math.cos(a) * d);
      try {
        ctx.npcs.scare?.(_c, r);
      } catch (err) {
        reportError('[supercell] hail panic failed', err);
      }
    }
    if (stage >= 1.8) {
      this.trafficT -= dt * core;
      if (this.trafficT <= 0) {
        this.trafficT = rnd(4, 7);
        try {
          ctx.features.traffic?.panic(p, 70 + 30 * stage);
        } catch (err) {
          reportError('[supercell] hail traffic panic failed', err);
        }
      }
    }
  }

  /** A stone on a roof: tile chips (terracotta / slate, by the house) skitter off and fall to the street. */
  private roofTiles(kit: NonNullable<ReturnType<typeof fxKit>>, x: number, y: number, z: number, si: number): void {
    const h = Math.abs(Math.sin(Math.floor(x / 12) * 12.9898 + Math.floor(z / 12) * 78.233)) % 1;
    const slate = h < 0.35;
    const r = slate ? 0.34 : 0.74, g = slate ? 0.36 : 0.36, b = slate ? 0.42 : 0.24;
    const gy = groundAt(this.ctx, x, z);
    const n = Math.round(SC.roofChips * (si + 1) * Math.min(1, kit.q + 0.3));
    for (let k = 0; k < n; k++) {
      const sp = kit.s.reset();
      const a = Math.random() * Math.PI * 2, s0 = rnd(1.5, 3 + si * 1.5);
      sp.x = x;
      sp.y = y + 0.1;
      sp.z = z;
      sp.vx = Math.sin(a) * s0;
      sp.vy = rnd(2.5, 4 + si * 1.5);
      sp.vz = Math.cos(a) * s0;
      sp.ay = -9.8;
      sp.drag = 0.05;
      sp.life = Math.min(4, 0.8 + Math.sqrt(Math.max(0, y - gy) / 4.9) * 0.9);
      sp.size0 = rnd(0.14, 0.22) + si * 0.06;
      sp.size1 = sp.size0 * 0.9;
      sp.rot = Math.random() * 6.28;
      sp.spin = rnd(-12, 12);
      sp.cell = CELL.CHIP;
      sp.ramp = RAMP.SOLID;
      const v = rnd(0.8, 1.1);
      sp.tint(r * v, g * v, b * v, 1);
      sp.floor = gy;
      kit.main.emit(sp, kit.time);
    }
  }

  /** A lamp bursts: glass glitter, a spark and a pop (LOCAL point, size 0.5 parked … 1 your own). */
  private lampPop(kit: NonNullable<ReturnType<typeof fxKit>>, p: THREE.Vector3, size: number): void {
    const n = Math.round(10 * size * Math.min(1, kit.q + 0.3));
    for (let k = 0; k < n; k++) {
      const sp = kit.s.reset();
      sp.x = p.x;
      sp.y = p.y;
      sp.z = p.z;
      sp.vx = rnd(-3, 3);
      sp.vy = rnd(1, 4);
      sp.vz = rnd(-3, 3);
      sp.ay = -9.8;
      sp.life = rnd(0.4, 0.9);
      sp.size0 = rnd(0.05, 0.1);
      sp.size1 = 0.03;
      sp.rot = Math.random() * 6.28;
      sp.spin = rnd(-10, 10);
      sp.cell = k < 3 ? CELL.SPARK : CELL.SHARD;
      sp.ramp = k < 3 ? RAMP.SPARK : RAMP.GLASS;
      sp.tint(1, 0.97, 0.88, 1);
      sp.floor = p.y - 0.8;
      kit.main.emit(sp, kit.time);
    }
    this.ctx.events.emit('lightning.sfx', { kind: 'zap', position: p, radius: 0.15 * size });
  }

  /** Your lamps after a reset / the ride's repair. */
  fixLamps(): void {
    const hl = (this.ctx.vehicle as unknown as { headlights?: { broken?: boolean[] } | null }).headlights;
    if (hl?.broken) hl.broken[0] = hl.broken[1] = false;
  }

  /** Driving through the hail carpet: rooster tails of ice behind the car. */
  private tyreSpray(dt: number, p: THREE.Vector3, vel: THREE.Vector3): void {
    if (this.cMax < 0.3 || this.ctx.game.mode !== 'car') return;
    const sp2 = vel.x * vel.x + vel.z * vel.z;
    if (sp2 < 25) return;
    const a = this.alphaAt(p.x, p.z);
    if (a < 0.35) return;
    const kit = fxKit(this.ctx);
    if (!kit) return;
    const speed = Math.sqrt(sp2);
    this.sprayAcc = Math.min(30, this.sprayAcc + speed * 1.6 * a * kit.q * dt);
    const ux = vel.x / speed, uz = vel.z / speed;
    const gy = groundAt(this.ctx, p.x, p.z);
    while (this.sprayAcc >= 1) {
      this.sprayAcc -= 1;
      const side = Math.random() < 0.5 ? -1 : 1;
      const s = kit.s.reset();
      s.x = p.x - ux * 2.2 - uz * side * 0.8;
      s.y = gy + 0.25;
      s.z = p.z - uz * 2.2 + ux * side * 0.8;
      s.vx = -ux * speed * rnd(0.15, 0.35) - uz * side * rnd(0.5, 2);
      s.vy = rnd(2, 5) + speed * 0.08;
      s.vz = -uz * speed * rnd(0.15, 0.35) + ux * side * rnd(0.5, 2);
      s.ay = -9.8;
      s.drag = 0.2;
      s.life = rnd(0.5, 0.9);
      s.size0 = rnd(0.12, 0.25);
      s.size1 = rnd(0.5, 0.9);
      s.cell = CELL.WISP;
      s.ramp = RAMP.VAPOR;
      s.tint(0.93, 0.97, 1, 0.85);
      s.floor = gy;
      kit.main.emit(s, kit.time);
    }
  }

  /** A few ice chips / droplets at a hit (main pool, no draw calls). */
  private chips(kit: NonNullable<ReturnType<typeof fxKit>>, x: number, y: number, z: number, r: number, g: number, b: number, n: number): void {
    for (let k = 0; k < n; k++) {
      const sp = kit.s.reset();
      sp.x = x;
      sp.y = y + 0.05;
      sp.z = z;
      sp.vx = rnd(-2, 2);
      sp.vy = rnd(1.5, 4);
      sp.vz = rnd(-2, 2);
      sp.ay = -9.8;
      sp.life = rnd(0.25, 0.5);
      sp.size0 = 0.08;
      sp.size1 = 0.04;
      sp.cell = CELL.WISP;
      sp.ramp = RAMP.VAPOR;
      sp.tint(r, g, b, 0.9);
      sp.floor = y;
      kit.main.emit(sp, kit.time);
    }
  }

  /** The player's car: dents everywhere on the top, cracked then shattered glass, the camera feels the big ones. */
  private carHits(dt: number, core: number, stage: number): void {
    const { ctx } = this;
    if (ctx.game.mode !== 'car' || !ctx.vehicle.chassis) return;
    const v = ctx.vehicle as unknown as CarLike;
    const dims = v.visual?.dims;
    const st = v.state;
    if (!dims || !st || st.exploded) return;
    const si = Math.min(3, Math.floor(stage + 0.001));
    this.carAcc = Math.min(6, this.carAcc + lerpArr(SC.carHits, stage) * core * dt);
    while (this.carAcc >= 1) {
      this.carAcc -= 1;
      const he = dims.halfExtents, co = dims.colliderOffset;
      _lp.set(co.x + rnd(-0.85, 0.85) * he.x, co.y + he.y * rnd(0.55, 1), co.z + rnd(-0.9, 0.9) * he.z);
      v.dentBody?.(_lp, DOWN, lerpArr(SC.dent, stage) * rnd(0.6, 1.3));
      _c.copy(_lp).applyQuaternion(st.quaternion).add(st.position);
      this.sc.sound.hit(si, 1, _c);
      // a stone on the nose: a headlight pops (that side goes dark until R / a repair)
      if (_lp.z > co.z + he.z * 0.55 && Math.random() < SC.headlightPop[si]) this.popHeadlight(_lp.x > co.x ? 0 : 1, he, co, st);
      if (si >= 1 && Math.random() < SC.crackChance * si) {
        _d.set(co.x, co.y + he.y * 0.7, co.z + he.z * 0.45).applyQuaternion(st.quaternion).add(st.position);
        v.damage?.breakGlass?.(si >= 2 && Math.random() < SC.shatterChance * 6 ? 2 : 1, _d);
      }
      if (si >= 2) ctx.cameraRig.shake(0.04 * si, 0.12);
    }
  }

  private popHeadlight(side: number, he: THREE.Vector3, co: THREE.Vector3, st: NonNullable<CarLike['state']>): void {
    const { ctx } = this;
    const hl = (ctx.vehicle as unknown as { headlights?: { broken?: boolean[] } | null }).headlights;
    if (!hl?.broken || hl.broken[side]) return;
    hl.broken[side] = true;
    const H = CONFIG.vehicle.headlights;
    _d.set((side === 0 ? 1 : -1) * H.spread, H.height, co.z + he.z - H.inset).applyQuaternion(st.quaternion).add(st.position);
    const kit = fxKit(ctx);
    if (kit) this.lampPop(kit, _d, 1);
    if (!this.lampToast) {
      this.lampToast = true;
      ctx.events.emit('toast', { text: '💡 Pop! The hail smashed a headlight', ms: 1600 });
    }
  }

  // ─────────────────────────────── boulders ───────────────────────────────
  private boulderDrops(dt: number, p: THREE.Vector3, vel: THREE.Vector3, core: number, stage: number): void {
    const cfg = this.sc.cfg();
    const forced = this.sc.hailForced === 3;
    if (stage < 2.6 || (!forced && cfg.boulder <= 0)) return;
    this.bT -= dt * core;
    if (this.bT > 0) return;
    this.bT = SC.boulderEvery * rnd(0.6, 1.4);
    const size = (cfg.boulder > 0 ? cfg.boulder : 1.1) * rnd(0.6, 1);
    // ahead of you (where you look), sometimes right on top
    const a = Math.random() * Math.PI * 2, r = Math.random() < 0.2 ? rnd(0, 8) : rnd(10, 90);
    const x = p.x + vel.x * 3 + Math.sin(a) * r, z = p.z + vel.z * 3 + Math.cos(a) * r;
    this.dropBoulder(x, z, size);
  }

  /** One real ice boulder (LOCAL x/z), diameter `size`. */
  dropBoulder(x: number, z: number, size: number): boolean {
    const { ctx } = this;
    const world = ctx.physics.world;
    let slot = this.boulders.find((b) => !b.body);
    if (!slot) {
      if (this.boulders.length < this.bCap) {
        slot = { body: null, size: 1, age: 0, prevVy: 0, hit: false, gy: 0 };
        this.boulders.push(slot);
      } else {
        // the oldest goes
        let old = this.boulders[0];
        for (const b of this.boulders) if (b.age > old.age) old = b;
        this.removeBoulder(old);
        slot = old;
      }
    }
    const g = groundAt(ctx, x, z);
    const w = ctx.env.wind;
    const r = size / 2;
    try {
      const desc = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(x, g + SC.boulderHeight, z)
        .setLinvel(w ? w.x * 0.5 : 0, -55, w ? w.z * 0.5 : 0)
        .setAngvel({ x: rnd(-2, 2), y: rnd(-2, 2), z: rnd(-2, 2) })
        .setCcdEnabled(true);
      const body = world.createRigidBody(desc);
      const col = world.createCollider(
        RAPIER.ColliderDesc.ball(r).setDensity(900).setFriction(0.5).setRestitution(0.12)
          .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.DEBRIS | G.PLANE | G.NPC)),
        body,
      );
      ctx.physics.tag(col, { kind: 'debris', material: 'rock' });
      slot.body = body;
      slot.size = size;
      slot.age = 0;
      slot.prevVy = -55;
      slot.hit = false;
      slot.gy = g;
      const s = slot;
      ctx.physicsBudget.track(body, {
        owner: 'supercell',
        priority: 1,
        onRemove: () => {
          s.body = null;
        },
      });
      return true;
    } catch (err) {
      reportError('[supercell] boulder failed', err);
      return false;
    }
  }

  private removeBoulder(b: Boulder): void {
    const body = b.body;
    b.body = null;
    if (body) this.ctx.physics.removeBody(body);
  }

  /** Fixed step: boulder impacts (a sudden stop or the ground). */
  postStep(dt: number): void {
    const { ctx } = this;
    for (const b of this.boulders) {
      const body = b.body;
      if (!body) continue;
      if (!ctx.physics.world.bodies.contains(body.handle)) {
        b.body = null;
        continue;
      }
      b.age += dt;
      if (b.age > SC.boulderLife) {
        this.removeBoulder(b);
        continue;
      }
      if (b.hit) continue;
      const v = body.linvel(_bv);
      const t = body.translation(_bt);
      const r = b.size / 2;
      if ((b.prevVy < -15 && v.y - b.prevVy > 12) || t.y - r <= b.gy + 0.4) {
        b.hit = true;
        _p.set(t.x, t.y - r * 0.6, t.z);
        this.boulderImpact(_p, b, -b.prevVy);
      }
      b.prevVy = v.y;
    }
  }

  private boulderImpact(p: THREE.Vector3, b: Boulder, speed: number): void {
    const { ctx } = this;
    const size = b.size;
    try {
      ctx.damage?.apply({ position: p, radius: size * 1.9, impulse: 12 + size * 14, kind: 'crush', damage: 160 * size * Math.min(1.5, speed / 50), source: 'supercell.boulder', velocity: ZERO_V });
      const onGround = p.y - b.gy < 1.6;
      if (onGround) ctx.craters?.add({ position: _c.set(p.x, b.gy, p.z), radius: 1.5 * size, kind: 'crater', source: 'supercell.hail', cut: false });
      ctx.glass?.shardBurst(p, size * 2.2, 0xd8f2ff);
      const kit = fxKit(ctx);
      if (kit) {
        this.chips(kit, p.x, p.y, p.z, 0.92, 0.97, 1, 14);
        // a puff of pulverised ice
        const sp = kit.s.reset();
        sp.x = p.x;
        sp.y = p.y + 0.4;
        sp.z = p.z;
        sp.vy = 2;
        sp.life = 1.4;
        sp.size0 = size * 1.5;
        sp.size1 = size * 5;
        sp.cell = CELL.BILLOW;
        sp.ramp = RAMP.VAPOR;
        sp.tint(0.9, 0.95, 1, 0.7);
        kit.main.emit(sp, kit.time);
      }
      const cam = ctx.engine.camera.position;
      const d = cam.distanceTo(p);
      if (d < 160) ctx.cameraRig.shake(0.7 * (1 - d / 160) * Math.min(1.4, size), 0.45);
      this.sc.sound.thump(p, size, d);
      const me = playerPose(ctx);
      if (me.position.distanceTo(p) < 60 && Math.random() < 1 / SC.boulderSlowmo) this.sc.ride.slowmo(0.4);
      this.sc.emit('boulder', p);
    } catch (err) {
      reportError('[supercell] boulder impact failed', err);
    }
  }

  private bouldersDraw(_dt: number): void {
    let n = 0;
    const bodies = this.ctx.physics.world.bodies;
    for (const b of this.boulders) {
      const body = b.body;
      if (!body || !bodies.contains(body.handle)) continue;
      const t = body.translation(_bt);
      const q = body.rotation(_br);
      const life = SC.boulderLife - b.age;
      const s = b.size * (life < 1 ? Math.max(0.05, life) : 1);
      _m.compose(_p.set(t.x, t.y, t.z), _q.set(q.x, q.y, q.z, q.w), _s.set(s, s * 0.92, s));
      this.bMesh.setMatrixAt(n++, _m);
    }
    this.bMesh.count = n;
    this.bMesh.visible = n > 0;
    if (n > 0) {
      setUpdateRange(this.bMesh.instanceMatrix, n * 16);
      this.bMesh.instanceMatrix.needsUpdate = true;
    }
  }

  /** `cleanup` / god "Clean up world": boulders go. */
  cleanup(): void {
    for (const b of this.boulders) this.removeBoulder(b);
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.live; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
  }

  dispose(): void {
    this.cleanup();
    if (this.gripOn) removeIceGripLayer(this.grip);
    this.gripOn = false;
    for (const m of [this.stones, this.bMesh, this.carpet]) m.removeFromParent();
    this.stones.dispose();
    this.bMesh.dispose();
    this.cGeo.dispose();
    (this.carpet.material as THREE.Material).dispose();
  }
}
