import * as THREE from 'three';
import { CONFIG } from '../config';
import { Rng } from '../core/rng';
import type { CityData } from '../world/types';
import { C2 } from '../features/crowds2/config';
import type { CrowdAreaDef } from '../features/crowds2/types';
import { PHONE_BIT, randomAppearance, type Appearance } from './appearance';
import { CLIP, FLEE_STRIDE, WALK_STRIDE, type ClipInfo } from './clips';
import { makeBlobMaterial, makeNpcMaterial, type NpcUniforms } from './material';
import { buildStick } from './model';
import type { NavSource, PedNav } from './nav';
import { addUpdateRange, len2, len3, setUpdateRange } from './nogc';

/**
 * MINI CROWDS: stationary groups of people (audiences, chatting clusters, spectators, queues, window shoppers, concert
 * fans) rendered as pure static instances. The animation clock runs in the vertex shader (uNpcTime + per-instance
 * offset), so a materialized crowd costs ZERO per-frame CPU.
 *
 * C04 (Crowds 2.0):
 * - 3 LOD meshes (mid 1.8k tris, far boxes 290, LOD3 sticks 48) + blob shadows = 4 draw calls for ~4000 people.
 * - BLOCK buffers: every mesh's instance buffers are cut in blocks of 8 slots; a site owns ⌈n/8⌉ blocks of the mesh
 *   its LOD picks (blob shadows: their own blocks). A site that changes (LOD, visibility, a member taken / restored /
 *   reacting) rewrites and uploads only ITS blocks; freeing moves the last block into the hole (compact, one copy).
 *   Empty slots collapse in the vertex shader (iAnimA.y = 0) before any skinning.
 * - GPU behaviour (NPC_CROWD, material.ts): iAnimB = (spawnT, despawnT, t0, mode + 8a + 2048b): members flee (turn +
 *   sprint + fade out), walk back home, film (turn to a focus, phone up), cheer / clap, and wave (stand and cheer as
 *   the uNpcWave band passes their angle round a bowl) with no per-frame CPU: the CPU writes a member once when its
 *   mode starts and once when it ends (site.nextT).
 */

export type CrowdKind = 'circle' | 'cluster' | 'arc' | 'queue' | 'concert' | 'stage' | 'street' | 'tier' | 'towel' | 'volley';

/** Member GPU modes (material.ts NPC_CROWD). */
export const CM = { none: 0, flee: 1, back: 2, film: 3, cheer: 4, wave: 5 } as const;

/** C04: a dense area another lane registered (addCrowdArea): its tiles are ordinary sites. LOCAL, shifted. */
export interface CrowdArea {
  id: number;
  kind: CrowdAreaDef['kind'];
  x: number;
  y: number;
  z: number;
  /** Bounding radius (m) from (x, z). */
  reach: number;
  /** What it faces (a stadium's pitch centre: the wave's centre), LOCAL; the centroid when facing is a yaw. */
  cx: number;
  cz: number;
  /** Rect (centre x/z, half extents along its own axes, yaw) or polygon (x, z pairs). */
  rect: { x: number; z: number; hw: number; hd: number; yaw: number } | null;
  poly: Float64Array | null;
  /** T8-N05-b: a party crowd (festival): small blasts are part of the show (they cheer), only big ones panic it. */
  festive: boolean;
  sites: CrowdSite[];
}

export interface CrowdSite {
  id: number;
  x: number;
  y: number;
  z: number;
  facing: number; // yaw toward the attraction (arc / queue / street: the shop front)
  kind: CrowdKind;
  count: number;
  seed: number;
  radius: number;
  ambientId: number; // addAmbientSpot id or -1
  /** Concert tile / stage band: own budget + larger materialize radius. */
  big: boolean;
  /** Concert tile half extents (axis-aligned rectangle) and the point everyone faces (the stage). */
  hw: number;
  hd: number;
  tx: number;
  tz: number;
  /** Members stand at y (stage deck) instead of the ground; never react (they'd drop through the deck). */
  fixedY: boolean;
  noReact: boolean;
  /** Concert fill order (0 = front barrier … 1 = back): with a small budget the front stays packed. */
  prio: number;
  /** C04: density threshold: materialized only when the people density reaches this (extra street / plaza sites). */
  dens: number;
  /** C04: members' resting GPU mode (CM.wave for stands / concert floors). */
  baseMode: number;
  /** C04 area tiles: the area (shape test), -1 = a city site. */
  areaId: number;
  area: CrowdArea | null;
  /** C04 area tile layout: across unit (ux, uz), rows in the tile, row depth / rise, the tile's first global row. */
  ux: number;
  uz: number;
  rows: number;
  rowStep: number;
  rowRise: number;
  row0: number;
  // runtime
  on: boolean;
  gen: number;
  lod: number; // mesh of the current blocks (0 mid, 1 far, 2 stick) or -1
  /** The LOD last asked for (-2 = never placed). */
  want: number;
  vis: boolean;
  d: number; // camera distance (last update)
  spawnT: number;
  n: number; // materialized member count
  mx: Float32Array;
  my: Float32Array;
  mz: Float32Array;
  myaw: Float32Array;
  mclip: Uint8Array;
  moff: Float32Array;
  mrate: Float32Array;
  alive: Uint8Array;
  /** 0 free · 1 a queued reaction (NpcSystem) · 2 busy on the GPU (running away / walking back: not at its spot). */
  pend: Uint8Array;
  app: Appearance[];
  // C04 GPU behaviour per member
  mmode: Uint8Array;
  mt0: Float32Array;
  ma: Uint8Array;
  mb: Uint8Array;
  mend: Float32Array;
  fled: Uint8Array;
  /** Earliest member event (a mode ending) on the uNpcTime clock; Infinity = none. */
  nextT: number;
  /** Extra culling radius while members run around. */
  reach: number;
  /** Panic bookkeeping (NpcSystem): serial of the panic that reached it, when, and when the fled walk back. */
  panicSerial: number;
  panicAt: number;
  calmAt: number;
  /** The cleared run direction (WORLD yaw) / length of this crowd for panic `runFor` (NpcSystem.runDir). */
  runDir: number;
  runL: number;
  runFor: number;
  /** Panic serial whose stampede (prop pushes along the run) was sent. */
  stampFor: number;
  // render blocks
  bk: Int32Array;
  nb: number;
  sbk: Int32Array;
  snb: number;
}

const MAXM = 32;
/** Slots per buffer block (small: empty slots still count as drawn triangles in the renderer's stats). */
const BS = 8;
/** iCol1.w flag bit 21: X-ray silhouette (C01). */
const XRAY_BIT = 2 ** 21;
const TAU = Math.PI * 2;

export interface CrowdMemberRef {
  x: number;
  y: number;
  z: number;
  yaw: number;
  app: Appearance;
  clip: number;
  time: number;
}

/** One instanced mesh cut in blocks of BS slots (see the file header). */
class BlockMesh {
  used = 0;
  readonly owner: (CrowdSite | null)[];
  readonly ownK: Uint8Array;
  private dflag: Uint8Array;
  private dlist: Int32Array;
  private dn = 0;
  constructor(
    readonly mesh: THREE.InstancedMesh,
    readonly attrs: THREE.InstancedBufferAttribute[],
    readonly cap: number,
    readonly blob: boolean,
  ) {
    this.owner = new Array<CrowdSite | null>(cap).fill(null);
    this.ownK = new Uint8Array(cap);
    this.dflag = new Uint8Array(cap);
    this.dlist = new Int32Array(cap);
  }

  alloc(s: CrowdSite, k: number): number {
    if (this.used >= this.cap) return -1;
    const b = this.used++;
    this.owner[b] = s;
    this.ownK[b] = k;
    this.dirty(b);
    return b;
  }

  /** Free block b: the last block moves into its place (its owner's block index is fixed up). */
  free(b: number): void {
    const last = --this.used;
    if (b !== last) {
      const s = this.owner[last]!;
      const k = this.ownK[last];
      this.copy(last, b);
      this.owner[b] = s;
      this.ownK[b] = k;
      if (this.blob) s.sbk[k] = b;
      else s.bk[k] = b;
      this.dirty(b);
    }
    this.owner[last] = null;
  }

  private copy(from: number, to: number): void {
    const m = this.mesh.instanceMatrix.array as Float32Array;
    m.copyWithin(to * BS * 16, from * BS * 16, (from + 1) * BS * 16);
    for (const a of this.attrs) {
      const arr = a.array as Float32Array;
      const sz = a.itemSize;
      arr.copyWithin(to * BS * sz, from * BS * sz, (from + 1) * BS * sz);
    }
  }

  dirty(b: number): void {
    if (this.dflag[b]) return;
    this.dflag[b] = 1;
    this.dlist[this.dn++] = b;
  }

  flush(): void {
    const mesh = this.mesh;
    const n = this.used * BS;
    mesh.count = n;
    mesh.visible = n > 0;
    if (this.dn === 0) return;
    let lo = 1 << 30, hi = -1, k = 0;
    for (let i = 0; i < this.dn; i++) {
      const b = this.dlist[i];
      this.dflag[b] = 0;
      if (b >= this.used) continue;
      if (b < lo) lo = b;
      if (b > hi) hi = b;
      this.dlist[k++] = b;
    }
    this.dn = 0;
    if (hi < 0) return;
    if (k <= 12) {
      for (let i = 0; i < k; i++) {
        const b = this.dlist[i];
        addUpdateRange(mesh.instanceMatrix, b * BS * 16, BS * 16);
        for (const a of this.attrs) addUpdateRange(a, b * BS * a.itemSize, BS * a.itemSize);
      }
    } else {
      const c = hi - lo + 1;
      setUpdateRange(mesh.instanceMatrix, c * BS * 16, lo * BS * 16);
      for (const a of this.attrs) setUpdateRange(a, c * BS * a.itemSize, lo * BS * a.itemSize);
    }
  }
}

