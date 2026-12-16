import * as THREE from 'three';
import { CONFIG } from '../config';
import type { SurfaceMaterial } from '../core/Physics';
import { GLOBAL_UNIFORMS } from '../core/uniforms';
import type { GameContext, ITerrain } from '../game/contracts';
import type { Pose } from '../world/types';
import { ColliderChunks } from './Colliders';
import { Features } from './Features';
import { BIOME, BIOME_NAMES, shadeAt, SURF_NAMES } from './gen/biome';
import { CorridorSet } from './gen/carve';
import type { ChunkData } from './gen/chunk';
import { cityBeach, coastDistance, lakeLevelAt, newInfo, oceanDistanceAbs, rectDist, sampleTerrain, SEA_WALL_Z, SHORE_Z } from './gen/height';
import { GEO_STATS, halcyonSea, seaSigned, shoreToward } from './gen/geo';
import type { RingMesh } from './gen/ring';
import type { ScatterData } from './gen/scatterTypes';
import { buildChunk } from './gen/chunk';
import { buildScatter } from './gen/scatter';
import { buildTile, type TileMesh } from './gen/tile';
import { createFoliageMaterial, createRotorMaterial, createSolidMaterial, createTerrainMaterial, createWaterMaterial, updateTerrainUniforms } from './material';
import { MountainRing } from './MountainRing';
import { ScatterRenderer } from './Scatter';
import { TileManager } from './TileManager';
import { WorkerPool, type JobType } from './WorkerPool';

/**
 * Endless procedural terrain beyond the city + airport (SPEC-PART3 §2–§3, §10).
 *  - Generation: pure functions in ./gen (ABSOLUTE coords, seeded), run in a 2–4 worker pool (./worker.ts).
 *  - Render: quadtree LOD tiles in one BatchedMesh (TileManager), distant mountain ring, instanced scatter.
 *  - Physics: 128 m heightfield colliders near the focus (ColliderChunks), exact same triangles as the L0 tiles.
 *  - Coast features: lighthouse, fishing pier, sea wall, summit viewpoint, lakes (Features).
 * All public queries take LOCAL coordinates (absolute = local + ctx.origin.offset).
 */
export class Terrain implements ITerrain {
  readonly name = 'terrain';
  private pool!: WorkerPool;
  private tiles!: TileManager;
  private colliders!: ColliderChunks;
  private scatter!: ScatterRenderer;
  private ring!: MountainRing;
  private features!: Features;
  private mats: THREE.Material[] = [];
  private ready = false;
  private suspended = false;
  private focus = new THREE.Vector3();
  private hasFocus = false;
  private viewDist = 2200;
  private frame = 0;
  private groundUnderCam = 0;
  private info = newInfo();
  private corrCache = new Map<number, CorridorSet>();
  private camAbs = new THREE.Vector3();
  private uploadMs = 0;
  private uploadMsMax = 0;
  /** decaying per-section maxima (ms) for profiling */
  private prof: Record<string, number> = { pump: 0, select: 0, upload: 0, vis: 0, colliders: 0, scatter: 0, ring: 0, features: 0 };
  private profT = 0;
  private tick(name: string): void {
    const t = performance.now();
    const ms = t - this.profT;
    this.profT = t;
    const p = this.prof[name] * 0.995;
    this.prof[name] = ms > p ? ms : p;
  }

  constructor(private ctx: GameContext) {}

  get pois(): { id: string; name: string; icon: string; pose: Pose }[] {
    return this.features?.pois ?? [];
  }

