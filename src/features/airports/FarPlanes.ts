import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { hash32 } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import { planeCfg } from '../../plane/FlightModel';
import { PlaneGear } from '../../plane/PlaneGear';
import type { PlaneTypeId, PlaneVisual } from '../../plane/types';
import type { StandData } from '../../world/types';
import type { DestructibleHandle } from '../damage/types';
import type { TaskHandle } from '../../core/Tasks';
import { AIRPORTS } from './config';

/**
 * S02-b · far parked planes. Airports drawn between the near radius (3 km: real PlaneVisuals with LODs and
 * colliders) and the render radius (12 km) park instanced silhouettes on their stands: ONE InstancedMesh per plane
 * type for every far airport at once (the type's merged LOD-2 mesh with the damage variants stripped, vertex colours,
 * one shared material). Each silhouette is a D01 destructible without a physics body: a meteor, a missile or a nuke on
 * a far apron cooks its planes off one by one (D01 chains the secondary blasts), the wrecks stay charred (per-instance
 * colour, slumped) and are still wrecks when you get there (AirportSystem keeps the wrecked stands per site).
 * Instances are written relative to a render origin (the mesh is a top-level scene child: core shifts it).
 */

/** Parked-plane HP and secondary blast radius per type (blasts reach the next stand: the chain walks the line). */
export const STATIC_DMG: Record<string, { hp: number; r: number }> = {
  prop: { hp: 40, r: 24 }, bizjet: { hp: 60, r: 36 }, airliner: { hp: 90, r: 62 }, jumbo: { hp: 120, r: 80 },
  viper: { hp: 55, r: 34 }, hammerhead: { hp: 60, r: 38 }, wraith: { hp: 55, r: 34 },
};

interface TypeRt {
  type: PlaneTypeId;
  geo: THREE.BufferGeometry;
  mesh: THREE.InstancedMesh;
  cap: number;
  /** Root height above the stand at gear rest (m). */
  rest: number;
  dims: { length: number; span: number; height: number };
  tris: number;
}

/** The plane factory's per-type template, as far as the silhouettes need it (PlaneFactory.template). */
interface TemplateLike {
  merged: THREE.BufferGeometry;
  gear: { wheel: THREE.Vector3; radius: number }[];
  dims: { length: number; span: number; height: number };
}

/** One far parked plane (ABSOLUTE stand pose). */
export interface FarPlane {
  siteId: string;
  /** Index in the site's AirportData.stands. */
  idx: number;
  type: PlaneTypeId;
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  wrecked: boolean;
  handle: DestructibleHandle | null;
}

export interface FarSiteInput {
  id: string;
  name: string;
  stands: readonly StandData[];
  /** Stand indices already wrecked (shared with the site runtime: kept in sync both ways). */
  wrecked: Set<number>;
}

const CHAR = new THREE.Color(0.1, 0.085, 0.075);
const WHITE = new THREE.Color(1, 1, 1);
const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _e = new THREE.Euler();
const _m = new THREE.Matrix4();
const _c = new THREE.Vector3();

export class FarPlanes {
  private types = new Map<PlaneTypeId, TypeRt | null>();
  private sites = new Map<string, { input: FarSiteInput; planes: FarPlane[] }>();
  private mat: THREE.MeshStandardMaterial | null = null;
  private warm: THREE.InstancedMesh | null = null;
  private dirty = false;
  private task: TaskHandle | null = null;
  /** Burst report: "<airport>: N parked planes destroyed" once the chain settles. */
  private burst = new Map<string, { n: number; t: number; name: string }>();
  private fires = new Map<string, number>();
  /** Stats for the agent state. */
  readonly stats = { airports: 0, planes: 0, wrecked: 0, draws: 0, tris: 0 };

  constructor(
    private ctx: GameContext,
    private known: (t: string) => t is PlaneTypeId,
    /** A stand's plane was wrecked / restored (ABSOLUTE x/z of the stand: the burning airport's live map mark). */
    private onWreck: (siteId: string, idx: number, wrecked: boolean, ax: number, az: number) => void,
  ) {}

