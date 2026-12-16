import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../../core/Physics';
import type { GameContext } from '../../../game/contracts';
import { GLOW, VIOLET } from '../../../terrain/gen/violet';
import type { ArchSite, GardenSite } from '../../../terrain/gen/violetSites';
import type { SegmentDef, StructureHandle } from '../../collapse/types';
import type { Pods } from '../pods';
import { Batch, glowOf, Kit } from './kit';
import { PodSet } from './podset';
import type { VStructure } from './types';

/**
 * B14-b · LANDMARKS of the violet forest (W05 data until W05 lands: TODO(W05) hand them to the landmark lattice):
 *  - LAVENDER ARCH: a natural arch of banded lavender stone, 170–260 m span, 95–245 m tall, glowing cyan crystal
 *    veins on its underside and veils of glowing strands hanging from it, a gold crystal "eye" under the keystone.
 *    Fly under it. It is a D03 structure of 9 voussoirs on 2 buried roots: break the keystone and both shoulders
 *    crash down; break a leg and that half falls, then the keystone, then the other shoulder (staged, 0.4–2.5 s per
 *    stage), leaving the other leg as a lone horn. Landings shake the ground, raise dust walls and fell the woods.
 *  - PILLAR GARDEN: 16–24 lavender stone pillars (28–85 m) in a 150–200 m grove, crowned with hanging gardens
 *    (violet crowns, glowing veils, lantern pods) or cyan crystal clusters. Each is a D03 column: hit it and it fells
 *    away from the hit; where it lands it knocks the next one over: PILLAR DOMINOES across the garden.
 * Draws: 1 BatchedMesh each (+ 1 pod InstancedMesh for the garden).
 */

const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _box = { center: new THREE.Vector3(), half: new THREE.Vector3(), quat: new THREE.Quaternion() };
const UP = new THREE.Vector3(0, 1, 0);

const BANDS = [VIOLET.stone, 0xb8a6d4, VIOLET.stoneDark, 0xc4b4dc, VIOLET.stone, 0x9a88b8];
const bandAt = (y: number, salt: number) => BANDS[(((Math.floor((y + salt) / 7.5) % BANDS.length) + BANDS.length) % BANDS.length)];
/** Deterministic jitter (−0.5..0.5) of a ring vertex from its key numbers (shared rings match exactly). */
const jit = (a: number, b: number, c: number) => {
  const h = Math.sin(a * 12.9898 + b * 78.233 + c * 37.719) * 43758.5453;
  return h - Math.floor(h) - 0.5;
};

function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

// ═══════════════════════════════ LAVENDER ARCH ═══════════════════════════════

const ARCH_T = [1, 0.9, 0.79, 0.68, 0.58, 0.42, 0.32, 0.21, 0.1, 0]; // θ / π at the 9 voussoir boundaries
const SIDES = 10;
const RINGS = 4;

export class Arch implements VStructure {
  readonly kind = 'arch' as const;
  readonly key: string;
  readonly name = 'Lavender Arch';
  readonly ax: number;
  readonly az: number;
  private cx = 0;
  private cz = 0;
  private yL = 0;
  private yR = 0;
  private S: number;
  private H: number;
  private ux: number;
  private uz: number;
  private batch: Batch | null = null;
  private cols: RAPIER_T.Collider[] = [];
  private handle: StructureHandle | null = null;
  private fallen = new Set<number>();
  /** Staged follow-ups: [game time, segment]. */
  private queue: [number, number][] = [];
  private time = 0;
  private hidden = false;
  private ring = new Float32Array((SIDES + 1) * 3);
  private prev = new Float32Array((SIDES + 1) * 3);

  constructor(
    private ctx: GameContext,
    readonly site: ArchSite,
  ) {
    this.key = `arch.${site.key}`;
    this.ax = site.x;
    this.az = site.z;
    this.S = site.span;
    this.H = site.height;
    this.ux = Math.cos(site.yaw);
    this.uz = -Math.sin(site.yaw);
  }

  /** Centre-line point at θ (π = left foot, 0 = right foot) → out; also its elevation share e (0 feet … 1 apex). */
  private centre(th: number, out: THREE.Vector3): number {
    const s = Math.max(0, Math.sin(th));
    const e = Math.pow(s, 0.85);
    const base = this.yL + (this.yR - this.yL) * (1 - Math.cos(th)) * 0.5;
    const h = (this.S / 2) * Math.cos(th);
    out.set(this.cx + this.ux * h, base + this.H * e, this.cz + this.uz * h);
    return e;
  }

