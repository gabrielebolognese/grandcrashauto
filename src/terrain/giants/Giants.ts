import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, groups, RAPIER as R } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { DamageHit, DamageMaterial, DestructibleHandle } from '../../features/damage/types';
import type { LinkDef, SegmentDef, StructureHandle } from '../../features/collapse/types';
import type { GameContext } from '../../game/contracts';
import { createGiantDepthMaterial, createGiantGlowMaterial, createGiantMaterial, type GiantBandUniforms } from '../material';
import { KEY_GIANTS, type WorkerPool } from '../WorkerPool';
import { buildGiantGeometry, giantShapes, type GiantShape } from './build';
import { FALL_SAMPLES, groundAlong, newFall, stepFall, type Fall } from './fell';
import { GREC, giantRules, giantsAround, giantSite, type GiantRuleRef, type GiantsBlock } from './gen';
import { columnOf, GIANT_MODELS, type GiantColumn, type GiantModel } from './models';
import { newInfo, sampleTerrain } from '../gen/height';
import { len2, len3 } from '../../core/math';
import { setLivePads } from '../sites/lattice'; // W05: the landmark lattice rides this runtime (registers itself as the extra site source)
import { LM_RUIN } from '../sites/models';

const INFO = newInfo();

/**
 * W04 · Giants on the horizon (main thread). Records come from the terrain workers (job 'giants': everything within
 * the horizon of a 1 km-snapped centre, every 1.5 km of travel). Three bands per model, each ONE InstancedMesh with
 * the same program: near ≤ 2.5 km (full recipe), mid ≤ 10 km (half segments, no minor parts; none on low quality),
 * far ≤ the horizon (≤ 600-tri silhouette, capped 60 / 150 / 300 nearest-and-biggest first); 300 m dithered
 * cross-fades between them (no pop), instance matrices rebuilt from ABSOLUTE records on every refresh / origin shift.
 * Near the player (≤ 1.5 km, ≤ 60 colliders): one body per giant with a collider per part (planes crash into
 * canopies, cars bounce off mushroom caps). `fell` giants are D03 structures (W04-b: stump, notch, trunk pieces,
 * crown; D03 runs the hinged topple, crush sweep, sonic boom and landing show, we draw its blocks as clipped
 * instances of the model and add dominoes + events + the landing trench), the rest a plain D01 destructible (its HP
 * from the rule); without D03 a fall is fell.ts' rigid rod. Fallen / shattered giants stay so until the world is
 * restored (D01 restore).
 */

type GState = 'standing' | 'falling' | 'fallen' | 'shattered';

export interface GiantInfo {
  /** Display id (base 36): `giant fell <id>`, places `giant.<id>`. */
  id: string;
  /** Model key ('titanTree', 'parasol'…). */
  kind: string;
  biome: string;
  /** ABSOLUTE base. */
  ax: number;
  ay: number;
  az: number;
  height: number;
  /** Horizontal distance from the camera (m) and bearing (deg, 0 = north). */
  distance: number;
  bearing: number;
  state: GState;
  /** Footprint radius at the base (m): dominoes, aim. */
  radius: number;
  /** W05: a landmark (extra site source), not a giant. */
  extra?: boolean;
}

/** W05 · read-only view of a live site (landmarks): `giants.extraSites()`; read it, never keep it across frames. */
export interface GiantSiteView {
  readonly num: number;
  readonly id: string;
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
  readonly yaw: number;
  readonly scale: number;
  readonly height: number;
  /** 'falling' / 'fallen' (D03: pieces down, the stump standing) / 'shattered' = a ruin. */
  readonly state: 'standing' | 'falling' | 'fallen' | 'shattered';
}

/**
 * W04 × B16: a falling giant's trunk this frame (the giants feature strikes the titan trees in its path with it). p0 =
 * pivot, p1 = tip, ABSOLUTE (shared temps: read them, never keep them), half-width of the trunk (m), horizontal fall
 * direction, trunk length (m), domino kick (1 … 3).
 */
export type GiantSweep = (id: string, p0: Readonly<THREE.Vector3>, p1: Readonly<THREE.Vector3>, halfWidth: number, ux: number, uz: number, length: number, kick: number) => void;

/** Public API: `ctx.terrain.giants` (api.ts). */
export interface GiantsApi {
  /** Giants whose base is within r m of a LOCAL point, nearest first (r ≤ the horizon). */
  near(x: number, z: number, r: number): GiantInfo[];
  /** The n giants nearest to the camera (or to an ABSOLUTE point). W05: `which` 'extra' = landmarks only, 'all' = both. */
  list(n: number, fromAx?: number, fromAz?: number, which?: 'giants' | 'extra' | 'all'): GiantInfo[];
  /** One giant by display id, 'nearest' or a kind word ('titan', 'mushroom', a biome key), nearest to the camera / point. */
  get(id: string, fromAx?: number, fromAz?: number): GiantInfo | null;
  /** Aim height (m) for a homing plane at an ABSOLUTE point within a giant's footprint (60 % of its height), else null. */
  aimAt(ax: number, az: number): number | null;
  /** Start a fall (dir = horizontal direction, ABSOLUTE frame; 0, 0 = away from the camera / point). */
  fell(id: string, dirX: number, dirZ: number, fromAx?: number, fromAz?: number): GiantInfo | null;
  /**
   * W04 × B16: something huge hit a standing giant (a falling titan tree): dust + a crush hit at its trunk, then it goes
   * toward dir like a domino (queued while the fall slots are full). False when it is unknown / not standing.
   */
  strike(id: string, dirX: number, dirZ: number, kick?: number): boolean;
  /**
   * B13: break a standing giant NOW by its rule (shatter / fell / collapse) with no demolition blast (a resonance
   * chain, a lightning rod's nova). `quiet` = no toast (the caller shows its own). False when unknown / not standing.
   */
  breakNow(id: string, dirX: number, dirZ: number, quiet?: boolean): boolean;
  /** B13: tilt a STANDING (non-D03) giant by theta rad toward dir (a cracking crystal leans before it bursts); 0 = upright. */
  lean(id: string, dirX: number, dirZ: number, theta: number): boolean;
  /** W04 × B16: called every frame while a giant's trunk falls (the giants feature sets it; null = nobody). */
  sweep: GiantSweep | null;
  /**
   * Make sure the giants around an ABSOLUTE point are known now (a teleport: computed on the main thread, ≤ ~30 ms).
   * W05: `extras` = the landmarks too (placement probes: only landmark commands ask; the worker job brings them anyway).
   */
  ensureAround(ax: number, az: number, extras?: boolean): void;
  /** S01 / W05 / Z04: draw ≤ 600-tri silhouettes of your structure type in the far band (ABSOLUTE poses). */
  registerFarModel(typeId: string, geometry: THREE.BufferGeometry, opts?: { glow?: number }): FarModelHandle;
  /** W04-b: after D03's update (the giants feature): draw what D03 wrote this frame (falling blocks, pieces). */
  syncSegments(dt: number): void;
  /** W05: the live landmark sites (records within reach): a reused array, rebuilt when the set changes. */
  extraSites(): readonly GiantSiteView[];
  /** T5 (FR-0011): hide every giant and landmark and drop their colliders until false. */
  setFilmHidden(on: boolean): void;
  /** W05: drop extra sites a higher tier owns (S01 wonders, S05 towns…): false = not created. Main thread only. */
  extraFilter: ((num: number, ax: number, az: number) => boolean) | null;
  /** W05: a site starts to break (fell / shatter): every kind, landmarks included. */
  onBroken: ((id: string, num: number, how: 'fell' | 'shatter') => void) | null;
  /**
   * W05-b: the module that builds a proxied structure (violet arch / pillar garden, jungle rope bridge) reports it
   * destroyed: the nearest standing proxy landmark within `within` m of the ABSOLUTE point becomes a ruin (stump on
   * the skyline, ruin log, smoke column) until a world restore. False = none there.
   */
  markRuin(ax: number, az: number, within?: number): boolean;
  readonly stats: Readonly<Record<string, number>>;
}

export interface FarModelHandle {
  /** Replace the instances (ABSOLUTE x/y/z, yaw rad, uniform scale). */
  set(list: readonly { ax: number; ay: number; az: number; yaw?: number; scale?: number }[]): void;
  dispose(): void;
}

interface ModelRT {
  key: string;
  model: GiantModel;
  shapes: GiantShape[];
  meshes: (THREE.InstancedMesh | null)[];
  inst: (THREE.InstancedBufferAttribute | null)[];
  counts: number[];
  tris: number[];
  ready: boolean;
  queued: boolean;
  /** Model-space bounding sphere (union of the built bands): per-instance frustum culling of mid / far. */
  sphere: THREE.Sphere | null;
  /** W05-b · a landmark ('lm.*'): its mid / far bands live in the shared landmark batches (geometry id per band). */
  lm: boolean;
  batchGeo: number[];
}

/** A hidden warm-up BatchedMesh (disposed with the runtime). */
class LmBatchRef {
  constructor(private m: THREE.BatchedMesh) {}
  dispose(): void {
    this.m.removeFromParent();
    this.m.dispose();
  }
}

/**
 * W05-b · ONE BatchedMesh per band (mid / far) for every landmark model ('lm.*') + the ruin stump: 2 draw calls instead
 * of up to 2 per landmark type in view. Same material (and band uniforms) as the per-model InstancedMeshes; the
 * instance data rides the batching colour (giant material: r = tint, g = glow + 4 × force, b / a = clip lo / hi).
 * Instances are rewritten from scratch on every refresh (geometry id swapped in place, the rest hidden).
 */
class LmBatch {
  readonly mesh: THREE.BatchedMesh;
  private used = 0;
  private alloc = 0;
  private verts = 0;
  private maxVerts: number;
  tris = 0;
  constructor(
    mat: THREE.Material,
    readonly cap: number,
    verts: number,
    name: string,
  ) {
    this.maxVerts = verts;
    const m = new THREE.BatchedMesh(cap, verts, 0, mat);
    m.perObjectFrustumCulled = false; // the far squash draws past the camera's far plane: refresh() culls by side planes
    m.sortObjects = false;
    m.frustumCulled = false;
    m.visible = false;
    m.castShadow = false;
    m.receiveShadow = false;
    m.name = name;
    m.userData.owner = 'giants';
    this.mesh = m;
  }
  /** Copy a band geometry in (grows the buffers when needed); returns its geometry id. */
  add(geo: THREE.BufferGeometry): number {
    const n = geo.getAttribute('position').count;
    if (this.verts + n > this.maxVerts) {
      this.maxVerts = Math.max(this.maxVerts * 2, this.verts + n);
      this.mesh.setGeometrySize(this.maxVerts, 0);
    }
    const id = this.mesh.addGeometry(geo);
    this.verts += n;
    return id;
  }
  begin(): void {
    this.used = 0;
    this.tris = 0;
  }
  put(geoId: number, m: THREE.Matrix4, tint: number, glow: number, force: number, lo: number, hi: number, tris: number): number {
    if (this.used >= this.cap || geoId < 0) return -1;
    const i = this.used++;
    const B = this.mesh;
    if (i >= this.alloc) {
      B.addInstance(geoId);
      this.alloc++;
    } else {
      B.setGeometryIdAt(i, geoId);
      B.setVisibleAt(i, true);
    }
    B.setMatrixAt(i, m);
    B.setColorAt(i, _v4.set(tint, glow + (force > 0.5 ? 4 : 0), lo, hi));
    this.tris += tris;
    return i;
  }
  /** Hide what this refresh didn't use; true when it draws. */
  end(): boolean {
    for (let i = this.used; i < this.alloc; i++) this.mesh.setVisibleAt(i, false);
    this.mesh.visible = this.used > 0;
    return this.used > 0;
  }
  get count(): number {
    return this.used;
  }
  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
  }
}

interface Site {
  num: number;
  id: string;
  ref: GiantRuleRef;
  mt: ModelRT;
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  scale: number;
  height: number;
  seen: number;
  d: number;
  glow: boolean;
  tint: number;
  state: GState;
  dirX: number;
  dirZ: number;
  theta: number;
  fall: Fall | null;
  /** Slot in its model's near mesh (falling giants rewrite it every frame), −1 = none. */
  slot: number;
  /** This refresh: over the mid cap, drawn as a forced far silhouette. */
  forced: boolean;
  body: RAPIER.RigidBody | null;
  cols: RAPIER.Collider[];
  /** Segment of each collider (parallel to cols; D03 giants). */
  colSeg: number[];
  dmg: DestructibleHandle | null;
  hitT: number;
  /** W04-b · D03 structure (fell giants: registered with the colliders; kept while broken, until a restore). */
  st: StructureHandle | null;
  seg: SegState | null;
}

/**
 * W04-b · a D03 giant's segments as D03 last wrote them (ABSOLUTE frames) and the rigid "runs" they form: consecutive
 * visible segments moving together. Each run = one instance of the whole model clipped to its height range.
 */
interface SegState {
  n: number;
  col: GiantColumn;
  defs: SegmentDef[];
  /** 0 rest · 1 moved (frame below) · 2 hidden (broken). */
  state: Uint8Array;
  fx: Float64Array;
  fy: Float64Array;
  fz: Float64Array;
  fq: Float32Array;
  lastWrite: number;
  /** Frame a fall was requested (grace until D03's first write). */
  armed: number;
  queued: boolean;
  broken: boolean;
  announced: boolean;
  landed: boolean;
  /** Fall direction we asked D03 for (ABSOLUTE frame, 0, 0 = unknown). */
  dirX: number;
  dirZ: number;
  struck: number[];
  /** Previous tip (ABSOLUTE) → tip speed for the domino kick. */
  tipX: number;
  tipY: number;
  tipZ: number;
  tipV: number;
  /** Vertical tip speed (m/s, smoothed; < 0 falling) and the W06 trench of the current fall (cut = length, 0 = not yet). */
  tipVy: number;
  trench: number;
  runN: number;
  runA: Int16Array;
  runB: Int16Array;
  /** Band / slot each run got at the last refresh (−1 = not drawn), and the layout drawn then. */
  runBand: Int8Array;
  runSlot: Int16Array;
  drawnN: number;
  drawnA: Int16Array;
  drawnB: Int16Array;
}

