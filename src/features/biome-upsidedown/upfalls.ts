import type RAPIER_T from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, groups, RAPIER as R } from '../../core/Physics';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { springsInRect, type CeilSpring } from '../../terrain/gen/ceiling';
import type { Ceiling } from './ceiling';
import { UC } from './config';
import { createRibbonMaterial } from './material';
import { WonderDust } from '../wonders/Dust';

/**
 * B24 · up-falls: from the spring pools under the plates (pure lattice, the def carves the pools) a ribbon of white
 * water climbs to the underside of the plate above (3 crossed twisting strips, streaks racing UP, foam at the foot,
 * spray where it meets the ceiling), a pool disc with rings at the foot, mist puffs. ONE instanced draw for every
 * ribbon AND its pool (+ the mist pool). Stand-in for B06's shared waterfall builder (not built yet) —
 * TODO(B06): swap the strips for its `waterfall` builder (reversed).
 * The lift: bodies inside the bottom `UC.liftH` m of a ribbon (radius `UC.liftR`) are carried up toward
 * `UC.liftSpeed` m/s (≤ `UC.liftAccel` m/s² over gravity) and pulled to its axis, then let go at the top: a car rides
 * 200 m up the water and falls back (gravity is normal everywhere else).
 */

const CAP = 48;
const ROWS = 40;
const POOL_R = 6;
const POOL_A = 24;

interface UpRT {
  s: CeilSpring;
  /** Water level (m) of the pool, height of the ribbon (m), width (m). */
  level: number;
  H: number;
  w: number;
  slot: number;
  riders: number;
  mistT: number;
  sprayT: number;
}

const ROT0 = { x: 0, y: 0, z: 0, w: 1 };
const _c = { x: 0, y: 0, z: 0 };
const QCAP = 24;
const qBody = new Float64Array(QCAP);
let qN = 0;
function qVisit(col: RAPIER_T.Collider): boolean {
  const b = col.parent();
  if (!b || !b.isDynamic()) return true;
  const h = b.handle;
  for (let i = 0; i < qN; i++) if (qBody[i] === h) return true;
  if (qN < QCAP) qBody[qN++] = h;
  return true;
}
const _t = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();

export class Upfalls {
  readonly mesh: THREE.Mesh;
  private geo: THREE.InstancedBufferGeometry;
  private aO: THREE.InstancedBufferAttribute;
  private aS: THREE.InstancedBufferAttribute;
  readonly mist: WonderDust;
  readonly list: UpRT[] = [];
  private scanX = NaN;
  private scanZ = NaN;
  private shape: RAPIER_T.Shape | null = null;
  private riding = new Set<number>();
  private ridingPrev = new Set<number>();
  readonly stats = { ribbons: 0, riders: 0, lifted: 0 };
  /** Set by the system: a body entered a ribbon's foot (splash) / was let go at the top. */
  onEnter: ((at: THREE.Vector3, player: boolean) => void) | null = null;
  onRelease: ((at: THREE.Vector3, player: boolean) => void) | null = null;
  private active = false;
  private off: (() => void) | null = null;

  constructor(
    readonly ctx: GameContext,
    readonly ceil: Ceiling,
  ) {
    const g = new THREE.InstancedBufferGeometry();
    const pos: number[] = [];
    const part: number[] = [];
    const idx: number[] = [];
    // 3 strips × (ROWS + 1) rows × 2 columns
    for (let k = 0; k < 3; k++) {
      const base = pos.length / 3;
      for (let r = 0; r <= ROWS; r++) {
        const v = r / ROWS;
        for (const u of [-1, 1]) {
          pos.push(0, 0, k);
          part.push(u, v * v * 0.35 + v * 0.65, 0);
        }
      }
      for (let r = 0; r < ROWS; r++) {
        const a = base + r * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    // pool disc: centre + POOL_R rings × POOL_A
    const pc = pos.length / 3;
    pos.push(0, 0, 0);
    part.push(0, 0, 1);
    for (let r = 1; r <= POOL_R; r++) {
      for (let a = 0; a < POOL_A; a++) {
        pos.push(0, 0, 0);
        part.push(r / POOL_R, a / POOL_A, 1);
      }
    }
    for (let a = 0; a < POOL_A; a++) {
      const a1 = (a + 1) % POOL_A;
      idx.push(pc, pc + 1 + a1, pc + 1 + a);
    }
    for (let r = 1; r < POOL_R; r++) {
      for (let a = 0; a < POOL_A; a++) {
        const a1 = (a + 1) % POOL_A;
        const i0 = pc + 1 + (r - 1) * POOL_A;
        const i1 = pc + 1 + r * POOL_A;
        idx.push(i0 + a, i0 + a1, i1 + a, i0 + a1, i1 + a1, i1 + a);
      }
    }
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 3));
    g.setIndex(idx);
    this.aO = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
    this.aS = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
    g.setAttribute('aO', this.aO);
    g.setAttribute('aS', this.aS);
    g.instanceCount = 0;
    this.geo = g;
    this.mesh = new THREE.Mesh(g, createRibbonMaterial());
    this.mesh.name = 'upsidedown.upfalls';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.userData.owner = 'upsidedown';
    this.mesh.userData.noOriginShift = true;
    this.mist = new WonderDust(ctx, { cap: 160, color: 0xeef6ff, name: 'upsidedown.mist' });
  }

