import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import type { GlassPaneGroup, PaneDef } from '../glass/types';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import { MALL } from './config';
import { CUT, glassMaterial, lampMaterial, shellMaterial, waterMaterial } from './cutaway';
import { makeAtlas } from './atlas';
import { deckAt, inBuilding, sectionRange, surfaceBelow, vaultY, type MallLayout } from './gen';
import { boxMM, unitQuad, type ColBox } from './geo';
import type { GB } from '../parking/geo';
import { Props, type PropsSurface } from './props';
import { bayGeo, buildShell, carouselGeo, columnGeo, shutterGeo, treeGeo, vaultPanes, walkGeo, walkRailPanes, type PaneSpec } from './shell';
import { Tree, type TreeHost } from './tree';
import type { MallSound } from './sound';

/**
 * T5-N05 · one megamall: the merged shell, the movers (one BatchedMesh: columns, walkway sections, vault bays,
 * shutters, the tree, the carousel), the glass (one InstancedMesh, every pane registered with D06), the D03 structure
 * (columns → walkway sections → columns above; vault bays on the top columns), the colliders (one fixed body, built in
 * ctx.tasks slices), the props, the festive tree and the lockdown (shutters, strobes, sprinklers, wet floors).
 *
 * Frames: the root is a top-level group at the mall's LOCAL ground-floor centre, rotated by the mall yaw (core shifts
 * it with the floating origin); everything below it is MALL-LOCAL (gen.ts).
 */

const SEG_COL = 0, SEG_WALK = 1, SEG_BAY = 2;
const P_INTACT = 0, P_GONE = 1, P_FALL = 2, P_LAND = 3;

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _r = new THREE.Vector3();
const _u = new THREE.Vector3();
const _n = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _box = new THREE.Box3();
const _he = { x: 0, y: 0, z: 0 };
const _tr = { x: 0, y: 0, z: 0 };
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const _sceneP = new THREE.Vector3();
const _sceneV = new THREE.Vector3();
const _sceneN = new THREE.Vector3();
const _blastP = new THREE.Vector3();

interface Shutter {
  entrance: boolean;
  idx: number;
  inst: number;
  /** top centre (mall-local), along axis, outward normal, width, full drop */
  x: number;
  y: number;
  z: number;
  rx: number;
  rz: number;
  nx: number;
  nz: number;
  w: number;
  h: number;
  t0: number;
  drop: number;
  torn: boolean;
  col: number;
  prevOut: number;
}

export class Mall {
  readonly root = new THREE.Group();
  readonly m: MallLayout;
  private ctx: GameContext;
  private sound: MallSound;
  private phone: boolean;
  // meshes
  private shellMesh: THREE.Mesh | null = null;
  private shelvesMesh: THREE.Mesh | null = null;
  private lampsMesh: THREE.Mesh | null = null;
  private waterMesh: THREE.Mesh | null = null;
  private atlas: THREE.CanvasTexture | null = null;
  movers!: THREE.BatchedMesh;
  private moverGeos: THREE.BufferGeometry[] = [];
  paneMesh!: THREE.InstancedMesh;
  private shafts!: THREE.InstancedMesh;
  private shaftMat!: THREE.MeshBasicMaterial;
  private sprinkler: THREE.Points | null = null;
  props!: Props;
  tree: Tree | null = null;
  private treeInst = -1;
  private carInst = -1;
  private carAngle = 0;
  private animals: number[] = [];
  // panes
  panes: PaneSpec[] = [];
  private paneState!: Uint8Array;
  private paneCol!: Float64Array;
  private paneFx!: Float32Array;
  private paneWave!: Float32Array;
  private nFall = 0;
  private waveN = 0;
  private doorOpen!: Float32Array;
  private groups: { g: GlassPaneGroup; idx: number[] }[] = [];
  broken = 0;
  // structure
  private nc: number;
  private nSeg = 0;
  private segKind!: Uint8Array;
  private segF!: Uint8Array;
  private segSide!: Uint8Array;
  private segK!: Uint8Array;
  private segInst!: Int32Array;
  private segPost: THREE.Matrix4[] = [];
  private segRest: THREE.Matrix4[] = [];
  private segCols: number[][] = [];
  private walkUp!: Uint8Array;
  bayDown!: Uint8Array;
  handle: StructureHandle | null = null;
  private bayPanes: number[][] = [];
  private walkPanes: number[][] = [];
  // physics
  private body: RAPIER_T.RigidBody | null = null;
  private jobs: ColBox[] = [];
  private jobStep = 0;
  private colJob = false;
  collidersOn = false;
  private trunkCol = -1;
  // lockdown
  private shutters: Shutter[] = [];
  lockOn = false;
  lockT = 0;
  private wetOn = false;
  escapes = 0;
  // player (mall-local)
  px = 0;
  py = 0;
  pz = 0;
  private vx = 0;
  private vy = 0;
  private vz = 0;
  private hasPrev = false;
  private prevX = 0;
  private prevY = 0;
  private prevZ = 0;
  inside = false;
  dist = 1e9;
  private carTop = 1.5;
  private lastHit = new Float32Array(4);
  private burstTok = 0;
  private sparkT = 0;
  private geyserT = 0;
  private drops: { i: number; t: number }[] = [];
  private bayDropQ: { b: number; t: number }[] = [];
  private time = 0;
  readonly walkFn: (f: number, s: number, k: number) => boolean;
  private surf: PropsSurface;

  constructor(ctx: GameContext, m: MallLayout, sound: MallSound) {
    this.ctx = ctx;
    this.m = m;
    this.sound = sound;
    this.phone = !!ctx.quality.isMobile;
    this.nc = m.cols.length;
    this.walkFn = (f, s, k) => this.walkAlive(f, s, k);
    this.surf = {
      ground: (x, z, y) => surfaceBelow(this.m, x, z, y, this.walkFn),
      wall: (x0, z0, x, z, y) => this.crossesWall(x0, z0, x, z, y),
    };
    this.root.name = `mall-${m.id}`;
    this.root.userData.owner = 'mall';
  }

  // ─────────────────────────────── frames ───────────────────────────────
  /** mall-local → scene LOCAL (into out). */
  toScene(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const c = Math.cos(this.m.yaw), s = Math.sin(this.m.yaw);
    const rp = this.root.position;
    return out.set(rp.x + x * c + z * s, rp.y + y, rp.z - x * s + z * c);
  }
  /** mall-local direction → scene. */
  dirToScene(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const c = Math.cos(this.m.yaw), s = Math.sin(this.m.yaw);
    return out.set(x * c + z * s, y, -x * s + z * c);
  }
  /** scene LOCAL → mall-local (into out). */
  toMall(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const c = Math.cos(this.m.yaw), s = Math.sin(this.m.yaw);
    const rp = this.root.position;
    const dx = p.x - rp.x, dz = p.z - rp.z;
    return out.set(dx * c - dz * s, p.y - rp.y, dx * s + dz * c);
  }

  walkAlive(f: number, s: number, k: number): boolean {
    if (f < 1 || f >= this.m.floors) return true;
    return this.walkUp[((f - 1) * 2 + s) * this.nc + k] === 1;
  }

  // ─────────────────────────────── build ───────────────────────────────
  /** Build at once (the flagship, behind the loading bar). */
  build(): void {
    const g = this.buildSteps();
    while (!g.next().done) {
      /* run to the end */
    }
  }

  /** Sliced build (highway malls through the S01 streamer): yields between the heavy steps. */
  *buildSteps(): Generator<void, void, void> {
    const ctx = this.ctx, m = this.m;
    const off = ctx.origin.offset;
    this.root.position.set(m.ax - off.x, m.ay, m.az - off.z);
    this.root.rotation.y = m.yaw;
    this.root.updateMatrixWorld(true);
    // in the scene from the first slice: core shifts it if the origin moves while the build is still running
    ctx.engine.scene.add(this.root);
    const so = buildShell(m, this.phone);
    yield;
    if (m.lot) this.buildLot(so.shell, so.cols);
    // shell (one mesh), shelves, lamps + signs, water
    const shellGeo = so.shell.build();
    const sm = new THREE.Mesh(shellGeo, shellMaterial());
    sm.castShadow = true;
    sm.receiveShadow = true;
    sm.name = 'mall-shell';
    this.root.add(sm);
    this.shellMesh = sm;
    if (so.shelves.pos.length) {
      const sh = new THREE.Mesh(so.shelves.build(), shellMaterial());
      sh.receiveShadow = true;
      sh.name = 'mall-shelves';
      this.root.add(sh);
      this.shelvesMesh = sh;
    }
    this.atlas = makeAtlas(m, this.phone);
    if (this.atlas) {
      const lm = new THREE.Mesh(so.lamps.build(), lampMaterial(this.atlas));
      lm.name = 'mall-lamps';
      this.root.add(lm);
      this.lampsMesh = lm;
    }
    const wm = new THREE.Mesh(so.water.build(), waterMaterial());
    wm.name = 'mall-water';
    this.root.add(wm);
    this.waterMesh = wm;
    this.jobs = so.cols;
    yield;

    // panes: shell panes + walkway rails + vault (with their D03 segments, below)
    this.panes = so.panes;
    this.buildSegments();
    this.buildPanes();
    yield;
    this.buildMovers();
    this.buildShafts();
    yield;
    this.buildProps();
    this.buildSprinklers();
    yield;
    this.register();
    this.registerGlass();
    this.ensureColliders();
    const mats: Parameters<typeof warmMaterials>[1] = [
      { material: shellMaterial() },
      { material: shellMaterial(), geometry: shellGeo },
      { material: glassMaterial(), instanced: 'color' },
      { material: this.shaftMat, instanced: 'color' },
      { material: waterMaterial() },
    ];
    if (this.lampsMesh) mats.push({ material: this.lampsMesh.material as THREE.Material, geometry: this.lampsMesh.geometry });
    if (this.sprinkler) mats.push({ material: this.sprinkler.material as THREE.Material, points: true, geometry: this.sprinkler.geometry });
    warmMaterials(ctx, mats);
  }