  init(): void {
    const { ctx } = this;
    const terrainMat = createTerrainMaterial(ctx);
    const foliage = createFoliageMaterial(ctx);
    const rock = createSolidMaterial(ctx, 'terrain.rock', 'ground', 0.92);
    const solid = createSolidMaterial(ctx, 'terrain.solid', 'building', 0.8);
    const rotor = createRotorMaterial();
    const water = createWaterMaterial();
    this.mats.push(terrainMat, foliage, rock, solid, rotor, water);

    this.pool = new WorkerPool((type, key, data, ms) => this.onResult(type, key, data, ms));
    this.pool.start(CONFIG.game.seed);
    this.tiles = new TileManager(terrainMat, this.pool);
    this.tiles.onLakes = (lakes) => this.features.addLakes(lakes, ctx.origin.offset.x, ctx.origin.offset.z);
    this.colliders = new ColliderChunks(ctx.physics, this.pool);
    this.scatter = new ScatterRenderer(ctx, this.pool, { foliage, rock, solid, rotor });
    this.ring = new MountainRing(terrainMat, this.pool);
    this.features = new Features(ctx.physics, solid, water);
    this.features.build(ctx.origin.offset.x, ctx.origin.offset.z);
    this.addHalcyonShore();

    const scene = ctx.engine.scene;
    scene.add(this.tiles.mesh, this.ring.mesh, this.scatter.group, this.features.group);

    ctx.events.on('originShift', ({ delta }) => {
      this.tiles.onOriginShift(delta.x, delta.z);
      this.scatter.onOriginShift(delta.x, delta.z);
      this.features.onOriginShift(delta.x, delta.z);
      this.focus.x -= delta.x;
      this.focus.z -= delta.z;
    });
    ctx.events.on('qualityChanged', () => this.scatter.applyQuality());
    this.ready = true;
    if (ctx.debug) (window as unknown as { __terrain?: Terrain }).__terrain = this;
  }

  /** Before the title screen: the tiles around the spawn are generated + uploaded (short, capped). */
  async warmup(): Promise<void> {
    if (!this.ready) return;
    const sp = this.ctx.world?.data?.spawn?.position;
    const cam = this.ctx.engine.camera;
    if (sp && !this.hasFocus) {
      this.focus.set(sp.x, sp.y, sp.z);
      this.hasFocus = true;
    }
    const t0 = performance.now();
    const cap = 3500;
    this.scatter.unlimited = true;
    this.colliders.maxBuildsPerFrame = 8;
    while (performance.now() - t0 < cap) {
      this.step(0, cam, 1e9);
      const s = this.tiles.stats;
      if (this.frame > 4 && s.holes === 0 && this.pool.pending === 0) break;
      await new Promise((r) => setTimeout(r, 16));
    }
    this.scatter.unlimited = false;
    this.colliders.maxBuildsPerFrame = 1;
    console.info(`[terrain] warmup ${Math.round(performance.now() - t0)} ms, tiles ${this.tiles.stats.drawn}, holes ${this.tiles.stats.holes}`);
  }

  setFocus(pos: THREE.Vector3): void {
    this.focus.copy(pos);
    this.hasFocus = true;
  }

  /**
   * G07 flat worlds: pause streaming, hide tiles / ring / scatter / features, remove the heightfield colliders.
   * Resuming rebuilds everything around the focus (sample caches stay warm).
   */
  setSuspended(on: boolean): void {
    if (!this.ready || on === this.suspended) return;
    this.suspended = on;
    this.tiles.mesh.visible = !on;
    this.ring.mesh.visible = !on;
    this.scatter.group.visible = !on;
    this.features.setEnabled(!on);
    if (on) this.colliders.clearColliders();
  }

  get isSuspended(): boolean {
    return this.suspended;
  }

  /**
   * W01: "Halcyon Sea Shore" — the far (south) shore of the home sea, on the tallest cliff top found along it,
   * facing back across the water toward the city.
   */
  private addHalcyonShore(): void {
    const H = halcyonSea();
    let best: { x: number; z: number; yaw: number; h: number } | null = null;
    for (let x = -4000; x <= 10000; x += 1000) {
      if (seaSigned(x, H.cz).c > -300) continue; // start in open water
      const sh = shoreToward(x, H.cz, x, H.cz + 40000);
      if (sh.z <= H.cz) continue;
      // a little inland of the lip, on the plateau
      const ix = sh.x - Math.sin(sh.yaw) * 40;
      const iz = sh.z - Math.cos(sh.yaw) * 40;
      const h = sampleTerrain(ix, iz, this.info);
      if (this.info.coast < 10) continue;
      if (!best || h > best.h) best = { x: ix, z: iz, yaw: sh.yaw, h };
    }
    if (!best) return;
    const off = this.ctx.origin.offset;
    this.features.pois.push({
      id: 'halcyon-shore',
      name: 'Halcyon Sea Shore',
      icon: '🌊',
      ax: best.x,
      az: best.z,
      pose: { position: { x: best.x - off.x, y: best.h + 0.6, z: best.z - off.z }, yaw: best.yaw },
    });
  }

