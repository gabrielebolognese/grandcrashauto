import * as THREE from 'three';
import { CONFIG } from '../config';
import type { GameContext } from '../game/contracts';
import type { BreakMode } from './biomes/types';
import { MODEL_COUNT, MODEL_KEYS, MODEL_RECIPES, ST, ST_COL, ST_COUNT, ST_IS_STRUCTURE, ST_MAT, type ScatterData } from './gen/scatterTypes';
import { buildRecipe } from './models/recipe';
import * as M from './scatterModels';
import { BEHAVIOUR, BIOME_MODELS, COMPANIONS, igniteSpeed, MODEL_RADIUS, MODEL_RULE, TOUCH_TYPES, type DebrisLook } from './scatterRules';
import { genKey, genOf, KEY_SCATTER, needsRegen, type WorkerPool } from './WorkerPool';
import { setUpdateRange } from '../core/nogc';
import { len2 } from '../core/math';

/**
 * Scatter renderer. Trees: 3 LODs (full ≤ lod0, low ≤ lod1, far impostors at half density with bigger instances) as
 * InstancedMeshes rebuilt per distance band; bushes / rocks / fences / turbine rotors as InstancedMeshes; houses,
 * barns, cabins, turbines, pylons, cables, palms, boulders and hay in ONE BatchedMesh (per-instance culling).
 * The legacy buckets are created at init (warm-up compiles all variants); instance buffers are preallocated and reused.
 *
 * W03 biome models (`${biomeKey}.${model}` types ≥ 16): buckets are built LAZILY from their recipes (models/recipe.ts)
 * the first time a chunk carries them or the prewarm sees their biome ahead (≤ 1 per frame), with one of the five
 * shared materials (foliage, solid, rock, glow, glass: never a per-biome material, never a runtime compile); 3-LOD
 * models get near / mid / far buckets, the rest one bucket within the rule's draw radius; buffers grow on demand.
 * `mat: 'solid'` models without LODs join the structures BatchedMesh. `breakAt` breaks anything in a circle by the
 * rule's BreakMode (topple, shatter, pop, squash, burn, melt); broken state persists until the world is restored.
 */

const CH = 128;
const ck = (cx: number, cz: number) => (cx + 32768) * 65536 + (cz + 32768);

interface SChunk {
  cx: number;
  cz: number;
  data: ScatterData | null;
  band: number; // 0 near, 1 mid, 2 far, 3 out of tree range
  dist: number;
  mask: number; // bucket membership bits
  structIds: number[] | null;
  /** W03-b: instance key (type · 65536 + index) of each structIds entry (breakable structures). */
  structKeys: number[] | null;
  /** W03-b: types with instances here that can break (pine / round excepted: blastLegacy owns them). */
  breakTypes: number[] | null;
  lastWanted: number;
  lastUsed: number;
  /** W03: biome model types (≥ ST_COUNT, non-structure) with instances here, and their membership codes. */
  models: number[] | null;
  mcode: Uint8Array | null;
  /** W03: generation version the data was built with (reality wave). */
  gen: number;
}

interface Bucket {
  mesh: THREE.InstancedMesh;
  cap: number;
  dirty: boolean;
  /** which chunks + instances belong: decided by `member(chunk)` */
  type: number;
  band: number; // tree band (0..2) or -1
  scale: number;
  density: number; // fraction of rank kept (× treeDensity for trees)
  lastBuilt: number;
}

/** W03 lazily built bucket of a biome model. */
interface MBucket {
  type: number;
  /** LOD band 0 near / 1 mid / 2 far (3-LOD models), −1 single bucket. */
  band: number;
  mesh: THREE.InstancedMesh;
  cap: number;
  maxCap: number;
  dirty: boolean;
  lastBuilt: number;
  tris: number;
  density: number;
}

// bucket bits: 0-2 pine bands, 3-5 round bands, 6 bush, 7 rock, 8 fence, 9 rotor
const BIT = (i: number) => 1 << i;

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _m3 = new THREE.Matrix4();
const _c = new THREE.Color();
const _qi = new THREE.Quaternion();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _n = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const TREE_H = [9, 7.5]; // pine, round: model height at scale 1

/** A tree knocked over by a plane (user request): falls about its base, then lies there. */
interface Fallen {
  type: 0 | 1; // 0 pine, 1 round
  x: number; // base, LOCAL coords
  y: number;
  z: number;
  basis: THREE.Matrix4; // yaw + scale of the standing tree (no translation)
  axis: THREE.Vector3; // horizontal axis it rotates about
  ang: number;
  vel: number;
  len: number;
  rest: boolean;
  /** instance tint: the standing tree's own (autumn…), darkened towards charcoal by blasts */
  r: number;
  g: number;
  b: number;
}

/** W03: a biome model toppling (like Fallen) or melting (sinking, glowing). */
interface Anim {
  mode: 0 | 1; // 0 topple, 1 melt
  x: number;
  y: number;
  z: number;
  basis: THREE.Matrix4;
  axis: THREE.Vector3;
  ang: number;
  vel: number;
  len: number;
  rest: boolean;
  t: number;
  r: number;
  g: number;
  b: number;
}

/** Charcoal tint (× the foliage vertex colours) of a tree felled at the heart of a blast / bolt. */
const CHAR_R = 0.13;
const CHAR_G = 0.115;
const CHAR_B = 0.1;
/** B14: the burnt tint per model type (`ModelRecipe.ash`, e.g. the violet forest's purple ash; default charcoal). */
const ASH = new Float32Array(MODEL_COUNT * 3);
for (let t = 0; t < MODEL_COUNT; t++) {
  const h = MODEL_RECIPES[t]?.ash;
  ASH[t * 3] = h === undefined ? CHAR_R : ((h >> 16) & 255) / 255;
  ASH[t * 3 + 1] = h === undefined ? CHAR_G : ((h >> 8) & 255) / 255;
  ASH[t * 3 + 2] = h === undefined ? CHAR_B : (h & 255) / 255;
}

/** Broken-state codes in the persistent map. */
const GONE = 0;
const SQUASHED = 1;
const BURNT = 2;

// ── W03 model tables (main thread; same files as the workers): scatterRules.ts (W03-b: legacy types too) ──
const breakOf = (t: number): BreakMode => BEHAVIOUR[t]?.breaks ?? 'none';
const heightOf = (t: number): number => BEHAVIOUR[t]?.height ?? 4;
/** Debris look of a broken model by its material. */
const lookOf = (t: number): DebrisLook => BEHAVIOUR[t]?.look ?? 'wood';
/** Instance key of (type, index) inside a chunk. */
const ik = (t: number, i: number) => t * 65536 + i;
/** B03: types whose instance colours go to the GPU negated (`ModelRecipe.leafTint`: leaves-only tints, foliage shader). */
const LEAF_TINT: readonly boolean[] = MODEL_RECIPES.map((r) => !!r?.leafTint && r.mat === 'foliage');
/** B03: biome trees (foliage models that topple): planes clip them by the same trunk / crown test as the legacy trees. */
const TREE_MODEL: readonly boolean[] = MODEL_KEYS.map((_, t) => t >= ST_COUNT && (MODEL_RECIPES[t]?.mat === 'foliage' || !!MODEL_RECIPES[t]?.tree) && BEHAVIOUR[t]?.breaks === 'topple');
/** Geometry of the legacy structures for their topple / melt pools (the BatchedMesh holds the drawn copies). */
const LEGACY_GEO: Partial<Record<number, () => THREE.BufferGeometry>> = {
  [ST.farmhouse]: M.farmhouseGeometry,
  [ST.barn]: M.barnGeometry,
  [ST.house]: M.houseGeometry,
  [ST.cabin]: M.cabinGeometry,
  [ST.turbine]: M.turbineGeometry,
  [ST.pylon]: M.pylonGeometry,
  [ST.palm]: M.palmGeometry,
  [ST.boulder]: () => M.rockGeometry(true),
  [ST.hay]: M.hayGeometry,
};

/**
 * B02 · an instance about to break, handed to a live module's interceptor (`terrain.scatterIntercept`): REUSED object,
 * copy what you keep. LOCAL coordinates. Return true to take it over: the instance vanishes (gone, persistent until a
 * world restore) with no default FX, and the module stages its own show (silo collapse, rolling hay bales).
 */
export interface ScatterBreak {
  type: number;
  /** Model key ('farmland.silo', 'hay'…). */
  key: string;
  /** Base point (LOCAL; a fence span's midpoint). */
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** Horizontal scale and the y scale of the instance. */
  scale: number;
  sy: number;
  /** Model height at scale 1 (m). */
  height: number;
  /** D01 damage kind ('explosion', 'impact', …) and energy (impact speed m/s, else the blast's). */
  kind: string;
  energy: number;
  /** Horizontal push direction (unit, or 0 when none). */
  pushX: number;
  pushZ: number;
  /** Distance from the blow and its reach (m). */
  d: number;
  R: number;
  /** Instance tint (× the model colours). */
  r: number;
  g: number;
  b: number;
}
export type ScatterInterceptor = (b: ScatterBreak) => boolean;

const _f = new THREE.Vector3();
const _w = new THREE.Vector3();
const _push = new THREE.Vector3();

/** W03-b · a bouncy thing wobbling after a hit (its matrix pulses in place, restored exactly at the end). */
interface Wobble {
  c: SChunk;
  data: ScatterData;
  t: number;
  i: number;
  age: number;
  dur: number;
  amp: number;
  base: Float32Array;
}

export class ScatterRenderer {
  readonly group = new THREE.Group();
  private chunks = new Map<number, SChunk>();
  private buckets: Bucket[] = [];
  private structures: THREE.BatchedMesh;
  private structGeom = new Map<number, number>();
  private frame = 0;
  private lastEvalX = 1e18;
  private lastEvalZ = 1e18;
  private lastEvalY = 1e18;
  private density = 1;
  private structQueue: SChunk[] = [];
  /** T5 hook (FR-0010): structures and plant models still to be built. */
  get buildsLeft(): number {
    return this.structQueue.length + this.buildQueue.length;
  }
  private fresh: SChunk[] = [];
  /** warm-up: no per-frame limits */
  unlimited = false;
  private shadows = true;
  stats = { chunks: 0, instances: 0, structures: 0, rebuilds: 0, tris: 0, models: 0, modelBuckets: 0, modelInstances: 0, broken: 0 };
  private triCounts: number[] = [];
  // trees broken by planes / blasts: persistent keys (re-applied when a chunk is regenerated) → state; fallen pools
  private broken = new Map<string, number>();
  private fallenMesh: THREE.InstancedMesh[] = [];
  private fallen: Fallen[][] = [[], []];
  private fallenDirty = false;
  private fallenTintDirty = false;
  // W03 biome models
  private mats: { foliage: THREE.Material; rock: THREE.Material; solid: THREE.Material; rotor: THREE.Material; glow: THREE.Material; glass: THREE.Material };
  private models: (MBucket[] | null)[] = new Array(MODEL_COUNT).fill(null);
  private modelBuckets: MBucket[] = [];
  private buildQueue: number[] = [];
  private queued = new Uint8Array(MODEL_COUNT);
  private anims = new Map<number, { mesh: THREE.InstancedMesh; list: Anim[]; tints: boolean; lt: number }>();
  private animDirty = false;
  private warm: THREE.Object3D[] = [];
  private prewarmT = 0;
  private prevCam = new THREE.Vector3(NaN, 0, 0);
  /** Reality wave: old-generation things popping as the front passes (ABSOLUTE positions, tint, model type). */
  private pops: { x: number; y: number; z: number; t: number; r: number; g: number; b: number }[] = [];
  // W03-b
  /** Geometries built for the anim pools of structures / legacy types (owned: disposed here). */
  private animGeo = new Map<number, THREE.BufferGeometry>();
  private wobbles: Wobble[] = [];
  /** Fallback fire budget (tokens per second) while D05 is missing. */
  private fireTokens = 0;
  private fxBursts = 0;
  private fxDusts = 0;
  /** Called when an instance stops standing (gone or squashed): ScatterColliders drops its collider at once. */
  onGone: ((cx: number, cz: number, t: number, i: number) => void) | null = null;
  /** B02: interceptors per model type (a live module stages the break itself). */
  private intercepts = new Map<number, ScatterInterceptor>();
  private readonly brk: ScatterBreak = { type: 0, key: '', x: 0, y: 0, z: 0, yaw: 0, scale: 1, sy: 1, height: 1, kind: '', energy: 0, pushX: 0, pushZ: 0, d: 0, R: 1, r: 1, g: 1, b: 1 };
  /** Current origin offset (kept by update / originShift: structure matrices of breaks between updates). */
  private offX = 0;
  private offZ = 0;