  init(): void {
    this.mesh.visible = false;
    this.ctx.engine.scene.add(this.mesh);
    this.mist.init();
    this.off = this.ctx.events.on('originShift', () => this.write());
  }

  setActive(on: boolean): void {
    this.active = on;
    this.mesh.visible = on;
    if (!on) {
      this.list.length = 0;
      this.geo.instanceCount = 0;
      this.scanX = NaN;
    }
  }

  /** Rescan the springs around the focus (ABSOLUTE) when it moved. */
  refresh(fx: number, fz: number): void {
    if (!this.active) return;
    if (Number.isFinite(this.scanX) && len2(fx - this.scanX, fz - this.scanZ) < 600) return;
    this.scanX = fx;
    this.scanZ = fz;
    const V = UC.upfallView;
    const found = springsInRect(CONFIG.game.seed, fx - V, fz - V, fx + V, fz + V, []);
    found.sort((a, b) => len2(a.ax - fx, a.az - fz) - len2(b.ax - fx, b.az - fz));
    const keep = new Map<number, UpRT>();
    for (const u of this.list) keep.set(u.s.key, u);
    this.list.length = 0;
    const o = this.ctx.origin.offset;
    for (const s of found) {
      if (this.list.length >= CAP) break;
      if (!this.ceil.accepted(s.plate)) continue;
      const old = keep.get(s.key);
      if (old) {
        this.list.push(old);
        continue;
      }
      // the pool's water: just under the lowest rim point (the terrain adds its own offsets to the def's pool)
      let rim = Infinity;
      try {
        for (let k = 0; k < 6; k++) {
          const a = (k / 6) * Math.PI * 2;
          rim = Math.min(rim, this.ctx.world.groundHeightAt(s.ax - o.x + Math.cos(a) * (s.r + 6), s.az - o.z + Math.sin(a) * (s.r + 6)));
        }
      } catch {
        rim = s.rim;
      }
      if (!Number.isFinite(rim)) rim = s.rim;
      const level = rim - 0.7;
      const H = Math.max(200, s.topY - level + 25);
      this.list.push({ s, level, H, w: 30 + 26 * s.tone, slot: 0, riders: 0, mistT: Math.random(), sprayT: Math.random() });
    }
    this.write();
  }

  /** Instance data from the records (LOCAL: rewritten on every origin shift). */
  write(): void {
    const o = this.ctx.origin.offset;
    const A = this.aO.array as Float32Array;
    const S = this.aS.array as Float32Array;
    let n = 0;
    for (const u of this.list) {
      u.slot = n;
      A[n * 4] = u.s.ax - o.x;
      A[n * 4 + 1] = u.level;
      A[n * 4 + 2] = u.s.az - o.z;
      A[n * 4 + 3] = u.H;
      S[n * 4] = u.w;
      S[n * 4 + 1] = u.s.r;
      S[n * 4 + 2] = u.s.tone;
      S[n * 4 + 3] = 1;
      n++;
    }
    this.geo.instanceCount = n;
    this.mesh.visible = this.active && n > 0;
    this.aO.needsUpdate = true;
    this.aS.needsUpdate = true;
    this.stats.ribbons = n;
  }