  private buildSegments(): void {
    const m = this.m, F = m.floors, nc = this.nc;
    const nCol = F * 2 * nc, nWalk = (F - 1) * 2 * nc;
    this.nSeg = nCol + nWalk + m.bays;
    const N = this.nSeg;
    this.segKind = new Uint8Array(N);
    this.segF = new Uint8Array(N);
    this.segSide = new Uint8Array(N);
    this.segK = new Uint8Array(N);
    this.segInst = new Int32Array(N).fill(-1);
    this.walkUp = new Uint8Array(nWalk).fill(1);
    this.bayDown = new Uint8Array(m.bays);
    const h = m.FH - m.slab;
    let i = 0;
    for (let f = 0; f < F; f++)
      for (let s = 0; s < 2; s++)
        for (let k = 0; k < nc; k++, i++) {
          this.segKind[i] = SEG_COL;
          this.segF[i] = f;
          this.segSide[i] = s;
          this.segK[i] = k;
          this.segRest.push(new THREE.Matrix4().makeTranslation((s ? 1 : -1) * m.aw, f * m.FH + h / 2, m.cols[k]));
          this.segPost.push(new THREE.Matrix4());
          this.segCols.push([]);
        }
    for (let f = 1; f < F; f++)
      for (let s = 0; s < 2; s++)
        for (let k = 0; k < nc; k++, i++) {
          this.segKind[i] = SEG_WALK;
          this.segF[i] = f;
          this.segSide[i] = s;
          this.segK[i] = k;
          const [z0, z1] = sectionRange(m, k);
          this.segRest.push(new THREE.Matrix4().makeTranslation((s ? 1 : -1) * (m.aw + m.walk / 2), f * m.FH - m.slab / 2, (z0 + z1) / 2));
          this.segPost.push(new THREE.Matrix4().makeScale(1, 1, z1 - z0));
          this.segCols.push([]);
          const list: number[] = [];
          const before = this.panes.length;
          walkRailPanes(m, f, s ? 1 : -1, k, i, this.panes);
          for (let p = before; p < this.panes.length; p++) list.push(p);
          this.walkPanes.push(list);
        }
    const bl = (2 * m.al) / m.bays;
    for (let b = 0; b < m.bays; b++, i++) {
      this.segKind[i] = SEG_BAY;
      this.segK[i] = b;
      const zc = -m.al + bl * (b + 0.5);
      this.segRest.push(new THREE.Matrix4().makeTranslation(0, F * m.FH + m.vaultH / 2, zc));
      this.segPost.push(new THREE.Matrix4().makeTranslation(0, -m.vaultH / 2, 0));
      this.segCols.push([]);
      const before = this.panes.length;
      vaultPanes(m, b, i, this.panes);
      const list: number[] = [];
      for (let p = before; p < this.panes.length; p++) list.push(p);
      this.bayPanes.push(list);
    }
  }

  private paneMatrix(i: number, out: THREE.Matrix4): THREE.Matrix4 {
    const p = this.panes[i];
    let cx = p.cx, cz = p.cz;
    if (p.kind === 2 && p.door >= 0) {
      const o = this.doorOpen[p.door] * (p.w + 0.1) * p.slide;
      cx += p.rx * o;
      cz += p.rz * o;
    }
    _r.set(p.rx, p.ry, p.rz).multiplyScalar(p.w);
    _u.set(p.ux, p.uy, p.uz).multiplyScalar(p.h);
    _n.set(p.nx, p.ny, p.nz);
    out.makeBasis(_r, _u, _n);
    out.elements[12] = cx;
    out.elements[13] = p.cy;
    out.elements[14] = cz;
    return out;
  }

  private buildPanes(): void {
    const n = this.panes.length;
    this.paneState = new Uint8Array(n);
    this.paneCol = new Float64Array(n).fill(NaN);
    this.paneFx = new Float32Array(n * 12);
    this.paneWave = new Float32Array(n).fill(Infinity);
    this.doorOpen = new Float32Array(this.m.doors.length);
    const im = new THREE.InstancedMesh(unitQuad(), glassMaterial(), n);
    im.name = 'mall-glass';
    im.frustumCulled = false;
    im.renderOrder = 2;
    for (let i = 0; i < n; i++) {
      im.setMatrixAt(i, this.paneMatrix(i, _m));
      im.setColorAt(i, _c.setHex(this.panes[i].color));
    }
    this.paneMesh = im;
    this.root.add(im);
    // pane colliders (solid fronts / rails / bridge sides) join the collider jobs
    for (let i = 0; i < n; i++) {
      const p = this.panes[i];
      if (!p.solid) continue;
      const yaw = Math.atan2(-p.rz, p.rx);
      this.jobs.push({ x: p.cx, y: p.cy, z: p.cz, hx: p.w / 2, hy: p.h / 2, hz: p.kind === 1 || p.kind === 4 ? 0.08 : 0.06, pitch: 0, yaw, seg: p.seg, pane: i, kind: 'glass' });
    }
  }

  private buildMovers(): void {
    const m = this.m;
    const geos = [columnGeo(m), walkGeo(m, -1), walkGeo(m, 1), bayGeo(m), shutterGeo(), treeGeo(), carouselGeo(m.carousel?.r ?? 5)].map((g) => g.build());
    this.moverGeos = geos;
    let verts = 0;
    for (const g of geos) verts += g.getAttribute('position').count;
    const nShut = m.doors.length + m.shops.length;
    const b = new THREE.BatchedMesh(this.nSeg + nShut + 4, verts + 16, 0, shellMaterial());
    b.name = 'mall-movers';
    b.frustumCulled = false;
    b.perObjectFrustumCulled = true;
    b.sortObjects = false;
    b.castShadow = true;
    b.receiveShadow = true;
    b.userData.warmup = true;
    const id = geos.map((g) => b.addGeometry(g));
    const [gCol, gWL, gWR, gBay, gShut, gTree, gCar] = id;
    for (let i = 0; i < this.nSeg; i++) {
      const k = this.segKind[i];
      const gi = k === SEG_COL ? gCol : k === SEG_WALK ? (this.segSide[i] ? gWR : gWL) : gBay;
      const inst = b.addInstance(gi);
      this.segInst[i] = inst;
      b.setMatrixAt(inst, _m.multiplyMatrices(this.segRest[i], this.segPost[i]));
    }
    // shutters: entrances (doors) then shops
    m.doors.forEach((d, di) => {
      const rx = d.nx !== 0 ? 0 : 1, rz = d.nx !== 0 ? 1 : 0;
      const inst = b.addInstance(gShut);
      b.setVisibleAt(inst, false);
      this.shutters.push({ entrance: true, idx: di, inst, x: d.cx - d.nx * 0.9, y: d.f * m.FH + d.h, z: d.cz - d.nz * 0.9, rx, rz, nx: d.nx, nz: d.nz, w: d.w + 0.3, h: d.h, t0: 0, drop: 0, torn: false, col: -1, prevOut: -1 });
    });
    m.shops.forEach((s, si) => {
      const rx = s.nx !== 0 ? 0 : 1, rz = s.nx !== 0 ? 1 : 0;
      const inst = b.addInstance(gShut);
      b.setVisibleAt(inst, false);
      this.shutters.push({ entrance: false, idx: si, inst, x: s.cx + s.nx * 0.2, y: s.f * m.FH + 4.4, z: s.cz + s.nz * 0.2, rx, rz, nx: s.nx, nz: s.nz, w: s.w, h: 4.4, t0: 0, drop: 0, torn: false, col: -1, prevOut: -1 });
    });
    if (m.tree) {
      this.treeInst = b.addInstance(gTree);
    }
    if (m.carousel) {
      this.carInst = b.addInstance(gCar);
      b.setMatrixAt(this.carInst, _m.makeTranslation(0, 0, m.carousel.z));
    }
    this.movers = b;
    this.root.add(b);
    if (m.tree) {
      const host: TreeHost = {
        m,
        walkAlive: (f, s, k) => this.walkAlive(f, s, k),
        setTreeMatrix: (mm) => this.movers.setMatrixAt(this.treeInst, mm),
        vaultHit: (x, y, z) => this.vaultHit(x, y, z),
        treeImpact: (x, y, z, sp) => this.treeImpact(x, y, z, sp),
        baubleBurst: (x, y, z, col) => this.baubleBurst(x, y, z, col),
        trunkCollider: (on) => this.setColliderOn(this.trunkCol, on),
      };
      const nb = this.phone ? MALL.baubles.phone : MALL.baubles.desktop;
      this.tree = new Tree(host, this.root, nb, m.seed);
      this.jobs.push({ x: m.tree.x, y: 6, z: m.tree.z, hx: 0.9, hy: 6, hz: 0.9, pitch: 0, cyl: true, seg: -2, pane: -1, kind: 'misc' });
    }
    if (m.carousel) {
      this.jobs.push({ x: 0, y: 0.22, z: m.carousel.z, hx: m.carousel.r, hy: 0.23, hz: m.carousel.r, pitch: 0, cyl: true, seg: -1, pane: -1, kind: 'misc' });
      this.jobs.push({ x: 0, y: 2.6, z: m.carousel.z, hx: 0.45, hy: 2.4, hz: 0.45, pitch: 0, cyl: true, seg: -1, pane: -1, kind: 'misc' });
    }
    // D03 segment colliders: columns (cylinders), walkway sections (slabs)
    for (let i = 0; i < this.nSeg; i++) {
      const k = this.segKind[i];
      const e = this.segRest[i].elements;
      if (k === SEG_COL) this.jobs.push({ x: e[12], y: e[13], z: e[14], hx: 0.62, hy: (m.FH - m.slab) / 2, hz: 0.62, pitch: 0, cyl: true, seg: i, pane: -1, kind: 'col' });
      else if (k === SEG_WALK) {
        const [z0, z1] = sectionRange(m, this.segK[i]);
        this.jobs.push({ x: e[12], y: e[13], z: e[14], hx: m.walk / 2, hy: m.slab / 2, hz: (z1 - z0) / 2, pitch: 0, seg: i, pane: -1, kind: 'slab' });
      }
    }
    // entrance shutter colliders (disabled until a lockdown)
    this.shutters.forEach((s, si) => {
      if (!s.entrance) return;
      this.jobs.push({ x: s.x, y: s.y - 0.5, z: s.z, hx: s.w / 2, hy: 0.05, hz: 0.12, pitch: 0, yaw: s.rx ? 0 : -Math.PI / 2, seg: -3 - si, pane: -1, kind: 'wall' });
    });
  }

