import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { leakWatch } from '../../core/leakWatch';
import { hashString } from '../../core/rng';
import type { FireHandle, GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { LiveMarks } from '../../world/liveMarks';
import type { DamageHit, DamageMaterial, DebrisSpawn, DestructibleHandle } from '../damage/types';
import type { StructureInstance } from '../structures/Streamer';
import type { StructureSite } from '../structures/types';
import { CHAIN } from './config';
import { ChainFar, type BurnMemo } from './far';
import { CHAIN_KINDS, SITE_LABEL, SITE_SIZE, kindOfType, type ChainKindDef, type ChainNodeKind, type ChainSiteKind } from './gen';
import { ChainGlows, GLOW_FLASH } from './glows';
import { BOX, TANK, bestStartOf, chainEstimate, chainSchedule, fuelDump, gasStation, hazmatRow, rocketTankFarm, ignitionGraph, siteLayout, type IgnitionGraph, type Layout, type NodeSpec } from './layouts';
import { ChainPlumes } from './plumes';
import { ChainRender } from './render';
import { Shells } from './Shells';
import { len2 } from '../../core/math';
import { earthHidden } from '../../world/flat';

/**
 * S07 · The chain engine (feature `chain`, slot fx). A site = a layout (parts + nodes) placed at an ABSOLUTE pose;
 * every node is a D01 destructible (`ctx.damage.register`), so any weapon, crash, bomb or neighbour blast reaches it.
 * Ignition (a hit ≥ 25 % of its hp, fire / lava, its death, a neighbour's blast or a burning neighbour within 8 m)
 * starts its burn (flames, smoke, venting) for its fuse × the site's pacing factor (so BFS depth × mean fuse ≈ the
 * site's target, ~30 s); then it blows: F01 `fx.blast` (damage first: neighbours, cars, people, planes), a wreck
 * (squashed charred tank, toppled column, dropped canopy, collapsed cooling tower), fuel pools, hot plates, and its
 * graph neighbours within igniteR catch with igniteP. Big blasts are capped at 3 per second (extra ones wait 0.3 s);
 * the first big one dips into slow motion. Sites stay burnt while loaded; D01 restoreAll (reset / `chains reset`)
 * brings them back through the restore hook. Positions ABSOLUTE (Float64); colliders are parentless fixed shapes
 * within 500 m (core shifts them with the origin); render = 6 shared InstancedMeshes (render.ts).
 */

export const INTACT = 0;
export const BURNING = 1;
export const GONE = 2;

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qa = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _axis = new THREE.Vector3();

const MATERIAL: Partial<Record<ChainNodeKind, DamageMaterial>> = {
  crate: 'wood', shed: 'wood', magazine: 'concrete', tower: 'concrete', boiler: 'brick', silo: 'concrete',
};

export interface ChainNode {
  i: number;
  site: ChainSite;
  spec: NodeSpec;
  def: ChainKindDef;
  state: number;
  /** Burn left (game s) while BURNING. */
  fuse: number;
  /** ABSOLUTE bounds centre + horizontal radius. */
  ax: number;
  ay: number;
  az: number;
  r: number;
  handle: DestructibleHandle | null;
  fire: FireHandle | null;
  anchor: THREE.Object3D | null;
  smokeT: number;
  ventT: number;
  /** Clock time it catches from a burning neighbour (−1 = none pending). */
  catchAt: number;
  /** Index in the burning list (−1 = not burning). */
  bi: number;
}

interface Anim {
  site: ChainSite;
  node: number;
  kind: 'topple' | 'drop' | 'collapse';
  t: number;
  dur: number;
  /** topple: unit direction (world XZ) it falls toward. */
  dx: number;
  dz: number;
  done: boolean;
}

export interface ChainSite {
  key: string;
  kind: ChainSiteKind;
  name: string;
  layout: Layout;
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  cs: number;
  sn: number;
  /** Bounding radius (m) of the footprint. */
  radius: number;
  slots: Int32Array;
  char: Float32Array;
  /** per part: 0 normal, 1 hidden, 2 wreck (custom matrix) */
  state: Uint8Array;
  nodes: ChainNode[];
  graph: IgnitionGraph;
  edgeStart: Int32Array;
  edges: Int32Array;
  nearStart: Int32Array;
  near: Int32Array;
  // chain
  active: boolean;
  t0: number;
  pacing: number;
  firstBig: boolean;
  lastBlast: number;
  exploded: number;
  burning: number;
  bigN: number;
  columnT: number;
  // physics: 0 none, 1 building, 2 built
  phys: number;
  cols: (RAPIER_T.Collider | null)[];
  physGen: number;
  flare: FireHandle | null;
  flareAnchor: THREE.Object3D | null;
  root: THREE.Group;
  hidden: boolean;
  disposed: boolean;
  /** 'lattice' (S01 streamer), 'gas' (a highway rest stop / town), 'spawn' (spawned fuel dump). */
  source: 'lattice' | 'gas' | 'spawn';
  /** Lattice sites: the structure site (gate, seed). */
  site: StructureSite | null;
}

/**
 * S07-b: a chain replayed from afar (a site lit out of reach with `chain burn`, or one you left mid-chain): its nodes
 * blow on schedule into the burn memory (far silhouettes wreck one by one, flashes on the horizon, distant booms).
 */
interface RemoteChain {
  key: string;
  memo: BurnMemo;
  layout: Layout;
  ax: number;
  ay: number;
  az: number;
  cs: number;
  sn: number;
  /** Node indices in blow order and their chain-clock times. */
  order: Int32Array;
  at: Float64Array;
  k: number;
}

/** A blast seen from afar: a pooled glow pulse. */
interface Flash {
  slot: number;
  t0: number;
  size: number;
}

const FLASH_COLORS: [number, number, number][] = [
  [1, 0.32, 0.3], [0.45, 1, 0.5], [0.45, 0.62, 1], [1, 0.86, 0.32], [0.9, 0.5, 1], [1, 0.6, 0.25],
];

/** A gas station spec from a highway chunk (ABSOLUTE): forecourt centre on the ground, road direction, outward. */
export interface GasStationSpec {
  x: number;
  y: number;
  z: number;
  /** Unit road direction (XZ). */
  fx: number;
  fz: number;
  /** Unit direction pointing away from the road (XZ). */
  ox: number;
  oz: number;
  name?: string;
}

export interface ChainApi {
  /** A gas station appears (highway rest stop chunk built, S05 town): its forecourt becomes a chain site. */
  addGasStation(key: string, g: GasStationSpec): void;
  removeGasStation(key: string): void;
  /** Loaded sites (lattice + gas + spawned). */
  readonly sites: ReadonlyMap<string, ChainSite>;
  /** Light a site (node index, or the node that gives the longest walk). Report text. */
  ignite(site: ChainSite, node?: number): string;
  restore(site?: ChainSite): void;
  /** S12: a fuel tank farm (launch site) at ABSOLUTE (ax, ay, az): a chain site until `removeSite`. */
  addFuelFarm?(key: string, name: string, ax: number, ay: number, az: number, yaw: number, seed: number): ChainSite | null;
  removeSite?(s: ChainSite): void;
  /** T5-N03: a megaport's hazmat row (ISO tank containers) at ABSOLUTE (ax, ay, az), site +z along yaw. */
  addHazmatRow?(key: string, name: string, ax: number, ay: number, az: number, yaw: number, seed: number, n: number): ChainSite | null;
  /** T5-N03: fireworks shells from an ABSOLUTE point (a burst fireworks container cooking off). */
  launchShellsAt?(ax: number, ay: number, az: number, count: number, finale: boolean): void;
}

declare module '../../core/events' {
  interface GameEvents {
    /** S07: a chain started at a site (position LOCAL). */
    'chain.started': { site: string; kind: ChainSiteKind; name: string; position: THREE.Vector3 };
    /** S07: one node blew (position LOCAL); big = counts toward the 3/s cap. */
    'chain.blast': { site: string; node: ChainNodeKind; position: THREE.Vector3; radius: number; big: boolean };
  }
}

export class ChainSystem implements FeatureSystem, ChainApi {
  readonly name = 'chain';
  readonly render: ChainRender;
  readonly sites = new Map<string, ChainSite>();
  /** S07-b: far silhouettes (far.ts), glow points (glows.ts), smoke columns (plumes.ts, F10 stand-in). */
  readonly glows: ChainGlows;
  readonly far: ChainFar;
  readonly plumes: ChainPlumes;
  /** S07-b burn memory: sites that burnt stay burnt after they unload (key → state), until a restore. */
  readonly memory = new Map<string, BurnMemo>();
  private memoVer = 0;
  /** S07-b: chains unzipping out of reach, blasts seen from afar. */
  private remote: RemoteChain[] = [];
  private flashes: Flash[] = [];
  private readonly farPos = new THREE.Vector3();
  clock = 0;
  readonly stats = { sites: 0, nodes: 0, burning: 0, blasts: 0, bigBlasts: 0, queued: 0, maxPerSec: 0, colliders: 0 };
  /** Fireworks hook (slice C): launch shells from a node. */
  shells: { launch(n: ChainNode, count: number, finale: boolean): void; update(dt: number): void; dispose(): void; clear(): void } | null = null;
  private burning: ChainNode[] = [];
  private catching: ChainNode[] = [];
  private anims: Anim[] = [];
  private anchors: THREE.Object3D[] = [];
  private fires = 0;
  private bigTimes = new Float64Array(8).fill(-1e9);
  private smallTimes = new Float64Array(16).fill(-1e9);
  private marks: LiveMarks;
  private offs: (() => void)[] = [];
  private physT = 0;
  private flareT = 0;
  private markT = 0;
  private smokeBudget = 0;
  private spawnN = 0;
  /** G07 flat worlds: the highways' gas stations hide with the roads (S01 hides the lattice sites itself) */
  private flat = false;
  /** Loaded sites as an array (per-frame loops without iterator allocations). */
  private list: ChainSite[] = [];
  // dedicated temps: a D01 apply may call back into onHit / ignite while its input position is one of these
  private readonly bpos = new THREE.Vector3();
  private readonly evPos = new THREE.Vector3();
  private readonly hitN = new THREE.Vector3();
  private readonly animPos = new THREE.Vector3();

  constructor(private ctx: GameContext) {
    this.render = new ChainRender(ctx);
    this.marks = new LiveMarks(ctx, 2, 6);
    this.glows = new ChainGlows(ctx);
    this.far = new ChainFar(ctx, this, this.glows);
    this.plumes = new ChainPlumes(ctx, this.glows);
  }

  init(): void {
    this.render.init();
    this.glows.init();
    this.far.init();
    this.plumes.init();
    this.shells = new Shells(this.ctx);
    const off = this.ctx.damage?.onRestore?.((o) => this.onDamageRestore(o));
    if (off) this.offs.push(off);
    this.offs.push(
      this.ctx.events.on('originShift', () => {
        this.far.onShift();
        this.glows.onShift();
      }),
      this.ctx.events.on('qualityChanged', () => this.far.poke()),
    );
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const s of [...this.sites.values()]) this.disposeSite(s);
    this.sites.clear();
    this.shells?.dispose();
    this.marks.clearAll();
    for (const a of this.anchors) a.removeFromParent();
    this.anchors.length = 0;
    this.ctx.tasks.cancel('chain');
    this.remote.length = 0;
    this.flashes.length = 0;
    this.plumes.dispose();
    this.far.dispose();
    this.glows.dispose();
    this.memory.clear();
    this.render.dispose();
  }

  // ─────────────────────────────── site lifecycle ───────────────────────────────
  private makeSite(key: string, kind: ChainSiteKind, name: string, layout: Layout, ax: number, ay: number, az: number, yaw: number, source: ChainSite['source'], site: StructureSite | null): ChainSite {
    const P = layout.parts.length;
    const root = new THREE.Group();
    root.name = `chain:${key}`;
    root.position.set(ax - this.ctx.origin.offset.x, ay, az - this.ctx.origin.offset.z);
    this.ctx.engine.scene.add(root);
    const s: ChainSite = {
      key, kind, name, layout, ax, ay, az, yaw, cs: Math.cos(yaw), sn: Math.sin(yaw), radius: len2(layout.hx, layout.hz),
      slots: new Int32Array(P).fill(-1), char: new Float32Array(P), state: new Uint8Array(P), nodes: [],
      graph: { edgeStart: new Int32Array(1), edges: new Int32Array(0), nearStart: new Int32Array(1), near: new Int32Array(0) },
      edgeStart: new Int32Array(1), edges: new Int32Array(0), nearStart: new Int32Array(1), near: new Int32Array(0),
      active: false, t0: 0, pacing: 1, firstBig: false, lastBlast: -1e9, exploded: 0, burning: 0, bigN: 0, columnT: 0,
      phys: 0, cols: new Array(P).fill(null), physGen: 0, flare: null, flareAnchor: null, root, hidden: false, disposed: false, source, site,
    };
    return s;
  }

  /**
   * Allocate + write the parts (sliced), register the nodes with D01, precompute the ignition graph. `memo` (S07-b):
   * the site burnt before it unloaded: its burnt nodes come back as wrecks, quietly (no D01 handle until a restore).
   */
  private *populate(s: ChainSite, memo?: BurnMemo): Generator<void, void, void> {
    const L = s.layout;
    for (let i = 0; i < L.parts.length; i++) {
      const p = L.parts[i];
      s.slots[i] = this.render.alloc(p.shape);
      this.writePart(s, i);
      if (i % 120 === 119) yield;
    }
    const m = memo && memo.gone.length === L.nodes.length ? memo : undefined;
    // nodes
    for (let i = 0; i < L.nodes.length; i++) {
      const spec = L.nodes[i];
      const def = CHAIN_KINDS[spec.kind];
      const ax = s.ax + spec.x * s.cs + spec.z * s.sn;
      const az = s.az - spec.x * s.sn + spec.z * s.cs;
      const n: ChainNode = {
        i, site: s, spec, def, state: INTACT, fuse: 0, ax, ay: s.ay + spec.y, az, r: Math.max(spec.hx, spec.hz),
        handle: null, fire: null, anchor: null, smokeT: 0, ventT: 0, catchAt: -1, bi: -1,
      };
      s.nodes.push(n);
      if (!m || !m.gone[i]) this.registerNode(n);
      if (i % 24 === 23) yield;
    }
    this.buildGraph(s);
    // the memo as it is now (`chain burn` may have written one while this site was building)
    const late = this.memory.get(s.key);
    if (late && late.gone.length === L.nodes.length) this.applyMemo(s, late);
    leakWatch.track(s, 'chain.site');
    this.sites.set(s.key, s);
    this.list.push(s);
    this.stats.sites = this.sites.size;
    this.stats.nodes += s.nodes.length;
    this.far.nearChanged(s.key);
  }

  /** The node as a D01 destructible (any weapon, crash, bomb or neighbour blast reaches it). */
  private registerNode(n: ChainNode): void {
    const dmg = this.ctx.damage;
    if (!dmg || n.handle) return;
    const s = n.site, spec = n.spec, def = n.def;
    const o = this.ctx.origin.offset;
    try {
      const center = _v.set(n.ax - o.x, n.ay, n.az - o.z);
      const sphere = spec.kind === 'sphere';
      n.handle = dmg.register({
        kind: def.dkind, material: MATERIAL[spec.kind] ?? 'metal', center,
        radius: sphere ? spec.hx : undefined,
        half: sphere ? undefined : new THREE.Vector3(spec.hx, spec.hy, spec.hz),
        yaw: s.yaw + spec.yaw, hp: def.hp, height: spec.hy * 2, owner: n,
        resist: spec.kind === 'buriedTank' ? { explosion: 0.4, impact: 0.2, bullet: 0 } : spec.kind === 'tower' ? { bullet: 0.05 } : undefined,
        onHit: (_h, hit) => this.onHit(n, hit),
        onDestroyed: () => this.onDead(n),
        onRestore: () => {
          /* restores go through the D01 restore hook (onDamageRestore): auto-restores keep burnt sites burnt */
        },
      });
    } catch (err) {
      reportError('[chain] damage register failed', err);
    }
  }

  private buildGraph(s: ChainSite): void {
    const g = ignitionGraph(s.layout, CHAIN.fireGap);
    s.graph = g;
    s.edgeStart = g.edgeStart;
    s.edges = g.edges;
    s.nearStart = g.nearStart;
    s.near = g.near;
  }

  /** BFS depth (hops) of the farthest node a chain lit at `start` reaches. */
  depthFrom(s: ChainSite, start: number): number {
    return chainEstimate(s.layout, s.graph, start).depth;
  }

  /** The node whose ignition walks the longest (max depth, then the longest estimated chain). */
  bestStart(s: ChainSite): number {
    let best = 0, bd = -1, bs = -1;
    for (let i = 0; i < s.nodes.length; i++) {
      if (s.nodes[i].def.blastR <= 0) continue;
      const e = chainEstimate(s.layout, s.graph, i);
      if (e.depth > bd || (e.depth === bd && e.seconds > bs)) {
        bd = e.depth;
        bs = e.seconds;
        best = i;
      }
    }
    return best;
  }

  private disposeSite(s: ChainSite): void {
    if (s.disposed) return;
    this.remember(s);
    s.disposed = true;
    for (const n of s.nodes) {
      this.stopFire(n);
      this.unlistBurning(n);
      n.catchAt = -1;
      try {
        n.handle?.unregister();
      } catch {
        /* D01 gone */
      }
      n.handle = null;
    }
    this.catching = this.catching.filter((n) => n.site !== s);
    this.anims = this.anims.filter((a) => a.site !== s);
    this.dropPhysics(s);
    this.stopFlare(s);
    for (let i = 0; i < s.slots.length; i++) {
      const p = s.layout.parts[i];
      this.render.release(p.shape, s.slots[i]);
      s.slots[i] = -1;
    }
    s.root.removeFromParent();
    leakWatch.released(s);
    // a burning site keeps its fire mark on the map after it unloads (the burn memory refreshes it)
    if (!this.memory.get(s.key)?.markOn) this.marks.clear(`chain:${s.key}`);
    if (this.sites.get(s.key) === s) {
      this.sites.delete(s.key);
      this.stats.nodes -= s.nodes.length;
    }
    const li = this.list.indexOf(s);
    if (li >= 0) this.list.splice(li, 1);
    this.stats.sites = this.sites.size;
    this.far.nearChanged(s.key);
  }

  /** S01 builder: lattice site → layout → parts → nodes (sliced). */
  *buildLattice(site: StructureSite): Generator<void, StructureInstance | null, void> {
    const kind = kindOfType(site.type);
    if (!kind || !this.render.ok) return null;
    const layout = siteLayout(kind, site.seed);
    yield;
    const old = this.sites.get(site.key);
    if (old) this.disposeSite(old);
    const s = this.makeSite(site.key, kind, site.name, layout, site.ax, site.ay, site.az, site.yaw, 'lattice', site);
    let done = false;
    try {
      yield* this.populate(s, this.memory.get(site.key));
      done = true;
      return {
        root: s.root,
        aimY: () => s.ay + s.layout.aim.y,
        setHidden: (on: boolean) => this.setHidden(s, on),
        dispose: () => this.disposeSite(s),
      };
    } finally {
      if (!done) this.disposeSite(s);
    }
  }

  addGasStation(key: string, g: GasStationSpec): void {
    if (!this.render.ok || this.sites.has(key)) return;
    const yaw = Math.atan2(g.fx, g.fz);
    // site +X = (cos yaw, −sin yaw) = (fz, −fx): which side is away from the road
    const out: 1 | -1 = g.ox * g.fz - g.oz * g.fx >= 0 ? 1 : -1;
    const layout = gasStation(out);
    const s = this.makeSite(key, 'gas', g.name ? `${g.name} gas station` : 'Gas station', layout, g.x, g.y, g.z, yaw, 'gas', null);
    const job = this.populate(s, this.memory.get(key));
    let r = job.next();
    while (!r.done) r = job.next();
    if (this.flat) this.setHidden(s, true);
  }

  removeGasStation(key: string): void {
    const s = this.sites.get(key);
    if (s && s.source === 'gas') this.disposeSite(s);
  }

  /** S12: a launch site's tank farm (ABSOLUTE); kept like a gas station (burn memory, hidden in flat worlds). */
  addFuelFarm(key: string, name: string, ax: number, ay: number, az: number, yaw: number, seed: number): ChainSite | null {
    if (!this.render.ok) return null;
    const old = this.sites.get(key);
    if (old) return old;
    const s = this.makeSite(key, 'custom', name, rocketTankFarm(seed), ax, ay, az, yaw, 'gas', null);
    const job = this.populate(s, this.memory.get(key));
    let r = job.next();
    while (!r.done) r = job.next();
    if (this.flat) this.setHidden(s, true);
    return s;
  }

  /** T5-N03: a megaport's hazmat row (kept like a gas station: burn memory, hidden in flat worlds). */
  addHazmatRow(key: string, name: string, ax: number, ay: number, az: number, yaw: number, seed: number, n: number): ChainSite | null {
    if (!this.render.ok) return null;
    const old = this.sites.get(key);
    if (old) return old;
    const s = this.makeSite(key, 'custom', name, hazmatRow(seed, n), ax, ay, az, yaw, 'gas', null);
    const job = this.populate(s, this.memory.get(key));
    let r = job.next();
    while (!r.done) r = job.next();
    if (this.flat) this.setHidden(s, true);
    return s;
  }

  /** Spawnable: a fuel dump (tanks + a pipe rack) on the ground at LOCAL p. */
  spawnDump(p: THREE.Vector3, yaw: number): ChainSite | null {
    if (!this.render.ok) return null;
    // at most 4 spawned dumps: the oldest goes
    const spawned = [...this.sites.values()].filter((s) => s.source === 'spawn');
    if (spawned.length >= 4) this.disposeSite(spawned[0]);
    const n = ++this.spawnN;
    const o = this.ctx.origin.offset;
    const s = this.makeSite(`dump-${n}`, 'custom', `Fuel dump #${n}`, fuelDump(n * 7919 + 13, 6), p.x + o.x, p.y, p.z + o.z, yaw, 'spawn', null);
    const job = this.populate(s);
    let r = job.next();
    while (!r.done) r = job.next();
    return s;
  }

  removeSite(s: ChainSite): void {
    this.disposeSite(s);
  }

  /** T5-N03: shells launched from a loose point (no node): a pseudo node 3 × 6 m wide at (ax, ay, az) ABSOLUTE. */
  launchShellsAt(ax: number, ay: number, az: number, count: number, finale: boolean): void {
    if (!this.shells) return;
    this.shells.launch({ ax, ay, az, spec: { hx: 1.5, hy: 0, hz: 3 }, site: null } as unknown as ChainNode, count, finale);
  }

  private setHidden(s: ChainSite, on: boolean): void {
    if (s.hidden === on) return;
    s.hidden = on;
    for (let i = 0; i < s.slots.length; i++) {
      if (on) this.render.hide(s.layout.parts[i].shape, s.slots[i]);
      else if (s.state[i] === 0) this.writePart(s, i);
    }
    if (on) this.dropPhysics(s);
    else {
      // wrecks come back as wrecks: rewrite each node's look
      for (const n of s.nodes) if (n.state === GONE) this.wreckLook(n, false);
    }
  }

  // ─────────────────────────────── parts ───────────────────────────────
  /** ABSOLUTE position of a site-frame point into `out` (y absolute). */
  toWorld(s: ChainSite, x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(s.ax + x * s.cs + z * s.sn, s.ay + y, s.az - x * s.sn + z * s.cs);
  }

  /** LOCAL (scene) position of a site-frame point. */
  toLocal(s: ChainSite, x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(s.ax + x * s.cs + z * s.sn - o.x, s.ay + y, s.az - x * s.sn + z * s.cs - o.z);
  }

  private writePart(s: ChainSite, i: number, sxK = 1, syK = 1, szK = 1, dy = 0, roll = 0, tiltAdd = 0): void {
    const p = s.layout.parts[i];
    const slot = s.slots[i];
    if (slot < 0) return;
    if (s.hidden) {
      this.render.hide(p.shape, slot);
      return;
    }
    const ax = s.ax + p.x * s.cs + p.z * s.sn, az = s.az - p.x * s.sn + p.z * s.cs;
    this.render.set(p.shape, slot, ax, s.ay + p.y + dy, az, s.yaw + p.yaw, p.tilt + tiltAdd, p.sx * sxK, p.sy * syK, p.sz * szK, roll);
    this.render.color(p.shape, slot, p.color, s.char[i]);
  }

  private hidePart(s: ChainSite, i: number): void {
    s.state[i] = 1;
    this.render.hide(s.layout.parts[i].shape, s.slots[i]);
    this.removeCollider(s, i);
  }

  // ─────────────────────────────── D01 callbacks ───────────────────────────────
  private onHit(n: ChainNode, hit: DamageHit): void {
    if (n.state === GONE || n.site.disposed) return;
    const k = hit.input.kind;
    if ((k === 'bullet' || k === 'impact') && n.def.dkind !== 'prop') {
      try {
        this.ctx.fx.sparks(hit.point, this.hitN.copy(hit.dir).negate(), Math.min(1, 0.3 + hit.amount / 60));
      } catch {
        /* fx not ready */
      }
    }
    const hp = n.def.hp;
    const share = k === 'fire' || k === 'lava' ? 0.04 : k === 'electric' ? 0.1 : CHAIN.igniteShare;
    if (n.state === INTACT) {
      if (hit.amount >= share * hp) this.ignite(n, hit.amount >= hp);
    } else if (hit.amount >= 0.5 * hp && n.fuse > 0.35) n.fuse = 0.35;
  }

  private onDead(n: ChainNode): void {
    if (n.site.disposed) return;
    if (n.state === INTACT) this.ignite(n, true);
    else if (n.state === BURNING && n.fuse > 0.35) n.fuse = 0.35;
  }

  // ─────────────────────────────── ignition ───────────────────────────────
  ignite(arg: ChainSite | ChainNode, node?: number | boolean): string {
    if ('nodes' in arg) {
      const s = arg;
      if (s.disposed) return 'error: that site is gone';
      const i = typeof node === 'number' && node >= 0 && node < s.nodes.length ? node : this.bestStart(s);
      const n = s.nodes[i];
      if (!n) return 'error: no node';
      if (n.state !== INTACT) {
        const any = s.nodes.find((m) => m.state === INTACT && m.def.blastR > 0);
        if (!any) return `error: ${s.name} has already burnt (chains reset rebuilds it)`;
        this.igniteNode(any, false);
        return `🔥 ${s.name}: node ${any.i} (${any.spec.kind}) lit · ${s.nodes.length} nodes`;
      }
      this.igniteNode(n, false);
      return `🔥 ${s.name}: node ${i} (${n.spec.kind}) lit · ${s.nodes.length} nodes · walk depth ${this.depthFrom(s, i)} · pacing ×${s.pacing.toFixed(2)}`;
    }
    this.igniteNode(arg, node === true);
    return 'lit';
  }

  private igniteNode(n: ChainNode, fast: boolean): void {
    if (n.state === GONE) return;
    if (n.state === BURNING) {
      if (fast && n.fuse > 0.35) n.fuse = 0.35;
      return;
    }
    const s = n.site;
    if (!s.active) this.startChain(s, n);
    n.state = BURNING;
    const [a, b] = n.def.fuse;
    let f = (a + (b - a) * Math.random()) * s.pacing;
    if (fast) f = Math.max(0.15, f * CHAIN.fastFuse);
    n.fuse = f;
    n.smokeT = Math.random() * 0.3;
    n.ventT = 0;
    n.catchAt = -1;
    s.burning++;
    n.bi = this.burning.length;
    this.burning.push(n);
    this.startFire(n);
    // fireworks stock starts going up while it burns (the rest goes with the blast)
    if (n.def.shells > 0 && n.spec.kind !== 'magazine' && this.shells) {
      const q = CHAIN.shellScale[this.ctx.quality.level ?? 'medium'] ?? 0.6;
      const k = Math.round(n.def.shells * q * 0.3);
      if (k > 0) this.shells.launch(n, k, false);
    }
    // neighbours within the fire gap catch after a while (fire within 8 m)
    for (let k = s.nearStart[n.i]; k < s.nearStart[n.i + 1]; k++) {
      const m = s.nodes[s.near[k]];
      if (m.state !== INTACT || m.catchAt >= 0) continue;
      const [c0, c1] = CHAIN.fireCatch;
      m.catchAt = this.clock + (c0 + (c1 - c0) * Math.random()) * s.pacing;
      this.catching.push(m);
    }
  }

  private startChain(s: ChainSite, first: ChainNode): void {
    s.active = true;
    s.t0 = this.clock;
    s.firstBig = false;
    s.bigN = 0;
    // fuses scale so the whole walk (shortest fuse paths from this node) lasts the site's target (~30 s)
    const est = chainEstimate(s.layout, s.graph, first.i);
    const target = SITE_SIZE[s.kind].target;
    s.pacing = Math.min(CHAIN.pacingMax, Math.max(CHAIN.pacingMin, target / Math.max(1, est.seconds)));
    s.columnT = 1.5;
    // S07-b: the column you see from 10 km (F10's when it exists); it outlives the site unloading
    const pa = this.toWorld(s, s.layout.aim.x, 0, s.layout.aim.z, _v3);
    this.plumes.start(s.key, s.kind, pa.x, s.ay, pa.z, this.clock, hashString(s.key));
    const p = this.toLocal(s, s.layout.aim.x, 0, s.layout.aim.z, this.evPos);
    this.ctx.events.emit('chain.started', { site: s.key, kind: s.kind, name: s.name, position: p });
    if (s.kind !== 'gas' || this.nearCamera(s, 1500)) this.ctx.events.emit('toast', { text: `🔥 ${s.name}: chain reaction!`, ms: 2400 });
    this.updateMark(s);
  }

  private nearCamera(s: ChainSite, r: number): boolean {
    const c = this.ctx.engine.camera.position, o = this.ctx.origin.offset;
    const dx = s.ax - o.x - c.x, dz = s.az - o.z - c.z;
    return dx * dx + dz * dz < r * r;
  }

  // ─────────────────────────────── fire visuals ───────────────────────────────
  private takeAnchor(): THREE.Object3D {
    const a = this.anchors.pop() ?? new THREE.Object3D();
    if (!a.parent) this.ctx.engine.scene.add(a);
    a.visible = true;
    return a;
  }

  private giveAnchor(a: THREE.Object3D): void {
    a.position.set(0, -1e4, 0);
    this.anchors.push(a);
  }

  private startFire(n: ChainNode): void {
    const d = n.def;
    if (d.fire <= 0 || n.fire) return;
    const lvl = this.ctx.quality.level ?? 'medium';
    if (this.fires >= (CHAIN.maxFires[lvl] ?? 8)) return;
    const s = n.site;
    const a = this.takeAnchor();
    const o = this.ctx.origin.offset;
    // flames sit on top of the thing (tanks: the roof), a bit off-centre so rows of fires read as many
    const top = n.spec.kind === 'pipe' ? n.ay : n.ay + n.spec.hy * 0.85;
    a.position.set(n.ax - o.x + (Math.random() - 0.5) * n.r * 0.5, top, n.az - o.z + (Math.random() - 0.5) * n.r * 0.5);
    a.updateMatrixWorld(true);
    const size = d.fire * Math.min(2.2, Math.max(0.6, Math.sqrt(n.r / 6)));
    try {
      n.fire = this.ctx.fx.attachFire(a, undefined, size);
      n.anchor = a;
      this.fires++;
    } catch (err) {
      this.giveAnchor(a);
      reportError('[chain] attachFire failed', err);
    }
    void s;
  }

  private stopFire(n: ChainNode): void {
    if (n.fire) {
      try {
        n.fire.stop();
      } catch {
        /* fx gone */
      }
      n.fire = null;
      this.fires = Math.max(0, this.fires - 1);
    }
    if (n.anchor) {
      this.giveAnchor(n.anchor);
      n.anchor = null;
    }
  }

  private unlistBurning(n: ChainNode): void {
    const i = n.bi;
    if (i < 0) return;
    const last = this.burning.pop()!;
    if (last !== n) {
      this.burning[i] = last;
      last.bi = i;
    }
    n.bi = -1;
  }

  // ─────────────────────────────── blasts ───────────────────────────────
  /** May this node blow now (3 big / 8 small per second)? Records it when yes. */
  private takeSlot(big: boolean): boolean {
    const low = (this.ctx.quality.level ?? 'medium') === 'low';
    const cap = big ? (low ? CHAIN.capLow : CHAIN.cap) : CHAIN.capSmall;
    const ring = big ? this.bigTimes : this.smallTimes;
    let n = 0, oldest = 0;
    for (let k = 0; k < ring.length; k++) {
      if (this.clock - ring[k] < 1) n++;
      if (ring[k] < ring[oldest]) oldest = k;
    }
    if (n >= cap) return false;
    ring[oldest] = this.clock;
    if (big) this.stats.maxPerSec = Math.max(this.stats.maxPerSec, n + 1);
    return true;
  }

  private explode(n: ChainNode): void {
    const s = n.site, d = n.def, ctx = this.ctx;
    n.state = GONE;
    s.burning = Math.max(0, s.burning - 1);
    s.exploded++;
    this.unlistBurning(n);
    this.stopFire(n);
    if (n.handle && !n.handle.dead) {
      try {
        n.handle.kill();
      } catch {
        /* D01 gone */
      }
    }
    this.wreckLook(n, true);
    const o = ctx.origin.offset;
    const groundY = s.ay;
    // blast point: tanks / columns burst near their top third
    const by = n.spec.kind === 'buriedTank' ? groundY + 0.5 : n.spec.kind === 'pipe' ? n.ay : n.ay + n.spec.hy * 0.25;
    const pos = this.bpos.set(n.ax - o.x, by, n.az - o.z);
    this.stats.blasts++;
    if (d.big) {
      s.bigN++;
      this.stats.bigBlasts++;
    }
    if (d.blastR > 0) {
      const fx = ctx.fx;
      const chunks = d.big && (s.bigN === 1 || s.bigN % Math.max(1, CHAIN.chunksEvery) === 0);
      try {
        if (fx.blast) {
          fx.blast({
            position: pos, radius: d.blastR, fireball: d.fireball * Math.min(1.4, Math.max(0.7, Math.sqrt(n.r / 10))), impulse: d.impulse,
            source: 'chain', sourceRef: n, chunks, fires: false, shock: d.big,
          });
        } else {
          ctx.damage?.apply({ position: pos, radius: d.blastR, impulse: d.impulse, kind: 'explosion', source: 'chain', sourceRef: n, legacyEvent: true });
          fx.explosionEx?.({ position: pos, radius: d.fireball, kind: 'secondary', light: true });
        }
      } catch (err) {
        reportError('[chain] blast failed', err);
      }
      if (n.spec.kind === 'pipe') this.pipeRace(n);
      this.afterBlast(n, pos);
      // the graph: neighbours within igniteR catch
      for (let k = s.edgeStart[n.i]; k < s.edgeStart[n.i + 1]; k++) {
        const m = s.nodes[s.edges[k]];
        if (m.state === INTACT && Math.random() < d.igniteP) this.igniteNode(m, false);
      }
      // scenery near the blast chars
      this.charAround(s, n.ax, n.az, d.blastR * 0.75);
      ctx.events.emit('chain.blast', { site: s.key, node: n.spec.kind, position: pos, radius: d.blastR, big: d.big });
    }
    if (d.shells > 0 && this.shells) {
      const q = CHAIN.shellScale[ctx.quality.level ?? 'medium'] ?? 0.6;
      const finale = n.spec.kind === 'magazine';
      this.shells.launch(n, Math.max(1, Math.round(d.shells * q * (finale ? 1 : 0.7))), finale);
    }
    if (n.spec.kind === 'magazine') this.finale(n);
    // S07-b: watched from afar the fireball is lost in the haze: a pulse of light on the horizon
    if (d.big && !this.nearCamera(s, 1800)) this.flash(n.ax, n.ay + n.spec.hy * 0.3, n.az, Math.max(70, d.fireball * 3.5), 1, 0.62, 0.26);
    if (d.big && !s.firstBig) {
      s.firstBig = true;
      try {
        ctx.game.slowMo(CHAIN.slowScale, CHAIN.slowSeconds);
      } catch {
        /* no slow-mo */
      }
      ctx.events.emit('bigMoment', { position: this.toLocal(s, s.layout.aim.x, s.layout.aim.y, s.layout.aim.z, _v2), score: 1.4, kind: 'chain', radius: Math.min(400, s.radius) });
    }
    s.lastBlast = this.clock;
    this.updateMark(s);
  }

  /** The fireworks magazine: a white flash over the valley and the whole factory goes at once. */
  private finale(n: ChainNode): void {
    const s = n.site, ctx = this.ctx, o = ctx.origin.offset;
    try {
      const kit = (ctx.fx as unknown as { particleKit?: { flash(x: number, y: number, z: number, p: number, d: number, r: number, delay?: number, cr?: number, cg?: number, cb?: number): void } | null }).particleKit;
      kit?.flash(n.ax - o.x, n.ay + 40, n.az - o.z, 900000, 1.6, 3000, 0, 1, 1, 1);
    } catch {
      /* fx not ready */
    }
    for (const m of s.nodes) if (m !== n && m.state !== GONE) this.igniteNode(m, true);
    ctx.events.emit('toast', { text: `🎆 ${s.name}: FINALE!`, ms: 2600 });
    ctx.events.emit('bigMoment', { position: this.evPos.set(n.ax - o.x, n.ay + 60, n.az - o.z), score: 2, kind: 'chain.finale', radius: 300 });
  }

  /** D08-style: the blast races along the pipe (D01 chain: a small blast every 9 m at 40 m/s). */
  private pipeRace(n: ChainNode): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const s = n.site;
    const sp = n.spec;
    const ux = Math.sin(sp.yaw), uz = Math.cos(sp.yaw);
    const fwd = Math.random() < 0.5 ? 1 : -1;
    const a = this.toLocal(s, sp.x - ux * sp.hz * fwd, sp.y, sp.z - uz * sp.hz * fwd, new THREE.Vector3());
    const b = this.toLocal(s, sp.x + ux * sp.hz * fwd, sp.y, sp.z + uz * sp.hz * fwd, new THREE.Vector3());
    try {
      dmg.chain({ points: [a, b], speed: 40, spacing: 9, input: { radius: 7, impulse: 5, kind: 'explosion', source: 'chain.pipe', sourceRef: n } });
    } catch (err) {
      reportError('[chain] pipe race failed', err);
    }
  }

  private plateTmp: DebrisSpawn & { velocity: THREE.Vector3; angular: THREE.Vector3 } = {
    position: new THREE.Vector3(), half: new THREE.Vector3(), velocity: new THREE.Vector3(), angular: new THREE.Vector3(),
    look: 'paint', color: 0xffffff, hot: 1, shape: 'slab',
  };

  /** Pools, scorch, hot plates, flying roofs, craters. */
  private afterBlast(n: ChainNode, pos: THREE.Vector3): void {
    const ctx = this.ctx, d = n.def, s = n.site;
    const o = ctx.origin.offset;
    const ground = _v3.set(n.ax - o.x, s.ay + 0.05, n.az - o.z);
    const fx = ctx.fx;
    try {
      if (d.pool > 0) fx.fuelFire?.({ position: ground, size: d.pool * Math.min(1.6, Math.max(0.6, n.r / 12)), duration: d.poolS, onWater: false });
      if (d.blastR >= 10) fx.scorch?.(ground, UP, Math.min(40, d.blastR * 0.8));
    } catch {
      /* optional fx */
    }
    const dmg = ctx.damage;
    if (!dmg) return;
    const lvl = ctx.quality.level ?? 'medium';
    const kind = n.spec.kind;
    // hot shell plates
    if (d.big) {
      const plates = CHAIN.plates[lvl] ?? 4;
      const P = this.plateTmp;
      for (let i = 0; i < plates; i++) {
        const a = (i / plates) * Math.PI * 2 + Math.random() * 0.6;
        const up = 0.35 + Math.random() * 0.9;
        _v2.set(Math.cos(a), up, Math.sin(a)).normalize();
        P.position.copy(pos).addScaledVector(_v2, Math.min(8, n.r * 0.7));
        P.half.set(0.8 + Math.random() * 1.2, 0.08, 0.7 + Math.random() * 1.1);
        P.shape = 'slab';
        P.velocity.copy(_v2).multiplyScalar(16 + Math.random() * 22);
        P.angular.set((Math.random() - 0.5) * 16, (Math.random() - 0.5) * 16, (Math.random() - 0.5) * 16);
        P.look = 'paint';
        P.color = kind === 'sphere' ? 0xf6efe3 : i % 3 === 0 ? 0x8e959c : 0xf4f1ea;
        P.hot = 1;
        dmg.debris.spawn(P);
      }
      // a tank's roof flies off like a frisbee, trailing smoke
      if (kind === 'tank' && lvl !== 'low') {
        P.position.set(n.ax - o.x, n.ay + n.spec.hy + 1, n.az - o.z);
        const R = Math.min(5, n.r * 0.35);
        P.half.set(R, 0.22, R);
        P.shape = 'cylinder';
        P.velocity.set((Math.random() - 0.5) * 10, 34 + Math.random() * 16, (Math.random() - 0.5) * 10);
        P.angular.set((Math.random() - 0.5) * 3, 6 + Math.random() * 6, (Math.random() - 0.5) * 3);
        P.look = 'metal';
        P.color = 0x9aa0a6;
        P.hot = 1;
        dmg.debris.spawn(P);
      }
    }
    // rubble where something vanished (spheres, sheds, the magazine, the buried tank's crater)
    try {
      if (kind === 'sphere' || kind === 'shed' || kind === 'magazine' || kind === 'buriedTank') {
        dmg.rubble.addPile({
          center: _v2.set(n.ax - o.x, s.ay, n.az - o.z), halfX: Math.max(2, n.spec.hx * 0.8), halfZ: Math.max(2, n.spec.hz * 0.8),
          height: kind === 'buriedTank' ? 1.2 : Math.max(1.2, n.spec.hy * 0.35), yaw: s.yaw + n.spec.yaw,
          look: kind === 'buriedTank' ? 'dirt' : kind === 'shed' ? 'wood' : kind === 'magazine' ? 'concrete' : 'metal', smoke: 1,
        });
      }
      if (kind === 'buriedTank') dmg.debris.burst(pos, { count: lvl === 'low' ? 6 : 14, size: 0.9, look: 'dirt', speed: 26, hot: 0.4 });
    } catch {
      /* rubble cap */
    }
  }

  private charAround(s: ChainSite, ax: number, az: number, r: number): void {
    const L = s.layout;
    const r2 = r * r;
    for (let i = 0; i < L.parts.length; i++) {
      if (s.state[i] !== 0) continue;
      const p = L.parts[i];
      if (p.node >= 0 && s.nodes[p.node].state === INTACT) continue;
      const px = s.ax + p.x * s.cs + p.z * s.sn, pz = s.az - p.x * s.sn + p.z * s.cs;
      const dx = px - ax, dz = pz - az;
      const dd = dx * dx + dz * dz;
      if (dd > r2) continue;
      const c = Math.min(0.85, s.char[i] + 0.55 * (1 - Math.sqrt(dd) / r) + 0.15);
      if (c <= s.char[i]) continue;
      s.char[i] = c;
      this.render.color(p.shape, s.slots[i], p.color, c);
    }
  }

  /** The node's wreck: charred, squashed, hidden or animated (topple / drop / collapse). */
  private wreckLook(n: ChainNode, fresh: boolean): void {
    const s = n.site;
    const kind = n.spec.kind;
    const parts = n.spec.parts;
    for (const pi of parts) {
      s.char[pi] = Math.max(s.char[pi], 0.82);
    }
    if (kind === 'column' || kind === 'canopy' || kind === 'tower') {
      if (fresh) {
        const a = Math.random() * Math.PI * 2;
        this.anims.push({
          site: s, node: n.i, kind: kind === 'column' ? 'topple' : kind === 'canopy' ? 'drop' : 'collapse', t: 0,
          dur: kind === 'column' ? 2.6 : kind === 'canopy' ? 0.9 : 6, dx: Math.cos(a), dz: Math.sin(a), done: false,
        });
        for (const pi of parts) this.removeCollider(s, pi);
        if (kind === 'tower') this.towerDust(n, 1);
      } else this.finishAnimLook(n);
      return;
    }
    for (const pi of parts) {
      const p = s.layout.parts[pi];
      if (kind === 'tank' && p.shape === TANK) {
        s.state[pi] = 2;
        this.writePart(s, pi, 1.05, 0.32, 1.05, 0, (Math.random() - 0.5) * 0.08, (Math.random() - 0.5) * 0.06);
        if (fresh) this.refreshCollider(s, pi, 0.32);
      } else if (kind === 'tank' || kind === 'transformer' || kind === 'boiler' || kind === 'pipe') {
        // the ring foundation / stair / bushings / pipes stay, charred (pipes sag a little)
        s.state[pi] = 2;
        if (kind === 'pipe') this.writePart(s, pi, 0.9, 1, 0.9, -0.25, 0, (Math.random() - 0.5) * 0.04);
        else if (kind === 'boiler' && p.shape === BOX && p.y > 1) this.hidePart(s, pi);
        else this.writePart(s, pi);
      } else {
        // spheres, pumps, crates, sheds, the magazine, the buried tank's manholes: gone (rubble / debris replace them)
        this.hidePart(s, pi);
      }
    }
    if (kind === 'shed' || kind === 'magazine') {
      // the walls stay as a charred, lower shell
      const body = parts[0];
      if (body !== undefined) {
        s.state[body] = 2;
        this.render.color(s.layout.parts[body].shape, s.slots[body], s.layout.parts[body].color, 0.85);
        this.writePart(s, body, 1, 0.45, 1);
      }
    }
  }

  private towerDust(n: ChainNode, k: number): void {
    const s = n.site;
    const o = this.ctx.origin.offset;
    const R = n.spec.hx;
    try {
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * Math.PI * 2;
        _v3.set(n.ax - o.x + Math.cos(a) * R, s.ay + 2, n.az - o.z + Math.sin(a) * R);
        this.ctx.fx.dust(_v3, k, 0xd9d2c5);
      }
      this.ctx.cameraRig.shake?.(0.5 * k, 1.5);
    } catch {
      /* fx not ready */
    }
  }

  private finishAnimLook(n: ChainNode): void {
    for (const a of this.anims) if (a.site === n.site && a.node === n.i) a.t = a.dur;
    const tmp: Anim = { site: n.site, node: n.i, kind: n.spec.kind === 'column' ? 'topple' : n.spec.kind === 'canopy' ? 'drop' : 'collapse', t: 1, dur: 1, dx: 1, dz: 0, done: true };
    this.stepAnim(tmp, 0);
  }

  private stepAnim(a: Anim, dt: number): void {
    const s = a.site;
    const n = s.nodes[a.node];
    a.t = Math.min(a.dur, a.t + dt);
    const u = a.dur > 0 ? a.t / a.dur : 1;
    const L = s.layout;
    if (a.kind === 'topple') {
      // pivot at the column foot, falls toward (dx, dz) with gravity-like ease
      const th = (Math.PI / 2 - 0.08) * u * u;
      _axis.set(a.dz, 0, -a.dx).normalize();
      _qa.setFromAxisAngle(_axis, th);
      const px = n.ax, pz = n.az, py = s.ay;
      for (const pi of n.spec.parts) {
        const p = L.parts[pi];
        if (s.slots[pi] < 0) continue;
        s.state[pi] = 2;
        const bx = s.ax + p.x * s.cs + p.z * s.sn - px, bz = s.az - p.x * s.sn + p.z * s.cs - pz, by = p.y;
        _v3.set(bx, by, bz).applyQuaternion(_qa);
        _e.set(p.tilt, s.yaw + p.yaw, 0, 'YXZ');
        _q.setFromEuler(_e).premultiply(_qa);
        this.render.setQ(p.shape, s.slots[pi], px + _v3.x, py + _v3.y, pz + _v3.z, _q, p.sx, p.sy, p.sz);
        this.render.color(p.shape, s.slots[pi], p.color, s.char[pi]);
      }
      if (u >= 1 && !a.done) {
        a.done = true;
        // the impact along the fallen line: dust + a crush
        const len = n.spec.hy * 2;
        const o = this.ctx.origin.offset;
        try {
          for (let k = 1; k <= 4; k++) {
            _v3.set(px - o.x + a.dx * len * (k / 4), s.ay + 1, pz - o.z + a.dz * len * (k / 4));
            this.ctx.fx.dust(_v3, 0.9, 0xb9b0a0);
          }
          const ap = this.animPos.set(px - o.x + a.dx * len * 0.6, s.ay + 1, pz - o.z + a.dz * len * 0.6);
          this.ctx.damage?.apply({ position: ap, radius: Math.max(6, len * 0.35), impulse: 10, kind: 'crush', source: 'chain.topple', sourceRef: n });
          this.ctx.cameraRig.shake?.(0.35, 0.8);
        } catch {
          /* optional */
        }
      }
    } else if (a.kind === 'drop') {
      // the canopy roof falls 4.5 m and tilts; the posts buckle (hidden)
      const fall = Math.min(1, u * u) * 4.4;
      const tilt = 0.18 * Math.min(1, u * 1.4);
      for (const pi of n.spec.parts) {
        const p = L.parts[pi];
        if (p.y < 1) {
          if (u >= 1 && s.state[pi] !== 1) this.hidePart(s, pi);
          else if (s.state[pi] !== 1) {
            s.state[pi] = 2;
            this.writePart(s, pi, 1, Math.max(0.2, 1 - u * 0.8), 1, 0, 0, tilt * 1.5);
          }
          continue;
        }
        s.state[pi] = 2;
        this.writePart(s, pi, 1, 1, 1, -fall, tilt, 0);
      }
      if (u >= 1 && !a.done) {
        a.done = true;
        const o = this.ctx.origin.offset;
        try {
          const ap = this.animPos.set(n.ax - o.x, s.ay + 0.5, n.az - o.z);
          this.ctx.fx.dust(ap, 1, 0xd9d2c5);
          this.ctx.damage?.apply({ position: ap, radius: 9, impulse: 6, kind: 'crush', source: 'chain.canopy', sourceRef: n });
        } catch {
          /* optional */
        }
      }
    } else {
      // cooling tower: telescopes down into its own dust (shell sinks + shrinks), charred
      const k = u * u;
      for (const pi of n.spec.parts) {
        const p = L.parts[pi];
        if (s.slots[pi] < 0) continue;
        s.state[pi] = 2;
        this.writePart(s, pi, 1 + 0.12 * k, Math.max(0.16, 1 - 0.84 * k), 1 + 0.12 * k, -p.sy * 0.04 * k, 0, 0);
      }
      if (dt > 0 && Math.random() < dt * 3 && u < 1) this.towerDust(n, 0.6 + u);
      if (u >= 1 && !a.done) {
        a.done = true;
        this.towerDust(n, 1.5);
        try {
          const o = this.ctx.origin.offset;
          const ap = this.animPos.set(n.ax - o.x, s.ay + 4, n.az - o.z);
          this.ctx.damage?.apply({ position: ap, radius: n.spec.hx * 1.3, impulse: 14, kind: 'crush', source: 'chain.tower', sourceRef: n });
          this.ctx.damage?.rubble.addPile({ center: this.animPos.set(n.ax - o.x, s.ay, n.az - o.z), halfX: n.spec.hx * 0.7, halfZ: n.spec.hx * 0.7, height: 9, yaw: 0, look: 'concrete', smoke: 1 });
        } catch {
          /* optional */
        }
      }
    }
  }

  // ─────────────────────────────── restore ───────────────────────────────
  private onDamageRestore(o?: { near?: THREE.Vector3; radius?: number }): void {
    const off = this.ctx.origin.offset;
    for (const s of this.sites.values()) {
      if (o?.near) {
        const dx = s.ax - off.x - o.near.x, dz = s.az - off.z - o.near.z;
        const r = (o.radius ?? Infinity) + s.radius;
        if (dx * dx + dz * dz > r * r) continue;
      }
      this.restoreSite(s);
    }
    // S07-b: burnt sites that are not loaded (far silhouettes, smoke columns, map marks) come back too
    for (const m of [...this.memory.values()]) {
      if (this.sites.has(m.key)) continue;
      if (o?.near) {
        const dx = m.ax - off.x - o.near.x, dz = m.az - off.z - o.near.z;
        const r = (o.radius ?? Infinity) + m.radius;
        if (dx * dx + dz * dz > r * r) continue;
      }
      this.forget(m.key);
    }
  }

  restore(site?: ChainSite): void {
    const list = site ? [site] : [...this.sites.values()];
    const dmg = this.ctx.damage;
    for (const s of list) {
      if (dmg) dmg.restoreAll({ near: this.toLocal(s, 0, 0, 0, new THREE.Vector3()), radius: s.radius + 20 });
      else this.restoreSite(s);
    }
    // S07-b: every burnt site out of reach too (far silhouettes whole again, columns thin out, marks gone)
    if (!site) for (const k of [...this.memory.keys()]) if (!this.sites.has(k)) this.forget(k);
  }

  private restoreSite(s: ChainSite): void {
    if (s.disposed) return;
    let touched = s.active;
    for (const n of s.nodes) {
      if (n.state !== INTACT) touched = true;
      this.stopFire(n);
      this.unlistBurning(n);
      n.state = INTACT;
      n.fuse = 0;
      n.catchAt = -1;
      if (n.handle?.dead) {
        try {
          n.handle.restore();
        } catch {
          /* D01 gone */
        }
      } else if (!n.handle) this.registerNode(n); // came back burnt from the memory: no handle yet
    }
    this.forget(s.key);
    if (!touched && !s.char.some((c) => c > 0)) return;
    this.catching = this.catching.filter((n) => n.site !== s);
    this.anims = this.anims.filter((a) => a.site !== s);
    s.char.fill(0);
    s.state.fill(0);
    for (let i = 0; i < s.slots.length; i++) this.writePart(s, i);
    s.active = false;
    s.burning = 0;
    s.exploded = 0;
    s.bigN = 0;
    s.firstBig = false;
    s.lastBlast = -1e9;
    this.marks.clear(`chain:${s.key}`);
    // colliders come back with the next physics pass
    this.dropPhysics(s);
  }

  // ─────────────────────────────── burn memory (S07-b) ───────────────────────────────
  /** A site unloads: keep what burnt (a chain still running completes while you are away). */
  private remember(s: ChainSite): void {
    if (s.source === 'spawn' || s.disposed) return;
    let running = s.burning > 0;
    if (!running) for (const n of this.catching) if (n.site === s) {
      running = true;
      break;
    }
    let touched = running || s.exploded > 0;
    if (!touched) for (let i = 0; i < s.char.length; i++) if (s.char[i] > 0) {
      touched = true;
      break;
    }
    if (!touched) return;
    const N = s.nodes.length;
    const gone = new Uint8Array(N);
    let ex = 0;
    for (const n of s.nodes) if (n.state === GONE) {
      gone[n.i] = 1;
      ex++;
    }
    const lastBlast = running ? this.clock : s.lastBlast;
    const m: BurnMemo = {
      key: s.key, kind: s.kind, name: s.name, ax: s.ax, ay: s.ay, az: s.az, radius: s.radius, gone, char: s.char.slice(),
      exploded: ex, total: N, lastBlast, ver: ++this.memoVer, markOn: this.clock - lastBlast < CHAIN.markFireS,
    };
    this.memory.set(s.key, m);
    if (running) {
      // the chain goes on out of reach: burning nodes blow at their fuse, pending catches after theirs, then the graph
      const pac = Math.max(0.05, s.pacing);
      const src: number[] = [], blow: number[] = [];
      for (const n of s.nodes) if (n.state === BURNING) {
        src.push(n.i);
        blow.push(Math.max(0, n.fuse) / pac);
      }
      for (const n of this.catching) if (n.site === s && n.state === INTACT && n.catchAt >= 0) {
        src.push(n.i);
        blow.push(Math.max(0, n.catchAt - this.clock) / pac + (n.def.fuse[0] + n.def.fuse[1]) / 2);
      }
      this.startRemote(m, s.layout, s.graph, src, blow, pac, s.ax, s.ay, s.az, s.yaw, 0);
    }
    if (this.memory.size > CHAIN.memory) {
      let old: BurnMemo | null = null;
      for (const x of this.memory.values()) if (x !== m && (!old || x.lastBlast < old.lastBlast)) old = x;
      if (old) this.forget(old.key);
    }
  }

  /** The site was rebuilt (restore / chains reset): no more burnt look, column or fire mark. */
  private forget(key: string): void {
    const m = this.memory.get(key);
    if (!m) return;
    this.memory.delete(key);
    this.memoVer++;
    this.stopRemote(key);
    if (m.markOn && !this.sites.has(key)) this.marks.clear(`chain:${key}`);
    this.plumes.stop(key, this.clock);
    this.far.memoChanged(key);
  }

  /** A burnt site rebuilt near: its wrecks back quietly (no blasts, no slow-mo), still burning if it was recent. */
  private applyMemo(s: ChainSite, m: BurnMemo): void {
    if (m.char.length === s.char.length) {
      for (let i = 0; i < s.char.length; i++) {
        if (m.char[i] <= s.char[i]) continue;
        s.char[i] = m.char[i];
        const p = s.layout.parts[i];
        this.render.color(p.shape, s.slots[i], p.color, s.char[i]);
      }
    }
    let ex = 0;
    for (const n of s.nodes) {
      if (!m.gone[n.i]) continue;
      n.state = GONE;
      ex++;
      this.wreckLook(n, false);
    }
    s.exploded = ex;
    s.lastBlast = m.lastBlast;
    s.firstBig = true;
    s.bigN = Math.max(1, s.bigN);
    s.active = this.clock - m.lastBlast < CHAIN.markFireS;
    // a chain still unzipping out of reach carries on for real: its next nodes catch on schedule
    const rc = this.stopRemote(s.key);
    if (rc) {
      s.active = true;
      let lit = 0;
      for (let k = rc.k; k < rc.order.length && lit < 3; k++) {
        const n = s.nodes[rc.order[k]];
        if (!n || n.state !== INTACT || n.catchAt >= 0) continue;
        n.catchAt = Math.max(this.clock + 0.3, rc.at[k] - (n.def.fuse[0] + n.def.fuse[1]) / 2);
        this.catching.push(n);
        lit++;
      }
    }
    if (s.active) this.updateMark(s);
    // fuel still burning: pool fires on a few wrecks
    const left = m.lastBlast + CHAIN.memoryFireS - this.clock;
    if (left > 5) {
      const o = this.ctx.origin.offset;
      let k = 0;
      for (const n of s.nodes) {
        if (k >= 4 || n.state !== GONE || n.def.pool <= 0) continue;
        try {
          this.ctx.fx.fuelFire?.({ position: _v3.set(n.ax - o.x, s.ay + 0.05, n.az - o.z), size: n.def.pool * Math.min(1.6, Math.max(0.6, n.r / 12)), duration: Math.min(n.def.poolS, left), onWater: false });
          k++;
        } catch {
          break;
        }
      }
    }
  }

  /** Every 0.5 s: the fire marks of burnt sites that are not loaded (their own updateMark runs while loaded). */
  private memoryMarks(): void {
    if (!this.memory.size) return;
    for (const m of this.memory.values()) {
      if (!m.markOn || this.sites.has(m.key)) continue;
      if (this.clock - m.lastBlast < CHAIN.markFireS) {
        const live = this.clock - m.lastBlast < CHAIN.quietS || this.isRemote(m.key);
        this.marks.set(`chain:${m.key}`, live ? 'chain' : 'fire', m.ax, m.az, Math.max(40, m.radius * 0.8), `${SITE_LABEL[m.kind]} · ${m.exploded}/${m.total}`);
      } else {
        m.markOn = false;
        this.marks.clear(`chain:${m.key}`);
      }
    }
  }

  /**
   * Set dressing (S07-b, `chain burn`): a lattice site that is not loaded goes up from afar: burnt silhouettes, its
   * smoke column, a fire mark. A loaded one is simply lit (the real chain).
   */
  burnRemote(st: StructureSite): string {
    const kind = kindOfType(st.type);
    if (!kind) return `error: ${st.name} is not a chain site`;
    const loaded = this.sites.get(st.key);
    if (loaded && !loaded.disposed) return this.ignite(loaded);
    let L: Layout;
    try {
      L = siteLayout(kind, st.seed);
    } catch (err) {
      reportError('[chain] layout failed', err);
      return 'error: layout failed';
    }
    if (this.isRemote(st.key)) return `🔥 ${st.name} is already going up`;
    const N = L.nodes.length;
    const g = ignitionGraph(L, CHAIN.fireGap);
    const old = this.memory.get(st.key);
    let m = old && old.gone.length === N ? old : undefined;
    // a burnt site lights again from an intact big node, a whole one from the node that walks the longest
    let start = -1;
    if (m) {
      for (let i = 0; i < N && start < 0; i++) if (!m.gone[i] && CHAIN_KINDS[L.nodes[i].kind].big) start = i;
      for (let i = 0; i < N && start < 0; i++) if (!m.gone[i] && CHAIN_KINDS[L.nodes[i].kind].blastR > 0) start = i;
      if (start < 0) return `error: ${st.name} has already burnt (chains reset rebuilds it)`;
    } else {
      start = bestStartOf(L, g);
      const radius = Math.sqrt(L.hx * L.hx + L.hz * L.hz);
      m = {
        key: st.key, kind, name: st.name, ax: st.ax, ay: st.ay, az: st.az, radius, gone: new Uint8Array(N),
        char: new Float32Array(L.parts.length), exploded: 0, total: N, lastBlast: this.clock, ver: ++this.memoVer, markOn: true,
      };
      this.memory.set(st.key, m);
    }
    m.lastBlast = this.clock;
    m.markOn = true;
    const est = chainEstimate(L, g, start);
    const pacing = Math.min(CHAIN.pacingMax, Math.max(CHAIN.pacingMin, SITE_SIZE[kind].target / Math.max(1, est.seconds)));
    const f = CHAIN_KINDS[L.nodes[start].kind].fuse;
    this.startRemote(m, L, g, [start], [(f[0] + f[1]) / 2], pacing, st.ax, st.ay, st.az, st.yaw, 0.5);
    const cs = Math.cos(st.yaw), sn = Math.sin(st.yaw);
    this.plumes.start(st.key, kind, st.ax + L.aim.x * cs + L.aim.z * sn, st.ay, st.az - L.aim.x * sn + L.aim.z * cs, this.clock, st.seed);
    this.marks.set(`chain:${st.key}`, 'chain', st.ax, st.az, Math.max(40, m.radius * 0.8), `${SITE_LABEL[kind]} · ${m.exploded}/${N}`);
    this.far.memoChanged(st.key);
    return `🔥 ${st.name} is going up (${N} nodes, ~${Math.round(SITE_SIZE[kind].target)} s)`;
  }

  /** S07-b: the chains unzipping out of reach, with their progress (commands / state). */
  remoteState(): { key: string; name: string; exploded: number; total: number }[] {
    return this.remote.map((r) => ({ key: r.key, name: r.memo.name, exploded: r.memo.exploded, total: r.memo.total }));
  }

  /** Schedule a chain out of reach (sources blow at `blow` s × pacing from now + delay). */
  private startRemote(m: BurnMemo, L: Layout, g: IgnitionGraph, src: number[], blow: number[], pacing: number, ax: number, ay: number, az: number, yaw: number, delay: number): void {
    this.stopRemote(m.key);
    const B = chainSchedule(L, g, src, blow, m.gone);
    const idx: number[] = [];
    for (let i = 0; i < B.length; i++) if (!m.gone[i] && Number.isFinite(B[i])) idx.push(i);
    if (!idx.length) return;
    idx.sort((a, b) => B[a] - B[b]);
    const at = new Float64Array(idx.length);
    for (let k = 0; k < idx.length; k++) at[k] = this.clock + delay + B[idx[k]] * pacing;
    this.remote.push({ key: m.key, memo: m, layout: L, ax, ay, az, cs: Math.cos(yaw), sn: Math.sin(yaw), order: Int32Array.from(idx), at, k: 0 });
  }

  private isRemote(key: string): boolean {
    for (let i = 0; i < this.remote.length; i++) if (this.remote[i].key === key) return true;
    return false;
  }

  private stopRemote(key: string): RemoteChain | null {
    for (let i = 0; i < this.remote.length; i++) {
      if (this.remote[i].key !== key) continue;
      const r = this.remote[i];
      this.remote.splice(i, 1);
      return r;
    }
    return null;
  }

  /** Remote chains: due nodes blow into the memo (far silhouettes wreck, flashes, booms). */
  private updateRemote(): void {
    for (let r = this.remote.length - 1; r >= 0; r--) {
      const rc = this.remote[r];
      // forgotten / replaced, or loaded again (applyMemo handed it over)
      if (this.memory.get(rc.key) !== rc.memo || this.sites.has(rc.key)) {
        this.remote.splice(r, 1);
        continue;
      }
      let changed = false;
      const m = rc.memo;
      while (rc.k < rc.order.length && rc.at[rc.k] <= this.clock) {
        const ni = rc.order[rc.k++];
        if (m.gone[ni]) continue;
        m.gone[ni] = 1;
        m.exploded++;
        m.lastBlast = this.clock;
        changed = true;
        this.remoteBlast(rc, ni);
        if (rc.layout.nodes[ni].kind === 'magazine') {
          // the fireworks finale: everything left goes within a second (min of two sorted lists stays sorted)
          for (let k = rc.k; k < rc.order.length; k++) rc.at[k] = Math.min(rc.at[k], this.clock + 0.1 * (k - rc.k + 1));
        }
      }
      if (changed) {
        // the scenery chars with the fire
        const c = (0.6 * m.exploded) / Math.max(1, m.total);
        for (let i = 0; i < m.char.length; i++) if (m.char[i] < c) m.char[i] = c;
        m.ver = ++this.memoVer;
        m.markOn = true;
        this.far.memoChanged(rc.key);
        this.plumes.touch(rc.key, this.clock);
      }
      if (rc.k >= rc.order.length) this.remote.splice(r, 1);
    }
  }

  /** One node of a remote chain blows: a flash on the horizon (in colour at a fireworks factory) + a distant boom. */
  private remoteBlast(rc: RemoteChain, ni: number): void {
    const sp = rc.layout.nodes[ni];
    const def = CHAIN_KINDS[sp.kind];
    if (def.fireball <= 0) return; // canopies drop, cooling towers telescope down (the far silhouette shows it)
    if (this.flat) return; // G07: the chain goes on into the memo; no flash or boom reaches a flat world
    const ax = rc.ax + sp.x * rc.cs + sp.z * rc.sn, az = rc.az - sp.x * rc.sn + sp.z * rc.cs;
    const ay = rc.ay + sp.y + sp.hy * 0.3;
    const size = Math.max(def.big ? 70 : 30, def.fireball * 3.5);
    if (sp.kind === 'magazine') this.flash(ax, ay + 30, az, 260, 1, 1, 1);
    else if (sp.kind === 'crate' || sp.kind === 'shed') {
      const c = FLASH_COLORS[(ni * 7 + rc.k) % FLASH_COLORS.length];
      this.flash(ax, ay + 40 + (ni % 5) * 25, az, size * 1.6, c[0], c[1], c[2]);
    } else if (sp.kind === 'transformer') this.flash(ax, ay, az, size, 0.55, 0.75, 1);
    else this.flash(ax, ay, az, size, 1, 0.62, 0.26);
    if (def.big) {
      const o = this.ctx.origin.offset;
      this.ctx.events.emit('chain.sfx', { kind: 'far', position: this.farPos.set(ax - o.x, ay, az - o.z), size: def.blastR });
    }
  }

  /** A blast seen from afar (ABSOLUTE): a pulse of light, ≤ 24 at once. */
  private flash(ax: number, ay: number, az: number, size: number, r: number, g: number, b: number): void {
    if (this.flashes.length >= 24) return;
    const slot = this.glows.alloc(ax, ay, az, size * 0.7, GLOW_FLASH, 0, 4, r, g, b);
    if (slot < 0) return;
    this.flashes.push({ slot, t0: this.clock, size });
  }

  private updateFlashes(): void {
    for (let i = this.flashes.length - 1; i >= 0; i--) {
      const f = this.flashes[i];
      const age = this.clock - f.t0;
      if (age >= 1.8 || age < 0) {
        this.glows.release(f.slot);
        this.flashes[i] = this.flashes[this.flashes.length - 1];
        this.flashes.pop();
        continue;
      }
      this.glows.setLevel(f.slot, age < 0.07 ? age / 0.07 : Math.exp(-(age - 0.07) * 2.8));
      this.glows.setSize(f.slot, f.size * (0.7 + 0.6 * Math.min(1, age * 1.5)));
    }
  }

  // ─────────────────────────────── physics ───────────────────────────────
  private physicsPass(): void {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    const fx = f.x + o.x, fz = f.z + o.z;
    for (const s of this.list) {
      if (s.hidden || s.disposed) continue;
      const d = len2(s.ax - fx, s.az - fz) - s.radius;
      if (d < CHAIN.physRadius && s.phys === 0) this.buildPhysics(s);
      else if (d > CHAIN.physRadius + CHAIN.physHysteresis && s.phys !== 0) this.dropPhysics(s);
    }
  }

  private buildPhysics(s: ChainSite): void {
    s.phys = 1;
    const gen = ++s.physGen;
    let i = 0;
    this.ctx.tasks.enqueue('chain', () => {
      if (s.disposed || s.phys !== 1 || s.physGen !== gen) return true;
      const t0 = performance.now();
      while (i < s.slots.length) {
        this.addCollider(s, i++);
        if (performance.now() - t0 > 1.2) return false;
      }
      s.phys = 2;
      return true;
    });
  }

  private dropPhysics(s: ChainSite): void {
    s.physGen++;
    for (let i = 0; i < s.cols.length; i++) this.removeCollider(s, i);
    s.phys = 0;
  }

  private addCollider(s: ChainSite, i: number, syK = 1): void {
    if (s.cols[i] || s.state[i] === 1) return;
    const p = s.layout.parts[i];
    if (!p.col) return;
    if (p.node >= 0) {
      const k = s.nodes[p.node];
      if (k && k.state === GONE && syK === 1 && s.state[i] === 2) return; // wrecks without a refresh: no collider
    }
    const o = this.ctx.origin.offset;
    const h = p.sy * syK;
    const cx = s.ax + p.x * s.cs + p.z * s.sn - o.x, cz = s.az - p.x * s.sn + p.z * s.cs - o.z;
    const cy = s.ay + p.y + h / 2;
    let desc: RAPIER_T.ColliderDesc;
    if (p.col === 3) desc = RAPIER.ColliderDesc.ball(p.sx / 2);
    else if (p.col === 2) desc = RAPIER.ColliderDesc.cylinder(Math.max(0.05, h / 2), p.sx / 2);
    else desc = RAPIER.ColliderDesc.cuboid(p.sx / 2, Math.max(0.05, h / 2), p.sz / 2);
    _e.set(0, s.yaw + p.yaw, 0, 'YXZ');
    _q.setFromEuler(_e);
    desc.setTranslation(cx, cy, cz).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(0.7).setCollisionGroups(groups(G.WORLD, G.ALL));
    try {
      const col = this.ctx.physics.world.createCollider(desc);
      this.ctx.physics.tag(col, { kind: 'staticProp', material: p.node >= 0 && s.nodes[p.node].def.dkind === 'prop' ? 'wood' : 'metal' });
      s.cols[i] = col;
      this.stats.colliders++;
      if (p.node >= 0) s.nodes[p.node].handle?.bindCollider(col.handle);
    } catch (err) {
      reportError('[chain] collider failed', err);
    }
  }

  private removeCollider(s: ChainSite, i: number): void {
    const c = s.cols[i];
    if (!c) return;
    s.cols[i] = null;
    this.stats.colliders = Math.max(0, this.stats.colliders - 1);
    try {
      this.ctx.physics.removeCollider(c);
    } catch {
      /* world gone */
    }
  }

  /** A wreck keeps a lower collider (squashed tanks). */
  private refreshCollider(s: ChainSite, i: number, syK: number): void {
    if (s.phys !== 2) return;
    this.removeCollider(s, i);
    this.addCollider(s, i, syK);
  }

  // ─────────────────────────────── flare stacks ───────────────────────────────
  private flarePass(): void {
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    const R = CHAIN.flareDist;
    for (const s of this.sites.values()) {
      const f = s.layout.flare;
      if (!f || s.disposed) continue;
      const p = this.toWorld(s, f.x, f.y, f.z, _v2);
      const near = !s.hidden && (p.x - o.x - cam.x) ** 2 + (p.z - o.z - cam.z) ** 2 < R * R;
      if (near && !s.flare) {
        const a = this.takeAnchor();
        a.position.set(p.x - o.x, p.y + 1, p.z - o.z);
        a.updateMatrixWorld(true);
        try {
          s.flare = this.ctx.fx.attachFire(a, undefined, CHAIN.flareScale);
          s.flareAnchor = a;
        } catch {
          this.giveAnchor(a);
        }
      } else if (!near && s.flare) this.stopFlare(s);
    }
  }

  private stopFlare(s: ChainSite): void {
    if (s.flare) {
      try {
        s.flare.stop();
      } catch {
        /* fx gone */
      }
      s.flare = null;
    }
    if (s.flareAnchor) {
      this.giveAnchor(s.flareAnchor);
      s.flareAnchor = null;
    }
  }

  // ─────────────────────────────── map marks ───────────────────────────────
  private updateMark(s: ChainSite): void {
    if (!s.active) return;
    const total = s.nodes.length;
    const since = this.clock - s.lastBlast;
    const kind = since < CHAIN.quietS || s.burning > 0 ? 'chain' : 'fire';
    this.marks.set(`chain:${s.key}`, kind, s.ax, s.az, Math.max(40, s.radius * 0.8), `${SITE_LABEL[s.kind]} · ${s.exploded}/${total}`);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    if (!this.render.ok) return;
    const perf = this.ctx.perf;
    this.clock += dt;
    const ctx = this.ctx;
    // G07 flat worlds (T2's suspend protocol): gas stations hide with the roads; every hidden site (S01 hides the
    // lattice ones) holds its fuses and fires until Earth is back (nothing burns or blows up in the void)
    const flat = earthHidden(ctx);
    if (flat !== this.flat) {
      this.flat = flat;
      for (let i = 0; i < this.list.length; i++) if (this.list[i].source === 'gas') this.setHidden(this.list[i], flat);
    }
    // fire catches (a burning neighbour within 8 m)
    for (let k = this.catching.length - 1; k >= 0; k--) {
      const n = this.catching[k];
      if (n.catchAt < 0 || n.state !== INTACT) {
        n.catchAt = -1;
        this.catching[k] = this.catching[this.catching.length - 1];
        this.catching.pop();
        continue;
      }
      if (n.site.hidden) continue;
      if (this.clock >= n.catchAt) {
        n.catchAt = -1;
        this.catching[k] = this.catching[this.catching.length - 1];
        this.catching.pop();
        this.igniteNode(n, false);
      }
    }
    // burning nodes: smoke, venting, fuses → blasts (capped)
    const lvl = ctx.quality.level ?? 'medium';
    this.smokeBudget = Math.round(CHAIN.smokePerFrame * (lvl === 'low' ? 0.5 : 1));
    let queued = 0;
    for (let k = this.burning.length - 1; k >= 0; k--) {
      const n = this.burning[k];
      if (!n || n.site.hidden) continue;
      n.fuse -= dt;
      this.burnFx(n, dt);
      if (n.fuse > 0) continue;
      if (!this.takeSlot(n.def.big)) {
        n.fuse = CHAIN.wait;
        queued++;
        continue;
      }
      const d = n.def;
      if (d.blastR > 0 || d.shells > 0) this.explode(n);
      else this.collapse(n);
    }
    this.stats.queued = queued;
    this.stats.burning = this.burning.length;
    // animations
    for (let k = this.anims.length - 1; k >= 0; k--) {
      const a = this.anims[k];
      this.stepAnim(a, dt);
      if (a.t >= a.dur) {
        this.anims[k] = this.anims[this.anims.length - 1];
        this.anims.pop();
      }
    }
    // sites: chain end, columns, marks (labels at most every 0.5 s: no per-frame strings)
    this.markT -= dt;
    const markNow = this.markT <= 0;
    if (markNow) {
      this.markT = 0.5;
      this.memoryMarks();
    }
    for (let si = 0; si < this.list.length; si++) {
      const s = this.list[si];
      if (!s.active || s.hidden) continue;
      if (s.burning > 0) {
        if (markNow) this.plumes.touch(s.key, this.clock);
        s.columnT -= dt;
        if (s.columnT <= 0) {
          s.columnT = CHAIN.columnEvery;
          const p = this.toLocal(s, s.layout.aim.x, 2, s.layout.aim.z, _v2);
          (ctx.fx as { addColumn?(x: number, y: number, z: number, scale: number, seconds: number): void }).addColumn?.(p.x, p.y, p.z, CHAIN.columnScale * (s.kind === 'gas' ? 0.5 : 1), CHAIN.columnSeconds);
        }
      }
      const since = this.clock - s.lastBlast;
      if (s.burning === 0 && since > CHAIN.markFireS) {
        s.active = false;
        this.marks.clear(`chain:${s.key}`);
      } else if (markNow) this.updateMark(s);
    }
    this.marks.update();
    this.shells?.update(dt);
    // colliders near the focus, flare flames near the camera
    this.physT -= dt;
    if (this.physT <= 0) {
      this.physT = 0.5;
      this.physicsPass();
    }
    this.flareT -= dt;
    if (this.flareT <= 0) {
      this.flareT = 1;
      this.flarePass();
    }
    this.render.update();
    // S07-b: chains unzipping out of reach, flashes, far silhouettes + beacons, smoke columns
    if (this.remote.length) this.updateRemote();
    if (this.flashes.length) this.updateFlashes();
    this.far.update(dt);
    this.plumes.setHidden(this.far.worldHidden);
    this.plumes.update(dt, this.clock);
    this.glows.update();
    void perf;
  }

  /** Canopies drop, cooling towers collapse (no blast of their own). */
  private collapse(n: ChainNode): void {
    const s = n.site;
    n.state = GONE;
    s.burning = Math.max(0, s.burning - 1);
    s.exploded++;
    this.unlistBurning(n);
    this.stopFire(n);
    if (n.handle && !n.handle.dead) {
      try {
        n.handle.kill();
      } catch {
        /* D01 gone */
      }
    }
    this.wreckLook(n, true);
    s.lastBlast = this.clock;
    this.updateMark(s);
  }

  private burnFx(n: ChainNode, dt: number): void {
    const fx = this.ctx.fx;
    const o = this.ctx.origin.offset;
    n.smokeT -= dt;
    if (n.smokeT <= 0 && this.smokeBudget > 0) {
      n.smokeT = CHAIN.smokeEvery * (0.8 + Math.random() * 0.4);
      this.smokeBudget--;
      const top = n.spec.kind === 'buriedTank' ? n.site.ay + 0.4 : n.ay + n.spec.hy;
      try {
        _v2.set(n.ax - o.x + (Math.random() - 0.5) * n.r, top, n.az - o.z + (Math.random() - 0.5) * n.r);
        fx.smoke(_v2, Math.min(1, 0.45 + n.r / 25));
      } catch {
        /* fx not ready */
      }
    }
    // the last second before a big blast: a venting jet of sparks (the "it's about to go" tell)
    if (n.def.big && n.fuse < 1.1) {
      n.ventT -= dt;
      if (n.ventT <= 0) {
        n.ventT = 0.05;
        try {
          _v2.set(n.ax - o.x, n.ay + n.spec.hy + 0.5, n.az - o.z);
          fx.sparks(_v2, UP, 1);
        } catch {
          /* fx not ready */
        }
      }
    }
    // transformers arc while burning
    if (n.spec.kind === 'transformer' && Math.random() < dt * 4) {
      try {
        _v2.set(n.ax - o.x + (Math.random() - 0.5) * 3, n.ay + n.spec.hy + 2, n.az - o.z);
        fx.sparks(_v2, UP, 1);
        fx.flash?.(_v2.x, _v2.y, _v2.z, 1800, 14, 60);
      } catch {
        /* fx not ready */
      }
    }
  }

  // ─────────────────────────────── queries ───────────────────────────────
  /** Loaded sites nearest the focus first (ABSOLUTE distance). */
  nearest(filter?: (s: ChainSite) => boolean): { site: ChainSite; dist: number }[] {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    const out: { site: ChainSite; dist: number }[] = [];
    for (const s of this.sites.values()) {
      if (s.disposed || (filter && !filter(s))) continue;
      out.push({ site: s, dist: len2(s.ax - o.x - f.x, s.az - o.z - f.z) });
    }
    out.sort((a, b) => a.dist - b.dist);
    return out;
  }

  counts(s: ChainSite): { intact: number; burning: number; exploded: number } {
    let a = 0, b = 0, c = 0;
    for (const n of s.nodes) {
      if (n.state === INTACT) a++;
      else if (n.state === BURNING) b++;
      else c++;
    }
    return { intact: a, burning: b, exploded: c };
  }

  /** Short stable id for commands (gas station keys hold road keys). */
  idOf(s: ChainSite): string {
    if (s.source === 'gas') return `gas-${hashString(s.key) % 100000}`;
    return s.key;
  }
}