  /** The ring of SIDES points around the centre line at θ (into `this.ring`). */
  private ringAt(th: number): void {
    const e = this.centre(th, _a);
    this.centre(th + 0.002, _b);
    _z.subVectors(_b, _a).normalize(); // tangent (toward the right foot)
    _x.set(this.uz, 0, -this.ux).negate(); // depth axis (horizontal, ⟂ the arch plane)
    _y.crossVectors(_z, _x).normalize(); // in-plane normal
    const S = this.S;
    const t = (0.16 + (0.075 - 0.16) * e) * S * 0.5; // half thickness (in plane)
    const d = (0.17 + (0.09 - 0.17) * e) * S * 0.5; // half depth
    const tk = Math.round(th * 1000);
    for (let k = 0; k <= SIDES; k++) {
      const kk = k % SIDES;
      const a = (kk / SIDES) * Math.PI * 2;
      const j = 1 + 0.16 * jit(tk, kk, 7.7) + (kk % 2 ? -0.05 : 0.05);
      const px = Math.cos(a) * d * j;
      const py = Math.sin(a) * t * j;
      this.ring[k * 3] = _a.x + _x.x * px + _y.x * py;
      this.ring[k * 3 + 1] = _a.y + _x.y * px + _y.y * py;
      this.ring[k * 3 + 2] = _a.z + _x.z * px + _y.z * py;
    }
  }

  *build(): Generator<void, boolean, void> {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    this.cx = this.site.x - o.x;
    this.cz = this.site.z - o.z;
    this.yL = groundAt(ctx, this.cx - this.ux * this.S * 0.5, this.cz - this.uz * this.S * 0.5) - 1;
    this.yR = groundAt(ctx, this.cx + this.ux * this.S * 0.5, this.cz + this.uz * this.S * 0.5) - 1;
    const kit = new Kit(Math.round(this.S * 77));
    const geos: THREE.BufferGeometry[] = [];
    // 0 = left root, 1..9 = voussoirs, 10 = right root
    kit.reset();
    this.rootGeometry(kit, Math.PI);
    geos.push(kit.geometry());
    for (let s = 0; s < 9; s++) {
      kit.reset();
      this.voussoirGeometry(kit, s);
      geos.push(kit.geometry());
      yield;
    }
    kit.reset();
    this.rootGeometry(kit, 0);
    geos.push(kit.geometry());
    const anchor = new THREE.Vector3(this.cx, (this.yL + this.yR) / 2, this.cz);
    this.batch = new Batch(ctx, 'violet.arch', geos, 11, anchor);
    for (let i = 0; i < 11; i++) this.batch.add(i, _m.identity());
    yield;
    this.register();
    return true;
  }

