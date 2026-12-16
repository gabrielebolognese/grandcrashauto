import * as THREE from 'three';
import { CONFIG } from '../config';
import { Rng } from '../core/rng';
import type { CityData } from '../world/types';
import { randomAppearance, type Appearance } from './appearance';
import { CLIP, type ClipInfo } from './clips';
import { makeBlobMaterial, makeNpcMaterial, type NpcUniforms } from './material';
import type { NavSource, PedNav } from './nav';
import { len2, len3, setUpdateRange } from './nogc';

/**
 * MINI CROWDS: stationary groups of 8–30 people (audiences, chatting clusters, spectators, queues) rendered as pure
 * static instances. The animation clock runs in the vertex shader (uNpcTime + per-instance offset), so a materialized
 * crowd costs ZERO per-frame CPU and zero uploads: instance buffers are rewritten only when something changes
 * (crowd appears/disappears, LOD switch, visibility set change, a member is taken over by the dynamic system after a
 * hit / scare, or rejoins). 3 draw calls total (mid mesh, far mesh, blob shadows).
 */

export type CrowdKind = 'circle' | 'cluster' | 'arc' | 'queue' | 'concert' | 'stage';

export interface CrowdSite {
  id: number;
  x: number;
  y: number;
  z: number;
  facing: number; // yaw toward the attraction (arc / queue)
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
  // runtime
  on: boolean;
  gen: number;
  lod: number; // 0 = mid mesh, 1 = far mesh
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
  pend: Uint8Array; // a reaction is queued for this member
  app: Appearance[];
}

const MAXM = 32;
/** iCol1.w flag bit 21: X-ray silhouette (C01). */
const XRAY_BIT = 2 ** 21;
const FLOATS = 16;

export interface CrowdMemberRef {
  x: number;
  y: number;
  z: number;
  yaw: number;
  app: Appearance;
  clip: number;
  time: number;
}

export class CrowdManager {
  readonly sites: CrowdSite[] = [];
  readonly meshes: THREE.InstancedMesh[] = [];
  private attrs: THREE.InstancedBufferAttribute[][] = []; // per mesh: animA, animB, col0, col1, extra
  private blob: THREE.InstancedMesh;
  private blobA: THREE.InstancedBufferAttribute;
  private dirty = true;
  private seq = 0;
  private cap: number;
  private sphere = new THREE.Sphere();
  readonly root = new THREE.Group();
  materialized = 0;
  /** Members of materialized concert sites (separate budget). */
  materializedBig = 0;
  /** Concert tiles use the mid mesh only this close (from the tile edge): set per quality by NpcSystem. */
  bigMidDist = 12;
  rebuilds = 0;
  /** C01 X-ray spheres (lightning): members inside render as silhouettes until `until` (uNpcTime clock). */
  private xrays: { x: number; y: number; z: number; r: number; until: number }[] = [];

  /** C01: X-ray the members within radius until the given animation time (rebuilds the instance data twice). */
  xray(center: THREE.Vector3, radius: number, until: number): void {
    if (this.xrays.length >= 4) this.xrays.shift();
    this.xrays.push({ x: center.x, y: center.y, z: center.z, r: radius, until });
    this.dirty = true;
  }
  private xrayed(x: number, y: number, z: number): boolean {
    for (const s of this.xrays) if ((x - s.x) ** 2 + (y - s.y) ** 2 + (z - s.z) ** 2 < s.r * s.r) return true;
    return false;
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
    const C = CONFIG.npc.crowds;
    this.cap = C.budget.high + C.concert.budget.high + MAXM * 2;
    [midGeo, farGeo].forEach((g, i) => {
      const geo = g; // caller passes dedicated geometries (own instanced attributes)
      const mk = () => {
        const a = new THREE.InstancedBufferAttribute(new Float32Array(this.cap * 4), 4);
        return a;
      };
      const set = [mk(), mk(), mk(), mk(), mk()];
      geo.setAttribute('iAnimA', set[0]);
      geo.setAttribute('iAnimB', set[1]);
      geo.setAttribute('iCol0', set[2]);
      geo.setAttribute('iCol1', set[3]);
      geo.setAttribute('iExtra', set[4]);
      const mesh = new THREE.InstancedMesh(geo, makeNpcMaterial(uniforms, i === 1, true), this.cap);
      mesh.frustumCulled = false;
      mesh.count = 0;
      mesh.visible = false;
      mesh.receiveShadow = true;
      mesh.name = `npc-crowd-${i === 0 ? 'mid' : 'far'}`;
      this.meshes.push(mesh);
      this.attrs.push(set);
      this.root.add(mesh);
    });
    const plane = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.blobA = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    plane.setAttribute('iShadow', this.blobA);
    this.blob = new THREE.InstancedMesh(plane, makeBlobMaterial(), this.cap);
    this.blob.frustumCulled = false;
    this.blob.count = 0;
    this.blob.visible = false;
    this.blob.renderOrder = -1;
    this.blob.name = 'npc-crowd-blobs';
    this.root.add(this.blob);
    this.root.name = 'npc-crowds';
    this.root.userData.noOriginShift = true;
  }

