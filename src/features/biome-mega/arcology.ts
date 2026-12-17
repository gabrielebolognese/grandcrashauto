import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2, len3 } from '../../core/math';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { cellOfSite, ruleOfSite } from '../../terrain/giants/gen';
import { hash2 } from '../../terrain/gen/noise';
import { ARCOLOGY, ARCOLOGY_PROXY } from '../../terrain/gen/walls';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import type { WonderDust } from '../wonders/Dust';
import { KIND, createWallMaterial, wallBoxGeometry } from './material';

/**
 * B19 · the arcologies near the player: W04 draws them beyond ARCOLOGY_PROXY (the def's rules are far proxies); within
 * it this module builds each one from the same numbers (tiers, stack height, radius × W04's scale and yaw) as ONE
 * instanced draw for all (the wall material: poured concrete, slot windows on every 40 m floor band, a sparse few lit),
 * box colliders per tier within 1.5 km, ONE D01 handle per arcology with a part per tier (200,000 HP each, own HP).
 *
 * The collapse (a tier at 0 HP, a plane crashing into it, `arcology collapse`): the hit tier PANCAKES (it crushes to
 * 12 % of its height in 1.6 s, bulging, dust curtains pouring off its four faces), the whole stack above rides down on
 * it, then the tier above it pancakes in turn (1.1 s apart) up to the crown; the falling mass also breaks the tiers
 * below one by one (60 % chance each). The ziggurat slumps tier by tier into a terraced rubble heap; W04's far proxy
 * becomes a ruin; collapsed until a world restore.
 */

const COL_R = 1500;
const SQUASH = 0.12;
const PANCAKE_T = 1.6;
const STEP_T = 1.1;

interface Arco {
  key: string;
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  tiers: number;
  th: number;
  R: number;
  hp: Float32Array;
  /** Per tier: current squash (1 intact … SQUASH), its pancake start (s, −1 = none). */
  squash: Float32Array;
  start: Float32Array;
  /** Pending pancakes (tier indices, in order) and the time of the next one. */
  queue: number[];
  nextT: number;
  /** Drawn (within the proxy distance of the camera: W04 draws it beyond). */
  shown: boolean;
  collapsing: boolean;
  ruined: boolean;
  i0: number;
  n: number;
  cols: RAPIER.Collider[];
  colsBuilt: boolean;
  handle: DestructibleHandle | null;
  dustT: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const _cell = { i: 0, j: 0 };

export class Arcologies {
  readonly mesh: THREE.InstancedMesh;
  private readonly material: THREE.MeshStandardMaterial;
  private readonly aSlab: THREE.InstancedBufferAttribute;
  private readonly cap = 1024;
  private readonly list = new Map<string, Arco>();
  /** Collapsed arcologies (key → final squash per tier) until a world restore. */
  private readonly ruins = new Map<string, Float32Array>();
  private readonly anchor = { x: 0, z: 0 };
  private scanT = 0;
  private dirty = false;
  private clock = 0;
  private pending: { a: Arco; tier: number }[] = [];
  readonly stats = { near: 0, instances: 0, colliders: 0, collapses: 0, pancakes: 0 };