  private voussoirGeometry(k: Kit, s: number): void {
    const t0 = ARCH_T[s] * Math.PI;
    const t1 = ARCH_T[s + 1] * Math.PI;
    const salt = this.site.span;
    for (let r = 0; r <= RINGS; r++) {
      const th = t0 + ((t1 - t0) * r) / RINGS;
      this.ringAt(th);
      if (r > 0) {
        for (let q = 0; q < SIDES; q++) {
          const i = q * 3;
          const j = (q + 1) * 3;
          const col = bandAt((this.prev[i + 1] + this.ring[i + 1]) * 0.5, salt + q * 0.4);
          k.tri(this.prev[i], this.prev[i + 1], this.prev[i + 2], this.ring[i], this.ring[i + 1], this.ring[i + 2], this.ring[j], this.ring[j + 1], this.ring[j + 2], col);
          k.tri(this.prev[i], this.prev[i + 1], this.prev[i + 2], this.ring[j], this.ring[j + 1], this.ring[j + 2], this.prev[j], this.prev[j + 1], this.prev[j + 2], col);
        }
      } else this.cap(k, true);
      this.prev.set(this.ring);
    }
    this.cap(k, false);
    // crystal veins along the underside + glowing veils hanging from the high voussoirs
    const tm = (t0 + t1) * 0.5;
    const e = this.centre(tm, _a);
    this.centre(tm + 0.002, _b);
    _z.subVectors(_b, _a).normalize();
    _x.set(this.uz, 0, -this.ux).negate();
    _y.crossVectors(_z, _x).normalize();
    const t = (0.16 + (0.075 - 0.16) * e) * this.S * 0.5;
    this.centre(t0 + (t1 - t0) * 0.15, _b);
    const ax = _b.x - _y.x * t * 0.9, ay = _b.y - _y.y * t * 0.9, az = _b.z - _y.z * t * 0.9;
    this.centre(t0 + (t1 - t0) * 0.85, _b);
    k.tube(ax, ay, az, _b.x - _y.x * t * 0.9, _b.y - _y.y * t * 0.9, _b.z - _y.z * t * 0.9, 0.7, 0.7, 5, VIOLET.glowCyan, glowOf(GLOW.cyan, 0.9), true);
    if (e > 0.55) {
      for (let v = 0; v < 5; v++) {
        const f = 0.15 + v * 0.17;
        this.centre(t0 + (t1 - t0) * f, _b);
        const dd = (jit(s, v, 3.3) * 2) * this.S * 0.05;
        const hx = _b.x - _y.x * t * 0.95 + _x.x * dd, hy = _b.y - _y.y * t * 0.95, hz = _b.z - _y.z * t * 0.95 + _x.z * dd;
        const L = 10 + 18 * (jit(v, s, 9.1) + 0.5);
        k.tube(hx, hy, hz, hx, hy - L, hz, 0.35, 0.12, 4, VIOLET.glowCyan, glowOf(GLOW.cyan, 1), false);
      }
    }
    if (s === 4) {
      // the eye: a gold crystal cluster under the keystone
      const ex = _a.x - _y.x * t * 1.05, ey = _a.y - _y.y * t * 1.05, ez = _a.z - _y.z * t * 1.05;
      for (let c = 0; c < 6; c++) {
        const a = (c / 6) * Math.PI * 2;
        k.tube(ex, ey, ez, ex + Math.cos(a) * 3, ey - 6 - (c % 2) * 3, ez + Math.sin(a) * 3, 1.6, 0, 5, VIOLET.glowGold, glowOf(GLOW.gold, 1), false);
      }
      k.blob(ex, ey - 1, ez, 3.2, 2.4, 3.2, VIOLET.glowGold, glowOf(GLOW.gold, 1), 1, 0.2);
    }
  }

  /** Fan cap over the current ring (start: faces back, end: forward). */
  private cap(k: Kit, start: boolean): void {
    let cx = 0, cy = 0, cz = 0;
    for (let q = 0; q < SIDES; q++) {
      cx += this.ring[q * 3];
      cy += this.ring[q * 3 + 1];
      cz += this.ring[q * 3 + 2];
    }
    cx /= SIDES;
    cy /= SIDES;
    cz /= SIDES;
    for (let q = 0; q < SIDES; q++) {
      const i = q * 3;
      const j = (q + 1) * 3;
      if (start) k.tri(cx, cy, cz, this.ring[j], this.ring[j + 1], this.ring[j + 2], this.ring[i], this.ring[i + 1], this.ring[i + 2], VIOLET.stoneDark);
      else k.tri(cx, cy, cz, this.ring[i], this.ring[i + 1], this.ring[i + 2], this.ring[j], this.ring[j + 1], this.ring[j + 2], VIOLET.stoneDark);
    }
  }

  /** A buried root under a foot (θ = π left, 0 right): the foot's ring dropped 16 m, rubble around it. */
  private rootGeometry(k: Kit, th: number): void {
    this.centre(th, _a);
    const S = this.S;
    const R = 0.17 * S * 0.62;
    k.tube(_a.x, _a.y - 16, _a.z, _a.x, _a.y + 3, _a.z, R * 1.15, R, 10, VIOLET.stoneDark, 0, true, 0.18);
    for (let r = 0; r < 7; r++) {
      const a = r * 0.9 + th;
      const d = R * (1.1 + 0.35 * (jit(r, th, 1.1) + 0.5));
      k.blob(_a.x + Math.cos(a) * d, _a.y + 1, _a.z + Math.sin(a) * d, 4 + r % 3 * 2, 3 + (r % 2) * 2, 4 + r % 3 * 2, BANDS[r % BANDS.length], 0, 0, 0.3);
    }
  }