  // ───────────── site generation ─────────────
  addSite(x: number, y: number, z: number, kind: CrowdKind, count: number, facing: number, seed: number, ambientId = -1): CrowdSite {
    const c = Math.max(4, Math.min(MAXM - 2, Math.round(count)));
    const radius = kind === 'circle' ? 2.3 + c * 0.075 : kind === 'arc' ? 1.4 + c * 0.16 : 0.9 + Math.sqrt(c) * 0.62;
    const s: CrowdSite = {
      id: ++this.seq, x, y, z, facing, kind, count: c, seed, radius: radius + 0.6, ambientId,
      big: false, hw: 0, hd: 0, tx: x, tz: z, fixedY: false, noReact: false, prio: 0,
      on: false, gen: 0, lod: 1, vis: false, d: 1e9, spawnT: -100, n: 0,
      mx: new Float32Array(MAXM), my: new Float32Array(MAXM), mz: new Float32Array(MAXM), myaw: new Float32Array(MAXM),
      mclip: new Uint8Array(MAXM), moff: new Float32Array(MAXM), mrate: new Float32Array(MAXM),
      alive: new Uint8Array(MAXM), pend: new Uint8Array(MAXM), app: [],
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
    if (s.on) {
      if (s.big) this.materializedBig -= s.n;
      else this.materialized -= s.n;
    }
    s.on = false;
    this.dirty = true;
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
    for (const a of src.wanderAreas) {
      const w = a.maxX - a.minX, d = a.maxZ - a.minZ;
      if (w * d < 160 || w < 10 || d < 10) continue;
      const k = Math.min(3, Math.max(1, Math.floor((w * d) / 2500)));
      for (let i = 0; i < k; i++) {
        const x = a.minX + 5 + rng.next() * (w - 10), z = a.minZ + 5 + rng.next() * (d - 10);
        if (nav.insideBuilding(x, z, 4) || inConcert(x, z)) continue;
        const kind: CrowdKind = a.kind === 'plaza' ? (rng.chance(0.5) ? 'circle' : 'cluster') : a.kind === 'beach' ? (rng.chance(0.4) ? 'arc' : 'cluster') : 'cluster';
        this.addSite(x, a.y, z, kind, size(), rng.next() * Math.PI * 2, rng.int(1, 1e6));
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
    if (cc) this.generateConcert(cc);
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
   * within maxRadius + pad in x (was a scan of every site: ~1500 calls / s from the pedestrians' avoidance).
   */
  insideAny(x: number, z: number, pad: number): CrowdSite | null {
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
      const r = s.radius + pad;
      const dx = x - s.x, dz = z - s.z;
      if (dx * dx + dz * dz < r * r) return s;
    }
    return null;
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
      for (let i = 0; i < s.n; i++) {
        s.mx[i] -= dx;
        s.mz[i] -= dz;
      }
    }
    this.dirty = true;
  }

  // ───────────── materialization ─────────────
  private materialize(s: CrowdSite, time: number, inView: boolean, density: number, isBlocked: (x: number, z: number) => boolean): void {
    const rng = Rng.from(s.seed, s.id, 0x4d454d);
    const count = s.kind === 'stage' ? s.count : Math.max(4, Math.round(s.count * (s.big ? Math.max(0.6, density) : density)));
    let n = 0;
    const tryAdd = (x: number, z: number, yaw: number, clip: number) => {
      if (n >= count || isBlocked(x, z)) return;
      for (let j = 0; j < n; j++) if ((s.mx[j] - x) ** 2 + (s.mz[j] - z) ** 2 < 0.4) return;
      s.mx[n] = x;
      s.mz[n] = z;
      s.my[n] = s.fixedY ? s.y : this.ground(x, z);
      if (!Number.isFinite(s.my[n])) s.my[n] = s.y;
      s.myaw[n] = yaw;
      s.mclip[n] = clip;
      s.moff[n] = rng.next() * 8;
      s.mrate[n] = 0.88 + rng.next() * 0.24;
      s.alive[n] = 1;
      s.pend[n] = 0;
      s.app[n] = randomAppearance(Rng.from(s.seed, n, 0x415050));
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
    if (s.big) this.materializedBig += n;
    else this.materialized += n;
    this.dirty = true;
  }

  private dematerialize(s: CrowdSite): void {
    if (!s.on) return;
    s.on = false;
    if (s.big) this.materializedBig -= s.n;
    else this.materialized -= s.n;
    s.n = 0;
    s.app.length = 0;
    this.dirty = true;
  }

  /**
   * Per frame: cheap site-level work only (≈ a dozen sphere tests). Instance buffers are rebuilt only when the
   * visible set / LOD / membership changes.
   */
  update(focus: THREE.Vector3, camPos: THREE.Vector3, frustum: THREE.Frustum, time: number, budget: number, bigBudget: number, density: number, farSpawn: number, isBlocked: (x: number, z: number) => boolean): void {
    const C = CONFIG.npc.crowds;
    for (let i = this.xrays.length - 1; i >= 0; i--) {
      if (time < this.xrays[i].until) continue;
      this.xrays.splice(i, 1);
      this.dirty = true;
    }
    const R = C.materializeR;
    const RB = C.concert.materializeR;
    // dematerialize far sites, materialize near ones (nearest first, within the member budget)
    for (const s of this.sites) {
      const d2 = (s.x - focus.x) ** 2 + (s.z - focus.z) ** 2;
      if (s.on && d2 > ((s.big ? RB : R) + 25) ** 2) {
        this.sphere.set(this.tmp.set(s.x, s.y + 1, s.z), s.radius + 1);
        const camD = len2(s.x - camPos.x, s.z - camPos.z);
        if (!frustum.intersectsSphere(this.sphere) || camD > farSpawn + 40) this.dematerialize(s);
      }
    }
    // nearest unmaterialized site within its radius + budget (one mini crowd, a few concert tiles per frame).
    // In-view sites materialize too: members dither-fade in (spawnT), so nothing pops. (Before: a close in-view
    // crowd was skipped but still picked as "nearest" every frame, so it blocked every other crowd forever.)
    for (let k = 0; k < 1 + C.concert.perFrame; k++) {
      const big = k > 0;
      let best: CrowdSite | null = null;
      let bestD = Infinity;
      for (const s of this.sites) {
        if (s.on || s.big !== big) continue;
        const d2 = (s.x - focus.x) ** 2 + (s.z - focus.z) ** 2;
        const r = big ? RB : R;
        const key = big ? s.prio : d2; // concert: front tiles first
        if (d2 > r * r || key >= bestD) continue;
        if (big ? this.materializedBig + s.count > bigBudget : this.materialized + s.count > budget) continue;
        best = s;
        bestD = key;
      }
      if (!best) {
        if (big) break;
        continue;
      }
      this.sphere.set(this.tmp.set(best.x, best.y + 1, best.z), best.radius + 2);
      const inView = frustum.intersectsSphere(this.sphere) && len2(best.x - camPos.x, best.z - camPos.z) < farSpawn * 2.5;
      this.materialize(best, time, inView, density, isBlocked);
    }
    // visibility + LOD per site
    for (const s of this.sites) {
      if (!s.on) continue;
      const d = len3(s.x - camPos.x, s.y - camPos.y, s.z - camPos.z);
      s.d = d;
      this.sphere.set(this.tmp.set(s.x, s.y + 1, s.z), s.radius + 1.2 + d * 0.12);
      const vis = frustum.intersectsSphere(this.sphere);
      const lod = d - s.radius < (s.big ? this.bigMidDist : C.midDist) ? 0 : 1;
      if (vis !== s.vis || (vis && lod !== s.lod)) {
        s.vis = vis;
        s.lod = lod;
        this.dirty = true;
      }
    }
    if (this.dirty) this.rebuild();
  }
  private tmp = new THREE.Vector3();
  private counts = new Int32Array(2);

  markDirty(): void {
    this.dirty = true;
  }

  private rebuild(): void {
    this.dirty = false;
    this.rebuilds++;
    const counts = this.counts;
    counts[0] = counts[1] = 0;
    let nb = 0;
    const blobM = this.blob.instanceMatrix.array as Float32Array;
    const blobA = this.blobA.array as Float32Array;
    const shadowD = CONFIG.npc.shadowDist;
    for (const s of this.sites) {
      if (!s.on || !s.vis) continue;
      const L = s.lod;
      const mesh = this.meshes[L];
      const at = this.attrs[L]; // animA, animB, col0, col1, extra (no per-rebuild array: Z02)
      const aA = at[0].array as Float32Array, aB = at[1].array as Float32Array, c0 = at[2].array as Float32Array;
      const c1 = at[3].array as Float32Array, ex = at[4].array as Float32Array;
      const m = mesh.instanceMatrix.array as Float32Array;
      for (let i = 0; i < s.n; i++) {
        if (!s.alive[i]) continue;
        const k = counts[L];
        if (k >= this.cap) break;
        counts[L]++;
        const app = s.app[i];
        const sc = app.scale;
        const cs = Math.cos(s.myaw[i]) * sc, sn = Math.sin(s.myaw[i]) * sc;
        const o = k * FLOATS;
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
        aB[q] = s.spawnT;
        aB[q + 1] = 1e9;
        aB[q + 2] = 0;
        aB[q + 3] = 0;
        c0[q] = app.skin; c0[q + 1] = app.top; c0[q + 2] = app.bottom; c0[q + 3] = app.shoes;
        const xr = this.xrays.length > 0 && this.xrayed(s.mx[i], s.my[i] + 0.9, s.mz[i]);
        c1[q] = app.hair; c1[q + 1] = app.acc; c1[q + 2] = app.inner; c1[q + 3] = app.flags + (xr ? XRAY_BIT : 0);
        ex[q] = 0; ex[q + 1] = 0; ex[q + 2] = app.shape; ex[q + 3] = xr ? 1 : 0;
        if (s.d - s.radius < shadowD) {
          if (nb < this.cap) {
            const bo = nb * 16;
            const w = 0.72 * sc, l = 0.78 * sc;
            blobM[bo] = cs / sc * w; blobM[bo + 1] = 0; blobM[bo + 2] = -sn / sc * w; blobM[bo + 3] = 0;
            blobM[bo + 4] = 0; blobM[bo + 5] = 1; blobM[bo + 6] = 0; blobM[bo + 7] = 0;
            blobM[bo + 8] = sn / sc * l; blobM[bo + 9] = 0; blobM[bo + 10] = cs / sc * l; blobM[bo + 11] = 0;
            blobM[bo + 12] = s.mx[i]; blobM[bo + 13] = s.my[i] + 0.03; blobM[bo + 14] = s.mz[i]; blobM[bo + 15] = 1;
            blobA[nb] = 1;
            nb++;
          }
        }
      }
    }
    for (let L = 0; L < 2; L++) {
      const mesh = this.meshes[L];
      mesh.count = counts[L];
      mesh.visible = counts[L] > 0;
      if (counts[L] > 0) {
        setUpdateRange(mesh.instanceMatrix, counts[L] * 16);
        for (const a of this.attrs[L]) setUpdateRange(a, counts[L] * 4);
      }
    }
    this.blob.count = nb;
    this.blob.visible = nb > 0;
    if (nb > 0) {
      setUpdateRange(this.blob.instanceMatrix, nb * 16);
      setUpdateRange(this.blobA, nb);
    }
  }

  /** Hand a member over to the dynamic system (it disappears from the static batch). */
  take(s: CrowdSite, i: number, time: number, out: CrowdMemberRef): boolean {
    if (!s.on || !s.alive[i]) return false;
    s.alive[i] = 0;
    s.pend[i] = 0;
    out.x = s.mx[i];
    out.y = s.my[i];
    out.z = s.mz[i];
    out.yaw = s.myaw[i];
    out.app = s.app[i];
    out.clip = s.mclip[i];
    const clip = this.clips[s.mclip[i]];
    out.time = ((time + s.moff[i]) * s.mrate[i]) % clip.duration;
    this.dirty = true;
    return true;
  }

  /** A converted member walks back in: restore it (only if the same materialization is still live). */
  restore(siteId: number, gen: number, i: number): boolean {
    const s = this.siteById(siteId);
    if (!s || !s.on || s.gen !== gen || i >= s.n || s.alive[i]) return false;
    s.alive[i] = 1;
    this.dirty = true;
    return true;
  }

  aliveCount(): number {
    let c = 0;
    for (const s of this.sites) if (s.on) for (let i = 0; i < s.n; i++) c += s.alive[i];
    return c;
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