export class CrowdManager {
  readonly sites: CrowdSite[] = [];
  readonly meshes: THREE.InstancedMesh[] = [];
  private bm: BlockMesh[] = [];
  private blobBm: BlockMesh;
  private blob: THREE.InstancedMesh;
  private seq = 0;
  private sphere = new THREE.Sphere();
  readonly root = new THREE.Group();
  materialized = 0;
  /** Members of materialized concert sites (separate budget). */
  materializedBig = 0;
  /** Concert tiles use the mid mesh only this close (from the tile edge): set per quality by NpcSystem. */
  bigMidDist = 12;
  rebuilds = 0;
  /** Materialized sites (iterated per frame instead of every site). */
  private onList: CrowdSite[] = [];
  /** C01 X-ray spheres (lightning): members inside render as silhouettes until `until` (uNpcTime clock). */
  private xrays: { x: number; y: number; z: number; r: number; until: number }[] = [];
  /** Current people density (count multiplier + extra-site threshold). */
  private densityNow = 1;
  private time = 0;
  private readonly uniforms: NpcUniforms;

  /** C01: X-ray the members within radius until the given animation time. */
  xray(center: THREE.Vector3, radius: number, until: number): void {
    if (this.xrays.length >= 4) this.xrays.shift();
    this.xrays.push({ x: center.x, y: center.y, z: center.z, r: radius, until });
    this.touchNear(center.x, center.z, radius);
  }
  private xrayed(x: number, y: number, z: number): boolean {
    for (const s of this.xrays) if ((x - s.x) ** 2 + (y - s.y) ** 2 + (z - s.z) ** 2 < s.r * s.r) return true;
    return false;
  }
  /** Rewrite every drawn site whose circle touches (x, z, r). */
  private touchNear(x: number, z: number, r: number): void {
    for (const s of this.onList) if (s.lod >= 0 && len2(s.x - x, s.z - z) < r + s.radius + s.reach) this.writeSite(s);
  }
  get blobVisible(): boolean {
    return this.blob.visible;
  }

  constructor(
    private clips: ClipInfo[],
    uniforms: NpcUniforms,
    midGeo: THREE.BufferGeometry,
    farGeo: THREE.BufferGeometry,
    private ground: (x: number, z: number) => number,
  ) {
    this.uniforms = uniforms;
    // block capacities: mid / far are capped by member counts (C2.midMax / farMax), sticks take everyone else
    const caps = [Math.ceil(C2.midMax.high / BS) + 8, Math.ceil(C2.farMax.high / BS) + 12, 2400];
    [midGeo, farGeo, buildStick()].forEach((geo, i) => {
      const cap = caps[i];
      const mk = () => {
        const a = new THREE.InstancedBufferAttribute(new Float32Array(cap * BS * 4), 4);
        a.setUsage(THREE.DynamicDrawUsage);
        return a;
      };
      const set = [mk(), mk(), mk(), mk(), mk()];
      geo.setAttribute('iAnimA', set[0]);
      geo.setAttribute('iAnimB', set[1]);
      geo.setAttribute('iCol0', set[2]);
      geo.setAttribute('iCol1', set[3]);
      geo.setAttribute('iExtra', set[4]);
      const mesh = new THREE.InstancedMesh(geo, makeNpcMaterial(uniforms, i >= 1, true, true), cap * BS);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.count = 0;
      mesh.visible = false;
      mesh.receiveShadow = i < 2;
      mesh.name = `npc-crowd-${['mid', 'far', 'stick'][i]}`;
      mesh.userData.warmup = true; // compiled behind the loading bar (hidden until the first crowd appears)
      this.meshes.push(mesh);
      this.bm.push(new BlockMesh(mesh, set, cap, false));
      this.root.add(mesh);
    });
    const blobCap = 440;
    const plane = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    const blobA = new THREE.InstancedBufferAttribute(new Float32Array(blobCap * BS), 1);
    blobA.setUsage(THREE.DynamicDrawUsage);
    plane.setAttribute('iShadow', blobA);
    this.blob = new THREE.InstancedMesh(plane, makeBlobMaterial(), blobCap * BS);
    this.blob.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.blob.frustumCulled = false;
    this.blob.count = 0;
    this.blob.visible = false;
    this.blob.renderOrder = -1;
    this.blob.name = 'npc-crowd-blobs';
    this.blob.userData.warmup = true;
    this.blobBm = new BlockMesh(this.blob, [blobA], blobCap, true);
    this.root.add(this.blob);
    this.root.name = 'npc-crowds';
    this.root.userData.noOriginShift = true;
  }

  // ───────────── site generation ─────────────
  addSite(x: number, y: number, z: number, kind: CrowdKind, count: number, facing: number, seed: number, ambientId = -1, dens = 0): CrowdSite {
    const c = Math.max(kind === 'street' || kind === 'volley' ? 2 : 4, Math.min(MAXM - 2, Math.round(count)));
    const radius = kind === 'circle' ? 2.3 + c * 0.075 : kind === 'arc' ? 1.4 + c * 0.16 : kind === 'street' ? 1.1 + c * 0.22 : 0.9 + Math.sqrt(c) * 0.62;
    const s: CrowdSite = {
      id: ++this.seq, x, y, z, facing, kind, count: c, seed, radius: radius + 0.6, ambientId,
      big: false, hw: 0, hd: 0, tx: x, tz: z, fixedY: false, noReact: false, prio: 0,
      dens, baseMode: CM.none, areaId: -1, area: null, ux: 1, uz: 0, rows: 0, rowStep: 0, rowRise: 0, row0: 0,
      on: false, gen: 0, lod: -1, want: -2, vis: false, d: 1e9, spawnT: -100, n: 0,
      mx: new Float32Array(MAXM), my: new Float32Array(MAXM), mz: new Float32Array(MAXM), myaw: new Float32Array(MAXM),
      mclip: new Uint8Array(MAXM), moff: new Float32Array(MAXM), mrate: new Float32Array(MAXM),
      alive: new Uint8Array(MAXM), pend: new Uint8Array(MAXM), app: [],
      mmode: new Uint8Array(MAXM), mt0: new Float32Array(MAXM), ma: new Uint8Array(MAXM), mb: new Uint8Array(MAXM),
      mend: new Float32Array(MAXM), fled: new Uint8Array(MAXM), nextT: Infinity, reach: 0,
      panicSerial: 0, panicAt: -1e9, calmAt: -1, runDir: 0, runL: 20, runFor: 0, stampFor: 0,
      bk: new Int32Array(MAXM / BS).fill(-1), nb: 0, sbk: new Int32Array(MAXM / BS).fill(-1), snb: 0,
    };
    this.sites.push(s);
    this.ixDirty = true;
    return s;
  }

  /** Concert floor tile: a dense axis-aligned block of fans facing (tx, tz). */
  addConcertTile(x: number, y: number, z: number, hw: number, hd: number, count: number, tx: number, tz: number, seed: number): CrowdSite {
    const s = this.addSite(x, y, z, 'concert', count, Math.atan2(tx - x, tz - z), seed);
    s.big = true;
    s.hw = hw;
    s.hd = hd;
    s.tx = tx;
    s.tz = tz;
    s.radius = len2(hw, hd) + 0.4;
    s.baseMode = CM.wave;
    return s;
  }

  /** Band on the stage deck (fixed height, facing the crowd). */
  addStageBand(x: number, y: number, z: number, facing: number, count: number, seed: number): CrowdSite {
    const s = this.addSite(x, y, z, 'stage', count, facing, seed);
    s.count = count;
    s.big = true;
    s.fixedY = true;
    s.noReact = true;
    s.radius = count * 1.7 + 1;
    return s;
  }

  removeSite(s: CrowdSite): void {
    const i = this.sites.indexOf(s);
    if (i >= 0) this.sites.splice(i, 1);
    this.ixDirty = true;
    this.dematerialize(s);
  }