  private material(): THREE.MeshStandardMaterial {
    if (!this.mat) {
      // vertex colours = the paint; low metalness (no env reflections needed at 3+ km); fog fades them into the haze
      this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.15 });
      this.mat.name = 'airports-far-planes';
    }
    return this.mat;
  }

  /** Boot: a hidden one-triangle instanced mesh with the same material/attributes → its program compiles at warm-up. */
  warmup(): void {
    if (this.warm) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9).fill(1), 3));
    g.setIndex([0, 1, 2]);
    const m = new THREE.InstancedMesh(g, this.material(), 1);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(3).fill(1), 3);
    m.name = 'airports-far-warmup';
    m.userData.warmup = true;
    m.userData.noOriginShift = true;
    m.visible = false;
    m.position.set(0, -900, 0);
    this.ctx.engine.scene.add(m);
    this.warm = m;
  }

  // ─────────────────────────────── sites ───────────────────────────────
  /** A rendered airport outside the near radius: park silhouettes on its stands (types build in update()). */
  addSite(input: FarSiteInput): void {
    if (this.sites.has(input.id)) return;
    const planes: FarPlane[] = [];
    input.stands.forEach((st, idx) => {
      if (!this.known(st.type)) return;
      planes.push({ siteId: input.id, idx, type: st.type, ax: st.p.x, ay: st.p.y, az: st.p.z, yaw: st.yaw, wrecked: input.wrecked.has(idx), handle: null });
    });
    this.sites.set(input.id, { input, planes });
    this.dirty = true;
  }

  /** The site went near (real planes take over) or unloaded. */
  removeSite(id: string): void {
    const s = this.sites.get(id);
    if (!s) return;
    for (const fp of s.planes) this.unregister(fp);
    this.sites.delete(id);
    this.burst.delete(id);
    this.fires.delete(id);
    this.dirty = true;
  }

  hasSite(id: string): boolean {
    return this.sites.has(id);
  }

  // ─────────────────────────────── destruction (D01) ───────────────────────────────
  private register(fp: FarPlane): void {
    const dmg = this.ctx.damage;
    const T = this.types.get(fp.type);
    if (!dmg || !T || fp.handle) return;
    const off = this.ctx.origin.offset;
    const D = STATIC_DMG[fp.type] ?? { hp: 70, r: 40 };
    _c.set(fp.ax - off.x, fp.ay + T.rest, fp.az - off.z);
    fp.handle = dmg.register({
      kind: 'plane', material: 'metal', center: _c, half: new THREE.Vector3(T.dims.span / 2, T.dims.height / 2, T.dims.length / 2), yaw: fp.yaw,
      hp: D.hp, explodes: { radius: D.r, impulse: D.r * 0.55, delay: [0.35, 1.2] }, owner: fp,
      onHit: () => {},
      onDestroyed: () => this.wreck(fp),
      onRestore: () => this.unwreck(fp),
    });
  }

  private unregister(fp: FarPlane): void {
    fp.handle?.unregister();
    fp.handle = null;
  }

  private wreck(fp: FarPlane): void {
    if (fp.wrecked || !this.sites.has(fp.siteId)) return;
    fp.wrecked = true;
    this.onWreck(fp.siteId, fp.idx, true, fp.ax, fp.az);
    this.dirty = true;
    const s = this.sites.get(fp.siteId)!;
    // the far wreck burns: a smoke column you can see from the next valley (≤ 3 fires per airport)
    const nf = this.fires.get(fp.siteId) ?? 0;
    const T = this.types.get(fp.type);
    if (nf < 3 && T) {
      this.fires.set(fp.siteId, nf + 1);
      const off = this.ctx.origin.offset;
      _c.set(fp.ax - off.x, fp.ay + T.dims.height * 0.3, fp.az - off.z);
      try {
        this.ctx.fx.fuelFire?.({ position: _c, size: Math.max(5, T.dims.span * 0.35), duration: 120, onWater: false });
      } catch {
        /* fx optional */
      }
    }
    const b = this.burst.get(fp.siteId) ?? { n: 0, t: 0, name: s.input.name };
    b.n++;
    b.t = 2.6;
    this.burst.set(fp.siteId, b);
  }

  private unwreck(fp: FarPlane): void {
    if (!fp.wrecked) return;
    fp.wrecked = false;
    this.onWreck(fp.siteId, fp.idx, false, fp.ax, fp.az);
    this.dirty = true;
  }

  /** D01 restore (reset / restoreAll, AirportSystem forwards it): far wrecks without a live handle come back too. */
  restoreAll(): void {
    for (const s of this.sites.values())
      for (const fp of s.planes)
        if (fp.wrecked) {
          this.unwreck(fp);
          if (!fp.handle) this.register(fp);
        }
    this.fires.clear();
  }

  // ─────────────────────────────── per-type meshes ───────────────────────────────
  /** Built on first use: the type's merged LOD-2 mesh minus damage variants and interiors (position/normal/colour). */
  private buildType(type: PlaneTypeId): TypeRt | null {
    if (this.types.has(type)) return this.types.get(type) ?? null;
    let rt: TypeRt | null = null;
    let visual: PlaneVisual | null = null;
    try {
      // S02 perf: the factory's shared template (its `merged` IS the visuals' 'plane-lod2' geometry, + gear and dims)
      // when it exposes one: no throwaway PlaneVisual per type. Read only (shared by every plane: never disposed here).
      const tpl = (this.ctx.planeModels as unknown as { template?: (t: PlaneTypeId) => TemplateLike | undefined }).template?.(type);
      let src: THREE.BufferGeometry | null = null;
      let rest = 0.5;
      let dims: TypeRt['dims'] | null = null;
      if (tpl?.merged && tpl.gear && tpl.dims) {
        src = tpl.merged;
        rest = PlaneGear.restHeight({ gear: tpl.gear } as unknown as PlaneVisual, planeCfg(type)); // reads .gear only
        dims = { ...tpl.dims };
      } else {
        visual = this.ctx.planeModels.create(type);
        const merged = visual.root.getObjectByName('plane-lod2') as THREE.Mesh | undefined;
        src = merged?.isMesh ? merged.geometry : null;
        rest = PlaneGear.restHeight(visual, planeCfg(type));
        dims = { ...visual.dims };
      }
      if (src && dims) {
        const geo = stripVariants(src);
        const cap = 16;
        const mesh = this.makeMesh(geo, cap, type);
        rt = { type, geo, mesh, cap, rest, dims, tris: (geo.index?.count ?? 0) / 3 };
      }
    } catch (err) {
      reportError(`[airports] far silhouette for ${type} failed`, err);
      rt = null;
    } finally {
      try {
        visual?.dispose();
      } catch {
        /* shared template geometry stays with the factory */
      }
    }
    this.types.set(type, rt);
    return rt;
  }

  private makeMesh(geo: THREE.BufferGeometry, cap: number, type: string): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(geo, this.material(), cap);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3).fill(1), 3);
    mesh.count = 0;
    mesh.visible = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.name = `airports-far-${type}`;
    this.ctx.engine.scene.add(mesh);
    return mesh;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(realDt: number): void {
    if (this.burst.size)
      for (const [id, b] of this.burst) {
        b.t -= realDt;
        if (b.t > 0) continue;
        this.burst.delete(id);
        if (b.n >= 2) this.ctx.events.emit('toast', { text: `🔥 ${b.name}: ${b.n} parked planes cooked off`, ms: 2600 });
      }
    // S02 perf: the type meshes + the instance rewrite run as ctx.tasks slices (Z02 frame budget), not in update
    if (this.dirty && (!this.task || this.task.done || this.task.cancelled)) this.task = this.ctx.tasks.enqueue('airports', this.taskFn, 0);
  }

  /** One missing plane type per slice (a visual is created, its LOD-2 mesh filtered, then disposed: a few ms), then
   * the instance rewrite. */
  private readonly taskFn = (): boolean => {
    if (!this.dirty) {
      this.task = null;
      return true;
    }
    const P = this.ctx.perf;
    if (this.pid < 0) this.pid = P.id('airports.farBuild');
    P.begin(this.pid);
    try {
      for (const s of this.sites.values())
        for (const fp of s.planes)
          if (!this.types.has(fp.type)) {
            this.buildType(fp.type);
            return false;
          }
      this.flush();
    } finally {
      P.end(this.pid);
    }
    this.task = null;
    return true;
  };
  private pid = -1;

  /** Rewrite every instance (≤ a few dozen): on site changes and wrecks only. */
  private flush(): void {
    this.dirty = false;
    const off = this.ctx.origin.offset;
    const q = this.ctx.quality.current;
    // phones on low: only the big ones (a 15 m jet is 4 px at 3 km)
    const minLen = q.terrainViewDistance < 2000 ? AIRPORTS.farMinLengthLow : 0;
    const counts = new Map<PlaneTypeId, number>();
    let planes = 0, wrecked = 0;
    for (const s of this.sites.values())
      for (const fp of s.planes) {
        const T = this.types.get(fp.type);
        if (!T) continue;
        if (!fp.wrecked && !fp.handle) this.register(fp);
        if (T.dims.length < minLen) continue;
        counts.set(fp.type, (counts.get(fp.type) ?? 0) + 1);
      }
    // grow meshes that are too small (rare: doubling)
    for (const [type, n] of counts) {
      const T = this.types.get(type);
      if (!T || n <= T.cap) continue;
      let cap = T.cap;
      while (cap < n) cap *= 2;
      T.mesh.removeFromParent();
      T.mesh.dispose();
      T.mesh = this.makeMesh(T.geo, cap, type);
      T.cap = cap;
    }
    // render origin per type = its first instance (the mesh is a top-level child: core shifts it on originShift)
    const used = new Map<PlaneTypeId, number>();
    let draws = 0, tris = 0;
    for (const s of this.sites.values())
      for (const fp of s.planes) {
        const T = this.types.get(fp.type);
        if (!T || T.dims.length < minLen) continue;
        const i = used.get(fp.type) ?? 0;
        used.set(fp.type, i + 1);
        const mesh = T.mesh;
        if (i === 0) mesh.position.set(fp.ax - off.x, 0, fp.az - off.z);
        const rx = fp.ax - off.x - mesh.position.x, rz = fp.az - off.z - mesh.position.z;
        if (fp.wrecked) {
          // slumped on its belly, a little twisted (deterministic per stand)
          const h = hash32(fp.idx, Math.round(fp.ax), Math.round(fp.az)) / 4294967296;
          _p.set(rx, fp.ay + T.rest * 0.2, rz);
          _e.set(-0.03 - h * 0.05, fp.yaw, (h - 0.5) * 0.16, 'YZX');
          _q.setFromEuler(_e);
          wrecked++;
        } else {
          _p.set(rx, fp.ay + T.rest, rz);
          _q.setFromAxisAngle(UP, fp.yaw);
        }
        _m.compose(_p, _q, _s);
        mesh.setMatrixAt(i, _m);
        mesh.setColorAt(i, fp.wrecked ? CHAR : WHITE);
        planes++;
        tris += T.tris;
      }
    for (const T of this.types.values()) {
      if (!T) continue;
      const n = used.get(T.type) ?? 0;
      T.mesh.count = n;
      T.mesh.visible = n > 0;
      if (n > 0) {
        draws++;
        T.mesh.instanceMatrix.needsUpdate = true;
        if (T.mesh.instanceColor) T.mesh.instanceColor.needsUpdate = true;
        T.mesh.computeBoundingSphere();
      }
    }
    this.stats.airports = this.sites.size;
    this.stats.planes = planes;
    this.stats.wrecked = wrecked;
    this.stats.draws = draws;
    this.stats.tris = Math.round(tris);
  }

  /** qualityChanged: re-filter the small types. */
  markDirty(): void {
    this.dirty = true;
  }

  dispose(): void {
    this.task?.cancel();
    this.task = null;
    for (const id of [...this.sites.keys()]) this.removeSite(id);
    for (const T of this.types.values()) {
      if (!T) continue;
      T.mesh.removeFromParent();
      T.mesh.dispose();
      T.geo.dispose();
    }
    this.types.clear();
    if (this.warm) {
      this.warm.removeFromParent();
      this.warm.geometry.dispose();
      this.warm.dispose();
      this.warm = null;
    }
    this.mat?.dispose();
    this.mat = null;
  }
}

