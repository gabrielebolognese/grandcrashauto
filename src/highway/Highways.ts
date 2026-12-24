import * as THREE from 'three';
import { CONFIG } from '../config';
import { RAPIER, G, groups } from '../core/Physics';
import { reportError } from '../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../core/uniforms';
import type { GameContext, IHighways } from '../game/contracts';
import type { Pose, RoadEdge, RoadGraph, RoadNode, Vec3 } from '../world/types';
import { EXITS, edgesNearRect, ij, incident, isMinor, latticeRange, nodeExistsIJ, parseIJ, type MNode } from './net/lattice';
import { countryCellKeys, getCNode, isCountryNode, presentIncidentC } from './net/country';
import { allEdgesNearRect, nodeAnyNet } from './net/net';
import { spursNearRect } from './net/spurs';
import { NARROWS_CELL, narrowsCellKnown, narrowsEdgesNearRect } from './net/narrows';
import { tubeOf } from './net/seatube';
import { K_GALLERY, K_TUNNEL, halfPavedAt, laneStart, laneWOf, lanesAt, peekRoute, pylonHeightOf, routeGen, routeMayMeet, storeRoute, type EdgeRoute } from './net/route';
import { CARVE_MARGIN } from '../terrain/gen/carve';
import { ChunkBuilder, type ChunkOut, type ColliderSpec } from './build/chunkBuild';
import { createHighwayMaterials, type HighwayMaterials } from './build/materials';
import { GeoBuf, rgb } from './build/GeoBuf';
import { NetClient, type NetCellKind } from './NetClient';
import { SITE_CELL, siteGateCellKnown, siteGatesOn } from './net/siteGates';
import { causewayCellKnown, causewayCellSize, causewayEdgesNearRect } from './net/causeways';
import { PASS_CELL, passCellKnown, passEdgesNearRect, passOfRoute } from './net/pass';
import { NEON_KIND_TUBE, NEON_MINOR, isNeonStyle, mixHex, roadStyle } from './style/styles';
import type { SurfaceMaterial } from '../core/Physics';
import { NeonRoadFx, initNeonRoadUniforms, neonWarmGeometry } from './style/neonMaterial';
import { neonDistrictAt, newNeonDistrict } from '../terrain/neon/districts';
import { warmMaterials } from '../core/warm';
import type { TaskHandle } from '../core/Tasks';
import { CELL as AP_CELL, airportCellKnown } from '../features/airports/gen';
import { chunkRowsOf, bridgePlanOf } from './net/bridgePlan';
import { BRIDGE_HOOK, type BridgeChunk, type BridgeChunkMesh } from './bridgeHook';
import { len2 } from '../core/math';
import { townStreetsForRoute, type TownStreet } from '../features/towns/gen';
import { knotCutsOf, type KnotCut } from './net/knot';
import { tollOf } from './net/tollgate';

/**
 * Endless highway network (SPEC-PART3 §4, §8). Generation is PURE and ABSOLUTE (src/highway/net — also used by the
 * terrain workers for corridor carving); this class streams it into the scene around the focus:
 *  - routes macro edges within `routeRadius` (time-sliced generator jobs),
 *  - builds detailed chunks (≈384 m of road: pavement, markings, barriers, rails, bridges, tunnels, galleries,
 *    gantries, lights, kickers, mega jumps, rest stops) within `nearRadius`, colliders within `physRadius`,
 *  - one merged far-LOD ribbon mesh for everything else (visible from planes),
 *  - answers road queries from an absolute spatial hash, keeps a LOCAL RoadGraph joined to the city exits + POIs.
 * Main-thread work is limited to CONFIG.highway.buildBudgetMs per frame (Z02: ONE ctx.tasks slice 'highways', 6 ms
 * behind the fade; the network discovery is a sliced job too and airport cells are placed by the network worker).
 */

interface ChunkRec {
  key: string;
  rec: RouteRec;
  k: number;
  i0: number;
  i1: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  state: 'idle' | 'queued' | 'built';
  meshes: THREE.Mesh[];
  cols: ColliderSpec[] | null;
  body: RAPIER.RigidBody | null;
  physQueued: boolean;
  ambient: number[];
  ambientSpecs: ChunkOut['ambient'];
  /** S07: gas station chain sites this chunk registered (removed on unload). */
  gas: string[];
  anchor: [number, number, number];
  /** R01-b: country chunks keep their pavement arrays here and draw through their chunk group's merged mesh */
  geo: { pos: Float32Array; nor: Float32Array; col: Float32Array } | null;
  group: GroupRec | null;
  /** S08: breakable bridge pieces in this chunk (the `bridges` feature's view), null = none */
  bridge: BridgeChunk | null;
}

/** R01-b · country chunks merged per GROUP m cell: one draw per group (shared road material). */
interface GroupRec {
  key: number;
  ax: number;
  az: number;
  members: Set<ChunkRec>;
  mesh: THREE.Mesh | null;
  dirty: boolean;
  queued: boolean;
  minD: number;
}

interface RouteRec {
  key: string;
  r: EdgeRoute;
  chunks: ChunkRec[];
  cells: number[];
  /** Z02: hash of the key (the far ribbon's numeric signature) */
  hash: number;
}

interface GridItem {
  rec: RouteRec;
  i0: number;
  i1: number;
}

interface Job {
  /** lower runs first (the runner picks the minimum each step) */
  pri: number;
  key: string;
  it: Iterator<unknown, unknown>;
  /** Z02: the runJobs pass in which the job yielded WAIT (skipped for the rest of that pass) */
  wait: number;
  /** Z02: route jobs: the edge's end points (ABSOLUTE x0, z0, x1, z1) for isReady / the airport gate, + pri extra */
  seg?: [number, number, number, number];
  extra?: number;
  /** Z09: chunk / collider jobs: their chunk (prioritize re-ranks them by the distance from the arrival) */
  c?: ChunkRec;
  /** ASK-T1-mxrc7rbt: false = an early() route job (cache only: registers once wantRoute asks for that key) */
  want?: boolean;
}

/** Z02: a job yields this while it waits on a worker (the runner moves on to the next job). */
const WAIT = Symbol('hw-wait');
const NO_IT: Iterator<unknown, unknown> = { next: () => ({ done: true, value: undefined }) };

interface Hit {
  rec: RouteRec;
  s: number;
  l: number;
  d: number;
  i: number;
}

const CELL = 64;
/** R02: far-ribbon district lookups (sRGB → linear) */
const FAR_DQ = newNeonDistrict();
const linC = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
const cellKey = (cx: number, cz: number) => (cx + 50000) * 100000 + (cz + 50000);
/** Distance from (px, pz) to the segment (ax, az)–(bx, bz). */
const segDist = (px: number, pz: number, ax: number, az: number, bx: number, bz: number) => {
  const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2));
  return len2(ax + dx * t - px, az + dz * t - pz);
};
const strHash = (k: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < k.length; i++) h = Math.imul(h ^ k.charCodeAt(i), 0x01000193);
  return h >>> 0;
};
/** R01-b: country chunk group cell (m) */
const GROUP = 1024;

export class Highways implements IHighways {
  readonly name = 'highways';
  graph: RoadGraph = { nodes: [], edges: [] };
  graphVersion = 0;
  pois: { id: string; name: string; icon: string; pose: Pose }[] = [];

  private mats!: HighwayMaterials;
  private routes = new Map<string, RouteRec>();
  private routeJobs = new Map<string, Job>();
  private jobs: Job[] = [];
  private grid = new Map<number, GridItem[]>();
  private focusAbs = new THREE.Vector3(0, 0, -400);
  private lastRefreshPos = new THREE.Vector3(1e9, 0, 1e9);
  private refreshT = 0;
  private farMesh: THREE.Mesh | null = null;
  /** R02: glowing edge lines of far neon roads (the neon material) */
  private farNeon: THREE.Mesh | null = null;
  /** R02: neon road uniforms (pulses, blast ripples, the beat) */
  private neonFx: NeonRoadFx | null = null;
  private farSig = -1;
  private farT = 0;
  private farJob: Job | null = null;
  /** Z02: the centre of the far job's ribbon (ABSOLUTE) */
  private farAx = 0;
  private farAz = 0;
  private warmGroup = new THREE.Group();
  private graphNodeByKey = new Map<string, RoadNode>();
  private graphEdgeKeys = new Set<string>();
  /** ASK-T1 (Z08-e leak): the route key of every graph edge (parallel to graph.edges), for the compaction */
  private edgeRoute: string[] = [];
  /** ASK-T1: routes were unregistered since the last compaction (their graph edges are dead weight) */
  private graphDirty = false;
  private compactT = 0;
  private poiIds = new Set<string>();
  private time = 0;
  private ready = false;
  private exitWarned = false;
  private tmpV = new THREE.Vector3();
  private jobMax: Record<string, number> = {};
  /** Z02: the jobs run as ONE ctx.tasks slice per frame (2 ms, 6 ms behind the fade) */
  private task: TaskHandle | null = null;
  private pass = 0;
  /** Z02: warmup / debugFlush run jobs synchronously: nothing may wait on a worker there */
  private flushing = false;
  /** Z02: time-sliced discovery of the highway lattice around the focus (was edgesNearRect inside refresh) */
  private netScanJob: Job | null = null;
  private netScanAt = new THREE.Vector3(1e9, 0, 1e9);
  /** Z02 · isReady: a point that wants colliders although it is farther than physRadius (teleport arrivals), + until */
  private pinX = 0;
  private pinZ = 0;
  private pinUntil = 0;
  /** Z09: chunks within pinR m of the pin get colliders (prioritize widens it to the arrival radius) */
  private pinR = 120;
  /** Z09 · prioritize: the teleport arrival (ABSOLUTE) streams first until rushUntil; the focus stays there until the
   * player shows up near it (rushHere), so the streamer never bounces back to the place you left */
  private rushX = 0;
  private rushZ = 0;
  private rushUntil = 0;
  private rushHere = false;
  /** ASK-T1-mxrc7rbt · early(): the job filling the route cache around a coming teleport arrival */
  private earlyJob: Job | null = null;
  private readonly taskFn = (): boolean => {
    const C = CONFIG.highway;
    const covered = this.ctx.tasks.covered();
    // (Z09: behind the teleport cover, a rushed arrival gets a bigger slice: the screen is hidden anyway)
    this.runJobs(covered ? (this.rushUntil > this.time ? Math.max(C.buildBudgetFadeMs, C.rush.budgetMs) : C.buildBudgetFadeMs) : C.buildBudgetMs);
    if (this.jobs.length) return false;
    this.task = null;
    return true;
  };
  /** R01: time-sliced discovery of the country junctions around the focus (one junction per job step) */
  private cScanJob: Job | null = null;
  private cScanAt = new THREE.Vector3(1e9, 0, 1e9);
  /** R01-b: merged country chunk groups */
  private groups = new Map<number, GroupRec>();
  /** R01-b: Narrows cells come from a worker (W01's search is too heavy for the main thread) */
  private netClient = new NetClient(() => {
    this.refreshT = Math.min(this.refreshT, 0.05);
  });
  private stats = { routes: 0, chunks: 0, bodies: 0, jobsMs: 0, routeMs: 0, built: 0, maxJobMs: 0, prioritized: 0, earlies: 0 };