  /** D03: 2 roots + 9 voussoirs, staged; colliders per piece. */
  private register(): void {
    const C = this.ctx.collapse;
    const segs: SegmentDef[] = [];
    const S = this.S;
    const box = (center: THREE.Vector3, half: THREE.Vector3, quat: THREE.Quaternion, hp: number) => {
      const desc = RAPIER.ColliderDesc.cuboid(half.x, half.y, half.z).setTranslation(center.x, center.y, center.z).setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w }).setCollisionGroups(groups(G.WORLD));
      const c = this.ctx.physics.world.createCollider(desc);
      this.ctx.physics.tag(c, { kind: 'building', material: 'rock' });
      this.cols.push(c);
      const vol = half.x * half.y * half.z * 8;
      segs.push({ center: center.clone(), half: half.clone(), quat: quat.clone(), mass: vol * 2400, hp, material: 'stone', write: this.batch!.write, colliders: [c.handle] });
    };
    const rootQ = new THREE.Quaternion().setFromAxisAngle(UP, this.site.yaw);
    this.centre(Math.PI, _a);
    box(_v.set(_a.x, _a.y - 6.5, _a.z), _s.set(0.17 * S * 0.6, 9.5, 0.16 * S * 0.6), rootQ, 12000);
    for (let s = 0; s < 9; s++) {
      const t0 = ARCH_T[s] * Math.PI;
      const t1 = ARCH_T[s + 1] * Math.PI;
      const e = this.centre((t0 + t1) / 2, _v);
      this.centre(t0, _a);
      this.centre(t1, _b);
      _z.subVectors(_b, _a);
      const L = _z.length();
      _z.normalize();
      _x.set(this.uz, 0, -this.ux).negate();
      _y.crossVectors(_z, _x).normalize();
      _x.crossVectors(_y, _z).normalize();
      _m.makeBasis(_x, _y, _z);
      _q.setFromRotationMatrix(_m);
      const t = (0.16 + (0.075 - 0.16) * e) * S * 0.5;
      const d = (0.17 + (0.09 - 0.17) * e) * S * 0.5;
      const hp = s === 4 ? 1400 : s === 3 || s === 5 ? 2200 : 3600;
      box(_v.set((_a.x + _b.x) / 2, (_a.y + _b.y) / 2, (_a.z + _b.z) / 2), _s.set(d * 0.9, t * 0.9, L / 2 + 0.5), _q, hp);
    }
    this.centre(0, _a);
    box(_v.set(_a.x, _a.y - 6.5, _a.z), _s.set(0.17 * S * 0.6, 9.5, 0.16 * S * 0.6), rootQ, 12000);
    if (!C) return;
    const links = [
      { a: -1, b: 0, strength: 1 },
      { a: 0, b: 1, strength: 1 },
      { a: 1, b: 2, strength: 1 },
      { a: 2, b: 3, strength: 1 },
      { a: 3, b: 4, strength: 0.4 },
      { a: 5, b: 4, strength: 0.6 },
      { a: 4, b: 5, strength: 0.4 },
      { a: 6, b: 5, strength: 0.4 },
      { a: 7, b: 6, strength: 0.4 },
      { a: 5, b: 6, strength: 0.6 },
      { a: 8, b: 7, strength: 1 },
      { a: 9, b: 8, strength: 1 },
      { a: 10, b: 9, strength: 1 },
      { a: -1, b: 10, strength: 1 },
    ];
    this.handle = C.register({
      name: `Lavender Arch ${this.site.key}`,
      kind: 'wonder',
      segments: segs,
      links,
      mode: 'auto',
      stageDelay: [0.4, 2.5],
      damageKind: 'wonder',
      debrisLook: 'stone',
      color: VIOLET.stone,
      onFall: (s) => this.onFall(s),
      onLand: (p, energy) => this.onLand(p, energy),
      onRestore: () => {
        this.fallen.clear();
        this.queue.length = 0;
      },
    });
    for (let i = 0; i < segs.length; i++) {
      _m.compose(segs[i].center, segs[i].quat!, _s.set(1, 1, 1));
      this.batch!.bindSegment(i, _m, [i]);
    }
  }

  /** A leg going takes its shoulder with it (and so the keystone, and the other shoulder): staged. */
  private onFall(segments: number[]): void {
    for (const s of segments) this.fallen.add(s);
    // W05-b: the keystone down = the arch's landmark goes into the ruin log (stump on the skyline, smoke column)
    if (this.fallen.has(5)) this.ctx.terrain?.giants?.markRuin(this.ax, this.az, 400);
    for (const s of segments) {
      if (s >= 1 && s <= 3 && !this.fallen.has(4)) this.queue.push([this.time + 0.6 + Math.random() * 0.9, 4]);
      if (s >= 7 && s <= 9 && !this.fallen.has(6)) this.queue.push([this.time + 0.6 + Math.random() * 0.9, 6]);
    }
  }

  private onLand(p: THREE.Vector3, energy: number): void {
    const ctx = this.ctx;
    const k = Math.min(1, energy / 4000);
    ctx.fx.dust(p, 1.5 + 2.5 * k, 0xd8c8ec);
    ctx.terrain?.blastTrees?.(p, 30 + 50 * k);
    ctx.cameraRig.blastShake?.(0.25 + 0.5 * k, 1.2, 0.03 * k);
  }

  update(dt: number): void {
    this.time += dt;
    if (!this.queue.length || !this.handle) return;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const [t, s] = this.queue[i];
      if (t > this.time) continue;
      this.queue.splice(i, 1);
      if (this.handle.alive(s)) this.handle.breakSegment(s);
    }
  }

  /** Command: break the keystone (both shoulders crash down, the legs stay as horns). */
  collapse(): boolean {
    const h = this.handle;
    if (!h || !h.alive(5)) return false;
    h.breakSegment(5);
    return true;
  }

  shift(dx: number, dz: number): void {
    this.cx -= dx;
    this.cz -= dz;
  }

  restore(): void {
    this.fallen.clear();
    this.queue.length = 0;
  }

  setHidden(on: boolean): void {
    if (on === this.hidden) return;
    this.hidden = on;
    this.batch?.setVisible(!on);
    for (const c of this.cols) c.setEnabled(!on);
  }

  info(): string {
    return `🌈 ${this.name} ${this.site.key}: ${Math.round(this.S)} m span, ${Math.round(this.H)} m tall, ${this.fallen.size ? `${this.fallen.size} pieces down` : 'standing'}`;
  }

  view(): { x: number; z: number; heading: number; agl: number } {
    return archView(this.site, false);
  }

  dispose(): void {
    this.handle?.unregister();
    this.handle = null;
    for (const c of this.cols) this.ctx.physics.removeCollider(c);
    this.cols.length = 0;
    this.batch?.dispose();
    this.batch = null;
  }
}