  /** Deterministic crowd sites from the city data (plazas, beach, park, bus stops, jump ramp, airport, group spots). */
  generate(src: NavSource, data: CityData | null, nav: PedNav, test: boolean): void {
    const seed = CONFIG.game.seed;
    const rng = Rng.from(seed, 0x43524f57);
    const C = CONFIG.npc.crowds;
    const size = () => Math.round(C.sizeMin + (C.sizeMax - C.sizeMin) * Math.pow(rng.next(), 1.6));
    const cc = data?.concert;
    const inConcert = (x: number, z: number) => !!cc && x > cc.bounds.minX - 6 && x < cc.bounds.maxX + 6 && z > cc.bounds.minZ - 6 && z < cc.bounds.maxZ + 6;
    if (test) {
      const a = src.wanderAreas[0];
      if (a) this.addSite((a.minX + a.maxX) / 2 + 2, a.y, (a.minZ + a.maxZ) / 2 + 2, 'circle', 18, 0, rng.int(1, 1e6));
      const sp = data?.spawn.position ?? { x: 0, y: 0, z: 0 };
      this.addSite(sp.x + 37, sp.y, sp.z + 38, 'arc', 16, -Math.PI / 2, rng.int(1, 1e6));
      this.addSite(sp.x - 34, sp.y, sp.z + 2, 'cluster', 12, 0, rng.int(1, 1e6));
      return;
    }
    // C04: sunbathers + a volleyball game on the city's beaches (an area of our own: replaced on a rebuild), never on
    // the concert grounds (CityData's bounds object: the core shifts it in place)
    this.noGo = cc ? cc.bounds : null;
    for (const id of this.cityAreas) this.removeArea(id);
    this.cityAreas.length = 0;
    for (const a of src.wanderAreas) {
      if (a.kind !== 'beach' || (a.maxX - a.minX) * (a.maxZ - a.minZ) < 600) continue;
      const id = this.addArea({
        shape: { kind: 'rect', x: (a.minX + a.maxX) / 2, z: (a.minZ + a.maxZ) / 2, hw: (a.maxX - a.minX) / 2 - 3, hd: (a.maxZ - a.minZ) / 2 - 3 },
        density: 0.025, kind: 'beach', facing: 0, y: undefined,
      });
      if (id > 0) this.cityAreas.push(id);
    }
    for (const a of src.wanderAreas) {
      const w = a.maxX - a.minX, d = a.maxZ - a.minZ;
      if (w * d < 160 || w < 10 || d < 10) continue;
      const k = Math.min(3, Math.max(1, Math.floor((w * d) / 2500)));
      // C04: plazas pack: extra density-gated groups (a third of them already at density 1)
      const extra = a.kind === 'plaza' || a.kind === 'beach' ? Math.min(14, Math.floor((w * d) / Math.max(200, C2.plazaPer))) : Math.min(4, Math.floor((w * d) / 3000));
      for (let i = 0; i < k + extra; i++) {
        const x = a.minX + 5 + rng.next() * (w - 10), z = a.minZ + 5 + rng.next() * (d - 10);
        const dens = i < k ? 0 : 0.25 + rng.next() * 2.7;
        if (nav.insideBuilding(x, z, 4) || inConcert(x, z) || (i >= k && this.insideAny(x, z, 3))) continue;
        const kind: CrowdKind = a.kind === 'plaza' ? (rng.chance(0.5) ? 'circle' : 'cluster') : a.kind === 'beach' ? (rng.chance(0.4) ? 'arc' : 'cluster') : 'cluster';
        this.addSite(x, a.y, z, kind, i < k ? size() : Math.round(size() * 0.7), rng.next() * Math.PI * 2, rng.int(1, 1e6), -1, dens);
      }
    }
    src.groupSpots.forEach((g, i) => {
      if (rng.next() > 0.3 || nav.insideBuilding(g.x, g.z, 2.5)) return;
      this.addSite(g.x, g.y, g.z, 'cluster', 8 + rng.int(0, 5), 0, rng.int(1, 1e6) + i);
    });
    src.busStops.forEach((b) => {
      if (rng.next() > 0.25) return;
      const back = 1.6;
      this.addSite(b.p.x - Math.sin(b.yaw) * back, b.p.y, b.p.z - Math.cos(b.yaw) * back, 'queue', 8 + rng.int(0, 3), b.yaw, rng.int(1, 1e6));
    });
    // findable from the first second: the spots nearest the garage spawn always get a crowd
    const sp = data?.spawn.position;
    if (sp) {
      const cands: { x: number; y: number; z: number; d: number; group: boolean }[] = [];
      for (const g of src.groupSpots) cands.push({ x: g.x, y: g.y, z: g.z, d: len2(g.x - sp.x, g.z - sp.z), group: true });
      for (const b of src.busStops) {
        const x = b.p.x - Math.sin(b.yaw) * 1.6, z = b.p.z - Math.cos(b.yaw) * 1.6;
        cands.push({ x, y: b.p.y, z, d: len2(x - sp.x, z - sp.z), group: false });
      }
      cands.sort((a, b) => a.d - b.d);
      let added = 0;
      for (const c of cands) {
        if (added >= 3 || c.d > 260) break;
        if (c.d < 15 || nav.insideBuilding(c.x, c.z, 2.5) || this.insideAny(c.x, c.z, 8)) continue;
        this.addSite(c.x, c.y, c.z, c.group && added === 0 ? 'circle' : 'cluster', 16 + rng.int(0, 8), rng.next() * Math.PI * 2, rng.int(1, 1e6));
        added++;
      }
    }
    if (data?.jumpRamp) {
      const r = data.jumpRamp;
      const fx = Math.sin(r.yaw), fz = Math.cos(r.yaw);
      for (const side of [1, -1]) {
        const x = r.position.x + fx * 10 - fz * 15 * side, z = r.position.z + fz * 10 + fx * 15 * side;
        if (nav.insideBuilding(x, z, 3)) continue;
        this.addSite(x, r.position.y, z, 'arc', 16 + rng.int(0, 8), r.yaw + (side * Math.PI) / 2, rng.int(1, 1e6));
      }
    }
    const ap = data?.airport;
    if (ap) {
      const dx = ap.carPark.position.x - ap.terminal.x, dz = ap.carPark.position.z - ap.terminal.z;
      const l = len2(dx, dz) || 1;
      this.addSite(ap.terminal.x + (dx / l) * 14, ap.terminal.y, ap.terminal.z + (dz / l) * 14, 'cluster', 22, 0, rng.int(1, 1e6));
    }
    this.generateStreets(src, nav, inConcert);
    if (cc) this.generateConcert(cc);
  }

  /**
   * C04 · busy sidewalks: small groups of window shoppers / chatting pairs along the shop fronts of every sidewalk
   * and promenade edge (on the building side, never the kerb), density-gated so the slider adds whole streets of people.
   */
  private generateStreets(src: NavSource, nav: PedNav, inConcert: (x: number, z: number) => boolean): void {
    const rng = Rng.from(CONFIG.game.seed, 0x53545254);
    const sp = Math.max(8, C2.streetSpacing);
    const nodes = src.ped.nodes;
    for (const e of src.ped.edges) {
      if (e.kind === 'crosswalk') continue;
      const a = nodes[e.a]?.p, b = nodes[e.b]?.p;
      if (!a || !b) continue;
      const dx = b.x - a.x, dz = b.z - a.z;
      const L = len2(dx, dz);
      if (L < 14) continue;
      const ux = dx / L, uz = dz / L;
      const slots = Math.max(1, Math.floor(L / sp));
      for (let k = 0; k < slots; k++) {
        if (!rng.chance(C2.streetChance)) {
          rng.next();
          continue;
        }
        const t = (k + 0.5 + rng.range(-0.25, 0.25)) / slots;
        const cx = a.x + dx * t, cz = a.z + dz * t;
        // the building side: a lot within 4.5 m on that side (sidewalks with none are skipped: the other side is the road)
        const off = e.width / 2 + 3;
        const left = nav.insideBuilding(cx - uz * off, cz + ux * off, 1.5);
        const right = nav.insideBuilding(cx + uz * off, cz - ux * off, 1.5);
        let side = left === right ? 0 : left ? 1 : -1;
        if (side === 0) {
          if (e.kind === 'sidewalk' || left) continue;
          side = rng.chance(0.5) ? 1 : -1;
        }
        const lat = Math.max(0, e.width / 2 - 0.45);
        const x = cx - uz * lat * side, z = cz + ux * lat * side;
        if (nav.insideBuilding(x, z, 0.9) || inConcert(x, z) || this.insideAny(x, z, 2.5)) continue;
        const facing = Math.atan2(-uz * side, ux * side); // toward the shop front
        const n = 3 + Math.floor(Math.pow(rng.next(), 1.4) * 7);
        const dens = rng.chance(0.38) ? 0 : 0.2 + rng.next() * 2.8;
        const s = this.addSite(x, a.y + (b.y - a.y) * t, z, 'street', n, facing, rng.int(1, 1e6), -1, dens);
        s.hw = Math.min(3.2, L * 0.2); // half length along the sidewalk
        s.radius = Math.max(s.radius, s.hw + 0.9);
      }
    }
  }

  /**
   * CONCERT: the crowd floor in front of the stage split into tiles (each its own site → per-tile LOD, take-over,
   * culling), densest at the front barrier, thinning toward the back. Plus the band on the deck.
   */
  private generateConcert(cc: NonNullable<CityData['concert']>): void {
    const P = CONFIG.npc.crowds.concert;
    const rng = Rng.from(CONFIG.game.seed, 0x434f4e43);
    const f = cc.floor;
    const fx = Math.sin(cc.stage.yaw), fz = Math.cos(cc.stage.yaw);
    const tx = cc.stage.x + fx * cc.stage.d * 0.5, tz = cc.stage.z + fz * cc.stage.d * 0.5; // stage front centre
    const nx = Math.max(1, Math.round((f.maxX - f.minX) / P.tile)), nz = Math.max(1, Math.round((f.maxZ - f.minZ) / P.tile));
    const tw = (f.maxX - f.minX) / nx, td = (f.maxZ - f.minZ) / nz;
    const depth = Math.abs(fx) > Math.abs(fz) ? f.maxX - f.minX : f.maxZ - f.minZ;
    for (let ix = 0; ix < nx; ix++)
      for (let iz = 0; iz < nz; iz++) {
        const x = f.minX + (ix + 0.5) * tw, z = f.minZ + (iz + 0.5) * td;
        // distance from the stage front along the stage axis → density
        const back = THREE.MathUtils.clamp(((x - tx) * fx + (z - tz) * fz) / depth, 0, 1);
        const per = (tw * td) / THREE.MathUtils.lerp(P.areaFront, P.areaBack, back);
        if (rng.next() < back * 0.12) continue; // a few gaps at the back
        this.addConcertTile(x, f.y, z, tw / 2, td / 2, Math.min(MAXM - 2, Math.round(per * (0.85 + rng.next() * 0.3))), tx, tz, rng.int(1, 1e6)).prio = back;
      }
    this.addStageBand(cc.stage.x + fx * cc.stage.d * 0.12, cc.stage.top, cc.stage.z + fz * cc.stage.d * 0.12, cc.stage.yaw, 4, rng.int(1, 1e6)).prio = -1;
  }