  private buildShafts(): void {
    const m = this.m;
    // vertical gradient alpha (bright at the vault, gone at the floor)
    const data = new Uint8Array(4 * 64);
    for (let i = 0; i < 64; i++) {
      const a = Math.round(255 * Math.pow(i / 63, 1.6));
      data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = a;
      data[i * 4 + 3] = 255;
    }
    const tex = new THREE.DataTexture(data, 1, 64);
    tex.needsUpdate = true;
    const mat = new THREE.MeshBasicMaterial({ color: 0xfff1dc, alphaMap: tex, transparent: true, opacity: 0.22, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false });
    mat.name = 'mall.shafts';
    this.shaftMat = mat;
    const im = new THREE.InstancedMesh(unitQuad(), mat, m.bays);
    im.name = 'mall-shafts';
    im.frustumCulled = false;
    im.renderOrder = 3;
    this.shafts = im;
    for (let b = 0; b < m.bays; b++) this.poseShaft(b);
    this.root.add(im);
  }

  private poseShaft(b: number): void {
    const m = this.m;
    const bl = (2 * m.al) / m.bays;
    const H = m.floors * m.FH + m.vaultH;
    const zc = -m.al + bl * (b + 0.5);
    const down = this.bayDown[b] === 1;
    _e.set(0.32, 0.25 * Math.sin(b * 1.7), 0.18 * Math.cos(b * 2.3));
    _q.setFromEuler(_e);
    _v.set(Math.sin(b * 3.1) * 2, H / 2 - 0.5, zc + 2.5);
    _s.set(bl * (down ? 0.85 : 0.5), H + 2, 1);
    this.shafts.setMatrixAt(b, _m.compose(_v, _q, _s));
    this.shafts.setColorAt(b, _c.setScalar(down ? 1 : 0.32));
    this.shafts.instanceMatrix.needsUpdate = true;
    if (this.shafts.instanceColor) this.shafts.instanceColor.needsUpdate = true;
  }

  private buildProps(): void {
    const m = this.m, ph = this.phone;
    const cap = 1500 + (m.lot ? m.lotCars : 0);
    const P = new Props(this.root, cap, this.surf);
    this.props = P;
    const step = ph ? 2 : 1;
    // food court (+z end): tables + chairs in both side zones and off the centre lane
    if (m.foodCourt) {
      const z0 = m.al + 3, z1 = m.hz - 6.5;
      let n = 0;
      for (const s of [-1, 1])
        for (let x = m.aw + 2.5; x < m.hx - 2.5; x += 3.6)
          for (let z = z0; z < z1; z += 3.6) {
            if (n++ % step) continue;
            const tx = s * x;
            P.add('table', tx, 0, z, 0);
            for (let c = 0; c < 4; c++) {
              const a = (c / 4) * Math.PI * 2 + 0.4;
              P.add('chair', tx + Math.sin(a) * 1.0, 0, z + Math.cos(a) * 1.0, a + Math.PI);
            }
          }
      for (const s of [-1, 1])
        for (let z = z0 + 2; z < z1; z += 4.2) {
          if (n++ % step) continue;
          const tx = s * (m.aw - 3.5);
          P.add('table', tx, 0, z, 0);
          for (let c = 0; c < 4; c++) {
            const a = (c / 4) * Math.PI * 2;
            P.add('chair', tx + Math.sin(a) * 1.0, 0, z + Math.cos(a) * 1.0, a + Math.PI);
          }
        }
    }
    // anchor store (−z end): racks in rows, mannequins on the platforms and along the aisles
    if (m.anchor) {
      const z0 = -m.hz + 3, z1 = -m.al - 3;
      const RACK = [0xff7a6b, 0x5cc8d6, 0xffe39a, 0xb8a6e8, 0x9ee0c8, 0xf28fb0, 0xffffff];
      let n = 0;
      for (const s of [-1, 1])
        for (let x = m.aw + 2; x < m.hx - 2; x += 2.3)
          for (let z = z0; z < z1; z += 1.45) {
            const front = m.aw + m.walk;
            if ((Math.abs(x - (front + 6)) < 3.9 || Math.abs(x - (front + 16)) < 3.9) && Math.abs(z + m.al + 15) < 3.9) continue;
            if (n++ % (step * 1) || (ph && n % 3 === 0)) continue;
            P.add('rack', s * x, 0, z, Math.PI / 2, RACK[n % RACK.length]);
          }
      for (const s of [-1, 1])
        for (const px of [m.aw + m.walk + 6, m.aw + m.walk + 16]) {
          const cx = s * px;
          const cz = -(m.al + 15);
          for (let k = 0; k < 5; k++) {
            const a = (k / 5) * Math.PI * 2;
            P.add('mannequin', cx + Math.cos(a) * 1.9, 0.35, cz + Math.sin(a) * 1.9, -a);
          }
        }
      for (let k = 0; k < (ph ? 20 : 60); k++) {
        const s = k % 2 ? 1 : -1;
        P.add('mannequin', s * (m.aw - 1.2), 0, -m.hz + 4 + (k >> 1) * 0.9, s > 0 ? -Math.PI / 2 : Math.PI / 2);
      }
    }
    // shopping carts in lot corrals along both long sides (outside the ramps)
    {
      const per = ph ? 6 : 10;
      const total = Math.min(MALL.carts, ph ? 120 : m.kind === 'flagship' ? 300 : 120);
      const corrals = Math.ceil(total / per);
      const half = Math.ceil(corrals / 2);
      const x = Math.min(m.lotHX - 3, m.hx + 12);
      let left = total;
      for (let c = 0; c < corrals && left > 0; c++) {
        const s = c % 2 ? 1 : -1;
        const j = c >> 1;
        const z = -m.hz + 10 + ((2 * m.hz - 20) * (j + 0.5)) / half;
        for (let k = 0; k < per && left > 0; k++, left--) P.add('cart', s * x, -0.1, z - per * 0.2 + k * 0.4, 0);
      }
    }
    // highway malls: the lot full of parked cars (bays 2.6 m, double rows, seeded fill)
    if (m.lot && m.lotCars > 0) {
      const L = m.lot;
      const CAR = [0xd94f5c, 0x3a86ff, 0xf2f2ee, 0x2b2d33, 0x9aa1ab, 0xffd166, 0x2f7d4a, 0xff8f73, 0x5cc8d6, 0x6b4a33];
      const want = ph ? Math.min(300, m.lotCars) : m.lotCars;
      let slots = 0;
      for (let x = m.hx + 14; x + 10 < L.x1 - 4; x += 17) for (let z = L.z0 + 6 + 1.3; z <= L.z1 - 6; z += 2.6) slots += 2;
      const p = Math.min(1, want / Math.max(1, slots));
      let k = 0, placed = 0;
      for (let x = m.hx + 14; x + 10 < L.x1 - 4; x += 17)
        for (let z = L.z0 + 6 + 1.3; z <= L.z1 - 6; z += 2.6)
          for (const side of [0, 1]) {
            k++;
            if (placed >= want || hash01(m.seed, k) > p) continue;
            const cx = x + (side ? 7.6 : 2.4);
            const H = m.lotHole;
            if (H && Math.abs(cx - H.x) < H.hx && Math.abs(z - H.z) < H.hz) continue;
            P.add('lotcar', cx, -0.1, z, side ? -Math.PI / 2 : Math.PI / 2, CAR[(hash01(m.seed, k + 7777) * CAR.length) | 0]);
            placed++;
          }
    }
    // carousel animals (mounted)
    if (m.carousel) {
      const COL = [0xffffff, 0xffd166, 0xffb38a, 0x9ee0c8, 0xb8a6e8, 0x5cc8d6];
      for (let i = 0; i < 24; i++) this.animals.push(P.add('animal', 0, 0.45, m.carousel.z, 0, COL[i % COL.length], true));
      this.poseCarousel();
    }
  }