/** A viewpoint in front of the arch's opening (ABSOLUTE): ground 420 m out, or in the air level with its middle. */
export function archView(site: ArchSite, air: boolean): { x: number; z: number; heading: number; agl: number } {
  // the depth axis (⟂ the span): (sin yaw, cos yaw)
  const dx = Math.sin(site.yaw);
  const dz = Math.cos(site.yaw);
  const d = air ? 1400 : 420;
  const x = site.x + dx * d;
  const z = site.z + dz * d;
  return { x, z, heading: ((Math.atan2(-dx, dz) * 180) / Math.PI + 360) % 360, agl: air ? Math.round(site.height * 0.42) : 0.6 };
}

// ═══════════════════════════════ PILLAR GARDEN ═══════════════════════════════

interface Pillar {
  /** LOCAL base (ground) + numbers from the site. */
  x: number;
  gy: number;
  z: number;
  r: number;
  h: number;
  cap: number;
  handle: StructureHandle | null;
  standing: boolean;
  pod0: number;
  pods: number;
  segCols: number[][];
}

const PSEG = 4;

export class Garden implements VStructure {
  readonly kind = 'garden' as const;
  readonly key: string;
  readonly name = 'Pillar Garden';
  readonly ax: number;
  readonly az: number;
  private pillars: Pillar[] = [];
  private batch: Batch | null = null;
  private podset: PodSet | null = null;
  private cols: RAPIER_T.Collider[] = [];
  private hidden = false;
  private time = 0;
  /** Domino queue: [time, pillar index, dir x, dir z]. */
  private dominoes: number[][] = [];
  stats = { felled: 0, dominoes: 0 };

  constructor(
    private ctx: GameContext,
    readonly site: GardenSite,
    private pods: Pods,
  ) {
    this.key = `garden.${site.key}`;
    this.ax = site.x;
    this.az = site.z;
  }

