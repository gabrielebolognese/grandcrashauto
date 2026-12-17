import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { len3 } from '../../core/math';
import { G as GR, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { createCrystalMaterial } from '../../terrain/material';
import { pushPrism, soupGeometry, type PrismSoup } from '../../terrain/models/crystalPrism';
import { CFG } from './config';
import type { CrystalSound } from './sound';

/**
 * B13 · the shard rain: ONE instanced pool (≤ 600, by quality) of glittering crystal shards and big chunks. A burst
 * takes crystal segments (LOCAL a → b, radius: the prisms of a shattered giant / arch), seeds shards along them with
 * outward + blow velocities (they fall for ~6 s over ~200 m, spinning, glinting in the sun: the crystal material),
 * 3–5 big chunks per prism (scripted ballistic fall, a D01 crush where they land), then every shard lies on the
 * ground as the glitter carpet for 60 s (shrinking away the last 4 s). Every 40 landings = a D01 'impact' (radius 6)
 * where the shard came down: cars under the rain get dented / shredded. B13-b: the biggest chunks of a burst near the
 * player (≤ 4) are REAL bodies (convex hulls of the same pentagonal prism, state BODY): they tumble, crush what they
 * hit, roll down the slopes and block the road; after ~9 s they set into the ground (body → Fixed: still a collider,
 * no dynamic body) until their glitter fades; a car at ≥ 14 m/s or a blast bursts one into shards. Ground under a
 * burst = a 5 × 5 sample grid (25 queries per burst), the landing height per shard predicted at spawn.
 * Positions LOCAL (mesh flagged noOriginShift, the data shifted on originShift).
 */

const FREE = 0;
const FALL = 1;
const LAND = 2;
const BODY = 3;
const G = 9.81;
const SR = 0.12; // shard geometry radius at scale 1 (length ≈ 1 m)
const COLORS = [0x5ff0ff, 0xff4fd8, 0x8a5aff, 0xf0f6ff, 0x7ad8ff, 0xff8ae8, 0xb8f8ff];
const GRID = 5;

interface Burst {
  cx: number;
  cz: number;
  R: number;
  grid: Float32Array;
  landed: number;
  /** a sound / fx anchor this frame (landing tinkles) */
  tx: number;
  tz: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _e = new THREE.Euler();
const _c = new THREE.Color();
const _h = new THREE.Vector3();
const _d = new THREE.Vector3();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _lv = { x: 0, y: 0, z: 0 };
const _wq = new THREE.Quaternion();
/** The shard geometry's hull at scale 1 (5 foot points, 5 shoulder points, the tip): see the constructor's pushPrism. */
const HULL: number[] = [];
for (let i = 0; i < 5; i++) {
  const a = (i / 5) * Math.PI * 2;
  HULL.push(Math.sin(a) * SR, -0.5, Math.cos(a) * SR);
  HULL.push(Math.sin(a) * SR * 0.8, 0.22, Math.cos(a) * SR * 0.8);
}
HULL.push(0, 0.484, 0);

/** A big chunk with a real Rapier body (B13-b). */
interface ChunkBody {
  slot: number;
  body: RAPIER.RigidBody;
  age: number;
  /** speed last frame (m/s): a sudden drop = an impact */
  v: number;
  hits: number;
  set: boolean;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
}

export class ShardRain {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.MeshStandardMaterial;
  readonly cap: number;
  private st: Uint8Array;
  private big: Uint8Array;
  private bi: Uint8Array;
  private px: Float64Array;
  private py: Float64Array;
  private pz: Float64Array;
  private vx: Float32Array;
  private vy: Float32Array;
  private vz: Float32Array;
  private ax: Float32Array;
  private ay: Float32Array;
  private az: Float32Array;
  private w: Float32Array;
  private ang: Float32Array;
  private sr: Float32Array;
  private sl: Float32Array;
  private gy: Float32Array;
  private age: Float32Array;
  private hi = 0;
  private lastSlot = -1;
  private cursor = 0;
  private bursts: Burst[] = [];
  private burstN = 0;
  private dirty = false;
  /** B13-b: body-backed chunks, the slot → record index (-1) map, queued shatters (never inside a physics callback). */
  private chunkBodies: ChunkBody[] = [];
  private bodyOf: Int8Array;
  private toShatter: number[] = [];
  private cand: number[] = [];
  stats = { live: 0, falling: 0, bursts: 0, hits: 0, chunks: 0, bodies: 0, bodyChunks: 0, chunkShatters: 0 };

  constructor(private ctx: GameContext, private sound: CrystalSound) {
    const lvl = ctx.quality.level;
    this.cap = CFG.shards.max[lvl] ?? CFG.shards.max.medium ?? 400;
    const o: PrismSoup = { pos: [], col: [] };
    pushPrism(o, 0, -0.5, 0, 0, 1, 0, 0.72, SR, 5, 0xb8bccc, 0xf4f6ff, 0xffffff, 2.2, 0.8, 0);
    const geo = soupGeometry(o);
    this.material = createCrystalMaterial('crystals.shards');
    this.mesh = new THREE.InstancedMesh(geo, this.material, this.cap);
    this.mesh.name = 'crystals.shards';
    this.mesh.userData.owner = 'crystals';
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < this.cap; i++) this.mesh.setColorAt(i, _c.set(0xffffff));
    const n = this.cap;
    this.st = new Uint8Array(n);
    this.big = new Uint8Array(n);
    this.bi = new Uint8Array(n);
    this.px = new Float64Array(n);
    this.py = new Float64Array(n);
    this.pz = new Float64Array(n);
    this.vx = new Float32Array(n);
    this.vy = new Float32Array(n);
    this.vz = new Float32Array(n);
    this.ax = new Float32Array(n);
    this.ay = new Float32Array(n);
    this.az = new Float32Array(n);
    this.w = new Float32Array(n);
    this.ang = new Float32Array(n);
    this.sr = new Float32Array(n);
    this.sl = new Float32Array(n);
    this.gy = new Float32Array(n);
    this.age = new Float32Array(n);
    this.bodyOf = new Int8Array(n).fill(-1);
    for (let i = 0; i < 16; i++) this.bursts.push({ cx: 0, cz: 0, R: 1, grid: new Float32Array(GRID * GRID), landed: 0, tx: NaN, tz: 0 });
  }

  // ─────────────────────────────── spawning ───────────────────────────────

  /** A new burst record around (cx, cz) LOCAL covering R m: samples the ground grid once. Returns its index. */
  private newBurst(cx: number, cz: number, R: number): number {
    const k = this.burstN++ % this.bursts.length;
    const b = this.bursts[k];
    b.cx = cx;
    b.cz = cz;
    b.R = R;
    b.landed = 0;
    for (let j = 0; j < GRID; j++) {
      for (let i = 0; i < GRID; i++) {
        const x = cx - R + (2 * R * i) / (GRID - 1);
        const z = cz - R + (2 * R * j) / (GRID - 1);
        let y = 0;
        try {
          y = this.ctx.world.groundHeightAt(x, z);
        } catch {
          y = 0;
        }
        b.grid[j * GRID + i] = Number.isFinite(y) ? y : 0;
      }
    }
    return k;
  }

  private groundOf(b: Burst, x: number, z: number): number {
    const u = Math.max(0, Math.min(GRID - 1.001, ((x - b.cx + b.R) / (2 * b.R)) * (GRID - 1)));
    const v = Math.max(0, Math.min(GRID - 1.001, ((z - b.cz + b.R) / (2 * b.R)) * (GRID - 1)));
    const i = Math.floor(u);
    const j = Math.floor(v);
    const fu = u - i;
    const fv = v - j;
    const g = b.grid;
    const a = g[j * GRID + i] + (g[j * GRID + i + 1] - g[j * GRID + i]) * fu;
    const c = g[(j + 1) * GRID + i] + (g[(j + 1) * GRID + i + 1] - g[(j + 1) * GRID + i]) * fu;
    return a + (c - a) * fv;
  }

  /** A slot: a free one, else the oldest-landed glitter (never a falling shard). -1 = full of falling shards. */
  private slot(): number {
    const n = this.cap;
    for (let k = 0; k < n; k++) {
      const i = (this.cursor + k) % n;
      if (this.st[i] === FREE) {
        this.cursor = (i + 1) % n;
        return i;
      }
    }
    let best = -1;
    let ba = -1;
    for (let i = 0; i < this.hi; i++) {
      if (this.st[i] === LAND && this.age[i] > ba) {
        ba = this.age[i];
        best = i;
      }
    }
    if (best >= 0) this.releaseBody(best);
    return best;
  }

  private spawn(b: number, x: number, y: number, z: number, vx: number, vy: number, vz: number, sr: number, sl: number, big: boolean, color: number): boolean {
    const i = this.slot();
    if (i < 0) return false;
    this.lastSlot = i;
    const B = this.bursts[b];
    this.st[i] = FALL;
    this.big[i] = big ? 1 : 0;
    this.bi[i] = b;
    this.px[i] = x;
    this.py[i] = y;
    this.pz[i] = z;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    _ax.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize();
    this.ax[i] = _ax.x;
    this.ay[i] = _ax.y;
    this.az[i] = _ax.z;
    this.w[i] = (big ? 0.3 + Math.random() * 0.9 : 3 + Math.random() * 9) * (Math.random() < 0.5 ? -1 : 1);
    this.ang[i] = Math.random() * 6.283;
    this.sr[i] = sr;
    this.sl[i] = sl;
    this.age[i] = 0;
    // predicted landing height (ballistic from here onto the burst's ground grid, refined once)
    let g0 = this.groundOf(B, x, z);
    for (let it = 0; it < 2; it++) {
      const h = Math.max(0, y - g0);
      const T = (vy + Math.sqrt(vy * vy + 2 * G * h)) / G;
      g0 = this.groundOf(B, x + vx * T, z + vz * T);
    }
    this.gy[i] = g0;
    this.mesh.setColorAt(i, _c.set(color));
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    if (i >= this.hi) this.hi = i + 1;
    this.dirty = true;
    return true;
  }

  /**
   * Shatter crystal segments (flat array of a.x, a.y, a.z, b.x, b.y, b.z, radius per segment, LOCAL) into the rain:
   * `count` shards spread along them by length, 3–5 big chunks per segment of radius ≥ 2.5 m (≤ maxChunks), blown
   * toward (dirX, dirZ). `nova` = blasted out radially from the top (a lightning rod) instead of raining.
   */
  burst(segs: readonly number[], count: number, dirX: number, dirZ: number, nova = false, maxChunks = 24): void {
    try {
      this.burstImpl(segs, count, dirX, dirZ, nova, maxChunks);
    } catch (err) {
      reportError('[crystals] shard burst failed', err);
    }
  }

  private burstImpl(segs: readonly number[], count: number, dirX: number, dirZ: number, nova: boolean, maxChunks: number): void {
    const ns = Math.floor(segs.length / 7);
    if (!ns) return;
    let total = 0;
    let cx = 0;
    let cz = 0;
    let top = -Infinity;
    for (let s = 0; s < ns; s++) {
      const o = s * 7;
      total += _d.set(segs[o + 3] - segs[o], segs[o + 4] - segs[o + 1], segs[o + 5] - segs[o + 2]).length();
      cx += segs[o];
      cz += segs[o + 2];
      top = Math.max(top, segs[o + 1], segs[o + 4]);
    }
    cx /= ns;
    cz /= ns;
    const spread = CFG.shards.spread * (nova ? 1.6 : 1);
    const b = this.newBurst(cx, cz, spread + 60);
    const lv = this.ctx.quality.level;
    const n = Math.max(8, Math.min(this.cap, Math.round(count * (lv === 'low' ? 0.35 : lv === 'medium' ? 0.75 : 1))));
    // shards along the segments (by length)
    for (let k = 0; k < n; k++) {
      let r = Math.random() * total;
      let s = 0;
      for (; s < ns - 1; s++) {
        const o = s * 7;
        const L = _d.set(segs[o + 3] - segs[o], segs[o + 4] - segs[o + 1], segs[o + 5] - segs[o + 2]).length();
        if (r < L) break;
        r -= L;
      }
      const o = s * 7;
      const t = Math.random();
      const R = segs[o + 6];
      const x = segs[o] + (segs[o + 3] - segs[o]) * t;
      const y = segs[o + 1] + (segs[o + 4] - segs[o + 1]) * t;
      const z = segs[o + 2] + (segs[o + 5] - segs[o + 2]) * t;
      // outward from the cluster's centre line + the blow
      let ox = x - cx;
      let oz = z - cz;
      const ol = Math.sqrt(ox * ox + oz * oz);
      const a = Math.random() * 6.283;
      if (ol > 1) {
        ox /= ol;
        oz /= ol;
      } else {
        ox = Math.cos(a);
        oz = Math.sin(a);
      }
      const sp = nova ? 25 + Math.random() * 45 : 3 + Math.random() * 24;
      const jx = Math.cos(a) * 0.6;
      const jz = Math.sin(a) * 0.6;
      const vx = (ox + jx) * sp + dirX * 6;
      const vz = (oz + jz) * sp + dirZ * 6;
      const vy = nova ? 8 + Math.random() * 30 : -2 + Math.random() * 9;
      const sz = 0.5 + 1.7 * Math.pow(Math.random(), 2.2) * Math.min(2, Math.sqrt(R / 6));
      if (!this.spawn(b, x + (Math.random() - 0.5) * R, y, z + (Math.random() - 0.5) * R, vx, vy, vz, sz * (0.8 + Math.random() * 0.5), sz, false, COLORS[(Math.random() * COLORS.length) | 0])) break; // pool full of falling shards
    }
    // big chunks: 3–5 per thick segment, from its body
    let chunks = 0;
    this.cand.length = 0;
    const [c0, c1] = CFG.shards.chunks;
    for (let s = 0; s < ns && chunks < maxChunks; s++) {
      const o = s * 7;
      const R = segs[o + 6];
      if (R < 2.5) continue;
      const L = _d.set(segs[o + 3] - segs[o], segs[o + 4] - segs[o + 1], segs[o + 5] - segs[o + 2]).length();
      const m = Math.min(maxChunks - chunks, c0 + Math.floor(Math.random() * (c1 - c0 + 1)));
      for (let k = 0; k < m; k++) {
        const t = (k + 0.3 + Math.random() * 0.4) / m;
        const x = segs[o] + (segs[o + 3] - segs[o]) * t;
        const y = segs[o + 1] + (segs[o + 4] - segs[o + 1]) * t;
        const z = segs[o + 2] + (segs[o + 5] - segs[o + 2]) * t;
        const a = Math.random() * 6.283;
        const sp = nova ? 10 + Math.random() * 15 : 1 + Math.random() * 6;
        const len = Math.min(L / m, R * 3.2) * (0.8 + Math.random() * 0.4);
        if (this.spawn(b, x, y, z, Math.cos(a) * sp + dirX * 3, nova ? 6 : Math.random() * 3, Math.sin(a) * sp + dirZ * 3, (R * (0.7 + Math.random() * 0.3)) / SR, len, true, COLORS[(Math.random() * 4) | 0])) this.cand.push(this.lastSlot);
        chunks++;
      }
    }
    this.stats.bursts++;
    this.stats.chunks += chunks;
    if (this.cand.length) this.promoteChunks();
  }

  // ─────────────────────────────── B13-b: real chunk bodies ───────────────────────────────

  private get bodyMax(): number {
    const B = CFG.shards.bodies;
    if (!B.on) return 0;
    return Math.max(0, Math.min(8, this.ctx.quality.level === 'low' ? B.lowMax : B.max));
  }

  /** The nearest fresh chunks of this burst within `range` of the player become bodies (oldest set ones make room). */
  private promoteChunks(): void {
    const max = this.bodyMax;
    if (!max) return;
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const range = CFG.shards.bodies.range;
    const c = this.cand;
    // nearest first (tiny list: insertion sort on the distance)
    const d = (i: number) => (this.px[i] - f.x) ** 2 + (this.pz[i] - f.z) ** 2;
    for (let i = 1; i < c.length; i++) {
      const v = c[i];
      const dv = d(v);
      let j = i - 1;
      while (j >= 0 && d(c[j]) > dv) {
        c[j + 1] = c[j];
        j--;
      }
      c[j + 1] = v;
    }
    for (const i of c) {
      if (d(i) > range * range) break;
      if (this.chunkBodies.length >= max) {
        // make room: the oldest chunk that has already set into the ground loses its collider (stays as glitter)
        let old = -1;
        for (let k = 0; k < this.chunkBodies.length; k++) if (this.chunkBodies[k].set && (old < 0 || this.chunkBodies[k].age > this.chunkBodies[old].age)) old = k;
        if (old < 0) break;
        this.releaseBody(this.chunkBodies[old].slot);
      }
      this.makeBody(i);
    }
    this.cand.length = 0;
  }

  private makeBody(i: number): void {
    const ctx = this.ctx;
    const w = ctx.physics.world;
    const B = CFG.shards.bodies;
    const r = this.sr[i] * SR;
    const L = this.sl[i];
    _q.setFromAxisAngle(_ax.set(this.ax[i], this.ay[i], this.az[i]), this.ang[i]);
    let body: RAPIER.RigidBody | null = null;
    try {
      body = w.createRigidBody(
        R.RigidBodyDesc.dynamic()
          .setTranslation(this.px[i], this.py[i], this.pz[i])
          .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
          .setLinvel(this.vx[i], this.vy[i], this.vz[i])
          .setAngvel({ x: this.ax[i] * this.w[i], y: this.ay[i] * this.w[i], z: this.az[i] * this.w[i] })
          .setCcdEnabled(true)
          .setLinearDamping(0.05)
          .setAngularDamping(0.25),
      );
      const pts = new Float32Array(HULL.length);
      const sx = this.sr[i];
      for (let k = 0; k < HULL.length; k += 3) {
        pts[k] = HULL[k] * sx;
        pts[k + 1] = HULL[k + 1] * L;
        pts[k + 2] = HULL[k + 2] * sx;
      }
      // pentagonal prism ≈ 0.69 · π r² L of quartz (2650 kg/m³), clamped (a 40 m chunk would be 10⁶ kg)
      const mass = Math.max(B.mass[0], Math.min(B.mass[1], 0.69 * Math.PI * r * r * L * 2650));
      const desc = (R.ColliderDesc.convexHull(pts) ?? R.ColliderDesc.cylinder(L / 2, r)).setMass(mass).setFriction(0.7).setRestitution(0.15).setCollisionGroups(groups(GR.DEBRIS, GR.ALL));
      const col = w.createCollider(desc, body);
      ctx.physics.tag(col, { kind: 'debris', material: 'glass', data: { crystalChunk: i } });
      ctx.physicsBudget?.track(body, { owner: 'crystals', priority: 3, onRemove: () => this.onBudgetRemove(i) });
    } catch (err) {
      reportError('[crystals] chunk body failed', err);
      if (body) {
        try {
          w.removeRigidBody(body);
        } catch {
          /* gone */
        }
      }
      return;
    }
    this.bodyOf[i] = this.chunkBodies.length;
    this.chunkBodies.push({ slot: i, body, age: 0, v: len3(this.vx[i], this.vy[i], this.vz[i]), hits: 0, set: false, qx: _q.x, qy: _q.y, qz: _q.z, qw: _q.w });
    this.st[i] = BODY;
    this.stats.bodyChunks++;
    this.stats.bodies = this.chunkBodies.length;
  }

  /** The budget removes a body (cleanup / over its caps): the chunk stays as glitter. */
  private onBudgetRemove(i: number): void {
    const k = this.bodyOf[i];
    if (k < 0) return;
    this.dropRecord(k);
    if (this.st[i] === BODY) {
      this.st[i] = LAND;
      this.age[i] = Math.min(this.age[i], CFG.shards.life * 0.5);
    }
  }

  private dropRecord(k: number): void {
    const list = this.chunkBodies;
    const c = list[k];
    this.bodyOf[c.slot] = -1;
    const last = list.pop()!;
    if (last !== c) {
      list[k] = last;
      this.bodyOf[last.slot] = k;
    }
    this.stats.bodies = list.length;
  }

  /** Remove the body of slot i (if any); the slot keeps its glitter state. */
  private releaseBody(i: number): void {
    const k = this.bodyOf[i];
    if (k < 0) return;
    const c = this.chunkBodies[k];
    this.dropRecord(k);
    try {
      this.ctx.physicsBudget?.untrack(c.body);
      if (this.ctx.physics.world.bodies.contains(c.body.handle)) this.ctx.physics.world.removeRigidBody(c.body);
    } catch {
      /* gone */
    }
    if (this.st[i] === BODY) {
      this.st[i] = LAND;
      this.age[i] = Math.min(this.age[i], CFG.shards.life * 0.5);
    }
  }

  /** A slot's chunk is body-backed (the impact handler asks, with the tag's slot). */
  isChunk(i: number): boolean {
    return i >= 0 && i < this.cap && this.bodyOf[i] >= 0;
  }

  /** Queue a chunk to burst into shards (car hit / blast): runs in the next update. */
  shatterChunk(i: number): void {
    if (this.isChunk(i) && !this.toShatter.includes(i)) this.toShatter.push(i);
  }

  /** A blast at a LOCAL point bursts the body chunks it reaches. */
  blastChunks(p: THREE.Vector3, radius: number): number {
    let n = 0;
    for (const c of this.chunkBodies) {
      const i = c.slot;
      const reach = radius + this.sl[i] * 0.5;
      if ((this.px[i] - p.x) ** 2 + (this.py[i] - p.y) ** 2 + (this.pz[i] - p.z) ** 2 < reach * reach) {
        this.shatterChunk(i);
        n++;
      }
    }
    return n;
  }

  private segOne: number[] = [0, 0, 0, 0, 0, 0, 0];
  private doShatter(i: number): void {
    const k = this.bodyOf[i];
    if (k < 0) return;
    const c = this.chunkBodies[k];
    _wq.set(c.qx, c.qy, c.qz, c.qw);
    _d.set(0, 1, 0).applyQuaternion(_wq);
    const L = this.sl[i];
    const r = this.sr[i] * SR;
    const sg = this.segOne;
    sg[0] = this.px[i] - _d.x * L * 0.5;
    sg[1] = this.py[i] - _d.y * L * 0.5;
    sg[2] = this.pz[i] - _d.z * L * 0.5;
    sg[3] = this.px[i] + _d.x * L * 0.5;
    sg[4] = this.py[i] + _d.y * L * 0.5;
    sg[5] = this.pz[i] + _d.z * L * 0.5;
    sg[6] = r;
    this.releaseBody(i);
    this.st[i] = FREE;
    this.mesh.setMatrixAt(i, ZERO);
    this.dirty = true;
    _h.set(this.px[i], this.py[i], this.pz[i]);
    const cam = this.ctx.engine.camera.position;
    this.sound.shatter(len3(_h.x - cam.x, _h.y - cam.y, _h.z - cam.z), Math.min(1, L / 40));
    this.ctx.fx.glassShards(_h, 14);
    this.ctx.damage?.debris.burst(_h, { count: 10, size: Math.min(3, 0.5 + r * 0.25), look: 'crystal', speed: 14 });
    this.burstImpl(sg, Math.min(160, 30 + L * 4), 0, 0, false, 0);
    this.stats.chunkShatters++;
  }

  /** Per frame: the body chunks' transforms, impacts (crush + dust), setting into the ground. */
  private stepBodies(dt: number): void {
    while (this.toShatter.length) {
      try {
        this.doShatter(this.toShatter.pop()!);
      } catch (err) {
        reportError('[crystals] chunk shatter failed', err);
      }
    }
    const B = CFG.shards.bodies;
    const w = this.ctx.physics.world;
    for (let k = this.chunkBodies.length - 1; k >= 0; k--) {
      const c = this.chunkBodies[k];
      const i = c.slot;
      const body = c.body;
      if (!w.bodies.contains(body.handle)) {
        this.dropRecord(k);
        if (this.st[i] === BODY) this.st[i] = LAND;
        continue;
      }
      c.age += dt;
      if (c.set) continue;
      const t = body.translation(_t as RAPIER.Vector);
      const q = body.rotation(_r as RAPIER.Rotation);
      this.px[i] = t.x;
      this.py[i] = t.y;
      this.pz[i] = t.z;
      c.qx = q.x;
      c.qy = q.y;
      c.qz = q.z;
      c.qw = q.w;
      this.writeBody(i, c, 1);
      this.dirty = true;
      const lv = body.linvel(_lv as RAPIER.Vector);
      const v = len3(lv.x, lv.y, lv.z);
      // a sudden stop = it hit something: crush + dust + a crack (the first few impacts)
      if (c.v - v > B.impactDv && c.hits < 4) {
        c.hits++;
        const size = this.sr[i] * SR;
        _h.set(t.x, t.y, t.z);
        try {
          this.ctx.damage?.apply({ position: _h, radius: Math.max(4, size * CFG.shards.chunkCrush * 2), impulse: 6000, kind: 'crush', damage: 260 * Math.min(2, (c.v - v) / 15), source: 'crystals.chunk' });
        } catch (err) {
          reportError('[crystals] chunk crush failed', err);
        }
        this.ctx.fx.dust(_h, Math.min(3, 0.8 + size * 0.15), 0xe8e4f4);
        this.ctx.damage?.debris.burst(_h, { count: 5, size: Math.min(3, 0.5 + size * 0.2), look: 'crystal', speed: 9 });
        const cam = this.ctx.engine.camera.position;
        const dist = len3(t.x - cam.x, t.y - cam.y, t.z - cam.z);
        if (dist < 900) this.sound.crack(dist);
        this.stats.hits++;
      }
      c.v = v;
      // set into the ground: no dynamic body after `life` s (or once it rests), the collider stays until it fades
      if (c.age >= B.life || (c.age > 3 && body.isSleeping())) {
        try {
          this.ctx.physicsBudget?.untrack(body);
          body.setBodyType(R.RigidBodyType.Fixed, false);
        } catch {
          /* gone */
        }
        c.set = true;
        this.st[i] = LAND;
        this.age[i] = 0;
      }
    }
  }

  private writeBody(i: number, c: ChunkBody, k: number): void {
    _q.set(c.qx, c.qy, c.qz, c.qw);
    this.mesh.setMatrixAt(i, _m.compose(_p.set(this.px[i], this.py[i], this.pz[i]), _q, _s.set(this.sr[i] * k, this.sl[i] * k, this.sr[i] * k)));
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    if (this.chunkBodies.length || this.toShatter.length) this.stepBodies(dt);
    if (this.hi === 0) return;
    const S = CFG.shards;
    const life = S.life;
    const fade = Math.max(0.1, S.fade);
    let falling = 0;
    let live = 0;
    let top = 0;
    for (let i = 0; i < this.hi; i++) {
      const st = this.st[i];
      if (st === FREE) continue;
      live++;
      top = i + 1;
      if (st === BODY) continue;
      if (st === FALL) {
        falling++;
        this.vy[i] -= G * dt;
        if (!this.big[i]) {
          // a little air drag on the small ones (flutter)
          const k = 1 - 0.08 * dt;
          this.vx[i] *= k;
          this.vz[i] *= k;
        }
        this.px[i] += this.vx[i] * dt;
        this.py[i] += this.vy[i] * dt;
        this.pz[i] += this.vz[i] * dt;
        this.ang[i] += this.w[i] * dt;
        const rest = this.gy[i] + SR * this.sr[i] * (this.big[i] ? 0.6 : 0.9);
        if (this.py[i] <= rest && this.vy[i] < 0) {
          this.py[i] = rest;
          this.land(i);
        } else {
          _q.setFromAxisAngle(_ax.set(this.ax[i], this.ay[i], this.az[i]), this.ang[i]);
          this.mesh.setMatrixAt(i, _m.compose(_p.set(this.px[i], this.py[i], this.pz[i]), _q, _s.set(this.sr[i], this.sl[i], this.sr[i])));
        }
        this.dirty = true;
      } else {
        const a0 = this.age[i];
        const a = (this.age[i] = a0 + dt);
        if (a >= life) {
          this.releaseBody(i);
          this.st[i] = FREE;
          this.mesh.setMatrixAt(i, ZERO);
          this.dirty = true;
        } else if (a > life - fade) {
          this.writeLanded(i, (life - a) / fade);
          this.dirty = true;
        }
      }
    }
    this.hi = top;
    this.mesh.count = top;
    this.stats.live = live;
    this.stats.falling = falling;
    if (this.dirty) {
      this.dirty = false;
      this.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  private writeLanded(i: number, k: number): void {
    const b = this.bodyOf[i];
    if (b >= 0) {
      this.writeBody(i, this.chunkBodies[b], k);
      return;
    }
    // lying on its side, yaw = its spin angle at the landing
    _e.set(1.45 + (this.big[i] ? 0 : 0.2 * Math.sin(this.ang[i] * 3.1)), this.ang[i], 0, 'YXZ');
    _q.setFromEuler(_e);
    this.mesh.setMatrixAt(i, _m.compose(_p.set(this.px[i], this.py[i], this.pz[i]), _q, _s.set(this.sr[i] * k, this.sl[i] * k, this.sr[i] * k)));
  }

  private land(i: number): void {
    this.st[i] = LAND;
    this.age[i] = 0;
    this.writeLanded(i, 1);
    const ctx = this.ctx;
    const B = this.bursts[this.bi[i]];
    B.landed++;
    const cam = ctx.engine.camera.position;
    const dist = Math.sqrt((this.px[i] - cam.x) ** 2 + (this.pz[i] - cam.z) ** 2);
    _h.set(this.px[i], this.py[i] + 0.5, this.pz[i]);
    if (this.big[i]) {
      // a big chunk: a crush where it lands, dust, glittering debris, a crash
      const size = this.sr[i] * SR;
      try {
        ctx.damage?.apply({ position: _h, radius: Math.max(4, size * CFG.shards.chunkCrush * 2), impulse: 9000, kind: 'crush', damage: 400, source: 'crystals.chunk' });
      } catch (err) {
        reportError('[crystals] chunk crush failed', err);
      }
      ctx.fx.dust(_h, Math.min(3, 0.8 + size * 0.15), 0xe8e4f4);
      ctx.damage?.debris.burst(_h, { count: 6, size: Math.min(4, 0.6 + size * 0.2), look: 'crystal', speed: 10 });
      if (dist < 900) this.sound.crack(dist);
      this.stats.hits++;
      return;
    }
    if (dist < 400) this.sound.tinkle(dist);
    if (B.landed % Math.max(1, CFG.shards.hitEvery) === 0) {
      try {
        ctx.damage?.apply({ position: _h, radius: CFG.shards.hitRadius, impulse: CFG.shards.hitImpulse, kind: 'impact', damage: CFG.shards.hitDamage, source: 'crystals.shards' });
      } catch (err) {
        reportError('[crystals] shard hit failed', err);
      }
      if (dist < 700) ctx.fx.glassShards(_h, 6);
      this.stats.hits++;
    }
  }

  get busy(): boolean {
    return this.hi > 0;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.hi; i++) {
      if (this.st[i] === FREE) continue;
      this.px[i] -= dx;
      this.pz[i] -= dz;
      if (this.st[i] === LAND) this.writeLanded(i, Math.min(1, (CFG.shards.life - this.age[i]) / Math.max(0.1, CFG.shards.fade)));
    }
    for (const b of this.bursts) {
      b.cx -= dx;
      b.cz -= dz;
    }
    this.dirty = true;
  }

  /** Everything gone (world restored / cleanup). */
  clear(): void {
    while (this.chunkBodies.length) this.releaseBody(this.chunkBodies[this.chunkBodies.length - 1].slot);
    this.toShatter.length = 0;
    for (let i = 0; i < this.hi; i++) {
      this.st[i] = FREE;
      this.mesh.setMatrixAt(i, ZERO);
    }
    this.hi = 0;
    this.mesh.count = 0;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.clear();
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