  update(dt: number): void {
    if (!this.ready || this.suspended) return;
    this.scatter.updateFallen(dt);
    const t0 = performance.now();
    this.step(dt, this.ctx.engine.camera, CONFIG.terrain.uploadBudgetMs);
    const ms = performance.now() - t0;
    this.uploadMs = this.uploadMs * 0.95 + ms * 0.05;
    if (this.frame > 60) this.uploadMsMax = Math.max(this.uploadMsMax * 0.999, ms);
  }

  private step(dt: number, cam: THREE.PerspectiveCamera, budgetMs: number): void {
    this.frame++;
    const off = this.ctx.origin.offset;
    const T = CONFIG.terrain;
    const q = this.ctx.quality.current as typeof this.ctx.quality.current & { terrainViewDistance?: number };
    const camX = cam.position.x + off.x;
    const camZ = cam.position.z + off.z;
    const camY = cam.position.y;
    this.camAbs.set(camX, camY, camZ);
    if (this.frame % 4 === 1) {
      const g = this.colliders.heightAt(camX, camZ);
      this.groundUnderCam = g === g ? g : sampleTerrain(camX, camZ, this.info);
    }
    const alt = Math.max(0, camY - this.groundUnderCam - 60);
    this.viewDist = Math.min(T.maxViewDistance, (q.terrainViewDistance ?? 2200) * (1 + (T.altitudeView * alt) / 1000));
    const lvl = this.ctx.quality.level;
    const lod0 = lvl === 'low' ? T.lodRadius.low : lvl === 'high' ? T.lodRadius.high : T.lodRadius.medium;

    this.profT = performance.now();
    this.pool.pump(budgetMs);
    this.tick('pump');
    const deadline = performance.now() + budgetMs;
    if (this.frame % Math.max(1, T.selectEvery) === 1 || T.selectEvery <= 1) {
      this.tiles.select(camX, camY, camZ, this.groundUnderCam, this.viewDist, lod0);
    }
    this.tick('select');
    this.tiles.upload(deadline, off.x, off.z);
    this.tick('upload');
    this.tiles.updateVisibility(cam, off.x, off.z);
    this.tiles.prune();
    this.tick('vis');

    const fx = (this.hasFocus ? this.focus.x : cam.position.x) + off.x;
    const fz = (this.hasFocus ? this.focus.z : cam.position.z) + off.z;
    this.colliders.update(fx, fz, off.x, off.z, deadline);
    this.tick('colliders');
    this.scatter.update(camX, camY, camZ, this.groundUnderCam, off.x, off.z, deadline);
    this.tick('scatter');
    this.ring.update(camX, camZ, this.viewDist);
    this.tick('ring');
    this.features.update(dt, camX, camZ);
    updateTerrainUniforms(cam, this.viewDist, q.terrainViewDistance ?? 2200);
    this.tick('features');
  }

  private onResult(type: JobType, key: number, data: unknown, _ms: number): void {
    const off = this.ctx.origin.offset;
    if (type === 'tile') this.tiles.onTile(key, data as TileMesh);
    else if (type === 'chunk') this.colliders.onChunk(data as ChunkData);
    else if (type === 'scatter') this.scatter.onScatter(data as ScatterData);
    else if (type === 'ring') this.ring.onRing(key, data as RingMesh, off.x, off.z);
  }

  // ─────────────────────────────── queries (LOCAL coordinates) ───────────────────────────────

  private inFlat(ax: number, az: number): boolean {
    const W = CONFIG.world;
    return rectDist(ax, az, W.cityBounds) < 0 || rectDist(ax, az, W.airportBounds) < 0;
  }

  private flatLevel(ax: number, az: number): number {
    if (az > SEA_WALL_Z + 0.4) return cityBeach(ax, az);
    const W = CONFIG.world as typeof CONFIG.world & { airportElevation?: number };
    return rectDist(ax, az, W.airportBounds) < 0 ? (W.airportElevation ?? 0) : 0;
  }