  *build(): Generator<void, boolean, void> {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    for (const p of this.site.pillars) {
      const x = p.x - o.x;
      const z = p.z - o.z;
      let gy = groundAt(ctx, x, z);
      for (let k = 0; k < 4; k++) gy = Math.min(gy, groundAt(ctx, x + Math.cos(k * 1.57) * p.r, z + Math.sin(k * 1.57) * p.r));
      this.pillars.push({ x, gy: gy - 1.5, z, r: p.r, h: p.h + 1.5, cap: p.cap, handle: null, standing: true, pod0: 0, pods: p.cap === 1 ? 3 : 0, segCols: [] });
    }
    yield;
    // geometry: PSEG chunks + a cap per pillar
    const kit = new Kit(this.site.pillars.length * 131);
    const geos: THREE.BufferGeometry[] = [];
    for (let i = 0; i < this.pillars.length; i++) {
      const P = this.pillars[i];
      for (let s = 0; s < PSEG; s++) {
        kit.reset();
        this.pillarChunk(kit, P, s, i);
        geos.push(kit.geometry());
      }
      kit.reset();
      this.capGeometry(kit, P, i);
      geos.push(kit.geometry());
      if (i % 4 === 3) yield;
    }
    const anchor = new THREE.Vector3(this.pillars[0].x, this.pillars[0].gy, this.pillars[0].z);
    this.batch = new Batch(ctx, 'violet.garden', geos, geos.length, anchor);
    for (let g = 0; g < geos.length; g++) this.batch.add(g, _m.identity());
    yield;
    // pods on the hanging gardens
    let nPods = 0;
    for (const P of this.pillars) nPods += P.pods;
    this.podset = new PodSet(ctx, this.pods, Math.max(1, nPods), anchor, 'violet.garden.pods');
    let pi = 0;
    for (const P of this.pillars) {
      P.pod0 = pi;
      for (let k = 0; k < P.pods; k++) {
        const a = k * 2.1 + P.x;
        this.podset.setPos(pi++, P.x + Math.cos(a) * P.r * 0.85, P.gy + P.h - 2.5 - k * 1.2, P.z + Math.sin(a) * P.r * 0.85, 0.4);
      }
    }
    // D03 columns (colliders bound per segment)
    for (let i = 0; i < this.pillars.length; i++) {
      this.registerPillar(i);
      if (i % 6 === 5) yield;
    }
    return true;
  }

  /** Pillar radius at height y above its base. */
  private radiusAt(P: Pillar, y: number): number {
    return P.r * (1.08 - 0.3 * (y / P.h));
  }

  private pillarChunk(k: Kit, P: Pillar, s: number, idx: number): void {
    const y0 = (P.h * s) / PSEG;
    const y1 = (P.h * (s + 1)) / PSEG;
    const n = 9;
    const rings = 3;
    let prev: number[] | null = null;
    for (let r = 0; r <= rings; r++) {
      const y = y0 + ((y1 - y0) * r) / rings;
      const rad = this.radiusAt(P, y);
      const ring: number[] = [];
      for (let q = 0; q <= n; q++) {
        const qq = q % n;
        const a = (qq / n) * Math.PI * 2 + idx;
        const j = 1 + 0.14 * jit(Math.round(y * 10), qq, idx) + (qq % 2 ? -0.06 : 0.06);
        ring.push(P.x + Math.cos(a) * rad * j, P.gy + y, P.z + Math.sin(a) * rad * j);
      }
      if (prev) {
        for (let q = 0; q < n; q++) {
          const i = q * 3;
          const j = (q + 1) * 3;
          const col = bandAt(y - (y1 - y0) / (2 * rings), idx * 3.1);
          k.tri(prev[i], prev[i + 1], prev[i + 2], prev[j], prev[j + 1], prev[j + 2], ring[j], ring[j + 1], ring[j + 2], col);
          k.tri(prev[i], prev[i + 1], prev[i + 2], ring[j], ring[j + 1], ring[j + 2], ring[i], ring[i + 1], ring[i + 2], col);
        }
      }
      prev = ring;
    }
    if (s === 0) {
      // rubble at the foot
      for (let b = 0; b < 4; b++) {
        const a = b * 1.7 + idx;
        k.blob(P.x + Math.cos(a) * P.r * 1.25, P.gy + 1.4, P.z + Math.sin(a) * P.r * 1.25, 1.6 + (b % 2), 1.2, 1.6 + (b % 2), BANDS[(b + idx) % BANDS.length], 0, 0, 0.35);
      }
    }
  }