  constructor(
    private ctx: GameContext,
    private pool: WorkerPool,
    mats: { foliage: THREE.Material; rock: THREE.Material; solid: THREE.Material; rotor: THREE.Material; glow: THREE.Material; glass: THREE.Material },
  ) {
    this.mats = mats;
    this.group.name = 'terrain.scatter';
    this.group.userData.noOriginShift = true; // we shift / rebuild our instances ourselves
    const mk = (geo: THREE.BufferGeometry, mat: THREE.Material, cap: number, type: number, band: number, scale = 1, density = 1, name = '') => {
      if (scale !== 1) geo.scale(scale, scale, scale); // far impostors: bigger, baked into the geometry
      const mesh = new THREE.InstancedMesh(geo, mat, cap);
      mesh.name = 'terrain.' + name;
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      mesh.receiveShadow = band <= 0;
      mesh.castShadow = false;
      this.group.add(mesh);
      this.buckets.push({ mesh, cap, dirty: true, type, band, scale, density, lastBuilt: -100 });
      this.triCounts.push(geo.getAttribute('position').count / 3);
    };
    // order matters: bucket index = bit
    mk(M.pineGeometry(0), mats.foliage, 3000, ST.pine, 0, 1, 1, 'pine0');
    mk(M.pineGeometry(1), mats.foliage, 9000, ST.pine, 1, 1, 1, 'pine1');
    mk(M.pineGeometry(2), mats.foliage, 14000, ST.pine, 2, 1.28, 0.5, 'pine2');
    mk(M.roundTreeGeometry(0), mats.foliage, 3000, ST.round, 0, 1, 1, 'round0');
    mk(M.roundTreeGeometry(1), mats.foliage, 9000, ST.round, 1, 1, 1, 'round1');
    mk(M.roundTreeGeometry(2), mats.foliage, 14000, ST.round, 2, 1.28, 0.5, 'round2');
    mk(M.bushGeometry(), mats.foliage, 6000, ST.bush, -1, 1, 1, 'bush');
    mk(M.rockGeometry(false), mats.rock, 6000, ST.rock, -1, 1, 1, 'rock');
    mk(M.fenceGeometry(), mats.solid, 5000, ST.fence, -1, 1, 1, 'fence');
    mk(M.rotorGeometry(), mats.rotor, 400, ST.rotor, -1, 1, 1, 'rotor');

    // structures
    const geos: [number, THREE.BufferGeometry][] = [
      [ST.farmhouse, M.farmhouseGeometry()],
      [ST.barn, M.barnGeometry()],
      [ST.house, M.houseGeometry()],
      [ST.cabin, M.cabinGeometry()],
      [ST.turbine, M.turbineGeometry()],
      [ST.pylon, M.pylonGeometry()],
      [ST.cable, M.cableGeometry()],
      [ST.palm, M.palmGeometry()],
      [ST.boulder, M.rockGeometry(true)],
      [ST.hay, M.hayGeometry()],
    ];
    let vc = 0;
    for (const [, g] of geos) vc += g.getAttribute('position').count;
    this.structures = new THREE.BatchedMesh(5000, vc, 0, mats.solid);
    this.structures.name = 'terrain.structures';
    this.structures.sortObjects = false;
    this.structures.castShadow = true;
    this.structures.receiveShadow = true;
    this.structures.userData.noOriginShift = true;
    for (const [t, g] of geos) {
      this.structGeom.set(t, this.structures.addGeometry(g));
      g.dispose();
    }
    // a hidden instance so the colour texture + program exist from the start (warm-up)
    const hid = this.structures.addInstance(this.structGeom.get(ST.hay)!);
    this.structures.setColorAt(hid, _c.set(1, 1, 1));
    this.structures.setMatrixAt(hid, _m.makeTranslation(0, -1e4, 0));
    this.structures.setVisibleAt(hid, false);
    this.group.add(this.structures);
    // fallen trees: two small instanced pools (pine, round), LOD0 models, ring buffers
    for (const [i, geo] of [M.pineGeometry(0), M.roundTreeGeometry(0)].entries()) {
      const mesh = new THREE.InstancedMesh(geo, mats.foliage, CONFIG.terrain.scatter.fallenMax);
      mesh.name = i ? 'terrain.fallenRound' : 'terrain.fallenPine';
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(CONFIG.terrain.scatter.fallenMax * 3).fill(1), 3);
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage); // tints: the standing tree's own, charred by blasts
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      this.group.add(mesh);
      this.fallenMesh.push(mesh);
    }
    // W03: tiny hidden instanced meshes so the glow / glass programs compile at warm-up (never mid-game)
    for (const [name, mat, glow] of [['glow', mats.glow, true], ['glass', mats.glass, false]] as const) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 1, 1, 1], 3));
      if (glow) g.setAttribute('aGlow', new THREE.Float32BufferAttribute([0, 0, 0], 1));
      const w = new THREE.InstancedMesh(g, mat, 1);
      w.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(3).fill(1), 3);
      w.setMatrixAt(0, _m.makeTranslation(0, -1e4, 0));
      w.name = `terrain.warmup.${name}`;
      w.userData.warmup = true;
      w.visible = false;
      w.frustumCulled = false;
      this.group.add(w);
      this.warm.push(w);
    }
    this.applyQuality();
  }

  /**
   * Plane parts vs trees (user request): every drawn pine / round tree whose trunk crosses the oriented box falls over
   * (glancing or slow hits: tops clipped by a wing, a sliding wreck) or is smashed to bits (fast hits low on the
   * trunk). center / vel LOCAL; returns the "tree mass" hit (1 per smashed tree, 0.35 per knocked one) so the caller
   * can take momentum out of the hitting body. W03: biome models in the box's sphere break by their own mode.
   */
  hitTrees(center: THREE.Vector3, quat: THREE.Quaternion, half: THREE.Vector3, vel: THREE.Vector3, offX: number, offZ: number): number {
    const S = CONFIG.terrain.scatter;
    const r = half.length();
    const ax = center.x + offX;
    const az = center.z + offZ;
    const c0 = Math.floor((ax - r - 6) / CH), c1 = Math.floor((ax + r + 6) / CH);
    const r0 = Math.floor((az - r - 6) / CH), r1 = Math.floor((az + r + 6) / CH);
    _qi.copy(quat).invert();
    const speed = vel.length();
    let mass = 0;
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const c = this.chunks.get(ck(cx, cz));
        const D = c?.data;
        if (!D) continue;
        for (const type of [ST.pine, ST.round] as const) {
          const cnt = D.counts[type];
          if (!cnt) continue;
          const off = D.offsets[type];
          const H = TREE_H[type === ST.pine ? 0 : 1];
          for (let i = 0; i < cnt; i++) {
            if (D.ranks[off + i] >= this.density) continue; // not drawn
            const o = (off + i) * ST_MAT;
            const M2 = D.mats;
            const sy = M2[o + 5];
            if (sy === 0) continue; // already down
            const tx = cx * CH + M2[o + 12], tz = cz * CH + M2[o + 14];
            const sc = len2(M2[o], M2[o + 2]);
            const crown = 2.6 * sc;
            const dx = tx - ax, dz = tz - az;
            if (dx * dx + dz * dz > (r + crown) * (r + crown)) continue;
            const ty = M2[o + 13];
            // trunk segment (base to top) in box space vs the box grown by a trunk/crown radius
            _a.set(tx - offX, ty, tz - offZ).sub(center).applyQuaternion(_qi);
            _b.set(tx - offX, ty + H * sy, tz - offZ).sub(center).applyQuaternion(_qi);
            const rad = 0.9 * sc;
            let t0 = 0, t1 = 1;
            let hit = true;
            for (let k = 0; k < 3 && hit; k++) {
              const a = k === 0 ? _a.x : k === 1 ? _a.y : _a.z;
              const b = k === 0 ? _b.x : k === 1 ? _b.y : _b.z;
              const h = (k === 0 ? half.x : k === 1 ? half.y : half.z) + rad;
              const d = b - a;
              if (Math.abs(d) < 1e-6) {
                if (a < -h || a > h) hit = false;
              } else {
                let u0 = (-h - a) / d, u1 = (h - a) / d;
                if (u0 > u1) [u0, u1] = [u1, u0];
                t0 = Math.max(t0, u0);
                t1 = Math.min(t1, u1);
                if (t0 > t1) hit = false;
              }
            }
            if (!hit) continue;
            const hard = speed > S.treeSmashSpeed && t0 < S.treeSmashLow;
            // the standing tree goes (persistently)
            const key = cx + ',' + cz + ',' + type + ',' + i;
            this.broken.set(key, GONE);
            _m2.fromArray(M2, o);
            for (let e = 0; e < 11; e++) M2[o + e] = 0;
            for (const b of this.buckets) if (b.type === type) b.dirty = true;
            this.onGone?.(cx, cz, type, i);
            const fx = this.ctx.fx;
            // W03-b: a fast hit sets it on fire (B03's burning lane: a jumbo skimming the canopy)
            if (speed > igniteSpeed(type)) this.ignite(_f.set(tx - offX, ty + 1, tz - offZ), 3 + sc, 1);
            _a.set(tx - offX, ty + H * sy * 0.55, tz - offZ);
            if (hard) {
              mass += 1;
              fx.dust(_a, 1.2 + sc * 0.6, type === ST.pine ? 0x3d6b3a : 0x5a8f3c);
              fx.dust(_b.set(tx - offX, ty + 1.5, tz - offZ), 0.9, 0x6b4f32);
              fx.debrisBurst?.({ position: _a.clone(), velocity: vel.clone().multiplyScalar(0.4), count: 10, size: 0.5 * sc, kind: 'panel' });
            } else {
              mass += 0.35;
              const ci = (off + i) * ST_COL;
              this.addFallen(type === ST.pine ? 0 : 1, tx - offX, ty, tz - offZ, _m2, vel, H * sy, speed, D.cols[ci], D.cols[ci + 1], D.cols[ci + 2]);
              fx.dust(_a, 0.6 + sc * 0.3, type === ST.pine ? 0x3d6b3a : 0x5a8f3c);
            }
          }
        }
      }
    }
    // B03: biome trees (oaks, birches, giant ferns…) by the same trunk segment test, the crown a little wider
    if (speed > 4) mass += 0.35 * this.hitModelTrees(center, half, vel, speed, r, offX, offZ);
    // W03: biome models in the box's bounding sphere (trees done above)
    if (speed > 4) mass += 0.5 * this.breakModels(center, r + 2, 'impact', speed, offX, offZ, vel, true);
    return mass;
  }

  /**
   * B03 · biome trees (TREE_MODEL types) whose trunk line, grown by ~a quarter of the tree height (the crown), crosses
   * the oriented box (`_qi` = its inverse rotation, set by hitTrees) topple the way the box moves; fast ones ignite
   * (the rule's `ignite`, B03's burning lane). Drawn instances only. Returns the count.
   */
  private hitModelTrees(center: THREE.Vector3, half: THREE.Vector3, vel: THREE.Vector3, speed: number, r: number, offX: number, offZ: number): number {
    const ax = center.x + offX;
    const az = center.z + offZ;
    const c0 = Math.floor((ax - r - 12) / CH), c1 = Math.floor((ax + r + 12) / CH);
    const r0 = Math.floor((az - r - 12) / CH), r1 = Math.floor((az + r + 12) / CH);
    _push.set(vel.x, 0, vel.z);
    this.fxBursts = 0;
    this.fxDusts = 0;
    let n = 0;
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const c = this.chunks.get(ck(cx, cz));
        const D = c?.data;
        if (!c || !D || !c.models) continue;
        for (let k = 0; k < c.models.length; k++) {
          const type = c.models[k];
          if (!TREE_MODEL[type]) continue;
          const cnt: number = D.counts[type];
          if (!cnt) continue;
          const off: number = D.offsets[type];
          const H = BEHAVIOUR[type].height;
          let touched = false;
          for (let i = 0; i < cnt; i++) {
            if (D.ranks[off + i] >= this.density) break; // ranks ascend within a type: the rest are not drawn
            const o = (off + i) * ST_MAT;
            const M2 = D.mats;
            const sy = M2[o + 5];
            if (M2[o] === 0 && sy === 0 && M2[o + 10] === 0) continue; // already down
            const sc = len2(M2[o], M2[o + 2]) || 1;
            const rad = Math.max(0.9, 0.22 * H) * sc;
            const tx = cx * CH + M2[o + 12], tz = cz * CH + M2[o + 14];
            const dx = tx - ax, dz = tz - az;
            if (dx * dx + dz * dz > (r + rad + 2) * (r + rad + 2)) continue;
            const ty = M2[o + 13];
            _a.set(tx - offX, ty, tz - offZ).sub(center).applyQuaternion(_qi);
            _b.set(tx - offX, ty + H * sy, tz - offZ).sub(center).applyQuaternion(_qi);
            let t0 = 0, t1 = 1;
            let hit = true;
            for (let e = 0; e < 3 && hit; e++) {
              const a = e === 0 ? _a.x : e === 1 ? _a.y : _a.z;
              const b = e === 0 ? _b.x : e === 1 ? _b.y : _b.z;
              const hh = (e === 0 ? half.x : e === 1 ? half.y : half.z) + rad;
              const d = b - a;
              if (Math.abs(d) < 1e-6) {
                if (a < -hh || a > hh) hit = false;
              } else {
                let u0 = (-hh - a) / d, u1 = (hh - a) / d;
                if (u0 > u1) [u0, u1] = [u1, u0];
                t0 = Math.max(t0, u0);
                t1 = Math.min(t1, u1);
                if (t0 > t1) hit = false;
              }
            }
            if (!hit) continue;
            if (this.breakOne(c, type, i, 'impact', speed, _push, 0, r, offX, offZ)) {
              touched = true;
              n++;
            }
          }
          if (touched) this.dirtyType(type);
        }
      }
    }
    return n;
  }

  /**
   * Blasts (explosions, nukes, lightning): every tree within radius of a LOCAL ground point goes down, CHARRED
   * (charcoal at the heart, singed at the rim: `scatter.blastChar`). Big blasts (radius > `scatter.blastSmashMin`)
   * vaporize the inner 45 %; everything else topples away from the centre (a tree right under a bolt falls any way).
   * W03: a wrapper of breakAt (biome models break by their own mode too).
   */
  blastTrees(center: THREE.Vector3, radius: number, offX: number, offZ: number): number {
    return this.blastLegacy(center, radius, offX, offZ) + this.breakModels(center, radius, 'explosion', 60, offX, offZ, null);
  }

  private blastLegacy(center: THREE.Vector3, radius: number, offX: number, offZ: number): number {
    const S = CONFIG.terrain.scatter;
    const ax = center.x + offX, az = center.z + offZ;
    const smash = radius > S.blastSmashMin ? radius * 0.45 : -1;
    const burnK = Math.max(0, Math.min(1, S.blastChar));
    const speed = Math.min(60, 12 + radius * 4); // small blasts: a slower, creaking topple
    const c0 = Math.floor((ax - radius) / CH), c1 = Math.floor((ax + radius) / CH);
    const r0 = Math.floor((az - radius) / CH), r1 = Math.floor((az + radius) / CH);
    let n = 0;
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const D = this.chunks.get(ck(cx, cz))?.data;
        if (!D) continue;
        for (let t = 0; t < 2; t++) {
          const type = t === 0 ? ST.pine : ST.round;
          const cnt = D.counts[type];
          const off = D.offsets[type];
          const H = TREE_H[t];
          for (let i = 0; i < cnt; i++) {
            const o = (off + i) * ST_MAT;
            const M2 = D.mats;
            if (M2[o + 5] === 0) continue;
            const tx = cx * CH + M2[o + 12], tz = cz * CH + M2[o + 14];
            const dx = tx - ax, dz = tz - az;
            const d = len2(dx, dz);
            if (d > radius) continue;
            this.broken.set(cx + ',' + cz + ',' + type + ',' + i, GONE);
            _m2.fromArray(M2, o);
            const sy = M2[o + 5];
            for (let e = 0; e < 11; e++) M2[o + e] = 0;
            this.onGone?.(cx, cz, type, i);
            if (d > smash && n < 400) {
              if (d > 0.3) _b.set(dx / d, 0, dz / d);
              else {
                const a = Math.random() * Math.PI * 2; // visual only
                _b.set(Math.sin(a), 0, Math.cos(a));
              }
              _b.multiplyScalar(40);
              const u = d / Math.max(radius, 1e-3);
              const burn = burnK * (1 - 0.65 * u * u);
              const ci = (off + i) * ST_COL;
              const cr = D.cols[ci], cg = D.cols[ci + 1], cb = D.cols[ci + 2];
              this.addFallen(t as 0 | 1, tx - offX, M2[o + 13], tz - offZ, _m2, _b, H * sy, speed, cr + (CHAR_R - cr) * burn, cg + (CHAR_G - cg) * burn, cb + (CHAR_B - cb) * burn);
            }
            n++;
          }
        }
      }
    }
    if (n) for (const b of this.buckets) if (b.type === ST.pine || b.type === ST.round) b.dirty = true;
    return n;
  }

  /**
   * W03 · break scatter in a circle around a LOCAL point: the legacy trees for blast-like kinds (charred topple, as
   * blastTrees), every biome model by its rule's BreakMode. `kind` = a D01 DamageKind; `energy` = impact speed (m/s)
   * or the blast impulse. Explosions reach `explosionReach` × radius; impacts need > `impactSpeed` m/s.
   */
  breakAt(center: THREE.Vector3, radius: number, kind: string, energy: number, offX: number, offZ: number, vel: THREE.Vector3 | null = null): number {
    const B = CONFIG.terrain.biomes;
    if (!(radius > 0)) return 0;
    if (kind === 'impact' && energy < B.impactSpeed) return 0;
    const R = kind === 'explosion' ? radius * B.explosionReach : radius;
    let n = 0;
    if (kind === 'explosion' || kind === 'beam' || kind === 'crush' || kind === 'shake' || kind === 'lava') n += this.blastLegacy(center, R, offX, offZ);
    return n + this.breakModels(center, R, kind, energy, offX, offZ, vel);
  }

  /**
   * Everything breakable but the legacy trees (biome models, biome structures, farmhouses, barns, houses, cabins,
   * wind turbines, palms, boulders, hay, bushes, fences, rocks) within R of a LOCAL point breaks by its mode.
   * Toughness: impacts need impactSpeed × tough m/s, explosions a reach ≥ 2.5 × tough m (a grenade doesn't fell a
   * turbine). Returns the count.
   */
  private breakModels(center: THREE.Vector3, R: number, kind: string, energy: number, offX: number, offZ: number, vel: THREE.Vector3 | null, skipTrees = false): number {
    if (!(R > 0)) return 0;
    const B = CONFIG.terrain.biomes;
    const ax = center.x + offX, az = center.z + offZ;
    const hot = isHot(kind);
    // + 40 m: a fence span is anchored at its start
    const c0 = Math.floor((ax - R - 40) / CH), c1 = Math.floor((ax + R + 40) / CH);
    const r0 = Math.floor((az - R - 40) / CH), r1 = Math.floor((az + R + 40) / CH);
    let n = 0;
    this.fxBursts = 0;
    this.fxDusts = 0;
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const c = this.chunks.get(ck(cx, cz));
        const D = c?.data;
        if (!c || !D || !c.breakTypes) continue;
        for (const t of c.breakTypes) {
          if (skipTrees && TREE_MODEL[t]) continue; // B03: hitTrees tested them precisely
          const mode = breakOf(t);
          if (!canBreak(mode, kind, hot)) continue;
          const tough = BEHAVIOUR[t].tough;
          if (kind === 'impact' && energy < B.impactSpeed * tough) continue;
          if (kind === 'explosion' && R < 2.5 * tough) continue;
          if (kind === 'bullet' && tough > 1.5) continue; // bullets chip crystals and candy, not houses
          const cnt: number = D.counts[t];
          const off: number = D.offsets[t];
          const M2 = D.mats;
          const Hm = heightOf(t);
          let touched = false;
          for (let i = 0; i < cnt; i++) {
            const o = (off + i) * ST_MAT;
            if (M2[o] === 0 && M2[o + 5] === 0 && M2[o + 10] === 0) continue; // gone
            let tx = cx * CH + M2[o + 12];
            let tz = cz * CH + M2[o + 14];
            let reach: number;
            if (t === ST.fence) {
              // a fence span: its midpoint, half its length
              tx += M2[o] * 0.5;
              tz += M2[o + 2] * 0.5;
              reach = 0.5 * len2(M2[o], M2[o + 2]);
            } else reach = 0.1 * (len2(M2[o], M2[o + 2]) || 1) * Hm;
            const dx = tx - ax, dz = tz - az;
            const d = Math.sqrt(dx * dx + dz * dz);
            if (d > R + reach) continue;
            if (vel && vel.x * vel.x + vel.z * vel.z > 1) _b.set(vel.x, 0, vel.z);
            else if (d > 0.3) _b.set(dx / d, 0, dz / d);
            else _b.set(Math.random() - 0.5, 0, Math.random() - 0.5); // visual only
            if (this.breakOne(c, t, i, kind, energy, _b, d, R, offX, offZ)) {
              touched = true;
              n++;
            }
          }
          if (touched) this.dirtyType(t);
        }
      }
    }
    this.stats.broken = this.broken.size;
    return n;
  }

  /**
   * W03-b · break instance i of type t in chunk c by its BreakMode. `push` = the horizontal direction it is pushed
   * (any length), `d` / `R` = distance from the blow and its reach (char falloff). Structures update their BatchedMesh
   * instance here; the caller marks instanced buckets dirty (dirtyType). false = nothing happened (already broken).
   */
  private breakOne(c: SChunk, t: number, i: number, kind: string, energy: number, push: THREE.Vector3, d: number, R: number, offX: number, offZ: number): boolean {
    const D = c.data;
    if (!D || i >= D.counts[t]) return false;
    const mode0 = breakOf(t);
    if (mode0 === 'none') return false;
    // fire chars what it would otherwise fell or flatten (D05 burns forests and farms down slowly)
    const mode: BreakMode = kind === 'fire' && (mode0 === 'squash' || mode0 === 'topple') ? 'burn' : mode0;
    this.unwobble(c, t, i);
    const B = CONFIG.terrain.biomes;
    const beh = BEHAVIOUR[t];
    const off = D.offsets[t];
    const o = (off + i) * ST_MAT;
    const M2 = D.mats;
    const sy = M2[o + 5];
    if (M2[o] === 0 && sy === 0 && M2[o + 10] === 0) return false;
    const key = c.cx + ',' + c.cz + ',' + t + ',' + i;
    const st = this.broken.get(key);
    const hot = isHot(kind);
    const ci = (off + i) * ST_COL;
    const tr = D.cols[ci], tg = D.cols[ci + 1], tb = D.cols[ci + 2];
    const col = mulHex(beh.color, tr, tg, tb);
    const fence = t === ST.fence;
    const sc = fence ? 1 : len2(M2[o], M2[o + 2]) || 1;
    const Hm = beh.height;
    let tx = c.cx * CH + M2[o + 12];
    let tz = c.cz * CH + M2[o + 14];
    if (fence) {
      tx += M2[o] * 0.5;
      tz += M2[o + 2] * 0.5;
    }
    const ty = M2[o + 13];
    const h = fence ? 0.6 : Hm * Math.abs(sy) * 0.55;
    const fx = this.ctx.fx;
    const dmg = this.ctx.damage;
    _a.set(tx - offX, ty + h, tz - offZ);
    // B02: a live module stages this break itself (silo collapse, rolling hay bales)
    const icp = this.intercepts.get(t);
    if (icp && st !== SQUASHED && st !== GONE) {
      const I = this.brk;
      I.type = t;
      I.key = MODEL_KEYS[t];
      I.x = tx - offX;
      I.y = ty;
      I.z = tz - offZ;
      I.yaw = Math.atan2(M2[o + 8], M2[o + 10]);
      I.scale = sc;
      I.sy = sy;
      I.height = Hm;
      I.kind = kind;
      I.energy = energy;
      const pl = Math.sqrt(push.x * push.x + push.z * push.z);
      I.pushX = pl > 1e-6 ? push.x / pl : 0;
      I.pushZ = pl > 1e-6 ? push.z / pl : 0;
      I.d = d;
      I.R = R;
      I.r = tr;
      I.g = tg;
      I.b = tb;
      if (icp(I)) {
        this.broken.set(key, GONE);
        for (let e = 0; e < 11; e++) M2[o + e] = 0;
        if (beh.structure) this.structDelete(c, t, i);
        this.onGone?.(c.cx, c.cz, t, i);
        this.dropCompanions(c, t, i, tx, ty, tz, push, 0, 0, offX, offZ, true);
        return true;
      }
    }
    // a fast hit lights it (trees, hay, houses: the type's ignite speed; D05 spreads it)
    if (kind === 'impact' && energy > igniteSpeed(t)) this.ignite(_f.set(tx - offX, ty + 0.6, tz - offZ), 2 + Math.min(4, sc), 1);

    // legacy trees (contact hits, drive-throughs): the fallen-tree pools
    if (t === ST.pine || t === ST.round) {
      this.broken.set(key, GONE);
      _m2.fromArray(M2, o);
      for (let e = 0; e < 11; e++) M2[o + e] = 0;
      this.onGone?.(c.cx, c.cz, t, i);
      this.addFallen(t === ST.pine ? 0 : 1, tx - offX, ty, tz - offZ, _m2, push, Hm * sy, Math.max(12, energy), tr, tg, tb);
      if (this.fxDusts++ < B.fxDust) fx.dust(_a, 0.6 + sc * 0.3, t === ST.pine ? 0x3d6b3a : 0x5a8f3c);
      return true;
    }

    if (mode === 'squash') {
      if (st === SQUASHED) return false;
      this.broken.set(key, SQUASHED);
      M2[o + 4] *= 0.25;
      M2[o + 5] *= 0.25;
      M2[o + 6] *= 0.25;
      if (hot) {
        // came down in a blast: charred
        const k = 0.75 * (1 - Math.min(1, d / Math.max(1, R)) * 0.5);
        D.cols[ci] = tr + (ASH[t * 3] - tr) * k;
        D.cols[ci + 1] = tg + (ASH[t * 3 + 1] - tg) * k;
        D.cols[ci + 2] = tb + (ASH[t * 3 + 2] - tb) * k;
      }
      if (beh.structure) this.structSet(c, t, i, offX, offZ);
      this.onGone?.(c.cx, c.cz, t, i);
      this.dropCompanions(c, t, i, tx, ty, tz, push, Hm * Math.abs(sy), Math.max(12, energy), offX, offZ, false);
      if (Hm >= 5) {
        // a building pancakes: a dust cloud rolling out + a burst of its walls and roof
        _w.set(tx - offX, ty + 1.2, tz - offZ);
        fx.dust(_w, 1.4 + 0.12 * Hm * sc, col);
        if (this.fxBursts++ < B.fxBursts) {
          _v.set(push.x, 0, push.z);
          if (_v.lengthSq() < 1e-6) _v.set(0, 1, 0);
          _v.normalize().multiplyScalar(5).setY(7);
          const size = Math.max(0.4, Math.min(1.8, 0.12 * Hm * sc));
          if (dmg?.debris) dmg.debris.burst(_a, { count: 16, size, look: beh.look, color: col, velocity: _v, speed: 9 });
          else fx.debrisBurst?.({ position: _a.clone(), velocity: _v.clone(), count: 16, size, kind: 'panel' });
        }
        if (hot) fx.smoke(_w, 1.2);
      } else if (this.fxDusts++ < B.fxDust) fx.dust(_w.set(tx - offX, ty + 0.5, tz - offZ), 0.5 + 0.2 * sc, col);
      return true;
    }

    if (mode === 'burn') {
      if (st === BURNT) return false;
      if (st !== SQUASHED) this.broken.set(key, BURNT); // a collapsed house stays collapsed
      D.cols[ci] = ASH[t * 3];
      D.cols[ci + 1] = ASH[t * 3 + 1];
      D.cols[ci + 2] = ASH[t * 3 + 2];
      if (beh.structure) this.structColor(c, t, i);
      if (this.fxDusts++ < B.fxDust) fx.dust(_a, 0.8 + 0.3 * sc, 0x2a2420);
      // a blast / beam / lava sets it alight; D05's own fire damage doesn't re-ignite (no feedback loop)
      if (kind !== 'fire') this.ignite(_f.set(tx - offX, ty + 0.5, tz - offZ), 2 + Math.min(4, sc), 0.8);
      return true;
    }

    // gone: topple / melt animate, shatter / pop burst
    this.broken.set(key, GONE);
    _m2.fromArray(M2, o);
    for (let e = 0; e < 11; e++) M2[o + e] = 0;
    if (beh.structure) this.structDelete(c, t, i);
    this.onGone?.(c.cx, c.cz, t, i);
    if (mode === 'topple' || mode === 'melt') {
      const burn = hot && mode === 'topple' ? 0.7 * (1 - Math.min(1, d / Math.max(1, R))) : 0;
      const len = Hm * Math.abs(sy);
      const sp = Math.max(12, energy);
      this.addAnim(t, mode === 'melt' ? 1 : 0, tx - offX, ty, tz - offZ, _m2, push, len, sp, tr + (ASH[t * 3] - tr) * burn, tg + (ASH[t * 3 + 1] - tg) * burn, tb + (ASH[t * 3 + 2] - tb) * burn);
      if (t === ST.turbine) this.dropRotor(c, i, tx, ty, tz, push, len, sp, offX, offZ);
      this.dropCompanions(c, t, i, tx, ty, tz, push, len, sp, offX, offZ, mode === 'melt');
      if (this.fxDusts++ < B.fxDust) fx.dust(_a, 0.6 + 0.3 * sc + (Hm > 20 ? 1.5 : 0), col);
    } else if (this.fxBursts++ < B.fxBursts) {
      this.dropCompanions(c, t, i, tx, ty, tz, push, 0, 0, offX, offZ, true);
      if (mode === 'collapse') {
        // no live module took it: a dust cloud rolling out of the collapse + its debris
        fx.dust(_w.set(tx - offX, ty + 1.2, tz - offZ), 1.4 + 0.1 * Hm * sc, col);
        if (hot) fx.smoke(_w, 1.2);
      }
      const look = beh.look;
      const count = mode === 'pop' ? 8 + Math.floor(Math.random() * 12) : fence ? 12 : 10;
      const size = fence ? 0.45 : Math.max(0.25, Math.min(1.6, 0.18 * sc * Math.sqrt(Hm)));
      _v.set(push.x, 0, push.z);
      if (_v.lengthSq() < 1e-6) _v.set(0, 1, 0);
      _v.normalize().setY(Math.min(1, Hm * 0.15)).normalize().multiplyScalar(mode === 'pop' ? 9 : 6);
      if (dmg?.debris) dmg.debris.burst(_a, { count, size, look, color: col, velocity: _v, speed: mode === 'pop' ? 10 : 7 });
      else fx.debrisBurst?.({ position: _a.clone(), velocity: _v.clone(), count, size, kind: mode === 'pop' ? 'cushion' : 'panel' });
      if (mode === 'shatter' && !fence) fx.sparks(_a, _n, 0.8);
      else fx.dust(_a, 0.5, col);
    } else {
      this.dropCompanions(c, t, i, tx, ty, tz, push, 0, 0, offX, offZ, true);
      if (this.fxDusts++ < B.fxDust) fx.dust(_a, 0.5 + 0.2 * sc, col);
    }
    return true;
  }

  /**
   * B02: the companions of instance i (windmill sails, `ScatterRule.attach`) go with it: they topple about its base
   * (x, y, z ABSOLUTE x/z) still spinning, or vanish (`vanish`: a collapse / shatter / pop, or a live module took it).
   */
  private dropCompanions(c: SChunk, t: number, i: number, bx: number, by: number, bz: number, push: THREE.Vector3, len: number, speed: number, offX: number, offZ: number, vanish: boolean): void {
    const comp = COMPANIONS[t];
    const D = c.data;
    if (!comp || !D) return;
    for (const ct of comp) {
      if (i >= D.counts[ct]) continue;
      const o = (D.offsets[ct] + i) * ST_MAT;
      const M2 = D.mats;
      if (M2[o] === 0 && M2[o + 5] === 0 && M2[o + 10] === 0) continue;
      if (!vanish) {
        // the companion's matrix relative to the parent's base (the pivot of the fall)
        _m3.fromArray(M2, o);
        _m3.elements[12] = c.cx * CH + M2[o + 12] - bx;
        _m3.elements[13] = M2[o + 13] - by;
        _m3.elements[14] = c.cz * CH + M2[o + 14] - bz;
      }
      for (let e = 0; e < 11; e++) M2[o + e] = 0;
      this.broken.set(c.cx + ',' + c.cz + ',' + ct + ',' + i, GONE);
      if (ST_IS_STRUCTURE[ct]) this.structDelete(c, ct, i);
      this.onGone?.(c.cx, c.cz, ct, i);
      this.dirtyType(ct);
      if (!vanish) this.addAnim(ct, 0, bx - offX, by, bz - offZ, _m3, push, Math.max(2, len), Math.max(12, speed), 1, 1, 1, true);
    }
  }

  /** B02 · a live module takes over the breaks of a model ('farmland.silo', 'hay'…); null removes it. false = unknown model. */
  setIntercept(t: number, fn: ScatterInterceptor | null): void {
    if (fn) this.intercepts.set(t, fn);
    else this.intercepts.delete(t);
  }

  /**
   * B02 · standing instances of type t within `radius` of a LOCAL point (horizontal): base points (LOCAL) + yaw +
   * scale written to `out` as [x, y, z, yaw, scale] quintuples; returns the count (≤ max). Loaded chunks only.
   */
  near(t: number, center: THREE.Vector3, radius: number, out: number[], max: number, offX: number, offZ: number): number {
    out.length = 0;
    if (!(radius > 0) || t < 0) return 0;
    const ax = center.x + offX, az = center.z + offZ;
    const r2 = radius * radius;
    const c0 = Math.floor((ax - radius) / CH), c1 = Math.floor((ax + radius) / CH);
    const r0 = Math.floor((az - radius) / CH), r1 = Math.floor((az + radius) / CH);
    let n = 0;
    for (let cz = r0; cz <= r1 && n < max; cz++) {
      for (let cx = c0; cx <= c1 && n < max; cx++) {
        const D = this.chunks.get(ck(cx, cz))?.data;
        if (!D || t >= D.counts.length) continue;
        const cnt: number = D.counts[t];
        const off: number = D.offsets[t];
        const M2 = D.mats;
        for (let i = 0; i < cnt && n < max; i++) {
          if (TREE_MODEL[t] && D.ranks[off + i] >= this.density) break; // B06-b: a tree not drawn at this quality (ranks ascend)
          const o = (off + i) * ST_MAT;
          if (M2[o] === 0 && M2[o + 5] === 0 && M2[o + 10] === 0) continue;
          const x = cx * CH + M2[o + 12], z = cz * CH + M2[o + 14];
          const dx = x - ax, dz = z - az;
          if (dx * dx + dz * dz > r2) continue;
          out.push(x - offX, M2[o + 13], z - offZ, Math.atan2(M2[o + 8], M2[o + 10]), Math.sqrt(M2[o] * M2[o] + M2[o + 2] * M2[o + 2]));
          n++;
        }
      }
    }
    return n;
  }

  /**
   * B14 · the standing instances of type t within `radius` m (horizontal) of a LOCAL point get the instance tint
   * (r, g, b), at most `max`. Any sign: a `glow` model reads a NEGATIVE tint as "spent" (its pod parts, glow codes 4–5,
   * vanish; the rest draws with |tint|). Not persistent: a regenerated chunk / a world restore brings the old tint
   * back (pods regrow). Not for leafTint foliage models (their tints are negated on upload). Returns the count.
   */
  retint(t: number, center: THREE.Vector3, radius: number, r: number, g: number, b: number, offX: number, offZ: number, max = 64): number {
    if (!(radius > 0) || t < 0 || ST_IS_STRUCTURE[t]) return 0;
    const ax = center.x + offX, az = center.z + offZ;
    const r2 = radius * radius;
    const c0 = Math.floor((ax - radius) / CH), c1 = Math.floor((ax + radius) / CH);
    const r0 = Math.floor((az - radius) / CH), r1 = Math.floor((az + radius) / CH);
    let n = 0;
    for (let cz = r0; cz <= r1 && n < max; cz++) {
      for (let cx = c0; cx <= c1 && n < max; cx++) {
        const D = this.chunks.get(ck(cx, cz))?.data;
        if (!D || t >= D.counts.length) continue;
        const cnt: number = D.counts[t];
        const off: number = D.offsets[t];
        const M2 = D.mats;
        for (let i = 0; i < cnt && n < max; i++) {
          const o = (off + i) * ST_MAT;
          if (M2[o] === 0 && M2[o + 5] === 0 && M2[o + 10] === 0) continue;
          const dx = cx * CH + M2[o + 12] - ax, dz = cz * CH + M2[o + 14] - az;
          if (dx * dx + dz * dz > r2) continue;
          const ci = (off + i) * ST_COL;
          D.cols[ci] = r;
          D.cols[ci + 1] = g;
          D.cols[ci + 2] = b;
          n++;
        }
      }
    }
    if (n) this.dirtyType(t);
    return n;
  }

  /** Instanced buckets of a type need a rebuild (structures are updated instance by instance). */
  private dirtyType(t: number): void {
    if (ST_IS_STRUCTURE[t]) return;
    if (t < ST_COUNT) {
      for (const b of this.buckets) if (b.type === t) b.dirty = true;
      return;
    }
    this.dirtyModel(t);
  }

  /** A toppling turbine takes its rotor along: the rotor falls about the tower base, still spinning. */
  private dropRotor(c: SChunk, i: number, bx: number, by: number, bz: number, push: THREE.Vector3, len: number, speed: number, offX: number, offZ: number): void {
    const D = c.data;
    if (!D || i >= D.counts[ST.rotor]) return;
    const o = (D.offsets[ST.rotor] + i) * ST_MAT;
    const M2 = D.mats;
    if (M2[o] === 0 && M2[o + 5] === 0 && M2[o + 10] === 0) return;
    _m2.fromArray(M2, o);
    // the rotor's matrix relative to the tower base (the pivot of the fall)
    _m2.elements[12] = c.cx * CH + M2[o + 12] - bx;
    _m2.elements[13] = M2[o + 13] - by;
    _m2.elements[14] = c.cz * CH + M2[o + 14] - bz;
    for (let e = 0; e < 11; e++) M2[o + e] = 0;
    this.broken.set(c.cx + ',' + c.cz + ',' + ST.rotor + ',' + i, GONE);
    this.dirtyType(ST.rotor);
    this.addAnim(ST.rotor, 0, bx - offX, by, bz - offZ, _m2, push, len, speed, 1, 1, 1, true);
    // sparks at the hub as it tears loose
    this.ctx.fx.sparks(_w.set(c.cx * CH + M2[o + 12] - offX, M2[o + 13], c.cz * CH + M2[o + 14] - offZ), _n, 1.2);
  }

  // ── W03-b · structures in the BatchedMesh, instance by instance ──

  private structFind(c: SChunk, t: number, i: number): number {
    if (!c.structKeys) return -1;
    return c.structKeys.indexOf(ik(t, i));
  }

  private structDelete(c: SChunk, t: number, i: number): void {
    const k = this.structFind(c, t, i);
    if (k < 0 || !c.structIds || !c.structKeys) return;
    this.structures.deleteInstance(c.structIds[k]);
    const last = c.structIds.length - 1;
    c.structIds[k] = c.structIds[last];
    c.structKeys[k] = c.structKeys[last];
    c.structIds.pop();
    c.structKeys.pop();
    this.stats.structures--;
  }

  /** Re-write a structure instance's matrix from the chunk data (squash, wobble). */
  private structSet(c: SChunk, t: number, i: number, offX: number, offZ: number): void {
    const k = this.structFind(c, t, i);
    if (k < 0 || !c.structIds || !c.data) return;
    const ii = c.data.offsets[t] + i;
    _m.fromArray(c.data.mats, ii * ST_MAT);
    _m.elements[12] += c.cx * CH - offX;
    _m.elements[14] += c.cz * CH - offZ;
    this.structures.setMatrixAt(c.structIds[k], _m);
  }

  private structColor(c: SChunk, t: number, i: number): void {
    const k = this.structFind(c, t, i);
    if (k < 0 || !c.structIds || !c.data) return;
    const ci = (c.data.offsets[t] + i) * ST_COL;
    this.structures.setColorAt(c.structIds[k], _c.setRGB(c.data.cols[ci], c.data.cols[ci + 1], c.data.cols[ci + 2]));
  }

  // ── W03-b · fire, charring, wobble, drive-through, contact breaks ──

  /** Start a fire at a LOCAL point: D05's wildfire (`ctx.fire`), else (`?no=wildfire`) a burning patch, rate-limited. */
  private ignite(p: THREE.Vector3, r: number, intensity: number): void {
    const fire = this.ctx.fire;
    if (fire) {
      fire.ignite(p, r, intensity);
      return;
    }
    if (this.fireTokens < 1) return;
    this.fireTokens -= 1;
    this.ctx.fx.fuelFire?.({ position: p.clone(), size: Math.min(6, Math.max(1.5, r)), duration: 10 + 10 * intensity, onWater: false });
  }

  /**
   * D05 hook (`terrain.charTrees`): every standing tree (pine, round, palm, foliage biome models) within radius of a
   * LOCAL point turns to a charred skeleton in place (persistent, BURNT). Returns how many changed.
   */
  charTrees(center: THREE.Vector3, radius: number, offX: number, offZ: number): number {
    if (!(radius > 0)) return 0;
    const ax = center.x + offX, az = center.z + offZ;
    const r2 = radius * radius;
    const c0 = Math.floor((ax - radius) / CH), c1 = Math.floor((ax + radius) / CH);
    const r0 = Math.floor((az - radius) / CH), r1 = Math.floor((az + radius) / CH);
    let n = 0;
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const c = this.chunks.get(ck(cx, cz));
        const D = c?.data;
        if (!c || !D) continue;
        for (let t = 0; t < D.counts.length; t++) {
          const cnt: number = D.counts[t];
          if (!cnt || !charrable(t)) continue;
          const off: number = D.offsets[t];
          let touched = false;
          for (let i = 0; i < cnt; i++) {
            const o = (off + i) * ST_MAT;
            const M2 = D.mats;
            if (M2[o] === 0 && M2[o + 5] === 0 && M2[o + 10] === 0) continue;
            const dx = cx * CH + M2[o + 12] - ax, dz = cz * CH + M2[o + 14] - az;
            if (dx * dx + dz * dz > r2) continue;
            const key = cx + ',' + cz + ',' + t + ',' + i;
            const st = this.broken.get(key);
            if (st === BURNT || st === SQUASHED) continue;
            this.broken.set(key, BURNT);
            const ci = (off + i) * ST_COL;
            D.cols[ci] = ASH[t * 3];
            D.cols[ci + 1] = ASH[t * 3 + 1];
            D.cols[ci + 2] = ASH[t * 3 + 2];
            if (ST_IS_STRUCTURE[t]) this.structColor(c, t, i);
            touched = true;
            n++;
          }
          if (touched) this.dirtyType(t);
        }
      }
    }
    this.stats.broken = this.broken.size;
    return n;
  }

  /**
   * B03 · fire fuel: standing, unburnt trees and foliage (pine, round, palm, bush, foliage biome models) within `radius`
   * of a LOCAL point (horizontal), counted up to `max`. Loaded chunks only (a fire spreads where the scatter exists).
   */
  fuelNear(center: THREE.Vector3, radius: number, offX: number, offZ: number, max = 64): number {
    if (!(radius > 0)) return 0;
    const ax = center.x + offX, az = center.z + offZ;
    const r2 = radius * radius;
    const c0 = Math.floor((ax - radius) / CH), c1 = Math.floor((ax + radius) / CH);
    const r0 = Math.floor((az - radius) / CH), r1 = Math.floor((az + radius) / CH);
    let n = 0;
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const D = this.chunks.get(ck(cx, cz))?.data;
        if (!D) continue;
        const M2 = D.mats;
        for (let t = 0; t < D.counts.length; t++) {
          const cnt: number = D.counts[t];
          if (!cnt || !charrable(t)) continue;
          const off: number = D.offsets[t];
          for (let i = 0; i < cnt; i++) {
            const o = (off + i) * ST_MAT;
            if (M2[o] === 0 && M2[o + 5] === 0 && M2[o + 10] === 0) continue; // gone
            const dx = cx * CH + M2[o + 12] - ax, dz = cz * CH + M2[o + 14] - az;
            if (dx * dx + dz * dz > r2) continue;
            const ci = (off + i) * ST_COL;
            if (Math.abs(D.cols[ci] - ASH[t * 3]) < 2e-3 && Math.abs(D.cols[ci + 1] - ASH[t * 3 + 1]) < 2e-3) continue; // burnt
            if (++n >= max) return n;
          }
        }
      }
    }
    return n;
  }

  /** A bouncy thing hit softly squashes and stretches for `scatter.colliders.wobble` s (strength 0..0.35). */
  wobbleInstance(cx: number, cz: number, t: number, i: number, strength: number, cap = 24): void {
    const c = this.chunks.get(ck(cx, cz));
    const D = c?.data;
    if (!c || !D || i >= D.counts[t]) return;
    const o = (D.offsets[t] + i) * ST_MAT;
    if (D.mats[o] === 0 && D.mats[o + 5] === 0 && D.mats[o + 10] === 0) return;
    const amp = Math.max(0.04, Math.min(0.35, strength));
    for (const w of this.wobbles) {
      if (w.c === c && w.t === t && w.i === i && w.data === D) {
        w.age = 0;
        w.amp = Math.max(w.amp * Math.exp((-4 * w.age) / w.dur), amp);
        return;
      }
    }
    if (this.wobbles.length >= cap) return;
    const base = new Float32Array(16);
    base.set(D.mats.subarray(o, o + 16));
    this.wobbles.push({ c, data: D, t, i, age: 0, dur: Math.max(0.1, CONFIG.terrain.scatter.colliders.wobble), amp, base });
  }

  // T4 hook (B18): the jelly wobble: standing instances of type t within radius of a LOCAL point jiggle (strength fades
  // with distance, ≤ max new, ≤ 64 wobbling at once). Returns how many started.
  wobbleNear(t: number, center: THREE.Vector3, radius: number, strength: number, max: number, offX: number, offZ: number): number {
    if (!(radius > 0) || t < 0) return 0;
    const ax = center.x + offX, az = center.z + offZ;
    const c0 = Math.floor((ax - radius) / CH), c1 = Math.floor((ax + radius) / CH);
    const r0 = Math.floor((az - radius) / CH), r1 = Math.floor((az + radius) / CH);
    let n = 0;
    for (let cz = r0; cz <= r1 && n < max; cz++) {
      for (let cx = c0; cx <= c1 && n < max; cx++) {
        const D = this.chunks.get(ck(cx, cz))?.data;
        if (!D || t >= D.counts.length) continue;
        const cnt: number = D.counts[t];
        const off: number = D.offsets[t];
        for (let i = 0; i < cnt && n < max; i++) {
          const o = (off + i) * ST_MAT;
          const d = len2(cx * CH + D.mats[o + 12] - ax, cz * CH + D.mats[o + 14] - az);
          if (d > radius || this.broken.has(cx + ',' + cz + ',' + t + ',' + i)) continue;
          this.wobbleInstance(cx, cz, t, i, strength * (1 - d / radius) + 0.04, 64);
          n++;
        }
      }
    }
    return n;
  }

  /** Put a wobbling instance back to its rest matrix (before it breaks). */
  private unwobble(c: SChunk, t: number, i: number): void {
    for (let k = 0; k < this.wobbles.length; k++) {
      const w = this.wobbles[k];
      if (w.c !== c || w.t !== t || w.i !== i) continue;
      if (c.data === w.data) w.data.mats.set(w.base, (w.data.offsets[t] + i) * ST_MAT);
      this.wobbles.splice(k, 1);
      return;
    }
  }

  private updateWobbles(dt: number): void {
    for (let k = this.wobbles.length - 1; k >= 0; k--) {
      const w = this.wobbles[k];
      w.age += dt;
      const D = w.data;
      const done = w.age >= w.dur;
      if (w.c.data === D) {
        const o = (D.offsets[w.t] + w.i) * ST_MAT;
        const M2 = D.mats;
        const b = w.base;
        const u = done ? 0 : w.amp * Math.exp((-4 * w.age) / w.dur) * Math.sin(w.age * 26);
        const ky = 1 - u;
        const kx = 1 + 0.5 * u;
        M2[o] = b[0] * kx;
        M2[o + 1] = b[1] * kx;
        M2[o + 2] = b[2] * kx;
        M2[o + 4] = b[4] * ky;
        M2[o + 5] = b[5] * ky;
        M2[o + 6] = b[6] * ky;
        M2[o + 8] = b[8] * kx;
        M2[o + 9] = b[9] * kx;
        M2[o + 10] = b[10] * kx;
        if (ST_IS_STRUCTURE[w.t]) this.structSet(w.c, w.t, w.i, this.offX, this.offZ);
        else this.dirtyType(w.t);
      }
      if (done) this.wobbles.splice(k, 1);
    }
  }

  /**
   * Drive-through breaks: a body sweeping low at `speed` m/s (LOCAL point, horizontal `vel`) bursts the fences,
   * bushes and hay bales within radius (they have no collider). Returns the count.
   */
  touchBreak(center: THREE.Vector3, radius: number, speed: number, vel: THREE.Vector3, offX: number, offZ: number): number {
    if (!TOUCH_TYPES.length || !(radius > 0)) return 0;
    const ax = center.x + offX, az = center.z + offZ;
    const c0 = Math.floor((ax - radius - 40) / CH), c1 = Math.floor((ax + radius + 40) / CH);
    const r0 = Math.floor((az - radius - 40) / CH), r1 = Math.floor((az + radius + 40) / CH);
    let n = 0;
    this.fxBursts = 0;
    this.fxDusts = 0;
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const c = this.chunks.get(ck(cx, cz));
        const D = c?.data;
        if (!c || !D) continue;
        for (const t of TOUCH_TYPES) {
          const cnt: number = D.counts[t];
          if (!cnt) continue;
          const off: number = D.offsets[t];
          const M2 = D.mats;
          let touched = false;
          for (let i = 0; i < cnt; i++) {
            const o = (off + i) * ST_MAT;
            if (M2[o] === 0 && M2[o + 5] === 0 && M2[o + 10] === 0) continue;
            const px = cx * CH + M2[o + 12] - ax;
            const pz = cz * CH + M2[o + 14] - az;
            let d: number;
            let r = radius;
            if (t === ST.fence) {
              // distance to the span (start p, chord M[0], M[2])
              const sx = M2[o], sz = M2[o + 2];
              const l2 = sx * sx + sz * sz;
              let u = l2 > 1e-6 ? -(px * sx + pz * sz) / l2 : 0;
              u = u < 0 ? 0 : u > 1 ? 1 : u;
              d = len2(px + sx * u, pz + sz * u);
            } else {
              d = Math.sqrt(px * px + pz * pz);
              r += 0.6 * (len2(M2[o], M2[o + 2]) || 1);
            }
            if (d > r) continue;
            if (this.breakOne(c, t, i, 'impact', speed, vel, d, r, offX, offZ)) {
              touched = true;
              n++;
            }
          }
          if (touched) this.dirtyType(t);
        }
      }
    }
    if (n) this.stats.broken = this.broken.size;
    return n;
  }

  /** A collider was hit hard enough: break that one instance (push = the hitter's direction, energy = speed). */
  breakInstance(cx: number, cz: number, t: number, i: number, energy: number, push: THREE.Vector3, offX: number, offZ: number): boolean {
    const c = this.chunks.get(ck(cx, cz));
    if (!c?.data) return false;
    this.fxBursts = 0;
    this.fxDusts = 0;
    const ok = this.breakOne(c, t, i, 'impact', energy, push, 0, 1, offX, offZ);
    if (ok) {
      this.dirtyType(t);
      this.stats.broken = this.broken.size;
    }
    return ok;
  }

  // T5 hook (S11): power lines / wind turbines hide one instance (persistent GONE key, no FX: the power feature stages
  // the fall) and bring a set of keys back (`power reset`: the chunk regenerates without them).
  hideInstance(cx: number, cz: number, t: number, i: number): boolean {
    const c = this.chunks.get(ck(cx, cz));
    const D = c?.data;
    if (!c || !D || t >= D.counts.length || i >= D.counts[t]) return false;
    const o = (D.offsets[t] + i) * ST_MAT;
    if (D.mats[o] === 0 && D.mats[o + 5] === 0 && D.mats[o + 10] === 0) return false;
    this.broken.set(cx + ',' + cz + ',' + t + ',' + i, GONE);
    for (let e = 0; e < 11; e++) D.mats[o + e] = 0;
    if (ST_IS_STRUCTURE[t]) this.structDelete(c, t, i);
    this.onGone?.(cx, cz, t, i);
    this.dirtyType(t);
    this.stats.broken = this.broken.size;
    return true;
  }
  unhideKeys(keys: readonly string[]): void {
    for (const k of keys) {
      if (!this.broken.delete(k)) continue;
      const p = k.split(',');
      const c = this.chunks.get(ck(+p[0], +p[1]));
      if (!c?.data) continue;
      if (c.structIds) this.removeStructures(c);
      c.data = null; // regenerates (the remaining broken keys are re-applied)
      c.models = null;
      c.mcode = null;
      c.mask = 0;
    }
    for (const b of this.buckets) b.dirty = true;
    for (const b of this.modelBuckets) b.dirty = true;
    this.stats.broken = this.broken.size;
  }

  /** Scatter data of a chunk (ScatterColliders reads it; null when not generated). */
  dataAt(cx: number, cz: number): ScatterData | null {
    return this.chunks.get(ck(cx, cz))?.data ?? null;
  }

  /** Rank threshold of a type's drawn instances near the camera (trees / biome models: quality density). */
  keepOf(t: number): number {
    return t === ST.pine || t === ST.round || t === ST.bush || t >= ST_COUNT ? this.density : 2;
  }

  /**
   * F05 lightning (T4 ask): the tallest STANDING tree (pine / round, drawn at the current quality and distance band)
   * whose base lies within `radius` (horizontal) of a LOCAL point. Writes its base (LOCAL, on the ground) to out and
   * returns its height above the base (m); 0 = none (out untouched). `distWeight` > 0 ranks by
   * height − distWeight · distance instead (StormStrike's targeting score uses 0.5). Read-only: nothing falls.
   */
  treesNear(center: THREE.Vector3, radius: number, out: THREE.Vector3, offX: number, offZ: number, distWeight = 0): number {
    if (!(radius > 0)) return 0;
    const ax = center.x + offX, az = center.z + offZ;
    const r2 = radius * radius;
    const c0 = Math.floor((ax - radius) / CH), c1 = Math.floor((ax + radius) / CH);
    const r0 = Math.floor((az - radius) / CH), r1 = Math.floor((az + radius) / CH);
    let bestH = 0;
    let bestS = -Infinity;
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const c = this.chunks.get(ck(cx, cz));
        if (!c || !c.data || c.band >= 3) continue; // not generated / beyond tree range: nothing drawn there
        // the chunk square vs the circle
        const qx = Math.max(cx * CH, Math.min(ax, cx * CH + CH)) - ax;
        const qz = Math.max(cz * CH, Math.min(az, cz * CH + CH)) - az;
        if (qx * qx + qz * qz > r2) continue;
        const D = c.data;
        const M2 = D.mats;
        const keep = this.density * (c.band === 2 ? 0.5 : 1); // = the bucket rebuild's prefix (far band: half density)
        for (let t = 0; t < 2; t++) {
          const type = t === 0 ? ST.pine : ST.round;
          const cnt = D.counts[type];
          const off = D.offsets[type];
          const H = TREE_H[t];
          for (let i = 0; i < cnt; i++) {
            if (D.ranks[off + i] >= keep) break; // ranks ascend within a type: the rest are not drawn
            const o = (off + i) * ST_MAT;
            const sy = M2[o + 5];
            if (sy === 0) continue; // felled
            const dx = cx * CH + M2[o + 12] - ax, dz = cz * CH + M2[o + 14] - az;
            const dd = dx * dx + dz * dz;
            if (dd > r2) continue;
            const h = H * sy;
            const s = distWeight > 0 ? h - distWeight * Math.sqrt(dd) : h;
            if (s <= bestS) continue;
            bestS = s;
            bestH = h;
            out.set(center.x + dx, M2[o + 13], center.z + dz);
          }
        }
      }
    }
    return bestH;
  }

  private addFallen(type: 0 | 1, x: number, y: number, z: number, m: THREE.Matrix4, vel: THREE.Vector3, len: number, speed: number, r = 1, g = 1, b = 1): void {
    const list = this.fallen[type];
    const max = CONFIG.terrain.scatter.fallenMax;
    const f: Fallen = list.length >= max ? list.shift()! : { type, x: 0, y: 0, z: 0, basis: new THREE.Matrix4(), axis: new THREE.Vector3(), ang: 0, vel: 0, len: 1, rest: false, r: 1, g: 1, b: 1 };
    f.r = r;
    f.g = g;
    f.b = b;
    this.fallenTintDirty = true; // a full ring buffer shifts every index: rewrite all tints
    f.x = x;
    f.y = y;
    f.z = z;
    f.basis.copy(m).setPosition(0, 0, 0);
    // falls the way it was pushed: rotate about the horizontal axis perpendicular to the push
    _ax.set(vel.x, 0, vel.z);
    if (_ax.lengthSq() < 1e-4) _ax.set(1, 0, 0);
    _ax.normalize();
    f.axis.set(_ax.z, 0, -_ax.x); // up x push
    f.ang = 0.04;
    f.vel = Math.min(2.2, 0.3 + (speed / Math.max(4, len)) * 0.35);
    f.len = Math.max(2, len);
    f.rest = false;
    list.push(f);
    this.fallenDirty = true;
  }

  /**
   * W03: a thing toppling (mode 0) or melting (mode 1), in its type's lazily created pool. W03-b: structures and legacy
   * types too; `keepOffset`: m's translation is an offset from the pivot (x, y, z) (a turbine's rotor falls about the
   * tower base).
   */
  private addAnim(type: number, mode: 0 | 1, x: number, y: number, z: number, m: THREE.Matrix4, push: THREE.Vector3, len: number, speed: number, r: number, g: number, b: number, keepOffset = false): void {
    let P = this.anims.get(type);
    if (!P) {
      const src = this.animSource(type);
      if (!src) return; // never drawn: nothing to animate
      const max = CONFIG.terrain.scatter.fallenMax;
      const mesh = new THREE.InstancedMesh(src.geo, src.mat, max);
      mesh.name = `terrain.anim.${MODEL_KEYS[type]}`;
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(max * 3).fill(1), 3);
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      mesh.receiveShadow = true;
      this.group.add(mesh);
      P = { mesh, list: [], tints: true, lt: LEAF_TINT[type] ? -1 : 1 };
      this.anims.set(type, P);
    }
    const max = CONFIG.terrain.scatter.fallenMax;
    const f: Anim = P.list.length >= max ? P.list.shift()! : { mode, x: 0, y: 0, z: 0, basis: new THREE.Matrix4(), axis: new THREE.Vector3(), ang: 0, vel: 0, len: 1, rest: false, t: 0, r: 1, g: 1, b: 1 };
    f.mode = mode;
    f.x = x;
    f.y = y;
    f.z = z;
    f.basis.copy(m);
    if (!keepOffset) f.basis.setPosition(0, 0, 0);
    _ax.set(push.x, 0, push.z);
    if (_ax.lengthSq() < 1e-4) _ax.set(1, 0, 0);
    _ax.normalize();
    f.axis.set(_ax.z, 0, -_ax.x);
    f.ang = 0.04;
    f.vel = Math.min(2.2, 0.3 + (speed / Math.max(4, len)) * 0.35);
    f.len = Math.max(2, Math.min(40, len));
    f.rest = false;
    f.t = 0;
    f.r = mode === 1 ? Math.min(2.2, r * 1.6 + 0.5) : r;
    f.g = mode === 1 ? Math.min(1.4, g * 1.1 + 0.2) : g;
    f.b = mode === 1 ? b * 0.8 : b;
    P.list.push(f);
    P.tints = true;
    this.animDirty = true;
  }

  /** Geometry + material of a type's anim pool: its near bucket, a legacy bucket, or a geometry built for it (≤ 2 ms). */
  private animSource(t: number): { geo: THREE.BufferGeometry; mat: THREE.Material } | null {
    const near = this.models[t]?.[0];
    if (near) return { geo: near.mesh.geometry, mat: near.mesh.material as THREE.Material };
    if (t < ST_COUNT && !ST_IS_STRUCTURE[t]) {
      for (const b of this.buckets) if (b.type === t && b.band <= 0) return { geo: b.mesh.geometry, mat: b.mesh.material as THREE.Material };
      return null;
    }
    let g = this.animGeo.get(t);
    if (!g) {
      try {
        const make = LEGACY_GEO[t];
        if (make) g = make();
        else {
          const r = MODEL_RECIPES[t];
          if (!r) return null;
          g = buildRecipe(r, 0, MODEL_KEYS[t]).geometry;
        }
      } catch (err) {
        console.warn(`[terrain] anim geometry of ${MODEL_KEYS[t]} failed`, err);
        return null;
      }
      this.animGeo.set(t, g);
    }
    return { geo: g, mat: this.mats.solid };
  }

  /** Falling trees: a rigid rod tipping over its base (angular accel = 1.5 g / L * sin angle), resting on its crown. */
  updateFallen(dt: number): void {
    this.updateAnims(dt);
    if (this.wobbles.length) this.updateWobbles(dt);
    const ff = CONFIG.terrain.scatter.fallbackFires;
    this.fireTokens = Math.min(ff, this.fireTokens + dt * ff);
    let any = this.fallenDirty;
    for (const list of this.fallen) {
      for (const f of list) {
        if (f.rest) continue;
        f.vel += ((1.5 * 9.81) / f.len) * Math.sin(f.ang) * dt;
        f.ang += f.vel * dt;
        if (f.ang >= 1.47) {
          f.ang = 1.47;
          if (f.vel > 0.6) f.vel *= -0.18; // a small bounce on the crown
          else f.rest = true;
        }
        any = true;
      }
    }
    if (!any) return;
    this.fallenDirty = false;
    const tints = this.fallenTintDirty;
    this.fallenTintDirty = false;
    for (let t = 0; t < 2; t++) {
      const mesh = this.fallenMesh[t];
      const list = this.fallen[t];
      const col = mesh.instanceColor!.array as Float32Array;
      for (let i = 0; i < list.length; i++) {
        const f = list[i];
        _q.setFromAxisAngle(f.axis, f.ang);
        _m.makeRotationFromQuaternion(_q).multiply(f.basis);
        _m.elements[12] = f.x;
        _m.elements[13] = f.y;
        _m.elements[14] = f.z;
        mesh.setMatrixAt(i, _m);
        if (tints) {
          col[i * 3] = f.r;
          col[i * 3 + 1] = f.g;
          col[i * 3 + 2] = f.b;
        }
      }
      mesh.count = list.length;
      mesh.instanceMatrix.needsUpdate = true;
      if (tints) mesh.instanceColor!.needsUpdate = true;
    }
  }

  /** W03: toppling / melting biome models. */
  private updateAnims(dt: number): void {
    if (!this.anims.size) return;
    const melt = CONFIG.terrain.biomes.meltSpeed;
    let any = this.animDirty;
    this.animDirty = false;
    for (const P of this.anims.values()) {
      const lt = P.lt;
      let moved = P.tints;
      const list = P.list;
      for (let i = list.length - 1; i >= 0; i--) {
        const f = list[i];
        if (f.rest) continue;
        moved = true;
        if (f.mode === 0) {
          f.vel += ((1.5 * 9.81) / f.len) * Math.sin(f.ang) * dt;
          f.ang += f.vel * dt;
          if (f.ang >= 1.47) {
            f.ang = 1.47;
            if (f.vel > 0.6) f.vel *= -0.18;
            else f.rest = true;
          }
        } else {
          f.t += dt;
          f.y -= melt * dt;
          if (f.t * melt > f.len + 1) {
            list.splice(i, 1); // sunk out of sight
            P.tints = true;
          }
        }
      }
      if (!moved) continue;
      any = true;
      const mesh = P.mesh;
      const col = mesh.instanceColor!.array as Float32Array;
      for (let i = 0; i < list.length; i++) {
        const f = list[i];
        if (f.mode === 0) {
          _q.setFromAxisAngle(f.axis, f.ang);
          _m.makeRotationFromQuaternion(_q).multiply(f.basis);
        } else _m.copy(f.basis);
        // the basis' own translation (an offset from the pivot, usually 0) turns with it
        _m.elements[12] += f.x;
        _m.elements[13] += f.y;
        _m.elements[14] += f.z;
        mesh.setMatrixAt(i, _m);
        if (P.tints) {
          col[i * 3] = lt < 0 ? -Math.max(0.001, f.r) : f.r;
          col[i * 3 + 1] = f.g * lt;
          col[i * 3 + 2] = f.b * lt;
        }
      }
      mesh.count = list.length;
      mesh.instanceMatrix.needsUpdate = true;
      if (P.tints) mesh.instanceColor!.needsUpdate = true;
      P.tints = false;
    }
    void any;
  }

  applyQuality(): void {
    const q = this.ctx.quality.current as typeof this.ctx.quality.current & { treeDensity?: number };
    const d = q.treeDensity ?? 0.75;
    const sh = q.shadows && CONFIG.terrain.scatter.castShadows;
    if (d !== this.density || sh !== this.shadows) {
      this.density = d;
      this.shadows = sh;
      for (const b of this.buckets) b.dirty = true;
      for (const b of this.modelBuckets) b.dirty = true;
    }
    this.buckets[0].mesh.castShadow = sh;
    this.buckets[3].mesh.castShadow = sh;
    this.structures.castShadow = sh;
    for (const b of this.modelBuckets) b.mesh.castShadow = sh && b.band <= 0 && (MODEL_RULE[b.type]?.shadow ?? b.band === 0);
  }

  private radius(): number {
    const lvl = this.ctx.quality.level;
    const R = CONFIG.terrain.scatter.radius;
    const r = lvl === 'low' ? R.low : lvl === 'high' ? R.high : R.medium;
    return this.ctx.quality.isMobile ? r * CONFIG.terrain.mobile.scatterRadiusMul : r; // Z07-b phone far-LOD step
  }

  /** Z07-b: tree LOD band edges (phones switch to low / impostor trees sooner). */
  private bandMul(): number {
    return this.ctx.quality.isMobile ? CONFIG.terrain.mobile.scatterBandMul : 1;
  }

  /** W03: draw radius of a biome model (quality-scaled). */
  private modelRadius(t: number): number {
    if (this.ctx.quality.level !== 'low') return MODEL_RADIUS[t];
    const lr = MODEL_RECIPES[t]?.lowRadius; // B03: ferns are not drawn on low
    return lr !== undefined ? lr : MODEL_RADIUS[t] * CONFIG.terrain.biomes.lowRadiusMul;
  }

  /** W03: a chunk's membership code for a biome model: 0 / 1 / 2 LOD band, 3 out of range. */
  private code(t: number, d: number): number {
    if (d > this.modelRadius(t)) return 3;
    const S = CONFIG.terrain.scatter;
    const k = this.bandMul();
    return d < S.lod0 * k ? 0 : d < S.lod1 * k ? 1 : 2;
  }

  /** cam* ABSOLUTE; groundY = ground under the camera. */
  update(camX: number, camY: number, camZ: number, groundY: number, offX: number, offZ: number, deadline: number): void {
    this.frame++;
    this.offX = offX;
    this.offZ = offZ;
    const S = CONFIG.terrain.scatter;
    const R = this.radius();
    const dy = Math.max(0, camY - groundY - 30);
    // request scatter chunks (every frame — the pool drops what's no longer wanted)
    const reqR = R + 96;
    const c0 = Math.floor((camX - reqR) / CH);
    const c1 = Math.floor((camX + reqR) / CH);
    const r0 = Math.floor((camZ - reqR) / CH);
    const r1 = Math.floor((camZ + reqR) / CH);
    const structR = Math.max(S.structureRadius, reqR);
    const gen = CONFIG.terrain.biomes.genVersion;
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const dx = cx * CH + CH / 2 - camX;
        const dz = cz * CH + CH / 2 - camZ;
        const d2 = Math.sqrt(dx * dx + dz * dz);
        if (d2 > reqR && d2 > structR) continue;
        let c = this.chunks.get(ck(cx, cz));
        if (!c) {
          c = { cx, cz, data: null, band: 3, dist: 1e9, mask: 0, structIds: null, structKeys: null, breakTypes: null, lastWanted: 0, lastUsed: 0, models: null, mcode: null, gen };
          this.chunks.set(ck(cx, cz), c);
        }
        c.lastWanted = this.frame;
        // W03 reality wave: a chunk of an older generation is regenerated once the front has passed its centre
        if (!c.data || needsRegen(c.gen, cx * CH + CH / 2, cz * CH + CH / 2)) this.pool.wantJob(genKey(KEY_SCATTER + ck(cx, cz), gen), 80 + d2 * 1.1 + dy, 'scatter', cx, cz);
      }
    }
    // re-evaluate bands when the camera moved enough
    const moved = len2(camX - this.lastEvalX, camZ - this.lastEvalZ) > 10 || Math.abs(camY - this.lastEvalY) > 15;
    if (moved) {
      this.lastEvalX = camX;
      this.lastEvalZ = camZ;
      this.lastEvalY = camY;
      for (const c of this.chunks.values()) this.evalChunk(c, camX, camZ, dy, R, offX, offZ);
      this.fresh.length = 0;
    } else if (this.fresh.length) {
      for (const c of this.fresh) this.evalChunk(c, camX, camZ, dy, R, offX, offZ);
      this.fresh.length = 0;
    }
    // structures entering range: a couple of chunks per frame (smooth frame times)
    let adds = 0;
    while (this.structQueue.length && adds < (this.unlimited ? 1e9 : 2)) {
      const c = this.structQueue.shift()!;
      if (c.structIds || !c.data || !(c.mask & BIT(9))) continue;
      this.addStructures(c, offX, offZ);
      adds++;
    }
    // W03: lazy model builds (≤ buildsPerFrame) + prewarm of the biome ahead + reality-wave pops
    this.prewarm(camX, camY, camZ);
    if (this.pops.length) this.popSome(offX, offZ);
    let builds = 0;
    const maxBuilds = this.unlimited ? 1e9 : CONFIG.terrain.biomes.buildsPerFrame;
    while (this.buildQueue.length && builds < maxBuilds) {
      const t = this.buildQueue.shift()!;
      this.buildModel(t);
      builds++;
    }
    // rebuild ONE dirty bucket per frame (near buckets first; mid/far ones throttled), more only within the budget
    let did = 0;
    for (let i = 0; i < this.buckets.length; i++) {
      const b = this.buckets[i];
      if (!b.dirty) continue;
      const minGap = b.band === 2 ? 24 : b.band === 1 ? 6 : 0;
      if (!this.unlimited && this.frame - b.lastBuilt < minGap) continue;
      if (did > 0 && (performance.now() > deadline || b.band >= 1)) break;
      this.rebuild(b, offX, offZ);
      b.lastBuilt = this.frame;
      did++;
      if (!this.unlimited && b.mesh.count > 1500) break;
    }
    // W03 model buckets: same policy, after the legacy ones
    for (let i = 0; i < this.modelBuckets.length && (did === 0 || performance.now() < deadline || this.unlimited); i++) {
      const b = this.modelBuckets[i];
      if (!b.dirty) continue;
      const minGap = b.band === 2 ? 24 : b.band === 1 ? 6 : 0;
      if (!this.unlimited && this.frame - b.lastBuilt < minGap) continue;
      if (did > 0 && b.band >= 1 && !this.unlimited) break;
      this.rebuildModel(b, offX, offZ);
      b.lastBuilt = this.frame;
      did++;
    }
    // forget far chunks (LRU), every 30 frames
    if (this.frame % 30 === 0 && this.chunks.size > CONFIG.terrain.cacheScatter) {
      const list = [...this.chunks.values()].filter((c) => c.lastWanted !== this.frame && !c.structIds);
      list.sort((a, b) => a.lastUsed - b.lastUsed);
      const n = this.chunks.size - CONFIG.terrain.cacheScatter;
      for (let i = 0; i < n && i < list.length; i++) {
        const c = list[i];
        if (c.mask) for (let k = 0; k < this.buckets.length; k++) if (c.mask & BIT(k)) this.buckets[k].dirty = true;
        if (c.models && c.mcode) for (let k = 0; k < c.models.length; k++) if (c.mcode[k] < 3) this.dirtyModel(c.models[k]);
        this.chunks.delete(ck(c.cx, c.cz));
      }
    }
    let inst = 0;
    let tris = 0;
    for (let i = 0; i < this.buckets.length; i++) {
      inst += this.buckets[i].mesh.count;
      tris += this.buckets[i].mesh.count * this.triCounts[i];
    }
    let minst = 0;
    for (const b of this.modelBuckets) {
      minst += b.mesh.count;
      tris += b.mesh.count * b.tris;
    }
    this.stats.instances = inst + minst;
    this.stats.modelInstances = minst;
    this.stats.tris = tris;
    this.stats.chunks = this.chunks.size;
    this.stats.modelBuckets = this.modelBuckets.length;
  }

  onScatter(data: ScatterData, key = -1): void {
    const c = this.chunks.get(ck(data.cx, data.cz));
    if (!c) return;
    const cur = CONFIG.terrain.biomes.genVersion;
    const gen = key >= 0 ? genOf(key, cur) : cur;
    if (c.data && gen < c.gen) return; // an older generation never replaces a newer one
    // trees broken by planes stay broken when a chunk is generated again (same generation only)
    if (this.broken.size && gen === cur) {
      const pre = data.cx + ',' + data.cz + ',';
      for (const [k, st] of this.broken) {
        if (!k.startsWith(pre)) continue;
        const parts = k.split(',').map(Number);
        const t = parts[2];
        if (t >= data.counts.length || parts[3] >= data.counts[t]) continue;
        const o = (data.offsets[t] + parts[3]) * ST_MAT;
        if (st === SQUASHED) {
          data.mats[o + 4] *= 0.25;
          data.mats[o + 5] *= 0.25;
          data.mats[o + 6] *= 0.25;
        } else if (st === BURNT) {
          const ci = (data.offsets[t] + parts[3]) * ST_COL;
          data.cols[ci] = ASH[t * 3];
          data.cols[ci + 1] = ASH[t * 3 + 1];
          data.cols[ci + 2] = ASH[t * 3 + 2];
        } else for (let e = 0; e < 11; e++) data.mats[o + e] = 0;
      }
    }
    const old = c.data;
    const replacing = !!old && c.gen !== gen;
    if (replacing) {
      // the reality wave: the old generation's things pop, its buckets lose them
      this.queuePops(c, old!);
      if (c.mask) for (let k = 0; k < this.buckets.length; k++) if (c.mask & BIT(k)) this.buckets[k].dirty = true;
      if (c.models && c.mcode) for (let k = 0; k < c.models.length; k++) if (c.mcode[k] < 3) this.dirtyModel(c.models[k]);
      if (c.structIds) this.removeStructures(c);
    }
    c.data = data;
    c.gen = gen;
    c.mask = 0;
    c.band = 3;
    // W03: biome models present here (non-structures get buckets; structures get BatchedMesh geometry)
    let models: number[] | null = null;
    for (let t = ST_COUNT; t < data.counts.length; t++) {
      if (!data.counts[t]) continue;
      if (!ST_IS_STRUCTURE[t]) (models ??= []).push(t);
      if (!this.models[t] && !this.queued[t]) {
        this.queued[t] = 1;
        this.buildQueue.push(t);
      }
    }
    c.models = models;
    c.mcode = models ? new Uint8Array(models.length).fill(3) : null;
    // W03-b: what can break here (the legacy trees go through blastLegacy / the fallen pools)
    let breakTypes: number[] | null = null;
    for (let t = 0; t < data.counts.length; t++) {
      if (!data.counts[t] || t === ST.pine || t === ST.round || breakOf(t) === 'none') continue;
      (breakTypes ??= []).push(t);
    }
    c.breakTypes = breakTypes;
    this.fresh.push(c); // evaluated individually next update (no full re-evaluation)
  }

  private evalChunk(c: SChunk, camX: number, camZ: number, dy: number, R: number, offX: number, offZ: number): void {
    const S = CONFIG.terrain.scatter;
    const dx = c.cx * CH + CH / 2 - camX;
    const dz = c.cz * CH + CH / 2 - camZ;
    const d2 = Math.sqrt(dx * dx + dz * dz);
    const d = Math.sqrt(d2 * d2 + dy * dy);
    c.dist = d;
    if (!c.data) return;
    c.lastUsed = this.frame;
    const k = this.bandMul();
    const band = d < S.lod0 * k ? 0 : d < S.lod1 * k ? 1 : d < R ? 2 : 3;
    let mask = 0;
    if (band < 3) {
      mask |= BIT(band) | BIT(3 + band);
    }
    if (d < S.bushRadius) mask |= BIT(6);
    if (d < S.lod1 * k + 60) mask |= BIT(7);
    if (d < S.fenceRadius) mask |= BIT(8);
    const inStruct = d2 < S.structureRadius;
    if (inStruct) mask |= BIT(9);
    // only mark buckets whose membership changed (and that this chunk actually has instances for)
    const changed = mask ^ c.mask;
    if (changed) {
      for (let k = 0; k < this.buckets.length; k++) {
        if (!(changed & BIT(k))) continue;
        if (c.data.counts[this.buckets[k].type] > 0) this.buckets[k].dirty = true;
      }
    }
    c.mask = mask;
    c.band = band;
    // W03 biome models: LOD band / range codes per present type
    if (c.models && c.mcode) {
      for (let k = 0; k < c.models.length; k++) {
        const code = this.code(c.models[k], d);
        if (code !== c.mcode[k]) {
          c.mcode[k] = code;
          this.dirtyModel(c.models[k]);
        }
      }
    }
    // structures enter / leave
    if (inStruct && !c.structIds) {
      if (!this.structQueue.includes(c)) this.structQueue.push(c);
    } else if (!inStruct && c.structIds) this.removeStructures(c);
  }

  private dirtyModel(t: number): void {
    const list = this.models[t];
    if (list) for (const b of list) b.dirty = true;
  }

  private rebuild(b: Bucket, offX: number, offZ: number): void {
    b.dirty = false;
    const bit = BIT(this.buckets.indexOf(b));
    const mesh = b.mesh;
    const mat = mesh.instanceMatrix.array as Float32Array;
    const col = mesh.instanceColor!.array as Float32Array;
    const isTree = b.type === ST.pine || b.type === ST.round || b.type === ST.bush;
    const keep = isTree ? this.density * b.density : 2;
    let n = 0;
    for (const c of this.chunks.values()) {
      if (!(c.mask & bit) || !c.data) continue;
      const D = c.data;
      const cnt = D.counts[b.type];
      if (!cnt) continue;
      const off = D.offsets[b.type];
      // ranks ascend within a type: keep a prefix (binary search)
      let m = cnt;
      if (keep < 1) {
        let lo = 0;
        let hi = cnt;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (D.ranks[off + mid] < keep) lo = mid + 1;
          else hi = mid;
        }
        m = lo;
      }
      if (n + m > b.cap) m = b.cap - n;
      if (m <= 0) continue;
      mat.set(D.mats.subarray(off * ST_MAT, (off + m) * ST_MAT), n * 16);
      col.set(D.cols.subarray(off * ST_COL, (off + m) * ST_COL), n * 3);
      const tx = c.cx * CH - offX;
      const tz = c.cz * CH - offZ;
      for (let i = n * 16, e = (n + m) * 16; i < e; i += 16) {
        mat[i + 12] += tx;
        mat[i + 14] += tz;
      }
      n += m;
      if (n >= b.cap) break;
    }
    mesh.count = n;
    mesh.position.set(0, 0, 0);
    setUpdateRange(mesh.instanceMatrix, Math.max(1, n) * 16);
    mesh.instanceMatrix.needsUpdate = true;
    setUpdateRange(mesh.instanceColor!, Math.max(1, n) * 3);
    mesh.instanceColor!.needsUpdate = true;
    this.stats.rebuilds++;
  }

  // ─────────────────────────────── W03 · biome model buckets ───────────────────────────────

  /** Build a biome model's buckets (3 LODs or one) or its structure geometry. ≤ ~2 ms. */
  private buildModel(t: number): void {
    this.queued[t] = 0;
    if (this.models[t]) return;
    const recipe = MODEL_RECIPES[t];
    const key = MODEL_KEYS[t];
    if (!recipe) {
      this.models[t] = [];
      return;
    }
    if (ST_IS_STRUCTURE[t]) {
      this.ensureStructGeom(t);
      this.models[t] = [];
      return;
    }
    const mats = this.mats;
    const mat = recipe.mat === 'foliage' ? mats.foliage : recipe.mat === 'rock' ? mats.rock : recipe.mat === 'glow' ? mats.glow : recipe.mat === 'glass' ? mats.glass : recipe.mat === 'rotor' ? mats.rotor : mats.solid;
    const B = CONFIG.terrain.biomes;
    const lods: (0 | 1 | 2)[] = recipe.lods === 3 ? [0, 1, 2] : [0];
    const list: MBucket[] = [];
    for (const lod of lods) {
      let built;
      try {
        built = buildRecipe(recipe, lod, key);
      } catch (err) {
        console.warn(`[terrain] model ${key} failed to build`, err);
        continue;
      }
      const band = recipe.lods === 3 ? lod : -1;
      if (band === 2) built.geometry.scale(1.28, 1.28, 1.28); // far impostors: bigger, half density (like the trees)
      const cap = B.capStart;
      const mesh = new THREE.InstancedMesh(built.geometry, mat, cap);
      mesh.name = `terrain.m.${key}${band >= 0 ? band : ''}`;
      mesh.count = 0;
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      mesh.receiveShadow = band <= 0;
      mesh.castShadow = this.shadows && band <= 0 && (MODEL_RULE[t]?.shadow ?? band === 0);
      this.group.add(mesh);
      const maxCap = band === 0 ? B.capMax.near : band === 1 ? B.capMax.mid : band === 2 ? B.capMax.far : B.capMax.single;
      list.push({ type: t, band, mesh, cap, maxCap, dirty: true, lastBuilt: -100, tris: built.tris, density: band === 2 ? 0.5 : 1 });
    }
    this.models[t] = list;
    this.modelBuckets.push(...list);
    this.stats.models++;
  }

  /** Grow a model bucket's instance buffers (dispose frees the old GPU buffers; same program). */
  private grow(b: MBucket, need: number): void {
    let cap = b.cap;
    while (cap < need && cap < b.maxCap) cap *= 2;
    cap = Math.min(cap, b.maxCap);
    if (cap <= b.cap) return;
    const mesh = b.mesh;
    mesh.dispose();
    mesh.instanceMatrix = new THREE.InstancedBufferAttribute(new Float32Array(cap * 16), 16);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    b.cap = cap;
  }

  private rebuildModel(b: MBucket, offX: number, offZ: number): void {
    b.dirty = false;
    const t = b.type;
    const keep = this.density * b.density;
    // count first (grow before copying)
    let need = 0;
    for (const c of this.chunks.values()) {
      if (!c.data || !c.models || !c.mcode) continue;
      const k = c.models.indexOf(t);
      if (k < 0 || !this.member(b, c.mcode[k])) continue;
      need += this.prefix(c.data, t, keep);
    }
    if (need > b.cap) this.grow(b, need);
    const mesh = b.mesh;
    const mat = mesh.instanceMatrix.array as Float32Array;
    const col = mesh.instanceColor!.array as Float32Array;
    let n = 0;
    for (const c of this.chunks.values()) {
      if (!c.data || !c.models || !c.mcode) continue;
      const k = c.models.indexOf(t);
      if (k < 0 || !this.member(b, c.mcode[k])) continue;
      const D = c.data;
      const off = D.offsets[t];
      let m = this.prefix(D, t, keep);
      if (n + m > b.cap) m = b.cap - n;
      if (m <= 0) continue;
      mat.set(D.mats.subarray(off * ST_MAT, (off + m) * ST_MAT), n * 16);
      col.set(D.cols.subarray(off * ST_COL, (off + m) * ST_COL), n * 3);
      if (LEAF_TINT[t]) negateTints(col, n, m);
      const tx = c.cx * CH - offX;
      const tz = c.cz * CH - offZ;
      for (let i = n * 16, e = (n + m) * 16; i < e; i += 16) {
        mat[i + 12] += tx;
        mat[i + 14] += tz;
      }
      n += m;
      if (n >= b.cap) break;
    }
    mesh.count = n;
    mesh.visible = n > 0;
    mesh.position.set(0, 0, 0);
    setUpdateRange(mesh.instanceMatrix, Math.max(1, n) * 16);
    mesh.instanceMatrix.needsUpdate = true;
    setUpdateRange(mesh.instanceColor!, Math.max(1, n) * 3);
    mesh.instanceColor!.needsUpdate = true;
    this.stats.rebuilds++;
  }

  private member(b: MBucket, code: number): boolean {
    if (code >= 3) return false;
    return b.band < 0 || b.band === code;
  }

  /** Instances of type t in D with rank < keep (ranks ascend within a type: binary search). */
  private prefix(D: ScatterData, t: number, keep: number): number {
    const cnt = D.counts[t];
    if (!cnt || keep >= 1) return cnt;
    const off = D.offsets[t];
    let lo = 0;
    let hi = cnt;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (D.ranks[off + mid] < keep) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Structure geometry of a biome model in the shared BatchedMesh (grows the vertex capacity when needed). */
  private ensureStructGeom(t: number): number {
    const have = this.structGeom.get(t);
    if (have !== undefined) return have;
    const recipe = MODEL_RECIPES[t];
    if (!recipe) return -1;
    try {
      const built = buildRecipe(recipe, 0, MODEL_KEYS[t]);
      const g = built.geometry;
      if (g.getAttribute('aGlow')) g.deleteAttribute('aGlow');
      const need = g.getAttribute('position').count;
      const S = this.structures as THREE.BatchedMesh & { unusedVertexCount: number; _maxVertexCount?: number };
      if (S.unusedVertexCount < need) {
        const max = (S._maxVertexCount ?? 0) + Math.max(need, 20000);
        this.structures.setGeometrySize(max, 0);
      }
      const id = this.structures.addGeometry(g);
      g.dispose();
      this.structGeom.set(t, id);
      return id;
    } catch (err) {
      console.warn(`[terrain] structure model ${MODEL_KEYS[t]} failed`, err);
      this.structGeom.set(t, -1);
      return -1;
    }
  }

  /** Prewarm: every few seconds, the biome ~3 km ahead of the camera gets its models built before it arrives. */
  private prewarm(camX: number, camY: number, camZ: number): void {
    if (MODEL_COUNT <= ST_COUNT) return;
    const B = CONFIG.terrain.biomes;
    const now = performance.now() / 1000;
    if (now - this.prewarmT < B.prewarmEvery) return;
    const dt = now - this.prewarmT;
    this.prewarmT = now;
    const p = this.prevCam;
    let ax = camX;
    let az = camZ;
    if (p.x === p.x && dt < 10) {
      const vx = camX - p.x;
      const vz = camZ - p.z;
      const l = len2(vx, vz);
      if (l > 5) {
        ax = camX + (vx / l) * B.prewarmAhead;
        az = camZ + (vz / l) * B.prewarmAhead;
      }
    }
    p.set(camX, camY, camZ);
    const region = (this.ctx.terrain as { regionAt?: (x: number, z: number) => { a: number; b: number; t: number; c: number; u: number } }).regionAt;
    const off = this.ctx.origin.offset;
    const here = region?.call(this.ctx.terrain, camX - off.x, camZ - off.z);
    if (here) this.queueBiome(here.a, here.b, here.t > 0, here.c, here.u > 0);
    const ahead = region?.call(this.ctx.terrain, ax - off.x, az - off.z);
    if (ahead) this.queueBiome(ahead.a, ahead.b, ahead.t > 0, ahead.c, ahead.u > 0);
  }

  /** Queue every model of these biomes (prewarm, `biome force`). */
  queueBiome(a: number, b = a, useB = false, c = a, useC = false): void {
    const add = (bi: number) => {
      for (const t of BIOME_MODELS[bi] ?? []) {
        if (this.models[t] || this.queued[t]) continue;
        this.queued[t] = 1;
        this.buildQueue.push(t);
      }
    };
    add(a);
    if (useB) add(b);
    if (useC) add(c);
  }

  /** W03 `biome models`: model keys with instances drawn now. */
  modelReport(): { key: string; instances: number; buckets: number; tris: number }[] {
    const out: { key: string; instances: number; buckets: number; tris: number }[] = [];
    for (let t = ST_COUNT; t < MODEL_COUNT; t++) {
      const list = this.models[t];
      if (!list) continue;
      let inst = 0;
      let tris = 0;
      for (const b of list) {
        inst += b.mesh.count;
        tris += b.mesh.count * b.tris;
      }
      out.push({ key: MODEL_KEYS[t], instances: inst, buckets: list.length, tris });
    }
    return out;
  }

  /** W03 reality wave: a new generation started (chunks of older ones regenerate as the front reaches them). */
  newGeneration(): void {
    this.broken.clear(); // broken indices belong to the old generation's instances
    this.stats.broken = 0;
    this.wobbles.length = 0;
  }

  /** Up to 10 things of a replaced chunk pop when the wave passes (spread over the chunk, live ones only). */
  private queuePops(c: SChunk, old: ScatterData): void {
    const total = old.ranks.length;
    if (!total) return;
    const picks = 10;
    const step = Math.max(1, Math.floor(total / picks));
    let t = 0;
    for (let i = step >> 1, n = 0; i < total && n < picks; i += step) {
      while (t < old.counts.length - 1 && i >= old.offsets[t] + old.counts[t]) t++;
      const o = i * ST_MAT;
      if (old.mats[o] === 0 && old.mats[o + 5] === 0) continue;
      if (t === ST.cable || t === ST.fence || t === ST.rotor) continue;
      const ci = i * ST_COL;
      this.pops.push({ x: c.cx * CH + old.mats[o + 12], y: old.mats[o + 13], z: c.cz * CH + old.mats[o + 14], t, r: old.cols[ci], g: old.cols[ci + 1], b: old.cols[ci + 2] });
      n++;
    }
    if (this.pops.length > 600) this.pops.splice(0, this.pops.length - 600);
  }

  /** A few pops per frame, each with its thing's own break FX (budgeted: debris bursts ≤ 3 per frame). */
  private popSome(offX: number, offZ: number): void {
    const B = CONFIG.terrain.biomes;
    const fx = this.ctx.fx;
    const dmg = this.ctx.damage;
    let bursts = 0;
    const n = Math.min(this.pops.length, B.wave.popsPerFrame);
    for (let k = 0; k < n; k++) {
      const p = this.pops.shift()!;
      const t = p.t;
      const h = t < ST_COUNT ? (t === ST.pine ? 9 : t === ST.round ? 7.5 : 3) : heightOf(t);
      _a.set(p.x - offX, p.y + h * 0.5, p.z - offZ);
      const col = colorHex(Math.min(1, p.r), Math.min(1, p.g), Math.min(1, p.b));
      const mode = t < ST_COUNT ? 'topple' : breakOf(t);
      if ((mode === 'shatter' || mode === 'pop') && bursts < 3) {
        bursts++;
        _v.set(0, 6, 0);
        if (dmg?.debris) dmg.debris.burst(_a, { count: mode === 'pop' ? 10 : 7, size: 0.4, look: lookOf(t), color: col, velocity: _v, speed: 8 });
        if (mode === 'shatter') fx.sparks(_a, _n, 0.7);
      } else {
        fx.dust(_a, 0.8 + h * 0.05, t === ST.pine || t === ST.round || t === ST.bush ? 0x6a9a58 : col);
        if (k % 3 === 0) fx.sparks(_a, _n, 0.4);
      }
    }
  }

  /** Forget every broken state (D01 restore): chunks regenerate fresh. */
  restoreAll(): void {
    this.wobbles.length = 0;
    if (!this.broken.size) return;
    this.broken.clear();
    for (const c of this.chunks.values()) {
      if (c.structIds) this.removeStructures(c);
      c.data = null;
      c.models = null;
      c.mcode = null;
      c.mask = 0;
    }
    for (const b of this.buckets) b.dirty = true;
    for (const b of this.modelBuckets) b.dirty = true;
    this.stats.broken = 0;
  }

  private addStructures(c: SChunk, offX: number, offZ: number): void {
    const D = c.data!;
    const ids: number[] = [];
    const keys: number[] = [];
    const tx = c.cx * CH - offX;
    const tz = c.cz * CH - offZ;
    for (let t = 0; t < D.counts.length; t++) {
      if (!ST_IS_STRUCTURE[t] || !D.counts[t]) continue;
      const g = t < ST_COUNT ? this.structGeom.get(t) : this.ensureStructGeom(t);
      if (g === undefined || g < 0) continue;
      for (let i = 0; i < D.counts[t]; i++) {
        const ii = D.offsets[t] + i;
        if (D.mats[ii * ST_MAT] === 0 && D.mats[ii * ST_MAT + 5] === 0) continue; // broken
        let id: number;
        try {
          id = this.structures.addInstance(g);
        } catch {
          break; // full
        }
        _m.fromArray(D.mats, ii * ST_MAT);
        _m.elements[12] += tx;
        _m.elements[14] += tz;
        this.structures.setMatrixAt(id, _m);
        this.structures.setColorAt(id, _c.setRGB(D.cols[ii * ST_COL], D.cols[ii * ST_COL + 1], D.cols[ii * ST_COL + 2]));
        ids.push(id);
        keys.push(ik(t, i));
      }
    }
    c.structIds = ids;
    c.structKeys = keys;
    this.stats.structures += ids.length;
  }

  private removeStructures(c: SChunk): void {
    for (const id of c.structIds!) this.structures.deleteInstance(id);
    this.stats.structures -= c.structIds!.length;
    c.structIds = null;
    c.structKeys = null;
  }

  onOriginShift(dx: number, dz: number): void {
    this.offX += dx;
    this.offZ += dz;
    // structures: rebase instance matrices; instanced buckets: core shifted their position, rebuilt lazily
    for (const c of this.chunks.values()) {
      if (!c.structIds) continue;
      for (const id of c.structIds) {
        this.structures.getMatrixAt(id, _m);
        _m.elements[12] -= dx;
        _m.elements[14] -= dz;
        this.structures.setMatrixAt(id, _m);
      }
    }
    for (const b of this.buckets) {
      b.mesh.position.x -= dx;
      b.mesh.position.z -= dz;
      b.dirty = true;
    }
    for (const b of this.modelBuckets) {
      b.mesh.position.x -= dx;
      b.mesh.position.z -= dz;
      b.dirty = true;
    }
    for (const list of this.fallen)
      for (const f of list) {
        f.x -= dx;
        f.z -= dz;
      }
    this.fallenDirty = true;
    for (const P of this.anims.values()) {
      for (const f of P.list) {
        f.x -= dx;
        f.z -= dz;
      }
      P.tints = true;
    }
    this.animDirty = true;
  }

  dispose(): void {
    for (const b of this.buckets) {
      b.mesh.geometry.dispose();
      b.mesh.dispose();
    }
    for (const b of this.modelBuckets) {
      b.mesh.geometry.dispose();
      b.mesh.dispose();
    }
    for (const P of this.anims.values()) P.mesh.dispose(); // geometry shared with the near bucket / animGeo
    for (const g of this.animGeo.values()) g.dispose();
    this.animGeo.clear();
    for (const w of this.warm) (w as THREE.InstancedMesh).geometry.dispose();
    for (const m of this.fallenMesh) {
      m.geometry.dispose();
      m.dispose();
    }
    this.structures.dispose();
  }
}