  /** Corridor set for the 256 m cell around a point (main-thread fallback path). */
  private corridorsAt(ax: number, az: number): CorridorSet {
    const cs = 256;
    const i = Math.floor(ax / cs);
    const j = Math.floor(az / cs);
    const k = (i + 40000) * 80000 + (j + 40000);
    let c = this.corrCache.get(k);
    if (!c) {
      c = CorridorSet.forRect(i * cs, j * cs, (i + 1) * cs, (j + 1) * cs);
      if (this.corrCache.size > 64) this.corrCache.delete(this.corrCache.keys().next().value!);
      this.corrCache.set(k, c);
    }
    return c;
  }

  private heightAbs(ax: number, az: number): number {
    if (this.inFlat(ax, az)) return this.flatLevel(ax, az);
    const h = this.ready ? this.colliders.heightAt(ax, az) : NaN;
    if (h === h) return h;
    let n = sampleTerrain(ax, az, this.info);
    if (this.info.flat >= 0) {
      const c = this.corridorsAt(ax, az);
      if (!c.empty) n = c.carve(n, ax, az);
    }
    return n;
  }

  blastTrees(center: THREE.Vector3, radius: number): number {
    if (!this.ready) return 0;
    const off = this.ctx.origin.offset;
    return this.scatter.blastTrees(center, radius, off.x, off.z);
  }

  hitTrees(center: THREE.Vector3, quat: THREE.Quaternion, half: THREE.Vector3, vel: THREE.Vector3): number {
    if (!this.ready) return 0;
    const off = this.ctx.origin.offset;
    return this.scatter.hitTrees(center, quat, half, vel, off.x, off.z);
  }

  heightAt(x: number, z: number): number {
    const off = this.ctx.origin.offset;
    return this.heightAbs(x + off.x, z + off.z);
  }

  private snowLine(): number {
    return GLOBAL_UNIFORMS.uSnowLine.value - GLOBAL_UNIFORMS.uSnow.value * 420;
  }

  private codesAbs(ax: number, az: number): { surf: number; biome: number; flat: number; h: number } {
    const c = this.ready ? this.colliders.sampleCodes(ax, az) : null;
    const h = this.heightAbs(ax, az);
    if (c) return { surf: c.surf, biome: c.biome, flat: c.flat / 255, h };
    // fallback: evaluate the colour/biome function with a local slope estimate
    const hx = this.heightAbs(ax + 2, az);
    const hz = this.heightAbs(ax, az + 2);
    const gx = (hx - h) / 2;
    const gz = (hz - h) / 2;
    const ny = 1 / Math.sqrt(1 + gx * gx + gz * gz);
    sampleTerrain(ax, az, this.info);
    this.info.h = h;
    const s = shadeAt(ax, az, this.info, ny, 0, 2, 0.5);
    return { surf: s.surf, biome: s.biome, flat: ny, h };
  }

  surfaceAt(x: number, z: number): SurfaceMaterial {
    const off = this.ctx.origin.offset;
    const ax = x + off.x;
    const az = z + off.z;
    if (this.inFlat(ax, az)) return az > SEA_WALL_Z + 0.4 ? 'sand' : 'asphalt';
    const c = this.codesAbs(ax, az);
    if (c.h > this.snowLine() && c.flat > 0.6) return 'snow';
    return SURF_NAMES[c.surf] as SurfaceMaterial;
  }

  biomeAt(x: number, z: number): string {
    const off = this.ctx.origin.offset;
    const ax = x + off.x;
    const az = z + off.z;
    if (rectDist(ax, az, CONFIG.world.cityBounds) < 0) return 'city';
    if (rectDist(ax, az, CONFIG.world.airportBounds) < 0) return 'airport';
    const c = this.codesAbs(ax, az);
    if (c.h > this.snowLine() && c.flat > 0.6 && c.biome !== BIOME.ocean && c.biome !== BIOME.lake) return 'snow';
    return BIOME_NAMES[c.biome] ?? 'meadow';
  }

  waterAt(x: number, z: number): number | null {
    const off = this.ctx.origin.offset;
    const ax = x + off.x;
    const az = z + off.z;
    const wl = CONFIG.world.waterLevel;
    if (this.inFlat(ax, az)) return az > SHORE_Z && this.flatLevel(ax, az) < wl ? wl : null;
    const h = this.heightAbs(ax, az);
    const lake = lakeLevelAt(ax, az);
    if (lake === lake && h < lake) return lake;
    if (h < wl && coastDistance(ax, az) < 120) return wl;
    return null;
  }

