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
import { LM_PAD } from './sites/padHook'; // T1 hook (Z09-r): coarse heights skip the landmark pads
import type { ChunkData } from './gen/chunk';
import { cityBeach, newInfo, oceanDistanceAbs, rectDist, sampleTerrain, SEA_WALL_Z, SHORE_Z } from './gen/height';
import { addMod, clearMods, modsCount, modsList, modsVersion, type TerrainMod } from './gen/mods';
import { newWaterInfo, waterInfoAbs, type WaterInfo } from './gen/water';
import { FLOOD_HOOK } from '../features/dams/floodHook'; // T5 hook (S08-b): the dam-burst flood raises the water
import { MAW_WATER } from '../features/maw/hooks'; // T4 hook (T4-N02): the whirlpool's funnel is the water surface
import { RIFT_WATER } from '../features/rift/hooks'; // T4 hook (T4-N04): no sea over a rift's gap
import { WATER_COLORS } from '../world/env/waterColors';
import { GEO_STATS, halcyonSea, seaSigned, shoreToward } from './gen/geo';
import { ISLAND_STATS, islandAt as islandAtAbs, islandsInRect as islandsInRectAbs, type Island } from './gen/islands';
import { biomeSearchKm, FIELD_STATS, findBiome as findBiomeSite, newBiomeMix, ringOfRadius, sampleBiome, warpedRadius } from './gen/field';
import { BIOME_FLAGS, biomeIndexOf, BIOMES } from './biomes/registry';
import type { BiomeDef } from './biomes/types';
import type { BiomeHere, BiomeRegion, SurfaceInfo } from './api';
import { resetHeightCaches } from './gen/height';
import { RealityWave } from './RealityWave';
import './events';
import type { RingMesh } from './gen/ring';
import type { ScatterData } from './gen/scatterTypes';
import { buildChunk } from './gen/chunk';
import { buildScatter } from './gen/scatter';
import { buildTile, tileSize, type TileMesh } from './gen/tile';
import { CHUNK } from './gen/chunk';
import { createFoliageMaterial, createGlassMaterial, createGlowMaterial, createRiverMaterial, createRotorMaterial, createSolidMaterial, createTerrainMaterial, createWaterMaterial, updateTerrainUniforms } from './material';
import { Rivers, type RiverSurge } from './Rivers';
import { warmMaterials } from '../core/warm';

