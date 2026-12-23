import * as THREE from 'three';
import type { GameContext } from '../game/contracts';
import { addTerrainFar } from '../terrain/material';
import { InstancedPool } from './InstancedPool';
import { ImpostorAtlas } from './Impostor';
import { len3 } from './math';
import { warmMaterials } from './warm';

/**
 * Z04 · `ctx.lod`: ONE level-of-detail service for big things (wonders, skylines, landmarks, far fleets).
 *
 *   const id = ctx.lod.add({ owner: 'wonders', ax, ay, az, radius: 600,
 *     near: fullMeshInTheScene, mid: midGeo, far: farGeo, impostor: 'wonders.arch' });   // ABSOLUTE anchor
 *   ctx.lod.bakeImpostor('wonders.arch', templateObject);   // once per kind (16-view atlas, sliced through ctx.tasks)
 *   ctx.lod.update(id, ax, ay, az, yaw); ctx.lod.remove(id); ctx.lod.setSilhouette(id, newFarGeo);   // D02 skylines
 *
 * Level by projected size: px = radius / distance × screenHeight / tan(fov/2) × lodBias: full ≥ 220, mid ≥ 60,
 * far ≥ 12, impostor ≥ 1.5, culled below (and beyond quality.farViewKm, × up to 2 for radii ≥ 500 m); ±12 % hysteresis; every entry is re-evaluated
 * every 4th frame (staggered), no allocation. A missing representation falls to the nearest one that exists
 * (`nearMax`: the near object only within that distance, e.g. a real mesh the camera far plane would clip).
 * mid / far geometries are drawn through Z03 InstancedPools (one draw call per geometry + material), the impostors
 * through the ImpostorAtlas (one draw per atlas page). The default material (`ctx.lod.material`, vertex colours) and
 * the impostor cards carry the W04 far squash + aerial haze: no far plane clips them (30 km horizons for free).
 * The near object stays the caller's (in the scene, moved by the origin shift like any child): we only toggle visible.
 * Owner: T7 (Z04).
 */

export type LodLevel = 0 | 1 | 2 | 3 | 4;
export const LOD_NAMES = ['full', 'mid', 'far', 'impostor', 'culled'] as const;

export interface LodEntry {
  owner: string;
  /** ABSOLUTE anchor (the origin of near / mid / far / the impostor object). */
  ax: number;
  ay: number;
  az: number;
  /** Bounding radius (m, before `scale`) for the projected size. */
  radius: number;
  near?: THREE.Object3D;
  mid?: THREE.BufferGeometry;
  far?: THREE.BufferGeometry;
  /** Impostor kind (ctx.lod.bakeImpostor). */
  impostor?: string;
  /** mid / far material (default: ctx.lod.material = vertex colours + far squash + haze; give geometries a `color`). */
  material?: THREE.Material;
  yaw?: number;
  scale?: number;
  /** The near object only within this distance (m, to the bounding sphere). */
  nearMax?: number;
  /** Always this level (inside farViewKm): skylines that are their own LOD. */
  force?: LodLevel;
  /** Culled beyond this distance (m, to the bounding sphere) instead of quality.farViewKm. */
  maxDist?: number;
  /** Centre of the projected-size test above the anchor (m, before scale; default 0). */
  centerY?: number;
  /** The drawn level changed (what is on screen: the level after fall-backs). */
  onLevel?(level: LodLevel): void;
}

export interface ILod {
  add(e: LodEntry): number;
  update(id: number, ax: number, ay: number, az: number, yaw?: number): void;
  remove(id: number): void;
  /** Replace an entry's far geometry (D02: a gap in the skyline). The caller owns / disposes the old one. */
  setSilhouette(id: number, far: THREE.BufferGeometry): void;
  /** Drawn level of an entry (−1 = unknown id). */
  levelOf(id: number): LodLevel | -1;
  /** Bake `object` as impostor `kind` (sliced, ≤ 4 views per frame); resolves when ready. */
  bakeImpostor(kind: string, object: THREE.Object3D): Promise<void>;
  impostorReady(kind: string): boolean;
  /** Default mid / far material (vertex colours, flat, W04 far squash + haze). Shared, never dispose it. */
  readonly material: THREE.Material;
  /** false = every entry at its finest representation (debug `lod off`). */
  enabled: boolean;
  /** ?lod: tint by level (mid green, far amber, impostor magenta). */
  tint: boolean;
  /** Debug: every entry without its own `force` at this level (−1 = automatic). */
  forceAll: LodLevel | -1;
  readonly stats: LodStats;
}

