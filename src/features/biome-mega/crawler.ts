import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2, len3 } from '../../core/math';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { PlaceDef } from '../../game/registry';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { sampleBiome } from '../../terrain/gen/field';
import { baseHeight } from '../../terrain/gen/height';
import { hash2 } from '../../terrain/gen/noise';
import { BLOCK, gridBlock, trenchCut, wallLineDist } from '../../terrain/gen/walls';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import type { WonderDust } from '../wonders/Dust';
import { KIND, createWallMaterial, wallBoxGeometry } from './material';
import type { MegaSound } from './sound';

/**
 * B19 · the dead machines: tracked crawlers and bucket-wheel diggers 300–800 m long, rusting where they stopped, one
 * per 25 km² (5 km lattice, salt 7200, off the walls / trenches / plateau edges, B19 dominant). Drawn within 14 km as
 * TWO instanced draws (boxes + cylinders, the wall material's 'machine' steel), fixed box colliders within 1.5 km and
 * a D01 handle per machine (parts: tracks, hull, cab, boom, REACTOR housing).
 *
 * THE CRAWLER WAKES (once per machine): a hit on the reactor housing (or `crawler wake`) → it shudders, the reactor
 * glows, the tracks grind 150 m forward in sparks, dust and falling rust plates, crushing what is in front (D01
 * 'impact' along the footprint, a kinematic body shoves cars), then the boom collapses to the ground, the reactor whines
 * and blows (F01 'huge', 150 m). The burnt hulk stays where it stopped until a world restore.
 */

const CELL = 5000;
const SALT = 7200;
const SHOW_R = 14000;
const COL_R = 1500;
const MOVE = 150;
const T_SHUDDER = 3;
const T_MOVE = 18;
const T_BOOM = 3.2;
const T_BLOW = 4;

export interface CrawlerSite {
  key: string;
  ax: number;
  az: number;
  yaw: number;
  /** Length (m), digger (bucket wheel) or crawler (dragline). */
  L: number;
  digger: boolean;
  y: number;
}

interface Part {
  cyl: boolean;
  /** 0 body · 1 boom · 2 reactor · 3 track. */
  group: number;
  c: [number, number, number];
  s: [number, number, number];
  /** Euler XYZ (rad). */
  r: [number, number, number];
  kind: number;
}

interface Machine {
  site: CrawlerSite;
  parts: Part[];
  /** Boom pivot (model x, y) and its rest angle (rad, about the model z axis). */
  pivot: [number, number];
  boom0: number;
  boomDown: number;
  /** 0 dead · 1 waking (t) · 2 burnt (moved). */
  state: number;
  t: number;
  move: number;
  boomA: number;
  glow: number;
  burnt: number;
  i0: number;
  n: number;
  c0: number;
  cn: number;
  cols: RAPIER.Collider[];
  body: RAPIER.RigidBody | null;
  handle: DestructibleHandle | null;
  crushT: number;
  sparkT: number;
  blown: boolean;
  boomLanded: boolean;
}

/** Crawler site of a lattice cell (pure from the seed + the biome check passed in). */
export function crawlerSite(seed: number, i: number, j: number, accept: (ax: number, az: number) => boolean): CrawlerSite | null {
  if (hash2(seed, i, j, SALT) > 0.8) return null;
  const ax = (i + 0.2 + 0.6 * hash2(seed, i, j, SALT + 1)) * CELL;
  const az = (j + 0.2 + 0.6 * hash2(seed, i, j, SALT + 2)) * CELL;
  if (wallLineDist(seed, ax, az) < 900) return null;
  if (trenchCut(seed, ax, az) > 0) return null;
  gridBlock(seed, ax, az);
  if (BLOCK.kind === 2 || (BLOCK.w > 0.02 && BLOCK.w < 0.98)) return null;
  if (!accept(ax, az)) return null;
  const L = 300 + 500 * hash2(seed, i, j, SALT + 3);
  return { key: `${i}.${j}`, ax, az, yaw: hash2(seed, i, j, SALT + 4) * Math.PI * 2, L, digger: hash2(seed, i, j, SALT + 5) < 0.35, y: baseHeight(ax, az, seed) };
}