/** D01 kinds that heat (char toppled things, melt, light houses). */
/** B03: leaf-tint instances go to the GPU negated (the foliage shader's flag; red kept < 0 even for a 0 tint). */
function negateTints(col: Float32Array, start: number, count: number): void {
  for (let i = start * 3, e = (start + count) * 3; i < e; i += 3) {
    col[i] = -Math.max(0.001, col[i]);
    col[i + 1] = -col[i + 1];
    col[i + 2] = -col[i + 2];
  }
}

function isHot(kind: string): boolean {
  return kind === 'fire' || kind === 'lava' || kind === 'explosion' || kind === 'beam' || kind === 'electric';
}

/** Can a damage kind break this mode at all? (fire chars instead of felling: breakOne turns squash / topple into burn) */
function canBreak(mode: BreakMode, kind: string, hot: boolean): boolean {
  if (mode === 'none') return false;
  if (kind === 'fire') return mode === 'burn' || mode === 'melt' || mode === 'squash' || mode === 'topple';
  if ((mode === 'burn' || mode === 'melt') && !hot && kind !== 'impact' && kind !== 'crush') return false;
  if (mode === 'topple' && kind === 'bullet') return false;
  return true;
}

/** Things fire can char in place (D05's charTrees): trees, palms, bushes, foliage biome models. */
function charrable(t: number): boolean {
  return t === ST.pine || t === ST.round || t === ST.palm || t === ST.bush || (t >= ST_COUNT && (MODEL_RECIPES[t]?.mat === 'foliage' || !!MODEL_RECIPES[t]?.tree));
}

/** 0xRRGGBB × an instance tint (0..1+) → 0xRRGGBB. */
function mulHex(hex: number, r: number, g: number, b: number): number {
  const R = Math.max(0, Math.min(255, Math.round(((hex >> 16) & 255) * r)));
  const G2 = Math.max(0, Math.min(255, Math.round(((hex >> 8) & 255) * g)));
  const B2 = Math.max(0, Math.min(255, Math.round((hex & 255) * b)));
  return (R << 16) | (G2 << 8) | B2;
}

/** 0..1 (or HDR) tint → 0xRRGGBB. */
function colorHex(r: number, g: number, b: number): number {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));
  return (c(r) << 16) | (c(g) << 8) | c(b);
}