  constructor(
    private ctx: GameContext,
    private dust: WonderDust,
  ) {
    this.material = createWallMaterial(ctx);
    this.material.name = 'mega.arcology';
    const g = wallBoxGeometry();
    this.aSlab = new THREE.InstancedBufferAttribute(new Float32Array(this.cap * 4), 4);
    this.aSlab.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aSlab', this.aSlab);
    this.mesh = new THREE.InstancedMesh(g, this.material, this.cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.receiveShadow = true;
    this.mesh.name = 'mega.arcologies';
    this.mesh.userData.owner = 'mega';
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
  }

  materials(): { material: THREE.Material; instanced: true; geometry: THREE.BufferGeometry }[] {
    return [{ material: this.material, instanced: true, geometry: this.mesh.geometry }];
  }

  private hide(): number {
    return ARCOLOGY_PROXY * (this.ctx.quality.level === 'low' ? 0.75 : 1);
  }

  private focusLocal(): THREE.Vector3 {
    return this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
  }

  update(dt: number, realDt: number, near: boolean): void {
    this.clock += dt;
    while (this.pending.length) {
      const p = this.pending.shift()!;
      this.collapse(p.a, p.tier);
    }
    if ((this.scanT -= realDt) <= 0) {
      this.scanT = 1;
      this.scan(near);
    }
    let anim = false;
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    const hide = this.hide();
    for (const a of this.list.values()) {
      if (a.collapsing) {
        this.step(a, dt);
        anim = true;
      }
      const shown = len2(a.ax - o.x - cam.x, a.az - o.z - cam.z) < hide;
      if (shown !== a.shown) {
        a.shown = shown;
        this.dirty = true;
      }
    }
    if (this.dirty || anim) this.rebuild();
    this.nearCols();
  }

  private scan(near: boolean): void {
    const giants = this.ctx.terrain?.giants;
    const seen = new Set<string>();
    if (near && giants) {
      const f = this.focusLocal();
      let found: ReturnType<typeof giants.near> = [];
      try {
        found = giants.near(f.x, f.z, this.hide() + 1000);
      } catch {
        found = [];
      }
      const seed = CONFIG.game.seed;
      for (const g of found) {
        const A = ARCOLOGY[g.kind];
        if (!A) continue;
        seen.add(g.id);
        if (this.list.has(g.id)) continue;
        const num = parseInt(g.id, 36);
        if (!Number.isFinite(num)) continue;
        cellOfSite(num, _cell);
        const yaw = hash2(seed, _cell.i, _cell.j, 4000 + ruleOfSite(num) + 106) * Math.PI * 2;
        const sc = g.height / A.height;
        const a: Arco = {
          key: g.id, ax: g.ax, ay: g.ay, az: g.az, yaw, tiers: A.tiers, th: (A.H / A.tiers) * sc, R: A.R * sc,
          hp: new Float32Array(A.tiers).fill(200000), squash: new Float32Array(A.tiers).fill(1), start: new Float32Array(A.tiers).fill(-1),
          queue: [], nextT: 0, shown: false, collapsing: false, ruined: false, i0: 0, n: 0, cols: [], colsBuilt: false, handle: null, dustT: 0,
        };
        const ru = this.ruins.get(g.id);
        if (ru) {
          a.squash.set(ru);
          a.ruined = true;
          a.hp.fill(0);
        }
        this.list.set(g.id, a);
        this.dirty = true;
      }
    }
    for (const [k, a] of this.list) {
      if (seen.has(k) || a.collapsing) continue;
      this.dropNear(a);
      this.list.delete(k);
      this.dirty = true;
    }
    this.stats.near = this.list.size;
  }

  /** Tier geometry: radius of tier i (m). */
  private tierR(a: Arco, i: number): number {
    return a.R * (1 - (i / a.tiers) * 0.82);
  }

  /** Base height of tier i above the arcology's foot (the stack of the squashed tiers below). */
  private tierBase(a: Arco, i: number): number {
    let y = 0;
    for (let j = 0; j < i; j++) y += a.th * a.squash[j];
    return y;
  }

  private box(a: Arco, y0: number, y1: number, r: number, kind: number, crack: number, seed: number, lit: number, bulge = 1): void {
    if (this.n >= this.cap) return;
    _p.set(a.ax - this.anchor.x, a.ay + y0, a.az - this.anchor.z);
    _q.setFromAxisAngle(UP, a.yaw);
    _s.set(2 * r * bulge, Math.max(0.5, y1 - y0), 2 * r * bulge);
    _m.compose(_p, _q, _s);
    this.mesh.setMatrixAt(this.n, _m);
    const A = this.aSlab.array as Float32Array;
    A[this.n * 4] = kind;
    A[this.n * 4 + 1] = crack;
    A[this.n * 4 + 2] = seed;
    A[this.n * 4 + 3] = lit;
    this.n++;
  }

  private n = 0;

  private rebuild(): void {
    this.dirty = false;
    const o = this.ctx.origin.offset;
    const f = this.focusLocal();
    this.anchor.x = Math.round((f.x + o.x) / 128) * 128;
    this.anchor.z = Math.round((f.z + o.z) / 128) * 128;
    this.mesh.position.set(this.anchor.x - o.x, 0, this.anchor.z - o.z);
    this.n = 0;
    const low = this.ctx.quality.level === 'low';
    for (const a of this.list.values()) {
      a.i0 = this.n;
      a.n = 0;
      if (!a.shown) continue;
      const sink = 30;
      for (let i = 0; i < a.tiers; i++) {
        const r = this.tierR(a, i);
        const y0 = this.tierBase(a, i) - (i === 0 ? sink : 0);
        const sq = a.squash[i];
        const h = a.th * sq + (i === 0 ? sink : 0);
        const broken = sq < 0.999;
        const bulge = broken ? 1 + 0.07 * (1 - sq) / (1 - SQUASH) : 1;
        this.box(a, y0, y0 + h, r, broken ? KIND.rubble : KIND.panel, broken ? 1 : 0, (i * 7.3 + a.R) % 13, low || broken ? 0 : 0.035, bulge);
        if (!broken) {
          // the terrace ledge on top of the tier
          this.box(a, y0 + h - 8, y0 + h, r + 8, KIND.buttress, 0, i * 3.1, 0);
        }
      }
      // the antenna crown (gone once the top tier broke)
      if (a.squash[a.tiers - 1] > 0.999) {
        const top = this.tierBase(a, a.tiers);
        this.box(a, top, top + a.th * a.tiers * 0.12, a.R * 0.03, KIND.metal, 0, 1.7, 0);
      }
      a.n = this.n - a.i0;
    }
    this.mesh.count = this.n;
    this.mesh.instanceMatrix.clearUpdateRanges();
    this.mesh.instanceMatrix.needsUpdate = true;
    this.aSlab.clearUpdateRanges();
    this.aSlab.needsUpdate = true;
    this.stats.instances = this.n;
  }

  // ─────────────────────────────── collapse ───────────────────────────────

  /** Start (or extend) the collapse from tier k: k pancakes, then the tiers above in turn, the ones below maybe. */
  collapse(a: Arco, k: number): boolean {
    k = Math.max(0, Math.min(a.tiers - 1, k));
    if (a.start[k] >= 0) return false;
    const first = !a.collapsing && !a.ruined;
    a.collapsing = true;
    if (!a.queue.includes(k)) a.queue.unshift(k);
    for (let i = k + 1; i < a.tiers; i++) if (a.start[i] < 0 && !a.queue.includes(i)) a.queue.push(i);
    // the falling mass breaks the tiers below one by one (60 % each, stops at the first that holds)
    for (let i = k - 1; i >= 0; i--) {
      if (hash2(7, a.tiers * 31 + i, Math.round(this.clock * 10), 7301) > 0.6) break;
      if (a.start[i] < 0 && !a.queue.includes(i)) a.queue.push(i);
    }
    a.nextT = Math.min(a.nextT, this.clock);
    if (first) {
      this.stats.collapses++;
      this.ctx.events.emit('toast', { text: `🏛️ the arcology is coming down · tier ${k + 1} of ${a.tiers} pancakes, the stack rides down on it` });
      const c = _v.set(a.ax - this.ctx.origin.offset.x, a.ay + this.tierBase(a, k), a.az - this.ctx.origin.offset.z);
      try {
        (this.ctx as unknown as { director?: { request?(o: unknown): boolean } }).director?.request?.({ position: c.clone(), kind: 'mega.arcology', radius: a.R * 2, predictedAt: 2, score: 2.2 });
      } catch {
        /* F03 off */
      }
      this.dropCols(a);
    }
    return true;
  }

  private step(a: Arco, dt: number): void {
    // start the next pancake
    if (a.queue.length && this.clock >= a.nextT) {
      const i = a.queue.shift()!;
      if (a.start[i] < 0) {
        a.start[i] = this.clock;
        a.hp[i] = 0;
        this.stats.pancakes++;
        this.pancakeShow(a, i);
      }
      a.nextT = this.clock + STEP_T;
    }
    let busy = a.queue.length > 0;
    for (let i = 0; i < a.tiers; i++) {
      if (a.start[i] < 0 || a.squash[i] <= SQUASH) continue;
      const u = Math.min(1, (this.clock - a.start[i]) / PANCAKE_T);
      a.squash[i] = 1 - (1 - SQUASH) * u * u;
      if (u < 1) busy = true;
    }
    // dust curtains off the pancaking faces
    if ((a.dustT -= dt) <= 0) {
      a.dustT = 0.25;
      const o = this.ctx.origin.offset;
      for (let i = 0; i < a.tiers; i++) {
        if (a.start[i] < 0 || this.clock - a.start[i] > PANCAKE_T + 0.6) continue;
        const r = this.tierR(a, i);
        const y = a.ay + this.tierBase(a, i) + a.th * a.squash[i];
        for (let k = 0; k < 3; k++) {
          const ang = Math.random() * Math.PI * 2;
          const c = Math.cos(ang);
          const s = Math.sin(ang);
          // a point on the square perimeter (yawed)
          const m = Math.max(Math.abs(c), Math.abs(s));
          const lx = (c / m) * r;
          const lz = (s / m) * r;
          const cy = Math.cos(a.yaw);
          const sy = Math.sin(a.yaw);
          const x = a.ax + lx * cy + lz * sy - o.x;
          const z = a.az - lx * sy + lz * cy - o.z;
          this.dust.puff(x, y, z, c * 12, -8 - 10 * Math.random(), s * 12, 40 + a.th * 0.5 * Math.random(), 5, 18 + 8 * Math.random(), 0.65, 0.2, 0.3, 0.15);
        }
      }
    }
    if (!busy) {
      a.collapsing = false;
      a.ruined = true;
      this.ruins.set(a.key, a.squash.slice());
      try {
        this.ctx.terrain.giants?.markRuin(a.ax, a.az, 300);
      } catch {
        /* W04 off */
      }
      this.dirty = true;
    }
  }

  private pancakeShow(a: Arco, i: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const r = this.tierR(a, i);
    const y = a.ay + this.tierBase(a, i) + a.th * 0.5;
    _v.set(a.ax - o.x, y, a.az - o.z);
    ctx.events.emit('wonders.sfx', { kind: i % 2 ? 'land' : 'groan', position: _v.clone(), size: r * 2 });
    try {
      ctx.damage?.apply({ position: _v.clone(), radius: r + 120, impulse: 50, kind: 'crush', source: 'mega.arcology', sourceRef: this, falloff: 'smooth', legacyEvent: i === 0 });
    } catch {
      /* D01 off */
    }
    const cam = ctx.engine.camera.position;
    const d = len3(_v.x - cam.x, _v.y - cam.y, _v.z - cam.z);
    if (d < 4000) ctx.cameraRig.shake(Math.min(1, 0.25 + (1 - d / 4000) * 0.6), 1.2);
    if (i === 0 || d < 2500) ctx.events.emit('bigMoment', { position: _v.clone(), score: 2, kind: 'mega.arcology', radius: r });
  }

  // ─────────────────────────────── near: colliders, D01, planes ───────────────────────────────

  private nearCols(): void {
    const f = this.focusLocal();
    const o = this.ctx.origin.offset;
    let n = 0;
    for (const a of this.list.values()) {
      const d = len2(a.ax - o.x - f.x, a.az - o.z - f.z);
      if (d > COL_R + a.R) {
        this.dropNear(a);
        continue;
      }
      if (!a.collapsing && !a.colsBuilt) this.buildCols(a);
      if (!a.handle && !a.ruined && !a.collapsing) this.makeHandle(a);
      else if (a.handle && a.ruined) this.dropHandle(a);
      n += a.cols.length;
    }
    this.stats.colliders = n;
  }

  private buildCols(a: Arco): void {
    this.dropCols(a);
    a.colsBuilt = true;
    const o = this.ctx.origin.offset;
    _q.setFromAxisAngle(UP, a.yaw);
    for (let i = 0; i < a.tiers; i++) {
      const r = this.tierR(a, i);
      const y0 = this.tierBase(a, i) - (i === 0 ? 30 : 0);
      const h = a.th * a.squash[i] + (i === 0 ? 30 : 0);
      const desc = R.ColliderDesc.cuboid(r, Math.max(0.5, h / 2), r).setTranslation(a.ax - o.x, a.ay + y0 + h / 2, a.az - o.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
      const c = this.ctx.physics.world.createCollider(desc);
      this.ctx.physics.tag(c, { kind: 'building', material: 'concrete' });
      a.cols.push(c);
    }
  }

  private dropCols(a: Arco): void {
    for (const c of a.cols) this.ctx.physics.removeCollider(c);
    a.cols.length = 0;
    a.colsBuilt = false;
  }

  private makeHandle(a: Arco): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const o = this.ctx.origin.offset;
    const H = this.tierBase(a, a.tiers);
    const parts = [];
    for (let i = 0; i < a.tiers; i++) {
      const r = this.tierR(a, i);
      parts.push({ offset: new THREE.Vector3(0, this.tierBase(a, i) + a.th / 2 - H / 2, 0), half: new THREE.Vector3(r, a.th / 2, r), hp: Infinity, material: 'concrete' as const });
    }
    try {
      a.handle = dmg.register({
        kind: 'structure', material: 'concrete', center: new THREE.Vector3(a.ax - o.x, a.ay + H / 2, a.az - o.z), half: new THREE.Vector3(a.R, H / 2, a.R), yaw: a.yaw,
        hp: Infinity, height: H, noTarget: false, owner: this, parts, onHit: (_h, hit) => this.onHit(a, hit),
      });
    } catch {
      a.handle = null;
    }
  }

  private dropHandle(a: Arco): void {
    if (!a.handle) return;
    try {
      a.handle.unregister();
    } catch {
      /* gone */
    }
    a.handle = null;
  }

  private dropNear(a: Arco): void {
    this.dropCols(a);
    this.dropHandle(a);
  }

  private onHit(a: Arco, hit: DamageHit): void {
    if (a.ruined || !(hit.amount > 0)) return;
    const i = hit.part >= 0 ? hit.part : this.tierAt(a, hit.point.y);
    if (i < 0 || a.start[i] >= 0) return;
    a.hp[i] -= hit.amount;
    if (a.hp[i] <= 0 && !this.pending.some((p) => p.a === a && p.tier === i)) this.pending.push({ a, tier: i });
  }

  /** The tier at a world height (−1 = above / below). */
  private tierAt(a: Arco, y: number): number {
    const h = y - a.ay;
    for (let i = 0; i < a.tiers; i++) if (h < this.tierBase(a, i + 1)) return h < -40 ? -1 : i;
    return -1;
  }

  /** A plane crashed at a LOCAL point: inside an arcology's tier → that tier goes (the jumbo through the hive). */
  onPlaneImpact(p: THREE.Vector3): boolean {
    const o = this.ctx.origin.offset;
    for (const a of this.list.values()) {
      if (a.ruined) continue;
      const dx = p.x + o.x - a.ax;
      const dz = p.z + o.z - a.az;
      if (len2(dx, dz) > a.R * 1.5 + 60) continue;
      const i = this.tierAt(a, p.y);
      if (i < 0) continue;
      const c = Math.cos(a.yaw);
      const s = Math.sin(a.yaw);
      const lx = dx * c - dz * s;
      const lz = dx * s + dz * c;
      const r = this.tierR(a, i) + 60;
      if (Math.abs(lx) > r || Math.abs(lz) > r) continue;
      this.pending.push({ a, tier: i });
      return true;
    }
    return false;
  }

  /** The nearest standing near arcology (within the build radius) → collapse from tier k (default: a third up). */
  collapseNearest(tier?: number): string {
    const f = this.focusLocal();
    const o = this.ctx.origin.offset;
    let best: Arco | null = null;
    let bd = Infinity;
    for (const a of this.list.values()) {
      if (a.ruined || a.collapsing) continue;
      const d = len2(a.ax - o.x - f.x, a.az - o.z - f.z);
      if (d < bd) {
        bd = d;
        best = a;
      }
    }
    if (!best) return `error: no standing arcology within ${Math.round(this.hide() / 1000)} km (arcology go first)`;
    const k = tier !== undefined && Number.isFinite(tier) ? Math.round(tier) - 1 : Math.floor(best.tiers / 3);
    this.collapse(best, k);
    return `🏛️ arcology ${(bd / 1000).toFixed(1)} km away: tier ${Math.max(1, Math.min(best.tiers, k + 1))} of ${best.tiers} pancakes, every tier above rides down and pancakes in turn (${STEP_T} s apart), dust curtains off every face`;
  }

  restore(): void {
    this.ruins.clear();
    for (const a of this.list.values()) {
      a.squash.fill(1);
      a.start.fill(-1);
      a.hp.fill(200000);
      a.queue.length = 0;
      a.collapsing = false;
      a.ruined = false;
      this.dropNear(a);
    }
    this.dirty = true;
  }

  dispose(): void {
    for (const a of this.list.values()) this.dropNear(a);
    this.list.clear();
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.mesh.removeFromParent();
  }
}
