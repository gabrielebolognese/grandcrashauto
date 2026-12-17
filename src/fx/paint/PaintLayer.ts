import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { G, groups } from '../../core/Physics';
import { CONFIG } from '../../config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { setUpdateRange } from '../../core/nogc';
import { len2 } from '../../core/math';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { reportError } from '../../core/debugOverlay';
import { PAINT_ATTRS, PAINT_DRIP, PAINT_SAMPLES, PAINT_UNIFORMS, paintDiscGeometry, paintMaterial } from './paintMaterial';
import { PEOPLE_PAINT } from './people';

/**
 * T8-N05 · the paint layer (`ctx.fx.paint`): world-space splats as ONE instanced draw (ring buffer, desktop 4096 /
 * phone 1024 slots; the oldest 6 % fade out ahead of the head), plus a tiny per-car pool (12 slots, parented to the
 * player car: one more draw). Coordinates LOCAL; the world mesh stays at the origin (`noOriginShift`) and live centres
 * are shifted on originShift. Blasts are painted 0.22 s late (the crater is dug, the fireball covers the pop) through
 * a small job queue with a per-frame ray budget.
 */

export type SplatKind = 'ground' | 'wall' | 'ring' | 'slick' | 'hand' | 'powder';
const KIND_ID: Record<SplatKind, number> = { ground: 0, wall: 1, ring: 2, slick: 3, hand: 4, powder: 5 };

export interface SplatOpts {
  /** LOCAL centre (on the surface). */
  x: number; y: number; z: number;
  radius: number;
  /** sRGB hex. */
  color: number;
  /** Surface normal (default up). */
  nx?: number; ny?: number; nz?: number;
  kind?: SplatKind;
  /** 0 plain, 1 UV glow, 2 ink. */
  style?: number;
  /** 16 heights along the normal (PAINT_SAMPLES order); null = flat. */
  heights?: ArrayLike<number> | null;
  seed?: number;
  /** Seconds (paint clock) before it fades (default: forever, until the ring recycles it). */
  life?: number;
  alpha?: number;
  /** Rotation about the normal (rad), default random. */
  angle?: number;
}

export interface BlastPaintOpts {
  /** LOCAL blast centre. */
  x: number; y: number; z: number;
  radius: number;
  color: number;
  style?: number;
  /** Satellite colours: true = mix in other palette colours (pick() called per satellite). */
  pick?: (() => number) | null;
  /** People within it get painted (default true). */
  people?: boolean;
  /** Seconds before it lands (default 0.22). */
  delay?: number;
  /** Wall rays (default true). */
  walls?: boolean;
  /** Satellite count override. */
  satellites?: number;
}

interface Job {
  t: number; x: number; y: number; z: number; r: number; color: number; style: number;
  pick: (() => number) | null; people: boolean; walls: boolean; sats: number; stage: number;
}

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _c = new THREE.Color();
const _m3 = new THREE.Matrix3();
const _ray = new THREE.Raycaster();
const _hits: THREE.Intersection[] = [];
const _heights = new Float32Array(16);
let _rray: RAPIER.Ray | null = null;
const _sp: SplatOpts = { x: 0, y: 0, z: 0, radius: 1, color: 0xffffff };

export const PAINT_CFG = {
  /** Ring sizes (instances). */
  capDesktop: 4096,
  capPhone: 1024,
  /** Oldest share kept fading ahead of the ring head. */
  retireShare: 0.06,
  fadeS: 4,
  /** Rays per frame for queued blast paint. */
  rayBudget: 160,
  /** Drip growth speed (× 3 s). */
  dripSpeed: 1,
  /** People keep their paint this long (s). */
  peopleFade: 45,
  /** Water slicks fade after (s). */
  slickLife: 40,
  /** Rain: one splat retired every this many s at full rain. */
  rainWashS: 0.08,
};

export class SplatBuffer {
  readonly mesh: THREE.Mesh;
  readonly geo: THREE.InstancedBufferGeometry;
  readonly attrs: THREE.InstancedBufferAttribute[] = [];
  readonly arr: Float32Array[] = [];
  head = 0;
  filled = 0;
  private lo = Infinity;
  private hi = -1;