/** The machine's parts in model space (x = length, forward +x; y up; base at 0). */
function buildParts(s: CrawlerSite): { parts: Part[]; pivot: [number, number]; boom0: number; boomDown: number } {
  const L = s.L;
  const P: Part[] = [];
  const box = (group: number, c: [number, number, number], sz: [number, number, number], kind: number = KIND.machine, r: [number, number, number] = [0, 0, 0]) => P.push({ cyl: false, group, c, s: sz, r, kind });
  const cyl = (group: number, c: [number, number, number], sz: [number, number, number], kind: number = KIND.machine, r: [number, number, number] = [0, 0, 0]) => P.push({ cyl: true, group, c, s: sz, r, kind });
  const tw = 0.12 * L;
  const th = 0.09 * L;
  for (const sd of [-1, 1]) {
    box(3, [0, th / 2, sd * 0.22 * L], [0.8 * L, th, tw], KIND.rubble);
    // track pads (the rhythm along the side)
    for (let k = 0; k < 10; k++) box(3, [(-0.38 + k * 0.084) * L, th * 0.5, sd * (0.22 * L + tw * 0.52)], [0.05 * L, th * 0.9, 0.02 * L], KIND.metal);
  }
  box(0, [0, th + 0.06 * L, 0], [0.75 * L, 0.12 * L, 0.5 * L]);
  box(0, [-0.04 * L, th + 0.17 * L, 0], [0.55 * L, 0.1 * L, 0.42 * L]);
  // cab tower
  box(0, [0.28 * L, th + 0.3 * L, 0.08 * L], [0.12 * L, 0.18 * L, 0.14 * L]);
  box(0, [0.28 * L, th + 0.36 * L, 0.08 * L], [0.125 * L, 0.025 * L, 0.145 * L], KIND.tower);
  // reactor housing (the weak spot) + its stacks
  cyl(2, [-0.2 * L, th + 0.28 * L, -0.05 * L], [0.16 * L, 0.13 * L, 0.16 * L]);
  cyl(2, [-0.2 * L, th + 0.35 * L, -0.05 * L], [0.17 * L, 0.012 * L, 0.17 * L], KIND.metal);
  for (const k of [-1, 1]) cyl(0, [-0.31 * L, th + 0.34 * L, k * 0.12 * L], [0.03 * L, 0.18 * L, 0.03 * L], KIND.metal);
  // mast + cables (body)
  box(0, [0.16 * L, th + 0.42 * L, -0.02 * L], [0.03 * L, 0.35 * L, 0.03 * L], KIND.metal);
  // the boom (boom space: x along it from the pivot, y up)
  const pivot: [number, number] = [0.34 * L, th + 0.24 * L];
  const Lb = (s.digger ? 0.62 : 0.72) * L;
  box(1, [Lb / 2, 0, 0], [Lb, 0.05 * L, 0.06 * L]);
  box(1, [Lb / 2, 0.04 * L, 0], [Lb * 0.9, 0.012 * L, 0.035 * L], KIND.metal);
  for (let k = 1; k < 6; k++) box(1, [(k / 6) * Lb, 0.03 * L, 0], [0.008 * L, 0.06 * L, 0.06 * L], KIND.metal);
  if (s.digger) {
    // the bucket wheel (120 m at 500 m): axis along z
    const R0 = 0.12 * L;
    cyl(1, [Lb, 0, 0], [2 * R0, 0.045 * L, 2 * R0], KIND.machine, [Math.PI / 2, 0, 0]);
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      box(1, [Lb + Math.cos(a) * R0, Math.sin(a) * R0, 0], [0.04 * L, 0.03 * L, 0.06 * L], KIND.metal, [0, 0, a]);
    }
  } else {
    // a dragline bucket hanging from the tip
    box(1, [Lb, -0.12 * L, 0], [0.008 * L, 0.24 * L, 0.008 * L], KIND.metal);
    box(1, [Lb, -0.26 * L, 0], [0.08 * L, 0.05 * L, 0.06 * L]);
  }
  const boom0 = (s.digger ? 12 : 28) * (Math.PI / 180);
  // the boom drops until its tip touches the ground
  const boomDown = -Math.asin(Math.min(0.95, (pivot[1] - 0.02 * L) / Lb));
  return { parts: P, pivot, boom0, boomDown };
}

const _m = new THREE.Matrix4();
const _mg = new THREE.Matrix4();
const _mb = new THREE.Matrix4();
const _off = new THREE.Matrix4().makeTranslation(0, -0.5, 0);
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

