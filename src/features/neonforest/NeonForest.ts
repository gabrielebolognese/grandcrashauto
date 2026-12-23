import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { G, groups, RAPIER as R } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import { setUpdateRange } from '../../core/nogc';
import { len2, len3 } from '../../core/math';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DamageHit, DestructibleHandle, DestructiblePart } from '../damage/types';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import { heartCellJob, heartCellKnown, NT, ntCandidate, ntCellJob, ntCellKnown, ntLayout, ntMemoGen, ntPossibleInRect, ntTiers, petalDrop, trunkRadius, type NTLayout, type NTSite, type NTTier, type NTWarm } from '../../terrain/neontitan/gen';
import { arrivalHold } from '../structures/lazyPlaces';
import { warmRegionJob } from '../structures/warmRegion';
import { installAirportPrefetch, warmAirportsJob, warmWaitTick } from '../structures/warmAirports';

/** ASK-T1-mxrd92xi: the scan's warm-up: corridor regions + the airport cells under a candidate's terrain probes. */
const NT_WARM: NTWarm = Object.assign((a: number, b: number, c: number, d: number) => warmRegionJob(a, b, c, d), { airports: warmAirportsJob });
import { NEON_DISTRICT_COLORS } from '../../terrain/neon/kit';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { NF } from './config';
import { createMaterials, NF_UNIFORMS, type NFMaterials } from './material';
import * as M from './models';
import { Petals, type PetalSpawn } from './petals';
import type { FxKit } from '../../fx/kit';

/**
 * B26 · Neon titan forest: the live module (feature `neonforest`). Streams the titan lattice around the camera
 * (sliced scan through ctx.tasks), draws every titan in one of three representations with TIME-based dithered
 * cross-fades (no pop): impostor (1 draw for all), the ~640-tri low tree (1 draw for all), the full model for the
 * nearest few (6 part draws: trunk segments, roots, petal tiers, pods, vines, mushrooms; each slot owns a fixed block
 * of instances in every part mesh). Near the player: fixed colliders, two D01 destructibles (canopy: tiers + pods;
 * trunk: 100 m bands) and ONE D03 structure (stump, 3 thin breakable cuts, 3 trunk pieces) that runs every fall:
 * a trunk band that dies breaks the cut below it, D03 topples everything above away from the hit (kinematic hinge,
 * crush sweep, sonic boom, landing show), we draw what it writes, fold the parasols as it goes, and on landing pop
 * every pod, shatter the tiers into gliding petals and send a coloured shock ring out. ABSOLUTE state everywhere;
 * meshes live in one top-level group (core shifts it), instances are written relative to it.
 */

/** D03 segments: stump · cut 1 · piece A · cut 2 · piece B · cut 3 · piece C (× H). */
const CUTS = [0, 0.04, 0.065, 0.35, 0.38, 0.68, 0.71, 1.0];
const NSEG = 7;
const ST_STAND = 0;
const ST_FALL = 1;
const ST_DOWN = 2;
/** Instances per slot in each part mesh. */
const TB = 8;
const RB = 12;
const KB = 6;
const PB = 32;
const VB = 120;
const SB = 12;

const UP = new THREE.Vector3(0, 1, 0);
const ZERO16 = new Float32Array(16);
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _m3 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _vScan = new THREE.Vector3();
const _s = new THREE.Vector3();
const _one = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Color();
const SEGD: THREE.Matrix4[] = Array.from({ length: NSEG }, () => new THREE.Matrix4());
const SEGR: THREE.Matrix4[] = Array.from({ length: NSEG }, () => new THREE.Matrix4());
const PS: PetalSpawn = { ax: 0, y: 0, az: 0, yaw: 0, L: 1, W: 1, r: 1, g: 1, b: 1, vx: 0, vy: 0, vz: 0, fall: 30 };
const _e = new THREE.Euler();
export const GROVE = ['pink', 'green', 'cyan', 'orange', 'violet'];

/** Fx particle kit (GPU pools) or null. */
function fxKit(ctx: GameContext): FxKit | null {
  const k = ctx.fx as unknown as Partial<FxKit>;
  return k && k.s && k.glow && k.main && typeof k.time === 'number' ? (k as FxKit) : null;
}

/** Full-model priority: falling / fallen titans and the Heart Tree first, then the nearest. */
function byPriority(a: Tree, b: Tree): number {
  return (a.state !== ST_STAND || a.s.heart ? -1e9 : 0) + a.d - ((b.state !== ST_STAND || b.s.heart ? -1e9 : 0) + b.d);
}

/** The segment a height belongs to (inside a cut: the piece above it). */
export function segOf(y: number, H: number): number {
  const f = y / H;
  for (let k = NSEG - 1; k >= 0; k--) {
    if (f >= CUTS[k]) return k === 1 || k === 3 || k === 5 ? k + 1 : k;
  }
  return 0;
}

export interface Tree {
  s: NTSite;
  tiers: NTTier[];
  L: NTLayout | null;
  col: THREE.Color;
  ph: number;
  d: number;
  imp: number;
  impOut: number;
  l1: number;
  l1Out: number;
  slot: number;
  slotOut: number;
  state: number;
  body: RAPIER.RigidBody | null;
  colH: number[];
  /** Per collider: D03 segment it rides, kind (0 trunk, 1 tier, 2 pod, 3 root, 4 mushroom), pod index (-1). */
  colSeg: number[];
  colKind: number[];
  colPod: number[];
  st: StructureHandle | null;
  /** ABSOLUTE pose of each D03 segment (x, y, z, qx, qy, qz, qw) and its mode (0 rest, 1 moved, 2 gone). */
  segPose: Float64Array;
  segMode: Uint8Array;
  segDirty: boolean;
  dmgC: DestructibleHandle | null;
  dmgT: DestructibleHandle | null;
  podGone: Uint8Array | null;
  podAt: Float64Array | null;
  podChain: Int32Array | null;
  /** Petal bits per tier (2 numbers: petals 0–19, 20–39). */
  masks: Float64Array;
  tierGone: Uint8Array;
  fold: number;
  crush: number;
  crushT: number;
  damaged: boolean;
  fallT: number;
  landed: boolean;
  /** Falling members (segment indices ≥ this moved). */
  fallFrom: number;
  shroomY: Float64Array | null;
  /** Root feet: ground under each foot relative to the base (m). */
  rootY: Float64Array | null;
  /** Keep its physics until this game time (a fell / topple is queued in D03). */
  pin: number;
  /** ASK-T1-mxr5wql0: its highway region warmed + layout / feet computed in ctx.tasks (0 no, 1 queued, 2 ready). */
  warm: number;
}

/** One part mesh (or pool mesh) with its instanced attributes and a per-frame dirty range. */
class Pool {
  readonly mesh: THREE.InstancedMesh;
  readonly a: Record<string, THREE.InstancedBufferAttribute> = {};
  readonly list: THREE.InstancedBufferAttribute[] = [];
  private lo = Infinity;
  private hi = -1;
  constructor(name: string, geo: THREE.BufferGeometry, mat: THREE.Material, readonly cap: number, specs: [string, number][]) {
    for (const [n, size] of specs) {
      const at = new THREE.InstancedBufferAttribute(new Float32Array(cap * size), size);
      at.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute(n, at);
      this.a[n] = at;
      this.list.push(at);
    }
    this.mesh = new THREE.InstancedMesh(geo, mat, cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    this.mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.name = name;
    this.mesh.userData.perfOwner = 'neonforest';
  }
  dirty(i: number, n = 1): void {
    if (i < this.lo) this.lo = i;
    if (i + n - 1 > this.hi) this.hi = i + n - 1;
  }
  flush(): void {
    if (this.hi < this.lo) return;
    const lo = this.lo;
    const n = this.hi - lo + 1;
    setUpdateRange(this.mesh.instanceMatrix, n * 16, lo * 16);
    setUpdateRange(this.mesh.instanceColor!, n * 3, lo * 3);
    for (const at of this.list) setUpdateRange(at, n * at.itemSize, lo * at.itemSize);
    this.lo = Infinity;
    this.hi = -1;
  }
  setMatrix(i: number, m: THREE.Matrix4 | null): void {
    const arr = this.mesh.instanceMatrix.array as Float32Array;
    if (m) m.toArray(arr, i * 16);
    else arr.set(ZERO16, i * 16);
  }
  setColor(i: number, c: THREE.Color): void {
    const arr = this.mesh.instanceColor!.array as Float32Array;
    arr[i * 3] = c.r;
    arr[i * 3 + 1] = c.g;
    arr[i * 3 + 2] = c.b;
  }
  set4(name: string, i: number, x: number, y: number, z: number, w: number): void {
    const arr = this.a[name].array as Float32Array;
    const k = i * 4;
    arr[k] = x;
    arr[k + 1] = y;
    arr[k + 2] = z;
    arr[k + 3] = w;
  }
  get(name: string, i: number, c: number): number {
    return (this.a[name].array as Float32Array)[i * 4 + c];
  }
  setc(name: string, i: number, c: number, v: number): void {
    (this.a[name].array as Float32Array)[i * 4 + c] = v;
  }
  /** Copy instance src → dst (swap-remove). */
  move(src: number, dst: number): void {
    const im = this.mesh.instanceMatrix.array as Float32Array;
    im.copyWithin(dst * 16, src * 16, src * 16 + 16);
    const ic = this.mesh.instanceColor!.array as Float32Array;
    ic.copyWithin(dst * 3, src * 3, src * 3 + 3);
    for (const at of this.list) {
      const s = at.itemSize;
      (at.array as Float32Array).copyWithin(dst * s, src * s, src * s + s);
    }
  }
}

/** Titan cells (centre distance, m) the scan settles even during an arrival; farther cold ones wait (ASK-T1-mxr2b6m4). */
const ARRIVAL_NEAR = 4000;

export class NeonForest implements FeatureSystem {
  readonly name = 'neonforest';
  readonly trees = new Map<number, Tree>();
  readonly group = new THREE.Group();
  private mats: NFMaterials | null = null;
  private pTrunk!: Pool;
  private pRoot!: Pool;
  private pTier!: Pool;
  private pPod!: Pool;
  private pVine!: Pool;
  private pShroom!: Pool;
  private pL1!: Pool;
  private pImp!: Pool;
  petals: Petals | null = null;
  private pools: Pool[] = [];
  /** Additive pod halos (no-bloom tiers): shares the pod mesh's buffers, +1 draw. */
  private halo: THREE.InstancedMesh | null = null;
  private whipX = NaN;
  private whipY = 0;
  private whipZ = 0;
  private impOwners: Tree[] = [];
  private l1Owners: Tree[] = [];
  private slotOwner: (Tree | null)[] = [];
  private slotsUsed = 0;
  private ready = false;
  private offs: (() => void)[] = [];
  // scan
  private scanning = false;
  /** The scan waits for an arrival hold (ASK-T1-mxr2b6m4): the task slice ends at once. */
  private parked = false;
  private scanGen = 0;
  private scanX = NaN;
  private scanZ = NaN;
  private scanT = 0;
  private reach = 0;
  private memoGen = -1;
  private frame = 0;
  /** Scan cells (reused): lattice i / j, distance, the nearest-first order. */
  private cI = new Int32Array(0);
  private cJ = new Int32Array(0);
  private cD = new Float64Array(0);
  private cO = new Uint32Array(0);
  private seen = new Set<number>();
  // events
  private popTrees = new Set<Tree>();
  private chains = new Map<number, { n: number; pending: number; x: number; y: number; z: number }>();
  private chainSeq = 1;
  private blastT = 0;
  private blastN = 0;
  private colBuildT = 0;
  readonly stats = { trees: 0, lod0: 0, lod1: 0, imp: 0, falling: 0, fallen: 0, popped: 0, petals: 0, colliders: 0, scanMs: 0 };
  /** Nearest Heart Tree (ABSOLUTE) known to the scan. */
  heart: NTSite | null = null;
  private heartT = -100;
  private inForestW = 0;
  /** Hooks for index.ts (pollen storms, heart). */
  onUpdate: ((dt: number) => void) | null = null;