export interface LodStats {
  entries: number;
  /** entries per drawn level: full, mid, far, impostor, culled */
  levels: number[];
  pools: number;
  evalMs: number;
  impostor: ImpostorAtlas['stats'];
}

declare module '../game/contracts' {
  interface GameContext {
    /** Z04 (T7): the LOD + impostor service (feature 'lod'); optional: `ctx.lod?.add(…)`. */
    lod?: ILod;
  }
}

/** Live tunables (CONFIG.features.lod via the feature's defineFeatureConfig; defaults here for core use). */
export interface LodTunables {
  px: { full: number; mid: number; far: number; cull: number };
  hysteresis: number;
  stagger: number;
  poolCap: number;
  card: { sun: number; amb: number };
}

const TINTS = [new THREE.Vector3(1, 1, 1), new THREE.Vector3(0.55, 1.15, 0.55), new THREE.Vector3(1.25, 0.85, 0.35), new THREE.Vector3(1.2, 0.5, 1.25)];
const ONE = new THREE.Vector3(1, 1, 1);

class Rec {
  level = -1;
  rep = -1;
  slot = -1;
  pool: PoolRef | null = null;
  constructor(
    public id: number,
    public e: LodEntry,
    public ax: number,
    public ay: number,
    public az: number,
    public yaw: number,
    public scale: number,
  ) {}
}

interface PoolRef {
  key: string;
  pool: InstancedPool;
  users: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _cam = new THREE.Vector3();

/** The default material: flat vertex colours in the terrain's air (far squash + haze), tinted per level for ?lod. */
export function makeLodMaterial(name: string, tint: { value: THREE.Vector3 }): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.9, metalness: 0, fog: false });
  m.name = name;
  m.onBeforeCompile = (shader) => {
    addTerrainFar(shader);
    shader.uniforms.uLodTint = tint;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uLodTint;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= uLodTint;');
  };
  m.customProgramCacheKey = () => 'z04-lod-v1';
  return m;
}

export class LodService implements ILod {
  readonly atlas: ImpostorAtlas;
  readonly material: THREE.MeshStandardMaterial;
  private matFar: THREE.MeshStandardMaterial;
  private tintMid = { value: ONE.clone() };
  private tintFar = { value: ONE.clone() };
  private recs = new Map<number, Rec>();
  private list: Rec[] = [];
  private nextId = 1;
  private pools = new Map<string, PoolRef>();
  private frame = 0;
  private waiting: { kind: string; resolve: () => void }[] = [];
  private perfId = -1;
  private _tint = false;
  enabled = true;
  forceAll: LodLevel | -1 = -1;
  readonly stats: LodStats;
  /** Camera (ABSOLUTE) and the px factor of this frame. */
  private cx = 0;
  private cy = 0;
  private cz = 0;
  private kpx = 1000;
  private farView = 20000;

  constructor(
    private ctx: GameContext,
    private cfg: () => LodTunables,
  ) {
    this.atlas = new ImpostorAtlas(ctx);
    this.material = makeLodMaterial('z04.lod.mid', this.tintMid);
    this.matFar = makeLodMaterial('z04.lod.far', this.tintFar);
    this.stats = { entries: 0, levels: [0, 0, 0, 0, 0], pools: 0, evalMs: 0, impostor: this.atlas.stats };
    try {
      warmMaterials(ctx, [{ material: this.material, instanced: true }]);
    } catch {
      /* optional */
    }
  }

  get tint(): boolean {
    return this._tint;
  }
  set tint(on: boolean) {
    this._tint = on;
    this.tintMid.value.copy(on ? TINTS[1] : ONE);
    this.tintFar.value.copy(on ? TINTS[2] : ONE);
    this.atlas.tint.copy(on ? TINTS[3] : ONE);
  }

  // ─────────────────────────────── entries ───────────────────────────────
  add(e: LodEntry): number {
    const id = this.nextId++;
    const r = new Rec(id, e, e.ax, e.ay, e.az, e.yaw ?? 0, e.scale ?? 1);
    for (const g of [e.mid, e.far]) if (g) this.ensureColor(g);
    if (e.near) e.near.visible = false;
    this.recs.set(id, r);
    this.list.push(r);
    this.stats.entries = this.list.length;
    this.camera();
    this.evaluate(r);
    return id;
  }

  update(id: number, ax: number, ay: number, az: number, yaw?: number): void {
    const r = this.recs.get(id);
    if (!r) return;
    r.ax = ax;
    r.ay = ay;
    r.az = az;
    if (yaw !== undefined) r.yaw = yaw;
    if (r.rep === 1 || r.rep === 2) r.pool?.pool.set(r.slot, this.matrix(r));
    else if (r.rep === 3) this.atlas.moveCard(r.slot, ax, ay, az, r.yaw, r.scale);
  }