  /** Mist at the feet (not on low), the mist pool. */
  update(dt: number): void {
    this.mist.update(dt);
    if (!this.active || this.ctx.quality.level === 'low') return;
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    for (const u of this.list) {
      const x = u.s.ax - o.x;
      const z = u.s.az - o.z;
      const d = len2(x - cam.x, z - cam.z);
      if (d > 3200) continue;
      // spray where the water meets the ceiling: puffs spreading under the plate
      if ((u.sprayT -= dt) <= 0) {
        u.sprayT = 0.8 + Math.random() * 0.6;
        const a = Math.random() * Math.PI * 2;
        this.mist.puff(x, u.level + u.H - 30, z, Math.cos(a) * 9, -2 - Math.random() * 3, Math.sin(a) * 9, u.w * 1.3, u.w * 0.25, 6 + Math.random() * 4, 0.5, 0, 0.15, 0);
      }
      if (d > 1800) continue;
      if ((u.mistT -= dt) > 0) continue;
      u.mistT = 0.35 + Math.random() * 0.3;
      const a = Math.random() * Math.PI * 2;
      const r = u.w * 0.5 * Math.random();
      this.mist.puff(x + Math.cos(a) * r, u.level + 2, z + Math.sin(a) * r, Math.cos(a) * 3, 3 + Math.random() * 4, Math.sin(a) * 3, u.w * 0.5, u.w * 0.12, 4 + Math.random() * 3, 0.45, 0, 0.3, 1.6);
    }
  }

  /** The lift (fixed step): bodies in the bottom liftH of a ribbon near the player ride up. */
  fixedUpdate(dt: number): void {
    if (!this.active || !this.list.length) return;
    const W = this.ctx.physics.world;
    const o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const Rl = UC.liftR;
    const H = UC.liftH;
    this.shape ??= new R.Cylinder(H / 2 + 20, Rl);
    const playerBody = this.playerHandle();
    const tmp = this.ridingPrev;
    this.ridingPrev = this.riding;
    this.riding = tmp;
    this.riding.clear();
    let riders = 0;
    for (const u of this.list) {
      const x = u.s.ax - o.x;
      const z = u.s.az - o.z;
      if (len2(x - cam.x, z - cam.z) > 900) continue;
      _c.x = x;
      _c.y = u.level + H / 2 - 10;
      _c.z = z;
      qN = 0;
      try {
        this.ctx.physicsBudget?.thawNear?.(x, _c.y, z, H);
        W.intersectionsWithShape(_c, ROT0, this.shape, qVisit, undefined, groups(G.ALL, G.PLAYER | G.PARKED | G.PROP | G.NPC | G.DEBRIS | G.PLANE));
      } catch {
        continue;
      }
      for (let i = 0; i < qN; i++) {
        const b = W.getRigidBody(qBody[i]);
        if (!b) continue;
        const p = b.translation(_t);
        const h = p.y - u.level;
        if (h < -6 || h > H) continue;
        const v = b.linvel(_lv);
        const m = b.mass();
        // up toward liftSpeed (≤ liftAccel over gravity), pulled to the axis, horizontal swirl damped
        const up = Math.max(0, Math.min(UC.liftAccel, (UC.liftSpeed - v.y) * 2.5)) + 9.81;
        const kx = (x - p.x) * 0.9 - v.x * 0.8;
        const kz = (z - p.z) * 0.9 - v.z * 0.8;
        // a slow spin around the column: the current twists
        const sx = -(z - p.z) * 0.15;
        const sz = (x - p.x) * 0.15;
        _v.set((kx + sx) * m * dt, up * m * dt, (kz + sz) * m * dt);
        b.applyImpulse(_v, true);
        const key = qBody[i];
        this.riding.add(key);
        riders++;
        if (!this.ridingPrev.has(key)) this.onEnter?.(_w.set(p.x, u.level + 1, p.z), key === playerBody);
      }
    }
    for (const k of this.ridingPrev) {
      if (this.riding.has(k)) continue;
      const b = W.getRigidBody(k);
      if (!b) continue;
      const p = b.translation(_t);
      if (p.y > 0) this.onRelease?.(_w.set(p.x, p.y, p.z), k === playerBody);
      this.stats.lifted++;
    }
    this.stats.riders = riders;
  }

  private playerHandle(): number {
    try {
      const b = this.ctx.vehicle.chassis;
      return b ? b.handle : -1;
    } catch {
      return -1;
    }
  }

  /** The spring nearest to an ABSOLUTE point (drawn ones), or null. */
  nearest(ax: number, az: number): UpRT | null {
    let best: UpRT | null = null;
    let bd = Infinity;
    for (const u of this.list) {
      const d = len2(u.s.ax - ax, u.s.az - az);
      if (d < bd) {
        bd = d;
        best = u;
      }
    }
    return best;
  }

  /** Force a rescan around a point now (teleports). */
  ensureAround(ax: number, az: number): void {
    this.scanX = NaN;
    this.refresh(ax, az);
  }

  dispose(): void {
    this.off?.();
    this.mesh.removeFromParent();
    this.geo.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.mist.dispose();
  }
}