  constructor(private ctx: GameContext) {}

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const { engine, events } = this.ctx;
    this.mats = createHighwayMaterials();
    this.ctx.env?.patchMaterial?.(this.mats.road, 'road');
    this.ctx.env?.patchMaterial?.(this.mats.far, 'road');
    // warm-up meshes (hidden): every material compiled behind the loading bar
    const tiny = new THREE.BufferGeometry();
    tiny.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, -900, 0, 0.01, -900, 0, 0, -900, 0.01]), 3));
    tiny.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    tiny.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9).fill(1), 3));
    tiny.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(6), 2));
    for (const m of [this.mats.road, this.mats.far, this.mats.lamp, this.mats.tunnel, this.mats.sign, this.mats.flash]) {
      const mesh = new THREE.Mesh(tiny, m);
      mesh.castShadow = m === this.mats.road;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      this.warmGroup.add(mesh);
    }
    this.warmGroup.visible = false;
    this.warmGroup.name = 'highway-warmup';
    engine.scene.add(this.warmGroup);
    // R02: the neon road material (its own attribute set) compiles behind the loading bar too
    initNeonRoadUniforms();
    this.neonFx = new NeonRoadFx(this.ctx);
    warmMaterials(this.ctx, [{ material: this.mats.neon, geometry: neonWarmGeometry() }]);

    events.on('originShift', ({ delta }) => this.onOriginShift(delta.x, delta.z));
    // traffic: R04 (src/features/traffic) reads the routed edges through trafficRoutes()
    events.on('qualityChanged', ({ governed, knob }) => {
      if (governed && knob !== 'far' && knob !== 'all') return; // T1 hook (Z10): only the far view matters here
      this.farSig = -1;
      this.lastRefreshPos.set(1e9, 0, 1e9);
    });

    // Pre-route the network around the city behind the loading bar (graph + POIs for the map from the start).
    const t0 = performance.now();
    const o = this.ctx.origin.offset;
    this.focusAbs.set(o.x, 0, o.z - 300);
    const near = edgesNearRect(-6500, -9500, 9000, 1500, 0);
    near.sort((a, b) => this.edgeDist(a.a, a.b) - this.edgeDist(b.a, b.b));
    // fixed set (no time cap) so the Big Jump choice below is deterministic (R01-b: the 16 km mega-bridge streams in
    // as a normal job instead of costing the loading bar)
    for (const e of near) if (!e.mega) this.routeNow(e.key);
    this.pickBigJump();
    this.stats.routeMs = performance.now() - t0;
    this.ready = true;
    if (this.ctx.debug) {
      (window as unknown as { __highways: Highways }).__highways = this;
      console.info(`[highways] init: ${this.routes.size} edges routed in ${this.stats.routeMs.toFixed(0)} ms, graph ${this.graph.nodes.length}/${this.graph.edges.length}`);
    }
  }

  warmup(): void {
    // build the chunks around the spawn so the first frames are complete
    const t0 = performance.now();
    this.flushing = true;
    try {
      this.refresh(true);
      let tr = performance.now();
      while (this.jobs.length && performance.now() - t0 < 1500) {
        this.runJobs(50);
        // (Z02: the network scan queues the routes, built chunks queue their colliders: re-plan between rounds)
        if (performance.now() - tr > 100) {
          this.refresh(true);
          tr = performance.now();
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  dispose(): void {
    this.task?.cancel();
    this.task = null;
    for (const rec of this.routes.values()) for (const c of rec.chunks) this.unloadChunk(c);
    for (const g of this.groups.values()) this.dropGroupMesh(g);
    this.groups.clear();
    if (this.farMesh) {
      this.farMesh.geometry.dispose();
      this.farMesh.removeFromParent();
    }
    if (this.farNeon) {
      this.farNeon.geometry.dispose();
      this.farNeon.removeFromParent();
    }
    this.neonFx?.clear();
    this.netClient.dispose();
  }

  // T2 hook (G07): flat worlds suspend the network: every mesh hidden, chunk bodies dropped, no streaming / jobs.
  // Resuming re-queues the bodies near the focus (refresh) and the jobs (update).
  private suspended = false;
  setSuspended(on: boolean): void {
    if (on === this.suspended || !this.ready) return;
    this.suspended = on;
    for (const rec of this.routes.values())
      for (const c of rec.chunks) {
        for (const m of c.meshes) m.visible = !on;
        if (on) this.removeBody(c);
      }
    for (const g of this.groups.values()) if (g.mesh) g.mesh.visible = !on;
    if (this.farMesh) this.farMesh.visible = !on;
    if (this.farNeon) this.farNeon.visible = !on;
    if (on) {
      this.task?.cancel();
      this.task = null;
    } else this.refreshT = 0;
    // T5 (G07): the rest stops' people leave with the roads and come back with them (spots re-added, LOCAL now)
    for (const rec of this.routes.values())
      for (const c of rec.chunks) {
        if (!on) {
          if (c.state === 'built' && !c.ambient.length) this.addAmbient(c);
          continue;
        }
        for (const id of c.ambient) this.ctx.npcs?.removeAmbientSpot?.(id);
        c.ambient = [];
      }
  }

  /** A built chunk's rest-stop crowd spots → the NPC system (ABSOLUTE specs, LOCAL positions with today's offset). */
  private addAmbient(c: ChunkRec): void {
    const npcs = this.ctx.npcs;
    if (!npcs?.addAmbientSpot || !c.ambientSpecs.length) return;
    const o = this.ctx.origin.offset;
    for (const a of c.ambientSpecs) {
      const id = npcs.addAmbientSpot({
        position: new THREE.Vector3(a.x - o.x, a.y, a.z - o.z),
        radius: a.radius,
        count: a.count,
        benches: a.benches.map((b) => ({ p: new THREE.Vector3(b.x - o.x, b.y, b.z - o.z), yaw: b.yaw })),
      });
      if (typeof id === 'number') c.ambient.push(id);
    }
  }

  setFocus(pos: THREE.Vector3): void {
    const o = this.ctx.origin.offset;
    const ax = pos.x + o.x, az = pos.z + o.z;
    if (this.rushUntil > this.time && !this.rushHere) {
      // Z09: the player is not at the prioritised arrival yet (placed right after prepare): keep streaming there
      if (len2(ax - this.rushX, az - this.rushZ) > 1500) return;
      this.rushHere = true;
    }
    this.focusAbs.set(ax, pos.y, az);
  }

  /**
   * Z09 (asked by T1: `ctx.streaming.prepare` calls it once per teleport, at full cover): a teleport lands at ABSOLUTE
   * (ax, az). The streamer re-plans there at once (leaving > 1.5 km drops the old place's scans, out-of-reach route
   * jobs and far chunks), the route jobs passing within radius + 600 m and the chunks under the arrival jump the
   * queue, their colliders are pinned (built even beyond physRadius) and, while the cover hides the screen, the slice
   * grows to `rush.budgetMs` for `rush.seconds`. G02 waits on isReady() for the deck under the car.
   */
  prioritize(ax: number, az: number, radius: number): void {
    const R = CONFIG.highway.rush;
    if (!this.ready || this.suspended || !R.on || !Number.isFinite(ax) || !Number.isFinite(az)) return;
    this.rushX = ax;
    this.rushZ = az;
    this.rushHere = false;
    this.rushUntil = this.time + R.seconds;
    this.stats.prioritized++;
    this.pinX = ax;
    this.pinZ = az;
    this.pinUntil = this.time + R.seconds;
    this.pinR = Math.max(120, Math.min(radius || 0, R.pinRadius));
    // (altitude 0: the ground arrival is what waits; the next setFocus near here brings the real height)
    this.focusAbs.set(ax, 0, az);
    this.refresh(false);
    this.rerank(ax, az, radius || 0);
    if (this.jobs.length && (!this.task || this.task.done || this.task.cancelled)) this.task = this.ctx.tasks.enqueue('highways', this.taskFn, 0);
  }

  /**
   * ASK-T1-mxrc7rbt (Z09-o; `ctx.streaming.early` calls it next to terrain.prioritize, as the teleport cover goes
   * opaque): fill the route cache for the 256 m corridor cells within r of the ABSOLUTE arrival WITHOUT re-focusing
   * the streamer, so the Teleporter's exact-height warm (Terrain.corridorsAt → CorridorSet.forRect, sync routing) and
   * the anchor's prioritize find every route there cached. The network worker routes the highway + country edges
   * (off the main thread); a sliced job meanwhile builds the country junctions there, routes the spur / Narrows /
   * causeway edges ('g:', their gate sources live on the main thread) and, when the worker is missing, slow (> 2.5 s)
   * or failed on an edge, routes what is still cold itself. Routes are cached only: they register (meshes, colliders)
   * when the streamer wants them.
   */
  early(ax: number, az: number, r: number): void {
    if (!this.ready || this.suspended || !Number.isFinite(ax) || !Number.isFinite(az)) return;
    const cs = 256;
    const rr = Math.max(0, Math.min(r || 0, 600));
    const M = CARVE_MARGIN;
    const minX = Math.floor((ax - rr) / cs) * cs - M, maxX = (Math.floor((ax + rr) / cs) + 1) * cs + M;
    const minZ = Math.floor((az - rr) / cs) * cs - M, maxZ = (Math.floor((az + rr) / cs) + 1) * cs + M;
    this.stats.earlies++;
    if (this.earlyJob) this.dropJob(this.earlyJob); // (an older arrival: the new one matters)
    this.earlyJob = null;
    const id = this.netClient.requestRoutes(minX, minZ, maxX, maxZ);
    const job = this.newJob(-2600, 'early:' + Math.round(ax) + ',' + Math.round(az), NO_IT);
    job.it = this.earlyIter(job, minX, minZ, maxX, maxZ, id);
    this.earlyJob = job;
    this.jobs.push(job);
    if (!this.task || this.task.done || this.task.cancelled) this.task = this.ctx.tasks.enqueue('highways', this.taskFn, 0);
  }

  /**
   * T1 hook (TODO-Z04): route the edges meeting an ABSOLUTE rect in the network worker, cache only (far town
   * silhouettes, beyond the streamer's radius). The request id for `farRoutesPending`, 0 = no worker.
   */
  farRoutes(minX: number, minZ: number, maxX: number, maxZ: number): number {
    return this.ready && !this.suspended ? this.netClient.requestRoutes(minX, minZ, maxX, maxZ) : 0;
  }

  farRoutesPending(id: number): boolean {
    return this.netClient.routesPending(id);
  }

  private *earlyIter(self: Job, minX: number, minZ: number, maxX: number, maxZ: number, workerId: number): Generator<unknown, void> {
    try {
      // the airport cells its country junctions look at (the worker places them), then those junctions, one per step
      yield* this.airportGate(minX - 2000, minZ - 2000, maxX + 2000, maxZ + 2000, 1500);
      const C = CONFIG.highway.country;
      const pad = C.teeReach + C.cell;
      for (const k of countryCellKeys(minX - pad, minZ - pad, maxX + pad, maxZ + pad)) {
        getCNode(k);
        yield;
      }
      let edges: { key: string; a: string; b: string }[] = [];
      try {
        edges = allEdgesNearRect(minX, minZ, maxX, maxZ, 0, { country: true, known: true });
      } catch (err) {
        reportError('[highways] early: edge query failed', err);
        return;
      }
      yield;
      // spur / Narrows / causeway edges here (the worker leaves them), then wait for the worker's routes
      const t0 = performance.now();
      for (let pass = 0; pass < 2; pass++) {
        if (pass === 1) while (workerId && !this.flushing && this.netClient.routesPending(workerId) && performance.now() - t0 < 2500) yield WAIT;
        for (const e of edges) {
          if (pass === 0 && workerId && !e.key.startsWith('g:')) continue;
          if (peekRoute(e.key) !== undefined || !routeMayMeet(e.key, minX, minZ, maxX, maxZ)) continue;
          const rj = this.routeJobs.get(e.key);
          if (rj) {
            if (rj.pri > self.pri + 1) rj.pri = self.pri + 1; // (the streamer's job for it: right after this one)
            continue;
          }
          const job = this.newJob(self.pri + 1, 'route:' + e.key, NO_IT);
          job.want = false;
          job.it = this.routeJobIter(e.key, job);
          this.routeJobs.set(e.key, job);
          this.jobs.push(job);
          yield;
        }
      }
    } finally {
      if (this.earlyJob === self) this.earlyJob = null;
    }
  }

  /** Z09: re-rank the queue for an arrival at ABSOLUTE (ax, az): the road there first, stale chunk jobs dropped. */
  private rerank(ax: number, az: number, radius: number): void {
    const jobs = this.jobs;
    const near = radius + 600;
    for (let k = jobs.length - 1; k >= 0; k--) {
      const j = jobs[k];
      const c = j.c;
      if (c) {
        const dx = Math.max(c.minX - ax, 0, ax - c.maxX), dz = Math.max(c.minZ - az, 0, az - c.maxZ);
        const d = len2(dx, dz);
        if (j.key.charCodeAt(0) === 99 /* 'chunk:' */) {
          // (unloaded meanwhile, or re-queued with a newer job: this one would only return, or build it twice)
          if (c.state !== 'queued') this.dropJob(j);
          else j.pri = d < this.pinR ? -2200 + d : d;
        } else if (d < this.pinR) j.pri = -2100; // 'phys:' under the arrival
        continue;
      }
      const sg = j.seg;
      if (!sg) continue;
      const d = segDist(ax, az, sg[0], sg[1], sg[2], sg[3]);
      // (a route passing the arrival is what isReady waits for: before everything but the netscan it came from)
      j.pri = d < near ? -2500 + d * 0.1 : d + (j.extra ?? 0);
    }
    // the country scan right after the roads under the arrival (a country road arrival needs its junctions)
    if (this.cScanJob && this.cScanJob.pri > near) this.cScanJob.pri = near;
  }

  private *routeListGen(): Generator<EdgeRoute> {
    // spurs dead-end at a gate: no traffic, except the megaport access roads (T5-N03-b: trucks U-turn at the gate)
    for (const rec of this.routes.values()) if (rec.r.cls !== 'spur' || rec.r.desc.a.key.startsWith('g:port.') || rec.r.desc.b.key.startsWith('g:port.')) yield rec.r;
  }

  /** R04 traffic: every routed edge currently registered (absolute coordinates). */
  trafficRoutes(): Iterable<EdgeRoute> {
    return { [Symbol.iterator]: () => this.routeListGen() };
  }

  /** R01-c: stream an edge now (commands that computed its route behind a fade: it registers at once when cached). */
  ensureRoute(key: string, a: string, b: string): void {
    this.wantRoute(key, a, b, -1000);
  }

  /** R01-b / R01-c: the road-network worker's counters (Narrows + site gate cells). */
  netStats(): Readonly<NetClient['stats']> {
    return this.netClient.stats;
  }

  update(_dt: number, _alpha: number): void {
    if (!this.ready || this.suspended) return;
    const realDt = this.ctx.engine.realDt;
    this.time += realDt;
    this.refreshT -= realDt;
    this.farT -= realDt;
    this.netClient.update(realDt);
    const moved = len2(this.focusAbs.x - this.lastRefreshPos.x, this.focusAbs.z - this.lastRefreshPos.z);
    // (Z09: a rushed arrival re-plans 10× a second: its routes register → their chunks queue → their colliders)
    if (this.rushUntil > this.time && this.refreshT > 0.1) this.refreshT = 0.1;
    if (this.refreshT <= 0 || moved > 60) this.refresh(false);
    // ASK-T1 (Z08-e leak): drop the graph edges of unregistered routes, at most every 8 s (a nav rebuild follows)
    this.compactT -= realDt;
    if (this.graphDirty && this.compactT <= 0) {
      this.compactT = 8;
      this.compactGraph();
    }
    // Z02 (ASK from T1's hitch tour): the jobs run as ONE ctx.tasks slice: 2 ms per frame, 6 ms while the reset /
    // teleport fade covers the screen (a teleport used to run 120 ms of jobs in one frame). Arrivals wait for the
    // deck through isReady (G02's warp holds until the road under you has its colliders).
    if (this.jobs.length && (!this.task || this.task.done || this.task.cancelled)) this.task = this.ctx.tasks.enqueue('highways', this.taskFn, 0);
    // materials: lamps follow the night factor, warning arrows blink
    const night = GLOBAL_UNIFORMS.uNight.value;
    const lv = 0.55 + night * 1.25;
    this.mats.lamp.color.setRGB(lv, lv * 0.9, lv * 0.72);
    this.mats.sign.emissiveIntensity = 0.1 + night * 0.55;
    const on = Math.sin(this.time * Math.PI * 2 * CONFIG.highway.flashHz) > -0.2;
    this.mats.flash.color.setRGB(on ? 1.9 : 0.12, on ? 1.05 : 0.07, on ? 0.15 : 0.02);
    this.neonFx?.update(realDt);
  }

  // ───────────────────────────── streaming ─────────────────────────────
  private qScale(): number {
    const lvl = this.ctx.quality?.current?.viewDistance ?? 360;
    return lvl < 300 ? 0.75 : lvl > 450 ? 1.15 : 1;
  }

  private edgeDist(a: string, b: string): number {
    const A = nodeAnyNet(a), B = nodeAnyNet(b);
    if (!A || !B) return 1e9;
    const fx = this.focusAbs.x, fz = this.focusAbs.z;
    const dx = B.x - A.x, dz = B.z - A.z, l2 = dx * dx + dz * dz || 1;
    const t = Math.max(0, Math.min(1, ((fx - A.x) * dx + (fz - A.z) * dz) / l2));
    return len2(A.x + dx * t - fx, A.z + dz * t - fz);
  }

  private boxDist(minX: number, minZ: number, maxX: number, maxZ: number): number {
    const fx = this.focusAbs.x, fz = this.focusAbs.z;
    const dx = Math.max(minX - fx, 0, fx - maxX), dz = Math.max(minZ - fz, 0, fz - maxZ);
    return len2(dx, dz);
  }

  private refresh(force: boolean): void {
    const C = CONFIG.highway;
    this.refreshT = 0.3;
    this.lastRefreshPos.copy(this.focusAbs);
    const fx = this.focusAbs.x, fz = this.focusAbs.z;
    const RR = C.routeRadius;
    const CR = C.country.routeRadius;
    // 1. routes (highways within routeRadius; R01 country roads + T-links within country.routeRadius, found by a
    //    time-sliced scan: building a country junction costs ~25 terrain samples). Z02: the highway lattice is found by
    //    a sliced scan too (a fresh area = ~120 junctions + their water chords: 30–130 ms that used to land in one
    //    frame); a scan for a place you left (teleport) is dropped and started again here.
    const scanD = len2(fx - this.netScanAt.x, fz - this.netScanAt.z);
    if (scanD > 1500) this.leftArea(fx, fz, RR);
    // (force = the synchronous flushes: re-plan rounds there must not rescan the same spot, or the loop never drains)
    if (!this.netScanJob && ((force && scanD > 50) || scanD > 400)) {
      this.netScanAt.set(fx, 0, fz);
      const job = this.newJob(-1000, 'netscan', NO_IT);
      job.it = this.netScanIter(fx, fz, RR);
      this.netScanJob = job;
      this.jobs.push(job);
    }
    // R01 slice C: access spurs of the sites already placed near you (airports: their placement worker primes them)
    const SR = C.spur.routeRadius;
    // (only between country scans: the scan pre-warms every junction a spur may pick, so this never stalls)
    if (SR > 0 && CR > 0 && !this.cScanJob) for (const e of spursNearRect(fx - SR, fz - SR, fx + SR, fz + SR, true)) this.wantRoute(e.key, e.a, e.b, 200);
    // R01-b · the Narrows: ask the worker for the cells around you (nearest first), route their sky-high crossings
    // (their bridgeheads are spur gates: the approaches come with the spurs above)
    if (C.narrows?.on && CR > 0) {
      this.requestCells('narrows', NARROWS_CELL, narrowsCellKnown, fx, fz, C.narrows.radius);
      for (const e of narrowsEdgesNearRect(fx - CR, fz - CR, fx + CR, fz + CR, true)) this.wantRoute(e.key, e.a, e.b, 100);
    }
    // R01-c · structure sites (S01 wonders, W05 landmarks): the worker places them and returns their spur gates (every
    // gate a spur within SR may start from); the spurs themselves come with spursNearRect above
    if (SR > 0 && CR > 0 && siteGatesOn()) this.requestCells('sites', SITE_CELL, siteGateCellKnown, fx, fz, SR + C.spur.maxLen + 200);
    // ASK-T3 (O02) · island causeways: the worker evaluates the island cells around you; the causeway edge is routed
    // within the country radius (its mainland end is a spur gate: the access road comes with the spurs above)
    if (C.causeway?.on && CR > 0 && CONFIG.terrain.islands.on) {
      this.requestCells('causeways', causewayCellSize(), causewayCellKnown, fx, fz, C.causeway.radius);
      for (const e of causewayEdgesNearRect(fx - CR, fz - CR, fx + CR, fz + CR, true)) this.wantRoute(e.key, e.a, e.b, 150);
    }
    // T5-N09 · Switchback Passes: the worker computes the pass cells around you (highway routes + the hairpin ladder);
    // the pass edge is routed within the country radius (its feet are spur gates: the access roads come with the spurs)
    if (C.pass?.on && CR > 0) {
      this.requestCells('passes', PASS_CELL, passCellKnown, fx, fz, C.pass.radius);
      for (const e of passEdgesNearRect(fx - CR, fz - CR, fx + CR, fz + CR, true)) this.wantRoute(e.key, e.a, e.b, 120);
    }
    const cScanD = len2(fx - this.cScanAt.x, fz - this.cScanAt.z);
    if (this.cScanJob && cScanD > 1500) {
      // Z02: you left (teleport): scan here instead (a job that never started skips its finally: clear by hand)
      this.dropJob(this.cScanJob);
      this.cScanJob = null;
    }
    if (CR > 0 && !this.cScanJob && ((force && cScanD > 50) || cScanD > 300)) {
      this.cScanAt.set(fx, 0, fz);
      this.cScanJob = this.newJob(300, 'cscan', this.countryScanIter(fx, fz, CR));
      this.jobs.push(this.cScanJob);
    }
    // 2. chunks
    const nearR = C.nearRadius * this.qScale();
    const physR = C.physRadius;
    const altitude = this.focusAbs.y;
    const pinned = this.pinUntil > this.time;
    for (const g of this.groups.values()) g.minD = Infinity;
    for (const rec of this.routes.values()) {
      const rd = this.boxDist(rec.r.minX, rec.r.minZ, rec.r.maxX, rec.r.maxZ);
      if (rd > (rec.r.cls === 'spur' ? SR : isMinor(rec.r.cls) ? CR : RR) * 1.7) {
        this.unregister(rec);
        continue;
      }
      if (rd > nearR + 400) {
        for (const c of rec.chunks) if (c.state !== 'idle') this.unloadChunk(c);
        continue;
      }
      for (const c of rec.chunks) {
        const d = this.boxDist(c.minX, c.minZ, c.maxX, c.maxZ);
        if (d < nearR) {
          if (c.state === 'idle') {
            c.state = 'queued';
            const cj = this.newJob(d, 'chunk:' + c.key, this.chunkJobIter(c));
            cj.c = c;
            // (Z09: the chunks under a rushed arrival first)
            if (pinned && this.pinDist(c) < this.pinR) cj.pri = -2200 + d;
            this.jobs.push(cj);
          }
        } else if (d > nearR + 250 && c.state !== 'idle') this.unloadChunk(c);
        if (c.state === 'built') {
          // (Z02: a teleport arrival pinned through isReady gets its deck colliders before the car is put there)
          const pin = pinned && this.pinDist(c) < this.pinR;
          const wantPhys = (d < physR && altitude < 2500) || pin;
          if (wantPhys && !c.body && !c.physQueued) this.queuePhys(c, pin ? -2100 : d - 2000);
          else if (!wantPhys && c.body && d > physR + 150) this.removeBody(c);
          const shadow = d < 320;
          // R02: the styled mesh of pattern looks (canes, shards, ribs, arches) casts too; neon light stays shadowless
          const styledCast = shadow && !isNeonStyle(c.rec.r.style);
          for (const m of c.meshes) {
            if (m.material === this.mats.road) m.castShadow = shadow;
            else if (m.material === this.mats.neon) m.castShadow = styledCast;
          }
          if (c.group && d < c.group.minD) c.group.minD = d;
        }
      }
    }
    for (const g of this.groups.values()) if (g.mesh) g.mesh.castShadow = g.minD < 320;
    // 3. far ribbon (Z02: an order-independent numeric signature of the routes in reach and their built chunks: the
    //    old string signature allocated ~20 kB per refresh)
    const farR = (this.ctx.quality?.current?.terrainViewDistance ?? 2200) + C.farExtra;
    const farC = Math.min(farR, C.country.farRadius);
    let sig = 0;
    for (const rec of this.routes.values()) {
      // (R01-b: a sky-high Narrows crossing is a landmark: its far ribbon reaches as far as a highway's)
      if (this.boxDist(rec.r.minX, rec.r.minZ, rec.r.maxX, rec.r.maxZ) > (isMinor(rec.r.cls) && !rec.r.desc.ref.sky ? farC : farR)) continue;
      let h = rec.hash;
      const ch = rec.chunks;
      for (let k = 0; k < ch.length; k++) if (ch[k].state === 'built') h = Math.imul(h ^ (k + 1), 0x9e3779b1);
      sig += h >>> 0; // (a sum of 32-bit values is exact in a double)
    }
    if (sig !== this.farSig && (this.farT <= 0 || force) && !this.farJob) {
      this.farSig = sig;
      this.farT = 1.2;
      this.farJob = this.newJob(500, 'far', this.farJobIter(farR));
      this.jobs.push(this.farJob);
    }
  }

  private newJob(pri: number, key: string, it: Iterator<unknown, unknown>): Job {
    return { pri, key, it, wait: 0 };
  }

  /**
   * Z02: the focus jumped > 1.5 km from the last network scan (teleport, map, reset far away): drop the work queued
   * for the place you left (its scans, the far ribbon around it, routes now beyond reach) and re-rank the route jobs
   * by their distance from here, so the streamer starts on the new place at once.
   */
  private leftArea(fx: number, fz: number, RR: number): void {
    if (this.netScanJob) {
      this.dropJob(this.netScanJob);
      this.netScanJob = null; // (a job that never started skips its finally)
    }
    if (this.farJob && len2(fx - this.farAx, fz - this.farAz) > 3000) {
      this.dropJob(this.farJob);
      this.farJob = null;
    }
    for (let k = this.jobs.length - 1; k >= 0; k--) {
      const j = this.jobs[k];
      const sg = j.seg;
      if (!sg) continue;
      const d = segDist(fx, fz, sg[0], sg[1], sg[2], sg[3]);
      if (d > RR * 1.7) {
        this.dropJob(j);
        this.routeJobs.delete(j.key.slice(6)); // 'route:' + key
      } else j.pri = d + (j.extra ?? 0);
    }
  }

  /** Z02: drop a queued job (its generator's finally blocks run: scans clear their handle). */
  private dropJob(job: Job): void {
    const i = this.jobs.indexOf(job);
    if (i >= 0) this.jobs.splice(i, 1);
    try {
      job.it.return?.(undefined);
    } catch {
      /* finished */
    }
  }

  private queuePhys(c: ChunkRec, pri: number): void {
    c.physQueued = true;
    const j = this.newJob(pri, 'phys:' + c.key, this.physJobIter(c));
    j.c = c;
    this.jobs.push(j);
  }

  /** Distance from the isReady pin (ABSOLUTE) to a chunk's box. */
  private pinDist(c: ChunkRec): number {
    const dx = Math.max(c.minX - this.pinX, 0, this.pinX - c.maxX), dz = Math.max(c.minZ - this.pinZ, 0, this.pinZ - c.maxZ);
    return len2(dx, dz);
  }

  /**
   * Z02 · teleports: is the road around LOCAL (x, z) streamed in: no network scan / route / chunk / collider job left
   * within r m (G02's warp holds until then; the colliders of a pinned point are built even beyond physRadius)?
   */
  isReady(x: number, z: number, r: number): boolean {
    const o = this.ctx.origin.offset;
    const ax = x + o.x, az = z + o.z;
    this.pinX = ax;
    this.pinZ = az;
    if (this.pinUntil <= this.time) {
      this.refreshT = 0; // first ask: plan its colliders on the next frame
      if (this.rushUntil <= this.time) this.pinR = 120;
    }
    this.pinUntil = this.time + 2;
    const B = CONFIG.world.cityBounds;
    const inCity = ax > B.minX - 150 && ax < B.maxX + 150 && az > B.minZ - 150 && az < B.maxZ + 150;
    // (the highway scan may still find the road you arrive on; city streets are the world's. Country roads: a pose
    // found on one is a registered route already, its chunks below decide)
    if (!inCity && this.netScanJob) return false;
    for (let k = 0; k < this.jobs.length; k++) {
      const sg = this.jobs[k].seg;
      if (sg && segDist(ax, az, sg[0], sg[1], sg[2], sg[3]) < r + 600) return false; // a route being generated there
    }
    for (const rec of this.routes.values()) {
      const R = rec.r;
      if (ax < R.minX - r || ax > R.maxX + r || az < R.minZ - r || az > R.maxZ + r) continue;
      for (const c of rec.chunks) {
        if (ax < c.minX - r || ax > c.maxX + r || az < c.minZ - r || az > c.maxZ + r) continue;
        if (c.state !== 'built' || !c.body) return false;
      }
    }
    return true;
  }

  /**
   * FR-0010 (`wait loaded`): road work left within r m of the focus: scans, routes, chunks, their colliders, the far ribbon
   * and the cells in the network worker. 0 = every road you can see there is built.
   */
  loading(r: number): number {
    if (!this.ready || this.suspended) return 0;
    const f = this.focusAbs;
    let n = this.netClient.inFlight;
    for (const j of this.jobs) {
      if (j.want === false) continue; // early(): fills a cache only
      if (j.seg && segDist(f.x, f.z, j.seg[0], j.seg[1], j.seg[2], j.seg[3]) > r) continue;
      if (j.c && this.boxDist(j.c.minX, j.c.minZ, j.c.maxX, j.c.maxZ) > r) continue;
      n++;
    }
    return n;
  }

  /**
   * Z02: the airport cells (9 km, S02) around an ABSOLUTE rect (± 1 cell: insideAirportPad looks there) are placed;
   * the missing ones go to the network worker, nearest the focus first. Country junctions keep off airport pads, and
   * placing a cell on the main thread costs 3–15 ms inside one job step (the worst steps of the old hitch tour).
   */
  private airportsReady(minX: number, minZ: number, maxX: number, maxZ: number): boolean {
    const nc = this.netClient;
    if (!nc.ok || this.flushing) return true;
    const i0 = Math.floor(minX / AP_CELL) - 1, i1 = Math.floor(maxX / AP_CELL) + 1;
    const j0 = Math.floor(minZ / AP_CELL) - 1, j1 = Math.floor(maxZ / AP_CELL) + 1;
    let ready = true;
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        if (airportCellKnown(i, j)) continue;
        ready = false;
        if (!nc.isPending('airport', i, j)) nc.request('airport', i, j);
      }
    return ready;
  }

  /** Z02: wait (yield WAIT) until airportsReady, at most maxMs (a stuck worker must not stop the roads). */
  private *airportGate(minX: number, minZ: number, maxX: number, maxZ: number, maxMs = 4000): Generator<unknown, void> {
    const t0 = performance.now();
    while (!this.flushing && !this.airportsReady(minX, minZ, maxX, maxZ) && performance.now() - t0 < maxMs) yield WAIT;
  }

  /**
   * Z02 (ASK from T1's hitch tour): the highway lattice around (fx, fz), sliced (≤ ~0.5 ms per step), nearest first:
   * pass 1 builds the junctions of the range + 2 rings (presentIncident's rescue rule reads the neighbours'
   * neighbours), pass 2 the incident edges + water chords of the range + 1 ring, then edgesNearRect (all memoized by
   * then: < 1 ms) queues the routes, exactly the set the old synchronous call queued.
   */
  private *netScanIter(fx: number, fz: number, RR: number): Generator<unknown, void> {
    try {
      const C = CONFIG.highway;
      const r = latticeRange(fx - RR, fz - RR, fx + RR, fz + RR);
      // the airport cells around you go to the worker at once (route jobs wait for theirs)
      this.airportsReady(fx - 6000, fz - 6000, fx + 6000, fz + 6000);
      const order = (ring: number): number[] => {
        const out: number[] = [];
        for (let j = r.j0 - ring; j <= r.j1 + ring; j++) for (let i = r.i0 - ring; i <= r.i1 + ring; i++) out.push(i, j);
        const d = (k: number) => len2(out[k] * C.cell - fx, C.rowZ0 - out[k + 1] * C.cell - fz);
        const idx: number[] = [];
        for (let k = 0; k < out.length; k += 2) idx.push(k);
        idx.sort((a, b) => d(a) - d(b));
        const sorted: number[] = [];
        for (const k of idx) sorted.push(out[k], out[k + 1]);
        return sorted;
      };
      let t = performance.now();
      const o2 = order(2);
      for (let k = 0; k < o2.length; k += 2) {
        nodeExistsIJ(o2[k], o2[k + 1]);
        if (performance.now() - t > 0.5) {
          yield;
          t = performance.now();
        }
      }
      const o1 = order(1);
      for (let k = 0; k < o1.length; k += 2) {
        if (nodeExistsIJ(o1[k], o1[k + 1])) incident(ij(o1[k], o1[k + 1]));
        if (performance.now() - t > 0.5) {
          yield;
          t = performance.now();
        }
      }
      for (const e of edgesNearRect(fx - RR, fz - RR, fx + RR, fz + RR, 0)) this.wantRoute(e.key, e.a, e.b, 0);
    } finally {
      this.netScanJob = null;
    }
  }

  private wantRoute(key: string, a: string, b: string, extra: number): void {
    if (this.routes.has(key)) return;
    const ej = this.routeJobs.get(key);
    if (ej) {
      if (ej.want === false) {
        // ASK-T1-mxrc7rbt: an early() job routes it already: it registers when done, ranked like a streamer job
        ej.want = true;
        const A = nodeAnyNet(a), B = nodeAnyNet(b);
        if (A && B) ej.seg = [A.x, A.z, B.x, B.z];
        ej.extra = extra;
        if (ej.pri > this.edgeDist(a, b) + extra) ej.pri = this.edgeDist(a, b) + extra;
      }
      return;
    }
    const cached = peekRoute(key);
    if (cached) {
      this.register(cached);
      return;
    }
    const job = this.newJob(this.edgeDist(a, b) + extra, 'route:' + key, NO_IT);
    const A = nodeAnyNet(a), B = nodeAnyNet(b);
    if (A && B) job.seg = [A.x, A.z, B.x, B.z];
    job.extra = extra;
    job.it = this.routeJobIter(key, job);
    this.routeJobs.set(key, job);
    this.jobs.push(job);
  }

  /** R01-b / R01-c: post the unknown Narrows / site-gate cells within r of (fx, fz) to the worker, nearest first
   * (≤ 2 in flight for both kinds together). */
  private requestCells(kind: NetCellKind, cell: number, known: (i: number, j: number) => boolean, fx: number, fz: number, r: number): void {
    const nc = this.netClient;
    const i0 = Math.floor((fx - r) / cell), i1 = Math.floor((fx + r) / cell);
    const j0 = Math.floor((fz - r) / cell), j1 = Math.floor((fz + r) / cell);
    for (let k = 0; k < 2; k++) {
      if (nc.ok && nc.inFlight >= 2) return;
      let bi = 0, bj = 0, bd = Infinity;
      for (let j = j0; j <= j1; j++)
        for (let i = i0; i <= i1; i++) {
          if (known(i, j) || nc.isPending(kind, i, j)) continue;
          const d = len2((i + 0.5) * cell - fx, (j + 0.5) * cell - fz);
          if (d < bd) {
            bd = d;
            bi = i;
            bj = j;
          }
        }
      if (bd === Infinity || !nc.request(kind, bi, bj) || !nc.ok) return;
    }
  }

  /** R01: build the country junctions around (fx, fz) nearest first, then queue the country edges within CR. */
  private *countryScanIter(fx: number, fz: number, CR: number): Generator<unknown, void> {
    try {
      const C = CONFIG.highway.country;
      // every junction a T-link choice may look at (edges within CR + 800 → highway junctions within teeReach →
      // their candidates within teeReach), so the incidence pass below never builds junctions in one big step
      const reach = CR + 800 + 2 * C.teeReach + C.cell;
      const keys = countryCellKeys(fx - reach, fz - reach, fx + reach, fz + reach);
      const cell = C.cell;
      const dist = (k: string) => {
        const p = parseIJ(k.slice(1));
        return p ? len2((p[0] + 0.5) * cell - fx, (p[1] + 0.5) * cell - fz) : 1e9;
      };
      const ds = keys.map(dist);
      const order = keys.map((_, i) => i).sort((a, b) => ds[a] - ds[b]);
      for (const i of order) {
        if (ds[i] > reach + cell) continue;
        // Z02: its airport cells placed by the worker first (a main-thread placement made this one step 10–20 ms)
        const p = parseIJ(keys[i].slice(1));
        if (p) yield* this.airportGate((p[0] + 0.5) * cell - 1000, (p[1] + 0.5) * cell - 1000, (p[0] + 0.5) * cell + 1000, (p[1] + 0.5) * cell + 1000);
        getCNode(keys[i]);
        yield;
      }
      for (const i of order) {
        const n = getCNode(keys[i]);
        if (!n || len2(n.x - fx, n.z - fz) > CR + 800) continue;
        for (const e of presentIncidentC(keys[i])) if (this.edgeDist(e.a, e.b) < CR) this.wantRoute(e.key, e.a, e.b, 150);
        yield;
      }
    } finally {
      this.cScanJob = null;
    }
  }

  /**
   * Run job steps, the most urgent (lowest pri) first, until budgetMs are spent. Z02: the minimum is picked every step
   * (a few hundred jobs at most) so jobs may be queued / dropped from inside a job; a job yielding WAIT (on a worker)
   * is skipped for the rest of this pass.
   */
  private runJobs(budgetMs: number): void {
    const t0 = performance.now();
    const pass = ++this.pass;
    const jobs = this.jobs;
    for (;;) {
      let job: Job | null = null;
      for (let k = 0; k < jobs.length; k++) {
        const j = jobs[k];
        if (j.wait !== pass && (!job || j.pri < job.pri)) job = j;
      }
      if (!job) break;
      const tj = performance.now();
      let done = false;
      try {
        const r = job.it.next();
        done = !!r.done;
        if (!done && r.value === WAIT) job.wait = pass;
      } catch (err) {
        console.error('[highways] job failed', job.key, err);
        done = true;
      }
      const dtj = performance.now() - tj;
      if (dtj > this.stats.maxJobMs) this.stats.maxJobMs = dtj;
      if (dtj > 1) {
        // (per-kind maxima for debugStats: only slow steps pay for the key slicing)
        const kind = job.key.slice(0, job.key.indexOf(':') + 1 || job.key.length);
        if (dtj > (this.jobMax[kind] ?? 0)) this.jobMax[kind] = dtj;
        if (dtj > 12) this.jobMax['slow_' + kind] = (this.jobMax['slow_' + kind] ?? 0) + 1;
      }
      if (done) {
        const i = jobs.indexOf(job);
        if (i >= 0) jobs.splice(i, 1);
      }
      if (performance.now() - t0 > budgetMs) break;
    }
    this.stats.jobsMs = performance.now() - t0;
  }

  private *routeJobIter(key: string, job: Job): Generator<unknown, void> {
    // Z02: the airport cells its country junctions / avoid lists will look at, placed by the worker first
    const sg = job.seg;
    if (sg) {
      const pad = 0.5 * len2(sg[2] - sg[0], sg[3] - sg[1]) + 2000;
      yield* this.airportGate(Math.min(sg[0], sg[2]) - pad, Math.min(sg[1], sg[3]) - pad, Math.max(sg[0], sg[2]) + pad, Math.max(sg[1], sg[3]) + pad);
    }
    const it = routeGen(key);
    let r = it.next();
    while (!r.done) {
      yield;
      r = it.next();
    }
    this.routeJobs.delete(key);
    // (ASK-T1-mxrc7rbt: the worker may have delivered it meanwhile: same route, keep the cached copy)
    if (peekRoute(key) === undefined) storeRoute(key, r.value);
    const rv = peekRoute(key);
    if (rv && job.want !== false) this.register(rv);
  }

  private routeNow(key: string): void {
    if (this.routes.has(key)) return;
    let r = peekRoute(key);
    if (r === undefined) {
      const it = routeGen(key);
      let s = it.next();
      while (!s.done) s = it.next();
      r = s.value;
      storeRoute(key, r);
    }
    if (r) this.register(r);
  }

  // ───────────────────────────── route registration ─────────────────────────────
  private register(r: EdgeRoute): void {
    if (this.routes.has(r.key)) return;
    const rec: RouteRec = { key: r.key, r, chunks: [], cells: [], hash: strHash(r.key) };
    // R01: country roads are light (~7k tris/km): twice the chunk length → half the meshes / draw calls
    const per = chunkRowsOf(r); // (S08: bridgePlan cuts its pieces at these chunk boundaries)
    const nChunks = Math.max(1, Math.ceil(r.n / per));
    for (let k = 0; k < nChunks; k++) {
      const i0 = k * per, i1 = Math.min(r.n, (k + 1) * per);
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
      for (let i = i0; i <= i1; i++) {
        minX = Math.min(minX, r.x[i]);
        maxX = Math.max(maxX, r.x[i]);
        minZ = Math.min(minZ, r.z[i]);
        maxZ = Math.max(maxZ, r.z[i]);
      }
      const pad = 60;
      const mi = (i0 + i1) >> 1;
      rec.chunks.push({
        key: `${r.key}#${k}`, rec, k, i0, i1, minX: minX - pad, minZ: minZ - pad, maxX: maxX + pad, maxZ: maxZ + pad,
        state: 'idle', meshes: [], cols: null, body: null, physQueued: false, ambient: [], ambientSpecs: [], gas: [],
        anchor: [Math.round(r.x[mi] / 256) * 256, Math.round(r.y[mi]), Math.round(r.z[mi] / 256) * 256],
        geo: null, group: null, bridge: null,
      });
    }
    // spatial hash
    const reach = CONFIG.highway.laneW * r.lanes + 60;
    const ranges = new Map<number, [number, number]>();
    for (let i = 0; i <= r.n; i++) {
      const cx0 = Math.floor((r.x[i] - reach) / CELL), cx1 = Math.floor((r.x[i] + reach) / CELL);
      const cz0 = Math.floor((r.z[i] - reach) / CELL), cz1 = Math.floor((r.z[i] + reach) / CELL);
      for (let cx = cx0; cx <= cx1; cx++)
        for (let cz = cz0; cz <= cz1; cz++) {
          const k = cellKey(cx, cz);
          const rg = ranges.get(k);
          if (rg) {
            rg[0] = Math.min(rg[0], i);
            rg[1] = Math.max(rg[1], i);
          } else ranges.set(k, [i, i]);
        }
    }
    for (const [k, [i0, i1]] of ranges) {
      let arr = this.grid.get(k);
      if (!arr) this.grid.set(k, (arr = []));
      arr.push({ rec, i0: Math.max(0, i0 - 1), i1: Math.min(r.n, i1 + 1) });
      rec.cells.push(k);
    }
    this.routes.set(r.key, rec);
    this.stats.routes = this.routes.size;
    this.addToGraph(r);
    this.addPois(r);
    try {
      BRIDGE_HOOK.h?.routed?.(r); // FR-0006: bridges broken earlier stay broken on a route that comes back
    } catch (err) {
      reportError('[highways] bridge memory failed', err);
    }
    // R01-b: a site spur / Narrows approach joining a HIGHWAY junction: that junction's end chunks rebuild with a
    // guardrail + median gap for it (the chunk builder asks spurs.ts which spurs join there)
    if (r.key.startsWith('g:') && r.desc.b.kind !== 'gate' && !isCountryNode(r.desc.b.key)) this.reopenJunction(r.desc.b.key);
  }

  /** Unload the built end chunks of the highway routes at node key (they rebuild on the next refresh), unless the
   * player is on them (their collider stays). */
  private reopenJunction(key: string): void {
    for (const rec of this.routes.values()) {
      if (isMinor(rec.r.cls)) continue;
      const ends: ChunkRec[] = [];
      if (rec.r.desc.a.key === key && rec.chunks.length) ends.push(rec.chunks[0]);
      if (rec.r.desc.b.key === key && rec.chunks.length) ends.push(rec.chunks[rec.chunks.length - 1]);
      for (const c of ends) if (c.state !== 'idle' && !c.body) this.unloadChunk(c);
    }
  }

  private unregister(rec: RouteRec): void {
    for (const c of rec.chunks) this.unloadChunk(c);
    for (const k of rec.cells) {
      const arr = this.grid.get(k);
      if (!arr) continue;
      const j = arr.findIndex((g) => g.rec === rec);
      if (j >= 0) arr.splice(j, 1);
      if (arr.length === 0) this.grid.delete(k);
    }
    this.routes.delete(rec.key);
    this.stats.routes = this.routes.size;
    this.graphDirty = true;
    // ASK-T1 (leak): chunk / collider jobs still queued for it let go of the route now (they would only end when run)
    const jobs = this.jobs;
    for (let k = jobs.length - 1; k >= 0; k--) {
      const key = jobs[k].key;
      if ((key.startsWith('chunk:') || key.startsWith('phys:')) && key.indexOf(rec.key, 5) >= 0) {
        const c = key.slice(key.indexOf(':') + 1);
        if (c.slice(0, c.lastIndexOf('#')) === rec.key) this.dropJob(jobs[k]);
      }
    }
  }

  /**
   * ASK-T1 (Z08-e leak: the graph was append-only, ~5 MB per 10 min of flight): drops the graph edges of the routes no
   * longer registered (unregister = beyond 1.7× their reach) and the nodes only they used. Builds a NEW RoadGraph object
   * (consumers holding the old one, e.g. gasmains walking edges by index, see the object change and resync; old
   * RoadHits stay self-consistent), remaps the edge ids kept per route (S08 closures) and bumps graphVersion. A route
   * that comes back re-adds its edges (graphEdgeKeys forgets the dropped keys).
   */
  private compactGraph(): void {
    this.graphDirty = false;
    const old = this.graph, er = this.edgeRoute, routes = this.routes;
    let dead = 0;
    for (let k = 0; k < old.edges.length; k++) if (!routes.has(er[k])) dead++;
    if (dead === 0) return;
    const nodes: RoadNode[] = [], edges: RoadEdge[] = [], edgeRoute: string[] = [];
    const nodeMap = new Map<number, RoadNode>();
    const edgeMap = new Map<number, number>();
    const mapNode = (id: number): RoadNode => {
      let n = nodeMap.get(id);
      if (!n) {
        const o = old.nodes[id];
        n = { ...o, id: nodes.length, edges: [] };
        nodes.push(n);
        nodeMap.set(id, n);
      }
      return n;
    };
    for (let k = 0; k < old.edges.length; k++) {
      const key = er[k];
      if (!routes.has(key)) {
        this.graphEdgeKeys.delete(key);
        continue;
      }
      const e = old.edges[k];
      const A = mapNode(e.a), B = mapNode(e.b);
      const ne: RoadEdge = { ...e, id: edges.length, a: A.id, b: B.id };
      edgeMap.set(e.id, ne.id);
      edges.push(ne);
      edgeRoute.push(key);
      A.edges.push(ne.id);
      if (B !== A) B.edges.push(ne.id);
    }
    for (const n of nodes) n.kind = n.edges.length >= 3 ? 'intersection' : n.edges.length === 2 ? 'junction' : 'end';
    for (const [key, n] of this.graphNodeByKey) {
      const nn = nodeMap.get(n.id);
      if (nn) this.graphNodeByKey.set(key, nn);
      else this.graphNodeByKey.delete(key);
    }
    for (const [key, id] of this.edgeOfRoute) {
      const nid = edgeMap.get(id);
      if (nid === undefined) {
        this.edgeOfRoute.delete(key);
        this.routePieces.delete(key);
      } else this.edgeOfRoute.set(key, nid);
    }
    for (const [key, ids] of this.routePieces) {
      for (let q = 0; q < ids.length; q++) ids[q] = edgeMap.get(ids[q]) ?? -1;
      if (ids.some((v) => v < 0)) this.routePieces.delete(key);
    }
    if (this.openKmh.size) {
      const ok = new Map<number, number>();
      for (const [id, v] of this.openKmh) {
        const nid = edgeMap.get(id);
        if (nid !== undefined) ok.set(nid, v);
      }
      this.openKmh = ok;
    }
    this.graph = { nodes, edges };
    this.edgeRoute = edgeRoute;
    this.graphVersion++;
  }

  // ───────────────────────────── chunk build ─────────────────────────────
  private *chunkJobIter(c: ChunkRec): Generator<unknown, void> {
    if (c.state !== 'queued') return;
    const b = new ChunkBuilder(c.rec.r, c.i0, c.i1, c.anchor, this.mats.atlas);
    const gen = b.buildGen();
    let st = gen.next();
    while (!st.done) {
      yield;
      if (c.state !== 'queued') return;
      st = gen.next();
    }
    const out = st.value;
    yield;
    if (c.state !== 'queued') return; // unloaded meanwhile
    const o = this.ctx.origin.offset;
    const add = (gb: GeoBuf, mat: THREE.Material, shadow: boolean): THREE.Mesh | null => {
      const geo = gb.toGeometry();
      if (!geo) return null;
      const m = new THREE.Mesh(geo, mat);
      m.position.set(c.anchor[0] - o.x, c.anchor[1], c.anchor[2] - o.z);
      m.castShadow = shadow;
      m.receiveShadow = mat === this.mats.road || mat === this.mats.neon;
      m.matrixAutoUpdate = true;
      m.name = 'hw:' + c.key;
      this.ctx.engine.scene.add(m);
      c.meshes.push(m);
      return m;
    };
    // S08: a chunk with breakable bridge pieces keeps its own main mesh (its piece vertices get hidden when they fall)
    const breakable = out.tagged && !!BRIDGE_HOOK.h;
    let mainMesh: THREE.Mesh | null = null;
    if (isMinor(c.rec.r.cls) && !breakable) {
      // R01-b: country pavement joins its chunk group's merged mesh (one draw per group)
      const gb = out.main;
      if (gb.triCount > 0) {
        c.geo = { pos: gb.pos.slice(), nor: gb.nor.slice(), col: gb.col.slice() };
        this.groupAdd(c);
      }
    } else mainMesh = add(out.main, this.mats.road, true);
    const lampMesh = add(out.lamp, this.mats.lamp, false);
    add(out.tun, this.mats.tunnel, false);
    add(out.sign, this.mats.sign, false);
    const flashMesh = add(out.flash, this.mats.flash, false);
    const neonMesh = add(out.neon, this.mats.neon, false); // R02: neon glass + light tubes (empty for other styles)
    if (breakable) {
      const list: BridgeChunkMesh[] = [];
      const push = (mesh: THREE.Mesh | null, gb: GeoBuf, kind: BridgeChunkMesh['kind']) => {
        const tags = gb.tagArray();
        if (mesh && tags && tags.length === mesh.geometry.getAttribute('position').count) list.push({ mesh, tags, kind });
      };
      push(mainMesh, out.main, 'main');
      push(neonMesh, out.neon, 'neon');
      push(lampMesh, out.lamp, 'lamp');
      push(flashMesh, out.flash, 'flash'); // S08-b: tower beacons
      c.bridge = { key: c.key, r: c.rec.r, i0: c.i0, i1: c.i1, plan: bridgePlanOf(c.rec.r), meshes: list, cols: null, user: null };
    }
    c.cols = out.cols;
    c.ambientSpecs = out.ambient;
    c.state = 'built';
    this.stats.chunks++;
    this.stats.built++;
    // Z02: its colliders right away when you are near (no wait for the next re-plan: arrivals land on a deck)
    const d = this.boxDist(c.minX, c.minZ, c.maxX, c.maxZ);
    const pin = this.pinUntil > this.time && this.pinDist(c) < this.pinR;
    if (!c.body && !c.physQueued && ((d < CONFIG.highway.physRadius && this.focusAbs.y < 2500) || pin)) this.queuePhys(c, pin ? -2100 : d - 2000);
    const tA = performance.now();
    if (!this.suspended) this.addAmbient(c);
    const dA = performance.now() - tA;
    if (dA > (this.jobMax['npc'] ?? 0)) this.jobMax['npc'] = dA;
    // S07: the rest stop's forecourt becomes a chain site (canopy, pumps, buried tank)
    const chain = this.ctx.features.chain;
    if (chain && out.gas.length) {
      for (const g of out.gas) {
        try {
          chain.addGasStation(g.id, g);
          c.gas.push(g.id);
        } catch (err) {
          reportError('[highways] gas station failed', err);
        }
      }
    }
    this.farSig = -1; // far ribbon gets a hole here on its next rebuild
    // S08: the bridges feature registers this chunk's pieces with D03 (collapse)
    if (c.bridge) {
      try {
        BRIDGE_HOOK.h?.built(c.bridge);
      } catch (err) {
        reportError('[highways] bridge chunk failed', err);
      }
    }
  }

  private *physJobIter(c: ChunkRec): Generator<unknown, void> {
    c.physQueued = false;
    if (c.state !== 'built' || c.body || !c.cols) return;
    const { physics } = this.ctx;
    const o = this.ctx.origin.offset;
    const body = physics.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(c.anchor[0] - o.x, c.anchor[1], c.anchor[2] - o.z));
    const ax = c.anchor[0], ay = c.anchor[1], az = c.anchor[2];
    const grp = groups(G.WORLD);
    const q = new THREE.Quaternion();
    const e = new THREE.Euler(0, 0, 0, 'YXZ');
    let n = 0;
    // S08: handles of the breakable bridge pieces' colliders, per tag
    const segCols = c.bridge ? new Map<number, number[]>() : null;
    for (const s of c.cols) {
      let desc: RAPIER.ColliderDesc | null = null;
      if (s.type === 'trimesh') {
        const v = new Float32Array(s.verts.length);
        for (let k = 0; k < s.verts.length; k += 3) {
          v[k] = s.verts[k] - ax;
          v[k + 1] = s.verts[k + 1] - ay;
          v[k + 2] = s.verts[k + 2] - az;
        }
        desc = RAPIER.ColliderDesc.trimesh(v, new Uint32Array(s.idx), RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES);
      } else if (s.type === 'cuboid') {
        e.set(-Math.atan(s.pitch), Math.atan2(s.fx, s.fz), 0, 'YXZ');
        q.setFromEuler(e);
        desc = RAPIER.ColliderDesc.cuboid(s.h[0], s.h[1], s.h[2]).setTranslation(s.c[0] - ax, s.c[1] - ay, s.c[2] - az).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w });
      } else {
        const v = new Float32Array(s.pts.length);
        for (let k = 0; k < s.pts.length; k += 3) {
          v[k] = s.pts[k] - ax;
          v[k + 1] = s.pts[k + 1] - ay;
          v[k + 2] = s.pts[k + 2] - az;
        }
        desc = RAPIER.ColliderDesc.convexHull(v);
      }
      if (!desc) continue;
      desc.setCollisionGroups(grp).setFriction(s.tag.kind === 'road' ? 1.0 : 0.45);
      const col = physics.world.createCollider(desc, body);
      physics.tag(col, { kind: s.tag.kind, material: s.tag.material, data: { highway: c.rec.key } });
      if (segCols && s.seg !== undefined) {
        const l = segCols.get(s.seg);
        if (l) l.push(col.handle);
        else segCols.set(s.seg, [col.handle]);
      }
      if (++n % 60 === 0) yield;
      if (c.state !== 'built') break;
    }
    if (c.state !== 'built') {
      physics.removeBody(body);
      return;
    }
    c.body = body;
    this.stats.bodies++;
    if (c.bridge && segCols) {
      c.bridge.cols = segCols;
      try {
        BRIDGE_HOOK.h?.body(c.bridge);
      } catch (err) {
        reportError('[highways] bridge colliders failed', err);
      }
    }
  }

  private removeBody(c: ChunkRec): void {
    if (!c.body) return;
    this.ctx.physics.removeBody(c.body);
    c.body = null;
    if (c.bridge) c.bridge.cols = null;
    this.stats.bodies--;
  }

  private unloadChunk(c: ChunkRec): void {
    // S08: the bridges feature lets go of this chunk's pieces (it remembers what was broken: FR-0006)
    if (c.bridge) {
      try {
        BRIDGE_HOOK.h?.unload(c.bridge);
      } catch (err) {
        reportError('[highways] bridge unload failed', err);
      }
      c.bridge = null;
    }
    this.removeBody(c);
    if (c.group) this.groupRemove(c);
    c.geo = null;
    for (const m of c.meshes) {
      m.geometry.dispose();
      m.removeFromParent();
    }
    if (c.state === 'built') this.stats.chunks--;
    c.meshes = [];
    c.cols = null;
    for (const id of c.ambient) this.ctx.npcs?.removeAmbientSpot?.(id);
    c.ambient = [];
    for (const id of c.gas) this.ctx.features.chain?.removeGasStation(id);
    c.gas = [];
    c.state = 'idle';
    c.physQueued = false;
  }

  // ───────────────────────────── R01-b: country chunk groups ─────────────────────────────
  private groupAdd(c: ChunkRec): void {
    const gx = Math.floor(c.anchor[0] / GROUP), gz = Math.floor(c.anchor[2] / GROUP);
    const key = cellKey(gx, gz);
    let g = this.groups.get(key);
    if (!g) {
      g = { key, ax: (gx + 0.5) * GROUP, az: (gz + 0.5) * GROUP, members: new Set(), mesh: null, dirty: false, queued: false, minD: Infinity };
      this.groups.set(key, g);
    }
    g.members.add(c);
    c.group = g;
    this.groupDirty(g);
  }

  private groupRemove(c: ChunkRec): void {
    const g = c.group!;
    c.group = null;
    g.members.delete(c);
    this.groupDirty(g);
  }

  private groupDirty(g: GroupRec): void {
    g.dirty = true;
    if (g.queued) return;
    g.queued = true;
    // merged soon (pri −1500: right after colliders near you; runJobs picks the minimum every step)
    this.jobs.push(this.newJob(-1500, 'group:' + g.key, this.groupJobIter(g)));
  }

  private dropGroupMesh(g: GroupRec): void {
    if (!g.mesh) return;
    g.mesh.geometry.dispose();
    g.mesh.removeFromParent();
    g.mesh = null;
  }

  /** Rebuild one group's merged mesh from its members' arrays (positions re-anchored on the group cell centre). */
  private *groupJobIter(g: GroupRec): Generator<unknown, void> {
    g.queued = false;
    if (!g.dirty) return;
    g.dirty = false;
    let n = 0;
    for (const c of g.members) if (c.geo) n += c.geo.pos.length;
    if (n === 0) {
      this.dropGroupMesh(g);
      if (g.members.size === 0 && this.groups.get(g.key) === g) this.groups.delete(g.key);
      return;
    }
    const pos = new Float32Array(n), nor = new Float32Array(n), col = new Float32Array(n);
    let o = 0;
    for (const c of g.members) {
      const G = c.geo;
      if (!G) continue;
      const dx = c.anchor[0] - g.ax, dy = c.anchor[1], dz = c.anchor[2] - g.az;
      const p = G.pos;
      for (let k = 0; k < p.length; k += 3) {
        pos[o + k] = p[k] + dx;
        pos[o + k + 1] = p[k + 1] + dy;
        pos[o + k + 2] = p[k + 2] + dz;
      }
      nor.set(G.nor, o);
      col.set(G.col, o);
      o += p.length;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.computeBoundingSphere();
    geo.computeBoundingBox();
    const oo = this.ctx.origin.offset;
    if (!g.mesh) {
      const m = new THREE.Mesh(geo, this.mats.road);
      m.receiveShadow = true;
      m.castShadow = g.minD < 320;
      m.name = 'hw:grp:' + g.key;
      m.position.set(g.ax - oo.x, 0, g.az - oo.z);
      this.ctx.engine.scene.add(m);
      g.mesh = m;
    } else {
      g.mesh.geometry.dispose();
      g.mesh.geometry = geo;
    }
  }

  // ───────────────────────────── far LOD ribbon ─────────────────────────────
  private *farJobIter(farR: number): Generator<unknown, void> {
    const o0 = this.ctx.origin.offset;
    const ax = Math.round(this.focusAbs.x / 512) * 512, az = Math.round(this.focusAbs.z / 512) * 512;
    this.farAx = ax;
    this.farAz = az;
    const gb = new GeoBuf(ax, 0, az);
    const cA = rgb(0x50535c), cM = rgb(0xc9c4ba), cB = rgb(0xd8d0c0), cC = rgb(0x5a5c63);
    const P = new Array(12).fill(0);
    // R02 neon roads from afar: dark glass ribbons + a glowing band along each edge (the neon material: district
    // colour, pulses) so the realm's roads read as lines of light from a plane
    const gbN = new GeoBuf(ax, 0, az, false, true);
    const NC = new Array(12).fill(0), NE = new Array(16).fill(0), NP = new Array(12).fill(0);
    const nStyle = roadStyle('neon');
    const cN = rgb(nStyle.pavement[0]), cNM = rgb(nStyle.structure);
    let count = 0;
    const mh = CONFIG.highway.medianHalf;
    const farC = Math.min(farR, CONFIG.highway.country.farRadius);
    // (Z02: helpers + strip tables hoisted out of the sample loop: it allocated closures and arrays per sample)
    let r!: EdgeRoute;
    const pt = (k: number, l: number, h: number, o: number) => {
      P[o] = r.x[k] - r.tz[k] * l;
      P[o + 1] = r.y[k] - r.bank[k] * l + h;
      P[o + 2] = r.z[k] + r.tx[k] * l;
    };
    const SL0 = [0, 0, 0], SL1 = [0, 0, 0], SH = [0, 0.05, 0];
    const SC: number[][] = [cA, cM, cA];
    const LS = [0, 0, 0, 0];
    for (const rec of this.routes.values()) {
      r = rec.r;
      const minor = isMinor(r.cls);
      if (this.boxDist(r.minX, r.minZ, r.maxX, r.maxZ) > (minor && !r.desc.ref.sky ? farC : farR)) continue;
      // R01-b: the Narrows pylons read from afar (the chunk that owns a pylon draws the real one when it is built)
      for (const sp of r.pylons) {
        if (r.downPylons?.[r.pylons.indexOf(sp)]) continue; // FR-0006: toppled
        const ci = Math.min(rec.chunks.length - 1, Math.floor(Math.round(sp / r.ds) / Math.max(1, rec.chunks[0].i1 - rec.chunks[0].i0)));
        if (ci < 0 || rec.chunks[ci]?.state === 'built') continue;
        const i = Math.max(0, Math.min(r.n, Math.round(sp / r.ds)));
        const hp = pylonHeightOf(r);
        const e = halfPavedAt(r, sp) + 2.2;
        for (const side of [-1, 1]) {
          const lx = r.x[i] - r.tz[i] * side * e, lz = r.z[i] + r.tx[i] * side * e;
          const tx = r.x[i] - r.tz[i] * side * 1.4, tz = r.z[i] + r.tx[i] * side * 1.4;
          const yb = Math.min(r.g[i], r.y[i] - 6), yt = r.y[i] + hp;
          // one slim quad per leg, both faces (base on the outside, top leaning in)
          P[0] = lx; P[1] = yb; P[2] = lz;
          P[3] = lx + r.tx[i] * 1.6; P[4] = yb; P[5] = lz + r.tz[i] * 1.6;
          P[6] = tx + r.tx[i] * 1.6; P[7] = yt; P[8] = tz + r.tz[i] * 1.6;
          P[9] = tx; P[10] = yt; P[11] = tz;
          gb.quad(P, cB);
          P[0] = tx; P[1] = yt; P[2] = tz;
          P[3] = tx + r.tx[i] * 1.6; P[4] = yt; P[5] = tz + r.tz[i] * 1.6;
          P[6] = lx + r.tx[i] * 1.6; P[7] = yb; P[8] = lz + r.tz[i] * 1.6;
          P[9] = lx; P[10] = yb; P[11] = lz;
          gb.quad(P, cB);
        }
      }
      const hw = halfPavedAt(r, r.L / 2);
      const neon = isNeonStyle(r.style);
      // R02: other styles read in their own colours from a plane (average pavement, median = structure)
      const fc = neon ? null : this.farStyleCols(r.style);
      const nCode = NEON_KIND_TUBE + (minor ? NEON_MINOR : 0);
      // the cross-section strips of this route: [l0, l1, lift, colour] (one strip for a two-lane road)
      const nStrips = minor ? 1 : 3;
      if (minor) {
        SL0[0] = -hw;
        SL1[0] = hw;
        SH[0] = 0;
        SC[0] = neon ? cN : fc ? fc[0] : cC;
      } else {
        SL0[0] = -hw;
        SL1[0] = -mh;
        SL0[1] = -mh;
        SL1[1] = mh;
        SL0[2] = mh;
        SL1[2] = hw;
        SH[0] = 0;
        SH[1] = 0.05;
        SH[2] = 0;
        SC[0] = SC[2] = neon ? cN : fc ? fc[0] : cA;
        SC[1] = neon ? cNM : fc ? fc[1] : cM;
      }
      for (const c of rec.chunks) {
        if (c.state === 'built') continue;
        const step = 4;
        const dn = r.down;
        for (let i = c.i0; i < c.i1; i += step) {
          const j = Math.min(c.i1, i + step);
          if (dn && (dn[i] || dn[j - 1])) continue; // FR-0006: a fallen bridge has a gap from afar too
          if (r.kind[i] === K_TUNNEL && r.kind[j] === K_TUNNEL) continue;
          if (neon) {
            for (let side = 1; side >= -1; side -= 2) {
              const lo = side * (hw - 1.4), hi = side * hw;
              if (side > 0) {
                LS[0] = lo;
                LS[1] = hi;
                LS[2] = hi;
                LS[3] = lo;
              } else {
                LS[0] = hi;
                LS[1] = lo;
                LS[2] = lo;
                LS[3] = hi;
              }
              for (let q = 0; q < 4; q++) {
                const k = q === 0 || q === 1 ? i : j;
                NP[3 * q] = r.x[k] - r.tz[k] * LS[q];
                NP[3 * q + 1] = r.y[k] - r.bank[k] * LS[q] + 0.12;
                NP[3 * q + 2] = r.z[k] + r.tx[k] * LS[q];
                const dq = neonDistrictAt(r.x[k], r.z[k], FAR_DQ);
                NC[3 * q] = linC(dq.r);
                NC[3 * q + 1] = linC(dq.g);
                NC[3 * q + 2] = linC(dq.b);
                NE[4 * q] = k * r.ds;
                NE[4 * q + 1] = side * hw;
                NE[4 * q + 2] = 0;
                NE[4 * q + 3] = nCode;
              }
              gbN.quadX(NP, NC, NE);
            }
          }
          for (let q = 0; q < nStrips; q++) {
            const l0 = SL0[q], l1 = SL1[q], h = SH[q];
            pt(i, l0, h, 0);
            pt(i, l1, h, 3);
            pt(j, l1, h, 6);
            pt(j, l0, h, 9);
            gb.quad(P, SC[q]);
          }
          if (r.kind[i] === 1 && r.kind[j] === 1) {
            // bridge deck sides so viaducts read from the air
            for (let side = -1; side <= 1; side += 2) {
              const l = side * (hw + 0.5);
              if (side > 0) {
                pt(i, l, -2.2, 0);
                pt(j, l, -2.2, 3);
                pt(j, l, 1, 6);
                pt(i, l, 1, 9);
              } else {
                pt(j, l, -2.2, 0);
                pt(i, l, -2.2, 3);
                pt(i, l, 1, 6);
                pt(j, l, 1, 9);
              }
              gb.quad(P, cB);
            }
          }
          if (++count % 400 === 0) yield;
        }
      }
    }
    yield;
    const geo = gb.toGeometry();
    if (this.farMesh) {
      this.farMesh.geometry.dispose();
      this.farMesh.removeFromParent();
      this.farMesh = null;
    }
    if (this.farNeon) {
      this.farNeon.geometry.dispose();
      this.farNeon.removeFromParent();
      this.farNeon = null;
    }
    const geoN = gbN.toGeometry();
    if (geoN) {
      const o = this.ctx.origin.offset;
      const m = new THREE.Mesh(geoN, this.mats.neon);
      m.position.set(ax - o.x, 0, az - o.z);
      m.receiveShadow = false;
      m.castShadow = false;
      m.name = 'hw:farNeon';
      this.ctx.engine.scene.add(m);
      this.farNeon = m;
    }
    if (geo) {
      const o = this.ctx.origin.offset;
      const m = new THREE.Mesh(geo, this.mats.far);
      m.position.set(ax - o.x, 0, az - o.z);
      m.receiveShadow = false;
      m.castShadow = false;
      m.name = 'hw:far';
      this.ctx.engine.scene.add(m);
      this.farMesh = m;
    }
    void o0;
    this.farJob = null;
  }

  // ───────────────────────────── queries ─────────────────────────────
  /** Nearest route samples around absolute (ax, az): returns hits sorted by |l|. */
  private hitsAt(ax: number, az: number, out: Hit[]): Hit[] {
    out.length = 0;
    const arr = this.grid.get(cellKey(Math.floor(ax / CELL), Math.floor(az / CELL)));
    if (!arr) return out;
    for (const g of arr) {
      const r = g.rec.r;
      let best = Infinity, bi = -1, bu = 0;
      for (let i = g.i0; i < g.i1; i++) {
        const x0 = r.x[i], z0 = r.z[i], dx = r.x[i + 1] - x0, dz = r.z[i + 1] - z0;
        const l2 = dx * dx + dz * dz || 1;
        const u = Math.max(0, Math.min(1, ((ax - x0) * dx + (az - z0) * dz) / l2));
        const ex = x0 + dx * u - ax, ez = z0 + dz * u - az;
        const d2 = ex * ex + ez * ez;
        if (d2 < best) {
          best = d2;
          bi = i;
          bu = u;
        }
      }
      if (bi < 0) continue;
      const tx = r.tx[bi] + (r.tx[bi + 1] - r.tx[bi]) * bu, tz = r.tz[bi] + (r.tz[bi + 1] - r.tz[bi]) * bu;
      const px = r.x[bi] + (r.x[bi + 1] - r.x[bi]) * bu, pz = r.z[bi] + (r.z[bi + 1] - r.z[bi]) * bu;
      const tl = len2(tx, tz) || 1;
      const l = ((ax - px) * -tz + (az - pz) * tx) / tl;
      out.push({ rec: g.rec, s: (bi + bu) * r.ds, l, d: Math.sqrt(best), i: bi });
    }
    return out;
  }

  private surfaceY(r: EdgeRoute, s: number, l: number): number {
    const f = Math.max(0, Math.min(r.n, s / r.ds));
    const i = Math.min(r.n - 1, Math.floor(f));
    const u = f - i;
    return r.y[i] + (r.y[i + 1] - r.y[i]) * u - (r.bank[i] + (r.bank[i + 1] - r.bank[i]) * u) * l;
  }

  private halfAt(r: EdgeRoute, s: number): number {
    return halfPavedAt(r, s);
  }

  private hitBuf: Hit[] = [];

  roadHeightAt(x: number, z: number, nearY?: number): number | null {
    const o = this.ctx.origin.offset;
    const ax = x + o.x, az = z + o.z;
    let best: number | null = null;
    let bestD = Infinity;
    const consider = (y: number) => {
      const d = nearY === undefined ? -y : Math.abs(y - nearY);
      if (d < bestD) {
        bestD = d;
        best = y;
      }
    };
    for (const h of this.hitsAt(ax, az, this.hitBuf)) {
      const r = h.rec.r;
      // S08: a fallen bridge piece is no road any more (the ground below is)
      const dn = r.down;
      if (dn && dn[Math.max(0, Math.min(r.n - 1, Math.floor(h.s / r.ds)))]) continue;
      const hw = this.halfAt(r, h.s);
      if (Math.abs(h.l) <= hw + 0.45) {
        consider(this.surfaceY(r, h.s, h.l));
        continue;
      }
      const side = h.l > 0 ? 1 : -1;
      const al = Math.abs(h.l);
      for (const rs of r.features.rest) {
        if (rs.side === side && h.s >= rs.s0 && h.s <= rs.s1 && al <= rs.lOff + rs.w) consider(this.surfaceY(r, h.s, side * hw));
      }
      for (const lb of r.features.laybys) {
        if (lb.side === side && h.s >= lb.s0 && h.s <= lb.s1 && al <= hw + lb.w + 0.3) consider(this.surfaceY(r, h.s, side * hw));
      }
      for (const m of r.features.megas) {
        if (m.side !== side) continue;
        const lo = Math.min(m.sA, m.sEnd), hi = Math.max(m.sA, m.sEnd);
        const gLo = Math.min(m.sLip, m.sLand0), gHi = Math.max(m.sLip, m.sLand0);
        if (h.s >= lo && h.s <= hi && !(h.s > gLo && h.s < gHi) && al <= Math.abs(m.laneL) + m.laneW / 2) consider(this.surfaceY(r, h.s, h.l));
      }
    }
    return best;
  }

  /** R02: the tyre surface of the styled road under LOCAL (x, z) (ice → snow, crystal → glass, planks → wood), null
   * off-road / plain asphalt. World.surfaceAt asks it before answering 'asphalt' on a road. */
  roadSurfaceAt(x: number, z: number): SurfaceMaterial | null {
    const o = this.ctx.origin.offset;
    for (const h of this.hitsAt(x + o.x, z + o.z, this.hitBuf)) {
      const r = h.rec.r;
      if (!r.style) continue;
      const dn = r.down;
      if (dn && dn[Math.max(0, Math.min(r.n - 1, Math.floor(h.s / r.ds)))]) continue;
      if (Math.abs(h.l) <= this.halfAt(r, h.s) + 0.3) {
        const sf = roadStyle(r.style).surface;
        return sf === 'asphalt' ? null : sf;
      }
    }
    return null;
  }

  /** R02: far-ribbon colours of a style (linear rgb: pavement average, median), memoized. */
  private farStyleCols(id: string): [number, number, number][] | null {
    if (!id) return null;
    let c = this.farCols.get(id);
    if (c !== undefined) return c;
    const st = roadStyle(id);
    c = st.id === 'asphalt' && st.pavement[0] === 0x4a4d57 ? null : [rgb(mixHex(st.pavement[0], st.pavement[1], 0.5)), rgb(st.structure)];
    this.farCols.set(id, c);
    return c;
  }
  private farCols = new Map<string, [number, number, number][] | null>();

  isOnHighway(x: number, z: number): boolean {
    const o = this.ctx.origin.offset;
    for (const h of this.hitsAt(x + o.x, z + o.z, this.hitBuf)) {
      const dn = h.rec.r.down; // S08: fallen bridge pieces
      if (dn && dn[Math.max(0, Math.min(h.rec.r.n - 1, Math.floor(h.s / h.rec.r.ds)))]) continue;
      if (Math.abs(h.l) <= this.halfAt(h.rec.r, h.s) + 0.3) return true;
    }
    return false;
  }

  inTunnel(pos: THREE.Vector3): boolean {
    const o = this.ctx.origin.offset;
    for (const h of this.hitsAt(pos.x + o.x, pos.z + o.z, this.hitBuf)) {
      const r = h.rec.r;
      const i = Math.min(r.n, Math.round(h.s / r.ds));
      if (r.kind[i] !== K_TUNNEL && r.kind[i] !== K_GALLERY) continue;
      if (Math.abs(h.l) > this.halfAt(r, h.s) + 1) continue;
      const y = this.surfaceY(r, h.s, h.l);
      if (pos.y > y - 3 && pos.y < y + 9) return true;
    }
    return false;
  }

  /** R05: extra turbo-refill zones (ABSOLUTE x/z), e.g. the run-up of an aimed launch ramp (src/features/stunts). */
  refillAt: ((ax: number, az: number) => boolean) | null = null;

  restStopAt(x: number, z: number): boolean {
    const o = this.ctx.origin.offset;
    if (this.refillAt?.(x + o.x, z + o.z)) return true;
    for (const h of this.hitsAt(x + o.x, z + o.z, this.hitBuf)) {
      const side = h.l > 0 ? 1 : -1;
      for (const rs of h.rec.r.features.rest) if (rs.side === side && h.s >= rs.s0 - 10 && h.s <= rs.s1 + 10 && Math.abs(h.l) <= rs.lOff + rs.w + 1) return true;
    }
    return false;
  }

  findRespawn(pos: THREE.Vector3, yaw: number, maxDist: number): Pose | null {
    const o = this.ctx.origin.offset;
    const ax = pos.x + o.x, az = pos.z + o.z;
    const R = Math.min(maxDist, 700);
    const c0x = Math.floor((ax - R) / CELL), c1x = Math.floor((ax + R) / CELL);
    const c0z = Math.floor((az - R) / CELL), c1z = Math.floor((az + R) / CELL);
    let best: { r: EdgeRoute; i: number; d: number } | null = null;
    const seen = new Set<GridItem>();
    for (let cx = c0x; cx <= c1x; cx++)
      for (let cz = c0z; cz <= c1z; cz++) {
        const arr = this.grid.get(cellKey(cx, cz));
        if (!arr) continue;
        for (const g of arr) {
          if (seen.has(g)) continue;
          seen.add(g);
          const r = g.rec.r;
          const dn = r.down; // S08: never respawn on a fallen bridge piece
          for (let i = g.i0; i <= g.i1; i++) {
            if (dn && (dn[Math.min(r.n - 1, i)] || (i > 0 && dn[i - 1]))) continue;
            const d = len2(r.x[i] - ax, r.z[i] - az);
            if (d < R && (!best || d < best.d)) best = { r, i, d };
          }
        }
      }
    if (!best) return null;
    const r = best.r;
    let s = best.i * r.ds;
    const lo = Math.min(r.L / 2, r.forkA + 40), hi = Math.max(r.L / 2, r.L - r.forkB - 40);
    s = Math.max(lo, Math.min(hi, s));
    const i = Math.max(0, Math.min(r.n, Math.round(s / r.ds)));
    const fYaw = Math.atan2(r.tx[i], r.tz[i]);
    const dA = Math.abs(Math.atan2(Math.sin(yaw - fYaw), Math.cos(yaw - fYaw)));
    const side = dA <= Math.PI / 2 ? 1 : -1;
    const lanes = lanesAt(r, s);
    let laneIdx = lanes - 0.5; // right (outer) lane
    for (const k of r.features.kickers) if (k.side === side && Math.abs(k.s - s) < 320) laneIdx = Math.max(0.5, lanes - 1.5);
    const l = side * (laneStart(r.cls) + laneIdx * laneWOf(r.cls));
    const px = r.x[i] - r.tz[i] * l, pz = r.z[i] + r.tx[i] * l;
    const y = this.surfaceY(r, s, l);
    return { position: { x: px - o.x, y: y + 0.05, z: pz - o.z }, yaw: side > 0 ? fYaw : fYaw + Math.PI };
  }

  // ───────────────────────────── graph (LOCAL) ─────────────────────────────
  private cityExit(tag: string): Vec3 | null {
    const data = this.ctx.world?.data;
    const ex = data?.exits?.find((e) => e.tag === tag);
    if (!data || !ex) return null;
    const n = data.roads.nodes[ex.node];
    return n ? n.p : null;
  }

  private graphNode(n: MNode): RoadNode {
    let node = this.graphNodeByKey.get(n.key);
    if (node) return node;
    const o = this.ctx.origin.offset;
    const y = n.fixedY ?? 0;
    let p: Vec3 = { x: n.x - o.x, y: y, z: n.z - o.z };
    if (n.kind === 'exit' && n.exitTag) {
      const cp = this.cityExit(n.exitTag);
      if (cp) {
        const d = len2(cp.x - p.x, cp.z - p.z);
        if (d < 8) p = { x: cp.x, y: cp.y, z: cp.z };
        else if (!this.exitWarned && this.ctx.debug) {
          this.exitWarned = true;
          console.warn(`[highways] city exit '${n.exitTag}' is ${d.toFixed(1)} m from the highway attach point`);
        }
      }
    }
    node = { id: this.graph.nodes.length, p, kind: 'end', trafficLight: false, edges: [] };
    this.graph.nodes.push(node);
    this.graphNodeByKey.set(n.key, node);
    return node;
  }

  private addToGraph(r: EdgeRoute): void {
    if (this.graphEdgeKeys.has(r.key)) return;
    this.graphEdgeKeys.add(r.key);
    const A = this.graphNode(r.desc.a), B = this.graphNode(r.desc.b);
    // S05-b: a town's cross streets split its country road at their junctions (nav joins them by construction)
    if (r.cls === 'country') {
      let streets: TownStreet[] | null = null;
      try {
        streets = townStreetsForRoute(r);
      } catch {
        streets = null;
      }
      if (streets && streets.length) {
        try {
          this.addTownGraph(r, A, B, streets);
          return;
        } catch (err) {
          reportError('[highways] town streets graph failed', err); // falls back to the plain edge
        }
      }
    }
    // T5-N01: a knot arm is split at its ramp cuts (the knot ramps join the graph there)
    if (!isMinor(r.cls)) {
      let cuts: KnotCut[] = [];
      try {
        cuts = knotCutsOf(r);
      } catch {
        cuts = [];
      }
      if (cuts.length) {
        try {
          this.addCutGraph(r, A, B, cuts);
          return;
        } catch (err) {
          reportError('[highways] knot cuts graph failed', err);
        }
      }
    }
    const o = this.ctx.origin.offset;
    const pts: Vec3[] = [{ x: A.p.x, y: A.p.y, z: A.p.z }];
    for (let i = 5; i < r.n - 2; i += 5) pts.push({ x: r.x[i] - o.x, y: r.y[i], z: r.z[i] - o.z });
    pts.push({ x: B.p.x, y: B.p.y, z: B.p.z });
    if (r.desc.a.kind !== 'exit') A.p.y = r.y[0];
    if (r.desc.b.kind !== 'exit') B.p.y = r.y[r.n];
    const link = r.desc.ref.cls === 'link';
    const minor = isMinor(r.cls);
    // R01: country roads / spurs are two-lane roads for the map and nav (kind street2, 90 km/h), tagged `net`
    const e: RoadEdge = {
      id: this.graph.edges.length, a: A.id, b: B.id, kind: minor ? 'street2' : link ? 'ramp' : 'highway', lanes: r.lanes * 2,
      width: 2 * this.halfAt(r, r.L / 2), sidewalk: 0, points: pts, oneWay: false, speedLimitKmh: minor ? 90 : link ? 80 : 130,
      laneOffset: laneStart(r.cls) + laneWOf(r.cls) / 2, laneW: laneWOf(r.cls), net: r.net, style: r.style || undefined,
    };
    this.graph.edges.push(e);
    this.edgeRoute[e.id] = r.key;
    this.edgeOfRoute.set(r.key, e.id);
    A.edges.push(e.id);
    B.edges.push(e.id);
    for (const n of [A, B]) n.kind = n.edges.length >= 3 ? 'intersection' : n.edges.length === 2 ? 'junction' : 'end';
    this.graphVersion++;
  }

  /**
   * S05-b: the country road through a town: pieces between its cross-street junctions (the inner ones at town speed)
   * + one two-lane town street per cross street out to its cul-de-sac. Streets closer than 14 m share a junction.
   * Every point / node is its own object (onOriginShift moves them in plain loops).
   */
  private addTownGraph(r: EdgeRoute, A: RoadNode, B: RoadNode, streets: TownStreet[]): void {
    const o = this.ctx.origin.offset;
    if (r.desc.a.kind !== 'exit') A.p.y = r.y[0];
    if (r.desc.b.kind !== 'exit') B.p.y = r.y[r.n];
    const cutIdx: number[] = [];
    const cutOf: number[] = [];
    for (const st of streets) {
      const i = Math.max(4, Math.min(r.n - 4, Math.round(st.s / r.ds)));
      const last = cutIdx.length - 1;
      if (last >= 0 && (i - cutIdx[last]) * r.ds < 14) cutOf.push(last);
      else {
        cutIdx.push(i);
        cutOf.push(cutIdx.length - 1);
      }
    }
    const nodes = this.graph.nodes, edges = this.graph.edges;
    const newNode = (x: number, y: number, z: number, kind: RoadNode['kind']): RoadNode => {
      const n: RoadNode = { id: nodes.length, p: { x, y, z }, kind, trafficLight: false, edges: [] };
      nodes.push(n);
      return n;
    };
    const J = cutIdx.map((i) => newNode(r.x[i] - o.x, r.y[i], r.z[i] - o.z, 'intersection'));
    const chain = [A, ...J, B];
    const idx = [0, ...cutIdx, r.n];
    const width = 2 * this.halfAt(r, r.L / 2);
    const ids: number[] = [];
    for (let k = 0; k < chain.length - 1; k++) {
      const na = chain[k], nb = chain[k + 1];
      const pts: Vec3[] = [{ x: na.p.x, y: na.p.y, z: na.p.z }];
      for (let i = idx[k] + 5; i < idx[k + 1] - 2; i += 5) pts.push({ x: r.x[i] - o.x, y: r.y[i], z: r.z[i] - o.z });
      pts.push({ x: nb.p.x, y: nb.p.y, z: nb.p.z });
      const inner = k > 0 && k < chain.length - 2;
      const e: RoadEdge = {
        id: edges.length, a: na.id, b: nb.id, kind: 'street2', lanes: r.lanes * 2, width, sidewalk: inner ? 3 : 0, points: pts, oneWay: false,
        speedLimitKmh: inner ? 50 : 90, laneOffset: laneStart(r.cls) + laneWOf(r.cls) / 2, laneW: laneWOf(r.cls), net: r.net, style: r.style || undefined,
      };
      edges.push(e);
      this.edgeRoute[e.id] = r.key;
      na.edges.push(e.id);
      nb.edges.push(e.id);
      ids.push(e.id);
    }
    this.edgeOfRoute.set(r.key, ids[0]);
    if (ids.length > 1) this.routePieces.set(r.key, ids.slice(1));
    for (let q = 0; q < streets.length; q++) {
      const st = streets[q];
      const j = J[cutOf[q]];
      const E = newNode(st.x - o.x, st.y, st.z - o.z, 'end');
      const e: RoadEdge = {
        id: edges.length, a: j.id, b: E.id, kind: 'street2', lanes: 2, width: 7, sidewalk: 2,
        points: [{ x: j.p.x, y: j.p.y, z: j.p.z }, { x: (j.p.x + E.p.x) / 2, y: st.y, z: (j.p.z + E.p.z) / 2 }, { x: E.p.x, y: E.p.y, z: E.p.z }],
        oneWay: false, speedLimitKmh: 30, laneOffset: 1.5, laneW: 3, net: r.net, style: r.style || undefined,
      };
      edges.push(e);
      this.edgeRoute[e.id] = r.key;
      j.edges.push(e.id);
      E.edges.push(e.id);
    }
    for (const n of [A, B, ...J]) n.kind = n.edges.length >= 3 ? 'intersection' : n.edges.length === 2 ? 'junction' : 'end';
    this.graphVersion++;
  }

  /** T5-N01: a knot arm: pieces between its cut nodes (`cut:<cut key>` in graphNodeByKey, where the ramps join). */
  private addCutGraph(r: EdgeRoute, A: RoadNode, B: RoadNode, cuts: KnotCut[]): void {
    const o = this.ctx.origin.offset;
    if (r.desc.a.kind !== 'exit') A.p.y = r.y[0];
    if (r.desc.b.kind !== 'exit') B.p.y = r.y[r.n];
    const idx = [0];
    const J: RoadNode[] = [];
    const nodes = this.graph.nodes, edges = this.graph.edges;
    for (const c of cuts) {
      const i = Math.max(2, Math.min(r.n - 2, Math.round(c.s / r.ds)));
      if (i <= idx[idx.length - 1] + 1) continue;
      idx.push(i);
      const n: RoadNode = { id: nodes.length, p: { x: r.x[i] - o.x, y: r.y[i], z: r.z[i] - o.z }, kind: 'junction', trafficLight: false, edges: [] };
      nodes.push(n);
      this.graphNodeByKey.set('cut:' + c.key, n);
      J.push(n);
    }
    idx.push(r.n);
    const chain = [A, ...J, B];
    const width = 2 * this.halfAt(r, r.L / 2);
    const link = r.desc.ref.cls === 'link';
    const ids: number[] = [];
    for (let k = 0; k < chain.length - 1; k++) {
      const na = chain[k], nb = chain[k + 1];
      const pts: Vec3[] = [{ x: na.p.x, y: na.p.y, z: na.p.z }];
      for (let i = idx[k] + 5; i < idx[k + 1] - 2; i += 5) pts.push({ x: r.x[i] - o.x, y: r.y[i], z: r.z[i] - o.z });
      pts.push({ x: nb.p.x, y: nb.p.y, z: nb.p.z });
      const e: RoadEdge = {
        id: edges.length, a: na.id, b: nb.id, kind: link ? 'ramp' : 'highway', lanes: r.lanes * 2, width, sidewalk: 0, points: pts, oneWay: false,
        speedLimitKmh: link ? 80 : 130, laneOffset: laneStart(r.cls) + laneWOf(r.cls) / 2, laneW: laneWOf(r.cls), net: r.net, style: r.style || undefined,
      };
      edges.push(e);
      this.edgeRoute[e.id] = r.key;
      na.edges.push(e.id);
      nb.edges.push(e.id);
      ids.push(e.id);
    }
    this.edgeOfRoute.set(r.key, ids[0]);
    if (ids.length > 1) this.routePieces.set(r.key, ids.slice(1));
    for (const n of chain) n.kind = n.edges.length >= 3 ? 'intersection' : n.edges.length === 2 ? 'junction' : 'end';
    this.graphVersion++;
  }

  /** T5-N01: knot ramp edges in the graph (by ramp key), rescanned when the graph object / version changes. */
  private knotEdgeSeen = new Map<string, RoadEdge>();
  private knotEdgeVer = -1;
  private knotEdgeGraph: RoadGraph | null = null;

  /**
   * T5-N01: make sure every given knot ramp is a one-way graph edge between its two cut nodes (LOCAL points; nav and
   * the GPS ribbon run over it). Idempotent, cheap when nothing changed; a ramp whose cut nodes are not in the graph
   * yet (its arm not routed) waits for the next call. Edges belong to the ramp's start route (compaction drops them
   * with it; the next call re-adds them).
   */
  syncKnotEdges(ramps: readonly { key: string; route: string; cutA: string; cutB: string; pts: Vec3[]; kmh: number; lanes: number; width: number; closed: boolean }[]): void {
    if (this.knotEdgeGraph !== this.graph || this.knotEdgeVer !== this.graphVersion) {
      this.knotEdgeSeen.clear();
      for (const e of this.graph.edges) if (e.knot) this.knotEdgeSeen.set(e.knot, e);
      this.knotEdgeGraph = this.graph;
    }
    let added = false;
    for (const rp of ramps) {
      const have = this.knotEdgeSeen.get(rp.key);
      if (have) {
        const kmh = rp.closed ? 1 : rp.kmh;
        if (have.speedLimitKmh !== kmh) {
          have.speedLimitKmh = kmh;
          added = true;
        }
        continue;
      }
      if (!this.routes.has(rp.route)) continue;
      const A = this.graphNodeByKey.get('cut:' + rp.cutA), B = this.graphNodeByKey.get('cut:' + rp.cutB);
      if (!A || !B) continue;
      const pts: Vec3[] = rp.pts.map((p) => ({ x: p.x, y: p.y, z: p.z }));
      pts[0] = { x: A.p.x, y: A.p.y, z: A.p.z };
      pts[pts.length - 1] = { x: B.p.x, y: B.p.y, z: B.p.z };
      const e: RoadEdge = {
        id: this.graph.edges.length, a: A.id, b: B.id, kind: 'ramp', lanes: rp.lanes, width: rp.width, sidewalk: 0, points: pts, oneWay: true,
        speedLimitKmh: rp.closed ? 1 : rp.kmh, laneOffset: 0, laneW: laneWOf('trunk'), net: 'highway', knot: rp.key,
      };
      this.graph.edges.push(e);
      this.edgeRoute[e.id] = rp.route;
      A.edges.push(e.id);
      B.edges.push(e.id);
      for (const n of [A, B]) n.kind = n.edges.length >= 3 ? 'intersection' : n.edges.length === 2 ? 'junction' : 'end';
      this.knotEdgeSeen.set(rp.key, e);
      added = true;
    }
    if (added) this.graphVersion++;
    this.knotEdgeVer = this.graphVersion;
  }

  /** S08: graph edge per route key, open speed of the closed ones. S05-b: + the other pieces of a split road. */
  private edgeOfRoute = new Map<string, number>();
  private routePieces = new Map<string, number[]>();
  private openKmh = new Map<number, number>();

  /** S08: a fallen bridge closes its road for nav (A* sees a crawl: it goes round), rebuilt = open again. */
  setRouteClosed(key: string, closed: boolean): void {
    this.farSig = -1; // FR-0006: (the bridge's gap opened / closed: the far ribbon follows)
    const id = this.edgeOfRoute.get(key);
    if (id === undefined) return;
    let changed = false;
    const more = this.routePieces.get(key);
    for (let k = -1; k < (more ? more.length : 0); k++) {
      const e = this.graph.edges[k < 0 ? id : more![k]];
      if (!e) continue;
      const was = this.openKmh.get(e.id);
      if (closed && was === undefined) {
        this.openKmh.set(e.id, e.speedLimitKmh);
        e.speedLimitKmh = 1;
        changed = true;
      } else if (!closed && was !== undefined) {
        e.speedLimitKmh = was;
        this.openKmh.delete(e.id);
        changed = true;
      }
    }
    if (changed) this.graphVersion++;
  }

  // ───────────────────────────── POIs ─────────────────────────────
  private addPoi(id: string, name: string, icon: string, r: EdgeRoute, s: number, l: number, travel: number): void {
    if (this.poiIds.has(id)) return;
    this.poiIds.add(id);
    const o = this.ctx.origin.offset;
    const i = Math.max(0, Math.min(r.n, Math.round(s / r.ds)));
    const x = r.x[i] - r.tz[i] * l, z = r.z[i] + r.tx[i] * l;
    const yaw = Math.atan2(r.tx[i], r.tz[i]) + (travel > 0 ? 0 : Math.PI);
    this.pois.push({ id, name, icon, pose: { position: { x: x - o.x, y: this.surfaceY(r, s, l) + 0.05, z: z - o.z }, yaw } });
  }

  private addPois(r: EdgeRoute): void {
    const lane = (side: number) => side * (laneStart() + 1.5 * CONFIG.highway.laneW);
    if (r.desc.b.key === 'bCB') this.addPoi('hw-coastal-bridge', 'Coastal Bridge', '🌉', r, r.L - 30, lane(1), 1);
    // R01-b: the Halcyon mega-bridge (midpoint, 55 m over the sea) and every Narrows crossing (between its pylons)
    if (r.desc.ref.mega) this.addPoi(`hw-mega-${r.desc.ref.mega}`, 'Halcyon Bridge', '🌉', r, r.L / 2, lane(1), 1);
    const sky = r.desc.ref.sky;
    if (sky) {
      const sMid = r.pylons.length === 2 ? (r.pylons[0] + r.pylons[1]) / 2 : r.L / 2;
      this.addPoi(`hw-narrows-${sky.id}`, `${sky.name} Bridge`, '🌉', r, sMid, laneStart(r.cls) + 0.5 * laneWOf(r.cls), 1);
    }
    // T5-N09: a Switchback Pass's col (name + altitude)
    const pz = r.desc.ref.pass;
    if (pz) {
      const pp = passOfRoute(r);
      if (pp) this.addPoi(`hw-pass-${pz.id}`, `${pz.name} · ${Math.round(pz.alt)} m`, '⛰️', r, pp.summitS, 1.7, 1);
    }
    // T5-N07: a Sea Tube (the portal on the a side, name + length)
    const tb = r.desc.ref.tube ? tubeOf(r) : null;
    if (tb) this.addPoi(`hw-tube-${tb.id}`, `${tb.name} · ${((tb.c1 - tb.c0) / 1000).toFixed(1)} km`, '🌊', r, Math.max(0, tb.c0 - 60), lane(1), 1);
    // T5-N08: a Gridlock Gate toll plaza (the outbound approach, 220 m before the booths)
    if (!isMinor(r.cls)) {
      const tg = tollOf(r);
      if (tg) this.addPoi(`hw-toll-${tg.id}`, tg.name, '🚧', r, tg.bc - tg.out * 220, tg.out * (laneStart(r.cls) + 1.5 * laneWOf(r.cls)), tg.out);
    }
    for (const m of r.features.megas) this.addPoi(`hw-jump-${r.key}`, 'Mega Jump', '🚀', r, m.sA + m.side * 10, m.laneL, m.side);
    for (const rs of r.features.rest) {
      this.addPoi(`hw-rest-${r.key}`, `Rest Stop ${rs.name}`, '⛽', r, (rs.s0 + rs.s1) / 2, rs.side * (rs.lOff + 7), rs.side);
    }
    // Mountain Pass: highest point of the mountain highway's first two edges (deterministic once both exist)
    const a = this.routes.get('0,1>0,2')?.r, b = this.routes.get('0,2>0,3')?.r;
    if (a && b && !this.poiIds.has('hw-mountain-pass')) {
      let best = { r: a, i: 0, y: -Infinity };
      for (const rr of [a, b]) for (let i = 0; i <= rr.n; i++) if (rr.y[i] > best.y && rr.kind[i] !== K_TUNNEL) best = { r: rr, i, y: rr.y[i] };
      this.addPoi('hw-mountain-pass', 'Mountain Pass', '⛰️', best.r, best.i * best.r.ds, lane(1), 1);
    }
  }

  /** The mega jump nearest the city (among the fixed init set) becomes the 'Big Jump' POI (deterministic). */
  private pickBigJump(): void {
    let best: { id: string; d: number } | null = null;
    for (const rec of this.routes.values()) {
      const r = rec.r;
      for (const m of r.features.megas) {
        const i = Math.max(0, Math.min(r.n, Math.round(m.sA / r.ds)));
        const d = len2(r.x[i], r.z[i]);
        if (!best || d < best.d) best = { id: `hw-jump-${r.key}`, d };
      }
    }
    const id = best?.id;
    const p = id ? this.pois.find((q) => q.id === id) : undefined;
    if (p) {
      this.poiIds.delete(p.id);
      p.id = 'hw-big-jump';
      p.name = 'Big Jump';
      this.poiIds.add(p.id);
    }
  }

  // ───────────────────────────── floating origin ─────────────────────────────
  private onOriginShift(dx: number, dz: number): void {
    // Z02 (ASK from T1: the Set<Vec3> dedupe cost 4.8 ms of the 8 ms shift budget): every point below is its own
    // object by construction (graphNode / addToGraph / addPoi copy coordinates, exit nodes copy the city node's
    // values), so plain loops shift each exactly once
    const nodes = this.graph.nodes;
    for (let k = 0; k < nodes.length; k++) {
      const p = nodes[k].p;
      p.x -= dx;
      p.z -= dz;
    }
    const edges = this.graph.edges;
    for (let k = 0; k < edges.length; k++) {
      const pts = edges[k].points;
      for (let q = 0; q < pts.length; q++) {
        const p = pts[q];
        p.x -= dx;
        p.z -= dz;
      }
    }
    const pois = this.pois;
    for (let k = 0; k < pois.length; k++) {
      const p = pois[k].pose.position;
      p.x -= dx;
      p.z -= dz;
    }
    void EXITS;
    // meshes (top-level) and bodies are shifted by core; absolute caches need nothing
  }

  // ───────────────────────────── R01 queries (roads / drive road / route) ─────────────────────────────
  /** Nearest point of a routed road (optionally one family) to an ABSOLUTE position within maxD, else null. */
  nearestRoad(ax: number, az: number, maxD: number, net?: 'highway' | 'country' | 'spur'): { r: EdgeRoute; s: number; l: number; d: number } | null {
    let best: EdgeRoute | null = null, bi = -1, bd = maxD * maxD;
    for (const rec of this.routes.values()) {
      const r = rec.r;
      if (net && r.net !== net) continue;
      const dx = Math.max(r.minX - ax, 0, ax - r.maxX), dz = Math.max(r.minZ - az, 0, az - r.maxZ);
      if (dx * dx + dz * dz > bd) continue;
      for (let i = 0; i <= r.n; i += 2) {
        const ex = r.x[i] - ax, ez = r.z[i] - az, d2 = ex * ex + ez * ez;
        if (d2 < bd) {
          bd = d2;
          best = r;
          bi = i;
        }
      }
    }
    if (!best) return null;
    const r = best;
    let bs = bi * r.ds, bdd = Infinity, bl = 0;
    for (let i = Math.max(0, bi - 3); i < Math.min(r.n, bi + 3); i++) {
      const x0 = r.x[i], z0 = r.z[i], dx = r.x[i + 1] - x0, dz = r.z[i + 1] - z0, l2 = dx * dx + dz * dz || 1;
      const u = Math.max(0, Math.min(1, ((ax - x0) * dx + (az - z0) * dz) / l2));
      const px = x0 + dx * u, pz = z0 + dz * u, d = len2(px - ax, pz - az);
      if (d < bdd) {
        bdd = d;
        bs = (i + u) * r.ds;
        const tl = len2(dx, dz) || 1;
        bl = ((ax - px) * -dz + (az - pz) * dx) / tl;
      }
    }
    return { r, s: bs, l: bl, d: bdd };
  }

  /** Road surface height of route r at station s, lateral l (ABSOLUTE y). */
  roadY(r: EdgeRoute, s: number, l: number): number {
    return this.surfaceY(r, s, l);
  }

  /** Routed edges per family + total length (km). */
  routeCounts(): { highway: number; country: number; spur: number; km: number } {
    const c = { highway: 0, country: 0, spur: 0, km: 0 };
    for (const rec of this.routes.values()) {
      c[rec.r.net]++;
      c.km += rec.r.L / 1000;
    }
    c.km = Math.round(c.km);
    return c;
  }

  /** Debug stats (also used by smoke scripts). */
  debugStats(): Record<string, number> {
    let tris = 0;
    let meshes = 0;
    for (const g of this.groups.values())
      if (g.mesh) {
        meshes++;
        tris += (g.mesh.geometry.getAttribute('position')?.count ?? 0) / 3;
      }
    for (const rec of this.routes.values())
      for (const c of rec.chunks)
        for (const m of c.meshes) {
          meshes++;
          tris += (m.geometry.getAttribute('position')?.count ?? 0) / 3;
        }
    if (this.farMesh) tris += (this.farMesh.geometry.getAttribute('position')?.count ?? 0) / 3;
    for (const [k, v] of Object.entries(this.jobMax)) (this.stats as Record<string, number>)['max_' + k] = Math.round(v * 10) / 10;
    const ns = this.netClient.stats;
    return {
      ...this.stats, meshes, tris: Math.round(tris), jobs: this.jobs.length, gridCells: this.grid.size, graphNodes: this.graph.nodes.length, graphEdges: this.graph.edges.length, pois: this.pois.length,
      rushLeft: Math.max(0, Math.round((this.rushUntil - this.time) * 10) / 10), pinR: this.pinR,
      netCells: ns.cells, netSites: ns.sites, netMaxMs: Math.round(ns.maxMs), netMain: ns.mainThread,
    };
  }

  /** Debug: route/sample info for smoke scripts (absolute coords). */
  debugRoute(key: string): { L: number; n: number; ds: number; x: number[]; y: number[]; z: number[]; tx: number[]; tz: number[]; spans: unknown; features: unknown } | null {
    const rec = this.routes.get(key);
    if (!rec) return null;
    const r = rec.r;
    return { L: r.L, n: r.n, ds: r.ds, x: Array.from(r.x), y: Array.from(r.y), z: Array.from(r.z), tx: Array.from(r.tx), tz: Array.from(r.tz), spans: r.spans, features: r.features };
  }

  /** Debug / test scripts: refresh around the current focus and run streaming jobs synchronously for up to ms. */
  debugFlush(ms = 2000, x?: number, z?: number): number {
    if (this.suspended) return this.jobs.length; // G07: no roads in a flat world (Earth-bound callers leave it first)
    const t0 = performance.now();
    if (x !== undefined && z !== undefined) this.setFocus(this.tmpV.set(x, this.focusAbs.y, z));
    this.flushing = true; // (nothing may wait on a worker inside this synchronous loop)
    try {
      this.refresh(true);
      let tr = performance.now();
      while (this.jobs.length && performance.now() - t0 < ms) {
        this.runJobs(40);
        // re-plan often: chunks built here need their collider jobs queued (refresh does that) before far routes
        if (this.jobs.length === 0 || performance.now() - tr > 100) {
          this.refresh(true);
          tr = performance.now();
        }
      }
    } finally {
      this.flushing = false;
    }
    return this.jobs.length;
  }

  debugRouteKeys(): string[] {
    return [...this.routes.keys()];
  }
}