  private capGeometry(k: Kit, P: Pillar, idx: number): void {
    const top = P.gy + P.h;
    const rt = this.radiusAt(P, P.h);
    k.blob(P.x, top, P.z, rt * 1.05, rt * 0.35, rt * 1.05, VIOLET.stoneDark, 0, 0, 0.3);
    if (P.cap === 1) {
      // hanging garden: moss, violet crowns, glowing veils down the sides
      k.disc(P.x, top + rt * 0.2, P.z, rt * 1.1, 0.6, 10, VIOLET.moss);
      for (let b = 0; b < 3; b++) {
        const a = b * 2.1 + idx;
        const bx = P.x + Math.cos(a) * rt * 0.45, bz = P.z + Math.sin(a) * rt * 0.45;
        k.tube(bx, top, bz, bx, top + 3.5, bz, 0.35, 0.2, 5, VIOLET.trunk, 0, false);
        k.blob(bx, top + 4.6, bz, 3.4, 2.4, 3.4, b % 2 ? VIOLET.orchid : VIOLET.leaf, glowOf(GLOW.leaf, 0.85), 1, 0.25);
      }
      for (let v = 0; v < 8; v++) {
        const a = (v / 8) * Math.PI * 2 + idx;
        const vx = P.x + Math.cos(a) * rt * 1.02, vz = P.z + Math.sin(a) * rt * 1.02;
        const L = 6 + 10 * (jit(v, idx, 4.4) + 0.5);
        k.tube(vx, top + 0.4, vz, vx + Math.cos(a) * 0.6, top - L, vz + Math.sin(a) * 0.6, 0.22, 0.08, 4, VIOLET.glowCyan, glowOf(GLOW.cyan, 1), false);
      }
    } else if (P.cap === 2) {
      // a cyan crystal cluster
      for (let c = 0; c < 6; c++) {
        const a = (c / 6) * Math.PI * 2 + idx;
        const tilt = c === 0 ? 0 : 0.45;
        const L = rt * (c === 0 ? 2.2 : 1.4);
        const bx = P.x + Math.cos(a) * rt * (c === 0 ? 0 : 0.45), bz = P.z + Math.sin(a) * rt * (c === 0 ? 0 : 0.45);
        k.tube(bx, top, bz, bx + Math.cos(a) * L * tilt, top + L, bz + Math.sin(a) * L * tilt, rt * (c === 0 ? 0.32 : 0.2), 0, 5, VIOLET.glowCyan, glowOf(GLOW.cyan, 0.95), false);
      }
    }
  }

  private registerPillar(i: number): void {
    const P = this.pillars[i];
    const C = this.ctx.collapse;
    const w = this.ctx.physics.world;
    const seg = P.h / PSEG;
    // colliders per chunk (cylinders), bound to the D03 segments
    for (let s = 0; s < PSEG; s++) {
      const rm = this.radiusAt(P, seg * (s + 0.5)) * 0.95;
      const c = w.createCollider(RAPIER.ColliderDesc.cylinder(seg / 2, rm).setTranslation(P.x, P.gy + seg * (s + 0.5), P.z).setCollisionGroups(groups(G.WORLD)));
      this.ctx.physics.tag(c, { kind: 'building', material: 'rock' });
      this.cols.push(c);
      P.segCols.push([c.handle]);
    }
    if (!C) return;
    const crownR = this.radiusAt(P, P.h) * 1.1;
    // D03 writes this pillar's own segment index (0…4): its rig slots are i·5 + s in the shared batch
    const slot0 = i * (PSEG + 1);
    const batch = this.batch!;
    const h = C.column({
      base: new THREE.Vector3(P.x, P.gy, P.z),
      height: P.h,
      radius: P.r * 0.95,
      topRadius: this.radiusAt(P, P.h),
      segments: PSEG,
      crown: { radius: crownR, mass: crownR * crownR * 3 * 2400 },
      write: (s, m) => batch.write(slot0 + s, m),
      material: 'stone',
      massPerM: Math.PI * P.r * P.r * 2400 * 0.8,
      name: `pillar ${this.site.key}/${i}`,
      kind: 'tower',
      colliders: P.segCols,
      mode: 'auto',
      color: VIOLET.stone,
      hp: 900 + P.r * 120,
      onFall: () => this.onFall(i),
      onLand: (p) => this.onLand(i, p),
      onRestore: () => {
        P.standing = true;
      },
    });
    P.handle = h;
    // bind the batch instances to D03's segment frames: chunk s = instance i·5 + s, crown = i·5 + 4
    const count = h.count ?? PSEG + 1;
    for (let s = 0; s < count && s <= PSEG; s++) {
      if (!h.segment?.(s, _box)) continue;
      _m.compose(_box.center, _box.quat, _s.set(1, 1, 1));
      batch.bindSegment(slot0 + s, _m, [slot0 + s]);
    }
  }

  private onFall(i: number): void {
    const P = this.pillars[i];
    if (!P.standing) return;
    P.standing = false;
    this.stats.felled++;
    // W05-b: half the garden down = its landmark is a ruin
    let down = 0;
    for (const q of this.pillars) if (!q.standing) down++;
    if (down * 2 >= this.pillars.length) this.ctx.terrain?.giants?.markRuin(this.ax, this.az, 400);
    // its hanging garden's lanterns go off as it goes
    for (let k = 0; k < P.pods; k++) this.podset?.queue(P.pod0 + k, 0.2 + k * 0.15);
  }