  constructor(readonly cap: number, name: string) {
    const disc = paintDiscGeometry();
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(disc.position, 3));
    g.setAttribute('aSel', new THREE.BufferAttribute(disc.sel, 4));
    g.setIndex(disc.index);
    for (const name of PAINT_ATTRS) {
      const a = new Float32Array(cap * 4);
      const at = new THREE.InstancedBufferAttribute(a, 4).setUsage(THREE.DynamicDrawUsage);
      g.setAttribute(name, at);
      this.attrs.push(at);
      this.arr.push(a);
    }
    g.instanceCount = 0;
    this.geo = g;
    const m = new THREE.Mesh(g, paintMaterial());
    m.name = name;
    m.frustumCulled = false;
    m.renderOrder = 2;
    m.userData.noOriginShift = true;
    m.userData.owner = 'technicolor';
    m.castShadow = false;
    m.receiveShadow = false;
    m.raycast = () => {}; // decals are never picked (scene raycasts, the car splat ray)
    this.mesh = m;
  }

  /** Next slot (ring). */
  take(): number {
    const i = this.head;
    this.head = (this.head + 1) % this.cap;
    if (this.filled < this.cap) this.filled++;
    this.geo.instanceCount = this.filled;
    this.dirty(i);
    return i;
  }

  dirty(i: number): void {
    if (i < this.lo) this.lo = i;
    if (i > this.hi) this.hi = i;
  }

  dirtyAll(): void {
    this.lo = 0;
    this.hi = this.filled - 1;
  }

  upload(): void {
    if (this.hi < this.lo) return;
    const start = this.lo * 4;
    const count = (this.hi - this.lo + 1) * 4;
    for (const a of this.attrs) setUpdateRange(a, count, start);
    this.lo = Infinity;
    this.hi = -1;
  }

  clear(): void {
    this.head = 0;
    this.filled = 0;
    this.geo.instanceCount = 0;
    this.arr[0].fill(0);
    this.lo = Infinity;
    this.hi = -1;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
  }
}