  oceanDistance(x: number, z: number): number {
    const off = this.ctx.origin.offset;
    return oceanDistanceAbs(x + off.x, z + off.z);
  }

  /** W01: signed distance to the nearest sea at a LOCAL point (> 0 land, < 0 offshore) + its cliffiness. */
  seaDistance(x: number, z: number): { c: number; cliff: number; noise: boolean } {
    const off = this.ctx.origin.offset;
    const S = seaSigned(x + off.x, z + off.z);
    return { c: S.c, cliff: S.cliff, noise: S.which === 1 };
  }

  isReady(x: number, z: number, radius: number): boolean {
    if (!this.ready) return false;
    const off = this.ctx.origin.offset;
    const ax = x + off.x;
    const az = z + off.z;
    const W = CONFIG.world;
    const r = Math.max(1, radius);
    const inside = (b: { minX: number; maxX: number; minZ: number; maxZ: number }) => ax - r >= b.minX && ax + r <= b.maxX && az - r >= b.minZ && az + r <= b.maxZ;
    if (inside(W.cityBounds) || inside(W.airportBounds)) return true;
    if (this.colliders.isReady(ax, az, r)) return true;
    this.colliders.requestArea(ax, az, r + 64);
    return false;
  }

  /**
   * Determinism check (debug): the same chunk / tile / scatter generated on the main thread and in two different
   * workers must hash identically (and across page reloads).
   */
  async debugDeterminism(): Promise<Record<string, string[]>> {
    const seed = CONFIG.game.seed;
    const hash = (...arrs: ArrayBufferView[]) => {
      let x = 2166136261 >>> 0;
      for (const a of arrs) {
        const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
        for (let i = 0; i < u.length; i++) x = Math.imul(x ^ u[i], 16777619) >>> 0;
      }
      return x.toString(16).padStart(8, '0');
    };
    const hc = (d: ChunkData) => hash(d.heights, d.surf, d.biome);
    const ht = (d: TileMesh) => hash(d.positions, d.colors, d.index);
    const hs = (d: ScatterData) => hash(d.counts, d.mats, d.cols, d.ranks);
    const C = { cx: 15, cz: -24 };
    const Tl = { level: 1, tx: 14, tz: -20 };
    const S = { cx: 20, cz: -30 };
    const out: Record<string, string[]> = { chunk: [], tile: [], scatter: [] };
    out.chunk.push(hc(buildChunk(C.cx, C.cz, seed)));
    out.tile.push(ht(buildTile(Tl.level, Tl.tx, Tl.tz, seed)));
    out.scatter.push(hs(buildScatter(S.cx, S.cz, seed)));
    for (const w of [0, 1]) {
      out.chunk.push(hc((await this.pool.runOnce({ type: 'chunk', ...C }, w)) as ChunkData));
      out.tile.push(ht((await this.pool.runOnce({ type: 'tile', ...Tl }, w)) as TileMesh));
      out.scatter.push(hs((await this.pool.runOnce({ type: 'scatter', ...S }, w)) as ScatterData));
    }
    return out;
  }

  /** Debug / smoke numbers. */
  debugStats(): Record<string, unknown> {
    return {
      tiles: { ...this.tiles.stats },
      colliders: { ...this.colliders.stats },
      scatter: { ...this.scatter.stats },
      pool: { workers: this.pool.size, pending: this.pool.pending, ...this.pool.stats },
      viewDist: Math.round(this.viewDist),
      updateMsAvg: +this.uploadMs.toFixed(2),
      updateMsMax: +this.uploadMsMax.toFixed(2),
      profMax: Object.fromEntries(Object.entries(this.prof).map(([k, v]) => [k, +v.toFixed(2)])),
      fogFar: Math.round(GLOBAL_UNIFORMS.uFogFar.value),
      geo: { ...GEO_STATS },
      suspended: this.suspended,
      far: Math.round(this.ctx.engine.camera.far),
    };
  }

  dispose(): void {
    this.pool?.dispose();
    this.tiles?.dispose();
    this.colliders?.dispose();
    this.scatter?.dispose();
    this.ring?.dispose();
    this.features?.dispose();
    for (const m of this.mats) m.dispose();
  }
}