interface Broken {
  state: 'fallen' | 'shattered';
  dirX: number;
  dirZ: number;
  theta: number;
  /** W05-b · performance.now() of the break (fresh ruins glow). */
  at?: number;
}

const BANDS = 3;
/** Instances per model per band (near also holds the blocks of felled giants: one per rigid run). */
const CAPS = [128, 384, 400];
/** aInst: force, glow, clip lo, clip hi (model-space y). */
const IS = 4;
const NO_CLIP = 1e6;
/** D03 segment roles. */
const SEG_NOTCH = 1;
const DENSITY: Record<string, number> = { wood: 600, soft: 300, stone: 2600, concrete: 2400, crystal: 2600, ice: 900, bone: 1900, neon: 600 };
const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _s = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _c = new THREE.Color();
const _h = new THREE.Vector3();
const _cv = new THREE.Vector3();
const _pv = new THREE.Matrix4();
const _sq = new THREE.Quaternion();
const _sq2 = new THREE.Quaternion();
const _rv = new THREE.Vector3();
const _rp = new THREE.Vector3();
const _p0 = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _v4 = new THREE.Vector4();
/** W05-b · landmark batch instance caps (mid / far: the far one also holds forced mid overflow and ruin stumps). */
const LM_CAPS = [0, 320, 720];

export class Giants implements GiantsApi {
  private sites = new Map<number, Site>();
  private models = new Map<string, ModelRT>();
  private broken = new Map<number, Broken>();
  private falls: Site[] = [];
  private pendingFalls: { site: Site; dirX: number; dirZ: number; kick: number; delay: number }[] = [];
  private band: GiantBandUniforms[];
  private mats: THREE.MeshStandardMaterial[];
  private glowMat: THREE.ShaderMaterial;
  private glowMesh: THREE.InstancedMesh;
  private glowCount = 0;
  readonly group = new THREE.Group();
  private gen = 0;
  private pendingKey = -1;
  private reqX = 1e18;
  private reqZ = 1e18;
  private reqR = 0;
  private refX = 1e18;
  private refZ = 1e18;
  private dirty = true;
  private frame = 0;
  private colliderCount = 0;
  private scratch: Site[] = [];
  private scratch2: Site[] = [];
  /** D01 / D03 handles to unregister next frame (never from inside D01's / D03's own callbacks). */
  private unreg: { unregister(): void }[] = [];
  /** W04-b · D03 giants D03 wrote this frame (runs to recompute) and the ones falling now. */
  private segQ: Site[] = [];
  private d03Moving: Site[] = [];
  private depthMat: THREE.MeshDepthMaterial;
  private lastHorizon = 30000;
  private lastSync = 0;
  private syncX = 1e18;
  private syncZ = 1e18;
  private syncEX = 1e18;
  private syncEZ = 1e18;
  private farModels: { id: string; mesh: THREE.InstancedMesh; inst: THREE.InstancedBufferAttribute; list: { ax: number; ay: number; az: number; yaw: number; scale: number }[] }[] = [];
  readonly stats = { sites: 0, near: 0, mid: 0, far: 0, culled: 0, glow: 0, colliders: 0, bodies: 0, falling: 0, fallen: 0, jobs: 0, jobMs: 0, drawCalls: 0, tris: 0, lmMid: 0, lmFar: 0, ruins: 0 };
  /** W05-b · the landmark batches per band (index 1 mid, 2 far; built lazily with the first landmark model). */
  private lmBatch: (LmBatch | null)[] = [null, null, null];
  private ruinGeo = [-1, -1, -1];
  private ruinTris = 0;
  /** W04 × B16: the giants feature's titan sweep (cross-kind dominoes). */
  sweep: GiantSweep | null = null;
  /** W05 (see GiantsApi). */
  extraFilter: ((num: number, ax: number, az: number) => boolean) | null = null;
  onBroken: ((id: string, num: number, how: 'fell' | 'shatter') => void) | null = null;
  private extraList: Site[] = [];
  private extraDirty = true;