  private buildSprinklers(): void {
    const m = this.m;
    const n = this.phone ? 1200 : 3600;
    const pos = new Float32Array(n * 3);
    const aH = new Float32Array(n);
    const aS = new Float32Array(n);
    let s = (m.seed >>> 0) | 1;
    const rnd = (): number => {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      return ((s >>> 0) % 100000) / 100000;
    };
    for (let i = 0; i < n; i++) {
      const f = Math.floor(rnd() * m.floors);
      pos[i * 3] = (rnd() * 2 - 1) * (m.hx - 1);
      pos[i * 3 + 2] = (rnd() * 2 - 1) * (m.hz - 1);
      const inAtrium = Math.abs(pos[i * 3]) < m.aw && Math.abs(pos[i * 3 + 2]) < m.al;
      const top = inAtrium ? m.floors * m.FH - 0.2 : (f + 1) * m.FH - m.slab - 0.1;
      const bot = inAtrium ? 0 : f * m.FH;
      pos[i * 3 + 1] = top;
      aH[i] = top - bot;
      aS[i] = rnd();
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aH', new THREE.BufferAttribute(aH, 1));
    g.setAttribute('aSeed', new THREE.BufferAttribute(aS, 1));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), Math.max(m.hx, m.hz) + 20);
    const mat = new THREE.PointsMaterial({ color: 0xd8efff, size: 0.09, transparent: true, opacity: 0.7, depthWrite: false });
    mat.name = 'mall.sprinkler';
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uMallTime = CUT.uMallTime;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nuniform float uMallTime;\nattribute float aH;\nattribute float aSeed;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed.y -= mod( uMallTime * 7.5 + aSeed * aH, aH );');
    };
    mat.customProgramCacheKey = () => 'mall.sprinkler';
    const p = new THREE.Points(g, mat);
    p.name = 'mall-sprinklers';
    p.visible = false;
    p.frustumCulled = false;
    this.sprinkler = p;
    this.root.add(p);
  }

  /** Highway malls: the paved lot (slab + bay lines + light poles) into the shell, one collider slab. */
  private buildLot(g: GB, cols: ColBox[]): void {
    const L = this.m.lot;
    if (!L) return;
    const m = this.m;
    boxMM(g, L.x0, -0.5, L.z0, L.x1, -0.1, L.z1, 0x6d6f76, 0x55585f);
    cols.push({ x: (L.x0 + L.x1) / 2, y: -0.3, z: (L.z0 + L.z1) / 2, hx: (L.x1 - L.x0) / 2, hy: 0.2, hz: (L.z1 - L.z0) / 2, pitch: 0, seg: -1, pane: -1, kind: 'slab' });
    const x0 = m.hx + 14;
    for (let x = x0; x + 10 < L.x1 - 4; x += 17) {
      for (const rx of [x, x + 10]) boxMM(g, rx - 0.08, -0.1, L.z0 + 6, rx + 0.08, -0.09, L.z1 - 6, 0xf2f2ee);
      if (!this.phone) for (let z = L.z0 + 6; z <= L.z1 - 6; z += 2.6) boxMM(g, x, -0.1, z - 0.06, x + 10, -0.09, z + 0.06, 0xf2f2ee);
      // a light pole every other aisle
      if (((x - x0) / 17) % 2 === 0) for (let z = L.z0 + 20; z < L.z1 - 10; z += 40) {
        boxMM(g, x + 13.3, -0.1, z - 0.15, x + 13.7, 9, z + 0.15, 0x9aa1ab);
        boxMM(g, x + 12.2, 9, z - 0.4, x + 14.8, 9.3, z + 0.4, 0x3b404b);
      }
    }
  }

  // ─────────────────────────────── D03 ───────────────────────────────
  private register(): void {
    const col = this.ctx.collapse;
    if (!col) return;
    const m = this.m, nc = this.nc, F = m.floors;
    const segs: SegmentDef[] = [];
    const links: LinkDef[] = [];
    const write = (i: number, mm: THREE.Matrix4 | null): void => this.write(i, mm);
    _q.setFromAxisAngle(_v.set(0, 1, 0), m.yaw);
    const h = m.FH - m.slab;
    const bl = (2 * m.al) / m.bays;
    for (let i = 0; i < this.nSeg; i++) {
      const e = this.segRest[i].elements;
      const c = this.toScene(e[12], e[13], e[14], new THREE.Vector3());
      const k = this.segKind[i];
      let half: THREE.Vector3, mass: number, hp: number;
      if (k === SEG_COL) {
        half = new THREE.Vector3(0.6, h / 2, 0.6);
        mass = 3.2e4;
        hp = MALL.colHp;
      } else if (k === SEG_WALK) {
        const [z0, z1] = sectionRange(m, this.segK[i]);
        half = new THREE.Vector3(m.walk / 2, m.slab / 2, (z1 - z0) / 2);
        mass = 1.4e5;
        hp = MALL.slabHp;
      } else {
        half = new THREE.Vector3(m.aw, m.vaultH / 2, bl / 2);
        mass = 6e4;
        hp = MALL.bayHp;
      }
      segs.push({ center: c, half, quat: _q.clone(), mass, hp, material: k === SEG_BAY ? 'metal' : 'concrete', write });
    }
    const colIdx = (f: number, s: number, k: number): number => (f * 2 + s) * nc + k;
    const walkIdx = (f: number, s: number, k: number): number => F * 2 * nc + ((f - 1) * 2 + s) * nc + k;
    for (let s = 0; s < 2; s++)
      for (let k = 0; k < nc; k++) {
        links.push({ a: -1, b: colIdx(0, s, k), strength: 1 });
        for (let f = 1; f < F; f++) {
          links.push({ a: colIdx(f - 1, s, k), b: walkIdx(f, s, k), strength: 0.6 });
          links.push({ a: -1, b: walkIdx(f, s, k), strength: 0.4 });
          links.push({ a: walkIdx(f, s, k), b: colIdx(f, s, k), strength: 1 });
        }
      }
    const B0 = F * 2 * nc + (F - 1) * 2 * nc;
    for (let b = 0; b < m.bays; b++) {
      const zc = -m.al + bl * (b + 0.5);
      // the two columns nearest the bay centre on each side carry it (0.25 each)
      const order = m.cols.map((z, k) => [Math.abs(z - zc), k]).sort((p, q) => p[0] - q[0]);
      for (let s = 0; s < 2; s++) for (let j = 0; j < 2; j++) links.push({ a: colIdx(F - 1, s, order[j][1]), b: B0 + b, strength: 0.25 });
    }
    try {
      this.handle = col.register({
        name: m.name, kind: 'building', segments: segs, links, mode: 'kinematic', stageDelay: [0.15, 0.7],
        color: 0xe8e0d2, debrisLook: 'concrete', group: `mall:${m.id}`, riders: true,
        onFall: (members) => this.onFall(members),
        onLand: (p, e) => this.onLand(p, e),
        onRestore: () => this.onRestore(),
      });
    } catch (err) {
      reportError('[mall] D03 register failed', err);
    }
  }

  private write(i: number, mm: THREE.Matrix4 | null): void {
    const inst = this.segInst[i];
    if (inst < 0) return;
    if (!mm) {
      this.movers.setVisibleAt(inst, false);
      return;
    }
    this.movers.setVisibleAt(inst, true);
    _inv.compose(this.root.position, this.root.quaternion, _s.set(1, 1, 1)).invert();
    _m.multiplyMatrices(_inv, mm).multiply(this.segPost[i]);
    this.movers.setMatrixAt(inst, _m);
  }

  private onFall(members: number[]): void {
    let walk = 0, bay = 0;
    for (const i of members) {
      const k = this.segKind[i];
      if (k === SEG_WALK) {
        walk++;
        const f = this.segF[i], s = this.segSide[i], kk = this.segK[i];
        this.walkUp[((f - 1) * 2 + s) * this.nc + kk] = 0;
        for (const p of this.walkPanes[i - this.m.floors * 2 * this.nc] ?? []) this.breakPane(p, false);
      } else if (k === SEG_BAY) {
        bay++;
        this.startBayWave(this.segK[i]);
      }
    }
    if (walk || bay) {
      const e = this.segRest[members[0]].elements;
      this.ctx.fx.dust(this.toScene(e[12], e[13], e[14], _sceneP), 3, 0xd9d0c2);
      this.sound.crunch(_sceneP, 1);
    }
  }

  private onLand(p: THREE.Vector3, energy: number): void {
    this.ctx.fx.dust(p, Math.min(5, 1.5 + energy / 30), 0xd9d0c2);
    this.sound.crunch(p, Math.min(1, 0.4 + energy / 150));
    this.ctx.cameraRig.shake(Math.min(0.8, 0.2 + energy / 300), 0.6);
    this.toMall(p, _v);
    this.props.blast(_v.x, _v.y, _v.z, 9, 9);
  }

  private onRestore(): void {
    this.walkUp.fill(1);
    this.bayDown.fill(0);
    for (let b = 0; b < this.m.bays; b++) this.poseShaft(b);
    this.restorePanes();
  }

  // ─────────────────────────────── D06 glass ───────────────────────────────
  private registerGlass(): void {
    const glass = this.ctx.glass;
    if (!glass) return;
    const byKey = new Map<string, number[]>();
    this.panes.forEach((p, i) => {
      let l = byKey.get(p.group);
      if (!l) byKey.set(p.group, (l = []));
      l.push(i);
    });
    for (const [, idx] of byKey) {
      const defs: PaneDef[] = idx.map((i) => {
        const p = this.panes[i];
        return {
          center: this.toScene(p.cx, p.cy, p.cz, new THREE.Vector3()),
          normal: this.dirToScene(p.nx, p.ny, p.nz, new THREE.Vector3()),
          up: this.dirToScene(p.ux, p.uy, p.uz, new THREE.Vector3()),
          w: p.w,
          h: p.h,
        };
      });
      try {
        const g = glass.registerPanes({ panes: defs, tint: this.panes[idx[0]].color, render: false, owner: 'mall', onBreak: (gi) => this.breakPane(idx[gi], true) });
        this.groups.push({ g, idx });
      } catch (err) {
        reportError('[mall] glass register failed', err);
      }
    }
  }

  /** Break pane i (viaD06 = D06 already played its shards / sound). */
  breakPane(i: number, viaD06: boolean): void {
    if (this.paneState[i] !== P_INTACT) return;
    const p = this.panes[i];
    this.broken++;
    this.setColliderOn(this.paneCol[i], false);
    if (p.kind === 3) {
      // vault: the pane itself falls as a shard (analytic), settles, clears after shardLife
      this.paneState[i] = P_FALL;
      const o = i * 12;
      const F = this.paneFx;
      F[o] = p.cx;
      F[o + 1] = p.cy;
      F[o + 2] = p.cz;
      F[o + 3] = p.nx * 1.5 + (Math.random() - 0.5) * 2;
      F[o + 4] = -1 - Math.random() * 2;
      F[o + 5] = (Math.random() - 0.5) * 2;
      F[o + 6] = Math.random() - 0.5;
      F[o + 7] = Math.random() - 0.5;
      F[o + 8] = Math.random() - 0.5;
      F[o + 9] = 0;
      F[o + 10] = (Math.random() - 0.5) * 8;
      F[o + 11] = 0;
      this.nFall++;
      if (!viaD06) this.shardFx(p.cx, p.cy, p.cz, p.color, 1.2);
      return;
    }
    this.paneState[i] = P_GONE;
    this.paneMesh.setMatrixAt(i, ZERO);
    this.paneMesh.instanceMatrix.needsUpdate = true;
    if (!viaD06) this.shardFx(p.cx, p.cy, p.cz, p.color, Math.min(2, p.w * 0.5));
  }

  /** A rate-limited D06 shard burst (else cheap fx glass shards). Mall-local point. */
  private shardFx(x: number, y: number, z: number, tint: number, size: number): void {
    this.toScene(x, y, z, _sceneP);
    if (this.burstTok >= 1 && this.ctx.glass) {
      this.burstTok -= 1;
      this.ctx.glass.shardBurst(_sceneP, size, tint);
    } else this.ctx.fx.glassShards(_sceneP, 10);
  }

  private restorePanes(): void {
    for (const g of this.groups) g.g.restore();
    for (let i = 0; i < this.panes.length; i++) {
      this.paneState[i] = P_INTACT;
      this.paneWave[i] = Infinity;
      this.paneMesh.setMatrixAt(i, this.paneMatrix(i, _m));
      this.setColliderOn(this.paneCol[i], true);
    }
    this.paneMesh.instanceMatrix.needsUpdate = true;
    this.nFall = 0;
    this.waveN = 0;
    this.broken = 0;
  }

  /** The vault bay lets go: its panes break in a wave from the last hit (or the bay crown). */
  private startBayWave(b: number): void {
    const m = this.m;
    if (this.bayDown[b]) return;
    this.bayDown[b] = 1;
    this.poseShaft(b);
    const bl = (2 * m.al) / m.bays;
    let hx = 0, hy = m.floors * m.FH + m.vaultH, hz = -m.al + bl * (b + 0.5);
    if (this.lastHit[3] > this.time - 3) {
      hx = this.lastHit[0];
      hy = this.lastHit[1];
      hz = this.lastHit[2];
    }
    const sp = Math.max(5, MALL.waveSpeed);
    for (const i of this.bayPanes[b]) {
      if (this.paneState[i] !== P_INTACT) continue;
      const p = this.panes[i];
      const d = Math.sqrt((p.cx - hx) ** 2 + (p.cy - hy) ** 2 + (p.cz - hz) ** 2);
      const t = this.time + d / sp + Math.random() * 0.05;
      if (t < this.paneWave[i]) {
        if (this.paneWave[i] === Infinity) this.waveN++;
        this.paneWave[i] = t;
      }
    }
  }

  /** The tree / a plane brushes the barrel: panes within 2.5 m of (x, y, z) burst. */
  vaultHit(x: number, y: number, z: number): void {
    const m = this.m;
    const b0 = Math.max(0, Math.floor(((z - 3 + m.al) / (2 * m.al)) * m.bays));
    const b1 = Math.min(m.bays - 1, Math.floor(((z + 3 + m.al) / (2 * m.al)) * m.bays));
    for (let b = b0; b <= b1; b++)
      for (const i of this.bayPanes[b] ?? []) {
        if (this.paneState[i] !== P_INTACT) continue;
        const p = this.panes[i];
        if ((p.cx - x) ** 2 + (p.cy - y) ** 2 + (p.cz - z) ** 2 < 6.5) this.breakPane(i, false);
      }
  }

  /** Every vault bay goes, in a wave from one end (god item / command). */
  dropVault(fromEnd: number): string {
    const m = this.m;
    if (this.bayDropQ.length) return 'the vault is already coming down';
    for (let b = 0; b < m.bays; b++) {
      const bb = fromEnd > 0 ? m.bays - 1 - b : b;
      this.bayDropQ.push({ b: bb, t: this.time + b * ((2 * m.al) / m.bays / Math.max(5, MALL.waveSpeed)) * 1.6 });
    }
    return `💥 ${m.name}: the glass vault lets go bay by bay (${m.bays} bays, ${this.bayPanes.reduce((n, l) => n + l.length, 0)} panes) in a ${MALL.waveSpeed} m/s wave`;
  }

  private dropBay(b: number): void {
    const B0 = this.m.floors * 2 * this.nc + (this.m.floors - 1) * 2 * this.nc;
    const bl = (2 * this.m.al) / this.m.bays;
    this.lastHit[0] = 0;
    this.lastHit[1] = this.m.floors * this.m.FH + this.m.vaultH;
    this.lastHit[2] = -this.m.al + bl * (b + 0.5);
    this.lastHit[3] = this.time;
    if (this.handle && this.handle.alive(B0 + b)) this.handle.breakSegment(B0 + b);
    else this.startBayWave(b);
    if (!this.handle) {
      const inst = this.segInst[B0 + b];
      if (inst >= 0) this.movers.setVisibleAt(inst, false);
    }
  }

  // ─────────────────────────────── colliders ───────────────────────────────
  private ensureColliders(): void {
    if (this.collidersOn || this.colJob) return;
    const w = this.ctx.physics.world;
    if (!w) return;
    try {
      const rp = this.root.position;
      _q.setFromAxisAngle(_v.set(0, 1, 0), this.m.yaw);
      this.body = w.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(rp.x, rp.y, rp.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
    } catch (err) {
      reportError('[mall] collider body failed', err);
      return;
    }
    this.colJob = true;
    this.jobStep = 0;
    this.ctx.tasks.enqueue(`mall.${this.m.id}`, () => {
      if (!this.colJob) return true;
      for (let n = 0; n < 24 && this.jobStep < this.jobs.length; n++, this.jobStep++) {
        try {
          this.makeCollider(this.jobs[this.jobStep]);
        } catch (err) {
          reportError('[mall] collider failed', err);
        }
      }
      if (this.jobStep < this.jobs.length) return false;
      this.colJob = false;
      this.collidersOn = true;
      const h = this.handle;
      if (h?.bindColliders) for (let i = 0; i < this.nSeg; i++) if (this.segCols[i].length) h.bindColliders(i, this.segCols[i]);
      return true;
    }, 1);
  }

  private makeCollider(j: ColBox): void {
    const w = this.ctx.physics.world;
    if (!w || !this.body) return;
    _e.set(j.pitch, j.yaw ?? 0, 0, 'YXZ');
    _q.setFromEuler(_e);
    const desc = j.cyl ? RAPIER.ColliderDesc.cylinder(j.hy, j.hx) : RAPIER.ColliderDesc.cuboid(j.hx, j.hy, j.hz);
    desc.setTranslation(j.x, j.y, j.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(j.kind === 'glass' ? 0.4 : 0.85).setCollisionGroups(groups(G.WORLD, G.ALL));
    const c = w.createCollider(desc, this.body);
    const mat = j.kind === 'glass' ? 'glass' : j.kind === 'rail' || j.kind === 'esc' ? 'metal' : 'concrete';
    this.ctx.physics.tag(c, { kind: 'building', material: mat, data: { mall: this.m.id, part: j.kind, seg: j.seg, pane: j.pane } });
    if (j.seg >= 0) this.segCols[j.seg].push(c.handle);
    if (j.pane >= 0) {
      this.paneCol[j.pane] = c.handle;
      if (this.paneState[j.pane] !== P_INTACT) c.setEnabled(false);
    }
    if (j.seg === -2) this.trunkCol = c.handle;
    if (j.seg <= -3) {
      const s = this.shutters[-3 - j.seg];
      if (s) {
        s.col = c.handle;
        c.setEnabled(false);
      }
    }
  }

  private collider(h: number): RAPIER_T.Collider | null {
    const w = this.ctx.physics.world;
    if (!w || !(h === h) || h < 0) return null;
    return w.getCollider(h) ?? null;
  }

  private setColliderOn(h: number, on: boolean): void {
    const c = this.collider(h);
    if (c && c.isEnabled() !== on) c.setEnabled(on);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** Player state in mall-local (called by the system every frame before update). */
  track(focus: THREE.Vector3 | null, vel: THREE.Vector3 | null, dt: number): void {
    if (!focus) {
      this.hasPrev = false;
      this.dist = 1e9;
      this.inside = false;
      return;
    }
    this.toMall(focus, _v);
    this.px = _v.x;
    this.py = _v.y;
    this.pz = _v.z;
    if (vel) {
      const c = Math.cos(this.m.yaw), s = Math.sin(this.m.yaw);
      this.vx = vel.x * c - vel.z * s;
      this.vy = vel.y;
      this.vz = vel.x * s + vel.z * c;
    } else if (this.hasPrev && dt > 1e-4) {
      const dx = this.px - this.prevX, dy = this.py - this.prevY, dz = this.pz - this.prevZ;
      if (dx * dx + dy * dy + dz * dz > 900) {
        this.vx = this.vy = this.vz = 0;
      } else {
        this.vx = dx / dt;
        this.vy = dy / dt;
        this.vz = dz / dt;
      }
    }
    this.prevX = this.px;
    this.prevY = this.py;
    this.prevZ = this.pz;
    this.hasPrev = true;
    const m = this.m;
    const ox = Math.max(0, Math.abs(this.px) - m.hx), oz = Math.max(0, Math.abs(this.pz) - m.hz);
    this.dist = Math.sqrt(ox * ox + oz * oz);
    this.inside = this.dist === 0 && this.py > -2 && this.py < m.floors * m.FH + 1;
  }

  update(dt: number, mode: string): void {
    const ctx = this.ctx, m = this.m;
    this.time += dt;
    if (!this.collidersOn && !this.colJob) this.ensureColliders();
    this.burstTok = Math.min(3, this.burstTok + dt * MALL.burstsPerS);
    const near = this.dist < 60;
    // shoppers within ~450 m (+150 hysteresis)
    if (!this.crowdOn && this.dist < 450 && this.root.visible) this.setCrowds(true);
    else if (this.crowdOn && (this.dist > 600 || !this.root.visible)) this.setCrowds(false);
    // LOD: interior details only within ~650 m
    const det = this.dist < (this.phone ? 260 : 650);
    if (this.shelvesMesh) this.shelvesMesh.visible = det;
    if (this.lampsMesh) this.lampsMesh.visible = this.dist < 1500;
    this.props.batch.visible = det;
    this.waterMesh!.visible = det;
    if (this.tree) this.tree.baubles.visible = det;
    // light shafts fade at night
    const night = GLOBAL_UNIFORMS.uNight.value;
    this.shaftMat.opacity = 0.2 * (1 - Math.min(1, Math.max(0, night)));
    this.shafts.visible = det && this.shaftMat.opacity > 0.01;

    if (near) this.contacts(mode);
    this.doors(dt);
    if (m.carousel && det) {
      this.carAngle += dt * 0.55;
      this.poseCarousel();
    }
    this.props.update(dt);
    this.tree?.update(dt);
    this.fallPanes(dt);
    if (this.waveN > 0) this.runWave();
    if (this.bayDropQ.length) {
      for (let i = this.bayDropQ.length - 1; i >= 0; i--)
        if (this.bayDropQ[i].t <= this.time) {
          this.dropBay(this.bayDropQ[i].b);
          this.bayDropQ.splice(i, 1);
        }
    }
    if (this.lockOn) this.lockdownStep(dt, mode);
    // fountain landing → geyser
    if (near && this.time > this.geyserT) {
      const fz = m.fountain.z, r = m.fountain.r;
      const dx = this.px, dz = this.pz - fz;
      if (dx * dx + dz * dz < (r - 0.4) * (r - 0.4) && this.py < 2 && (this.vy < -4 || this.vx * this.vx + this.vz * this.vz > 100)) {
        this.geyserT = this.time + 1.6;
        this.toScene(this.px, 0.4, this.pz, _sceneP);
        _sceneV.set(this.vx * 0.2, 9 + Math.min(14, Math.abs(this.vy)), this.vz * 0.2);
        ctx.fx.splash?.({ position: _sceneP, velocity: _sceneV, size: 2.6 });
        ctx.fx.mist?.(_sceneP, _sceneV, 3);
        ctx.events.emit('mall.geyser', { mall: m.id });
      }
    }
  }

  /** The player brushes glass, props, the tree, the carousel. */
  private contacts(mode: string): void {
    const m = this.m;
    const sp2 = this.vx * this.vx + this.vy * this.vy + this.vz * this.vz;
    const sp = Math.sqrt(sp2);
    const R = mode === 'car' ? MALL.reach.car : mode === 'plane' ? MALL.reach.plane : MALL.reach.other;
    if (sp > MALL.frontBreak) {
      const look = 0.09;
      const ax = this.px, ay = this.py, az = this.pz;
      const bx = ax + this.vx * look, by = ay + this.vy * look, bz = az + this.vz * look;
      for (let i = 0; i < this.panes.length; i++) {
        if (this.paneState[i] !== P_INTACT) continue;
        const p = this.panes[i];
        const lim = p.kind === 1 || p.kind === 4 ? MALL.railBreak : MALL.frontBreak;
        if (sp < lim) continue;
        // cheap reject
        const ddx = p.cx - ax, ddz = p.cz - az;
        const reach = R + p.w + 3 + sp * look;
        if (ddx * ddx + ddz * ddz > reach * reach) continue;
        if (this.paneTouch(p, ax, ay, az, R) || this.paneTouch(p, bx, by, bz, R)) this.smash(i);
      }
    }
    // props
    if (sp > 2 && this.props.hit(this.px, this.py, this.pz, this.vx, this.vy, this.vz, R * 0.8) > 0 && this.props.heavy > 0 && mode === 'car') {
      // ramming parked cars costs speed (a crunch + a jolt)
      const ch = this.ctx.vehicle.chassis;
      if (ch) {
        const v = ch.linvel();
        const k = Math.max(0.55, Math.pow(0.86, this.props.heavy));
        _tr.x = v.x * k;
        _tr.y = v.y;
        _tr.z = v.z * k;
        ch.setLinvel(_tr, true);
      }
      this.sound.crunch(this.toScene(this.px, this.py, this.pz, _sceneP), Math.min(1, sp / 25));
      this.ctx.cameraRig.shake(Math.min(0.5, sp / 60), 0.25);
    }
    // tree: brushing it at speed sends it over, away from you
    if (this.tree && this.tree.standing && m.tree) {
      const dx = m.tree.x - this.px, dz = m.tree.z - this.pz;
      if (dx * dx + dz * dz < (R + 4.2) * (R + 4.2) && this.py < 6 && sp > 7) this.toppleTree(dx, dz);
    }
  }

  private paneTouch(p: PaneSpec, x: number, y: number, z: number, R: number): boolean {
    const dx = x - p.cx, dy = y - p.cy, dz = z - p.cz;
    const nrm = dx * p.nx + dy * p.ny + dz * p.nz;
    if (Math.abs(nrm) > R) return false;
    const al = dx * p.rx + dy * p.ry + dz * p.rz;
    if (Math.abs(al) > p.w / 2 + R * 0.55) return false;
    const up = dx * p.ux + dy * p.uy + dz * p.uz;
    return Math.abs(up) < p.h / 2 + R * 0.55;
  }

  /** Break pane i through D06 (so its group + sound + shards agree), else locally. */
  smash(i: number): void {
    const p = this.panes[i];
    const glass = this.ctx.glass;
    if (glass) {
      this.toScene(p.cx, p.cy, p.cz, _sceneP);
      glass.shatterAt(_sceneP, 0.25);
      // D06 plays the shards + sound when its queue reaches the pane; hide / free it now (the car is through)
      this.breakPane(i, true);
    } else this.breakPane(i, false);
  }

  private doors(dt: number): void {
    const m = this.m;
    const sp2 = this.vx * this.vx + this.vz * this.vz;
    let moved = false;
    for (let d = 0; d < m.doors.length; d++) {
      const D = m.doors[d];
      if (!D.glass) continue;
      const dx = this.px - D.cx, dz = this.pz - D.cz;
      const want = this.dist < 30 && dx * dx + dz * dz < MALL.doorOpen.dist * MALL.doorOpen.dist && sp2 < MALL.doorOpen.speed * MALL.doorOpen.speed && Math.abs(this.py - D.f * m.FH) < 3 && !this.lockOn ? 1 : 0;
      const cur = this.doorOpen[d];
      if (cur === want) continue;
      const nv = want > cur ? Math.min(1, cur + dt * 1.6) : Math.max(0, cur - dt * 1.0);
      if (cur === 0 && nv > 0) this.sound.chime(this.toScene(D.cx, 2, D.cz, _sceneP));
      this.doorOpen[d] = nv;
      moved = true;
    }
    if (!moved) return;
    for (let i = 0; i < this.panes.length; i++) {
      const p = this.panes[i];
      if (p.kind !== 2 || this.paneState[i] !== P_INTACT) continue;
      this.paneMesh.setMatrixAt(i, this.paneMatrix(i, _m));
    }
    this.paneMesh.instanceMatrix.needsUpdate = true;
  }

  private poseCarousel(): void {
    const m = this.m;
    if (!m.carousel || this.carInst < 0) return;
    _q.setFromAxisAngle(_v.set(0, 1, 0), this.carAngle);
    _v2.set(0, 0, m.carousel.z);
    this.movers.setMatrixAt(this.carInst, _m.compose(_v2, _q, _s.set(1, 1, 1)));
    const r = m.carousel.r * 0.72;
    for (let k = 0; k < this.animals.length; k++) {
      const i = this.animals[k];
      if (i < 0 || !this.props.isMounted(i)) continue;
      const a = this.carAngle + (k / this.animals.length) * Math.PI * 2;
      const rr = k % 2 ? r : r * 0.78;
      this.props.pose(i, Math.cos(a) * rr, 0.45 + 0.35 * Math.sin(this.carAngle * 3 + k), m.carousel.z - Math.sin(a) * rr, a + Math.PI);
    }
  }

  private fallPanes(dt: number): void {
    if (this.nFall === 0) return;
    const h = Math.min(dt, 1 / 30);
    const F = this.paneFx;
    const life = MALL.shardLife;
    let n = 0;
    for (let i = 0; i < this.panes.length; i++) {
      const st = this.paneState[i];
      if (st !== P_FALL && st !== P_LAND) continue;
      n++;
      const o = i * 12;
      F[o + 11] += h;
      const p = this.panes[i];
      if (st === P_LAND) {
        if (F[o + 11] > life) {
          this.paneState[i] = P_GONE;
          this.paneMesh.setMatrixAt(i, ZERO);
          this.nFall--;
        }
        continue;
      }
      const y0 = F[o + 1];
      F[o + 4] -= 9.81 * h;
      F[o] += F[o + 3] * h;
      F[o + 1] += F[o + 4] * h;
      F[o + 2] += F[o + 5] * h;
      F[o + 9] += F[o + 10] * h;
      const g = surfaceBelow(this.m, F[o], F[o + 2], y0, this.walkFn);
      if (F[o + 1] <= g + 0.05) {
        F[o + 1] = g + 0.05;
        if (F[o + 4] < -4) {
          F[o + 4] *= -0.25;
          F[o + 3] *= 0.5;
          F[o + 5] *= 0.5;
          F[o + 10] *= 0.4;
          if (Math.random() < 0.25) this.shardFx(F[o], F[o + 1], F[o + 2], p.color, 0.6);
        } else {
          this.paneState[i] = P_LAND;
          F[o + 11] = 0;
          // lie flat (face up), half size: it cracked on the floor
          _r.set(p.w * 0.6, 0, 0);
          _u.set(0, 0, -p.h * 0.6);
          _n.set(0, 1, 0);
          _m.makeBasis(_r, _u, _n);
          _m.elements[12] = F[o];
          _m.elements[13] = F[o + 1];
          _m.elements[14] = F[o + 2];
          this.paneMesh.setMatrixAt(i, _m);
          continue;
        }
      }
      // tumbling: basis rotated about the spin axis
      _v.set(F[o + 6], F[o + 7], F[o + 8]);
      if (_v.lengthSq() < 1e-6) _v.set(1, 0, 0);
      _v.normalize();
      _q.setFromAxisAngle(_v, F[o + 9]);
      _r.set(p.rx, p.ry, p.rz).applyQuaternion(_q).multiplyScalar(p.w);
      _u.set(p.ux, p.uy, p.uz).applyQuaternion(_q).multiplyScalar(p.h);
      _n.set(p.nx, p.ny, p.nz).applyQuaternion(_q);
      _m.makeBasis(_r, _u, _n);
      _m.elements[12] = F[o];
      _m.elements[13] = F[o + 1];
      _m.elements[14] = F[o + 2];
      this.paneMesh.setMatrixAt(i, _m);
    }
    if (n === 0) this.nFall = 0;
    this.paneMesh.instanceMatrix.needsUpdate = true;
  }

  private runWave(): void {
    let left = 0;
    for (const list of this.bayPanes)
      for (const i of list) {
        const t = this.paneWave[i];
        if (t === Infinity) continue;
        if (t <= this.time) {
          this.paneWave[i] = Infinity;
          this.breakPane(i, false);
        } else left++;
      }
    this.waveN = left;
  }

  // ─────────────────────────────── tree / props hooks ───────────────────────────────
  toppleTree(dx: number, dz: number): boolean {
    if (!this.tree || !this.tree.topple(dx, dz)) return false;
    this.ctx.events.emit('mall.tree', { mall: this.m.id });
    if (this.m.tree) this.sound.crunch(this.toScene(this.m.tree.x, 1, this.m.tree.z, _sceneP), 0.5);
    return true;
  }

  private treeImpact(x: number, y: number, z: number, speed: number): void {
    const ctx = this.ctx;
    this.toScene(x, y, z, _sceneP);
    ctx.fx.dust(_sceneP, 3, 0x6f8f5c);
    this.sound.crunch(_sceneP, Math.min(1, speed / 20));
    ctx.cameraRig.shake(0.5, 0.7);
    ctx.glass?.shatterSphere(_sceneP, 7, { speed: 120 });
    _blastP.copy(_sceneP);
    ctx.damage?.apply({ position: _blastP, radius: 5, impulse: 1.5e5, kind: 'crush', source: 'mall.tree' });
    this.props.blast(x, y, z, 8, 7);
    // the panes the trunk lies across
    for (let i = 0; i < this.panes.length; i++) {
      if (this.paneState[i] !== P_INTACT) continue;
      const p = this.panes[i];
      if ((p.cx - x) ** 2 + (p.cy - y) ** 2 + (p.cz - z) ** 2 < 25) this.breakPane(i, false);
    }
  }

  private baubleBurst(x: number, y: number, z: number, color: number): void {
    this.toScene(x, y, z, _sceneP);
    this.sound.tinkle(_sceneP);
    if (this.burstTok >= 1 && this.ctx.glass) {
      this.burstTok -= 1;
      this.ctx.glass.shardBurst(_sceneP, 0.25, color);
    } else this.ctx.fx.glassShards(_sceneP, 5);
  }

  private crossesWall(x0: number, z0: number, x: number, z: number, y: number): boolean {
    const m = this.m;
    const W = m.hx - 0.7, D = m.hz - 0.7;
    const inA = Math.abs(x0) < W && Math.abs(z0) < D;
    const inB = Math.abs(x) < W && Math.abs(z) < D;
    if (inA === inB) return false;
    if (y > m.floors * m.FH) return false;
    // through an opening?
    for (const d of m.doors) {
      if (y < d.f * m.FH || y > d.f * m.FH + d.h) continue;
      const along = d.nx !== 0 ? z - d.cz : x - d.cx;
      if (Math.abs(along) < d.w / 2) return false;
    }
    return true;
  }

  /** A blast (scene LOCAL) near / inside the mall: props fly, the lockdown may start. */
  onBlast(p: THREE.Vector3, radius: number): boolean {
    this.toMall(p, _v);
    const m = this.m;
    const inside = inBuilding(m, _v.x, _v.z) && _v.y > -2 && _v.y < m.floors * m.FH + m.vaultH + 2;
    const nearV = Math.abs(_v.x) < m.aw + 4 && Math.abs(_v.z) < m.al + 4 && _v.y > m.floors * m.FH - 3;
    if (nearV) {
      this.lastHit[0] = _v.x;
      this.lastHit[1] = _v.y;
      this.lastHit[2] = _v.z;
      this.lastHit[3] = this.time;
    }
    const d = Math.max(0, Math.abs(_v.x) - m.hx) + Math.max(0, Math.abs(_v.z) - m.hz);
    if (d < radius + 20) this.props.blast(_v.x, _v.y, _v.z, Math.min(40, radius * 1.4 + 4), Math.min(30, 8 + radius));
    return inside;
  }

  /** Vault brushed by a plane etc. (scene point) — panes near it burst. */
  vaultHitScene(p: THREE.Vector3): void {
    this.toMall(p, _v);
    const vy = vaultY(this.m, _v.x);
    if (vy === vy && Math.abs(_v.y - vy) < 6 && Math.abs(_v.z) < this.m.al) this.vaultHit(_v.x, _v.y, _v.z);
  }

  // ─────────────────────────────── lockdown ───────────────────────────────
  startLockdown(): string {
    const m = this.m;
    if (this.lockOn && this.lockT < MALL.lockdown.reopen) return `${m.name} is already in lockdown`;
    this.lockOn = true;
    this.lockT = 0;
    const L = MALL.lockdown;
    this.toScene(0, m.FH, 0, _sceneP);
    this.ctx.npcs.scare?.(_sceneP, Math.max(m.hx, m.hz) + 60);
    const ent: Shutter[] = [];
    for (const s of this.shutters) {
      s.drop = 0;
      s.torn = false;
      s.prevOut = -1;
      if (s.entrance) ent.push(s);
      else s.t0 = Math.random() * 2.4;
    }
    for (let i = ent.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const t = ent[i];
      ent[i] = ent[j];
      ent[j] = t;
    }
    ent.forEach((s, k) => (s.t0 = 2.4 + k * L.spread));
    this.computeCarTop();
    this.ctx.events.emit('mall.lockdown', { mall: m.id, on: true });
    this.ctx.events.emit('toast', { text: `🚨 LOCKDOWN · ${m.name}: the shutters are coming down, get out!` });
    if (this.sprinkler) this.sprinkler.visible = true;
    return `🚨 ${m.name} lockdown: alarm, sprinklers (wet floors: grip × ${L.grip}), ${ent.length} entrance + ${this.shutters.length - ent.length} shop shutters closing over ${L.close} s (the entrances last, ${L.spread} s apart) · doors reopen after ${L.reopen} s`;
  }

  stopLockdown(): void {
    this.lockOn = false;
    this.lockT = 0;
    this.wetOn = false;
    for (const s of this.shutters) {
      s.drop = 0;
      this.movers.setVisibleAt(s.inst, false);
      if (s.col >= 0) this.setColliderOn(s.col, false);
    }
    if (this.sprinkler) this.sprinkler.visible = false;
    this.sound.setSiren(0, false, 0);
    this.sound.setRumble(0);
    CUT.uStrobe.value = 0;
    this.ctx.events.emit('mall.lockdown', { mall: this.m.id, on: false });
  }

  get wet(): boolean {
    return this.wetOn;
  }

  get shuttersOpen(): number {
    let n = 0;
    for (const s of this.shutters) if (s.entrance && (s.torn || s.drop < s.h - 0.3)) n++;
    return n;
  }

  private computeCarTop(): void {
    const obj = this.ctx.vehicle.object;
    if (obj && this.ctx.game.mode === 'car') {
      _box.setFromObject(obj);
      if (Number.isFinite(_box.max.y)) {
        this.carTop = _box.max.y - this.root.position.y;
        return;
      }
    }
    this.carTop = this.py + 1.0;
  }

  private lockdownStep(dt: number, mode: string): void {
    const ctx = this.ctx, m = this.m, L = MALL.lockdown;
    this.lockT += dt;
    const t = this.lockT;
    const reopen = L.reopen;
    const closing = t < reopen;
    this.wetOn = t > 0.8 && t < reopen + 4;
    CUT.uStrobe.value = closing ? Math.pow(0.5 + 0.5 * Math.sin(t * Math.PI * 4), 2) : Math.max(0, 1 - (t - reopen) / 2) * 0.5;
    if (this.sprinkler) this.sprinkler.visible = this.wetOn;
    this.sound.setSiren(closing ? 1 : 0, this.inside, t);
    const sp = Math.sqrt(this.vx * this.vx + this.vz * this.vz);
    let moving = 0;
    let nearDoor = false;
    for (const s of this.shutters) {
      if (s.torn) continue;
      let want: number;
      if (closing) want = Math.min(1, Math.max(0, (t - s.t0) / L.close)) * s.h;
      else want = Math.max(0, 1 - (t - reopen) / 4) * Math.min(s.drop, s.h);
      // the player under an entrance shutter holds it up (sparks off the roof)
      if (s.entrance) {
        const dx = this.px - s.x, dy = this.py - (s.y - s.h), dz = this.pz - s.z;
        const along = dx * s.rx + dz * s.rz;
        const out = dx * s.nx + dz * s.nz;
        const under = Math.abs(along) < s.w / 2 + 0.3 && Math.abs(out) < 2.4 && dy > -1 && dy < s.h;
        if (Math.abs(along) < s.w / 2 + 2 && Math.abs(out) < 6 && dy > -1 && dy < s.h) nearDoor = true;
        const bottom = s.y - want;
        if (under && closing && bottom < this.carTop + 0.02 && mode !== 'plane') {
          want = Math.max(0, s.y - this.carTop - 0.02);
          if (this.time > this.sparkT) {
            this.sparkT = this.time + 0.05;
            this.toScene(this.px, this.carTop, this.pz, _sceneP);
            _sceneN.set(0, -1, 0);
            ctx.fx.sparks(_sceneP, _sceneN, 0.9);
            ctx.events.emit('scrape', { position: _sceneP, intensity: 0.9 });
          }
        }
        // tear it off its guides at speed
        const vOut = this.vx * s.nx + this.vz * s.nz;
        if (closing && s.drop > 0.5 && Math.abs(along) < s.w / 2 && out > -3.5 && out < 0.5 && vOut > L.tearSpeed && s.y - s.drop < this.carTop + 0.1) {
          this.tear(s);
          continue;
        }
        // the escape: crossing outward under a closing shutter
        const side = out >= 0 ? 1 : -1;
        if (s.prevOut < 0 && side > 0 && Math.abs(along) < s.w / 2 + 0.3 && closing && s.drop > 0.3 && dy > -1 && dy < s.h) {
          const gap = s.y - s.drop - this.carTop;
          this.escaped(gap, sp);
        }
        s.prevOut = side;
      }
      if (Math.abs(want - s.drop) > 1e-3) {
        moving++;
        s.drop = want;
      }
      const vis = s.drop > 0.03;
      this.movers.setVisibleAt(s.inst, vis);
      if (vis) {
        _q.setFromAxisAngle(_v.set(0, 1, 0), s.rx ? 0 : -Math.PI / 2);
        _v2.set(s.x, s.y, s.z);
        _s.set(s.w, s.drop, 1);
        this.movers.setMatrixAt(s.inst, _m.compose(_v2, _q, _s));
      }
      if (s.entrance && s.col >= 0) {
        const c = this.collider(s.col);
        if (c) {
          const on = s.drop > 0.25;
          if (c.isEnabled() !== on) c.setEnabled(on);
          if (on) {
            _he.x = s.w / 2;
            _he.y = s.drop / 2;
            _he.z = 0.12;
            c.setHalfExtents(_he);
            _tr.x = s.x;
            _tr.y = s.y - s.drop / 2;
            _tr.z = s.z;
            c.setTranslationWrtParent(_tr);
          }
        }
      }
    }
    if (nearDoor && this.time % 0.25 < dt) this.computeCarTop();
    this.sound.setRumble(moving > 0 ? Math.min(1, moving / 10) * (this.dist < 40 ? 1 : 0.3) : 0);
    if (t > reopen + 4.2) this.stopLockdown();
  }

  private tear(s: Shutter): void {
    const ctx = this.ctx;
    s.torn = true;
    s.drop = 0;
    this.movers.setVisibleAt(s.inst, false);
    if (s.col >= 0) this.setColliderOn(s.col, false);
    this.toScene(s.x, s.y - 1.5, s.z, _sceneP);
    this.dirToScene(this.vx * 0.6, 3, this.vz * 0.6, _sceneV);
    ctx.damage?.debris.burst(_sceneP, { count: 10, size: 0.7, look: 'metal', color: 0x8f96a0, velocity: _sceneV, speed: 6 });
    ctx.fx.sparks(_sceneP, _sceneN.set(0, 1, 0), 1);
    this.sound.crunch(_sceneP, 1);
    ctx.cameraRig.shake(0.4, 0.4);
    ctx.events.emit('toast', { text: '💥 Shutter torn off its guides!' });
  }

  private escaped(gap: number, speed: number): void {
    const ctx = this.ctx;
    this.escapes++;
    const L = MALL.lockdown;
    let open = 0;
    for (const s of this.shutters) if (s.entrance && !s.torn && s.drop < s.h - 0.05) open++;
    const close = gap < L.gap;
    if (close || open <= 1) {
      ctx.game.slowMo(0.3, 0.8);
      ctx.events.emit('toast', { text: `🔥 MADE IT! ${gap > 0 ? `${Math.max(1, Math.round(gap * 100))} cm to spare` : 'by the paint on your roof'}` });
    } else ctx.events.emit('toast', { text: `🏃 Out under the shutter (${(gap * 100).toFixed(0)} cm)` });
    this.sound.chime(this.toScene(this.px, this.py + 1, this.pz, _sceneP));
    ctx.events.emit('mall.escape', { mall: this.m.id, gap, speed });
  }

  /** C04 shoppers on the walkways, the food court and the end galleries (LOCAL rects; C04 shifts them). */
  private crowdIds: number[] = [];
  crowdOn = false;
  setCrowds(on: boolean): void {
    const npcs = this.ctx.npcs;
    if (on === this.crowdOn) return;
    this.crowdOn = on;
    if (!on) {
      for (const id of this.crowdIds) if (id >= 0) npcs.removeCrowdArea?.(id);
      this.crowdIds.length = 0;
      return;
    }
    if (!npcs.addCrowdArea) return;
    const m = this.m;
    const dens = MALL.shoppers;
    if (!(dens > 0)) return;
    const add = (x0: number, z0: number, x1: number, z1: number, y: number, fx: number, fz: number): void => {
      if (x1 - x0 < 2 || z1 - z0 < 2) return;
      this.toScene((x0 + x1) / 2, y, (z0 + z1) / 2, _sceneP);
      this.toScene(fx, y, fz, _sceneN);
      try {
        const id = npcs.addCrowdArea!({ shape: { kind: 'rect', x: _sceneP.x, z: _sceneP.z, hw: (x1 - x0) / 2, hd: (z1 - z0) / 2, yaw: m.yaw }, y: this.root.position.y + y, density: dens, kind: 'plaza', facing: { x: _sceneN.x, z: _sceneN.z } });
        if (id >= 0) this.crowdIds.push(id);
      } catch (err) {
        reportError('[mall] crowd area failed', err);
      }
    };
    const front = m.aw + m.walk;
    for (let f = 0; f < m.floors; f++) {
      const y = f * m.FH + 0.02;
      for (const s of [-1, 1]) {
        const xa = s > 0 ? m.aw + 1.2 : -front + 1.2, xb = s > 0 ? front - 1.2 : -m.aw - 1.2;
        add(xa, -m.al + 2, xb, -4, y, 0, -m.al / 2);
        add(xa, 4, xb, m.al - 2, y, 0, m.al / 2);
      }
      const gz = Math.min(m.al + 18, m.hz - 2);
      if (f > 0) for (const h of [-1, 1]) add(-front + 2, h > 0 ? m.al + 2 : -gz, front - 2, h > 0 ? gz : -m.al - 2, y, 0, 0);
    }
    if (m.foodCourt) for (const s of [-1, 1]) add(s > 0 ? m.aw + 1 : -m.hx + 2, m.al + 1, s > 0 ? m.hx - 2 : -m.aw - 1, m.hz - 6, 0.02, s * (m.aw + 12), m.al + 12);
    if (!this.crowdIds.length) this.crowdIds.push(-1);
  }

  /** G07 flat worlds: hide without disposing. */
  setHidden(on: boolean): void {
    this.root.visible = !on;
  }

  // ─────────────────────────────── reset / dispose ───────────────────────────────
  reset(): void {
    if (this.handle) this.handle.restore();
    else this.onRestore();
    this.restorePanes();
    this.walkUp.fill(1);
    this.bayDown.fill(0);
    for (let b = 0; b < this.m.bays; b++) this.poseShaft(b);
    for (let i = 0; i < this.nSeg; i++) {
      this.movers.setVisibleAt(this.segInst[i], true);
      this.movers.setMatrixAt(this.segInst[i], _m.multiplyMatrices(this.segRest[i], this.segPost[i]));
    }
    this.bayDropQ.length = 0;
    this.props.restoreAll();
    this.tree?.restore();
    this.stopLockdown();
    this.escapes = 0;
  }

  dispose(): void {
    this.ctx.tasks.cancel(`mall.${this.m.id}`);
    this.colJob = false;
    this.setCrowds(false);
    if (this.lockOn) this.stopLockdown();
    this.handle?.unregister();
    this.handle = null;
    if (this.lockOn) CUT.uStrobe.value = 0;
    for (const g of this.groups) g.g.unregister();
    this.groups.length = 0;
    const w = this.ctx.physics.world;
    if (w && this.body) {
      try {
        w.removeRigidBody(this.body);
      } catch {
        /* gone */
      }
    }
    this.body = null;
    this.root.removeFromParent();
    this.shellMesh?.geometry.dispose();
    this.shelvesMesh?.geometry.dispose();
    this.lampsMesh?.geometry.dispose();
    this.waterMesh?.geometry.dispose();
    this.atlas?.dispose();
    (this.lampsMesh?.material as THREE.Material | undefined)?.dispose();
    this.movers?.dispose();
    for (const g of this.moverGeos) g.dispose();
    this.paneMesh?.geometry.dispose();
    this.paneMesh?.dispose();
    this.shafts?.geometry.dispose();
    this.shafts?.dispose();
    this.shaftMat?.alphaMap?.dispose();
    this.shaftMat?.dispose();
    if (this.sprinkler) {
      this.sprinkler.geometry.dispose();
      (this.sprinkler.material as THREE.Material).dispose();
    }
    this.props?.dispose();
    this.tree?.dispose();
  }

  /** mall-local point of interest helpers (places): ABSOLUTE x/z + y. */
  placeAbs(x: number, y: number, z: number, faceX: number, faceZ: number): { ax: number; az: number; ay: number; heading: number } {
    const m = this.m;
    const c = Math.cos(m.yaw), s = Math.sin(m.yaw);
    const wx = x * c + z * s, wz = -x * s + z * c;
    const hx = faceX * c + faceZ * s, hz = -faceX * s + faceZ * c;
    return { ax: m.ax + wx, az: m.az + wz, ay: m.ay + y, heading: ((Math.atan2(hx, -hz) * 180) / Math.PI + 360) % 360 };
  }

  /** Is (mall-local) floor f deck at (x, z) — for spawns. */
  deck(f: number, x: number, z: number): boolean {
    return deckAt(this.m, f, x, z, this.walkFn);
  }
}

/** Deterministic 0..1 from (seed, i). */
function hash01(seed: number, i: number): number {
  let h = (seed ^ Math.imul(i + 0x9e37, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967296;
}