  constructor(readonly ctx: GameContext) {
    this.group.name = 'neonforest';
    this.group.userData.perfOwner = 'neonforest';
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    installAirportPrefetch(this.ctx); // ASK-T1-mxrih38l: the warm jobs' cold airport cells go to the placement worker
    const mats = (this.mats = createMaterials());
    const slots = this.maxSlots();
    this.slotOwner = new Array(slots).fill(null);
    this.pTrunk = new Pool('neonforest.trunk', M.trunkGeometry(), mats.trunk, slots * TB, [['aSeg', 4], ['aTr', 4]]);
    this.pRoot = new Pool('neonforest.roots', M.rootGeometry(), mats.root, slots * RB, [['aRoot', 4], ['aRoot2', 4], ['aTr', 4]]);
    this.pTier = new Pool('neonforest.tiers', M.tierGeometry(), mats.tier, slots * KB, [['aTier', 4], ['aMask', 4], ['aTr', 4]]);
    this.pPod = new Pool('neonforest.pods', M.podGeometry(), mats.pod, slots * PB, [['aTr', 4]]);
    this.pVine = new Pool('neonforest.vines', M.vineGeometry(), mats.vine, slots * VB, [['aVine', 4], ['aTr', 4]]);
    this.pShroom = new Pool('neonforest.shrooms', M.shroomGeometry(), mats.shroom, slots * SB, [['aTr', 4]]);
    const treeAttrs: [string, number][] = [['aT0', 4], ['aT1', 4], ['aT2', 4], ['aTB', 4], ['aTr', 4]];
    this.pL1 = new Pool('neonforest.lod1', M.lod1Geometry(), mats.lod1, 512, treeAttrs);
    this.pImp = new Pool('neonforest.impostors', M.impostorGeometry(), mats.imp, 4096, treeAttrs);
    this.petals = new Petals(this.ctx, mats.glider);
    const P = this.ctx.perf;
    for (const k of Object.keys(this.sp) as (keyof NeonForest['sp'])[]) this.sp[k] = P.id(`neonforest.${k}`);
    this.pools = [this.pTrunk, this.pRoot, this.pTier, this.pPod, this.pVine, this.pShroom, this.pL1, this.pImp];
    for (const p of this.pools) this.group.add(p.mesh);
    const halo = (this.halo = new THREE.InstancedMesh(this.pPod.mesh.geometry, mats.halo, slots * PB));
    halo.instanceMatrix = this.pPod.mesh.instanceMatrix;
    halo.instanceColor = this.pPod.mesh.instanceColor;
    halo.count = 0;
    halo.frustumCulled = false;
    halo.renderOrder = 2;
    halo.name = 'neonforest.podHalos';
    halo.userData.perfOwner = 'neonforest';
    this.group.add(halo);
    this.group.add(this.petals.mesh);
    this.ctx.engine.scene.add(this.group);
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('damage.restored', (e) => {
        if (!e.near) this.restoreAll();
      }),
      ev.on('qualityChanged', ({ governed }) => {
        if (governed) return; // T1 hook (Z10): keyed on the level, which governed steps keep
        this.scanX = NaN;
      }),
      ev.on('blast', (e) => this.onBlast(e.position, e.tier, e.radius)),
    );
    try {
      warmMaterials(this.ctx, [
        { material: mats.trunk, instanced: 'color', geometry: this.pTrunk.mesh.geometry },
        { material: mats.root, instanced: 'color', geometry: this.pRoot.mesh.geometry },
        { material: mats.tier, instanced: 'color', geometry: this.pTier.mesh.geometry },
        { material: mats.pod, instanced: 'color', geometry: this.pPod.mesh.geometry },
        { material: mats.vine, instanced: 'color', geometry: this.pVine.mesh.geometry },
        { material: mats.shroom, instanced: 'color', geometry: this.pShroom.mesh.geometry },
        { material: mats.lod1, instanced: 'color', geometry: this.pL1.mesh.geometry },
        { material: mats.imp, instanced: 'color', geometry: this.pImp.mesh.geometry },
        { material: mats.glider, instanced: 'color', geometry: this.petals.mesh.geometry },
        { material: mats.halo, instanced: 'color', geometry: this.pPod.mesh.geometry },
      ]);
    } catch (err) {
      console.warn('[neonforest] warm-up failed', err);
    }
    this.ready = true;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ctx.tasks.cancel('neonforest');
    for (const t of this.trees.values()) this.dropPhysics(t, true);
    this.trees.clear();
    this.group.removeFromParent();
    for (const p of [this.pTrunk, this.pRoot, this.pTier, this.pPod, this.pVine, this.pShroom, this.pL1, this.pImp]) p?.mesh.geometry.dispose();
    this.halo = null;
    this.petals?.dispose();
    if (this.mats) for (const m of Object.values(this.mats)) m.dispose();
    this.ready = false;
  }