const NO_SURGES: RiverSurge[] = [];
/** T1 hook (Z09-s): a cold corridor cell under a coarse hold (see corridorsAt): no carving, never cached. */
const EMPTY_CORRIDORS = new CorridorSet([], 0, 0, 0, 0);
/** O01: rivers are a little greener / murkier than the ocean palette */
const RIVER_TINT = new THREE.Color(0.9, 1.0, 0.86);
import type { RiverBlockData } from './gen/riverStrip';
import { HorizonRing } from './HorizonRing';
import { Giants, type GiantsApi } from './giants/Giants';
import type { GiantsBlock } from './giants/gen';
import { resetGiantCaches } from './giants/gen';
import { horizonDistance } from './horizon';
import { SpireSeam } from './Seam';
import { Overlays } from './overlays/Overlays';
import { resetArchSites } from './overlays/sites';
import type { SeamBlockData } from './gen/seam';
import { ScatterRenderer, type ScatterInterceptor } from './Scatter';
import { MODEL_KEYS } from './gen/scatterTypes';
import { fieldFuelAt } from './gen/fieldFuel';
import { ScatterColliders, type ScatterColTag } from './ScatterColliders';
import { TileManager } from './TileManager';
import { genOf, WorkerPool, type JobType } from './WorkerPool';
import { len2 } from '../core/math';
import { SEA_ICE } from '../world/env/seaIce';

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
  /** W03-b: trunk / box / hull colliders for the scatter around the focus. */
  private scatterCols!: ScatterColliders;
  /** W03-b: last focus (ABSOLUTE x/z, y) for the drive-through breaks. */
  private lastFocusAbs = { x: NaN, y: 0, z: NaN };
  private touchV = new THREE.Vector3();
  private ring!: HorizonRing;
  /** W04: giants on the horizon (3 bands, colliders, falls). */
  private giantsRT: Giants | null = null;
  /** W04: horizon distance (m) this frame (quality × altitude, `horizon <km>` override). */
  private horizonM = 30000;
  private features!: Features;
  private seam!: SpireSeam;
  /** W06 Slice B: stone arches over the desert canyons (+ rockfall). */
  private overlaysRT: Overlays | null = null;
  private mats: THREE.Material[] = [];
  private ready = false;
  private suspended = false;
  private focus = new THREE.Vector3();
  private hasFocus = false;
  private viewDist = 2200;
  private frame = 0;
  /** Z09 (T1): × the upload budget while a teleport cover hides the screen (1 = normal). */
  private boostK = 1;
  /** Z09 (T1): coarse-first tile rush until this frame (a teleport arrival). */
  private rushUntil = 0;
  /** Z09 (T1): a teleport destination being warmed up (god menu / map hover), ABSOLUTE; until = frame. */
  private pre = { x: 0, z: 0, r: 0, until: 0 };
  /** T1 hook (Z09-h): the arrival's cover tiles, wanted from prepare() on (before the new camera's first select). */
  private cover = { x: 0, z: 0, r: 0, until: 0 };
  /** T1 hook (Z09-l): the arrival's emergency main-thread cover tiles (time of the arrival, tiles left). */
  private emerg = { t0: 0, left: 0, chunks: 0 };
  private groundUnderCam = 0;
  /** W06: low-passed ground around the camera (9 samples over ±3 km, refreshed every 30 frames / on jumps). */
  private regionalBase = 0;
  private rbAt = { x: NaN, z: NaN, frame: -1e9 };
  private info = newInfo();
  private winfo = newWaterInfo();
  /** O01: lake polygon material (tinted from the env palette every frame) */
  private lakeMat: THREE.MeshStandardMaterial | null = null;
  /** O01: river strips + their shared material */
  private rivers: Rivers | null = null;
  private riverMat: THREE.MeshStandardMaterial | null = null;
  private corrCache = new Map<number, CorridorSet>();
  /** ASK-T1-mxr3fqsy: provisional corridor cells (built from cached routes only) → next retry time (performance.now ms). */
  private corrProv = new Map<number, number>();
  private corrPeek = { missed: 0 };
  private coarseDepth = 0;
  private exactDepth = 0;
  private camAbs = new THREE.Vector3();
  private uploadMs = 0;
  private uploadMsMax = 0;
  // W02 · smoothed camera biome (ABSOLUTE positions only: nothing to shift on originShift)
  private bw = new Float32Array(BIOMES.length);
  private bwTarget = new Float32Array(BIOMES.length);
  private curBiome = -1;
  private candHold = 0;
  private curRing = -1;
  private lastCam = { x: 0, z: 0, ok: false };
  private camMix = newBiomeMix();
  private regionMix = newBiomeMix();
  private region: BiomeRegion = { a: 0, b: 0, t: 0, c: 0, u: 0, ring: 0, ringT: 0, margin: 0, id: '', key: '', name: '', keyB: '' };
  private here: BiomeHere = { id: '', key: '', name: '', ring: 0, weight: 0, keyB: '', weightB: 0, mix: { a: 0, b: 0, t: 0, c: 0, u: 0 }, rw: 0, dist: 0 };
  private findCache = new Map<string, { x: number; z: number; maxKm: number; res: { ax: number; az: number; ring: number } | null }>();
  // W03 · reality wave + queries
  private wave!: RealityWave;
  private surfInfo: SurfaceInfo = { surf: 'grass', grip: 1, sink: 0, cover: 'meadow', biome: '' };
  private nearCache = new Map<string, { frame: number; w: number }>();
  private nearMix = newBiomeMix();
  /** decaying per-section maxima (ms) for profiling */
  private prof: Record<string, number> = { pump: 0, select: 0, upload: 0, vis: 0, colliders: 0, scatter: 0, ring: 0, giants: 0, features: 0 };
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
    const water = (this.lakeMat = createWaterMaterial());
    const glow = createGlowMaterial(ctx);
    const glass = createGlassMaterial(ctx);
    const river = (this.riverMat = createRiverMaterial());
    this.mats.push(terrainMat, foliage, rock, solid, rotor, water, glow, glass, river);

    // W03: ?biome=<key> starts with the whole world forced into one biome (filming, tests)
    try {
      const q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('biome') : null;
      const i = q ? biomeIndexOf(q) : -1;
      if (i >= 0) (CONFIG.terrain.rings as { force: string }).force = BIOMES[i].key;
    } catch {
      /* no URL */
    }
    this.pool = new WorkerPool((type, key, data, ms, modV) => this.onResult(type, key, data, ms, modV));
    this.pool.start(CONFIG.game.seed);
    this.tiles = new TileManager(terrainMat, this.pool);
    this.tiles.onLakes = (lakes) => this.features.addLakes(lakes, ctx.origin.offset.x, ctx.origin.offset.z);
    this.colliders = new ColliderChunks(ctx.physics, this.pool);
    this.scatter = new ScatterRenderer(ctx, this.pool, { foliage, rock, solid, rotor, glow, glass });
    for (const [t, fn] of this.pendingIntercepts) this.scatter.setIntercept(t, fn); // B02: registered before init
    this.pendingIntercepts.clear();
    this.scatterCols = new ScatterColliders(ctx, this.scatter);
    this.ring = new HorizonRing(terrainMat, this.pool);
    this.features = new Features(ctx.physics, solid, water);
    this.features.build(ctx.origin.offset.x, ctx.origin.offset.z);
    this.seam = new SpireSeam(ctx, this.pool, rock);
    this.seam.init();
    try {
      this.overlaysRT = new Overlays(ctx, rock);
      this.overlaysRT.init();
    } catch (err) {
      console.error('[terrain] overlays failed to start', err);
      this.overlaysRT = null;
    }
    this.addHalcyonShore();

    const scene = ctx.engine.scene;
    scene.add(this.tiles.mesh, this.ring.mesh, this.scatter.group, this.features.group);
    // W04: giants (records from the workers, ABSOLUTE; the group is flagged noOriginShift, matrices rebuilt)
    try {
      this.giantsRT = new Giants(ctx, this.pool);
      scene.add(this.giantsRT.group);
      this.giantsRT.warm();
    } catch (err) {
      console.error('[terrain] giants failed to start', err);
      this.giantsRT = null;
    }
    this.rivers = new Rivers(scene, this.pool, river); // O01: river water strips (worker 'river' jobs)
    this.wave = new RealityWave();
    scene.add(this.wave.mesh);
    // W03: ONE D01 listener: every damage.apply breaks scatter (trees topple, crystals shatter, candy pops…)
    ctx.events.on('damage.hit', ({ input }) => {
      if (this.suspended) return;
      const v = input.velocity;
      const energy = input.kind === 'impact' && v ? Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z) : input.impulse;
      this.breakAt(input.position, input.radius, input.kind, energy);
    });
    ctx.events.on('damage.restored', (e) => {
      if (e.near) return; // T1 hook (HEALTH-245): a partial restore (one chain site) must not heal the whole world
      this.scatter.restoreAll();
      this.scatterCols.clear();
      this.giantsRT?.restoreAll(); // W04: felled / shattered giants stand again (R doesn't restore them)
      this.clearModifiers(); // W06 Slice C: craters / trenches heal (tiles + chunks regenerate)
    });
    // W03-b: contact forces on scatter colliders (trees, houses, crystals…): breaks and bounces after the step
    ctx.events.on('contact', (e) => {
      const a = e.tag1?.data as ScatterColTag | undefined;
      if (a && a.scatterCol === true) {
        this.scatterCols.onContact(a, e.h2, e.force);
        return;
      }
      const b = e.tag2?.data as ScatterColTag | undefined;
      if (b && b.scatterCol === true) this.scatterCols.onContact(b, e.h1, e.force);
    });

    ctx.events.on('originShift', ({ delta }) => {
      this.tiles.onOriginShift(delta.x, delta.z);
      this.scatter.onOriginShift(delta.x, delta.z);
      this.features.onOriginShift(delta.x, delta.z);
      this.rivers?.shift(delta.x, delta.z);
      this.focus.x -= delta.x;
      this.focus.z -= delta.z;
      this.giantsRT?.onOriginShift();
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
    // O01: the river material compiles behind the loading bar (river blocks stream in later)
    if (this.riverMat) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
      g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
      g.setAttribute('aRiver', new THREE.BufferAttribute(new Float32Array(12), 4));
      g.setAttribute('aFlow', new THREE.BufferAttribute(new Float32Array(6), 2));
      g.setAttribute('aGlowC', new THREE.BufferAttribute(new Float32Array(9), 3));
      warmMaterials(this.ctx, [{ material: this.riverMat, geometry: g }]);
    }
    // ASK-T4 B26: the lake material too (its liquid-light attribute: lakes may first appear far from the spawn)
    if (this.lakeMat) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
      g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
      g.setAttribute('aGlowL', new THREE.BufferAttribute(new Float32Array(12), 4));
      warmMaterials(this.ctx, [{ material: this.lakeMat, geometry: g }]);
    }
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
    this.giantsRT?.setSuspended(on);
    this.scatter.group.visible = !on;
    this.features.setEnabled(!on);
    this.seam.setHidden(on);
    this.overlaysRT?.setHidden(on);
    this.rivers?.setSuspended(on);
    if (on) {
      this.colliders.clearColliders();
      this.scatterCols.clear();
    }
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
    this.touchStep(dt);
    const t0 = performance.now();
    this.step(dt, this.ctx.engine.camera, CONFIG.terrain.uploadBudgetMs * this.boostK);
    this.trackBiome(this.ctx.engine.realDt);
    this.updateWave();
    this.seam.update(dt);
    if (this.overlaysRT) {
      const off = this.ctx.origin.offset;
      const f = this.hasFocus ? this.focus : this.ctx.engine.camera.position;
      this.overlaysRT.update(dt, this.camAbs.x, this.camAbs.z, f.x + off.x, f.z + off.z, f.y);
    }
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
    if ((this.frame & 255) === 0 && this.corrCache.size) this.pruneCorridors(camX, camZ); // Z08-f
    if (this.frame % 4 === 1) {
      const g = this.colliders.heightAt(camX, camZ, true); // T1 hook (Z09-t): provisional chunks are fine here
      this.groundUnderCam = g === g ? g : sampleTerrain(camX, camZ, this.info);
    }
    // W06: standing on a summit extends the view like flying: the altitude is max(agl, 0.7 · height over the
    // low-passed regional ground)
    this.updateRegionalBase(camX, camZ);
    const aglV = Math.max(camY - this.groundUnderCam, 0.7 * (camY - this.regionalBase));
    const alt = Math.max(0, aglV - 60);
    // Z07-b: phones get a far-LOD step (slower altitude growth, lower cap, coarser rings)
    const mob = this.ctx.quality.isMobile ? T.mobile : null;
    const altView = mob ? mob.altitudeView : T.altitudeView;
    const maxView = mob ? Math.min(T.maxViewDistance, mob.maxViewDistance) : T.maxViewDistance;
    this.viewDist = Math.min(maxView, (q.terrainViewDistance ?? 2200) * (1 + (altView * alt) / 1000));
    const lvl = this.ctx.quality.level;
    this.horizonM = horizonDistance(lvl, aglV);
    const lod0 = (lvl === 'low' ? T.lodRadius.low : lvl === 'high' ? T.lodRadius.high : T.lodRadius.medium) * (mob ? mob.lodRadiusMul : 1);

    this.profT = performance.now();
    // Z09 (T1): the teleport rush ends by itself (coarse coverage first only while the warp is up)
    const now = performance.now();
    const rush = now < this.rushUntil;
    if (this.tiles.rush !== rush) {
      this.tiles.rush = rush;
      this.pool.typeBias.scatter = rush ? 30000 : 0;
      this.pool.maxInFlight = rush ? (CONFIG.streaming.rushInFlight ?? 1) : 0; // T1 hook (Z09-h)
    }
    // T1 hook (Z09-h): the cover tiles go out on the first pump after prepare(), ahead of its collider chunks (the
    // pump runs before select: without this the arrival colliders filled every worker's pipeline first)
    if (now < this.pre.until) {
      this.tiles.prefetch(this.pre.x, this.pre.z, this.pre.r, CONFIG.streaming.prefetchPriority ?? 3000);
      // T1 hook (Z09-i): the 4 km cover tiles out to an air arrival's view (~5 km at 500 m; pre.r stays ≤ 2.6 km for
      // the finer levels): pass-B air arrivals still showed 40–49 holes at control after a hover
      if (this.tiles.coverLevels > 0) this.tiles.prefetch(this.pre.x, this.pre.z, this.airCoverR(), CONFIG.streaming.prefetchPriority ?? 3000, this.tiles.coverLevels);
    }
    // Z09-i: AFTER the hover prefetch: wantJob overwrites a queued job's priority, so in this order the hovered
    // place's cover tiles keep −3.5e6 (before, the prefetch put them back at −5000, behind the arrival colliders)
    if (rush && now < this.cover.until) this.tiles.prefetch(this.cover.x, this.cover.z, Math.max(this.viewDist, this.cover.r, q.terrainViewDistance ?? 2200), -3.5e6, this.tiles.coverLevels);
    this.colliders.wantProvisional(); // T1 hook (TODO-NOTES): before the pump, so the arrival's quick chunks go out this frame
    this.pool.pump(budgetMs);
    this.tick('pump');
    const deadline = performance.now() + budgetMs;
    if (this.frame % Math.max(1, T.selectEvery) === 1 || T.selectEvery <= 1) {
      this.tiles.select(camX, camY, camZ, this.groundUnderCam, this.viewDist, lod0);
    }
    this.tick('select');
    // T1 hook (Z09-l): still holes well into the rush = every worker is stuck in a long job: one missing 4 km cover
    // tile per frame on the main thread (uploaded right below, past the deadline: it is the cover level)
    if (rush && this.emerg.left > 0 && this.tiles.stats.holes > 0 && now - this.emerg.t0 > (CONFIG.streaming.emergencyCoverMs ?? 600)) {
      if (this.tiles.coverNow(camX, camZ, this.viewDist)) this.emerg.left--;
    }
    this.tiles.upload(deadline, off.x, off.z);
    this.tick('upload');
    this.tiles.updateVisibility(cam, off.x, off.z);
    this.tiles.prune();
    this.tick('vis');

    const fx = (this.hasFocus ? this.focus.x : cam.position.x) + off.x;
    const fz = (this.hasFocus ? this.focus.z : cam.position.z) + off.z;
    // T1 hook (TODO-NOTES): a ground arrival still without its quick chunks (busy workers): build them here, nearest first
    if (rush && this.emerg.chunks > 0 && this.ctx.streaming?.busy && now - this.emerg.t0 > (CONFIG.streaming.emergencyChunkMs ?? 700)) {
      const te = performance.now();
      do {
        if (!this.colliders.provisionalNow()) break;
        this.emerg.chunks--;
      } while (this.emerg.chunks > 0 && performance.now() - te < (CONFIG.streaming.emergencyChunkBudgetMs ?? 40));
    }
    this.colliders.update(fx, fz, off.x, off.z, deadline);
    this.tick('colliders');
    this.scatter.update(camX, camY, camZ, this.groundUnderCam, off.x, off.z, deadline);
    this.scatterCols.update(fx, fz, off.x, off.z);
    this.tick('scatter');
    this.ring.update(camX, camZ, this.viewDist, this.horizonM);
    this.tick('ring');
    this.giantsRT?.update(dt, camX, camZ, fx, fz, this.horizonM);
    this.tick('giants');
    this.features.update(dt, camX, camZ);
    // O01: lakes wear the ocean palette (turquoise by day, ink at night, the biome's water tint); rivers a greener mix
    if (this.lakeMat) this.lakeMat.color.copy(WATER_COLORS.mid).lerp(WATER_COLORS.deep, 0.35);
    if (this.riverMat) this.riverMat.color.copy(WATER_COLORS.mid).lerp(WATER_COLORS.shallow, 0.2).multiply(RIVER_TINT);
    if (!this.suspended) this.rivers?.update(dt, camX, camZ, off.x, off.z, lvl === 'low' ? 0 : lvl === 'high' ? 2 : 1);
    this.tick('rivers');
    updateTerrainUniforms(cam, this.viewDist, q.terrainViewDistance ?? 2200, this.horizonM, this.ctx.env?.biomeDistanceMul ?? 1);
    this.tick('features');
  }

  /** W06: the regional base (mean natural ground of a 3×3 lattice, 3 km apart, snapped to 1 km) under the camera. */
  private updateRegionalBase(camX: number, camZ: number): void {
    const R = this.rbAt;
    const jump = !(Math.abs(camX - R.x) < 1500 && Math.abs(camZ - R.z) < 1500);
    if (!jump && this.frame - R.frame < 30) return;
    R.frame = this.frame;
    const sx = Math.round(camX / 1000) * 1000;
    const sz = Math.round(camZ / 1000) * 1000;
    if (!jump && sx === R.x && sz === R.z) return;
    let sum = 0;
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) sum += Math.max(0, sampleTerrain(sx + i * 3000, sz + j * 3000, this.info));
    const base = sum / 9;
    this.regionalBase = jump ? base : this.regionalBase + (base - this.regionalBase) * 0.5;
    R.x = sx;
    R.z = sz;
  }

  /** W06 Slice B: the overlays (stone arches, rockfall); null before init / when they failed to start. */
  get overlays(): Overlays | null {
    return this.overlaysRT;
  }

  /** W06: regional base (m) under the camera (low-passed natural ground: the `relief` command reports it). */
  get regionalGround(): number {
    return this.regionalBase;
  }

  private onResult(type: JobType, key: number, data: unknown, _ms: number, modV: number): void {
    const off = this.ctx.origin.offset;
    if (type === 'tile') this.tiles.onTile(key, data as TileMesh, modV);
    else if (type === 'chunk') this.colliders.onChunk(data as ChunkData, key, modV);
    else if (type === 'scatter') this.scatter.onScatter(data as ScatterData, key);
    else if (type === 'ring') this.ring.onRing(key, data as RingMesh, off.x, off.z, modV);
    else if (type === 'giants') this.giantsRT?.onBlock(key, data as GiantsBlock);
    else if (type === 'seam') this.seam.onBlock(key, data as SeamBlockData);
    else if (type === 'river') {
      // O01: river strips (stale generations of a forced biome are dropped)
      const gen = CONFIG.terrain.biomes.genVersion;
      if (genOf(key, gen) === gen) this.rivers?.onBlock(key, data as RiverBlockData, off.x, off.z);
    }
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

  /**
   * ASK-T1-mxr3fqsy: coarse height queries (camera AGL, …) never route a cold highway edge on the main thread: while
   * on (ref-counted), the uncollided fallback carves with cached routes only (a cold route cost 0.1–1 s per teleport).
   */
  setCoarse(on: boolean): void {
    this.coarseDepth = Math.max(0, this.coarseDepth + (on ? 1 : -1));
  }

  /** ASK-T1-mxr3fqsy: exact carving wherever the point is (ref-counted; teleport / spawn arrival heights). Wins. */
  setExact(on: boolean): void {
    this.exactDepth = Math.max(0, this.exactDepth + (on ? 1 : -1));
  }

  /** Does an uncollided height at this ABSOLUTE point need exact highway carving (near the focus, not coarse)? */
  private exactCarve(ax: number, az: number): boolean {
    if (this.exactDepth > 0) return true;
    if (this.coarseDepth > 0) return false;
    const off = this.ctx.origin.offset;
    const f = this.hasFocus ? this.focus : this.ctx.engine.camera.position;
    const dx = f.x + off.x - ax;
    const dz = f.z + off.z - az;
    const R = CONFIG.terrain.exactCarveRadius;
    return dx * dx + dz * dz < R * R;
  }

  /**
   * Corridor set for the 256 m cell around a point (main-thread fallback path). ASK-T1-mxr3fqsy: within
   * `terrain.exactCarveRadius` of the focus it is exact (sync routing, as the vehicles need); farther away (and for
   * coarse queries) it is built from cached routes only and, when a route was missing, kept PROVISIONAL: rebuilt at
   * most once a second (Highways' sliced route jobs fill the cache) or at once when an exact query needs it.
   */
  private corridorsAt(ax: number, az: number): CorridorSet {
    const cs = 256;
    const i = Math.floor(ax / cs);
    const j = Math.floor(az / cs);
    const k = (i + 40000) * 80000 + (j + 40000);
    const c = this.corrCache.get(k);
    const retry = this.corrProv.get(k);
    if (c && retry === undefined) return c;
    const exact = this.exactCarve(ax, az);
    const now = performance.now();
    if (c && !exact && now < retry!) return c;
    // T1 hook (Z09-s): under a coarse hold (teleport anchor / pose, camera / env ground probes) a cold cell is NOT built
    // on the main thread: even the strict cachedOnly query (Z09-r) still enumerated the region's road graph (country
    // nodes + tee links, town pads, airport cells: 100-500 ms cold per cell in genbench --pose --coarse = the 200-440 ms
    // `teleport.pose` frames of the Z09-s GPU run). Natural height then (a car on a highway still gets roadHeightAt;
    // the frozen car ray-snaps onto its colliders); a cached cell, even provisional, is used as it is. Exact queries
    // build the cell at once as before.
    if (!exact && this.coarseDepth > 0) return c ?? EMPTY_CORRIDORS;
    const P = this.corrPeek;
    P.missed = 0;
    const set = CorridorSet.forRect(i * cs, j * cs, (i + 1) * cs, (j + 1) * cs, exact ? undefined : P);
    if (!exact && P.missed > 0) this.corrProv.set(k, now + 1000);
    else this.corrProv.delete(k);
    if (!c) {
      if (this.corrCache.size >= 32) this.pruneCorridors(ax, az);
      if (this.corrCache.size > 64) {
        const first = this.corrCache.keys().next().value!;
        this.corrCache.delete(first);
        this.corrProv.delete(first);
      }
    }
    this.corrCache.set(k, set);
    return set;
  }

  /** Z08-f: drop cached corridor cells farther than ~1.5 km from (ax, az) (ABSOLUTE): a long flight leaves none behind. */
  private pruneCorridors(ax: number, az: number): void {
    const cs = 256;
    const R = 1536;
    for (const k of this.corrCache.keys()) {
      const i = Math.floor(k / 80000) - 40000;
      const j = (k % 80000) - 40000;
      const dx = (i + 0.5) * cs - ax;
      const dz = (j + 0.5) * cs - az;
      if (dx * dx + dz * dz > R * R) {
        this.corrCache.delete(k);
        this.corrProv.delete(k);
      }
    }
  }

  private heightAbs(ax: number, az: number): number {
    if (this.inFlat(ax, az)) return this.flatLevel(ax, az);
    // T1 hook (Z09-r): coarse uncollided heights skip the W05 landmark pads (a cold pad cell = 0.5-1.4 s on the main
    // thread in the Z09-r run; the tile workers' coarse tiles skip them too). Exact queries keep them.
    const noPads = this.coarseDepth > 0 && this.exactDepth === 0;
    // Z09-t: a provisional (natural-ground) collider chunk answers coarse queries only (= what they'd compute)
    const h = this.ready ? this.colliders.heightAt(ax, az, noPads) : NaN;
    if (h === h) return h;
    if (noPads) LM_PAD.off++;
    let n: number;
    try {
      n = sampleTerrain(ax, az, this.info);
    } finally {
      if (noPads) LM_PAD.off--;
    }
    if (this.info.flat >= 0) {
      const c = this.corridorsAt(ax, az);
      if (!c.empty) n = c.carve(n, ax, az);
    }
    return n;
  }

  /**
   * T1 hook (TODO-NOTES): the ground for water / surface queries. While an arrival streams, or on its provisional chunk,
   * a point without exact data gets the coarse height (the ground the car really stands on); the exact one routes roads
   * and places landmark pads cold on the main thread (0.5–1.4 s in one frame: `water.car`, hop 9 of the Z09 tour).
   */
  private groundAbs(ax: number, az: number): number {
    if (this.exactDepth > 0 || !this.ready || this.colliders.exactAt(ax, az)) return this.heightAbs(ax, az);
    const prov = this.colliders.heightAt(ax, az, true);
    if (prov === prov) return prov;
    if (!this.ctx.streaming?.quiet) return this.heightAbs(ax, az);
    this.coarseDepth++;
    try {
      return this.heightAbs(ax, az);
    } finally {
      this.coarseDepth--;
    }
  }

  /** T1 hook (TODO-NOTES): no exact ground data at a LOCAL point yet (see api.ts). */
  groundCold(x: number, z: number): false | 'quick' | 'none' {
    if (!this.ready || this.suspended) return false;
    const off = this.ctx.origin.offset;
    const ax = x + off.x;
    const az = z + off.z;
    if (this.inFlat(ax, az) || this.colliders.exactAt(ax, az)) return false;
    const h = this.colliders.heightAt(ax, az, true);
    return h === h ? 'quick' : 'none';
  }

  blastTrees(center: THREE.Vector3, radius: number): number {
    if (!this.ready) return 0;
    const off = this.ctx.origin.offset;
    return this.scatter.blastTrees(center, radius, off.x, off.z);
  }

  /** F05 (T4 ask): the tallest standing drawn tree within radius of a LOCAL point (see api.ts). Read-only. */
  treesNear(center: THREE.Vector3, radius: number, out: THREE.Vector3, distWeight = 0): number {
    if (!this.ready || this.suspended) return 0;
    const off = this.ctx.origin.offset;
    return this.scatter.treesNear(center, radius, out, off.x, off.z, distWeight);
  }

  /**
   * W03-b · drive-through breaks: a focus (car, truck, taxiing plane, low missile) moving faster than
   * `scatter.touch.speed` within `touch.height` m of the ground bursts the fences, bushes and hay bales it sweeps.
   */
  private touchStep(dt: number): void {
    const T = CONFIG.terrain.scatter.touch;
    if (!this.hasFocus || !(dt > 0)) return;
    const off = this.ctx.origin.offset;
    const ax = this.focus.x + off.x;
    const az = this.focus.z + off.z;
    const L = this.lastFocusAbs;
    const px = L.x;
    const pz = L.z;
    L.x = ax;
    L.z = az;
    L.y = this.focus.y;
    if (px !== px) return;
    const dx = ax - px;
    const dz = az - pz;
    const dist = len2(dx, dz);
    if (dist > 60) return; // a teleport / respawn, not a sweep
    const speed = dist / dt;
    if (speed < T.speed) return;
    const g = this.colliders.heightAt(ax, az, true); // Z09-t: provisional ok (cosmetic)
    if (!(g === g) || this.focus.y - g > T.height) return;
    this.touchV.set(dx / dt, 0, dz / dt);
    this.scatter.touchBreak(this.focus, T.radius, speed, this.touchV, off.x, off.z);
  }

  // ─────────────────────────────── B02 · live modules and the scatter ───────────────────────────────

  private pendingIntercepts = new Map<number, ScatterInterceptor>();

  // T7 hook (X07-b): break ONE scatter instance (a ScatterColTag's rec: chunk cx/cz, type t, index i) as an impact;
  // the gravity gun's scatterIntercept on that type takes it over (an uprooted tree becomes its own dynamic body).
  breakScatterInstance(cx: number, cz: number, t: number, i: number, energy: number, push: THREE.Vector3): boolean {
    if (!this.scatter) return false;
    const off = this.ctx.origin.offset;
    return this.scatter.breakInstance(cx, cz, t, i, energy, push, off.x, off.z);
  }

  // T5 hook (S11): the power feature reads chunk scatter data (turbines, rotors, pylons, cable spans) and hides /
  // restores single instances (see Scatter.hideInstance / unhideKeys).
  scatterChunk(cx: number, cz: number): import('./gen/scatterTypes').ScatterData | null {
    return this.scatter && !this.suspended ? this.scatter.dataAt(cx, cz) : null;
  }
  scatterHide(cx: number, cz: number, t: number, i: number): boolean {
    return !!this.scatter && this.scatter.hideInstance(cx, cz, t, i);
  }
  scatterUnhide(keys: readonly string[]): void {
    this.scatter?.unhideKeys(keys);
  }

  /** B02: a live module stages the breaks of a scatter model itself (see api.ts). false = unknown model key. */
  scatterIntercept(model: string, fn: ScatterInterceptor | null): boolean {
    const t = MODEL_KEYS.indexOf(model);
    if (t < 0) return false;
    if (!this.scatter) {
      if (fn) this.pendingIntercepts.set(t, fn);
      else this.pendingIntercepts.delete(t);
      return true;
    }
    this.scatter.setIntercept(t, fn);
    return true;
  }

  /** B02: standing instances of a scatter model near a LOCAL point (see api.ts). */
  scatterNear(model: string, center: THREE.Vector3, radius: number, out: number[], max = 64): number {
    out.length = 0;
    if (!this.scatter || this.suspended) return 0;
    const off = this.ctx.origin.offset;
    return this.scatter.near(MODEL_KEYS.indexOf(model), center, radius, out, max, off.x, off.z);
  }

  // T4 hook (B18): jelly wobble of a scatter model's standing instances near a LOCAL point (Scatter.wobbleNear).
  scatterWobble(model: string, center: THREE.Vector3, radius: number, strength: number, max = 32): number {
    if (!this.scatter || this.suspended) return 0;
    const off = this.ctx.origin.offset;
    return this.scatter.wobbleNear(MODEL_KEYS.indexOf(model), center, radius, strength, max, off.x, off.z);
  }

  /** B14 · re-tint standing instances of a scatter model near a LOCAL point (see ITerrain.scatterRetint). */
  scatterRetint(model: string, center: THREE.Vector3, radius: number, r: number, g: number, b: number, max = 64): number {
    if (!this.scatter || this.suspended) return 0;
    const off = this.ctx.origin.offset;
    return this.scatter.retint(MODEL_KEYS.indexOf(model), center, radius, r, g, b, off.x, off.z, max);
  }

  /** B02 · D05 fire data at a LOCAL point: 0..1 field fuel, −1 = not a field (see gen/fieldFuel.ts). */
  fieldFuel(x: number, z: number): number {
    const off = this.ctx.origin.offset;
    return fieldFuelAt(x + off.x, z + off.z);
  }

  /** W03-b · D05 hook: standing trees within radius of a LOCAL point turn charred in place (see api.ts). */
  charTrees(center: THREE.Vector3, radius: number): number {
    if (!this.ready || this.suspended) return 0;
    const off = this.ctx.origin.offset;
    return this.scatter.charTrees(center, radius, off.x, off.z);
  }

  /** B03 · fire fuel: standing unburnt trees / foliage within radius of a LOCAL point (see api.ts). */
  fuelNear(center: THREE.Vector3, radius: number, max = 64): number {
    if (!this.ready || this.suspended) return 0;
    const off = this.ctx.origin.offset;
    return this.scatter.fuelNear(center, radius, off.x, off.z, max);
  }

  /** W03-b · scatter collider counters (the `scatter` command, gca.json). */
  scatterInfo(): { colliders: number; built: number; removed: number; broken: number; wobbles: number; radius: number; hits: number; brokenThings: number } | null {
    if (!this.ready) return null;
    return { ...this.scatterCols.stats, brokenThings: this.scatter.stats.broken };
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

  // ─────────────────────────────── W06 · relief queries ───────────────────────────────

  private steepH = new Float64Array(25);
  private steepMemo = { x: NaN, z: NaN, r: NaN, frame: -1, v: 0 };

  /**
   * W06: the steepest slope (deg) within `r` m of a LOCAL point (5×5 exact height lookups, memoized per frame). V01
   * turns the player car's CCD on near walls steeper than 60°.
   */
  steepNear(x: number, z: number, r: number): number {
    const M = this.steepMemo;
    if (M.frame === this.frame && M.x === x && M.z === z && M.r === r) return M.v;
    const off = this.ctx.origin.offset;
    const ax = x + off.x;
    const az = z + off.z;
    const rr = Math.max(2, r);
    const st = (2 * rr) / 4;
    const H = this.steepH;
    for (let j = 0; j < 5; j++) for (let i = 0; i < 5; i++) H[j * 5 + i] = this.heightAbs(ax - rr + i * st, az - rr + j * st);
    let g2 = 0;
    for (let j = 0; j < 4; j++) {
      for (let i = 0; i < 4; i++) {
        const a = H[j * 5 + i];
        const gx = (H[j * 5 + i + 1] - a) / st;
        const gz = (H[(j + 1) * 5 + i] - a) / st;
        const q = gx * gx + gz * gz;
        if (q > g2) g2 = q;
      }
    }
    const v = (Math.atan(Math.sqrt(g2)) * 180) / Math.PI;
    M.x = x;
    M.z = z;
    M.r = r;
    M.frame = this.frame;
    M.v = v;
    return v;
  }

  /**
   * W06 `relief` readout at a LOCAL point: ground (m), slope (deg, 8 m), the regional base (low-passed ground under the
   * camera), and how deep the point sits in a canyon / gorge (min of the highest ground on both sides, best of 4 axes,
   * natural ground within 1.2 km).
   */
  reliefAt(x: number, z: number): { ground: number; slope: number; regionalBase: number; canyonDepth: number } {
    const off = this.ctx.origin.offset;
    const ax = x + off.x;
    const az = z + off.z;
    const ground = this.heightAbs(ax, az);
    const slope = this.steepNear(x, z, 8);
    let depth = 0;
    for (let k = 0; k < 4; k++) {
      const a = (k * Math.PI) / 4;
      const ux = Math.cos(a);
      const uz = Math.sin(a);
      let l = -1e9;
      let r = -1e9;
      for (let d = 200; d <= 1200; d += 200) {
        l = Math.max(l, sampleTerrain(ax + ux * d, az + uz * d, this.info));
        r = Math.max(r, sampleTerrain(ax - ux * d, az - uz * d, this.info));
      }
      depth = Math.max(depth, Math.min(l, r) - ground);
    }
    return { ground, slope, regionalBase: this.regionalBase, canyonDepth: Math.max(0, depth) };
  }

  // ─────────────────────────────── W06 Slice C · runtime modifiers ───────────────────────────────

  /** Cut a crater / trench / mound (ABSOLUTE): workers get the list, stale tiles + chunks regenerate (see api.ts). */
  addModifier(m: TerrainMod): number {
    if (!m || !Number.isFinite(m.ax) || !Number.isFinite(m.az) || !(m.r > 0)) return modsVersion();
    // flatten: to the ground at its centre unless a level is given
    if (m.kind === 'flatten' && !Number.isFinite(m.level)) m = { ...m, level: this.heightAbs(m.ax, m.az) };
    const v = addMod(m);
    this.pool.broadcastMods();
    // what stood in the bowl goes down (trees topple, rocks / structures break): every r along a trench
    if (this.ready && !this.suspended) {
      const off = this.ctx.origin.offset;
      const len = m.kind === 'trench' ? Math.max(0, m.len ?? 0) : 0;
      const dl = len2(m.dirX ?? 0, m.dirZ ?? 0) || 1;
      const ux = (m.dirX ?? 0) / dl;
      const uz = (m.dirZ ?? 1) / dl;
      const step = Math.max(8, m.r);
      const n = Math.min(64, Math.floor(len / step) + 1);
      for (let k = 0; k < n; k++) {
        const t = n === 1 ? 0 : (k / (n - 1)) * len;
        this.modV.set(m.ax + ux * t - off.x, 0, m.az + uz * t - off.z);
        this.modV.y = this.heightAbs(m.ax + ux * t, m.az + uz * t);
        this.breakAt(this.modV, m.r * 1.1, 'crush', 0); // trees topple, rocks / structures break (exact radius)
      }
    }
    return v;
  }
  private modV = new THREE.Vector3();

  clearModifiers(): void {
    if (!modsCount()) return;
    clearMods();
    this.pool.broadcastMods();
  }

  modifiers(): TerrainMod[] {
    return modsList();
  }

  private snowLine(): number {
    return GLOBAL_UNIFORMS.uSnowLine.value - GLOBAL_UNIFORMS.uSnow.value * 420;
  }

  private codesAbs(ax: number, az: number): { surf: number; biome: number; flat: number; h: number } {
    const c = this.ready ? this.colliders.sampleCodes(ax, az) : null;
    const h = this.groundAbs(ax, az);
    if (c) return { surf: c.surf, biome: c.biome, flat: c.flat / 255, h };
    // fallback: evaluate the colour/biome function with a local slope estimate
    const hx = this.groundAbs(ax + 2, az);
    const hz = this.groundAbs(ax, az + 2);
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
    // O01: wheels in a river / lake / the sea (≥ 20 cm of water) → 'water' (grip 0.45, heavy drag, splashes)
    const W = this.waterInfo(x, z, this.winfo);
    if (W.kind !== 'none' && W.depth > 0.2) return SEA_ICE.solidAt?.(x, z) ? 'snow' : 'water'; // B08: sea ice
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

  /** O01: a dam-burst surge rolling downstream from a LOCAL river point (see api.ts). */
  riverSurge(x: number, z: number, amp = 1.5, seconds = 10): boolean {
    const off = this.ctx.origin.offset;
    return this.rivers?.surge(x, z, off.x, off.z, amp, seconds) ?? false;
  }

  riverSurges(): readonly RiverSurge[] {
    return this.rivers?.surges ?? NO_SURGES;
  }

  riverStats(): { blocks: number; drawn: number; tris: number; pending: number; surges: number } {
    const s = this.rivers?.stats;
    return { blocks: s?.blocks ?? 0, drawn: s?.drawn ?? 0, tris: s?.tris ?? 0, pending: s?.pending ?? 0, surges: this.rivers?.surges.length ?? 0 };
  }

  /** O01 (env): the ocean grid draws this lake now → hide its polygon mesh (null = show every lake mesh). */
  setActiveWater(bodyId: string | null): void {
    const key = bodyId && bodyId.startsWith('lake.') ? Number(bodyId.slice(5)) : NaN;
    this.features?.setHiddenLake(key === key ? key : null);
  }

  /** O01: still-water level of ANY body (sea, lake at any height, river) at a LOCAL point, else null. */
  waterAt(x: number, z: number): number | null {
    const I = this.waterInfo(x, z, this.winfo);
    return I.kind === 'none' ? null : I.level;
  }

  /**
   * O01: water at a LOCAL point: level (incl. E04 drawdown dips), depth over the live ground, kind, surface current
   * (m/s), body id ('sea' | 'lake.<key>' | 'river'). `out` is filled and returned (pass your own to keep it).
   */
  waterInfo(x: number, z: number, out: WaterInfo = this.winfo): WaterInfo {
    const off = this.ctx.origin.offset;
    const ax = x + off.x;
    const az = z + off.z;
    if (this.inFlat(ax, az)) {
      // the city / airport: only the city beach below the waterline (the sea)
      out.kind = 'none';
      if (out.lava !== undefined) out.lava = NaN;
      out.level = NaN;
      out.depth = 0;
      out.flowX = out.flowZ = 0;
      out.bodyId = '';
      const g = this.flatLevel(ax, az);
      out.ground = g;
      const wl = CONFIG.world.waterLevel;
      if (az > SHORE_Z && g < wl) {
        out.kind = 'sea';
        out.bodyId = 'sea';
        out.level = wl;
        out.depth = wl - g;
      }
    } else waterInfoAbs(ax, az, out, CONFIG.game.seed, this.groundAbs(ax, az));
    if (out.kind !== 'none') {
      const dip = this.ctx.env?.waterDipAt?.(x, z, out.level) ?? 0;
      if (dip !== 0) {
        // T3 (ASK-T4 E09): a negative dip = the sea rising (deeper here, never flooding 'none' points)
        out.level -= dip;
        out.depth -= dip;
        if (out.depth <= 0) {
          out.kind = 'none';
          out.level = NaN;
          out.depth = 0;
          out.bodyId = '';
        }
      }
    } else if (out.ground === out.ground) {
      // T3 (ASK-T4 E09): a rising sea (env.setWaterRise) floods the low shore: the same capped lift the ocean draws
      const wl = CONFIG.world.waterLevel;
      const rise = -(this.ctx.env?.waterDipAt?.(x, z, wl) ?? 0);
      if (rise > 0 && out.ground < wl + rise - 0.05) {
        out.kind = 'sea';
        out.bodyId = 'sea';
        out.level = wl + rise;
        out.depth = out.level - out.ground;
        out.flowX = out.flowZ = 0;
      }
    }
    if (FLOOD_HOOK.fn) FLOOD_HOOK.fn(x, z, out); // T5 hook (S08-b): a running valley flood (cars float in the wave)
    if (MAW_WATER.fn) MAW_WATER.fn(x, z, out); // T4 hook (T4-N02): inside a Maw the funnel wall is the surface
    if (RIFT_WATER.fn) RIFT_WATER.fn(x, z, out); // T4 hook (T4-N04): over a rift's gap only its fill holds water
    return out;
  }

  oceanDistance(x: number, z: number): number {
    const off = this.ctx.origin.offset;
    return oceanDistanceAbs(x + off.x, z + off.z);
  }

  /**
   * O02: islands whose centre lies in an ABSOLUTE rectangle (records ABSOLUTE: key, type, name, ax, az, R, peak, …;
   * memoized per 4 km cell, ~40 µs per new cell). E01 wraps the volcanic ones (`erupt island`).
   */
  islandsInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed): Island[] {
    return islandsInRectAbs(minX, minZ, maxX, maxZ, seed);
  }

  /** O02: the island on (or within `reach` m of the shore of) a LOCAL point, else null. */
  islandAt(x: number, z: number, reach = 0): Island | null {
    const off = this.ctx.origin.offset;
    return islandAtAbs(x + off.x, z + off.z, reach);
  }

  /** W01: signed distance to the nearest sea at a LOCAL point (> 0 land, < 0 offshore) + its cliffiness. */
  seaDistance(x: number, z: number): { c: number; cliff: number; noise: boolean } {
    const off = this.ctx.origin.offset;
    const S = seaSigned(x + off.x, z + off.z);
    return { c: S.c, cliff: S.cliff, noise: S.which === 1 };
  }

  // ─────────────────────────────── W02 · weirdness rings ───────────────────────────────

  /** W02: the biome mix at a LOCAL point (REUSED result: copy what you keep). */
  regionAt(x: number, z: number): BiomeRegion {
    const off = this.ctx.origin.offset;
    const m = sampleBiome(x + off.x, z + off.z, CONFIG.game.seed, this.regionMix);
    const R = this.region;
    R.a = m.a;
    R.b = m.b;
    R.t = m.t;
    R.c = m.c;
    R.u = m.u;
    R.ring = m.ring;
    R.ringT = m.ringT;
    R.margin = m.margin;
    const d = BIOMES[m.a];
    R.id = d?.id ?? '';
    R.key = d?.key ?? '';
    R.name = d?.name ?? '';
    R.keyB = BIOMES[m.b]?.key ?? R.key;
    return R;
  }

  /** W02: the camera's smoothed biome (null before the first terrain frame). */
  biomeHere(): BiomeHere | null {
    return this.curBiome >= 0 ? this.here : null;
  }

  /**
   * W02: nearest site of a biome to an ABSOLUTE point (ABSOLUTE result), cached until the point moves 5 km (or 5 % of
   * the way to the site). Default reach: every ring (biomeSearchKm, ~1,900 km since the ×10 rings).
   */
  findBiome(idOrKey: string, fromAx: number, fromAz: number, maxKm = biomeSearchKm()): { ax: number; az: number; ring: number } | null {
    const k = String(idOrKey ?? '').toLowerCase();
    const c = this.findCache.get(k);
    const tol = c?.res ? Math.max(5000, 0.05 * len2(c.res.ax - c.x, c.res.az - c.z)) : 5000;
    if (c && c.maxKm >= maxKm && len2(c.x - fromAx, c.z - fromAz) < tol) {
      if (!c.res || len2(c.res.ax - fromAx, c.res.az - fromAz) <= maxKm * 1000) return c.res;
    }
    const s = findBiomeSite(idOrKey, fromAx, fromAz, CONFIG.game.seed, maxKm * 1000);
    const res = s ? { ax: s.ax, az: s.az, ring: s.ring } : null;
    if (this.findCache.size > 64) this.findCache.clear();
    this.findCache.set(k, { x: fromAx, z: fromAz, maxKm, res });
    return res;
  }

  /** W02: every biome (menus, map legend), sorted by id. */
  biomes(): { id: string; key: string; name: string; ring: number; farColor: number }[] {
    return BIOMES.map((d) => ({ id: d.id, key: d.key, name: d.name, ring: d.ring, farColor: d.farColor }));
  }

  // ─────────────────────────────── W03 · biome framework ───────────────────────────────

  /**
   * W03: break scatter around a LOCAL point (trees topple charred, crystals shatter, candy pops, voxels tumble…).
   * kind = a D01 DamageKind ('explosion', 'impact', 'bullet', 'beam', 'fire', 'lava', 'crush'…); energy = impact
   * speed (m/s) for impacts, else the impulse. Returns the number of things broken.
   */
  breakAt(center: THREE.Vector3, radius: number, kind = 'explosion', energy = 60): number {
    if (!this.ready || kind === 'shake' || kind === 'flood') return 0;
    const off = this.ctx.origin.offset;
    return this.scatter.breakAt(center, radius, kind, energy, off.x, off.z);
  }

  /** W03: the biome def dominant at a LOCAL point (F01 reads explosionStyle, F11/F14 ambience). */
  biomeDefAt(x: number, z: number): BiomeDef {
    const off = this.ctx.origin.offset;
    const m = sampleBiome(x + off.x, z + off.z, CONFIG.game.seed, this.regionMix);
    return BIOMES[m.a] ?? BIOMES[0];
  }

  /**
   * W03: ground under a LOCAL point for vehicles (V01): surface name, grip / sink of the biome (mud, ice), cover name,
   * biome key. Exact near the player (collider chunk samples), field lookup elsewhere. REUSED object.
   */
  surfaceInfoAt(x: number, z: number): SurfaceInfo {
    const off = this.ctx.origin.offset;
    const ax = x + off.x;
    const az = z + off.z;
    const S = this.surfInfo;
    S.surf = this.surfaceAt(x, z);
    S.cover = this.biomeAt(x, z);
    const c = this.ready ? this.colliders.sampleCodes(ax, az) : null;
    let def: BiomeDef | undefined;
    if (c && c.region >= 0 && BIOME_FLAGS.needMix) def = BIOMES[c.region];
    if (!def) def = BIOMES[sampleBiome(ax, az, CONFIG.game.seed, this.regionMix).a];
    S.grip = def?.surface?.grip ?? 1;
    S.sink = def?.surface?.sink ?? 0;
    S.biome = def?.key ?? '';
    return S;
  }

  /**
   * W03: the highest weight of a biome (key / id) at the camera and on a ring of `radius` m around it (0..1). Live
   * biome modules (`def.live`) run while this is > 0 for radius 3000. Cached per frame and key.
   */
  biomeWeightNear(key: string, radius = 3000): number {
    const idx = biomeIndexOf(key);
    if (idx < 0) return 0;
    const ck = `${idx}:${radius}`;
    const hit = this.nearCache.get(ck);
    if (hit && hit.frame === this.frame) return hit.w;
    const ax = this.camAbs.x;
    const az = this.camAbs.z;
    let best = 0;
    for (let k = -1; k < 8 && best < 1; k++) {
      const a = (k / 8) * Math.PI * 2;
      const px = k < 0 ? ax : ax + Math.cos(a) * radius;
      const pz = k < 0 ? az : az + Math.sin(a) * radius;
      const m = sampleBiome(px, pz, CONFIG.game.seed, this.nearMix);
      let w = 0;
      if (m.a === idx) w += 1 - m.t - m.u;
      if (m.b === idx && m.t > 0) w += m.t;
      if (m.c === idx && m.u > 0) w += m.u;
      if (w > best) best = w;
    }
    if (this.nearCache.size > 64) this.nearCache.clear();
    this.nearCache.set(ck, { frame: this.frame, w: best });
    return best;
  }

  /** W03: the forced biome key ('' = the normal world). */
  get forcedBiome(): string {
    return CONFIG.terrain.rings.force;
  }

  /**
   * W03: turn the whole world into one biome (key / id), or back to normal (null / '' / 'off'). With `wave`, a
   * shimmering front races outward from the camera at `biomes.wave.speed` (2 km/s): behind it tiles, colliders and
   * scatter regenerate as the new biome and the old things pop; without, everything regenerates as it streams.
   */
  forceBiome(key: string | null, wave = false): { ok: boolean; key: string; name: string; error?: string } {
    if (!this.ready) return { ok: false, key: '', name: '', error: 'terrain not ready' };
    const k = key && key !== 'off' && key !== 'normal' && key !== 'none' ? key : '';
    const idx = k ? biomeIndexOf(k) : -1;
    if (k && idx < 0) return { ok: false, key: k, name: '', error: `no biome "${k}"` };
    const next = idx >= 0 ? BIOMES[idx].key : '';
    const R = CONFIG.terrain.rings as { force: string };
    const name = idx >= 0 ? BIOMES[idx].name : 'the normal world';
    if (next === R.force && !wave) return { ok: true, key: next, name };
    R.force = next;
    const B = CONFIG.terrain.biomes;
    B.genVersion++;
    const cam = this.camAbs;
    if (wave) {
      B.forceWave.cx = cam.x;
      B.forceWave.cz = cam.z;
      B.forceWave.start = this.ctx.engine.time;
      B.forceWave.radius = 0;
      const col = idx >= 0 ? BIOMES[idx].farColor : 0x9ee0c8;
      this.wave.start(cam.x, cam.z, this.groundUnderCam, col);
    } else B.forceWave.radius = -1;
    // everything that depends on the mapping: worker config, main-thread caches, the distant ring, lakes, finds
    resetHeightCaches();
    resetArchSites(); // W06: arch sites follow the desert
    this.overlaysRT?.setHidden(true); // rebuilt from the new sites
    this.overlaysRT?.setHidden(false);
    resetGiantCaches();
    this.pool.reconfigure();
    this.scatter.newGeneration();
    this.ring.invalidate();
    this.giantsRT?.invalidate();
    this.features.clearLakes();
    this.rivers?.clear(); // O01: dry biomes have no rivers
    this.findCache.clear();
    if (idx >= 0) this.scatter.queueBiome(idx);
    this.lastCam.ok = false; // the camera biome snaps (title card, env) instead of easing for seconds
    this.ctx.events.emit('biomeForced', { key: next, name, wave });
    return { ok: true, key: next, name };
  }

  /** The reality wave's radius grows at wave.speed; past maxRadius it ends (the rest regenerates as it streams). */
  private updateWave(): void {
    const B = CONFIG.terrain.biomes;
    const W = B.forceWave;
    const off = this.ctx.origin.offset;
    if (W.radius >= 0) {
      W.radius = (this.ctx.engine.time - W.start) * B.wave.speed;
      if (W.radius > B.wave.maxRadius) W.radius = -1;
    }
    this.wave.update(W.radius, off.x, off.z);
  }

  /** W03 `biome models`: biome model keys built so far with their drawn instances / triangles. */
  biomeModels(): { key: string; instances: number; buckets: number; tris: number }[] {
    return this.ready ? this.scatter.modelReport() : [];
  }

  /**
   * W02: smooth the camera's biome mix (τ camTau), announce a new biome once it holds > enterWeight for enterHold s
   * (hysteresis: no flapping on borders), and the distance ring with a 400 m dead band. A camera jump > 1.5 km
   * (teleport) snaps everything and announces the arrival at once.
   */
  private trackBiome(realDt: number): void {
    const n = BIOMES.length;
    if (!n) return;
    const R = CONFIG.terrain.rings;
    const ax = this.camAbs.x;
    const az = this.camAbs.z;
    const jump = this.lastCam.ok && len2(ax - this.lastCam.x, az - this.lastCam.z) > 1500;
    const first = !this.lastCam.ok;
    this.lastCam.x = ax;
    this.lastCam.z = az;
    this.lastCam.ok = true;
    const m = sampleBiome(ax, az, CONFIG.game.seed, this.camMix);
    const T = this.bwTarget;
    T.fill(0);
    T[m.a] += 1 - m.t - m.u;
    T[m.b] += m.t;
    T[m.c] += m.u;
    const W = this.bw;
    const snap = first || jump;
    const k = snap ? 1 : 1 - Math.exp(-Math.max(0, realDt) / Math.max(0.05, R.camTau));
    let best = 0;
    let second = -1;
    for (let i = 0; i < n; i++) {
      W[i] += (T[i] - W[i]) * k;
      if (W[i] > W[best]) best = i;
    }
    for (let i = 0; i < n; i++) if (i !== best && (second < 0 || W[i] > W[second])) second = i;
    if (this.curBiome < 0 || (snap && best !== this.curBiome)) this.enterBiome(best);
    else if (best !== this.curBiome && W[best] > R.enterWeight) {
      this.candHold += realDt;
      if (this.candHold >= R.enterHold) this.enterBiome(best);
    } else this.candHold = 0;

    // distance ring (dead band 150 m around each border radius)
    const rw = warpedRadius(ax, az, CONFIG.game.seed);
    const ring = ringOfRadius(rw);
    if (this.curRing < 0) this.curRing = ring;
    else if (ring !== this.curRing) {
      const border = R.radii[Math.min(ring, this.curRing)];
      if (snap || Math.abs(rw - border) > 400) {
        const prev = this.curRing;
        this.curRing = ring;
        this.ctx.events.emit('ringChanged', { ring, prev });
      }
    }

    const H = this.here;
    const d = BIOMES[this.curBiome];
    H.id = d.id;
    H.key = d.key;
    H.name = d.name;
    H.ring = d.ring;
    H.weight = W[this.curBiome];
    const other = this.curBiome === best ? second : best;
    H.keyB = other >= 0 ? BIOMES[other].key : d.key;
    H.weightB = other >= 0 ? W[other] : 0;
    H.mix.a = m.a;
    H.mix.b = m.b;
    H.mix.t = m.t;
    H.mix.c = m.c;
    H.mix.u = m.u;
    H.rw = rw;
    H.dist = len2(ax, az);
  }

  private enterBiome(idx: number): void {
    const prev = this.curBiome;
    this.curBiome = idx;
    this.candHold = 0;
    const d = BIOMES[idx];
    this.ctx.events.emit('biomeChanged', { key: d.key, name: d.name, ring: d.ring, prev: prev >= 0 ? BIOMES[prev].key : null });
  }

  /** W02: the ring-border spire seam (counters for gca.json / debug). */
  seamInfo(): Readonly<Record<string, number>> | null {
    return this.ready ? this.seam.stats : null;
  }

  /** W04: giants on the horizon (null before init / when they failed to start). */
  get giants(): GiantsApi | undefined {
    return this.giantsRT ?? undefined;
  }

  /** W04: the horizon distance (m) this frame: giants' far band + the horizon ring's outer edge. */
  get horizon(): number {
    return this.horizonM;
  }

  /** W04: the horizon ring's last build (radii, triangles) for gca / debug. */
  horizonInfo(): { horizon: number; on: boolean; override: number; ring: Readonly<Record<string, number>> } {
    return { horizon: this.horizonM, on: CONFIG.terrain.horizon.on, override: CONFIG.terrain.horizon.overrideKm, ring: this.ring ? this.ring.stats : {} };
  }

  /** W02: the ring the camera is in (with the dead band), −1 before the first frame. */
  get ringHere(): number {
    return this.curRing;
  }

  // ─────────────── Z09 (T1): fast teleport streaming (called by ctx.streaming, src/core/Streaming.ts) ───────────────
  /**
   * A teleport lands at ABSOLUTE (ax, az): queued / in-flight work farther than the view + 500 m is dropped, the
   * collider chunks within `radius` go first, then the coarse coverage tiles (coarsest first), then the rest nearest
   * first, scatter last, for `rushS` seconds.
   */
  prioritize(ax: number, az: number, radius: number, rushS = 3, air = false): void {
    if (!this.ready) return;
    const q = this.ctx.quality.current as { terrainViewDistance?: number };
    const keep = Math.max(this.viewDist, q.terrainViewDistance ?? 2200) + 500;
    const k2 = keep * keep;
    this.pool.cancelWhere((m) => {
      let cx: number;
      let cz: number;
      if (m.type === 'tile') {
        const S = tileSize(m.level as number);
        cx = ((m.tx as number) + 0.5) * S;
        cz = ((m.tz as number) + 0.5) * S;
      } else if (m.type === 'chunk' || m.type === 'scatter') {
        const S = m.type === 'chunk' ? CHUNK : 128;
        cx = ((m.cx as number) + 0.5) * S;
        cz = ((m.cz as number) + 0.5) * S;
      } else return false; // rings, seams, rivers, giants: their owners re-want what they need
      const dx = cx - ax;
      const dz = cz - az;
      return dx * dx + dz * dz > k2;
    });
    this.colliders.requestArea(ax, az, radius + 64);
    // T1 hook (Z09-t): ground arrivals get provisional (natural-ground) collider chunks from the fast lane at once; the
    // exact ones (first-touch corridor routing, 1.3–3.7 s cold) swap in after the reveal with a body re-snap
    const PV = CONFIG.streaming.provisional;
    if (!air && PV > 0) this.colliders.rushProvisional(ax, az, Math.min(radius, PV), Math.max(rushS, 4));
    this.pool.teleported(); // T1 hook (Z09-l): the far worker drops the giants / ring of the place you left
    this.emerg.t0 = performance.now();
    this.emerg.left = CONFIG.streaming.emergencyCover ?? 9;
    this.emerg.chunks = !air && PV > 0 ? (CONFIG.streaming.emergencyChunks ?? 9) : 0; // T1 hook (TODO-NOTES)
    // Z09-d: real time (in frames, 3 s of rush lasted 25 s at the 7 fps of a loaded arrival)
    const S = CONFIG.streaming;
    this.tiles.rushLevels = Math.max(1, S.rushLevels ?? 3);
    this.tiles.coverLevels = Math.max(0, S.coverLevels ?? 1);
    this.rushUntil = performance.now() + rushS * 1000;
    if (this.tiles.coverLevels > 0) {
      this.cover.x = ax; // T1 hook (Z09-h)
      this.cover.z = az;
      this.cover.until = this.rushUntil;
      this.cover.r = air ? this.airCoverR() : 0; // Z09-i: the view of the arrival, not of the camera you leave
      this.tiles.prefetch(ax, az, Math.max(keep - 500, this.cover.r), -3.5e6, this.tiles.coverLevels);
    }
    if (!air) this.colliders.wantProvisional(); // T1 hook (TODO-NOTES): a worker that frees up before the next frame takes them
  }

  /** Z09-i (T1): view distance of an air arrival (teleport alt 500 m), for its cover tiles. */
  private airCoverR(): number {
    const T = CONFIG.terrain;
    const q = this.ctx.quality.current as { terrainViewDistance?: number };
    const mob = this.ctx.quality.isMobile ? T.mobile : null;
    const altView = mob ? mob.altitudeView : T.altitudeView;
    const maxView = mob ? Math.min(T.maxViewDistance, mob.maxViewDistance) : T.maxViewDistance;
    return Math.min(maxView, (q.terrainViewDistance ?? 2200) * (1 + (altView * 440) / 1000));
  }

  /** Boosted budgets while a cover hides the screen: uploads × k, collider builds 4 per frame (k ≤ 1 = normal). */
  setBoost(k: number): void {
    const on = k > 1;
    this.boostK = on ? k : 1;
    this.colliders.maxBuildsPerFrame = on ? Math.max(1, CONFIG.streaming.colliderBuilds ?? 4) : 1;
    if (!on) this.rushUntil = Math.min(this.rushUntil, performance.now() + 500); // the finer levels go back to normal order
  }

  /** Warm a possible destination up (ABSOLUTE): coarse tiles + collider data, low priority, for `seconds`. */
  prefetchAt(ax: number, az: number, radius: number, seconds = 6): void {
    if (!this.ready) return;
    const p = this.pre;
    // Z09-d: a new destination (not the same hover again) warms every worker's corridor-route cache: the first
    // collider chunk / carved tile at a new place costs 0.5–1.7 s in each worker, then 15–150 ms
    const fresh = performance.now() > p.until || Math.abs(p.x - ax) > 600 || Math.abs(p.z - az) > 600;
    p.x = ax;
    p.z = az;
    p.r = Math.max(800, Math.min(radius, 2600));
    p.until = performance.now() + seconds * 1000;
    this.colliders.requestArea(ax, az, 200, 2500);
    if (fresh && CONFIG.streaming.warmWorkers) this.pool.warmAll({ type: 'chunk', cx: Math.floor(ax / CHUNK), cz: Math.floor(az / CHUNK) });
  }

  /**
   * Arrival check (LOCAL x/z): no tile holes in the view (coarse coverage everywhere) and, on the ground, the
   * colliders within radius. Suspended (flat world) = ready.
   */
  arrivalReady(x: number, z: number, radius: number, air: boolean): boolean {
    if (!this.ready || this.suspended) return true;
    if (this.tiles.stats.holes > 0) return false;
    return air || this.isReady(x, z, radius);
  }

  /**
   * T5 hook (FR-0010, `wait loaded`): what the terrain still has to bring in around the camera (jobs / pieces): near = tiles,
   * colliders, plants (within r m of the player), rivers · far = the horizon ring · giants · arches = stone arches, caves, ledges.
   */
  loading(out: { near: number; far: number; giants: number; arches: number }, r = Infinity): void {
    out.near = out.far = out.giants = out.arches = 0;
    if (!this.ready || this.suspended) return;
    const P = this.pool;
    const o = this.ctx.origin.offset;
    const p = this.hasFocus ? this.focus : this.ctx.engine.camera.position;
    const x = p.x + o.x, z = p.z + o.z;
    out.near = P.pendingOf('tile', x, z, r) + P.pendingOf('chunk', x, z, r) + P.pendingOf('scatter', x, z, r) + (r === Infinity ? P.pendingOf('seam') + P.pendingOf('river') : 0) + this.tiles.uploadsLeft + this.scatter.buildsLeft + this.tiles.stats.holes;
    out.far = this.ring.stale ? 1 : 0;
    out.giants = P.pendingOf('giants');
    out.arches = this.overlaysRT?.loading ?? 0;
  }

  /** T5 hook (FR-0010): `wait loaded` holds the scene: the far arch cells get ms per frame instead of 0.5. */
  rushOverlays(ms: number): void {
    if (this.overlaysRT) this.overlaysRT.rushMs = ms;
  }

  /** Tile selections so far (the arrival check waits for one made from the new camera). */
  get selectFrame(): number {
    return this.tiles.selectFrame;
  }

  /**
   * T1 hook (Z09-t): like isReady, but a provisional (natural-ground) arrival chunk doesn't count: exact heights there
   * read the chunk (no main-thread corridor routing / pad cells). LOCAL x/z.
   */
  exactReady(x: number, z: number, radius: number): boolean {
    if (!this.ready) return false;
    const off = this.ctx.origin.offset;
    const ax = x + off.x;
    const az = z + off.z;
    const W = CONFIG.world;
    const r = Math.max(1, radius);
    const inside = (b: { minX: number; maxX: number; minZ: number; maxZ: number }) => ax - r >= b.minX && ax + r <= b.maxX && az - r >= b.minZ && az + r <= b.maxZ;
    if (inside(W.cityBounds) || inside(W.airportBounds)) return true;
    if (this.colliders.isReady(ax, az, r, true)) return true;
    this.colliders.requestArea(ax, az, r + 64);
    return false;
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

  /** T1 hook (Z09-t): provisional arrival collider chunks (received / swapped for exact / bodies re-snapped). */
  get provisionalStats(): { got: number; swapped: number; resnapped: number; here: number } {
    return this.colliders.provStats;
  }

  /** Debug / smoke numbers. */
  debugStats(): Record<string, unknown> {
    return {
      tiles: { ...this.tiles.stats },
      colliders: { ...this.colliders.stats, prov: { ...this.colliders.provStats } }, // Z09-t: + provisional chunks
      scatterColliders: { ...this.scatterCols.stats },
      scatter: { ...this.scatter.stats },
      pool: { workers: this.pool.size, pending: this.pool.pending, ...this.pool.stats },
      viewDist: Math.round(this.viewDist),
      updateMsAvg: +this.uploadMs.toFixed(2),
      updateMsMax: +this.uploadMsMax.toFixed(2),
      profMax: Object.fromEntries(Object.entries(this.prof).map(([k, v]) => [k, +v.toFixed(2)])),
      fogFar: Math.round(GLOBAL_UNIFORMS.uFogFar.value),
      geo: { ...GEO_STATS },
      islands: { ...ISLAND_STATS },
      field: { ...FIELD_STATS, uniformRate: +FIELD_STATS.uniformRate.toFixed(3) },
      biome: this.curBiome >= 0 ? { key: this.here.key, weight: +this.here.weight.toFixed(2), ring: this.curRing } : null,
      seam: { ...this.seam.stats },
      horizon: { distance: Math.round(this.horizonM), ring: { ...this.ring.stats } },
      giants: this.giantsRT ? { ...this.giantsRT.stats } : null,
      suspended: this.suspended,
      far: Math.round(this.ctx.engine.camera.far),
    };
  }

  dispose(): void {
    this.pool?.dispose();
    this.tiles?.dispose();
    this.colliders?.dispose();
    this.scatterCols?.dispose();
    this.scatter?.dispose();
    this.ring?.dispose();
    this.giantsRT?.dispose();
    this.features?.dispose();
    this.rivers?.dispose();
    this.seam?.dispose();
    this.overlaysRT?.dispose();
    this.wave?.dispose();
    for (const m of this.mats) m.dispose();
  }
}