  /** Where a felled pillar lands, the next one goes: dominoes. */
  private onLand(i: number, p: THREE.Vector3): void {
    const A = this.pillars[i];
    const dx = p.x - A.x;
    const dz = p.z - A.z;
    const L = Math.sqrt(dx * dx + dz * dz);
    if (L < 1) return;
    const ux = dx / L;
    const uz = dz / L;
    const reach = Math.max(L, A.h) * 1.1;
    for (let j = 0; j < this.pillars.length; j++) {
      const B = this.pillars[j];
      if (j === i || !B.standing || !B.handle) continue;
      const bx = B.x - A.x;
      const bz = B.z - A.z;
      const t = bx * ux + bz * uz;
      if (t < 0 || t > reach) continue;
      const off = Math.abs(bx * uz - bz * ux);
      if (off > B.r + A.r * 0.8 + 2) continue;
      this.dominoes.push([this.time + 0.12 + t / 400, j, ux, uz]);
    }
    this.ctx.fx.dust(p, 1.8, 0xd8c8ec);
  }

  update(dt: number): void {
    this.time += dt;
    if (this.hidden) return;
    this.podset?.update(dt);
    for (let k = this.dominoes.length - 1; k >= 0; k--) {
      const d = this.dominoes[k];
      if (d[0] > this.time) continue;
      this.dominoes.splice(k, 1);
      const B = this.pillars[d[1]];
      if (!B.standing || !B.handle?.topple) continue;
      this.stats.dominoes++;
      B.handle.topple(new THREE.Vector3(d[2], 0, d[3]), { segment: 1 });
      this.ctx.events.emit('collapse.domino', { position: _v.set(B.x, B.gy, B.z), count: this.stats.dominoes + 1 });
    }
  }

  /** Command: fell the outermost pillar toward the garden's heart (the dominoes do the rest). Returns its index or −1. */
  topple(): number {
    const o = this.ctx.origin.offset;
    const cx = this.site.x - o.x;
    const cz = this.site.z - o.z;
    let best = -1;
    let bd = -1;
    for (let i = 0; i < this.pillars.length; i++) {
      const P = this.pillars[i];
      if (!P.standing || !P.handle?.topple) continue;
      const d = (P.x - cx) ** 2 + (P.z - cz) ** 2;
      if (d > bd) {
        bd = d;
        best = i;
      }
    }
    if (best < 0) return -1;
    const P = this.pillars[best];
    const l = Math.sqrt(bd) || 1;
    P.handle!.topple!(new THREE.Vector3((cx - P.x) / l, 0, (cz - P.z) / l), { segment: 1 });
    return best;
  }

  get standing(): number {
    let n = 0;
    for (const P of this.pillars) if (P.standing) n++;
    return n;
  }

  ray(o: THREE.Vector3, d: THREE.Vector3): void {
    if (this.hidden) return;
    this.podset?.ray(o, d, 420, 0.5);
  }

  shift(dx: number, dz: number): void {
    for (const P of this.pillars) {
      P.x -= dx;
      P.z -= dz;
    }
    this.podset?.shift(dx, dz);
  }

  restore(): void {
    for (const P of this.pillars) P.standing = true;
    this.dominoes.length = 0;
    this.podset?.restore();
  }

  setHidden(on: boolean): void {
    if (on === this.hidden) return;
    this.hidden = on;
    this.batch?.setVisible(!on);
    this.podset?.setVisible(!on);
    for (const c of this.cols) c.setEnabled(!on);
  }

  info(): string {
    return `🗿 ${this.name} ${this.site.key}: ${this.standing}/${this.pillars.length} pillars standing (${this.stats.dominoes} dominoes)`;
  }

  view(): { x: number; z: number; heading: number; agl: number } {
    return gardenView(this.site);
  }

  dispose(): void {
    for (const P of this.pillars) P.handle?.unregister();
    for (const c of this.cols) this.ctx.physics.removeCollider(c);
    this.cols.length = 0;
    this.batch?.dispose();
    this.batch = null;
    this.podset?.dispose();
    this.podset = null;
  }
}

/** A viewpoint at the garden's south-east edge, 35 m up, facing its heart (ABSOLUTE). */
export function gardenView(site: GardenSite): { x: number; z: number; heading: number; agl: number } {
  const d = site.R + 90;
  const x = site.x + d * 0.7071;
  const z = site.z + d * 0.7071;
  return { x, z, heading: 315, agl: 35 };
}