export class CrawlerSystem {
  readonly boxes: THREE.InstancedMesh;
  readonly cyls: THREE.InstancedMesh;
  private readonly material: THREE.MeshStandardMaterial;
  private readonly aBox: THREE.InstancedBufferAttribute;
  private readonly aCyl: THREE.InstancedBufferAttribute;
  private readonly machines = new Map<string, Machine>();
  /** Woken machines (state survives the record being dropped): key → moved metres. */
  private readonly woken = new Map<string, number>();
  private readonly anchor = { x: 0, z: 0 };
  private megaIdx = -2;
  private scanT = 0;
  private dirty = false;
  private clock = 0;
  readonly stats = { machines: 0, instances: 0, colliders: 0, woken: 0, blown: 0 };

  constructor(
    private ctx: GameContext,
    private sound: MegaSound,
    private dust: WonderDust,
  ) {
    this.material = createWallMaterial(ctx);
    this.material.name = 'mega.crawler';
    const bg = wallBoxGeometry();
    this.aBox = new THREE.InstancedBufferAttribute(new Float32Array(2048 * 4), 4);
    bg.setAttribute('aSlab', this.aBox);
    this.boxes = new THREE.InstancedMesh(bg, this.material, 2048);
    const cg = new THREE.CylinderGeometry(0.5, 0.5, 1, 20, 1, false);
    cg.translate(0, 0.5, 0);
    cg.deleteAttribute('uv');
    this.aCyl = new THREE.InstancedBufferAttribute(new Float32Array(256 * 4), 4);
    cg.setAttribute('aSlab', this.aCyl);
    this.cyls = new THREE.InstancedMesh(cg, this.material, 256);
    for (const m of [this.boxes, this.cyls]) {
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.count = 0;
      m.frustumCulled = false;
      m.castShadow = false;
      m.receiveShadow = true;
      m.userData.owner = 'mega';
    }
    this.aBox.setUsage(THREE.DynamicDrawUsage);
    this.aCyl.setUsage(THREE.DynamicDrawUsage);
    this.boxes.name = 'mega.crawlers';
    this.cyls.name = 'mega.crawlers.cyl';
  }

  init(): void {
    this.ctx.engine.scene.add(this.boxes, this.cyls);
  }

  materials(): { material: THREE.Material; instanced: true; geometry: THREE.BufferGeometry }[] {
    return [
      { material: this.material, instanced: true, geometry: this.boxes.geometry },
      { material: this.material, instanced: true, geometry: this.cyls.geometry },
    ];
  }

  private accept = (ax: number, az: number): boolean => {
    if (this.megaIdx === -2) this.megaIdx = biomeIndexOf('mega');
    return this.megaIdx >= 0 && sampleBiome(ax, az, CONFIG.game.seed).a === this.megaIdx;
  };