  constructor(private ctx: GameContext, private pool: WorkerPool) {
    const G2 = CONFIG.terrain.giants;
    this.band = [0, 1, 2].map(() => ({ uGBand: { value: new THREE.Vector4(-2, -1, 1e9, 2e9) }, uGDither: { value: 0 } }));
    this.band[1].uGDither.value = 1; // mid draws the complementary dither cells of near and far
    // near: double-sided (dark back faces = a cut trunk's core) + a clipped shadow depth; mid / far share one program
    // (one material per band on purpose: per-band uniforms; the audit's "share me" on mid / far is expected)
    this.mats = this.band.map((b, i) => createGiantMaterial(b, i === 0, ['near', 'mid', 'far'][i]));
    this.depthMat = createGiantDepthMaterial();
    this.glowMat = createGiantGlowMaterial();
    const quad = new THREE.PlaneGeometry(1, 1);
    this.glowMesh = new THREE.InstancedMesh(quad, this.glowMat, CAPS[2] + 32);
    this.glowMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array((CAPS[2] + 32) * 3), 3);
    this.glowMesh.count = 0;
    this.glowMesh.frustumCulled = false;
    this.glowMesh.renderOrder = 5;
    this.glowMesh.name = 'terrain.giants.glow';
    this.group.add(this.glowMesh);
    this.group.name = 'terrain.giants';
    this.group.userData.noOriginShift = true; // matrices are rebuilt from ABSOLUTE records
    this.group.userData.owner = 'giants';
    void G2;
  }

  /** Compile the programs behind the loading bar and build every model used by a rule (sliced). */
  warm(): void {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(9).fill(1), 3));
    g.setAttribute('aGlow', new THREE.Float32BufferAttribute(new Float32Array(3), 1));
    warmMaterials(this.ctx, [
      { material: this.mats[0], instanced: 'color', geometry: g },
      { material: this.mats[1], instanced: 'color', geometry: g },
      { material: this.glowMat, instanced: 'color', geometry: this.glowMesh.geometry },
    ]);
    // the near band's clipped shadow-depth program: an opt-in hidden caster drawn in the boot warm frames (Z02)
    const wg = g.clone();
    const wi = new THREE.InstancedBufferAttribute(new Float32Array([1, 0, -NO_CLIP, NO_CLIP]), IS);
    wg.setAttribute('aInst', wi);
    wg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e-3);
    const wm = new THREE.InstancedMesh(wg, this.mats[0], 1);
    wm.setColorAt(0, _c.set(1, 1, 1));
    wm.customDepthMaterial = this.depthMat;
    wm.castShadow = true;
    wm.receiveShadow = true;
    wm.frustumCulled = false;
    wm.visible = false;
    wm.userData.warmup = true;
    wm.name = 'warmup:terrain.giantDepth';
    this.group.add(wm);
    this.warmMesh = wm;
    // W05-b: the landmark batches' program (batched + batching colour), opt-in hidden mesh drawn in the warm frames
    const wb = new THREE.BatchedMesh(1, 3, 0, this.mats[2]);
    wb.addInstance(wb.addGeometry(g));
    wb.setColorAt(0, _v4.set(1, 0.15, -NO_CLIP, NO_CLIP));
    wb.perObjectFrustumCulled = false;
    wb.frustumCulled = false;
    wb.visible = false;
    wb.userData.warmup = true;
    wb.name = 'warmup:terrain.giant.lm';
    this.group.add(wb);
    this.warmBatch = new LmBatchRef(wb);
    for (const r of giantRules()) this.modelRT(r.model);
  }
  private warmMesh: THREE.InstancedMesh | null = null;
  private warmBatch: LmBatchRef | null = null;

  // ─────────────────────────────── models ───────────────────────────────

  private modelRT(key: string): ModelRT | null {
    let mt = this.models.get(key);
    if (mt) return mt;
    const model = GIANT_MODELS[key];
    if (!model) return null;
    mt = { key, model, shapes: giantShapes(model), meshes: [null, null, null], inst: [null, null, null], counts: [0, 0, 0], tris: [0, 0, 0], ready: false, queued: false, sphere: null, lm: key.startsWith('lm.'), batchGeo: [-1, -1, -1] };
    this.models.set(key, mt);
    this.queueBuild(mt);
    return mt;
  }

  /** Build the three band meshes of a model in ≤ 2 ms slices (far first: it's what you see first). */
  private queueBuild(mt: ModelRT): void {
    if (mt.queued) return;
    mt.queued = true;
    let b = 2;
    this.ctx.tasks.enqueue('giants', () => {
      if (b < 0) return true;
      const built = buildGiantGeometry(mt.model, b as 0 | 1 | 2, mt.key);
      const cap = CAPS[b];
      const geo = built.geometry;
      if (mt.lm && b > 0) {
        // W05-b: a landmark's mid / far band goes into the shared landmark batch of that band
        const batch = this.lmBatchOf(b);
        mt.batchGeo[b] = batch.add(geo);
        mt.tris[b] = built.tris;
        const bs = geo.boundingSphere;
        if (bs) {
          if (!mt.sphere) mt.sphere = bs.clone();
          else mt.sphere.union(bs);
        }
        geo.dispose();
        b--;
        return false;
      }
      const inst = new THREE.InstancedBufferAttribute(new Float32Array(cap * IS), IS);
      inst.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('aInst', inst);
      const mesh = new THREE.InstancedMesh(geo, this.mats[b], cap);
      if (b === 0) mesh.customDepthMaterial = this.depthMat; // W04-b: blocks cast their own (clipped) shadows
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
      mesh.count = 0;
      mesh.visible = false;
      mesh.frustumCulled = false; // mid / far: per-instance culling in refresh(); near: off-screen giants still cast shadows
      mesh.castShadow = b === 0;
      // W04-b: the near band receives the sun's shadow (receiveShadow is a uniform in r187: same program)
      mesh.receiveShadow = b === 0 && CONFIG.terrain.giants.receiveShadow;
      mesh.name = `terrain.giant.${mt.key}.${['near', 'mid', 'far'][b]}`;
      mesh.userData.owner = 'giants';
      this.group.add(mesh);
      mt.meshes[b] = mesh;
      mt.inst[b] = inst;
      mt.tris[b] = built.tris;
      const bs = geo.boundingSphere;
      if (bs) {
        if (!mt.sphere) mt.sphere = bs.clone();
        else mt.sphere.union(bs);
      }
      b--;
      if (b < 0) {
        mt.ready = true;
        this.dirty = true;
        return true;
      }
      return false;
    });
  }

  /** W05-b · the landmark batch of band 1 (mid) / 2 (far), created on first use with the ruin stump geometry. */
  private lmBatchOf(b: number): LmBatch {
    let batch = this.lmBatch[b];
    if (batch) return batch;
    batch = new LmBatch(this.mats[b], LM_CAPS[b], b === 1 ? 65536 : 32768, `terrain.giant.lm.${b === 1 ? 'mid' : 'far'}`);
    this.lmBatch[b] = batch;
    this.group.add(batch.mesh);
    const ruin = buildGiantGeometry(LM_RUIN, b === 1 ? 1 : 2, 'lm.ruin');
    this.ruinGeo[b] = batch.add(ruin.geometry);
    this.ruinTris = ruin.tris;
    ruin.geometry.dispose();
    return batch;
  }

  // ─────────────────────────────── records ───────────────────────────────

  /** Ask the workers for the giants around the camera when it moved far enough (ABSOLUTE camera). */
  request(camX: number, camZ: number, horizon: number): void {
    const G2 = CONFIG.terrain.giants;
    const radius = horizon + 2000;
    const moved = len2(camX - this.reqX, camZ - this.reqZ);
    if (moved < G2.jobEvery && Math.abs(radius - this.reqR) < this.reqR * 0.2) {
      if (this.pendingKey >= 0 && this.pool.isPending(this.pendingKey)) this.pool.want(this.pendingKey, 950, () => ({ type: 'giants', cx: this.reqX, cz: this.reqZ, radius: this.reqR, exact: G2.exactRadius }));
      return;
    }
    const cx = Math.round(camX / 1000) * 1000;
    const cz = Math.round(camZ / 1000) * 1000;
    const rq = Math.round(radius / 1000) * 1000;
    this.reqX = cx;
    this.reqZ = cz;
    this.reqR = rq;
    this.gen++;
    this.pendingKey = KEY_GIANTS + this.gen;
    this.pool.want(this.pendingKey, 950, () => ({ type: 'giants', cx, cz, radius: rq, exact: G2.exactRadius }));
  }

  /** A forced biome / restore: ask again at once. */
  invalidate(): void {
    this.reqX = 1e18;
    this.reqZ = 1e18;
  }

  private suspended = false;
  /** G07 flat worlds: hide everything, drop the colliders (they come back with the terrain). */
  setSuspended(on: boolean): void {
    this.suspended = on;
    this.group.visible = !on;
    if (on) for (const s of this.sites.values()) if (s.state !== 'falling' && !s.seg?.broken) this.dropColliders(s);
  }

  private filmHidden = false;
  /** T5 hook (FR-0011, `film normalworld on`): no giants, no landmarks, nothing invisible to crash into. */
  setFilmHidden(on: boolean): void {
    this.filmHidden = on;
    if (on) for (const s of this.sites.values()) if (s.state !== 'falling' && !s.seg?.broken) this.dropColliders(s);
  }

  private blockX = 1e18;
  private blockZ = 1e18;
  private blockR = 0;

  onBlock(key: number, b: GiantsBlock): void {
    if (key !== this.pendingKey) return;
    this.blockX = b.cx;
    this.blockZ = b.cz;
    this.blockR = b.radius;
    this.stats.jobs++;
    this.stats.jobMs = +b.ms.toFixed(2);
    setLivePads(b.recs, b.n); // W05-b: the main thread's landmark pads = the workers' records (heights match the tiles)
    const rules = giantRules();
    const seenGen = this.gen;
    const R = b.recs;
    for (let k = 0; k < b.n; k++) {
      const o = k * GREC;
      const num = R[o];
      let s = this.sites.get(num);
      if (!s) {
        const ref = rules[R[o + 1]];
        if (ref?.extra && this.extraFilter && !this.extraFilter(num, R[o + 2], R[o + 4])) continue; // W05: a higher tier
        const mt = ref ? this.modelRT(ref.model) : null;
        if (!ref || !mt) continue;
        s = this.makeSite(num, ref, mt, R[o + 2], R[o + 3], R[o + 4], R[o + 5], R[o + 6], R[o + 7]);
        this.sites.set(num, s);
        if (ref.extra) this.extraDirty = true;
      }
      s.seen = seenGen;
    }
    // forget what left the horizon (falling ones and those with colliders stay until they're done / dropped; a felled
    // D03 giant keeps its structure, pieces and colliders until a world restore)
    for (const [num, s] of this.sites) {
      if (s.seen === seenGen || s.state === 'falling' || s.body || s.st) continue;
      this.dropSite(s);
      this.sites.delete(num);
      if (s.ref.extra) this.extraDirty = true;
    }
    this.stats.sites = this.sites.size;
    this.dirty = true;
  }

  private makeSite(num: number, ref: GiantRuleRef, mt: ModelRT, ax: number, ay: number, az: number, yaw: number, scale: number, height: number): Site {
    const h1 = ((num * 0.6180339887) % 1 + 1) % 1;
    const glowShare = typeof ref.rule.glowShare === 'number' ? ref.rule.glowShare : 1;
    const s: Site = {
      num,
      id: Math.round(num).toString(36),
      ref,
      mt,
      ax,
      ay,
      az,
      yaw,
      scale,
      height,
      seen: 0,
      d: 1e9,
      glow: ref.rule.glow !== undefined && h1 < glowShare,
      tint: 0.88 + 0.24 * (((num * 0.7548776662) % 1 + 1) % 1),
      state: 'standing',
      dirX: 0,
      dirZ: 1,
      theta: 0,
      fall: null,
      slot: -1,
      forced: false,
      body: null,
      cols: [],
      colSeg: [],
      dmg: null,
      hitT: 0,
      st: null,
      seg: null,
    };
    const br = this.broken.get(num);
    if (br) {
      s.state = br.state;
      s.dirX = br.dirX;
      s.dirZ = br.dirZ;
      s.theta = br.theta;
    }
    return s;
  }

  private dropSite(s: Site): void {
    this.dropColliders(s);
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  /** cam / focus ABSOLUTE. */
  update(dt: number, camX: number, camZ: number, focusX: number, focusZ: number, horizon: number): void {
    const G2 = CONFIG.terrain.giants;
    this.frame++;
    if (!G2.on || this.suspended || this.filmHidden) {
      if (this.group.visible) this.group.visible = false;
      return;
    }
    this.group.visible = true;
    if (this.unreg.length) {
      for (const h of this.unreg) {
        try {
          h.unregister();
        } catch {
          /* already gone */
        }
      }
      this.unreg.length = 0;
    }
    this.request(camX, camZ, horizon);
    // W04-b: the giants feature syncs D03's writes after D03's update; without it (?no=giants) do it here, a frame late
    if (this.frame - this.lastSync > 2) this.syncSegments(dt);
    // falls (game time)
    this.stepPending(dt);
    if (this.falls.length) this.stepFalls(dt);
    if (this.crushQ.length) this.stepCrush();
    // band lists: on demand, when the camera moved / turned / zoomed (frustum culling), or every half second
    if (this.dirty || len2(camX - this.refX, camZ - this.refZ) > G2.refreshMove || this.frame % 30 === 0 || this.turned()) this.refresh(camX, camZ, horizon);
    if (this.frame % 8 === 3) this.updateColliders(focusX, focusZ);
  }

  // ─────────────────────────────── W04-b · per-instance frustum culling (mid / far) ───────────────────────────────

  private frustum = new THREE.Frustum();
  private cullOn = false;
  private sinMargin = 0;
  private camQ = new THREE.Quaternion(0, 0, 0, 0);
  private camP0 = 0;
  private camP5 = 0;

  /** The camera turned / zoomed past the culling margin since the last refresh. */
  private turned(): boolean {
    const C = CONFIG.terrain.giants.cull;
    if (!C.on) return this.cullOn; // switched off live: one refresh draws everything again
    const cam = this.ctx.engine.camera;
    const q = cam.quaternion;
    const dot = Math.abs(q.x * this.camQ.x + q.y * this.camQ.y + q.z * this.camQ.z + q.w * this.camQ.w);
    if (dot < Math.cos((C.refreshDeg * Math.PI) / 360)) return true;
    const pe = cam.projectionMatrix.elements;
    return Math.abs(pe[0] - this.camP0) > 0.03 * Math.abs(this.camP0) || Math.abs(pe[5] - this.camP5) > 0.03 * Math.abs(this.camP5);
  }

  /** Side planes of the current view (+ the margin) for this refresh. */
  private setupCull(): void {
    const C = CONFIG.terrain.giants.cull;
    this.cullOn = C.on;
    if (!C.on) return;
    const cam = this.ctx.engine.camera;
    cam.updateMatrixWorld();
    _pv.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(_pv);
    this.camQ.copy(cam.quaternion);
    this.camP0 = cam.projectionMatrix.elements[0];
    this.camP5 = cam.projectionMatrix.elements[5];
    this.sinMargin = Math.sin((Math.max(C.marginDeg, C.refreshDeg + 1) * Math.PI) / 180);
  }

  /** Mid / far instance inside the (widened) view? Side planes only: the far squash keeps every direction. */
  private inView(s: Site, offX: number, offZ: number): boolean {
    const sp = s.mt.sphere;
    if (!this.cullOn || !sp) return true;
    if (s.theta === 0) {
      // standing: base + R_yaw · (centre × scale), no matrix compose (dense forests have thousands of sites)
      const c = sp.center;
      const cy = Math.cos(s.yaw);
      const sy = Math.sin(s.yaw);
      _cv.set(s.ax - offX + s.scale * (c.x * cy + c.z * sy), s.ay + s.scale * c.y, s.az - offZ + s.scale * (c.z * cy - c.x * sy));
    } else {
      this.poseOf(s, offX, offZ, _m2);
      _cv.copy(sp.center).applyMatrix4(_m2);
    }
    const cp = this.ctx.engine.camera.position;
    const margin = sp.radius * s.scale + _cv.distanceTo(cp) * this.sinMargin;
    const P = this.frustum.planes;
    for (let k = 0; k < 4; k++) if (P[k].distanceToPoint(_cv) < -margin) return false;
    return true;
  }

  private bandEdges(): { near: number; mid: number; fade: number; hasMid: boolean } {
    const G2 = CONFIG.terrain.giants;
    const low = this.ctx.quality.level === 'low';
    return { near: low ? G2.lowNear : G2.near, mid: G2.mid, fade: G2.fade, hasMid: !low };
  }

  /** Rebuild the band instance lists from the ABSOLUTE records (≤ ~400 sites: < 0.3 ms). */
  private refresh(camX: number, camZ: number, horizon: number): void {
    this.dirty = false;
    this.refX = camX;
    this.refZ = camZ;
    this.setupCull();
    let culled = 0;
    const E = this.bandEdges();
    const f2 = E.fade / 2;
    // band windows (the shader fades by the live camera distance; lists include the fade zones)
    const B = this.band;
    B[0].uGBand.value.set(-2, -1, E.near - f2, E.near + f2);
    if (E.hasMid) {
      B[1].uGBand.value.set(E.near - f2, E.near + f2, E.mid - f2, E.mid + f2);
      B[2].uGBand.value.set(E.mid - f2, E.mid + f2, 1e9, 2e9);
    } else {
      B[1].uGBand.value.set(1e9, 2e9, 3e9, 4e9);
      B[2].uGBand.value.set(E.near - f2, E.near + f2, 1e9, 2e9);
    }
    // the far band's dither must complement whichever band it meets (mid: 1 → far 0; near: 0 → far 1)
    B[2].uGDither.value = E.hasMid ? 0 : 1;
    const farStart = (E.hasMid ? E.mid : E.near) - f2 - 200;
    const lvl = this.ctx.quality.level;
    const cap = CONFIG.terrain.giants.farCap[lvl === 'low' ? 'low' : lvl === 'high' ? 'high' : 'medium'];
    const midCap = E.hasMid ? CONFIG.terrain.giants.midCap[lvl === 'high' ? 'high' : 'medium'] : 0;
    for (const mt of this.models.values()) mt.counts[0] = mt.counts[1] = mt.counts[2] = 0;
    for (const lb of this.lmBatch) lb?.begin();
    let ruins = 0;
    const ruinFrom = CONFIG.terrain.sites.ruin.from;
    const off = this.ctx.origin.offset;
    const far = this.scratch;
    const mid = this.scratch2;
    far.length = 0;
    mid.length = 0;
    let nNear = 0;
    let nMid = 0;
    let nFar = 0;
    let d03Down = 0;
    this.lastHorizon = horizon;
    for (const s of this.sites.values()) {
      const dx = s.ax - camX;
      const dz = s.az - camZ;
      s.d = Math.sqrt(dx * dx + dz * dz);
      s.slot = -1;
      s.forced = false;
      // W05-b: a structure proxy draws only where its owner doesn't build the real thing
      if (s.ref.rule.proxyHide !== undefined && s.d < this.proxyHide(s)) continue;
      if (s.state === 'shattered') {
        // W05-b: a shattered landmark leaves its ruin stump on the skyline (near: the D01 rubble pile)
        if (s.ref.extra && s.d > ruinFrom && s.d <= horizon + 500 && this.inView(s, off.x, off.z) && this.putRuin(s, off.x, off.z) >= 0) ruins++;
        continue;
      }
      if (!s.mt.ready) continue;
      const g = s.seg;
      if (g && g.broken) {
        d03Down++;
        // W04-b: a D03 giant in pieces: one forced instance per rigid run, in the band of its distance
        const band = s.d < E.near + f2 ? 0 : E.hasMid && s.d < E.mid + f2 ? 1 : 2;
        const drawn = s.d <= horizon + 500;
        for (let r = 0; r < g.runN; r++) {
          g.runBand[r] = band;
          g.runSlot[r] = drawn ? this.putRun(s, g, r, band, off.x, off.z) : -1;
          g.drawnA[r] = g.runA[r];
          g.drawnB[r] = g.runB[r];
        }
        g.drawnN = g.runN;
        if (drawn) {
          if (band === 0) nNear++;
          else if (band === 1) nMid++;
          else nFar++;
        }
        continue;
      }
      if (s.state === 'falling') {
        s.slot = this.put(s, 0, 1, off.x, off.z);
        nNear++;
        continue;
      }
      if (s.d > horizon + 500) continue;
      if (s.d < E.near + f2 + 150) {
        s.slot = this.put(s, 0, 0, off.x, off.z);
        nNear++;
      }
      const inMid = E.hasMid && s.d > E.near - f2 - 150 && s.d < E.mid + f2 + 150;
      const inFar = s.d > farStart;
      if (!inMid && !inFar) continue;
      // W04-b: mid / far instances outside the (widened) view are not drawn (the caps go to what you see)
      if (!this.inView(s, off.x, off.z)) {
        culled++;
        continue;
      }
      if (inMid) mid.push(s);
      if (inFar) far.push(s);
    }
    // mid cap: nearest first; the rest show their far silhouette fully (forced) so nothing vanishes in a dense forest
    if (mid.length > midCap) mid.sort((a, b) => a.d - b.d);
    for (let i = 0; i < mid.length; i++) {
      const s = mid[i];
      if (i < midCap) {
        this.put(s, 1, 0, off.x, off.z);
        nMid++;
      } else if (s.d > E.near + f2 && this.put(s, 2, 1, off.x, off.z) >= 0) {
        s.forced = true;
        nFar++;
      }
    }
    // far cap: nearest-and-biggest first
    if (far.length > cap) far.sort((a, b) => b.height / Math.max(500, b.d) - a.height / Math.max(500, a.d));
    const nF = Math.min(cap, far.length);
    for (let i = 0; i < nF; i++) if (!far[i].forced && this.put(far[i], 2, 0, off.x, off.z) >= 0) nFar++;
    // flush
    let calls = 0;
    let tris = 0;
    for (let b = 1; b < BANDS; b++) {
      const lb = this.lmBatch[b];
      if (lb && lb.end()) {
        calls++;
        tris += lb.tris;
      }
    }
    for (const mt of this.models.values()) {
      for (let b = 0; b < BANDS; b++) {
        const mesh = mt.meshes[b];
        if (!mesh) continue;
        const n = mt.counts[b];
        mesh.count = n;
        mesh.visible = n > 0;
        if (n > 0) {
          mesh.instanceMatrix.needsUpdate = true;
          if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
          mt.inst[b]!.needsUpdate = true;
          calls++;
          tris += n * mt.tris[b];
        }
      }
    }
    this.refreshGlow(camX, camZ, horizon, off.x, off.z);
    if (this.glowCount > 0) calls++;
    const S = this.stats;
    S.near = nNear;
    S.mid = nMid;
    S.far = nFar;
    S.culled = culled;
    S.drawCalls = calls;
    S.tris = tris;
    S.lmMid = this.lmBatch[1]?.count ?? 0;
    S.lmFar = this.lmBatch[2]?.count ?? 0;
    S.ruins = ruins;
    S.falling = this.falls.length + this.d03Moving.length;
    S.fallen = this.broken.size + d03Down;
    for (const fm of this.farModels) this.writeFarModel(fm, off.x, off.z);
  }

  /** The pose of a site (LOCAL) into `out`. */
  private poseOf(s: Site, offX: number, offZ: number, out: THREE.Matrix4): THREE.Matrix4 {
    _p.set(s.ax - offX, s.ay, s.az - offZ);
    _q.setFromAxisAngle(UP, s.yaw);
    if (s.theta !== 0) {
      // tip toward (dirX, dirZ): rotate about up × dir
      _ax.set(s.dirZ, 0, -s.dirX).normalize();
      _q2.setFromAxisAngle(_ax, s.theta);
      _q.premultiply(_q2);
    }
    _s.setScalar(s.scale);
    return out.compose(_p, _q, _s);
  }

  /** Write one instance; returns its slot. force = falling (always fully visible in the near band). */
  private put(s: Site, b: number, force: number, offX: number, offZ: number): number {
    const mt = s.mt;
    if (mt.lm && b > 0) {
      const lb = this.lmBatch[b];
      return lb ? lb.put(mt.batchGeo[b], this.poseOf(s, offX, offZ, _m), s.tint, s.glow ? 1 : 0.15, force, -NO_CLIP, NO_CLIP, mt.tris[b]) : -1;
    }
    const mesh = mt.meshes[b];
    if (!mesh) return -1;
    const i = mt.counts[b];
    if (i >= CAPS[b]) return -1;
    mt.counts[b] = i + 1;
    mesh.setMatrixAt(i, this.poseOf(s, offX, offZ, _m));
    _c.setScalar(s.tint);
    mesh.setColorAt(i, _c);
    const A = mt.inst[b]!.array as Float32Array;
    A[i * IS] = force;
    A[i * IS + 1] = s.glow ? 1 : 0.15;
    A[i * IS + 2] = -NO_CLIP;
    A[i * IS + 3] = NO_CLIP;
    return i;
  }

  /** W04-b · one run of a D03 giant (forced visible, clipped to its segments' height range); returns its slot. */
  private putRun(s: Site, g: SegState, r: number, b: number, offX: number, offZ: number): number {
    const mt = s.mt;
    if (mt.lm && b > 0) {
      const lb = this.lmBatch[b];
      if (!lb) return -1;
      const lo = g.runA[r] === 0 ? -NO_CLIP : g.col.y[g.runA[r]];
      const hi = g.runB[r] === g.n - 1 ? NO_CLIP : g.col.y[g.runB[r] + 1];
      return lb.put(mt.batchGeo[b], this.runPose(s, g, r, offX, offZ, _m), s.tint, s.glow ? 1 : 0.15, 1, lo, hi, mt.tris[b]);
    }
    const mesh = mt.meshes[b];
    if (!mesh) return -1;
    const i = mt.counts[b];
    if (i >= CAPS[b]) return -1;
    mt.counts[b] = i + 1;
    mesh.setMatrixAt(i, this.runPose(s, g, r, offX, offZ, _m));
    _c.setScalar(s.tint);
    mesh.setColorAt(i, _c);
    const A = mt.inst[b]!.array as Float32Array;
    A[i * IS] = 1;
    A[i * IS + 1] = s.glow ? 1 : 0.15;
    A[i * IS + 2] = g.runA[r] === 0 ? -NO_CLIP : g.col.y[g.runA[r]];
    A[i * IS + 3] = g.runB[r] === g.n - 1 ? NO_CLIP : g.col.y[g.runB[r] + 1];
    return i;
  }

  /** W05-b · a proxy's hide distance (the structure streamers build × 0.75 as far on low quality). */
  private proxyHide(s: Site): number {
    return (s.ref.rule.proxyHide ?? 0) * (this.ctx.quality.level === 'low' ? 0.75 : 1);
  }

  markRuin(ax: number, az: number, within = 400): boolean {
    let best: Site | null = null;
    let bd = within;
    for (const s of this.sites.values()) {
      // T4 hook (B17): skeleton rules (`ruinable`) are proxies too: a collapsed skeleton leaves the skyline
      if ((!s.ref.extra && !s.ref.rule.ruinable) || s.state !== 'standing' || s.ref.rule.proxyHide === undefined) continue;
      const d = len2(s.ax - ax, s.az - az);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    if (!best) return false;
    best.state = 'shattered';
    this.broken.set(best.num, { state: 'shattered', dirX: 0, dirZ: 1, theta: 0, at: performance.now() });
    this.dropColliders(best);
    this.dirty = true;
    this.onBroken?.(best.id, best.num, 'shatter');
    return true;
  }

  /** W05-b · the ruin stump of a shattered landmark in the far batch (always fully drawn: no band fade). */
  private putRuin(s: Site, offX: number, offZ: number): number {
    const lb = this.lmBatchOf(2);
    const geo = this.ruinGeo[2];
    const m = s.mt.model;
    const R = Math.max(14, Math.min(120, m.radius * s.scale * 1.3));
    const H = Math.max(10, Math.min(45, s.height * 0.1));
    _p.set(s.ax - offX, s.ay, s.az - offZ);
    _q.setFromAxisAngle(UP, s.yaw);
    _s.set(R / LM_RUIN.radius, H / LM_RUIN.height, R / LM_RUIN.radius);
    _m.compose(_p, _q, _s);
    const at = this.broken.get(s.num)?.at;
    const fresh = at !== undefined && performance.now() - at < CONFIG.terrain.sites.ruin.embers * 1000;
    return lb.put(geo, _m, 0.8 + 0.25 * (s.tint - 0.88), fresh ? 1 : 0.1, 1, -NO_CLIP, NO_CLIP, this.ruinTris);
  }

  /** Instance pose (LOCAL with offX/offZ; ABSOLUTE with 0, 0) of run r: its first segment's frame × the segment's
   *  offset from the model origin, or the rest pose. */
  private runPose(s: Site, g: SegState, r: number, offX: number, offZ: number, out: THREE.Matrix4): THREE.Matrix4 {
    const i = g.runA[r];
    if (g.state[i] !== 1) return this.poseOf(s, offX, offZ, out);
    const o = i * 4;
    _sq.set(g.fq[o], g.fq[o + 1], g.fq[o + 2], g.fq[o + 3]);
    const ym = (g.col.y[i] + g.col.y[i + 1]) * 0.5 * s.scale;
    _rv.set(0, -ym, 0).applyQuaternion(_sq);
    _rp.set(g.fx[i] - offX + _rv.x, g.fy[i] + _rv.y, g.fz[i] - offZ + _rv.z);
    _s.setScalar(s.scale);
    return out.compose(_rp, _sq, _s);
  }

  private refreshGlow(camX: number, camZ: number, horizon: number, offX: number, offZ: number): void {
    const mesh = this.glowMesh;
    let n = 0;
    const on = this.ctx.quality.level !== 'low';
    this.glowMat.uniforms.uPx.value = CONFIG.terrain.giants.glowPx;
    if (on) {
      const cap = CAPS[2] + 32;
      for (const s of this.sites.values()) {
        if (!s.glow || s.state === 'shattered' || !s.mt.ready || n >= cap) continue;
        if (s.d > horizon || s.d < 700) continue;
        if (s.ref.rule.proxyHide !== undefined && s.d < this.proxyHide(s)) continue;
        const m = s.mt.model;
        const ga = m.glowAt;
        if (!ga) continue;
        const g = s.seg;
        if (g && g.broken) {
          // W04-b: the glow rides the block that holds it (none if that part was blown away)
          let run = -1;
          for (let r = 0; r < g.runN && run < 0; r++) {
            const lo = g.runA[r] === 0 ? -NO_CLIP : g.col.y[g.runA[r]];
            const hi = g.runB[r] === g.n - 1 ? NO_CLIP : g.col.y[g.runB[r] + 1];
            if (ga[1] >= lo && ga[1] <= hi) run = r;
          }
          if (run < 0) continue;
          this.runPose(s, g, run, offX, offZ, _m2);
        } else this.poseOf(s, offX, offZ, _m2);
        _v.set(ga[0], ga[1], ga[2]).applyMatrix4(_m2);
        const size = (m.glowSize ?? 200) * s.scale * (s.state === 'fallen' ? 0.6 : 1);
        _m.makeScale(size, size, size).setPosition(_v);
        mesh.setMatrixAt(n, _m);
        _c.set(s.ref.rule.glow ?? m.glowColor ?? 0xffffff);
        mesh.setColorAt(n, _c);
        n++;
      }
    }
    void camX;
    void camZ;
    mesh.count = n;
    mesh.visible = n > 0;
    if (n > 0) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    this.glowCount = n;
    this.stats.glow = n;
  }

  onOriginShift(): void {
    // ABSOLUTE records → rebuild the matrices now (no 1-frame jump of 2 km)
    const cam = this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    this.refresh(cam.x + off.x, cam.z + off.z, this.ctx.terrain?.horizon ?? 30000);
  }

  // ─────────────────────────────── colliders + D01 ───────────────────────────────

  private updateColliders(fx: number, fz: number): void {
    const G2 = CONFIG.terrain.giants;
    // drop far ones
    let count = 0;
    for (const s of this.sites.values()) {
      if (!s.body) continue;
      // W04-b: a felled D03 giant keeps its stump colliders + structure until a restore (D03 holds their handles)
      if (s.seg?.broken) continue;
      const d = len2(s.ax - fx, s.az - fz);
      if ((d > G2.colliderDrop + s.ref.radius * s.scale && s.state !== 'falling') || s.state === 'shattered') this.dropColliders(s);
      else count += s.cols.length;
    }
    // build the nearest one that fits (one per call: ≤ ~3 ms for a titan's 30 parts)
    let best: Site | null = null;
    let bd = Infinity;
    for (const s of this.sites.values()) {
      if (s.body || s.st || s.state === 'shattered' || G2.colliderRadius <= 0 || s.ref.rule.collider === 'none') continue;
      const d = len2(s.ax - fx, s.az - fz) - s.ref.radius * s.scale;
      if (d < G2.colliderRadius && d < bd) {
        bd = d;
        best = s;
      }
    }
    if (best && count + best.mt.shapes.length <= G2.maxColliders) {
      this.buildColliders(best);
      count += best.cols.length;
    }
    this.colliderCount = count;
    this.stats.colliders = count;
    let bodies = 0;
    for (const s of this.sites.values()) if (s.body) bodies++;
    this.stats.bodies = bodies;
  }

  private buildColliders(s: Site): void {
    if (s.ref.rule.collider === 'none') return;
    const off = this.ctx.origin.offset;
    const world = this.ctx.physics.world;
    this.poseOf(s, off.x, off.z, _m);
    _m.decompose(_p, _q, _s);
    const desc = s.state === 'falling' ? R.RigidBodyDesc.kinematicPositionBased() : R.RigidBodyDesc.fixed();
    desc.setTranslation(_p.x, _p.y, _p.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
    let body: RAPIER.RigidBody;
    try {
      body = world.createRigidBody(desc);
    } catch {
      return;
    }
    s.body = body;
    s.colSeg.length = 0;
    const sc = s.scale;
    const bounce = s.ref.rule.bounce ?? 0;
    const surface = s.mt.model.surface;
    const colY = this.useD03(s) ? columnOf(s.mt.model).y : null;
    for (const sh of s.mt.shapes) {
      let cd: RAPIER.ColliderDesc | null = null;
      if (sh.kind === 'cyl') cd = R.ColliderDesc.cylinder(sh.dims[0] * sc, sh.dims[1] * sc);
      else if (sh.kind === 'cone') cd = R.ColliderDesc.cone(sh.dims[0] * sc, sh.dims[1] * sc);
      else if (sh.kind === 'box') cd = R.ColliderDesc.cuboid(sh.dims[0] * sc, sh.dims[1] * sc, sh.dims[2] * sc);
      else if (sh.kind === 'ball') cd = R.ColliderDesc.ball(sh.dims[0] * sc);
      else if (sh.kind === 'hull' && sh.pts) {
        const pts = new Float32Array(sh.pts.length);
        for (let i = 0; i < pts.length; i++) pts[i] = sh.pts[i] * sc;
        cd = R.ColliderDesc.convexHull(pts);
        if (!cd) cd = R.ColliderDesc.ball(sh.dims[0] * sc * 0.8);
      }
      if (!cd) continue;
      cd.setTranslation(sh.c[0] * sc, sh.c[1] * sc, sh.c[2] * sc)
        .setRotation({ x: sh.q[0], y: sh.q[1], z: sh.q[2], w: sh.q[3] })
        .setCollisionGroups(groups(G.WORLD))
        .setFriction(0.8);
      if (bounce > 0) cd.setRestitution(bounce).setRestitutionCombineRule(R.CoefficientCombineRule.Max);
      try {
        const col = world.createCollider(cd, body);
        this.ctx.physics.tag(col, { kind: 'building', material: surface, data: { giant: s.id } });
        s.cols.push(col);
        s.colSeg.push(colY ? segOfY(colY, sh.c[1]) : 0);
      } catch {
        /* degenerate shape */
      }
    }
    if (s.state === 'standing') {
      // W04-b: fell giants break through D03 (segments + support links); the rest through a plain D01 destructible
      if (!(this.useD03(s) && this.registerD03(s))) this.register(s);
    }
  }

  private dropColliders(s: Site): void {
    if (s.dmg) {
      this.unreg.push(s.dmg);
      s.dmg = null;
    }
    if (s.st) {
      // W04-b: the D03 structure goes with its colliders (deferred: never from inside D01 / D03 callbacks)
      this.unreg.push(s.st);
      s.st = null;
      this.forgetSeg(s);
    }
    if (s.body) {
      this.ctx.physics.removeBody(s.body); // removes its colliders too
      s.body = null;
    }
    s.cols.length = 0;
    s.colSeg.length = 0;
  }

  private register(s: Site): void {
    const dmg = this.ctx.damage;
    if (!dmg || s.dmg) return;
    const off = this.ctx.origin.offset;
    const r = Math.max(4, s.ref.radius * s.scale);
    const tree = s.mt.model.material === 'wood' || s.mt.model.material === 'soft';
    s.dmg = dmg.register({
      kind: tree ? 'tree' : 'structure',
      material: s.mt.model.material,
      center: _p.set(s.ax - off.x, s.ay + s.height * 0.5, s.az - off.z),
      half: _h.set(r, s.height * 0.5, r),
      yaw: s.yaw,
      hp: s.ref.rule.hp ?? 100000,
      height: s.height,
      colliders: s.cols.map((c) => c.handle),
      onHit: (_hd, hit) => this.onHit(s, hit),
      onDestroyed: (_hd, hit) => this.onDestroyed(s, hit),
    });
  }

  // ─────────────────────────────── W04-b · D03 hand-off ───────────────────────────────

  /** Fell giants break through D03 when it is there (CONFIG.terrain.giants.d03 = false → W04's own rod topple). */
  private useD03(s: Site): boolean {
    return !!this.ctx.collapse && CONFIG.terrain.giants.d03 && (s.ref.rule.breaks ?? 'fell') === 'fell';
  }

  /**
   * Register a standing fell giant as a D03 structure: its column (stump, notch, trunk pieces, crown) as boxes with
   * support links, the giant's colliders per segment (D03 switches them off when a segment moves / breaks, back on at
   * a restore), D01 parts with HP from the rule. D03 then owns the fall: support solve, hinged topple, crush sweep,
   * sonic boom, landing show; we draw what it writes (runs) and add the giant's own touches (events, dominoes, trench).
   */
  private registerD03(s: Site): boolean {
    const C = this.ctx.collapse;
    if (!C || s.st || s.state !== 'standing') return false;
    const col = columnOf(s.mt.model);
    const n = col.y.length - 1;
    if (n < 2 || col.half.length < n) return false;
    const off = this.ctx.origin.offset;
    const sc = s.scale;
    const m = s.mt.model;
    const mat = m.material as DamageMaterial;
    const rho = DENSITY[m.material] ?? 1000;
    const hp = s.ref.rule.hp ?? 100000;
    const q = _sq2.setFromAxisAngle(UP, s.yaw);
    const g: SegState = {
      n,
      col,
      defs: [],
      state: new Uint8Array(n),
      fx: new Float64Array(n),
      fy: new Float64Array(n),
      fz: new Float64Array(n),
      fq: new Float32Array(n * 4),
      lastWrite: -10,
      armed: -1000,
      queued: false,
      broken: false,
      announced: false,
      landed: false,
      dirX: 0,
      dirZ: 0,
      struck: [],
      tipX: NaN,
      tipY: 0,
      tipZ: 0,
      tipV: 0,
      tipVy: 0,
      trench: 0,
      runN: 1,
      runA: new Int16Array(n),
      runB: new Int16Array(n),
      runBand: new Int8Array(n).fill(-1),
      runSlot: new Int16Array(n).fill(-1),
      drawnN: 0,
      drawnA: new Int16Array(n),
      drawnB: new Int16Array(n),
    };
    g.runB[0] = n - 1;
    const write = (i: number, mm: THREE.Matrix4 | null) => this.segWrite(s, g, i, mm);
    const links: LinkDef[] = [];
    for (let i = 0; i < n; i++) {
      const y0 = col.y[i];
      const y1 = col.y[i + 1];
      const hx = col.half[i][0] * sc;
      const hz = col.half[i][1] * sc;
      const hy = ((y1 - y0) / 2) * sc;
      const cols: number[] = [];
      for (let k = 0; k < s.cols.length; k++) if (s.colSeg[k] === i) cols.push(s.cols[k].handle);
      g.defs.push({
        center: new THREE.Vector3(s.ax - off.x, s.ay + ((y0 + y1) / 2) * sc, s.az - off.z),
        half: new THREE.Vector3(hx, hy, hz),
        quat: q.clone(),
        // a box → a column (π/4) of the giant's material
        mass: Math.max(1000, 0.785 * 8 * hx * hy * hz * rho),
        // the notch gives first; stump / trunk at the rule's HP, the crown a little weaker
        hp: i === SEG_NOTCH ? hp * 0.5 : i === n - 1 ? hp * 0.8 : hp,
        material: mat,
        write,
        colliders: cols.length ? cols : undefined,
      });
      links.push({ a: i - 1, b: i, strength: 1 });
    }
    const tree = m.material === 'wood' || m.material === 'soft';
    try {
      s.st = C.register({
        name: `giant ${s.id}`,
        kind: tree ? 'tree' : 'tower',
        damageKind: tree ? 'tree' : 'structure',
        segments: g.defs,
        links,
        mode: 'kinematic',
        onFall: () => this.onD03Fall(s, g),
        onLand: (p, energy) => this.onD03Land(s, g, p, energy),
        onRestore: () => this.onD03Restore(s, g),
      });
    } catch (err) {
      console.warn('[giants] D03 registration failed', err);
      s.st = null;
      return false;
    }
    s.seg = g;
    return true;
  }

  /** A D03 structure for this giant now (fell / dominoes beyond the collider range): colliders + registration. */
  private ensureD03(s: Site): boolean {
    if (s.st) return true;
    if (s.state !== 'standing' || !this.useD03(s)) return false;
    if (!s.body) this.buildColliders(s); // registers D03 (bypasses the collider budget: it is about to fall)
    if (!s.st) this.registerD03(s); // collider 'none' / a failed body: structure without colliders
    return !!s.st;
  }

  private forgetSeg(s: Site): void {
    const g = s.seg;
    s.seg = null;
    if (!g) return;
    const i = this.d03Moving.indexOf(s);
    if (i >= 0) this.d03Moving.splice(i, 1);
  }

  /** D03 → owner: segment i's frame (LOCAL, no scale) or null (gone). Stored ABSOLUTE, synced after D03's update. */
  private segWrite(s: Site, g: SegState, i: number, m: THREE.Matrix4 | null): void {
    if (s.seg !== g || i < 0 || i >= g.n) return;
    if (!m) g.state[i] = 2;
    else {
      const e = m.elements;
      const off = this.ctx.origin.offset;
      const ax = e[12] + off.x;
      const ay = e[13];
      const az = e[14] + off.z;
      _sq.setFromRotationMatrix(m);
      _sq2.setFromAxisAngle(UP, s.yaw);
      const ym = (g.col.y[i] + g.col.y[i + 1]) * 0.5 * s.scale;
      if (Math.abs(ax - s.ax) + Math.abs(ay - s.ay - ym) + Math.abs(az - s.az) < 0.02 && Math.abs(_sq.dot(_sq2)) > 0.999999) g.state[i] = 0;
      else {
        g.state[i] = 1;
        g.fx[i] = ax;
        g.fy[i] = ay;
        g.fz[i] = az;
        const o = i * 4;
        g.fq[o] = _sq.x;
        g.fq[o + 1] = _sq.y;
        g.fq[o + 2] = _sq.z;
        g.fq[o + 3] = _sq.w;
      }
    }
    g.lastWrite = this.frame;
    if (!g.queued) {
      g.queued = true;
      this.segQ.push(s);
    }
  }

  /** Same instance transform for two segments (both at rest, or one rigid block)? */
  private sameXf(s: Site, g: SegState, a: number, b: number): boolean {
    const sa = g.state[a];
    if (sa !== g.state[b]) return false;
    if (sa === 0) return true;
    const oa = a * 4;
    const ob = b * 4;
    const dot = g.fq[oa] * g.fq[ob] + g.fq[oa + 1] * g.fq[ob + 1] + g.fq[oa + 2] * g.fq[ob + 2] + g.fq[oa + 3] * g.fq[ob + 3];
    if (Math.abs(dot) < 0.99999) return false;
    // origins of both segments' model instances
    const sc = s.scale;
    _sq.set(g.fq[oa], g.fq[oa + 1], g.fq[oa + 2], g.fq[oa + 3]);
    _rv.set(0, -(g.col.y[a] + g.col.y[a + 1]) * 0.5 * sc, 0).applyQuaternion(_sq);
    const ax = g.fx[a] + _rv.x;
    const ay = g.fy[a] + _rv.y;
    const az = g.fz[a] + _rv.z;
    _sq.set(g.fq[ob], g.fq[ob + 1], g.fq[ob + 2], g.fq[ob + 3]);
    _rv.set(0, -(g.col.y[b] + g.col.y[b + 1]) * 0.5 * sc, 0).applyQuaternion(_sq);
    return Math.abs(g.fx[b] + _rv.x - ax) + Math.abs(g.fy[b] + _rv.y - ay) + Math.abs(g.fz[b] + _rv.z - az) < 0.1;
  }

  /** Runs from the segment states; returns true when the layout differs from what the last refresh drew. */
  private computeRuns(s: Site, g: SegState): boolean {
    let k = 0;
    let broken = false;
    for (let i = 0; i < g.n; i++) {
      const st = g.state[i];
      if (st !== 0) broken = true;
      if (st === 2) continue;
      if (k > 0 && g.runB[k - 1] === i - 1 && this.sameXf(s, g, i - 1, i)) {
        g.runB[k - 1] = i;
        continue;
      }
      g.runA[k] = i;
      g.runB[k] = i;
      k++;
    }
    g.runN = k;
    if (broken !== g.broken) {
      g.broken = broken;
      return true;
    }
    if (!broken) return false;
    if (k !== g.drawnN) return true;
    for (let r = 0; r < k; r++) if (g.runA[r] !== g.drawnA[r] || g.runB[r] !== g.drawnB[r]) return true;
    return false;
  }

  /**
   * After D03's update (the giants feature calls it in the same frame): recompute the runs of every giant D03 wrote,
   * move the falling blocks' instances (or rebuild the lists when a block split off), states, dominoes.
   */
  syncSegments(dt: number): void {
    this.lastSync = this.frame;
    if (!this.segQ.length && !this.d03Moving.length) return;
    let relayout = false;
    for (let k = 0; k < this.segQ.length; k++) {
      const s = this.segQ[k];
      const g = s.seg;
      if (!g) continue;
      g.queued = false;
      if (this.computeRuns(s, g)) relayout = true;
      // written again after a freeze / replay (or a new block): back on the moving list
      if (g.broken && this.frame - g.lastWrite <= 1 && !this.d03Moving.includes(s)) this.d03Moving.push(s);
    }
    this.segQ.length = 0;
    // states: falling while D03 writes (or within the grace after we asked it to topple), then fallen
    for (let k = this.d03Moving.length - 1; k >= 0; k--) {
      const s = this.d03Moving[k];
      const g = s.seg;
      if (!g) {
        this.d03Moving.splice(k, 1);
        continue;
      }
      const moving = this.frame - g.lastWrite <= 1 || (!g.broken && this.frame - g.armed < 90);
      if (moving) {
        s.state = 'falling';
        if (g.broken) this.dominoesD03(s, g, dt);
      } else {
        s.state = g.broken ? 'fallen' : 'standing';
        this.d03Moving.splice(k, 1);
        relayout = true;
      }
    }
    if (relayout) {
      const off = this.ctx.origin.offset;
      const cam = this.ctx.engine.camera.position;
      this.refresh(cam.x + off.x, cam.z + off.z, this.lastHorizon);
      return;
    }
    // same layout: move the falling blocks' instances in place
    const off = this.ctx.origin.offset;
    for (const s of this.d03Moving) {
      const g = s.seg;
      if (!g || !g.broken || this.frame - g.lastWrite > 1) continue;
      for (let r = 0; r < g.drawnN; r++) {
        const b = g.runBand[r];
        const slot = g.runSlot[r];
        if (b < 0 || slot < 0 || g.state[g.runA[r]] !== 1) continue;
        if (s.mt.lm && b > 0) {
          // W05-b: a landmark's mid / far blocks live in the landmark batch
          const lb = this.lmBatch[b];
          if (lb && slot < lb.count) lb.mesh.setMatrixAt(slot, this.runPose(s, g, r, off.x, off.z, _m));
          continue;
        }
        const mesh = s.mt.meshes[b];
        if (!mesh || slot >= mesh.count) continue;
        mesh.setMatrixAt(slot, this.runPose(s, g, r, off.x, off.z, _m));
        mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }

  /** Falling D03 block vs the standing giants around: the block's axis passing through another's column = struck. */
  private dominoesD03(s: Site, g: SegState, dt: number): void {
    // the block that carries the top segment
    let r = -1;
    for (let k = 0; k < g.runN; k++) if (g.runB[k] === g.n - 1) r = k;
    if (r < 0 || g.state[g.runA[r]] !== 1) return;
    this.runPose(s, g, r, 0, 0, _m2); // ABSOLUTE
    const sc = s.scale;
    _p0.set(0, g.col.y[g.runA[r]], 0).applyMatrix4(_m2);
    _p1.set(0, g.col.y[g.n], 0).applyMatrix4(_m2);
    // tip speed (domino kick) and its vertical part (the trench's timing)
    if (g.tipX === g.tipX && dt > 0) {
      const v = len3(_p1.x - g.tipX, _p1.y - g.tipY, _p1.z - g.tipZ) / dt;
      g.tipV += (Math.min(1500, v) - g.tipV) * Math.min(1, dt * 6);
      g.tipVy += ((_p1.y - g.tipY) / dt - g.tipVy) * Math.min(1, dt * 8);
    }
    g.tipX = _p1.x;
    g.tipY = _p1.y;
    g.tipZ = _p1.z;
    const dx = _p1.x - _p0.x;
    const dz = _p1.z - _p0.z;
    const h2 = dx * dx + dz * dz;
    if (h2 < 1) return; // still upright
    const L = (g.col.y[g.n] - g.col.y[g.runA[r]]) * sc;
    const hl = Math.sqrt(h2);
    const ux = dx / hl;
    const uz = dz / hl;
    this.maybeTrench(s, g, r, ux, uz, L);
    const myR = Math.max(s.ref.radius * sc, 0.1 * L);
    // W04 × B16: the titan trees in its path (the giants feature)
    this.sweep?.(s.id, _p0, _p1, myR, ux, uz, L, 1 + Math.min(2, g.tipV / 150));
    for (const o of this.sites.values()) {
      if (o === s || o.state !== 'standing') continue;
      const ox = o.ax - _p0.x;
      const oz = o.az - _p0.z;
      if (ox * ox + oz * oz > (hl + o.ref.radius * o.scale + myR + 50) ** 2) continue;
      const t = Math.max(0, Math.min(1, (ox * dx + oz * dz) / h2));
      const px = _p0.x + dx * t;
      const py = _p0.y + (_p1.y - _p0.y) * t;
      const pz = _p0.z + dz * t;
      const reach = o.ref.radius * o.scale + myR;
      if (len2(px - o.ax, pz - o.az) > reach) continue;
      if (py > o.ay + o.height * 0.9 || py < o.ay - 60) continue;
      if (g.struck.includes(o.num)) continue;
      g.struck.push(o.num);
      const off = this.ctx.origin.offset;
      // the blow lands on the near side of its trunk (D03 topples a broken segment away from the blow)
      const oR = o.ref.radius * o.scale;
      const pt = _w.set(o.ax - ux * oR - off.x, Math.max(o.ay, Math.min(o.ay + o.height, py)), o.az - uz * oR - off.z);
      this.ctx.fx.dust(pt, 2.5);
      this.ctx.damage?.apply({ position: pt, radius: Math.max(20, oR * 1.5), impulse: 6000, kind: 'crush', source: 'giant.domino' });
      // it goes the same way, deflected by where it was hit
      const side = ox * uz - oz * ux;
      const defl = Math.max(-0.35, Math.min(0.35, (side / Math.max(1, reach)) * 0.35));
      const kick = 1 + Math.min(2, g.tipV / 150);
      this.pendingFalls.push({ site: o, dirX: ux + uz * defl, dirZ: uz - ux * defl, kick, delay: 0.05 });
    }
  }

  /**
   * W06 impact trench: cut into the ground just before the falling block lands (≈ `trench.lead` s ahead), so D03's
   * ground contact and settling already see it and the trunk comes to rest IN its trench (cut after the landing, the
   * pieces would float over it). From just past the pivot along the fall line, as long as the block.
   */
  private maybeTrench(s: Site, g: SegState, r: number, ux: number, uz: number, L: number): void {
    const T = CONFIG.terrain.giants.trench;
    const terr = this.ctx.terrain;
    if (!T.on || g.trench !== 0 || !terr?.addModifier) return;
    const sc = s.scale;
    const top = g.n - 1;
    const seg0 = Math.min(g.runA[r], top);
    const trunk = Math.max(g.col.half[seg0][0], g.col.half[seg0][1]) * sc;
    const crown = Math.max(g.col.half[top][0], g.col.half[top][1]) * sc;
    const fall = Math.max(0, -g.tipVy);
    // the block's underside at 45 / 75 / 100 % of its length vs the ground under it (it may touch a hill mid-way)
    let soon = false;
    for (let k = 0; k < 3 && !soon; k++) {
      const t = k === 0 ? 0.45 : k === 1 ? 0.75 : 1;
      const px = _p0.x + (_p1.x - _p0.x) * t;
      const py = _p0.y + (_p1.y - _p0.y) * t - (t < 1 ? trunk : crown);
      const pz = _p0.z + (_p1.z - _p0.z) * t;
      const gap = py - sampleTerrain(px, pz, INFO);
      if (gap < Math.max(2, fall * t * T.lead)) soon = true;
    }
    if (!soon) return;
    const hw = Math.max(2, T.widthK * trunk);
    const depth = Math.min(T.maxDepth, Math.max(0.6, T.depthK * hw));
    const len = Math.max(1, L - trunk * 0.5);
    g.trench = len;
    terr.addModifier({ kind: 'trench', ax: _p0.x + ux * trunk * 0.5, az: _p0.z + uz * trunk * 0.5, dirX: ux, dirZ: uz, len, r: hw, depth, rim: depth * T.rimK, source: `giant ${s.id}` });
  }

  /** D03 started a block falling (once per block): the giant's announcement, a burst at the base. */
  private onD03Fall(s: Site, g: SegState): void {
    if (s.seg !== g) return;
    s.state = 'falling';
    g.lastWrite = this.frame;
    // a new block: its own trench and tip tracking
    g.trench = 0;
    g.tipX = NaN;
    g.tipVy = 0;
    if (!this.d03Moving.includes(s)) this.d03Moving.push(s);
    if (g.announced) return;
    g.announced = true;
    this.onBroken?.(s.id, s.num, 'fell');
    const off = this.ctx.origin.offset;
    const pos = _w.set(s.ax - off.x, s.ay, s.az - off.z);
    this.ctx.events.emit('giantFall', { id: s.id, kind: s.ref.model, position: pos, height: s.height, dirX: g.dirX, dirZ: g.dirZ });
    const r = s.ref.radius * s.scale;
    const look = s.mt.model.material === 'wood' ? 'wood' : 'stone';
    this.ctx.damage?.debris.burst(_v.set(pos.x, pos.y + r * 0.4, pos.z), { count: 16, size: Math.min(6, 1 + r * 0.03), look, speed: 18 });
    this.ctx.fx.dust(_v.set(pos.x, pos.y + 2, pos.z), 3);
  }

  /** D03 landed a block (LOCAL point near its far end): impact event, toast, the trench. */
  private onD03Land(s: Site, g: SegState, p: THREE.Vector3, energy: number): void {
    if (s.seg !== g) return;
    this.ctx.events.emit('giantImpact', { position: p.clone(), length: s.height, energy });
    // landed before the trench was cut (it hit something first): no trench under it now (the pieces would float)
    const trench = g.trench;
    if (g.trench === 0) g.trench = -1;
    if (!g.landed) {
      g.landed = true;
      const tr = trench > 0 ? ` · ${trench >= 950 ? `${(trench / 1000).toFixed(1)} km` : `${Math.round(trench)} m`} trench` : '';
      if (!s.ref.extra) this.ctx.events.emit('toast', { text: `🌳 ${GIANT_NAMES[s.ref.model] ?? 'Giant'} down · ${(s.height / 1000).toFixed(1)} km${tr}` }); // W05: landmarks show their own ruin card
    }
    this.dirty = true;
  }

  /** D03 restore: the structure stands again (D03 already wrote every segment back to rest). */
  private onD03Restore(s: Site, g: SegState): void {
    if (s.seg !== g) return;
    g.state.fill(0);
    g.broken = false;
    g.announced = false;
    g.landed = false;
    g.struck.length = 0;
    g.armed = -1000;
    g.tipX = NaN;
    g.tipV = 0;
    g.tipVy = 0;
    g.trench = 0;
    g.runN = 1;
    g.runA[0] = 0;
    g.runB[0] = g.n - 1;
    s.state = 'standing';
    this.forgetMoving(s);
    this.dirty = true;
  }

  private forgetMoving(s: Site): void {
    const i = this.d03Moving.indexOf(s);
    if (i >= 0) this.d03Moving.splice(i, 1);
  }

  /** Topple a D03 giant toward (dirX, dirZ): the notch is blown out, the trunk drops onto the stump and goes over. */
  private toppleD03(s: Site, dirX: number, dirZ: number, kick: number): boolean {
    const st = s.st;
    const g = s.seg;
    if (!st || !g) return false;
    g.dirX = dirX;
    g.dirZ = dirZ;
    g.armed = this.frame;
    s.state = 'falling';
    if (!this.d03Moving.includes(s)) this.d03Moving.push(s);
    _dir.set(dirX, 0, dirZ);
    if (st.topple) st.topple(_dir, kick > 1.01 ? { segment: SEG_NOTCH, omega0: 0.06 * kick } : { segment: SEG_NOTCH });
    else st.breakSegment(SEG_NOTCH);
    this.dirty = true;
    return true;
  }

  private onHit(s: Site, hit: DamageHit): void {
    const now = performance.now();
    if (now - s.hitT < 120) return;
    s.hitT = now;
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const k = Math.min(1, hit.amount / 4000);
    const look = s.mt.model.material === 'wood' ? 'wood' : s.mt.model.material === 'crystal' ? 'crystal' : s.mt.model.material === 'ice' ? 'ice' : s.mt.model.material === 'bone' ? 'bone' : 'stone';
    dmg.debris.burst(hit.point, { count: 4 + Math.round(10 * k), size: 0.8 + 2.5 * k, look, speed: 8 + 14 * k });
    this.ctx.fx.dust(hit.point, 0.6 + 1.4 * k);
  }

  private onDestroyed(s: Site, hit: DamageHit | null): void {
    if (s.state !== 'standing') return;
    // fall away from the blow (else along its direction, else seeded)
    let dx = 0;
    let dz = 0;
    if (hit) {
      const off = this.ctx.origin.offset;
      dx = s.ax - off.x - hit.point.x;
      dz = s.az - off.z - hit.point.z;
      if (dx * dx + dz * dz < 1) {
        dx = hit.dir.x;
        dz = hit.dir.z;
      }
    }
    this.breakSite(s, dx, dz, 1);
  }

  // ─────────────────────────────── falls ───────────────────────────────

  /** Start breaking a site by its rule (fell / collapse → topple, shatter → burst). */
  private breakSite(s: Site, dirX: number, dirZ: number, kick: number): boolean {
    if (s.state !== 'standing') return false;
    const mode = s.ref.rule.breaks ?? 'fell';
    if (mode === 'none') return false;
    let l = len2(dirX, dirZ);
    if (l < 1e-6) {
      const a = s.yaw + 1.3;
      dirX = Math.sin(a);
      dirZ = Math.cos(a);
      l = 1;
    }
    dirX /= l;
    dirZ /= l;
    if (mode === 'shatter') {
      this.shatter(s, dirX, dirZ);
      return true;
    }
    if (this.falls.length + this.d03Moving.length >= CONFIG.terrain.giants.fall.maxFalling) {
      // D03's limit: wait for a slot (the domino line keeps going)
      if (!this.pendingFalls.some((p) => p.site === s)) this.pendingFalls.push({ site: s, dirX, dirZ, kick, delay: 0 });
      return true;
    }
    this.startFall(s, dirX, dirZ, kick);
    return true;
  }

  private stepPending(dt: number): void {
    if (!this.pendingFalls.length) return;
    const max = CONFIG.terrain.giants.fall.maxFalling;
    for (let i = 0; i < this.pendingFalls.length; i++) {
      const p = this.pendingFalls[i];
      p.delay -= dt;
      if (p.delay > 0 || this.falls.length + this.d03Moving.length >= max) continue;
      this.pendingFalls.splice(i, 1);
      i--;
      if (p.site.state === 'standing' && this.sites.get(p.site.num) === p.site) this.startFall(p.site, p.dirX, p.dirZ, p.kick);
    }
  }

  private startFall(s: Site, dirX: number, dirZ: number, kick: number): void {
    // W04-b: D03 runs the fall (hinged topple, crush sweep, sonic boom, landing show); fell.ts is the fallback
    if (this.useD03(s) && this.ensureD03(s) && this.toppleD03(s, dirX, dirZ, kick)) return;
    const off = this.ctx.origin.offset;
    const L = s.height;
    // ground along the fall line: the natural terrain (no highway-corridor queries: cold ones cost ms each)
    const ground = new Float32Array(FALL_SAMPLES);
    for (let k = 0; k < FALL_SAMPLES; k++) {
      const t = (k / (FALL_SAMPLES - 1)) * L;
      ground[k] = sampleTerrain(s.ax + dirX * t, s.az + dirZ * t, INFO);
    }
    const lift = Math.min(0.12 * L, (s.mt.model.lieDrop ?? 0) * s.scale + 0.03 * L);
    s.fall = newFall(s.num, dirX, dirZ, L, s.ay, ground, lift, kick);
    s.state = 'falling';
    s.dirX = dirX;
    s.dirZ = dirZ;
    s.theta = s.fall.theta;
    if (s.dmg) {
      // not from inside D01's own callback: next frame
      this.unreg.push(s.dmg);
      s.dmg = null;
    }
    if (s.body) s.body.setBodyType(R.RigidBodyType.KinematicPositionBased, true);
    this.falls.push(s);
    this.dirty = true;
    this.onBroken?.(s.id, s.num, 'fell');
    const pos = _w.set(s.ax - off.x, s.ay, s.az - off.z);
    this.ctx.events.emit('giantFall', { id: s.id, kind: s.ref.model, position: pos, height: s.height, dirX, dirZ });
    // the base gives way: a burst of splinters / rock and a dust ring
    const dmg = this.ctx.damage;
    const r = s.ref.radius * s.scale;
    if (dmg) {
      const look = s.mt.model.material === 'wood' ? 'wood' : 'stone';
      dmg.debris.burst(_v.set(pos.x, pos.y + r * 0.4, pos.z), { count: 16, size: Math.min(6, 1 + r * 0.03), look, speed: 18 });
    }
    this.ctx.fx.dust(_v.set(pos.x, pos.y + 2, pos.z), 3);
  }

  private stepFalls(dt: number): void {
    const off = this.ctx.origin.offset;
    const G2 = CONFIG.terrain.giants;
    for (let i = 0; i < this.falls.length; i++) {
      const s = this.falls[i];
      const f = s.fall;
      if (!f) continue;
      const landed = stepFall(f, dt);
      s.theta = f.theta;
      // the pose: near-band slot + the kinematic body
      this.poseOf(s, off.x, off.z, _m);
      const mesh = s.mt.meshes[0];
      if (mesh && s.slot >= 0 && s.slot < mesh.count) {
        mesh.setMatrixAt(s.slot, _m);
        mesh.instanceMatrix.needsUpdate = true;
      }
      if (s.body) {
        _m.decompose(_p, _q, _s);
        s.body.setNextKinematicTranslation({ x: _p.x, y: _p.y, z: _p.z });
        s.body.setNextKinematicRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
      }
      this.dominoes(s, f);
      // the crown sweeping low: crush what it passes (rate-limited)
      if (f.theta > 0.9 && f.t >= f.crushT) {
        f.crushT = f.t + G2.fall.crushEvery;
        this.crushAlong(s, f, 0.55, 1, false);
      }
      if (landed) {
        this.land(s, f);
        this.falls.splice(i, 1);
        i--;
      }
    }
    this.stats.falling = this.falls.length + this.d03Moving.length;
  }

  /** The falling rod reaches another giant in its path: that one is struck and starts to go too. */
  private dominoes(s: Site, f: Fall): void {
    const L = f.L;
    const sinT = Math.sin(f.theta);
    const cosT = Math.cos(f.theta);
    if (sinT < 0.05) return;
    if (this.sweep) {
      // W04 × B16: the rod's axis for the titan trees in its path (the giants feature)
      _p0.set(s.ax, s.ay, s.az);
      _p1.set(s.ax + f.dirX * L * sinT, s.ay + L * cosT, s.az + f.dirZ * L * sinT);
      this.sweep(s.id, _p0, _p1, Math.max(s.ref.radius * s.scale, 0.1 * L), f.dirX, f.dirZ, L, 1 + Math.min(2, f.omega * 25));
    }
    for (const o of this.sites.values()) {
      if (o === s || o.state !== 'standing') continue;
      const rx = o.ax - s.ax;
      const rz = o.az - s.az;
      const along = rx * f.dirX + rz * f.dirZ;
      if (along <= 0 || along > L * sinT) continue;
      const perp = Math.abs(rx * f.dirZ - rz * f.dirX);
      const reach = o.ref.radius * o.scale + Math.max(s.ref.radius * s.scale, 0.1 * L);
      if (perp > reach) continue;
      // height of the rod above the other giant's base at that distance
      const yRod = s.ay + (along * cosT) / sinT - o.ay;
      if (yRod > o.height * 0.9) continue;
      if (f.struck.includes(o.num)) continue;
      f.struck.push(o.num);
      const off = this.ctx.origin.offset;
      const hitY = o.ay + Math.max(0, Math.min(o.height, yRod));
      const pt = _w.set(o.ax - off.x, hitY, o.az - off.z);
      this.ctx.fx.dust(pt, 2.5);
      this.ctx.damage?.apply({ position: pt, radius: Math.max(20, o.ref.radius * o.scale * 1.5), impulse: 6000, kind: 'crush', source: 'giant.domino' });
      // the struck giant goes the same way (a little deflected by where it was hit)
      const side = rx * f.dirZ - rz * f.dirX;
      const defl = Math.max(-0.35, Math.min(0.35, (side / Math.max(1, reach)) * 0.35));
      const dx = f.dirX + f.dirZ * defl;
      const dz = f.dirZ - f.dirX * defl;
      const kick = 1 + Math.min(2, f.omega * 25);
      // queued: it starts as soon as a fall slot is free (D03's limit), the line keeps going
      this.pendingFalls.push({ site: o, dirX: dx, dirZ: dz, kick, delay: 0.05 });
    }
  }

  /** Crush samples along the rod from fraction a to b of its length (ABSOLUTE, queued: ≤ 2 per frame, no hitch). */
  private crushAlong(s: Site, f: Fall, a: number, b: number, landing: boolean): void {
    const n = landing ? 9 : 4;
    const r = Math.max(15, Math.min(260, s.ref.radius * s.scale * (landing ? 2.4 : 1.6)));
    for (let k = 0; k < n; k++) {
      const u = a + ((b - a) * k) / Math.max(1, n - 1);
      const along = u * f.L * Math.sin(f.theta);
      const y = f.baseY + u * f.L * Math.cos(f.theta);
      const g = groundAlong(f, along);
      if (!landing && y - g > r * 1.5) continue;
      if (this.crushQ.length > 48) break;
      this.crushQ.push({ ax: s.ax + f.dirX * along, y: Math.max(g, y), az: s.az + f.dirZ * along, r, impulse: landing ? 9000 : 4000, legacy: landing && k === Math.floor(n / 2) });
    }
  }

  private crushQ: { ax: number; y: number; az: number; r: number; impulse: number; legacy: boolean }[] = [];

  /** Two queued crush samples per frame: D01 damage ('crush') + trees blown flat. */
  private stepCrush(): void {
    const off = this.ctx.origin.offset;
    for (let i = 0; i < 2 && this.crushQ.length; i++) {
      const c = this.crushQ.shift()!;
      const p = _w.set(c.ax - off.x, c.y, c.az - off.z);
      this.ctx.damage?.apply({ position: p, radius: c.r, impulse: c.impulse, kind: 'crush', source: 'giant.fall', legacyEvent: c.legacy });
      this.ctx.terrain?.blastTrees?.(p, c.r * 1.2);
    }
  }

  private land(s: Site, f: Fall): void {
    const off = this.ctx.origin.offset;
    s.state = 'fallen';
    s.fall = null;
    s.theta = f.theta;
    this.broken.set(s.num, { state: 'fallen', dirX: s.dirX, dirZ: s.dirZ, theta: s.theta });
    if (s.body) {
      this.poseOf(s, off.x, off.z, _m);
      _m.decompose(_p, _q, _s);
      s.body.setBodyType(R.RigidBodyType.Fixed, true);
      s.body.setTranslation({ x: _p.x, y: _p.y, z: _p.z }, true);
      s.body.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
    }
    this.dirty = true;
    const L = f.L;
    const mid = 0.55 * L * Math.sin(f.theta);
    const midG = groundAlong(f, mid);
    const pos = _w.set(s.ax + f.dirX * mid - off.x, midG, s.az + f.dirZ * mid - off.z);
    const energy = 0.5 * s.height * s.height * (s.ref.radius * s.scale) * 9.81;
    this.ctx.events.emit('giantImpact', { position: pos.clone(), length: L, energy });
    this.crushAlong(s, f, 0.15, 1, true);
    // dust wall along the trunk + shock rings (F02) where the trunk and the crown slam down
    const shock = this.ctx.features?.shockwave;
    const big = s.height > 1200;
    for (let k = 0; k < (big ? 3 : 2); k++) {
      const u = big ? [0.3, 0.62, 0.92][k] : [0.4, 0.9][k];
      const along = u * L * Math.sin(f.theta);
      const p = _v.set(s.ax + f.dirX * along - off.x, groundAlong(f, along) + 2, s.az + f.dirZ * along - off.z);
      if (shock) shock.spawn({ position: p, tier: big ? 'huge' : 'medium', reach: Math.min(2600, Math.max(120, s.height * 0.45)), strength: big ? 1.3 : 1, source: 'giant.fall', damage: false });
      else this.ctx.fx.dust(p, 6);
    }
    // a big one near the camera: a breath of slow motion as it hits
    const cam = this.ctx.engine.camera.position;
    const camD = len2(pos.x - cam.x, pos.z - cam.z);
    const SM = CONFIG.terrain.giants.impactSlowmo;
    if (SM.scale < 1 && camD < SM.within && s.height > 500) {
      this.ctx.game.holdTimeScale('giants', SM.scale);
      window.setTimeout(() => this.ctx.game.holdTimeScale('giants', null), SM.seconds * 1000);
    }
    if (!s.ref.extra) this.ctx.events.emit('toast', { text: `🌳 ${GIANT_NAMES[s.ref.model] ?? 'Giant'} down · ${(L / 1000).toFixed(1)} km` }); // W05: landmarks show their own ruin card
  }

  private shatter(s: Site, dirX: number, dirZ: number): void {
    const off = this.ctx.origin.offset;
    const quiet = this.quietBreak;
    this.quietBreak = false;
    s.state = 'shattered';
    s.dirX = dirX;
    s.dirZ = dirZ;
    this.broken.set(s.num, { state: 'shattered', dirX, dirZ, theta: 0, at: performance.now() });
    this.dropColliders(s);
    this.dirty = true;
    this.onBroken?.(s.id, s.num, 'shatter');
    const dmg = this.ctx.damage;
    const m = s.mt.model;
    const look = m.material === 'crystal' ? 'crystal' : m.material === 'ice' ? 'ice' : m.material === 'bone' ? 'bone' : 'stone';
    this.poseOf(s, off.x, off.z, _m);
    let n = 0;
    for (const p of m.parts) {
      if (p.minor || n > 14) continue;
      const c = p.c ?? (p.a && p.b ? [(p.a[0] + p.b[0]) / 2, (p.a[1] + p.b[1]) / 2, (p.a[2] + p.b[2]) / 2] : [0, 0, 0]);
      _v.set(c[0], c[1], c[2]).applyMatrix4(_m);
      dmg?.debris.burst(_v, { count: 10, size: Math.min(8, 2 + s.scale * 3), look, speed: 22, velocity: _w.set(dirX * 12, 6, dirZ * 12) });
      n++;
    }
    const base = _p.set(s.ax - off.x, s.ay, s.az - off.z);
    const r = s.ref.radius * s.scale;
    dmg?.rubble.addPile({ center: base, halfX: r * 1.1, halfZ: r * 0.9, height: Math.min(40, s.height * 0.08), yaw: s.yaw, look });
    dmg?.apply({ position: base, radius: Math.max(30, r * 2), impulse: 8000, kind: 'crush', source: 'giant.shatter', legacyEvent: true });
    this.ctx.features?.shockwave?.spawn({ position: _v.set(base.x, base.y + 2, base.z), tier: 'medium', reach: Math.min(900, Math.max(90, s.height * 0.6)), source: 'giant.shatter', damage: false });
    this.ctx.events.emit('giantImpact', { position: base.clone(), length: s.height, energy: s.height * s.height * r });
    // B13: the crystal fields turn a shattered crystal into the shard rain + resonance chain
    this.ctx.events.emit('giantShatter', { id: s.id, kind: s.ref.model, biome: s.ref.biomeKey, position: _v.set(base.x, base.y, base.z), height: s.height, radius: r, yaw: s.yaw, scale: s.scale, dirX, dirZ, extra: !!s.ref.extra });
    // W05: landmarks show their own ruin card; B13: no toast for small giants (a crystal cascade breaks dozens)
    if (!s.ref.extra && !quiet && s.height >= 70) this.ctx.events.emit('toast', { text: `💥 ${GIANT_NAMES[s.ref.model] ?? 'Giant'} shattered` });
  }

  /** B13: set by breakNow(quiet) for the shatter it starts (no toast). */
  private quietBreak = false;

  lean(id: string, dirX: number, dirZ: number, theta: number): boolean {
    const q = String(id ?? '').toLowerCase().replace(/^giant\./, '');
    for (const s of this.sites.values()) {
      if (s.id !== q) continue;
      if (s.state !== 'standing' || s.st || s.seg) return false;
      const l = len2(dirX, dirZ);
      if (!(l > 1e-6) && theta !== 0) return false;
      if (theta !== 0) {
        s.dirX = dirX / l;
        s.dirZ = dirZ / l;
      }
      s.theta = theta;
      this.dirty = true;
      return true;
    }
    return false;
  }

  breakNow(id: string, dirX: number, dirZ: number, quiet = false): boolean {
    const q = String(id ?? '').toLowerCase().replace(/^giant\./, '');
    let s: Site | null = null;
    for (const o of this.sites.values()) {
      if (o.id === q) {
        s = o;
        break;
      }
    }
    if (!s || s.state !== 'standing') return false;
    this.quietBreak = quiet;
    try {
      return this.breakSite(s, dirX, dirZ, 1);
    } finally {
      this.quietBreak = false;
    }
  }

  /** D01 restore: every giant stands again. */
  restoreAll(): void {
    this.broken.clear();
    this.pendingFalls.length = 0;
    this.crushQ.length = 0;
    for (const s of this.falls) s.fall = null;
    this.falls.length = 0;
    for (const s of this.sites.values()) {
      // W04-b: D03 giants come back through D03's own restore (onD03Restore)
      if (s.state === 'standing' || s.st) continue;
      this.dropColliders(s);
      s.state = 'standing';
      s.theta = 0;
      s.fall = null;
    }
    this.dirty = true;
  }

  // ─────────────────────────────── API ───────────────────────────────

  private info(s: Site, fromAx?: number, fromAz?: number): GiantInfo {
    const cam = this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    const dx = s.ax - (fromAx ?? cam.x + off.x);
    const dz = s.az - (fromAz ?? cam.z + off.z);
    return {
      id: s.id,
      kind: s.ref.model,
      biome: s.ref.biomeKey,
      ax: s.ax,
      ay: s.ay,
      az: s.az,
      height: s.height,
      distance: len2(dx, dz),
      bearing: ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360,
      state: s.state,
      radius: s.ref.radius * s.scale,
      extra: s.ref.extra,
    };
  }

  near(x: number, z: number, r: number): GiantInfo[] {
    const off = this.ctx.origin.offset;
    const ax = x + off.x;
    const az = z + off.z;
    const out: { s: Site; d: number }[] = [];
    for (const s of this.sites.values()) {
      const d = len2(s.ax - ax, s.az - az);
      if (d <= r) out.push({ s, d });
    }
    out.sort((a, b) => a.d - b.d);
    return out.map((o) => this.info(o.s));
  }

  list(n: number, fromAx?: number, fromAz?: number, which: 'giants' | 'extra' | 'all' = 'giants'): GiantInfo[] {
    const cam = this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    const fx = fromAx ?? cam.x + off.x;
    const fz = fromAz ?? cam.z + off.z;
    this.ensureAround(fx, fz);
    const out: { s: Site; d: number }[] = [];
    for (const s of this.sites.values()) {
      if (which !== 'all' && !!s.ref.extra !== (which === 'extra')) continue;
      out.push({ s, d: len2(s.ax - fx, s.az - fz) });
    }
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, Math.max(1, n)).map((o) => this.info(o.s, fx, fz));
  }

  extraSites(): readonly GiantSiteView[] {
    if (this.extraDirty) {
      this.extraDirty = false;
      const L = this.extraList;
      L.length = 0;
      for (const s of this.sites.values()) if (s.ref.extra) L.push(s);
    }
    return this.extraList;
  }

  ensureAround(ax: number, az: number, extras = false): void {
    if (len2(ax - this.blockX, az - this.blockZ) < this.blockR - 9000) return;
    if (extras) {
      if (len2(ax - this.syncEX, az - this.syncEZ) < 2500) return;
      this.syncEX = ax;
      this.syncEZ = az;
    } else {
      if (len2(ax - this.syncX, az - this.syncZ) < 2500) return;
      this.syncX = ax;
      this.syncZ = az;
    }
    const b = giantsAround(ax, az, 9000, CONFIG.game.seed, extras, true); // cached routes only (ASK-T1-mxr3fqsy)
    if (extras) setLivePads(b.recs, b.n); // W05-b: a teleport's landmarks bring their pads before the worker block
    const rules = giantRules();
    for (let k = 0; k < b.n; k++) {
      const o = k * GREC;
      const num = b.recs[o];
      if (this.sites.has(num)) continue;
      const ref = rules[b.recs[o + 1]];
      if (ref?.extra && this.extraFilter && !this.extraFilter(num, b.recs[o + 2], b.recs[o + 4])) continue;
      const mt = ref ? this.modelRT(ref.model) : null;
      if (!ref || !mt) continue;
      const s = this.makeSite(num, ref, mt, b.recs[o + 2], b.recs[o + 3], b.recs[o + 4], b.recs[o + 5], b.recs[o + 6], b.recs[o + 7]);
      s.seen = this.gen;
      this.sites.set(num, s);
      if (ref.extra) this.extraDirty = true;
    }
    this.dirty = true;
  }

  private find(id: string, fromAx?: number, fromAz?: number): Site | null {
    const q = String(id ?? '').toLowerCase().replace(/^giant\./, '');
    const cam = this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    const fx = fromAx ?? cam.x + off.x;
    const fz = fromAz ?? cam.z + off.z;
    const dist = (s: Site) => len2(s.ax - fx, s.az - fz);
    for (const s of this.sites.values()) if (s.id === q) return s;
    const any = !q || q === 'nearest' || q === 'near' || q === 'any';
    if (any || !/^[0-9a-z]{6,}$/.test(q) || !this.sites.size) this.ensureAround(fx, fz);
    // the nearest standing one (of a kind: model, its name or the biome key)
    let best: Site | null = null;
    let bd = Infinity;
    for (const s of this.sites.values()) {
      if (s.state !== 'standing') continue;
      if (any && s.ref.extra) continue; // W05: 'nearest' = the nearest GIANT (landmarks: `landmark …`)
      if (!any) {
        const k = s.ref.model.toLowerCase();
        const name = (GIANT_NAMES[s.ref.model] ?? '').toLowerCase();
        if (!(k.includes(q) || name.includes(q) || s.ref.biomeKey === q)) continue;
      }
      const d = dist(s);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    if (best) return best;
    // not loaded: resolve the id from the seed (fell works on any site within the horizon only). Ids are ≥ 7 base-36
    // digits; 'nearest' and kind words ('tree', 'mushroom' are valid base-36 numbers too) would name a random giant
    // hundreds of km away
    const num = !any && /^[0-9a-z]{7,}$/.test(q) && !isKindWord(q) ? parseInt(q, 36) : NaN;
    if (Number.isFinite(num) && num > 0) {
      const rec = giantSite(num, CONFIG.game.seed);
      if (rec) {
        const ref = giantRules()[rec[1]];
        const mt = ref ? this.modelRT(ref.model) : null;
        if (ref && mt) {
          const s = this.makeSite(num, ref, mt, rec[2], rec[3], rec[4], rec[5], rec[6], rec[7]);
          this.sites.set(num, s);
          if (ref.extra) this.extraDirty = true;
          this.dirty = true;
          return s;
        }
      }
    }
    return null;
  }

  get(id: string, fromAx?: number, fromAz?: number): GiantInfo | null {
    const s = this.find(id, fromAx, fromAz);
    return s ? this.info(s, fromAx, fromAz) : null;
  }

  aimAt(ax: number, az: number): number | null {
    let best: Site | null = null;
    let bd = Infinity;
    for (const s of this.sites.values()) {
      if (s.state === 'shattered') continue;
      const d = len2(s.ax - ax, s.az - az);
      const r = Math.max(60, s.ref.radius * s.scale * 2);
      if (d < r && d < bd) {
        bd = d;
        best = s;
      }
    }
    if (!best) return null;
    return best.state === 'standing' ? best.ay + best.height * 0.6 : best.ay + best.ref.radius * best.scale;
  }

  fell(id: string, dirX: number, dirZ: number, fromAx?: number, fromAz?: number): GiantInfo | null {
    const s = this.find(id, fromAx, fromAz);
    if (!s || s.state !== 'standing') return null;
    if (!(Math.abs(dirX) + Math.abs(dirZ) > 1e-6)) {
      // away from the camera / the point
      const cam = this.ctx.engine.camera.position;
      const o2 = this.ctx.origin.offset;
      dirX = s.ax - (fromAx ?? cam.x + o2.x);
      dirZ = s.az - (fromAz ?? cam.z + o2.z);
    }
    // a fell is a demolition: the base blows first (fx), then it goes
    const off = this.ctx.origin.offset;
    const r = s.ref.radius * s.scale;
    const p = _w.set(s.ax - off.x - (dirX / (len2(dirX, dirZ) || 1)) * r, s.ay + Math.min(40, r * 0.3), s.az - off.z - (dirZ / (len2(dirX, dirZ) || 1)) * r);
    this.ctx.fx.explosionEx?.({ position: p, radius: Math.min(80, 12 + r * 0.35), kind: 'secondary', nearSurface: 'ground', light: true });
    return this.breakSite(s, dirX, dirZ, 1) ? this.info(s, fromAx, fromAz) : null;
  }

  strike(id: string, dirX: number, dirZ: number, kick = 1): boolean {
    const q = String(id ?? '').toLowerCase().replace(/^giant\./, '');
    let s: Site | null = null;
    for (const o of this.sites.values()) {
      if (o.id === q) {
        s = o;
        break;
      }
    }
    if (!s || s.state !== 'standing' || this.pendingFalls.some((p) => p.site === s)) return false;
    const l = len2(dirX, dirZ);
    if (!(l > 1e-6)) return false;
    const ux = dirX / l;
    const uz = dirZ / l;
    // the blow lands on the near side of its trunk, a third of the way up (like a giant's own dominoes)
    const off = this.ctx.origin.offset;
    const oR = s.ref.radius * s.scale;
    const pt = _w.set(s.ax - ux * oR - off.x, s.ay + Math.min(s.height * 0.33, Math.max(20, oR)), s.az - uz * oR - off.z);
    this.ctx.fx.dust(pt, 2.5);
    this.ctx.damage?.apply({ position: pt, radius: Math.max(20, oR * 1.5), impulse: 6000, kind: 'crush', source: 'giant.domino' });
    // queued: it starts as soon as a fall slot is free (D03's limit), never inside someone else's callback
    if (s.state === 'standing') this.pendingFalls.push({ site: s, dirX: ux, dirZ: uz, kick: Math.max(1, Math.min(3, kick)), delay: 0.05 });
    return true;
  }

  /** Bookkeeping for a far model type registered by another module (S01 / W05 / Z04). */
  registerFarModel(typeId: string, geometry: THREE.BufferGeometry, opts?: { glow?: number }): FarModelHandle {
    const cap = CAPS[2];
    const geo = geometry.clone();
    const n = geo.getAttribute('position').count;
    if (!geo.getAttribute('color')) geo.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(n * 3).fill(1), 3));
    if (!geo.getAttribute('normal')) geo.computeVertexNormals();
    if (!geo.getAttribute('aGlow')) geo.setAttribute('aGlow', new THREE.Float32BufferAttribute(new Float32Array(n).fill(opts?.glow ?? 0), 1));
    const inst = new THREE.InstancedBufferAttribute(new Float32Array(cap * IS), IS);
    geo.setAttribute('aInst', inst);
    const mesh = new THREE.InstancedMesh(geo, this.mats[2], cap);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3).fill(1), 3);
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.name = `terrain.giant.far.${typeId}`;
    mesh.userData.owner = typeId;
    this.group.add(mesh);
    const fm = { id: typeId, mesh, inst, list: [] as { ax: number; ay: number; az: number; yaw: number; scale: number }[] };
    this.farModels.push(fm);
    return {
      set: (list) => {
        fm.list = list.slice(0, cap).map((e) => ({ ax: e.ax, ay: e.ay, az: e.az, yaw: e.yaw ?? 0, scale: e.scale ?? 1 }));
        const off = this.ctx.origin.offset;
        this.writeFarModel(fm, off.x, off.z);
      },
      dispose: () => {
        const i = this.farModels.indexOf(fm);
        if (i >= 0) this.farModels.splice(i, 1);
        mesh.removeFromParent();
        geo.dispose();
      },
    };
  }

  private writeFarModel(fm: { mesh: THREE.InstancedMesh; inst: THREE.InstancedBufferAttribute; list: { ax: number; ay: number; az: number; yaw: number; scale: number }[] }, offX: number, offZ: number): void {
    const A = fm.inst.array as Float32Array;
    for (let i = 0; i < fm.list.length; i++) {
      const e = fm.list[i];
      _q.setFromAxisAngle(UP, e.yaw);
      _m.compose(_p.set(e.ax - offX, e.ay, e.az - offZ), _q, _s.setScalar(e.scale));
      fm.mesh.setMatrixAt(i, _m);
      A[i * IS] = 0;
      A[i * IS + 1] = 1;
      A[i * IS + 2] = -NO_CLIP;
      A[i * IS + 3] = NO_CLIP;
    }
    fm.mesh.count = fm.list.length;
    fm.mesh.visible = fm.list.length > 0;
    fm.mesh.instanceMatrix.needsUpdate = true;
    fm.inst.needsUpdate = true;
  }

  dispose(): void {
    this.ctx.tasks.cancel('giants');
    for (const s of this.sites.values()) this.dropColliders(s);
    for (const h of this.unreg) {
      try {
        h.unregister();
      } catch {
        /* gone */
      }
    }
    this.unreg.length = 0;
    this.sites.clear();
    for (const mt of this.models.values()) for (const m of mt.meshes) m?.geometry.dispose();
    this.models.clear();
    for (const fm of this.farModels) fm.mesh.geometry.dispose();
    this.farModels.length = 0;
    for (const lb of this.lmBatch) lb?.dispose();
    this.lmBatch = [null, null, null];
    this.warmBatch?.dispose();
    this.warmBatch = null;
    this.glowMesh.geometry.dispose();
    this.glowMat.dispose();
    for (const m of this.mats) m.dispose();
    this.depthMat.dispose();
    this.warmMesh?.geometry.dispose();
    this.segQ.length = 0;
    this.d03Moving.length = 0;
    this.group.removeFromParent();
  }
}

/** The column segment holding model-space height y (clamped to the first / last). */
function segOfY(y: number[], v: number): number {
  for (let i = 0; i + 1 < y.length; i++) if (v < y[i + 1]) return i;
  return y.length - 2;
}

/** Display names of the shared giant models. */
export const GIANT_NAMES: Record<string, string> = {
  titanTree: 'Titan tree',
  neonTitan: 'Neon titan',
  parasol: 'Giant mushroom',
  colossus: 'Crystal colossus',
  crystalNeedle: 'Crystal spire',
  crystalTower: 'Crystal cluster',
  ribGiant: 'Bone giant',
  sentinel: 'Granite sentinel',
  berg: 'Tabular iceberg',
  monolith: 'Monolith',
};

/** A kind word ('titan', 'tree', 'mushroom', a biome key …), never a display id. */
function isKindWord(q: string): boolean {
  for (const k in GIANT_NAMES) if (k.toLowerCase().includes(q) || GIANT_NAMES[k].toLowerCase().includes(q)) return true;
  if (q === 'titans' || q === 'trees') return true;
  for (const r of giantRules()) if (r.biomeKey === q) return true;
  return false;
}