  // ─────────────────────────────── helpers ───────────────────────────────
  private qLevel(): string {
    const l = this.ctx.quality.level;
    return l === 'low' || l === 'high' ? l : 'medium';
  }
  private maxSlots(): number {
    return Math.max(NF.slots.low, NF.slots.medium, NF.slots.high);
  }
  private q<T>(rec: Record<string, T>): T {
    return rec[this.qLevel()] ?? rec.medium;
  }
  /** Camera, ABSOLUTE. */
  camAbs(out: THREE.Vector3): THREE.Vector3 {
    const c = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return out.set(c.x + o.x, c.y, c.z + o.z);
  }
  /** Player focus (controlled thing, else camera), ABSOLUTE. */
  focusAbs(out: THREE.Vector3): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return out.set(f.x + o.x, f.y, f.z + o.z);
  }
  /** Group-space origin (ABSOLUTE of the group's local zero). */
  private gx(): number {
    return this.ctx.origin.offset.x + this.group.position.x;
  }
  private gz(): number {
    return this.ctx.origin.offset.z + this.group.position.z;
  }
  now(): number {
    return GLOBAL_UNIFORMS.uTime.value;
  }
  /** Is the forest around (camera within the scan, trees known)? */
  get active(): boolean {
    return this.trees.size > 0;
  }
  /** Biome weight near the camera (refreshed ~1 Hz). */
  get forestWeight(): number {
    return this.inForestW;
  }

  private newTree(s: NTSite): Tree {
    const col = new THREE.Color().setHex(NEON_DISTRICT_COLORS[s.col] ?? 0xff2fa0);
    const tiers = ntTiers(s);
    const masks = new Float64Array(tiers.length * 2);
    for (let k = 0; k < tiers.length; k++) {
      const n = tiers[k].n;
      masks[k * 2] = n >= 20 ? 0xfffff : (1 << n) - 1;
      masks[k * 2 + 1] = n > 20 ? (1 << (n - 20)) - 1 : 0;
    }
    return {
      s, tiers, L: null, col, ph: (s.seed % 1000) / 1000, d: Infinity,
      imp: -1, impOut: 0, l1: -1, l1Out: 0, slot: -1, slotOut: 0,
      state: ST_STAND, body: null, colH: [], colSeg: [], colKind: [], colPod: [], st: null,
      segPose: new Float64Array(NSEG * 7), segMode: new Uint8Array(NSEG), segDirty: false,
      dmgC: null, dmgT: null, podGone: null, podAt: null, podChain: null,
      masks, tierGone: new Uint8Array(tiers.length), fold: 0, crush: 0, crushT: -10, damaged: false, fallT: 0, landed: false,
      fallFrom: NSEG, shroomY: null, rootY: null, pin: 0, warm: 0,
    };
  }

  layout(t: Tree): NTLayout {
    if (!t.L) {
      t.L = ntLayout(t.s, this.ctx.quality.isMobile ? NF.phoneVines : 1);
      const np = t.L.pods.length;
      t.podGone = new Uint8Array(np);
      t.podAt = new Float64Array(np);
      t.podChain = new Int32Array(np);
    }
    return t.L;
  }

  // ─────────────────────────────── scan ───────────────────────────────
  private farReach(): number {
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    let g = 0;
    try {
      // ASK-T1-mxr5wql0: the pure (uncarved) height: groundHeightAt under a far air arrival routed its corridors in ONE call
      g = sampleTerrain(cam.x + o.x, cam.z + o.z, this.hInfo);
    } catch {
      /* streaming */
    }
    if (!Number.isFinite(g)) g = 0;
    const agl = Math.max(0, cam.y - g);
    return Math.min(NF.farCap, this.q(NF.far) * (1 + agl / NF.aglK));
  }

  private hInfo = newInfo();
  /** Perf spans (ASK-T1-mxr5wql0). */
  private sp = { scan: -1, drop: -1, lod: -1, colliders: -1, falls: -1, pods: -1, timers: -1, petals: -1, hooks: -1, flush: -1, warm: -1 };

  /**
   * ASK-T1-mxr5wql0: a titan about to get its full model / colliders first warms its highway region in slices and
   * computes its layout, root feet and mushroom feet in ctx.tasks (cold `groundHeightAt` around a far arrival routed
   * every corridor in one call: the 0.7–0.9 s neonforest frames). Until then the low tree stands in.
   */
  private warmTree(t: Tree): void {
    if (t.warm !== 0) return;
    t.warm = 1;
    const s = t.s;
    const R0 = 450;
    const job = (function* (self: NeonForest): Generator<void, void, void> {
      yield* warmRegionJob(s.ax - R0, s.az - R0, s.ax + R0, s.az + R0);
      self.layout(t);
      yield;
      self.rootFeet(t);
      yield;
      self.shroomFeet(t);
    })(this);
    const gen = this.memoGen;
    this.ctx.tasks.enqueue('neonforest', () => {
      if (gen !== this.memoGen) return true; // memo rebuilt: a new record will warm itself
      const P = this.ctx.perf;
      P.begin(this.sp.warm);
      try {
        const t0 = performance.now();
        for (;;) {
          const w0 = warmWaitTick();
          if (job.next().done) {
            t.warm = 2;
            return true;
          }
          // ASK-T1-mxrih38l: waiting for the airport placement worker: end the slice (no spinning)
          if (warmWaitTick() !== w0 || performance.now() - t0 > 1.5) return false;
        }
      } catch (err) {
        reportError('[neonforest] warm failed', err);
        t.warm = 2; // fall back to the sync probes
        return true;
      } finally {
        P.end(this.sp.warm);
      }
    }, 1);
  }

  private startScan(): void {
    if (this.scanning) return;
    const p = this.camAbs(_v);
    this.scanX = p.x;
    this.scanZ = p.z;
    this.scanT = NF.rescanEvery;
    const reach = (this.reach = this.farReach());
    if (!ntPossibleInRect(p.x - reach, p.z - reach, p.x + reach, p.z + reach)) {
      if (this.trees.size) this.dropFar(p.x, p.z, 0, true);
      this.heart = null;
      return;
    }
    this.scanning = true;
    const gen = ++this.scanGen;
    const job = this.scanJob(p.x, p.z, reach, gen);
    this.ctx.tasks.enqueue('neonforest', () => {
      if (gen !== this.scanGen) return true; // a stale scan: whoever bumped scanGen reset `scanning` (a new scan may run)
      // ASK-T1-mxrih38l: the focus jumped away (a teleport while update() doesn't run): this scan is for the old place
      const f = this.camAbs(_vScan);
      if (Math.max(Math.abs(f.x - this.scanX), Math.abs(f.z - this.scanZ)) > this.jumpDist()) {
        this.scanGen++;
        this.scanning = false;
        this.parked = false;
        return true;
      }
      this.ctx.perf.begin(this.sp.scan);
      try {
        return this.scanSlice(job);
      } finally {
        this.ctx.perf.end(this.sp.scan);
      }
    }, 1);
  }

  /** A focus move that makes a running scan stale (a jump): ≥ 2 km, 30 % of the reach (fast planes keep their scan). */
  private jumpDist(): number {
    return Math.max(2000, (this.reach || 0) * 0.3);
  }

  private scanSlice(job: Generator<void, void, void>): boolean {
    const t0 = performance.now();
    for (;;) {
      let r: IteratorResult<void, void>;
      const w0 = warmWaitTick();
      try {
        r = job.next();
      } catch (err) {
        reportError('[neonforest] scan failed', err);
        this.scanning = false;
        return true;
      }
      if (r.done) {
        this.scanning = false;
        this.stats.scanMs = Math.round(performance.now() - t0);
        return true;
      }
      if (this.parked || warmWaitTick() !== w0) {
        this.parked = false; // waiting for the arrival hold / the airport worker: end this slice
        return false;
      }
      if (performance.now() - t0 > 1.6) return false;
    }
  }

  private *scanJob(x: number, z: number, reach: number, gen: number): Generator<void, void, void> {
    const seed = CONFIG.game.seed;
    const C = NT.cell;
    const i0 = Math.floor((x - reach) / C);
    const i1 = Math.floor((x + reach) / C);
    const j0 = Math.floor((z - reach) / C);
    const j1 = Math.floor((z + reach) / C);
    const cap = (i1 - i0 + 1) * (j1 - j0 + 1);
    if (this.cI.length < cap) {
      const n = Math.ceil(cap * 1.25);
      this.cI = new Int32Array(n);
      this.cJ = new Int32Array(n);
      this.cD = new Float64Array(n);
      this.cO = new Uint32Array(n);
    }
    const CI = this.cI;
    const CJ = this.cJ;
    const CD = this.cD;
    const CO = this.cO;
    let m = 0;
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++) {
        const d = len2((i + 0.5) * C - x, (j + 0.5) * C - z);
        if (d >= reach + C) continue;
        CI[m] = i;
        CJ[m] = j;
        CD[m] = d;
        CO[m] = m;
        m++;
      }
    CO.subarray(0, m).sort((a, b) => CD[a] - CD[b]);
    const seen = this.seen;
    seen.clear();
    // Heart Trees (20 km cells) first: few, and the places list wants the nearest
    let best: NTSite | null = null;
    let bestD = Infinity;
    const HC = NT.heartCell;
    const hr = Math.ceil(reach / HC) + 1;
    const hi0 = Math.floor(x / HC);
    const hj0 = Math.floor(z / HC);
    let hk = 0;
    for (let di = -hr; di <= hr; di++)
      for (let dj = -hr; dj <= hr; dj++) {
        // ASK-T1-mxrih38l: a cold Heart cell whose tree can't be within ARRIVAL_NEAR waits for the arrival to end
        if (heartCellKnown(hi0 + di, hj0 + dj, seed) === undefined) {
          const bx0 = (hi0 + di + 0.2) * HC, bx1 = (hi0 + di + 0.8) * HC;
          const bz0 = (hj0 + dj + 0.2) * HC, bz1 = (hj0 + dj + 0.8) * HC;
          const ex = x < bx0 ? bx0 - x : x > bx1 ? x - bx1 : 0;
          const ez = z < bz0 ? bz0 - z : z > bz1 ? z - bz1 : 0;
          if (ex * ex + ez * ez > ARRIVAL_NEAR * ARRIVAL_NEAR)
            while (arrivalHold(this.ctx)) {
              this.parked = true;
              yield;
              if (gen !== this.scanGen) return;
            }
        }
        // ASK-T1-mxr2b6m4: a cold heart warms its highway region in slices before its corridor test
        const h = yield* heartCellJob(hi0 + di, hj0 + dj, NT_WARM, seed);
        if (++hk % 6 === 0) yield;
        if (gen !== this.scanGen) return;
        if (!h) continue;
        const d = len2(h.ax - x, h.az - z);
        if (d < bestD) {
          bestD = d;
          best = h;
        }
        if (d <= reach) {
          seen.add(h.key);
          this.ensureTree(h, d);
        }
      }
    this.heart = best;
    let k = 0;
    for (let q = 0; q < m; q++) {
      if (gen !== this.scanGen) return;
      const c = CO[q];
      const ci = CI[c], cj = CJ[c];
      let s: NTSite | null | undefined = ntCellKnown(ci, cj, seed);
      if (s === undefined) {
        if (ntCandidate(ci, cj, seed)) {
          // ASK-T1-mxr2b6m4: cold far cells wait for the arrival to end (the titans around you come first); a cold cell
          // warms its highway region in slices (routes, airport cells, pads) and ends its slice
          while (CD[c] > ARRIVAL_NEAR && arrivalHold(this.ctx)) {
            this.parked = true;
            yield;
            if (gen !== this.scanGen) return;
          }
          s = yield* ntCellJob(ci, cj, NT_WARM, seed);
          yield;
          if (gen !== this.scanGen) return;
        } else s = null;
      } else if (++k % 48 === 0) yield;
      if (!s) continue;
      const d = len2(s.ax - x, s.az - z);
      if (d > reach) continue;
      seen.add(s.key);
      if (this.ensureTree(s, d)) yield;
    }
    this.dropFar(x, z, reach * 1.15, false);
    this.stats.trees = this.trees.size;
  }

  /** Record for a site (created when missing). true = new. */
  private ensureTree(s: NTSite, d: number): boolean {
    let t = this.trees.get(s.key);
    if (t && t.s !== s) {
      // memo was rebuilt (same key, new object): keep the record, adopt the new site
      t.s = s;
    }
    if (t) {
      t.d = Math.min(t.d, d);
      return false;
    }
    t = this.newTree(s);
    t.d = d;
    this.trees.set(s.key, t);
    return true;
  }

  /** Forget records beyond `keep` (not seen by this scan) unless they hold destruction. */
  private dropFar(x: number, z: number, keep: number, all: boolean): void {
    for (const [key, t] of this.trees) {
      const d = len2(t.s.ax - x, t.s.az - z);
      if (!all && (this.seen.has(key) || d <= keep)) continue;
      if (t.state !== ST_STAND && d < NF.fallenKeep) continue;
      if (t.damaged && !all && d < keep * 3) {
        // a wrecked titan out of reach: free its GPU / physics, keep its state
        this.releaseLods(t, true);
        this.dropPhysics(t, false);
        continue;
      }
      this.releaseLods(t, true);
      this.dropPhysics(t, true);
      this.trees.delete(key);
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    if (!this.ready) return;
    const ctx = this.ctx;
    const P = ctx.perf;
    const S = this.sp;
    this.frame++;
    // glow without bloom (phones / medium)
    const bloom = !!ctx.quality.current.bloom;
    NF_UNIFORMS.uNFGlow.value = bloom ? NF.glowBloom : NF.glowNoBloom;
    NF_UNIFORMS.uNFFade.value = NF.fade;
    NF_UNIFORMS.uNFSap.value = NF.sapSpeed;
    const cam = ctx.engine.camera as THREE.PerspectiveCamera;
    const h = ctx.engine.renderer.domElement.clientHeight || 720;
    NF_UNIFORMS.uNFPx.value = (((cam.fov ?? 60) * Math.PI) / 180) / Math.max(200, h);
    if (this.halo) {
      this.halo.visible = !bloom && this.pPod.mesh.count > 0;
      this.halo.count = this.pPod.mesh.count;
    }
    this.updateWhip(dt);
    // memo rebuilt (seed / forced biome): everything is new
    const mg = ntMemoGen();
    if (mg !== this.memoGen) {
      this.memoGen = mg;
      this.scanGen++;
      this.scanning = false;
      this.dropFar(0, 0, 0, true);
      this.scanX = NaN;
    }
    const p = this.camAbs(_v3);
    this.scanT -= dt;
    // a jump (teleport) while a scan runs / waits for the arrival hold: that scan is for the old place, drop it
    if (this.scanning && Math.max(Math.abs(p.x - this.scanX), Math.abs(p.z - this.scanZ)) > this.jumpDist()) {
      this.scanGen++;
      this.scanning = false;
      this.parked = false;
      // the old place's titans go now (the new scan may wait for the hold before its own dropFar)
      this.seen.clear();
      P.begin(S.drop);
      this.dropFar(p.x, p.z, this.reach * 1.15, false);
      P.end(S.drop);
    }
    if (!this.scanning && (!(len2(p.x - this.scanX, p.z - this.scanZ) < NF.rescanMove) || this.scanT <= 0)) {
      P.begin(S.drop);
      this.startScan();
      P.end(S.drop);
    }
    if (this.frame % 60 === 0) {
      try {
        this.inForestW = ctx.terrain?.biomeWeightNear?.(NT.key, 3000) ?? 0;
      } catch {
        this.inForestW = 0;
      }
    }
    if (this.trees.size) {
      if (this.frame % Math.max(1, NF.lodEvery | 0) === 0) {
        P.begin(S.lod);
        this.lodPass();
        P.end(S.lod);
      }
      P.begin(S.colliders);
      this.colliderPass(dt);
      P.end(S.colliders);
      P.begin(S.falls);
      this.updateFalls(dt);
      P.end(S.falls);
      P.begin(S.pods);
      this.updatePods();
      P.end(S.pods);
    }
    P.begin(S.timers);
    this.runTimers();
    P.end(S.timers);
    P.begin(S.petals);
    this.petals?.update(dt, this.gx(), this.gz());
    this.stats.petals = this.petals?.n ?? 0;
    P.end(S.petals);
    P.begin(S.hooks);
    this.onUpdate?.(dt);
    P.end(S.hooks);
    P.begin(S.flush);
    this.rebaseIfFar();
    this.flushAll();
    P.end(S.flush);
  }

  /** Vines bend away from the player when it tears past them fast (shader uniform, velocity from the focus). */
  private updateWhip(dt: number): void {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const U = NF_UNIFORMS;
    const o = this.ctx.origin.offset;
    const ax = f.x + o.x;
    const az = f.z + o.z;
    if (this.whipX === this.whipX && dt > 1e-4) {
      const k = Math.min(1, dt * 6);
      const vx = (ax - this.whipX) / dt;
      const vy = (f.y - this.whipY) / dt;
      const vz = (az - this.whipZ) / dt;
      const V = U.uNFWhipV.value;
      // a teleport is not a velocity
      if (vx * vx + vy * vy + vz * vz < 1e6) V.set(V.x + (vx - V.x) * k, V.y + (vy - V.y) * k, V.z + (vz - V.z) * k);
      else V.set(0, 0, 0);
    }
    this.whipX = ax;
    this.whipY = f.y;
    this.whipZ = az;
    const sp2 = U.uNFWhipV.value.lengthSq();
    U.uNFWhip.value.set(f.x, f.y, f.z, this.slotsUsed > 0 && sp2 > 900 ? 95 : 0);
  }

  private flushAll(): void {
    // empty pools skip the renderer entirely
    for (const p of this.pools) p.mesh.visible = p.mesh.count > 0;
    if (this.petals) this.petals.mesh.visible = this.petals.n > 0;
    this.pTrunk.flush();
    this.pRoot.flush();
    this.pTier.flush();
    this.pPod.flush();
    this.pVine.flush();
    this.pShroom.flush();
    this.pL1.flush();
    this.pImp.flush();
  }

  /** The group drifts by every origin shift: past 40 km re-centre it and rewrite every instance. */
  private rebaseIfFar(): void {
    const gp = this.group.position;
    if (Math.abs(gp.x) < 40000 && Math.abs(gp.z) < 40000) return;
    gp.set(0, 0, 0);
    for (const t of this.trees.values()) {
      if (t.imp >= 0) this.writeTreeInst(this.pImp, t.imp, t, this.pImp.get('aTr', t.imp, 0), this.pImp.get('aTr', t.imp, 1));
      if (t.l1 >= 0) this.writeTreeInst(this.pL1, t.l1, t, this.pL1.get('aTr', t.l1, 0), this.pL1.get('aTr', t.l1, 1));
      if (t.slot >= 0) this.writeSlot(t, this.pTrunk.get('aTr', t.slot * TB, 0), this.pTrunk.get('aTr', t.slot * TB, 1));
    }
  }

  // ─────────────────────────────── LOD ───────────────────────────────
  private lodPass(): void {
    const now = this.now();
    const p = this.camAbs(_v3);
    const lod0 = this.q(NF.lod0);
    const lod1 = this.q(NF.lod1);
    const far = this.reach || this.q(NF.far);
    const hy = NF.hyst;
    const nearMax = this.q(NF.near);
    const slotMax = Math.min(this.slotOwner.length, this.q(NF.slots));
    // candidates for the full model: falling / fallen ones within keep, then the nearest standing ones
    const cand = this.candTmp;
    cand.length = 0;
    let falling = 0;
    let fallen = 0;
    for (const t of this.trees.values()) {
      t.d = len2(t.s.ax - p.x, t.s.az - p.z);
      if (t.state === ST_FALL) falling++;
      else if (t.state === ST_DOWN) fallen++;
      const in0 = t.slot >= 0 && t.slotOut === 0;
      // the Heart Tree keeps its full model (and its core) out to the low-tree range
      const r0 = t.s.heart ? lod1 : lod0;
      if (t.state !== ST_STAND ? t.d < NF.fallenKeep : t.d < r0 + (in0 ? hy : -hy)) cand.push(t);
    }
    this.stats.falling = falling;
    this.stats.fallen = fallen;
    cand.sort(byPriority);
    let standing = 0;
    let used = 0;
    const want0 = this.want0;
    want0.clear();
    for (const t of cand) {
      if (used >= slotMax) break;
      if (t.state === ST_STAND && !t.s.heart) {
        if (standing >= nearMax) continue;
        standing++;
      }
      want0.add(t);
      used++;
    }
    let n0 = 0;
    let n1 = 0;
    let ni = 0;
    let fresh = 0;
    for (const t of this.trees.values()) {
      let w0 = want0.has(t);
      // ASK-T1-mxr5wql0: a new full model needs its warmed region + layout (queued in ctx.tasks), one new one per pass
      if (w0 && t.slot < 0) {
        if (t.warm !== 2) {
          this.warmTree(t);
          w0 = false;
        } else if (fresh > 0) w0 = false;
        else fresh++;
      }
      const down = t.state !== ST_STAND;
      // full model (no free slot: the low tree stands in)
      if (w0) {
        if (t.slot < 0 || t.slotOut > 0) this.takeSlot(t, now);
      } else if (t.slot >= 0 && t.slotOut === 0) this.fadeSlotOut(t, now);
      const has0 = t.slot >= 0 && t.slotOut === 0;
      const in1 = t.l1 >= 0 && t.l1Out === 0;
      const inI = t.imp >= 0 && t.impOut === 0;
      const w1 = !has0 && !down && t.d < Math.max(lod1 + (in1 ? hy : -hy), w0 ? Infinity : 0);
      const wI = !has0 && !w1 && !down && t.d < far;
      // low tree
      if (w1) {
        if (t.l1 < 0) this.addInst(this.pL1, this.l1Owners, t, 'l1', now);
        else if (t.l1Out > 0) this.refadeIn(this.pL1, t.l1, t, 'l1Out', now);
      } else if (in1) this.fadeOut(this.pL1, t.l1, t, 'l1Out', now);
      // impostor
      if (wI) {
        if (t.imp < 0) this.addInst(this.pImp, this.impOwners, t, 'imp', now);
        else if (t.impOut > 0) this.refadeIn(this.pImp, t.imp, t, 'impOut', now);
      } else if (inI) this.fadeOut(this.pImp, t.imp, t, 'impOut', now);
      // expired fade-outs
      if (t.l1 >= 0 && t.l1Out > 0 && now >= t.l1Out) this.removeInst(this.pL1, this.l1Owners, t.l1, 'l1');
      if (t.imp >= 0 && t.impOut > 0 && now >= t.impOut) this.removeInst(this.pImp, this.impOwners, t.imp, 'imp');
      if (t.slot >= 0 && t.slotOut > 0 && now >= t.slotOut) this.freeSlot(t);
      if (t.slot >= 0 && t.slotOut === 0) n0++;
      if (t.l1 >= 0 && t.l1Out === 0) n1++;
      if (t.imp >= 0 && t.impOut === 0) ni++;
    }
    this.stats.lod0 = n0;
    this.stats.lod1 = n1;
    this.stats.imp = ni;
    this.updateSlotCounts();
  }
  private want0 = new Set<Tree>();
  private candTmp: Tree[] = [];

  private writeTreeInst(pool: Pool, i: number, t: Tree, t0: number, dir: number): void {
    const s = t.s;
    _q.setFromAxisAngle(UP, s.yaw);
    _v.set(s.ax - this.gx(), s.ay, s.az - this.gz());
    _m.compose(_v, _q, _one);
    pool.setMatrix(i, _m);
    pool.setColor(i, t.col);
    // per tier: floor = height / radius (m), fraction = droop / petal count ÷ 64 (the shaders unpack them)
    const T = t.tiers;
    const ty = (k: number) => (k < T.length && !t.tierGone[k] ? Math.floor(T[k].y) + Math.min(0.999, T[k].droop) : 0);
    const tr = (k: number) => (k < T.length && !t.tierGone[k] ? Math.floor(T[k].r) + Math.min(63, T[k].n) / 64 : 0);
    pool.set4('aT0', i, ty(0), tr(0), ty(1), tr(1));
    pool.set4('aT1', i, ty(2), tr(2), ty(3), tr(3));
    pool.set4('aT2', i, ty(4), tr(4), ty(5), tr(5));
    pool.set4('aTB', i, s.H, s.R0, t.ph, s.R0 + 280);
    pool.set4('aTr', i, t0, dir, t.ph, s.heart && t.state === ST_STAND ? 1 : 0);
    pool.dirty(i);
  }

  private addInst(pool: Pool, owners: Tree[], t: Tree, field: 'imp' | 'l1', now: number): void {
    const i = pool.mesh.count;
    if (i >= pool.cap) return;
    pool.mesh.count = i + 1;
    owners[i] = t;
    t[field] = i;
    if (field === 'imp') t.impOut = 0;
    else t.l1Out = 0;
    this.writeTreeInst(pool, i, t, now, 1);
  }

  private refadeIn(pool: Pool, i: number, t: Tree, out: 'impOut' | 'l1Out', now: number): void {
    t[out] = 0;
    pool.setc('aTr', i, 0, now);
    pool.setc('aTr', i, 1, 1);
    pool.dirty(i);
  }

  private fadeOut(pool: Pool, i: number, t: Tree, out: 'impOut' | 'l1Out', now: number): void {
    t[out] = now + NF.fade + 0.05;
    pool.setc('aTr', i, 0, now);
    pool.setc('aTr', i, 1, -1);
    pool.dirty(i);
  }

  private removeInst(pool: Pool, owners: Tree[], i: number, field: 'imp' | 'l1'): void {
    const last = pool.mesh.count - 1;
    const t = owners[i];
    if (t) {
      t[field] = -1;
      if (field === 'imp') t.impOut = 0;
      else t.l1Out = 0;
    }
    if (i !== last && last >= 0) {
      pool.move(last, i);
      const o = owners[last];
      owners[i] = o;
      if (o) o[field] = i;
      pool.dirty(i);
    }
    owners.length = Math.max(0, last);
    pool.mesh.count = Math.max(0, last);
  }

  /** Free every GPU instance of a tree (now = no fade). */
  private releaseLods(t: Tree, now: boolean): void {
    if (t.imp >= 0) this.removeInst(this.pImp, this.impOwners, t.imp, 'imp');
    if (t.l1 >= 0) this.removeInst(this.pL1, this.l1Owners, t.l1, 'l1');
    if (t.slot >= 0) {
      if (now) this.freeSlot(t);
      else this.fadeSlotOut(t, this.now());
    }
  }

  // ─────────────────────────────── full-model slots ───────────────────────────────
  private takeSlot(t: Tree, now: number): void {
    if (t.slot >= 0) {
      // fading out: fade back in
      t.slotOut = 0;
      this.setSlotFade(t.slot, now, 1);
      return;
    }
    let s = -1;
    const max = Math.min(this.slotOwner.length, this.q(NF.slots));
    for (let k = 0; k < max; k++)
      if (!this.slotOwner[k]) {
        s = k;
        break;
      }
    if (s < 0) return;
    this.slotOwner[s] = t;
    t.slot = s;
    t.slotOut = 0;
    this.layout(t);
    this.writeSlot(t, now, 1);
  }

  private fadeSlotOut(t: Tree, now: number): void {
    t.slotOut = now + NF.fade + 0.05;
    this.setSlotFade(t.slot, now, -1);
  }

  private freeSlot(t: Tree): void {
    const s = t.slot;
    if (s < 0) return;
    this.slotOwner[s] = null;
    t.slot = -1;
    t.slotOut = 0;
    this.clearBlock(this.pTrunk, s * TB, TB);
    this.clearBlock(this.pRoot, s * RB, RB);
    this.clearBlock(this.pTier, s * KB, KB);
    this.clearBlock(this.pPod, s * PB, PB);
    this.clearBlock(this.pVine, s * VB, VB);
    this.clearBlock(this.pShroom, s * SB, SB);
    this.updateSlotCounts();
  }

  private clearBlock(p: Pool, i0: number, n: number): void {
    for (let i = i0; i < i0 + n; i++) {
      p.setMatrix(i, null);
      if (p.a.aVine) p.set4('aVine', i, 0, 0, 0, 0);
    }
    p.dirty(i0, n);
  }

  private setSlotFade(s: number, t0: number, dir: number): void {
    const set = (p: Pool, i0: number, n: number) => {
      for (let i = i0; i < i0 + n; i++) {
        p.setc('aTr', i, 0, t0);
        p.setc('aTr', i, 1, dir);
      }
      p.dirty(i0, n);
    };
    set(this.pTrunk, s * TB, TB);
    set(this.pRoot, s * RB, RB);
    set(this.pTier, s * KB, KB);
    set(this.pPod, s * PB, PB);
    set(this.pVine, s * VB, VB);
    set(this.pShroom, s * SB, SB);
  }

  private updateSlotCounts(): void {
    let hi = 0;
    for (let k = 0; k < this.slotOwner.length; k++) if (this.slotOwner[k]) hi = k + 1;
    if (hi === this.slotsUsed) return;
    this.slotsUsed = hi;
    this.pTrunk.mesh.count = hi * TB;
    this.pRoot.mesh.count = hi * RB;
    this.pTier.mesh.count = hi * KB;
    this.pPod.mesh.count = hi * PB;
    this.pVine.mesh.count = hi * VB;
    this.pShroom.mesh.count = hi * SB;
  }

  /** Segment k's rest frame (group space) → out. */
  private segRest(t: Tree, k: number, out: THREE.Matrix4): THREE.Matrix4 {
    const s = t.s;
    const ym = 0.5 * (CUTS[k] + CUTS[k + 1]) * s.H;
    _q2.setFromAxisAngle(UP, s.yaw);
    _v2.set(s.ax - this.gx(), s.ay + ym, s.az - this.gz());
    return out.compose(_v2, _q2, _one);
  }

  /** Segment k's current frame (group space) → out; false = gone. */
  private segNow(t: Tree, k: number, out: THREE.Matrix4): boolean {
    const mode = t.segMode[k];
    if (mode === 2) return false;
    if (mode === 0) {
      this.segRest(t, k, out);
      return true;
    }
    const o = k * 7;
    const P = t.segPose;
    _v2.set(P[o] - this.gx(), P[o + 1], P[o + 2] - this.gz());
    _q2.set(P[o + 3], P[o + 4], P[o + 5], P[o + 6]);
    out.compose(_v2, _q2, _one);
    return true;
  }

  /** SEGD[k] = now · rest⁻¹ (group space) for every segment; SEGR[k] = its rest. false entries = gone (zero). */
  private segDeltas(t: Tree): void {
    for (let k = 0; k < NSEG; k++) {
      this.segRest(t, k, SEGR[k]);
      if (t.segMode[k] === 0) SEGD[k].identity();
      else if (!this.segNow(t, k, SEGD[k])) SEGD[k].makeScale(0, 0, 0);
      else SEGD[k].multiply(_m3.copy(SEGR[k]).invert());
    }
  }

  /** Tree frame (group space): T(base)·Ry(yaw) → out. */
  private treeFrame(t: Tree, out: THREE.Matrix4): THREE.Matrix4 {
    const s = t.s;
    _q2.setFromAxisAngle(UP, s.yaw);
    _v2.set(s.ax - this.gx(), s.ay, s.az - this.gz());
    return out.compose(_v2, _q2, _one);
  }

  /** Write every part of a slotted tree (fade t0 / dir), at the current segment poses. */
  writeSlot(t: Tree, t0: number, dir: number): void {
    const sl = t.slot;
    if (sl < 0) return;
    const L = this.layout(t);
    const s = t.s;
    const H = s.H;
    const R0 = s.R0;
    const col = t.col;
    this.segDeltas(t);
    const F = this.treeFrame(t, _m2);
    // trunk segments
    for (let k = 0; k < TB; k++) {
      const i = sl * TB + k;
      if (k < NSEG && this.segNow(t, k, _m)) {
        this.pTrunk.setMatrix(i, _m);
        this.pTrunk.set4('aSeg', i, CUTS[k] * H, CUTS[k + 1] * H, H, R0);
      } else {
        this.pTrunk.setMatrix(i, null);
      }
      this.pTrunk.setColor(i, col);
      this.pTrunk.set4('aTr', i, t0, dir, t.ph, k === 0 ? 0.06 * H : 0);
    }
    this.pTrunk.dirty(sl * TB, TB);
    // roots: arches whose feet sit on the real ground (slopes)
    const rootY = this.rootFeet(t);
    for (let k = 0; k < RB; k++) {
      const i = sl * RB + k;
      const r = L.roots[k];
      if (r) {
        _q.setFromAxisAngle(UP, s.yaw - r.a);
        _v.set(s.ax - this.gx(), s.ay, s.az - this.gz());
        _m.compose(_v, _q, _one);
        this.pRoot.setMatrix(i, _m);
        this.pRoot.set4('aRoot', i, trunkRadius(R0, H, r.y0) * 0.85, r.y0, r.d, r.apex);
        this.pRoot.set4('aRoot2', i, r.w, H, R0, rootY[k] - 25);
      } else this.pRoot.setMatrix(i, null);
      this.pRoot.setColor(i, col);
      this.pRoot.set4('aTr', i, t0, dir, t.ph + k * 0.137, 0);
    }
    this.pRoot.dirty(sl * RB, RB);
    // tiers
    for (let k = 0; k < KB; k++) {
      const i = sl * KB + k;
      const tr = t.tiers[k];
      if (tr && !t.tierGone[k]) {
        this.tierMatrix(t, k, _m);
        this.pTier.setMatrix(i, _m);
        this.pTier.set4('aTier', i, tr.r, tr.rIn, tr.n, tr.droop);
        this.pTier.set4('aMask', i, t.masks[k * 2], t.masks[k * 2 + 1], t.fold, tr.rot);
      } else this.pTier.setMatrix(i, null);
      this.pTier.setColor(i, col);
      this.pTier.set4('aTr', i, t0, dir, t.ph + k * 0.21, 0);
    }
    this.pTier.dirty(sl * KB, KB);
    // pods (+ the heart core as the last pod instance)
    for (let k = 0; k < PB; k++) {
      const i = sl * PB + k;
      let on = false;
      let kind = 0;
      if (k < L.pods.length && !t.podGone![k] && !t.tierGone[L.pods[k].t]) {
        this.podPos(t, k, _v);
        const sz = L.pods[k].s;
        _m.compose(_v, _q.setFromAxisAngle(UP, s.yaw), _s.set(sz, sz, sz));
        on = true;
      } else if (k === PB - 1 && s.heart) {
        const yc = NT.coreY * H;
        _v.set(0, yc, 0).applyMatrix4(F).applyMatrix4(SEGD[segOf(yc, H)]);
        _m.compose(_v, _q.identity(), _s.set(NT.coreR, NT.coreR * 0.8, NT.coreR));
        on = t.segMode[segOf(yc, H)] !== 2;
        kind = 1;
      }
      this.pPod.setMatrix(i, on ? _m : null);
      this.pPod.setColor(i, col);
      this.pPod.set4('aTr', i, t0, dir, t.ph + k * 0.173, kind);
    }
    this.pPod.dirty(sl * PB, PB);
    // vines + pod stalks
    this.writeVines(t, t0, dir);
    // mushrooms at the foot
    const shroomY = this.shroomFeet(t);
    for (let k = 0; k < SB; k++) {
      const i = sl * SB + k;
      const m = L.shrooms[k];
      if (m) {
        _v.set(Math.cos(m.a) * m.d, 0, Math.sin(m.a) * m.d).applyAxisAngle(UP, s.yaw);
        _v.x += s.ax - this.gx();
        _v.z += s.az - this.gz();
        _v.y = shroomY[k];
        _q.setFromEuler(_e.set(m.tilt, m.ta, 0, 'YXZ'));
        _m.compose(_v, _q, _s.set(m.s, m.s, m.s));
        this.pShroom.setMatrix(i, _m);
      } else this.pShroom.setMatrix(i, null);
      this.pShroom.setColor(i, col);
      this.pShroom.set4('aTr', i, t0, dir, t.ph + k * 0.31, 0);
    }
    this.pShroom.dirty(sl * SB, SB);
  }

  /** Ground under every mushroom at the foot (sampled once per titan). */
  private shroomFeet(t: Tree): Float64Array {
    if (t.shroomY) return t.shroomY;
    const L = this.layout(t);
    const s = t.s;
    const out = (t.shroomY = new Float64Array(L.shrooms.length));
    const o = this.ctx.origin.offset;
    for (let k = 0; k < L.shrooms.length; k++) {
      const m = L.shrooms[k];
      _v.set(Math.cos(m.a) * m.d, 0, Math.sin(m.a) * m.d).applyAxisAngle(UP, s.yaw);
      let g = s.ay;
      try {
        const gg = this.ctx.world.groundHeightAt(s.ax + _v.x - o.x, s.az + _v.z - o.z);
        if (Number.isFinite(gg) && Math.abs(gg - s.ay) < 150) g = gg;
      } catch {
        /* streaming */
      }
      out[k] = g - 0.04 * m.s;
    }
    return out;
  }

  /** Ground under every root foot, relative to the base (sampled once per titan, ±150 m). */
  private rootFeet(t: Tree): Float64Array {
    if (t.rootY) return t.rootY;
    const L = this.layout(t);
    const s = t.s;
    const out = (t.rootY = new Float64Array(L.roots.length));
    const o = this.ctx.origin.offset;
    for (let k = 0; k < L.roots.length; k++) {
      const r = L.roots[k];
      _v.set(Math.cos(r.a) * r.d, 0, Math.sin(r.a) * r.d).applyAxisAngle(UP, s.yaw);
      let g = s.ay;
      try {
        const gg = this.ctx.world.groundHeightAt(s.ax + _v.x - o.x, s.az + _v.z - o.z);
        if (Number.isFinite(gg)) g = gg;
      } catch {
        /* streaming */
      }
      out[k] = Math.max(-150, Math.min(150, g - s.ay));
    }
    return out;
  }

  /** Tier k's hub frame (group space, follows its segment) → out. Needs segDeltas(t) first. */
  private tierMatrix(t: Tree, k: number, out: THREE.Matrix4): THREE.Matrix4 {
    const s = t.s;
    const tr = t.tiers[k];
    _q.setFromAxisAngle(UP, s.yaw);
    _v.set(s.ax - this.gx(), s.ay + tr.y, s.az - this.gz());
    out.compose(_v, _q, _one);
    const sg = segOf(tr.y, s.H);
    if (t.segMode[sg] !== 0) out.premultiply(SEGD[sg]);
    return out;
  }

  /** Pod k's centre (group space, follows its segment) → out. Needs segDeltas(t). */
  private podPos(t: Tree, k: number, out: THREE.Vector3): THREE.Vector3 {
    const s = t.s;
    const L = t.L!;
    const p = L.pods[k];
    const tr = t.tiers[p.t];
    const y = tr.y - petalDrop(tr, p.rr) - p.hang;
    out.set(Math.cos(p.a) * p.rr, 0, Math.sin(p.a) * p.rr).applyAxisAngle(UP, s.yaw);
    out.x += s.ax - this.gx();
    out.y = s.ay + y;
    out.z += s.az - this.gz();
    const sg = segOf(tr.y, s.H);
    if (t.segMode[sg] !== 0) out.applyMatrix4(SEGD[sg]);
    return out;
  }

  /** Vines and pod stalks of a slotted tree (anchors follow the segments; the strands hang in world space). */
  private writeVines(t: Tree, t0: number, dir: number): void {
    const sl = t.slot;
    if (sl < 0 || !t.L) return;
    const L = t.L;
    const s = t.s;
    const hideAll = t.landed;
    let i = sl * VB;
    const end = i + VB;
    for (let k = 0; k < L.vines.length && i < end; k++, i++) {
      const v = L.vines[k];
      const tr = t.tiers[v.t];
      if (hideAll || t.tierGone[v.t]) {
        this.pVine.setMatrix(i, null);
        this.pVine.set4('aVine', i, 0, 0, 0, 0);
        continue;
      }
      _v.set(Math.cos(v.a) * v.rr, 0, Math.sin(v.a) * v.rr).applyAxisAngle(UP, s.yaw);
      _v.x += s.ax - this.gx();
      _v.y = s.ay + tr.y - petalDrop(tr, v.rr) - 2;
      _v.z += s.az - this.gz();
      const sg = segOf(tr.y, s.H);
      if (t.segMode[sg] !== 0) _v.applyMatrix4(SEGD[sg]);
      _m.makeTranslation(_v.x, _v.y, _v.z);
      this.pVine.setMatrix(i, _m);
      this.pVine.set4('aVine', i, v.len * (t.state === ST_FALL ? 0.7 : 1), 3.2, v.ph, 6 + v.len * 0.04);
      this.pVine.setColor(i, t.col);
      this.pVine.set4('aTr', i, t0, dir, t.ph, 0);
    }
    // pod stalks
    for (let k = 0; k < L.pods.length && i < end; k++, i++) {
      const p = L.pods[k];
      if (hideAll || t.podGone![k] || t.tierGone[p.t]) {
        this.pVine.setMatrix(i, null);
        this.pVine.set4('aVine', i, 0, 0, 0, 0);
        continue;
      }
      const tr = t.tiers[p.t];
      _v.set(Math.cos(p.a) * p.rr, 0, Math.sin(p.a) * p.rr).applyAxisAngle(UP, s.yaw);
      _v.x += s.ax - this.gx();
      _v.y = s.ay + tr.y - petalDrop(tr, p.rr) - 1;
      _v.z += s.az - this.gz();
      const sg = segOf(tr.y, s.H);
      if (t.segMode[sg] !== 0) _v.applyMatrix4(SEGD[sg]);
      _m.makeTranslation(_v.x, _v.y, _v.z);
      this.pVine.setMatrix(i, _m);
      this.pVine.set4('aVine', i, Math.max(4, p.hang - p.s * 1.1), 1.6, k * 0.37, 0.5);
      this.pVine.setColor(i, t.col);
      this.pVine.set4('aTr', i, t0, dir, t.ph, 0);
    }
    for (; i < end; i++) {
      this.pVine.setMatrix(i, null);
      this.pVine.set4('aVine', i, 0, 0, 0, 0);
    }
    this.pVine.dirty(sl * VB, VB);
  }

  // ─────────────────────────────── colliders, D01, D03 ───────────────────────────────
  private colliderPass(dt: number): void {
    this.colBuildT -= dt;
    if (this.frame % 6 !== 0) return;
    const now = this.now();
    const f = this.focusAbs(_v3);
    const dist = NF.colliderDist;
    const max = this.q(NF.colliderTrees);
    // the nearest standing titans get colliders (one build per pass), the rest lose them
    const near = this.nearTmp;
    near.length = 0;
    for (const t of this.trees.values()) {
      const d = len2(t.s.ax - f.x, t.s.az - f.z);
      if (t.state === ST_STAND && d < dist) near.push(t);
      else if (t.body && t.state === ST_STAND && d > dist * 1.25 && now > t.pin) this.dropPhysics(t, false);
    }
    near.sort((a, b) => len2(a.s.ax - f.x, a.s.az - f.z) - len2(b.s.ax - f.x, b.s.az - f.z));
    let built = 0;
    let count = 0;
    for (let k = 0; k < near.length; k++) {
      const t = near[k];
      if (k >= max) {
        if (t.body && !t.st?.broken && now > t.pin) this.dropPhysics(t, false);
        continue;
      }
      if (!t.body && t.warm !== 2) {
        this.warmTree(t); // ASK-T1-mxr5wql0: its region + layout first (ctx.tasks)
        continue;
      }
      if (!t.body && built === 0 && this.ctx.physics.world) {
        this.buildPhysics(t);
        built++;
        this.colBuildT = 0.2;
      }
    }
    for (const t of this.trees.values()) count += t.colH.length;
    this.stats.colliders = count;
  }
  private nearTmp: Tree[] = [];

  /** Fixed colliders (trunk per D03 segment, tiers, roots, mushroom stems) + D01 + D03 for one standing titan. */
  buildPhysics(t: Tree): void {
    const world = this.ctx.physics.world;
    if (!world || t.body) return;
    const L = this.layout(t);
    const s = t.s;
    const H = s.H;
    const R0 = s.R0;
    const o = this.ctx.origin.offset;
    _q.setFromAxisAngle(UP, s.yaw);
    let body: RAPIER.RigidBody;
    try {
      body = world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(s.ax - o.x, s.ay, s.az - o.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
    } catch {
      return;
    }
    t.body = body;
    t.colH.length = 0;
    t.colSeg.length = 0;
    t.colKind.length = 0;
    t.colPod.length = 0;
    let kind = 0;
    let pod = -1;
    const add = (cd: RAPIER.ColliderDesc, seg: number, material: 'glass' | 'foliage' | 'plastic') => {
      cd.setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
      try {
        const c = world.createCollider(cd, body);
        this.ctx.physics.tag(c, { kind: 'building', material, data: { neonforest: s.id } });
        t.colH.push(c.handle);
        t.colSeg.push(seg);
        t.colKind.push(kind);
        t.colPod.push(pod);
      } catch {
        /* degenerate */
      }
    };
    const yc = NT.coreY * H;
    for (let k = 0; k < NSEG; k++) {
      let y0 = CUTS[k] * H;
      let y1 = CUTS[k + 1] * H;
      if (k === 0) y0 = -20;
      const r = trunkRadius(R0, H, 0.5 * (y0 + y1)) * (k === 0 ? 1.18 : 0.98);
      if (s.heart && yc + NT.coreR > y0 && yc - NT.coreR < y1) {
        // the Heart Tree: no trunk collider through its core (fly into the heart)
        const a0 = y0;
        const a1 = Math.min(y1, yc - NT.coreR);
        const b0 = Math.max(y0, yc + NT.coreR);
        const b1 = y1;
        if (a1 - a0 > 4) add(R.ColliderDesc.cylinder((a1 - a0) / 2, r).setTranslation(0, (a0 + a1) / 2, 0), k, 'glass');
        if (b1 - b0 > 4) add(R.ColliderDesc.cylinder((b1 - b0) / 2, r).setTranslation(0, (b0 + b1) / 2, 0), k, 'glass');
        continue;
      }
      add(R.ColliderDesc.cylinder((y1 - y0) / 2, r).setTranslation(0, (y0 + y1) / 2, 0), k, 'glass');
    }
    kind = 1;
    for (let k = 0; k < t.tiers.length; k++) {
      if (t.tierGone[k]) continue;
      const tr = t.tiers[k];
      const dr = petalDrop(tr, tr.r);
      add(R.ColliderDesc.cylinder(Math.max(8, dr / 2), tr.r * 0.96).setTranslation(0, tr.y - dr / 2, 0), segOf(tr.y, H), 'foliage');
    }
    // pods: shootable (weapons only hit colliders), a crash into one pops it
    kind = 2;
    for (let k = 0; k < L.pods.length; k++) {
      const p = L.pods[k];
      if (t.podGone![k] || t.tierGone[p.t]) continue;
      const tr = t.tiers[p.t];
      pod = k;
      add(R.ColliderDesc.ball(p.s).setTranslation(Math.cos(p.a) * p.rr, tr.y - petalDrop(tr, p.rr) - p.hang, Math.sin(p.a) * p.rr), segOf(tr.y, H), 'glass');
    }
    pod = -1;
    kind = 3;
    const rootY = this.rootFeet(t);
    for (let ri = 0; ri < L.roots.length; ri++) {
      const r = L.roots[ri];
      // the outer leg of the arch (cars drive under the rest)
      const x0 = trunkRadius(R0, H, r.y0) * 0.85;
      const fy = rootY[ri] - 25;
      const P1x = 0.5 * (x0 + r.d);
      const P1y = 2 * Math.max(r.apex, fy + 60) - 0.5 * (r.y0 + fy);
      const bz = (tt: number, out: THREE.Vector3) => {
        const it = 1 - tt;
        return out.set(it * it * x0 + 2 * tt * it * P1x + tt * tt * r.d, it * it * r.y0 + 2 * tt * it * P1y + tt * tt * fy, 0);
      };
      for (const [ta, tb] of [[0.38, 0.7], [0.7, 1.0]]) {
        bz(ta, _v);
        bz(tb, _v2);
        _s.subVectors(_v2, _v);
        const len = _s.length();
        if (len < 1) continue;
        _s.multiplyScalar(1 / len);
        // into the tree frame: rotate the root plane by its azimuth (x → (cos a, sin a))
        const ca = Math.cos(r.a);
        const sa = Math.sin(r.a);
        const mx = 0.5 * (_v.x + _v2.x);
        const my = 0.5 * (_v.y + _v2.y);
        _v.set(_s.x * ca, _s.y, _s.x * sa);
        _q2.setFromUnitVectors(UP, _v);
        add(
          R.ColliderDesc.capsule(len / 2, r.w * (1.05 - 0.4 * tb)).setTranslation(mx * ca, my, mx * sa).setRotation({ x: _q2.x, y: _q2.y, z: _q2.z, w: _q2.w }),
          0,
          'glass',
        );
      }
    }
    kind = 4;
    for (let k = 0; k < L.shrooms.length; k++) {
      const m = L.shrooms[k];
      const gy = (t.shroomY?.[k] ?? s.ay) - s.ay;
      add(R.ColliderDesc.cylinder(0.36 * m.s, 0.1 * m.s).setTranslation(Math.cos(m.a) * m.d, gy + 0.36 * m.s, Math.sin(m.a) * m.d), 0, 'plastic');
    }
    this.registerDamage(t);
    this.registerD03(t);
  }

  /** Colliders / D01 / D03 away. full = also the D03 structure of a fallen tree. */
  private dropPhysics(t: Tree, full: boolean): void {
    if (t.dmgC) {
      try {
        t.dmgC.unregister();
      } catch {
        /* gone */
      }
      t.dmgC = null;
    }
    if (t.dmgT) {
      try {
        t.dmgT.unregister();
      } catch {
        /* gone */
      }
      t.dmgT = null;
    }
    if (t.st && (full || t.state === ST_STAND)) {
      const st = t.st;
      t.st = null; // ignore the writes unregister() sends
      try {
        st.unregister();
      } catch {
        /* gone */
      }
    }
    if (t.body) {
      try {
        this.ctx.physics.removeBody(t.body);
      } catch {
        /* gone */
      }
      t.body = null;
    }
    t.colH.length = 0;
    t.colSeg.length = 0;
    t.colKind.length = 0;
    t.colPod.length = 0;
  }

  /** Collider handles of the trunk segments ≥ from (or one segment) on / off. */
  private setTrunkColliders(t: Tree, from: number, on: boolean, only = -1): void {
    const w = this.ctx.physics.world;
    if (!w) return;
    for (let k = 0; k < t.colH.length; k++) {
      const sg = t.colSeg[k];
      if (only >= 0 ? sg !== only : sg < from) continue;
      const c = w.getCollider(t.colH[k]);
      if (c && c.isEnabled() !== on) c.setEnabled(on);
    }
  }

  private registerDamage(t: Tree): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const L = this.layout(t);
    const s = t.s;
    const o = this.ctx.origin.offset;
    // canopy: tiers + pods
    if (!t.dmgC && t.state === ST_STAND) {
      let yLo = Infinity;
      let rMax = 0;
      for (const tr of t.tiers) {
        yLo = Math.min(yLo, tr.y - petalDrop(tr, tr.r) - 60);
        rMax = Math.max(rMax, tr.r);
      }
      const cy = s.ay + 0.5 * (yLo + s.H + 20);
      const parts: DestructiblePart[] = [];
      for (let k = 0; k < t.tiers.length; k++) {
        const tr = t.tiers[k];
        const dr = petalDrop(tr, tr.r);
        parts.push({ offset: new THREE.Vector3(0, s.ay + tr.y - dr / 2 - cy, 0), half: new THREE.Vector3(tr.r * 0.85, Math.max(12, dr / 2 + 10), tr.r * 0.85), hp: NF.tierHp, material: 'foliage' });
      }
      for (let k = 0; k < L.pods.length; k++) {
        const p = L.pods[k];
        const tr = t.tiers[p.t];
        const y = s.ay + tr.y - petalDrop(tr, p.rr) - p.hang;
        parts.push({ offset: new THREE.Vector3(Math.cos(p.a) * p.rr, y - cy, Math.sin(p.a) * p.rr), half: new THREE.Vector3(p.s, p.s * 1.25, p.s), hp: NF.podHp, material: 'neon' });
      }
      const ccols: number[] = [];
      for (let k = 0; k < t.colH.length; k++) if (t.colKind[k] === 1 || t.colKind[k] === 2) ccols.push(t.colH[k]);
      try {
        t.dmgC = dmg.register({
          colliders: ccols.length ? ccols : undefined,
          kind: 'tree', material: 'neon', center: new THREE.Vector3(s.ax - o.x, cy, s.az - o.z), half: new THREE.Vector3(rMax, 0.5 * (s.H + 20 - yLo), rMax), yaw: s.yaw,
          hp: Infinity, parts, owner: t, resist: { crush: 0.002 }, noTarget: true, height: s.H,
          onHit: () => {},
          onPartDestroyed: (_h, part, hit) => this.onCanopyPart(t, part, hit),
        });
        this.syncCanopyHp(t);
      } catch (err) {
        reportError('[neonforest] canopy D01 failed', err);
      }
    }
    // trunk: 100 m bands
    if (!t.dmgT && t.state === ST_STAND) {
      const n = Math.max(1, Math.ceil(s.H / 100));
      const parts: DestructiblePart[] = [];
      const cy = s.ay + s.H / 2;
      for (let k = 0; k < n; k++) {
        const y = (k + 0.5) * (s.H / n);
        const r = trunkRadius(s.R0, s.H, y) * (k === 0 ? 1.2 : 1);
        parts.push({ offset: new THREE.Vector3(0, s.ay + y - cy, 0), half: new THREE.Vector3(r, s.H / n / 2, r), hp: NF.bandHp, material: 'neon' });
      }
      const cols: number[] = [];
      for (let k = 0; k < t.colH.length; k++) if (t.colKind[k] === 0) cols.push(t.colH[k]);
      try {
        t.dmgT = dmg.register({
          kind: 'tree', material: 'neon', center: new THREE.Vector3(s.ax - o.x, cy, s.az - o.z), half: new THREE.Vector3(s.R0 * 1.25, s.H / 2, s.R0 * 1.25), yaw: s.yaw,
          hp: Infinity, parts, owner: t, colliders: cols, resist: { crush: 1e-6 }, minAmount: 0.0005, height: s.H,
          onHit: (_h, hit) => this.onTrunkHit(t, hit),
          onPartDestroyed: (_h, part, hit) => this.onTrunkPart(t, part, hit),
        });
      } catch (err) {
        reportError('[neonforest] trunk D01 failed', err);
      }
    }
  }

  /** Gone tiers / pods are dead parts of the canopy destructible; the rest at full hit points. */
  private syncCanopyHp(t: Tree): void {
    const hp = t.dmgC?.partHp;
    if (!hp) return;
    const nT = t.tiers.length;
    for (let k = 0; k < nT && k < hp.length; k++) hp[k] = t.tierGone[k] ? -1 : NF.tierHp;
    if (t.podGone) for (let k = 0; k < t.podGone.length && nT + k < hp.length; k++) hp[nT + k] = t.podGone[k] ? -1 : NF.podHp;
  }

  /** ONE D03 structure: stump, 3 thin cuts (breakable through our trunk bands), 3 trunk pieces. */
  private registerD03(t: Tree): boolean {
    const C = this.ctx.collapse;
    if (!C || t.st) return !!t.st;
    const s = t.s;
    const o = this.ctx.origin.offset;
    const segs: SegmentDef[] = [];
    const links: LinkDef[] = [];
    _q.setFromAxisAngle(UP, s.yaw);
    let canopy = 0;
    for (const tr of t.tiers) canopy += tr.r * tr.r * 6;
    for (let k = 0; k < NSEG; k++) {
      const y0 = CUTS[k] * s.H;
      const y1 = CUTS[k + 1] * s.H;
      const r = trunkRadius(s.R0, s.H, 0.5 * (y0 + y1)) * 0.92;
      const hh = 0.5 * (y1 - y0);
      let mass = 650 * Math.PI * r * r * (y1 - y0);
      for (const tr of t.tiers) if (segOf(tr.y, s.H) === k) mass += canopy / t.tiers.length;
      segs.push({
        center: new THREE.Vector3(s.ax - o.x, s.ay + y0 + hh, s.az - o.z),
        half: new THREE.Vector3(r, hh, r),
        quat: _q.clone(),
        mass,
        hp: Infinity,
        material: 'neon',
        write: (i, m) => this.segWrite(t, i, m),
      });
      links.push({ a: k - 1, b: k, strength: 1 });
    }
    // fresh structure: every segment at rest
    t.segMode.fill(0);
    try {
      t.st = C.register({
        name: `neon titan ${s.id}`,
        kind: 'tree',
        damageKind: 'tree',
        segments: segs,
        links,
        mode: 'kinematic',
        color: NEON_DISTRICT_COLORS[s.col],
        debrisLook: 'neon',
        onFall: (members) => this.onFall(t, members),
        onLand: (p, energy) => this.onLand(t, p, energy),
        onRestore: () => this.onRestore(t),
      });
    } catch (err) {
      reportError('[neonforest] D03 registration failed', err);
      t.st = null;
      return false;
    }
    return true;
  }

  /** D03 → us: segment i's LOCAL frame (null = gone). Stored ABSOLUTE. */
  private segWrite(t: Tree, i: number, m: THREE.Matrix4 | null): void {
    if (!t.st || i < 0 || i >= NSEG) return;
    if (!m) t.segMode[i] = 2;
    else {
      const e = m.elements;
      const o = this.ctx.origin.offset;
      const ax = e[12] + o.x;
      const ay = e[13];
      const az = e[14] + o.z;
      _q2.setFromRotationMatrix(m);
      const ym = 0.5 * (CUTS[i] + CUTS[i + 1]) * t.s.H;
      _q.setFromAxisAngle(UP, t.s.yaw);
      if (Math.abs(ax - t.s.ax) + Math.abs(ay - t.s.ay - ym) + Math.abs(az - t.s.az) < 0.05 && Math.abs(_q2.dot(_q)) > 0.999999) t.segMode[i] = 0;
      else {
        t.segMode[i] = 1;
        const P = t.segPose;
        const k = i * 7;
        P[k] = ax;
        P[k + 1] = ay;
        P[k + 2] = az;
        P[k + 3] = _q2.x;
        P[k + 4] = _q2.y;
        P[k + 5] = _q2.z;
        P[k + 6] = _q2.w;
      }
    }
    t.segDirty = true;
  }

  // ─────────────────────────────── falls ───────────────────────────────
  private fallingCount(): number {
    let n = 0;
    for (const t of this.trees.values()) if (t.state === ST_FALL) n++;
    return n;
  }

  /** A falling block started (D03). */
  private onFall(t: Tree, members: number[]): void {
    let from = NSEG;
    for (const m of members) from = Math.min(from, m);
    if (from >= NSEG || from === 0) return;
    t.state = ST_FALL;
    t.fallFrom = from;
    t.fallT = this.now();
    t.landed = false;
    t.damaged = true;
    // the falling segments' colliders + the broken cut's go, the canopy stops taking hits
    this.setTrunkColliders(t, from - 1, false);
    const w = this.ctx.physics.world;
    if (w) for (let k = 0; k < t.colH.length; k++) {
      if (t.colSeg[k] >= from) {
        const c = w.getCollider(t.colH[k]);
        if (c) c.setEnabled(false);
      }
    }
    for (const h of [t.dmgC, t.dmgT]) {
      if (!h) continue;
      queueMicrotask(() => {
        try {
          h.unregister();
        } catch {
          /* gone */
        }
      });
    }
    t.dmgC = null;
    t.dmgT = null;
    const H = Math.round(t.s.H * (1 - CUTS[from - 1]));
    // the trunk gives way in a burst of neon at the cut
    const o = this.ctx.origin.offset;
    const yc = t.s.ay + 0.5 * (CUTS[from - 1] + CUTS[from]) * t.s.H;
    if (this.ctx.fx.blast) {
      try {
        this.ctx.fx.blast({ position: new THREE.Vector3(t.s.ax - o.x, yc, t.s.az - o.z), radius: Math.max(40, t.s.R0 * 0.9), tier: 'huge', style: 'neon', source: 'neonforest.cut', fires: false });
      } catch (err) {
        reportError('[neonforest] cut blast failed', err);
      }
    }
    this.ctx.events.emit('toast', { text: `🌠 TIMBER! A ${(H / 1000).toFixed(1)} km neon titan is coming down` });
    this.stats.falling = this.fallingCount();
  }

  /** The block hit the ground (D03): shock ring in the grove colour, pods pop, tiers burst into petals. */
  private onLand(t: Tree, p: THREE.Vector3, energy: number): void {
    if (t.state !== ST_FALL) return;
    t.state = ST_DOWN;
    t.landed = true;
    t.fold = 1;
    const ctx = this.ctx;
    const col = t.col;
    const c = NEON_DISTRICT_COLORS[t.s.col];
    try {
      ctx.features.shockwave?.spawn({ position: p, tier: 'huge', reach: NF.landReach, source: 'neonforest' });
    } catch (err) {
      reportError('[neonforest] shockwave failed', err);
    }
    this.colorRing(p, t.col, NF.landReach * 0.6);
    // the neon realm answers a landing titan: bass drop (flash, surge, glitch)
    try {
      ctx.features.neon?.drop(p, 300);
    } catch {
      /* realm off */
    }
    try {
      (ctx.fx as unknown as { flash?: (x: number, y: number, z: number, peak: number, decay: number, dist: number, delay?: number, r?: number, g?: number, b?: number) => void }).flash?.(p.x, p.y + 60, p.z, 9, 1.6, 2200, 0, col.r, col.g, col.b);
    } catch {
      /* fx */
    }
    // every pod still hanging goes off along the log, every tier bursts into gliding petals
    const L = this.layout(t);
    const now = this.now();
    const chain = this.chainSeq++;
    this.chains.set(chain, { n: 0, pending: 0, x: p.x + this.ctx.origin.offset.x, y: p.y, z: p.z + this.ctx.origin.offset.z });
    for (let k = 0; k < L.pods.length; k++) {
      if (t.podGone![k] || t.podAt![k] > 0) continue;
      t.podAt![k] = now + 0.2 + Math.random() * 2.2;
      t.podChain![k] = chain;
      this.chains.get(chain)!.pending++;
    }
    this.popTrees.add(t);
    this.segDeltas(t);
    for (let k = 0; k < t.tiers.length; k++) {
      if (t.tierGone[k] || segOf(t.tiers[k].y, t.s.H) < t.fallFrom) continue;
      this.shedTier(t, k, 0, 999, true);
    }
    const H = t.s.H * (1 - CUTS[t.fallFrom - 1]);
    ctx.events.emit('titanFell', { position: p.clone(), height: H, color: c });
    ctx.events.emit('toast', { text: `🌠 A ${(H / 1000).toFixed(1)} km titan landed · a glowing log to drive along` });
    void energy;
    if (t.slot >= 0) this.writeSlot(t, 0, 0);
    this.stats.falling = this.fallingCount();
  }

  /** D03 restore: the titan stands again, whole. */
  private onRestore(t: Tree): void {
    this.regrow(t);
  }

  private regrow(t: Tree): void {
    t.state = ST_STAND;
    t.landed = false;
    t.fold = 0;
    t.fallFrom = NSEG;
    t.crush = 0;
    t.damaged = false;
    t.segMode.fill(0);
    t.tierGone.fill(0);
    for (let k = 0; k < t.tiers.length; k++) {
      const n = t.tiers[k].n;
      t.masks[k * 2] = n >= 20 ? 0xfffff : (1 << n) - 1;
      t.masks[k * 2 + 1] = n > 20 ? (1 << (n - 20)) - 1 : 0;
    }
    t.podGone?.fill(0);
    t.podAt?.fill(0);
    this.setTrunkColliders(t, 0, true);
    const w = this.ctx.physics.world;
    if (w) for (const h of t.colH) {
      const c = w.getCollider(h);
      if (c && !c.isEnabled()) c.setEnabled(true);
    }
    if (t.body) this.registerDamage(t);
    this.syncCanopyHp(t);
    const hp = t.dmgT?.partHp;
    if (hp) hp.fill(NF.bandHp);
    if (t.slot >= 0) this.writeSlot(t, 0, 0);
    if (t.l1 >= 0) this.writeTreeInst(this.pL1, t.l1, t, this.pL1.get('aTr', t.l1, 0), this.pL1.get('aTr', t.l1, 1));
    if (t.imp >= 0) this.writeTreeInst(this.pImp, t.imp, t, this.pImp.get('aTr', t.imp, 0), this.pImp.get('aTr', t.imp, 1));
  }

  /** God → World → Restore: every titan regrows (felled, popped, stripped). */
  restoreAll(): void {
    for (const t of this.trees.values()) {
      if (t.st && t.state !== ST_STAND) {
        // D03 restores its structures itself (writes + onRestore); make sure ours stand even if it did not
        this.regrow(t);
      } else if (t.damaged) this.regrow(t);
    }
    this.petals?.clear();
    this.popTrees.clear();
    this.chains.clear();
  }

  /** Per frame: falling titans follow D03's writes (parts ride their segments, the parasols fold). */
  private updateFalls(_dt: number): void {
    for (const t of this.trees.values()) {
      if (!t.segDirty && t.state !== ST_FALL) continue;
      if (t.state === ST_FALL) {
        // fold by the tilt of the top segment
        const k = (NSEG - 1) * 7;
        if (t.segMode[NSEG - 1] === 1) {
          _q2.set(t.segPose[k + 3], t.segPose[k + 4], t.segPose[k + 5], t.segPose[k + 6]);
          _v.set(0, 1, 0).applyQuaternion(_q2);
          const tilt = Math.acos(Math.max(-1, Math.min(1, _v.y)));
          t.fold = Math.min(1, tilt / 1.1);
        }
      }
      t.segDirty = false;
      if (t.slot >= 0) {
        // keep the slot's own fade state
        const sl = t.slot;
        this.writeSlot(t, this.pTrunk.get('aTr', sl * TB, 0), this.pTrunk.get('aTr', sl * TB, 1));
      }
    }
  }

  /** Fell a titan now (commands / god menu / nukes): toward a LOCAL horizontal direction (else away from the camera). */
  fell(t: Tree, dir?: THREE.Vector3 | null, force = false): string {
    if (t.state !== ST_STAND) return 'error: that titan is already down';
    if (!force && this.fallingCount() >= this.q(NF.maxFalling)) return `error: ${this.fallingCount()} titans are falling already (max ${this.q(NF.maxFalling)})`;
    if (!this.ctx.collapse) return 'error: no collapse system (D03)';
    if (!t.body) this.buildPhysics(t);
    if (!t.st && !this.registerD03(t)) return 'error: D03 registration failed';
    const d = _v2;
    if (dir && (dir.x || dir.z)) d.set(dir.x, 0, dir.z).normalize();
    else {
      const c = this.ctx.engine.camera.position;
      const o = this.ctx.origin.offset;
      d.set(t.s.ax - o.x - c.x, 0, t.s.az - o.z - c.z);
      if (d.lengthSq() < 1) d.set(1, 0, 0);
      d.normalize();
      // fall across the view, a little away from the camera
      const sx = -d.z;
      const sz = d.x;
      d.set(sx * 0.85 + d.x * 0.5, 0, sz * 0.85 + d.z * 0.5).normalize();
    }
    t.st!.topple?.(d, { segment: 1 });
    t.damaged = true;
    t.pin = this.now() + 3;
    return `🌠 felling titan ${t.s.id} (${Math.round(t.s.H)} m, ${GROVE[t.s.col]}) toward ${Math.round(((Math.atan2(d.x, -d.z) * 180) / Math.PI + 360) % 360)}° · lands in ~25–35 s`;
  }

  // ─────────────────────────────── damage callbacks ───────────────────────────────
  private onTrunkHit(t: Tree, hit: DamageHit): void {
    if (t.state !== ST_STAND || hit.input.kind !== 'crush') return;
    // another titan / a falling megastructure is crushing through it: three solid blows fell it (domino)
    const now = this.now();
    if (now - t.crushT < NF.crushCooldown) return;
    t.crushT = now;
    t.crush += NF.crushShare;
    if (t.crush >= 1 && t.st) {
      _v2.copy(hit.dir).setY(0);
      if (_v2.lengthSq() < 1e-6) _v2.set(1, 0, 0);
      t.st.topple?.(_v2.normalize(), { segment: 1 });
      t.damaged = true;
      t.pin = now + 3;
      this.ctx.events.emit('toast', { text: '🌠 Domino! One titan takes the next one down' });
    }
  }

  private onTrunkPart(t: Tree, part: number, hit: DamageHit): void {
    if (t.state !== ST_STAND || !t.st) return;
    const n = Math.max(1, Math.ceil(t.s.H / 100));
    const y = (part + 0.5) * (t.s.H / n);
    if (this.fallingCount() >= this.q(NF.maxFalling)) {
      // too many falling: it holds by a thread (the next good hit brings it down)
      const hp = t.dmgT?.partHp;
      if (hp && part < hp.length) hp[part] = NF.bandHp * 0.15;
      return;
    }
    const cut = y >= CUTS[5] * t.s.H ? 5 : y >= CUTS[3] * t.s.H ? 3 : 1;
    t.damaged = true;
    t.pin = this.now() + 3;
    t.st.breakSegment(cut, hit);
  }

  private onCanopyPart(t: Tree, part: number, hit: DamageHit): void {
    if (t.state !== ST_STAND) return;
    const nT = t.tiers.length;
    const o = this.ctx.origin.offset;
    if (part < nT) {
      // a tier sheds 6–12 petals around the hit (more hits: more petals; under 30 % it lets go entirely)
      const lx = hit.point.x + o.x - t.s.ax;
      const lz = hit.point.z + o.z - t.s.az;
      const cy = Math.cos(t.s.yaw);
      const sy = Math.sin(t.s.yaw);
      const az = Math.atan2(lx * sy + lz * cy, lx * cy - lz * sy);
      const [a, b] = NF.shed;
      queueMicrotask(() => this.shedTier(t, part, az, Math.round(a + Math.random() * (b - a)), false));
      return;
    }
    const k = part - nT;
    if (!t.podGone || k >= t.podGone.length || t.podGone[k] || t.podAt![k] > 0) return;
    t.podAt![k] = this.now() + 0.001;
    const chain = this.chainSeq++;
    t.podChain![k] = chain;
    this.chains.set(chain, { n: 0, pending: 1, x: 0, y: 0, z: 0 });
    this.popTrees.add(t);
  }

  /** Shed `count` petals of tier k nearest azimuth `az` (tree frame); burst = thrown up (a landing). */
  shedTier(t: Tree, k: number, az: number, count: number, burst: boolean): number {
    const tr = t.tiers[k];
    if (!tr || t.tierGone[k]) return 0;
    const n = tr.n;
    const M2 = t.masks;
    const on = (i: number) => (i < 20 ? (M2[k * 2] >>> 0) & (1 << i) : (M2[k * 2 + 1] >>> 0) & (1 << (i - 20))) !== 0;
    const off = (i: number) => {
      if (i < 20) M2[k * 2] = ((M2[k * 2] >>> 0) & ~(1 << i)) >>> 0;
      else M2[k * 2 + 1] = ((M2[k * 2 + 1] >>> 0) & ~(1 << (i - 20))) >>> 0;
    };
    const step = (Math.PI * 2) / n;
    let c = Math.floor((((az - tr.rot) / step) % n + n) % n);
    let shed = 0;
    this.segDeltas(t);
    const F = this.tierMatrix(t, k, _m);
    const sp = burst ? Math.max(1, Math.floor(n / 14)) : 1;
    for (let q = 0; q < n && shed < count; q++) {
      // c, c+1, c-1, c+2, …
      const i = (((c + (q % 2 ? (q + 1) / 2 : -q / 2)) % n) + n) % n;
      if (!on(i)) continue;
      off(i);
      shed++;
      if (burst && q % sp !== 0) continue;
      this.spawnPetal(t, tr, i, F, burst);
    }
    t.damaged = true;
    // too few left: the whole tier lets go (its pods drop and pop)
    let left = 0;
    for (let i = 0; i < n; i++) if (on(i)) left++;
    if (left < NF.keepShare * n || burst) {
      for (let i = 0; i < n; i++) {
        if (!on(i)) continue;
        off(i);
        if (!burst || i % sp === 0) this.spawnPetal(t, tr, i, F, burst);
      }
      t.tierGone[k] = 1;
      const hp = t.dmgC?.partHp;
      if (hp && k < hp.length) hp[k] = -1;
      if (t.L) {
        const now = this.now();
        let chain = 0;
        for (let p = 0; p < t.L.pods.length; p++) {
          if (t.L.pods[p].t !== k || t.podGone![p] || t.podAt![p] > 0) continue;
          if (!chain) {
            chain = this.chainSeq++;
            this.chains.set(chain, { n: 0, pending: 0, x: 0, y: 0, z: 0 });
          }
          t.podAt![p] = now + 0.3 + Math.random() * 1.2;
          t.podChain![p] = chain;
          this.chains.get(chain)!.pending++;
          this.popTrees.add(t);
        }
      }
      if (t.body && !burst) this.rebuildTierCollider(t);
    } else {
      const hp = t.dmgC?.partHp;
      if (hp && k < hp.length) hp[k] = NF.tierHp;
    }
    if (t.slot >= 0) {
      const i = t.slot * KB + k;
      if (t.tierGone[k]) this.pTier.setMatrix(i, null);
      this.pTier.setc('aMask', i, 0, t.masks[k * 2]);
      this.pTier.setc('aMask', i, 1, t.masks[k * 2 + 1]);
      this.pTier.dirty(i);
      if (t.tierGone[k]) this.writeVines(t, this.pTrunk.get('aTr', t.slot * TB, 0), this.pTrunk.get('aTr', t.slot * TB, 1));
    }
    if (t.tierGone[k]) {
      if (t.l1 >= 0) this.writeTreeInst(this.pL1, t.l1, t, this.pL1.get('aTr', t.l1, 0), this.pL1.get('aTr', t.l1, 1));
      if (t.imp >= 0) this.writeTreeInst(this.pImp, t.imp, t, this.pImp.get('aTr', t.imp, 0), this.pImp.get('aTr', t.imp, 1));
    }
    return shed;
  }

  private rebuildTierCollider(t: Tree): void {
    // cheapest: rebuild the whole body next pass (tiers are few)
    this.dropPhysics(t, false);
  }

  /** One petal i of tier tr (frame F, group space) → a glider. */
  private spawnPetal(t: Tree, tr: NTTier, i: number, F: THREE.Matrix4, burst: boolean): void {
    const P = this.petals;
    if (!P || P.full) return;
    const phi = tr.rot + ((i + 0.5) / tr.n) * Math.PI * 2;
    const rho = tr.rIn + 0.5 * (tr.r - tr.rIn);
    _v.set(Math.cos(phi) * rho, -petalDrop(tr, rho), Math.sin(phi) * rho).applyMatrix4(F);
    PS.ax = _v.x + this.gx();
    PS.y = _v.y;
    PS.az = _v.z + this.gz();
    PS.yaw = t.s.yaw - phi;
    PS.L = tr.r - tr.rIn;
    PS.W = (Math.PI * rho) / tr.n * 1.15;
    PS.r = t.col.r;
    PS.g = t.col.g;
    PS.b = t.col.b;
    const out = burst ? 40 + Math.random() * 60 : 4;
    PS.vx = Math.cos(phi - t.s.yaw) * (burst ? 20 * Math.random() : 3);
    PS.vz = Math.sin(phi - t.s.yaw) * (burst ? 20 * Math.random() : 3);
    PS.vy = burst ? out : -2;
    const [a, b] = NF.petals.fall;
    PS.fall = burst ? 14 + Math.random() * 14 : a + Math.random() * (b - a);
    P.spawn(PS);
  }

  // ─────────────────────────────── pods ───────────────────────────────
  private updatePods(): void {
    if (!this.popTrees.size) return;
    const now = this.now();
    for (const t of this.popTrees) {
      if (!t.L || !t.podAt) {
        this.popTrees.delete(t);
        continue;
      }
      let any = false;
      for (let k = 0; k < t.L.pods.length; k++) {
        const at = t.podAt[k];
        if (at <= 0) continue;
        if (at > now) {
          any = true;
          continue;
        }
        this.pop(t, k);
        any = true;
      }
      if (!any) this.popTrees.delete(t);
    }
  }

  /** Pod k pops: a neon blast, its neighbours within chainR go 0.15–0.35 s later, a bare branch drops its petals. */
  private pop(t: Tree, k: number): void {
    const L = t.L!;
    const p = L.pods[k];
    const chainId = t.podChain![k];
    t.podAt![k] = 0;
    if (t.podGone![k]) return;
    t.podGone![k] = 1;
    t.damaged = true;
    this.stats.popped++;
    const hp = t.dmgC?.partHp;
    if (hp && t.tiers.length + k < hp.length) hp[t.tiers.length + k] = -1;
    this.segDeltas(t);
    this.podPos(t, k, _v);
    const ax = _v.x + this.gx();
    const az = _v.z + this.gz();
    const o = this.ctx.origin.offset;
    const pl = _v3.set(ax - o.x, _v.y, az - o.z);
    // the blast (rate-limited: a landing pops dozens)
    const now = this.now();
    if (now - this.blastT > 1) {
      this.blastT = now;
      this.blastN = 0;
    }
    if (this.blastN++ < 6 && this.ctx.fx.blast) {
      try {
        // < 30 m: a chain must not strobe the realm's bass drop
        this.ctx.fx.blast({ position: pl.clone(), radius: Math.min(26, Math.max(14, p.s * 1.2)), tier: 'medium', style: 'neon', source: 'neonforest.pod', fires: false, chunks: false });
      } catch (err) {
        reportError('[neonforest] pod blast failed', err);
      }
    } else this.glowBurst(pl, t.col, p.s);
    // chain along the branch
    const ch = this.chains.get(chainId);
    if (ch) {
      ch.n++;
      ch.pending = Math.max(0, ch.pending - 1);
      if (ch.n === 1) {
        ch.x = ax;
        ch.y = _v.y;
        ch.z = az;
      }
    }
    const [d0, d1] = NF.chainDelay;
    const R2 = NF.chainR * NF.chainR;
    const tr = t.tiers[p.t];
    const yk = tr.y - petalDrop(tr, p.rr) - p.hang;
    for (let j = 0; j < L.pods.length; j++) {
      if (j === k || t.podGone![j] || t.podAt![j] > 0) continue;
      const q = L.pods[j];
      if (q.t !== p.t) continue;
      const tq = t.tiers[q.t];
      const dx = Math.cos(q.a) * q.rr - Math.cos(p.a) * p.rr;
      const dz = Math.sin(q.a) * q.rr - Math.sin(p.a) * p.rr;
      const dy = tq.y - petalDrop(tq, q.rr) - q.hang - yk;
      const gap = Math.max(0, len3(dx, dy, dz) - 0.5 * (p.s + q.s));
      if (gap * gap > R2) continue;
      t.podAt![j] = now + d0 + Math.random() * (d1 - d0);
      t.podChain![j] = chainId;
      if (ch) ch.pending++;
      this.popTrees.add(t);
    }
    // its collider goes
    const w = this.ctx.physics.world;
    if (w) for (let c = 0; c < t.colH.length; c++) {
      if (t.colPod[c] !== k) continue;
      const col = w.getCollider(t.colH[c]);
      if (col && col.isEnabled()) col.setEnabled(false);
    }
    // instance
    if (t.slot >= 0) {
      const i = t.slot * PB + k;
      this.pPod.setMatrix(i, null);
      this.pPod.dirty(i);
      this.writeVines(t, this.pTrunk.get('aTr', t.slot * TB, 0), this.pTrunk.get('aTr', t.slot * TB, 1));
    }
    // a bare branch drops its petals
    let bare = true;
    for (let j = 0; j < L.pods.length; j++) if (L.pods[j].cl === p.cl && !t.podGone![j]) bare = false;
    if (bare && t.state === ST_STAND && !t.tierGone[p.t]) {
      const cl = L.clusters[p.cl];
      if (cl) queueMicrotask(() => this.shedTier(t, cl.t, cl.a, 8 + Math.floor(Math.random() * 6), false));
    }
    if (ch && ch.pending === 0) {
      this.chains.delete(chainId);
      if (ch.n >= 1) {
        _v.set(ch.x - o.x, ch.y, ch.z - o.z);
        this.ctx.events.emit('podChain', { position: _v.clone(), count: ch.n });
        if (ch.n >= 3) this.ctx.events.emit('toast', { text: `💥 Pod chain ×${ch.n}` });
      }
    }
  }

  /** Cheap coloured burst (fx glow pool) where a full blast would be too much. */
  private glowBurst(p: THREE.Vector3, col: THREE.Color, size: number): void {
    const k = fxKit(this.ctx);
    if (!k) return;
    const s = k.s;
    const n = Math.round(14 * Math.max(0.4, k.q));
    for (let i = 0; i < n; i++) {
      s.reset();
      s.x = p.x;
      s.y = p.y;
      s.z = p.z;
      const a = Math.random() * Math.PI * 2;
      const e = (Math.random() - 0.3) * 1.6;
      const v = 30 + Math.random() * 60;
      s.vx = Math.cos(a) * Math.cos(e) * v;
      s.vy = Math.sin(e) * v;
      s.vz = Math.sin(a) * Math.cos(e) * v;
      s.drag = 1.4;
      s.ay = -6;
      s.life = 0.8 + Math.random() * 0.9;
      s.size0 = size * 0.25;
      s.size1 = size * 0.05;
      s.tint(col.r * 2.2, col.g * 2.2, col.b * 2.2, 1);
      s.heat = 1;
      s.stretch = 0.05;
      k.glow.emit(s, k.time);
    }
    s.reset();
    s.x = p.x;
    s.y = p.y;
    s.z = p.z;
    s.life = 0.5;
    s.size0 = size * 2.2;
    s.size1 = size * 4;
    s.tint(col.r * 2.5, col.g * 2.5, col.b * 2.5, 1);
    s.heat = 1;
    k.glow.emit(s, k.time);
  }

  /** A ring of coloured glow racing outward along the ground (the grove-coloured shock ring). */
  colorRing(p: THREE.Vector3, col: THREE.Color, reach: number): void {
    const k = fxKit(this.ctx);
    if (!k) return;
    const s = k.s;
    const n = Math.round(56 * Math.max(0.5, k.q));
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      s.reset();
      s.x = p.x + Math.cos(a) * 30;
      s.y = p.y + 8;
      s.z = p.z + Math.sin(a) * 30;
      const v = reach / 2.2;
      s.vx = Math.cos(a) * v;
      s.vz = Math.sin(a) * v;
      s.drag = 0.35;
      s.life = 2.6;
      s.size0 = 60;
      s.size1 = 140;
      s.tint(col.r * 2, col.g * 2, col.b * 2, 0.9);
      s.heat = 1;
      s.stretch = 0.12;
      k.glow.emit(s, k.time);
    }
  }

  // ─────────────────────────────── blasts ───────────────────────────────
  /** Nukes fell every standing titan within NF.nukeFell, outward, as the shock reaches it. */
  private onBlast(pos: THREE.Vector3, tier: string, _radius: number): void {
    if (tier !== 'nuke' || !this.trees.size) return;
    const o = this.ctx.origin.offset;
    const ax = pos.x + o.x;
    const az = pos.z + o.z;
    const list: { t: Tree; d: number }[] = [];
    for (const t of this.trees.values()) {
      if (t.state !== ST_STAND) continue;
      const d = len2(t.s.ax - ax, t.s.az - az);
      if (d < NF.nukeFell) list.push({ t, d });
    }
    list.sort((a, b) => a.d - b.d);
    const max = this.q(NF.maxFalling) + 3;
    for (let k = 0; k < Math.min(max, list.length); k++) {
      const { t, d } = list[k];
      const dx = t.s.ax - ax;
      const dz = t.s.az - az;
      const delay = Math.max(0.2, d / 343);
      const dir = new THREE.Vector3(dx, 0, dz);
      t.pin = this.now() + delay + 3;
      this.later(delay, () => {
        if (t.state === ST_STAND) this.fell(t, dir, true);
      });
    }
  }

  /** Game-time timers (pause with the game). */
  private timers: { at: number; fn: () => void }[] = [];
  later(s: number, fn: () => void): void {
    this.timers.push({ at: this.now() + s, fn });
  }
  private runTimers(): void {
    if (!this.timers.length) return;
    const now = this.now();
    for (let i = this.timers.length - 1; i >= 0; i--) {
      if (this.timers[i].at > now) continue;
      const t = this.timers[i];
      this.timers.splice(i, 1);
      try {
        t.fn();
      } catch (err) {
        reportError('[neonforest] timer failed', err);
      }
    }
  }

  // ─────────────────────────────── queries ───────────────────────────────
  /** Nearest standing (or any) titan to an ABSOLUTE point. */
  nearest(ax: number, az: number, standing = true, col = -1): Tree | null {
    let best: Tree | null = null;
    let bd = Infinity;
    for (const t of this.trees.values()) {
      if (standing && t.state !== ST_STAND) continue;
      if (col >= 0 && t.s.col !== col) continue;
      const d = len2(t.s.ax - ax, t.s.az - az);
      if (d < bd) {
        bd = d;
        best = t;
      }
    }
    return best;
  }

  byId(id: string): Tree | null {
    for (const t of this.trees.values()) if (t.s.id === id) return t;
    return null;
  }

  /** Pop pod k of a titan (its branch chains by itself) after `delay` s. */
  popPod(t: Tree, k: number, delay = 0): void {
    this.layout(t);
    if (!t.podGone || k >= t.podGone.length || t.podGone[k] || t.podAt![k] > 0) return;
    const chain = this.chainSeq++;
    this.chains.set(chain, { n: 0, pending: 1, x: 0, y: 0, z: 0 });
    t.podAt![k] = this.now() + Math.max(0.001, delay);
    t.podChain![k] = chain;
    this.popTrees.add(t);
  }

  /** Pods popped / chain: pop the nearest standing pod to an ABSOLUTE point. */
  popNearest(ax: number, ay: number, az: number): string {
    let best: Tree | null = null;
    let bk = -1;
    let bd = Infinity;
    for (const t of this.trees.values()) {
      if (t.state !== ST_STAND || len2(t.s.ax - ax, t.s.az - az) > 3000) continue;
      const L = this.layout(t);
      this.segDeltas(t);
      for (let k = 0; k < L.pods.length; k++) {
        if (t.podGone![k] || t.podAt![k] > 0 || t.tierGone[L.pods[k].t]) continue;
        this.podPos(t, k, _v);
        const d = len3(_v.x + this.gx() - ax, _v.y - ay, _v.z + this.gz() - az);
        if (d < bd) {
          bd = d;
          best = t;
          bk = k;
        }
      }
    }
    if (!best || bk < 0) return 'error: no pods within 3 km (neonforest goto <colour> first)';
    const chain = this.chainSeq++;
    this.chains.set(chain, { n: 0, pending: 1, x: 0, y: 0, z: 0 });
    best.podAt![bk] = this.now() + 0.001;
    best.podChain![bk] = chain;
    this.popTrees.add(best);
    return `💥 pod ${bk} of titan ${best.s.id} pops ${Math.round(bd)} m away · its branch goes off in a chain`;
  }

  /** State for the agent / status command. */
  status(): Record<string, unknown> {
    const h = this.heart;
    return {
      trees: this.trees.size, lod0: this.stats.lod0, lod1: this.stats.lod1, imp: this.stats.imp, falling: this.stats.falling,
      fallen: this.stats.fallen, popped: this.stats.popped, petals: this.stats.petals, colliders: this.stats.colliders,
      heart: h ? { x: Math.round(h.ax), z: Math.round(h.az), id: h.id } : null, weight: +this.inForestW.toFixed(2),
    };
  }

  /** Heart Tree core position (group-independent ABSOLUTE x/z + y), or null. */
  heartCore(out: THREE.Vector3): THREE.Vector3 | null {
    const h = this.heart;
    if (!h) return null;
    const t = this.trees.get(h.key);
    if (t && t.state !== ST_STAND) return null;
    return out.set(h.ax, h.ay + NT.coreY * h.H, h.az);
  }

  pulseHeart(): void {
    const h = this.heart;
    if (!h) return;
    const now = this.now();
    if (now - this.heartT < NF.heart.cooldown) return;
    this.heartT = now;
    NF_UNIFORMS.uNFHeart.value.set(h.ax, h.az, now, 1);
    NF_UNIFORMS.uNFHeartV.value = NF.heart.waveSpeed;
  }
}