/**
 * The plane shader hides vertices by variant id (aFx.y: 5..8 = torn variants, hidden while intact) and shades the
 * interior (aFx.z < -0.5). A plain material draws everything, so keep only what an intact plane shows from outside.
 */
function stripVariants(src: THREE.BufferGeometry): THREE.BufferGeometry {
  const pos = src.getAttribute('position') as THREE.BufferAttribute;
  const nor = src.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const col = src.getAttribute('color') as THREE.BufferAttribute | undefined;
  const fx = src.getAttribute('aFx') as THREE.BufferAttribute | undefined;
  const index = src.getIndex();
  const n = pos.count;
  const keep = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const vi = fx ? Math.round(fx.getY(i)) : 0;
    const inside = fx ? fx.getZ(i) < -0.5 : false;
    keep[i] = (vi >= 5 && vi <= 8) || inside ? 0 : 1;
  }
  const triCount = index ? index.count : n;
  const remap = new Int32Array(n).fill(-1);
  const out: number[] = [];
  let m = 0;
  for (let t = 0; t + 2 < triCount; t += 3) {
    const a = index ? index.getX(t) : t;
    const b = index ? index.getX(t + 1) : t + 1;
    const c = index ? index.getX(t + 2) : t + 2;
    if (!keep[a] || !keep[b] || !keep[c]) continue;
    for (const v of [a, b, c]) {
      if (remap[v] < 0) remap[v] = m++;
      out.push(remap[v]);
    }
  }
  const P = new Float32Array(m * 3), N = new Float32Array(m * 3), C = new Float32Array(m * 3);
  for (let v = 0; v < n; v++) {
    const r = remap[v];
    if (r < 0) continue;
    P[r * 3] = pos.getX(v);
    P[r * 3 + 1] = pos.getY(v);
    P[r * 3 + 2] = pos.getZ(v);
    if (nor) {
      N[r * 3] = nor.getX(v);
      N[r * 3 + 1] = nor.getY(v);
      N[r * 3 + 2] = nor.getZ(v);
    } else N[r * 3 + 1] = 1;
    if (col) {
      C[r * 3] = col.getX(v);
      C[r * 3 + 1] = col.getY(v);
      C[r * 3 + 2] = col.getZ(v);
    } else C.fill(0.8, r * 3, r * 3 + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(N, 3));
  g.setAttribute('color', new THREE.BufferAttribute(C, 3));
  g.setIndex(m > 65535 ? new THREE.BufferAttribute(Uint32Array.from(out), 1) : new THREE.BufferAttribute(Uint16Array.from(out), 1));
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}