  // ───────────── C04 crowd areas (other lanes' builders) ─────────────
  readonly areas: CrowdArea[] = [];
  private areaSeq = 0;
  private cityAreas: number[] = [];
  private noGo: { minX: number; maxX: number; minZ: number; maxZ: number } | null = null;

  /** Point in an area's shape (rect in its own axes, or polygon even-odd). */
  static inArea(a: CrowdArea, x: number, z: number): boolean {
    if (a.rect) {
      const r = a.rect;
      const dx = x - r.x, dz = z - r.z;
      const fx = Math.sin(r.yaw), fz = Math.cos(r.yaw);
      const v = dx * fx + dz * fz, u = dx * -fz + dz * fx;
      return Math.abs(u) <= r.hw + 0.01 && Math.abs(v) <= r.hd + 0.01;
    }
    const p = a.poly;
    if (!p) return true;
    let inside = false;
    for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
      const xi = p[i], zi = p[i + 1], xj = p[j], zj = p[j + 1];
      if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi || 1e-9) + xi) inside = !inside;
    }
    return inside;
  }

  /**
   * C04 · a dense area (S06 stands, S05 towns, B01 beaches): tiled into ordinary sites of ≤ 30 people (each tile its own
   * LOD / culling / take-over). stadium = seat rows rising away from `facing` (own budget, the wave), beach = sunbathers
   * + a volleyball game, plaza = clusters and circles, street = shop-front groups. Returns the area id.
   */
  addArea(def: CrowdAreaDef): number {
    const id = ++this.areaSeq;
    const sh = def.shape;
    let rect: CrowdArea['rect'] = null;
    let poly: Float64Array | null = null;
    let cx = 0, cz = 0, reach = 0;
    if (sh.kind === 'rect') {
      rect = { x: sh.x, z: sh.z, hw: Math.max(0.5, sh.hw), hd: Math.max(0.5, sh.hd), yaw: sh.yaw ?? 0 };
      cx = sh.x;
      cz = sh.z;
      reach = len2(rect.hw, rect.hd);
    } else {
      poly = Float64Array.from(sh.points);
      const k = Math.floor(poly.length / 2);
      if (k < 3) return -1;
      for (let i = 0; i < k * 2; i += 2) {
        cx += poly[i] / k;
        cz += poly[i + 1] / k;
      }
      for (let i = 0; i < k * 2; i += 2) reach = Math.max(reach, len2(poly[i] - cx, poly[i + 1] - cz));
    }
    const gy = this.ground(cx, cz);
    const f = def.facing;
    const area: CrowdArea = { id, kind: def.kind, x: cx, y: def.y ?? (Number.isFinite(gy) ? gy : 0), z: cz, reach, cx: f && typeof f !== 'number' ? f.x : cx, cz: f && typeof f !== 'number' ? f.z : cz, rect, poly, sites: [], festive: !!def.festive };
    // facing: a yaw or a point (stands face the pitch, sunbathers the sea)
    const facing = typeof f === 'number' ? f : f ? Math.atan2(f.x - cx, f.z - cz) : rect ? rect.yaw : 0;
    const Fx = Math.sin(facing), Fz = Math.cos(facing);
    const Ax = -Fz, Az = Fx; // across
    // extents of the shape in the (across, toward-facing) frame
    let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
    const ext = (x: number, z: number) => {
      const a = x * Ax + z * Az, b = x * Fx + z * Fz;
      if (a < a0) a0 = a;
      if (a > a1) a1 = a;
      if (b < b0) b0 = b;
      if (b > b1) b1 = b;
    };
    if (rect) {
      const rfx = Math.sin(rect.yaw), rfz = Math.cos(rect.yaw);
      for (const su of [-1, 1]) for (const sv of [-1, 1]) ext(rect.x - rfz * rect.hw * su + rfx * rect.hd * sv, rect.z + rfx * rect.hw * su + rfz * rect.hd * sv);
    } else for (let i = 0; i + 1 < poly!.length; i += 2) ext(poly![i], poly![i + 1]);
    const dens = Math.max(0.02, Math.min(2.5, def.density));
    const rng = Rng.from(CONFIG.game.seed, 0x41524541, id);
    const tier = def.kind === 'stadium';
    const rowsAll = tier ? Math.max(1, def.tiers?.rows ?? 12) : 0;
    const depth = tier ? Math.max(0.5, def.tiers?.depth ?? 0.85) : 0;
    const rise = tier ? def.tiers?.rise ?? 0.42 : 0;
    // tiles: stands 7.2 m × 3 rows (front row = the edge nearest the pitch), others ~24 people each
    const TA = tier ? 7.2 : Math.max(3.5, Math.sqrt(24 / dens));
    const rowsPer = 3;
    const TB = tier ? rowsPer * depth : TA;
    const nA = Math.max(1, Math.ceil((a1 - a0) / TA));
    const nB = tier ? Math.ceil(rowsAll / rowsPer) : Math.max(1, Math.ceil((b1 - b0) / TB));
    const wA = (a1 - a0) / nA;
    for (let ia = 0; ia < nA; ia++)
      for (let ib = 0; ib < nB; ib++) {
        const ac = a0 + (ia + 0.5) * wA;
        // stands: rows from the front (max b = nearest the pitch) backwards
        const bc = tier ? b1 - (ib + 0.5) * TB : b0 + (ib + 0.5) * TB;
        const x = Ax * ac + Fx * bc, z = Az * ac + Fz * bc;
        // keep a tile if its centre or a corner is inside the shape
        let inside = CrowdManager.inArea(area, x, z);
        for (let k = 0; k < 4 && !inside; k++) {
          const da = (k & 1 ? 0.45 : -0.45) * wA, db = (k & 2 ? 0.45 : -0.45) * TB;
          inside = CrowdManager.inArea(area, x + Ax * da + Fx * db, z + Az * da + Fz * db);
        }
        if (!inside) continue;
        const rows = tier ? Math.min(rowsPer, rowsAll - ib * rowsPer) : 0;
        if (tier && rows <= 0) continue;
        const cap = tier ? Math.floor((wA / 0.72) * rows) : Math.round(wA * TB * dens);
        const count = Math.max(2, Math.min(MAXM - 2, Math.round(cap * (tier ? Math.min(1, dens) : 1))));
        const kind: CrowdKind = tier ? 'tier' : def.kind === 'beach' ? 'towel' : def.kind === 'street' ? 'street' : rng.chance(0.35) ? 'circle' : 'cluster';
        const s = this.addSite(x, area.y, z, kind, count, facing, rng.int(1, 1e6), -1, 0);
        s.area = area;
        s.areaId = id;
        s.ux = Ax;
        s.uz = Az;
        s.hw = wA / 2;
        s.hd = TB / 2;
        s.radius = len2(wA / 2, TB / 2) + 0.6;
        if (tier) {
          s.big = true;
          s.fixedY = true;
          s.rows = rows;
          s.rowStep = depth;
          s.rowRise = rise;
          s.row0 = ib * rowsPer;
          s.baseMode = CM.wave;
          s.prio = ib / Math.max(1, nB);
          s.radius += rows * rise;
        } else if (def.y !== undefined) s.fixedY = true;
        if (kind === 'street') s.facing = facing;
        area.sites.push(s);
      }
    // the beach volleyball game (one per beach area big enough)
    if (def.kind === 'beach' && (a1 - a0) > 14 && (b1 - b0) > 10) {
      const ac = a0 + (a1 - a0) * rng.range(0.3, 0.7), bc = b0 + (b1 - b0) * rng.range(0.3, 0.7);
      const s = this.addSite(Ax * ac + Fx * bc, area.y, Az * ac + Fz * bc, 'volley', 4 + rng.int(0, 4), facing + Math.PI / 2, rng.int(1, 1e6));
      s.area = area;
      s.areaId = id;
      s.ux = Fx;
      s.uz = Fz;
      s.radius = 8.5;
      area.sites.push(s);
    }
    this.areas.push(area);
    return id;
  }

  removeArea(id: number): void {
    const i = this.areas.findIndex((a) => a.id === id);
    if (i < 0) return;
    const a = this.areas[i];
    for (const s of a.sites) this.removeSite(s);
    this.areas.splice(i, 1);
  }

  /** Site by id (a loop: `find` allocated a closure per call). */
  siteById(id: number): CrowdSite | null {
    for (const s of this.sites) if (s.id === id) return s;
    return null;
  }

  // insideAny index: sites sorted by x (they only move together, on origin shifts); rebuilt lazily when sites change
  private ixOrder = new Int32Array(0);
  private ixX = new Float64Array(0);
  private ixMaxR = 0;
  private ixDirty = true;

  private buildIndex(): void {
    const sites = this.sites;
    const n = sites.length;
    if (this.ixOrder.length < n) {
      this.ixOrder = new Int32Array(Math.max(32, n * 2));
      this.ixX = new Float64Array(this.ixOrder.length);
    }
    const ord = this.ixOrder;
    for (let i = 0; i < n; i++) ord[i] = i;
    // rare (sites added / removed / shifted): one comparator closure per rebuild is fine
    ord.subarray(0, n).sort((a, b) => sites[a].x - sites[b].x);
    let maxR = 0;
    for (let i = 0; i < n; i++) {
      const s = sites[ord[i]];
      this.ixX[i] = s.x;
      if (s.radius > maxR) maxR = s.radius;
    }
    this.ixMaxR = maxR;
    this.ixDirty = false;
  }

  /**
   * A site whose circle (radius + pad) holds (x, z), or null. Binary search on the x-sorted index, then only the sites
   * within maxRadius + pad in x. `onlyOn`: materialized sites only (pedestrian avoidance, contagion).
   */
  insideAny(x: number, z: number, pad: number, onlyOn = false): CrowdSite | null {
    if (this.ixDirty) this.buildIndex();
    const sites = this.sites;
    const n = sites.length;
    const xs = this.ixX;
    const reach = this.ixMaxR + pad;
    const x0 = x - reach, x1 = x + reach;
    let lo = 0, hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] < x0) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < n && xs[i] <= x1; i++) {
      const s = sites[this.ixOrder[i]];
      if (onlyOn && !s.on) continue;
      const r = s.radius + pad;
      const dx = x - s.x, dz = z - s.z;
      if (dx * dx + dz * dz < r * r) return s;
    }
    return null;
  }

  /** Calls fn for every materialized site whose circle comes within r of (x, z) (index walk, no allocation). */
  forSitesNear(x: number, z: number, r: number, fn: (s: CrowdSite) => void): void {
    if (this.ixDirty) this.buildIndex();
    const sites = this.sites;
    const n = sites.length;
    const xs = this.ixX;
    const reach = this.ixMaxR + r;
    let lo = 0, hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] < x - reach) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < n && xs[i] <= x + reach; i++) {
      const s = sites[this.ixOrder[i]];
      if (!s.on) continue;
      const rr = s.radius + r;
      if ((x - s.x) ** 2 + (z - s.z) ** 2 < rr * rr) fn(s);
    }
  }

  shift(dx: number, dz: number): void {
    for (const x of this.xrays) {
      x.x -= dx;
      x.z -= dz;
    }
    this.ixDirty = true;
    for (const s of this.sites) {
      s.x -= dx;
      s.z -= dz;
      s.tx -= dx;
      s.tz -= dz;
      for (let i = 0; i < s.n; i++) {
        s.mx[i] -= dx;
        s.mz[i] -= dz;
      }
    }
    for (const a of this.areas) {
      a.x -= dx;
      a.z -= dz;
      a.cx -= dx;
      a.cz -= dz;
      if (a.rect) {
        a.rect.x -= dx;
        a.rect.z -= dz;
      }
      if (a.poly)
        for (let i = 0; i + 1 < a.poly.length; i += 2) {
          a.poly[i] -= dx;
          a.poly[i + 1] -= dz;
        }
    }
    // film focus points + the wave centre are LOCAL uniforms
    for (const f of this.uniforms.uNpcFocus.value) {
      f.x -= dx;
      f.z -= dz;
    }
    this.uniforms.uNpcWave.value.x -= dx;
    this.uniforms.uNpcWave.value.y -= dz;
    for (const s of this.onList) if (s.lod >= 0) this.writeSite(s);
  }

  // ───────────── density ─────────────
  /** Whether a site exists at the current density. */
  private wanted(s: CrowdSite): boolean {
    return s.dens <= this.densityNow + 1e-6;
  }

  /** Drop every quiet materialized site so the crowd refills at the new density (nearest first, dither fade-in). */
  refill(): void {
    for (let i = this.onList.length - 1; i >= 0; i--) {
      const s = this.onList[i];
      if (s.panicAt > this.time - 30 || s.nextT !== Infinity) continue; // busy (panicking / filming): keep
      this.dematerialize(s);
    }
  }

  // ───────────── materialization ─────────────
  private materialize(s: CrowdSite, time: number, inView: boolean, density: number, isBlocked: (x: number, z: number) => boolean): void {
    const rng = Rng.from(s.seed, s.id, 0x4d454d);
    const count = s.kind === 'stage' ? s.count : Math.max(s.kind === 'street' || s.kind === 'volley' ? 2 : 4, Math.min(MAXM - 2, Math.round(s.count * (s.big ? Math.max(0.6, density) : density))));
    let n = 0;
    const tryAdd = (x: number, z: number, yaw: number, clip: number, y?: number) => {
      if (n >= count || (s.kind !== 'tier' && isBlocked(x, z)) || (s.area && !CrowdManager.inArea(s.area, x, z))) return;
      const ng = this.noGo;
      if (ng && s.areaId >= 0 && x > ng.minX - 4 && x < ng.maxX + 4 && z > ng.minZ - 4 && z < ng.maxZ + 4) return;
      for (let j = 0; j < n; j++) if ((s.mx[j] - x) ** 2 + (s.mz[j] - z) ** 2 < 0.4) return;
      s.mx[n] = x;
      s.mz[n] = z;
      s.my[n] = y ?? (s.fixedY ? s.y : this.ground(x, z));
      if (!Number.isFinite(s.my[n])) s.my[n] = s.y;
      s.myaw[n] = yaw;
      s.mclip[n] = clip;
      s.moff[n] = rng.next() * 8;
      s.mrate[n] = 0.88 + rng.next() * 0.24;
      s.alive[n] = 1;
      s.pend[n] = 0;
      s.mmode[n] = s.baseMode;
      s.fled[n] = 0;
      // appearances are deterministic per (site, index): kept across re-materializations (no garbage while driving)
      if (!s.app[n]) s.app[n] = randomAppearance(Rng.from(s.seed, n, 0x415050));
      n++;
    };
    const pick = (opts: number[], w: number[]) => rng.weighted(opts, w);
    if (s.kind === 'concert') {
      // packed fans, everyone facing the stage, bouncing / cheering / arms up
      const cols = Math.max(1, Math.round(Math.sqrt((count * s.hw) / Math.max(0.5, s.hd))));
      const rows = Math.ceil(count / cols);
      for (let r = 0; r < rows && n < count; r++)
        for (let c = 0; c < cols && n < count; c++) {
          const x = s.x - s.hw + ((c + 0.5 + rng.range(-0.3, 0.3)) / cols) * 2 * s.hw;
          const z = s.z - s.hd + ((r + 0.5 + rng.range(-0.3, 0.3)) / rows) * 2 * s.hd;
          tryAdd(x, z, Math.atan2(s.tx - x, s.tz - z) + rng.range(-0.35, 0.35), pick([CLIP.jump, CLIP.cheer, CLIP.sway, CLIP.clap, CLIP.idle], [34, 26, 18, 14, 8]));
        }
    } else if (s.kind === 'stage') {
      // the band: a line across the deck facing the crowd
      const fx = Math.sin(s.facing), fz = Math.cos(s.facing);
      for (let i = 0; i < count; i++) {
        const lat = (i - (count - 1) / 2) * 3.4;
        const lead = i === Math.floor(count / 2);
        const fwd = lead ? 1.6 : 0; // the singer steps forward
        tryAdd(s.x - fz * lat + fx * fwd, s.z + fx * lat + fz * fwd, s.facing, lead ? CLIP.cheer : pick([CLIP.jump, CLIP.sway, CLIP.cheer], [40, 30, 30]));
      }
    } else if (s.kind === 'circle') {
      // audience around a street performer
      tryAdd(s.x, s.z, rng.next() * Math.PI * 2, CLIP.cheer);
      const R = s.radius - 0.6;
      const per = Math.max(6, Math.round((Math.PI * 2 * R) / 0.72));
      for (let i = 0; n < count && i < per * 2; i++) {
        const ring = i < per ? 0 : 1;
        const a = ((i % per) + (ring ? 0.5 : 0)) / per * Math.PI * 2 + rng.range(-0.06, 0.06);
        const rr = R + ring * 0.75 + rng.range(-0.12, 0.12);
        const x = s.x + Math.sin(a) * rr, z = s.z + Math.cos(a) * rr;
        tryAdd(x, z, Math.atan2(s.x - x, s.z - z) + rng.range(-0.25, 0.25), pick([CLIP.clap, CLIP.cheer, CLIP.idle, CLIP.armsCrossed, CLIP.phone], [40, 18, 24, 12, 6]));
      }
    } else if (s.kind === 'arc') {
      // spectators in 2-3 rows facing `facing`
      const rows = count > 16 ? 3 : 2;
      const perRow = Math.ceil(count / rows);
      const fx = Math.sin(s.facing), fz = Math.cos(s.facing);
      const rx = -fz, rz = fx;
      for (let r = 0; r < rows; r++) {
        for (let i = 0; i < perRow; i++) {
          const lat = (i - (perRow - 1) / 2) * 0.66 + (r % 2 ? 0.33 : 0) + rng.range(-0.1, 0.1);
          const back = -r * 0.8 + rng.range(-0.1, 0.1);
          tryAdd(s.x + rx * lat + fx * back, s.z + rz * lat + fz * back, s.facing + rng.range(-0.3, 0.3), pick([CLIP.cheer, CLIP.clap, CLIP.idle, CLIP.lookAround, CLIP.phone], [32, 32, 16, 14, 6]));
        }
      }
    } else if (s.kind === 'tier') {
      // stadium stands: seat rows rising away from the pitch, everyone facing it; most sit, some stand and cheer
      const fx = Math.sin(s.facing), fz = Math.cos(s.facing);
      const cols = Math.max(1, Math.floor((2 * s.hw) / 0.72));
      const fillShare = Math.min(1, count / Math.max(1, cols * s.rows));
      for (let r = 0; r < s.rows && n < count; r++) {
        const back = (r + 0.5 - s.rows / 2) * s.rowStep;
        const y = s.y + (s.row0 + r) * s.rowRise;
        for (let c = 0; c < cols && n < count; c++) {
          if (rng.next() > fillShare) continue;
          const lat = (c + 0.5 - cols / 2) * ((2 * s.hw) / cols) + rng.range(-0.05, 0.05);
          tryAdd(s.x + s.ux * lat - fx * back, s.z + s.uz * lat - fz * back, s.facing + rng.range(-0.25, 0.25),
            pick([CLIP.sit, CLIP.sitLookPX, CLIP.sitLookNX, CLIP.clap, CLIP.cheer, CLIP.idle], [46, 8, 8, 14, 12, 12]), y);
        }
      }
    } else if (s.kind === 'towel') {
      // sunbathers in loose rows facing the sea (lying, relaxing), a few standing about
      const fx = Math.sin(s.facing), fz = Math.cos(s.facing);
      for (let i = 0; i < count * 3 && n < count; i++) {
        const lat = rng.range(-s.hw, s.hw), back = rng.range(-s.hd, s.hd);
        const lying = rng.chance(0.72);
        tryAdd(s.x + s.ux * lat - fx * back, s.z + s.uz * lat - fz * back, s.facing + (lying ? rng.range(-0.3, 0.3) : rng.range(-2, 2)),
          lying ? pick([CLIP.lieBack, CLIP.lieFront, CLIP.relaxB, CLIP.relaxF], [40, 20, 25, 15]) : pick([CLIP.idle, CLIP.talk, CLIP.sway, CLIP.lookAround], [30, 30, 20, 20]));
      }
    } else if (s.kind === 'volley') {
      // beach volleyball: two pairs across an imaginary net, bouncing, a couple of spectators
      const fx = Math.sin(s.facing), fz = Math.cos(s.facing);
      for (let side = -1; side <= 1; side += 2)
        for (let k = 0; k < 2; k++) {
          const lat = (k - 0.5) * 3.2 + rng.range(-0.4, 0.4), back = side * rng.range(2.5, 4.2);
          tryAdd(s.x + s.ux * lat + fx * back, s.z + s.uz * lat + fz * back, s.facing + (side > 0 ? Math.PI : 0) + rng.range(-0.3, 0.3), pick([CLIP.jump, CLIP.sway, CLIP.cheer], [50, 30, 20]));
        }
      for (let k = 0; k < count - 4; k++) {
        const lat = (rng.chance(0.5) ? 1 : -1) * rng.range(5.5, 7.5), back = rng.range(-2, 2);
        tryAdd(s.x + s.ux * lat + fx * back, s.z + s.uz * lat + fz * back, s.facing + (lat > 0 ? -Math.PI / 2 : Math.PI / 2), pick([CLIP.clap, CLIP.cheer, CLIP.idle], [40, 30, 30]));
      }
    } else if (s.kind === 'street') {
      // window shoppers facing the shop front, chatting pairs / trios along the sidewalk
      const fx = Math.sin(s.facing), fz = Math.cos(s.facing);
      const rx = -fz, rz = fx;
      const half = Math.max(0.8, s.hw || s.radius - 0.8);
      for (let g = 0; g < count * 2 && n < count; g++) {
        const along = rng.range(-half, half);
        const size = rng.weighted([1, 2, 3], [45, 40, 15]);
        const gx = s.x + rx * along, gz = s.z + rz * along;
        if (size === 1) {
          tryAdd(gx + fx * 0.15, gz + fz * 0.15, s.facing + rng.range(-0.35, 0.35), pick([CLIP.idle, CLIP.lookAround, CLIP.phone, CLIP.armsCrossed], [30, 30, 25, 15]));
        } else {
          for (let m = 0; m < size; m++) {
            const a = (m / size) * TAU + rng.range(-0.3, 0.3);
            const r = 0.45;
            const x = gx - fx * 0.35 + (rx * Math.sin(a) + fx * Math.cos(a) * 0.6) * r, z = gz - fz * 0.35 + (rz * Math.sin(a) + fz * Math.cos(a) * 0.6) * r;
            tryAdd(x, z, Math.atan2(gx - x, gz - z) + rng.range(-0.25, 0.25), pick([CLIP.talk, CLIP.idle, CLIP.phone, CLIP.armsCrossed], [50, 22, 14, 14]));
          }
        }
      }
    } else {
      // chatting cluster / bus queue: sub-groups facing each other
      const subs = Math.max(1, Math.round(count / 4));
      const cx: number[] = [], cz: number[] = [];
      for (let k = 0; k < subs; k++) {
        const a = rng.next() * Math.PI * 2, r = Math.sqrt(rng.next()) * (s.radius - 1.4);
        cx.push(s.x + Math.sin(a) * r);
        cz.push(s.z + Math.cos(a) * r);
      }
      for (let i = 0; i < count * 3 && n < count; i++) {
        const k = i % subs;
        const a = rng.next() * Math.PI * 2, r = 0.55 + rng.next() * 0.45;
        const x = cx[k] + Math.sin(a) * r, z = cz[k] + Math.cos(a) * r;
        const yaw = s.kind === 'queue' ? s.facing + rng.range(-0.6, 0.6) : Math.atan2(cx[k] - x, cz[k] - z) + rng.range(-0.3, 0.3);
        tryAdd(x, z, yaw, s.kind === 'queue'
          ? pick([CLIP.idle, CLIP.phone, CLIP.lookAround, CLIP.armsCrossed], [30, 30, 20, 20])
          : pick([CLIP.talk, CLIP.idle, CLIP.phone, CLIP.armsCrossed, CLIP.lookAround, CLIP.clap], [32, 26, 14, 14, 8, 6]));
      }
    }
    s.n = n;
    s.on = true;
    s.gen++;
    s.spawnT = inView ? time : time - 10;
    s.nextT = Infinity;
    s.reach = 0;
    s.panicSerial = 0;
    s.panicAt = -1e9;
    s.calmAt = -1;
    s.lod = -1;
    s.want = -2;
    s.vis = false;
    if (s.big) this.materializedBig += n;
    else this.materialized += n;
    this.onList.push(s);
  }

  private dematerialize(s: CrowdSite): void {
    if (!s.on) return;
    this.place(s, -1, false);
    s.on = false;
    if (s.big) this.materializedBig -= s.n;
    else this.materialized -= s.n;
    s.n = 0;
    const i = this.onList.indexOf(s);
    if (i >= 0) {
      this.onList[i] = this.onList[this.onList.length - 1];
      this.onList.pop();
    }
  }

  // ───────────── blocks ─────────────
  /** Move a site's blocks to mesh L (-1 = not drawn) and its blob blocks on / off; writes the new blocks. */
  private place(s: CrowdSite, L: number, blobs: boolean): void {
    if (s.lod >= 0) {
      const m = this.bm[s.lod];
      for (let k = s.nb - 1; k >= 0; k--) m.free(s.bk[k]);
      s.nb = 0;
    }
    s.lod = -1;
    if (L >= 0 && s.n > 0) {
      const need = Math.ceil(s.n / BS);
      for (let l = L; l < 3 && s.lod < 0; l++) {
        const m = this.bm[l];
        if (m.used + need > m.cap) continue;
        for (let k = 0; k < need; k++) s.bk[k] = m.alloc(s, k);
        s.nb = need;
        s.lod = l;
      }
    }
    if (!blobs || s.lod < 0) {
      for (let k = s.snb - 1; k >= 0; k--) this.blobBm.free(s.sbk[k]);
      s.snb = 0;
    } else if (s.snb === 0) {
      const need = Math.ceil(s.n / BS);
      if (this.blobBm.used + need <= this.blobBm.cap) {
        for (let k = 0; k < need; k++) s.sbk[k] = this.blobBm.alloc(s, k);
        s.snb = need;
      }
    }
    this.writeSite(s);
    this.rebuilds++;
  }

  /** Rewrite a drawn site's blocks (members changed). */
  writeSite(s: CrowdSite): void {
    if (s.lod < 0) return;
    const m = this.bm[s.lod];
    for (let k = 0; k < s.nb; k++) {
      const b = s.bk[k];
      for (let j = 0; j < BS; j++) {
        const i = k * BS + j;
        if (i < s.n && s.alive[i]) this.writeSlot(m, b * BS + j, s, i);
        else this.writeEmpty(m, b * BS + j);
      }
      m.dirty(b);
    }
    for (let k = 0; k < s.snb; k++) {
      const b = s.sbk[k];
      for (let j = 0; j < BS; j++) {
        const i = k * BS + j;
        this.writeBlob(b * BS + j, s, i < s.n && s.alive[i] && s.pend[i] !== 2 && s.mmode[i] !== CM.flee ? i : -1);
      }
      this.blobBm.dirty(b);
    }
  }

  private writeSlot(bm: BlockMesh, k: number, s: CrowdSite, i: number): void {
    const m = bm.mesh.instanceMatrix.array as Float32Array;
    const at = bm.attrs;
    const aA = at[0].array as Float32Array, aB = at[1].array as Float32Array, c0 = at[2].array as Float32Array;
    const c1 = at[3].array as Float32Array, ex = at[4].array as Float32Array;
    const app = s.app[i];
    const sc = app.scale;
    const cs = Math.cos(s.myaw[i]) * sc, sn = Math.sin(s.myaw[i]) * sc;
    const o = k * 16;
    m[o] = cs; m[o + 1] = 0; m[o + 2] = -sn; m[o + 3] = 0;
    m[o + 4] = 0; m[o + 5] = sc; m[o + 6] = 0; m[o + 7] = 0;
    m[o + 8] = sn; m[o + 9] = 0; m[o + 10] = cs; m[o + 11] = 0;
    m[o + 12] = s.mx[i]; m[o + 13] = s.my[i]; m[o + 14] = s.mz[i]; m[o + 15] = 1;
    const q = k * 4;
    const clip = this.clips[s.mclip[i]];
    aA[q] = clip.start;
    aA[q + 1] = clip.frames;
    aA[q + 2] = clip.fps * s.mrate[i];
    aA[q + 3] = s.moff[i];
    const mode = s.mmode[i];
    aB[q] = mode === CM.back ? s.mt0[i] : s.spawnT;
    aB[q + 1] = mode === CM.flee ? s.mt0[i] + 0.15 + (s.mb[i] * 0.25) / Math.max(0.5, C2.panic.runSpeed) : 1e9;
    aB[q + 2] = s.mt0[i];
    aB[q + 3] = mode === CM.none ? 0 : mode + 8 * s.ma[i] + 2048 * s.mb[i];
    c0[q] = app.skin; c0[q + 1] = app.top; c0[q + 2] = app.bottom; c0[q + 3] = app.shoes;
    const xr = this.xrays.length > 0 && this.xrayed(s.mx[i], s.my[i] + 0.9, s.mz[i]);
    let flags = app.flags;
    if (mode === CM.film && (flags & PHONE_BIT) === 0) flags += PHONE_BIT;
    c1[q] = app.hair; c1[q + 1] = app.acc; c1[q + 2] = app.inner; c1[q + 3] = flags + (xr ? XRAY_BIT : 0);
    ex[q] = 0; ex[q + 1] = 0; ex[q + 2] = app.shape; ex[q + 3] = xr ? 1 : 0;
  }

  private writeEmpty(bm: BlockMesh, k: number): void {
    const m = bm.mesh.instanceMatrix.array as Float32Array;
    const o = k * 16;
    for (let j = 0; j < 16; j++) m[o + j] = 0;
    m[o + 13] = -1e4;
    m[o + 15] = 1;
    const aA = bm.attrs[0].array as Float32Array, aB = bm.attrs[1].array as Float32Array;
    const q = k * 4;
    aA[q] = 0; aA[q + 1] = 0; aA[q + 2] = 0; aA[q + 3] = 0;
    aB[q] = 0; aB[q + 1] = 0; aB[q + 2] = 0; aB[q + 3] = 0;
  }

  private writeBlob(k: number, s: CrowdSite, i: number): void {
    const blobM = this.blob.instanceMatrix.array as Float32Array;
    const blobA = this.blobBm.attrs[0].array as Float32Array;
    const bo = k * 16;
    if (i < 0) {
      for (let j = 0; j < 16; j++) blobM[bo + j] = 0;
      blobM[bo + 13] = -1e4;
      blobM[bo + 15] = 1;
      blobA[k] = 0;
      return;
    }
    const sc = s.app[i].scale;
    const cs = Math.cos(s.myaw[i]), sn = Math.sin(s.myaw[i]);
    const w = 0.72 * sc, l = 0.78 * sc;
    blobM[bo] = cs * w; blobM[bo + 1] = 0; blobM[bo + 2] = -sn * w; blobM[bo + 3] = 0;
    blobM[bo + 4] = 0; blobM[bo + 5] = 1; blobM[bo + 6] = 0; blobM[bo + 7] = 0;
    blobM[bo + 8] = sn * l; blobM[bo + 9] = 0; blobM[bo + 10] = cs * l; blobM[bo + 11] = 0;
    blobM[bo + 12] = s.mx[i]; blobM[bo + 13] = s.my[i] + 0.03; blobM[bo + 14] = s.mz[i]; blobM[bo + 15] = 1;
    blobA[k] = 1;
  }

  // ───────────── C04 GPU behaviour ─────────────
  /** Wrap a relative yaw into the 8-bit turn code (−π..π → 0..255). */
  private static turnCode(rel: number): number {
    let a = (rel + Math.PI) % TAU;
    if (a < 0) a += TAU;
    return Math.round((a / TAU) * 256) & 255;
  }

  /**
   * Member i runs away from t0 along the WORLD yaw `dir` for ~L m (GPU), fades out at the end and counts as fled; it
   * walks back once the site calms (calmAt). Call `commit(s)` after a batch.
   */
  fleeMember(s: CrowdSite, i: number, t0: number, dir: number, L: number): void {
    if (!s.on || !s.alive[i] || s.pend[i]) return;
    const sc = s.app[i]?.scale ?? 1;
    const lm = Math.min(63, Math.max(3, L / sc));
    s.mmode[i] = CM.flee;
    s.mt0[i] = t0;
    s.ma[i] = CrowdManager.turnCode(dir - s.myaw[i]);
    s.mb[i] = Math.round(lm / 0.25);
    s.mend[i] = t0 + 0.15 + lm / Math.max(0.5, C2.panic.runSpeed) + 0.7;
    s.pend[i] = 2;
    if (s.mend[i] < s.nextT) s.nextT = s.mend[i];
    if (L + 5 > s.reach) s.reach = L + 5;
    const calm = t0 + C2.panic.calmAfter;
    if (calm > s.calmAt) s.calmAt = calm;
  }

  /** Member i films focus slot `slot` (uNpcFocus) from t0 for dur s: turns, phone up, head tracking it. */
  filmMember(s: CrowdSite, i: number, t0: number, slot: number, dur: number): boolean {
    if (!s.on || !s.alive[i] || s.pend[i] || s.mmode[i] === CM.flee) return false;
    s.mmode[i] = CM.film;
    s.mt0[i] = t0;
    s.ma[i] = slot & 3;
    s.mb[i] = Math.min(255, Math.round(dur / 0.25));
    s.mend[i] = t0 + dur + 0.9;
    if (s.mend[i] < s.nextT) s.nextT = s.mend[i];
    return true;
  }

  /** Member i cheers (or claps) over its loop from t0 for dur s. */
  cheerMember(s: CrowdSite, i: number, t0: number, dur: number, clap: boolean): boolean {
    if (!s.on || !s.alive[i] || s.pend[i] || s.mmode[i] === CM.flee || s.mmode[i] === CM.film) return false;
    s.mmode[i] = CM.cheer;
    s.mt0[i] = t0;
    s.ma[i] = clap ? 1 : 0;
    s.mb[i] = Math.min(255, Math.round(dur / 0.25));
    s.mend[i] = t0 + dur + 0.5;
    if (s.mend[i] < s.nextT) s.nextT = s.mend[i];
    return true;
  }

  /** Upload a site's changed members (after fleeMember / filmMember / cheerMember batches). */
  commit(s: CrowdSite): void {
    if (s.lod >= 0) this.writeSite(s);
  }

  /** Point a film focus slot (LOCAL point) at something; slots are shared, round-robin by the caller. */
  setFocus(slot: number, x: number, y: number, z: number): void {
    this.uniforms.uNpcFocus.value[slot & 3].set(x, y, z, 1);
  }

  /** The wave: a band of standing, cheering people sweeping round (cx, cz) for dur s (members with baseMode wave). */
  startWave(cx: number, cz: number, omega: number, dur: number, theta0: number, width: number): void {
    this.uniforms.uNpcWave.value.set(cx, cz, this.time, omega);
    this.uniforms.uNpcWave2.value.set(theta0, width, dur, 0);
  }
  get waveOn(): boolean {
    const w = this.uniforms.uNpcWave.value;
    return w.z > -1e5 && this.time - w.z < this.uniforms.uNpcWave2.value.z;
  }

  /** Mode ends / fled members / the walk back: once per site event, never per frame. */
  private tickSite(s: CrowdSite, time: number): void {
    let changed = false;
    let next = Infinity;
    const P = C2.panic;
    // calm: the fled walk back from where they ran to (fade in there, walk home)
    if (s.calmAt > 0 && time >= s.calmAt) {
      s.calmAt = -1;
      const vw = Math.max(0.3, P.walkSpeed);
      for (let i = 0; i < s.n; i++) {
        if (!s.fled[i]) continue;
        s.fled[i] = 0;
        s.alive[i] = 1;
        s.pend[i] = 2;
        s.mmode[i] = CM.back;
        s.mt0[i] = time + Math.random() * P.returnSpread;
        s.mend[i] = s.mt0[i] + (s.mb[i] * 0.25) / vw + 0.8;
        changed = true;
        if (s.mend[i] < next) next = s.mend[i];
      }
    }
    for (let i = 0; i < s.n; i++) {
      const mode = s.mmode[i];
      if (mode === CM.none || mode === CM.wave) continue;
      if (time < s.mend[i]) {
        if (s.mend[i] < next) next = s.mend[i];
        continue;
      }
      if (mode === CM.flee) {
        s.alive[i] = 0;
        s.fled[i] = 1;
      }
      s.pend[i] = 0;
      s.mmode[i] = s.baseMode;
      changed = true;
    }
    s.nextT = next;
    if (next === Infinity && s.calmAt < 0) s.reach = 0;
    if (changed) this.writeSite(s);
  }

  /**
   * Per frame: cheap site-level work only. Instance blocks are rewritten only when a site's visibility / LOD / members
   * change. `level` = quality level (LOD distances, mesh caps).
   */
  update(focus: THREE.Vector3, camPos: THREE.Vector3, frustum: THREE.Frustum, time: number, budget: number, bigBudget: number, density: number, farSpawn: number, isBlocked: (x: number, z: number) => boolean, level = 'high'): void {
    this.time = time;
    this.densityNow = density;
    const C = CONFIG.npc.crowds;
    const lv = (level === 'low' || level === 'medium' ? level : 'high') as 'low' | 'medium' | 'high';
    this.updateClipSlots();
    for (let i = this.xrays.length - 1; i >= 0; i--) {
      const x = this.xrays[i];
      if (time < x.until) continue;
      this.xrays.splice(i, 1);
      this.touchNear(x.x, x.z, x.r);
    }
    const R = Math.max(C.materializeR, C2.materializeR[lv]);
    const RB = C.concert.materializeR;
    // dematerialize far sites (unless a panic / film is still playing on them)
    for (let i = this.onList.length - 1; i >= 0; i--) {
      const s = this.onList[i];
      const d2 = (s.x - focus.x) ** 2 + (s.z - focus.z) ** 2;
      const far = d2 > ((s.big ? RB : R) + 25) ** 2;
      if ((far || !this.wanted(s)) && s.nextT === Infinity) {
        this.sphere.set(this.tmp.set(s.x, s.y + 1, s.z), s.radius + 1);
        const camD = len2(s.x - camPos.x, s.z - camPos.z);
        if (!frustum.intersectsSphere(this.sphere) || camD > farSpawn + 40) this.dematerialize(s);
      }
    }
    // nearest unmaterialized sites within their radius + budget (several per frame while far below budget).
    // In-view sites materialize too: members dither-fade in (spawnT), so nothing pops.
    const fill = this.materialized < budget * 0.6 ? C2.perFrameFill : C2.perFrame;
    for (let k = 0; k < fill; k++) {
      let best: CrowdSite | null = null;
      let bestD = Infinity;
      for (const s of this.sites) {
        if (s.on || s.big || !this.wanted(s)) continue;
        const d2 = (s.x - focus.x) ** 2 + (s.z - focus.z) ** 2;
        if (d2 > R * R || d2 >= bestD) continue;
        if (this.materialized + Math.min(MAXM - 2, Math.round(s.count * density)) > budget) continue;
        best = s;
        bestD = d2;
      }
      if (!best) break;
      this.materializeOne(best, camPos, frustum, time, density, farSpawn, isBlocked);
    }
    for (let k = 0; k < C.concert.perFrame; k++) {
      let best: CrowdSite | null = null;
      let bestD = Infinity;
      for (const s of this.sites) {
        if (s.on || !s.big) continue;
        const d2 = (s.x - focus.x) ** 2 + (s.z - focus.z) ** 2;
        const key = s.prio * 0.6 + d2 / (RB * RB); // concert / stands: near and front tiles first
        if (d2 > RB * RB || key >= bestD) continue;
        if (this.materializedBig + s.count > bigBudget) continue;
        best = s;
        bestD = key;
      }
      if (!best) break;
      this.materializeOne(best, camPos, frustum, time, density, farSpawn, isBlocked);
    }
    // site events (mode ends, calm), visibility + LOD per site
    const midD = C.midDist, stickD = C2.stickDist[lv], hy = C2.hysteresis;
    const midMaxB = Math.ceil(C2.midMax[lv] / BS), farMaxB = Math.ceil(C2.farMax[lv] / BS);
    const shadowD = CONFIG.npc.shadowDist;
    for (let i = 0; i < this.onList.length; i++) {
      const s = this.onList[i];
      if (time >= s.nextT || (s.calmAt > 0 && time >= s.calmAt)) this.tickSite(s, time);
      const d = len3(s.x - camPos.x, s.y - camPos.y, s.z - camPos.z);
      s.d = d;
      const rad = s.radius + s.reach;
      this.sphere.set(this.tmp.set(s.x, s.y + 1, s.z), rad + 1.2 + d * 0.12);
      const vis = frustum.intersectsSphere(this.sphere);
      let L = -1;
      if (vis) {
        const e = d - rad;
        const md = s.big ? this.bigMidDist : midD;
        const cur = s.lod;
        if (e < (cur === 0 ? md + hy : md - (cur > 0 ? hy * 0.5 : 0))) L = 0;
        else if (e < (cur === 1 ? stickD + hy : cur === 2 ? stickD - hy : stickD)) L = 1;
        else L = 2;
        const need = Math.ceil(s.n / BS);
        if (L === 0 && cur !== 0 && this.bm[0].used + need > midMaxB) L = 1;
        if (L === 1 && cur !== 1 && this.bm[1].used + need > farMaxB) L = 2;
      }
      const blobs = vis && d - rad < shadowD;
      if (L !== s.want) {
        // (a full mesh may place it coarser than asked: s.want stops a retry every frame)
        s.want = L;
        this.place(s, L, blobs);
      } else if (blobs !== s.snb > 0) this.placeBlobs(s, blobs);
      s.vis = vis;
    }
    for (const m of this.bm) m.flush();
    this.blobBm.flush();
  }
  private tmp = new THREE.Vector3();

  private placeBlobs(s: CrowdSite, on: boolean): void {
    if (!on) {
      for (let k = s.snb - 1; k >= 0; k--) this.blobBm.free(s.sbk[k]);
      s.snb = 0;
      return;
    }
    if (s.snb > 0 || s.lod < 0) return;
    const need = Math.ceil(s.n / BS);
    if (this.blobBm.used + need > this.blobBm.cap) return;
    for (let k = 0; k < need; k++) s.sbk[k] = this.blobBm.alloc(s, k);
    s.snb = need;
    this.writeSite(s);
  }

  private materializeOne(s: CrowdSite, camPos: THREE.Vector3, frustum: THREE.Frustum, time: number, density: number, farSpawn: number, isBlocked: (x: number, z: number) => boolean): void {
    this.sphere.set(this.tmp.set(s.x, s.y + 1, s.z), s.radius + 2);
    const inView = frustum.intersectsSphere(this.sphere) && len2(s.x - camPos.x, s.z - camPos.z) < farSpawn * 2.5;
    this.materialize(s, time, inView, density, isBlocked);
  }

  /** Clip slots of the GPU modes (live: run / walk speeds follow the config). */
  private updateClipSlots(): void {
    const P = C2.panic;
    this.slot(1, CLIP.flee, (0.6 * P.runSpeed) / FLEE_STRIDE, P.runSpeed);
    this.slot(2, CLIP.walk, P.walkSpeed / WALK_STRIDE, P.walkSpeed);
    this.slot(3, CLIP.phoneFilm, 1, 0);
    this.slot(4, CLIP.cheer, 1, 0);
    this.slot(5, CLIP.clap, 1, 0);
    this.slot(6, CLIP.cheer, 1.1, 0);
  }
  private slot(slot: number, id: number, rate: number, speed: number): void {
    const c = this.clips[id];
    if (c) this.uniforms.uNpcMClip.value[slot].set(c.start, c.frames, c.fps * rate, speed);
  }

  markDirty(): void {
    for (const s of this.onList) if (s.lod >= 0) this.writeSite(s);
  }

  /** Materialized sites (read-only view for NpcSystem / the people feature). */
  get live(): readonly CrowdSite[] {
    return this.onList;
  }

  /** Hand a member over to the dynamic system (it disappears from the static batch). */
  take(s: CrowdSite, i: number, time: number, out: CrowdMemberRef): boolean {
    if (!s.on || !s.alive[i] || s.pend[i] === 2) return false;
    s.alive[i] = 0;
    s.pend[i] = 0;
    s.mmode[i] = s.baseMode;
    out.x = s.mx[i];
    out.y = s.my[i];
    out.z = s.mz[i];
    out.yaw = s.myaw[i];
    out.app = s.app[i];
    out.clip = s.mclip[i];
    const clip = this.clips[s.mclip[i]];
    out.time = ((time + s.moff[i]) * s.mrate[i]) % clip.duration;
    this.writeSite(s);
    return true;
  }

  /** A converted member walks back in: restore it (only if the same materialization is still live). */
  restore(siteId: number, gen: number, i: number): boolean {
    const s = this.siteById(siteId);
    if (!s || !s.on || s.gen !== gen || i >= s.n || s.alive[i]) return false;
    s.alive[i] = 1;
    s.fled[i] = 0;
    s.pend[i] = 0;
    s.mmode[i] = s.baseMode;
    this.writeSite(s);
    return true;
  }

  aliveCount(): number {
    let c = 0;
    for (const s of this.onList) for (let i = 0; i < s.n; i++) c += s.alive[i];
    return c;
  }

  /** Counts for `people count`: drawn members, those running away (GPU), filming (GPU). */
  stats(out: { static: number; fleeing: number; filming: number; cheering: number; sites: number }): void {
    out.static = 0;
    out.fleeing = 0;
    out.filming = 0;
    out.cheering = 0;
    out.sites = this.onList.length;
    const t = this.time;
    for (const s of this.onList)
      for (let i = 0; i < s.n; i++) {
        if (!s.alive[i]) continue;
        out.static++;
        const m = s.mmode[i];
        if (m === CM.flee && t >= s.mt0[i]) out.fleeing++;
        else if (m === CM.film && t >= s.mt0[i]) out.filming++;
        else if (m === CM.cheer && t >= s.mt0[i]) out.cheering++;
      }
  }

  /** Triangles drawn by the static meshes this frame (index count / 3 × instances incl. empty slots). */
  triangles(): number {
    let t = 0;
    for (const m of this.meshes) if (m.visible) t += ((m.geometry.index?.count ?? 0) / 3) * m.count;
    return t;
  }

  dispose(): void {
    for (const m of this.meshes) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
      m.dispose();
    }
    this.blob.geometry.dispose();
    (this.blob.material as THREE.Material).dispose();
    this.blob.dispose();
    this.root.removeFromParent();
  }
}