export class PaintLayer {
  private world: SplatBuffer | null = null;
  private carBuf: SplatBuffer | null = null;
  private carParent: THREE.Object3D | null = null;
  /** T8-N05-b: extra buffers their owners drive (traffic car splats): cleared by wash / clear, disposed with the layer. */
  private extra: SplatBuffer[] = [];
  clock = 0;
  private jobs: Job[] = [];
  private jobPool: Job[] = [];
  private peopleHead = 0;
  private retire = 0;
  private rainAcc = 0;
  private offs: (() => void)[] = [];
  private seedN = 1;
  /** Wash wave in progress (paint clock start, local centre). */
  private washT = -1;
  /** Stats. */
  splats = 0;
  blasts = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    const mobile = this.ctx.quality.level === 'low' || (this.ctx.quality as { mobile?: boolean }).mobile === true
      || (typeof navigator !== 'undefined' && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent));
    this.world = new SplatBuffer(mobile ? PAINT_CFG.capPhone : PAINT_CFG.capDesktop, 'fx-paint');
    this.ctx.engine.scene.add(this.world.mesh);
    this.carBuf = new SplatBuffer(12, 'fx-paint-car');
    warmMaterials(this.ctx, [{ material: paintMaterial(), geometry: this.world.geo }]);
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.shift(e.delta.x, e.delta.y ?? 0, e.delta.z)),
      ev.on('carReset', () => this.carBuf?.clear()),
    );
  }

  /**
   * T8-N05-b: a small splat buffer whose splats the caller moves every frame (writes `arr[0..2]` = centre / tangent /
   * normal xyz in LOCAL space, then `setUpdateRange` on those attrs). One more draw call; LOCAL, never origin-shifted.
   */
  attachedBuffer(cap: number, name: string): SplatBuffer {
    const b = new SplatBuffer(cap, name);
    this.ctx.engine.scene.add(b.mesh);
    this.extra.push(b);
    return b;
  }

  /** Write a new splat into an attached buffer (ring slot returned). */
  writeAttached(buf: SplatBuffer, o: SplatOpts): number {
    const i = buf.take();
    this.writeSlot(buf, i, o);
    return i;
  }

  /** Fill the shared options object (callers then tweak kind / normal before writeAttached). */
  opts(x: number, y: number, z: number, r: number, color: number, style = 0): SplatOpts {
    this.resetOpts(_sp, x, y, z, r, color, style);
    return _sp;
  }

  get capacity(): number {
    return this.world?.cap ?? 0;
  }

  get live(): number {
    return this.world?.filled ?? 0;
  }

  // ─────────────────────────────── raw splats ───────────────────────────────
  /** One splat (LOCAL). Returns its slot (-1 = layer off). */
  splat(o: SplatOpts, buf: SplatBuffer | null = this.world): number {
    if (!buf) return -1;
    const i = buf.take();
    this.writeSlot(buf, i, o);
    if (buf === this.world) {
      this.splats++;
      // the oldest few fade out ahead of the head (4 s), so the ring never pops
      const ahead = Math.max(8, Math.floor(buf.cap * PAINT_CFG.retireShare));
      if (buf.filled >= buf.cap - ahead) this.retireSlot(buf, (buf.head + ahead) % buf.cap, PAINT_CFG.fadeS);
    }
    return i;
  }

  private writeSlot(buf: SplatBuffer, i: number, o: SplatOpts): void {
    const [C, T, N, H0, H1, H2, H3, K, L] = buf.arr;
    const j = i * 4;
    let nx = o.nx ?? 0, ny = o.ny ?? 1, nz = o.nz ?? 0;
    const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= nl; ny /= nl; nz /= nl;
    // tangent: walls → cross(up, n) (so the disc's "down" is world down: drips), else a random angle in the plane
    let tx: number, ty: number, tz: number;
    const kind = o.kind ?? 'ground';
    if (kind === 'wall' && Math.abs(ny) < 0.8) {
      tx = nz; ty = 0; tz = -nx;
    } else {
      const a = o.angle ?? Math.random() * Math.PI * 2;
      // any vector not parallel to n, rotated about n
      _v.set(Math.abs(ny) < 0.9 ? 0 : 1, Math.abs(ny) < 0.9 ? 1 : 0, 0);
      _n.set(nx, ny, nz);
      _d.crossVectors(_v, _n).normalize(); // t0
      _v.crossVectors(_n, _d); // b0
      const ca = Math.cos(a), sa = Math.sin(a);
      tx = _d.x * ca + _v.x * sa; ty = _d.y * ca + _v.y * sa; tz = _d.z * ca + _v.z * sa;
    }
    const tl = Math.sqrt(tx * tx + ty * ty + tz * tz) || 1;
    C[j] = o.x; C[j + 1] = o.y; C[j + 2] = o.z; C[j + 3] = Math.max(0.05, o.radius);
    T[j] = tx / tl; T[j + 1] = ty / tl; T[j + 2] = tz / tl; T[j + 3] = kind === 'wall' ? 2.6 : 1;
    N[j] = nx; N[j + 1] = ny; N[j + 2] = nz; N[j + 3] = o.seed ?? ((this.seedN++ * 0.6180339887) % 1);
    const h = o.heights;
    const HS = [H0, H1, H2, H3];
    for (let q = 0; q < 4; q++) {
      const A = HS[q];
      for (let c = 0; c < 4; c++) A[j + c] = h ? h[q * 4 + c] : 0;
    }
    _c.setHex(o.color);
    K[j] = _c.r; K[j + 1] = _c.g; K[j + 2] = _c.b; K[j + 3] = o.alpha ?? 1;
    L[j] = this.clock;
    L[j + 1] = o.life !== undefined && isFinite(o.life) ? this.clock + o.life : 1e9;
    L[j + 2] = o.life !== undefined && isFinite(o.life) ? Math.min(PAINT_CFG.fadeS, o.life * 0.3) : PAINT_CFG.fadeS;
    L[j + 3] = (o.style ?? 0) + 4 * KIND_ID[kind];
  }

  private retireSlot(buf: SplatBuffer, i: number, fade: number, delay = 0): void {
    const L = buf.arr[8];
    const j = i * 4;
    if (buf.arr[0][j + 3] <= 0) return;
    const death = this.clock + delay + fade;
    if (L[j + 1] <= death) return;
    L[j + 1] = death;
    L[j + 2] = fade;
    buf.dirty(i);
  }

  // ─────────────────────────────── surfaces ───────────────────────────────
  /** Surface height under (x, z) from above y (static world colliders first, else the ground). */
  private surfaceY(x: number, y: number, z: number, maxDrop: number): number {
    const { ctx } = this;
    _o.set(x, y, z);
    _d.set(0, -1, 0);
    const hit = ctx.physics.raycast(_o, _d, maxDrop, groups(G.ALL, G.WORLD));
    if (hit) return y - hit.toi;
    try {
      return ctx.world.groundHeightAt(x, z);
    } catch {
      return y - maxDrop;
    }
  }

  private waterY(x: number, z: number): number | null {
    try {
      const w = (this.ctx.terrain as { waterAt?: (x: number, z: number) => number | null } | undefined)?.waterAt?.(x, z);
      if (w !== null && w !== undefined) return w;
      if (this.ctx.world.isDeepWater(x, z)) return CONFIG.world.waterLevel ?? 0;
    } catch {
      /* not ready */
    }
    return null;
  }

  /**
   * A ground splat at (x, z) with r, conformed to the surface below `fromY` (16 sampled heights). Water → a floating
   * slick. `rays` = sample with rays (else ground heights only: far / huge). Returns false when there is no surface.
   */
  ground(x: number, fromY: number, z: number, r: number, color: number, style = 0, kind: SplatKind = 'ground', rays = true, life?: number): boolean {
    if (!this.world) return false;
    const drop = r * 1.5 + 30;
    const cy = rays ? this.surfaceY(x, fromY, z, drop) : this.groundY(x, z);
    const wy = this.waterY(x, z);
    if (fromY - Math.max(cy, wy ?? -1e9) > drop) return false;
    if (wy !== null && wy > cy - 0.05) {
      const sp = _sp;
      this.resetOpts(sp, x, wy, z, r * 1.1, color, style);
      sp.kind = 'slick';
      sp.life = PAINT_CFG.slickLife;
      sp.alpha = 0.8;
      this.splat(sp);
      return true;
    }
    const a = Math.random() * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    // the shader frame for an up normal: t = (ca·t0 + sa·b0) with t0 = cross(x̂, ŷ) = ẑ, b0 = cross(ŷ, ẑ) = x̂
    const tX = sa, tZ = ca; // t = (sa, 0, ca)
    const bX = ca, bZ = -sa; // b = n × t = (ca, 0, -sa)
    const big = r > 60;
    for (let k = 0; k < 16; k++) {
      const s = PAINT_SAMPLES[k];
      const px = x + (tX * s.x + bX * s.z) * r;
      const pz = z + (tZ * s.x + bZ * s.z) * r;
      let hy = rays && !big ? this.surfaceY(px, cy + r * 0.6 + 2, pz, r * 1.6 + 6) : this.groundY(px, pz);
      // a vertex over a wall / cliff edge: keep it near the centre (it hides in the building instead of a sheet)
      const lim = Math.max(1.5, r * 0.45);
      if (hy - cy > lim) hy = cy + lim;
      else if (cy - hy > lim) hy = cy - lim;
      _heights[k] = hy - cy;
    }
    const sp = _sp;
    this.resetOpts(sp, x, cy, z, r, color, style);
    sp.kind = kind;
    sp.heights = _heights;
    sp.angle = a;
    sp.life = life;
    this.splat(sp);
    return true;
  }

  private groundY(x: number, z: number): number {
    try {
      return this.ctx.world.groundHeightAt(x, z);
    } catch {
      return 0;
    }
  }

  private resetOpts(sp: SplatOpts, x: number, y: number, z: number, r: number, color: number, style: number): void {
    sp.x = x; sp.y = y; sp.z = z; sp.radius = r; sp.color = color; sp.style = style;
    sp.nx = 0; sp.ny = 1; sp.nz = 0;
    sp.kind = 'ground'; sp.heights = null; sp.seed = undefined; sp.life = undefined; sp.alpha = undefined; sp.angle = undefined;
  }

  /** A wall splat (point + outward normal), drips running down. */
  wall(x: number, y: number, z: number, nx: number, ny: number, nz: number, r: number, color: number, style = 0): void {
    const sp = _sp;
    this.resetOpts(sp, x, y, z, r, color, style);
    sp.nx = nx; sp.ny = ny; sp.nz = nz;
    sp.kind = Math.abs(ny) < 0.6 ? 'wall' : 'ground';
    this.splat(sp);
  }

  // ─────────────────────────────── blasts ───────────────────────────────
  /** Paint a blast (queued: lands `delay` s later, sampled within the per-frame ray budget). */
  blast(o: BlastPaintOpts): void {
    if (!this.world) return;
    this.blasts++;
    const j = this.jobPool.pop() ?? ({} as Job);
    j.t = this.clock + (o.delay ?? 0.22);
    j.x = o.x; j.y = o.y; j.z = o.z; j.r = o.radius; j.color = o.color; j.style = o.style ?? 0;
    j.pick = o.pick ?? null; j.people = o.people !== false; j.walls = o.walls !== false;
    j.sats = o.satellites ?? Math.min(8, 3 + Math.floor(Math.random() * 6));
    j.stage = 0;
    if (this.jobs.length > 64) this.jobPool.push(this.jobs.shift()!);
    this.jobs.push(j);
    if (j.people) this.people(o.x, o.y, o.z, o.radius * 1.15, o.color, j.t);
  }

  private runJobs(): void {
    let budget = PAINT_CFG.rayBudget;
    for (let k = 0; k < this.jobs.length && budget > 0; ) {
      const j = this.jobs[k];
      if (j.t > this.clock) {
        k++;
        continue;
      }
      // stage 0: the primary splat (17 rays), 1: walls (8 rays), 2..: satellites (1 ray each + 16 ground heights)
      if (j.stage === 0) {
        const r = j.r;
        this.ground(j.x, j.y + Math.min(4, r * 0.3), j.z, r * 0.9, j.color, j.style, 'ground', r < 120);
        budget -= 17;
        j.stage = 1;
      } else if (j.stage === 1) {
        if (j.walls && j.r < 120) this.walls(j);
        budget -= 8;
        j.stage = 2;
      } else if (j.stage - 2 < j.sats) {
        const a = Math.random() * Math.PI * 2;
        const dd = j.r * (0.4 + 0.7 * Math.random());
        const rr = j.r * (0.18 + 0.25 * Math.random());
        const col = j.pick && Math.random() < 0.5 ? j.pick() : j.color;
        this.ground(j.x + Math.cos(a) * dd, j.y + Math.min(4, j.r * 0.3), j.z + Math.sin(a) * dd, rr, col, j.style, 'ground', j.r < 60);
        budget -= j.r < 60 ? 17 : 1;
        j.stage++;
      } else {
        this.jobs.splice(k, 1);
        this.jobPool.push(j);
        continue;
      }
    }
  }

  private walls(j: Job): void {
    const { ctx } = this;
    const reach = j.r * 1.05;
    const world = ctx.physics.world;
    const filter = groups(G.ALL, G.WORLD);
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2 + Math.random() * 0.5;
      _o.set(j.x, j.y + 1 + Math.random() * Math.min(6, j.r * 0.3), j.z);
      _d.set(Math.cos(a), 0, Math.sin(a));
      const ray = (_rray ??= new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }));
      ray.origin = _o;
      ray.dir = _d;
      const hit = world.castRayAndGetNormal(ray, reach, true, undefined, filter);
      if (!hit || hit.timeOfImpact < 0.3) continue;
      const kind = ctx.physics.tagOf(hit.collider.handle)?.kind;
      if (kind !== 'building' && kind !== 'staticProp' && kind !== 'wreck' && kind !== 'misc') continue;
      const n = hit.normal;
      if (Math.abs(n.y) > 0.6) continue;
      const near = 1 - hit.timeOfImpact / reach;
      const rr = Math.max(1.2, j.r * (0.35 + 0.45 * near));
      const px = _o.x + _d.x * hit.timeOfImpact, py = _o.y + rr * 0.25, pz = _o.z + _d.z * hit.timeOfImpact;
      const col = j.pick && Math.random() < 0.35 ? j.pick() : j.color;
      this.wall(px, py, pz, n.x, 0, n.z, rr, col, j.style);
    }
  }

  /**
   * A splat on whatever surface is nearest to (x, y, z) (paint balls: the hit has no normal): probes down and 4 ways
   * (1.6 m), the closest hit wins (wall → a dripping wall splat), else the ground below.
   */
  surfaceSplat(x: number, y: number, z: number, r: number, color: number, style = 0): void {
    const world = this.ctx.physics.world;
    const filter = groups(G.ALL, G.WORLD);
    const ray = (_rray ??= new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }));
    let best = 1.6, nx = 0, ny = 1, nz = 0, found = false;
    for (let k = 0; k < 5; k++) {
      _o.set(x, y + (k === 0 ? 0.8 : 0.2), z);
      if (k === 0) _d.set(0, -1, 0);
      else _d.set(k === 1 ? 1 : k === 2 ? -1 : 0, 0, k === 3 ? 1 : k === 4 ? -1 : 0);
      ray.origin = _o;
      ray.dir = _d;
      const h = world.castRayAndGetNormal(ray, 2.4, true, undefined, filter);
      if (!h) continue;
      const t = k === 0 ? h.timeOfImpact - 0.8 : h.timeOfImpact;
      if (t < best) {
        best = t;
        nx = h.normal.x; ny = h.normal.y; nz = h.normal.z;
        found = true;
      }
    }
    if (!found || ny > 0.6) {
      this.ground(x, y + 1, z, r, color, style, 'ground', true);
      return;
    }
    this.wall(x, y, z, nx, ny, nz, r, color, style);
  }

  /** People inside (x, y, z, r) get this colour (GPU list of 8). */
  people(x: number, y: number, z: number, r: number, color: number, at = this.clock): void {
    const i = this.peopleHead;
    this.peopleHead = (i + 1) % 8;
    PEOPLE_PAINT.uPaintS.value[i].set(x, y, z, r);
    const c = PEOPLE_PAINT.uPaintC.value[i];
    c.set(((color >> 16) & 255) / 255, ((color >> 8) & 255) / 255, (color & 255) / 255, at);
  }

  // ─────────────────────────────── the player's car ───────────────────────────────
  /**
   * 1–3 splats on the player car's body facing (x, y, z) (LOCAL), found by a ray against the car meshes.
   * TODO(T8-N05): replace with a T6 vehicle paint seam (`vehicle.setPaintSplat?`) if one appears.
   */
  car(x: number, y: number, z: number, color: number, n = 2, style = 0, kind: SplatKind = 'ground'): number {
    const { ctx } = this;
    const obj = ctx.vehicle?.object;
    if (!this.carBuf || !obj || !ctx.vehicle.active || ctx.game.mode !== 'car') return 0;
    if (this.carParent !== obj) {
      this.carBuf.mesh.removeFromParent();
      this.carBuf.clear();
      obj.add(this.carBuf.mesh);
      this.carParent = obj;
    }
    obj.updateMatrixWorld(true);
    const cw = _v.setFromMatrixPosition(obj.matrixWorld);
    let made = 0;
    for (let k = 0; k < n; k++) {
      _d.set(x - cw.x, y - cw.y + 1.5, z - cw.z);
      if (_d.lengthSq() < 0.01) _d.set(0, 1, 0);
      _d.normalize();
      _d.x += (Math.random() - 0.5) * 0.9;
      _d.y += Math.random() * 0.6;
      _d.z += (Math.random() - 0.5) * 0.9;
      _d.normalize();
      _o.copy(cw).addScaledVector(_d, 6);
      _ray.set(_o, _d.negate());
      _ray.far = 8;
      _hits.length = 0;
      _ray.intersectObject(obj, true, _hits);
      let hit: THREE.Intersection | null = null;
      for (const h of _hits) {
        if (h.object === this.carBuf.mesh || !h.face || !(h.object as THREE.Mesh).isMesh) continue;
        hit = h;
        break;
      }
      if (!hit || !hit.face) continue;
      _n.copy(hit.face.normal).applyMatrix3(_m3.getNormalMatrix(hit.object.matrixWorld)).normalize();
      // into the car's space
      const inv = _m3.setFromMatrix4(obj.matrixWorld).invert();
      const p = obj.worldToLocal(hit.point.clone());
      _n.applyMatrix3(inv).normalize();
      const sp = _sp;
      this.resetOpts(sp, p.x, p.y, p.z, 0.45 + Math.random() * 0.5, color, style);
      sp.nx = _n.x; sp.ny = _n.y; sp.nz = _n.z;
      sp.kind = kind;
      this.splat(sp, this.carBuf);
      made++;
    }
    return made;
  }

  /** Is the player's car within r of (x, y, z)? */
  carNear(x: number, y: number, z: number, r: number): boolean {
    const obj = this.ctx.vehicle?.object;
    if (!obj || !this.ctx.vehicle.active || this.ctx.game.mode !== 'car') return false;
    const p = obj.position;
    return len2(p.x - x, p.z - z) < r && Math.abs(p.y - y) < r;
  }

  // ─────────────────────────────── wash / clear ───────────────────────────────
  /** Rain-wash wave from the camera outward (~4 s): splats fade ring by ring. */
  wash(): void {
    const buf = this.world;
    if (!buf) return;
    const cam = this.ctx.engine.camera.position;
    const C = buf.arr[0];
    let far = 1;
    for (let i = 0; i < buf.filled; i++) {
      const j = i * 4;
      if (C[j + 3] <= 0) continue;
      far = Math.max(far, len2(C[j] - cam.x, C[j + 2] - cam.z));
    }
    const speed = far / 3.4;
    for (let i = 0; i < buf.filled; i++) {
      const j = i * 4;
      if (C[j + 3] <= 0) continue;
      this.retireSlot(buf, i, 0.6, len2(C[j] - cam.x, C[j + 2] - cam.z) / speed);
    }
    buf.dirtyAll();
    for (const v of PEOPLE_PAINT.uPaintC.value) v.w = Math.min(v.w, this.clock - PAINT_CFG.peopleFade * 0.6);
    this.carBuf?.clear();
    for (const b of this.extra) b.clear();
    this.jobs.length = 0;
    this.washT = this.clock;
  }

  /** Everything goes at once. */
  clear(): void {
    this.world?.clear();
    this.carBuf?.clear();
    for (const b of this.extra) b.clear();
    this.jobs.length = 0;
    for (const v of PEOPLE_PAINT.uPaintS.value) v.w = 0;
  }

  get washing(): boolean {
    return this.washT >= 0 && this.clock - this.washT < 4.2;
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(dt: number): void {
    const buf = this.world;
    if (!buf) return;
    this.clock += dt;
    PAINT_UNIFORMS.uPaintClock.value = this.clock;
    PEOPLE_PAINT.uPaintPeople.value.x = this.clock;
    PEOPLE_PAINT.uPaintPeople.value.w = PAINT_CFG.peopleFade;
    PAINT_DRIP.value = PAINT_CFG.dripSpeed;
    try {
      if (this.jobs.length) this.runJobs();
    } catch (err) {
      reportError('[paint] blast paint failed', err);
      this.jobs.length = 0;
    }
    // rain washes the oldest splats away, one by one
    const rain = GLOBAL_UNIFORMS.uRain.value;
    if (rain > 0.25 && buf.filled > 0) {
      this.rainAcc += dt * rain;
      while (this.rainAcc > PAINT_CFG.rainWashS) {
        this.rainAcc -= PAINT_CFG.rainWashS;
        const start = buf.filled < buf.cap ? 0 : buf.head;
        this.retire = this.retire % buf.filled;
        this.retireSlot(buf, (start + this.retire) % buf.cap, 3);
        this.retire++;
      }
    } else this.rainAcc = 0;
    buf.upload();
    this.carBuf?.upload();
  }

  private shift(dx: number, dy: number, dz: number): void {
    const buf = this.world;
    if (buf) {
      const C = buf.arr[0];
      for (let i = 0; i < buf.filled; i++) {
        const j = i * 4;
        C[j] -= dx;
        C[j + 1] -= dy;
        C[j + 2] -= dz;
      }
      if (buf.filled) buf.dirtyAll();
    }
    for (const j of this.jobs) {
      j.x -= dx;
      j.y -= dy;
      j.z -= dz;
    }
    for (const s of PEOPLE_PAINT.uPaintS.value) {
      s.x -= dx;
      s.y -= dy;
      s.z -= dz;
    }
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.world?.dispose();
    this.carBuf?.dispose();
    for (const b of this.extra) b.dispose();
    this.extra.length = 0;
    this.world = null;
    this.carBuf = null;
    this.carParent = null;
  }
}