  /** Sites within r m of an ABSOLUTE point, nearest first. */
  sitesNear(ax: number, az: number, r: number): CrawlerSite[] {
    const seed = CONFIG.game.seed;
    const out: CrawlerSite[] = [];
    const i0 = Math.floor((ax - r) / CELL);
    const i1 = Math.floor((ax + r) / CELL);
    const j0 = Math.floor((az - r) / CELL);
    const j1 = Math.floor((az + r) / CELL);
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++) {
        const m = this.machines.get(`${i}.${j}`);
        const s = m ? m.site : crawlerSite(seed, i, j, this.accept);
        if (s && len2(s.ax - ax, s.az - az) <= r) out.push(s);
      }
    out.sort((a, b) => len2(a.ax - ax, a.az - az) - len2(b.ax - ax, b.az - az));
    return out;
  }

  private focusAbs(): { x: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return { x: f.x + o.x, z: f.z + o.z };
  }

  nearestSite(): CrawlerSite | null {
    const f = this.focusAbs();
    let best: CrawlerSite | null = null;
    let bd = Infinity;
    for (const m of this.machines.values()) {
      const d = len2(m.site.ax - f.x, m.site.az - f.z);
      if (d < bd) {
        bd = d;
        best = m.site;
      }
    }
    return best;
  }

  private machine(s: CrawlerSite): Machine {
    let m = this.machines.get(s.key);
    if (m) return m;
    const b = buildParts(s);
    m = {
      site: s, parts: b.parts, pivot: b.pivot, boom0: b.boom0, boomDown: b.boomDown, state: 0, t: 0, move: 0, boomA: b.boom0, glow: 0, burnt: 0,
      i0: 0, n: 0, c0: 0, cn: 0, cols: [], body: null, handle: null, crushT: 0, sparkT: 0, blown: false, boomLanded: false,
    };
    const w = this.woken.get(s.key);
    if (w !== undefined) {
      m.state = 2;
      m.move = w;
      m.boomA = b.boomDown;
      m.burnt = 1;
      m.blown = true;
    }
    this.machines.set(s.key, m);
    this.dirty = true;
    return m;
  }

  update(dt: number, realDt: number, near: boolean): void {
    this.clock += realDt;
    this.flush();
    this.scanT -= realDt;
    if (this.scanT <= 0) {
      this.scanT = 2;
      this.scan(near);
    }
    let anim = false;
    for (const m of this.machines.values()) if (m.state === 1) {
      this.step(m, dt);
      anim = true;
    }
    if (this.dirty) this.rebuild();
    else if (anim) for (const m of this.machines.values()) if (m.state === 1) this.write(m);
    this.near();
  }

  private scan(near: boolean): void {
    const f = this.focusAbs();
    const keep = new Set<string>();
    if (near) for (const s of this.sitesNear(f.x, f.z, SHOW_R)) keep.add(this.machine(s).site.key);
    for (const [k, m] of this.machines) {
      if (keep.has(k) || m.state === 1) continue;
      this.dropNear(m);
      this.machines.delete(k);
      this.dirty = true;
    }
    if (keep.size !== this.stats.machines) this.dirty = true;
    this.stats.machines = this.machines.size;
  }

  // ─────────────────────────────── instances ───────────────────────────────

  /** _m = part p of machine m (anchor-relative). */
  private partMatrix(m: Machine, p: Part, shake: number): THREE.Matrix4 {
    const s = m.site;
    // base: position + yaw + the move along +x (+ shudder)
    const fwdX = Math.cos(s.yaw);
    const fwdZ = -Math.sin(s.yaw);
    _p.set(s.ax + fwdX * m.move - this.anchor.x + shake * (Math.random() - 0.5), s.y - 2 + shake * 0.5 * (Math.random() - 0.5), s.az + fwdZ * m.move - this.anchor.z + shake * (Math.random() - 0.5));
    _q.setFromAxisAngle(UP, s.yaw);
    _s.set(1, 1, 1);
    _mb.compose(_p, _q, _s);
    // part local
    _e.set(p.r[0], p.r[1], p.r[2]);
    _q.setFromEuler(_e);
    _p.set(p.c[0], p.c[1], p.c[2]);
    _s.set(Math.max(0.3, p.s[0]), Math.max(0.3, p.s[1]), Math.max(0.3, p.s[2]));
    _m.compose(_p, _q, _s).multiply(_off);
    if (p.group === 1) {
      // boom space → model: pivot + rotation about z
      _q.setFromAxisAngle(_v.set(0, 0, 1), m.boomA);
      _p.set(m.pivot[0], m.pivot[1], 0);
      _s.set(1, 1, 1);
      _mg.compose(_p, _q, _s);
      _m.premultiply(_mg);
    }
    return _m.premultiply(_mb);
  }

  private rebuild(): void {
    this.dirty = false;
    const f = this.focusAbs();
    const o = this.ctx.origin.offset;
    this.anchor.x = Math.round(f.x / 128) * 128;
    this.anchor.z = Math.round(f.z / 128) * 128;
    this.boxes.position.set(this.anchor.x - o.x, 0, this.anchor.z - o.z);
    this.cyls.position.copy(this.boxes.position);
    let nb = 0;
    let nc = 0;
    const AB = this.aBox.array as Float32Array;
    const AC = this.aCyl.array as Float32Array;
    for (const m of this.machines.values()) {
      m.i0 = nb;
      m.c0 = nc;
      for (let pi = 0; pi < m.parts.length; pi++) {
        const p = m.parts[pi];
        this.partMatrix(m, p, 0);
        const glow = p.group === 2 ? m.glow : 0;
        const seed = (hash2(3, pi, 0, 7201) + m.site.L) % 17;
        const A = p.cyl ? AC : AB;
        let i: number;
        if (p.cyl) {
          if (nc >= 256) continue;
          i = nc++;
          this.cyls.setMatrixAt(i, _m);
        } else {
          if (nb >= 2048) continue;
          i = nb++;
          this.boxes.setMatrixAt(i, _m);
        }
        A[i * 4] = p.kind;
        A[i * 4 + 1] = m.burnt;
        A[i * 4 + 2] = seed;
        A[i * 4 + 3] = glow;
      }
      m.n = nb - m.i0;
      m.cn = nc - m.c0;
    }
    this.boxes.count = nb;
    this.cyls.count = nc;
    for (const x of [this.boxes, this.cyls]) {
      x.instanceMatrix.clearUpdateRanges();
      x.instanceMatrix.needsUpdate = true;
    }
    this.aBox.clearUpdateRanges();
    this.aCyl.clearUpdateRanges();
    this.aBox.needsUpdate = true;
    this.aCyl.needsUpdate = true;
    this.stats.instances = nb + nc;
  }

  /** Rewrite one waking machine's instances (same order as rebuild). */
  private write(m: Machine): void {
    let ib = m.i0;
    let ic = m.c0;
    const shake = m.t < T_SHUDDER ? 0.9 : m.t < T_SHUDDER + T_MOVE ? 0.35 : 0;
    const AB = this.aBox.array as Float32Array;
    const AC = this.aCyl.array as Float32Array;
    for (const p of m.parts) {
      this.partMatrix(m, p, shake);
      const glow = p.group === 2 ? m.glow : 0;
      if (p.cyl) {
        if (ic >= m.c0 + m.cn) continue;
        this.cyls.setMatrixAt(ic, _m);
        AC[ic * 4 + 1] = m.burnt;
        AC[ic * 4 + 3] = glow;
        ic++;
      } else {
        if (ib >= m.i0 + m.n) continue;
        this.boxes.setMatrixAt(ib, _m);
        AB[ib * 4 + 1] = m.burnt;
        AB[ib * 4 + 3] = glow;
        ib++;
      }
    }
    this.boxes.instanceMatrix.needsUpdate = true;
    this.cyls.instanceMatrix.needsUpdate = true;
    this.aBox.needsUpdate = true;
    this.aCyl.needsUpdate = true;
  }

  // ─────────────────────────────── the wake ───────────────────────────────

  /** Wake a machine (false when it already woke). */
  wake(m: Machine): boolean {
    if (m.state !== 0) return false;
    m.state = 1;
    m.t = 0;
    m.boomLanded = false;
    this.stats.woken++;
    const c = this.reactorLocal(m, _v);
    const cam = this.ctx.engine.camera.position;
    const d = len3(c.x - cam.x, c.y - cam.y, c.z - cam.z);
    this.sound.grind(d, T_SHUDDER + T_MOVE);
    this.ctx.events.emit('wonders.sfx', { kind: 'groan', position: c.clone(), size: m.site.L * 2 });
    this.ctx.events.emit('toast', { text: `⚙️ THE CRAWLER WAKES · ${Math.round(m.site.L)} m of rusting steel starts to move` });
    try {
      (this.ctx as unknown as { director?: { request?(o: unknown): boolean } }).director?.request?.({ position: c.clone(), kind: 'mega.crawler', radius: m.site.L, predictedAt: T_SHUDDER + T_MOVE + T_BOOM + 1, score: 2 });
    } catch {
      /* F03 off */
    }
    // the move needs a kinematic body: rebuild the colliders
    this.dropCols(m);
    return true;
  }

  /** Reactor housing centre (LOCAL). */
  private reactorLocal(m: Machine, out: THREE.Vector3): THREE.Vector3 {
    const s = m.site;
    const L = s.L;
    const o = this.ctx.origin.offset;
    const lx = -0.2 * L + m.move;
    const lz = -0.05 * L;
    const c = Math.cos(s.yaw);
    const sn = Math.sin(s.yaw);
    return out.set(s.ax + lx * c + lz * sn - o.x, s.y + 0.09 * L + 0.34 * L, s.az - lx * sn + lz * c - o.z);
  }

  /** A model point (x, y, z) of machine m → LOCAL. */
  private local(m: Machine, x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const s = m.site;
    const o = this.ctx.origin.offset;
    const lx = x + m.move;
    const c = Math.cos(s.yaw);
    const sn = Math.sin(s.yaw);
    return out.set(s.ax + lx * c + z * sn - o.x, s.y + y, s.az - lx * sn + z * c - o.z);
  }

  private step(m: Machine, dt: number): void {
    const ctx = this.ctx;
    m.t += dt;
    const L = m.site.L;
    m.glow = Math.min(1.6, m.glow + dt * 0.25);
    if (m.t < T_SHUDDER) {
      if (Math.random() < dt * 6) {
        this.local(m, (Math.random() - 0.5) * 0.7 * L, 0.2 * L * Math.random(), (Math.random() - 0.5) * 0.5 * L, _v);
        this.dust.spill(_v.x, _v.y, _v.z, 25 + 30 * Math.random());
      }
      return;
    }
    const tm = m.t - T_SHUDDER;
    if (tm < T_MOVE) {
      // ease in / out over the move
      const u = tm / T_MOVE;
      m.move = MOVE * (u * u * (3 - 2 * u));
      if (m.body && ctx.physics.world.bodies.contains(m.body.handle)) {
        this.local(m, 0, 0, 0, _v);
        m.body.setNextKinematicTranslation(_v);
      }
      // sparks at the tracks, rust plates falling, dust rolling
      if ((m.sparkT -= dt) <= 0) {
        m.sparkT = 0.12;
        const cam = ctx.engine.camera.position;
        for (const sd of [-1, 1]) {
          this.local(m, (Math.random() - 0.3) * 0.8 * L, 0.04 * L, sd * 0.28 * L, _v);
          if (_v.distanceTo(cam) < 3000) ctx.fx.sparks(_v, _v2.set(0, 1, 0), 1.5);
          if (Math.random() < 0.4) this.dust.puff(_v.x, _v.y, _v.z, sd * 4, 2, 0, 30 + 20 * Math.random(), 3, 14, 0.5, 0.15, 0.3, 0.3);
        }
        if (Math.random() < 0.35) {
          this.local(m, (Math.random() - 0.5) * 0.6 * L, 0.3 * L, (Math.random() - 0.5) * 0.4 * L, _v);
          if (_v.distanceTo(cam) < 2500) {
            try {
              ctx.damage?.debris.burst(_v.clone(), { count: 3, size: 3 + L * 0.006, look: 'metal', color: 0x8a4a2a, speed: 6 });
            } catch {
              /* D01 off */
            }
          }
        }
      }
      // crush whatever is in front of the tracks
      if ((m.crushT -= dt) <= 0) {
        m.crushT = 0.5;
        this.local(m, 0.42 * L, 0.05 * L, 0, _v);
        try {
          ctx.damage?.apply({ position: _v.clone(), radius: 0.28 * L, impulse: 30, kind: 'impact', source: 'mega.crawler', sourceRef: this, falloff: 'smooth' });
        } catch {
          /* D01 off */
        }
      }
      return;
    }
    m.move = MOVE;
    const tb = tm - T_MOVE;
    if (tb < T_BOOM) {
      // the boom collapses (accelerating)
      const u = Math.min(1, tb / T_BOOM);
      m.boomA = m.boom0 + (m.boomDown - m.boom0) * u * u;
      return;
    }
    m.boomA = m.boomDown;
    if (!m.boomLanded) {
      m.boomLanded = true;
      const Lb = (m.site.digger ? 0.62 : 0.72) * L;
      this.local(m, m.pivot[0] + Math.cos(m.boomDown) * Lb, 2, 0, _v);
      this.dust.impact(_v.x, _v.y, _v.z, 0.25 * L, 0.7, 14);
      ctx.events.emit('wonders.sfx', { kind: 'land', position: _v.clone(), size: L });
      try {
        ctx.damage?.apply({ position: _v.clone(), radius: 0.2 * L, impulse: 40, kind: 'crush', source: 'mega.crawler', sourceRef: this, falloff: 'smooth' });
      } catch {
        /* D01 off */
      }
      const cam = ctx.engine.camera.position;
      this.sound.whine(_v.distanceTo(cam), T_BLOW - 0.3);
    }
    if (tb > T_BOOM + T_BLOW && !m.blown) {
      m.blown = true;
      m.burnt = 1;
      m.glow = 0;
      this.stats.blown++;
      const c = this.reactorLocal(m, _v);
      try {
        ctx.fx.blast?.({ position: c.clone(), tier: 'huge', radius: 150, fireball: 60, source: 'mega.crawler', sourceRef: this });
      } catch {
        /* F01 off */
      }
      ctx.fx.fuelFire?.({ position: c.clone(), size: 0.1 * L, duration: 40, onWater: false });
      ctx.events.emit('bigMoment', { position: c.clone(), score: 2.2, kind: 'mega.crawler', radius: 300 });
    }
    if (tb > T_BOOM + T_BLOW + 0.5) {
      m.state = 2;
      this.woken.set(m.site.key, MOVE);
      this.dropCols(m);
      this.dirty = true;
    }
  }

  // ─────────────────────────────── near: colliders, D01 ───────────────────────────────

  private near(): void {
    const f = this.focusAbs();
    const o = this.ctx.origin.offset;
    let cols = 0;
    for (const m of this.machines.values()) {
      const d = len2(m.site.ax - f.x, m.site.az - f.z);
      if (d > COL_R + m.site.L) {
        this.dropNear(m);
        continue;
      }
      if (!m.cols.length && !m.body) this.buildCols(m, o.x, o.z);
      if (!m.handle && m.state === 0) this.makeHandle(m);
      if (m.handle && m.state !== 0) this.dropHandle(m);
      cols += m.cols.length;
    }
    this.stats.colliders = cols;
  }

  private buildCols(m: Machine, ox: number, oz: number): void {
    const s = m.site;
    const L = s.L;
    const world = this.ctx.physics.world;
    let body: RAPIER.RigidBody | null = null;
    if (m.state === 1) {
      this.local(m, 0, 0, 0, _v);
      body = world.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(_v.x, _v.y, _v.z).setRotation(_q.setFromAxisAngle(UP, s.yaw)));
      m.body = body;
    }
    const add = (x: number, y: number, z: number, hx: number, hy: number, hz: number) => {
      let desc: RAPIER.ColliderDesc;
      if (body) desc = R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z);
      else {
        this.local(m, x, y, z, _v);
        _q.setFromAxisAngle(UP, s.yaw);
        desc = R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
      }
      desc.setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
      const c = world.createCollider(desc, body ?? undefined);
      this.ctx.physics.tag(c, { kind: 'building', material: 'metal' });
      m.cols.push(c);
    };
    void ox;
    void oz;
    const th = 0.09 * L;
    for (const sd of [-1, 1]) add(0, th / 2, sd * 0.22 * L, 0.4 * L, th / 2, 0.06 * L);
    add(0, th + 0.06 * L, 0, 0.375 * L, 0.06 * L, 0.25 * L);
    add(-0.04 * L, th + 0.17 * L, 0, 0.275 * L, 0.05 * L, 0.21 * L);
    add(0.28 * L, th + 0.3 * L, 0.08 * L, 0.06 * L, 0.09 * L, 0.07 * L);
    add(-0.2 * L, th + 0.3 * L, -0.05 * L, 0.08 * L, 0.07 * L, 0.08 * L);
  }

  private dropCols(m: Machine): void {
    for (const c of m.cols) if (!m.body) this.ctx.physics.removeCollider(c);
    m.cols.length = 0;
    if (m.body) {
      this.ctx.physics.removeBody(m.body);
      m.body = null;
    }
  }

  private makeHandle(m: Machine): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const s = m.site;
    const L = s.L;
    this.local(m, 0, 0.25 * L, 0, _v);
    try {
      m.handle = dmg.register({
        kind: 'structure',
        material: 'metal',
        center: _v.clone(),
        half: new THREE.Vector3(0.42 * L, 0.25 * L, 0.3 * L),
        yaw: s.yaw,
        hp: Infinity,
        height: 0.5 * L,
        noTarget: false,
        owner: this,
        // part 0 = the reactor housing (model space, yawed frame offsets)
        parts: [
          { offset: new THREE.Vector3(-0.2 * L, 0.09 * L + 0.04 * L, -0.05 * L), half: new THREE.Vector3(0.09 * L, 0.08 * L, 0.09 * L), hp: Infinity, material: 'metal' },
          { offset: new THREE.Vector3(0.05 * L, -0.05 * L, 0), half: new THREE.Vector3(0.4 * L, 0.15 * L, 0.3 * L), hp: Infinity, material: 'metal' },
        ],
        onHit: (_h, hit) => this.onHit(m, hit),
      });
    } catch {
      m.handle = null;
    }
  }

  private dropHandle(m: Machine): void {
    if (!m.handle) return;
    try {
      m.handle.unregister();
    } catch {
      /* gone */
    }
    m.handle = null;
  }

  private pendingWake: Machine | null = null;

  private onHit(m: Machine, hit: DamageHit): void {
    if (m.state !== 0) return;
    // the reactor housing (part 0), or any hard hit near it
    const c = this.reactorLocal(m, _v2);
    const near = hit.point.distanceTo(c) < 0.14 * m.site.L;
    if ((hit.part === 0 || near) && hit.amount > 500) this.pendingWake = m;
  }

  private dropNear(m: Machine): void {
    if (m.state !== 1) this.dropCols(m);
    this.dropHandle(m);
  }

  /** Woken machines dead again, back where they stood. */
  restore(): void {
    this.woken.clear();
    for (const m of this.machines.values()) {
      this.dropNear(m);
      this.dropCols(m);
      m.state = 0;
      m.t = 0;
      m.move = 0;
      m.boomA = m.boom0;
      m.glow = 0;
      m.burnt = 0;
      m.blown = false;
    }
    this.dirty = true;
  }

  onOriginShift(_dx: number, _dz: number): void {
    // instances are anchor-relative (the meshes move with the shift); records are ABSOLUTE
  }

  /** `crawler …` words. */
  command(w: string[]): string {
    const sub = w[0] ?? 'wake';
    const f = this.focusAbs();
    if (sub === 'go' || sub === 'goto') {
      const s = this.sitesNear(f.x, f.z, 30000)[0] ?? this.siteFromBiome();
      if (!s) return 'error: no dead crawler found (biome go mega)';
      const air = w.includes('air');
      const back = air ? s.L + 1400 : s.L * 0.75 + 140;
      const fx = Math.cos(s.yaw);
      const fz = -Math.sin(s.yaw);
      // stand in front of it (its tracks will come at you)
      const x = s.ax + fx * back;
      const z = s.az + fz * back;
      const hd = (((Math.atan2(-fx, fz) * 180) / Math.PI) % 360 + 360) % 360;
      const rep = this.ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} ${air ? `agl ${Math.round(s.L * 0.6)}` : 'alt ground'} heading ${Math.round(hd)}${w.includes('car') ? ' as car' : ''}`);
      if (rep.startsWith('error')) return rep;
      return `🚜 a dead ${s.digger ? 'bucket-wheel digger' : 'crawler'}, ${Math.round(s.L)} m long, rusting where it stopped · hit its reactor housing (or 'crawler wake')`;
    }
    if (sub === 'wake' || sub === 'hit') {
      let best: Machine | null = null;
      let bd = 20000;
      for (const m of this.machines.values()) {
        if (m.state !== 0) continue;
        const d = len2(m.site.ax - f.x, m.site.az - f.z);
        if (d < bd) {
          bd = d;
          best = m;
        }
      }
      if (!best) return 'error: no sleeping crawler within 20 km (crawler go first)';
      const c = this.reactorLocal(best, _v);
      try {
        this.ctx.fx.blast?.({ position: c.clone(), tier: 'medium', damage: false, source: 'mega.crawler' });
      } catch {
        /* F01 off */
      }
      this.wake(best);
      return `⚙️ the ${best.site.digger ? 'digger' : 'crawler'} ${(bd / 1000).toFixed(1)} km away wakes: 150 m forward in ${T_MOVE} s, then its boom falls and the reactor blows (150 m)`;
    }
    if (sub === 'list') return JSON.stringify(this.sitesNear(f.x, f.z, 15000).slice(0, 8).map((s) => ({ key: s.key, km: Math.round(len2(s.ax - f.x, s.az - f.z) / 100) / 10, L: Math.round(s.L), digger: s.digger })));
    return 'error: crawler go [air|car] | wake | list';
  }

  /** The nearest site around the nearest B19 site (far away). */
  private siteFromBiome(): CrawlerSite | null {
    const f = this.focusAbs();
    const b = this.ctx.terrain?.findBiome?.('mega', f.x, f.z);
    return b ? (this.sitesNear(b.ax, b.az, 15000)[0] ?? null) : null;
  }

  places(): PlaceDef[] {
    const s = this.nearestSite();
    if (!s) return [];
    const fx = Math.cos(s.yaw);
    const fz = -Math.sin(s.yaw);
    const back = s.L * 0.75 + 140;
    return [{ id: 'mega.dead-crawler', name: 'Megastructure wastes · Dead Crawler', icon: '🚜', category: 'biome', feature: 'mega', ax: s.ax + fx * back, az: s.az + fz * back, ring: 3, blurb: `A ${Math.round(s.L)} m ${s.digger ? 'bucket-wheel digger' : 'tracked crawler'} frozen mid-task. Hit its reactor housing and it wakes.`, arrive: { agl: 3, speed: 0, heading: Math.round((((Math.atan2(-fx, fz) * 180) / Math.PI) % 360 + 360) % 360) } }];
  }

  status(): Record<string, unknown> {
    return { ...this.stats, waking: [...this.machines.values()].filter((m) => m.state === 1).map((m) => ({ key: m.site.key, t: Math.round(m.t), move: Math.round(m.move) })) };
  }

  /** Called by the system each frame after D01 callbacks (a wake asked from inside onHit starts here). */
  flush(): void {
    if (this.pendingWake) {
      const m = this.pendingWake;
      this.pendingWake = null;
      this.wake(m);
    }
  }

  dispose(): void {
    for (const m of this.machines.values()) {
      this.dropNear(m);
      this.dropCols(m);
    }
    this.machines.clear();
    this.boxes.geometry.dispose();
    this.cyls.geometry.dispose();
    this.material.dispose();
    this.boxes.removeFromParent();
    this.cyls.removeFromParent();
  }
}