  remove(id: number): void {
    const r = this.recs.get(id);
    if (!r) return;
    if (r.rep >= 0) this.stats.levels[r.rep]--;
    this.hide(r);
    if (r.e.near) r.e.near.visible = false;
    this.recs.delete(id);
    const i = this.list.indexOf(r);
    if (i >= 0) {
      this.list[i] = this.list[this.list.length - 1];
      this.list.pop();
    }
    this.stats.entries = this.list.length;
  }

  setSilhouette(id: number, far: THREE.BufferGeometry): void {
    const r = this.recs.get(id);
    if (!r) return;
    this.ensureColor(far);
    const shown = r.rep === 2;
    if (shown) this.hide(r);
    r.e.far = far;
    if (shown && !this.show(r, 2)) {
      this.stats.levels[2]--;
      this.stats.levels[4]++;
      r.rep = 4;
    }
  }

  levelOf(id: number): LodLevel | -1 {
    const r = this.recs.get(id);
    return r ? (Math.max(0, r.rep) as LodLevel) : -1;
  }

  bakeImpostor(kind: string, object: THREE.Object3D): Promise<void> {
    this.atlas.register(kind, object);
    return new Promise((resolve) => this.waiting.push({ kind, resolve }));
  }

  impostorReady(kind: string): boolean {
    return this.atlas.ready(kind);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** Once per rendered frame (the feature's uiUpdate, after the camera is placed). */
  tick(now: number): void {
    const perf = this.ctx.perf;
    if (this.perfId < 0) this.perfId = perf.id('lod.eval');
    const t0 = performance.now();
    perf.begin(this.perfId);
    const c = this.cfg();
    this.atlas.update(now, c.card.sun, c.card.amb);
    if (this.waiting.length) {
      for (let i = this.waiting.length - 1; i >= 0; i--) {
        const w = this.waiting[i];
        if (!this.atlas.ready(w.kind)) continue;
        this.waiting.splice(i, 1);
        w.resolve();
      }
    }
    this.camera();
    const n = this.list.length;
    const st = Math.max(1, c.stagger | 0);
    const f = this.frame++ % st;
    for (let i = f; i < n; i += st) this.evaluate(this.list[i]);
    perf.end(this.perfId);
    this.stats.evalMs = this.stats.evalMs * 0.9 + (performance.now() - t0) * 0.1;
  }

  private camera(): void {
    const cam = this.ctx.engine.camera;
    const o = this.ctx.origin.offset;
    cam.getWorldPosition(_cam);
    this.cx = _cam.x + o.x;
    this.cy = _cam.y;
    this.cz = _cam.z + o.z;
    const q = this.ctx.quality.current as { farViewKm?: number; lodBias?: number };
    const bias = q.lodBias ?? 1;
    const h = typeof window !== 'undefined' ? window.innerHeight || 720 : 720;
    this.kpx = (h / Math.tan(((cam.fov || 60) * Math.PI) / 360)) * bias;
    this.farView = (q.farViewKm ?? 20) * 1000;
  }

  private evaluate(r: Rec): void {
    const e = r.e;
    const c = this.cfg();
    const dx = r.ax - this.cx, dy = r.ay + (e.centerY ?? 0) * r.scale - this.cy, dz = r.az - this.cz;
    const d = len3(dx, dy, dz);
    const rad = e.radius * r.scale;
    let L: number;
    // giants reach farther: farViewKm for things ≤ 250 m radius, up to × 2 for ≥ 500 m (wonders, skylines)
    if (d - rad > (e.maxDist ?? this.farView * Math.min(2, Math.max(1, rad / 250)))) L = 4;
    else if (e.force !== undefined) L = e.force;
    else if (this.forceAll >= 0) L = this.forceAll;
    else if (!this.enabled) L = 0;
    else {
      const px = (rad / Math.max(1, d)) * this.kpx;
      const cur = r.level;
      if (cur < 0) L = raw(px, c);
      else {
        const H = c.hysteresis;
        const fine = raw(px / (1 + H), c);
        if (fine < cur) L = fine;
        else {
          const coarse = raw(px / (1 - H), c);
          L = coarse > cur ? coarse : cur;
        }
      }
    }
    r.level = L;
    const rep = this.pick(r, L, d - rad);
    if (rep !== r.rep) {
      if (r.rep >= 0) this.stats.levels[r.rep]--;
      this.hide(r);
      if (rep >= 4 || !this.show(r, rep)) r.rep = 4;
      this.stats.levels[r.rep]++;
      try {
        e.onLevel?.(r.rep as LodLevel);
      } catch (err) {
        console.warn('[lod] onLevel', err);
      }
    }
  }

  /** The representation drawn for a wanted level (fall-backs when one is missing). */
  private pick(r: Rec, L: number, dEdge: number): number {
    if (L >= 4) return 4;
    const e = r.e;
    const near = !!e.near && dEdge <= (e.nearMax ?? Infinity);
    const mid = !!e.mid, far = !!e.far;
    const imp = !!e.impostor && this.atlas.ready(e.impostor);
    switch (L) {
      case 0:
        return near ? 0 : mid ? 1 : far ? 2 : imp ? 3 : 4;
      case 1:
        return mid ? 1 : near ? 0 : far ? 2 : imp ? 3 : 4;
      case 2:
        return far ? 2 : mid ? 1 : imp ? 3 : near ? 0 : 4;
      default:
        return imp ? 3 : far ? 2 : mid ? 1 : 4;
    }
  }

  private hide(r: Rec): void {
    switch (r.rep) {
      case 0:
        if (r.e.near) r.e.near.visible = false;
        break;
      case 1:
      case 2:
        if (r.pool) {
          r.pool.pool.remove(r.slot);
          this.release(r.pool);
          r.pool = null;
        }
        break;
      case 3:
        this.atlas.removeCard(r.slot);
        break;
    }
    r.slot = -1;
    r.rep = -1;
  }

  private show(r: Rec, rep: number): boolean {
    const e = r.e;
    r.rep = rep;
    if (rep === 0) {
      if (e.near) e.near.visible = true;
      return true;
    }
    if (rep === 1 || rep === 2) {
      const geo = rep === 1 ? e.mid! : e.far!;
      const mat = e.material ?? (rep === 1 ? this.material : this.matFar);
      const ref = this.poolFor(geo, mat);
      const s = ref.pool.add(this.matrix(r));
      if (s < 0) {
        this.release(ref);
        r.rep = -1;
        return false;
      }
      r.pool = ref;
      r.slot = s;
      return true;
    }
    if (rep === 3) {
      const h = this.atlas.addCard(e.impostor!, r.ax, r.ay, r.az, r.scale, r.yaw);
      if (h < 0) {
        r.rep = -1;
        return false;
      }
      r.slot = h;
      return true;
    }
    r.rep = -1;
    return false;
  }

  private matrix(r: Rec): THREE.Matrix4 {
    const o = this.ctx.origin.offset;
    _q.setFromAxisAngle(_up, r.yaw);
    return _m.compose(_p.set(r.ax - o.x, r.ay, r.az - o.z), _q, _s.setScalar(r.scale));
  }

  private poolFor(geo: THREE.BufferGeometry, mat: THREE.Material): PoolRef {
    const key = `${geo.uuid}|${mat.uuid}`;
    let ref = this.pools.get(key);
    if (!ref) {
      const pool = new InstancedPool({ owner: 'lod', geometry: geo, material: mat, capacity: Math.max(4, this.cfg().poolCap | 0), name: `lod:${geo.name || 'geo'}` });
      for (const m of pool.meshes) m.frustumCulled = false; // far squash: drawn beyond the far plane
      this.ctx.engine.scene.add(pool.object);
      ref = { key, pool, users: 0 };
      this.pools.set(key, ref);
      this.stats.pools = this.pools.size;
    }
    ref.users++;
    return ref;
  }

  private release(ref: PoolRef): void {
    if (--ref.users > 0) return;
    ref.pool.dispose();
    this.pools.delete(ref.key);
    this.stats.pools = this.pools.size;
  }

  private ensureColor(g: THREE.BufferGeometry): void {
    if (g.getAttribute('color')) return;
    const n = g.getAttribute('position')?.count ?? 0;
    g.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(n * 3).fill(0.8), 3));
  }

  onOriginShift(): void {
    this.atlas.onOriginShift();
  }

  dispose(): void {
    for (const r of this.list) this.hide(r);
    this.list.length = 0;
    this.recs.clear();
    for (const ref of this.pools.values()) ref.pool.dispose();
    this.pools.clear();
    this.atlas.dispose();
    this.material.dispose();
    this.matFar.dispose();
  }
}

function raw(px: number, c: LodTunables): number {
  const p = c.px;
  return px >= p.full ? 0 : px >= p.mid ? 1 : px >= p.far ? 2 : px >= p.cull ? 3 : 4;
}
